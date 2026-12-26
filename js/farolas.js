// Farolas y faroles que se encienden de verdad al anochecer: cristal que brilla y un halo alrededor.
// Los modelos de Poly Haven llegan sin la transparencia del cristal (sale negro y opaco y tapa la bombilla): aquí se arregla.
// Todo comparte un solo encendido, setLuzFaroles(0…1), que Escena3D.setHora ajusta con la hora.
//   prepararFarol(material)       lo llama normalizeAsset (js/asset-registry.js) con cada material: reconoce «…_glass» y «…_bulb»
//   crearHalos(puntos, diametro)  un resplandor por punto { x, y, z }, todos en una sola orden de dibujo
//   focoDeFarol(partes)           centro del cristal de un modelo ya partido por extractInstancedParts, o null
import * as THREE from 'three/webgpu';
import {
  Fn, float, vec3, uniform, attribute, uv, cameraPosition,
  length, max, min, pow, exp, smoothstep, normalize, Discard, select
} from 'three/tsl';
import { crearGeometriaSpritesInstanciados } from './tsl-ayuda.js';

const cristales = new Set(), bombillas = new Set();
let luz = 0;
const uLuz = { value: 0 };

// Encendido (0 apagado, 1 noche) según lo clara que esté la hora (0 noche, 1 día)
export function encendidoPorDia(dia) {
  const u = Math.max(0, Math.min(1, (0.8 - dia) / 0.5));
  return u * u * (3 - 2 * u);
}

function aplicar() {
  // de día, cristal casi invisible; de noche, un panel cálido que deja ver la bombilla
  for (const m of cristales) { m.opacity = 0.14 + 0.38 * luz; m.emissiveIntensity = 1.5 * luz; }
  for (const m of bombillas) m.emissiveIntensity = 0.15 + 5 * luz;
  uLuz.value = luz;
}
export function setLuzFaroles(k) {
  const v = Math.max(0, Math.min(1, Number(k) || 0));
  if (Math.abs(v - luz) < 0.004 && v !== 0 && v !== 1 || v === luz) return luz;
  luz = v; aplicar();
  return luz;
}
export const luzFaroles = () => luz;

export function prepararFarol(m) {
  if (!m || !m.isMeshStandardMaterial) return null;
  if (/_glass$/i.test(m.name) && m.transparent) {
    // la foto del cristal no trae transparencia y es casi negra: fuera
    m.map = m.normalMap = m.roughnessMap = m.metalnessMap = null;
    m.color.set('#fff3da'); m.emissive.set('#ff9d3c'); m.roughness = 0.12; m.metalness = 0; m.depthWrite = false;
    cristales.add(m); aplicar();
    return 'cristal';
  }
  if (/_bulb$/i.test(m.name)) { m.emissive.set('#ffc56b'); bombillas.add(m); aplicar(); return 'bombilla'; }
  return null;
}
export const esCristalFarol = m => cristales.has(m);

export function focoDeFarol(partes) {
  const p = (partes || []).find(q => cristales.has(q.material));
  if (!p) return null;
  if (!p.geometry.boundingBox) p.geometry.computeBoundingBox();
  return p.geometry.boundingBox.getCenter(new THREE.Vector3()).applyMatrix4(p.localMatrix);
}

let matHalo = null; // se crea al usarse: las pruebas del núcleo cargan este módulo con un three de mentira
let _uLuzHalo = null;
export function crearHalos(puntos, diametro = 2.2) {
  if (!_uLuzHalo) _uLuzHalo = uniform(uLuz.value).onFrameUpdate(() => uLuz.value);
  if (!matHalo) {
    matHalo = new THREE.SpriteNodeMaterial({
      name: 'halo-farol', transparent: true, depthWrite: false,
      blending: THREE.AdditiveBlending, sizeAttenuation: true, fog: false
    });
    const aPos = attribute('aPos', 'vec3');
    const aTam = attribute('aTam', 'float');
    // Un poco hacia la cámara para que no lo parta el propio farol
    const dirCam = cameraPosition.sub(aPos);
    const dist = length(dirCam);
    const empuje = min(float(0.35), dist.mul(0.5)).div(max(dist, 0.01));
    matHalo.positionNode = aPos.add(normalize(dirCam).mul(empuje));
    matHalo.scaleNode = select(_uLuzHalo.lessThan(0.01), float(0.0), aTam);
    const vF = _uLuzHalo.mul(exp(dist.mul(-0.006))).mul(smoothstep(0.4, 2.0, dist));
    matHalo.colorNode = Fn(() => {
      const r = length(uv().sub(0.5)).mul(2.0);
      const a = pow(max(float(0.0), float(1.0).sub(r)), 2.6).mul(0.62)
        .add(pow(max(float(0.0), float(1.0).sub(r.mul(3.2))), 1.6).mul(0.5));
      return vec3(1.0, 0.66, 0.30).mul(a).mul(vF);
    })();
    matHalo.opacityNode = Fn(() => {
      const r = length(uv().sub(0.5)).mul(2.0);
      return select(r.greaterThan(1.0), float(0.0), float(1.0));
    })();
    matHalo.userData.tslTipo = 'halo-farol';
  }
  const posArr = new Float32Array(puntos.flatMap(p => [p.x, p.y, p.z]));
  const tamArr = new Float32Array(puntos.map(p => diametro * (p.escala || 1)));
  const g = crearGeometriaSpritesInstanciados(puntos.length, [
    ['aPos', posArr, 3],
    ['aTam', tamArr, 1]
  ]);
  const caja = new THREE.Box3();
  for (const p of puntos) caja.expandByPoint(new THREE.Vector3(p.x, p.y, p.z));
  g.boundingSphere = new THREE.Sphere();
  if (puntos.length) {
    caja.getBoundingSphere(g.boundingSphere);
    g.boundingSphere.radius += diametro;
  }
  const o = new THREE.Sprite(matHalo);
  o.geometry = g;
  o.count = puntos.length;
  o.name = 'halos-faroles'; o.renderOrder = 3; o.raycast = () => {};
  return o;
}
