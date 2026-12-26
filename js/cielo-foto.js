// Cielo con fotos 360° en TSL (WebGPU / WebGLBackend): día, atardecer y noche mezcladas según la hora.
// assets/cielos/{dia,atardecer,noche}.webp
import * as THREE from 'three/webgpu';
import {
  Fn, If, float, vec2, vec3, vec4, uniform, texture, varying,
  positionLocal, cameraPosition, cameraViewMatrix, cameraProjectionMatrix,
  dot, normalize, clamp, mix, smoothstep, pow, max, fract, atan, asin
} from 'three/tsl';

const rutaMundos = r => (typeof r === 'string' && r && !/^([a-z][a-z0-9+.-]*:|\/)/i.test(r) ? (globalThis.MUNDOS_BASE || '') : '') + r;

const SOL_U = { dia: 0.13, atardecer: 0.9, noche: 0.375 };
const FOTOS = ['dia', 'atardecer', 'noche'];
const TAU = 6.2831853;
const PI = 3.14159265;

export class CieloFoto {
  constructor(ruta) {
    this.ruta = ruta || 'assets/cielos/';
    const blanco = new THREE.DataTexture(new Uint8Array([150, 180, 210, 255]), 1, 1);
    blanco.minFilter = blanco.magFilter = THREE.LinearFilter;
    blanco.generateMipmaps = false;
    blanco.needsUpdate = true;
    const tDia = texture(blanco);
    const tOro = texture(blanco);
    const tNoche = texture(blanco);
    this.uniforms = {
      tDia, tOro, tNoche,
      uPesos: uniform(new THREE.Vector3(1, 0, 0)),
      uGiro: uniform(new THREE.Vector3()),
      uHorizonte: uniform(new THREE.Color('#bcd3e6')),
      uDirSol: uniform(new THREE.Vector3(0.4, 0.6, 0.5).normalize()),
      uBrillo: uniform(1),
      uTiempo: uniform(0),
      uOcaso: uniform(0)
    };
    const u = this.uniforms;
    const muestra = (texNode, giro, d) => {
      const deriva = u.uTiempo.mul(0.00055);
      const uvCoord = vec2(
        fract(atan(d.z, d.x).div(TAU).add(0.5).add(giro).add(deriva)),
        max(asin(clamp(d.y, -1.0, 1.0)).div(PI).add(0.5), 0.505)
      );
      return texNode.sample(uvCoord).rgb;
    };

    const vDir = varying(positionLocal, 'vSkyFotoDir');
    const mat = new THREE.MeshBasicNodeMaterial({
      side: THREE.BackSide,
      depthWrite: false,
      depthTest: false,
      fog: false,
      toneMapped: false
    });
    mat.vertexNode = Fn(() => {
      const p = cameraProjectionMatrix.mul(cameraViewMatrix).mul(vec4(cameraPosition.add(positionLocal.mul(100.0)), 1.0));
      return vec4(p.xy, p.w, p.w);
    })();
    mat.colorNode = Fn(() => {
      const d = normalize(vDir);
      const cAcc = vec3(0.0).toVar();
      const wAcc = float(0.0).toVar();
      If(u.uPesos.x.greaterThan(0.001), () => { cAcc.addAssign(muestra(u.tDia, u.uGiro.x, d).mul(u.uPesos.x)); wAcc.addAssign(u.uPesos.x); });
      If(u.uPesos.y.greaterThan(0.001), () => { cAcc.addAssign(muestra(u.tOro, u.uGiro.y, d).mul(u.uPesos.y)); wAcc.addAssign(u.uPesos.y); });
      If(u.uPesos.z.greaterThan(0.001), () => { cAcc.addAssign(muestra(u.tNoche, u.uGiro.z, d).mul(u.uPesos.z)); wAcc.addAssign(u.uPesos.z); });
      const c = wAcc.greaterThan(0.0).select(cAcc.div(max(wAcc, 0.0001)), u.uHorizonte).toVar();
      c.mulAssign(u.uBrillo);
      const sol = normalize(u.uDirSol);
      const cosSol = max(dot(d, sol), 0.0);
      const arriba = smoothstep(-0.05, 0.08, sol.y).mul(smoothstep(-0.02, 0.05, d.y));
      const haloCol = mix(vec3(1.0, 0.94, 0.82), vec3(1.0, 0.56, 0.24), u.uOcaso);
      c.addAssign(haloCol.mul(pow(cosSol, 28.0).mul(0.28).add(pow(cosSol, 260.0).mul(0.65))).mul(arriba).mul(float(1.0).sub(u.uPesos.z)));
      const alto = smoothstep(-0.03, 0.16, d.y);
      c.assign(mix(u.uHorizonte, c, float(0.25).add(alto.mul(0.75))));
      c.assign(mix(u.uHorizonte, c, smoothstep(-0.08, 0.0, d.y)));
      return c;
    })();
    mat.userData.tslTipo = 'cielo-foto';

    this.malla = new THREE.Mesh(new THREE.SphereGeometry(1, 48, 24), mat);
    this.malla.frustumCulled = false;
    this.malla.renderOrder = -1000;
    this.malla.name = 'cielo-foto';
    this.cargadas = 0;
    this.firma = '';
  }

  cargar(alListo) {
    if (this._cargando) return;
    this._cargando = true;
    const cargador = new THREE.TextureLoader();
    const uni = { dia: 'tDia', atardecer: 'tOro', noche: 'tNoche' };
    FOTOS.forEach(f => cargador.load(rutaMundos(this.ruta + f + '.webp'), t => {
      t.colorSpace = THREE.SRGBColorSpace;
      t.wrapS = THREE.RepeatWrapping;
      t.wrapT = THREE.ClampToEdgeWrapping;
      t.minFilter = THREE.LinearFilter;
      t.generateMipmaps = false;
      this.uniforms[uni[f]].value = t;
      this.cargadas++;
      this.firma += f;
      if (alListo) alListo();
    }, undefined, () => console.warn('Cielo 360°: no se pudo cargar ' + f)));
  }

  ajustar(dia, ocaso, sol, horizonte) {
    const noche = 1 - dia, oro = Math.min(1, ocaso * 1.6) * dia, claro = Math.max(0, dia - oro);
    this.uniforms.uPesos.value.set(claro, oro, noche);
    this.uniforms.uBrillo.value = 0.35 + 0.65 * dia;
    this.uniforms.uOcaso.value = ocaso || 0;
    if (sol) this.uniforms.uDirSol.value.copy(sol).normalize();
    const us = Math.atan2(sol.z, sol.x) / (2 * Math.PI) + 0.5;
    this.uniforms.uGiro.value.set(SOL_U.dia - us, SOL_U.atardecer - us, SOL_U.noche - us);
    if (horizonte) this.uniforms.uHorizonte.value.copy(horizonte);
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
