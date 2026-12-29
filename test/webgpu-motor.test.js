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

function crearMockDomCanvas() {
  const dummyCtx = {
    fillRect() {}, clearRect() {}, beginPath() {}, moveTo() {}, lineTo() {},
    stroke() {}, fill() {}, arc() {}, quadraticCurveTo() {}, bezierCurveTo() {},
    save() {}, restore() {}, translate() {}, rotate() {}, scale() {},
    createLinearGradient: () => ({ addColorStop() {} }),
    createRadialGradient: () => ({ addColorStop() {} }),
    getImageData: (x, y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
    putImageData() {}, drawImage() {}, setTransform() {}, closePath() {}, ellipse() {}
  };
  return {
    createElement: () => ({ width: 64, height: 64, getContext: () => dummyCtx, style: {} }),
    createElementNS: () => ({ style: {}, getContext: () => null })
  };
}

test('pradera esGeo3D mantiene ≤ 8 vertex buffers para compartir un único pipeline WebGPU', async () => {
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  try {
    const THREE = await import('three/webgpu');
    THREE.TSL = await import('three/tsl');
    globalThis.window = { THREE };
    globalThis.document = crearMockDomCanvas();
    const { default: PraderaAtlasLib } = await cargar('js/pradera-atlas.js');
    const rend = new THREE.WebGPURenderer();
    rend.hasFeature = () => false;
    rend.hasCompatibility = () => true;
    rend._bindings = { getSharedBindGroup: g => g };

    for (const [nombre, opts] of [['cerca', {}], ['lejos', { esLejana: true }]]) {
      const malla = PraderaAtlasLib.crearCapaPradera(THREE, 'hierba', 10, {}, rend, opts);
      assert.strictEqual(malla.userData.esGeo3D, true, `${nombre} debe ser esGeo3D`);
      const attrs = malla.geometry.attributes;
      const nAttrs = Object.keys(attrs).length;
      assert.ok(nAttrs + 2 <= 8, `${nombre}: ${nAttrs} attrs + 2 instancia > 8`);
      assert.ok(attrs.aLatRaiz && attrs.aLatRaiz.itemSize === 4, `${nombre}: falta aLatRaiz vec4`);
      assert.strictEqual(attrs.uv, undefined, `${nombre}: uv no debe existir en esGeo3D`);
      assert.strictEqual(attrs.aCell, undefined, `${nombre}: aCell no debe existir en esGeo3D`);
    }
  } finally {
    if (prevWin === undefined) delete globalThis.window; else globalThis.window = prevWin;
    if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
  }
});

test('materialTerreno (media) compila modular en WGSL (<48 KB, sin dpdx en bucle) y en GLSL sin uniforms sin declarar', async () => {
  const { execFileSync } = require('node:child_process');
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  try {
    const THREE = await import('three/webgpu');
    THREE.TSL = await import('three/tsl');
    globalThis.window = {
      THREE,
      Escenario: require('../js/escenario-core.js')
    };
    globalThis.document = crearMockDomCanvas();
    const S = await cargar('js/suelos.js');
    const rend = new THREE.WebGPURenderer();
    rend.hasFeature = () => false;
    rend.hasCompatibility = () => true;
    rend._bindings = { getSharedBindGroup: g => g };
    const cam = new THREE.PerspectiveCamera();

    const verificarUniforms = (nombre, code) => {
      const refs = new Set(code.match(/\bnodeUniform\d+\b/g) || []);
      const decls = new Set();
      for (const m of code.matchAll(/\b(?:uniform\s+\S+\s+|var<[^>]+>\s+|mat\d+\s+|uint\s+|int\s+|vec\d+\s+|float\s+)(nodeUniform\d+)\b/g)) {
        decls.add(m[1]);
      }
      for (const m of code.matchAll(/\b(nodeUniform\d+)\s*:/g)) {
        decls.add(m[1]);
      }
      const faltan = [...refs].filter(r => !decls.has(r));
      assert.deepStrictEqual(faltan, [], `${nombre}: uniforms sin declarar: ${faltan.join(', ')}`);
    };

    const crearCtx = () => {
      const texArr = () => new THREE.DataArrayTexture(new Uint8Array(4 * 4 * 24 * 4), 4, 4, 24);
      return {
        suelos: { capas: texArr(), normales: texArr() },
        mezcla: new THREE.DataArrayTexture(new Uint8Array(4 * 4 * 6 * 4), 4, 4, 6),
        esc: { terreno: { tam: 100, res: 4, hierbaAuto: 0 } }
      };
    };
    const crearGeoCam = () => {
      const g = new THREE.PlaneGeometry(10, 10);
      const nv = g.attributes.position.count;
      g.setAttribute('aPesosA', new THREE.BufferAttribute(new Float32Array(nv * 4), 4));
      g.setAttribute('aPesosB', new THREE.BufferAttribute(new Float32Array(nv * 4), 4));
      g.setAttribute('aExtra', new THREE.BufferAttribute(new Float32Array(nv * 4), 4));
      return g;
    };

    const c1 = crearCtx(), c2 = crearCtx();
    const matT1 = S.materialTerreno(c1.suelos, c1.mezcla, c1.esc, { calidad: 'media' });
    const matT2 = S.materialTerreno(c2.suelos, c2.mezcla, c2.esc, { calidad: 'media' });
    const matCuevas = S.materialTerreno(c1.suelos, c1.mezcla, c1.esc, { calidad: 'media', cuevas: true });
    const matM = S.materialTerreno(c1.suelos, c1.mezcla, c1.esc, { calidad: 'media', montes: true });
    const matF = S.materialFormacionAcantilado(matT1, 'granito_anguloso', 3);
    const matC = S.materialCamino(c1.suelos);

    const shadersW = {};
    for (const [nombre, mesh] of [
      ['terreno1', new THREE.Mesh(new THREE.PlaneGeometry(10, 10), matT1)],
      ['terreno2', new THREE.Mesh(new THREE.PlaneGeometry(10, 10), matT2)],
      ['cuevas', new THREE.Mesh(new THREE.PlaneGeometry(10, 10), matCuevas)],
      ['montes', new THREE.Mesh(new THREE.PlaneGeometry(10, 10), matM)],
      ['acantilado', new THREE.Mesh(new THREE.BoxGeometry(), matF)],
      ['camino', new THREE.Mesh(crearGeoCam(), matC)]
    ]) {
      const bW = new THREE.WGSLNodeBuilder(mesh, rend);
      bW.camera = cam;
      bW.build();
      verificarUniforms(`WGSL ${nombre}`, bW.fragmentShader);
      shadersW[nombre] = bW.fragmentShader;
    }

    const wgsl = shadersW.terreno1;
    assert.ok(wgsl.length < 48000, `terreno1 WGSL demasiado grande: ${wgsl.length} bytes`);
    assert.ok(shadersW.cuevas.length < 48000, `cuevas WGSL demasiado grande: ${shadersW.cuevas.length} bytes`);
    assert.ok(shadersW.montes.length < 44000, `montes WGSL demasiado grande: ${shadersW.montes.length} bytes`);
    assert.ok(shadersW.acantilado.length < 32000, `acantilado WGSL demasiado grande: ${shadersW.acantilado.length} bytes`);
    for (const fnName of ['hashSuelo', 'ruidoSuelo', 'escalaCapa', 'rupturaCapa', 'top2Paso', 'top2Grupo']) {
      assert.match(wgsl, new RegExp(`fn ${fnName}\\s*\\(`), `Falta función WGSL ${fnName}`);
    }
    for (const nombre of ['terreno1', 'cuevas', 'montes', 'acantilado']) {
      const code = shadersW[nombre];
      assert.strictEqual(/var<private>[^;\n]*array</.test(code), false, `${nombre}: no debe tener arrays var<private>`);
      assert.strictEqual(/\b(?:var|let)\s+nodeVar\d+\s*:\s*array</.test(code), false, `${nombre}: no debe tener arrays locales nodeVar`);
    }
    assert.strictEqual(/\bdiscard\b/.test(shadersW.terreno1), false, 'terreno1 (sin cuevas) no debe emitir discard para mantener Early-Z/FPK/LRZ');
    assert.strictEqual(/\bdiscard\b/.test(shadersW.montes), false, 'montes no debe emitir discard para mantener Early-Z/LRZ');
    assert.match(shadersW.cuevas, /\bdiscard\b/, 'terreno con cuevas:true debe emitir discard');
    assert.match(wgsl, /for\s*\(\s*var\s+k\s*:\s*i32\s*=\s*0\s*;\s*k\s*<\s*2\s*;/, 'Falta bucle top-2 (k < 2) en WGSL');
    for (const [nombre, code] of [['terreno1', wgsl], ['cuevas', shadersW.cuevas]]) {
      const forLoops = code.match(/for\s*\([\s\S]*?\n\t\}/g) || [];
      assert.ok(forLoops.length > 0, `${nombre}: no se encontraron bucles for en WGSL`);
      assert.strictEqual(forLoops.some(l => /dpd[xy]\(/.test(l)), false, `${nombre}: no debe haber dpdx/dpdy dentro de ningún bucle for`);
    }

    // Verificar GLSL en un proceso Node aislado (evita colisión de caché de FunctionNode entre WGSL y GLSL)
    // y compilar los materiales seguidos sobre el mismo renderer para cazar regresiones de _functionNodeCache.
    const scriptGLSL = `
      import('three/webgpu').then(async THREE => {
        THREE.TSL = await import('three/tsl');
        const c = { fillRect(){}, clearRect(){}, beginPath(){}, moveTo(){}, lineTo(){}, stroke(){}, fill(){}, arc(){}, quadraticCurveTo(){}, bezierCurveTo(){}, save(){}, restore(){}, translate(){}, rotate(){}, scale(){}, createLinearGradient:()=>({addColorStop(){}}), createRadialGradient:()=>({addColorStop(){}}), getImageData:(x,y,w,h)=>({data:new Uint8ClampedArray(w*h*4)}), putImageData(){}, drawImage(){}, setTransform(){}, closePath(){}, ellipse(){} };
        globalThis.window = { THREE, Escenario: { TIPOS_CAMINO: [['tierra'],['grava'],['adoquin'],['asfalto'],['arena'],['losas'],['empedrado'],['barro']] } };
        globalThis.document = { createElement: () => ({ width: 64, height: 64, getContext: () => c, style: {} }), createElementNS: () => ({ style: {}, getContext: () => null }) };
        const S = await import('./js/suelos.js');
        const rend = new THREE.WebGPURenderer();
        rend.hasFeature = () => false; rend.hasCompatibility = () => true; rend._bindings = { getSharedBindGroup: g => g };
        const cam = new THREE.PerspectiveCamera();
        const mk = () => {
          const t = () => new THREE.DataArrayTexture(new Uint8Array(4*4*24*4), 4, 4, 24);
          return { suelos: { capas: t(), normales: t() }, mezcla: S.crearMezcla(4), esc: { terreno: { tam: 100, res: 4, hierbaAuto: 0 } } };
        };
        const mkCamGeo = () => {
          const g = new THREE.PlaneGeometry(10, 10); const nv = g.attributes.position.count;
          g.setAttribute('aPesosA', new THREE.BufferAttribute(new Float32Array(nv * 4), 4));
          g.setAttribute('aPesosB', new THREE.BufferAttribute(new Float32Array(nv * 4), 4));
          g.setAttribute('aExtra', new THREE.BufferAttribute(new Float32Array(nv * 4), 4));
          return g;
        };
        const checkU = (name, code) => {
          const refs = new Set(code.match(/\\bnodeUniform\\d+\\b/g) || []);
          const decls = new Set();
          for (const m of code.matchAll(/\\b(?:uniform\\s+\\S+\\s+|mat\\d+\\s+|uint\\s+|int\\s+|vec\\d+\\s+|float\\s+)(nodeUniform\\d+)\\b/g)) decls.add(m[1]);
          const missing = [...refs].filter(r => !decls.has(r));
          if (missing.length) throw new Error(name + ' missing uniforms: ' + missing.join(', '));
        };
        const c1 = mk(), c2 = mk();
        const mt1 = S.materialTerreno(c1.suelos, c1.mezcla, c1.esc, { calidad: 'media' });
        const mt2 = S.materialTerreno(c2.suelos, c2.mezcla, c2.esc, { calidad: 'media' });
        const mtC = S.materialTerreno(c1.suelos, c1.mezcla, c1.esc, { calidad: 'media', cuevas: true });
        const mf = S.materialFormacionAcantilado(mt1, 'granito_anguloso', 3);
        const mc = S.materialCamino(c1.suelos);
        for (const [n, mesh] of [
          ['terreno1', new THREE.Mesh(new THREE.PlaneGeometry(10, 10), mt1)],
          ['terreno2', new THREE.Mesh(new THREE.PlaneGeometry(10, 10), mt2)],
          ['cuevas', new THREE.Mesh(new THREE.PlaneGeometry(10, 10), mtC)],
          ['acantilado', new THREE.Mesh(new THREE.BoxGeometry(), mf)],
          ['camino', new THREE.Mesh(mkCamGeo(), mc)]
        ]) {
          const bG = new THREE.GLSLNodeBuilder(mesh, rend); bG.camera = cam; bG.build();
          checkU('GLSL ' + n, bG.fragmentShader);
          if (n === 'terreno1') {
            if (!/float ruidoSuelo\\s*\\(/.test(bG.fragmentShader)) throw new Error('Falta ruidoSuelo en GLSL');
            if (/\\bdiscard\\b/.test(bG.fragmentShader)) throw new Error('terreno1 GLSL no debe emitir discard');
            if (bG.fragmentShader.length >= 48000) throw new Error('GLSL demasiado grande: ' + bG.fragmentShader.length);
          }
          if (n === 'cuevas') {
            if (!/\\bdiscard\\b/.test(bG.fragmentShader)) throw new Error('cuevas GLSL debe emitir discard');
            if (bG.fragmentShader.length >= 48000) throw new Error('cuevas GLSL demasiado grande: ' + bG.fragmentShader.length);
          }
        }
      }).catch(e => { console.error(e); process.exit(1); });
    `;
    execFileSync(process.execPath, ['-e', scriptGLSL], { cwd: RAIZ, stdio: 'pipe' });
  } finally {
    if (prevWin === undefined) delete globalThis.window; else globalThis.window = prevWin;
    if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
  }
});

test('CSM equilibrado reparte 18 turnos sin solaparse ([9, 3, 1], máx 1/fotograma) y res2=512', async () => {
  const THREE = await import('three/webgpu');
  const { SistemaSombrasCascada } = await cargar('js/fotorrealismo.js');
  const scene = new THREE.Scene(), sol = new THREE.DirectionalLight('#fff', 2); scene.add(sol, sol.target);
  const csm = new SistemaSombrasCascada(scene, sol, {});
  csm.configurar({ activo: true, sombras: true, perfil: 'equilibrado', calidad: 'media' });
  assert.strictEqual(csm.sol2.shadow.mapSize.width, 512, 'cascada lejana en equilibrado debe ser 512');
  const cam = new THREE.PerspectiveCamera(); cam.updateMatrixWorld();
  for (const l of csm.luces) l.shadow.map = { dispose() {} };
  const turno = todas => {
    csm.luces.forEach(l => { l.shadow.needsUpdate = false; });
    csm.turnoSombras(cam, todas);
    return csm.luces.map(l => +l.shadow.needsUpdate);
  };
  assert.deepStrictEqual(turno(), [1, 1, 1], 'el primer fotograma dibuja las tres cascadas');
  const suma = [0, 0, 0];
  let maxSimultaneas = 0;
  for (let i = 0; i < 18; i++) {
    const r = turno();
    r.forEach((v, k) => { suma[k] += v; });
    maxSimultaneas = Math.max(maxSimultaneas, r[0] + r[1] + r[2]);
  }
  assert.deepStrictEqual(suma, [9, 3, 1]);
  assert.strictEqual(maxSimultaneas, 1, 'en equilibrado nunca coinciden dos cascadas en un fotograma normal');
  cam.position.x = 50; cam.updateMatrixWorld();
  assert.deepStrictEqual(turno(), [1, 1, 1], 'un salto de cámara fuerza todas las cascadas');
  assert.deepStrictEqual(turno(true), [1, 1, 1], 'todas=true fuerza todas las cascadas');
});

test('MarOceanico usa mallaPolar(128) y regula sim.update a 20 Hz en calidad media (y responde a dirty)', async () => {
  const prevDoc = globalThis.document;
  try {
    globalThis.document = crearMockDomCanvas();
    const THREE = await import('three/webgpu');
    const { MarOceanico } = await cargar('js/mar-oceanico.js');
    const rend = new THREE.WebGPURenderer();
    rend.hasFeature = () => false;
    rend.hasCompatibility = () => true;
    rend.getRenderTarget = () => null;
    rend.setRenderTarget = () => {};
    rend.getClearColor = c => c.set(0);
    rend.getClearAlpha = () => 1;
    rend.setClearColor = () => {};
    rend.clear = () => {};
    rend.getMaxAnisotropy = () => 4;

    const mar = new MarOceanico(rend, { calidad: 'media' });
    assert.strictEqual(mar.mesh.geometry, mar.mallas[1], 'media debe iniciar con mallas[1] (128)');
    assert.ok(Math.abs(mar.u.uMalla.value.y - (2 * Math.PI) / 128) < 1e-6, 'uMalla.y debe corresponder a 128');

    let llamadas = 0;
    mar.sim.dirty = false;
    mar.sim.update = () => { llamadas++; mar.sim.dirty = false; };
    const cam = new THREE.PerspectiveCamera();
    cam.position.set(0, 5, 0);

    mar.actualizar(0.016, cam);
    assert.strictEqual(llamadas, 1, 'primer fotograma debe inicializar la simulación');
    assert.strictEqual(mar.mesh.geometry, mar.mallas[1], 'en media debe mantener malla 128 incluso cerca del agua');

    mar.actualizar(0.016, cam);
    mar.actualizar(0.016, cam);
    assert.strictEqual(llamadas, 1, 'no debe ejecutar sim.update antes de acumular 50 ms');

    mar.actualizar(0.02, cam);
    assert.strictEqual(llamadas, 2, 'debe ejecutar sim.update al alcanzar >= 50 ms acumulados');

    mar.sim.dirty = true;
    mar.actualizar(0.005, cam);
    assert.strictEqual(llamadas, 3, 'sim.dirty=true debe forzar sim.update inmediato');

    mar.dispose();
  } finally {
    if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
  }
});

test('guardias de sombras WebGPU, pradera media y SSAO prePass en código fuente', () => {
  const escenaSrc = fs.readFileSync(path.join(RAIZ, 'js/escena-3d.js'), 'utf8');
  assert.match(escenaSrc, /sm\.autoUpdate = sombrasAuto;\s*\n\s*sm\.needsUpdate = false;/, 'Escena3D.render debe limpiar sm.needsUpdate');
  assert.match(escenaSrc, /!sombrasAuto && sombrasPedidas/, 'Escena3D.render debe usar sombrasPedidas');
  assert.match(escenaSrc, /this\.agua === this\.marOceanico\.mesh && this\.agua\.visible && this\.gTerreno\.visible/, 'marOceanico debe comprobar gTerreno.visible');
  assert.match(escenaSrc, /new MarOceanico\(this\.renderer, \{ tiempo: this\.tiempoAgua, calidad: this\.o\.calidad \}\)/, 'Escena3D debe pasar calidad a MarOceanico');
  assert.match(escenaSrc, /this\._obtenerAnimables\(\)/, 'Escena3D.actualizar debe cachear animables');

  const rendSrc = fs.readFileSync(path.join(RAIZ, 'js/rendimiento.js'), 'utf8');
  assert.match(rendSrc, /sombras:\s*v\s*=>\s*\{\s*r\.shadowMap\.autoUpdate\s*=\s*v;\s*r\.shadowMap\.needsUpdate\s*=\s*v;\s*\}/, 'rendimiento.js debe actualizar shadowMap.needsUpdate');

  const praderaSrc = fs.readFileSync(path.join(RAIZ, 'js/pradera.js'), 'utf8');
  assert.match(praderaSrc, /const SOMBRA = \{ baja: 0, media: 0, alta: 32 \};/, 'Pradera no debe proyectar sombras de hierba en media');
  assert.match(praderaSrc, /const LOTE_CERCA = 2, LOTE_LEJOS = 4;/, 'Pradera debe usar LOTE_CERCA = 2');

  const postSrc = fs.readFileSync(path.join(RAIZ, 'js/postprocesado.js'), 'utf8');
  assert.match(postSrc, /this\.prePass\.setResolutionScale\(escalaSsao\)/, 'SSAO prePass debe escalarse a la resolución de SSAO');

  const cuevasSrc = fs.readFileSync(path.join(RAIZ, 'js/geo/cuevas.js'), 'utf8');
  assert.match(cuevasSrc, /const aCellAttr = mesh\.geometry\.attributes\.aCell;\s*\n\s*const aCellArr = aCellAttr \? aCellAttr\.array : null;/, 'cuevas.js debe comprobar si existe aCell');
  assert.match(cuevasSrc, /if \(aCellAttr\) aCellAttr\.needsUpdate = true;/, 'cuevas.js debe proteger aCell.needsUpdate');
});

test('preparar espera descargas pendientes (_cargando, climaAW, suelos, PBR) y rendimiento calienta ≥3 fotogramas', async () => {
  const { hayPBRCargando } = await cargar('js/fotorrealismo.js');
  assert.strictEqual(typeof hayPBRCargando, 'function');
  assert.strictEqual(hayPBRCargando(), false);

  const escenaSrc = fs.readFileSync(path.join(RAIZ, 'js/escena-3d.js'), 'utf8');
  assert.match(escenaSrc, /await this\._escenaCompleta\(camara, Math\.min\(6000, maximo\)\)/, '_escenaCompleta debe limitar la espera a 6 s');
  for (const guarda of ['this._cargando', 'this.climaAW._cieloPromesa', 'this.suelos.cargando', 'hayPBRCargando()']) {
    assert.ok(escenaSrc.includes(guarda), `_escenaCompleta debe comprobar ${guarda}`);
  }
  assert.match(escenaSrc, /r\.setRenderTarget\(this\.post\.scenePass\.renderTarget\)/, 'compileAsync debe precompilar en scenePass.renderTarget');

  const climaSrc = fs.readFileSync(path.join(RAIZ, 'js/clima-allweather.js'), 'utf8');
  assert.match(climaSrc, /if \(!this\._cieloPromesa\) \{ cielo\.dispose\(\); return null; \}[\s\S]{0,80}this\._cieloPromesa = null;/, 'activarCielo debe limpiar _cieloPromesa al resolver');

  const cuevasSrc = fs.readFileSync(path.join(RAIZ, 'js/geo/cuevas.js'), 'utf8');
  assert.match(cuevasSrc, /spot\.castShadow = false;/, 'la boca de la cueva no debe proyectar sombra extra en el mundo');

  const suelosSrc = fs.readFileSync(path.join(RAIZ, 'js/suelos.js'), 'utf8');
  assert.match(suelosSrc, /get cargando\(\)\s*\{\s*return enCurso;\s*\}/, 'suelos debe exponer get cargando()');

  const rendSrc = fs.readFileSync(path.join(RAIZ, 'js/rendimiento.js'), 'utf8');
  assert.match(rendSrc, /framesCal >= 3/, 'rendimiento.js debe calentar al menos 3 fotogramas por parada');
});

test('pool fijo de luces proxy mantiene los mismos light.id al mover la cámara (cero recompilaciones WebGPU)', async () => {
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  try {
    const THREE = await import('three/webgpu');
    THREE.TSL = await import('three/tsl');
    const E = require(path.join(RAIZ, 'js/escenario-core.js'));
    globalThis.window = { THREE, Escenario: E };
    globalThis.document = crearMockDomCanvas();
    const { Escena3D } = await cargar('js/escena-3d.js');

    const scene = new THREE.Scene();
    const raiz = new THREE.Group();
    scene.add(raiz);

    const fuentesPt = [];
    for (let i = 0; i < 10; i++) {
      const l = new THREE.PointLight(i < 5 ? '#ff8822' : '#33ccff', 20 + i, 30, 2);
      l.position.set(i < 5 ? i * 2 : 200 + (i - 5) * 2, 2, 0);
      raiz.add(l);
      fuentesPt.push(l);
    }
    const fuentesSp = [];
    for (let i = 0; i < 2; i++) {
      const s = new THREE.SpotLight(i === 0 ? '#fff0cc' : '#88aaff', 50 + i * 10, 40, 0.5, 0.4, 1.5);
      s.position.set(i === 0 ? 4 : 204, 5, 0);
      s.target.position.set(i === 0 ? 10 : 210, 0, 0);
      raiz.add(s, s.target);
      fuentesSp.push(s);
    }
    scene.updateMatrixWorld(true);

    const ctx = { scene, raiz, o: { maxLuces: 4, calidad: 'media' }, reloj: 0 };
    const cam = new THREE.PerspectiveCamera();
    cam.position.set(0, 2, 0);

    Escena3D.prototype._aplicarPresupuestoLuces.call(ctx, cam);

    for (const l of fuentesPt) {
      assert.strictEqual(l.layers.mask, 0, 'PointLight fuente debe quedar en layer 0');
      assert.strictEqual(l.visible, true, 'PointLight fuente conserva .visible');
    }
    for (const s of fuentesSp) {
      assert.strictEqual(s.layers.mask, 0, 'SpotLight fuente debe quedar en layer 0');
      assert.strictEqual(s.visible, true, 'SpotLight fuente conserva .visible');
    }
    assert.strictEqual(ctx._poolPuntuales.length, 4);
    assert.strictEqual(ctx._poolSpots.length, 2);
    for (const p of ctx._poolPuntuales) assert.strictEqual(p.layers.mask, 1);

    const refsAntes = ctx._poolPuntuales.slice();
    const idsAntes = refsAntes.map(p => p.id);
    const spotIdsAntes = ctx._poolSpots.map(s => s.id);
    assert.ok(ctx._poolPuntuales.every(p => p.position.x < 20), 'cerca de x=0 debe copiar las 4 luces cercanas a 0');

    // Mover cámara a x=200: deben mantenerse exactamente los mismos objetos/IDs de proxy pero con datos de x=200
    cam.position.set(200, 2, 0);
    Escena3D.prototype._aplicarPresupuestoLuces.call(ctx, cam);

    assert.deepStrictEqual(ctx._poolPuntuales, refsAntes, 'las referencias de proxies no deben cambiar');
    assert.deepStrictEqual(ctx._poolPuntuales.map(p => p.id), idsAntes, 'los light.id de proxies deben ser invariables');
    assert.deepStrictEqual(ctx._poolSpots.map(s => s.id), spotIdsAntes, 'los light.id de spots deben ser invariables');
    assert.ok(ctx._poolPuntuales.every(p => p.position.x >= 200 && p.position.x <= 208), 'cerca de x=200 debe copiar las 4 luces de x=200');
    assert.strictEqual(ctx._poolPuntuales[0].color.getHexString(), '33ccff');
    assert.strictEqual(ctx._poolSpots[0].position.x, 204);
    assert.strictEqual(ctx._poolSpots[0].target.position.x, 210);
  } finally {
    if (prevWin === undefined) delete globalThis.window; else globalThis.window = prevWin;
    if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
  }
});

test('actualizarMezcla genera índice espacial 5×5 (capa única en interior, máscara en bordes)', async () => {
  const prevWin = globalThis.window;
  try {
    const E = require('../js/escenario-core.js');
    globalThis.window = { Escenario: E };
    const S = await cargar('js/suelos.js');
    const r = 65;
    const esc = E.crearVacio({ tam: 64, res: r });
    assert.strictEqual(esc.terreno.res, r);
    esc.terreno.agua.activa = false;
    esc.terreno.alturas.fill(2);
    esc.terreno.bioma = 'templado';
    esc.terreno.detalleSuelo = 0;
    // Mitad izquierda: material 1 (hierba -> capa 0, slice 0, bit 1)
    // Mitad derecha: material 14 (granito -> capa 16, slice 4, bit 16)
    for (let j = 0; j < r; j++) {
      for (let i = 0; i < r; i++) {
        esc.terreno.materiales[j * r + i] = i < 32 ? 1 : 14;
      }
    }
    const mezcla = S.crearMezcla(r);
    S.actualizarMezcla(mezcla, esc, { i0: 0, i1: r - 1, j0: 0, j1: r - 1 }, { min: 0, max: 10 });
    const ind = S.asegurarIndiceMezcla(mezcla);
    const data = ind.image.data;

    // Zona homogénea de prado (i=10, j=32): una única capa (0 -> G = 1) y solo rebanada 0 (R = 1)
    const kPrado = (32 * r + 10) * 4;
    assert.strictEqual(data[kPrado], 1, 'zona homogénea de hierba debe marcar solo rebanada 0');
    assert.strictEqual(data[kPrado + 1], 1, 'zona homogénea de hierba debe indicar capa única 0+1=1');

    // Zona homogénea de roca granito (i=50, j=32): una única capa (16 -> G = 17) y solo rebanada 4 (R = 16)
    const kRoca = (32 * r + 50) * 4;
    assert.strictEqual(data[kRoca], 16, 'zona homogénea de roca granito debe marcar solo rebanada 4');
    assert.strictEqual(data[kRoca + 1], 17, 'zona homogénea de roca granito debe indicar capa única 16+1=17');

    // Frontera entre hierba y roca (i=32, j=32): modo mezcla (G = 0) y bits de rebanada 0 y 4 activos
    const kBorde = (32 * r + 32) * 4;
    assert.strictEqual(data[kBorde + 1], 0, 'en frontera entre materiales G debe ser 0 (modo mezcla)');
    assert.strictEqual(data[kBorde] & (1 | 16), 1 | 16, 'en frontera R debe activar los bits de las rebanadas 0 y 4');
  } finally {
    if (prevWin === undefined) delete globalThis.window; else globalThis.window = prevWin;
  }
});

test('PipelinePostprocesado activa FSR1Node (0.78×) y escala BloomNode (<= 0.5×) con limpieza en dispose()', async () => {
  const prevLoc = globalThis.location;
  const prevDoc = globalThis.document;
  try {
    globalThis.document = crearMockDomCanvas();
    const THREE = await import('three/webgpu');
    const { PipelinePostprocesado } = await cargar('js/postprocesado.js');
    const rend = new THREE.WebGPURenderer();
    rend.backend = { isWebGPUBackend: true };
    rend.getSize = v => v.set(800, 600);
    rend.getPixelRatio = () => 1.25;

    const scene = new THREE.Scene();
    const cam = new THREE.PerspectiveCamera(60, 800 / 600, 0.1, 1000);
    const post = new PipelinePostprocesado(rend, scene, cam, {
      activo: true,
      bloom: true,
      ssao: false,
      vignette: true,
      fsr: true,
      escalaEscena: 0.78,
      nitidezFsr: 0.24
    });

    assert.strictEqual(post.usaComposer(), true, 'debe activar el pipeline con FSR1');
    assert.ok(post.scenePass, 'debe crear scenePass');
    assert.strictEqual(post.scenePass.getResolutionScale(), 0.78, 'scenePass debe escalarse a 0.78×');
    assert.ok(post.bloomPass, 'debe crear bloomPass');
    assert.ok(post.bloomPass.getResolutionScale() <= 0.5, `bloomPass debe escalarse <= 0.5× (actual: ${post.bloomPass.getResolutionScale()})`);
    assert.ok(post.ldrRtt, 'debe crear ldrRtt intermedio a resolución escalada');
    assert.strictEqual(post.ldrRtt.getResolutionScale(), 0.78, 'ldrRtt debe igualar escalaEscena');
    assert.ok(post.fsrPass, 'debe crear fsrPass (FSR1Node)');
    assert.strictEqual(post.pipeline.outputNode, post.fsrPass, 'la salida del pipeline debe ser FSR1Node');

    // Con agua realista (WateryJS), _waterRT también debe escalarse a escalaEscena y redimensionarse in-place
    // sin destruir scenePass ni fsrPass al alternar entre agua y escena normal
    const scenePassOrig = post.scenePass;
    const fsrPassOrig = post.fsrPass;
    const rtAgua = post._asegurarWaterRT();
    const texAgua = rtAgua.texture;
    assert.strictEqual(rtAgua.width, 780, '_waterRT debe escalarse a floor(1000 * 0.78) = 780');
    assert.strictEqual(rtAgua.height, 585, '_waterRT debe escalarse a floor(750 * 0.78) = 585');
    post._reconstruirGrafo(true);
    assert.ok(post._aguaGrafo && post._aguaGrafo.fsrPass, 'FSR1 debe estar activo en el grafo de agua realista');
    assert.strictEqual(post.scenePass, scenePassOrig, 'activar grafo de agua no debe destruir scenePass');
    assert.strictEqual(post.fsrPass, fsrPassOrig, 'activar grafo de agua no debe destruir fsrPass de escena');
    post.configurar({ escalaEscena: 0.75 });
    assert.strictEqual(post._waterRT.width, 750, 'configurar({ escalaEscena: 0.75 }) debe redimensionar _waterRT a 750');
    assert.strictEqual(post._waterRT.height, 562, 'configurar({ escalaEscena: 0.75 }) debe redimensionar _waterRT a 562');
    assert.strictEqual(post._waterRT.texture, texAgua, '_waterRT debe redimensionarse in-place conservando su textura');
    assert.ok(post._aguaGrafo && post._aguaGrafo.fsrPass, 'configurar debe reconstruir el grafo de agua activo con FSR1');

    // Blindaje ante fugas asíncronas de compileAsync: render() debe restablecer renderTarget a null
    // antes de dibujarEscena y antes de ejecutar RenderPipeline (con agua y sin agua)
    let targetActual = post._waterRT;
    rend.getRenderTarget = () => targetActual;
    rend.setRenderTarget = rt => { targetActual = rt; };
    const llamadasRender = [];
    post._aguaGrafo.pipeline.render = () => { llamadasRender.push(['agua', targetActual]); };
    post.pipeline.render = () => { llamadasRender.push(['escena', targetActual]); };
    post.dibujarEscena = (_cam, destino) => {
      llamadasRender.push(['dibujarEscena', targetActual, destino === post._waterRT]);
      targetActual = destino; // simular fuga asíncrona de compileAsync
      return true;
    };
    post.render(cam);
    assert.deepStrictEqual(llamadasRender, [
      ['dibujarEscena', null, true],
      ['agua', null]
    ], 'con agua realista, render() debe asegurar destino null antes de dibujarEscena y antes de gAgua.pipeline.render()');

    llamadasRender.length = 0;
    targetActual = post._waterRT;
    post.dibujarEscena = () => {
      llamadasRender.push(['dibujarEscenaOff', targetActual]);
      targetActual = post._waterRT;
      return false;
    };
    post.render(cam);
    assert.deepStrictEqual(llamadasRender, [
      ['dibujarEscenaOff', null],
      ['escena', null]
    ], 'sin agua realista, render() debe asegurar destino null antes de pipeline.render()');
    post.dibujarEscena = null;

    post.dispose();
    assert.strictEqual(post._aguaGrafo, null, 'dispose debe liberar _aguaGrafo');
    assert.strictEqual(post.fsrPass, null, 'dispose debe liberar fsrPass');
    assert.strictEqual(post.ldrRtt, null, 'dispose debe liberar ldrRtt');
    assert.strictEqual(post.bloomPass, null, 'dispose debe liberar bloomPass');
    assert.strictEqual(post.scenePass, null, 'dispose debe liberar scenePass');
    assert.strictEqual(post.pipeline, null, 'dispose debe liberar pipeline');
  } finally {
    if (prevLoc === undefined) delete globalThis.location; else globalThis.location = prevLoc;
    if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
  }
});

test('wateryDisponible habilita WateryJS en WebGPU nativo y lo desactiva fuera de WebGPU', async () => {
  const { wateryDisponible } = await cargar('js/lago-wateryjs.js');
  assert.strictEqual(
    wateryDisponible({ isWebGPURenderer: true, backend: { isWebGPUBackend: true } }),
    true,
    'debe activar agua realista en WebGPURenderer nativo'
  );
  assert.strictEqual(
    wateryDisponible({ isWebGPURenderer: true, backend: { isWebGPUBackend: false } }),
    false,
    'debe desactivar agua realista si no es backend WebGPU nativo'
  );
  assert.strictEqual(wateryDisponible(null), false, 'renderer nulo no admite WateryJS');
});

