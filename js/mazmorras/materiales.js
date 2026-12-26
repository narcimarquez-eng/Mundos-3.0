// Materiales de la mazmorra (WebGPU / TSL). La luz ya viene calculada (js/mazmorras/luz.js) en una textura o en cada vértice, con la
// dirección de la que llega para que el relieve de la piedra responda. Solo el farol del jugador se calcula al dibujar.
import * as THREE from 'three/webgpu';
import {
  Fn, If, float, vec2, vec3, vec4, uniform, texture, varying, attribute, uv,
  positionLocal, positionWorld, normalWorldGeometry, positionView,
  cameraPosition, cameraProjectionMatrix, modelViewMatrix, modelWorldMatrix,
  dFdx, dFdy, abs, dot, cross, normalize, reflect, refract, length, sqrt, pow,
  exp, sin, floor, fract, sign, step, max, min, clamp, mix, smoothstep, select
} from 'three/tsl';
import { ESCALA_LUZ } from './luz.js';
import { relievesTesoro } from './tesoro.js';

const cache = new Map();
function foto(carpeta, cual, color) {
  const k = carpeta + '/' + cual; if (cache.has(k)) return cache.get(k);
  let t; const lista = new Promise(f => { t = new THREE.TextureLoader().load(`assets/texturas/pbr/${k}.jpg`, f, undefined, f); });
  t.wrapS = t.wrapT = THREE.RepeatWrapping; t.anisotropy = 4; if (color) t.colorSpace = THREE.SRGBColorSpace;
  t.userData.lista = lista; cache.set(k, t); return t;
}

const DUMMY_TEX = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1);
DUMMY_TEX.minFilter = DUMMY_TEX.magFilter = THREE.LinearFilter;
DUMMY_TEX.generateMipmaps = false;
DUMMY_TEX.needsUpdate = true;

function hash3TSL(p) {
  return fract(sin(dot(p, vec3(41.3, 289.1, 73.7))).mul(43758.5));
}
const ruido3TSL = Fn(([p]) => {
  const i = floor(p);
  const f0 = fract(p);
  const f = f0.mul(f0).mul(float(3.0).sub(f0.mul(2.0)));
  const a = mix(
    mix(hash3TSL(i), hash3TSL(i.add(vec3(1, 0, 0))), f.x),
    mix(hash3TSL(i.add(vec3(0, 1, 0))), hash3TSL(i.add(vec3(1, 1, 0))), f.x),
    f.y
  );
  const b = mix(
    mix(hash3TSL(i.add(vec3(0, 0, 1))), hash3TSL(i.add(vec3(1, 0, 1))), f.x),
    mix(hash3TSL(i.add(vec3(0, 1, 1))), hash3TSL(i.add(vec3(1, 1, 1))), f.x),
    f.y
  );
  return mix(a, b, f.z);
});
function hash2MazTSL(p) {
  return fract(sin(dot(p, vec2(41.3, 289.1))).mul(43758.5));
}
const ruido2MazTSL = Fn(([p]) => {
  const i = floor(p);
  const f0 = fract(p);
  const f = f0.mul(f0).mul(float(3.0).sub(f0.mul(2.0)));
  return mix(
    mix(hash2MazTSL(i), hash2MazTSL(i.add(vec2(1, 0))), f.x),
    mix(hash2MazTSL(i.add(vec2(0, 1))), hash2MazTSL(i.add(vec2(1, 1))), f.x),
    f.y
  );
});

let relieves = null;
function texturasTesoro() {
  if (relieves) return relieves;
  const { lado, cuno, lecho } = relievesTesoro();
  const t = (d, repite) => {
    const x = new THREE.DataTexture(d, lado, lado);
    x.minFilter = THREE.LinearMipmapLinearFilter;
    x.magFilter = THREE.LinearFilter;
    x.generateMipmaps = true;
    x.anisotropy = 4;
    if (repite) x.wrapS = x.wrapT = THREE.RepeatWrapping;
    x.needsUpdate = true;
    return x;
  };
  return (relieves = { cuno: t(cuno), lecho: t(lecho, true) });
}

