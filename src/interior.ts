/**
 * Classical lakeside study pavilion with D8 Cubemap / Ray-Box Interior Mapping & Rain-on-Glass:
 *  - Stonework (plinth, pilasters, recessed sill, cornice, stepped roof) merges straight into `world.ts`'s
 *    single `stonework` draw call (0 extra stone draw calls!).
 *  - Positioned beside the east plaza edge facing `-Z` (directly visible from the opening plaza view and
 *    clear of all lamps, showcase objects, and the lake shore).
 *  - The recessed window pane (1 draw call) casts a ray per pixel into a virtual 3D room box projected onto
 *    the Nano Banana candlelit tavern/study interior atlas (`interior-tavern.webp`), behind zero-parallax
 *    wrought-iron mullions, with animated monotonic rain droplets, sliding gravity streaks, frosted
 *    condensation blur, and droplet refraction driven by the Wetness (`rain`) slider.
 */
import * as THREE from 'three/webgpu';
import {
  cameraPosition, cameraViewMatrix, clamp, dFdx, dFdy, dot, float, floor, Fn, fract, If, length, max, min, mix,
  normalWorldGeometry, normalize, positionWorld, pow, sin, smoothstep, step, texture, uniform, uv as uvNode, vec2, vec3, vec4,
} from 'three/tsl';

type N = any; // eslint-disable-line @typescript-eslint/no-explicit-any

/** Pavilion centre & footprint flush beside the east plaza kerb, facing south (-Z) toward the main view. */
export const PAVILION = {
  x: 14.65,
  z: 3.8,
  widthX: 4.5,
  depthZ: 2.8,
  winW: 2.6,
  winH: 2.3,
  winYOff: 1.88, // above PLAZA_TOP
} as const;

export interface PavilionInterior {
  windowMesh: THREE.Mesh;
  material: THREE.MeshStandardNodeMaterial;
  uniforms: {
    uTime: { value: number };
    uWet: { value: number };
    uNight: { value: number };
    uInterior: { value: number };
  };
}

/**
 * Append the pavilion's classical travertine stonework into `world.ts`'s merged `stoneParts` list
 * (0 extra draw calls; inherits world-triplanar travertine ashlar & D5 micro-detail automatically).
 */
