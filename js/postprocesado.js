// Pipeline de postprocesado WebGPU/TSL (RenderPipeline + SSAONode + BloomNode + Color Grading / Vignette + FSR1Node)
// + comparador interactivo en pantalla dividida (Sin Realismo vs Fotorrealista) en tiempo real.
// Reutilizable por el Editor, el Visor, el Creador de Pueblos y cualquier juego basado en Escena3D.
import * as THREE from 'three/webgpu';
import {
  pass, mrt, normalView, packNormalToRGB, unpackRGBToNormal, sample,
  screenUV, texture, uniform, renderOutput, builtinAOContext, rtt,
  Fn, vec2, vec3, vec4, dot, mix, smoothstep, clamp, float, max
} from 'three/tsl';
import { bloom } from 'three/addons/tsl/display/BloomNode.js';
import { ssao } from 'three/addons/tsl/display/SSAONode.js';
import { fsr1 } from 'three/addons/tsl/display/FSR1Node.js';
import { detectarSoftwareRender } from './motor-webgpu.js';

export { detectarSoftwareRender };
// Alias retrocompatible
export function detectarSoftwareWebGL(rendererOrGl) {
  if (rendererOrGl && (rendererOrGl.isWebGPURenderer || rendererOrGl.backend)) {
    return detectarSoftwareRender(rendererOrGl);
  }
  try {
    const ext = rendererOrGl && typeof rendererOrGl.getExtension === 'function' ? rendererOrGl.getExtension('WEBGL_debug_renderer_info') : null;
    const gpu = rendererOrGl && typeof rendererOrGl.getParameter === 'function'
      ? String(rendererOrGl.getParameter(ext ? ext.UNMASKED_RENDERER_WEBGL : rendererOrGl.RENDERER) || '')
      : '';
    return /SwiftShader|llvmpipe|softpipe|Software|Basic Render/i.test(gpu);
  } catch (e) {
    return false;
  }
}

// Gradación cinematográfica + Vignette sutil en TSL (se aplica tras renderOutput en espacio sRGB)
const gradacionVignetteTSL = Fn(([colIn, uvCoord, uContraste, uSaturacion, uCalidez, uVignette]) => {
  const col = colIn.rgb.sub(0.5).mul(uContraste).add(0.5).toVar();
  const luma = dot(col, vec3(0.2126, 0.7152, 0.0722));
  col.assign(mix(vec3(luma), col, uSaturacion));
  const tinteSombras = vec3(0.97, 0.99, 1.03);
  const tinteLuces = vec3(
    float(1.0).add(uCalidez.mul(1.4)),
    float(1.0).add(uCalidez.mul(0.4)),
    float(1.0).sub(uCalidez.mul(1.1))
  );
  col.mulAssign(mix(tinteSombras, tinteLuces, smoothstep(0.18, 0.82, luma)));
  const p = uvCoord.sub(0.5);
  const vig = float(1.0).sub(dot(p, p).mul(1.65).mul(uVignette));
  col.mulAssign(clamp(vig, 0.65, 1.0));
  return vec4(clamp(col, 0.0, 1.0), colIn.a);
});

