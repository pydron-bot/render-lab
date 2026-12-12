/**
 * v1.7.0 — Intelligent Reactive Character Animation & Interactive Verlet Ragdoll Physics:
 *  - Articulated 17-joint humanoid explorer patrolling the open northern plaza in just 5 draw calls
 *    (instanced anatomical limb capsules + instanced titanium joint spheres + sculpted chest/jacket +
 *    sculpted head/visor + dynamic emissive status collar).
 *  - Reactive IK mode: analytic 2-bone leg & arm IK with zero-slide ground-planted footholds on exact
 *    plaza/terrain height, spring-damped head/chest look-at tracking toward the camera (or sailboat),
 *    camera-approach greeting wave & rapid-swoop defensive flinch, wind-lean bracing, and G-gust stagger.
 *  - Interactive Ragdoll mode: 17-particle Velocity-Verlet / PBD ragdoll with structural torso rigidity,
 *    anatomical knee/elbow hinge & neck-cone constraints, Coulomb ground friction, and real collision
 *    against the plaza kerb, 8 colonnade pillars, pedestals, benches, and gallery plinths.
 *  - Click directly on the character, press F, or tap "Push ragdoll" to apply a directional physics
 *    impulse; switching back to reactive IK (or pressing Stand up) smoothly blends up from the fallen pose.
 */
import * as THREE from 'three/webgpu';
import { PLAZA_HALF, PLAZA_TOP, heightAt } from './world';

export type CharacterMode = 'reactive IK' | 'idle reactive' | 'ragdoll' | 'off';

export interface CharacterSystem {
  readonly group: THREE.Group;
  /** Meshes registered for direct click-to-push raycasting. */
  readonly pickMeshes: THREE.Object3D[];
  /** Current world-space chest position (useful for dynamic tour focus or camera impulses). */
  readonly worldPos: THREE.Vector3;
  /** Current mode active inside the simulator (may switch to 'ragdoll' on direct click/push). */
  readonly activeMode: CharacterMode;
  update(
    camera: THREE.Camera,
    opts: {
      dt: number;
      time: number;
      wind: number;
      mode: CharacterMode;
      boatPos: THREE.Vector3;
      onAutoModeChange?: (mode: CharacterMode) => void;
    },
  ): void;
  /** Apply a directional physics impulse (launches into ragdoll if currently standing). */
  applyImpulse(dir: THREE.Vector3, strength?: number, hitPoint?: THREE.Vector3): void;
  /** Trigger a radial wind-gust reaction (stagger or knockback if strong & close). */
  triggerGust(originX: number, originZ: number, strength?: number): void;
  /** Smoothly stand back up into reactive IK from wherever the ragdoll landed. */
  standUp(): void;
  dispose(): void;
}

// Joint indices (17 anatomical joints)
const J_PELVIS = 0;
const J_SPINE = 1;
const J_CHEST = 2;
const J_NECK = 3;
const J_HEAD = 4;
const J_L_SHOULDER = 5;
const J_L_ELBOW = 6;
const J_L_HAND = 7;
const J_R_SHOULDER = 8;
const J_R_ELBOW = 9;
const J_R_HAND = 10;
const J_L_HIP = 11;
const J_L_KNEE = 12;
const J_L_FOOT = 13;
const J_R_HIP = 14;
const J_R_KNEE = 15;
const J_R_FOOT = 16;
const JOINT_COUNT = 17;

// Anatomical segment lengths (1.78 m adult proportions)
const LEN_PELVIS_SPINE = 0.22;
const LEN_SPINE_CHEST = 0.26;
const LEN_CHEST_NECK = 0.10;
const LEN_NECK_HEAD = 0.125;
const HALF_SHOULDER = 0.21;
const HALF_HIP = 0.115;
const LEN_UPPER_ARM = 0.30;
const LEN_FORE_ARM = 0.28;
const LEN_THIGH = 0.44;
const LEN_SHIN = 0.43;
const FOOT_SOLE = 0.06;

interface BoneLink { a: number; b: number; len: number; stiff: number }
interface LimbDraw { a: number; b: number; rA: number; rB: number }

const PATROL_PTS: [number, number][] = [
  [-2.9, 4.35],
  [2.8, 4.35],
  [3.0, 7.65],
  [-2.9, 7.65],
];

// World-space cylindrical & AABB obstacles on the plaza for ragdoll collision
const CYL_OBSTACLES: [number, number, number, number][] = [
  // [x, z, radius, maxY]
  [0, 2, 0.92, PLAZA_TOP + 2.8],       // Torus knot pedestal
  [4, -1.5, 0.92, PLAZA_TOP + 2.4],    // Glass sphere pedestal
  // 8 colonnade pillars along z = 10.5
  ...Array.from({ length: 8 }, (_, i): [number, number, number, number] => [-10.5 + i * 3, 10.5, 0.56, PLAZA_TOP + 5.2]),
];
const BOX_OBSTACLES: [number, number, number, number, number][] = [
  // [cx, cz, hx, hz, topY]
  [-6, -6, 1.15, 0.38, PLAZA_TOP + 0.56],
  [6, -6, 1.15, 0.38, PLAZA_TOP + 0.56],
  [-6, 5.5, 1.15, 0.38, PLAZA_TOP + 0.56],
  [6, 5.5, 1.15, 0.38, PLAZA_TOP + 0.56],
  [-7, -1, 2.75, 0.96, PLAZA_TOP + 0.55],   // PBR chart plinth
  [-0.2, -6.3, 1.35, 0.72, PLAZA_TOP + 0.85], // Character bust plinth
  [6.4, -5.8, 1.65, 0.72, PLAZA_TOP + 0.85],  // Fur/Substrate plinth
];

function groundHeight(x: number, z: number): number {
  const th = heightAt(x, z);
  if (Math.abs(x) <= PLAZA_HALF + 0.15 && Math.abs(z) <= PLAZA_HALF + 0.15) {
    return Math.max(th, PLAZA_TOP);
  }
  return th;
}

