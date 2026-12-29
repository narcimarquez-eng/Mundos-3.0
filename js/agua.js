// Agua: riachuelos, mar y lagos (materiales TSL para WebGPU / WebGLBackend).
//   - refleja el cielo (mapa de entorno sacado del propio cielo con SkyMesh + PMREMGenerator, con Fresnel)
//   - color según la hondura: clara y transparente en la orilla, oscura en el centro (atributo aProf por vértice)
//   - espuma en la orilla y ondas de dos capas de normales que se mueven a distinta velocidad (y río abajo)
//   - brillos del sol (rugosidad muy baja + destello especular)
import * as THREE from 'three/webgpu';
import {
  Fn, If, float, vec2, vec3, vec4, mat2, uniform, texture, varying,
  attribute, positionLocal, positionWorld, positionViewDirection,
  normalView, TBNViewMatrix, cameraViewMatrix, uv,
  abs, dot, reflect, normalize, max, min, clamp, mix, smoothstep, step, pow,
  transformNormalToView
} from 'three/tsl';
import { ruido2TSL } from './tsl-ayuda.js';
import { uniformesFondo, honduraEnTSL, vaivenOrillaTSL, olasPlayaTSL } from './orilla.js';
import { SkyMesh } from 'three/addons/objects/SkyMesh.js';

const E = window.Escenario;
const rutaMundos = r => (typeof r === 'string' && r && !/^([a-z][a-z0-9+.-]*:|\/)/i.test(r) ? (globalThis.MUNDOS_BASE || '') : '') + r; // MUNDOS_BASE: carpeta de esta copia (p. ej. 'vendor/mundos/')
let normales = null;
function texNormales() {
  if (!normales) {
    normales = new THREE.TextureLoader().load(rutaMundos('assets/agua/waternormals.jpg'));
    normales.wrapS = normales.wrapT = THREE.RepeatWrapping;
  }
  return normales;
}

// Convierte un objeto { value } plano en un UniformNode reactivo que se sincroniza cada frame
function nodoTiempo(ref) {
  if (ref && ref.isNode) return ref;
  const obj = ref || { value: 0 };
  return uniform(obj.value || 0).onFrameUpdate(() => obj.value || 0);
}