export class PipelinePostprocesado {
  constructor(renderer, scene, camara, opts) {
    this.renderer = renderer;
    this.scene = scene;
    this.camara = camara;
    this.o = Object.assign({
      activo: true,
      bloom: true,
      ssao: false,
      vignette: true,
      fsr: false,
      escalaEscena: 1.0,
      nitidezFsr: 0.24
    }, opts || {});

    const qs = (typeof globalThis.location !== 'undefined' && globalThis.location && globalThis.location.search)
      ? new URLSearchParams(globalThis.location.search)
      : null;
    this.softwareGl = (qs && qs.get('post') === '1') ? false : detectarSoftwareRender(this.renderer);
    const fsrQs = qs ? qs.get('fsr') : null;
    this._forzarSinFsr = fsrQs === '0';
    if (fsrQs === '1') {
      this.o.fsr = true;
      if (!(Number(this.o.escalaEscena) < 0.99)) this.o.escalaEscena = 0.78;
    }
    this.pipeline = null;
    this.composer = null; // mantenido en null para compatibilidad
    this.scenePass = null;
    this.prePass = null;
    this.ssaoPass = null;
    this.bloomPass = null;
    this.ldrRtt = null;
    this.fsrPass = null;
    this._aguaGrafo = null;
    this._waterRT = null;
    this._modoAgua = false;
    this._configClave = '';
    this._ancho = 0;
    this._alto = 0;
    this._pr = 0;
    this._tmpSize = new THREE.Vector2();
    this._falloComposer = false;
    this._enPipeline = false;
    this._framesPipeline = 0;
    this._onErrorGPU = null;
    this.factorResolucion = 1;
    this.dibujarEscena = null; // (camara, destino) => true si ya ha dibujado la escena (agua realista)

    this._uBloomFuerza = uniform(0.16);
    this._uBloomUmbral = uniform(0.93);
    this._uVignette = uniform(0.22);
    this._uContraste = uniform(1.04);
    this._uSaturacion = uniform(1.06);
    this._uCalidez = uniform(0.02);
    this._uFsrNitidez = uniform(this.o.nitidezFsr != null ? this.o.nitidezFsr : 0.24);

    // Compatibilidad si código externo lee gradePass.uniforms
    this.gradePass = {
      enabled: !!this.o.vignette,
      uniforms: {
        uVignette: this._uVignette,
        uContraste: this._uContraste,
        uSaturacion: this._uSaturacion,
        uCalidez: this._uCalidez
      }
    };

    if (this.renderer) {
      this._onErrorGPU = (info) => {
        if (!this._falloComposer && (this._enPipeline || this._framesPipeline < 5)) {
          console.warn('Error GPU durante RenderPipeline WebGPU, volviendo a render directo:', info);
          this._falloComposer = true;
        }
      };
      if (this.renderer.__webgpuErrorListeners instanceof Set) {
        this.renderer.__webgpuErrorListeners.add(this._onErrorGPU);
      } else if (typeof this.renderer.__alErrorGPU === 'function') {
        this.renderer.__alErrorGPU(this._onErrorGPU);
      }
    }

    if (!this.softwareGl && this.renderer && this.renderer.isWebGPURenderer) {
      this._inicializar();
    }
  }

  _usaFsrEfectivo() {
    if (!this.o.fsr || this._forzarSinFsr) return false;
    const esc = Number(this.o.escalaEscena);
    if (!Number.isFinite(esc) || esc >= 0.99) return false;
    const pr = this._pr || (this.renderer && typeof this.renderer.getPixelRatio === 'function' ? this.renderer.getPixelRatio() : 1) || 1;
    return Math.floor(this._ancho * pr * esc) >= 4 && Math.floor(this._alto * pr * esc) >= 4;
  }

  _claveOpciones() {
    const usarFsr = this._usaFsrEfectivo();
    const escPct = usarFsr ? Math.round(THREE.MathUtils.clamp(this.o.escalaEscena, 0.5, 1.0) * 100) : 100;
    return `${this.o.ssao ? 1 : 0}|${this.o.bloom ? 1 : 0}|${this.o.vignette ? 1 : 0}|${escPct}`;
  }

  _claveGrafo(conAgua) {
    return `${conAgua ? 1 : 0}|${this._claveOpciones()}`;
  }

  _inicializar() {
    try {
      const size = new THREE.Vector2();
      this.renderer.getSize(size);
      const w = Math.max(2, Math.floor(size.x));
      const h = Math.max(2, Math.floor(size.y));

      this.pipeline = new THREE.RenderPipeline(this.renderer);
      this.pipeline.outputColorTransform = false;
      this._ancho = w;
      this._alto = h;
      this._pr = this.renderer.getPixelRatio();
      this._reconstruirGrafo(false);
    } catch (err) {
      console.warn('RenderPipeline WebGPU/TSL no disponible, se usa render directo:', err);
      this._falloComposer = true;
      this.pipeline = null;
    }
  }

