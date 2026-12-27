// Utilidades compartidas de TSL (Three.js Shading Language) para Mundos 3.0.
// Permite escribir un único shader que compila a WGSL en WebGPU y a GLSL en WebGLBackend.
import * as THREE from 'three/webgpu';
import {
  Fn, float, vec2, vec3, vec4, dot, fract, floor, sin, cos, mix, clamp,
  smoothstep, max, min, abs, select, frontFacing, normalView, positionLocal,
  positionGeometry, referenceAttribute, modelWorldMatrix, attribute, transformNormalToView,
  uniformArray
} from 'three/tsl';

const SLOTS_NODOS = [
  'colorNode', 'opacityNode', 'alphaTestNode', 'normalNode', 'roughnessNode',
  'metalnessNode', 'emissiveNode', 'aoNode', 'envNode', 'positionNode',
  'vertexNode', 'fragmentNode', 'castShadowNode', 'outputNode', 'backdropNode',
  'backdropAlphaNode', 'maskNode', 'shadowNode', 'clearcoatNode',
  'clearcoatRoughnessNode', 'clearcoatNormalNode', 'sheenColorNode',
  'sheenRoughnessNode', 'iridescenceNode', 'specularIntensityNode',
  'specularColorNode', 'transmissionNode', 'thicknessNode', 'iorNode',
  'sizeNode', 'pointWidthNode'
];

const PROPS_MATERIAL = [
  'name', 'color', 'map', 'normalMap', 'normalScale', 'roughness', 'roughnessMap',
  'metalness', 'metalnessMap', 'aoMap', 'aoMapIntensity', 'emissive', 'emissiveMap',
  'emissiveIntensity', 'alphaMap', 'alphaTest', 'alphaHash', 'transparent', 'opacity',
  'side', 'vertexColors', 'depthWrite', 'depthTest', 'depthFunc', 'blending', 'fog',
  'envMap', 'envMapIntensity', 'flatShading', 'wireframe', 'forceSinglePass',
  'polygonOffset', 'polygonOffsetFactor', 'polygonOffsetUnits', 'toneMapped',
  'dithering', 'premultipliedAlpha', 'alphaToCoverage', 'clippingPlanes',
  'clipIntersection', 'clipShadows', 'visible', 'shadowSide', 'mapRotation'
];

export function copiarUserDataConDescriptores(destino, origen) {
  if (!origen || !origen.userData) return destino;
  if (!destino.userData) destino.userData = {};
  const desc = Object.getOwnPropertyDescriptors(origen.userData);
  for (const [k, d] of Object.entries(desc)) {
    Object.defineProperty(destino.userData, k, d);
  }
  return destino;
}

export function copiarNodosTSL(destino, origen) {
  if (!destino || !origen) return destino;
  for (const k of SLOTS_NODOS) {
    if (origen[k] !== undefined && origen[k] !== null) {
      destino[k] = origen[k];
    }
  }
  if (origen.uniforms && !destino.uniforms) {
    destino.uniforms = origen.uniforms;
  }
  if (origen.userData && origen.userData.tslTipo) {
    destino.userData = destino.userData || {};
    destino.userData.tslTipo = origen.userData.tslTipo;
  }
  return destino;
}

export function esMaterialPersonalizadoTSL(m) {
  if (!m) return false;
  if (m.userData && m.userData.tslTipo) return true;
  for (const k of SLOTS_NODOS) {
    if (m[k] !== undefined && m[k] !== null) return true;
  }
  return false;
}

export function convertirANodeMaterial(mat, ClaseNode = THREE.MeshStandardNodeMaterial) {
  if (!mat) return new ClaseNode();
  if (mat instanceof ClaseNode) return mat;
  if (mat.isNodeMaterial && (!ClaseNode || mat.type === new ClaseNode().type)) return mat;
  const nuevo = new ClaseNode();
  for (const k of PROPS_MATERIAL) {
    const v = mat[k];
    if (v === undefined) continue;
    if (v && typeof v.copy === 'function' && nuevo[k] && typeof nuevo[k].copy === 'function') {
      nuevo[k].copy(v);
    } else if (v && typeof v.clone === 'function' && (k === 'color' || k === 'emissive' || k === 'normalScale')) {
      nuevo[k] = v.clone();
    } else if (k === 'clippingPlanes' && Array.isArray(v)) {
      nuevo[k] = v.slice();
    } else {
      nuevo[k] = v;
    }
  }
  copiarUserDataConDescriptores(nuevo, mat);
  copiarNodosTSL(nuevo, mat);
  return nuevo;
}

