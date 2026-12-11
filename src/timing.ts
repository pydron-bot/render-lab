/**
 * GPU time for the top bar, from WebGPURenderer's timestamp queries (`trackTimestamp`): WebGPU's timestamp-query
 * feature, or EXT_disjoint_timer_query_webgl2 on the WebGL 2 backend. Where neither is available (usual on phones
 * and Safari) `supported` is false.
 *
 * The renderer times every render pass it records (a scene, a shadow map, a post pass) under its own id, and sums
 * them per frame. `begin(label)` / `end()` note which ids were recorded in between, so after each resolve the
 * frame splits into sections (pre / main / env, as v0.5.0's timer queries did). Results arrive a few frames late;
 * the figures are smoothed.
 */
import * as THREE from 'three/webgpu';

interface Pool { queryOffsets: Map<string, number>; timestamps: Map<string, number> }
interface Backend { trackTimestamp?: boolean; isWebGPUBackend?: boolean; disjoint?: unknown; timestampQueryPool?: Record<string, Pool | null> }

export class GpuTimer {
  readonly supported: boolean;
  /** Smoothed milliseconds per section. */
  readonly ms = new Map<string, number>();
  /** Smoothed milliseconds for the whole frame (every pass, inside a section or not). */
  total = 0;
  private busy = false;
  private label: string | null = null;
  /** Called after each resolve with every timed pass's GPU milliseconds, by timestamp id (diagnostics.ts). */
  onTimes: ((times: Map<string, number>) => void) | null = null;
  /** The section being recorded ('pre', 'main', 'env'), or null between sections. */
  get section(): string | null { return this.label; }
  private before = new Set<string>();
  /** Render-pass ids recorded in each section since the last resolve started. */
  private pending = new Map<string, string[]>();

  constructor(private renderer: THREE.WebGPURenderer) {
    const b = renderer.backend as unknown as Backend;
    this.supported = !!b.trackTimestamp && (!!b.isWebGPUBackend || !!b.disjoint);
  }

  private pool(): Pool | null {
    return (this.renderer.backend as unknown as Backend).timestampQueryPool?.[THREE.TimestampQuery.RENDER] ?? null;
  }

  begin(label: string): void {
    this.label = label;
    if (!this.supported) return;
    this.before = new Set(this.pool()?.queryOffsets.keys() ?? []);
  }

  end(): void {
    const pool = this.pool();
    if (!this.supported || !this.label || !pool) { this.label = null; return; }
    let ids = this.pending.get(this.label);
    if (!ids) this.pending.set(this.label, ids = []);
    for (const uid of pool.queryOffsets.keys()) if (!this.before.has(uid)) ids.push(uid);
    this.label = null;
  }

  /** Call once a frame, after rendering: folds in the frames whose queries have finished. */
  poll(): void {
    if (!this.supported || this.busy) return;
    this.busy = true;
    // This resolve covers the passes recorded so far, so it takes the section lists as they stand.
    const sections = this.pending;
    this.pending = new Map();
    this.renderer.resolveTimestampsAsync(THREE.TimestampQuery.RENDER).then((ms) => {
      this.busy = false;
      if (typeof ms !== 'number' || !isFinite(ms) || ms <= 0) return;
      this.total = this.total ? this.total * 0.9 + ms * 0.1 : ms;
      const times = this.pool()?.timestamps;
      if (!times) return;
      this.onTimes?.(times);
      for (const [label, ids] of sections) {
        // Per frame: the section's passes summed, averaged over the frames they came from.
        let sum = 0;
        const frames = new Set<string>();
        for (const uid of ids) {
          const t = times.get(uid);
          if (t === undefined) continue;
          sum += t;
          frames.add(uid.slice(uid.lastIndexOf(':f')));
        }
        if (!frames.size) continue;
        const v = sum / frames.size, prev = this.ms.get(label);
        this.ms.set(label, prev === undefined ? v : prev * 0.9 + v * 0.1);
      }
    }, () => { this.busy = false; });
  }

  /** "pre 0.4 · main 6.2 · env 0.1" */
  breakdown(): string {
    return [...this.ms].map(([k, v]) => `${k} ${v.toFixed(1)}`).join(' · ');
  }
}
