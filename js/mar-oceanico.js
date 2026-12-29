// Mar oceánico: oleaje FFT de Ultra Water (MIT, copia local en js/vendor/ultrawater/, portado a TSL) para el agua general del escenario.
//   - OceanSim TSL: 4 cascadas de olas de 600 / 85 / 12 / 2,1 m, espectro JONSWAP según el viento, espuma por el jacobiano
//   - malla polar centrada en la cámara: anillos que crecen con la distancia, desplazamiento filtrado por nivel de mip
//   - material MeshStandardNodeMaterial TSL: normales y rugosidad por píxel de las 4 cascadas, color por hondura y espuma en crestas/orilla
// La física (nadar, flotar, barcos) sigue con el nivel plano del agua: las olas son solo visuales.
import * as THREE from 'three/webgpu';
import {
  Fn, struct, float, vec2, vec3, vec4, uniform, texture, varying,
  positionGeometry, positionViewDirection, cameraPosition, cameraViewMatrix,
  normalView, frontFacing,
  abs, dot, reflect, normalize, length, log2, pow, sqrt,
  min, max, clamp, mix, smoothstep, step, select,
  transformNormalToView
} from 'three/tsl';
import { soportarFloatRT } from './motor-webgpu.js';
import { ruido2TSL } from './tsl-ayuda.js';
import { uniformesFondo, ponerFondo, honduraEnTSL, olasPlayaTSL } from './orilla.js';
import { OceanSim, defaultOceanParams, N } from './vendor/ultrawater/water/OceanSim.js';

// ¿Puede este renderer simular el oleaje? (WebGPU o WebGLBackend con render a texturas half-float/float)
export function marOceanicoDisponible(renderer) {
  try {
    return soportarFloatRT(renderer);
  } catch (e) { return false; }
}

// Malla polar: centro + anillos de radio geométrico (celdas casi cuadradas), y una falda lejana hasta el horizonte
const INTERIOR = 1, EXTERIOR = 3000, FALDA = 40000;
function mallaPolar(angular) {
  const q = 1 + (2 * Math.PI) / angular, radios = [];
  for (let r = INTERIOR / 16; r < INTERIOR * 0.99; r *= 1.12) radios.push(r);
  for (let r = INTERIOR; r < EXTERIOR; r *= q) radios.push(r);
  radios.push(FALDA);
  const v = new Float32Array((1 + radios.length * angular) * 3);
  let k = 3;
  for (const r of radios) for (let a = 0; a < angular; a++) {
    const t = (a / angular) * Math.PI * 2;
    v[k++] = Math.cos(t) * r; v[k++] = 0; v[k++] = Math.sin(t) * r;
  }
  const idx = [];
  for (let a = 0; a < angular; a++) idx.push(0, 1 + ((a + 1) % angular), 1 + a);
  for (let anillo = 0; anillo < radios.length - 1; anillo++) {
    const i0 = 1 + anillo * angular, i1 = i0 + angular;
    for (let a = 0; a < angular; a++) {
      const b = (a + 1) % angular;
      idx.push(i0 + a, i0 + b, i1 + a, i0 + b, i1 + b, i1 + a);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(v, 3));
  g.setIndex(new THREE.BufferAttribute(new Uint32Array(idx), 1));
  g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), FALDA);
  return g;
}

const amortiguadoTSL = (prof, uAmortigua) => {
  const fondo = smoothstep(1.5, uAmortigua.x, prof);
  const picado = smoothstep(-0.3, 1.5, prof).mul(mix(uAmortigua.y, 1.0, smoothstep(0.0, 8.0, prof)));
  return vec3(fondo, picado, picado);
};

const MarFragOut = struct({
  col: 'vec3',
  alfa: 'float',
  rough: 'float',
  nMundo: 'vec3',
  espuma: 'float',
});

// Intensidad del mar a partir del viento del ambiente (0–1): calma 0 → 2 m/s, 0,35 → 8,3 m/s, 1 → 20 m/s
export function vientoMar(oceano, ambiente) {
  const o = oceano && typeof oceano === 'object' ? oceano : {};
  if (Number.isFinite(Number(o.viento))) return THREE.MathUtils.clamp(Number(o.viento), 0.5, 30);
  const v = ambiente && ambiente.viento != null ? Number(ambiente.viento) : 0.35;
  return 2 + THREE.MathUtils.clamp(Number.isFinite(v) ? v : 0.35, 0, 1) * 18;
}