// Los atributos aTinte y aUnion solo los llevan los ríos (js/uniones-agua.js); cuando opts.union es falso no se leen
// para evitar enlazar buffers inexistentes en WebGPU.
let FONDO_VACIO = null;
export function materialAgua(opts) {
  opts = opts || {};
  const baja = opts.calidad === 'baja';
  const conUnion = !!opts.union;
  const texN = texNormales();
  const tNormales = texture(texN);
  const tiempoRef = opts.tiempo || { value: 0 };
  const uTiempoNode = nodoTiempo(tiempoRef);
  const uFlujo = uniform(new THREE.Vector2(...(opts.flujo || [0.6, -0.8])));
  const uSomero = uniform(new THREE.Color(opts.colorSomero || '#6fa7a0'));
  const uHondo = uniform(new THREE.Color(opts.colorHondo || '#123c4a'));
  const uUnion = uniform(conUnion ? 1 : 0);
  const uPlaya = uniform(opts.playa ? 1 : 0);
  const fondo = opts.playa || (FONDO_VACIO = FONDO_VACIO || uniformesFondo());
  const uHondura = uniform(opts.hondura || 2.0);
  const uDirSol = uniform(new THREE.Vector3(0.3, 0.8, 0.3));
  const uColorSol = uniform(new THREE.Color('#fff4e0'));
  const uNormalScale = uniform(new THREE.Vector2(0.4, 0.4));

  const u = {
    uTiempoAgua: tiempoRef.isNode ? tiempoRef : tiempoRef,
    uFlujo,
    uSomero,
    uHondo,
    uUnion,
    uPlaya,
    ...fondo,
    uHondura,
    uDirSol,
    uColorSol
  };

  const m = new THREE.MeshStandardNodeMaterial({
    color: '#ffffff', roughness: 0.04, metalness: 0.0, transparent: true, depthWrite: false,
    normalScale: new THREE.Vector2(0.4, 0.4), envMapIntensity: 0.32
  });
  m.userData.u = u;
  m.userData.tslTipo = 'agua';

  const aProf = attribute('aProf', 'float');
  const aOrilla = attribute('aOrilla', 'float');
  const aRapido = attribute('aRapido', 'float');
  const vAguaAtr = varying(vec3(aProf, aOrilla, aRapido), 'vAguaAtr');
  const vProf = vAguaAtr.x;
  const vOrilla = vAguaAtr.y;
  const vRapido = vAguaAtr.z;
  const vTinte = conUnion ? varying(attribute('aTinte', 'vec3'), 'vAguaTinte') : vec3(0.0);
  const vUnion = conUnion ? varying(attribute('aUnion', 'vec2').mul(uUnion), 'vAguaUnion') : vec2(0.0);
  const vVaiven = varying(
    uPlaya.greaterThan(0.5).select(vaivenOrillaTSL(positionWorld.xz, uTiempoNode), float(0.0)),
    'vAguaVaiven'
  );
  const vPosAgua = varying(positionWorld, 'vPosAgua');
  const vUvAgua = varying(uv(), 'vUvAgua');

  m.positionNode = Fn(() => {
    const pos = positionLocal.toVar();
    If(uPlaya.greaterThan(0.5), () => {
      pos.y.addAssign(vaivenOrillaTSL(positionWorld.xz, uTiempoNode));
    });
    return pos;
  })();

  const evaluarAgua = () => {
    const prof = uPlaya.greaterThan(0.5).select(
      honduraEnTSL(vPosAgua.xz, fondo.uFondo, fondo.uFondoRect, fondo.uFondoFuera).add(vVaiven),
      vProf
    );
    const h = max(prof, 0.0);
    const kFondo = smoothstep(0.0, uHondura, h);
    const cSom = mix(uSomero, vec3(0.075, 0.25, 0.22), vUnion.y);
    const cHon = mix(uHondo, vTinte, vUnion.y);
    const rgb = mix(cSom, cHon, kFondo).toVar();
    rgb.mulAssign(mix(1.0, 0.55, smoothstep(uHondura, uHondura.mul(4.0), h)));

    const alphaBase = uPlaya.greaterThan(0.5).select(
      mix(0.06, 0.93, smoothstep(0.0, uHondura.mul(0.5), h)),
      mix(0.45, 0.93, smoothstep(0.0, uHondura.mul(0.5), h))
    );
    const a = alphaBase.toVar();

    // Espuma fina y translúcida: hilos que rompen a trozos
    const q = vPosAgua.xz.mul(1.9).add(uFlujo.mul(uTiempoNode.mul(0.5)));
    const hilo = float(1.0).sub(smoothstep(0.0, 0.07, abs(ruido2TSL(q).sub(0.5)))).toVar();
    hilo.mulAssign(smoothstep(0.35, 0.7, ruido2TSL(vPosAgua.xz.mul(0.9).sub(uFlujo.mul(uTiempoNode.mul(0.35))))));
    const banda = float(1.0).sub(smoothstep(0.0, 0.1, h)).toVar();
    if (!baja) {
      const ancho = float(0.3).add(ruido2TSL(vPosAgua.xz.mul(0.6).add(7.3)).mul(0.7));
      banda.assign(max(banda, float(1.0).sub(smoothstep(ancho.mul(0.5), ancho, vOrilla)).mul(step(vOrilla, 1.5))));
      hilo.assign(max(hilo, float(0.35).mul(float(1.0).sub(smoothstep(0.0, 0.25, vOrilla)))));
    }
    const esp = banda.mul(hilo);
    rgb.assign(mix(rgb, vec3(0.88, 0.92, 0.92), esp.mul(0.45)));
    a.assign(max(a, esp.mul(0.5)));

    if (!baja) {
      If(uPlaya.greaterThan(0.5), () => {
        const ola = olasPlayaTSL(vPosAgua.xz, prof, uTiempoNode, fondo.uFondo, fondo.uFondoRect, fondo.uFondoFuera);
        rgb.addAssign(uSomero.mul(0.3).mul(ola.y));
        rgb.assign(mix(rgb, vec3(0.93, 0.95, 0.94), ola.x.mul(0.92)));
        a.assign(max(a, ola.x.mul(0.95)));
      });
    }

    // Rápidos, espuma turbulenta y remolinos
    const rap = clamp(vRapido, 0.0, 1.35);
    If(rap.greaterThan(0.01), () => {
      const mCoord = uUnion.greaterThan(0.5).select(vUvAgua.mul(5.0), vPosAgua.xz.mul(0.8)).toVar();
      const bajaT = uUnion.greaterThan(0.5).select(uTiempoNode.mul(1.5), uTiempoNode.mul(0.25));
      const largo = uUnion.greaterThan(0.5).select(float(0.34), float(1.2));
      mCoord.x.addAssign(ruido2TSL(vec2(mCoord.x.mul(0.5), mCoord.y.mul(0.4).sub(bajaT.mul(0.3)))).sub(0.5).mul(1.5));
      const nA = ruido2TSL(vec2(mCoord.x.mul(1.7), mCoord.y.sub(bajaT).mul(largo)));
      const nB = ruido2TSL(vec2(mCoord.x.mul(4.1).add(5.0), mCoord.y.sub(bajaT.mul(1.25)).mul(largo.mul(2.1))));
      const nC = ruido2TSL(vec2(mCoord.x.mul(9.0), mCoord.y.sub(bajaT.mul(1.4)).mul(largo.mul(6.0))));
      const campo = nA.mul(0.46).add(nB.mul(0.34)).add(nC.mul(0.20));
      const umbral = mix(0.74, 0.47, clamp(rap.div(1.1), 0.0, 1.0));
      const espumaRap = smoothstep(umbral, umbral.add(0.17), campo);
      rgb.assign(mix(rgb, vec3(0.25, 0.42, 0.40), clamp(rap.mul(0.42), 0.0, 0.45)));
      rgb.assign(mix(rgb, vec3(0.90, 0.94, 0.93), espumaRap.mul(0.86)));
      a.assign(max(a, clamp(min(rap.mul(3.0), 1.0).mul(0.5).add(espumaRap.mul(0.45)), 0.0, 0.95)));
    });

    const margenOrilla = uPlaya.greaterThan(0.5).select(float(-0.3), float(-0.025));
    a.mulAssign(smoothstep(margenOrilla, 0.05, prof));
    a.mulAssign(float(1.0).sub(clamp(vUnion.x, 0.0, 1.0)));
    return vec4(rgb, a);
  };

  const aguaRgba = Fn(evaluarAgua)();
  m.colorNode = aguaRgba.rgb;
  m.opacityNode = aguaRgba.a;

  m.normalNode = Fn(() => {
    const n1 = tNormales.sample(vUvAgua.add(uFlujo.mul(uTiempoNode.mul(0.11)))).xyz.mul(2.0).sub(1.0);
    const n2 = tNormales.sample(
      vUvAgua.mul(2.7)
        .add(vec2(0.37, 0.11))
        .add(uFlujo.yx.mul(uTiempoNode.mul(0.05)))
        .add(uFlujo.mul(uTiempoNode.mul(0.21)))
    ).xyz.mul(2.0).sub(1.0);
    const turbRap = float(1.0).add(clamp(vRapido, 0.0, 1.5).mul(1.45));
    const mapN = normalize(vec3(n1.xy.add(n2.xy.mul(0.65)).mul(turbRap).mul(uNormalScale), max(0.15, n1.z.mul(n2.z))));
    return normalize(TBNViewMatrix.mul(mapN));
  })();

  if (!baja) {
    m.emissiveNode = Fn(() => {
      const V = normalize(positionViewDirection);
      const L = normalize(cameraViewMatrix.toMat3().mul(uDirSol));
      const N = normalView;
      const rs = max(dot(reflect(L.negate(), N), V), 0.0);
      const arriba = step(0.0, uDirSol.y);
      const destello = uColorSol.mul(pow(rs, 320.0)).mul(3.5).mul(arriba);
      const fres = pow(float(1.0).sub(max(dot(N, V), 0.0)), 3.0);
      const bajo = float(1.0).sub(smoothstep(0.08, 0.45, uDirSol.y));
      const halo = uColorSol.mul(vec3(1.0, 0.82, 0.6)).mul(pow(rs, 6.0)).mul(mix(0.25, 1.0, fres)).mul(0.55).mul(bajo).mul(arriba);
      return destello.add(halo);
    })();
  }
  return m;
}