function crearTexRef(dummy) {
  let _val = null;
  const node = texture(dummy);
  const ref = {
    get value() { return _val; },
    set value(v) {
      _val = v;
      node.value = v || dummy;
    }
  };
  return { ref, node };
}

export class Materiales {
  constructor(estilo, { relieve = true } = {}) {
    this.estilo = estilo; this.relieve = relieve; this.lista = []; this.fotos = new Set();
    const v3 = a => new THREE.Vector3(...a);
    const luzPair = crearTexRef(DUMMY_TEX);
    const dirPair = crearTexRef(DUMMY_TEX);
    this._tLuz = luzPair.node;
    this._tDir = dirPair.node;
    this.comunes = {
      uLuz: luzPair.ref,
      uDir: dirPair.ref,
      uNiebla: uniform(v3(estilo.niebla)),
      uDensidad: uniform(estilo.densidad),
      uTiempo: uniform(0),
      uOrigen: uniform(new THREE.Vector3()),
      uOjo: uniform(new THREE.Vector3()),
      uFarolPos: uniform(new THREE.Vector3(0, -999, 0)),
      uFarolColor: uniform(new THREE.Vector3(1.5, 1.02, 0.62)),
      uFarolAlcance: uniform(11)
    };
    this.porClase = {};
    for (const c of ['sala', 'pasillo']) {
      const s = estilo.superficies[c];
      this.porClase[c] = {
        suelo: this.crear(s.suelo, { brillo: 0.12 }),
        pared: this.crear(s.pared),
        techo: this.crear(s.techo, { sinRelieve: true })
      };
    }
    this.piedra = this.crear(estilo.piedra, { vertice: true });
    this.pintado = this.crear(null, { vertice: true, muebles: true });
    this.haces = null;
  }

