import * as THREE from 'three/webgpu';
import {
  Fn, If, struct, float, int, uint, vec2, vec4, ivec2, uvec2,
  uniform, texture, mrt, screenCoordinate,
  cos, sin, sqrt, log, exp, pow, tanh, atan, abs, floor, fract,
  min, max, mix, clamp, length, bitAnd, bitXor, shiftRight
} from 'three/tsl';
import { maxAnisotropia, soportarFloatRT } from '../../../motor-webgpu.js';
import { FullscreenQuad, tslPass } from '../engine/fullscreen.js';

// Tessendorf FFT ocean (TSL / WebGPU + WebGLBackend):
// 4 cascades of 256² stacked in one 256×1024 atlas so every IFFT stage is a single draw.
// Output per cascade (RGBA16F, mipmapped, repeat):
//   displacement = (λDx, Dy, λDz, turbulence)   slope = (sx, sz, sx², sz²)

export const N = 256;
const LOG_N = 8;
export const CASCADE_LENGTHS = [600, 85, 12, 2.1];
const G = 9.81;
const SIGMA_RHO = 7.4e-5;
const LOOP = 300;
const PI = 3.14159265359;
const H_TOTAL = N * CASCADE_LENGTHS.length;

const PairVec4 = struct({ a: 'vec4', b: 'vec4' });

const cmul = (a, b) => vec2(a.x.mul(b.x).sub(a.y.mul(b.y)), a.x.mul(b.y).add(a.y.mul(b.x)));
const omega = (k) => sqrt(k.mul(G).add(k.mul(k).mul(k).mul(SIGMA_RHO)));
const pack2 = (a, b) => vec2(a.x.sub(b.y), a.y.add(b.x));

const fetchNearest = (texNode, coord, w, h) => {
  const cx = clamp(coord.x, int(0), int(w - 1));
  const cy = clamp(coord.y, int(0), int(h - 1));
  return texNode.sample(vec2(float(cx).add(0.5).div(w), float(cy).add(0.5).div(h))).level(0);
};

const pickVec4 = (v, idx) =>
  idx.equal(0).select(v.x, idx.equal(1).select(v.y, idx.equal(2).select(v.z, v.w)));

const pcg2d = Fn(([vIn]) => {
  const v = vIn.toVar();
  v.assign(v.mul(uint(1664525)).add(uint(1013904223)));
  v.x.addAssign(v.y.mul(uint(1664525)));
  v.y.addAssign(v.x.mul(uint(1664525)));
  v.assign(bitXor(v, shiftRight(v, uvec2(uint(16), uint(16)))));
  v.x.addAssign(v.y.mul(uint(1664525)));
  v.y.addAssign(v.x.mul(uint(1664525)));
  v.assign(bitXor(v, shiftRight(v, uvec2(uint(16), uint(16)))));
  return v;
});

const jonswap = Fn(([w, a, b]) => {
  const wp = b.y;
  const sigma = w.lessThanEqual(wp).select(float(0.07), float(0.09));
  const dw = w.sub(wp);
  const sw = sigma.mul(wp);
  const r = exp(dw.mul(dw).negate().div(sw.mul(sw).mul(2.0)));
  const iw = float(1.0).div(max(w, 1e-6));
  const iw5 = iw.mul(iw).mul(iw).mul(iw).mul(iw);
  const q = wp.mul(iw);
  const q4 = q.mul(q).mul(q).mul(q);
  return a.x.mul(b.x).mul(G * G).mul(iw5).mul(exp(q4.mul(-1.25))).mul(pow(max(b.z, 1e-5), r));
});

const normalisation = Fn(([s]) => {
  const s2 = s.mul(s);
  const s3 = s2.mul(s);
  const s4 = s3.mul(s);
  const low = s4.mul(-0.000564).add(s3.mul(0.00776)).sub(s2.mul(0.044)).add(s.mul(0.192)).add(0.163);
  const high = s4.mul(-4.80e-08).add(s3.mul(1.07e-05)).sub(s2.mul(9.53e-04)).add(s.mul(5.90e-02)).add(3.93e-01);
  return s.lessThan(5.0).select(low, high);
});