  _asegurarWaterRT() {
    const size = new THREE.Vector2();
    this.renderer.getSize(size);
    const pr = this.renderer.getPixelRatio();
    const usarFsr = this._usaFsrEfectivo();
    const escala = usarFsr ? THREE.MathUtils.clamp(this.o.escalaEscena, 0.5, 1.0) : 1.0;
    const dw = Math.max(2, Math.floor(size.x * pr));
    const dh = Math.max(2, Math.floor(size.y * pr));
    const rw = Math.max(2, Math.floor(dw * escala));
    const rh = Math.max(2, Math.floor(dh * escala));
    if (!this._waterRT) {
      this._waterRT = new THREE.RenderTarget(rw, rh, { type: THREE.HalfFloatType });
      this._waterRT.texture.name = 'Mundos3.WaterSceneHDR';
    } else if (this._waterRT.width !== rw || this._waterRT.height !== rh) {
      this._waterRT.setSize(rw, rh);
    }
    return this._waterRT;
  }

  _limpiarPasesAgua() {
    const g = this._aguaGrafo;
    if (!g) return;
    if (g.fsrPass && g.fsrPass.dispose) {
      try { g.fsrPass.dispose(); } catch (e) { /* nada */ }
    }
    if (g.ldrRtt && g.ldrRtt.dispose) {
      try { g.ldrRtt.dispose(); } catch (e) { /* nada */ }
    }
    if (g.bloomPass && g.bloomPass.dispose) {
      try { g.bloomPass.dispose(); } catch (e) { /* nada */ }
    }
    if (g.pipeline && g.pipeline.dispose) {
      try { g.pipeline.dispose(); } catch (e) { /* nada */ }
    }
    this._aguaGrafo = null;
  }

  _limpiarPases() {
    this._limpiarPasesAgua();
    if (this.fsrPass && this.fsrPass.dispose) {
      try { this.fsrPass.dispose(); } catch (e) { /* nada */ }
    }
    if (this.ldrRtt && this.ldrRtt.dispose) {
      try { this.ldrRtt.dispose(); } catch (e) { /* nada */ }
    }
    if (this.ssaoPass && this.ssaoPass.dispose) {
      try { this.ssaoPass.dispose(); } catch (e) { /* nada */ }
    }
    if (this.bloomPass && this.bloomPass.dispose) {
      try { this.bloomPass.dispose(); } catch (e) { /* nada */ }
    }
    if (this.prePass && this.prePass.dispose) {
      try { this.prePass.dispose(); } catch (e) { /* nada */ }
    }
    if (this.scenePass && this.scenePass.dispose) {
      try { this.scenePass.dispose(); } catch (e) { /* nada */ }
    }
    this.scenePass = null;
    this.prePass = null;
    this.ssaoPass = null;
    this.bloomPass = null;
    this.ldrRtt = null;
    this.fsrPass = null;
  }

  _asegurarGrafoAgua() {
    const clave = this._claveOpciones();
    const rt = this._asegurarWaterRT();
    if (this._aguaGrafo && this._aguaGrafo.clave === clave) return this._aguaGrafo;
    this._limpiarPasesAgua();

    const usarFsr = this._usaFsrEfectivo();
    const escala = usarFsr ? THREE.MathUtils.clamp(this.o.escalaEscena, 0.5, 1.0) : 1.0;

    const pipeline = new THREE.RenderPipeline(this.renderer);
    pipeline.outputColorTransform = false;

    let hdrNode = texture(rt.texture, screenUV);
    let bloomPass = null;
    if (this.o.bloom) {
      const bloomInput = vec4(clamp(max(hdrNode.rgb, vec3(0.0)), vec3(0.0), vec3(32.0)), float(1.0));
      bloomPass = bloom(bloomInput, this._uBloomFuerza, 0.40, this._uBloomUmbral);
      if (typeof bloomPass.setResolutionScale === 'function') {
        bloomPass.setResolutionScale(Math.max(0.35, escala * 0.5));
      }
      hdrNode = vec4(hdrNode.rgb.add(bloomPass.rgb), hdrNode.a);
    }

    let finalNode = renderOutput(hdrNode);
    if (this.o.vignette) {
      finalNode = gradacionVignetteTSL(
        finalNode, screenUV,
        this._uContraste, this._uSaturacion, this._uCalidez, this._uVignette
      );
    }

    let ldrRtt = null;
    let fsrPass = null;
    if (usarFsr) {
      ldrRtt = rtt(finalNode, null, null, {
        type: THREE.UnsignedByteType,
        depthBuffer: false,
        resolutionScale: escala
      });
      fsrPass = fsr1(ldrRtt, this._uFsrNitidez, false);
      if (fsrPass._easuRT && fsrPass._easuRT.texture) fsrPass._easuRT.texture.type = THREE.UnsignedByteType;
      if (fsrPass._rcasRT && fsrPass._rcasRT.texture) fsrPass._rcasRT.texture.type = THREE.UnsignedByteType;
      finalNode = fsrPass;
    }

    pipeline.outputNode = finalNode;
    pipeline.needsUpdate = true;
    this._aguaGrafo = { pipeline, bloomPass, ldrRtt, fsrPass, clave };
    return this._aguaGrafo;
  }

