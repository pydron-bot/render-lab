/**
 * Deterministic benchmark mode: runs a fixed suite of presets, camera paths and times of day, measuring frame time
 * (avg, p50, p95, 1% low, max), CPU time (logic vs render), GPU time, draw calls, triangles and top passes.
 *
 * Designed for repeatable before/after testing across commits, backends (?backend=webgl vs WebGPU) and machines.
 * Triggered from Diagnostics → "Run benchmark", Settings → Benchmark, `?bench` in the URL, or `td.bench()`.
 */
import * as THREE from 'three/webgpu';
import { DEFAULTS, PRESETS, type Settings } from './features';
import type { Diagnostics, PassRow } from './diagnostics';

const BASELINE_KEY = 'renderlab.bench.baseline.v1';

export const BENCH_TARGETS = ['Current', 'Phone', 'Low', 'Medium', 'High', 'Ultra', 'Features', 'All'] as const;
export type BenchTarget = (typeof BENCH_TARGETS)[number];

export interface BenchScenario {
  id: string;
  label: string;
  /** Preset to apply, or null to keep the user's current settings. */
  preset: keyof typeof PRESETS | null;
  overrides?: Partial<Settings>;
  /** Minimum rendered frames to wait after switching settings before measuring (skips pipeline compile stalls). */
  warmFrames: number;
  /** Minimum wall-clock warm-up time after the first rendered frame, ms (lets temporal history settle). */
  warmMs: number;
  /** Measurement window, ms. */
  measureMs: number;
  /** Places the camera and look target for normalized scenario progress u in [0, 1]. */
  pose(u: number, pos: THREE.Vector3, target: THREE.Vector3): void;
}

export interface BenchRow {
  id: string;
  label: string;
  frames: number;
  avgMs: number;
  p50: number;
  p95: number;
  p99: number;
  maxMs: number;
  avgFps: number;
  low1Fps: number;
  slow: number;
  cpuMs: number;
  cpuLogicMs: number;
  cpuRenderMs: number;
  gpuMs: number | null;
  draws: number;
  trisM: number;
  bound: string;
  topCpu: { label: string; cpu: number; draws: number }[];
  topGpu: { label: string; gpu: number; draws: number }[];
}

export interface BenchReport {
  version: string;
  timestamp: string;
  target: BenchTarget;
  env: Record<string, unknown>;
  rows: BenchRow[];
}

export interface BenchHooks {
  s: Settings;
  camera: THREE.PerspectiveCamera;
  controls: { target: THREE.Vector3; enabled: boolean; update(): void };
  diag: Diagnostics;
  applyPreset(overrides: Settings): void;
  getDrawStats(): { draws: number; tris: number };
  onProgress?(status: string): void;
  onDone?(report: BenchReport): void;
}

const START_POS = new THREE.Vector3(9, 5.5, -19);
const START_TGT = new THREE.Vector3(0, 1.6, 4);

const fixedPose = (px: number, py: number, pz: number, tx: number, ty: number, tz: number) =>
  (_u: number, pos: THREE.Vector3, target: THREE.Vector3) => { pos.set(px, py, pz); target.set(tx, ty, tz); };

const orbitPose = (u: number, pos: THREE.Vector3, target: THREE.Vector3) => {
  // Smooth 90° sweep across plaza, colonnade, water, and forest.
  const a = -0.38 + u * 1.55;
  const r = 24.5;
  pos.set(Math.sin(a) * r, 5.2 + Math.sin(u * Math.PI) * 2.2, 4 - Math.cos(a) * r);
  target.set(0, 1.8, 4);
};

/** 4-cardinal 360° sweep around the plaza to compile every material/pipeline before timed scenarios. */
const prewarm360Pose = (u: number, pos: THREE.Vector3, target: THREE.Vector3) => {
  const step = Math.min(3, Math.floor(u * 4));
  const a = step * (Math.PI * 0.5) + 0.35;
  const r = 22.0;
  pos.set(Math.sin(a) * r, 6.0, 2.0 - Math.cos(a) * r);
  target.set(0, 1.8, 2.0);
};