  crear(sup, o = {}) {
    const [carpeta, metros, tinte, gris] = sup || [null, 1, [1, 1, 1], 0];
    const tieneFoto = !!carpeta;
    const tieneRelieve = tieneFoto && this.relieve && !o.sinRelieve;
    const esVertice = !!o.vertice;
    const esMuebles = !!o.muebles;
    const c = this.comunes;

    const uMetros = uniform(metros);
    const uTinte = uniform(new THREE.Vector3(...tinte));
    const uGris = uniform(gris);
    const uBrillo = uniform(o.brillo ?? 0.04);

    const texFoto = tieneFoto ? this._foto(carpeta, 'diff', true) : null;
    const texRel = tieneRelieve ? this._foto(carpeta, 'nor', false) : null;
    const tFoto = texFoto ? texture(texFoto) : null;
    const tRel = texRel ? texture(texRel) : null;

    const texMad = esMuebles ? this._foto('dark_wood', 'diff', true) : null;
    const texMet = esMuebles ? this._foto('rust_coarse_01', 'diff', true) : null;
    const texMadN = (esMuebles && this.relieve) ? this._foto('dark_wood', 'nor', false) : null;
    const texMetN = (esMuebles && this.relieve) ? this._foto('rust_coarse_01', 'nor', false) : null;
    const tMad = texMad ? texture(texMad) : null;
    const tMet = texMet ? texture(texMet) : null;
    const tMadN = texMadN ? texture(texMadN) : null;
    const tMetN = texMetN ? texture(texMetN) : null;

    const vUv = varying(uv().div(uMetros), 'vMazUv');
    const vUvLuz = varying(attribute('uvLuz', 'vec2'), 'vMazUvLuz');
    const vP = positionWorld.sub(c.uOrigen);
    const vN = normalize(normalWorldGeometry);
    const vZ = positionView.z.negate();

    const vMat = esMuebles ? varying(attribute('aMat', 'float'), 'vMazMat') : null;
    const vLuzA = esVertice ? varying(attribute('aLuz', 'vec3'), 'vMazLuz') : null;
    const vDirA = esVertice ? varying(attribute('aDir', 'vec3'), 'vMazDir') : null;
    const vTinteA = esVertice ? varying(attribute('aTinte', 'vec4'), 'vMazTinte') : null;

    const m = new THREE.MeshBasicNodeMaterial({
      name: 'mazmorra-' + (carpeta || 'pintado'),
      dithering: true,
      fog: false
    });

    m.colorNode = Fn(() => {
      const G = normalize(vN);
      const N = G.toVar();
      const base = vec3(1.0).toVar();
      const brillo = uBrillo.toVar();

      const calcTangent = (normalG) => {
        const refT = select(abs(normalG.y).greaterThan(0.7), vec3(1.0, 0.0, 0.0), normalize(vec3(normalG.z, 0.0, normalG.x.negate())));
        const B = cross(normalG, refT);
        return { T: refT, B };
      };

      if (tieneFoto && tFoto) {
        const colF = tFoto.sample(vUv).rgb;
        const g = dot(colF, vec3(0.3, 0.59, 0.11));
        const mancha = tFoto.sample(vUv.mul(0.13).add(0.37)).g;
        base.assign(mix(colF, vec3(g), uGris).mul(uTinte).mul(float(0.7).add(mancha.mul(0.75))));
        if (tieneRelieve && tRel) {
          const r = tRel.sample(vUv).xyz.mul(2.0).sub(1.0);
          const { T, B } = calcTangent(G);
          N.assign(normalize(G.mul(r.z).add(T.mul(r.x).add(B.mul(r.y)).mul(1.25))));
        }
        brillo.addAssign(g.mul(0.35));
      }

      const hueco = float(1.0).toVar();
      const esHueso = float(0.0).toVar();
      if (esMuebles && vMat && tMad && tMet) {
        const girada = step(9.5, vMat);
        const mt = vMat.sub(girada.mul(10.0));
        const esMad = step(abs(mt.sub(1.0)), 0.4);
        const esMet = step(abs(mt.sub(2.0)), 0.4);
        esHueso.assign(step(abs(mt.sub(4.0)), 0.4));
        const GR = vec3(0.3, 0.59, 0.11);
        const cm = tMad.sample(vUv.mul(1.15)).rgb;
        const ch = tMet.sample(vUv.mul(1.6)).rgb;
        const lm = dot(cm, GR);
        const lh = dot(ch, GR);
        const gm = lm.div(0.049);
        const gh = lh.div(0.065);
        base.assign(mix(base, vec3(float(0.22).add(gm.mul(0.8))).mul(mix(vec3(1.0), cm.div(lm.add(0.004)).mul(vec3(0.44, 1.0, 1.5)), 0.25)), esMad));
        base.assign(mix(base, vec3(float(0.35).add(gh.mul(0.65))).mul(mix(vec3(1.0), ch.div(lh.add(0.004)).mul(vec3(0.7, 1.0, 1.4)), 0.4)), esMet));
        const tela = dot(tMet.sample(vUv.mul(0.55)).rgb, GR).div(0.065);
        base.mulAssign(mix(1.0, float(0.45).add(tela.mul(0.6)), step(abs(mt.sub(3.0)), 0.4)));
        const mugre = dot(tMet.sample(vUv.mul(0.7)).rgb, GR).div(0.065);
        if (esVertice && vTinteA) {
          hueco.assign(vTinteA.a.mul(vTinteA.a).mul(float(3.0).sub(vTinteA.a.mul(2.0))));
        }
        const huesoCol = mix(vec3(0.17, 0.12, 0.085), vec3(1.0), hueco)
          .mul(mix(vec3(0.62, 0.52, 0.42), vec3(1.08), smoothstep(0.35, 1.25, mugre.add(hueco.mul(0.35)))))
          .mul(float(0.9).add(gh.mul(0.12)));
        base.assign(mix(base, huesoCol, esHueso));
        if (this.relieve && tMadN && tMetN) {
          const rm = tMadN.sample(vUv.mul(1.15)).xyz.mul(2.0).sub(1.0);
          const rh = tMetN.sample(vUv.mul(1.6)).xyz.mul(2.0).sub(1.0);
          const r0 = mix(mix(vec3(0.0, 0.0, 1.0), rm, esMad), rh, esMet);
          const rxy = mix(r0.xy, r0.yx, girada);
          const { T, B } = calcTangent(G);
          N.assign(normalize(G.mul(r0.z).add(T.mul(rxy.x).add(B.mul(rxy.y)).mul(1.3))));
        }
      }

      const V = normalize(c.uOjo.sub(vP));
      const luz = vec3(0.0).toVar();
      const D = vec3(0.0).toVar();
      if (esVertice && vLuzA && vDirA && vTinteA) {
        luz.assign(vLuzA);
        D.assign(vDirA);
        base.mulAssign(vTinteA.rgb);
        if (esMuebles) {
          brillo.assign(max(brillo, mix(vTinteA.a, vTinteA.a.mul(0.16), esHueso)));
          luz.mulAssign(mix(1.0, float(0.45).add(hueco.mul(0.55)), esHueso));
        } else {
          brillo.assign(max(brillo, vTinteA.a));
        }
      } else {
        const lRaw = this._tLuz.sample(vUvLuz).rgb;
        luz.assign(lRaw.mul(lRaw).mul(ESCALA_LUZ));
        D.assign(this._tDir.sample(vUvLuz).rgb.mul(2.0).sub(1.0));
      }

      const t = c.uTiempo.mul(7.0).add(dot(floor(vP.xz.div(9.0)), vec2(2.7, 4.1)));
      luz.mulAssign(float(1.0).add(sin(t).add(sin(t.mul(1.73).add(1.3)).mul(0.7)).mul(0.045)));
      const junta = length(D);
      const L = D.div(max(junta, 0.001));
      const cerca = max(dot(G, L), 0.0);
      const rel = max(dot(N, L), 0.0);
      const dif = luz.mul(mix(1.0, min(rel.add(0.18).div(cerca.add(0.18)), 2.4), min(junta.mul(1.15), 1.0)));
      const H = normalize(L.add(V));
      const esp = pow(max(dot(N, H), 0.0), 28.0).mul(junta);
      const col = base.mul(dif).add(luz.mul(esp).mul(brillo).mul(mix(vec3(0.28), base, step(0.8, brillo)))).toVar();

      const Fv = c.uFarolPos.sub(vP);
      const df = max(length(Fv), 0.001);
      const F = Fv.div(df);
      const af0 = max(0.0, float(1.0).sub(pow(df.div(c.uFarolAlcance), 4.0)));
      const af = af0.mul(af0).div(float(1.0).add(df.mul(df).mul(0.18)));
      col.addAssign(c.uFarolColor.mul(af).mul(
        base.mul(max(dot(N, F), 0.0))
          .add(pow(max(dot(N, normalize(F.add(V))), 0.0), 24.0).mul(brillo).mul(0.25))
      ));

      if (esVertice && vTinteA) {
        If(vTinteA.a.greaterThan(1.5), () => {
          col.assign(vTinteA.rgb.mul(vTinteA.a).mul(float(0.85).add(sin(t.mul(1.4)).mul(0.15))));
        });
      }
      const nFog = exp(c.uDensidad.mul(c.uDensidad).mul(vZ).mul(vZ).negate());
      return mix(c.uNiebla, col, nFog);
    })();

    m.uniforms = {
      ...c, uMetros, uTinte, uGris, uBrillo,
      uFoto: tFoto, uRelieve: tRel,
      ...(esMuebles ? { uMadera: tMad, uMetal: tMet, uMaderaN: tMadN, uMetalN: tMetN } : {})
    };
    m.userData.tslTipo = 'mazmorra-sup';
    this.lista.push(m);
    return m;
  }

