import * as THREE from 'three/webgpu';
import { positionLocal, vec4 } from 'three/tsl';

// One big triangle covering the viewport; shared by every fullscreen pass.
const geometry = new THREE.BufferGeometry();
geometry.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
geometry.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 2, 0, 0, 2], 2));
const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

export function tslPass(fragmentNode, extra = {}) {
  const mat = new THREE.NodeMaterial({
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
    ...extra,
  });
  mat.vertexNode = vec4(positionLocal.xy, 0.0, 1.0);
  mat.fragmentNode = fragmentNode;
  return mat;
}

export class FullscreenQuad {
  constructor(material) {
    this.mesh = new THREE.Mesh(geometry, material);
    this.mesh.frustumCulled = false;
  }
  get material() { return this.mesh.material; }
  set material(m) { this.mesh.material = m; }
  render(renderer, target) {
    renderer.setRenderTarget(target);
    renderer.render(this.mesh, camera);
  }
}