export function addPavilionStonework(
  addStone: (geo: THREE.BufferGeometry, x: number, y: number, z: number, shared?: boolean) => void,
  plazaTop: number,
): void {
  const cx = PAVILION.x;
  const cz = PAVILION.z;
  const frontZ = cz - PAVILION.depthZ * 0.5; // 2.40 (south facade facing -Z toward camera)
  const backZ = cz + PAVILION.depthZ * 0.5;  // 5.20
  const hWall = 3.55;

  // Grounded plinth foundation (extends below plaza into surrounding terrain)
  addStone(new THREE.BoxGeometry(PAVILION.widthX + 0.36, 1.05, PAVILION.depthZ + 0.36), cx, plazaTop - 0.2, cz);

  // Rear wall (+Z) & solid west/east side walls
  addStone(new THREE.BoxGeometry(PAVILION.widthX, hWall, 0.45), cx, plazaTop + 0.32 + hWall * 0.5, backZ - 0.225);
  addStone(new THREE.BoxGeometry(0.55, hWall, PAVILION.depthZ), cx - PAVILION.widthX * 0.5 + 0.275, plazaTop + 0.32 + hWall * 0.5, cz);
  addStone(new THREE.BoxGeometry(0.55, hWall, PAVILION.depthZ), cx + PAVILION.widthX * 0.5 - 0.275, plazaTop + 0.32 + hWall * 0.5, cz);

  // South facade (-Z) framing around the 2.6 × 2.3 m recessed window opening
  const sideW = (PAVILION.widthX - PAVILION.winW) * 0.5; // 0.95 m piers each side
  addStone(new THREE.BoxGeometry(sideW, hWall, 0.42), cx - PAVILION.winW * 0.5 - sideW * 0.5, plazaTop + 0.32 + hWall * 0.5, frontZ + 0.21);
  addStone(new THREE.BoxGeometry(sideW, hWall, 0.42), cx + PAVILION.winW * 0.5 + sideW * 0.5, plazaTop + 0.32 + hWall * 0.5, frontZ + 0.21);
  // Lower apron wall & projecting window sill below window
  const sillTop = plazaTop + PAVILION.winYOff - PAVILION.winH * 0.5;
  const apronH = Math.max(0.3, sillTop - (plazaTop + 0.32));
  addStone(new THREE.BoxGeometry(PAVILION.winW + 0.16, apronH, 0.44), cx, plazaTop + 0.32 + apronH * 0.5, frontZ + 0.21);
  addStone(new THREE.BoxGeometry(PAVILION.winW + 0.36, 0.14, 0.56), cx, sillTop - 0.04, frontZ + 0.14);
  // Upper lintel above window
  const lintelBot = plazaTop + PAVILION.winYOff + PAVILION.winH * 0.5;
  const lintelH = Math.max(0.35, plazaTop + 0.32 + hWall - lintelBot);
  addStone(new THREE.BoxGeometry(PAVILION.winW + 0.24, lintelH, 0.46), cx, lintelBot + lintelH * 0.5, frontZ + 0.21);

  // Decorative front classical pilasters flanking the window
  for (const sgn of [-1, 1]) {
    const px = cx + sgn * (PAVILION.winW * 0.5 + 0.34);
    addStone(new THREE.BoxGeometry(0.44, hWall - 0.15, 0.22), px, plazaTop + 0.32 + (hWall - 0.15) * 0.5, frontZ - 0.06);
    addStone(new THREE.BoxGeometry(0.54, 0.22, 0.30), px, plazaTop + 0.42, frontZ - 0.08);
    addStone(new THREE.BoxGeometry(0.54, 0.22, 0.30), px, plazaTop + 0.32 + hWall - 0.18, frontZ - 0.08);
  }

  // Projecting classical cornice & stepped stone hipped roof cap
  const roofBase = plazaTop + 0.32 + hWall;
  addStone(new THREE.BoxGeometry(PAVILION.widthX + 0.54, 0.24, PAVILION.depthZ + 0.54), cx, roofBase + 0.12, cz);
  addStone(new THREE.BoxGeometry(PAVILION.widthX + 0.12, 0.24, PAVILION.depthZ + 0.12), cx, roofBase + 0.36, cz);
  addStone(new THREE.BoxGeometry(PAVILION.widthX - 0.55, 0.24, PAVILION.depthZ - 0.55), cx, roofBase + 0.60, cz);
}

/** Deterministic 2D hash for rain droplet cells. */
const rainHash = Fn(([p]: [N]): N => {
  const q: N = fract((p as N).mul(vec2(123.34, 345.45))).toVar();
  q.addAssign(dot(q, q.add(34.345)));
  return fract(q.x.mul(q.y));
}).setLayout({ name: 'rainGlassHash', type: 'float', inputs: [{ name: 'p', type: 'vec2' }] });

/**
 * Sliding raindrop layer (BigWings / TLOU2 monotonic droplet timing):
 * returns `vec3(dropOffsetX, dropOffsetY, trailWipeMask)`.
 * Note: WGSL requires `edge0 < edge1` in `smoothstep`, so every inverted ramp uses `1 - smoothstep(lo, hi, x)`.
 */
