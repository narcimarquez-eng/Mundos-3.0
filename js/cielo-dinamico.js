// Cielo dinámico físico y volumétrico en TSL (WebGPU / WebGLBackend) para Escena3D y Creador de Pueblos:
// - Dispersión atmosférica Rayleigh + Mie acoplada al bioma y al color del horizonte
// - Disco solar HDR con corona (interactúa con BloomNode y ACESFilmic)
// - 2 capas de nubes animadas en tiempo real (cúmulos con iluminación direccional + cirros altos)
// - Noche viva con estrellas centelleantes en esfera 3D, Vía Láctea sutil y luna con halo
import * as THREE from 'three/webgpu';
import {
  Fn, If, Loop, float, vec2, vec3, vec4, mat2, uniform, varying,
  positionLocal, cameraPosition, cameraViewMatrix, cameraProjectionMatrix,
  dot, cross, normalize, length, floor, fract, abs, min, max, clamp,
  mix, smoothstep, pow, exp, sin, cos
} from 'three/tsl';
import { hash21TSL, hash31TSL } from './tsl-ayuda.js';

const PALETAS_BIOMA = {
  templado: {
    cenitDia: '#1f5ea8', horizonteDia: '#a8cbe8',
    cenitOcaso: '#202b58', horizonteOcaso: '#f28c4b',
    cenitNoche: '#050a18', horizonteNoche: '#111d36',
    tinteNube: '#ffffff'
  },
  mediterraneo: {
    cenitDia: '#1658b2', horizonteDia: '#b5d6ee',
    cenitOcaso: '#262b5c', horizonteOcaso: '#f5954e',
    cenitNoche: '#050b1a', horizonteNoche: '#13223e',
    tinteNube: '#fffdf8'
  },
  desierto: {
    cenitDia: '#2965a6', horizonteDia: '#e6cfa8',
    cenitOcaso: '#36274a', horizonteOcaso: '#f58442',
    cenitNoche: '#070a16', horizonteNoche: '#1d1c2e',
    tinteNube: '#fff3df'
  },
  nevado: {
    cenitDia: '#2c629c', horizonteDia: '#cfe0ee',
    cenitOcaso: '#252e54', horizonteOcaso: '#e89b82',
    cenitNoche: '#060c1c', horizonteNoche: '#152540',
    tinteNube: '#f5f9ff'
  },
  otono: {
    cenitDia: '#2d6196', horizonteDia: '#d4c8b4',
    cenitOcaso: '#2b2448', horizonteOcaso: '#ee8145',
    cenitNoche: '#060a16', horizonteNoche: '#171f33',
    tinteNube: '#fff6eb'
  },
  volcanico: {
    cenitDia: '#393740', horizonteDia: '#8a6b5c',
    cenitOcaso: '#291a24', horizonteOcaso: '#d95830',
    cenitNoche: '#0b080d', horizonteNoche: '#281719',
    tinteNube: '#d4c1b6'
  }
};

const ruidoSky = Fn(([p]) => {
  const i = floor(p);
  const f = fract(p);
  const u = f.mul(f).mul(float(3.0).sub(f.mul(2.0)));
  const a = hash21TSL(i);
  const b = hash21TSL(i.add(vec2(1.0, 0.0)));
  const c = hash21TSL(i.add(vec2(0.0, 1.0)));
  const d = hash21TSL(i.add(vec2(1.0, 1.0)));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
});

const fbmNube = Fn(([pIn]) => {
  const v = float(0.0).toVar();
  const a = float(0.52).toVar();
  const p = pIn.toVar();
  const rot = mat2(0.80, -0.60, 0.60, 0.80);
  Loop(5, () => {
    v.addAssign(a.mul(ruidoSky(p)));
    p.assign(rot.mul(p).mul(2.04).add(vec2(17.3, 9.2)));
    a.mulAssign(0.5);
  });
  return v;
});

const fbmCirro = Fn(([pIn]) => {
  const v = float(0.0).toVar();
  const a = float(0.55).toVar();
  const p = pIn.toVar();
  const rot = mat2(0.86, -0.50, 0.50, 0.86);
  Loop(4, () => {
    v.addAssign(a.mul(ruidoSky(p)));
    p.assign(rot.mul(p).mul(2.18).add(vec2(5.1, 13.7)));
    a.mulAssign(0.48);
  });
  return v;
});