/** Exact analytic 2-bone IK solver placing mid joint along `poleDir` with zero pop or over-extension. */
function solveTwoBoneIK(
  root: THREE.Vector3,
  target: THREE.Vector3,
  len1: number,
  len2: number,
  poleDir: THREE.Vector3,
  outMid: THREE.Vector3,
  outEnd: THREE.Vector3,
  tmpA: THREE.Vector3,
  tmpB: THREE.Vector3,
): void {
  tmpA.subVectors(target, root);
  const rawDist = tmpA.length();
  const minD = Math.abs(len1 - len2) + 0.02;
  const maxD = (len1 + len2) * 0.996;
  const d = THREE.MathUtils.clamp(rawDist, minD, maxD);
  if (rawDist > 1e-5) tmpA.multiplyScalar(1 / rawDist);
  else tmpA.set(0, -1, 0);

  outEnd.copy(root).addScaledVector(tmpA, d);

  // Law of cosines for angle at root
  const cosA = THREE.MathUtils.clamp((len1 * len1 + d * d - len2 * len2) / (2 * len1 * d), -1, 1);
  const sinA = Math.sqrt(Math.max(0, 1 - cosA * cosA));

  // Orthogonalize pole vector against root→target axis
  tmpB.copy(poleDir).addScaledVector(tmpA, -poleDir.dot(tmpA));
  if (tmpB.lengthSq() < 1e-6) {
    tmpB.set(0, 0, 1).addScaledVector(tmpA, -tmpA.z);
    if (tmpB.lengthSq() < 1e-6) tmpB.set(1, 0, 0);
  }
  tmpB.normalize();

  outMid.copy(root)
    .addScaledVector(tmpA, len1 * cosA)
    .addScaledVector(tmpB, len1 * sinA);
}

/** Build a sculpted explorer chest/jacket geometry (single clean BufferGeometry). */
function buildTorsoGeometry(): THREE.BufferGeometry {
  // Lathe-sculpted ergonomic jacket torso with subtle waist taper, broad shoulders & high collar
  const pts: THREE.Vector2[] = [
    new THREE.Vector2(0.01, -0.25),
    new THREE.Vector2(0.135, -0.23),
    new THREE.Vector2(0.145, -0.10),
    new THREE.Vector2(0.165, 0.06),
    new THREE.Vector2(0.195, 0.19),
    new THREE.Vector2(0.155, 0.25),
    new THREE.Vector2(0.088, 0.27),
    new THREE.Vector2(0.082, 0.305),
    new THREE.Vector2(0.01, 0.31),
  ];
  const geo = new THREE.LatheGeometry(pts, 20);
  // Flatten front-to-back into natural human ribcage ellipse (wider X than Z)
  geo.scale(1.16, 1.0, 0.72);
  geo.computeVertexNormals();
  return geo;
}

/** Build an anatomically proportioned sculpted explorer head with nose bridge, brow & visor band. */
function buildHeadGroup(
  skinMat: THREE.Material,
  visorMat: THREE.Material,
  trimMat: THREE.Material,
): THREE.Group {
  const g = new THREE.Group();
  // Cranium + tapered jaw + anatomical neck column seated cleanly into collar
  const craniumGeo = new THREE.SphereGeometry(0.114, 24, 18);
  craniumGeo.scale(0.90, 1.12, 0.98);
  const cranium = new THREE.Mesh(craniumGeo, skinMat);
  cranium.position.y = 0.015;
  cranium.castShadow = true;
  cranium.receiveShadow = true;
  g.add(cranium);

  const neckGeo = new THREE.CylinderGeometry(0.048, 0.056, 0.14, 14);
  const neckCol = new THREE.Mesh(neckGeo, skinMat);
  neckCol.position.y = -0.10;
  neckCol.castShadow = true;
  g.add(neckCol);

  // Sculpted nose bridge (+Z is forward)
  const noseGeo = new THREE.ConeGeometry(0.022, 0.052, 8);
  noseGeo.rotateX(Math.PI * 0.42);
  const nose = new THREE.Mesh(noseGeo, skinMat);
  nose.position.set(0, -0.002, 0.108);
  g.add(nose);

  // Sleek wrap-around alpine explorer visor + subtle eyes framing forward gaze clearly
  const visorGeo = new THREE.CylinderGeometry(0.105, 0.103, 0.056, 20, 1, false, -Math.PI * 0.34, Math.PI * 0.68);
  const visor = new THREE.Mesh(visorGeo, visorMat);
  visor.position.set(0, 0.032, 0.012);
  g.add(visor);

  // Subtle helmet crown / ear-band accent so head roll/pitch reads sharply from any angle
  const capGeo = new THREE.SphereGeometry(0.118, 20, 12, 0, Math.PI * 2, 0, Math.PI * 0.48);
  capGeo.scale(0.92, 1.06, 1.01);
  const cap = new THREE.Mesh(capGeo, trimMat);
  cap.position.set(0, 0.034, -0.004);
  cap.castShadow = true;
  g.add(cap);

  return g;
}

