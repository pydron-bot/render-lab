/**
 * Diagnostics: what is the frame spending its time on, on THIS machine?
 *
 * An inspector on WebGPURenderer (three's `renderer.inspector` hook, told about every render pass with the same id
 * its GPU timestamp is stored under). For each pass it notes what drew it: the section of the frame (pre / main /
 * env), the chain of nodes whose updateBefore() was running (the scene pass, the normals pre-pass, a shadow map,
 * SSR, bloom…), or else the render target's name. Per pass it measures:
 *  - GPU time, from the timestamp queries (where the browser has them);
 *  - CPU time spent issuing the pass (encoding its draws), less the passes nested inside it;
 *  - draw calls and triangles, also less the nested passes.
 * Rolled up per label over ~2 s windows, with the frame-time spread, pipeline compiles and the hardware.
 *
 * The sweep turns each costly setting off in turn and measures what that saves here. "Copy report" puts all of it
 * on the clipboard as text (and JSON), to paste into an issue.
 *
 * Opened from the settings panel or with ?diag in the URL. Costs a little CPU while open (a map entry per pass).
 */
import * as THREE from 'three/webgpu';
import { GROUPS, type Settings } from './features';
import type { GpuTimer } from './timing';
import { BENCH_TARGETS, clearBaseline, formatBenchReport, loadBaseline, saveBaseline, type BenchReport, type BenchTarget } from './benchmark';

interface PassRec { uid: string; label: string; t0: number; draws0: number; tris0: number; childCpu: number; childDraws: number; childTris: number }
interface Agg { gpu: number; gpuFrames: Set<string>; cpu: number; draws: number; tris: number; calls: number }
export interface PassRow { label: string; gpu: number | null; cpu: number; draws: number; tris: number; calls: number }
interface Window { frames: number; frameMs: number[]; cpu: number; cpuLogic: number; gpuTotals: number[] }
interface SweepRow { key: string; from: string; to: string; frameMs: number; p95: number; cpu: number; gpu: number | null }
export interface CaptureHandle { win: Window; agg: Map<string, Agg>; uids: Set<string> }
export interface CaptureResult extends Window { passes: PassRow[] }

/** Node names for the label chain. */
function nameOf(node: THREE.Node): string {
  const n = node as unknown as { diagName?: string; light?: THREE.Light; constructor: { type?: string }; type?: string };
  if (n.diagName) return n.diagName;
  const type = n.constructor.type ?? n.type ?? 'node';
  if (n.light) return `${type}(${n.light.type.replace('Light', '')}${n.light.name ? ' ' + n.light.name : ''})`;
  return type;
}

/** The settings the sweep tries switching off, and the value that counts as off. */
function sweepTargets(s: Settings): { key: string; off: unknown }[] {
  const keys = ['ssr', 'ao', 'giMode', 'volumetric', 'froxelFog', 'contactShadows', 'localTonemap', 'godrays', 'fog', 'dof', 'motionBlur', 'bloom', 'aa', 'lens', 'grade', 'shadows', 'csm',
    'lampShadows', 'lamps', 'festoonLights', 'areaLights', 'campfireSmoke', 'probe', 'worldAo', 'water', 'waterCaustics', 'stream', 'transmission', 'pom', 'normalMaps', 'clearcoat', 'sheen', 'sssMode', 'particles', 'computeSwarm', 'mud',
    'clouds', 'flare', 'grass', 'windAnim', 'impostors', 'lodLights', 'aniso', 'sky'];
  const out: { key: string; off: unknown }[] = [];
  for (const key of keys) {
    const c = GROUPS.flatMap((g) => g.controls).find((x) => x.key === key);
    if (!c) continue;
    let off: unknown;
    if (c.kind === 'toggle') off = false;
    else if (c.kind === 'slider') off = c.min ?? 0;
    else if (key === 'water') off = 'cheap';
    else off = c.options?.includes('off') ? 'off' : c.options?.[0];
    if (s[key] !== off) out.push({ key, off });
  }
  return out;
}

const pct = (a: number[], p: number) => {
  if (!a.length) return 0;
  const b = [...a].sort((x, y) => x - y);
  return b[Math.min(b.length - 1, Math.floor(p * b.length))];
};
const f1 = (v: number | null | undefined) => (v === null || v === undefined || !isFinite(v) ? '–' : v.toFixed(1));

