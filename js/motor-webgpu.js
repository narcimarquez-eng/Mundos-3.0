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
      const info = (renderer.backend && renderer.backend.device && renderer.backend.device.adapterInfo)
        || (renderer.backend && renderer.backend.adapter && renderer.backend.adapter.info);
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

function crearPillDebugGPU(renderer) {
  if (typeof document === 'undefined' || !document.body) return null;
  let pill = document.getElementById('mundos-debug-gpu');
  if (!pill) {
    pill = document.createElement('div');
    pill.id = 'mundos-debug-gpu';
    Object.assign(pill.style, {
      position: 'fixed',
      left: '8px',
      bottom: '8px',
      zIndex: '99999',
      maxWidth: 'calc(100vw - 16px)',
      maxHeight: '35vh',
      overflow: 'auto',
      padding: '6px 10px',
      borderRadius: '8px',
      background: 'rgba(15, 23, 42, 0.88)',
      color: '#e2e8f0',
      border: '1px solid rgba(56, 189, 248, 0.5)',
      font: '11px/1.35 ui-monospace, SFMono-Regular, Menlo, monospace',
      whiteSpace: 'pre-wrap',
      wordBreak: 'break-word',
      pointerEvents: 'auto'
    });
    document.body.appendChild(pill);
  }
  const actualizar = () => {
    const info = obtenerInfoGPU(renderer);
    const errs = renderer.__webgpuErrores || [];
    const lineas = [`API: ${info.api} | GPU: ${info.gpu}${info.software ? ' [SW]' : ''}`];
    if (errs.length) {
      lineas.push(`Errores (${errs.length}):`);
      for (const e of errs.slice(-4)) {
        lineas.push(`- ${e.type || 'GPUError'}: ${String(e.message || e).slice(0, 220)}`);
      }
      pill.style.borderColor = 'rgba(248, 113, 113, 0.85)';
      pill.style.color = '#fecaca';
    } else {
      lineas.push('Errores GPU: 0');
    }
    pill.textContent = lineas.join('\n');
  };
  actualizar();
  return actualizar;
}

function conectarDiagnosticoGPU(renderer, debugActivo) {
  const errores = [];
  const listeners = new Set();
  renderer.__webgpuErrores = errores;
  renderer.__webgpuErrorListeners = listeners;
  renderer.__alErrorGPU = fn => {
    if (typeof fn === 'function') listeners.add(fn);
    return () => listeners.delete(fn);
  };
  if (typeof window !== 'undefined') {
    window.__webgpuErrores = errores;
  }

  let actualizarPill = debugActivo ? crearPillDebugGPU(renderer) : null;
  const registrar = (etiqueta, info) => {
    const item = {
      t: Date.now(),
      type: (info && (info.type || info.reason)) || etiqueta,
      api: (info && info.api) || (esWebGPUNativo(renderer) ? 'WebGPU' : 'WebGL2'),
      message: (info && info.message) ? String(info.message) : String(info)
    };
    errores.push(item);
    if (errores.length > 30) errores.shift();
    console.error(`[${etiqueta}]`, item.type, item.message);
    for (const cb of listeners) {
      try { cb(item); } catch (e) { /* nada */ }
    }
    if (debugActivo) {
      if (!actualizarPill) actualizarPill = crearPillDebugGPU(renderer);
      if (actualizarPill) actualizarPill();
    }
  };

  renderer.onError = info => registrar('WebGPU Error', info);
  renderer.onDeviceLost = info => registrar('WebGPU DeviceLost', info);

  if (debugActivo && typeof window !== 'undefined') {
    window.addEventListener('error', ev => registrar('RuntimeError', { type: 'Error', message: ev.message || ev.error }));
    window.addEventListener('unhandledrejection', ev => registrar('UnhandledPromise', { type: 'Promise', message: ev.reason && (ev.reason.message || ev.reason) }));
  }
}

export async function crearRendererWebGPU(opts = {}) {
  exponerTSLGlobal();
  const qs = (typeof globalThis.location !== 'undefined' && globalThis.location && globalThis.location.search)
    ? new URLSearchParams(globalThis.location.search)
    : null;
  const forzarWebGL = Boolean(opts.forceWebGL || (qs && qs.get('render') === 'webgl'));
  const debugGPU = Boolean(qs && qs.get('debug') === 'gpu');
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
  conectarDiagnosticoGPU(renderer, debugGPU);
  return renderer;
}

export { THREE, TSL };