/** Core preset & camera-path scenarios (Phone → Ultra). */
export const BENCH_SCENARIOS: BenchScenario[] = [
  {
    id: 'phone-dusk',
    label: 'Phone · dusk',
    preset: 'Phone',
    overrides: { hour: 17.6, rain: 0.35 },
    warmFrames: 26,
    warmMs: 700,
    measureMs: 2500,
    pose: fixedPose(START_POS.x, START_POS.y, START_POS.z, START_TGT.x, START_TGT.y, START_TGT.z),
  },
  {
    id: 'low-dusk',
    label: 'Low · dusk',
    preset: 'Low',
    overrides: { hour: 17.6, rain: 0.35 },
    warmFrames: 26,
    warmMs: 700,
    measureMs: 2500,
    pose: fixedPose(START_POS.x, START_POS.y, START_POS.z, START_TGT.x, START_TGT.y, START_TGT.z),
  },
  {
    id: 'medium-dusk',
    label: 'Medium · dusk',
    preset: 'Medium',
    overrides: { hour: 17.6, rain: 0.35 },
    warmFrames: 28,
    warmMs: 800,
    measureMs: 2600,
    pose: fixedPose(START_POS.x, START_POS.y, START_POS.z, START_TGT.x, START_TGT.y, START_TGT.z),
  },
  {
    id: 'high-dusk',
    label: 'High · dusk',
    preset: 'High',
    overrides: { hour: 17.6, rain: 0.35 },
    warmFrames: 28,
    warmMs: 900,
    measureMs: 2600,
    pose: fixedPose(START_POS.x, START_POS.y, START_POS.z, START_TGT.x, START_TGT.y, START_TGT.z),
  },
  {
    id: 'ultra-dusk-static',
    label: 'Ultra · dusk (static)',
    preset: 'Ultra',
    overrides: { hour: 17.6, rain: 0.35 },
    warmFrames: 34,
    warmMs: 1100,
    measureMs: 2800,
    pose: fixedPose(START_POS.x, START_POS.y, START_POS.z, START_TGT.x, START_TGT.y, START_TGT.z),
  },
  {
    id: 'ultra-dusk-orbit',
    label: 'Ultra · dusk (orbit)',
    preset: 'Ultra',
    overrides: { hour: 17.6, rain: 0.35 },
    warmFrames: 18,
    warmMs: 600,
    measureMs: 3000,
    pose: orbitPose,
  },
  {
    id: 'ultra-rain-closeup',
    label: 'Ultra · rain POM+SSR',
    preset: 'Ultra',
    overrides: { hour: 17.6, rain: 0.85 },
    warmFrames: 22,
    warmMs: 750,
    measureMs: 2600,
    pose: fixedPose(8.5, 1.6, -9.5, -1.5, 1.8, 9.5),
  },
  {
    id: 'ultra-night',
    label: 'Ultra · night lamps',
    preset: 'Ultra',
    overrides: { hour: 23.0, rain: 0.35 },
    warmFrames: 22,
    warmMs: 800,
    measureMs: 2600,
    pose: fixedPose(START_POS.x, START_POS.y, START_POS.z, START_TGT.x, START_TGT.y, START_TGT.z),
  },
];