export class Diagnostics extends THREE.InspectorBase {
  /** Rolled-up passes and frame figures of the last finished window. */
  passes: PassRow[] = [];
  last: { frames: number; frameMs: number; p50: number; p95: number; max: number; slow: number; cpu: number; cpuLogic: number; gpu: number | null; pipelines: number; newPipelines: number } | null = null;
  sweep: SweepRow[] = [];
  sweepState = '';

  private open: PassRec[] = [];
  private uidLabel = new Map<string, string>();
  private agg = new Map<string, Agg>();
  private win: Window = { frames: 0, frameMs: [], cpu: 0, cpuLogic: 0, gpuTotals: [] };
  private winStart = performance.now();
  private pipelinesAtStart = 0;
  private nodeStack: string[] = [];
  private card: HTMLElement | null = null;
  private body: HTMLElement | null = null;
  private cancel = false;
  /** While the sweep measures, frames go here too. */
  private probe: Window | null = null;
  /** Active benchmark capture window (frames + per-pass stats). */
  private capture: CaptureHandle | null = null;
  /** Latest benchmark report & optional callback to launch/cancel benchmark mode. */
  benchReport: BenchReport | null = null;
  benchStatus = '';
  benchTarget: BenchTarget = 'All';
  onBenchClick: ((target: BenchTarget) => void) | null = null;
  isBenchRunning: (() => boolean) | null = null;

  constructor(
    private readonly r: THREE.WebGPURenderer,
    private readonly gpu: GpuTimer,
    private readonly s: Settings,
    private readonly apply: (key: string) => void,
  ) {
    super();
    // The chain of nodes whose updateBefore() is running: that is who asked for a nested render.
    const proto = THREE.NodeFrame.prototype as unknown as { updateBeforeNode(node: THREE.Node): unknown; __diag?: Diagnostics };
    const orig = proto.updateBeforeNode;
    if (!proto.__diag) {
      proto.updateBeforeNode = function (this: THREE.NodeFrame, node: THREE.Node) {
        const d = proto.__diag;
        if (!d) return orig.call(this, node);
        d.nodeStack.push(nameOf(node));
        try { return orig.call(this, node); } finally { d.nodeStack.pop(); }
      };
    }
    proto.__diag = this;
    r.inspector = this;
    gpu.onTimes = (times) => this.gpuTimes(times);
    this.pipelinesAtStart = this.pipelineCount();
  }

  private pipelineCount(): number {
    return (this.r as unknown as { _pipelines?: { caches: Map<unknown, unknown> } })._pipelines?.caches.size ?? 0;
  }

  // ---- inspector hooks

  beginRender(uid: string, scene: THREE.Scene, camera: THREE.Camera, renderTarget: THREE.RenderTarget | null): void {
    const section = this.gpu.section ?? 'other';
    // Named for the node that asked for this render (the innermost one running), not the whole chain above it.
    const stack = this.nodeStack;
    let what = stack[stack.length - 1] ?? '';
    const owner = [...stack].reverse().find((n) => n !== what && (n.endsWith('pass') || n.endsWith('pre-pass')));
    const light = this.shadowCameraName(scene, camera);
    if (light) what = `shadow map: ${light}${owner || what ? ` (for ${owner ?? what})` : ''}`;
    else if (/Reflector/.test(what) && owner) what = `water mirror (for ${owner})`;
    if (!what) {
      const tn = renderTarget?.texture?.name;
      what = renderTarget ? (tn || `target ${renderTarget.width}×${renderTarget.height}${(renderTarget as THREE.RenderTarget & { isCubeRenderTarget?: boolean }).isCubeRenderTarget ? ' cube' : ''}`)
        : (scene as THREE.Object3D & { isQuadMesh?: boolean }).isQuadMesh || !scene?.isScene ? 'post output' : `scene (${camera?.type ?? '?'})`;
    }
    const label = `${section} › ${what}`;
    this.uidLabel.set(uid, label);
    this.capture?.uids.add(uid);
    const info = this.r.info.render;
    this.open.push({ uid, label, t0: performance.now(), draws0: info.drawCalls, tris0: info.triangles, childCpu: 0, childDraws: 0, childTris: 0 });
  }

