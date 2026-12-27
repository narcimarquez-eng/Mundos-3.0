// Vegetación con modelos .glb: todos los árboles de todos los bosques se dibujan por instancias, con tres
// niveles de detalle según la distancia a la cámara:
//   cerca  → el modelo completo (nodos «tronco» y «copa» del .glb)
//   medio  → la versión simplificada (nodos «tronco_medio» y «copa_medio», ver tools/preparar-arboles.mjs)
//   lejos  → un impostor: una tarjeta que mira a la cámara con la foto del árbol hecha desde 8 ángulos
// Cada 0,1 s se reparte cada árbol en su nivel y se descartan los que quedan fuera de la vista.
import * as THREE from 'three/webgpu';
import {
  Fn, If, Discard, float, vec2, vec3, vec4, uniform, texture, varying,
  attribute, referenceAttribute, uv, materialColor, output,
  positionLocal, positionGeometry, cameraPosition, cameraViewMatrix, cameraProjectionMatrix,
  modelWorldMatrix,
  dFdx, dFdy, abs, dot, normalize, length, floor, mod, atan, sqrt, log2,
  max, min, clamp, mix, smoothstep
} from 'three/tsl';
import {
  convertirANodeMaterial, copiarNodosTSL, vientoFollajeTSL,
  normalSinGiroTSL, desatFrioTSL
} from './tsl-ayuda.js';
import { generarEspecieEzTreeAsync } from './arboles-ez.js';
import { generarEspecieProcTreeAsync } from './arboles-procthree.js';
const rutaMundos = r => (typeof r === 'string' && r && !/^([a-z][a-z0-9+.-]*:|\/)/i.test(r) ? (globalThis.MUNDOS_BASE || '') : '') + r; // MUNDOS_BASE: carpeta de esta copia (p. ej. 'vendor/mundos/')

// Distancias (m) de cambio de nivel y distancia máxima, por calidad
export const DISTANCIAS = {
  baja: { cerca: 25, medio: 90, max: 1500, frame: 128, sombraMedio: false },
  media: { cerca: 45, medio: 150, max: 3000, frame: 256, sombraMedio: false },
  alta: { cerca: 90, medio: 300, max: 5000, frame: 384, sombraMedio: true }
};
const FRAMES = 8;
const FOTO = { ambiente: 2.5, sol: 2.1 }; // luz con la que se fotografía cada árbol, para que la foto se parezca al modelo cercano a mediodía

// Atributos a Float32 sin intercalar (los .glb vienen cuantizados y comprimidos con meshopt)
function aDecimal(geo) {
  for (const [n, a] of Object.entries(geo.attributes)) {
    if (a.isBufferAttribute && a.array instanceof Float32Array && !a.normalized) continue;
    const k = a.itemSize, out = new Float32Array(a.count * k);
    const get = [a.getX, a.getY, a.getZ, a.getW];
    for (let i = 0; i < a.count; i++) for (let c = 0; c < k; c++) out[i * k + c] = get[c].call(a, i);
    geo.setAttribute(n, new THREE.BufferAttribute(out, k));
  }
  return geo;
}