const densidadCumulo = Fn(([uv, cobertura, t]) => {
  const viento = vec2(t.mul(0.011), t.mul(0.0045));
  const q = uv.add(viento);
  const warp = vec2(
    fbmNube(q.mul(0.55).add(vec2(2.4, 1.7))),
    fbmNube(q.mul(0.55).add(vec2(7.1, 4.3)))
  );
  const base = fbmNube(q.add(warp.sub(0.5).mul(0.85)));
  const detalle = ruidoSky(q.mul(4.2).sub(viento.mul(1.6)));
  const n = base.mul(0.82).add(detalle.mul(0.18));
  const umbral = mix(0.76, 0.28, clamp(cobertura, 0.0, 1.0));
  return smoothstep(umbral, umbral.add(0.34), n);
});

const estrellasYLactea = Fn(([d, t, noche]) => {
  const res = vec3(0.0).toVar();
  If(noche.greaterThan(0.01).and(d.y.greaterThanEqual(-0.02)), () => {
    const g1 = floor(d.mul(175.0));
    const h1 = hash31TSL(g1);
    If(h1.greaterThan(0.992), () => {
      const jitter = vec3(
        hash31TSL(g1.add(1.1)),
        hash31TSL(g1.add(2.3)),
        hash31TSL(g1.add(3.7))
      ).sub(0.5).mul(0.6);
      const centro = normalize(g1.add(0.5).add(jitter));
      const dist = length(d.sub(centro)).mul(175.0);
      const punto = smoothstep(0.42, 0.0, dist);
      const parpadeo = float(0.72).add(sin(t.mul(float(1.8).add(fract(h1.mul(73.1)).mul(3.4))).add(h1.mul(120.0))).mul(0.28));
      const tempCol = mix(vec3(0.76, 0.86, 1.0), vec3(1.0, 0.90, 0.75), fract(h1.mul(41.7)));
      res.addAssign(tempCol.mul(punto).mul(parpadeo).mul(1.45));
    });

    const g2 = floor(d.mul(310.0));
    const h2 = hash31TSL(g2.add(19.3));
    If(h2.greaterThan(0.9945), () => {
      const centro = normalize(g2.add(0.5));
      const dist = length(d.sub(centro)).mul(310.0);
      const punto = smoothstep(0.45, 0.0, dist);
      const parpadeo = float(0.8).add(sin(t.mul(2.1).add(h2.mul(80.0))).mul(0.2));
      res.addAssign(vec3(0.82, 0.88, 1.0).mul(punto).mul(parpadeo).mul(0.65));
    });

    const ejeGal = normalize(vec3(0.42, 0.68, -0.60));
    const distPlano = abs(dot(d, ejeGal));
    const banda = exp(distPlano.mul(distPlano).mul(-22.0));
    const polvo = fbmCirro(d.xz.div(d.y.add(0.45)).mul(2.2).add(vec2(3.1, 1.4)));
    res.addAssign(vec3(0.10, 0.14, 0.24).mul(banda).mul(smoothstep(0.28, 0.78, polvo)).mul(0.65));
    res.mulAssign(noche.mul(smoothstep(0.0, 0.22, d.y)));
  });
  return res;
});