  finishRender(uid: string): void {
    const rec = this.open.pop();
    if (!rec || rec.uid !== uid) { this.open.length = 0; return; }
    const info = this.r.info.render;
    const cpu = performance.now() - rec.t0, draws = info.drawCalls - rec.draws0, tris = info.triangles - rec.tris0;
    const parent = this.open[this.open.length - 1];
    if (parent) { parent.childCpu += cpu; parent.childDraws += draws; parent.childTris += tris; }
    const a = this.aggFor(rec.label);
    a.cpu += cpu - rec.childCpu;
    a.draws += Math.max(0, draws - rec.childDraws);
    a.tris += Math.max(0, tris - rec.childTris);
    a.calls++;
    if (this.capture) {
      const ca = this.aggForMap(this.capture.agg, rec.label);
      ca.cpu += cpu - rec.childCpu;
      ca.draws += Math.max(0, draws - rec.childDraws);
      ca.tris += Math.max(0, tris - rec.childTris);
      ca.calls++;
    }
  }

  private shadowCams = new WeakMap<THREE.Camera, string>();
  private shadowScene: THREE.Scene | null = null;
  private shadowScan = 0;

  /** Which light's shadow this camera is (lights, point lights, CSM cascades), refreshed every 2 s. */
  private shadowCameraName(scene: THREE.Scene, camera: THREE.Camera): string | null {
    if (scene?.isScene && (scene !== this.shadowScene || performance.now() - this.shadowScan > 2000) ) {
      this.shadowScene = scene;
      this.shadowScan = performance.now();
      scene.traverse((o) => {
        const l = o as THREE.Light & { shadow?: THREE.LightShadow & { shadowNode?: { lights?: { shadow?: THREE.LightShadow }[] } } };
        if (!l.isLight || !l.castShadow || !l.shadow) return;
        const name = `${l.type.replace('Light', '')}${l.name ? ' ' + l.name : ''}`;
        this.shadowCams.set(l.shadow.camera, name);
        l.shadow.shadowNode?.lights?.forEach((c, i) => { if (c.shadow) this.shadowCams.set(c.shadow.camera, `${name} cascade ${i}`); });
      });
    }
    return this.shadowCams.get(camera) ?? null;
  }

  private aggFor(label: string): Agg {
    return this.aggForMap(this.agg, label);
  }

  private aggForMap(map: Map<string, Agg>, label: string): Agg {
    let a = map.get(label);
    if (!a) map.set(label, a = { gpu: 0, gpuFrames: new Set(), cpu: 0, draws: 0, tris: 0, calls: 0 });
    return a;
  }

  /** Start a dedicated measurement window (used by benchmark mode) capturing frames and per-pass breakdown. */
  beginCapture(): CaptureHandle {
    const h: CaptureHandle = { win: { frames: 0, frameMs: [], cpu: 0, cpuLogic: 0, gpuTotals: [] }, agg: new Map(), uids: new Set() };
    this.capture = h;
    return h;
  }

  /** Finish a capture window and return its rolled-up frame and per-pass stats. */
  endCapture(handle: CaptureHandle): CaptureResult {
    if (this.capture === handle) this.capture = null;
    const frames = Math.max(1, handle.win.frames);
    const passes: PassRow[] = [...handle.agg].map(([label, a]) => ({
      label,
      gpu: a.gpuFrames.size ? a.gpu / a.gpuFrames.size : null,
      cpu: a.cpu / frames,
      draws: a.draws / frames,
      tris: a.tris / frames,
      calls: a.calls / frames,
    })).sort((x, y) => (y.gpu ?? 0) - (x.gpu ?? 0) || y.cpu - x.cpu);
    return { ...handle.win, passes };
  }

  /** Refresh the diagnostics card (e.g. when benchmark status or report updates). */
  redraw(): void {
    this.draw();
  }

  private gpuTimes(times: Map<string, number>): void {
    for (const [uid, ms] of times) {
      const label = this.uidLabel.get(uid);
      if (!label) continue;
      this.uidLabel.delete(uid);
      const frameTag = uid.slice(uid.lastIndexOf(':f'));
      const a = this.aggFor(label);
      a.gpu += ms;
      a.gpuFrames.add(frameTag);
      if (this.capture && this.capture.uids.has(uid)) {
        const ca = this.aggForMap(this.capture.agg, label);
        ca.gpu += ms;
        ca.gpuFrames.add(frameTag);
      }
    }
    if (this.uidLabel.size > 20000) this.uidLabel.clear();
    if (this.gpu.total > 0) {
      this.win.gpuTotals.push(this.gpu.total);
      this.probe?.gpuTotals.push(this.gpu.total);
      this.capture?.win.gpuTotals.push(this.gpu.total);
    }
  }