const directional = Fn(([theta, w, a, b]) => {
  const x = w.div(max(b.y, 1e-6));
  const sBase = x.greaterThan(1.0).select(pow(max(x, 1e-5), -2.5).mul(9.77), pow(max(x, 1e-5), 5.0).mul(6.97));
  const s = sBase.add(tanh(min(x, 20.0)).mul(16.0).mul(a.w).mul(a.w));
  const t = theta.sub(a.y);
  const cHalf = max(abs(cos(t.mul(0.5))), 1e-6);
  const cosine2s = normalisation(s).mul(pow(cHalf, s.mul(2.0)));
  const cT = cos(t);
  return mix(cT.mul(cT).mul(2.0 / PI), cosine2s, a.z);
});

function jonswapParams(windSpeed, fetchKm) {
  const fetch = fetchKm * 1000;
  return {
    alpha: 0.076 * Math.pow((G * fetch) / (windSpeed * windSpeed), -0.22),
    peakOmega: 22 * Math.pow((windSpeed * fetch) / (G * G), -0.33),
  };
}

export const defaultOceanParams = () => ({
  windSpeed: 9,
  windDirection: 20,
  fetchKm: 120,
  spreadBlend: 0.85,
  windSwell: 0.25,
  gamma: 3.3,
  shortWavesFade: 0.04,
  capillaryFade: 0.08,
  waveScale: 1,
  swellScale: 0.7,
  swellWindSpeed: 7,
  swellDirection: -15,
  swellFetchKm: 900,
  swellSwell: 1,
  choppiness: 0.85,
  foamRecovery: 0.7,
  timeScale: 1,
});