// Normales «de copa» (esféricas radiales) y oclusión ambiental interior/base (35-45%) para volumen 3D real.
function normalesDeCopa(geos, mezcla, soloNormales = false) {
  const caja = new THREE.Box3().setFromBufferAttribute(geos[0].attributes.position);
  const c = caja.getCenter(new THREE.Vector3()), e = caja.getSize(new THREE.Vector3()).multiplyScalar(0.5);
  e.max(new THREE.Vector3(0.05, 0.05, 0.05));
  const altoCopa = Math.max(0.05, caja.max.y - caja.min.y);
  const cyAO = caja.min.y + altoCopa * 0.45;
  const v = new THREE.Vector3(), n = new THREE.Vector3();
  for (const g of geos) {
    if (g.userData && g.userData.sombreadoCopa3D) continue;
    const P = g.attributes.position, N = g.attributes.normal;
    let C = g.attributes.color;
    const crearColor = !C && !soloNormales;
    const cols = crearColor ? new Float32Array(P.count * 3) : null;
    for (let i = 0; i < P.count; i++) {
      const px = P.getX(i), py = P.getY(i), pz = P.getZ(i);
      const dx = (px - c.x) / e.x;
      const dy = (py - cyAO) / e.y;
      const dz = (pz - c.z) / e.z;
      v.set(dx, dy + 0.22, dz).normalize();
      n.set(N.getX(i), N.getY(i), N.getZ(i));
      n.lerp(v, mezcla).normalize();
      N.setXYZ(i, n.x, n.y, n.z);

      if (!soloNormales) {
        const rRad = Math.min(1.25, Math.hypot(dx, dy * 0.80, dz));
        const rXZ = Math.min(1.20, Math.hypot(dx, dz));
        const hNorm = Math.max(0, Math.min(1, (py - caja.min.y) / altoCopa));
        const ext = Math.max(0, Math.min(1, rRad * 0.52 + hNorm * 0.34 + rXZ * 0.16));
        const t = Math.max(0, Math.min(1, (ext - 0.08) / 0.86));
        const sT = t * t * (3 - 2 * t);
        // Limitar oclusión interna máxima (~28%) para que las copas mantengan volumen sin empastarse en sombra
        const sombraBajo = dy < 0 ? Math.max(-0.04, dy * 0.05) : 0;
        const ao = Math.max(0.72, Math.min(1.06, 0.72 + 0.34 * sT + sombraBajo));
        if (crearColor) {
          cols[i * 3] = ao; cols[i * 3 + 1] = ao; cols[i * 3 + 2] = ao;
        } else {
          C.setXYZ(i, Math.min(1.12, C.getX(i) * ao), Math.min(1.12, C.getY(i) * ao), Math.min(1.12, C.getZ(i) * ao));
        }
      }
    }
    N.needsUpdate = true;
    if (crearColor) g.setAttribute('color', new THREE.BufferAttribute(cols, 3));
    else if (C && !soloNormales) C.needsUpdate = true;
    g.userData.sombreadoCopa3D = true;
  }
}
export const COPA = { value: new THREE.Vector2(0.3, 0.7) };
let _uCopa = null;
function nodoCopa() {
  if (!_uCopa) _uCopa = uniform(COPA.value.clone()).onFrameUpdate(() => COPA.value);
  return _uCopa;
}

// Balanceo con el viento en TSL: tronco flexible + movimiento suave de viento por racimo de hojas.
// Devuelve un NodeMaterial (si recibe uno clásico, lo convierte preservando propiedades y userData).
export function conViento(matIn, vientoRef, hojas, desatFrioRef) {
  const mat = convertirANodeMaterial(matIn, THREE.MeshStandardNodeMaterial);
  const uViento = (vientoRef && vientoRef.isNode)
    ? vientoRef
    : uniform((vientoRef && vientoRef.value) || 0).onFrameUpdate(() => (vientoRef && vientoRef.value) || 0);
  mat.positionNode = vientoFollajeTSL({ uViento, hojas: !!hojas });
  if (hojas) {
    const uDesatFrio = (desatFrioRef && desatFrioRef.isNode)
      ? desatFrioRef
      : uniform((desatFrioRef && desatFrioRef.value) || 0).onFrameUpdate(() => (desatFrioRef && desatFrioRef.value) || 0);
    const uCopa = nodoCopa();
    const texImg = mat.map && mat.map.image;
    const tw = (texImg && texImg.width) || 512;
    const th = (texImg && texImg.height) || 512;
    const tMap = mat.map ? texture(mat.map) : null;
    mat.colorNode = Fn(() => {
      const base = materialColor.rgb.toVar();
      If(uDesatFrio.greaterThan(0.001), () => {
        base.assign(desatFrioTSL(base, uDesatFrio));
      });
      return base;
    })();
    if (tMap) {
      mat.opacityNode = Fn(() => {
        const texel = uv().mul(vec2(tw, th));
        const tdx = dFdx(texel);
        const tdy = dFdy(texel);
        const boost = float(1.0).add(uCopa.x.mul(max(0.0, log2(max(dot(tdx, tdx), dot(tdy, tdy))).mul(0.5))));
        return tMap.sample(uv()).a.mul(boost);
      })();
    }
    mat.normalNode = normalSinGiroTSL();
    mat.userData.tslTipo = 'arbol-copa';
  } else {
    mat.userData.tslTipo = 'arbol-tronco';
  }
  return mat;
}