  /** Once a frame from the loop: real frame time, the frame's JS time, and the part before rendering. */
  frame(frameMs: number, cpuMs: number, cpuLogicMs: number): void {
    for (const w of [this.win, this.probe, this.capture?.win ?? null]) {
      if (!w) continue;
      w.frames++;
      w.frameMs.push(frameMs);
      w.cpu += cpuMs;
      w.cpuLogic += cpuLogicMs;
    }
    if (performance.now() - this.winStart > 2000) this.roll();
  }

  private roll(): void {
    const w = this.win, n = Math.max(1, w.frames);
    const frames = Math.max(1, w.frames);
    this.passes = [...this.agg].map(([label, a]) => ({
      label,
      gpu: a.gpuFrames.size ? a.gpu / a.gpuFrames.size : null,
      cpu: a.cpu / frames, draws: a.draws / frames, tris: a.tris / frames, calls: a.calls / frames,
    })).sort((x, y) => (y.gpu ?? 0) - (x.gpu ?? 0) || y.cpu - x.cpu);
    const pipelines = this.pipelineCount();
    this.last = {
      frames: w.frames, frameMs: w.frameMs.reduce((a, b) => a + b, 0) / n, p50: pct(w.frameMs, 0.5), p95: pct(w.frameMs, 0.95),
      max: Math.max(0, ...w.frameMs), slow: w.frameMs.filter((x) => x > 33.4).length, cpu: w.cpu / n, cpuLogic: w.cpuLogic / n,
      gpu: this.gpu.supported && this.gpu.total > 0 ? this.gpu.total : null, pipelines, newPipelines: pipelines - this.pipelinesAtStart,
    };
    this.pipelinesAtStart = pipelines;
    this.agg.clear();
    this.win = { frames: 0, frameMs: [], cpu: 0, cpuLogic: 0, gpuTotals: [] };
    this.winStart = performance.now();
    this.draw();
  }

  // ---- the hardware and the settings