  get oro() {
    if (this._oro) return this._oro;
    const { cuno, lecho } = texturasTesoro();
    this.fotos.add(cuno).add(lecho);
    const tCuno = texture(cuno);
    const tLecho = texture(lecho);
    const c = this.comunes;
    const vUv = uv();
    const vP = positionWorld.sub(c.uOrigen);
    const vN = normalize(normalWorldGeometry);
    const vZ = positionView.z.negate();
    const vMat = varying(attribute('aMat', 'float'), 'vOroMat');
    const vLuz = varying(attribute('aLuz', 'vec3'), 'vOroLuz');
    const vDir = varying(attribute('aDir', 'vec3'), 'vOroDir');
    const vTinte = varying(attribute('aTinte', 'vec4'), 'vOroTinte');

    this._oro = new THREE.MeshBasicNodeMaterial({ name: 'mazmorra-oro', dithering: true, fog: false });
    this._oro.colorNode = Fn(() => {
      const G = normalize(vN);
      const N = G.toVar();
      const F0 = vTinte.rgb.toVar();
      const sombra = vTinte.a.toVar();
      const lechoM = step(abs(vMat.sub(1.0)), 0.4);
      const joya = step(abs(vMat.sub(3.0)), 0.4);
      const cunoM = step(abs(vMat.sub(4.0)), 0.4);
      const a = tLecho.sample(vUv);
      const b = tCuno.sample(vUv);
      const texT = mix(vec4(0.5, 0.5, 1.0, 1.0), mix(b, a, lechoM), max(lechoM, cunoM));
      const px = dFdx(vP);
      const py = dFdy(vP);
      const ux = dFdx(vUv);
      const uy = dFdy(vUv);
      const T = px.mul(uy.y).sub(py.mul(ux.y)).toVar();
      const B = py.mul(ux.x).sub(px.mul(uy.x)).toVar();
      const s = ux.x.mul(uy.y).sub(ux.y.mul(uy.x));
      const mVal = max(dot(T, T), dot(B, B));
      const lejos = smoothstep(9.0, 2.0, vZ);
      const r = texT.xy.mul(2.0).sub(1.0).mul(float(0.35).add(lejos.mul(0.65)));
      If(mVal.greaterThan(1e-16), () => {
        const k = sign(s).div(sqrt(mVal));
        T.mulAssign(k);
        B.mulAssign(k);
        N.assign(normalize(
          G.mul(sqrt(max(0.06, float(1.0).sub(dot(r, r)))))
            .add(T.sub(G.mul(dot(T, G))).mul(r.x))
            .add(B.sub(G.mul(dot(B, G))).mul(r.y))
        ));
      });
      sombra.mulAssign(texT.b);
      F0.mulAssign(mix(1.0, float(0.72).add(texT.a.mul(0.36)), lechoM));
      const V = normalize(c.uOjo.sub(vP));
      const R = reflect(V.negate(), N);
      const j = length(vDir);
      const L = vDir.div(max(j, 0.001));
      const q = max(dot(R, L), 0.0);
      const nv = max(dot(N, V), 0.0);
      const te = c.uTiempo.mul(7.0).add(dot(floor(vP.xz.div(9.0)), vec2(2.7, 4.1)));
      const luz = vLuz.mul(float(1.0).add(sin(te).add(sin(te.mul(1.73).add(1.3)).mul(0.7)).mul(0.045)));
      const sala = ruido3TSL(R.mul(2.6).add(4.0)).mul(0.65).add(ruido3TSL(R.mul(6.0)).mul(0.35));
      const env = luz.mul(
        float(0.14).add(smoothstep(0.32, 0.7, sala).mul(1.5).mul(float(0.6).add(R.y.mul(0.4))))
          .add(q.mul(q).mul(0.9)).add(pow(q, 12.0).mul(3.4)).add(pow(q, 160.0).mul(20.0).mul(j))
      ).toVar();
      const Fv = c.uFarolPos.sub(vP);
      const df = max(length(Fv), 0.001);
      const F = Fv.div(df);
      const af0 = max(0.0, float(1.0).sub(pow(df.div(c.uFarolAlcance), 4.0)));
      const af = af0.mul(af0).div(float(1.0).add(df.mul(df).mul(0.18)));
      const rf = max(dot(R, F), 0.0);
      env.addAssign(c.uFarolColor.mul(af).mul(max(dot(N, F), 0.0).mul(0.12).add(pow(rf, 5.0).mul(0.4)).add(pow(rf, 120.0).mul(4.5))));
      const fres = F0.add(vec3(1.0).sub(F0).mul(pow(float(1.0).sub(nv), 5.0).mul(0.6)));
      const col = fres.mul(mix(env, vec3(dot(env, vec3(0.4, 0.45, 0.15))).mul(vec3(1.1, 1.0, 0.82)), 0.3)).mul(sombra);
      const dentro = pow(max(0.0, ruido3TSL(refract(V.negate(), N, 0.6).mul(5.0).add(G.mul(3.0)))), 2.0);
      const gCol = F0.mul(luz.add(c.uFarolColor.mul(af).mul(0.5))).mul(float(0.25).add(dentro.mul(4.5)))
        .add(env.mul(float(0.05).add(pow(float(1.0).sub(nv), 4.0).mul(0.7))));
      const outCol = mix(col, gCol, joya);
      return mix(c.uNiebla, outCol, exp(c.uDensidad.mul(c.uDensidad).mul(vZ).mul(vZ).negate()));
    })();
    this._oro.uniforms = { ...c, uCuno: tCuno, uLecho: tLecho };
    this._oro.userData.tslTipo = 'mazmorra-oro';
    this.lista.push(this._oro);
    return this._oro;
  }