export class MarOceanico {
  constructor(renderer, opts) {
    opts = opts || {};
    this.renderer = renderer;
    this.calidad = opts.calidad || 'media';
    this._dtSim = 0;
    this._simIniciado = false;
    this.params = defaultOceanParams();
    this.params.fetchKm = 60;
    this.sim = new OceanSim(renderer, this.params);
    const lon = new THREE.Vector4(...this.sim.lengths);
    const tiempoRef = opts.tiempo || { value: 0 };
    const uTiempoNode = tiempoRef.isNode
      ? tiempoRef
      : uniform(tiempoRef.value || 0).onFrameUpdate(() => tiempoRef.value || 0);

    const fondo = uniformesFondo();
    this.u = {
      uDisp0: texture(this.sim.displacement[0]),
      uDisp1: texture(this.sim.displacement[1]),
      uDisp2: texture(this.sim.displacement[2]),
      uSlope0: texture(this.sim.slope[0]),
      uSlope1: texture(this.sim.slope[1]),
      uSlope2: texture(this.sim.slope[2]),
      uSlope3: texture(this.sim.slope[3]),
      uLongitudes: uniform(lon),
      ...fondo,
      uAmortigua: uniform(new THREE.Vector2(22, 0.55)),
      uMalla: uniform(new THREE.Vector2(1, (2 * Math.PI) / (this.calidad === 'alta' ? 256 : 128))),
      uSomero: uniform(new THREE.Color(opts.colorSomero || '#3f8f8a')),
      uHondo: uniform(new THREE.Color(opts.colorHondo || '#0b2e3d')),
      uDirSol: uniform(new THREE.Vector3(0.3, 0.8, 0.3)),
      uColorSol: uniform(new THREE.Color('#fff4e0')),
      uTiempoMar: tiempoRef,
      uEspuma: uniform(new THREE.Vector4(0.05, 1.3, 1.0, 0.9))
    };
    const u = this.u;

    const m = new THREE.MeshStandardNodeMaterial({
      color: '#ffffff', roughness: 0.03, metalness: 0, transparent: true, depthWrite: false,
      side: THREE.DoubleSide, envMapIntensity: 0.32
    });
    m.userData.u = u;
    m.userData.marOceanico = true;
    m.userData.tslTipo = 'mar-oceanico';

    const vertData = Fn(() => {
      const localO = positionGeometry.xz;
      const rO = length(localO);
      const escO = rO.greaterThan(EXTERIOR * 2).select(float(1.0), u.uMalla.x);
      const xzO = cameraPosition.xz.add(localO.mul(escO));
      const celdaO = max(rO, float(INTERIOR)).mul(u.uMalla.y).mul(escO);
      const profO = honduraEnTSL(xzO, u.uFondo, u.uFondoRect, u.uFondoFuera);
      const amO = amortiguadoTSL(profO, u.uAmortigua);
      const lodO = log2(max(celdaO.mul(N).div(u.uLongitudes.xyz), vec3(1e-5))).add(1.0);
      const d0 = u.uDisp0.sample(xzO.div(u.uLongitudes.x)).level(max(lodO.x, 0.0)).xyz.mul(amO.x);
      const d1 = u.uDisp1.sample(xzO.div(u.uLongitudes.y)).level(max(lodO.y, 0.0)).xyz.mul(amO.y);
      const d2 = u.uDisp2.sample(xzO.div(u.uLongitudes.z)).level(max(lodO.z, 0.0)).xyz.mul(amO.z);
      const dO = d0.add(d1).add(d2);
      const yFinal = max(dO.y, min(profO.negate().add(0.04), 0.0));
      return vec4(xzO.x.add(dO.x), yFinal, xzO.y.add(dO.z), profO);
    })();

    const vXZ0 = varying(
      Fn(() => {
        const localO = positionGeometry.xz;
        const rO = length(localO);
        const escO = rO.greaterThan(EXTERIOR * 2).select(float(1.0), u.uMalla.x);
        return cameraPosition.xz.add(localO.mul(escO));
      })(),
      'vMarXZ'
    );
    const vData = varying(vertData, 'vMarData');
    const vAlturaO = varying(vertData.y, 'vMarAltura');
    m.positionNode = vertData.xyz;

    const fragMar = Fn(() => {
      const vXZ = vXZ0;
      const vProfO = vData.w;
      const amF = amortiguadoTSL(vProfO, u.uAmortigua);
      const s0 = u.uSlope0.sample(vXZ.div(u.uLongitudes.x));
      const s1 = u.uSlope1.sample(vXZ.div(u.uLongitudes.y));
      const s2 = u.uSlope2.sample(vXZ.div(u.uLongitudes.z));
      const s3 = u.uSlope3.sample(vXZ.div(u.uLongitudes.w));
      const s0xy = s0.xy.mul(amF.x);
      const s1xy = s1.xy.mul(amF.y);
      const s2xy = s2.xy.mul(amF.z);
      const s3xy = s3.xy.mul(amF.z);
      const s0zw = s0.zw.mul(amF.x.mul(amF.x));
      const s1zw = s1.zw.mul(amF.y.mul(amF.y));
      const s2zw = s2.zw.mul(amF.z.mul(amF.z));
      const s3zw = s3.zw.mul(amF.z.mul(amF.z));
      const pendO = s0xy.add(s1xy).add(s2xy).add(s3xy);
      const varO = max(s0zw.sub(s0xy.mul(s0xy)), vec2(0.0))
        .add(max(s1zw.sub(s1xy.mul(s1xy)), vec2(0.0)))
        .add(max(s2zw.sub(s2xy.mul(s2xy)), vec2(0.0)))
        .add(max(s3zw.sub(s3xy.mul(s3xy)), vec2(0.0)));
      const nMundoO = normalize(vec3(pendO.x.negate(), 1.0, pendO.y.negate()));

      const t0 = u.uDisp0.sample(vXZ.div(u.uLongitudes.x)).w;
      const t1 = u.uDisp1.sample(vXZ.div(u.uLongitudes.y)).w;
      const t2 = u.uDisp2.sample(vXZ.div(u.uLongitudes.z)).w;
      const jacO = mix(1.0, t0, amF.x).add(mix(1.0, t1, amF.y)).add(mix(1.0, t2, amF.z)).sub(2.0);
      const espumaCresta = clamp(u.uEspuma.x.sub(jacO).mul(u.uEspuma.y), 0.0, 1.0);

      const profP = honduraEnTSL(vXZ, u.uFondo, u.uFondoRect, u.uFondoFuera);
      const playaO = olasPlayaTSL(vXZ, profP, uTiempoNode, u.uFondo, u.uFondoRect, u.uFondoFuera);
      const bandaO = float(1.0).sub(smoothstep(0.0, u.uEspuma.w.mul(float(0.15).add(ruido2TSL(vXZ.mul(0.15).add(3.1)).mul(0.3))), vProfO));
      const hiloO = smoothstep(0.4, 0.75, ruido2TSL(vXZ.mul(1.7).add(vec2(uTiempoNode.mul(0.25), uTiempoNode.mul(-0.18)))));
      const espumaO = max(max(espumaCresta, playaO.x), bandaO.mul(hiloO).mul(0.6).mul(step(-0.2, vProfO)));

      const hO = max(vProfO, 0.0);
      const rgb = mix(u.uSomero, u.uHondo, smoothstep(0.0, 6.0, hO)).toVar();
      rgb.mulAssign(mix(1.0, 0.6, smoothstep(6.0, 40.0, hO)));
      rgb.addAssign(u.uSomero.mul(0.22).mul(playaO.y));
      rgb.addAssign(u.uSomero.mul(0.35).mul(smoothstep(0.0, 1.5, vAlturaO)).mul(amF.x));
      const texturaE = smoothstep(0.25, 0.7, ruido2TSL(vXZ.mul(1.7).add(pendO.mul(3.0))));
      const cubre = espumaO.mul(mix(0.55, 1.0, texturaE));
      rgb.assign(mix(rgb, vec3(0.92, 0.95, 0.96).mul(u.uEspuma.z), cubre));

      const alfa = mix(0.32, 0.96, smoothstep(0.0, 3.0, hO)).toVar();
      alfa.assign(max(alfa, cubre));
      alfa.mulAssign(smoothstep(-0.3, 0.02, vProfO));

      const rBase = clamp(sqrt(float(0.03 * 0.03).add(varO.x.add(varO.y).mul(1.6))), 0.02, 0.6);
      const rough = mix(rBase, 0.75, clamp(espumaO, 0.0, 1.0));
      return MarFragOut(rgb, alfa, rough, nMundoO, espumaO);
    })();

    m.colorNode = fragMar.get('col');
    m.opacityNode = fragMar.get('alfa');
    m.roughnessNode = fragMar.get('rough');
    m.normalNode = transformNormalToView(fragMar.get('nMundo')).mul(select(frontFacing, float(1.0), float(-1.0)));
    m.emissiveNode = Fn(() => {
      const V = normalize(positionViewDirection);
      const L = normalize(cameraViewMatrix.toMat3().mul(u.uDirSol));
      const Nv = normalView;
      const rs = max(dot(reflect(L.negate(), Nv), V), 0.0);
      const arriba = step(0.0, u.uDirSol.y);
      const sinEspuma = float(1.0).sub(clamp(fragMar.get('espuma'), 0.0, 1.0));
      const destello = u.uColorSol.mul(pow(rs, 600.0)).mul(4.0).mul(arriba).mul(sinEspuma);
      const bajo = float(1.0).sub(smoothstep(0.08, 0.45, u.uDirSol.y));
      const fres = pow(float(1.0).sub(max(dot(Nv, V), 0.0)), 3.0);
      const halo = u.uColorSol.mul(vec3(1.0, 0.82, 0.6)).mul(pow(rs, 8.0)).mul(mix(0.2, 1.0, fres)).mul(0.5).mul(bajo).mul(arriba).mul(sinEspuma);
      return destello.add(halo);
    })();

    this.material = m;
    this.mallas = [mallaPolar(256), mallaPolar(128)];
    this.mesh = new THREE.Mesh(this.mallas[this.calidad === 'alta' ? 0 : 1], m);
    this.mesh.frustumCulled = false;
    this.mesh.receiveShadow = true;
    this.mesh.name = 'agua';
    this.mesh.renderOrder = 2;
    this.mesh.userData.marOceanico = this;
    this._viento = -1; this._dir = null;
  }

