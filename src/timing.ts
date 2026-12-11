/**
 * GPU time for the top bar, from WebGPURenderer's timestamp queries (`trackTimestamp`): WebGPU's timestamp-query
 * feature, or EXT_disjoint_timer_query_webgl2 on the WebGL 2 backend. Results arrive a few frames late, so each
 * frame starts a resolve and the smoothed figure follows. Where neither is available (usual on phones and Safari)
 * `supported` is false.
 *
 * For now this is the frame's total. The per-section breakdown (pre / main / env) that the WebGL version had
 * comes back in stage 4 of the WebGPU port (docs/WEBGPU.md).
 */
import * as THREE from 'three/webgpu';

interface Backend { trackTimestamp?: boolean; isWebGPUBackend?: boolean; disjoint?: unknown }

export class GpuTimer {
  readonly supported: boolean;
  /** Smoothed milliseconds per section, and their sum. */
  readonly ms = new Map<string, number>();
  total = 0;
  private busy = false;

  constructor(private renderer: THREE.WebGPURenderer) {
    const b = renderer.backend as unknown as Backend;
    this.supported = !!b.trackTimestamp && (!!b.isWebGPUBackend || !!b.disjoint);
  }

  /** Sections are not split yet (stage 4); kept so the frame loop reads the same. */
  begin(_label: string): void { /* frame total only for now */ }
  end(): void { /* frame total only for now */ }

  /** Call once a frame, after rendering: folds in the last finished frame's GPU time. */
  poll(): void {
    if (!this.supported || this.busy) return;
    this.busy = true;
    this.renderer.resolveTimestampsAsync(THREE.TimestampQuery.RENDER).then((ms) => {
      this.busy = false;
      if (typeof ms !== 'number' || !isFinite(ms) || ms <= 0) return;
      const prev = this.ms.get('frame');
      const v = prev === undefined ? ms : prev * 0.9 + ms * 0.1;
      this.ms.set('frame', v);
      this.total = v;
    }, () => { this.busy = false; });
  }

  /** "frame 7.1" */
  breakdown(): string {
    return [...this.ms].map(([k, v]) => `${k} ${v.toFixed(1)}`).join(' · ') + ' (per-section timing returns in stage 4 of the WebGPU port)';
  }
}
