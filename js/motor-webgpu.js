// Arranque y utilidades comunes de WebGPURenderer (Three.js r187) para Mundos 3.0.
// Usa WebGPU nativo cuando el navegador lo soporta y cae automáticamente a WebGLBackend
// (integrado en WebGPURenderer) en dispositivos sin WebGPU, compilando el mismo motor TSL.
import * as THREE from 'three/webgpu';
import * as TSL from 'three/tsl';

let _softwareCache = null;

export function esWebGPUNativo(renderer) {
  return Boolean(renderer && renderer.isWebGPURenderer && renderer.backend && renderer.backend.isWebGPUBackend);
}

function leerCadenaSoftware(renderer) {
  if (!renderer) return '';
  try {
    if (esWebGPUNativo(renderer)) {
      const info = renderer.backend && renderer.backend.adapter && renderer.backend.adapter.info;
      if (info) {
        return [info.vendor, info.architecture, info.device, info.description].filter(Boolean).join(' ');
      }
      return '';
    }
    const gl = (renderer.backend && renderer.backend.gl) || (typeof renderer.getContext === 'function' ? renderer.getContext() : null);
    if (!gl || typeof gl.getParameter !== 'function') return '';
    const ext = typeof gl.getExtension === 'function' ? gl.getExtension('WEBGL_debug_renderer_info') : null;
    return String(gl.getParameter(ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER) || '');
  } catch (e) {
    return '';
  }
}

export function detectarSoftwareRender(renderer) {
  if (_softwareCache !== null && renderer && renderer === _softwareCache.renderer) return _softwareCache.valor;
  const gpu = leerCadenaSoftware(renderer);
  const valor = /SwiftShader|llvmpipe|softpipe|Software|Basic Render|Microsoft Basic/i.test(gpu);
  if (renderer) _softwareCache = { renderer, valor };
  return valor;
}

export function limpiarCacheSoftwareRender() {
  _softwareCache = null;
}

export function obtenerInfoGPU(renderer) {
  const nativo = esWebGPUNativo(renderer);
  const gpu = leerCadenaSoftware(renderer) || (nativo ? 'WebGPU' : 'gráfica desconocida');
  const software = /SwiftShader|llvmpipe|softpipe|Software|Basic Render|Microsoft Basic/i.test(gpu);
  return {
    api: nativo ? 'WebGPU' : 'WebGL2 (fallback)',
    backend: nativo ? 'webgpu' : 'webgl',
    gpu,
    software
  };
}

export function maxAnisotropia(renderer) {
  if (!renderer) return 4;
  if (typeof renderer.getMaxAnisotropy === 'function') {
    try { return renderer.getMaxAnisotropy() || 4; } catch (e) { /* sigue */ }
  }
  if (renderer.capabilities && typeof renderer.capabilities.getMaxAnisotropy === 'function') {
    try { return renderer.capabilities.getMaxAnisotropy() || 4; } catch (e) { /* sigue */ }
  }
  return 4;
}

export function soportarFloatRT(renderer) {
  if (!renderer) return false;
  if (esWebGPUNativo(renderer)) return true;
  try {
    const gl = (renderer.backend && renderer.backend.gl) || (typeof renderer.getContext === 'function' ? renderer.getContext() : null);
    if (!gl || typeof gl.getExtension !== 'function') return false;
    return Boolean(gl.getExtension('EXT_color_buffer_float') || gl.getExtension('EXT_color_buffer_half_float'));
  } catch (e) {
    return false;
  }
}

export function exponerTSLGlobal() {
  if (typeof window !== 'undefined' && window.THREE && !window.THREE.TSL) {
    window.THREE.TSL = TSL;
  }
}

export async function crearRendererWebGPU(opts = {}) {
  exponerTSLGlobal();
  const qs = (typeof globalThis.location !== 'undefined' && globalThis.location && globalThis.location.search)
    ? new URLSearchParams(globalThis.location.search)
    : null;
  const forzarWebGL = Boolean(opts.forceWebGL || (qs && qs.get('render') === 'webgl'));
  const baseOpts = {
    antialias: opts.antialias !== false,
    alpha: Boolean(opts.alpha),
    powerPreference: opts.powerPreference || 'high-performance',
    forceWebGL: forzarWebGL
  };
  if (opts.preserveDrawingBuffer != null) baseOpts.preserveDrawingBuffer = opts.preserveDrawingBuffer;

  let renderer = new THREE.WebGPURenderer(baseOpts);
  try {
    await renderer.init();
  } catch (err) {
    if (forzarWebGL) throw err;
    console.warn('[WebGPU] No se pudo iniciar WebGPU nativo, usando WebGLBackend:', err);
    try { renderer.dispose(); } catch (e) { /* nada */ }
    renderer = new THREE.WebGPURenderer({ ...baseOpts, forceWebGL: true });
    await renderer.init();
  }
  return renderer;
}

export { THREE, TSL };