  // Mapa de hondura (nivel − terreno) a partir de la rejilla de alturas del escenario
  actualizarFondo(esc) { ponerFondo(this.u, esc); this._nivelFondo = esc.terreno.agua.nivel || 0; }

  // oceano: true | { viento (m/s), direccion (grados, hacia donde sopla), picado (0–1,5), mar de fondo (0–1.5) }
  configurar(oceano, ambiente) {
    const o = oceano && typeof oceano === 'object' ? oceano : {};
    const p = this.params;
    const viento = vientoMar(o, ambiente);
    const dir = Number.isFinite(Number(o.direccion)) ? Number(o.direccion) : 20;
    const picado = Number.isFinite(Number(o.picado)) ? THREE.MathUtils.clamp(Number(o.picado), 0, 1.5) : 0.85;
    const fondo = Number.isFinite(Number(o.marDeFondo)) ? THREE.MathUtils.clamp(Number(o.marDeFondo), 0, 1.5) : 0.7;
    if (Math.abs(viento - this._viento) > 0.05 || dir !== this._dir || fondo !== this._fondo) {
      p.windSpeed = viento; p.windDirection = dir; p.swellDirection = dir - 35; p.swellScale = fondo;
      p.swellWindSpeed = Math.max(4, viento * 0.8);
      this.sim.dirty = true;
      this._viento = viento; this._dir = dir; this._fondo = fondo;
    }
    p.choppiness = picado;
  }

