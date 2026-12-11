/**
 * Analytic rain-ripple normal perturbation (Nature plan A4, after Sebastien Lagarde, "Water drop" 2012–2013).
 *
 * Shared by both the lake (`src/water.ts`) and the wet plaza's puddles (`src/world.ts`): two staggered world-space
 * tile octaves of expanding concentric circular wavelets with radial-Gaussian envelopes and quadratic time decay.
 * Zero extra textures, guarded by `If(rain > 0.05)` so dry frames pay zero ALU.
 */
import { clamp, cos, exp, float, floor, Fn, fract, If, length, max, sin, smoothstep, vec2 } from 'three/tsl';
import { fxHash } from './shaderfx';

/** TSL node graphs here mix many node types; typed loosely, checked by building them (both backends). */
type N = any; // eslint-disable-line @typescript-eslint/no-explicit-any

/** Single octave of expanding raindrop rings in world XZ (`scale` = cells per metre). */
function rippleOctave(wxz: N, time: N, rain: N, scale: number, seedOffset: number): N {
  const p = wxz.mul(scale).toVar();
  const cell = floor(p).toVar();
  const f = fract(p).toVar();

  const h1 = fxHash(cell.add(vec2(seedOffset, seedOffset * 1.73))).toVar();
  const h2 = fxHash(cell.mul(1.37).add(vec2(19.1 + seedOffset, 47.3))).toVar();
  const h3 = fxHash(cell.mul(2.11).add(vec2(73.7, 11.9 + seedOffset))).toVar();

  // Only a fraction of cells fire at low rain; nearly all cells fire in heavy rain.
  const active = smoothstep(float(1.02).sub(rain.mul(0.95)), float(1.12).sub(rain.mul(0.95)), h3);
  const center = vec2(0.25, 0.25).add(vec2(h1, h2).mul(0.5));
  const delta = f.sub(center).toVar();
  const d = length(delta).toVar();

  // Expanding ring age in [0, 1).
  const age = fract(time.mul(0.85).add(h1.mul(6.283)).add(h2.mul(3.141))).toVar();
  const radius = age.mul(0.42);
  const distFromFront = d.sub(radius).toVar();

  // Envelope: narrow Gaussian around the expanding crest, smooth fade-in, quadratic fade-out, cell-edge mask.
  const env = exp(distFromFront.mul(distFromFront).negate().mul(170.0))
    .mul(smoothstep(0.0, 0.08, age))
    .mul(float(1).sub(age).mul(float(1).sub(age)))
    .mul(smoothstep(0.48, 0.34, d))
    .mul(active);

  // Slope of sin(distFromFront * k) is cos(distFromFront * k), directed radially outward.
  const slope = cos(distFromFront.mul(52.0)).mul(env);
  const dir = delta.div(max(d, 1e-4));
  return dir.mul(slope);
}

/**
 * Compute world-space 2D rain ripple normal slope `(dH/dx, dH/dz)` at world `(wx, wz)`, faded by distance so distant
 * water/puddles never alias.
 */
export function rainRippleSlope(wxz: N, time: N, rain: N, viewDist: N, maxDist = 28.0): N {
  return Fn(() => {
    const out = vec2(0).toVar();
    If(rain.greaterThan(0.05).and(viewDist.lessThan(maxDist)), () => {
      const distFade = float(1).sub(smoothstep(maxDist * 0.45, maxDist, viewDist));
      const r1 = rippleOctave(wxz, time, rain, 1.85, 0.0);
      const r2 = rippleOctave(wxz.add(vec2(0.37, 0.61)), time.mul(1.13), rain, 2.75, 13.7);
      const strength = clamp(rain, 0, 1).mul(distFade).mul(0.34);
      out.assign(r1.add(r2.mul(0.75)).mul(strength));
    });
    return out;
  })();
}