export class CieloDinamico {
  constructor(opts) {
    const pal = PALETAS_BIOMA.templado;
    const u = {
      uTiempo: uniform(0),
      uDia: uniform(1),
      uOcaso: uniform(0),
      uNubes: uniform(0.45),
      uNiebla: uniform(0.35),
      uBrillo: uniform((opts && opts.brillo != null) ? opts.brillo : 2.1),
      uRealismo: uniform(1),
      uDirSol: uniform(new THREE.Vector3(0.5, 0.6, 0.5).normalize()),
      uColorSol: uniform(new THREE.Color('#fff4e0')),
      uHorizonte: uniform(new THREE.Color('#bcd3e6')),
      uCenitDia: uniform(new THREE.Color(pal.cenitDia)),
      uHorizonteDia: uniform(new THREE.Color(pal.horizonteDia)),
      uCenitOcaso: uniform(new THREE.Color(pal.cenitOcaso)),
      uHorizonteOcaso: uniform(new THREE.Color(pal.horizonteOcaso)),
      uCenitNoche: uniform(new THREE.Color(pal.cenitNoche)),
      uHorizonteNoche: uniform(new THREE.Color(pal.horizonteNoche)),
      uTinteNube: uniform(new THREE.Color(pal.tinteNube))
    };
    this.uniforms = u;

    const vDir = varying(positionLocal, 'vSkyDir');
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

      const res = vec3(0.0).toVar();
      If(u.uRealismo.lessThan(0.5), () => {
        res.assign(mix(u.uHorizonte, u.uCenitDia.mul(float(0.25).add(u.uDia.mul(0.75))), smoothstep(0.0, 0.75, max(d.y, 0.0))));
      }).Else(() => {
        const noche = clamp(float(1.0).sub(u.uDia), 0.0, 1.0);
        const oro = clamp(u.uOcaso, 0.0, 1.0);
        const elev = max(d.y, 0.0);

        const cenit = mix(mix(u.uCenitNoche, u.uCenitDia, u.uDia), u.uCenitOcaso, oro.mul(0.85));
        const horiz = mix(mix(u.uHorizonteNoche, u.uHorizonteDia, u.uDia), u.uHorizonteOcaso, oro.mul(0.92));

        const curvaRayleigh = pow(max(float(1.0).sub(elev), 1e-5), 2.35);
        const cielo = mix(cenit, horiz, curvaRayleigh).toVar();

        If(oro.greaterThan(0.01), () => {
          const franja = exp(pow(max(elev.mul(5.8), 1e-5), 1.6).negate());
          const haciaSol = smoothstep(-0.3, 0.95, cosSol);
          const arrebol = mix(vec3(0.55, 0.34, 0.56), vec3(1.15, 0.46, 0.16), haciaSol);
          cielo.addAssign(arrebol.mul(franja).mul(oro).mul(0.48));
        });

        const solArriba = smoothstep(-0.08, 0.06, sol.y);
        If(solArriba.greaterThan(0.001), () => {
          const mieAmplio = pow(max(cosSol, 0.0), 6.0).mul(float(0.22).add(oro.mul(0.48)));
          const mieCorona = pow(max(cosSol, 0.0), 64.0).mul(float(0.55).add(oro.mul(0.65)));
          const disco = smoothstep(0.99905, 0.99972, cosSol);
          const colHalo = mix(vec3(1.0, 0.95, 0.85), vec3(1.0, 0.52, 0.22), oro);
          cielo.addAssign(colHalo.mul(mieAmplio.add(mieCorona)).mul(solArriba).mul(float(0.35).add(u.uDia.mul(0.65))));
          cielo.addAssign(u.uColorSol.mul(disco).mul(float(3.2).add(oro.mul(1.6))).mul(solArriba).mul(smoothstep(-0.02, 0.04, d.y)));
        });

        If(noche.greaterThan(0.01), () => {
          cielo.addAssign(estrellasYLactea(d, u.uTiempo, noche).mul(float(1.0).sub(clamp(u.uNubes.mul(0.75), 0.0, 0.75))));
          const dirLuna = normalize(vec3(sol.x.mul(-0.8).add(0.25), max(float(0.32), sol.y.mul(-0.75).add(0.38)), sol.z.mul(-0.8).sub(0.18)));
          const cosLuna = dot(d, dirLuna);
          const haloLuna = pow(max(cosLuna, 0.0), 28.0).mul(0.28).add(pow(max(cosLuna, 0.0), 6.0).mul(0.08));
          const discoLuna = smoothstep(0.99925, 0.99968, cosLuna);
          const crater = float(0.82).add(ruidoSky(d.xz.mul(95.0).add(d.y.mul(40.0))).mul(0.18));
          cielo.addAssign(vec3(0.68, 0.78, 0.96).mul(haloLuna).mul(noche).mul(smoothstep(-0.02, 0.1, d.y)));
          cielo.addAssign(vec3(1.35, 1.42, 1.55).mul(crater).mul(discoLuna).mul(noche).mul(smoothstep(0.0, 0.05, d.y)));
        });

        If(u.uNubes.greaterThan(0.01).and(d.y.greaterThan(0.005)), () => {
          const persp = float(1.0).div(d.y.add(0.16));
          const uvCielo = d.xz.mul(persp);
          const atenHoriz = smoothstep(0.015, 0.22, d.y);

          const uvCirro = uvCielo.mul(vec2(0.55, 1.05)).add(vec2(u.uTiempo.mul(0.0042), u.uTiempo.mul(-0.0018)));
          const cirro = fbmCirro(uvCirro);
          const mCirro = smoothstep(mix(0.76, 0.42, u.uNubes), 0.92, cirro).mul(atenHoriz).mul(0.42);
          const colCirro = mix(
            mix(vec3(0.14, 0.19, 0.30), vec3(0.98, 0.99, 1.0), u.uDia),
            vec3(1.15, 0.68, 0.42),
            oro.mul(float(0.55).add(max(cosSol, 0.0).mul(0.45)))
          ).mul(u.uTinteNube);
          cielo.assign(mix(cielo, colCirro, mCirro));

          const uvCum = uvCielo.mul(0.72);
          const dens = densidadCumulo(uvCum, u.uNubes, u.uTiempo);
          If(dens.greaterThan(0.005), () => {
            const pasoSol = normalize(sol.xz.add(vec2(0.0001))).mul(0.14);
            const densSol = densidadCumulo(uvCum.add(pasoSol), u.uNubes, u.uTiempo);
            const luzDir = clamp(float(1.0).sub(densSol.sub(dens).mul(1.45)), 0.18, 1.0);
            const silverLining = pow(max(cosSol, 0.0), 7.0).mul(float(1.0).sub(dens.mul(0.68))).mul(float(0.55).add(oro.mul(0.75))).mul(solArriba);

            const nubeLuz = mix(mix(vec3(0.18, 0.23, 0.34), vec3(1.02, 1.01, 0.99), u.uDia), vec3(1.22, 0.66, 0.34), oro.mul(0.92));
            const nubeSombra = mix(mix(vec3(0.06, 0.09, 0.16), vec3(0.46, 0.54, 0.66), u.uDia), vec3(0.32, 0.24, 0.36), oro.mul(0.85));

            const colCum = mix(nubeSombra, nubeLuz, smoothstep(0.15, 0.95, luzDir))
              .add(mix(vec3(1.0, 0.96, 0.86), vec3(1.25, 0.64, 0.28), oro).mul(silverLining).mul(float(0.4).add(u.uDia.mul(0.6))))
              .mul(u.uTinteNube);
            const colCumA = mix(horiz, colCum, float(0.35).add(atenHoriz.mul(0.65)));
            const alphaCum = clamp(dens.mul(atenHoriz).mul(0.94), 0.0, 0.95);
            cielo.assign(mix(cielo, colCumA, alphaCum));
          });
        });

        cielo.mulAssign(u.uBrillo);

        const niebla01 = clamp(u.uNiebla, 0.0, 1.0);
        If(niebla01.greaterThan(0.001), () => {
          const bruma = mix(0.06, 0.55, niebla01);
          const mezclaHoriz = smoothstep(-0.02, float(0.10).add(bruma.mul(0.22)), d.y);
          cielo.assign(mix(u.uHorizonte, cielo, mix(float(1.0).sub(pow(max(niebla01, 1e-5), 0.75).mul(0.85)), 1.0, mezclaHoriz)));
        });
        cielo.assign(mix(u.uHorizonte, cielo, smoothstep(-0.06, 0.01, d.y)));
        res.assign(max(cielo, vec3(0.0)));
      });
      return res;
    })();
    mat.userData.tslTipo = 'cielo-dinamico';

    this.malla = new THREE.Mesh(new THREE.SphereGeometry(1, 48, 24), mat);
    this.malla.frustumCulled = false;
    this.malla.renderOrder = -1000;
    this.malla.name = 'cielo-dinamico';
    this.bioma = 'templado';
    this.firma = 'dinamico';
  }

  ajustar(opts) {
    if (!opts) return;
    const u = this.uniforms;
    if (opts.dia != null) u.uDia.value = THREE.MathUtils.clamp(opts.dia, 0, 1);
    if (opts.ocaso != null) u.uOcaso.value = THREE.MathUtils.clamp(opts.ocaso, 0, 1);
    if (opts.nubes != null) u.uNubes.value = THREE.MathUtils.clamp(opts.nubes, 0, 1);
    if (opts.niebla != null) u.uNiebla.value = THREE.MathUtils.clamp(opts.niebla, 0, 1);
    if (opts.brillo != null) u.uBrillo.value = opts.brillo;
    if (opts.realismo != null) u.uRealismo.value = opts.realismo ? 1 : 0;
    if (opts.dirSol) u.uDirSol.value.copy(opts.dirSol).normalize();
    if (opts.colorSol) u.uColorSol.value.copy(opts.colorSol);
    if (opts.horizonte) u.uHorizonte.value.copy(opts.horizonte);
    if (opts.bioma && opts.bioma !== this.bioma) {
      this.bioma = opts.bioma;
      const pal = PALETAS_BIOMA[opts.bioma] || PALETAS_BIOMA.templado;
      u.uCenitDia.value.set(pal.cenitDia);
      u.uHorizonteDia.value.set(pal.horizonteDia);
      u.uCenitOcaso.value.set(pal.cenitOcaso);
      u.uHorizonteOcaso.value.set(pal.horizonteOcaso);
      u.uCenitNoche.value.set(pal.cenitNoche);
      u.uHorizonteNoche.value.set(pal.horizonteNoche);
      u.uTinteNube.value.set(pal.tinteNube);
    }
    this.firma = [
      'din', this.bioma,
      u.uDia.value.toFixed(2), u.uOcaso.value.toFixed(2), u.uNubes.value.toFixed(2),
      u.uDirSol.value.x.toFixed(2), u.uDirSol.value.y.toFixed(2)
    ].join(':');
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
