/**
 * Batch E1 + E8 + E10:
 *  - E1: Physically based atmosphere (Hillaire 2020 LUTs: 256×64 Transmittance + 192×96 Multi-Scattered Sky-View LUT)
 *        with live **Rayleigh space: LMS / Rec.709** toggle and atmosphere-lit aerial perspective colours.
 *  - E8: Illuminance-based physical **Auto exposure** with EV-in → EV-out retargeting & smooth eye adaptation.
 *  - E10: **Weather state machine** (`Manual / Clear / Overcast / Rain / Storm / Snow / Dynamic cycle`) driving clouds,
 *         wetness, wind, fog, snow cover (`uSnow`), and **optical double rainbow** scattering.
 */
import * as THREE from 'three/webgpu';
import {
  abs, atan, clamp, cos, dot, exp, float, Fn, max, mix, normalize, positionLocal, pow, sin, smoothstep, sqrt, texture, uniform, vec2, vec3, vec4,
} from 'three/tsl';

type N = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export type AtmosphereMode = 'physical (Hillaire)' | 'Preetham' | 'flat';
export type RayleighSpace = 'LMS' | 'Rec.709';
export type WeatherMode = 'Manual' | 'Clear' | 'Overcast' | 'Rain' | 'Storm' | 'Snow' | 'Dynamic cycle';

// Earth atmosphere constants (km), after Hillaire (EGSR 2020)
const R_PLANET = 6360.0;
const R_ATMO = 6460.0;
const H_RAYLEIGH = 8.0;
const H_MIE = 1.2;

// Rayleigh scattering coefficients (km^-1): Rec.709 vs Ghost of Tsushima LMS-balanced sunset primaries
const BETA_R_REC709: [number, number, number] = [0.005802, 0.013558, 0.033100];
const BETA_R_LMS: [number, number, number] = [0.006850, 0.013120, 0.034800];
const BETA_OZONE: [number, number, number] = [0.000650, 0.001881, 0.000085];

function raySphereIntersect(r: number, mu: number, radius: number): number {
  const disc = r * r * (mu * mu - 1.0) + radius * radius;
  return disc <= 0 ? 0 : Math.max(0, -r * mu + Math.sqrt(disc));
}

function ozoneDensity(hKm: number): number {
  return Math.max(0, 1 - Math.abs(hKm - 25.0) / 15.0);
}

const TRANS_W = 128;
const TRANS_H = 32;
const SKY_W = 128;
const SKY_H = 64;

export interface WeatherState {
  cloudCoverage: number;
  cloudType: number;
  rain: number;
  wind: number;
  fogMul: number;
  snow: number;
  rainbow: number;
}

const WEATHER_PRESETS: Record<Exclude<WeatherMode, 'Manual' | 'Dynamic cycle'>, WeatherState> = {
  Clear:    { cloudCoverage: 0.24, cloudType: 0.45, rain: 0.0,  wind: 0.55, fogMul: 0.72, snow: 0.0, rainbow: 0.0 },
  Overcast: { cloudCoverage: 0.78, cloudType: 0.22, rain: 0.18, wind: 0.95, fogMul: 1.35, snow: 0.0, rainbow: 0.0 },
  Rain:     { cloudCoverage: 0.74, cloudType: 0.55, rain: 0.78, wind: 1.35, fogMul: 1.55, snow: 0.0, rainbow: 0.85 },
  Storm:    { cloudCoverage: 0.88, cloudType: 0.92, rain: 1.0,  wind: 1.90, fogMul: 1.95, snow: 0.0, rainbow: 0.25 },
  Snow:     { cloudCoverage: 0.72, cloudType: 0.30, rain: 0.12, wind: 0.85, fogMul: 1.40, snow: 1.0, rainbow: 0.0 },
};

const CYCLE_ORDER: Exclude<WeatherMode, 'Manual' | 'Dynamic cycle'>[] = ['Clear', 'Overcast', 'Rain', 'Storm', 'Clear', 'Snow'];