// Atributo aProf (hondura en m) para una geometría de agua ya colocada: nivel del agua − terreno, por vértice.
// aMundo(x, z) convierte las coordenadas del vértice al mundo (por defecto, las mismas).
export function ponerHondura(geo, esc, nivel, aMundo) {
  const p = geo.attributes.position, prof = new Float32Array(p.count);
  for (let i = 0; i < p.count; i++) {
    const w = aMundo ? aMundo(p.getX(i), p.getZ(i)) : { x: p.getX(i), z: p.getZ(i) };
    const n = typeof nivel === 'function' ? nivel(i) : nivel;
    prof[i] = E.dentro(esc, w.x, w.z) ? n - E.alturaEn(esc, w.x, w.z) : 30;
  }
  geo.setAttribute('aProf', new THREE.BufferAttribute(prof, 1));
  // aOrilla: metros hasta la tierra seca más cercana (0 fuera del agua, 2 si no hay a menos de 2 m): ahí va la espuma de orillas, pilares y piedras
  const ori = new Float32Array(p.count), DIST = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2];
  for (let i = 0; i < p.count; i++) {
    if (prof[i] <= 0) { ori[i] = 0; continue; }
    const w = aMundo ? aMundo(p.getX(i), p.getZ(i)) : { x: p.getX(i), z: p.getZ(i) }, n = typeof nivel === 'function' ? nivel(i) : nivel;
    let o = 2;
    for (let k = 0; k < 12; k++) { const a = k * Math.PI / 6;
      for (const d of DIST) { if (d >= o) break; const x = w.x + Math.cos(a) * d, z = w.z + Math.sin(a) * d; if (E.dentro(esc, x, z) && E.alturaEn(esc, x, z) > n) { o = d; break; } } }
    ori[i] = o;
  }
  geo.setAttribute('aOrilla', new THREE.BufferAttribute(ori, 1));
  if (!geo.attributes.aRapido) geo.setAttribute('aRapido', new THREE.BufferAttribute(new Float32Array(p.count), 1));
  return geo;
}