  _reconstruirGrafo(conAgua) {
    if (!this.pipeline) return;
    if (conAgua) {
      this._modoAgua = true;
      this._asegurarGrafoAgua();
      return;
    }
    const clave = this._claveOpciones();
    if (clave === this._configClave) return;
    this._configClave = clave;

    this._limpiarPases();

    const usarFsr = this._usaFsrEfectivo();
    const escala = usarFsr ? THREE.MathUtils.clamp(this.o.escalaEscena, 0.5, 1.0) : 1.0;

    this.scenePass = pass(this.scene, this.camara);
    if (usarFsr && typeof this.scenePass.setResolutionScale === 'function') {
      this.scenePass.setResolutionScale(escala);
    }
    if (this.o.ssao) {
      const escalaSsao = Math.max(0.35, Math.min(1.0, escala * 0.5));
      this.prePass = pass(this.scene, this.camara);
      this.prePass.transparent = false;
      if (typeof this.prePass.setResolutionScale === 'function') this.prePass.setResolutionScale(escalaSsao);
      this.prePass.setMRT(mrt({ output: packNormalToRGB(normalView) }));
      const normTex = this.prePass.getTexture('output');
      if (normTex) normTex.type = THREE.UnsignedByteType;
      const preNormal = sample((uvNode) => unpackRGBToNormal(this.prePass.getTextureNode('output').sample(uvNode)));
      const preDepth = this.prePass.getTextureNode('depth');
      this.ssaoPass = ssao(preDepth, preNormal, this.camara);
      this.ssaoPass.radius.value = 0.45;
      this.ssaoPass.intensity.value = 1.25;
      this.ssaoPass.bias.value = 0.025;
      this.ssaoPass.samples.value = 12;
      this.ssaoPass.resolutionScale = escalaSsao;
      this.scenePass.contextNode = builtinAOContext(this.ssaoPass.getTextureNode().sample(screenUV).r);
    }
    let hdrNode = this.scenePass.getTextureNode('output');

    if (this.o.bloom) {
      const bloomInput = vec4(clamp(max(hdrNode.rgb, vec3(0.0)), vec3(0.0), vec3(32.0)), float(1.0));
      this.bloomPass = bloom(bloomInput, this._uBloomFuerza, 0.40, this._uBloomUmbral);
      if (typeof this.bloomPass.setResolutionScale === 'function') {
        this.bloomPass.setResolutionScale(Math.max(0.35, escala * 0.5));
      }
      hdrNode = vec4(hdrNode.rgb.add(this.bloomPass.rgb), hdrNode.a);
    }

    let finalNode = renderOutput(hdrNode);
    if (this.o.vignette) {
      finalNode = gradacionVignetteTSL(
        finalNode, screenUV,
        this._uContraste, this._uSaturacion, this._uCalidez, this._uVignette
      );
    }

    if (usarFsr) {
      this.ldrRtt = rtt(finalNode, null, null, {
        type: THREE.UnsignedByteType,
        depthBuffer: false,
        resolutionScale: escala
      });
      this.fsrPass = fsr1(this.ldrRtt, this._uFsrNitidez, false);
      if (this.fsrPass._easuRT && this.fsrPass._easuRT.texture) this.fsrPass._easuRT.texture.type = THREE.UnsignedByteType;
      if (this.fsrPass._rcasRT && this.fsrPass._rcasRT.texture) this.fsrPass._rcasRT.texture.type = THREE.UnsignedByteType;
      finalNode = this.fsrPass;
    }

    this.pipeline.outputNode = finalNode;
    this.pipeline.needsUpdate = true;
    this.gradePass.enabled = this.o.activo && this.o.vignette;
  }

