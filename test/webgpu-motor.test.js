// Pruebas de la capa WebGPU / TSL (js/motor-webgpu.js y js/tsl-ayuda.js) y guardia estática anti-regresión WebGL/GLSL.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const RAIZ = path.join(__dirname, '..');
const cargar = rel => import(pathToFileURL(path.join(RAIZ, rel)).href);

test('motor-webgpu detecta backend nativo vs fallback y lee info/anisotropía/floatRT', async () => {
  const M = await cargar('js/motor-webgpu.js');
  const mockWGPU = {
    isWebGPURenderer: true,
    backend: { isWebGPUBackend: true, adapter: { info: { vendor: 'NVIDIA', description: 'RTX 4090' } } },
    getMaxAnisotropy: () => 16
  };
  assert.strictEqual(M.esWebGPUNativo(mockWGPU), true);
  assert.strictEqual(M.soportarFloatRT(mockWGPU), true);
  assert.strictEqual(M.maxAnisotropia(mockWGPU), 16);
  const infoW = M.obtenerInfoGPU(mockWGPU);
  assert.strictEqual(infoW.backend, 'webgpu');
  assert.strictEqual(infoW.api, 'WebGPU');
  assert.strictEqual(infoW.software, false);
  assert.match(infoW.gpu, /NVIDIA/);

  const mockGL = {
    isWebGPURenderer: true,
    backend: {
      isWebGPUBackend: false,
      gl: {
        RENDERER: 0x1F01,
        getExtension: name => name === 'EXT_color_buffer_float' ? {} : null,
        getParameter: () => 'Google SwiftShader'
      }
    }
  };
  M.limpiarCacheSoftwareRender();
  assert.strictEqual(M.esWebGPUNativo(mockGL), false);
  assert.strictEqual(M.detectarSoftwareRender(mockGL), true);
  assert.strictEqual(M.soportarFloatRT(mockGL), true);
  assert.strictEqual(M.maxAnisotropia(mockGL), 4);
  const infoG = M.obtenerInfoGPU(mockGL);
  assert.strictEqual(infoG.backend, 'webgl');
  assert.strictEqual(infoG.software, true);

  assert.strictEqual(M.esWebGPUNativo(null), false);
  assert.strictEqual(M.soportarFloatRT(null), false);
  assert.strictEqual(M.maxAnisotropia(null), 4);
});

test('tsl-ayuda convierte materiales preservando descriptores userData y crea geometría instanciada de sprites', async () => {
  const THREE = await import('three/webgpu');
  const T = await cargar('js/tsl-ayuda.js');

  const orig = new THREE.MeshStandardMaterial({ color: '#ff8844', roughness: 0.42, transparent: true, opacity: 0.8 });
  let contador = 7;
  Object.defineProperty(orig.userData, 'pbrInfo', {
    get() { return contador; },
    enumerable: false,
    configurable: true
  });
  const conv = T.convertirANodeMaterial(orig, THREE.MeshStandardNodeMaterial);
  assert.strictEqual(conv.isMeshStandardNodeMaterial, true);
  assert.strictEqual(conv.roughness, 0.42);
  assert.strictEqual(conv.opacity, 0.8);
  assert.strictEqual(conv.color.getHexString(), 'ff8844');
  const desc = Object.getOwnPropertyDescriptor(conv.userData, 'pbrInfo');
  assert.ok(desc && typeof desc.get === 'function');
  assert.strictEqual(desc.enumerable, false);
  assert.strictEqual(conv.userData.pbrInfo, 7);

  assert.strictEqual(T.esMaterialPersonalizadoTSL(orig), false);
  conv.userData.tslTipo = 'prueba-tsl';
  assert.strictEqual(T.esMaterialPersonalizadoTSL(conv), true);

  const uArr = T.uniformArrayCompat([new THREE.Vector3(1, 2, 3)]);
  assert.strictEqual(uArr.array.length, 1);
  assert.notStrictEqual(uArr.value, uArr.array);
  assert.strictEqual(typeof T.aplicarInstanciaTSL, 'function');

  const g = T.crearGeometriaSpritesInstanciados(5, [
    ['aPos', new Float32Array(15), 3],
    ['aTam', new Float32Array(5), 1]
  ]);
  assert.strictEqual(g.isInstancedBufferGeometry, true);
  assert.strictEqual(g.instanceCount, 5);
  assert.strictEqual(g.attributes.aPos.count, 5);
  assert.strictEqual(g.attributes.aTam.count, 5);
  assert.strictEqual(g.attributes.position.count, 4);
  assert.strictEqual(g.index.count, 6);
});

test('guardia estática: cero APIs WebGL/GLSL heredadas activas en js/ y apps/', () => {
  const prohibido = /\b(WebGLRenderer|EffectComposer|UnrealBloomPass|SSAOPass|ShaderPass|OutputPass|ShaderMaterial|RawShaderMaterial|WebGLRenderTarget|ShaderChunk|UniformsUtils|UniformsLib|MeshDepthMaterial|MeshDistanceMaterial)\b/;
  const excluirDirs = [
    path.join('js', 'vendor', 'wateryjs'),
    path.join('js', 'vendor', 'allweatherjs'),
    path.join('js', 'vendor', 'weedsjs')
  ];
  const recorrer = dir => {
    const out = [];
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      const rel = path.relative(RAIZ, full);
      if (excluirDirs.some(ex => rel === ex || rel.startsWith(ex + path.sep))) continue;
      if (ent.isDirectory()) out.push(...recorrer(full));
      else if (/\.(m?js|html)$/.test(ent.name)) out.push({ full, rel });
    }
    return out;
  };
  const archivos = [
    ...recorrer(path.join(RAIZ, 'js')),
    ...recorrer(path.join(RAIZ, 'apps')),
    ...recorrer(path.join(RAIZ, 'tools'))
  ];
  const hallazgos = [];
  for (const { full, rel } of archivos) {
    const txt = fs.readFileSync(full, 'utf8');
    const lineas = txt.split('\n');
    for (let i = 0; i < lineas.length; i++) {
      const ln = lineas[i];
      if (/^\s*\/\//.test(ln)) continue;
      const m = prohibido.exec(ln);
      if (m) hallazgos.push(`${rel}:${i + 1}: ${m[1]}`);
    }
  }
  assert.deepStrictEqual(hallazgos, [], 'Se encontraron APIs WebGL/GLSL heredadas:\n' + hallazgos.join('\n'));
});