// Huella de las copas vistas desde arriba, para la sombra de los árboles que ya no dan sombra de verdad (los lejanos y,
// en calidad baja, todos). arboles: [x, z, radio, …]; escribe en `datos` (n × n, 0–255) el cuadrado de -lado a lado metros
export function pintarHuellas(arboles, datos, n, lado) {
  datos.fill(0);
  const m = 2 * lado / n;
  for (let k = 0; k < arboles.length; k += 3) {
    // en mapas enormes la copa cabe en un texel: se ensancha y se aclara para que no parpadee
    const r0 = arboles[k + 2] / m, r = Math.max(1.2, r0), fuerza = 0.92 * Math.min(1, (r0 * r0) / (r * r));
    const cx = (arboles[k] + lado) / m - 0.5, cz = (arboles[k + 1] + lado) / m - 0.5;
    for (let j = Math.max(0, Math.ceil(cz - r)); j <= Math.min(n - 1, cz + r); j++) for (let i = Math.max(0, Math.ceil(cx - r)); i <= Math.min(n - 1, cx + r); i++) {
      const d = Math.hypot(i - cx, j - cz) / r; if (d >= 1) continue;
      const q = 1 - d * d, o = j * n + i;
      datos[o] += (255 - datos[o]) * fuerza * Math.min(1, q * 1.35);
    }
  }
  return datos;
}

export class Vegetacion {
  // opts: { renderer, loader (GLTFLoader con MeshoptDecoder), calidad, especies: { id: { archivo, alto } }, alCambiar }
  constructor(opts) {
    this.o = opts;
    this.d = DISTANCIAS[opts.calidad] || DISTANCIAS.media;
    this.grupo = new THREE.Group(); this.grupo.name = 'vegetacion';
    this.viento = { value: 0 };
    this.luz = { value: 1 };
    this.ambienteFrio = { value: 0 };
    this.sol = { value: new THREE.Vector3(0.4, 0.8, 0.45) }; // hacia el sol (o la luna); da volumen a los árboles lejanos
    this.borde = { value: new THREE.Vector2(0, 0) }; // medio lado del mapa y escala de la bruma de la sierra (0 = sin sierra)
    // Sombra pintada en el suelo (la lee materialTerreno): huella y { x: medio lado (0 = no hay), y: distancia desde la que se ve, z: fuerza }
    this.sombras = { uArbHuella: { value: null }, uArb: { value: new THREE.Vector3(0, opts.calidad === 'baja' ? 0 : opts.calidad === 'alta' ? this.d.medio : this.d.cerca, 1) } };
    this.especies = new Map();   // id → Promise<especie>
    this.listas = new Map();     // especie id → estado de dibujo
    this.registros = new Map();  // clave (id del elemento) → [árboles]
    this.sucio = true; this.t = 0;
    this.frustum = new THREE.Frustum(); this.mProy = new THREE.Matrix4();
    this.m4 = new THREE.Matrix4(); this.q = new THREE.Quaternion(); this.v = new THREE.Vector3(); this.s = new THREE.Vector3(); this.eje = new THREE.Vector3(0, 1, 0);
    this._euler = new THREE.Euler(0, 0, 0, 'YXZ');
  }