const slidingDropLayer = Fn(([uvIn, tIn, scaleX, scaleY]: [N, N, N, N]): N => {
  const aspect = vec2(scaleX, scaleY);
  const uv: N = (uvIn as N).mul(aspect).toVar();
  uv.y.addAssign((tIn as N).mul(0.28));
  const id: N = floor(uv).toVar();
  const gv: N = fract(uv).sub(0.5).toVar();

  const n: N = (rainHash(id) as N).toVar();
  const tt: N = (tIn as N).add(n.mul(6.2831)).toVar();

  // Sinuous horizontal wander as droplet runs down glass (avoid pow(neg, 6) which is NaN in WGSL!)
  const w: N = (uvIn as N).y.mul(10.0);
  const sw: N = sin(w).toVar();
  const sw2: N = sw.mul(sw).toVar();
  const sw6: N = sw2.mul(sw2).mul(sw2);
  const x: N = n.sub(0.5).mul(0.72).toVar();
  x.addAssign(float(0.4).sub(x.abs()).mul(sin(w.mul(3.0)).mul(sw6).mul(0.45)));

  // Monotonic sawtooth-like vertical glide (accelerates, sticks briefly, glides)
  const y: N = sin(tt.add(sin(tt.add(sin(tt).mul(0.5))))).mul(-0.42).toVar();
  y.subAssign(gv.x.sub(x).mul(gv.x.sub(x)));

  const dropPos: N = gv.sub(vec2(x, y)).div(vec2(1.0, 1.85)).toVar();
  const drop: N = float(1.0).sub(smoothstep(0.025, 0.058, length(dropPos))).toVar();

  // Glistening trail of tiny micro-beads left above the moving drop
  const trailPos: N = gv.sub(vec2(x, (tIn as N).mul(0.28))).toVar();
  trailPos.y.assign(fract(trailPos.y.mul(8.0)).sub(0.5).div(8.0));
  const trail: N = float(1.0).sub(smoothstep(0.012, 0.034, length(trailPos))).toVar();
  const aboveDrop: N = smoothstep(-0.05, 0.05, gv.y.sub(y));
  const belowTop: N = float(1.0).sub(smoothstep(y, float(0.5), gv.y));
  const fogTrail: N = aboveDrop.mul(belowTop).toVar();
  trail.mulAssign(fogTrail);
  fogTrail.mulAssign(float(1.0).sub(smoothstep(0.025, 0.065, gv.x.sub(x).abs())));

  const mask: N = clamp(drop.add(trail.mul(0.55)), 0.0, 1.0);
  const offs: N = dropPos.mul(drop).add(trailPos.mul(trail.mul(0.5))).mul(vec2(1.0, 1.85));
  return vec3(offs.x, offs.y, clamp(fogTrail.add(mask), 0.0, 1.0));
}).setLayout({
  name: 'slidingDropLayer',
  type: 'vec3',
  inputs: [
    { name: 'uvIn', type: 'vec2' },
    { name: 'tIn', type: 'float' },
    { name: 'scaleX', type: 'float' },
    { name: 'scaleY', type: 'float' },
  ],
});

/** Static micro-beads swelling & fading monotonically across the glass pane. */
const staticDropLayer = Fn(([uvIn, tIn]: [N, N]): N => {
  const uv: N = (uvIn as N).mul(vec2(26.0, 22.0)).toVar();
  const id: N = floor(uv).toVar();
  const gv: N = fract(uv).sub(0.5).toVar();
  const h: N = (rainHash(id) as N).toVar();
  const h2: N = (rainHash(id.add(vec2(17.3, 41.7))) as N).toVar();
  const pos: N = vec2(h.sub(0.5).mul(0.55), h2.sub(0.5).mul(0.55));
  const phase: N = fract((tIn as N).mul(0.06).add(h));
  const life: N = smoothstep(0.0, 0.12, phase).mul(float(1.0).sub(smoothstep(0.65, 1.0, phase)));
  const d: N = gv.sub(pos);
  const bead: N = float(1.0).sub(smoothstep(0.08, 0.22, length(d))).mul(life);
  return vec3(d.x.mul(bead), d.y.mul(bead), bead);
}).setLayout({
  name: 'staticDropLayer',
  type: 'vec3',
  inputs: [
    { name: 'uvIn', type: 'vec2' },
    { name: 'tIn', type: 'float' },
  ],
});