// Reflejo del cielo: una copia del cielo (SkyMesh WebGPU) convertida en mapa de entorno (se rehace al cambiar la hora)
export class EntornoAgua {
  constructor(renderer) {
    this.r = renderer;
    this.pmrem = new THREE.PMREMGenerator(renderer);
    this.escena = new THREE.Scene();
    this.cielo = new SkyMesh();
    this.cielo.scale.setScalar(50);
    this.escena.add(this.cielo);
    this.textura = null;
    this.ultima = null;
  }
  // cieloEscena: el SkyMesh de la escena (se copian sus valores); fondo: color si es de noche
  // domoCielo (opcional): CieloDinamico, CieloFoto o CieloIslasPBR; si se da, los reflejos del agua y el IBL usan ese cielo
  actualizar(cieloEscena, fondo, forzar, domoCielo) {
    const v = cieloEscena.material && cieloEscena.material.uniforms ? cieloEscena.material.uniforms : null;
    const sunSrc = (v && v.sunPosition && v.sunPosition.value) || (cieloEscena.sunPosition && cieloEscena.sunPosition.value) || new THREE.Vector3(0, 1, 0);
    const firmaDomo = domoCielo
      ? 'd:' + (domoCielo.firma || '') + (domoCielo.uniforms && domoCielo.uniforms.uPesos ? domoCielo.uniforms.uPesos.value.toArray().map(x => x.toFixed(2)).join() : '')
      : '';
    const firma = sunSrc.toArray().map(x => x.toFixed(2)).join() + (cieloEscena.visible ? 1 : 0) + firmaDomo;
    if (!forzar && firma === this.ultima) return this.textura;
    this.ultima = firma;
    const claves = ['turbidity', 'rayleigh', 'mieCoefficient', 'mieDirectionalG', 'sunPosition', 'up'];
    for (const k of claves) {
      const src = (v && v[k]) || cieloEscena[k];
      const dst = this.cielo[k];
      if (src && src.value != null && dst && dst.value != null) {
        if (src.value.copy && dst.value.copy) dst.value.copy(src.value);
        else dst.value = src.value;
      }
    }
    if (domoCielo) {
      if (!this.domo) {
        this.domo = domoCielo.copia();
        this.escena.add(this.domo);
      } else if (this.domo.material !== domoCielo.malla.material) {
        this.domo.material = domoCielo.malla.material;
      }
      this.domo.visible = true;
    } else if (this.domo) {
      this.domo.visible = false;
    }
    this.cielo.visible = !domoCielo && cieloEscena.visible;
    this.escena.background = fondo ? fondo.clone() : null;
    const rt = this.pmrem.fromScene(this.escena, 0, 0.1, 1000);
    if (this.rtViejo) this.rtViejo.dispose();
    this.rtViejo = rt;
    this.textura = rt.texture;
    return this.textura;
  }
}