  // --- Carga de una especie: geometrías normalizadas a 1 m de alto, materiales y foto para el impostor ---
  especie(id) {
    if (this.especies.has(id)) return this.especies.get(id);
    const [baseId, varStr] = String(id).split('#');
    const variante = varStr ? (parseInt(varStr, 10) || 0) : 0;
    const def = this.o.especies[baseId] || (baseId.startsWith('pt:') ? { procTree: baseId, alto: 0 } : null);
    const p = (async () => {
      if (!def) throw new Error('Especie desconocida: ' + id);
      const geos = {};
      let matTronco, matCopa;
      let altoDesdeGen = 0;
      if (def.procTree) {
        const pt = await generarEspecieProcTreeAsync(def.procTree, { variante, calidad: this.o.calidad });
        geos.tronco = pt.tronco;
        geos.copa = pt.copa;
        if (pt.tronco_medio) geos.tronco_medio = pt.tronco_medio;
        if (pt.copa_medio) geos.copa_medio = pt.copa_medio;
        matTronco = pt.matTronco;
        matCopa = pt.matCopa;
        altoDesdeGen = pt.altoDefecto || 0;
      } else if (def.ezTree) {
        const ez = await generarEspecieEzTreeAsync(def.ezTree, { variante });
        geos.tronco = ez.tronco;
        geos.copa = ez.copa;
        if (ez.tronco_medio) geos.tronco_medio = ez.tronco_medio;
        if (ez.copa_medio) geos.copa_medio = ez.copa_medio;
        matTronco = ez.matTronco;
        matCopa = ez.matCopa;
      } else {
        const gltf = await this.o.loader.loadAsync(rutaMundos(def.archivo));
        gltf.scene.updateMatrixWorld(true);
        const partes = {};
        gltf.scene.traverse(o => { if (o.isMesh && /^(tronco|copa)(_medio)?$/.test(o.name)) partes[o.name] = o; });
        if (!partes.tronco || !partes.copa) throw new Error(def.archivo + ': faltan los nodos «tronco» y «copa» (prepáralo con tools/preparar-arboles.mjs)');
        for (const [n, m] of Object.entries(partes)) {
          const g = aDecimal(m.geometry.clone()); g.applyMatrix4(m.matrixWorld);
          if (!g.attributes.normal) g.computeVertexNormals();
          geos[n] = g;
        }
        matTronco = partes.tronco.material.clone();
        matCopa = partes.copa.material.clone();
      }
      const caja = new THREE.Box3();
      caja.union(new THREE.Box3().setFromBufferAttribute(geos.tronco.attributes.position));
      caja.union(new THREE.Box3().setFromBufferAttribute(geos.copa.attributes.position));
      let alto, ancho;
      if (def.ezTree || def.procTree) {
        // EZ-Tree y ProcThreeTree nacen en (0,0,0) con base/raíces en y=0: mantener el tronco anclado exactamente en el suelo y centrado en XZ
        alto = Math.max(0.01, caja.max.y);
        for (const g of Object.values(geos)) { g.scale(1 / alto, 1 / alto, 1 / alto); g.computeBoundingSphere(); }
        ancho = Math.max(Math.abs(caja.min.x), Math.abs(caja.max.x), Math.abs(caja.min.z), Math.abs(caja.max.z)) * 2 / alto;
      } else {
        alto = Math.max(0.01, caja.max.y - caja.min.y);
        const cx = (caja.min.x + caja.max.x) / 2, cz = (caja.min.z + caja.max.z) / 2;
        for (const g of Object.values(geos)) { g.translate(-cx, -caja.min.y, -cz); g.scale(1 / alto, 1 / alto, 1 / alto); g.computeBoundingSphere(); }
        ancho = Math.max(caja.max.x - caja.min.x, caja.max.z - caja.min.z) / alto;
      }
      // ProcThreeTree ya trae AO/gradiente botánico por vértice: suavizamos solo normales radiales sin oscurecer doblemente
      normalesDeCopa([geos.copa, geos.copa_medio].filter(Boolean), def.procTree ? 0.56 : 0.84, !!def.procTree);
      matCopa.vertexColors = true;
      if (def.tinteCopa) matCopa.color.set(def.tinteCopa);
      matCopa.roughness = Math.max(0.76, matCopa.roughness || 0.82);
      matCopa.alphaTest = Math.max(0.36, matCopa.alphaTest || 0.44); matCopa.transparent = false; matCopa.side = THREE.DoubleSide;
      matCopa.alphaToCoverage = true;
      // Emisivo muy contenido: el wrap lighting y la translucidez direccional ya iluminan suavemente las hojas sin quemarlas
      matCopa.emissiveMap = matCopa.map; matCopa.emissive = new THREE.Color(1, 1, 1); matCopa.emissiveIntensity = (def.ezTree || def.procTree ? 0.058 : 0.052) * this.luz.value;
      matCopa = conViento(matCopa, this.viento, true, this.ambienteFrio);
      matTronco = conViento(matTronco, this.viento, false);
      this.materialesCopa = (this.materialesCopa || []).concat(matCopa);
      const esp = {
        id, alto: def.alto || altoDesdeGen || alto, ancho,
        cerca: [[geos.tronco, matTronco], [geos.copa, matCopa]],
        medio: [[geos.tronco_medio || geos.tronco, matTronco], [geos.copa_medio || geos.copa, matCopa]]
      };
      esp.impostor = this._fotografiar(esp);
      this.sucio = true;
      if (this.o.alCambiar) this.o.alCambiar();
      return esp;
    })();
    p.catch(e => console.warn('Árbol', id, e));
    this.especies.set(id, p);
    return p;
  }

