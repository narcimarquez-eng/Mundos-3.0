// Detalles visuales del juego 2.5D: luz de contorno del robot, sombra de contacto, estela del impulso, escudo, partículas
// de ambiente, el fantasma del récord, las bolas de hielo de la jefa y los fuegos artificiales de la meta.
import * as THREE from 'three/webgpu';
import {
  Fn, If, Discard, float, vec2, vec3, vec4, uniform, texture, varying, attribute, uv,
  positionView, normalView, positionLocal,
  abs, dot, normalize, pow, sin, cos, mod, max, min, clamp, mix, smoothstep,
  materialColor, materialEmissive
} from 'three/tsl';
import { convertirANodeMaterial, crearGeometriaSpritesInstanciados } from '../tsl-ayuda.js';
import { crearSombraBajo } from '../criaturas.js';
import { formaEstrella } from '../piezas-juego.js';

// Contorno luminoso (fresnel) en los materiales de un modelo: lo separa del fondo, sobre todo de noche y en calidad baja
export function ponerContorno(raiz, color, fuerza) {
  const uContorno = uniform(new THREE.Color(color));
  const uFuerzaContorno = uniform(fuerza);
  const hechos = new Map();
  raiz.traverse(o => {
    if (!o.isMesh) return;
    const convertir = m => {
      if (!m || !m.isMeshStandardMaterial) return m;
      if (hechos.has(m)) return hechos.get(m);
      const nm = convertirANodeMaterial(m, THREE.MeshStandardNodeMaterial);
      const cBorde = pow(float(1.0).sub(clamp(abs(dot(normalize(normalView), normalize(positionView.negate()))), 0.0, 1.0)), 2.4);
      nm.emissiveNode = materialEmissive
        .add(uContorno.mul(uFuerzaContorno).mul(cBorde))
        .add(materialColor.rgb.mul(uFuerzaContorno).mul(0.16));
      nm.userData.tslTipo = 'contorno25d';
      hechos.set(m, nm);
      return nm;
    };
    o.material = Array.isArray(o.material) ? o.material.map(convertir) : convertir(o.material);
  });
  return { uContorno, uFuerzaContorno };
}

// Sombra redonda del robot: se queda en el suelo mientras salta y se encoge con la altura (enseña dónde va a caer)
export class SombraRobot {
  constructor(scene) { this.m = crearSombraBajo(1.7, 1.15, 0.6); scene.add(this.m); }
  actualizar(c, ySuelo, z, visible) {
    const h = c.y - ySuelo;
    this.m.visible = visible && ySuelo > -1e3 && h < 16 && h > -0.6;
    if (!this.m.visible) return;
    const k = 1 - THREE.MathUtils.clamp(h / 16, 0, 1);
    this.m.position.set(c.x, ySuelo + 0.05, z); this.m.scale.set(0.8 + 0.9 * k, 1, 0.55 + 0.6 * k);
    this.m.material.opacity = 0.22 + 0.4 * k;
  }
}