  configurar(params) {
    if (!params) return;
    if (params.activo !== undefined) this.o.activo = !!params.activo;
    if (params.bloom !== undefined) this.o.bloom = !!params.bloom;
    if (params.ssao !== undefined) this.o.ssao = !!params.ssao;
    if (params.vignette !== undefined) this.o.vignette = !!params.vignette;
    if (params.fsr !== undefined) this.o.fsr = !!params.fsr;
    if (params.escalaEscena != null) this.o.escalaEscena = Number(params.escalaEscena);
    if (params.nitidezFsr != null) {
      this.o.nitidezFsr = Number(params.nitidezFsr);
      this._uFsrNitidez.value = this.o.nitidezFsr;
    }

    if (params.bloomFuerza != null) this._uBloomFuerza.value = params.bloomFuerza;
    if (params.bloomUmbral != null) this._uBloomUmbral.value = params.bloomUmbral;
    if (params.calidez != null) this._uCalidez.value = params.calidez;
    if (params.vignetteFuerza != null) this._uVignette.value = params.vignetteFuerza;
    this.gradePass.enabled = this.o.activo && this.o.vignette;

    if (this.pipeline) {
      if (this._waterRT) this._asegurarWaterRT();
      if (this._claveOpciones() !== this._configClave) {
        this._reconstruirGrafo(false);
        if (this._modoAgua) this._asegurarGrafoAgua();
      }
    }
  }

  actualizarAtmosfera(dia, ocaso, calidezTarde, mediodia) {
    const d = dia == null ? 1 : dia;
    const oc = ocaso == null ? 0 : ocaso;
    const ct = calidezTarde == null ? oc : calidezTarde;
    const md = mediodia == null ? 0 : mediodia;
    this._uBloomFuerza.value = Math.max(0.09, 0.14 + 0.06 * oc + 0.08 * (1 - d) - 0.03 * md);
    this._uBloomUmbral.value = THREE.MathUtils.clamp(0.94 + 0.02 * md - 0.025 * oc - 0.035 * (1 - d), 0.90, 0.96);
    this._uContraste.value = 1.04 + 0.09 * md + 0.025 * oc;
    this._uSaturacion.value = 1.06 + 0.04 * md;
    this._uCalidez.value = 0.018 + 0.048 * Math.max(oc, ct * 0.65) - 0.012 * md - 0.03 * (1 - d);
    this._uVignette.value = 0.18 + 0.10 * (1 - d) + 0.04 * oc;
  }

  sincronizarTamano(camara) {
    if (camara && camara !== this.camara) {
      this.camara = camara;
      if (this.scenePass) this.scenePass.camera = camara;
      if (this.prePass) this.prePass.camera = camara;
      if (this.ssaoPass) this.ssaoPass.camera = camara;
    }
    if (!this.pipeline) return;
    const size = this._tmpSize;
    this.renderer.getSize(size);
    const w = Math.max(2, Math.floor(size.x));
    const h = Math.max(2, Math.floor(size.y));
    const pr = this.renderer.getPixelRatio();
    if (w !== this._ancho || h !== this._alto || pr !== this._pr) {
      this._ancho = w;
      this._alto = h;
      this._pr = pr;
      if (this._waterRT) this._asegurarWaterRT();
    }
    if (this._claveOpciones() !== this._configClave) {
      this._reconstruirGrafo(false);
      if (this._modoAgua) this._asegurarGrafoAgua();
    }
    if (this.ssaoPass) {
      const escalaBase = this._usaFsrEfectivo() ? THREE.MathUtils.clamp(this.o.escalaEscena, 0.5, 1.0) : 1.0;
      const escala = Math.max(0.35, Math.min(1.0, escalaBase * 0.5));
      this.ssaoPass.resolutionScale = escala;
      if (this.prePass && typeof this.prePass.setResolutionScale === 'function' && (!this.prePass.getResolutionScale || Math.abs(this.prePass.getResolutionScale() - escala) > 0.01)) {
        this.prePass.setResolutionScale(escala);
      }
    }
  }