/** Build the recessed pavilion glass mesh with D8 ray–box interior mapping & animated rain on glass. */
export function buildPavilionInterior(
  scene: THREE.Scene,
  interiorTex: THREE.DataTexture,
  plazaTop: number,
): PavilionInterior {
  const uTime = uniform(0);
  const uWet = uniform(0.35);
  const uNight = uniform(0);
  const uInterior = uniform(1);

  const mat = new THREE.MeshStandardNodeMaterial({
    color: 0x101418,
    roughness: 0.08,
    metalness: 0.05,
  });
  mat.name = 'pavilion window (D8 interior + rain)';

  const uv0 = uvNode();
  // Zero-parallax wrought-iron window muntin bars (2×2 paned casement) so 3D parallax behind them pops!
  const bx = min(uv0.x.sub(0.5).abs(), min(uv0.x, float(1.0).sub(uv0.x)));
  const by = min(uv0.y.sub(0.5).abs(), min(uv0.y, float(1.0).sub(uv0.y)));
  const barMask = float(1.0).sub(smoothstep(0.015, 0.023, min(bx, by))).toVar('wBarMask');

  // Rain-on-glass evaluation inside a single `Fn` returning `vec4(dropNrm.x, dropNrm.y, wipeMask, mist)`.
  const rainData = Fn(() => {
    const uv = uvNode().toVar();
    const wetStr = smoothstep(0.04, 0.85, uWet).mul(uInterior).toVar();
    const dropNrm = vec2(0.0).toVar();
    const wipeMask = float(0.0).toVar();
    If(wetStr.greaterThan(0.005), () => {
      const tSlow = uTime.mul(0.85);
      const l1 = slidingDropLayer(uv, tSlow, float(7.5), float(3.0)).toVar();
      const l2 = slidingDropLayer(uv.add(vec2(0.37, 0.19)), tSlow.mul(0.72), float(11.5), float(4.2)).toVar();
      const st = staticDropLayer(uv, uTime).toVar();
      dropNrm.assign(l1.xy.mul(1.85).add(l2.xy.mul(1.25)).add(st.xy.mul(0.55)).mul(wetStr));
      wipeMask.assign(clamp(max(max(l1.z, l2.z.mul(0.85)), st.z.mul(0.7)), 0.0, 1.0));
    });
    const mist = wetStr.mul(float(1.0).sub(wipeMask.mul(0.92))).mul(0.65);
    return vec4(dropNrm.x, dropNrm.y, wipeMask, mist);
  })().toVar('wRainData');

  const dropNrm = rainData.xy;
  const mist = rainData.w;

  // Ray–box interior mapping emissive pass (single `Fn` returning `vec3`)
  const interiorEmissive = Fn(() => {
    const uv = uvNode().toVar();
    const wp = positionWorld.toVar();
    const V = normalize(wp.sub(cameraPosition)).toVar();
    const nw = normalize(normalWorldGeometry).toVar();
    const ndv = clamp(dot(nw, V.negate()), 0.0, 1.0).toVar();

    // Pane rotated Math.PI around Y → faces -Z (south):
    // local right (+u) = -X, local up (+v) = +Y, inward room depth (+z_room) = +Z
    const ro = vec3(uv.x.mul(2.0).sub(1.0), uv.y.mul(2.0).sub(1.0), float(0.0)).toVar();
    // Refract view ray through curved rain droplets on glass
    const rd = normalize(vec3(V.x.negate().add(dropNrm.x.mul(1.9)), V.y.add(dropNrm.y.mul(1.9)), max(V.z, 0.04))).toVar();

    const roomDepth = float(1.45);
    const camF = float(1.34); // maps back wall [-1,1] onto [0.26..0.74] of interior-tavern.webp

    const sgnX = step(0.0, rd.x).mul(2.0).sub(1.0);
    const sgnY = step(0.0, rd.y).mul(2.0).sub(1.0);
    const safeX = sgnX.mul(max(rd.x.abs(), 1e-4));
    const safeY = sgnY.mul(max(rd.y.abs(), 1e-4));
    const safeZ = max(rd.z, 1e-4);

    const tX = sgnX.sub(ro.x).div(safeX);
    const tY = sgnY.sub(ro.y).div(safeY);
    const tZ = roomDepth.sub(ro.z).div(safeZ);
    const tHit = min(min(tX, tY), tZ).toVar();

    const hitP = ro.add(rd.mul(tHit)).toVar();
    const proj = camF.div(camF.add(max(hitP.z, 0.0))).toVar();
    const atlasUv = clamp(hitP.xy.mul(proj).mul(0.5).add(0.5), 0.004, 0.996).toVar();

    // Frosted condensation blur via 5-tap disk filter with explicit gradients (100% WGSL + GLSL uniform-safe)
    const rBlur = mist.mul(0.011).toVar();
    const adx = dFdx(atlasUv).toVar(), ady = dFdy(atlasUv).toVar();
    const c0 = texture(interiorTex, atlasUv).grad(adx, ady).rgb;
    const roomCol = c0.toVar();
    If(rBlur.greaterThan(0.0008), () => {
      const c1 = texture(interiorTex, clamp(atlasUv.add(vec2(rBlur, rBlur.mul(0.5))), 0.004, 0.996)).grad(adx, ady).rgb;
      const c2 = texture(interiorTex, clamp(atlasUv.add(vec2(rBlur.negate(), rBlur.mul(0.5))), 0.004, 0.996)).grad(adx, ady).rgb;
      const c3 = texture(interiorTex, clamp(atlasUv.add(vec2(rBlur.mul(0.5), rBlur.negate())), 0.004, 0.996)).grad(adx, ady).rgb;
      const c4 = texture(interiorTex, clamp(atlasUv.add(vec2(rBlur.mul(-0.5), rBlur.negate())), 0.004, 0.996)).grad(adx, ady).rgb;
      roomCol.assign(c0.mul(0.24).add(c1.add(c2).add(c3).add(c4).mul(0.19)));
    });

    // Living warm candlelight glow & gentle flicker
    const flicker = float(1.0).add(sin(uTime.mul(5.7)).mul(0.035)).add(sin(uTime.mul(13.1)).mul(0.02));
    const roomBoost = mix(1.75, 2.85, uNight).mul(flicker);
    const depthShade = float(1.0).sub(smoothstep(0.0, 2.2, hitP.z).mul(0.16));
    const interiorLit = mix(roomCol.mul(roomBoost).mul(depthShade), vec3(0.45, 0.50, 0.58), mist.mul(0.22));

    const fresnel = float(0.05).add(float(0.95).mul(pow(float(1.0).sub(ndv), 4.5)));
    const glassTrans = float(1.0).sub(fresnel.mul(0.68)).mul(float(1.0).sub(barMask));
    return interiorLit.mul(glassTrans).mul(uInterior);
  })();

  // Perturbed view-space normal for crisp specular glints on rain droplets + flat muntin frame
  const dropWorldN = normalize(vec3(dropNrm.x.mul(-4.5), dropNrm.y.mul(4.5), float(-1.0)));
  const finalWorldN = normalize(mix(dropWorldN, vec3(0, 0, -1), barMask));

  mat.colorNode = vec4(mix(vec3(0.04, 0.05, 0.06), vec3(0.10, 0.09, 0.08), barMask), 1.0);
  mat.emissiveNode = interiorEmissive;
  mat.normalNode = normalize(cameraViewMatrix.mul(vec4(finalWorldN, 0)).xyz);
  mat.roughnessNode = mix(mix(0.04, 0.34, mist), 0.58, barMask);
  mat.userData.reflectivity = float(0.45);

  const geo = new THREE.PlaneGeometry(PAVILION.winW + 0.04, PAVILION.winH + 0.04);
  const windowMesh = new THREE.Mesh(geo, mat);
  windowMesh.rotation.y = Math.PI; // faces -Z (south, straight toward HOME_CAM and plaza)
  windowMesh.position.set(PAVILION.x, plazaTop + PAVILION.winYOff, PAVILION.z - PAVILION.depthZ * 0.5 + 0.24);
  windowMesh.receiveShadow = true;
  windowMesh.name = 'pavilion window';
  scene.add(windowMesh);

  return {
    windowMesh,
    material: mat,
    uniforms: { uTime, uWet, uNight, uInterior },
  };
}