/** Dedicated feature-stress scenarios covering volumetric clouds, underwater, GI/SSS, Cinematic DoF, Compute PathTrace & VRS/Instancing. */
export const FEATURE_SCENARIOS: BenchScenario[] = [
  {
    id: 'feat-clouds-sky',
    label: 'Feat · clouds & sky',
    preset: 'Ultra',
    overrides: { hour: 15.2, rain: 0.1, cloudPreset: 'Dramatic cumulus', cloudCoverage: 0.62, cloudCirrus: 0.65 },
    warmFrames: 24,
    warmMs: 800,
    measureMs: 2600,
    pose: fixedPose(4.0, 3.8, -14.0, 18.0, 26.0, 48.0),
  },
  {
    id: 'feat-underwater',
    label: 'Feat · underwater',
    preset: 'Ultra',
    overrides: { hour: 13.8, rain: 0.25 },
    warmFrames: 22,
    warmMs: 700,
    measureMs: 2600,
    pose: fixedPose(2.0, -2.1, 31.5, 12.0, -0.4, 52.0),
  },
  {
    id: 'feat-gi-character',
    label: 'Feat · GI + Burley SSS',
    preset: 'Ultra',
    overrides: { hour: 16.0, rain: 0.35, giMode: 'SSGI + probes', sssMode: 'screen-space (Burley)' },
    warmFrames: 22,
    warmMs: 700,
    measureMs: 2600,
    pose: fixedPose(2.2, 2.0, -10.5, 0.0, 1.5, -5.8),
  },
  {
    id: 'feat-dof-motion',
    label: 'Feat · DoF + motion',
    preset: 'Ultra',
    overrides: { hour: 16.5, rain: 0.2, dof: 'cinematic bokeh', dofFstop: 1.8, motionBlur: true },
    warmFrames: 24,
    warmMs: 750,
    measureMs: 2600,
    pose: fixedPose(7.0, 2.3, -10.8, 9.4, 1.85, -7.8),
  },
  {
    id: 'feat-compute-pt',
    label: 'Feat · Compute PathTr',
    preset: 'Ultra',
    overrides: { hour: 15.0, rain: 0.0, pathTraceRef: 'split screen' },
    warmFrames: 32,
    warmMs: 1100,
    measureMs: 2600,
    pose: fixedPose(-7.0, 2.3, -5.2, -7.0, 1.4, -1.5),
  },
  {
    id: 'feat-cloth-car',
    label: 'Feat · Cloth+IK+Car',
    preset: 'Ultra',
    overrides: { hour: 17.6, rain: 0.35, clothSim: true, characterMode: 'reactive IK', textureGallery: true, carExhibit: true },
    warmFrames: 24,
    warmMs: 750,
    measureMs: 2600,
    pose: fixedPose(12.2, 2.0, -13.0, 16.8, 0.82, -8.6),
  },
  {
    id: 'feat-vrs-instancing',
    label: 'Feat · VRS + 1k inst',
    preset: 'Ultra',
    overrides: { hour: 16.8, rain: 0.25, softwareVrs: true, drawStress: '1000 InstancedMesh' },
    warmFrames: 24,
    warmMs: 750,
    measureMs: 2600,
    pose: fixedPose(-18.0, 8.5, -24.0, -28.0, 1.8, -11.0),
  },
];

/** Build the scenario list for a given benchmark target (safe on phones without touching Ultra). */
export function scenariosForTarget(target: BenchTarget): BenchScenario[] {
  if (target === 'All') return [...BENCH_SCENARIOS, ...FEATURE_SCENARIOS];
  if (target === 'Features') return FEATURE_SCENARIOS;
  if (target === 'Ultra') return BENCH_SCENARIOS.filter((s) => s.preset === 'Ultra');
  if (target === 'Current') {
    return [
      {
        id: 'current-static',
        label: 'Current (static)',
        preset: null,
        warmFrames: 20,
        warmMs: 600,
        measureMs: 3000,
        pose: fixedPose(START_POS.x, START_POS.y, START_POS.z, START_TGT.x, START_TGT.y, START_TGT.z),
      },
      {
        id: 'current-orbit',
        label: 'Current (orbit)',
        preset: null,
        warmFrames: 16,
        warmMs: 500,
        measureMs: 3200,
        pose: orbitPose,
      },
    ];
  }
  const slug = target.toLowerCase();
  return [
    {
      id: `${slug}-dusk`,
      label: `${target} · dusk`,
      preset: target,
      overrides: { hour: 17.6, rain: 0.35 },
      warmFrames: 30,
      warmMs: 800,
      measureMs: 2800,
      pose: fixedPose(START_POS.x, START_POS.y, START_POS.z, START_TGT.x, START_TGT.y, START_TGT.z),
    },
    {
      id: `${slug}-orbit`,
      label: `${target} · dusk (orbit)`,
      preset: target,
      overrides: { hour: 17.6, rain: 0.35 },
      warmFrames: 18,
      warmMs: 600,
      measureMs: 3200,
      pose: orbitPose,
    },
    {
      id: `${slug}-night`,
      label: `${target} · night`,
      preset: target,
      overrides: { hour: 23.0, rain: 0.35 },
      warmFrames: 20,
      warmMs: 700,
      measureMs: 2800,
      pose: fixedPose(START_POS.x, START_POS.y, START_POS.z, START_TGT.x, START_TGT.y, START_TGT.z),
    },
  ];
}

function pct(a: number[], p: number): number {
  if (!a.length) return 0;
  const b = [...a].sort((x, y) => x - y);
  return b[Math.min(b.length - 1, Math.floor(p * b.length))];
}

function classifyBound(p50: number, p95: number, cpu: number, gpu: number | null): string {
  if (p50 > 15.5 && p50 < 17.8 && p95 < 20) return '60fps cap';
  if (gpu !== null && gpu > cpu * 1.2) return 'GPU';
  if (gpu !== null && cpu > gpu * 1.2) return 'CPU';
  return gpu === null ? 'n/a' : 'even';
}