  usaComposer() {
    return !!(this.pipeline && !this._falloComposer && !this.softwareGl && this.o.activo && (this.o.bloom || this.o.ssao || this.o.vignette || this._usaFsrEfectivo()));
  }

  _asegurarDestinoPantalla() {
    if (this.renderer && typeof this.renderer.getRenderTarget === 'function' && this.renderer.getRenderTarget() !== null) {
      this.renderer.setRenderTarget(null);
    }
  }

  render(camara) {
    const cam = camara || this.camara;
    if (!cam) return;
    this.sincronizarTamano(cam);
    if (this.usaComposer()) {
      try {
        if (this.dibujarEscena) {
          const rt = this._asegurarWaterRT();
          this._asegurarDestinoPantalla();
          if (this.dibujarEscena(cam, rt)) {
            this._modoAgua = true;
            const gAgua = this._asegurarGrafoAgua();
            this._asegurarDestinoPantalla();
            this._enPipeline = true;
            try { gAgua.pipeline.render(); } finally { this._enPipeline = false; this._framesPipeline++; }
            return;
          }
        }
        this._modoAgua = false;
        if (this._claveOpciones() !== this._configClave) this._reconstruirGrafo(false);
        this._asegurarDestinoPantalla();
        this._enPipeline = true;
        try { this.pipeline.render(); } finally { this._enPipeline = false; this._framesPipeline++; }
        return;
      } catch (e) {
        console.warn('Error en RenderPipeline WebGPU, volviendo a render directo:', e);
        this._falloComposer = true;
      }
    }
    this._asegurarDestinoPantalla();
    if (this.dibujarEscena && this.dibujarEscena(cam, null)) return;
    this._asegurarDestinoPantalla();
    this.renderer.render(this.scene, cam);
  }

  // Render en pantalla dividida:
  // Derecha (split..1) = Fotorrealista (con RenderPipeline); Izquierda (0..split) = Sin Realismo (scissor en vivo)
  renderDividido(camara, split01, aplicarSinRealismo, restaurarRealismo) {
    const cam = camara || this.camara;
    if (!cam) return;
    const frac = THREE.MathUtils.clamp(split01 == null ? 0.5 : split01, 0.02, 0.98);
    this.render(cam);

    const size = new THREE.Vector2();
    this.renderer.getSize(size);
    const w = Math.max(2, Math.floor(size.x));
    const h = Math.max(2, Math.floor(size.y));
    const sx = Math.max(1, Math.floor(w * frac));

    if (aplicarSinRealismo) aplicarSinRealismo();
    const prevAutoClear = this.renderer.autoClear;
    this.renderer.autoClear = false;
    this._asegurarDestinoPantalla();
    this.renderer.setScissorTest(true);
    this.renderer.setScissor(0, 0, sx, h);
    this.renderer.setViewport(0, 0, w, h);
    this.renderer.clear(true, true, true);
    this.renderer.render(this.scene, cam);
    this.renderer.setScissorTest(false);
    this.renderer.autoClear = prevAutoClear;
    if (restaurarRealismo) restaurarRealismo();
  }

  dispose() {
    if (this._onErrorGPU && this.renderer && this.renderer.__webgpuErrorListeners instanceof Set) {
      this.renderer.__webgpuErrorListeners.delete(this._onErrorGPU);
      this._onErrorGPU = null;
    }
    this._limpiarPases();
    if (this._waterRT) { this._waterRT.dispose(); this._waterRT = null; }
    if (this.pipeline && this.pipeline.dispose) this.pipeline.dispose();
    this.pipeline = null;
  }
}