// Estela: una cinta de luz detrás del robot en el impulso, el planeo y a toda velocidad
export class Estela {
  constructor(scene, color) {
    const N = this.N = 20, geo = new THREE.BufferGeometry(), idx = [];
    this.pos = new Float32Array(N * 6); this.col = new Float32Array(N * 6); this.color = new THREE.Color(color || '#7fe0ff');
    geo.setAttribute('position', new THREE.BufferAttribute(this.pos, 3)); geo.setAttribute('color', new THREE.BufferAttribute(this.col, 3));
    for (let i = 0; i < N - 1; i++) { const k = i * 2; idx.push(k, k + 2, k + 1, k + 1, k + 2, k + 3); }
    geo.setIndex(idx);
    this.m = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide, fog: false }));
    this.m.frustumCulled = false; this.m.renderOrder = 5; scene.add(this.m);
    this.puntos = []; this.nivel = 0;
  }
  cortar() { this.puntos.length = 0; this.nivel = 0; }
  actualizar(dt, x, y, z, fuerza) {
    this.nivel += (fuerza - this.nivel) * Math.min(1, dt * (fuerza > this.nivel ? 30 : 6));
    const P = this.puntos, u0 = P[0];
    if (!u0 || Math.hypot(u0.x - x, u0.y - y) > 0.18) P.unshift({ x, y, n: this.nivel, t: 0 }); else { u0.x = x; u0.y = y; }
    for (const p of P) p.t += dt;
    while (P.length > this.N || (P.length && P[P.length - 1].t > 0.42)) P.pop();
    this.m.visible = P.length > 2 && P.some(p => p.n > 0.03);
    if (!this.m.visible) return;
    for (let i = 0; i < this.N; i++) {
      const p = P[Math.min(i, P.length - 1)], q = P[Math.min(i + 1, P.length - 1)], r = P[Math.max(0, Math.min(i, P.length - 1) - 1)];
      let dx = r.x - q.x, dy = r.y - q.y; const l = Math.hypot(dx, dy) || 1; dx /= l; dy /= l;
      const v = i < P.length ? Math.max(0, 1 - p.t / 0.42) : 0, a = 0.5 * v, b = p.n * v * v * 0.75, k = i * 6;
      this.pos[k] = p.x - dy * a; this.pos[k + 1] = p.y + dx * a; this.pos[k + 2] = z - 0.1;
      this.pos[k + 3] = p.x + dy * a; this.pos[k + 4] = p.y - dx * a; this.pos[k + 5] = z - 0.1;
      for (const j of [0, 3]) { this.col[k + j] = this.color.r * b; this.col[k + j + 1] = this.color.g * b; this.col[k + j + 2] = this.color.b * b; }
    }
    this.m.geometry.attributes.position.needsUpdate = this.m.geometry.attributes.color.needsUpdate = true;
  }
}

// Escudo de la racha: una burbuja que brilla en el borde y se rompe al recibir un golpe
export class Escudo {
  constructor(scene) {
    const uT = uniform(0);
    const uN = uniform(0);
    this.u = { uT, uN };
    const mat = new THREE.MeshBasicNodeMaterial({
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, fog: false
    });
    mat.colorNode = Fn(() => {
      const f = pow(float(1.0).sub(max(dot(normalize(normalView), normalize(positionView.negate())), 0.0)), 2.6);
      const o = sin(positionLocal.y.mul(7.0).sub(uT.mul(4.0))).mul(0.5).add(0.5);
      return mix(vec3(0.3, 0.75, 1.0), vec3(1.0, 0.86, 0.45), o.mul(0.5))
        .mul(f.mul(float(0.75).add(o.mul(0.25))).add(0.03))
        .mul(uN);
    })();
    mat.uniforms = this.u;
    mat.userData.tslTipo = 'escudo-25d';
    this.m = new THREE.Mesh(new THREE.SphereGeometry(1.45, 28, 18), mat);
    this.m.scale.set(0.85, 1, 0.85); this.m.renderOrder = 6; this.m.visible = false; scene.add(this.m);
  }
  actualizar(dt, t, c, z, puesto) {
    this.u.uT.value = t; this.u.uN.value += ((puesto ? 1 : 0) - this.u.uN.value) * Math.min(1, dt * 8);
    this.m.visible = this.u.uN.value > 0.02; this.m.position.set(c.x, c.y + 1.1, z);
  }
}