export function loadBaseline(): BenchReport | null {
  try {
    const raw = localStorage.getItem(BASELINE_KEY);
    return raw ? (JSON.parse(raw) as BenchReport) : null;
  } catch {
    return null;
  }
}

export function saveBaseline(report: BenchReport): boolean {
  try {
    localStorage.setItem(BASELINE_KEY, JSON.stringify(report));
    return true;
  } catch {
    return false;
  }
}

export function clearBaseline(): void {
  try { localStorage.removeItem(BASELINE_KEY); } catch { /* ignore */ }
}

const f1 = (v: number | null | undefined) => (v === null || v === undefined || !isFinite(v) ? '–' : v.toFixed(1));
const f0 = (v: number | null | undefined) => (v === null || v === undefined || !isFinite(v) ? '–' : v.toFixed(0));

/** Human-readable text summary (with optional diff against saved baseline). */
export function formatBenchReport(report: BenchReport, baseline: BenchReport | null = loadBaseline()): string {
  const L: string[] = [];
  const env = report.env;
  L.push(`Render Lab benchmark v${report.version} (${report.target ?? 'All'}) — ${report.timestamp}`);
  L.push(`backend ${env.backend} · adapter ${JSON.stringify(env.adapter ?? 'n/a')}${env.featureLevel ? ` · ${env.featureLevel}` : ''}`);
  L.push(`screen ${env.screen} · window ${env.window} · dpr ${env.dpr} · buffer ${env.drawingBuffer} · cores ${env.cores ?? '?'}`);
  L.push('');
  const hdr = 'scenario'.padEnd(23) + 'fps'.padStart(6) + '1%lo'.padStart(6) + 'ms'.padStart(7) + 'p95'.padStart(7)
    + 'max'.padStart(8) + 'cpu'.padStart(6) + 'gpu'.padStart(6) + 'draws'.padStart(6) + 'bound'.padStart(10);
  L.push(hdr);
  for (const r of report.rows) {
    let line = r.label.slice(0, 22).padEnd(23)
      + f1(r.avgFps).padStart(6) + f1(r.low1Fps).padStart(6) + f1(r.avgMs).padStart(7) + f1(r.p95).padStart(7)
      + f1(r.maxMs).padStart(8) + f1(r.cpuMs).padStart(6) + f1(r.gpuMs).padStart(6) + f0(r.draws).padStart(6)
      + r.bound.padStart(10);
    const b = baseline?.rows.find((x) => x.id === r.id);
    if (b && baseline !== report) {
      const df = r.avgFps - b.avgFps;
      const dc = r.cpuMs - b.cpuMs;
      const dg = r.gpuMs !== null && b.gpuMs !== null ? r.gpuMs - b.gpuMs : null;
      line += `   (vs base: ${df >= 0 ? '+' : ''}${df.toFixed(1)} fps, cpu ${dc >= 0 ? '+' : ''}${dc.toFixed(1)}`
        + (dg !== null ? `, gpu ${dg >= 0 ? '+' : ''}${dg.toFixed(1)}` : '') + ')';
    }
    L.push(line);
  }
  const focus = report.rows.find((r) => r.id === 'ultra-dusk-static') ?? report.rows[0];
  const slowest = [...report.rows].sort((a, b) => b.avgMs - a.avgMs)[0];
  const showPassDetails = (row: BenchRow) => {
    if (!row.topCpu.length && !row.topGpu.length) return;
    L.push('');
    L.push(`${row.label} top passes (cpu logic ${f1(row.cpuLogicMs)}ms, render ${f1(row.cpuRenderMs)}ms):`);
    if (row.topCpu.length) L.push('  CPU: ' + row.topCpu.map((p) => `${p.label} ${p.cpu.toFixed(1)}ms (${p.draws.toFixed(0)}d)`).join(' · '));
    if (row.topGpu.length) L.push('  GPU: ' + row.topGpu.map((p) => `${p.label} ${p.gpu.toFixed(1)}ms`).join(' · '));
  };
  if (focus) showPassDetails(focus);
  if (slowest && slowest !== focus) showPassDetails(slowest);
  if (baseline && baseline !== report) {
    L.push('');
    L.push(`baseline: v${baseline.version} (${baseline.timestamp}, ${baseline.env.backend})`);
  }
  return L.join('\n');
}

