// Cielo PBR panorámico de islas flotantes en TSL (WebGPU / WebGLBackend):
// albedo + normales + rugosidad + profundidad + sol HDR ocluido y rayos crepusculares.
import * as THREE from 'three/webgpu';
import {
  Fn, If, Loop, float, vec2, vec3, vec4, uniform, texture, varying,
  positionLocal, cameraPosition, cameraViewMatrix, cameraProjectionMatrix,
  dot, cross, normalize, length, floor, fract, min, max, clamp,
  mix, smoothstep, step, pow, sin, atan, asin
} from 'three/tsl';
import { hash31TSL } from './tsl-ayuda.js';

const rutaMundos = r => (typeof r === 'string' && r && !/^([a-z][a-z0-9+.-]*:|\/)/i.test(r) ? (globalThis.MUNDOS_BASE || '') : '') + r;

const MAPAS = [
  ['albedo', 'tAlbedo', true],
  ['normal', 'tNormal', false],
  ['roughness', 'tRough', false],
  ['depth', 'tDepth', false]
];

const TAU = 6.28318530718;

const estrellasNoche = Fn(([d, t, noche]) => {
  const res = vec3(0.0).toVar();
  If(noche.greaterThan(0.01).and(d.y.greaterThanEqual(-0.02)), () => {
    const g1 = floor(d.mul(185.0));
    const h1 = hash31TSL(g1);
    If(h1.greaterThan(0.9915), () => {
      const jit = vec3(hash31TSL(g1.add(1.1)), hash31TSL(g1.add(2.3)), hash31TSL(g1.add(3.7))).sub(0.5).mul(0.58);
      const c = normalize(g1.add(0.5).add(jit));
      const pto = smoothstep(0.42, 0.0, length(d.sub(c)).mul(185.0));
      const parp = float(0.72).add(sin(t.mul(float(1.7).add(fract(h1.mul(71.3)).mul(3.1))).add(h1.mul(120.0))).mul(0.28));
      const col = mix(vec3(0.76, 0.88, 1.0), vec3(1.0, 0.90, 0.76), fract(h1.mul(37.9)));
      res.addAssign(col.mul(pto).mul(parp).mul(1.45));
    });
    const g2 = floor(d.mul(320.0));
    const h2 = hash31TSL(g2.add(17.7));
    If(h2.greaterThan(0.9945), () => {
      const c = normalize(g2.add(0.5));
      const pto = smoothstep(0.44, 0.0, length(d.sub(c)).mul(320.0));
      res.addAssign(vec3(0.82, 0.90, 1.0).mul(pto).mul(0.65));
    });
    res.mulAssign(noche.mul(smoothstep(0.02, 0.24, d.y)));
  });
  return res;
});

export class CieloIslasPBR {
  constructor(ruta) {
    this.ruta = (ruta || 'assets/cielos/') + 'islas/';
    const neutro = new THREE.DataTexture(new Uint8Array([128, 128, 255, 255]), 1, 1); neutro.minFilter = neutro.magFilter = THREE.LinearFilter; neutro.generateMipmaps = false; neutro.needsUpdate = true;
    const blanco = new THREE.DataTexture(new Uint8Array([220, 220, 220, 255]), 1, 1); blanco.minFilter = blanco.magFilter = THREE.LinearFilter; blanco.generateMipmaps = false; blanco.needsUpdate = true;
    const negro = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1); negro.minFilter = negro.magFilter = THREE.LinearFilter; negro.generateMipmaps = false; negro.needsUpdate = true;
    const cieloDef = new THREE.DataTexture(new Uint8Array([120, 175, 215, 255]), 1, 1);
    cieloDef.minFilter = cieloDef.magFilter = THREE.LinearFilter; cieloDef.generateMipmaps = false;
    cieloDef.colorSpace = THREE.SRGBColorSpace; cieloDef.needsUpdate = true;

    const u = {
      tAlbedo: texture(cieloDef),
      tNormal: texture(neutro),
      tRough: texture(blanco),
      tDepth: texture(negro),
      uTiempo: uniform(0),
      uDia: uniform(1),
      uOcaso: uniform(0),
      uHoraDorada: uniform(0),
      uNiebla: uniform(0.35),
      uBrillo: uniform(1.15),
      uRealismo: uniform(1),
      uGiro: uniform(0),
      uDirSol: uniform(new THREE.Vector3(0.45, 0.55, 0.55).normalize()),
      uColorSol: uniform(new THREE.Color('#fff4e0')),
      uHorizonte: uniform(new THREE.Color('#bcd3e6'))
    };
    this.uniforms = u;