  // Foto del árbol desde FRAMES ángulos alrededor, en una sola textura
  _fotografiar(esp) {
    const r = this.o.renderer;
    const W = esp.ancho * 1.04, H = 1.02;
    const fh = this.d.frame, fw = Math.max(32, Math.round(fh * W / H));
    const rt = new THREE.RenderTarget(fw * FRAMES, fh, { type: THREE.HalfFloatType, samples: 0, generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter, magFilter: THREE.LinearFilter });
    const escena = new THREE.Scene();
    for (const [g, m] of esp.cerca) {
      const mf = m.clone();
      mf.alphaToCoverage = false;
      copiarNodosTSL(mf, m);
      escena.add(new THREE.Mesh(g, mf));
    }
    escena.add(new THREE.AmbientLight('#d6e0ff', FOTO.ambiente));
    const sol = new THREE.DirectionalLight('#fff4e0', FOTO.sol); escena.add(sol, sol.target);
    const cam = new THREE.OrthographicCamera(-W / 2, W / 2, H - 0.01, -0.01, 0.01, 20);
    const antes = {
      rt: r.getRenderTarget(),
      color: r.getClearColor ? r.getClearColor(new THREE.Color()) : new THREE.Color(0),
      alfa: r.getClearAlpha ? r.getClearAlpha() : 1,
      auto: r.autoClear,
      sombras: r.shadowMap.enabled,
      desat: this.ambienteFrio.value
    };
    this.ambienteFrio.value = 0;
    r.shadowMap.enabled = false;
    r.setRenderTarget(rt); r.setClearColor(0x000000, 0); r.clear();
    r.autoClear = false;
    for (let k = 0; k < FRAMES; k++) {
      const a = k / FRAMES * Math.PI * 2;
      cam.position.set(Math.sin(a) * 5, 0, Math.cos(a) * 5); cam.lookAt(0, 0, 0);
      sol.position.set(Math.sin(a + 0.6) * 3, 4, Math.cos(a + 0.6) * 3);
      rt.viewport.set(k * fw, 0, fw, fh); rt.scissor.set(k * fw, 0, fw, fh); rt.scissorTest = true;
      r.setRenderTarget(rt);
      r.render(escena, cam);
    }
    rt.scissorTest = false;
    this.ambienteFrio.value = antes.desat;
    r.setRenderTarget(antes.rt); r.setClearColor(antes.color, antes.alfa); r.autoClear = antes.auto; r.shadowMap.enabled = antes.sombras;

    const uMapa = texture(rt.texture);
    const uF = uniform(FRAMES);
    const uW = uniform(W);
    const uH = uniform(H);
    const uLuz = uniform(this.luz.value).onFrameUpdate(() => this.luz.value);
    const uBorde = uniform(this.borde.value.clone()).onFrameUpdate(() => this.borde.value);
    const uSol = uniform(this.sol.value.clone()).onFrameUpdate(() => this.sol.value);
    const uDesatFrio = uniform(this.ambienteFrio.value).onFrameUpdate(() => this.ambienteFrio.value);
    const uFogColor = uniform(new THREE.Color('#bcd3e6'));
    const uFogOn = uniform(0);
    const uFogNear = uniform(0);
    const uFogFar = uniform(1);
    const uFogDensity = uniform(0);
    uFogOn.onRenderUpdate(({ scene }) => {
      const f = scene && scene.fog;
      if (!f) return 0;
      uFogColor.value.copy(f.color);
      if (f.isFogExp2) { uFogDensity.value = f.density; return 2; }
      uFogNear.value = f.near; uFogFar.value = f.far; return 1;
    });

    const mat = new THREE.MeshBasicNodeMaterial({ fog: false, toneMapped: true });
    mat.userData.sinSSAO = true;
    mat.userData.tslTipo = 'arbol-impostor';
    mat.uniforms = { uMapa, uF, uW, uH, uLuz, uBorde, uSol, uDesatFrio };

    const mInst = Fn((_, builder) => (
      (builder.object && builder.object.isInstancedMesh && builder.object.instanceMatrix)
        ? modelWorldMatrix.mul(referenceAttribute('instanceMatrix', 'mat4'))
        : modelWorldMatrix
    ))();
    const oInst = mInst.element(3).xyz;
    const escInst = length(mInst.element(1).xyz);
    const giroInst = atan(mInst.element(0).z.negate(), mInst.element(0).x);
    const aInst = cameraPosition.sub(oInst);
    const angInst = atan(aInst.x, aInst.z).sub(giroInst);
    const frInst = mod(floor(angInst.div(6.28318530718).mul(uF).add(0.5)), uF);
    const derInst = normalize(vec3(aInst.z.add(1e-5), 0.0, aInst.x.negate()));
    const wInst = oInst.add(derInst.mul(positionGeometry.x.mul(uW).mul(escInst)))
      .add(vec3(0.0, positionGeometry.y.mul(uH).sub(0.01).mul(escInst), 0.0));
    const hDirInst = normalize(vec3(aInst.x, 0.0, aInst.z.add(1e-5)));
    const vSolImp = varying(vec3(dot(derInst, uSol), uSol.y, dot(hDirInst, uSol)), 'vImpSol');
    const vLadoImp = varying(vec2(positionGeometry.x.mul(2.0), positionGeometry.y.mul(2.2).sub(1.2)), 'vImpLado');
    const vUvImp = varying(vec2(frInst.add(positionGeometry.x).add(0.5).div(uF), float(1.0).sub(positionGeometry.y)), 'vImpUv');
    const vBrumaImp = varying(
      uBorde.y.greaterThan(0.0).and(max(abs(oInst.x), abs(oInst.z)).greaterThan(uBorde.x))
        .select(smoothstep(0.12, 0.95, length(aInst).div(max(uBorde.y, 1e-4))).mul(0.62), float(0.0)),
      'vImpBruma'
    );
    const vTinteNode = Fn((_, builder) => (
      (builder.object && builder.object.instanceColor) ? referenceAttribute('instanceColor', 'vec3') : vec3(1.0)
    ))();
    const vTinteImp = varying(vTinteNode, 'vImpTinte');
    const mvPos = cameraViewMatrix.mul(vec4(wInst, 1.0));
    const vDistImp = varying(mvPos.z.negate(), 'vImpDist');

    mat.vertexNode = cameraProjectionMatrix.mul(mvPos);
    mat.colorNode = Fn(() => {
      const c = uMapa.sample(vUvImp);
      If(c.a.lessThan(0.5), () => { Discard(); });
      const col = c.rgb.div(max(c.a, 0.001)).mul(vTinteImp).toVar();
      const nCopa = normalize(vec3(vLadoImp, sqrt(max(0.05, float(1.0).sub(dot(vLadoImp, vLadoImp))))));
      col.mulAssign(float(0.82).add(smoothstep(-0.7, 0.9, dot(nCopa, vSolImp)).mul(0.36)));
      If(uDesatFrio.greaterThan(0.001), () => {
        col.assign(desatFrioTSL(col, uDesatFrio));
      });
      return col.mul(uLuz).mul(mix(0.8, 1.0, smoothstep(0.55, 0.95, uLuz)));
    })();
    mat.outputNode = Fn(() => {
      const rgb = output.rgb.toVar();
      If(uFogOn.equal(1), () => {
        const f = clamp(vDistImp.sub(uFogNear).div(max(uFogFar.sub(uFogNear), 1e-4)), 0.0, 1.0);
        rgb.assign(mix(rgb, uFogColor, f));
      }).ElseIf(uFogOn.equal(2), () => {
        const d = uFogDensity.mul(vDistImp);
        const f = float(1.0).sub(d.mul(d).negate().exp());
        rgb.assign(mix(rgb, uFogColor, clamp(f, 0.0, 1.0)));
      });
      rgb.assign(mix(rgb, uFogColor, vBrumaImp));
      return vec4(rgb, 1.0);
    })();

    const geo = new THREE.PlaneGeometry(1, 1).translate(0, 0.5, 0);
    return { mat, geo, rt };
  }

