/**
 * GPU timing with EXT_disjoint_timer_query_webgl2. Sections are timed one after another (WebGL cannot nest timer
 * queries) and read back a few frames later, when the GPU has finished them. Where the extension is missing
 * (usual on phones and Safari) `supported` is false and every call does nothing.
 */
import * as THREE from 'three';

interface Ext { TIME_ELAPSED_EXT: number; GPU_DISJOINT_EXT: number }

export class GpuTimer {
  readonly supported: boolean;
  /** Smoothed milliseconds per section, and their sum. */
  readonly ms = new Map<string, number>();
  total = 0;
  private gl: WebGL2RenderingContext;
  private ext: Ext | null;
  private free: WebGLQuery[] = [];
  private pending: { q: WebGLQuery; label: string; frame: number }[] = [];
  private open: string | null = null;
  private frame = 0;
  private frameSums = new Map<number, Map<string, number>>();

  constructor(renderer: THREE.WebGLRenderer) {
    this.gl = renderer.getContext() as WebGL2RenderingContext;
    this.ext = this.gl.getExtension('EXT_disjoint_timer_query_webgl2') as Ext | null;
    this.supported = !!this.ext;
  }

  begin(label: string): void {
    if (!this.ext || this.open) return;
    const q = this.free.pop() ?? this.gl.createQuery();
    if (!q) return;
    this.gl.beginQuery(this.ext.TIME_ELAPSED_EXT, q);
    this.pending.push({ q, label, frame: this.frame });
    this.open = label;
  }

  end(): void {
    if (!this.ext || !this.open) return;
    this.gl.endQuery(this.ext.TIME_ELAPSED_EXT);
    this.open = null;
  }

  /** Call once a frame, after the frame's sections: collects finished queries. */
  poll(): void {
    this.frame++;
    if (!this.ext) return;
    const gl = this.gl;
    // A disjoint event (power state change, context switch) invalidates everything in flight.
    const disjoint = gl.getParameter(this.ext.GPU_DISJOINT_EXT) as boolean;
    while (this.pending.length) {
      const p = this.pending[0];
      if (!gl.getQueryParameter(p.q, gl.QUERY_RESULT_AVAILABLE)) break;
      const ns = gl.getQueryParameter(p.q, gl.QUERY_RESULT) as number;
      this.pending.shift();
      this.free.push(p.q);
      if (disjoint) continue;
      let sums = this.frameSums.get(p.frame);
      if (!sums) this.frameSums.set(p.frame, (sums = new Map()));
      sums.set(p.label, (sums.get(p.label) ?? 0) + ns / 1e6);
    }
    // A frame is complete once none of its queries are pending: fold it into the smoothed figures.
    for (const [f, sums] of this.frameSums) {
      if (this.pending.some((p) => p.frame === f)) continue;
      this.frameSums.delete(f);
      for (const k of new Set([...this.ms.keys(), ...sums.keys()])) {
        const prev = this.ms.get(k);
        const v = sums.get(k) ?? 0;
        this.ms.set(k, prev === undefined ? v : prev * 0.9 + v * 0.1);
      }
      this.total = [...this.ms.values()].reduce((a, b) => a + b, 0);
    }
    // Never let a stuck query grow the list without bound.
    if (this.pending.length > 64) {
      for (const p of this.pending.splice(0, this.pending.length - 64)) gl.deleteQuery(p.q);
    }
  }

  /** "main 7.1 · pre 0.4 · env 0.0" */
  breakdown(): string {
    return [...this.ms].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v.toFixed(1)}`).join(' · ');
  }
}