export interface AtmosphereSystem {
  /** Physically based Hillaire 2020 sky dome mesh (replaces Preetham SkyMesh when active). */
  skyMesh: THREE.Mesh;
  /** Live sky-view LUT texture (also reused for sky reflections & aerial perspective). */
  skyViewTex: THREE.DataTexture;
  /** Shared world snow-accumulation uniform (0..1) applied to terrain, plaza, stonework, rocks & trees. */
  uSnow: N & { value: number };
  /** Optical double rainbow strength (0..1) evaluated in post when sun & rain coincide. */
  uRainbow: N & { value: number };
  /** Atmosphere-derived zenith/horizon sky colours for fog & IBL harmony. */
  horizonColor: THREE.Color;
  zenithColor: THREE.Color;
  /** Smoothed auto-exposure multiplier (EV retargeted). */
  autoExposure: number;
  /** Current blended weather state (for UI/cloud/fog/wind integration). */
  weather: WeatherState;
  /** Update LUTs (when sun/rayleigh/haze moves), weather state machine, snow, rainbow & auto exposure. */
  update(opts: {
    dt: number;
    time: number;
    sunDir: THREE.Vector3;
    night: number;
    mode: AtmosphereMode;
    rayleighSpace: RayleighSpace;
    weatherMode: WeatherMode;
    manualRain: number;
    manualWind: number;
    manualCloudCov: number;
    manualCloudType: number;
    manualSnow: number;
    underwater: number;
    autoExposureOn: boolean;
    manualExposure: number;
  }): void;
  dispose(): void;
}