export class BenchmarkRunner {
  running = false;
  status = '';
  lastReport: BenchReport | null = null;
  private cancelFlag = false;
  private activePose: ((u: number, pos: THREE.Vector3, target: THREE.Vector3) => void) | null = null;
  private poseStart = 0;
  private poseDuration = 1;
  private measuring = false;
  private drawsAcc = 0;
  private trisAcc = 0;
  private sampleFrames = 0;
  private renderedFrames = 0;
  private frameWaiters: (() => void)[] = [];

  constructor(private readonly hooks: BenchHooks) {}

  cancel(): void {
    this.cancelFlag = true;
    const waiters = this.frameWaiters.splice(0);
    for (const w of waiters) w();
  }

  /** Wait until `minFrames` rendered frames AND `minMs` after the first post-switch frame have elapsed. */
  private waitWarmup(minFrames: number, minMs: number): Promise<void> {
    return new Promise((resolve) => {
      const startFrame = this.renderedFrames;
      let steadyStart = 0;
      const check = () => {
        if (this.cancelFlag) { resolve(); return; }
        const doneFrames = this.renderedFrames - startFrame;
        // Start the wall-clock timer AFTER two rendered frames have completed, so preset-switch shader compiles
        // and one-shot probe bakes cannot exhaust the warm-up timer on their own.
        if (doneFrames >= 2 && steadyStart === 0) steadyStart = performance.now();
        if (doneFrames >= minFrames && steadyStart > 0 && performance.now() - steadyStart >= minMs) {
          resolve();
          return;
        }
        this.frameWaiters.push(check);
      };
      this.frameWaiters.push(check);
    });
  }

  /** Wait until at least `minMs` has elapsed and at least `minFrames` frames have been recorded. */
  private waitMeasure(minMs: number, minFrames = 30): Promise<void> {
    return new Promise((resolve) => {
      const startFrame = this.renderedFrames;
      const startTime = performance.now();
      const check = () => {
        if (this.cancelFlag) { resolve(); return; }
        if (this.renderedFrames - startFrame >= minFrames && performance.now() - startTime >= minMs) {
          resolve();
          return;
        }
        this.frameWaiters.push(check);
      };
      this.frameWaiters.push(check);
    });
  }

  /** Called once per frame from the main loop while running; positions camera deterministically and records draw counts. */
  tick(now: number): void {
    if (!this.running) return;
    if (this.activePose) {
      const u = Math.max(0, Math.min(1, (now - this.poseStart) / Math.max(1, this.poseDuration)));
      this.activePose(u, this.hooks.camera.position, this.hooks.controls.target);
      this.hooks.camera.lookAt(this.hooks.controls.target);
      this.hooks.camera.updateMatrixWorld();
    }
  }

  /** Called after rendering each frame while running to advance frame-based waits and accumulate draw counts. */
  afterRender(): void {
    if (!this.running) return;
    this.renderedFrames++;
    if (this.measuring) {
      const st = this.hooks.getDrawStats();
      this.drawsAcc += st.draws;
      this.trisAcc += st.tris;
      this.sampleFrames++;
    }
    if (this.frameWaiters.length) {
      const waiters = this.frameWaiters.splice(0);
      for (const w of waiters) w();
    }
  }