  // --- Registro de árboles. arboles: [{ e: especie, x, y, z, alto (m, 0 = el del modelo), rot (rad), tinte,
  // fondo: true = decorado al que no se llega: pasa del modelo completo a la foto, sin el nivel medio }] ---
  registrar(clave, arboles) {
    this.registros.set(clave, arboles);
    for (const a of arboles) this.especie(a.e);
    this.sucio = true;
  }
  quitar(clave) { if (this.registros.delete(clave)) this.sucio = true; }
  limpiar() { this.registros.clear(); this.sucio = true; }
  setLuz(f, dirSol) { if (dirSol) this.sol.value.copy(dirSol); this.luz.value = f; this.sombras.uArb.value.z = 0.3 + 0.7 * Math.min(1, f); for (const m of this.materialesCopa || []) m.emissiveIntensity = 0.055 * f; }
  setAtmosferaFria(f) { this.ambienteFrio.value = THREE.MathUtils.clamp(f == null ? 0 : Number(f), 0, 1); }

  _pintarSombras() {
    this._sombraSucia = false; this._tSombra = performance.now();
    const u = this.sombras, a = this._huellas || [];
    if (!a.length) { u.uArb.value.x = 0; return; }
    let lado = 0;
    for (let k = 0; k < a.length; k += 3) lado = Math.max(lado, Math.abs(a[k]) + a[k + 2], Math.abs(a[k + 1]) + a[k + 2]);
    lado += 14; // sitio para la sombra desplazada por el sol
    const n = lado > 700 ? 2048 : lado > 200 ? 1024 : 512;
    let t = u.uArbHuella.value;
    if (!t || t.image.width !== n) {
      if (t) t.dispose();
      t = new THREE.DataTexture(new Uint8Array(n * n), n, n, THREE.RedFormat, THREE.UnsignedByteType);
      t.magFilter = THREE.LinearFilter; t.minFilter = THREE.LinearMipmapLinearFilter; t.generateMipmaps = true; t.anisotropy = 4;
      u.uArbHuella.value = t;
    }
    pintarHuellas(a, t.image.data, n, lado); t.needsUpdate = true;
    u.uArb.value.x = lado;
  }