export class OceanSim {
  constructor(renderer, params = defaultOceanParams()) {
    this.renderer = renderer;
    this.params = params;
    this.time = 0;
    this.dirty = true;
    this.parity = 0;

    const floatOk = soportarFloatRT(renderer);
    const fft = {
      type: floatOk ? THREE.FloatType : THREE.HalfFloatType,
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
      depthBuffer: false,
      generateMipmaps: false,
    };
    this.h0RT = new THREE.RenderTarget(N, H_TOTAL, fft);

    const half = { ...fft, type: THREE.HalfFloatType, count: 2 };
    this.ping = new THREE.RenderTarget(N, H_TOTAL, half);
    this.pong = new THREE.RenderTarget(N, H_TOTAL, half);
    this.ping.textures[0].name = 'out0';
    this.ping.textures[1].name = 'out1';
    this.pong.textures[0].name = 'out0';
    this.pong.textures[1].name = 'out1';

    const outOpts = {
      type: THREE.HalfFloatType,
      minFilter: THREE.LinearMipmapLinearFilter,
      magFilter: THREE.LinearFilter,
      wrapS: THREE.RepeatWrapping,
      wrapT: THREE.RepeatWrapping,
      generateMipmaps: true,
      anisotropy: maxAnisotropia(renderer, 4),
      depthBuffer: false,
      count: 2,
    };
    this.out = CASCADE_LENGTHS.map(() => {
      const a = new THREE.RenderTarget(N, N, outOpts);
      const b = new THREE.RenderTarget(N, N, outOpts);
      a.textures[0].name = 'outDisp';
      a.textures[1].name = 'outSlope';
      b.textures[0].name = 'outDisp';
      b.textures[1].name = 'outSlope';
      return [a, b];
    });

    // Clear initial targets cleanly on both WebGPU and WebGLBackend
    const prevClear = renderer.getClearColor ? renderer.getClearColor(new THREE.Color()) : new THREE.Color(0x000000);
    const prevAlpha = renderer.getClearAlpha ? renderer.getClearAlpha() : 1;
    if (renderer.setClearColor) renderer.setClearColor(0x000000, 1);
    for (const pair of this.out) {
      for (const rt of pair) {
        renderer.setRenderTarget(rt);
        renderer.clear(true, false, false);
      }
    }
    if (renderer.setClearColor) renderer.setClearColor(prevClear, prevAlpha);
    renderer.setRenderTarget(null);

    const lengths = new THREE.Vector4(...CASCADE_LENGTHS);
    const cutVec = new THREE.Vector4(...CASCADE_LENGTHS.slice(1).map((L) => (2 * Math.PI / L) * 6), 0);

    // --- Pass 1: Spectrum Initialization (h0RT) ---
    this.uSpecA0 = uniform(new THREE.Vector4());
    this.uSpecA1 = uniform(new THREE.Vector4());
    this.uSpecB0 = uniform(new THREE.Vector4());
    this.uSpecB1 = uniform(new THREE.Vector4());
    this.uLength = uniform(lengths);
    this.uCut = uniform(cutVec);
    this.uCapFade = uniform(0);
    this.uSeed = uniform(1337, 'uint');

    const h0At = Fn(([id, c]) => {
      const res = vec2(0.0).toVar();
      const L = pickVec4(this.uLength, c);
      const dk = float(2.0 * PI).div(L);
      const k = vec2(float(id.x.sub(N / 2)), float(id.y.sub(N / 2))).mul(dk);
      const kl = length(k);
      const lo = c.equal(0).select(float(1e-4), pickVec4(this.uCut, c.sub(1)));
      const hi = c.equal(3).select(float(1e4), pickVec4(this.uCut, c));
      If(kl.greaterThanEqual(lo).and(kl.lessThanEqual(hi)), () => {
        const w = omega(kl);
        const dwdk = float(G).add(kl.mul(kl).mul(3.0 * SIGMA_RHO)).div(w.mul(2.0));
        const theta = atan(k.y, k.x);
        const S = float(0.0).toVar();
        const addSpec = (sA, sB) => {
          If(sA.x.greaterThan(0.0), () => {
            const fade = c.equal(3).select(this.uCapFade, sB.w);
            S.addAssign(
              jonswap(w, sA, sB)
                .mul(directional(theta, w, sA, sB))
                .mul(exp(fade.mul(fade).mul(kl).mul(kl).negate()))
            );
          });
        };
        addSpec(this.uSpecA0, this.uSpecB0);
        addSpec(this.uSpecA1, this.uSpecB1);
        const cu = uint(c);
        const seedVec = uvec2(uint(id.x), uint(id.y))
          .add(uvec2(cu.mul(uint(7919)), cu.mul(uint(104729))))
          .add(uvec2(this.uSeed, this.uSeed));
        const h = pcg2d(seedVec);
        const u1 = max(float(h.x).add(1.0).div(4294967296.0), 1e-7);
        const u2 = float(h.y).add(1.0).div(4294967296.0);
        const r = sqrt(log(u1).mul(-2.0));
        const g = vec2(cos(u2.mul(2.0 * PI)), sin(u2.mul(2.0 * PI))).mul(r);
        res.assign(g.mul(sqrt(S.mul(2.0).mul(dwdk).div(max(kl, 1e-6)).mul(dk).mul(dk))));
      });
      return res;
    });

    const initFrag = Fn(() => {
      const p = ivec2(
        clamp(floor(screenCoordinate.x).toInt(), int(0), int(N - 1)),
        clamp(floor(screenCoordinate.y).toInt(), int(0), int(H_TOTAL - 1))
      );
      const c = p.y.div(int(N));
      const id = ivec2(p.x, p.y.sub(c.mul(int(N))));
      const negId = ivec2(bitAnd(int(N).sub(id.x), int(N - 1)), bitAnd(int(N).sub(id.y), int(N - 1)));
      const a = h0At(id, c);
      const b = h0At(negId, c);
      return vec4(a, b.x, b.y.negate());
    })();
    this.initMat = tslPass(initFrag);

    // --- Pass 2: Time Evolution (ping MRT: out0, out1) ---
    this.uH0 = texture(this.h0RT.texture);
    this.uTime = uniform(0);

    const evolvePair = Fn(() => {
      const p = ivec2(
        clamp(floor(screenCoordinate.x).toInt(), int(0), int(N - 1)),
        clamp(floor(screenCoordinate.y).toInt(), int(0), int(H_TOTAL - 1))
      );
      const c = p.y.div(int(N));
      const L = pickVec4(this.uLength, c);
      const k = vec2(float(p.x.sub(N / 2)), float(p.y.sub(c.mul(int(N))).sub(N / 2))).mul(float(2.0 * PI).div(L));
      const kl = length(k);
      const ik = kl.greaterThan(1e-6).select(float(1.0).div(max(kl, 1e-6)), float(0.0));
      const W0 = 2.0 * PI / LOOP;
      const ph = fract(floor(omega(kl).div(W0)).mul(this.uTime.div(LOOP))).mul(2.0 * PI);
      const e = vec2(cos(ph), sin(ph));
      const h0 = fetchNearest(this.uH0, p, N, H_TOTAL);
      const h = cmul(h0.xy, e).add(cmul(h0.zw, vec2(e.x, e.y.negate())));
      const ih = vec2(h.y.negate(), h.x);

      const dx = ih.mul(k.x.mul(ik));
      const dz = ih.mul(k.y.mul(ik));
      const dxdx = h.negate().mul(k.x.mul(k.x).mul(ik));
      const dzdz = h.negate().mul(k.y.mul(k.y).mul(ik));
      const dxdz = h.negate().mul(k.x.mul(k.y).mul(ik));
      const dydx = ih.mul(k.x);
      const dydz = ih.mul(k.y);

      return PairVec4(
        vec4(pack2(dx, dz), pack2(h, dxdz)),
        vec4(pack2(dydx, dydz), pack2(dxdx, dzdz))
      );
    })();
    this.evolveMat = tslPass(mrt({
      out0: evolvePair.get('a'),
      out1: evolvePair.get('b'),
    }));

    // --- Pass 3: Stockham radix-2 IFFT (ping <-> pong MRT: out0, out1) ---
    // In WebGPU, mutating uniforms on one shared material inside a loop overwrites
    // the uniform buffer for every pass queued in the same frame. Bake one material
    // per stage (fixed dir, sub, and source ping/pong textures).
    const makeFftMat = (dir, sub, srcRt) => {
      const uIn0 = texture(srcRt.textures[0]);
      const uIn1 = texture(srcRt.textures[1]);
      const fftPair = Fn(() => {
        const p = ivec2(
          clamp(floor(screenCoordinate.x).toInt(), int(0), int(N - 1)),
          clamp(floor(screenCoordinate.y).toInt(), int(0), int(H_TOTAL - 1))
        );
        const isVert = dir === 1;
        const idx = isVert ? bitAnd(p.y, int(N - 1)) : p.x;
        const hs = sub >> 1;
        const e = idx.div(int(sub)).mul(int(hs)).add(bitAnd(idx, int(hs - 1)));
        const pe = isVert ? ivec2(p.x, p.y.sub(idx).add(e)) : ivec2(e, p.y);
        const po = isVert ? ivec2(p.x, p.y.sub(idx).add(e).add(int(N / 2))) : ivec2(e.add(int(N / 2)), p.y);
        const a = float(bitAnd(idx, int(sub - 1))).mul((2.0 * PI) / sub);
        const tw = vec2(cos(a), sin(a));
        const e0 = fetchNearest(uIn0, pe, N, H_TOTAL);
        const o0 = fetchNearest(uIn0, po, N, H_TOTAL);
        const e1 = fetchNearest(uIn1, pe, N, H_TOTAL);
        const o1 = fetchNearest(uIn1, po, N, H_TOTAL);
        return PairVec4(
          vec4(e0.xy.add(cmul(tw, o0.xy)), e0.zw.add(cmul(tw, o0.zw))),
          vec4(e1.xy.add(cmul(tw, o1.xy)), e1.zw.add(cmul(tw, o1.zw)))
        );
      })();
      return tslPass(mrt({
        out0: fftPair.get('a'),
        out1: fftPair.get('b'),
      }));
    };
    this.fftMats = [];
    for (let dir = 0; dir < 2; dir++) {
      for (let s = 1; s <= LOG_N; s++) {
        const step = dir * LOG_N + (s - 1);
        const srcRt = (step & 1) === 0 ? this.ping : this.pong;
        this.fftMats.push(makeFftMat(dir, 1 << s, srcRt));
      }
    }
    this.fftMat = this.fftMats[0];

    // --- Pass 4: Assemble Displacement & Slope per cascade (MRT: outDisp, outSlope) ---
    // Since LOG_N * 2 is even, the final IFFT output always lands back in this.ping.
    const uAsmIn0 = texture(this.ping.textures[0]);
    const uAsmIn1 = texture(this.ping.textures[1]);
    this.uLambda = uniform(1.0);
    this.uDt = uniform(0.0);
    this.uFoamRecovery = uniform(0.45);

    const makeAsmMat = (c, prevParity) => {
      const uPrev = texture(this.out[c][prevParity].textures[0]);
      const asmPair = Fn(() => {
        const id = ivec2(
          clamp(floor(screenCoordinate.x).toInt(), int(0), int(N - 1)),
          clamp(floor(screenCoordinate.y).toInt(), int(0), int(N - 1))
        );
        const p = ivec2(id.x, id.y.add(int(c * N)));
        const s = bitAnd(id.x.add(id.y), int(1)).equal(int(0)).select(float(1.0), float(-1.0));
        const a = fetchNearest(uAsmIn0, p, N, H_TOTAL).mul(s);
        const b = fetchNearest(uAsmIn1, p, N, H_TOTAL).mul(s);
        const dxx = this.uLambda.mul(b.z);
        const dzz = this.uLambda.mul(b.w);
        const dxz = this.uLambda.mul(a.w);
        const jac = float(1.0).add(dxx).mul(float(1.0).add(dzz)).sub(dxz.mul(dxz));
        const slope = b.xy.div(max(vec2(float(1.0).add(dxx), float(1.0).add(dzz)), vec2(0.2)));
        const prev = fetchNearest(uPrev, id, N, N).w;
        const turb = min(jac, prev.add(this.uDt.mul(this.uFoamRecovery).div(max(jac, 0.5))));
        return PairVec4(
          vec4(this.uLambda.mul(a.x), a.z, this.uLambda.mul(a.y), turb),
          vec4(slope, slope.mul(slope))
        );
      })();
      return tslPass(mrt({
        outDisp: asmPair.get('a'),
        outSlope: asmPair.get('b'),
      }));
    };
    this.assembleMats = [
      this.out.map((_, c) => makeAsmMat(c, 0)),
      this.out.map((_, c) => makeAsmMat(c, 1)),
    ];
    this.assembleMat = this.assembleMats[0][0];

    this.quad = new FullscreenQuad(this.initMat);

    this.lengths = CASCADE_LENGTHS;
    this.displacement = this.out.map((p) => p[0].textures[0]);
    this.slope = this.out.map((p) => p[0].textures[1]);
  }

