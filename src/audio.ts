/**
 * v0.21.0 — Procedural Spatial Web Audio Soundscape (100% synthesized via Web Audio API, 0 audio downloads):
 *  - Muted by default until the user clicks the top-bar `🔇 Audio` / `🔊 Audio` toggle (browser autoplay safe).
 *  - Real-time procedural layers driven dynamically by scene weather & camera 3D distance:
 *    1. Valley wind (pink-shaped noise through a wind-swept resonant filter)
 *    2. Rushing mountain stream rapids (spatial falloff from the eastern creek)
 *    3. Lapping alpine lake waves (slow swell-modulated water noise near the lake shore)
 *    4. Crackling lakeside campfire (warm low rumble + crisp randomized ember pops)
 *    5. Rain patter (high-frequency droplet hiss driven by live wetness/rain)
 *  - **Underwater acoustic muffle:** automatically drops a master lowpass filter to `380 Hz` when submerged!
 */
import * as THREE from 'three/webgpu';
import { LAKE, streamInfoAt } from './world';

export interface Soundscape {
  readonly enabled: boolean;
  toggle(): boolean;
  update(opts: {
    cameraPos: THREE.Vector3;
    wind: number;
    rain: number;
    fireIntensity: number;
    campfireOn: boolean;
    streamOn: boolean;
    underwater: number;
    time: number;
  }): void;
  dispose(): void;
}

function makeNoiseBuffer(ctx: AudioContext, seconds: number, pink: boolean): AudioBuffer {
  const len = Math.floor(ctx.sampleRate * seconds);
  const buf = ctx.createBuffer(1, len, ctx.sampleRate);
  const d = buf.getChannelData(0);
  let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
  for (let i = 0; i < len; i++) {
    const w = Math.random() * 2 - 1;
    if (pink) {
      b0 = 0.99886 * b0 + w * 0.0555179;
      b1 = 0.99332 * b1 + w * 0.0750759;
      b2 = 0.96900 * b2 + w * 0.1538520;
      b3 = 0.86650 * b3 + w * 0.3104856;
      b4 = 0.55000 * b4 + w * 0.5329522;
      b5 = -0.7616 * b5 - w * 0.0168980;
      d[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362) * 0.055;
      b6 = w * 0.115926;
    } else {
      d[i] = w * 0.35;
    }
  }
  return buf;
}