  // Rehace, por especie, el conjunto de matrices de todos los árboles registrados
  async _reconstruir() {
    this.sucio = false;
    const porEsp = new Map(), huellas = [];
    for (const lista of this.registros.values()) for (const a of lista) { if (!porEsp.has(a.e)) porEsp.set(a.e, []); porEsp.get(a.e).push(a); }
    for (const [id, est] of this.listas) if (!porEsp.has(id)) { this._borrarMallas(est); this.listas.delete(id); }
    for (const [id, arboles] of porEsp) {
      let esp;
      try { esp = await this.especie(id); } catch (e) { continue; }
      if (this.sucio) return; // ha cambiado mientras cargaba: se rehará en la próxima vuelta
      let est = this.listas.get(id);
      const n = arboles.length;
      if (!est || est.cap < n) { if (est) this._borrarMallas(est); est = this._crearMallas(esp, Math.ceil(n * 1.25) + 8); this.listas.set(id, est); }
      est.n = n;
      const col = new THREE.Color();
      arboles.forEach((a, i) => {
        const alto = a.alto > 0 ? a.alto : esp.alto;
        const escXZ = a.escXZ > 0 ? a.escXZ : 1;
        this.v.set(a.x, a.y, a.z);
        if (a.tiltX || a.tiltZ) {
          this._euler.set(a.tiltX || 0, a.rot || 0, a.tiltZ || 0);
          this.q.setFromEuler(this._euler);
        } else {
          this.q.setFromAxisAngle(this.eje, a.rot || 0);
        }
        this.s.set(alto * escXZ, alto, alto * escXZ);
        this.m4.compose(this.v, this.q, this.s).toArray(est.mat, i * 16);
        est.fondo[i] = a.fondo ? 1 : 0;
        huellas.push(a.x, a.z, alto * escXZ * esp.ancho * 0.46);
        est.esf[i * 4] = a.x; est.esf[i * 4 + 1] = a.y + alto * 0.5; est.esf[i * 4 + 2] = a.z;
        est.esf[i * 4 + 3] = alto * Math.max(0.55, esp.ancho * 0.6 * Math.max(1, escXZ));
        if (a.color) col.set(a.color).multiplyScalar(a.tinte || 1);
        else col.setScalar(a.tinte || 1);
        col.toArray(est.col, i * 3);
      });
    }
    this._huellas = huellas; this._sombraSucia = true;
    this._repartir(this._ultimaCamara);
  }
  _crearMallas(esp, cap) {
    // La copa no recibe sombras: sus tarjetas se taparían unas a otras y quedaría casi negra
    const hacer = (geo, mat, sombra, recibe) => {
      const im = new THREE.InstancedMesh(geo, mat, cap);
      im.count = 0; im.frustumCulled = false; im.castShadow = sombra; im.receiveShadow = recibe !== false;
      im.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      im.setColorAt(0, new THREE.Color(1, 1, 1));
      this.grupo.add(im); return im;
    };
    return {
      cap, n: 0, mat: new Float32Array(cap * 16), esf: new Float32Array(cap * 4), fondo: new Uint8Array(cap), col: new Float32Array(cap * 3),
      cerca: esp.cerca.map(([g, m], k) => hacer(g, m, true, k === 0)),
      medio: esp.medio.map(([g, m], k) => hacer(g, m, this.d.sombraMedio, k === 0)),
      lejos: [hacer(esp.impostor.geo, esp.impostor.mat, false, false)]
    };
  }
  _borrarMallas(est) { for (const im of [...est.cerca, ...est.medio, ...est.lejos]) { this.grupo.remove(im); im.dispose(); } }