    const dirAUV = (d) => vec2(
      fract(atan(d.z, d.x).div(TAU).add(0.5).add(u.uGiro)),
      clamp(float(0.24).add(asin(clamp(d.y, -1.0, 1.0)).mul(0.47)), 0.004, 0.996)
    );

    const vDir = varying(positionLocal, 'vSkyIslasDir');
    const mat = new THREE.MeshBasicNodeMaterial({
      side: THREE.BackSide,
      depthWrite: false,
      depthTest: false,
      fog: false,
      toneMapped: true
    });
    mat.vertexNode = Fn(() => {
      const p = cameraProjectionMatrix.mul(cameraViewMatrix).mul(vec4(cameraPosition.add(positionLocal.mul(100.0)), 1.0));
      return vec4(p.xy, p.w, p.w);
    })();
    mat.colorNode = Fn(() => {
      const d = normalize(vDir);
      const sol = normalize(u.uDirSol);
      const cosSol = dot(d, sol);

      const horizVec = vec3(d.z.negate(), 0.0, d.x);
      const lenH = length(horizVec);
      const T = lenH.greaterThan(0.0001).select(horizVec.div(max(lenH, 0.0001)), vec3(1.0, 0.0, 0.0));
      const N_base = d.negate();
      const B = normalize(cross(N_base, T));

      const uvCoord = dirAUV(d);
      const albedo = u.tAlbedo.sample(uvCoord).rgb;
      const nmRaw = u.tNormal.sample(uvCoord).xyz.mul(2.0).sub(1.0);
      const rough = clamp(u.tRough.sample(uvCoord).r, 0.04, 1.0);
      const depth = u.tDepth.sample(uvCoord).r;

      const zLunaIzq = smoothstep(1.15, 0.85, length(uvCoord.sub(vec2(0.343, 0.752)).div(vec2(0.028, 0.048))));
      const zLunaDer = smoothstep(1.15, 0.85, length(uvCoord.sub(vec2(0.715, 0.753)).div(vec2(0.024, 0.040))));
      const zPlaneta = smoothstep(1.08, 0.90, length(uvCoord.sub(vec2(0.595, 0.675)).div(vec2(0.102, 0.155))));
      const pAnillo = uvCoord.sub(vec2(0.570, 0.672));
      const rAnillo = vec2(dot(pAnillo, vec2(0.8335, -0.5525)).div(0.222), dot(pAnillo, vec2(0.5525, 0.8335)).div(0.068));
      const zAnillo = smoothstep(1.12, 0.88, length(rAnillo));
      const zonaAstro = max(max(zLunaIzq, zLunaDer), max(zPlaneta, zAnillo));

      const curvaNorm = length(nmRaw.xy);
      const mDepth = smoothstep(0.04, 0.18, depth);
      const tieneGeo = max(float(1.0).sub(smoothstep(0.87, 0.965, rough)), smoothstep(0.04, 0.12, curvaNorm));
      const enZonaCielo = smoothstep(0.43, 0.50, uvCoord.y);
      const mIsla = mDepth.mul(mix(1.0, tieneGeo, enZonaCielo)).toVar();

      const lumaAlb = dot(albedo, vec3(0.299, 0.587, 0.114));
      const esLianaFina = float(1.0).sub(zonaAstro).mul(enZonaCielo).mul(float(1.0).sub(smoothstep(0.74, 0.88, rough))).mul(smoothstep(0.30, 0.12, lumaAlb));
      mIsla.assign(max(mIsla, esLianaFina));

      const esCascadaMask = smoothstep(0.38, 0.12, rough);
      const esColorCielo = smoothstep(0.015, 0.095, albedo.b.sub(max(albedo.r, albedo.g.mul(0.94)))).mul(smoothstep(0.08, 0.24, albedo.b));
      const bordeSilueta = enZonaCielo.mul(max(float(1.0).sub(smoothstep(0.18, 0.55, depth)), smoothstep(0.75, 0.94, rough)));
      const haloDia = esColorCielo.mul(bordeSilueta).mul(float(1.0).sub(esCascadaMask));
      mIsla.mulAssign(float(1.0).sub(haloDia.mul(0.90)));

      const siluetaAstro = float(1.0).sub(smoothstep(0.955, 0.992, rough));
      const mAstro = float(1.0).sub(mIsla).mul(zonaAstro).mul(max(smoothstep(0.035, 0.10, curvaNorm), siluetaAstro));
      const mCielo = clamp(float(1.0).sub(mIsla).sub(mAstro), 0.0, 1.0);

      const nmXY = nmRaw.xy.mul(1.50);
      const N_isla = normalize(T.mul(nmXY.x).add(B.mul(nmXY.y)).add(N_base.mul(max(nmRaw.z, 0.12))));
      const N_astro = normalize(T.mul(nmRaw.x).add(B.mul(nmRaw.y)).add(N_base.mul(max(nmRaw.z, 0.08))));

      const dia = clamp(u.uDia, 0.0, 1.0);
      const noche = float(1.0).sub(dia);
      const oro = clamp(max(u.uOcaso, u.uHoraDorada.mul(0.62)), 0.0, 1.0);
      const solArriba = smoothstep(-0.07, 0.06, sol.y);

      const dirLuna = normalize(vec3(sol.x.mul(-0.75).add(0.25), max(float(0.32), sol.y.mul(-0.7).add(0.36)), sol.z.mul(-0.75).sub(0.18)));
      const L = dia.greaterThan(0.08).select(sol, dirLuna);

      const sombraRelieve = float(1.0).toVar();
      const aoRelieve = float(1.0).toVar();
      If(mIsla.greaterThan(0.04).and(tieneGeo.greaterThan(0.05)), () => {
        const dirLuzUV = vec2(dot(L, T), dot(L, B));
        const lenLuz = length(dirLuzUV);
        const pasoLuz = lenLuz.greaterThan(0.02).select(dirLuzUV.div(max(lenLuz, 0.0001)), vec2(0.0, 1.0)).mul(vec2(0.0018, 0.0032));
        const d1 = u.tDepth.sample(vec2(fract(uvCoord.x.add(pasoLuz.x)), clamp(uvCoord.y.add(pasoLuz.y), 0.004, 0.996))).r;
        const d2 = u.tDepth.sample(vec2(fract(uvCoord.x.add(pasoLuz.x.mul(2.6))), clamp(uvCoord.y.add(pasoLuz.y.mul(2.6)), 0.004, 0.996))).r;
        const d3 = u.tDepth.sample(vec2(fract(uvCoord.x.add(pasoLuz.x.mul(5.2))), clamp(uvCoord.y.add(pasoLuz.y.mul(5.2)), 0.004, 0.996))).r;
        const ocl = smoothstep(0.012, 0.12, d1.sub(depth)).mul(0.55)
          .add(smoothstep(0.016, 0.14, d2.sub(depth)).mul(0.40))
          .add(smoothstep(0.020, 0.16, d3.sub(depth)).mul(0.28));
        sombraRelieve.assign(float(1.0).sub(clamp(ocl, 0.0, 0.68).mul(tieneGeo)));

        const cR = u.tDepth.sample(vec2(fract(uvCoord.x.add(0.0012)), uvCoord.y)).r;
        const cL = u.tDepth.sample(vec2(fract(uvCoord.x.sub(0.0012)), uvCoord.y)).r;
        const cU = u.tDepth.sample(vec2(uvCoord.x, clamp(uvCoord.y.add(0.0021), 0.004, 0.996))).r;
        const cD = u.tDepth.sample(vec2(uvCoord.x, clamp(uvCoord.y.sub(0.0021), 0.004, 0.996))).r;
        const wR = step(0.06, cR), wL = step(0.06, cL), wU = step(0.06, cU), wD = step(0.06, cD);
        const wSum = wR.add(wL).add(wU).add(wD);
        If(wSum.greaterThan(0.5), () => {
          const avgD = cR.mul(wR).add(cL.mul(wL)).add(cU.mul(wU)).add(cD.mul(wD)).div(wSum);
          aoRelieve.assign(mix(1.0, clamp(float(1.0).add(depth.sub(avgD).mul(2.2)), 0.74, 1.14), tieneGeo));
        });
      });

      const ndl = dot(N_isla, L);
      const luzDirecta = smoothstep(-0.18, 0.80, ndl).mul(sombraRelieve);
      const hemi = clamp(N_isla.y.mul(0.5).add(0.5), 0.0, 1.0);
      const sombreadoIsla = mix(0.30, 1.34, luzDirecta).mul(mix(0.76, 1.12, hemi)).mul(aoRelieve);

      const tinteLuz = mix(vec3(0.42, 0.54, 0.82), mix(vec3(1.02, 0.99, 0.95), u.uColorSol.mul(1.18), float(0.55).add(oro.mul(0.45))), dia);
      const tinteSombra = mix(mix(vec3(0.09, 0.14, 0.27), vec3(0.56, 0.72, 0.94), dia), vec3(0.50, 0.38, 0.56), oro.mul(0.55).mul(dia));

      const albedoIsla = mix(albedo, vec3(min(albedo.r, albedo.g)).mul(0.55), haloDia.mul(noche.mul(0.85).add(oro.mul(0.45))));
      const colIsla = albedoIsla.mul(mix(tinteSombra, tinteLuz, luzDirecta)).mul(sombreadoIsla).toVar();

      const V = d.negate();
      const H = normalize(L.add(V));
      const ndh = max(dot(N_isla, H), 0.0);
      const lisura = float(1.0).sub(rough);
      const expSpec = mix(12.0, 210.0, lisura.mul(lisura));
      const fuerzaSpec = pow(lisura, 2.0).mul(float(0.24).add(smoothstep(0.50, 0.90, lisura).mul(1.55)));
      const esCascada = esCascadaMask.mul(mIsla);
      const centelleo = float(0.80).add(sin(uvCoord.y.mul(190.0).add(u.uTiempo.mul(6.5)).add(uvCoord.x.mul(45.0))).mul(0.28));
      const spec = pow(ndh, expSpec).mul(fuerzaSpec).mul(float(0.30).add(max(ndl, 0.0).mul(0.70))).mul(sombraRelieve).mul(mix(1.0, centelleo, esCascada));
      colIsla.addAssign(u.uColorSol.mul(spec).mul(float(0.25).add(dia.mul(1.35))).mul(float(0.65).add(oro.mul(0.55))));

      const fresnelIsla = pow(float(1.0).sub(max(dot(N_isla, V), 0.0)), 2.4);
      const contraSol = pow(max(cosSol, 0.0), 3.0).mul(solArriba);
      const rimCol = mix(vec3(1.0, 0.92, 0.76), vec3(1.0, 0.56, 0.24), oro);
      colIsla.addAssign(rimCol.mul(fresnelIsla).mul(contraSol).mul(float(0.35).add(oro.mul(0.75))).mul(float(0.35).add(depth.mul(0.65))).mul(mIsla));

      const ndlAstro = dot(N_astro, L);
      const fresnelAstro = pow(float(1.0).sub(max(dot(N_astro, V), 0.0)), 2.4);
      const faseAstro = clamp(ndlAstro.add(0.25).div(1.25), 0.0, 1.0);
      const colAstro = albedo.mul(mix(vec3(0.14, 0.20, 0.36), mix(vec3(1.05, 1.02, 0.98), u.uColorSol.mul(1.12), oro.mul(0.65)), faseAstro))
        .mul(mix(0.45, 1.05, dia))
        .add(mix(vec3(0.45, 0.78, 1.0), rimCol, oro.mul(0.7)).mul(fresnelAstro).mul(float(0.25).add(faseAstro.mul(0.55))).mul(0.45));

      const elevPos = max(d.y, 0.0);
      const cieloOcaso = mix(vec3(0.16, 0.22, 0.46), vec3(1.05, 0.52, 0.24), pow(float(1.0).sub(elevPos), 2.2).mul(float(0.45).add(smoothstep(-0.2, 0.9, cosSol).mul(0.55))));
      const cieloDia = mix(albedo, albedo.mul(0.42).add(cieloOcaso.mul(0.68)), oro.mul(0.78).mul(dia));
      const cieloNoche = mix(vec3(0.015, 0.025, 0.065), vec3(0.04, 0.065, 0.13), pow(float(1.0).sub(elevPos), 2.0));
      const cieloBase = mix(cieloNoche, cieloDia, smoothstep(0.0, 0.85, dia)).add(estrellasNoche(d, u.uTiempo, noche));

      const veloLejano = mix(cieloNoche.mul(1.15), mix(vec3(0.46, 0.66, 0.86), vec3(0.88, 0.56, 0.36), oro.mul(0.7)), dia);
      const fDistCielo = mix(0.08, 0.22, float(1.0).sub(smoothstep(0.08, 0.92, depth))).mul(tieneGeo);
      colIsla.assign(mix(colIsla, veloLejano, fDistCielo));

      const color = cieloBase.mul(mCielo).add(colAstro.mul(mAstro)).add(colIsla.mul(mIsla)).mul(u.uBrillo).toVar();

      const niebla01 = clamp(u.uNiebla, 0.0, 1.0);
      If(niebla01.greaterThan(0.001), () => {
        const altAten = mix(1.0, 0.42, smoothstep(0.0, 0.48, max(d.y, 0.0)));
        const profLejana = float(1.0).sub(smoothstep(0.05, 0.88, depth));
        const colNieblaAtm = mix(u.uHorizonte, mix(u.uHorizonte, vec3(1.0, 0.68, 0.40), 0.32), oro.mul(0.5).mul(dia));
        const nieblaBase = pow(niebla01, 0.78).mul(0.76).mul(altAten);
        const nieblaProf = profLejana.mul(niebla01.mul(0.34).add(oro.mul(max(cosSol, 0.0)).mul(0.16))).mul(altAten);
        const fNieblaIsla = clamp(nieblaBase.add(nieblaProf), 0.0, 0.92).mul(mIsla);
        const fNieblaCielo = clamp(nieblaBase.mul(0.55).mul(float(1.0).sub(smoothstep(0.0, 0.36, max(d.y, 0.0)))), 0.0, 0.68).mul(float(1.0).sub(mIsla));
        color.assign(mix(color, colNieblaAtm, max(fNieblaIsla, fNieblaCielo)));
      });

      If(solArriba.greaterThan(0.001), () => {
        const oclSol = clamp(float(1.0).sub(mIsla).sub(mAstro.mul(0.92)), 0.0, 1.0);
        const disco = smoothstep(0.9990, 0.99972, cosSol);
        const corona = pow(max(cosSol, 0.0), 120.0).mul(float(0.75).add(oro.mul(0.85)));
        const mieMedio = pow(max(cosSol, 0.0), 22.0).mul(float(0.28).add(oro.mul(0.52)));
        const mieAmplio = pow(max(cosSol, 0.0), 5.0).mul(float(0.16).add(oro.mul(0.38)));
        const colHalo = mix(vec3(1.0, 0.95, 0.84), vec3(1.0, 0.54, 0.22), oro);

        const rayos = float(0.0).toVar();
        If(cosSol.greaterThan(0.55).and(u.uRealismo.greaterThan(0.5)), () => {
          const uvSol = dirAUV(sol);
          const dx = uvSol.x.sub(uvCoord.x).toVar();
          If(dx.greaterThan(0.5), () => { dx.subAssign(1.0); });
          If(dx.lessThan(-0.5), () => { dx.addAssign(1.0); });
          const paso = vec2(dx, uvSol.y.sub(uvCoord.y)).mul(0.12);
          const q = uvCoord.toVar();
          const peso = float(0.26).toVar();
          Loop(6, () => {
            q.assign(vec2(fract(q.x.add(paso.x)), clamp(q.y.add(paso.y), 0.004, 0.996)));
            const dM = u.tDepth.sample(q).r;
            const libre = float(1.0).sub(smoothstep(0.03, 0.16, dM));
            rayos.addAssign(libre.mul(peso));
            peso.mulAssign(0.78);
          });
          rayos.mulAssign(smoothstep(0.55, 0.96, cosSol).mul(float(0.35).add(oro.mul(0.65))));
        });

        const sobreHor = smoothstep(-0.04, 0.05, d.y);
        const atenSolNiebla = float(1.0).sub(niebla01.mul(0.42));
        const veloAereo = mix(oclSol, 1.0, float(1.0).sub(depth).mul(0.38));
        color.addAssign(colHalo.mul(mieAmplio.mul(veloAereo).add(mieMedio.mul(mix(oclSol, 1.0, 0.22))).add(corona.mul(oclSol))).mul(solArriba).mul(float(0.38).add(dia.mul(0.62))).mul(u.uBrillo).mul(atenSolNiebla));
        color.addAssign(colHalo.mul(rayos).mul(float(0.42).add(oro.mul(0.55))).mul(solArriba).mul(float(0.45).add(dia.mul(0.55))).mul(sobreHor).mul(u.uBrillo));
        color.addAssign(u.uColorSol.mul(disco).mul(float(3.4).add(oro.mul(1.8))).mul(oclSol).mul(solArriba).mul(sobreHor).mul(u.uBrillo).mul(atenSolNiebla));
      });

      If(niebla01.greaterThan(0.001), () => {
        const brumaHoriz = smoothstep(-0.10, float(0.12).add(niebla01.mul(0.18)), d.y);
        color.assign(mix(u.uHorizonte, color, mix(float(1.0).sub(pow(niebla01, 0.75).mul(0.85)), 1.0, brumaHoriz)));
      });
      color.assign(mix(u.uHorizonte, color, smoothstep(-0.36, -0.08, d.y)));
      return max(color, vec3(0.0));
    })();
    mat.userData.tslTipo = 'cielo-islas-pbr';

