/**
 * Sky light for Lambert and Phong node materials.
 *
 * On WebGLRenderer, MeshLambertMaterial and MeshPhongMaterial take `scene.environment` as prefiltered (PMREM)
 * irradiance: the sky lights them like any PBR surface's diffuse. Their node versions (three r186) instead treat
 * the environment as a plain reflection mixed into the colour, so with IBL on the grass and every "PBR off" material
 * went dark. This environment node adds the sky's irradiance to their indirect diffuse light instead, as before.
 */
import * as THREE from 'three/webgpu';
import { float, materialEnvIntensity, normalWorld, pmremTexture } from 'three/tsl';

type Builder = THREE.NodeBuilder & { context: { irradiance: THREE.Node<'vec3'> } };

class SkyIrradianceNode extends THREE.LightingNode {
  constructor(private envNode: THREE.Node) { super(); }

  setup(b: THREE.NodeBuilder): null {
    const builder = b as Builder;
    let env = this.envNode as THREE.Node & { isTextureNode?: boolean; value?: THREE.Texture };
    if (env.isTextureNode) env = pmremTexture(env.value!) as typeof env;
    // The prefiltered map's diffuse level, looked up along the world normal (as three's EnvironmentNode does).
    const irradiance = (env as THREE.Node<'vec3'>).context({ getUV: () => normalWorld, getTextureLevel: () => float(1.0) })
      .mul(Math.PI).mul(materialEnvIntensity);
    builder.context.irradiance.addAssign(irradiance);
    return null;
  }
}

/** Give a Lambert or Phong node material the sky's irradiance (IBL) as WebGL's versions had it. */
export function skyLit<M extends THREE.NodeMaterial>(material: M): M {
  const base = THREE.NodeMaterial.prototype.setupEnvironment;
  (material as unknown as { setupEnvironment: (b: THREE.NodeBuilder) => THREE.Node | null }).setupEnvironment = function (this: M, builder: THREE.NodeBuilder) {
    // The base class reads only the material's own envMap; the Standard material also falls back to scene.environment.
    const env = base.call(this, builder) ?? (builder as unknown as { environmentNode: THREE.Node | null }).environmentNode;
    return env ? new SkyIrradianceNode(env) : null;
  };
  return material;
}