// Partículas de ambiente alrededor de la cámara: pétalos, hojas, luciérnagas o ascuas (instanced Sprites TSL)
const AMBIENTES = {
  petalos: { n: 70, color: '#ffc4d8', tam: 0.17, v: [-0.9, -0.55, 0.15], vaiven: 0.9, op: 0.9 },
  hojas: { n: 60, color: '#e8a045', tam: 0.19, v: [-1.1, -0.7, 0.2], vaiven: 1.1, op: 0.9 },
  luciernagas: { n: 60, color: '#d9ff8a', tam: 0.13, v: [0.1, 0.06, 0], vaiven: 1.6, op: 1, brilla: true },
  ascuas: { n: 70, color: '#ff9a3a', tam: 0.1, v: [0.35, 0.8, 0], vaiven: 0.7, op: 1, brilla: true }
};
function texParticula(brilla) {
  const c = document.createElement('canvas'); c.width = c.height = 32; const x = c.getContext('2d');
  if (brilla) { const g = x.createRadialGradient(16, 16, 0, 16, 16, 16); g.addColorStop(0, 'rgba(255,255,255,1)'); g.addColorStop(0.3, 'rgba(255,255,255,0.7)'); g.addColorStop(1, 'rgba(255,255,255,0)'); x.fillStyle = g; x.fillRect(0, 0, 32, 32); }
  else { x.fillStyle = '#fff'; x.translate(16, 16); x.rotate(0.6); x.beginPath(); x.moveTo(0, -14); x.quadraticCurveTo(10, -2, 0, 14); x.quadraticCurveTo(-10, -2, 0, -14); x.fill(); }
  return new THREE.CanvasTexture(c);
}
export function crearAmbiente(scene, tipo) {
  const A = AMBIENTES[tipo];
  if (!A) return null;
  const n = A.n, pos = new Float32Array(n * 3), sem = new Float32Array(n), L = [38, 20, 16];
  for (let i = 0; i < n; i++) { for (let k = 0; k < 3; k++) pos[i * 3 + k] = Math.random() * L[k]; sem[i] = Math.random(); }
  const geo = crearGeometriaSpritesInstanciados(n, [
    ['aPos', pos, 3],
    ['sem', sem, 1]
  ]);
  const mapaTex = texParticula(A.brilla);
  const tMapa = texture(mapaTex);
  const u = {
    uT: uniform(0),
    uC: uniform(new THREE.Vector3()),
    uL: uniform(new THREE.Vector3(...L)),
    uV: uniform(new THREE.Vector3(...A.v)),
    uTam: uniform(A.tam),
    uAlto: uniform(400),
    uVaiven: uniform(A.vaiven),
    uColor: uniform(new THREE.Color(A.color)),
    uOp: uniform(A.op),
    uBrilla: uniform(A.brilla ? 1 : 0),
    uLuz: uniform(1),
    uMapa: tMapa
  };
  const aPos = attribute('aPos', 'vec3');
  const aSem = attribute('sem', 'float');
  const pWrapped = Fn(() => {
    const p = aPos.add(u.uV.mul(u.uT).mul(float(0.6).add(aSem.mul(0.8)))).toVar();
    p.x.addAssign(sin(u.uT.mul(float(0.7).add(aSem)).add(aSem.mul(40.0))).mul(u.uVaiven));
    p.y.addAssign(cos(u.uT.mul(float(0.5).add(aSem)).add(aSem.mul(70.0))).mul(u.uVaiven).mul(0.5));
    return mod(p.sub(u.uC).add(u.uL.mul(0.5)), u.uL).sub(u.uL.mul(0.5));
  })();
  const bFade = abs(pWrapped).div(u.uL.mul(0.5));
  const vA = varying(float(1.0).sub(smoothstep(0.75, 1.0, max(bFade.x, max(bFade.y, bFade.z)))), 'vAmbA');
  const vS = varying(aSem, 'vAmbS');

  const mat = new THREE.SpriteNodeMaterial({
    transparent: true, depthWrite: false, sizeAttenuation: true, fog: false,
    blending: A.brilla ? THREE.AdditiveBlending : THREE.NormalBlending
  });
  mat.positionNode = pWrapped.add(u.uC);
  mat.scaleNode = u.uTam.mul(float(0.7).add(aSem.mul(0.7)));
  mat.rotationNode = float(1.0).sub(u.uBrilla).mul(u.uT.mul(float(0.8).add(aSem)).add(aSem.mul(6.0)));
  mat.colorNode = u.uColor.mul(float(0.8).add(vS.mul(0.4))).mul(mix(u.uLuz, 1.0, u.uBrilla));
  mat.opacityNode = Fn(() => {
    const q = uv().sub(0.5).toVar();
    const squash = mix(float(0.35).add(abs(cos(u.uT.mul(float(1.0).add(vS)).add(vS.mul(9.0)))).mul(0.65)), 1.0, u.uBrilla);
    q.x.divAssign(squash);
    If(abs(q.x).greaterThan(0.5).or(abs(q.y).greaterThan(0.5)), () => { Discard(); });
    const titila = mix(1.0, float(0.35).add(sin(u.uT.mul(float(1.5).add(vS.mul(2.0))).add(vS.mul(30.0))).mul(0.65)), u.uBrilla);
    const a = tMapa.sample(q.add(0.5)).a.mul(vA).mul(u.uOp).mul(titila);
    If(a.lessThan(0.02), () => { Discard(); });
    return a;
  })();
  mat.uniforms = u;
  mat.userData.tslTipo = 'ambiente-25d-' + tipo;

  const m = new THREE.Sprite(mat);
  m.geometry = geo;
  m.count = n;
  m.frustumCulled = false; m.renderOrder = 5; m.name = 'ambiente-' + tipo; scene.add(m);
  return { m, u, actualizar(t, x, y, z, altoPx, luz) { u.uT.value = t; u.uC.value.set(x, y + 3, z - 2); u.uAlto.value = altoPx * 1.37; u.uLuz.value = luz; } };
}