export function conUniformsCompat(mat, mapaUniforms) {
  mat.uniforms = mapaUniforms;
  return mat;
}

// Normal sin giro en caras traseras (reemplaza normal_fragment_begin de GLSL para vegetación DoubleSide)
export function normalSinGiroTSL() {
  return select(frontFacing, normalView, normalView.negate());
}

// Singleton compartido: cada llamada nueva a referenceAttribute('instanceMatrix', 'mat4')
// consume 4 locations extra de atributos de vértice (límite WebGPU = 16).
const _refInstanceMatrix = referenceAttribute('instanceMatrix', 'mat4');
export function instanciaMatrizRefTSL() { return _refInstanceMatrix; }

// Helper compatible con mallas normales e InstancedMesh para obtener el origen en mundo/objeto de la instancia
export const origenInstanciaTSL = Fn((_, builder) => {
  if (builder.object && builder.object.isInstancedMesh && builder.object.instanceMatrix) {
    return _refInstanceMatrix.element(3).xyz;
  }
  return modelWorldMatrix.element(3).xyz;
});

export function hash2TSL(p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))).mul(43758.5453123));
}

export function hash21TSL(pIn) {
  const p = fract(pIn.mul(vec2(234.34, 435.345))).toVar();
  p.addAssign(dot(p, p.add(34.23)));
  return fract(p.x.mul(p.y));
}

export function hash31TSL(pIn) {
  const p = fract(pIn.mul(vec3(443.8975, 397.2973, 491.1871))).toVar();
  p.addAssign(dot(p, p.yxz.add(19.19)));
  return fract(p.x.add(p.y).mul(p.z));
}

export const ruido2TSL = Fn(([p]) => {
  const i = floor(p);
  const f = fract(p);
  const u = f.mul(f).mul(float(3.0).sub(f.mul(2.0)));
  const a = hash2TSL(i);
  const b = hash2TSL(i.add(vec2(1.0, 0.0)));
  const c = hash2TSL(i.add(vec2(0.0, 1.0)));
  const d = hash2TSL(i.add(vec2(1.0, 1.0)));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}).setLayout({ name: 'ruido2TSL', type: 'float', inputs: [{ name: 'p', type: 'vec2' }] });

export function fbm2TSL(p) {
  return ruido2TSL(p).mul(0.62).add(ruido2TSL(p.mul(2.13).add(vec2(7.3, 13.1))).mul(0.38));
}

// Balanceo por viento reutilizable para árboles, arbustos y matorrales (compatible con InstancedMesh).
// Usa positionGeometry (antes de instanceMatrix) para la altura y origenInstanciaTSL() para la fase.
export function vientoFollajeTSL({ uViento, hojas = false, escalaTronco = 0.015, escalaHoja = 0.011 } = {}) {
  const vO = origenInstanciaTSL();
  const vH = max(float(0.0), positionGeometry.y);
  const vF = vH.mul(vH);
  const vFase = vO.x.mul(0.071).add(vO.z.mul(0.053));
  const vRafaga = sin(uViento.mul(1.15).add(vFase)).mul(0.72)
    .add(sin(uViento.mul(2.05).add(vFase.mul(1.7))).mul(0.28));
  let dx = vRafaga.mul(escalaTronco).mul(vF);
  let dy = float(0.0);
  let dz = cos(uViento.mul(0.98).add(vFase.mul(1.3))).mul(escalaTronco * 0.733).mul(vF);
  if (hojas) {
    const vHojaMask = smoothstep(0.14, 0.85, vH);
    const vLocal = positionGeometry.x.mul(11.5)
      .add(positionGeometry.y.mul(7.2))
      .add(positionGeometry.z.mul(9.8))
      .add(vFase.mul(2.1));
    dx = dx.add(sin(uViento.mul(2.85).add(vLocal)).mul(escalaHoja).mul(vHojaMask));
    dy = dy.add(sin(uViento.mul(3.65).add(vLocal.mul(1.35))).mul(escalaHoja * 0.59).mul(vHojaMask));
    dz = dz.add(cos(uViento.mul(2.45).add(vLocal.mul(0.92))).mul(escalaHoja * 0.91).mul(vHojaMask));
  }
  return positionLocal.add(vec3(dx, dy, dz));
}