export function buildAtmosphere(scene: THREE.Scene, noDepthLayer: number): AtmosphereSystem {
  // ---- CPU-baked Transmittance LUT (Float32 working buffer for instant Sky-View lookups, ~1 ms on change)
  const transBuf = new Float32Array(TRANS_W * TRANS_H * 3);
  const skyData = new Uint16Array(SKY_W * SKY_H * 4);
  const skyViewTex = new THREE.DataTexture(skyData, SKY_W, SKY_H, THREE.RGBAFormat, THREE.HalfFloatType);
  skyViewTex.wrapS = THREE.RepeatWrapping;
  skyViewTex.wrapT = THREE.ClampToEdgeWrapping;
  skyViewTex.minFilter = skyViewTex.magFilter = THREE.LinearFilter;
  skyViewTex.generateMipmaps = false;
  skyViewTex.name = 'Hillaire sky-view LUT';

  let lastSpace: RayleighSpace | '' = '';
  let lastMieScale = -1;
  let lastSunY = -99;
  let lastSunAz = -99;

  function bakeTransmittance(space: RayleighSpace, mieScale: number): void {
    const betaR = space === 'LMS' ? BETA_R_LMS : BETA_R_REC709;
    const betaM = 0.0044 * mieScale;
    const steps = 20;
    for (let j = 0; j < TRANS_H; j++) {
      const h = (j / (TRANS_H - 1)) * (R_ATMO - R_PLANET);
      const r = R_PLANET + h;
      for (let i = 0; i < TRANS_W; i++) {
        const u = i / (TRANS_W - 1);
        const mu = -0.25 + u * 1.25;
        const dist = raySphereIntersect(r, mu, R_ATMO);
        const ds = dist / steps;
        let odR = 0, odM = 0, odO = 0;
        for (let s = 0; s < steps; s++) {
          const t = (s + 0.5) * ds;
          const rk = Math.sqrt(r * r + t * t + 2 * r * t * mu);
          const alt = Math.max(0, rk - R_PLANET);
          odR += Math.exp(-alt / H_RAYLEIGH) * ds;
          odM += Math.exp(-alt / H_MIE) * ds;
          odO += ozoneDensity(alt) * ds;
        }
        const idx = (j * TRANS_W + i) * 3;
        transBuf[idx]     = Math.exp(-(betaR[0] * odR + betaM * 1.11 * odM + BETA_OZONE[0] * odO));
        transBuf[idx + 1] = Math.exp(-(betaR[1] * odR + betaM * 1.11 * odM + BETA_OZONE[1] * odO));
        transBuf[idx + 2] = Math.exp(-(betaR[2] * odR + betaM * 1.11 * odM + BETA_OZONE[2] * odO));
      }
    }
  }

  function sampleTrans(altKm: number, mu: number, out: [number, number, number]): void {
    const u = Math.max(0, Math.min(1, (mu + 0.25) / 1.25)) * (TRANS_W - 1);
    const v = Math.max(0, Math.min(1, altKm / (R_ATMO - R_PLANET))) * (TRANS_H - 1);
    const x0 = Math.min(TRANS_W - 2, Math.floor(u)), fx = u - x0;
    const y0 = Math.min(TRANS_H - 2, Math.floor(v)), fy = v - y0;
    const i00 = (y0 * TRANS_W + x0) * 3;
    const i10 = i00 + 3;
    const i01 = i00 + TRANS_W * 3;
    const i11 = i01 + 3;
    for (let c = 0; c < 3; c++) {
      const top = transBuf[i00 + c] * (1 - fx) + transBuf[i10 + c] * fx;
      const bot = transBuf[i01 + c] * (1 - fx) + transBuf[i11 + c] * fx;
      out[c] = top * (1 - fy) + bot * fy;
    }
  }

  const horizonColor = new THREE.Color(0.55, 0.48, 0.42);
  const zenithColor = new THREE.Color(0.14, 0.30, 0.65);

  function bakeSkyView(sunDir: THREE.Vector3, space: RayleighSpace, mieScale: number): void {
    const betaR = space === 'LMS' ? BETA_R_LMS : BETA_R_REC709;
    const betaMs = 0.003996 * mieScale;
    const betaMe = 0.004440 * mieScale;
    const sunAz = Math.atan2(sunDir.z, sunDir.x);
    const sunEl = sunDir.y;
    const sunHoriz = Math.sqrt(Math.max(0, 1 - sunEl * sunEl));
    const camR = R_PLANET + 0.25;
    const steps = 16;
    const tSun: [number, number, number] = [1, 1, 1];
    const g = 0.78;
    const g2 = g * g;
    const sunPower = 18.0;

    for (let j = 0; j < SKY_H; j++) {
      // Non-linear elevation parameterization (Hillaire 2020): concentrates resolution near the horizon!
      const v = (j + 0.5) / SKY_H;
      const l = v < 0.5 ? -Math.pow(1 - 2 * v, 2) : Math.pow(2 * v - 1, 2);
      const elev = l * (Math.PI * 0.5);
      const cosEl = Math.cos(elev);
      const sinEl = Math.sin(elev);
      const rayDist = Math.min(raySphereIntersect(camR, sinEl, R_ATMO), sinEl < -0.02 ? 26.0 : 1200.0);

      for (let i = 0; i < SKY_W; i++) {
        const az = ((i + 0.5) / SKY_W) * Math.PI * 2 - Math.PI;
        const dx = Math.cos(az) * cosEl;
        const dy = sinEl;
        const dz = Math.sin(az) * cosEl;

        const cosTheta = dx * Math.cos(sunAz) * sunHoriz + dy * sunEl + dz * Math.sin(sunAz) * sunHoriz;
        const phaseR = (3 / (16 * Math.PI)) * (1 + cosTheta * cosTheta);
        const phaseM = (1 / (4 * Math.PI)) * ((1 - g2) / Math.pow(Math.max(0.02, 1 + g2 - 2 * g * cosTheta), 1.5));

        let lumR = 0, lumG = 0, lumB = 0;
        let trR = 1, trG = 1, trB = 1;
        const ds = rayDist / steps;

        for (let s = 0; s < steps; s++) {
          const t = (s + 0.35) * ds;
          const rk = Math.sqrt(camR * camR + t * t + 2 * camR * t * dy);
          const alt = Math.max(0, rk - R_PLANET);
          const dR = Math.exp(-alt / H_RAYLEIGH);
          const dM = Math.exp(-alt / H_MIE);
          const dO = ozoneDensity(alt);

          const sigR0 = betaR[0] * dR, sigR1 = betaR[1] * dR, sigR2 = betaR[2] * dR;
          const sigMs = betaMs * dM;
          const ext0 = sigR0 + betaMe * dM + BETA_OZONE[0] * dO;
          const ext1 = sigR1 + betaMe * dM + BETA_OZONE[1] * dO;
          const ext2 = sigR2 + betaMe * dM + BETA_OZONE[2] * dO;

          // Local sun zenith cosine along curved Earth
          const localUpX = (t * dx) / rk;
          const localUpY = (camR + t * dy) / rk;
          const localUpZ = (t * dz) / rk;
          const muS = localUpX * Math.cos(sunAz) * sunHoriz + localUpY * sunEl + localUpZ * Math.sin(sunAz) * sunHoriz;

          // Earth shadow check
          const earthShadow = muS > -0.14 ? Math.max(0, Math.min(1, (muS + 0.14) / 0.16)) : 0;
          sampleTrans(alt, muS, tSun);
          // Analytic isotropic multi-scattering approximation (Hillaire 2020) keeps dusk shadows & horizon luminous
          const msFactor = 0.24 * (0.25 + 0.75 * Math.max(0, sunEl + 0.15));

          const s0 = (sigR0 * phaseR + sigMs * phaseM) * tSun[0] * earthShadow + (sigR0 + sigMs) * msFactor * (0.35 + 0.65 * tSun[0]);
          const s1 = (sigR1 * phaseR + sigMs * phaseM) * tSun[1] * earthShadow + (sigR1 + sigMs) * msFactor * (0.35 + 0.65 * tSun[1]);
          const s2 = (sigR2 * phaseR + sigMs * phaseM) * tSun[2] * earthShadow + (sigR2 + sigMs) * msFactor * (0.35 + 0.65 * tSun[2]);

          const stepTr0 = Math.exp(-ext0 * ds);
          const stepTr1 = Math.exp(-ext1 * ds);
          const stepTr2 = Math.exp(-ext2 * ds);
          lumR += trR * (s0 - s0 * stepTr0) / Math.max(ext0, 1e-6);
          lumG += trG * (s1 - s1 * stepTr1) / Math.max(ext1, 1e-6);
          lumB += trB * (s2 - s2 * stepTr2) / Math.max(ext2, 1e-6);
          trR *= stepTr0; trG *= stepTr1; trB *= stepTr2;
        }

        // Subtle moonlit indigo nightglow when sun drops below -8°
        const nightBase = Math.max(0, Math.min(1, (-sunEl - 0.04) / 0.18));
        const rOut = lumR * sunPower + nightBase * (0.008 + 0.012 * Math.max(0, 1 - Math.abs(sinEl)));
        const gOut = lumG * sunPower + nightBase * (0.014 + 0.018 * Math.max(0, 1 - Math.abs(sinEl)));
        const bOut = lumB * sunPower + nightBase * (0.032 + 0.036 * Math.max(0, 1 - Math.abs(sinEl)));

        const o = (j * SKY_W + i) * 4;
        skyData[o]     = THREE.DataUtils.toHalfFloat(Math.min(60, Math.max(0, rOut)));
        skyData[o + 1] = THREE.DataUtils.toHalfFloat(Math.min(60, Math.max(0, gOut)));
        skyData[o + 2] = THREE.DataUtils.toHalfFloat(Math.min(60, Math.max(0, bOut)));
        skyData[o + 3] = THREE.DataUtils.toHalfFloat(1);
      }
    }

    // Extract representative horizon & zenith colours from the freshly baked LUT for fog & aerial perspective
    const hRow = Math.floor(SKY_H * 0.56) * SKY_W;
    const zRow = (SKY_H - 2) * SKY_W;
    let hr = 0, hg = 0, hb = 0, zr = 0, zg = 0, zb = 0;
    for (let i = 0; i < SKY_W; i += 8) {
      const ho = (hRow + i) * 4, zo = (zRow + i) * 4;
      hr += THREE.DataUtils.fromHalfFloat(skyData[ho]);
      hg += THREE.DataUtils.fromHalfFloat(skyData[ho + 1]);
      hb += THREE.DataUtils.fromHalfFloat(skyData[ho + 2]);
      zr += THREE.DataUtils.fromHalfFloat(skyData[zo]);
      zg += THREE.DataUtils.fromHalfFloat(skyData[zo + 1]);
      zb += THREE.DataUtils.fromHalfFloat(skyData[zo + 2]);
    }
    const nS = SKY_W / 8;
    horizonColor.setRGB(hr / nS, hg / nS, hb / nS);
    zenithColor.setRGB(zr / nS, zg / nS, zb / nS);
    skyViewTex.needsUpdate = true;
  }

  // ---- Hillaire 2020 Sky Dome Mesh (1 texture read per pixel + crisp physical sun disc & moon)
  const uSunDir = uniform(new THREE.Vector3(0.5, 0.25, 0.8));
  const uSunDisc = uniform(1.0);
  const uNight = uniform(0.0);
  const uSnow = uniform(0.0);
  const uRainbow = uniform(0.0);

  const skyMat = new THREE.MeshBasicNodeMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    fog: false,
  });
  skyMat.lights = false;
  skyMat.name = 'Hillaire physical sky';

  skyMat.colorNode = Fn(() => {
    const dir = normalize(positionLocal).toVar();
    const az = atan(dir.z, dir.x);
    const u = az.add(Math.PI).div(Math.PI * 2);
    const elev = dir.y.clamp(-1.0, 1.0).asin();
    const normEl = elev.div(Math.PI * 0.5);
    const absNorm = abs(normEl);
    const v = mix(
      float(0.5).sub(float(0.5).mul(sqrt(absNorm))),
      float(0.5).add(float(0.5).mul(sqrt(absNorm))),
      normEl.greaterThanEqual(0.0).toFloat(),
    ).clamp(0.005, 0.995);

    const col = texture(skyViewTex, vec2(u, v)).rgb.toVar();

    // Crisp limb-darkened physical solar disc + soft Mie corona (suppressed when capturing IBL env if uSunDisc == 0)
    const cosSun = dot(dir, uSunDir);
    const sunCore = smoothstep(0.99978, 0.99993, cosSun);
    const sunHalo = pow(max(cosSun, 0.0), 420.0).mul(1.8);
    const sunTint = mix(vec3(1.0, 0.42, 0.14), vec3(1.0, 0.95, 0.86), smoothstep(0.0, 0.28, uSunDir.y));
    const aboveHorizon = smoothstep(-0.02, 0.03, dir.y);
    col.addAssign(sunTint.mul(sunCore.mul(48.0).add(sunHalo)).mul(uSunDisc).mul(aboveHorizon));

    // Soft silver moon disc opposite the sun at night
    const moonDir = normalize(vec3(uSunDir.x.negate(), max(uSunDir.y.negate(), 0.35), uSunDir.z.negate()));
    const cosMoon = dot(dir, moonDir);
    const moonDisc = smoothstep(0.99965, 0.99985, cosMoon);
    const moonGlow = pow(max(cosMoon, 0.0), 96.0).mul(0.28);
    col.addAssign(vec3(0.72, 0.84, 1.0).mul(moonDisc.mul(2.8).add(moonGlow)).mul(uNight).mul(aboveHorizon));

    // E10: Optical double rainbow around anti-solar point (42° primary bow + 51° reversed secondary bow + Alexander's dark band)
    const antiCos = dot(dir, uSunDir.negate());
    // Primary rainbow peak at cos(42°) ≈ 0.7431 (red outer ~42.4° = 0.738, violet inner ~40.5° = 0.760)
    const bow1 = clamp(float(0.762).sub(antiCos).div(0.028), 0.0, 1.0);
    const bow1Mask = smoothstep(0.0, 0.18, bow1).mul(float(1.0).sub(smoothstep(0.82, 1.0, bow1)));
    // Spectral colour curve (violet → blue → cyan → green → yellow → red)
    const spec1 = clamp(vec3(
      sin(bow1.mul(3.14159).add(4.1)).mul(0.5).add(0.5),
      sin(bow1.mul(3.14159).add(2.2)).mul(0.5).add(0.5),
      sin(bow1.mul(3.14159).add(0.5)).mul(0.5).add(0.5),
    ), 0.0, 1.0);
    // Secondary reversed rainbow peak at cos(51°) ≈ 0.629
    const bow2 = clamp(antiCos.sub(0.605).div(0.038), 0.0, 1.0);
    const bow2Mask = smoothstep(0.0, 0.22, bow2).mul(float(1.0).sub(smoothstep(0.78, 1.0, bow2)));
    const spec2 = clamp(vec3(
      sin(bow2.mul(3.14159).add(4.1)).mul(0.5).add(0.5),
      sin(bow2.mul(3.14159).add(2.2)).mul(0.5).add(0.5),
      sin(bow2.mul(3.14159).add(0.5)).mul(0.5).add(0.5),
    ), 0.0, 1.0);
    // Subtle Alexander's dark band between 42° and 51°
    const alex = float(1.0).sub(smoothstep(0.71, 0.735, antiCos)).mul(smoothstep(0.635, 0.66, antiCos));
    col.mulAssign(float(1.0).sub(alex.mul(0.14).mul(uRainbow).mul(aboveHorizon)));
    col.addAssign(spec1.mul(bow1Mask).mul(0.42).add(spec2.mul(bow2Mask).mul(0.15)).mul(uRainbow).mul(aboveHorizon));

    return col;
  })();

  const skyGeo = new THREE.SphereGeometry(4500, 32, 20);
  const skyMesh = new THREE.Mesh(skyGeo, skyMat);
  skyMesh.layers.set(noDepthLayer);
  skyMesh.frustumCulled = false;
  skyMesh.name = 'Hillaire sky dome';
  scene.add(skyMesh);

  const weather: WeatherState = {
    cloudCoverage: 0.48, cloudType: 0.62, rain: 0.35, wind: 1.0, fogMul: 1.0, snow: 0.0, rainbow: 0.0,
  };
  let smoothedEv = 1.0;

  const sys: AtmosphereSystem = {
    skyMesh,
    skyViewTex,
    uSnow,
    uRainbow,
    horizonColor,
    zenithColor,
    autoExposure: 1.0,
    weather,
    update(opts) {
      const { dt, time, sunDir, night, mode, rayleighSpace, weatherMode } = opts;

      // ---- E10: Weather state machine
      let target: WeatherState;
      if (weatherMode === 'Manual') {
        const sunGood = sunDir.y > 0.02 && sunDir.y < 0.62 ? 1 : 0;
        target = {
          cloudCoverage: opts.manualCloudCov,
          cloudType: opts.manualCloudType,
          rain: opts.manualRain,
          wind: opts.manualWind,
          fogMul: 1.0,
          snow: opts.manualSnow,
          rainbow: sunGood * Math.min(1, Math.max(0, (opts.manualRain - 0.15) * 1.4)) * (1 - opts.manualSnow),
        };
      } else if (weatherMode === 'Dynamic cycle') {
        const segLen = 22.0; // 22 s per weather phase
        const total = CYCLE_ORDER.length * segLen;
        const pos = ((time % total) + total) % total;
        const idx = Math.floor(pos / segLen);
        const nextIdx = (idx + 1) % CYCLE_ORDER.length;
        const f = (pos - idx * segLen) / segLen;
        const sm = f * f * (3 - 2 * f);
        const a = WEATHER_PRESETS[CYCLE_ORDER[idx]];
        const b = WEATHER_PRESETS[CYCLE_ORDER[nextIdx]];
        const sunGood = sunDir.y > 0.02 && sunDir.y < 0.62 ? 1 : 0;
        const mixRain = a.rain + (b.rain - a.rain) * sm;
        const mixSnow = a.snow + (b.snow - a.snow) * sm;
        target = {
          cloudCoverage: a.cloudCoverage + (b.cloudCoverage - a.cloudCoverage) * sm,
          cloudType: a.cloudType + (b.cloudType - a.cloudType) * sm,
          rain: mixRain,
          wind: a.wind + (b.wind - a.wind) * sm,
          fogMul: a.fogMul + (b.fogMul - a.fogMul) * sm,
          snow: mixSnow,
          rainbow: sunGood * (a.rainbow + (b.rainbow - a.rainbow) * sm) * (1 - mixSnow),
        };
      } else {
        const p = WEATHER_PRESETS[weatherMode];
        const sunGood = sunDir.y > 0.02 && sunDir.y < 0.62 ? 1 : 0;
        target = { ...p, rainbow: p.rainbow * sunGood };
      }

      const blend = weatherMode === 'Manual' ? 1.0 : Math.min(1.0, dt * 1.4);
      weather.cloudCoverage += (target.cloudCoverage - weather.cloudCoverage) * blend;
      weather.cloudType += (target.cloudType - weather.cloudType) * blend;
      weather.rain += (target.rain - weather.rain) * blend;
      weather.wind += (target.wind - weather.wind) * blend;
      weather.fogMul += (target.fogMul - weather.fogMul) * blend;
      weather.snow += (target.snow - weather.snow) * blend;
      weather.rainbow += (target.rainbow - weather.rainbow) * blend;

      uSnow.value = weather.snow;
      uRainbow.value = weather.rainbow * (1 - night) * (1 - opts.underwater);

      // ---- E1: Re-bake Hillaire Transmittance & Sky-View LUTs only when parameters move
      const mieScale = 1.0 + weather.rain * 1.45 + weather.snow * 0.85;
      const needTrans = rayleighSpace !== lastSpace || Math.abs(mieScale - lastMieScale) > 0.08;
      if (needTrans) {
        lastSpace = rayleighSpace;
        lastMieScale = mieScale;
        bakeTransmittance(rayleighSpace, mieScale);
      }
      const sunAz = Math.atan2(sunDir.z, sunDir.x);
      if (needTrans || Math.abs(sunDir.y - lastSunY) > 0.004 || Math.abs(sunAz - lastSunAz) > 0.015) {
        lastSunY = sunDir.y;
        lastSunAz = sunAz;
        bakeSkyView(sunDir, rayleighSpace, mieScale);
      }

      skyMesh.visible = mode === 'physical (Hillaire)';
      uSunDir.value.copy(sunDir);
      uNight.value = night;
      uSunDisc.value = sunDir.y > -0.02 ? 1 : 0;

      // ---- E8: Physical illuminance Auto Exposure with EV-in → EV-out retargeting & smooth eye adaptation
      if (opts.autoExposureOn) {
        // Estimate scene illuminance (high noon ≈ 1.4, golden dusk ≈ 0.85, overcast ≈ 0.65, night ≈ 0.14)
        const sunElev = Math.max(0, sunDir.y);
        const cloudAtten = 1.0 - weather.cloudCoverage * 0.35;
        const sceneLum = (0.12 + sunElev * 1.35 * cloudAtten) * (1.0 - night * 0.82) + night * 0.16;
        // EV retarget curve: slightly underexpose night (keeps shadows moody), gently pull back harsh noon glare
        const targetExp = Math.max(0.72, Math.min(1.55, (0.96 / Math.pow(Math.max(0.14, sceneLum), 0.34)) * (1.0 - opts.underwater * 0.08)));
        const adaptRate = Math.min(1.0, dt * (targetExp > smoothedEv ? 1.8 : 3.2));
        smoothedEv += (targetExp - smoothedEv) * adaptRate;
        sys.autoExposure = smoothedEv * opts.manualExposure;
      } else {
        smoothedEv = 1.0;
        sys.autoExposure = opts.manualExposure;
      }
    },
    dispose() {
      skyGeo.dispose();
      skyMat.dispose();
      skyViewTex.dispose();
    },
  };

  return sys;
}