  setColores(somero, hondo) {
    if (somero) this.u.uSomero.value.set(somero);
    if (hondo) this.u.uHondo.value.set(hondo);
  }

  actualizar(dt, camara) {
    this._dtSim += Math.min(Math.max(dt || 0, 0), 0.1);
    const intervalo = this.calidad === 'alta' ? (1 / 30) : (1 / 20);
    if (!this._simIniciado || this.sim.dirty || this._dtSim >= intervalo) {
      const r = this.renderer;
      const prev = r.getRenderTarget(), xr = r.xr && r.xr.enabled;
      if (r.xr) r.xr.enabled = false;
      this.sim.update(Math.min(this._dtSim, 0.15));
      r.setRenderTarget(prev);
      if (r.xr) r.xr.enabled = xr;
      this._dtSim = 0;
      this._simIniciado = true;
      const u = this.u, s = this.sim;
      u.uDisp0.value = s.displacement[0]; u.uDisp1.value = s.displacement[1]; u.uDisp2.value = s.displacement[2];
      u.uSlope0.value = s.slope[0]; u.uSlope1.value = s.slope[1]; u.uSlope2.value = s.slope[2]; u.uSlope3.value = s.slope[3];
    }
    if (camara) {
      const u = this.u;
      const alto = Math.abs(camara.position.y - this.mesh.position.y);
      u.uMalla.value.x = Math.max(1, alto / 2);
      const gruesa = this.calidad !== 'alta'
        ? 1
        : +(alto > 60 * (this.mesh.geometry === this.mallas[1] ? 0.85 : 1.15));
      this.mesh.geometry = this.mallas[gruesa];
      u.uMalla.value.y = (2 * Math.PI) / (256 >> gruesa);
    }
  }

  dispose() {
    for (const g of this.mallas) g.dispose();
    this.material.dispose();
    if (this.u.uFondo.value) this.u.uFondo.value.dispose();
    const s = this.sim;
    s.h0RT.dispose(); s.ping.dispose(); s.pong.dispose();
    for (const par of s.out) for (const rt of par) rt.dispose();
    for (const m of [s.initMat, s.evolveMat, ...(s.fftMats || [s.fftMat]), ...((s.assembleMats || []).flat())]) if (m) m.dispose();
  }
}

export default MarOceanico;