  _foto(...a) { const t = foto(...a); this.fotos.add(t); return t; }
  listas() { return Promise.all([...this.fotos].map(t => t.userData.lista)); }
  soltar() { for (const m of this.lista) m.dispose(); }
}

function uDe(u, def = 0) {
  if (u && u.isNode) return u;
  const src = u && typeof u === 'object' && 'value' in u ? u : { value: def };
  return uniform(src.value).onFrameUpdate(() => src.value);
}

// Llamas y halos: un cuadro por luz, todos en un solo dibujo
export function crearLlamas(luces, comunes) {
  const n = luces.length * 2, g = new THREE.InstancedBufferGeometry(), q = new THREE.PlaneGeometry(1, 1);
  g.index = q.index; g.setAttribute('position', q.attributes.position); g.setAttribute('uv', q.attributes.uv);
  const sitio = new Float32Array(n * 4), color = new Float32Array(n * 4); let k = 0;
  for (const l of luces) {
    if (l.llama > 0) { sitio.set([l.x, l.y - 0.1, l.z, l.llama], k * 4); color.set([...l.color, 0], k * 4); k++; }
    sitio.set([l.x, l.y + (l.llama ? 0.05 : 0), l.z, l.tono === 'abismo' ? 0 : l.halo ?? Math.max(0.5, l.llama * 4.2)], k * 4);
    color.set([...l.color, 1], k * 4); k++;
  }
  g.instanceCount = k;
  g.setAttribute('aSitio', new THREE.InstancedBufferAttribute(sitio, 4));
  g.setAttribute('aColor', new THREE.InstancedBufferAttribute(color, 4));

  const uTiempo = uDe(comunes.uTiempo, 0);
  const uDensidad = uDe(comunes.uDensidad, 0.01);
  const aSitio = attribute('aSitio', 'vec4');
  const aColor = attribute('aColor', 'vec4');
  const vC = varying(aColor, 'vLlamaC');
  const vF = varying(dot(aSitio.xz, vec2(3.1, 5.7)), 'vLlamaF');
  const cMv = modelViewMatrix.mul(vec4(aSitio.xyz, 1.0)).toVar();
  const cPos = Fn(() => {
    const qxy = positionLocal.xy;
    const out = cMv.toVar();
    If(aColor.w.lessThan(0.5), () => {
      const a = modelViewMatrix.mul(vec4(aSitio.xyz.add(vec3(0.0, qxy.y.add(0.42).mul(aSitio.w).mul(1.5), 0.0)), 1.0));
      out.assign(a);
      out.x.addAssign(qxy.x.mul(aSitio.w).mul(0.85));
    }).Else(() => {
      out.xy.addAssign(qxy.mul(aSitio.w));
      out.z.addAssign(0.25);
    });
    return out;
  })();
  const vZ = varying(cPos.z.negate(), 'vLlamaZ');

  const m = new THREE.MeshBasicNodeMaterial({
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, fog: false
  });
  m.vertexNode = cameraProjectionMatrix.mul(cPos);
  m.colorNode = Fn(() => {
    const vUv = uv();
    const colOut = vec3(0.0).toVar();
    const nFog = exp(uDensidad.mul(uDensidad).mul(vZ).mul(vZ).negate());
    If(vC.w.lessThan(0.5), () => {
      const y = vUv.y;
      const t = uTiempo.mul(2.6).add(vF);
      const a = ruido2MazTSL(vec2(vUv.x.mul(5.0).add(vF), y.mul(3.5).sub(t))).mul(0.65)
        .add(ruido2MazTSL(vec2(vUv.x.mul(11.0).sub(vF), y.mul(7.0).sub(t.mul(1.8)))).mul(0.35));
      const x = vUv.x.sub(0.5).mul(2.0).add(a.sub(0.5).mul(y).mul(1.1));
      const w = min(float(0.55), sqrt(max(0.0, y.mul(4.0))).mul(float(1.0).sub(y)).mul(0.62));
      const f = smoothstep(w, w.mul(0.15), abs(x)).mul(smoothstep(0.0, 0.08, y)).mul(smoothstep(1.02, 0.45, y.add(a.mul(0.35))));
      colOut.assign(mix(vC.rgb, mix(vC.rgb, vec3(1.0, 0.95, 0.8), 0.75), smoothstep(0.35, 0.95, f)).mul(f).mul(2.6));
    }).Else(() => {
      const d = length(vUv.sub(0.5)).mul(2.0);
      const f = max(0.0, float(1.0).sub(d));
      colOut.assign(vC.rgb.mul(f).mul(f).mul(f).mul(float(0.34).add(sin(uTiempo.mul(9.0).add(vF)).mul(0.04))));
    });
    return colOut.mul(nFog);
  })();
  m.userData.tslTipo = 'mazmorra-llamas';
  const malla = new THREE.Mesh(g, m);
  malla.frustumCulled = false; malla.renderOrder = 5; malla.name = 'mazmorra-llamas';
  return malla;
}