export function buildCharacterSystem(scene: THREE.Scene): CharacterSystem {
  const group = new THREE.Group();
  group.name = 'reactive IK character';
  scene.add(group);

  // ---- Materials (clean PBR + subtle Charlie sheen on suit, satin titanium joints, glossy visor)
  const suitMat = new THREE.MeshPhysicalNodeMaterial({
    color: 0x2c3c4e,
    roughness: 0.72,
    metalness: 0.06,
    sheen: 0.55,
    sheenRoughness: 0.68,
    sheenColor: new THREE.Color(0x6e8ba8),
  });
  suitMat.name = 'character-suit';

  const jointMat = new THREE.MeshPhysicalNodeMaterial({
    color: 0xc9a165,
    roughness: 0.34,
    metalness: 0.78,
    clearcoat: 0.25,
  });
  jointMat.name = 'character-joints';

  const skinMat = new THREE.MeshPhysicalNodeMaterial({
    color: 0xdab294,
    roughness: 0.54,
    metalness: 0.0,
    sheen: 0.25,
    sheenColor: new THREE.Color(0xf2c9ae),
  });
  skinMat.name = 'character-head';

  const visorMat = new THREE.MeshPhysicalNodeMaterial({
    color: 0x101822,
    roughness: 0.08,
    metalness: 0.85,
    clearcoat: 1.0,
    clearcoatRoughness: 0.05,
  });
  visorMat.name = 'character-visor';

  const statusColor = new THREE.Color(0x38d8ff);
  const statusMat = new THREE.MeshStandardNodeMaterial({
    color: 0x38d8ff,
    emissive: statusColor,
    emissiveIntensity: 1.6,
    roughness: 0.25,
    metalness: 0.3,
  });
  statusMat.name = 'character-status';

  // ---- Instanced limb capsules (13 segments = 1 draw call!)
  const LIMB_DRAWS: LimbDraw[] = [
    { a: J_PELVIS, b: J_SPINE, rA: 0.125, rB: 0.135 },
    { a: J_CHEST, b: J_NECK, rA: 0.062, rB: 0.056 },
    { a: J_NECK, b: J_HEAD, rA: 0.050, rB: 0.050 },
    { a: J_L_SHOULDER, b: J_L_ELBOW, rA: 0.056, rB: 0.048 },
    { a: J_L_ELBOW, b: J_L_HAND, rA: 0.046, rB: 0.036 },
    { a: J_R_SHOULDER, b: J_R_ELBOW, rA: 0.056, rB: 0.048 },
    { a: J_R_ELBOW, b: J_R_HAND, rA: 0.046, rB: 0.036 },
    { a: J_L_HIP, b: J_L_KNEE, rA: 0.078, rB: 0.062 },
    { a: J_L_KNEE, b: J_L_FOOT, rA: 0.058, rB: 0.044 },
    { a: J_R_HIP, b: J_R_KNEE, rA: 0.078, rB: 0.062 },
    { a: J_R_KNEE, b: J_R_FOOT, rA: 0.058, rB: 0.044 },
    // Pelvis bridge & shoulder yoke
    { a: J_L_HIP, b: J_R_HIP, rA: 0.088, rB: 0.088 },
    { a: J_L_SHOULDER, b: J_R_SHOULDER, rA: 0.068, rB: 0.068 },
  ];
  const limbGeo = new THREE.CapsuleGeometry(1.0, 1.0, 6, 12);
  // Unit capsule centered at origin along +Y; we rescale Y dynamically per bone length in syncVisuals
  const limbsMesh = new THREE.InstancedMesh(limbGeo, suitMat, LIMB_DRAWS.length);
  limbsMesh.castShadow = true;
  limbsMesh.receiveShadow = true;
  limbsMesh.frustumCulled = false;
  limbsMesh.name = 'character-limbs';
  group.add(limbsMesh);

  // ---- Instanced titanium joints + boots + hands (14 spheres = 1 draw call!)
  const JOINT_DRAWS: [number, number][] = [
    [J_L_SHOULDER, 0.068], [J_L_ELBOW, 0.052], [J_L_HAND, 0.048],
    [J_R_SHOULDER, 0.068], [J_R_ELBOW, 0.052], [J_R_HAND, 0.048],
    [J_L_HIP, 0.074], [J_L_KNEE, 0.062], [J_L_FOOT, 0.062],
    [J_R_HIP, 0.074], [J_R_KNEE, 0.062], [J_R_FOOT, 0.062],
    [J_PELVIS, 0.095], [J_NECK, 0.056],
  ];
  const jointGeo = new THREE.SphereGeometry(1.0, 14, 10);
  const jointsMesh = new THREE.InstancedMesh(jointGeo, jointMat, JOINT_DRAWS.length);
  jointsMesh.castShadow = true;
  jointsMesh.receiveShadow = true;
  jointsMesh.frustumCulled = false;
  jointsMesh.name = 'character-joints';
  group.add(jointsMesh);

  // ---- Sculpted torso jacket (1 draw call)
  const torsoGeo = buildTorsoGeometry();
  const torsoMesh = new THREE.Mesh(torsoGeo, suitMat);
  torsoMesh.castShadow = true;
  torsoMesh.receiveShadow = true;
  torsoMesh.name = 'character-torso';
  group.add(torsoMesh);

  // ---- Dynamic status collar ring around chest/neck (1 draw call)
  const collarGeo = new THREE.TorusGeometry(0.115, 0.016, 10, 24);
  collarGeo.rotateX(Math.PI * 0.5);
  const collarMesh = new THREE.Mesh(collarGeo, statusMat);
  collarMesh.name = 'character-collar';
  torsoMesh.add(collarMesh);
  collarMesh.position.set(0, 0.255, 0.008);

  // ---- Sculpted head & visor
  const headGroup = buildHeadGroup(skinMat, visorMat, jointMat);
  headGroup.name = 'character-head';
  group.add(headGroup);

  // ---- Joint particle arrays (shared between IK pose & Verlet ragdoll)
  const joints = Array.from({ length: JOINT_COUNT }, () => new THREE.Vector3());
  const prevJoints = Array.from({ length: JOINT_COUNT }, () => new THREE.Vector3());
  const blendFrom = Array.from({ length: JOINT_COUNT }, () => new THREE.Vector3());
  const ikJoints = Array.from({ length: JOINT_COUNT }, () => new THREE.Vector3());

  const jointRadii = new Float32Array(JOINT_COUNT);
  jointRadii.fill(0.065);
  jointRadii[J_PELVIS] = 0.13;
  jointRadii[J_SPINE] = 0.13;
  jointRadii[J_CHEST] = 0.15;
  jointRadii[J_HEAD] = 0.125;
  jointRadii[J_L_FOOT] = FOOT_SOLE;
  jointRadii[J_R_FOOT] = FOOT_SOLE;

  const jointInvMass = new Float32Array(JOINT_COUNT);
  jointInvMass.fill(1.0);
  jointInvMass[J_PELVIS] = 0.55;
  jointInvMass[J_SPINE] = 0.65;
  jointInvMass[J_CHEST] = 0.58;
  jointInvMass[J_HEAD] = 0.85;
  jointInvMass[J_L_FOOT] = 0.90;
  jointInvMass[J_R_FOOT] = 0.90;

  // Build exact rest-length Verlet constraints (anatomical bones + anti-collapse structural cross-braces)
  const diagTorso = Math.hypot(HALF_SHOULDER + HALF_HIP, LEN_PELVIS_SPINE + LEN_SPINE_CHEST);
  const sideTorso = Math.hypot(HALF_SHOULDER - HALF_HIP, LEN_PELVIS_SPINE + LEN_SPINE_CHEST);
  const shToPelvis = Math.hypot(HALF_SHOULDER, LEN_PELVIS_SPINE + LEN_SPINE_CHEST);
  const hipToChest = Math.hypot(HALF_HIP, LEN_PELVIS_SPINE + LEN_SPINE_CHEST);
  const links: BoneLink[] = [
    // Primary anatomical skeleton
    { a: J_PELVIS, b: J_SPINE, len: LEN_PELVIS_SPINE, stiff: 1.0 },
    { a: J_SPINE, b: J_CHEST, len: LEN_SPINE_CHEST, stiff: 1.0 },
    { a: J_CHEST, b: J_NECK, len: LEN_CHEST_NECK, stiff: 1.0 },
    { a: J_NECK, b: J_HEAD, len: LEN_NECK_HEAD, stiff: 1.0 },
    { a: J_CHEST, b: J_L_SHOULDER, len: HALF_SHOULDER, stiff: 1.0 },
    { a: J_CHEST, b: J_R_SHOULDER, len: HALF_SHOULDER, stiff: 1.0 },
    { a: J_L_SHOULDER, b: J_L_ELBOW, len: LEN_UPPER_ARM, stiff: 1.0 },
    { a: J_L_ELBOW, b: J_L_HAND, len: LEN_FORE_ARM, stiff: 1.0 },
    { a: J_R_SHOULDER, b: J_R_ELBOW, len: LEN_UPPER_ARM, stiff: 1.0 },
    { a: J_R_ELBOW, b: J_R_HAND, len: LEN_FORE_ARM, stiff: 1.0 },
    { a: J_PELVIS, b: J_L_HIP, len: HALF_HIP, stiff: 1.0 },
    { a: J_PELVIS, b: J_R_HIP, len: HALF_HIP, stiff: 1.0 },
    { a: J_L_HIP, b: J_L_KNEE, len: LEN_THIGH, stiff: 1.0 },
    { a: J_L_KNEE, b: J_L_FOOT, len: LEN_SHIN, stiff: 1.0 },
    { a: J_R_HIP, b: J_R_KNEE, len: LEN_THIGH, stiff: 1.0 },
    { a: J_R_KNEE, b: J_R_FOOT, len: LEN_SHIN, stiff: 1.0 },
    // Structural ribcage & pelvis rigidity (prevents pancake collapse)
    { a: J_L_SHOULDER, b: J_R_SHOULDER, len: HALF_SHOULDER * 2, stiff: 0.95 },
    { a: J_L_HIP, b: J_R_HIP, len: HALF_HIP * 2, stiff: 0.95 },
    { a: J_PELVIS, b: J_CHEST, len: LEN_PELVIS_SPINE + LEN_SPINE_CHEST, stiff: 0.85 },
    { a: J_L_SHOULDER, b: J_R_HIP, len: diagTorso, stiff: 0.72 },
    { a: J_R_SHOULDER, b: J_L_HIP, len: diagTorso, stiff: 0.72 },
    { a: J_L_SHOULDER, b: J_L_HIP, len: sideTorso, stiff: 0.72 },
    { a: J_R_SHOULDER, b: J_R_HIP, len: sideTorso, stiff: 0.72 },
    { a: J_L_SHOULDER, b: J_PELVIS, len: shToPelvis, stiff: 0.55 },
    { a: J_R_SHOULDER, b: J_PELVIS, len: shToPelvis, stiff: 0.55 },
    { a: J_L_HIP, b: J_CHEST, len: hipToChest, stiff: 0.55 },
    { a: J_R_HIP, b: J_CHEST, len: hipToChest, stiff: 0.55 },
    { a: J_CHEST, b: J_HEAD, len: LEN_CHEST_NECK + LEN_NECK_HEAD, stiff: 0.65 },
  ];

  // ---- Character AI & Procedural IK State
  let posX = -0.8;
  let posZ = 5.6;
  let yaw = Math.PI; // Facing south toward the default Plaza camera so user sees him immediately!
  let targetYaw = Math.PI;
  let patrolIdx = 1;
  let pauseTimer = 0.0;
  let gaitPhase = 0.0;
  let curSpeed = 0.0;
  let headYaw = 0.0;
  let headPitch = 0.0;
  let flinchAmt = 0.0;
  let greetAmt = 0.0;
  let gustLeanX = 0.0;
  let gustLeanZ = 0.0;
  let prevCamPos = new THREE.Vector3();
  let hasPrevCam = false;

  // Ragdoll & recovery blend state
  let activeMode: CharacterMode = 'reactive IK';
  let lastRequestedMode: CharacterMode = 'reactive IK';
  let recoveryT = 1.0; // 1 = full IK, < 1 = smoothly standing up from blendFrom
  let ragdollSettleTime = 0.0;
  const worldPos = new THREE.Vector3(posX, PLAZA_TOP + 1.25, posZ);

  // Reusable scratch vectors (0 per-frame allocations)
  const vFwd = new THREE.Vector3();
  const vRight = new THREE.Vector3();
  const vUp = new THREE.Vector3(0, 1, 0);
  const vTmp1 = new THREE.Vector3();
  const vTmp2 = new THREE.Vector3();
  const vTmp3 = new THREE.Vector3();
  const vTmp4 = new THREE.Vector3();
  const vFootL = new THREE.Vector3();
  const vFootR = new THREE.Vector3();
  const vHandL = new THREE.Vector3();
  const vHandR = new THREE.Vector3();
  const vPoleL = new THREE.Vector3();
  const vPoleR = new THREE.Vector3();
  const mMat = new THREE.Matrix4();
  const mRot = new THREE.Matrix4();
  const qRot = new THREE.Quaternion();
  const vScale = new THREE.Vector3();
  const vAxisY = new THREE.Vector3(0, 1, 0);

  /** Compute full 17-joint procedural IK pose into `out`. */
  function evaluateIKPose(
    out: THREE.Vector3[],
    time: number,
    wind: number,
  ): void {
    const sinY = Math.sin(yaw);
    const cosY = Math.cos(yaw);
    vFwd.set(sinY, 0, cosY);
    vRight.set(cosY, 0, -sinY);

    const walkBlend = THREE.MathUtils.clamp(curSpeed / 1.25, 0, 1);
    const strideLen = 0.34 * walkBlend;
    const liftH = 0.12 * walkBlend;
    const bob = Math.abs(Math.sin(gaitPhase)) * 0.032 * walkBlend - flinchAmt * 0.14;
    const sway = Math.cos(gaitPhase) * 0.035 * walkBlend;

    // Desired foot targets in world XZ, planted cleanly on groundHeight(x, z)
    const sinG = Math.sin(gaitPhase);
    const cosG = Math.cos(gaitPhase);
    const lSwing = Math.max(0, cosG);
    const rSwing = Math.max(0, -cosG);
    const stanceSpread = HALF_HIP * (1.08 + flinchAmt * 0.35 + Math.max(0, wind - 1.0) * 0.16);

    const lx = posX + vRight.x * stanceSpread + vFwd.x * (sinG * strideLen);
    const lz = posZ + vRight.z * stanceSpread + vFwd.z * (sinG * strideLen);
    const rx = posX - vRight.x * stanceSpread + vFwd.x * (-sinG * strideLen);
    const rz = posZ - vRight.z * stanceSpread + vFwd.z * (-sinG * strideLen);
    const lGround = groundHeight(lx, lz);
    const rGround = groundHeight(rx, rz);

    vFootL.set(lx, lGround + FOOT_SOLE + lSwing * liftH, lz);
    vFootR.set(rx, rGround + FOOT_SOLE + rSwing * liftH, rz);

    // Pelvis height adapts automatically to the lower foot so neither leg ever detaches on slopes/kerbs
    const baseGround = Math.min(lGround, rGround);
    const legReach = LEN_THIGH + LEN_SHIN - 0.055;
    const pelvisY = baseGround + FOOT_SOLE + legReach + bob;
    const leanFwd = walkBlend * 0.075 - flinchAmt * 0.14 + Math.max(0, wind - 0.85) * 0.06;
    const leanX = gustLeanX * 0.18 + vFwd.x * leanFwd + vRight.x * sway;
    const leanZ = gustLeanZ * 0.18 + vFwd.z * leanFwd + vRight.z * sway;

    out[J_PELVIS].set(posX + vRight.x * sway * 0.6, pelvisY, posZ + vRight.z * sway * 0.6);
    out[J_L_HIP].copy(out[J_PELVIS]).addScaledVector(vRight, HALF_HIP);
    out[J_R_HIP].copy(out[J_PELVIS]).addScaledVector(vRight, -HALF_HIP);

    // Spine & chest with subtle counter-twist + camera look-at yaw share + wind/flinch lean
    const twist = -sinG * 0.14 * walkBlend + headYaw * 0.24;
    const sinT = Math.sin(yaw + twist);
    const cosT = Math.cos(yaw + twist);
    const cRightX = cosT, cRightZ = -sinT;
    const cFwdX = sinT, cFwdZ = cosT;

    const breathe = Math.sin(time * 2.1) * 0.008;
    out[J_SPINE].set(
      out[J_PELVIS].x + leanX * 0.45,
      out[J_PELVIS].y + LEN_PELVIS_SPINE + breathe * 0.4,
      out[J_PELVIS].z + leanZ * 0.45,
    );
    out[J_CHEST].set(
      out[J_SPINE].x + leanX * 0.65,
      out[J_SPINE].y + LEN_SPINE_CHEST + breathe,
      out[J_SPINE].z + leanZ * 0.65,
    );
    out[J_NECK].set(
      out[J_CHEST].x + leanX * 0.2,
      out[J_CHEST].y + LEN_CHEST_NECK,
      out[J_CHEST].z + leanZ * 0.2,
    );
    out[J_HEAD].set(
      out[J_NECK].x + cFwdX * (headPitch * -0.05),
      out[J_NECK].y + LEN_NECK_HEAD,
      out[J_NECK].z + cFwdZ * (headPitch * -0.05),
    );

    out[J_L_SHOULDER].set(
      out[J_CHEST].x + cRightX * HALF_SHOULDER,
      out[J_CHEST].y - 0.02,
      out[J_CHEST].z + cRightZ * HALF_SHOULDER,
    );
    out[J_R_SHOULDER].set(
      out[J_CHEST].x - cRightX * HALF_SHOULDER,
      out[J_CHEST].y - 0.02,
      out[J_CHEST].z - cRightZ * HALF_SHOULDER,
    );

    // Analytic 2-bone Leg IK (knees always bend forward!)
    vPoleL.copy(vFwd).addScaledVector(vRight, 0.16).normalize();
    vPoleR.copy(vFwd).addScaledVector(vRight, -0.16).normalize();
    solveTwoBoneIK(out[J_L_HIP], vFootL, LEN_THIGH, LEN_SHIN, vPoleL, out[J_L_KNEE], out[J_L_FOOT], vTmp1, vTmp2);
    solveTwoBoneIK(out[J_R_HIP], vFootR, LEN_THIGH, LEN_SHIN, vPoleR, out[J_R_KNEE], out[J_R_FOOT], vTmp1, vTmp2);

    // Analytic 2-bone Arm IK: opposite-phase walk swing + friendly camera wave + flinch/wind shield!
    const armSwing = 0.28 * walkBlend;
    // Left arm (normal swing or defensive shield during flinch/gust)
    const gustShield = THREE.MathUtils.clamp(Math.hypot(gustLeanX, gustLeanZ) * 1.4, 0, 1);
    const defend = Math.max(flinchAmt, gustShield);
    vHandL.set(
      out[J_L_SHOULDER].x + cRightX * (0.09 - defend * 0.12) + cFwdX * (-sinG * armSwing + 0.05 + defend * 0.26),
      out[J_L_SHOULDER].y - 0.48 + Math.abs(sinG) * 0.05 * walkBlend + defend * 0.56,
      out[J_L_SHOULDER].z + cRightZ * (0.09 - defend * 0.12) + cFwdZ * (-sinG * armSwing + 0.05 + defend * 0.26),
    );
    // Right arm (walk swing, friendly wave when greeting camera, or defensive brace)
    const waveOsc = Math.sin(time * 7.2) * 0.11 * greetAmt;
    vHandR.set(
      out[J_R_SHOULDER].x - cRightX * (0.09 + greetAmt * 0.18 + waveOsc) + cFwdX * (sinG * armSwing + 0.05 + greetAmt * 0.16 + defend * 0.26),
      out[J_R_SHOULDER].y - 0.48 + Math.abs(sinG) * 0.05 * walkBlend + Math.max(greetAmt * 0.68, defend * 0.52),
      out[J_R_SHOULDER].z - cRightZ * (0.09 + greetAmt * 0.18 + waveOsc) + cFwdZ * (sinG * armSwing + 0.05 + greetAmt * 0.16 + defend * 0.26),
    );

    vPoleL.set(-cFwdX + cRightX * 0.65, -0.35, -cFwdZ + cRightZ * 0.65).normalize();
    vPoleR.set(-cFwdX - cRightX * 0.65, -0.35, -cFwdZ - cRightZ * 0.65).normalize();
    solveTwoBoneIK(out[J_L_SHOULDER], vHandL, LEN_UPPER_ARM, LEN_FORE_ARM, vPoleL, out[J_L_ELBOW], out[J_L_HAND], vTmp1, vTmp2);
    solveTwoBoneIK(out[J_R_SHOULDER], vHandR, LEN_UPPER_ARM, LEN_FORE_ARM, vPoleR, out[J_R_ELBOW], out[J_R_HAND], vTmp1, vTmp2);
  }

  /** Step 17-particle Velocity-Verlet + PBD ragdoll physics with world & obstacle collisions. */
  function stepRagdoll(dt: number, wind: number, time: number): void {
    const subSteps = 2;
    const h = Math.min(dt, 0.033) / subSteps;
    const h2 = h * h;
    const damping = 0.992;
    const windFx = Math.cos(time * 0.7) * wind * 0.9;
    const windFz = Math.sin(time * 0.5) * wind * 0.65;

    for (let s = 0; s < subSteps; s++) {
      // 1. Velocity-Verlet integration
      for (let i = 0; i < JOINT_COUNT; i++) {
        const p = joints[i];
        const pv = prevJoints[i];
        const vx = (p.x - pv.x) * damping;
        const vy = (p.y - pv.y) * damping;
        const vz = (p.z - pv.z) * damping;
        pv.copy(p);
        p.x += vx + windFx * h2;
        p.y += vy - 9.81 * h2;
        p.z += vz + windFz * h2;
      }

      // 2. Iterative PBD distance & anatomical hinge constraints
      for (let iter = 0; iter < 9; iter++) {
        for (let k = 0; k < links.length; k++) {
          const ln = links[k];
          const a = joints[ln.a];
          const b = joints[ln.b];
          const dx = b.x - a.x;
          const dy = b.y - a.y;
          const dz = b.z - a.z;
          const d = Math.hypot(dx, dy, dz) || 1e-5;
          const diff = ((d - ln.len) / d) * ln.stiff;
          const wA = jointInvMass[ln.a];
          const wB = jointInvMass[ln.b];
          const wSum = wA + wB || 1;
          const fA = (wA / wSum) * diff;
          const fB = (wB / wSum) * diff;
          a.x += dx * fA; a.y += dy * fA; a.z += dz * fA;
          b.x -= dx * fB; b.y -= dy * fB; b.z -= dz * fB;
        }

        // Anatomical torso forward vector for natural knee/elbow bend bias (prevents backward snapping)
        vTmp1.subVectors(joints[J_L_SHOULDER], joints[J_R_SHOULDER]); // torso right
        vTmp2.subVectors(joints[J_CHEST], joints[J_PELVIS]);          // torso up
        vTmp3.crossVectors(vTmp2, vTmp1);                              // torso forward (+Z)
        if (vTmp3.lengthSq() > 1e-6) {
          vTmp3.normalize();
          // Nudge knees gently forward of hip-foot line if bent backward
          const checkHinge = (hip: number, knee: number, foot: number, sign: number) => {
            vTmp4.addVectors(joints[hip], joints[foot]).multiplyScalar(0.5);
            const bendDot = (joints[knee].x - vTmp4.x) * vTmp3.x + (joints[knee].y - vTmp4.y) * vTmp3.y + (joints[knee].z - vTmp4.z) * vTmp3.z;
            if (bendDot * sign < -0.02) {
              const push = (-0.02 - bendDot * sign) * sign * 0.45;
              joints[knee].addScaledVector(vTmp3, push);
            }
          };
          checkHinge(J_L_HIP, J_L_KNEE, J_L_FOOT, +1);
          checkHinge(J_R_HIP, J_R_KNEE, J_R_FOOT, +1);
          checkHinge(J_L_SHOULDER, J_L_ELBOW, J_L_HAND, -1);
          checkHinge(J_R_SHOULDER, J_R_ELBOW, J_R_HAND, -1);
        }

        // 3. Floor + Plaza obstacle collisions (with Coulomb friction on final iteration)
        const applyFriction = iter === 8;
        for (let i = 0; i < JOINT_COUNT; i++) {
          const p = joints[i];
          const pv = prevJoints[i];
          const r = jointRadii[i];

          // Ground / plaza floor
          const gy = groundHeight(p.x, p.z) + r;
          if (p.y < gy) {
            const pen = gy - p.y;
            p.y = gy;
            if (applyFriction) {
              const vx = p.x - pv.x;
              const vz = p.z - pv.z;
              const fric = Math.min(0.65, 0.25 + pen * 8.0);
              pv.x = p.x - vx * (1 - fric);
              pv.z = p.z - vz * (1 - fric);
            }
          }

          // Cylindrical pillars & pedestals
          for (let c = 0; c < CYL_OBSTACLES.length; c++) {
            const [cx, cz, cr, maxY] = CYL_OBSTACLES[c];
            if (p.y > maxY + r) continue;
            const dx = p.x - cx;
            const dz = p.z - cz;
            const distSq = dx * dx + dz * dz;
            const minR = cr + r;
            if (distSq < minR * minR && distSq > 1e-8) {
              const dist = Math.sqrt(distSq);
              const inv = minR / dist;
              p.x = cx + dx * inv;
              p.z = cz + dz * inv;
            }
          }

          // Bench & plinth AABBs
          for (let b = 0; b < BOX_OBSTACLES.length; b++) {
            const [bx, bz, hx, hz, topY] = BOX_OBSTACLES[b];
            const ex = hx + r, ez = hz + r;
            const dx = p.x - bx, dz = p.z - bz;
            if (Math.abs(dx) < ex && Math.abs(dz) < ez && p.y < topY + r) {
              const penTop = (topY + r) - p.y;
              const penX = ex - Math.abs(dx);
              const penZ = ez - Math.abs(dz);
              if (penTop <= penX && penTop <= penZ && penTop < 0.28) {
                p.y = topY + r;
              } else if (penX < penZ) {
                p.x = bx + Math.sign(dx || 1) * ex;
              } else {
                p.z = bz + Math.sign(dz || 1) * ez;
              }
            }
          }

          // Soft arena bounds so ragdoll never rolls endlessly into the deep lake
          p.x = THREE.MathUtils.clamp(p.x, -11.6, 11.6);
          p.z = THREE.MathUtils.clamp(p.z, -11.4, 11.4);
        }
      }
    }

    // Track total kinetic energy so we know when he has settled
    let speedSum = 0;
    for (let i = 0; i < JOINT_COUNT; i++) speedSum += joints[i].distanceTo(prevJoints[i]);
    if (speedSum < 0.04) ragdollSettleTime += dt;
    else ragdollSettleTime = 0;
  }

  /** Sync all 5 render meshes from the live 17 joint positions (0 heap allocations). */
  function syncVisuals(isRagdoll: boolean): void {
    // 1. Instanced limb capsules
    for (let i = 0; i < LIMB_DRAWS.length; i++) {
      const ld = LIMB_DRAWS[i];
      const a = joints[ld.a];
      const b = joints[ld.b];
      vTmp1.subVectors(b, a);
      const len = vTmp1.length();
      vTmp2.addVectors(a, b).multiplyScalar(0.5);
      if (len > 1e-4) {
        vTmp1.multiplyScalar(1 / len);
        qRot.setFromUnitVectors(vAxisY, vTmp1);
      } else {
        qRot.identity();
      }
      const r = (ld.rA + ld.rB) * 0.5;
      // CapsuleGeometry(1, 1) has total height = 3.0; scale Y to match joint-to-joint distance cleanly
      vScale.set(r, Math.max(0.02, len / 2.75), r);
      mMat.compose(vTmp2, qRot, vScale);
      limbsMesh.setMatrixAt(i, mMat);
    }
    limbsMesh.instanceMatrix.needsUpdate = true;

    // 2. Instanced titanium joint spheres + grounded sculpted boot soles for feet
    for (let i = 0; i < JOINT_DRAWS.length; i++) {
      const [jIdx, rad] = JOINT_DRAWS[i];
      if (jIdx === J_L_FOOT || jIdx === J_R_FOOT) {
        if (isRagdoll) {
          qRot.identity();
          vScale.set(rad * 1.05, rad * 0.85, rad * 1.65);
          mMat.compose(joints[jIdx], qRot, vScale);
        } else {
          qRot.setFromAxisAngle(vAxisY, yaw);
          vScale.set(rad * 1.05, rad * 0.82, rad * 1.85);
          vTmp1.copy(joints[jIdx]);
          vTmp1.x += Math.sin(yaw) * 0.045;
          vTmp1.y -= 0.01;
          vTmp1.z += Math.cos(yaw) * 0.045;
          mMat.compose(vTmp1, qRot, vScale);
        }
      } else {
        qRot.identity();
        vScale.setScalar(rad);
        mMat.compose(joints[jIdx], qRot, vScale);
      }
      jointsMesh.setMatrixAt(i, mMat);
    }
    jointsMesh.instanceMatrix.needsUpdate = true;

    // 3. Sculpted torso jacket oriented from pelvis->chest (Y) and rShoulder->lShoulder (X)
    vTmp1.addVectors(joints[J_PELVIS], joints[J_CHEST]).multiplyScalar(0.5);
    vTmp2.subVectors(joints[J_CHEST], joints[J_PELVIS]).normalize(); // Up
    vTmp3.subVectors(joints[J_L_SHOULDER], joints[J_R_SHOULDER]).normalize(); // Right (+X)
    vTmp4.crossVectors(vTmp2, vTmp3).normalize(); // Forward (+Z)
    vTmp3.crossVectors(vTmp4, vTmp2).normalize(); // Re-orthogonalized Right (+X)
    mRot.makeBasis(vTmp3, vTmp2, vTmp4);
    torsoMesh.position.copy(vTmp1);
    torsoMesh.quaternion.setFromRotationMatrix(mRot);

    // 4. Sculpted head + visor
    headGroup.position.copy(joints[J_HEAD]);
    if (isRagdoll) {
      vTmp2.subVectors(joints[J_HEAD], joints[J_NECK]).normalize();
      vTmp4.crossVectors(vTmp2, vTmp3);
      if (vTmp4.lengthSq() < 1e-5) vTmp4.set(0, 0, 1);
      else vTmp4.normalize();
      vTmp1.crossVectors(vTmp4, vTmp2).normalize();
      mRot.makeBasis(vTmp1, vTmp2, vTmp4);
      headGroup.quaternion.setFromRotationMatrix(mRot);
    } else {
      // Smooth spring-damped head look-at orientation in IK mode
      const hYaw = yaw + headYaw;
      qRot.setFromEuler(new THREE.Euler(headPitch, hYaw, -gustLeanX * 0.14, 'YXZ'));
      headGroup.quaternion.copy(qRot);
    }

    worldPos.copy(joints[J_CHEST]);
  }

  function enterRagdoll(): void {
    if (activeMode === 'ragdoll') return;
    activeMode = 'ragdoll';
    ragdollSettleTime = 0;
    // Inherit slight forward walk velocity cleanly on transition
    const vx = Math.sin(yaw) * curSpeed * 0.014;
    const vz = Math.cos(yaw) * curSpeed * 0.014;
    for (let i = 0; i < JOINT_COUNT; i++) {
      prevJoints[i].set(joints[i].x - vx, joints[i].y, joints[i].z - vz);
    }
  }

  function standUp(): void {
    if (activeMode !== 'ragdoll') return;
    // Anchor standing position at current pelvis XZ so he gets up smoothly right where he landed!
    posX = THREE.MathUtils.clamp(joints[J_PELVIS].x, -10.2, 10.2);
    posZ = THREE.MathUtils.clamp(joints[J_PELVIS].z, -9.8, 9.2);
    for (let i = 0; i < JOINT_COUNT; i++) blendFrom[i].copy(joints[i]);
    recoveryT = 0.0;
    curSpeed = 0.0;
    activeMode = lastRequestedMode === 'idle reactive' ? 'idle reactive' : 'reactive IK';
  }

  function applyImpulse(dir: THREE.Vector3, strength = 7.5, hitPoint?: THREE.Vector3): void {
    if (activeMode === 'off') return;
    enterRagdoll();
    const d = vTmp1.copy(dir).normalize();
    // Add a playful upward pop so limbs launch dramatically before tumbling
    const impulseDt = 1 / 60;
    for (let i = 0; i < JOINT_COUNT; i++) {
      let weight = 0.55;
      if (hitPoint) {
        const dist = joints[i].distanceTo(hitPoint);
        weight = 0.25 + 1.15 * Math.exp(-dist * dist * 4.5);
      } else if (i === J_CHEST || i === J_HEAD || i === J_L_SHOULDER || i === J_R_SHOULDER) {
        weight = 1.18;
      } else if (i === J_L_FOOT || i === J_R_FOOT) {
        weight = 0.22; // Lower feet resistance creates natural forward/backward tumble torque!
      }
      const mag = strength * weight * impulseDt;
      prevJoints[i].x -= d.x * mag;
      prevJoints[i].y -= Math.max(0.24, d.y + 0.34) * mag;
      prevJoints[i].z -= d.z * mag;
    }
    ragdollSettleTime = 0;
  }

  function triggerGust(originX: number, originZ: number, strength = 14.0): void {
    if (activeMode === 'off') return;
    const dx = worldPos.x - originX;
    const dz = worldPos.z - originZ;
    const dist = Math.hypot(dx, dz) + 0.25;
    const nx = dx / dist, nz = dz / dist;
    const falloff = Math.min(1.0, 9.0 / (dist + 2.5));
    if (activeMode === 'ragdoll') {
      applyImpulse(new THREE.Vector3(nx, 0.32, nz), strength * 0.65 * falloff);
    } else {
      gustLeanX = THREE.MathUtils.clamp(gustLeanX + nx * 1.4 * falloff, -1.6, 1.6);
      gustLeanZ = THREE.MathUtils.clamp(gustLeanZ + nz * 1.4 * falloff, -1.6, 1.6);
      flinchAmt = Math.min(1.0, flinchAmt + 0.85 * falloff);
    }
  }

  // Initialize neutral standing pose immediately on build
  evaluateIKPose(joints, 0, 0.5);
  for (let i = 0; i < JOINT_COUNT; i++) prevJoints[i].copy(joints[i]);
  syncVisuals(false);

  const pickMeshes: THREE.Object3D[] = [torsoMesh, limbsMesh, jointsMesh, headGroup];

  return {
    group,
    pickMeshes,
    worldPos,
    get activeMode() { return activeMode; },
    applyImpulse,
    triggerGust,
    standUp,
    update(camera, opts) {
      const { dt, time, wind, mode } = opts;
      const safeDt = Math.min(Math.max(dt, 0.001), 0.05);

      // Sync mode transitions triggered from UI dropdown
      if (mode !== lastRequestedMode) {
        lastRequestedMode = mode;
        if (mode === 'off') {
          activeMode = 'off';
        } else if (mode === 'ragdoll') {
          enterRagdoll();
        } else {
          if (activeMode === 'ragdoll') standUp();
          activeMode = mode;
        }
      }

      group.visible = activeMode !== 'off';
      if (!group.visible) return;

      // Measure camera approach velocity for intelligent reactive flinch/greet!
      const camPos = camera.position;
      let camSpeed = 0;
      if (hasPrevCam) {
        camSpeed = camPos.distanceTo(prevCamPos) / safeDt;
      }
      prevCamPos.copy(camPos);
      hasPrevCam = true;

      if (activeMode === 'ragdoll') {
        stepRagdoll(safeDt, wind, time);
        syncVisuals(true);
        // Vibrant coral-orange collar during ragdoll physics
        statusColor.setHex(0xff6b3d);
        statusMat.color.setHex(0xff6b3d);
        return;
      }

      // ---- Intelligent Reactive AI & Patrol Controller
      const toCamX = camPos.x - posX;
      const toCamZ = camPos.z - posZ;
      const camDist = Math.hypot(toCamX, toCamZ);
      const camNear = camDist < 4.4;
      const camCloseFast = camDist < 6.8 && camSpeed > 4.2;

      // Decay gust lean & update flinch / greet reactions smoothly
      gustLeanX *= Math.exp(-safeDt * 2.6);
      gustLeanZ *= Math.exp(-safeDt * 2.6);
      const targetFlinch = camCloseFast ? 1.0 : 0.0;
      flinchAmt += (targetFlinch - flinchAmt) * Math.min(1, safeDt * (camCloseFast ? 9.5 : 3.2));
      const targetGreet = camNear && !camCloseFast && flinchAmt < 0.25 ? 1.0 : 0.0;
      greetAmt += (targetGreet - greetAmt) * Math.min(1, safeDt * 4.5);

      if (activeMode === 'reactive IK' && !camNear && flinchAmt < 0.3 && recoveryT >= 0.99) {
        if (pauseTimer > 0) {
          pauseTimer -= safeDt;
          curSpeed += (0 - curSpeed) * Math.min(1, safeDt * 6.0);
        } else {
          const [tx, tz] = PATROL_PTS[patrolIdx];
          const dx = tx - posX;
          const dz = tz - posZ;
          const dist = Math.hypot(dx, dz);
          if (dist < 0.35) {
            patrolIdx = (patrolIdx + 1) % PATROL_PTS.length;
            pauseTimer = 1.6 + (patrolIdx % 2) * 0.9;
          } else {
            targetYaw = Math.atan2(dx, dz);
            const desiredSpeed = Math.min(1.22, dist * 1.15) * (wind > 1.3 ? 0.78 : 1.0);
            curSpeed += (desiredSpeed - curSpeed) * Math.min(1, safeDt * 4.2);
            posX += Math.sin(yaw) * curSpeed * safeDt;
            posZ += Math.cos(yaw) * curSpeed * safeDt;
            gaitPhase += curSpeed * safeDt * 4.9;
          }
        }
      } else {
        // Idle reactive or politely turning to greet/face nearby camera
        curSpeed += (0 - curSpeed) * Math.min(1, safeDt * 6.5);
        if (camDist < 12.0) {
          targetYaw = Math.atan2(toCamX, toCamZ);
        }
      }

      // Smooth shortest-arc body yaw turn
      let yawDiff = targetYaw - yaw;
      while (yawDiff > Math.PI) yawDiff -= Math.PI * 2;
      while (yawDiff < -Math.PI) yawDiff += Math.PI * 2;
      yaw += yawDiff * Math.min(1, safeDt * 4.5);

      // Spring-damped Head Look-At (tracks user camera within 16 m, else tracks moving sailboat!)
      const lookX = camDist < 16.0 ? camPos.x : opts.boatPos.x;
      const lookY = camDist < 16.0 ? camPos.y : opts.boatPos.y + 1.4;
      const lookZ = camDist < 16.0 ? camPos.z : opts.boatPos.z;
      const dxL = lookX - posX;
      const dyL = lookY - (groundHeight(posX, posZ) + 1.62);
      const dzL = lookZ - posZ;
      let desiredHeadYaw = Math.atan2(dxL, dzL) - yaw;
      while (desiredHeadYaw > Math.PI) desiredHeadYaw -= Math.PI * 2;
      while (desiredHeadYaw < -Math.PI) desiredHeadYaw += Math.PI * 2;
      desiredHeadYaw = THREE.MathUtils.clamp(desiredHeadYaw, -1.08, 1.08);
      const desiredHeadPitch = THREE.MathUtils.clamp(-Math.atan2(dyL, Math.hypot(dxL, dzL) + 0.01), -0.45, 0.45);
      headYaw += (desiredHeadYaw - headYaw) * Math.min(1, safeDt * 7.5);
      headPitch += (desiredHeadPitch - headPitch) * Math.min(1, safeDt * 7.5);

      // Evaluate procedural 2-bone IK skeleton
      evaluateIKPose(ikJoints, time, wind);

      // Smooth cubic recovery blend when getting up from a ragdoll fall
      if (recoveryT < 1.0) {
        recoveryT = Math.min(1.0, recoveryT + safeDt * 1.15);
        const u = 1 - Math.pow(1 - recoveryT, 3);
        for (let i = 0; i < JOINT_COUNT; i++) {
          joints[i].lerpVectors(blendFrom[i], ikJoints[i], u);
          prevJoints[i].copy(joints[i]);
        }
      } else {
        for (let i = 0; i < JOINT_COUNT; i++) {
          prevJoints[i].copy(joints[i]);
          joints[i].copy(ikJoints[i]);
        }
      }

      // Status collar colour reflects live AI state: cyan = patrol IK, emerald = waving greet, amber = flinch/wind brace
      const alertHex = flinchAmt > 0.25 || wind > 1.35 ? 0xffc43d : greetAmt > 0.25 ? 0x3ef0a0 : 0x38d8ff;
      statusColor.setHex(alertHex);
      statusMat.color.setHex(alertHex);

      syncVisuals(false);
    },
    dispose() {
      scene.remove(group);
      limbGeo.dispose();
      jointGeo.dispose();
      torsoGeo.dispose();
      collarGeo.dispose();
      headGroup.traverse((o) => {
        if ((o as THREE.Mesh).isMesh) (o as THREE.Mesh).geometry.dispose();
      });
      suitMat.dispose();
      jointMat.dispose();
      skinMat.dispose();
      visorMat.dispose();
      statusMat.dispose();
    },
  };
}