  async run(target: BenchTarget = 'All'): Promise<BenchReport | null> {
    if (this.running) return null;
    const scenarios = scenariosForTarget(target);
    const { s, camera, controls, diag, applyPreset, onProgress, onDone } = this.hooks;
    const savedSettings: Settings = { ...s };
    const savedPos = camera.position.clone();
    const savedTarget = controls.target.clone();
    const savedEnabled = controls.enabled;

    this.running = true;
    this.cancelFlag = false;
    controls.enabled = false;
    const rows: BenchRow[] = [];
    let lastWarmedPreset: string | null = '__none__';

    try {
      for (let i = 0; i < scenarios.length; i++) {
        if (this.cancelFlag) break;
        const sc = scenarios[i];
        this.status = `[${i + 1}/${scenarios.length}] ${sc.label} — warming…`;
        onProgress?.(this.status);

        // Apply deterministic preset + scenario overrides (dynRes, timeFlow, autoRotate forced off).
        const base: Settings = sc.preset ? { ...DEFAULTS, ...PRESETS[sc.preset] } : { ...savedSettings };
        const next: Settings = {
          ...base,
          ...(sc.overrides ?? {}),
          dynRes: false,
          timeFlow: false,
          autoRotate: false,
          view: 'final',
        };
        applyPreset(next);

        // 360° 4-cardinal pre-warm sweep on the first scenario of each preset tier so off-axis meshes
        // (shoreline, car, pavilion, mud, campfire) compile their GPU pipelines BEFORE any timed orbit!
        const presetKey = sc.preset ?? '__current__';
        if (presetKey !== lastWarmedPreset) {
          lastWarmedPreset = presetKey;
          this.status = `[${i + 1}/${scenarios.length}] ${sc.label} — 360° pre-warm…`;
          onProgress?.(this.status);
          this.activePose = prewarm360Pose;
          this.poseStart = performance.now();
          this.poseDuration = 420;
          this.measuring = false;
          await this.waitWarmup(12, 420);
          if (this.cancelFlag) break;
        }

        this.status = `[${i + 1}/${scenarios.length}] ${sc.label} — warming…`;
        onProgress?.(this.status);
        this.activePose = sc.pose;
        this.poseStart = performance.now();
        this.poseDuration = sc.warmMs;
        this.measuring = false;
        await this.waitWarmup(sc.warmFrames, sc.warmMs);
        if (this.cancelFlag) break;

        this.status = `[${i + 1}/${scenarios.length}] ${sc.label} — measuring…`;
        onProgress?.(this.status);

        this.poseStart = performance.now();
        this.poseDuration = sc.measureMs;
        this.drawsAcc = 0;
        this.trisAcc = 0;
        this.sampleFrames = 0;
        this.measuring = true;
        const cap = diag.beginCapture();
        await this.waitMeasure(sc.measureMs);
        this.measuring = false;
        const snap = diag.endCapture(cap);
        if (this.cancelFlag) break;

        const n = Math.max(1, snap.frames);
        const avgMs = snap.frameMs.reduce((a, b) => a + b, 0) / n;
        const p50 = pct(snap.frameMs, 0.5);
        const p95 = pct(snap.frameMs, 0.95);
        const p99 = pct(snap.frameMs, 0.99);
        const maxMs = snap.frameMs.length ? Math.max(...snap.frameMs) : 0;
        const avgFps = avgMs > 0 ? 1000 / avgMs : 0;
        const low1Fps = p99 > 0 ? 1000 / p99 : 0;
        const slow = snap.frameMs.filter((x) => x > 33.4).length;
        const cpuMs = snap.cpu / n;
        const cpuLogicMs = snap.cpuLogic / n;
        const cpuRenderMs = Math.max(0, cpuMs - cpuLogicMs);
        const gpuMs = snap.gpuTotals.length ? snap.gpuTotals.reduce((a, b) => a + b, 0) / snap.gpuTotals.length : null;
        const sf = Math.max(1, this.sampleFrames);
        const draws = this.drawsAcc / sf;
        const trisM = (this.trisAcc / sf) / 1e6;
        const topCpu = [...snap.passes].sort((a, b) => b.cpu - a.cpu).slice(0, 3)
          .map((p: PassRow) => ({ label: p.label, cpu: p.cpu, draws: p.draws }));
        const topGpu = [...snap.passes].filter((p) => p.gpu !== null).sort((a, b) => (b.gpu ?? 0) - (a.gpu ?? 0)).slice(0, 3)
          .map((p: PassRow) => ({ label: p.label, gpu: p.gpu!, draws: p.draws }));

        rows.push({
          id: sc.id,
          label: sc.label,
          frames: snap.frames,
          avgMs, p50, p95, p99, maxMs, avgFps, low1Fps, slow,
          cpuMs, cpuLogicMs, cpuRenderMs, gpuMs,
          draws, trisM,
          bound: classifyBound(p50, p95, cpuMs, gpuMs),
          topCpu, topGpu,
        });
      }

      if (!this.cancelFlag && rows.length) {
        const report: BenchReport = {
          version: __APP_VERSION__,
          timestamp: new Date().toISOString(),
          target,
          env: diag.environment(),
          rows,
        };
        this.lastReport = report;
        this.status = 'benchmark complete';
        onDone?.(report);
        return report;
      }
      this.status = 'benchmark cancelled';
      onProgress?.(this.status);
      return null;
    } finally {
      this.running = false;
      this.measuring = false;
      this.activePose = null;
      applyPreset(savedSettings);
      camera.position.copy(savedPos);
      controls.target.copy(savedTarget);
      controls.enabled = savedEnabled;
      controls.update();
    }
  }
}