export function buildSoundscape(): Soundscape {
  let ctx: AudioContext | null = null;
  let enabled = false;
  let master: GainNode | null = null;
  let uwFilter: BiquadFilterNode | null = null;
  let windGain: GainNode | null = null, windFilter: BiquadFilterNode | null = null;
  let streamGain: GainNode | null = null;
  let lakeGain: GainNode | null = null;
  let fireGain: GainNode | null = null;
  let rainGain: GainNode | null = null;
  let nextCrackle = 0;

  function init(): void {
    if (ctx) return;
    const AC = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AC) return;
    ctx = new AC();

    master = ctx.createGain();
    master.gain.value = 0;
    uwFilter = ctx.createBiquadFilter();
    uwFilter.type = 'lowpass';
    uwFilter.frequency.value = 18000;
    uwFilter.Q.value = 0.7;
    uwFilter.connect(master);
    master.connect(ctx.destination);

    const pinkBuf = makeNoiseBuffer(ctx, 4.0, true);
    const whiteBuf = makeNoiseBuffer(ctx, 3.0, false);

    const makeLoop = (buf: AudioBuffer, type: BiquadFilterType, freq: number, q: number): [GainNode, BiquadFilterNode] => {
      const src = ctx!.createBufferSource();
      src.buffer = buf;
      src.loop = true;
      const flt = ctx!.createBiquadFilter();
      flt.type = type;
      flt.frequency.value = freq;
      flt.Q.value = q;
      const g = ctx!.createGain();
      g.gain.value = 0;
      src.connect(flt);
      flt.connect(g);
      g.connect(uwFilter!);
      src.start();
      return [g, flt];
    };

    [windGain, windFilter] = makeLoop(pinkBuf, 'bandpass', 340, 1.4);
    [streamGain] = makeLoop(whiteBuf, 'bandpass', 1450, 0.75);
    [lakeGain] = makeLoop(pinkBuf, 'lowpass', 580, 0.8);
    [fireGain] = makeLoop(pinkBuf, 'lowpass', 240, 1.0);
    [rainGain] = makeLoop(whiteBuf, 'highpass', 3200, 0.5);
  }

  function triggerCrackle(intensity: number): void {
    if (!ctx || !uwFilter || intensity < 0.02) return;
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(1400 + Math.random() * 2400, now);
    osc.frequency.exponentialRampToValueAtTime(180, now + 0.022);
    g.gain.setValueAtTime(Math.min(0.18, intensity * 0.14), now);
    g.gain.exponentialRampToValueAtTime(0.0001, now + 0.025);
    osc.connect(g);
    g.connect(uwFilter);
    osc.start(now);
    osc.stop(now + 0.028);
  }

  return {
    get enabled() { return enabled; },
    toggle() {
      init();
      enabled = !enabled;
      if (ctx && master) {
        if (enabled && ctx.state === 'suspended') void ctx.resume();
        const now = ctx.currentTime;
        master.gain.cancelScheduledValues(now);
        master.gain.setTargetAtTime(enabled ? 0.55 : 0.0, now, 0.12);
      }
      return enabled;
    },
    update(opts) {
      if (!enabled || !ctx || !uwFilter || !windGain || !windFilter || !streamGain || !lakeGain || !fireGain || !rainGain) return;
      const now = ctx.currentTime;
      const p = opts.cameraPos;

      // Underwater acoustic muffle (18 kHz dry -> 380 Hz submerged)
      const cutoff = 18000 * Math.pow(380 / 18000, Math.max(0, Math.min(1, opts.underwater)));
      uwFilter.frequency.setTargetAtTime(cutoff, now, 0.08);

      // 1. Valley wind
      const gust = 0.72 + 0.28 * Math.sin(opts.time * 0.42) * Math.cos(opts.time * 0.19);
      windFilter.frequency.setTargetAtTime(220 + opts.wind * 260 * gust, now, 0.15);
      windGain.gain.setTargetAtTime(Math.min(0.45, 0.05 + opts.wind * 0.14 * gust) * (1 - opts.underwater * 0.8), now, 0.15);

      // 2. Mountain stream spatial proximity
      const stDist = streamInfoAt(p.x, p.z).dist;
      const stGain = opts.streamOn ? Math.min(0.42, 0.42 / (1 + stDist * stDist * 0.008)) : 0;
      streamGain.gain.setTargetAtTime(stGain, now, 0.12);

      // 3. Lake shore lapping waves
      const lakeEdgeDist = Math.max(0, Math.hypot(p.x - LAKE.x, (p.z - LAKE.z) * 0.8) - LAKE.r);
      const swell = 0.65 + 0.35 * Math.sin(opts.time * 1.15);
      const lkGain = Math.min(0.34, 0.30 / (1 + lakeEdgeDist * lakeEdgeDist * 0.005)) * swell;
      lakeGain.gain.setTargetAtTime(lkGain, now, 0.15);

      // 4. Campfire rumble + random ember crackle pops around (9.5, 0.7, 17.5)
      const fireDist = Math.hypot(p.x - 9.5, p.y - 0.7, p.z - 17.5);
      const fireAtt = opts.campfireOn ? (opts.fireIntensity / (1 + fireDist * fireDist * 0.018)) : 0;
      fireGain.gain.setTargetAtTime(Math.min(0.45, fireAtt * 0.35), now, 0.1);
      if (fireAtt > 0.05 && opts.time > nextCrackle && opts.underwater < 0.3) {
        triggerCrackle(fireAtt);
        nextCrackle = opts.time + 0.08 + Math.random() * 0.32;
      }

      // 5. Rain patter
      const rnGain = Math.max(0, opts.rain - 0.12) * 0.24 * (1 - opts.underwater * 0.85);
      rainGain.gain.setTargetAtTime(rnGain, now, 0.15);
    },
    dispose() {
      if (ctx) { void ctx.close(); ctx = null; }
    },
  };
}