// Destellos del oro: estrellas de luz que se encienden un instante. `puntos`: [[x, y, z], …]. Un solo dibujo
export function crearDestellos(puntos, comunes) {
  const g = new THREE.InstancedBufferGeometry(), q = new THREE.PlaneGeometry(1, 1);
  g.index = q.index; g.setAttribute('position', q.attributes.position); g.setAttribute('uv', q.attributes.uv);
  g.setAttribute('aSitio', new THREE.InstancedBufferAttribute(new Float32Array(puntos.flat()), 3));
  g.instanceCount = puntos.length;

  const uTiempo = uDe(comunes.uTiempo, 0);
  const aSitio = attribute('aSitio', 'vec3');
  const f = fract(sin(dot(aSitio, vec3(12.9, 78.2, 37.7))).mul(43758.5));
  const c0 = modelViewMatrix.mul(vec4(aSitio, 1.0));
  const wPos = modelWorldMatrix.mul(vec4(aSitio, 1.0)).xyz;
  const d = normalize(wPos.sub(cameraPosition));
  const aVal = pow(max(0.0, sin(uTiempo.mul(float(0.9).add(f)).add(f.mul(40.0)).add(dot(d, vec3(17.0, 23.0, 19.0))))), 14.0)
    .mul(smoothstep(16.0, 5.0, c0.z.negate()));
  const vA = varying(aVal, 'vDestA');
  const vUv = varying(uv().mul(2.0).sub(1.0), 'vDestUv');
  const esc = float(0.07).add(f.mul(0.07)).mul(float(0.5).add(aVal.mul(0.5)));
  const cFinal = vec4(c0.xy.add(positionLocal.xy.mul(esc)), c0.z.add(0.03), c0.w);

  const m = new THREE.MeshBasicNodeMaterial({
    name: 'mazmorra-destellos', transparent: true, depthWrite: false,
    blending: THREE.AdditiveBlending, fog: false
  });
  m.vertexNode = cameraProjectionMatrix.mul(cFinal);
  m.colorNode = Fn(() => {
    const p = abs(vUv);
    const r = length(vUv);
    const e = max(0.0, float(1.0).sub(r));
    const s = e.mul(e).mul(
      float(0.018).div(p.x.add(0.018)).mul(max(0.0, float(1.0).sub(p.y)))
        .add(float(0.018).div(p.y.add(0.018)).mul(max(0.0, float(1.0).sub(p.x))))
    ).add(pow(e, 9.0).mul(0.9));
    return vec3(1.0, 0.86, 0.55).mul(s).mul(vA).mul(1.5);
  })();
  m.userData.tslTipo = 'mazmorra-destellos';
  g.boundingSphere = new THREE.Sphere();
  const caja = new THREE.Box3().setFromPoints(puntos.map(p => new THREE.Vector3(...p)));
  caja.getBoundingSphere(g.boundingSphere);
  g.boundingSphere.radius += 0.2;
  const malla = new THREE.Mesh(g, m);
  malla.renderOrder = 6; malla.name = 'mazmorra-destellos';
  return malla;
}