// Desaturación selectiva de cerezos rosados y copas amarillentas bajo cielo frío o brumoso
export function desatFrioTSL(rgb, uDesatFrio) {
  const fLum = dot(rgb, vec3(0.299, 0.587, 0.114));
  const esRosa = smoothstep(0.05, 0.24, rgb.r.sub(rgb.g))
    .mul(smoothstep(-0.04, 0.14, rgb.b.sub(rgb.g.mul(0.72))));
  const esAmarillo = smoothstep(0.06, 0.24, min(rgb.r, rgb.g).sub(rgb.b))
    .mul(smoothstep(-0.08, 0.14, rgb.r.sub(rgb.g.mul(0.80))));
  const desat = clamp(
    uDesatFrio.mul(float(0.09).add(esRosa.mul(0.36)).add(esAmarillo.mul(0.34))),
    0.0, 0.52
  );
  const tonoFrio = vec3(fLum).mul(vec3(0.96, 0.99, 1.03));
  return mix(rgb, tonoFrio, desat);
}

// Convierte una normal perturbada en espacio mundo a espacio vista para normalNode
export function normalMundoAVistaTSL(nMundo) {
  return transformNormalToView(nMundo);
}

export function atributoOpcional(nombre, tipo, defecto) {
  return attribute(nombre, tipo, defecto);
}

// Aplica instanceMatrix a una posición en espacio local de geometría (antes de instanceMatrix).
// En Three.js r187 NodeMaterial.setupPosition aplica instancedMesh() antes de material.positionNode.
export function aplicarInstanciaTSL(posLocal) {
  return Fn((_, builder) => {
    if (builder.object && builder.object.isInstancedMesh && builder.object.instanceMatrix) {
      return _refInstanceMatrix.mul(vec4(posLocal, 1.0)).xyz;
    }
    return posLocal;
  })();
}

// NO aliasar .value a .array: en Three.js r187 BufferNode reserva el TypedArray de GPU en .value
// (array.length * 4), así que aliasar .value -> .array multiplicaba el tamaño por 4 en cada compilación.
export function uniformArrayCompat(arr) {
  return uniformArray(arr);
}

// Conversión aproximada sRGB -> lineal (igual que aLineal en GLSL_CAPA)
export function aLinealTSL(c) {
  return c.max(vec3(0.0)).pow(vec3(2.2));
}

// Geometría de quad unitario instanciada para SpriteNodeMaterial (en WebGPU los point-list siempre miden 1 px).
// attrs: lista de [nombre, TypedArray, itemSize] que se añaden como InstancedBufferAttribute.
export function crearGeometriaSpritesInstanciados(count, attrs = []) {
  const geo = new THREE.InstancedBufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute([
    -0.5, -0.5, 0,
     0.5, -0.5, 0,
     0.5,  0.5, 0,
    -0.5,  0.5, 0
  ], 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute([
    0, 0,
    1, 0,
    1, 1,
    0, 1
  ], 2));
  geo.setIndex([0, 1, 2, 0, 2, 3]);
  geo.instanceCount = count;
  for (const [nombre, arr, itemSize] of attrs) {
    geo.setAttribute(nombre, new THREE.InstancedBufferAttribute(arr, itemSize));
  }
  return geo;
}

export { SLOTS_NODOS, PROPS_MATERIAL };