  environment(): Record<string, unknown> {
    const b = this.r.backend as unknown as { isWebGPUBackend?: boolean; device?: { features: Set<string>; adapterInfo?: { vendor: string; architecture: string; device: string; description: string } }; gl?: WebGL2RenderingContext };
    const env: Record<string, unknown> = {
      version: __APP_VERSION__, backend: b.isWebGPUBackend ? 'WebGPU' : 'WebGL 2',
      userAgent: navigator.userAgent, dpr: devicePixelRatio,
      screen: `${screen.width}×${screen.height}`, window: `${innerWidth}×${innerHeight}`,
      drawingBuffer: (() => { const v = this.r.getDrawingBufferSize(new THREE.Vector2()); return `${v.x}×${v.y}`; })(),
      cores: navigator.hardwareConcurrency, memoryGB: (navigator as Navigator & { deviceMemory?: number }).deviceMemory,
      timestampQueries: this.gpu.supported,
    };
    if (b.device) {
      const i = b.device.adapterInfo;
      if (i) env.adapter = { vendor: i.vendor, architecture: i.architecture, device: i.device, description: i.description };
      // three asks for a 'compatibility' adapter; the browser may give a full ('core') one or the restricted one.
      env.featureLevel = b.device.features.has('core-features-and-limits') ? 'core' : 'compatibility';
      env.features = [...b.device.features].length;
    } else if (b.gl) {
      const ext = b.gl.getExtension('WEBGL_debug_renderer_info');
      env.adapter = ext ? { vendor: b.gl.getParameter(ext.UNMASKED_VENDOR_WEBGL), renderer: b.gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) } : b.gl.getParameter(b.gl.RENDERER);
    }
    return env;
  }

  // ---- the sweep

  /** Turn each costly setting off in turn (warm up, then measure), and put it back. */
  async runSweep(): Promise<void> {
    const s = this.s;
    const keep = { dynRes: s.dynRes, autoRotate: s.autoRotate };
    const set = (k: string, v: unknown) => { s[k] = v as never; this.apply(k); };
    set('dynRes', false);
    set('autoRotate', false);
    this.cancel = false;
    this.sweep = [];
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const measure = async (warm: number, ms: number) => {
      await sleep(warm);
      const w: Window = { frames: 0, frameMs: [], cpu: 0, cpuLogic: 0, gpuTotals: [] };
      this.probe = w;
      await sleep(ms);
      this.probe = null;
      const n = Math.max(1, w.frames);
      return { frameMs: w.frameMs.reduce((a, b) => a + b, 0) / n, p95: pct(w.frameMs, 0.95), cpu: w.cpu / n, gpu: w.gpuTotals.length ? w.gpuTotals.reduce((a, b) => a + b, 0) / w.gpuTotals.length : null };
    };
    const targets = sweepTargets(s);
    try {
      this.sweepState = 'baseline…';
      this.draw();
      const base = await measure(2000, 3000);
      this.sweep.push({ key: 'baseline', from: '', to: '', ...base });
      for (const [i, t] of targets.entries()) {
        if (this.cancel) break;
        const from = s[t.key];
        this.sweepState = `${i + 1}/${targets.length}: ${t.key} → ${String(t.off)}…`;
        this.draw();
        set(t.key, t.off);
        // Changing some settings rebuilds pipelines: give compiles time before measuring.
        const m = await measure(2500, 3000);
        set(t.key, from);
        this.sweep.push({ key: t.key, from: String(from), to: String(t.off), ...m });
        await sleep(1200);
      }
      this.sweepState = this.cancel ? 'cancelled' : 'done';
    } finally {
      set('dynRes', keep.dynRes);
      set('autoRotate', keep.autoRotate);
      this.probe = null;
      this.draw();
    }
  }

  // ---- the report

  report(): string {
    const L: string[] = [];
    const env = this.environment();
    L.push(`Render Lab diagnostics v${__APP_VERSION__} — ${new Date().toISOString()}`);
    L.push(`backend ${env.backend} · adapter ${JSON.stringify(env.adapter ?? 'n/a')}${env.featureLevel ? ` · feature level ${env.featureLevel}` : ''}`);
    L.push(`screen ${env.screen} · window ${env.window} · dpr ${env.dpr} · drawing buffer ${env.drawingBuffer} · cores ${env.cores ?? '?'}`);
    L.push(`ua ${env.userAgent}`);
    const l = this.last;
    if (l) {
      L.push('');
      L.push(`frame ${f1(l.frameMs)} ms (p50 ${f1(l.p50)} · p95 ${f1(l.p95)} · max ${f1(l.max)} · ${l.slow} of ${l.frames} over 33 ms)`);
      L.push(`cpu ${f1(l.cpu)} ms per frame (scene logic ${f1(l.cpuLogic)}, rendering ${f1(l.cpu - l.cpuLogic)}) · gpu ${f1(l.gpu)} ms · ${this.bound()}`);
      L.push(`pipelines ${l.pipelines} (${l.newPipelines} new in the last window)`);
    }
    L.push('');
    L.push('pass (per frame)'.padEnd(58) + 'gpu ms'.padStart(8) + 'cpu ms'.padStart(8) + 'draws'.padStart(7) + 'tris k'.padStart(8) + 'calls'.padStart(7));
    for (const p of this.passes) {
      L.push(p.label.slice(0, 57).padEnd(58) + f1(p.gpu).padStart(8) + f1(p.cpu).padStart(8) + p.draws.toFixed(0).padStart(7) + (p.tris / 1000).toFixed(0).padStart(8) + p.calls.toFixed(1).padStart(7));
    }
    if (this.sweep.length) {
      L.push('');
      const base = this.sweep[0];
      L.push('sweep: one setting off at a time'.padEnd(46) + 'frame'.padStart(8) + 'p95'.padStart(8) + 'cpu'.padStart(8) + 'gpu'.padStart(8) + 'saves'.padStart(8));
      for (const r of this.sweep) {
        const name = r.key === 'baseline' ? 'baseline' : `${r.key}: ${r.from} → ${r.to}`;
        const saves = r.key === 'baseline' ? '' : f1((base.gpu !== null && r.gpu !== null ? base.gpu - r.gpu : base.frameMs - r.frameMs));
        L.push(name.slice(0, 45).padEnd(46) + f1(r.frameMs).padStart(8) + f1(r.p95).padStart(8) + f1(r.cpu).padStart(8) + f1(r.gpu).padStart(8) + saves.padStart(8));
      }
      L.push('(saves: gpu ms where timed, else frame ms; frame time is capped by the display\'s refresh rate)');
    }
    if (this.benchReport) {
      L.push('');
      L.push(formatBenchReport(this.benchReport));
    }
    L.push('');
    L.push('settings ' + JSON.stringify(this.s));
    L.push('json ' + JSON.stringify({ env, last: this.last, passes: this.passes, sweep: this.sweep, benchmark: this.benchReport }));
    return L.join('\n');
  }

  /** Which side the frame waits on, roughly. */
  private bound(): string {
    const l = this.last;
    if (!l) return '';
    const vsync = l.p50 > 15.5 && l.p50 < 17.8 && l.p95 < 20;
    if (vsync) return 'holding 60 fps';
    if (l.gpu !== null && l.gpu > l.cpu * 1.2) return 'GPU-bound';
    if (l.gpu !== null && l.cpu > l.gpu * 1.2) return 'CPU-bound';
    return l.gpu === null ? 'no GPU timing: compare cpu with the frame time' : 'CPU and GPU about even';
  }

  // ---- the card

  show(): void {
    if (!this.card) this.build();
    this.card!.style.display = 'block';
    this.draw();
  }

  hide(): void {
    if (this.card) this.card.style.display = 'none';
  }

  private build(): void {
    const style = document.createElement('style');
    style.textContent = `
      #td-diag { position: fixed; left: max(10px, env(safe-area-inset-left)); bottom: max(10px, env(safe-area-inset-bottom)); z-index: 4;
        width: min(780px, calc(100vw - 20px)); max-height: 68vh; overflow: auto; box-sizing: border-box; padding: 8px 10px;
        background: #0b1016ee; color: #dfe6ee; border: 1px solid #ffffff22; border-radius: 8px; font: 11px/1.35 ui-monospace, monospace; }
      #td-diag pre { margin: 6px 0 0; white-space: pre; }
      #td-diag .bar { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; font: 12px system-ui, sans-serif; }
      #td-diag .td-sel { background: #1d2733cc; color: #e8edf3; border: 1px solid #ffffff2a; border-radius: 6px; padding: 4px 6px; font: inherit; cursor: pointer; }
      #td-diag textarea { width: 100%; height: 120px; margin-top: 6px; font: 10px ui-monospace, monospace; background: #000; color: #cfe; }
    `;
    document.head.appendChild(style);
    const card = document.createElement('div');
    card.id = 'td-diag';
    const opts = BENCH_TARGETS.map((t) => `<option value="${t}">${t === 'All' ? 'Target: All' : `Target: ${t}`}</option>`).join('');
    card.innerHTML = `<div class="bar"><b>Diagnostics</b><span style="flex:1"></span>
      <select class="td-sel" data-a="target" title="Which preset suite to benchmark">${opts}</select><button class="td-btn" data-a="bench">Run benchmark</button><button class="td-btn" data-a="base" style="display:none">Save baseline</button><button class="td-btn" data-a="sweep">Run sweep</button><button class="td-btn" data-a="copy">Copy report</button><button class="td-btn" data-a="close">✕</button></div>
      <pre></pre>`;
    card.querySelector<HTMLElement>('[data-a=close]')!.onclick = () => this.hide();
    const targetSel = card.querySelector<HTMLSelectElement>('[data-a=target]')!;
    targetSel.value = this.benchTarget;
    targetSel.onchange = () => { this.benchTarget = targetSel.value as BenchTarget; };
    const benchBtn = card.querySelector<HTMLButtonElement>('[data-a=bench]')!;
    const baseBtn = card.querySelector<HTMLButtonElement>('[data-a=base]')!;
    benchBtn.onclick = () => { this.onBenchClick?.(this.benchTarget); };
    baseBtn.onclick = () => {
      if (!this.benchReport) return;
      if (loadBaseline()?.timestamp === this.benchReport.timestamp) {
        clearBaseline();
        this.benchStatus = 'baseline cleared';
      } else {
        this.benchStatus = saveBaseline(this.benchReport) ? 'saved as baseline' : 'could not save baseline';
      }
      this.draw();
    };
    const sweepBtn = card.querySelector<HTMLButtonElement>('[data-a=sweep]')!;
    sweepBtn.onclick = () => {
      if (sweepBtn.textContent === 'Cancel') { this.cancel = true; return; }
      sweepBtn.textContent = 'Cancel';
      this.runSweep().finally(() => { sweepBtn.textContent = 'Run sweep'; });
    };
    card.querySelector<HTMLElement>('[data-a=copy]')!.onclick = () => {
      const text = this.report();
      let ta = card.querySelector('textarea');
      if (!ta) { ta = document.createElement('textarea'); ta.readOnly = true; card.appendChild(ta); }
      ta.value = text;
      navigator.clipboard?.writeText(text).then(() => { this.sweepState = 'report copied'; this.draw(); }, () => { ta!.select(); });
    };
    document.body.appendChild(card);
    this.card = card;
    this.body = card.querySelector('pre');
  }

  private draw(): void {
    if (!this.body || this.card?.style.display === 'none') return;
    const l = this.last;
    const L: string[] = [];
    const env = this.environment();
    L.push(`${env.backend} · ${typeof env.adapter === 'object' ? Object.values(env.adapter as object).filter(Boolean).join(' / ') : env.adapter}${env.featureLevel ? ' · ' + env.featureLevel : ''} · ${env.drawingBuffer}`);
    if (l) {
      L.push(`frame ${f1(l.frameMs)} ms  p95 ${f1(l.p95)}  max ${f1(l.max)}  slow ${l.slow}/${l.frames}  · ${this.bound()}`);
      L.push(`cpu ${f1(l.cpu)} (logic ${f1(l.cpuLogic)}, render ${f1(l.cpu - l.cpuLogic)})  gpu ${f1(l.gpu)}  pipelines ${l.pipelines} (+${l.newPipelines})`);
    } else L.push('measuring…');
    L.push('');
    L.push('pass'.padEnd(44) + 'gpu'.padStart(7) + 'cpu'.padStart(7) + 'draws'.padStart(7));
    for (const p of this.passes.slice(0, 24)) L.push(p.label.slice(0, 43).padEnd(44) + f1(p.gpu).padStart(7) + f1(p.cpu).padStart(7) + p.draws.toFixed(0).padStart(7));
    if (this.sweepState) L.push('', `sweep: ${this.sweepState}`);
    if (this.sweep.length > 1) {
      const base = this.sweep[0];
      const rows = this.sweep.slice(1).map((r) => ({ r, saves: base.gpu !== null && r.gpu !== null ? base.gpu - r.gpu : base.frameMs - r.frameMs }))
        .sort((a, b) => b.saves - a.saves);
      L.push(`baseline frame ${f1(base.frameMs)} cpu ${f1(base.cpu)} gpu ${f1(base.gpu)}`);
      for (const { r, saves } of rows) L.push(`${(r.key + ' → ' + r.to).slice(0, 34).padEnd(35)} saves ${f1(saves).padStart(6)}   frame ${f1(r.frameMs)} gpu ${f1(r.gpu)}`);
    }
    const targetSel = this.card?.querySelector<HTMLSelectElement>('[data-a=target]');
    const running = !!this.isBenchRunning?.();
    if (targetSel) {
      targetSel.value = this.benchTarget;
      targetSel.disabled = running;
    }
    const benchBtn = this.card?.querySelector<HTMLButtonElement>('[data-a=bench]');
    if (benchBtn) benchBtn.textContent = running ? 'Cancel bench' : 'Run benchmark';
    const baseBtn = this.card?.querySelector<HTMLButtonElement>('[data-a=base]');
    if (baseBtn) {
      baseBtn.style.display = this.benchReport ? '' : 'none';
      const isCur = this.benchReport && loadBaseline()?.timestamp === this.benchReport.timestamp;
      baseBtn.textContent = isCur ? 'Clear baseline' : 'Save baseline';
    }
    if (this.benchStatus) L.push('', `benchmark: ${this.benchStatus}`);
    if (this.benchReport) {
      L.push('', formatBenchReport(this.benchReport));
    }
    this.body.textContent = L.join('\n');
  }
}