  // Reparte cada árbol en su nivel de detalle (y quita los que no se ven)
  _repartir(camara) {
    if (!camara) return;
    this.mProy.multiplyMatrices(camara.projectionMatrix, camara.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(this.mProy);
    const pl = this.frustum.planes, cp = camara.position;
    const d1 = this.d.cerca * this.d.cerca, d2 = this.d.medio * this.d.medio, d3 = this.d.max * this.d.max;
    for (const est of this.listas.values()) {
      let nc = 0, nm = 0, nl = 0;
      const mc = est.cerca.map(im => im.instanceMatrix.array), mm = est.medio.map(im => im.instanceMatrix.array), ml = est.lejos[0].instanceMatrix.array;
      const cc = est.cerca.map(im => im.instanceColor.array), cm = est.medio.map(im => im.instanceColor.array), cl = est.lejos[0].instanceColor.array;
      for (let i = 0; i < est.n; i++) {
        const x = est.esf[i * 4], y = est.esf[i * 4 + 1], z = est.esf[i * 4 + 2], r = est.esf[i * 4 + 3];
        let fuera = false;
        for (let k = 0; k < 6; k++) { const p = pl[k]; if (p.normal.x * x + p.normal.y * y + p.normal.z * z + p.constant < -r) { fuera = true; break; } }
        if (fuera || (est.fondo[i] && !(this.borde.value.y > 0))) continue; // sin sierra a la vista, sus árboles no flotan
        const dx = x - cp.x, dy = y - cp.y, dz = z - cp.z, d = dx * dx + dy * dy + dz * dz;
        const m = est.mat.subarray(i * 16, i * 16 + 16), c = est.col.subarray(i * 3, i * 3 + 3);
        if (d < d1) { for (let k = 0; k < mc.length; k++) { mc[k].set(m, nc * 16); cc[k].set(c, nc * 3); } nc++; }
        else if (d < d2 && !est.fondo[i]) { for (let k = 0; k < mm.length; k++) { mm[k].set(m, nm * 16); cm[k].set(c, nm * 3); } nm++; }
        else if (d < d3) { ml.set(m, nl * 16); cl.set(c, nl * 3); nl++; }
      }
      const fijar = (lista, n) => { for (const im of lista) { im.count = n; for (const [a, w] of [[im.instanceMatrix, 16], [im.instanceColor, 3]]) { a.clearUpdateRanges(); if (n) a.addUpdateRange(0, n * w); a.needsUpdate = n > 0; } } };
      fijar(est.cerca, nc); fijar(est.medio, nm); fijar(est.lejos, nl);
    }
  }

  // Para una imagen suelta (capturas): los árboles de esta cámara, ya, sin esperar al reparto de cada 0,1 s
  async alDia(camara) {
    this._ultimaCamara = camara;
    const obra = (async () => { await this._obra; for (let k = 0; k < 4 && this.sucio; k++) await (this._obra = this._reconstruir()); })();
    await Promise.race([obra, new Promise(r => setTimeout(r, 5000))]); // un modelo que no llega no bloquea la captura
    this._repartir(camara);
  }

  actualizar(camara, dt) {
    this.viento.value += dt;
    this._ultimaCamara = camara;
    if (this.sucio) { this._obra = this._reconstruir(); return; }
    if (this._sombraSucia && performance.now() - (this._tSombra || -1e9) > 400) this._pintarSombras(); // en el editor, arrastrar un árbol no la rehace a cada paso
    this.t += dt;
    if (this.t < 0.1) return;
    this.t = 0;
    this._repartir(camara);
  }

  // Cuántos árboles hay y cuántos se dibujan en cada nivel (para depurar)
  resumen() {
    const r = { especies: this.listas.size, arboles: 0, cerca: 0, medio: 0, lejos: 0 };
    for (const e of this.listas.values()) { r.arboles += e.n; r.cerca += e.cerca[0].count; r.medio += e.medio[0].count; r.lejos += e.lejos[0].count; }
    return r;
  }
}