// Lava (props.lava en las láminas de agua y los lagos del bioma volcánico): opaca, brilla sola y se mueve despacio.
// Para el juego es igual que el agua: caer es caer.
export function materialLava(opts) {
  opts = opts || {};
  const colorEmisivo = new THREE.Color(opts.color || '#ff5a1f');
  const m = new THREE.MeshStandardNodeMaterial({
    color: '#2a0d05', roughness: 0.75, metalness: 0,
    emissive: colorEmisivo, emissiveIntensity: 1.6,
    normalMap: texNormales(), normalScale: new THREE.Vector2(0.9, 0.9)
  });
  const uTiempoNode = nodoTiempo(opts.tiempo);
  const uFlujo = uniform(new THREE.Vector2(...(opts.flujo || [0.2, -0.3])));
  const uEmisivo = uniform(colorEmisivo.clone().multiplyScalar(1.6));
  const vPosLava = varying(positionWorld, 'vPosLava');
  m.emissiveNode = Fn(() => {
    const q = vPosLava.xz.mul(0.18).add(uFlujo.mul(uTiempoNode.mul(0.05)));
    const n = ruido2TSL(q).mul(0.6).add(ruido2TSL(q.mul(2.7).add(3.1)).mul(0.4));
    return uEmisivo.mul(mix(0.25, 1.3, smoothstep(0.35, 0.75, n)));
  })();
  m.userData.tslTipo = 'lava';
  return m;
}

// Agua congelada (hielo glaciar fotorrealista con grietas, burbujas atrapadas, escarcha de orilla y brillos del sol)
let _texHielo = null, _texHieloNorm = null;
function texHielo() {
  if (!_texHielo) {
    _texHielo = new THREE.TextureLoader().load(rutaMundos('assets/agua/hielo.jpg'));
    _texHielo.wrapS = _texHielo.wrapT = THREE.RepeatWrapping;
    _texHielo.colorSpace = THREE.SRGBColorSpace;
    _texHielo.anisotropy = 4;
  }
  return _texHielo;
}
function texHieloNorm() {
  if (!_texHieloNorm) {
    _texHieloNorm = new THREE.TextureLoader().load(rutaMundos('assets/agua/hielo_n.jpg'));
    _texHieloNorm.wrapS = _texHieloNorm.wrapT = THREE.RepeatWrapping;
    _texHieloNorm.colorSpace = THREE.NoColorSpace;
    _texHieloNorm.anisotropy = 4;
  }
  return _texHieloNorm;
}