    this.malla = new THREE.Mesh(new THREE.SphereGeometry(1, 64, 32), mat);
    this.malla.frustumCulled = false;
    this.malla.renderOrder = -1000;
    this.malla.name = 'cielo-islas-pbr';
    this.cargadas = 0;
    this.firma = 'islas:0';
  }

  cargar(alListo) {
    if (this._cargando) return;
    this._cargando = true;
    const cargador = new THREE.TextureLoader();
    MAPAS.forEach(([nombre, uni, esColor]) => {
      cargador.load(
        rutaMundos(this.ruta + nombre + '.jpg'),
        t => {
          t.colorSpace = esColor ? THREE.SRGBColorSpace : THREE.NoColorSpace;
          t.wrapS = THREE.RepeatWrapping;
          t.wrapT = THREE.ClampToEdgeWrapping;
          t.minFilter = THREE.LinearFilter;
          t.magFilter = THREE.LinearFilter;
          t.generateMipmaps = false;
          this.uniforms[uni].value = t;
          this.cargadas++;
          this._actualizarFirma();
          if (alListo) alListo();
        },
        undefined,
        () => console.warn('Cielo Islas PBR: no se pudo cargar ' + nombre)
      );
    });
  }

  _actualizarFirma() {
    const u = this.uniforms;
    this.firma = ['islas', this.cargadas, u.uDia.value.toFixed(2), u.uOcaso.value.toFixed(2), u.uDirSol.value.x.toFixed(2), u.uDirSol.value.y.toFixed(2)].join(':');
  }

  ajustar(opts) {
    if (!opts) return;
    const u = this.uniforms;
    if (opts.dia != null) u.uDia.value = THREE.MathUtils.clamp(opts.dia, 0, 1);
    if (opts.ocaso != null) u.uOcaso.value = THREE.MathUtils.clamp(opts.ocaso, 0, 1);
    if (opts.horaDorada != null) u.uHoraDorada.value = THREE.MathUtils.clamp(opts.horaDorada, 0, 1);
    if (opts.niebla != null) u.uNiebla.value = THREE.MathUtils.clamp(opts.niebla, 0, 1);
    if (opts.brillo != null) u.uBrillo.value = opts.brillo;
    if (opts.realismo != null) u.uRealismo.value = opts.realismo ? 1 : 0;
    if (opts.giro != null) u.uGiro.value = opts.giro;
    if (opts.dirSol) u.uDirSol.value.copy(opts.dirSol).normalize();
    if (opts.colorSol) u.uColorSol.value.copy(opts.colorSol);
    if (opts.horizonte) u.uHorizonte.value.copy(opts.horizonte);
    this._actualizarFirma();
  }

  actualizar(tiempo) {
    this.uniforms.uTiempo.value = tiempo;
  }

  copia() {
    const m = new THREE.Mesh(this.malla.geometry, this.malla.material);
    m.frustumCulled = false;
    return m;
  }
}