// Haces de luz que bajan de las vidrieras: { x, y, z, dx, dy, dz (hacia dónde caen), ancho, alto, largo, color }. Un solo dibujo
export function crearHaces(lista, comunes) {
  const pos = [], uvArr = [], col = [], idx = [];
  for (const h of lista) {
    const l = Math.hypot(h.dx, h.dz) || 1, lx = -h.dz / l, lz = h.dx / l;
    const plano = (a, b) => {
      const n = pos.length / 3;
      for (const [p, v] of [[a, 0], [b, 1]]) for (const u of [0, 1]) {
        pos.push(p[0] + h.dx * h.largo * u, p[1] + h.dy * h.largo * u, p[2] + h.dz * h.largo * u);
        uvArr.push(u, v); col.push(...h.color);
      }
      idx.push(n, n + 1, n + 2, n + 1, n + 3, n + 2);
    };
    for (const k of [-0.55, 0, 0.55]) plano([h.x + lx * h.ancho * k, h.y, h.z + lz * h.ancho * k], [h.x + lx * h.ancho * k, h.y + h.alto, h.z + lz * h.ancho * k]);
    for (const k of [0.3, 0.7]) plano([h.x - lx * h.ancho, h.y + h.alto * k, h.z - lz * h.ancho], [h.x + lx * h.ancho, h.y + h.alto * k, h.z + lz * h.ancho]);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uvArr, 2));
  g.setAttribute('aColor', new THREE.Float32BufferAttribute(col, 3));
  g.setIndex(idx); g.computeBoundingSphere();

  const uTiempo = uDe(comunes.uTiempo, 0);
  const uDensidad = uDe(comunes.uDensidad, 0.01);
  const vC = varying(attribute('aColor', 'vec3'), 'vHazC');
  const vZ = positionView.z.negate();
  const m = new THREE.MeshBasicNodeMaterial({
    transparent: true, depthWrite: false, side: THREE.DoubleSide,
    blending: THREE.AdditiveBlending, fog: false
  });
  m.colorNode = Fn(() => {
    const vUv = uv();
    const b = smoothstep(0.0, 0.3, vUv.y).mul(smoothstep(1.0, 0.7, vUv.y));
    const l = smoothstep(0.0, 0.06, vUv.x).mul(pow(max(0.0, float(1.0).sub(vUv.x)), 1.3));
    const p = float(0.75).add(sin(vUv.x.mul(9.0).sub(uTiempo.mul(0.35)).add(vUv.y.mul(5.0))).mul(sin(vUv.y.mul(11.0).add(uTiempo.mul(0.21)))).mul(0.25));
    return vC.mul(b).mul(l).mul(p).mul(exp(uDensidad.mul(uDensidad).mul(vZ).mul(vZ).negate())).mul(smoothstep(0.5, 4.0, vZ));
  })();
  m.userData.tslTipo = 'mazmorra-haces';
  const malla = new THREE.Mesh(g, m);
  malla.renderOrder = 4; malla.name = 'mazmorra-haces';
  return malla;
}