export function materialAguaCongelada(opts) {
  opts = opts || {};
  const baja = opts.calidad === 'baja';
  const escarchaVal = opts.escarcha != null && Number.isFinite(Number(opts.escarcha))
    ? THREE.MathUtils.clamp(Number(opts.escarcha), 0, 1)
    : 1.0;
  const uSomero = uniform(new THREE.Color(opts.colorSomero || '#c7e2ee'));
  const uHondo = uniform(new THREE.Color(opts.colorHondo || '#2c5d78'));
  const uHondura = uniform(opts.hondura || 2.0);
  const uEscalaHielo = uniform(opts.escala || 7.5);
  const uEscarcha = uniform(escarchaVal);
  const uDirSol = uniform(new THREE.Vector3(0.3, 0.8, 0.3));
  const uColorSol = uniform(new THREE.Color('#fff4e0'));
  const uNormalScale = uniform(new THREE.Vector2(0.82, 0.82));

  const u = { uSomero, uHondo, uHondura, uEscalaHielo, uEscarcha, uDirSol, uColorSol };
  const tHielo = texture(texHielo());
  const tHieloN = texture(texHieloNorm());

  const m = new THREE.MeshStandardNodeMaterial({
    color: '#ffffff', roughness: 0.18, metalness: 0.04, transparent: true, depthWrite: false,
    normalScale: new THREE.Vector2(0.82, 0.82), envMapIntensity: 0.58
  });
  m.userData.u = u;
  m.userData.tslTipo = 'agua-hielo';

  const vProf = varying(attribute('aProf', 'float'), 'vHieloProf');
  const vOrilla = varying(attribute('aOrilla', 'float'), 'vHieloOrilla');
  const vPosHielo = varying(positionWorld, 'vPosHielo');
  const giroH = mat2(0.8, -0.6, 0.6, 0.8);

  const hieloRgba = Fn(() => {
    const uvH1 = vPosHielo.xz.div(uEscalaHielo);
    const uvH2 = giroH.mul(uvH1.mul(0.37)).add(vec2(0.31, 0.19));
    const mH = smoothstep(0.22, 0.78, ruido2TSL(uvH1.mul(0.35).add(vec2(3.7, -2.1))));
    const texH = mix(tHielo.sample(uvH1).rgb, tHielo.sample(uvH2).rgb, mix(0.22, 0.72, mH));

    const h = max(vProf, 0.0);
    const esc = clamp(uEscarcha, 0.0, 1.0);
    const kFondo = smoothstep(0.0, uHondura, h);
    const fondoEf = mix(1.0, kFondo, float(0.35).add(esc.mul(0.65)));
    const tinteProf = mix(uSomero, uHondo, fondoEf);
    const colHielo = mix(texH, texH.mul(tinteProf.mul(1.38).add(vec3(0.26))), 0.56).toVar();
    colHielo.mulAssign(mix(1.04, 0.78, smoothstep(uHondura, uHondura.mul(4.0), h)));

    const escarchaRuido = ruido2TSL(vPosHielo.xz.mul(0.85).add(4.3)).mul(0.6)
      .add(ruido2TSL(vPosHielo.xz.mul(2.4).sub(1.9)).mul(0.4));
    const bordeNieve = float(1.0).sub(smoothstep(0.0, float(0.18).add(escarchaRuido.mul(0.25)), h)).toVar();
    if (!baja) {
      const anchoEsc = float(0.38).add(escarchaRuido.mul(0.85));
      bordeNieve.assign(max(bordeNieve, float(1.0).sub(smoothstep(anchoEsc.mul(0.35), anchoEsc, vOrilla)).mul(step(vOrilla, 1.55))));
    }
    const escarchaSuave = smoothstep(0.58, 0.88, escarchaRuido).mul(0.22);
    const fNieve = clamp(bordeNieve.mul(0.78).add(escarchaSuave), 0.0, 0.88).mul(esc);
    colHielo.assign(mix(colHielo, vec3(0.90, 0.94, 0.98), fNieve));

    const a = mix(0.84, 0.97, smoothstep(0.0, uHondura.mul(0.45), h)).toVar();
    a.assign(max(a, fNieve.mul(0.94)));
    a.mulAssign(smoothstep(-0.3, 0.02, vProf));
    return vec4(colHielo, a);
  })();

  m.colorNode = hieloRgba.rgb;
  m.opacityNode = hieloRgba.a;

  m.normalNode = Fn(() => {
    const uvH1 = vPosHielo.xz.div(uEscalaHielo);
    const uvH2 = giroH.mul(uvH1.mul(0.37)).add(vec2(0.31, 0.19));
    const nh1 = tHieloN.sample(uvH1).xyz.mul(2.0).sub(1.0);
    const nh2 = tHieloN.sample(uvH2).xyz.mul(2.0).sub(1.0);
    const mapN = normalize(vec3(nh1.xy.mul(0.72).add(nh2.xy.mul(0.45)).mul(uNormalScale), max(0.25, nh1.z.mul(nh2.z))));
    const wNormH = normalize(vec3(mapN.x, max(0.35, mapN.z), mapN.y));
    return transformNormalToView(wNormH);
  })();

  if (!baja) {
    m.emissiveNode = Fn(() => {
      const V = normalize(positionViewDirection);
      const L = normalize(cameraViewMatrix.toMat3().mul(uDirSol));
      const N = normalView;
      const rs = max(dot(reflect(L.negate(), N), V), 0.0);
      const arriba = step(0.0, uDirSol.y);
      const spec = uColorSol.mul(pow(rs, 120.0)).mul(1.15).mul(arriba);
      const fres = pow(float(1.0).sub(max(dot(N, V), 0.0)), 3.2);
      const rim = mix(vec3(0.55, 0.74, 0.92), uColorSol, 0.35).mul(fres).mul(0.18).mul(arriba);
      return spec.add(rim);
    })();
  }
  return m;
}