// ---------------------------------------------------------------------------
// Overlay arrastrable de pantalla dividida (Antes / Después) para Editor, Visor y Pueblos
// ---------------------------------------------------------------------------
export function crearOverlayComparador(contenedor, alCambiar) {
  const capa = document.createElement('div');
  capa.className = 'comparador-split';
  capa.hidden = true;
  Object.assign(capa.style, {
    position: 'absolute', inset: '0', pointerEvents: 'none', zIndex: '11', overflow: 'hidden', userSelect: 'none'
  });

  const linea = document.createElement('div');
  Object.assign(linea.style, {
    position: 'absolute', top: '0', bottom: '0', left: '50%', width: '2px',
    background: 'rgba(255,255,255,0.9)', boxShadow: '0 0 12px rgba(0,0,0,0.75)',
    transform: 'translateX(-1px)', pointerEvents: 'auto', cursor: 'ew-resize'
  });

  const asa = document.createElement('div');
  asa.textContent = '◀ ▶';
  Object.assign(asa.style, {
    position: 'absolute', top: '50%', left: '50%', transform: 'translate(-50%, -50%)',
    padding: '7px 11px', borderRadius: '999px', background: 'rgba(15, 23, 42, 0.92)',
    color: '#f8fafc', border: '1px solid rgba(255,255,255,0.45)', fontSize: '12px', fontWeight: '700',
    whiteSpace: 'nowrap', boxShadow: '0 4px 16px rgba(0,0,0,0.65)', touchAction: 'none', cursor: 'ew-resize'
  });
  linea.appendChild(asa);

  const etiIzq = document.createElement('div');
  etiIzq.textContent = '⬜ Sin Realismo';
  Object.assign(etiIzq.style, {
    position: 'absolute', top: '12px', left: '12px', padding: '5px 10px', borderRadius: '6px',
    background: 'rgba(15, 23, 42, 0.82)', color: '#e2e8f0', border: '1px solid rgba(255,255,255,0.2)',
    fontSize: '12px', fontWeight: '600'
  });

  const etiDer = document.createElement('div');
  etiDer.textContent = '✨ Fotorrealista';
  Object.assign(etiDer.style, {
    position: 'absolute', top: '12px', right: '12px', padding: '5px 10px', borderRadius: '6px',
    background: 'rgba(15, 23, 42, 0.82)', color: '#fde68a', border: '1px solid rgba(250,204,21,0.45)',
    fontSize: '12px', fontWeight: '600'
  });

  capa.append(linea, etiIzq, etiDer);
  const pos = getComputedStyle(contenedor).position;
  if (pos === 'static') contenedor.style.position = 'relative';
  contenedor.appendChild(capa);

  let activo = false;
  let split = 0.5;
  let arrastreId = null;

  const moverA = clientX => {
    const r = contenedor.getBoundingClientRect();
    split = THREE.MathUtils.clamp((clientX - r.left) / Math.max(1, r.width), 0.04, 0.96);
    linea.style.left = (split * 100).toFixed(2) + '%';
    if (alCambiar) alCambiar(activo, split);
  };

  linea.addEventListener('pointerdown', e => {
    arrastreId = e.pointerId;
    linea.setPointerCapture(e.pointerId);
    e.stopPropagation();
    moverA(e.clientX);
  });
  linea.addEventListener('pointermove', e => {
    if (e.pointerId !== arrastreId) return;
    e.stopPropagation();
    moverA(e.clientX);
  });
  const fin = e => { if (e.pointerId === arrastreId) arrastreId = null; };
  linea.addEventListener('pointerup', fin);
  linea.addEventListener('pointercancel', fin);

  return {
    get activo() { return activo; },
    get split() { return split; },
    setActivo(v) {
      activo = !!v;
      capa.hidden = !activo;
      if (alCambiar) alCambiar(activo, split);
    },
    setSplit(s) {
      split = THREE.MathUtils.clamp(s, 0.04, 0.96);
      linea.style.left = (split * 100).toFixed(2) + '%';
      if (alCambiar) alCambiar(activo, split);
    },
    dispose() { capa.remove(); }
  };
}