  updateSpectrum() {
    const p = this.params;
    const wind = jonswapParams(p.windSpeed, p.fetchKm);
    const swell = jonswapParams(p.swellWindSpeed, p.swellFetchKm);
    const rad = THREE.MathUtils.degToRad;
    this.uSpecA0.value.set(p.waveScale, rad(p.windDirection), p.spreadBlend, p.windSwell);
    this.uSpecB0.value.set(wind.alpha, wind.peakOmega, p.gamma, p.shortWavesFade);
    this.uSpecA1.value.set(p.swellScale * p.waveScale, rad(p.swellDirection), 1, p.swellSwell);
    this.uSpecB1.value.set(swell.alpha, swell.peakOmega, p.gamma, p.shortWavesFade);
    this.uCapFade.value = p.capillaryFade;
    this.quad.material = this.initMat;
    this.quad.render(this.renderer, this.h0RT);
    this.dirty = false;
  }

  update(dt, timer) {
    const p = this.params;
    timer?.begin('sim.evolve');
    if (this.dirty) this.updateSpectrum();
    dt *= p.timeScale;
    this.time = (this.time + dt) % LOOP;
    const r = this.renderer, q = this.quad;

    this.uTime.value = this.time;
    q.material = this.evolveMat;
    q.render(r, this.ping);

    timer?.begin('sim.fft');
    for (let step = 0; step < this.fftMats.length; step++) {
      q.material = this.fftMats[step];
      q.render(r, (step & 1) === 0 ? this.pong : this.ping);
    }

    timer?.begin('sim.assemble');
    this.uLambda.value = p.choppiness;
    this.uDt.value = dt;
    this.uFoamRecovery.value = p.foamRecovery;
    const next = this.parity ^ 1;
    const asmSet = this.assembleMats[this.parity];
    for (let c = 0; c < this.out.length; c++) {
      q.material = asmSet[c];
      q.render(r, this.out[c][next]);
      this.displacement[c] = this.out[c][next].textures[0];
      this.slope[c] = this.out[c][next].textures[1];
    }
    this.parity = next;
  }
}