// El fantasma del récord: una luz con forma de estrella que recorre tu mejor carrera
export class Fantasma {
  constructor(scene) {
    this.g = new THREE.Group(); scene.add(this.g); this.g.visible = false;
    this.mat = new THREE.MeshBasicMaterial({ color: '#b9a4ff', transparent: true, opacity: 0.75, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide, fog: false });
    this.e = new THREE.Mesh(new THREE.ShapeGeometry(formaEstrella(0.42, 0.17, 4)), this.mat); this.g.add(this.e);
    this.halo = new THREE.Mesh(new THREE.RingGeometry(0.5, 0.56, 32), this.mat); this.g.add(this.halo);
    this.estela = new Estela(scene, '#8f7bff');
  }
  actualizar(dt, t, p, z) {
    this.g.visible = !!p;
    if (!p) { this.estela.m.visible = false; return; }
    this.g.position.set(p.x, p.y + 1.2 + Math.sin(t * 3) * 0.1, z - 0.8); this.e.rotation.z = t * 1.4; this.halo.scale.setScalar(1 + Math.sin(t * 4) * 0.12);
    this.estela.actualizar(dt, p.x, p.y + 1.2, z - 0.8, 0.55);
  }
}

// Bolas de hielo de la jefa: un carámbano erizado con halo; al devolverlas se ponen doradas
export class BolasHielo {
  constructor(scene) {
    this.scene = scene; this.mapa = new Map();
    this.geo = new THREE.IcosahedronGeometry(0.42, 0); this.halo = new THREE.IcosahedronGeometry(0.66, 1);
    this.fria = new THREE.MeshStandardMaterial({ color: '#c9ecff', emissive: '#4fb4ff', emissiveIntensity: 0.9, roughness: 0.2, flatShading: true });
    this.oro = new THREE.MeshStandardMaterial({ color: '#fff0c0', emissive: '#ffb02e', emissiveIntensity: 1.4, roughness: 0.3, flatShading: true });
    this.hFrio = new THREE.MeshBasicMaterial({ color: '#4fb4ff', transparent: true, opacity: 0.3, blending: THREE.AdditiveBlending, depthWrite: false });
    this.hOro = new THREE.MeshBasicMaterial({ color: '#ffb02e', transparent: true, opacity: 0.4, blending: THREE.AdditiveBlending, depthWrite: false });
  }
  actualizar(bolas, t, z) {
    const vivas = new Set();
    for (const b of bolas) {
      vivas.add(b.id);
      let g = this.mapa.get(b.id);
      if (!g) { g = new THREE.Group(); g.add(new THREE.Mesh(this.geo, this.fria), new THREE.Mesh(this.halo, this.hFrio)); this.scene.add(g); this.mapa.set(b.id, g); }
      g.children[0].material = b.devuelta ? this.oro : this.fria; g.children[1].material = b.devuelta ? this.hOro : this.hFrio;
      g.position.set(b.x, b.y, z); g.rotation.set(t * 5, t * 7, 0); g.children[1].scale.setScalar(1 + Math.sin(t * 20) * 0.1);
    }
    for (const [id, g] of this.mapa) if (!vivas.has(id)) { this.scene.remove(g); this.mapa.delete(id); }
  }
}
