// Texturas reales del suelo y de los caminos, en una sola textura por capas (DataArrayTexture):
//   - celdas del atlas de terreno de ambientCG (assets/terreno/celda-NN.webp, CC0; tools/preparar-celdas-suelo.mjs)
//   - fotos de la biblioteca del Creador de Pueblos (assets/texturas/suelo/…) para caminos y baldosa
// El terreno mezcla las capas con un «mapa de mezcla» (pesos por punto de la rejilla, filtrados para que las
// transiciones sean suaves) y los caminos llevan su capa por vértice. Se repiten en metros y se muestrean dos veces
// a escalas distintas para que no se note la repetición.
import { cantidadDetalle, calva, bosquesConHojas, hojarasca, firmaDetalle } from './detalle-suelo.js';
import * as THREE from 'three/webgpu';
import {
  Fn, If, Loop, Break, Continue, Discard, struct, array,
  float, int, vec2, vec3, vec4, ivec2, mat2,
  uniform, texture, varying, attribute, uv,
  positionWorld, normalWorldGeometry, normalViewGeometry, cameraPosition, cameraViewMatrix, output,
  dFdx, dFdy, abs, dot, cross, normalize, length, floor, fract,
  sqrt, sin, cos, pow, min, max, clamp, mix, smoothstep, sign,
  transformNormalToView
} from 'three/tsl';
import { uniformArrayCompat, aLinealTSL } from './tsl-ayuda.js';

const E = window.Escenario;
const rutaMundos = r => (typeof r === 'string' && r && !/^([a-z][a-z0-9+.-]*:|\/)/i.test(r) ? (globalThis.MUNDOS_BASE || '') : '') + r; // MUNDOS_BASE: carpeta de esta copia (p. ej. 'vendor/mundos/')

// Fuentes de cada capa: { hd: 'nombre' } (512px PBR + mapa normal), { roca: 'nombre' }, { atlas: celda } o { foto: 'grupo/tNN' }
export const CAPAS = [
  { hd: 'hierba' },      // 0 hierba HD
  { hd: 'hierba_seca' }, // 1 hierba seca HD
  { hd: 'tierra' },      // 2 tierra HD
  { roca: 'granito' },   // 3 roca HD
  { atlas: 41 },         // 4 arena
  { atlas: 90 },         // 5 nieve
  { atlas: 79 },         // 6 asfalto
  { atlas: 25 },         // 7 barro
  { hd: 'grava' },       // 8 grava HD
  { hd: 'musgo' },       // 9 musgo HD
  { atlas: 63 },         // 10 ceniza
  { hd: 'hielo' },       // 11 hielo HD
  { hd: 'camino_adoquin' }, // 12 baldosa / adoquín HD
  { hd: 'camino_grava' }, // 13 camino de grava HD: guijarros sueltos
  { hd: 'tierra' },      // 14 camino de tierra HD
  { hd: 'camino_losas' }, // 15 empedrado HD: losas grandes e irregulares
  // 16–22: rocas HD con mapa normal PBR (assets/rocas/, las mismas que las rocas 3D): paredes, riscos y cumbres
  { roca: 'granito' }, { roca: 'gris' }, { roca: 'musgo' }, { roca: 'estratos' }, { roca: 'ocre' }, { roca: 'oscura' }, { roca: 'nevada' },
  { hd: 'hojarasca' } // 23 hojas caídas bajo los árboles (js/detalle-suelo.js)
];
// Capas de la mezcla del terreno: 6 texturas RGBA = 24 pesos por punto
const CAPAS_MEZCLA = 6;
// Material del suelo (id de Escenario.MATERIALES) → capa
export const CAPA_MATERIAL = { 1: 0, 2: 1, 3: 2, 4: 3, 5: 4, 6: 5, 7: 6, 8: 7, 9: 8, 10: 9, 11: 10, 12: 11, 13: 12, 14: 16, 15: 17, 16: 18, 17: 19, 18: 20, 19: 21, 20: 22 };
// Tipo de camino → capa y metros que ocupa cada repetición de la textura
export const CAPA_CAMINO = { tierra: [14, 4], grava: [13, 3.2], asfalto: [6, 3], piedra: [15, 3.5], arena: [4, 4], barro: [7, 4], nieve: [5, 4], adoquin: [12, 3.2] };
const ESCALA_TERRENO = 4; // m por repetición en el terreno
const GANANCIA_ROCA = { granito: 1.04, gris: 1.06, musgo: 1.08, estratos: 1.04, ocre: 1.06, oscura: 1.18, nevada: 1.04 };
// Rugosidad física base por capa (0..22): hielo/barro/asfalto más suaves, hierba/arena/tierra/roca más mates
const RUGOSIDAD_CAPA = [
  0.88, 0.90, 0.92, 0.84, 0.91, 0.72, 0.66, 0.48, 0.86, 0.88, 0.94, 0.24,
  0.76, 0.86, 0.90, 0.78, 0.82, 0.84, 0.86, 0.82, 0.84, 0.80, 0.78, 0.92
];
// Fuerza del relieve normal por capa (más acusado en rocas, adoquines, grava y caminos de tierra)
const RELIEVE_CAPA = [
  2.2, 2.3, 3.6, 4.4, 2.0, 1.8, 2.2, 2.6, 4.0, 2.8, 3.0, 2.4,
  3.8, 3.8, 4.2, 4.4, 4.6, 4.6, 4.2, 4.8, 4.4, 4.6, 4.6, 3.2
];

function cargarImagen(src) {
  return new Promise((ok, mal) => { const im = new Image(); im.crossOrigin = 'anonymous'; im.onload = () => ok(im); im.onerror = () => mal(new Error('No se pudo cargar ' + src)); im.src = rutaMundos(src); });
}

// Archivos de una capa: { foto, normal } (la normal es opcional: sin ella el relieve sale de la foto)
function archivosCapa(c) {
  if (c.atlas != null) return { foto: 'assets/terreno/celda-' + c.atlas + '.webp' };
  if (c.hd) return { foto: 'assets/texturas/terreno_hd/' + c.hd + '.jpg', normal: 'assets/texturas/terreno_hd/' + c.hd + '_n.jpg' };
  if (c.roca) return { foto: 'assets/rocas/' + c.roca + '.jpg', normal: 'assets/rocas/' + c.roca + '_n.jpg' };
  return { foto: 'assets/texturas/' + c.foto + '.jpg' };
}
// Capas que los shaders muestrean en cualquier mundo: hierba, hierba seca, tierra, grava, musgo y roca
const CAPAS_BASE = [0, 1, 2, 3, 8, 9];

let promesa = null;
// Prepara las texturas una vez: Promise<{ capas: DataArrayTexture (RGB=albedo, A=altura), normales: DataArrayTexture
// (RG=normal, B=roughness, A=AO), pedirCapas(indices), atlasCelda(i) }>
// Se resuelve con las capas básicas; las demás (nieve, hielo, arena, otras rocas…) se descargan con pedirCapas() la
// primera vez que el mundo las usa. Mientras llegan se ven con el color plano del material.
export function cargarSuelos(tam) {
  if (promesa) return promesa;
  tam = tam || 512;
  promesa = (async () => {
    const cv = document.createElement('canvas'); cv.width = cv.height = tam;
    const ctx = cv.getContext('2d', { willReadFrequently: true });
    const tamCapa = tam * tam * 4;
    const datos = new Uint8Array(tamCapa * CAPAS.length);
    const datosNorm = new Uint8Array(tamCapa * CAPAS.length);
    const alturaTmp = new Float32Array(tam * tam);

    // Color plano (y relieve neutro) hasta que llegue la foto
    const plano = new THREE.Color();
    CAPAS.forEach((c, i) => {
      const id = Object.keys(CAPA_MATERIAL).find(k => CAPAS[CAPA_MATERIAL[k]] === c || archivosCapa(CAPAS[CAPA_MATERIAL[k]]).foto === archivosCapa(c).foto);
      const mat = E.MATERIALES.find(m => m.id === +id);
      const hex = plano.set(mat ? mat.color : '#7a8a5a').getHex(THREE.SRGBColorSpace);
      const r = hex >> 16, g = (hex >> 8) & 255, b = hex & 255, rug = Math.round((RUGOSIDAD_CAPA[i] ?? 0.86) * 255);
      new Uint32Array(datos.buffer, i * tamCapa, tam * tam).fill(((128 << 24) | (b << 16) | (g << 8) | r) >>> 0);
      new Uint32Array(datosNorm.buffer, i * tamCapa, tam * tam).fill(((201 << 24) | (rug << 16) | (128 << 8) | 128) >>> 0);
    });

    const pintarCapa = (i, foto, normal) => {
      const c = CAPAS[i];
      ctx.clearRect(0, 0, tam, tam);
      if (c.roca) ctx.filter = 'brightness(' + (GANANCIA_ROCA[c.roca] || 1) + ')';
      ctx.drawImage(foto, 0, 0, tam, tam);
      ctx.filter = 'none';

      const img = ctx.getImageData(0, 0, tam, tam).data;
      const baseOff = i * tamCapa;
      // 1) Calcula mapa de altura normalizado (luminancia + contraste local) y guárdalo en el canal Alpha de uCapas
      let minL = 1, maxL = 0;
      for (let k = 0; k < tam * tam; k++) {
        const o = k * 4;
        const l = (img[o] * 0.299 + img[o + 1] * 0.587 + img[o + 2] * 0.114) / 255;
        alturaTmp[k] = l;
        if (l < minL) minL = l;
        if (l > maxL) maxL = l;
      }
      const invR = 1 / Math.max(0.08, maxL - minL);
      for (let k = 0; k < tam * tam; k++) {
        const o = k * 4;
        const h = Math.max(0, Math.min(1, (alturaTmp[k] - minL) * invR));
        alturaTmp[k] = h;
        datos[baseOff + o] = img[o];
        datos[baseOff + o + 1] = img[o + 1];
        datos[baseOff + o + 2] = img[o + 2];
        datos[baseOff + o + 3] = Math.round(h * 255); // canal A = altura para height-blending
      }

      // 2) Empaqueta PBR (R=normalX, G=normalY, B=roughness, A=AO de cavidad) en datosNorm
      let normReal = null;
      if (normal) {
        ctx.clearRect(0, 0, tam, tam);
        ctx.drawImage(normal, 0, 0, tam, tam);
        normReal = ctx.getImageData(0, 0, tam, tam).data;
      }
      const roughBase = RUGOSIDAD_CAPA[i] != null ? RUGOSIDAD_CAPA[i] : 0.86;
      const fuerza = RELIEVE_CAPA[i] != null ? RELIEVE_CAPA[i] : 2.8;
      const hAt = (x, y) => alturaTmp[((y + tam) % tam) * tam + ((x + tam) % tam)];

      for (let y = 0; y < tam; y++) {
        for (let x = 0; x < tam; x++) {
          const k = y * tam + x, o = k * 4;
          const h = alturaTmp[k];
          let nxB, nyB;
          if (normReal) {
            nxB = normReal[o];
            nyB = normReal[o + 1];
          } else {
            const tl = hAt(x - 1, y - 1), t = hAt(x, y - 1), tr = hAt(x + 1, y - 1);
            const l = hAt(x - 1, y), r = hAt(x + 1, y);
            const bl = hAt(x - 1, y + 1), b = hAt(x, y + 1), br = hAt(x + 1, y + 1);
            const dx = (tr + 2 * r + br) - (tl + 2 * l + bl);
            const dy = (bl + 2 * b + br) - (tl + 2 * t + tr);
            const nx = -dx * fuerza, ny = dy * fuerza, nz = 1.0;
            const inv = 1 / Math.hypot(nx, ny, nz);
            nxB = Math.round((nx * inv * 0.5 + 0.5) * 255);
            nyB = Math.round((ny * inv * 0.5 + 0.5) * 255);
          }
          // Rugosidad modulada por micro-relieve (cavidades más mates, crestas ligeramente más pulidas)
          const rough = Math.max(0.22, Math.min(0.99, roughBase + (0.5 - h) * 0.22));
          // AO de cavidad derivado de la altura local
          const ao = Math.max(0.42, Math.min(1.0, 0.58 + h * 0.42));
          datosNorm[baseOff + o] = nxB;
          datosNorm[baseOff + o + 1] = nyB;
          datosNorm[baseOff + o + 2] = Math.round(rough * 255);
          datosNorm[baseOff + o + 3] = Math.round(ao * 255);
        }
      }
    };

    const crearArrayTex = (arr, aniso) => {
      const t = new THREE.DataArrayTexture(arr, tam, tam, CAPAS.length);
      t.format = THREE.RGBAFormat; t.type = THREE.UnsignedByteType;
      t.wrapS = t.wrapT = THREE.RepeatWrapping;
      t.minFilter = THREE.LinearMipmapLinearFilter; t.magFilter = THREE.LinearFilter;
      t.generateMipmaps = true; t.anisotropy = aniso;
      t.colorSpace = THREE.NoColorSpace;
      t.needsUpdate = true;
      return t;
    };
    const tex = crearArrayTex(datos, 2);
    const texNorm = crearArrayTex(datosNorm, 1);

    // Descarga las capas que falten. Las que comparten foto (tierra del suelo y de los caminos) llegan juntas, y cada
    // tanda sube la textura a la tarjeta una sola vez.
    const pedidas = new Map(); // foto → promesa
    let enCurso = 0;
    const pedirCapas = async (indices, exigir) => {
      enCurso++;
      try {
        const nuevas = [], espera = [];
        for (const i of indices) {
          if (!CAPAS[i]) continue;
          const { foto, normal } = archivosCapa(CAPAS[i]);
          if (pedidas.has(foto)) { espera.push(pedidas.get(foto)); continue; }
          const p = Promise.all([cargarImagen(foto), normal ? cargarImagen(normal).catch(() => null) : null]);
          pedidas.set(foto, p); espera.push(p);
          nuevas.push([foto, p]);
        }
        let pintadas = 0;
        for (const [foto, p] of nuevas) {
          try {
            const [im, nor] = await p;
            CAPAS.forEach((c, i) => { if (archivosCapa(c).foto === foto) pintarCapa(i, im, nor); });
            pintadas++;
          } catch (e) {
            pedidas.delete(foto); // se podrá reintentar
            if (exigir) throw e;
            console.warn('Textura del suelo:', e.message);
          }
        }
        if (pintadas) { tex.needsUpdate = true; texNorm.needsUpdate = true; }
        await Promise.allSettled(espera);
      } finally {
        enCurso--;
      }
    };
    await pedirCapas(CAPAS_BASE, true);

    // Una celda del atlas como textura suelta (islotes): se rellena al llegar la imagen
    const cacheCelda = {};
    const atlasCelda = i => {
      if (cacheCelda[i]) return cacheCelda[i];
      const t = new THREE.TextureLoader().load(rutaMundos(archivosCapa({ atlas: i }).foto));
      t.wrapS = t.wrapT = THREE.RepeatWrapping; t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 4;
      return (cacheCelda[i] = t);
    };
    return { capas: tex, normales: texNorm, pedirCapas, atlasCelda, get cargando() { return enCurso; } };
  })();
  promesa.catch(e => { console.warn('Texturas del suelo:', e); promesa = null; });
  return promesa;
}

// Ruido de los shaders del suelo: 256 × 256 casillas al azar; cada texel guarda su valor y los de las casillas de al lado
// (derecha, abajo, diagonal). Una lectura en vez de cuatro senos por píxel, e igual en todas las gráficas.
let ruido = null;
export function texturaRuido() {
  if (ruido) return ruido;
  const N = 256, azar = new Uint8Array(N * N), datos = new Uint8Array(N * N * 4);
  let s = 20261223;
  for (let i = 0; i < azar.length; i++) { s = Math.imul(s ^ (s >>> 15), 2246822519) + 0x9e3779b9 | 0; azar[i] = (s ^ (s >>> 13)) >>> 11 & 255; }
  const en = (x, y) => azar[(y & 255) * N + (x & 255)];
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) datos.set([en(x, y), en(x + 1, y), en(x, y + 1), en(x + 1, y + 1)], (y * N + x) * 4);
  ruido = new THREE.DataTexture(datos, N, N, THREE.RGBAFormat); // vecino más próximo y sin mipmaps: lo interpola el shader
  ruido.needsUpdate = true;
  return ruido;
}

// Trozo de GLSL común: mezcla dos escalas UV distintas mediante ruido orgánico (rompe la repetición visual)
const GLSL_CAPA = /* glsl */`
  uniform highp sampler2DArray uCapas;
  uniform highp sampler2DArray uCapasNorm;
  vec3 aLineal(vec3 c) { return pow(c, vec3(2.2)); }
  uniform highp sampler2D uRuido; // js/suelos.js, texturaRuido: las cuatro esquinas de cada casilla en una sola lectura
  float ruidoSuelo(vec2 p) {
    vec2 i = floor(p), f = p - i; f = f * f * (3.0 - 2.0 * f);
    vec4 h = texelFetch(uRuido, ivec2(i) & 255, 0);
    return mix(mix(h.x, h.y, f.x), mix(h.z, h.w, f.x), f.y);
  }
  // Pendiente del ruido en p (cuánto cambia por casilla en cada eje)
  vec2 pendienteRuido(vec2 p) {
    vec2 i = floor(p), f = p - i, s = f * f * (3.0 - 2.0 * f), d = 6.0 * f * (1.0 - f);
    vec4 h = texelFetch(uRuido, ivec2(i) & 255, 0);
    return d * vec2(mix(h.y - h.x, h.w - h.z, s.y), mix(h.z - h.x, h.w - h.y, s.x));
  }
  float fbmSuelo(vec2 p) {
    return ruidoSuelo(p) * 0.62 + ruidoSuelo(p * 2.13 + vec2(7.3, 13.1)) * 0.38;
  }
  // Metros reales que abarca cada foto frente a los 4 m de la escala general: sin esto saldrían briznas y piedras gigantes.
  // 0 hierba 1,5 m · 1 hierba seca 2 m · 2 y 14 tierra 2 m · 8 grava 3 m · 9 musgo 2 m · 12 adoquín 2,5 m · 13 grava de camino 0,95 m
  float escalaCapa(float capa) {
    if (capa < 0.5) return 2.6;
    if (capa < 2.5 || abs(capa - 9.0) < 0.5 || abs(capa - 14.0) < 0.5) return 2.0;
    if (abs(capa - 13.0) < 0.5) return 3.4;
    return abs(capa - 8.0) < 0.5 ? 1.33 : abs(capa - 12.0) < 0.5 ? 1.6 : 1.0;
  }
  // Dos escalas de la misma capa, mezcladas con ruido: dónde se lee la segunda y cuánto pesa
  void rupturaCapa(vec2 uv, out vec2 uv2, out mat2 giro, out float peso) {
    giro = mat2(0.8, -0.6, 0.6, 0.8);
    vec2 warp = (vec2(ruidoSuelo(uv * 0.19 + 3.1), ruidoSuelo(uv * 0.19 - 8.7)) - 0.5) * 0.42;
    uv2 = giro * (uv * 0.31 + warp) + vec2(0.37, 0.19);
    peso = mix(0.16, 0.84, smoothstep(0.18, 0.82, fbmSuelo(uv * 0.22 + vec2(5.4, -2.9))));
  }
  vec4 muestraCapaH(float capa, vec2 uv, vec2 dx, vec2 dy, float ruptura) {
    float eC = escalaCapa(capa); uv *= eC; dx *= eC; dy *= eC;
    vec4 a = textureGrad(uCapas, vec3(uv, capa), dx, dy);
    if (ruptura < 0.5) return vec4(aLineal(a.rgb), a.a);
    vec2 uv2; mat2 giro; float peso;
    rupturaCapa(uv, uv2, giro, peso);
    a = mix(a, textureGrad(uCapas, vec3(uv2, capa), giro * dx * 0.31, giro * dy * 0.31), peso);
    return vec4(aLineal(a.rgb), a.a);
  }
  // Color + altura y relieve (RG normal, B rugosidad, A oclusión) de una capa: comparten sitio y mezcla, que es lo caro
  void muestraCompleta(float capa, vec2 uv, vec2 dx, vec2 dy, float ruptura, bool conRelieve, out vec4 ch, out vec4 np) {
    float eC = escalaCapa(capa); uv *= eC; dx *= eC; dy *= eC;
    if (abs(capa - 12.0) < 0.5 || abs(capa - 15.0) < 0.5) ruptura = 0.0; // piedras colocadas: dos escalas mezcladas las emborronan
    // Vistas de refilón, cada lectura con el filtro completo cuesta como cuatro. Se deja en la foto principal; el relieve
    // usa la mitad y la segunda escala, que es borrosa de por sí, uno sencillo
    float lx = length(dx), ly = length(dy), mayor = max(max(lx, ly), 1e-7);
    ch = textureGrad(uCapas, vec3(uv, capa), dx, dy);
    np = vec4(0.0);
    bool cerca = mayor < 0.4; // más lejos el relieve ya es un promedio: basta la segunda escala
    if (conRelieve && (cerca || ruptura < 0.5)) {
      float medio = mayor * 0.5;
      np = textureGrad(uCapasNorm, vec3(uv, capa), dx * max(1.0, medio / max(lx, 1e-7)), dy * max(1.0, medio / max(ly, 1e-7)));
    }
    if (ruptura >= 0.5) {
      vec2 uv2; mat2 giro; float peso;
      rupturaCapa(uv, uv2, giro, peso);
      float g = max(sqrt(lx * ly), mayor * 0.5) * 0.31;
      if (abs(capa - 13.0) < 0.5) { uv2 = giro * uv * 0.83 + vec2(0.37, 0.19); g *= 2.7; peso = smoothstep(0.35, 0.65, peso); } // guijarros: girados, del mismo tamaño
      ch = mix(ch, textureGrad(uCapas, vec3(uv2, capa), vec2(g, 0.0), vec2(0.0, g)), peso);
      if (conRelieve) np = mix(np, textureGrad(uCapasNorm, vec3(uv2, capa), vec2(g, 0.0), vec2(0.0, g)), cerca ? peso : 1.0);
    }
    ch.rgb = aLineal(ch.rgb);
  }
  vec3 muestraCapa(float capa, vec2 uv, vec2 dx, vec2 dy, float ruptura) {
    return muestraCapaH(capa, uv, dx, dy, ruptura).rgb;
  }`;

// --- Terreno: mapa de mezcla (6 capas RGBA = 24 pesos por punto de la rejilla) ---
// Índice espacial 5×5 por celda: R = máscara de 6 bits de rebanadas activas (0..63), G = capa única + 1 (1..24) o 0 si mezcla.
// Inicializado conservadoramente (63, 0) para mantener retrocompatibilidad si un caller no pasa por actualizarMezcla().
export function asegurarIndiceMezcla(mezcla) {
  const r = mezcla && mezcla.image ? mezcla.image.width : 1;
  if (mezcla && mezcla.userData && mezcla.userData.indice && mezcla.userData.indice.image && mezcla.userData.indice.image.width === r) {
    return mezcla.userData.indice;
  }
  const datos = new Uint8Array(r * r * 4);
  for (let o = 0; o < datos.length; o += 4) {
    datos[o] = 63;
    datos[o + 1] = 0;
    datos[o + 2] = 0;
    datos[o + 3] = 255;
  }
  const tex = new THREE.DataTexture(datos, r, r, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.minFilter = tex.magFilter = THREE.NearestFilter;
  tex.generateMipmaps = false;
  tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.colorSpace = THREE.NoColorSpace;
  tex.needsUpdate = true;
  if (mezcla) {
    mezcla.userData = mezcla.userData || {};
    mezcla.userData.indice = tex;
  }
  return tex;
}

export function crearMezcla(res) {
  const datos = new Uint8Array(res * res * 4 * CAPAS_MEZCLA);
  const t = new THREE.DataArrayTexture(datos, res, res, CAPAS_MEZCLA);
  t.format = THREE.RGBAFormat; t.type = THREE.UnsignedByteType;
  t.minFilter = t.magFilter = THREE.LinearFilter; t.generateMipmaps = false;
  t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
  t.needsUpdate = true;
  t.userData.capas = new Set(); // capas con algún peso: las que hay que tener descargadas
  asegurarIndiceMezcla(t);
  return t;
}
// Escribe en la mezcla el material de cada punto de la región (uno de los 24 canales a 255)
const SIN_DETALLE = new Set([3, 7, 8, 9, 13]); // tierra de las sendas, asfalto, barro, grava, baldosa
function _hash2M(ix, iz) {
  let h = Math.imul(ix | 0, 374761393) ^ Math.imul(iz | 0, 668265263);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}
function _ruidoMezcla(x, z) {
  const ix = Math.floor(x), iz = Math.floor(z);
  let fx = x - ix, fz = z - iz;
  fx = fx * fx * (3 - 2 * fx);
  fz = fz * fz * (3 - 2 * fz);
  const a = _hash2M(ix, iz), b = _hash2M(ix + 1, iz);
  const c = _hash2M(ix, iz + 1), d = _hash2M(ix + 1, iz + 1);
  return (a + (b - a) * fx) * (1 - fz) + (c + (d - c) * fx) * fz;
}

// Materiales que en la naturaleza no acaban en una raya: hierbas, roca, arena, nieve, musgo, ceniza y las piedras
const NATURAL = new Set([1, 2, 4, 5, 6, 10, 11, 14, 15, 16, 17, 18, 19, 20]), VERDE = new Set([1, 2, 10]);
const TRANSICION = 3; // m que entra un suelo en el de al lado, a lenguas
// Mezcla en el límite entre dos suelos automáticos: [[material, peso 0–255], …], o null si alrededor todo es igual.
// matEn(i, j) → material, o 0 si está pintado a mano (eso no se toca: conserva su borde)
export function mezclaBorde(matEn, i, j, p, x, z, pendiente) {
  const mat = matEn(i, j), R = Math.max(2, Math.round(TRANSICION / p));
  if (!NATURAL.has(mat)) return null;
  let igual = true;
  for (let a = -R; a <= R && igual; a += R) for (let b = -R; b <= R; b += R) if (matEn(i + a, j + b) !== mat) { igual = false; break; }
  if (igual) return null;
  const A = Math.max(TRANSICION, p * 1.6) * 2.6;
  const dx = (_ruidoMezcla(x * 0.17 + 3.1, z * 0.17 - 8.7) * 0.62 + _ruidoMezcla(x * 0.52 - 4.4, z * 0.52 + 1.9) * 0.38 - 0.5) * A;
  const dz = (_ruidoMezcla(x * 0.17 - 21.3, z * 0.17 + 14.2) * 0.62 + _ruidoMezcla(x * 0.52 + 9.6, z * 0.52 - 7.3) * 0.38 - 0.5) * A;
  const pesos = new Map(), aro = Math.max(0.7, 1.1 / p);
  for (let k = 0; k < 4; k++) {
    const a = k * Math.PI / 2 + 0.6;
    let m = matEn(Math.round(i + dx / p + Math.cos(a) * aro), Math.round(j + dz / p + Math.sin(a) * aro));
    if (!NATURAL.has(m) || (pendiente > 1.05 && VERDE.has(m))) m = mat; // en la pared no crece un prado
    pesos.set(m, Math.min(255, (pesos.get(m) || 0) + 64));
  }
  return [...pesos];
}

const CAPA_HOJAS = 23, CON_CALVAS = new Set([1, 2]), CON_HOJAS = new Set([1, 2, 3, 10]);
export function actualizarMezcla(mezcla, esc, reg, rango) {
  const t = esc.terreno, r = t.res, d = mezcla.image.data, capa = r * r * 4, h = t.alturas, p = E.paso(esc);
  const usadas = mezcla.userData.capas || (mezcla.userData.capas = new Set());
  const pon = (k, ci, w) => { usadas.add(ci); const o = (ci >> 2) * capa + k * 4 + (ci & 3); d[o] = Math.min(255, d[o] + w); };
  const CAPA_TIERRA = CAPA_MATERIAL[3], CAPA_GRAVA = CAPA_MATERIAL[9], CAPA_SECA = CAPA_MATERIAL[2];
  // Con el borde irregular, lo que se retoca cambia también a sus vecinos
  const M = Math.max(4, Math.ceil(TRANSICION * 2 / p));
  reg = { i0: Math.max(0, reg.i0 - M), i1: Math.min(r - 1, reg.i1 + M), j0: Math.max(0, reg.j0 - M), j1: Math.min(r - 1, reg.j1 + M) };
  const g0 = Math.max(0, reg.i0 - M), g1 = Math.min(r - 1, reg.i1 + M), f0 = Math.max(0, reg.j0 - M), f1 = Math.min(r - 1, reg.j1 + M), gw = g1 - g0 + 1;
  const auto = new Uint8Array(gw * (f1 - f0 + 1));
  for (let j = f0; j <= f1; j++) for (let i = g0; i <= g1; i++) if (!t.materiales[j * r + i]) auto[(j - f0) * gw + i - g0] = E.materialEn(esc, i, j, rango);
  const matEn = (i, j) => auto[(Math.max(f0, Math.min(f1, j)) - f0) * gw + Math.max(g0, Math.min(g1, i)) - g0];
  // Calvas de tierra en el prado (no en césped segado) y hojas bajo los árboles
  const detalle = cantidadDetalle(esc), dCalva = (t.hierbaAlto || 1) < 0.6 ? 0 : detalle, bosques = bosquesConHojas(esc), agua = t.agua && t.agua.activa ? t.agua.nivel + 0.3 : -Infinity;
  const cubre = (k, w, ...capas) => { for (let o = k * 4, c = 0; c < CAPAS_MEZCLA; c++, o += capa) for (let q = 0; q < 4; q++) d[o + q] = Math.round(d[o + q] * (1 - w)); for (const [ci, f] of capas) pon(k, ci, Math.round(255 * w * f)); };
  if (reg.i0 === 0 && reg.j0 === 0 && reg.i1 === r - 1 && reg.j1 === r - 1) mezcla.userData.firma = firmaDetalle(esc);
  for (let j = reg.j0; j <= reg.j1; j++) for (let i = reg.i0; i <= reg.i1; i++) {
    const k = j * r + i;
    for (let c = 0; c < CAPAS_MEZCLA; c++) { const o = c * capa + k * 4; d[o] = d[o + 1] = d[o + 2] = d[o + 3] = 0; }
    const mat = t.materiales[k] || matEn(i, j), borde = t.materiales[k] ? null : mezclaBorde(matEn, i, j, p, i * p - t.tam / 2, j * p - t.tam / 2, E.pendienteIdx(esc, i, j));
    if (borde) for (const [m, w] of borde) pon(k, CAPA_MATERIAL[m] ?? 0, w);
    else pon(k, CAPA_MATERIAL[mat] ?? 0, 255);
    if (detalle && !t.materiales[k] && h[k] > agua) {
      const x = i * p - t.tam / 2, z = j * p - t.tam / 2;
      const hojas = bosques.length && CON_HOJAS.has(mat) ? hojarasca(bosques, x, z) : 0, tierra = dCalva && CON_CALVAS.has(mat) ? calva(x, z, dCalva, p) * (1 - hojas) : 0;
      if (tierra > 0.02) cubre(k, tierra * 0.62, [CAPA_TIERRA, 0.5], [CAPA_GRAVA, 0.5]); // a medio peso: el shader la deshace en claros pequeños entre la hierba
      if (hojas > 0.02) cubre(k, hojas, [CAPA_HOJAS, 1]);
    }
    if (SIN_DETALLE.has(mat) || mat >= 14 || i < 3 || j < 3 || i > r - 4 || j > r - 4) continue;
    const s0 = E.pendienteIdx(esc, i, j);
    if (s0 > 0.75) continue;
    let pie = 0, sum = 0, n = 0;
    for (const [a, b] of [[3, 0], [-3, 0], [0, 3], [0, -3], [2, 2], [-2, 2], [2, -2], [-2, -2]]) {
      const kk = (j + b) * r + i + a, dh = h[kk] - h[k];
      if (dh > p * 2.5 && E.pendienteIdx(esc, i + a, j + b) > 0.9) pie = Math.max(pie, Math.min(1, (dh - p * 2.5) / (p * 4)));
      sum += h[kk]; n++;
    }
    if (pie > 0) pon(k, CAPA_GRAVA, Math.round(200 * pie));
    const cresta = h[k] - sum / n;
    if ((mat === 1 || mat === 10) && cresta > 0.3) pon(k, CAPA_SECA, Math.round(Math.min(1, (cresta - 0.3) / 1.2) * 150));
  }

  // Franja orgánica irregular de tierra/gravilla alrededor de caminos (no ríos) y bajo la base de fuentes
  const rw = reg.i1 - reg.i0 + 1, rh = reg.j1 - reg.j0 + 1;
  const pesoTierra = new Float32Array(rw * rh);
  const m0 = -t.tam / 2;
  const xMin = m0 + reg.i0 * p, xMax = m0 + reg.i1 * p;
  const zMin = m0 + reg.j0 * p, zMax = m0 + reg.j1 * p;
  let hayFranja = false;

  const caminos = esc.caminos || [];
  for (let ci = 0; ci < caminos.length; ci++) {
    const c = caminos[ci];
    if (!c || !c.puntos || c.puntos.length < 2 || E.esRio(c)) continue;
    const mu = E.muestrearCamino(c, 2.0);
    if (mu.length < 2) continue;
    const puentes = E.puentesDeCamino ? E.puentesDeCamino(esc, c) : [];
    const halfW = (c.ancho || 4) * 0.5;
    const rMax = halfW + 3.4;
    for (let s = 0; s < mu.length - 1; s++) {
      const a = mu[s], b = mu[s + 1];
      if (puentes.length) {
        const dm = (a.d + b.d) * 0.5;
        if (puentes.some(pt => dm > pt.d0 + 0.4 && dm < pt.d1 - 0.4)) continue;
      }
      const sx0 = Math.min(a.x, b.x) - rMax, sx1 = Math.max(a.x, b.x) + rMax;
      const sz0 = Math.min(a.z, b.z) - rMax, sz1 = Math.max(a.z, b.z) + rMax;
      if (sx1 < xMin || sx0 > xMax || sz1 < zMin || sz0 > zMax) continue;
      const ii0 = Math.max(reg.i0, Math.floor((sx0 - m0) / p));
      const ii1 = Math.min(reg.i1, Math.ceil((sx1 - m0) / p));
      const jj0 = Math.max(reg.j0, Math.floor((sz0 - m0) / p));
      const jj1 = Math.min(reg.j1, Math.ceil((sz1 - m0) / p));
      const abx = b.x - a.x, abz = b.z - a.z;
      const ab2 = Math.max(1e-5, abx * abx + abz * abz);
      for (let j = jj0; j <= jj1; j++) {
        const wz = m0 + j * p;
        const rowOff = (j - reg.j0) * rw;
        for (let i = ii0; i <= ii1; i++) {
          const wx = m0 + i * p;
          const proj = Math.max(0, Math.min(1, ((wx - a.x) * abx + (wz - a.z) * abz) / ab2));
          const dx = wx - (a.x + abx * proj), dz = wz - (a.z + abz * proj);
          const dist = Math.hypot(dx, dz);
          const distBorde = dist - halfW;
          if (distBorde > 3.25) continue;
          const n1 = _ruidoMezcla(wx * 0.24, wz * 0.24);
          const n2 = _ruidoMezcla(wx * 0.62 + 13.7, wz * 0.62 - 8.3);
          const alcance = 1.10 + (n1 * 0.64 + n2 * 0.36) * 2.05;
          if (distBorde >= alcance) continue;
          const u = distBorde <= 0.14 ? 1.0 : Math.max(0, 1 - (distBorde - 0.14) / Math.max(0.35, alcance - 0.14));
          const w = u * u * (3 - 2 * u);
          const idxL = rowOff + (i - reg.i0);
          if (w > pesoTierra[idxL]) { pesoTierra[idxL] = w; hayFranja = true; }
        }
      }
    }
  }

  const elems = esc.elementos || [];
  for (let ei = 0; ei < elems.length; ei++) {
    const el = elems[ei];
    if (!el) continue;
    const esFuente = el.tipo === 'fuente' || (el.tipo === 'monolito' && el.props && el.props.estilo === 'fuente_antigua');
    if (!esFuente) continue;
    const tam = (el.props && el.props.tam != null) ? el.props.tam : 1.2;
    const rBase = 3.05 * tam * (el.escala || 1) * 1.26;
    const rMax = rBase + 3.4;
    if (el.x + rMax < xMin || el.x - rMax > xMax || el.z + rMax < zMin || el.z - rMax > zMax) continue;
    const ii0 = Math.max(reg.i0, Math.floor((el.x - rMax - m0) / p));
    const ii1 = Math.min(reg.i1, Math.ceil((el.x + rMax - m0) / p));
    const jj0 = Math.max(reg.j0, Math.floor((el.z - rMax - m0) / p));
    const jj1 = Math.min(reg.j1, Math.ceil((el.z + rMax - m0) / p));
    for (let j = jj0; j <= jj1; j++) {
      const wz = m0 + j * p;
      const rowOff = (j - reg.j0) * rw;
      for (let i = ii0; i <= ii1; i++) {
        const wx = m0 + i * p;
        const dist = Math.hypot(wx - el.x, wz - el.z);
        const distBorde = dist - rBase * 1.02;
        if (distBorde > 3.25) continue;
        const n1 = _ruidoMezcla(wx * 0.28 + 5.3, wz * 0.28 - 4.1);
        const n2 = _ruidoMezcla(wx * 0.72 - 9.2, wz * 0.72 + 11.4);
        const alcance = 1.20 + (n1 * 0.60 + n2 * 0.40) * 1.95;
        if (distBorde >= alcance) continue;
        const u = distBorde <= 0.20 ? 1.0 : Math.max(0, 1 - (distBorde - 0.20) / Math.max(0.35, alcance - 0.20));
        const w = u * u * (3 - 2 * u);
        const idxL = rowOff + (i - reg.i0);
        if (w > pesoTierra[idxL]) { pesoTierra[idxL] = w; hayFranja = true; }
      }
    }
  }

  if (hayFranja) {
    const aguaActiva = !!(t.agua && t.agua.activa);
    const nivelAgua = aguaActiva ? t.agua.nivel + 0.15 : -Infinity;
    for (let j = reg.j0; j <= reg.j1; j++) {
      const wz = m0 + j * p;
      const rowOff = (j - reg.j0) * rw;
      for (let i = reg.i0; i <= reg.i1; i++) {
        const w = pesoTierra[rowOff + (i - reg.i0)];
        if (w <= 0.02) continue;
        const k = j * r + i;
        if (aguaActiva && h[k] < nivelAgua) continue;
        if (E.pendienteIdx(esc, i, j) > 0.78) continue;
        const wx = m0 + i * p;
        const gMix = _ruidoMezcla(wx * 0.55 - 2.9, wz * 0.55 + 6.7);
        const aten = 1.0 - Math.min(0.92, w * 0.94);
        for (let c = 0; c < CAPAS_MEZCLA; c++) {
          const o = c * capa + k * 4;
          d[o] = Math.round(d[o] * aten);
          d[o + 1] = Math.round(d[o + 1] * aten);
          d[o + 2] = Math.round(d[o + 2] * aten);
          d[o + 3] = Math.round(d[o + 3] * aten);
        }
        pon(k, CAPA_TIERRA, Math.round(255 * w * (0.64 + (1 - gMix) * 0.28)));
        pon(k, CAPA_GRAVA, Math.round(255 * w * (0.24 + gMix * 0.42)));
      }
    }
  }
  const ind = asegurarIndiceMezcla(mezcla);
  const mascaraCelda = (mezcla.userData.mascaraCelda && mezcla.userData.mascaraCelda.length === r * r)
    ? mezcla.userData.mascaraCelda
    : (mezcla.userData.mascaraCelda = new Uint32Array(r * r).fill(0x00ffffff));
  for (let j = reg.j0; j <= reg.j1; j++) {
    for (let i = reg.i0; i <= reg.i1; i++) {
      const k = j * r + i;
      let m24 = 0;
      for (let c = 0; c < CAPAS_MEZCLA; c++) {
        const o = c * capa + k * 4;
        const base = c << 2;
        if (d[o] > 2) m24 |= 1 << base;
        if (d[o + 1] > 2) m24 |= 1 << (base + 1);
        if (d[o + 2] > 2) m24 |= 1 << (base + 2);
        if (d[o + 3] > 2) m24 |= 1 << (base + 3);
      }
      mascaraCelda[k] = m24;
    }
  }
  const indData = ind.image.data;
  const nj0 = Math.max(0, reg.j0 - 2), nj1 = Math.min(r - 1, reg.j1 + 2);
  const ni0 = Math.max(0, reg.i0 - 2), ni1 = Math.min(r - 1, reg.i1 + 2);
  for (let j = nj0; j <= nj1; j++) {
    const bj0 = Math.max(0, j - 2), bj1 = Math.min(r - 1, j + 2);
    for (let i = ni0; i <= ni1; i++) {
      const bi0 = Math.max(0, i - 2), bi1 = Math.min(r - 1, i + 2);
      let or24 = 0;
      for (let jj = bj0; jj <= bj1; jj++) {
        const row = jj * r;
        for (let ii = bi0; ii <= bi1; ii++) or24 |= mascaraCelda[row + ii];
      }
      const s6 = ((or24 & 0xf) ? 1 : 0)
        | ((or24 & 0xf0) ? 2 : 0)
        | ((or24 & 0xf00) ? 4 : 0)
        | ((or24 & 0xf000) ? 8 : 0)
        | ((or24 & 0xf0000) ? 16 : 0)
        | ((or24 & 0xf00000) ? 32 : 0);
      const unico = (or24 !== 0 && (or24 & (or24 - 1)) === 0) ? (32 - Math.clz32(or24)) : 0;
      const o4 = (j * r + i) * 4;
      indData[o4] = s6;
      indData[o4 + 1] = unico;
      indData[o4 + 2] = 0;
      indData[o4 + 3] = 255;
    }
  }
  ind.needsUpdate = true;
  mezcla.needsUpdate = true;
}

// MEJORA 3: Terreno Triplanar PBR completo en TSL (normal + roughness + AO + mezcla por altura / height-blending)
// Compatible con WGSL (WebGPU) y GLSL (WebGLBackend).

const MuestraTSL = struct({ ch: 'vec4', np: 'vec4' });
const TerrenoOutTSL = struct({ col: 'vec3', nPert: 'vec3', nTri: 'vec3', rough: 'float', mojado: 'float' });
const CaminoOutTSL = struct({ col: 'vec3', alfa: 'float', nPert: 'vec2', rough: 'float', pesoTierra: 'float', charco: 'float' });

const GIRO_SUELO = mat2(0.8, -0.6, 0.6, 0.8);
const GIRO_INV_SUELO = mat2(0.8, 0.6, -0.6, 0.8);

// Funciones puras a nivel de módulo: Three.js r187 cachea fn.code por (backend, shaderNode) en _functionNodeCache,
// así que solo los helpers sin uniforms/texturas capturados pueden llevar .setLayout() sin provocar nodeUniformN sin declarar.
const hashSuelo = Fn(([pIn]) => {
  const p = fract(pIn.mul(vec2(0.1031, 0.1030))).toVar();
  const p3 = vec3(p.x, p.y, p.x).toVar();
  p3.addAssign(dot(p3, p3.yzx.add(33.33)));
  return fract(p3.x.add(p3.y).mul(p3.z));
}).setLayout({ name: 'hashSuelo', type: 'float', inputs: [{ name: 'pIn', type: 'vec2' }] });

const ruidoSuelo = Fn(([p]) => {
  const i = floor(p);
  const f = p.sub(i).toVar();
  f.assign(f.mul(f).mul(float(3.0).sub(f.mul(2.0))));
  const a = hashSuelo(i);
  const b = hashSuelo(i.add(vec2(1.0, 0.0)));
  const c = hashSuelo(i.add(vec2(0.0, 1.0)));
  const d = hashSuelo(i.add(vec2(1.0, 1.0)));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}).setLayout({ name: 'ruidoSuelo', type: 'float', inputs: [{ name: 'p', type: 'vec2' }] });

const pendienteRuido = Fn(([p]) => {
  const i = floor(p);
  const f = p.sub(i);
  const s = f.mul(f).mul(float(3.0).sub(f.mul(2.0)));
  const d = f.mul(6.0).mul(float(1.0).sub(f));
  const a = hashSuelo(i);
  const b = hashSuelo(i.add(vec2(1.0, 0.0)));
  const c = hashSuelo(i.add(vec2(0.0, 1.0)));
  const e = hashSuelo(i.add(vec2(1.0, 1.0)));
  return d.mul(vec2(mix(b.sub(a), e.sub(c), s.y), mix(c.sub(a), e.sub(b), s.x)));
}).setLayout({ name: 'pendienteRuido', type: 'vec2', inputs: [{ name: 'p', type: 'vec2' }] });

const fbmSuelo = Fn(([p]) => {
  return ruidoSuelo(p).mul(0.62).add(ruidoSuelo(p.mul(2.13).add(vec2(7.3, 13.1))).mul(0.38));
}).setLayout({ name: 'fbmSuelo', type: 'float', inputs: [{ name: 'p', type: 'vec2' }] });

const escalaCapa = Fn(([capa]) => {
  const r = float(1.0).toVar();
  If(capa.lessThan(0.5), () => { r.assign(2.6); })
    .ElseIf(capa.lessThan(2.5).or(abs(capa.sub(9.0)).lessThan(0.5)).or(abs(capa.sub(14.0)).lessThan(0.5)), () => { r.assign(2.0); })
    .ElseIf(abs(capa.sub(13.0)).lessThan(0.5), () => { r.assign(3.4); })
    .ElseIf(abs(capa.sub(8.0)).lessThan(0.5), () => { r.assign(1.33); })
    .ElseIf(abs(capa.sub(12.0)).lessThan(0.5), () => { r.assign(1.6); });
  return r;
}).setLayout({ name: 'escalaCapa', type: 'float', inputs: [{ name: 'capa', type: 'float' }] });

const rupturaCapa = Fn(([uvIn]) => {
  const n1 = ruidoSuelo(uvIn.mul(0.19).add(3.1));
  const n2 = ruidoSuelo(uvIn.mul(0.22).add(vec2(5.4, -2.9)));
  const warp = vec2(n1, n2).sub(0.5).mul(0.42);
  const uv2 = GIRO_SUELO.mul(uvIn.mul(0.31).add(warp)).add(vec2(0.37, 0.19));
  const peso = mix(0.16, 0.84, smoothstep(0.18, 0.82, n2));
  return vec3(uv2, peso);
}).setLayout({ name: 'rupturaCapa', type: 'vec3', inputs: [{ name: 'uvIn', type: 'vec2' }] });

const top2Paso = Fn(([topIn, idx, wVal]) => {
  const r = topIn.toVar();
  If(wVal.greaterThan(r.y), () => {
    r.assign(vec4(idx, wVal, r.x, r.y));
  }).ElseIf(wVal.greaterThan(r.w), () => {
    r.assign(vec4(r.x, r.y, idx, wVal));
  });
  return r;
}).setLayout({
  name: 'top2Paso',
  type: 'vec4',
  inputs: [{ name: 'topIn', type: 'vec4' }, { name: 'idx', type: 'float' }, { name: 'wVal', type: 'float' }]
});

const top2Grupo = Fn(([topIn, baseIdx, v]) => {
  const r = top2Paso(topIn, baseIdx, v.x).toVar();
  r.assign(top2Paso(r, baseIdx.add(1.0), v.y));
  r.assign(top2Paso(r, baseIdx.add(2.0), v.z));
  r.assign(top2Paso(r, baseIdx.add(3.0), v.w));
  return r;
}).setLayout({
  name: 'top2Grupo',
  type: 'vec4',
  inputs: [{ name: 'topIn', type: 'vec4' }, { name: 'baseIdx', type: 'float' }, { name: 'v', type: 'vec4' }]
});

const pesoGrupo4 = Fn(([cU, base]) => {
  return vec4(
    abs(cU.sub(base)).lessThan(0.5).select(float(1.0), float(0.0)),
    abs(cU.sub(base.add(1.0))).lessThan(0.5).select(float(1.0), float(0.0)),
    abs(cU.sub(base.add(2.0))).lessThan(0.5).select(float(1.0), float(0.0)),
    abs(cU.sub(base.add(3.0))).lessThan(0.5).select(float(1.0), float(0.0))
  );
}).setLayout({
  name: 'pesoGrupo4',
  type: 'vec4',
  inputs: [{ name: 'cU', type: 'float' }, { name: 'base', type: 'float' }]
});

function crearHelpersSuelo(uCapasNode, uCapasNormNode, _uRuidoNode) {
  const sampleCapasGrad = (texArr, uvCoord, capa, dx, dy) =>
    texArr.sample(uvCoord).depth(capa).grad(dx, dy);

  const muestraCapaH = Fn(([capa, uvIn, dxIn, dyIn, ruptura]) => {
    const eC = escalaCapa(capa);
    const uvS = uvIn.mul(eC);
    const dx = dxIn.mul(eC);
    const dy = dyIn.mul(eC);
    const a = sampleCapasGrad(uCapasNode, uvS, capa, dx, dy).toVar();
    If(ruptura.greaterThanEqual(0.5), () => {
      const rup = rupturaCapa(uvS);
      const a2 = sampleCapasGrad(uCapasNode, rup.xy, capa, GIRO_SUELO.mul(dx).mul(0.31), GIRO_SUELO.mul(dy).mul(0.31));
      a.assign(mix(a, a2, rup.z));
    });
    return vec4(aLinealTSL(a.rgb), a.a);
  });

  const muestraCapa = (capa, uvIn, dxIn, dyIn, ruptura) =>
    muestraCapaH(capa, uvIn, dxIn, dyIn, ruptura).rgb;

  const muestraCompleta = Fn(([capa, uvIn, dxIn, dyIn, rupturaIn, conRelieve]) => {
    const eC = escalaCapa(capa);
    const uvS = uvIn.mul(eC);
    const dx = dxIn.mul(eC);
    const dy = dyIn.mul(eC);
    const ruptura = rupturaIn.toVar();
    If(abs(capa.sub(12.0)).lessThan(0.5).or(abs(capa.sub(15.0)).lessThan(0.5)), () => {
      ruptura.assign(0.0);
    });
    const lx = length(dx);
    const ly = length(dy);
    const mayor = max(max(lx, ly), 1e-7);
    const ch = sampleCapasGrad(uCapasNode, uvS, capa, dx, dy).toVar();
    const np = vec4(0.5, 0.5, 0.92, 1.0).toVar();
    const cerca = mayor.lessThan(0.28);
    If(conRelieve.greaterThan(0.5).and(cerca), () => {
      const medio = mayor.mul(0.5);
      const dxN = dx.mul(max(1.0, medio.div(max(lx, 1e-7))));
      const dyN = dy.mul(max(1.0, medio.div(max(ly, 1e-7))));
      np.assign(sampleCapasGrad(uCapasNormNode, uvS, capa, dxN, dyN));
    });
    If(ruptura.greaterThanEqual(0.5), () => {
      const rup = rupturaCapa(uvS);
      const uv2 = rup.xy.toVar();
      const peso = rup.z.toVar();
      const g = max(sqrt(lx.mul(ly)), mayor.mul(0.5)).mul(0.31).toVar();
      If(abs(capa.sub(13.0)).lessThan(0.5), () => {
        uv2.assign(GIRO_SUELO.mul(uvS).mul(0.83).add(vec2(0.37, 0.19)));
        g.mulAssign(2.7);
        peso.assign(smoothstep(0.35, 0.65, peso));
      });
      ch.assign(mix(ch, sampleCapasGrad(uCapasNode, uv2, capa, vec2(g, 0.0), vec2(0.0, g)), peso));
    });
    return MuestraTSL(vec4(aLinealTSL(ch.rgb), ch.a), np);
  });

  const rocaMojada = (uMojadaArr) => Fn(([p]) => {
    const m = float(0.0).toVar();
    Loop({ start: 0, end: MAX_MOJADAS, type: 'int', condition: '<' }, ({ i }) => {
      const c = uMojadaArr.element(i);
      const baja = c.w.sub(p.y);
      const d = length(p.xz.sub(c.xy));
      If(c.w.lessThan(-9e4).or(baja.lessThan(-1.5)).or(d.greaterThan(c.z.mul(2.2))), () => {
        Continue();
      });
      const r = c.z.mul(float(0.75).add(clamp(baja.div(14.0), 0.0, 1.0).mul(0.30)))
        .add(ruidoSuelo(vec2(p.x.add(p.z).mul(0.8), p.y.mul(0.07))).sub(0.5).mul(c.z.mul(0.75)));
      m.assign(max(m, float(1.0).sub(smoothstep(r.mul(0.72), r.mul(1.12), d)).mul(smoothstep(-1.5, 1.0, baja))));
    });
    return m;
  });

  return { ruidoSuelo, pendienteRuido, fbmSuelo, muestraCapaH, muestraCapa, muestraCompleta, rocaMojada };
}

function cloudShadowTSL(u, p) {
  const v = p.sub(u.cloudCentre);
  const uvC = vec2(dot(v, u.cloudAxisU), dot(v, u.cloudAxisV));
  const nearGrid = float(1.0).sub(smoothstep(0.428, 0.495, max(abs(uvC.x), abs(uvC.y))));
  return u.cloudStrength.mul(nearGrid).mul(u.cloudShadeMap.sample(uvC.add(0.5)).level(0.65).r);
}

// opts: { calidad, montes, sombraArboles: vegetacion.sombras (js/vegetacion.js), compartidos, propios }
let sinHuella = null;
// Roca mojada alrededor de las cascadas: 0 seca … 1 empapada. Baja a chorretones, más ancha cuanto más abajo
export const MAX_MOJADAS = 4;

function comoTexNode(v, defecto) {
  if (v && v.isTextureNode) return v;
  return texture((v && v.value) || defecto);
}
function comoUniformNode(v, defecto) {
  if (v && v.isNode) return v;
  return uniform(v && v.value != null ? v.value : defecto);
}

export function materialTerreno(suelos, mezcla, esc, opts) {
  if (!sinHuella) { sinHuella = new THREE.DataTexture(new Uint8Array(1), 1, 1, THREE.RedFormat); sinHuella.minFilter = sinHuella.magFilter = THREE.LinearFilter; sinHuella.generateMipmaps = false; sinHuella.needsUpdate = true; }
  const comp = (opts && opts.compartidos) || null;
  const propios = (opts && opts.propios) || new Set(['uMezcla', 'uIndiceMezcla', 'uTam', 'uRes']);
  const usar = (k, crear) => (comp && !propios.has(k) && comp[k] ? comp[k] : crear());

  const arb = (opts && opts.sombraArboles) || { uArbHuella: { value: null }, uArb: { value: new THREE.Vector3() } };
  if (arb.uArbHuella && !arb.uArbHuella.value) arb.uArbHuella.value = sinHuella;
  const baja = opts && opts.calidad === 'baja';

  const uArbHuella = usar('uArbHuella', () => comoTexNode(arb.uArbHuella, sinHuella));
  const uArb = usar('uArb', () => {
    const n = comoUniformNode(arb.uArb, new THREE.Vector3());
    if (arb.uArb && !arb.uArb.isNode) {
      n.onRenderUpdate(() => {
        if (arb.uArbHuella && arb.uArbHuella.value) uArbHuella.value = arb.uArbHuella.value;
        return arb.uArb.value;
      });
    }
    return n;
  });

  const u = {
    uArbHuella,
    uArb,
    uRuido: usar('uRuido', () => texture(texturaRuido())),
    uCapas: usar('uCapas', () => texture(suelos.capas)),
    uCapasNorm: usar('uCapasNorm', () => texture(suelos.normales)),
    uMezcla: usar('uMezcla', () => texture(mezcla)),
    uIndiceMezcla: usar('uIndiceMezcla', () => texture(asegurarIndiceMezcla(mezcla))),
    uTam: usar('uTam', () => uniform(esc.terreno.tam)),
    uRes: usar('uRes', () => uniform(esc.terreno.res)),
    uEscala: usar('uEscala', () => uniform(ESCALA_TERRENO)),
    uTiempo: usar('uTiempo', () => uniform(0)),
    uSombraNubes: usar('uSombraNubes', () => uniform(0)),
    uNubesAW: usar('uNubesAW', () => uniform(0)),
    cloudShadeMap: usar('cloudShadeMap', () => texture(sinHuella)),
    cloudCentre: usar('cloudCentre', () => uniform(new THREE.Vector3())),
    cloudAxisU: usar('cloudAxisU', () => uniform(new THREE.Vector3(1, 0, 0))),
    cloudAxisV: usar('cloudAxisV', () => uniform(new THREE.Vector3(0, 0, 1))),
    cloudStrength: usar('cloudStrength', () => uniform(0)),
    uPbrActivo: usar('uPbrActivo', () => uniform(1)),
    uRuptura: usar('uRuptura', () => uniform(1)),
    uMatas: usar('uMatas', () => uniform(0).onFrameUpdate(() => Math.min(1, (esc.terreno.hierbaAuto || 0) * 1.3))),
    uMojada: usar('uMojada', () => uniformArrayCompat(Array.from({ length: MAX_MOJADAS }, () => new THREE.Vector4(0, 0, 0, -1e5)))),
    uMar: usar('uMar', () => uniform(-1e5).onFrameUpdate(() => {
      const a = esc.terreno.agua;
      return a && a.activa && !a.congelada ? a.nivel : -1e5;
    })),
    uReboteActivo: usar('uReboteActivo', () => uniform(1)),
    uDirSol: usar('uDirSol', () => uniform(new THREE.Vector3(0.3, 0.8, 0.3))),
    uRebote: usar('uRebote', () => uniform(new THREE.Color('#6e5846'))),
    uNeblinaCalida: usar('uNeblinaCalida', () => uniform(0.65)),
    uColorBrumaCalida: usar('uColorBrumaCalida', () => uniform(new THREE.Color('#b6c8d6'))),
    uBaseAltura: usar('uBaseAltura', () => uniform(4.5)),
    uHumidoLadera: usar('uHumidoLadera', () => uniform((esc && esc.terreno && (esc.terreno.bioma === 'desierto' || esc.terreno.bioma === 'volcanico')) ? 0.12 : 1.0)),
    uNumCuevas: usar('uNumCuevas', () => uniform(0)),
    uCuevaPos: usar('uCuevaPos', () => uniformArrayCompat(Array.from({ length: 8 }, () => new THREE.Vector4(0, 0, 0, 0)))),
    uCuevaDim: usar('uCuevaDim', () => uniformArrayCompat(Array.from({ length: 8 }, () => new THREE.Vector4(1, 1, 1, 0)))),
    uNumCuevaCams: usar('uNumCuevaCams', () => uniform(0)),
    uCuevaCamPos: usar('uCuevaCamPos', () => uniformArrayCompat(Array.from({ length: 24 }, () => new THREE.Vector4(0, 0, 0, 1)))),
    uCuevaCamH: usar('uCuevaCamH', () => uniformArrayCompat(Array.from({ length: 6 }, () => new THREE.Vector4(0, 0, 0, 0))))
  };

  const m = new THREE.MeshStandardNodeMaterial({ vertexColors: true, roughness: 0.95, envMapIntensity: 1.55 });
  m.userData.u = u;
  m.userData.tslTipo = 'terreno';

  const hS = crearHelpersSuelo(u.uCapas, u.uCapasNorm, u.uRuido);
  const rocaMojada = hS.rocaMojada(u.uMojada);
  const vPosMundo = varying(positionWorld, 'vPosTerreno');
  const vNormMundo = varying(normalWorldGeometry, 'vNormTerreno');

  const esMontes = !!(opts && opts.montes);
  const conCuevas = !!(opts && opts.cuevas) && !esMontes;
  const resT = Fn(() => {
    // Recorte de bocas y cámaras de cuevas aislado a opts.cuevas: el terreno principal y montes emiten 0 discard (Early-Z/FPK/LRZ activos)
    if (conCuevas) {
      If(u.uNumCuevas.greaterThan(0.5), () => {
        Loop({ start: 0, end: 8, type: 'int', condition: '<' }, ({ i }) => {
          If(float(i).greaterThanEqual(u.uNumCuevas), () => { Break(); });
          const cp = u.uCuevaPos.element(i);
          const cd = u.uCuevaDim.element(i);
          const dC = vPosMundo.xz.sub(cp.xz);
          If(dot(dC, dC).greaterThan(cd.x.mul(cd.x).add(cd.z.mul(cd.z)).mul(1.1).add(40.0)), () => { Continue(); });
          const cs = cos(cp.w);
          const sn = sin(cp.w);
          const lx = dC.x.mul(cs).sub(dC.y.mul(sn));
          const lz = dC.x.mul(sn).add(dC.y.mul(cs));
          const zMin = cd.w.greaterThan(0.5).select(cd.z.negate().sub(0.85), cd.z.negate().add(0.35));
          If(lz.lessThanEqual(1.65).and(lz.greaterThanEqual(zMin)).and(abs(lx).lessThan(cd.x.mul(1.04))), () => {
            const uC = lx.div(max(0.5, cd.x.mul(1.04)));
            const yTecho = cd.w.greaterThan(1.5).select(
              cp.y.add(cd.y.mul(float(0.64).add(pow(max(1e-5, float(1.0).sub(abs(uC))), 0.72).mul(0.42)))),
              cp.y.add(cd.y.mul(1.06).mul(pow(max(1e-5, float(1.0).sub(uC.mul(uC))), 0.50)))
            );
            const yBase = cp.y.sub(lz.greaterThan(0.0).select(float(-0.14), float(0.85)));
            If(vPosMundo.y.greaterThanEqual(yBase).and(vPosMundo.y.lessThanEqual(yTecho)), () => { Discard(); });
          });
        });
      });

      If(u.uNumCuevaCams.greaterThan(0.5), () => {
        Loop({ start: 0, end: 24, type: 'int', condition: '<' }, ({ i }) => {
          If(float(i).greaterThanEqual(u.uNumCuevaCams), () => { Break(); });
          const cc = u.uCuevaCamPos.element(i);
          const dd = length(vPosMundo.xz.sub(cc.xz));
          If(dd.lessThan(cc.w.mul(1.04)), () => {
            const uR = dd.div(max(0.5, cc.w.mul(1.04)));
            const pIdx = i.div(4);
            const sub = i.sub(pIdx.mul(4));
            const hPack = u.uCuevaCamH.element(pIdx);
            const rawH = sub.equal(0).select(hPack.x, sub.equal(1).select(hPack.y, sub.equal(2).select(hPack.z, hPack.w)));
            const hCam = abs(rawH);
            const yT = rawH.lessThan(0.0).select(
              cc.y.add(hCam.mul(float(0.66).add(pow(max(1e-5, float(1.0).sub(uR)), 0.72).mul(0.40)))),
              cc.y.add(hCam.mul(1.05).mul(pow(max(1e-5, float(1.0).sub(uR.mul(uR))), 0.48)))
            );
            If(vPosMundo.y.greaterThanEqual(cc.y.sub(0.85)).and(vPosMundo.y.lessThanEqual(yT)), () => { Discard(); });
          });
        });
      });
    }

    const distCam = max(0.01, length(cameraPosition.sub(vPosMundo))).toConst();

    // Proyección triplanar continua y podada (1–2 ejes efectivos) + todas las derivadas en flujo uniforme
    const nW = normalize(vNormMundo);
    const nGeoRaw = cross(dFdx(vPosMundo), dFdy(vPosMundo));
    const nGeoLen = length(nGeoRaw);
    const nGeo = nGeoLen.greaterThan(1e-6).select(nGeoRaw.div(max(nGeoLen, 1e-6)), nW);
    const divNorm = clamp(float(1.0).sub(abs(dot(nW, nGeo))), 0.0, 1.0);
    const usarGeo = max(smoothstep(0.06, 0.22, divNorm), float(1.0).sub(smoothstep(0.24, 0.50, abs(nGeo.y))));
    const nTri = normalize(mix(nW, nGeo, usarGeo));
    const tri0 = pow(abs(nTri), vec3(6.0));
    const maxTri = max(tri0.x, max(tri0.y, tri0.z));
    const triCut = max(vec3(0.0), tri0.sub(maxTri.mul(baja ? 0.24 : 0.18)));
    const tri = triCut.div(max(1e-4, triCut.x.add(triCut.y).add(triCut.z))).toConst();
    const pared = smoothstep(0.35, 0.68, float(1.0).sub(abs(nTri.y))).toVar();

    const q = vPosMundo.xz;
    const qTri = vPosMundo.xz.mul(tri.y).add(vPosMundo.zy.mul(tri.x)).add(vPosMundo.xy.mul(tri.z)).toVar();
    const uvY = q.div(u.uEscala).toConst();
    const escPared = u.uEscala.mul(1.15).toConst();
    const uvX = vPosMundo.zy.div(escPared).toConst();
    const uvZ = vPosMundo.xy.div(escPared).toConst();
    const dxY = dFdx(uvY).toConst(), dyY = dFdy(uvY).toConst();
    const dxX = dFdx(uvX).toConst(), dyX = dFdy(uvX).toConst();
    const dxZ = dFdx(uvZ).toConst(), dyZ = dFdy(uvZ).toConst();
    const pP = vPosMundo.xz;
    const dxP = dFdx(pP).toConst(), dyP = dFdy(pP).toConst();

    const suBase = q.add(u.uTam.mul(0.5)).div(u.uTam)
      .mul(u.uRes.sub(1.0).div(u.uRes))
      .add(float(0.5).div(u.uRes)).toVar();
    const indTex = u.uIndiceMezcla.sample(suBase).level(0.0).toVar();
    const indUnico = floor(indTex.g.mul(255.0).add(0.5)).toConst();

    // Pesos en 6 registros vec4 (vía rápida 0 lecturas de uMezcla en celdas homogéneas 5×5; lectura enmascarada en bordes)
    const w0 = vec4(0.0).toVar();
    const w1 = vec4(0.0).toVar();
    const w2 = vec4(0.0).toVar();
    const w3 = vec4(0.0).toVar();
    const w4 = vec4(0.0).toVar();
    const w5 = vec4(0.0).toVar();
    const top = vec4(0.0).toVar();

    If(indUnico.greaterThan(0.5), () => {
      const cU = indUnico.sub(1.0).toConst();
      top.assign(vec4(cU, 1.0, 0.0, 0.0));
      w0.assign(pesoGrupo4(cU, float(0.0)));
      w1.assign(pesoGrupo4(cU, float(4.0)));
      w2.assign(pesoGrupo4(cU, float(8.0)));
      w4.assign(pesoGrupo4(cU, float(16.0)));
      w5.assign(pesoGrupo4(cU, float(20.0)));
    }).Else(() => {
      const ruidoUv = vec2(hS.ruidoSuelo(q.mul(0.21)), hS.ruidoSuelo(q.mul(0.21).add(17.3))).sub(0.5)
        .mul(u.uRuptura).mul(float(1.0).sub(pared.mul(0.85)));
      const su = suBase.add(ruidoUv.mul(1.4).div(u.uRes)).toVar();
      const bits = int(floor(indTex.r.mul(255.0).add(0.5))).toVar();
      const wsVec = [w0, w1, w2, w3, w4, w5];
      for (let g = 0; g < 6; g++) {
        If(bits.bitAnd(int(1 << g)).notEqual(int(0)), () => {
          wsVec[g].assign(u.uMezcla.sample(su).depth(int(g)).level(0.0));
        });
      }

      // Ruptura orgánica entre césped [0,1,9] y tierra/grava/roca/arena [2,3,4,8,16,17,18,19,20,21,23]
      const wTG = w0.z.add(w0.w).add(w1.x).add(w2.x)
        .add(w4.x).add(w4.y).add(w4.z).add(w4.w)
        .add(w5.x).add(w5.y).add(w5.w);
      const wPast = w0.x.add(w0.y).add(w2.y);
      If(wTG.greaterThan(0.01).and(wPast.greaterThan(0.01)).and(u.uRuptura.greaterThan(0.5)), () => {
        const nTrans = hS.ruidoSuelo(qTri.mul(0.85).add(vec2(3.7, -5.2))).mul(0.65)
          .add(hS.ruidoSuelo(qTri.mul(2.35).sub(vec2(8.1, 4.3))).mul(0.35));
        const sesgo = nTrans.sub(0.5).mul(0.56);
        const fT = clamp(wTG.add(sesgo.mul(min(wTG, wPast)).mul(3.4)), 0.0, wTG.add(wPast));
        const fP = max(0.0, wTG.add(wPast).sub(fT));
        const escT = wTG.greaterThan(1e-4).select(fT.div(max(wTG, 1e-4)), float(1.0));
        const escP = wPast.greaterThan(1e-4).select(fP.div(max(wPast, 1e-4)), float(1.0));
        w0.assign(vec4(w0.x.mul(escP), w0.y.mul(escP), w0.z.mul(escT), w0.w.mul(escT)));
        w1.assign(vec4(w1.x.mul(escT), w1.y, w1.z, w1.w));
        w2.assign(vec4(w2.x.mul(escT), w2.y.mul(escP), w2.z, w2.w));
        w4.mulAssign(escT);
        w5.assign(vec4(w5.x.mul(escT), w5.y.mul(escT), w5.z, w5.w.mul(escT)));
      });

      // Selección de las 2 capas dominantes en registros escalares puros (con poda por vec4)
      for (let g = 0; g < 6; g++) {
        const v = wsVec[g];
        const m4 = max(max(v.x, v.y), max(v.z, v.w));
        If(m4.greaterThan(top.w), () => {
          top.assign(top2Grupo(top, float(g * 4), v));
        });
      }
    });

    const W_MIN = baja ? 0.04 : 0.025;
    const conRelieveBase = (baja || esMontes)
      ? float(0.0)
      : u.uPbrActivo.greaterThan(0.5).and(distCam.lessThan(44.0)).select(float(1.0), float(0.0)).toConst();
    const conRupturaDist = esMontes
      ? float(0.0)
      : u.uRuptura.greaterThan(0.5).and(distCam.lessThan(68.0)).select(float(1.0), float(0.0)).toConst();
    const profundidad = mix(0.65, 0.16, u.uPbrActivo).toConst();

    const topI0 = top.x, topW0 = top.y, topI1 = top.z, topW1 = top.w;

    const wMinDist = esMontes ? float(0.18) : mix(float(W_MIN), float(0.18), smoothstep(65.0, 120.0, distCam));
    const wMin1 = max(wMinDist, topW0.sub(profundidad).sub(u.uPbrActivo.greaterThan(0.5).select(float(0.42), float(0.0)))).toConst();
    const c0Col = vec3(0.0).toVar(), c0Score = float(-1.0).toVar(), n0Pert = vec3(0.0).toVar(), r0 = float(0.94).toVar(), ao0 = float(1.0).toVar(), hay0 = float(0.0).toVar();
    const c1Col = vec3(0.0).toVar(), c1Score = float(-1.0).toVar(), n1Pert = vec3(0.0).toVar(), r1 = float(0.94).toVar(), ao1 = float(1.0).toVar(), hay1 = float(0.0).toVar();

    Loop({ start: 0, end: 2, type: 'int', condition: '<', name: 'k' }, ({ k }) => {
      const es0 = k.equal(0);
      const capaF = es0.select(topI0, topI1);
      const w = es0.select(topW0, topW1);
      If(w.lessThanEqual(es0.select(float(W_MIN), wMin1)), () => { Break(); });
      const ch = vec4(0.0).toVar();
      const np = vec4(0.0).toVar();
      const nPertL = vec3(0.0).toVar();

      Loop({ start: 0, end: 3, type: 'int', condition: '<', name: 'eje' }, ({ eje }) => {
        const wE = eje.equal(0).select(tri.y, eje.equal(1).select(tri.x, tri.z));
        If(wE.lessThanEqual(0.001), () => { Continue(); });
        const uvE = eje.equal(0).select(uvY, eje.equal(1).select(uvX, uvZ));
        const dxE = eje.equal(0).select(dxY, eje.equal(1).select(dxX, dxZ));
        const dyE = eje.equal(0).select(dyY, eje.equal(1).select(dyX, dyZ));
        const esEjeDom = wE.greaterThanEqual(0.45);
        const rupturaE = es0.and(esEjeDom).select(conRupturaDist, float(0.0));
        const conRelieveE = esEjeDom.select(conRelieveBase, float(0.0));
        const res = hS.muestraCompleta(capaF, uvE, dxE, dyE, rupturaE, conRelieveE);
        const chE = res.get('ch'), npE = res.get('np');
        ch.addAssign(chE.mul(wE));
        np.addAssign(npE.mul(wE));
        const g = conRelieveE.greaterThan(0.5).select(npE.rg.mul(2.0).sub(1.0).mul(wE), vec2(0.0));
        nPertL.addAssign(eje.equal(0).select(vec3(g.x, 0.0, g.y), eje.equal(1).select(vec3(0.0, g.y, g.x), vec3(g.x, g.y, 0.0))));
      });
      if (!baja && !esMontes) {
        If(conRelieveBase.lessThan(0.5), () => { np.assign(vec4(0.5, 0.5, 0.94, 1.0)); });
      } else {
        np.assign(vec4(0.5, 0.5, baja ? 0.90 : 0.94, 1.0));
      }

      const score = w.add(u.uPbrActivo.greaterThan(0.5).select(ch.a.mul(0.42), float(0.0)));
      If(es0, () => {
        c0Col.assign(ch.rgb); c0Score.assign(score); n0Pert.assign(nPertL); r0.assign(np.b); ao0.assign(np.a); hay0.assign(1.0);
      }).Else(() => {
        c1Col.assign(ch.rgb); c1Score.assign(score); n1Pert.assign(nPertL); r1.assign(np.b); ao1.assign(np.a); hay1.assign(1.0);
      });
    });

    const maxScore = hay1.greaterThan(0.5).select(max(c0Score, c1Score), c0Score);
    const hw0Base = max(c0Score.sub(maxScore.sub(profundidad)), 0.0001);
    const hw0 = hay0.mul(hw0Base.mul(hw0Base));
    const hw1Base = max(c1Score.sub(maxScore.sub(profundidad)), 0.0001);
    const hw1 = hay1.mul(hw1Base.mul(hw1Base));
    const totW = hw0.add(hw1);

    const texBase = totW.greaterThan(0.0).select(c0Col.mul(hw0).add(c1Col.mul(hw1)).div(max(totW, 1e-6)), vec3(0.5)).toVar();
    const tNormPert = totW.greaterThan(0.0).select(n0Pert.mul(hw0).add(n1Pert.mul(hw1)).div(max(totW, 1e-6)), vec3(0.0));
    const tRoughPbr = totW.greaterThan(0.0).select(clamp(r0.mul(hw0).add(r1.mul(hw1)).div(max(totW, 1e-6)), 0.25, 0.98), float(0.94)).toVar();
    const aoTex = totW.greaterThan(0.0).select(clamp(ao0.mul(hw0).add(ao1.mul(hw1)).div(max(totW, 1e-6)), 0.60, 1.0), float(1.0));

    // Aclarado del césped para casar con las matas de js/pradera-atlas.js
    const wHierba = clamp(w0.x.add(w2.y.mul(0.65)), 0.0, 1.0);
    If(wHierba.greaterThan(0.01).and(u.uPbrActivo.greaterThan(0.5)), () => {
      const oliva = mix(texBase, vec3(0.058, 0.070, 0.028), 0.30).mul(vec3(1.98, 2.14, 1.38));
      texBase.assign(mix(texBase, oliva, wHierba));
    });

    // Laderas rocosas pizarra + musgo en repisas
    const wRocaPared = clamp(
      w0.w.add(w4.x).add(w4.y).add(w4.z).add(w4.w)
        .add(w5.x).add(w5.y).add(w5.z),
      0.0, 1.0
    );
    const wRocaOGrava = clamp(wRocaPared.add(w2.x.mul(0.45)), 0.0, 1.0);
    const ladera = smoothstep(0.14, 0.48, float(1.0).sub(abs(nTri.y)));
    const noArido = clamp(float(1.0).sub(w1.x).sub(w1.y).sub(w2.w).sub(w5.z), 0.0, 1.0);

    If(u.uPbrActivo.greaterThan(0.5).and(wRocaOGrava.greaterThan(0.04).or(ladera.greaterThan(0.05).and(w0.z.greaterThan(0.08)))), () => {
      const varMin1 = hS.ruidoSuelo(qTri.mul(0.042).add(vec2(vPosMundo.y.mul(0.028), 3.7)));
      const varMin2 = hS.ruidoSuelo(qTri.mul(0.145).sub(vec2(vPosMundo.y.mul(0.06), -5.2)));
      const lumR = dot(texBase, vec3(0.2126, 0.7152, 0.0722));
      const pizarraFria = mix(texBase, vec3(lumR), 0.56).mul(mix(vec3(0.76, 0.82, 0.90), vec3(0.95, 0.96, 0.97), varMin1));
      const pizarraVeta = mix(pizarraFria, pizarraFria.mul(vec3(1.06, 1.02, 0.96)), smoothstep(0.55, 0.88, varMin2).mul(0.55));
      const fPizarra = clamp(
        wRocaOGrava.mul(float(0.58).add(ladera.mul(0.36))).add(w0.z.mul(ladera).mul(0.52))
          .mul(u.uHumidoLadera).mul(noArido),
        0.0, 0.90
      );
      texBase.assign(mix(texBase, pizarraVeta, fPizarra));
      tRoughPbr.assign(mix(tRoughPbr, clamp(tRoughPbr.mul(0.88), 0.64, 0.92), fPizarra.mul(0.45)));

      const nMusgo1 = hS.ruidoSuelo(qTri.mul(0.11).add(vec2(8.3, -4.7)));
      const nMusgo2 = hS.ruidoSuelo(qTri.mul(0.34).sub(vec2(3.1, 11.4)));
      const parcheMusgo = smoothstep(0.32, 0.74, nMusgo1.mul(0.68).add(nMusgo2.mul(0.32)));
      const caraArriba = smoothstep(0.46, 0.86, nTri.y.add(nMusgo1.sub(0.5).mul(0.24)));
      const bandaLadera = smoothstep(0.08, 0.24, float(1.0).sub(abs(nTri.y)))
        .mul(float(1.0).sub(smoothstep(0.62, 0.86, float(1.0).sub(abs(nTri.y)))));
      const pesoMusgo = clamp(
        caraArriba.mul(float(0.42).add(bandaLadera.mul(0.58))).mul(parcheMusgo)
          .mul(clamp(wRocaOGrava.add(w0.z.mul(0.65)), 0.0, 1.0))
          .mul(u.uHumidoLadera).mul(noArido),
        0.0, 0.78
      );
      If(pesoMusgo.greaterThan(0.015), () => {
        const texMusgo = hS.muestraCapa(float(9.0), uvY.mul(1.15), dxY, dyY, float(0.0));
        const lumM = dot(texMusgo, vec3(0.2126, 0.7152, 0.0722));
        const musgoOsc = mix(texMusgo, vec3(lumM), 0.18).mul(mix(vec3(0.66, 0.80, 0.60), vec3(0.84, 0.92, 0.68), nMusgo2));
        texBase.assign(mix(texBase, musgoOsc, pesoMusgo));
        tRoughPbr.assign(mix(tRoughPbr, 0.91, pesoMusgo.mul(0.65)));
      });
    });

    // Roca con nieve (capa 22)
    If(w5.z.greaterThan(0.01).and(u.uPbrActivo.greaterThan(0.5)), () => {
      const nNieveT = hS.ruidoSuelo(qTri.mul(0.35).add(1.9)).sub(0.5).mul(0.22);
      const repisaNieve = smoothstep(0.44, 0.82, nTri.y.add(nNieveT)).mul(clamp(w5.z, 0.0, 1.0));
      texBase.assign(mix(texBase, vec3(0.90, 0.94, 0.98), repisaNieve.mul(0.65)));
      tRoughPbr.assign(mix(tRoughPbr, 0.68, repisaNieve.mul(0.45)));
    });

    const col = mix(vec3(0.52), texBase, float(0.28).add(u.uPbrActivo.mul(0.72))).toVar();

    // Estratos rocosos, grietas macro y AO micro
    If(u.uPbrActivo.greaterThan(0.5), () => {
      const pesoMacro = max(pared, ladera.mul(0.82)).mul(float(0.45).add(wRocaOGrava.mul(0.55)));
      If(pesoMacro.greaterThan(0.002), () => {
        const estrato = float(0.84)
          .add(smoothstep(-0.38, 0.38, sin(vPosMundo.y.mul(0.58).add(hS.ruidoSuelo(qTri.mul(0.032)).mul(5.2)))).mul(0.24))
          .add(sin(vPosMundo.y.mul(2.15)).mul(0.07));
        const pMacro = abs(nTri.x).greaterThan(abs(nTri.z)).select(vPosMundo.zy, vPosMundo.xy);
        const macroOnd = hS.ruidoSuelo(pMacro.mul(0.034).add(vec2(vPosMundo.x.sub(vPosMundo.z).mul(0.016), 2.4)));
        const grietaMacro = hS.ruidoSuelo(vec2(pMacro.x.mul(0.105).add(macroOnd.mul(1.55)), pMacro.y.mul(0.062).sub(macroOnd)).add(vec2(7.3, -4.1)));
        const fractura = hS.ruidoSuelo(pMacro.mul(0.26).add(vec2(macroOnd.mul(2.1), grietaMacro.mul(-1.8))));
        const cavidadMacro = mix(0.64, 1.20, smoothstep(0.18, 0.82, macroOnd))
          .mul(mix(0.68, 1.08, smoothstep(0.12, 0.54, grietaMacro)))
          .mul(mix(0.84, 1.12, smoothstep(0.22, 0.78, fractura)));
        col.mulAssign(mix(1.0, estrato.mul(cavidadMacro), pesoMacro));
      });
      const aoMicro = float(0.86).add(hS.ruidoSuelo(qTri.mul(0.65).add(4.2)).mul(0.18)).mul(mix(1.0, aoTex, 0.74));
      col.mulAssign(aoMicro);
    });

    // Variación cromática a gran escala
    If(u.uRuptura.greaterThan(0.5), () => {
      const mg = hS.ruidoSuelo(qTri.mul(0.009).add(11.0)).mul(0.6).add(hS.ruidoSuelo(qTri.mul(0.018).sub(4.0)).mul(0.4));
      const tFrioVar = mix(vec3(0.92, 0.93, 0.95), vec3(0.88, 0.92, 0.97), u.uHumidoLadera.mul(ladera).mul(0.65));
      const tCalVar = mix(vec3(1.08, 1.03, 0.94), vec3(1.04, 1.03, 0.98), u.uHumidoLadera.mul(ladera).mul(0.65));
      col.mulAssign(mix(tFrioVar, tCalVar, mg));
    });

    // Praderas lejanas y matas dibujadas en el suelo
    const huellaP = max(length(dxP), length(dyP));
    const distP = distCam;
    const wPrado = clamp(w0.x.add(w0.y).add(w2.y), 0.0, 1.0);
    col.mulAssign(mix(vec3(1.0), vec3(1.42, 1.30, 1.06), w0.x.mul(float(1.0).sub(smoothstep(20.0, 90.0, distP)))));
    If(wPrado.greaterThan(0.02), () => {
      const lejosP = smoothstep(18.0, 110.0, distP);
      const nA = hS.ruidoSuelo(pP.mul(0.024).add(1.9));
      const nB = hS.ruidoSuelo(pP.mul(0.068).sub(4.4))
        .add(hS.ruidoSuelo(pP.mul(0.28).add(5.3)).sub(0.5).mul(0.32));
      const seca = smoothstep(0.50, 0.74, nA.mul(0.62).add(nB.mul(0.38)).add(float(1.0).sub(abs(nTri.y)).mul(0.9)));
      const frondosa = smoothstep(0.52, 0.76, nB.mul(0.65).add(float(1.0).sub(nA).mul(0.35)));
      const tonoP = mix(vec3(1.0), vec3(1.62, 1.26, 0.98), seca.mul(0.8)).toVar();
      tonoP.assign(mix(tonoP, vec3(0.62, 0.74, 0.66), frondosa.mul(0.75)));
      if (!baja) {
        const solP = normalize(u.uDirSol.xz.add(vec2(0.0001)));
        const fA = float(1.0).sub(smoothstep(0.35, 1.0, huellaP.mul(0.32)));
        const rA = hS.ruidoSuelo(pP.mul(0.32));
        const luzP = rA.sub(hS.ruidoSuelo(pP.mul(0.32).add(solP.mul(0.35)))).mul(fA);
        const mataP = smoothstep(0.56, 0.80, rA).mul(fA);
        tonoP.mulAssign(float(1.0).add(luzP.mul(0.6)).mul(float(1.0).sub(mataP.mul(0.30))));

        const haciaP = vPosMundo.sub(cameraPosition).div(distP);
        const cenitP = abs(dot(haciaP, nTri));
        const matasP = u.uMatas.mul(smoothstep(70.0, 135.0, distP)).mul(float(1.0).sub(smoothstep(0.30, 0.52, cenitP)));
        If(matasP.greaterThan(0.01), () => {
          const fondoP = normalize(haciaP.xz.add(vec2(0.0001)));
          const ladoP = vec2(fondoP.y.negate(), fondoP.x);
          const rasP = max(cenitP, 0.22);
          const finoP = float(1.0).sub(smoothstep(0.35, 1.1, sqrt(length(dxP).mul(length(dyP)))));
          const luzMata = float(0.0).toVar();
          const hayMata = float(0.0).toVar();
          Loop({ start: 0, end: 2, type: 'int', condition: '<', name: 'km' }, ({ km }) => {
            const esKm0 = km.equal(0);
            const kmF = float(km);
            const tamC = esKm0.select(float(2.1), float(3.4));
            const cP = pP.div(tamC).add(vec2(17.3, 9.1).mul(kmF));
            const iP = floor(cP);
            const aP = fract(sin(vec3(
              dot(iP, vec2(127.1, 311.7)),
              dot(iP, vec2(269.5, 183.3)),
              dot(iP, vec2(419.2, 371.9))
            )).mul(43758.5453));
            const dP = fract(cP).sub(0.22).sub(aP.xy.mul(0.56)).mul(tamC);
            const altoM = float(0.34).add(aP.z.mul(0.42)).mul(esKm0.select(float(1.0), float(1.5)));
            const uM = dot(dP, fondoP).mul(rasP).div(altoM);
            const anchoM = altoM.mul(0.75).mul(float(1.0).sub(uM.mul(0.45)));
            const mK = smoothstep(-0.12, 0.04, uM)
              .mul(float(1.0).sub(smoothstep(0.75, 1.05, uM)))
              .mul(float(1.0).sub(smoothstep(anchoM.mul(0.55), anchoM, abs(dot(dP, ladoP)))))
              .mul(aP.x.mul(0.6).add(aP.z.mul(0.4)).lessThanEqual(float(0.22).add(nB.mul(0.62))).select(float(1.0), float(0.0)));
            luzMata.assign(mix(luzMata, uM, mK));
            hayMata.assign(max(hayMata, mK));
          });
          tonoP.mulAssign(mix(
            vec3(1.0),
            mix(vec3(0.58, 0.60, 0.60), vec3(2.15, 2.25, 1.55), smoothstep(0.05, 0.7, luzMata)),
            hayMata.mul(matasP).mul(finoP).mul(0.9)
          ));
        });
      }
      col.mulAssign(mix(vec3(1.0), tonoP, wPrado.mul(mix(0.35, 1.0, lejosP))));
    });

    // Sombra de los árboles lejanos
    If(u.uArb.x.greaterThan(0.5), () => {
      const uvArb = vPosMundo.xz.div(u.uArb.x.mul(2.0)).add(0.5);
      const gxArb = dFdx(uvArb), gyArb = dFdy(uvArb);
      const vArb = u.uArb.z.mul(u.uArb.y.lessThan(1.0).select(
        float(1.0),
        smoothstep(u.uArb.y.mul(0.82), u.uArb.y.mul(1.12), length(cameraPosition.sub(vPosMundo)))
      ));
      If(vArb.greaterThan(0.01), () => {
        const solArb = u.uDirSol.xz.div(max(u.uDirSol.y, 0.45)).div(u.uArb.x.mul(2.0));
        const s0 = u.uArbHuella.sample(uvArb).grad(gxArb, gyArb).r.mul(0.9);
        const s1 = u.uArbHuella.sample(uvArb.add(solArb.mul(4.5))).grad(gxArb, gyArb).r;
        const s2 = u.uArbHuella.sample(uvArb.add(solArb.mul(9.0))).grad(gxArb, gyArb).r.mul(0.8);
        col.mulAssign(float(1.0).sub(max(s0, max(s1, s2)).mul(0.70).mul(vArb)));
      });
    });

    // Arena y roca mojadas
    const tMojado = float(0.0).toVar();
    const sobreMar = vPosMundo.y.sub(u.uMar);
    If(sobreMar.lessThan(0.7).and(sobreMar.greaterThan(-1.2)), () => {
      const tope = float(0.16).add(hS.ruidoSuelo(q.mul(0.22)).mul(0.2));
      tMojado.assign(float(1.0).sub(smoothstep(tope, tope.add(0.12), sobreMar)).mul(smoothstep(-1.2, -0.3, sobreMar)));
      col.mulAssign(mix(vec3(1.0), vec3(0.60, 0.56, 0.52), tMojado));
    });
    If(pared.greaterThan(0.05), () => {
      const moja = rocaMojada(vPosMundo).mul(pared);
      col.mulAssign(mix(vec3(1.0), vec3(0.50, 0.53, 0.57), moja));
      tMojado.assign(max(tMojado, moja));
    });

    // Sombras de nubes procedurales y volumétricas (AllWeatherJS)
    If(u.uSombraNubes.greaterThan(0.01), () => {
      const qn = q.mul(0.0035).add(vec2(u.uTiempo.mul(0.012), u.uTiempo.mul(0.005)));
      const nn = hS.ruidoSuelo(qn).mul(0.55)
        .add(hS.ruidoSuelo(qn.mul(2.3).add(5.1)).mul(0.3))
        .add(hS.ruidoSuelo(qn.mul(5.2).sub(2.7)).mul(0.15));
      col.mulAssign(mix(1.0, 0.6, smoothstep(0.5, 0.66, nn).mul(u.uSombraNubes)));
    });
    If(u.uNubesAW.greaterThan(0.5), () => {
      col.mulAssign(float(1.0).sub(cloudShadowTSL(u, vPosMundo).mul(0.62)));
    });

    const roughOut = mix(mix(0.95, tRoughPbr, u.uPbrActivo), 0.42, tMojado.mul(0.62));
    return TerrenoOutTSL(col, tNormPert, nTri, roughOut, tMojado);
  })();

  m.colorNode = resT.get('col');
  m.roughnessNode = resT.get('rough');

  if (!baja) {
    m.normalNode = Fn(() => {
      const nW = resT.get('nTri');
      const pert = resT.get('nPert').toVar();
      const huellaN = max(length(dFdx(vPosMundo)), length(dFdy(vPosMundo))).toConst();
      If(u.uPbrActivo.greaterThan(0.5), () => {
        const prN = smoothstep(0.12, 0.52, float(1.0).sub(abs(nW.y)));
        pert.mulAssign(mix(0.84, 1.72, prN));
        const pr = smoothstep(0.15, 0.56, float(1.0).sub(abs(nW.y)));
        If(pr.greaterThan(0.01).and(huellaN.lessThan(2.2)), () => {
          const ejeX = abs(nW.x).greaterThan(abs(nW.z));
          const pq = ejeX.select(vPosMundo.zy, vPosMundo.xy).mul(0.85);
          const dn = hS.pendienteRuido(pq);
          const dm = hS.pendienteRuido(pq.mul(0.26).add(vec2(4.1, -2.3)));
          const T = ejeX.select(vec3(0.0, 0.0, 1.0), vec3(1.0, 0.0, 0.0));
          const B = vec3(0.0, 1.0, 0.0);
          const pMicro = T.mul(dn.x).add(B.mul(dn.y)).mul(0.50).mul(float(1.0).sub(smoothstep(0.12, 0.55, huellaN)));
          const pMacro = T.mul(dm.x).add(B.mul(dm.y)).mul(0.28).mul(float(1.0).sub(smoothstep(0.6, 2.2, huellaN)));
          pert.addAssign(pMicro.add(pMacro).mul(pr));
        });
      }).Else(() => {
        pert.assign(vec3(0.0));
      });
      return normalize(normalViewGeometry.sub(cameraViewMatrix.toMat3().mul(pert)));
    })();

    m.emissiveNode = Fn(() => {
      const em = vec3(0.0).toVar();
      If(u.uReboteActivo.greaterThan(0.5), () => {
        const nW = resT.get('nTri');
        const pendiente = float(1.0).sub(abs(nW.y));
        const contra = clamp(dot(nW, normalize(u.uDirSol)).negate(), 0.0, 1.0).mul(smoothstep(0.2, 0.7, pendiente));
        em.assign(resT.get('col').mul(u.uRebote).mul(smoothstep(0.32, 0.78, pendiente).mul(0.20).add(contra.mul(0.62))));
      });
      return em;
    })();
  }

  m.outputNode = Fn(() => {
    const outCol = output.rgb.toVar();
    const dCamB = length(cameraPosition.sub(vPosMundo));
    If(u.uNeblinaCalida.greaterThan(0.001), () => {
      const fDistB = smoothstep(32.0, 140.0, dCamB);
      const altRelB = smoothstep(5.0, 42.0, vPosMundo.y.sub(u.uBaseAltura));
      const brumaC = clamp(fDistB.mul(0.24).add(fDistB.mul(altRelB).mul(0.22)).mul(u.uNeblinaCalida), 0.0, 0.42);
      outCol.assign(mix(outCol, u.uColorBrumaCalida, brumaC));
      const fLejosH = smoothstep(72.0, 310.0, dCamB);
      const altHorizH = smoothstep(3.0, 52.0, vPosMundo.y.sub(u.uBaseAltura));
      const brumaHorizH = clamp(
        pow(max(fLejosH, 1e-5), 1.15).mul(float(0.42).add(altHorizH.mul(0.36)))
          .mul(smoothstep(0.0, 0.38, u.uNeblinaCalida))
          .mul(float(0.62).add(u.uNeblinaCalida.mul(0.38))),
        0.0, 0.78
      );
      outCol.assign(mix(outCol, u.uColorBrumaCalida, brumaHorizH));
    });
    if (esMontes) {
      outCol.assign(mix(outCol, u.uColorBrumaCalida, smoothstep(0.12, 0.95, dCamB.div(u.uTam.mul(0.5))).mul(0.62)));
    }
    return vec4(outCol, output.a);
  })();

  return m;
}

// Material PBR triplanar para formaciones rocosas de acantilado (InstancedMesh):
// Comparte los nodos uniformes y texturas TSL de materialTerreno.
const ESTILO_FORMACION_ID = {
  caliza_estratificada: 0,
  granito_anguloso: 1,
  basalto_columnar: 2,
  volcanica_obsidiana: 3
};

export function materialFormacionAcantilado(terrenoMat, estilo, capaDefecto) {
  const estId = ESTILO_FORMACION_ID[estilo] != null ? ESTILO_FORMACION_ID[estilo] : 1;
  const esObsidiana = estId === 3;
  const esBasalto = estId === 2;
  const m = new THREE.MeshStandardNodeMaterial({
    vertexColors: true,
    roughness: esObsidiana ? 0.24 : (esBasalto ? 0.64 : 0.92),
    metalness: esObsidiana ? 0.16 : (esBasalto ? 0.04 : 0.0),
    envMapIntensity: esObsidiana ? 2.15 : (esBasalto ? 1.65 : 1.55)
  });
  const srcU = terrenoMat && terrenoMat.userData && terrenoMat.userData.u;
  if (!srcU) return m;

  const uForm = {
    uEstiloFormacion: uniform(estId),
    uCapaRocaDef: uniform(capaDefecto != null ? capaDefecto : 16)
  };
  m.userData.u = srcU;
  m.userData.uFormacion = uForm;
  m.userData.tslTipo = 'formacion-acantilado';

  const hS = crearHelpersSuelo(srcU.uCapas, srcU.uCapasNorm, srcU.uRuido);
  const rocaMojada = hS.rocaMojada(srcU.uMojada);
  const vPosMundo = varying(positionWorld, 'vPosForm');
  const vNormMundo = varying(normalWorldGeometry, 'vNormForm');

  const resF = Fn(() => {
    const distCamF = max(0.01, length(cameraPosition.sub(vPosMundo))).toConst();
    const q = vPosMundo.xz;

    const nW = normalize(vNormMundo);
    const nGeoRaw = cross(dFdx(vPosMundo), dFdy(vPosMundo));
    const nGeoLen = length(nGeoRaw);
    const nGeo = nGeoLen.greaterThan(1e-6).select(nGeoRaw.div(max(nGeoLen, 1e-6)), nW).toVar();
    nGeo.mulAssign(sign(dot(nGeo, nW).add(1e-5)));
    const tri0 = pow(abs(normalize(mix(nW, nGeo, smoothstep(0.05, 0.25, float(1.0).sub(dot(nW, nGeo)))))), vec3(5.0));
    const maxTri = max(tri0.x, max(tri0.y, tri0.z));
    const triCut = max(vec3(0.0), tri0.sub(maxTri.mul(0.18)));
    const tri = triCut.div(max(1e-4, triCut.x.add(triCut.y).add(triCut.z))).toConst();

    const escPared = srcU.uEscala.mul(1.38).toConst();
    const uvY = q.div(escPared).toConst();
    const uvX = vPosMundo.zy.div(escPared).toConst();
    const uvZ = vPosMundo.xy.div(escPared).toConst();
    const dxY = dFdx(uvY).toConst(), dyY = dFdy(uvY).toConst();
    const dxX = dFdx(uvX).toConst(), dyX = dFdy(uvX).toConst();
    const dxZ = dFdx(uvZ).toConst(), dyZ = dFdy(uvZ).toConst();

    const suBase = q.add(srcU.uTam.mul(0.5)).div(srcU.uTam)
      .mul(srcU.uRes.sub(1.0).div(srcU.uRes))
      .add(float(0.5).div(srcU.uRes)).toVar();
    const ruidoUv = vec2(hS.ruidoSuelo(q.mul(0.21)), hS.ruidoSuelo(q.mul(0.21).add(17.3))).sub(0.5).mul(srcU.uRuptura);
    const su = suBase.add(ruidoUv.mul(1.4).div(srcU.uRes)).toVar();

    const w0 = vec4(0.0).toVar();
    const w4 = vec4(0.0).toVar();
    const w5 = vec4(0.0).toVar();
    if (srcU.uIndiceMezcla) {
      const indF = srcU.uIndiceMezcla.sample(suBase).level(0.0).toVar();
      const bitsF = int(floor(indF.r.mul(255.0).add(0.5))).toVar();
      If(bitsF.bitAnd(int(1)).notEqual(int(0)), () => { w0.assign(srcU.uMezcla.sample(su).depth(int(0)).level(0.0)); });
      If(bitsF.bitAnd(int(16)).notEqual(int(0)), () => { w4.assign(srcU.uMezcla.sample(su).depth(int(4)).level(0.0)); });
      If(bitsF.bitAnd(int(32)).notEqual(int(0)), () => { w5.assign(srcU.uMezcla.sample(su).depth(int(5)).level(0.0)); });
    } else {
      w0.assign(srcU.uMezcla.sample(su).depth(int(0)).level(0.0));
      w4.assign(srcU.uMezcla.sample(su).depth(int(4)).level(0.0));
      w5.assign(srcU.uMezcla.sample(su).depth(int(5)).level(0.0));
    }

    const sumR = w0.a.add(w4.r).add(w4.g).add(w4.b).add(w4.a).add(w5.r).add(w5.g).add(w5.b);
    const wDef = max(0.0, float(0.35).sub(sumR));
    const totR = max(0.0001, sumR.add(wDef)).toConst();

    const conRelieveBase = srcU.uPbrActivo.greaterThan(0.5).and(distCamF.lessThan(46.0)).select(float(1.0), float(0.0)).toConst();
    const conRupturaDist = srcU.uRuptura.greaterThan(0.5).and(distCamF.lessThan(68.0)).select(float(1.0), float(0.0)).toConst();

    // Selección de las 2 capas de roca dominantes en registros escalares puros (sin arrays privados)
    const top = vec4(0.0).toVar();
    top.assign(top2Paso(top, float(3), w0.a.div(totR)));
    top.assign(top2Grupo(top, float(16), w4.div(totR)));
    top.assign(top2Paso(top, float(20), w5.r.div(totR)));
    top.assign(top2Paso(top, float(21), w5.g.div(totR)));
    top.assign(top2Paso(top, float(22), w5.b.div(totR)));
    top.assign(top2Paso(top, uForm.uCapaRocaDef, wDef.div(totR)));
    const topI0 = top.x, topW0 = top.y, topI1 = top.z, topW1 = top.w;

    const c0Col = vec3(0.0).toVar(), c0Score = float(-1.0).toVar(), n0Pert = vec3(0.0).toVar(), r0 = float(0.92).toVar(), ao0 = float(1.0).toVar(), hay0 = float(0.0).toVar();
    const c1Col = vec3(0.0).toVar(), c1Score = float(-1.0).toVar(), n1Pert = vec3(0.0).toVar(), r1 = float(0.92).toVar(), ao1 = float(1.0).toVar(), hay1 = float(0.0).toVar();

    Loop({ start: 0, end: 2, type: 'int', condition: '<', name: 'k' }, ({ k }) => {
      const es0 = k.equal(0);
      const capa = es0.select(topI0, topI1);
      const w = es0.select(topW0, topW1);
      If(w.lessThanEqual(es0.select(float(0.025), float(0.04))), () => { Break(); });
      const ch = vec4(0.0).toVar();
      const np = vec4(0.0).toVar();
      const nPertL = vec3(0.0).toVar();
      Loop({ start: 0, end: 3, type: 'int', condition: '<', name: 'eje' }, ({ eje }) => {
        const wE = eje.equal(0).select(tri.y, eje.equal(1).select(tri.x, tri.z));
        If(wE.lessThanEqual(0.001), () => { Continue(); });
        const uvE = eje.equal(0).select(uvY, eje.equal(1).select(uvX, uvZ));
        const dxE = eje.equal(0).select(dxY, eje.equal(1).select(dxX, dxZ));
        const dyE = eje.equal(0).select(dyY, eje.equal(1).select(dyX, dyZ));
        const esEjeDom = wE.greaterThanEqual(0.45);
        const rupturaE = es0.and(esEjeDom).select(conRupturaDist, float(0.0));
        const conRelieveE = esEjeDom.select(conRelieveBase, float(0.0));
        const res = hS.muestraCompleta(capa, uvE, dxE, dyE, rupturaE, conRelieveE);
        const chE = res.get('ch'), npE = res.get('np');
        ch.addAssign(chE.mul(wE));
        np.addAssign(npE.mul(wE));
        const g = conRelieveE.greaterThan(0.5).select(npE.rg.mul(2.0).sub(1.0).mul(wE), vec2(0.0));
        nPertL.addAssign(eje.equal(0).select(vec3(g.x, 0.0, g.y), eje.equal(1).select(vec3(0.0, g.y, g.x), vec3(g.x, g.y, 0.0))));
      });
      If(conRelieveBase.lessThan(0.5), () => { np.assign(vec4(0.5, 0.5, 0.94, 1.0)); });

      const score = w.add(srcU.uPbrActivo.greaterThan(0.5).select(ch.a.mul(0.42), float(0.0)));
      If(es0, () => {
        c0Col.assign(ch.rgb); c0Score.assign(score); n0Pert.assign(nPertL); r0.assign(np.b); ao0.assign(np.a); hay0.assign(1.0);
      }).Else(() => {
        c1Col.assign(ch.rgb); c1Score.assign(score); n1Pert.assign(nPertL); r1.assign(np.b); ao1.assign(np.a); hay1.assign(1.0);
      });
    });

    const profundidad = mix(0.65, 0.16, srcU.uPbrActivo).toConst();
    const maxScore = hay1.greaterThan(0.5).select(max(c0Score, c1Score), c0Score);
    const hw0Base = max(c0Score.sub(maxScore.sub(profundidad)), 0.0001);
    const hw0 = hay0.mul(hw0Base.mul(hw0Base));
    const hw1Base = max(c1Score.sub(maxScore.sub(profundidad)), 0.0001);
    const hw1 = hay1.mul(hw1Base.mul(hw1Base));
    const totW = hw0.add(hw1);

    const texBase = totW.greaterThan(0.0).select(c0Col.mul(hw0).add(c1Col.mul(hw1)).div(max(totW, 1e-6)), vec3(0.5)).toVar();
    const tNormPert = totW.greaterThan(0.0).select(n0Pert.mul(hw0).add(n1Pert.mul(hw1)).div(max(totW, 1e-6)), vec3(0.0));
    const tRoughPbr = totW.greaterThan(0.0).select(clamp(r0.mul(hw0).add(r1.mul(hw1)).div(max(totW, 1e-6)), 0.25, 0.98), float(0.92)).toVar();
    const aoTex = totW.greaterThan(0.0).select(clamp(ao0.mul(hw0).add(ao1.mul(hw1)).div(max(totW, 1e-6)), 0.62, 1.0), float(1.0));

    If(srcU.uPbrActivo.greaterThan(0.5), () => {
      const varMineral = hS.ruidoSuelo(vPosMundo.xy.mul(0.045).add(vec2(vPosMundo.z.mul(0.035), 3.7)));
      const lumF = dot(texBase, vec3(0.2126, 0.7152, 0.0722));
      const pizarraF = mix(texBase, vec3(lumF), 0.52).mul(mix(vec3(0.78, 0.84, 0.92), vec3(0.96, 0.97, 0.98), varMineral));
      const wNevadaF = w5.b.add(uForm.uCapaRocaDef.greaterThan(21.5).select(wDef, float(0.0))).div(totR);
      texBase.assign(mix(texBase, pizarraF, srcU.uHumidoLadera.mul(float(1.0).sub(clamp(wNevadaF, 0.0, 1.0))).mul(0.82)));

      const nMusgoF = hS.ruidoSuelo(q.mul(0.14).add(vec2(6.1, -3.9)));
      const repisaMusgoF = smoothstep(0.48, 0.86, nW.y.add(nMusgoF.sub(0.5).mul(0.25)))
        .mul(smoothstep(0.30, 0.72, nMusgoF)).mul(srcU.uHumidoLadera).mul(float(1.0).sub(clamp(wNevadaF, 0.0, 1.0)));
      If(repisaMusgoF.greaterThan(0.02), () => {
        const texMusgoF = hS.muestraCapa(float(9.0), uvY.mul(1.2), dxY, dyY, float(0.0)).mul(vec3(0.74, 0.86, 0.64));
        texBase.assign(mix(texBase, texMusgoF, repisaMusgoF.mul(0.68)));
        tRoughPbr.assign(mix(tRoughPbr, 0.90, repisaMusgoF.mul(0.55)));
      });
      If(wNevadaF.greaterThan(0.02), () => {
        const nNieveF = hS.ruidoSuelo(q.mul(0.35).add(1.9)).sub(0.5).mul(0.22);
        const repisaNieveF = smoothstep(0.42, 0.80, nW.y.add(nNieveF)).mul(clamp(wNevadaF, 0.0, 1.0));
        texBase.assign(mix(texBase, vec3(0.90, 0.94, 0.98), repisaNieveF.mul(0.68)));
        tRoughPbr.assign(mix(tRoughPbr, 0.68, repisaNieveF.mul(0.45)));
      });
    });

    // Carácter geológico: basalto columnar / obsidiana
    If(uForm.uEstiloFormacion.greaterThan(1.5).and(uForm.uEstiloFormacion.lessThan(2.5)), () => {
      const lumB = dot(texBase, vec3(0.2126, 0.7152, 0.0722));
      texBase.assign(mix(texBase, mix(texBase, vec3(lumB), 0.55).mul(vec3(0.58, 0.60, 0.67)), 0.78));
      tRoughPbr.assign(clamp(tRoughPbr.mul(0.68), 0.44, 0.74));
    }).ElseIf(uForm.uEstiloFormacion.greaterThan(2.5), () => {
      const lumO = dot(texBase, vec3(0.2126, 0.7152, 0.0722));
      texBase.assign(mix(texBase, mix(texBase, vec3(lumO), 0.70).mul(vec3(0.32, 0.33, 0.39)), 0.86));
      tRoughPbr.assign(clamp(float(0.18).add(tRoughPbr.sub(0.5).mul(0.22)), 0.16, 0.30));
    });

    const col = mix(vec3(0.52), texBase, float(0.28).add(srcU.uPbrActivo.mul(0.72))).toVar();

    If(srcU.uPbrActivo.greaterThan(0.5), () => {
      const estrato = float(0.84)
        .add(smoothstep(-0.38, 0.38, sin(vPosMundo.y.mul(0.58).add(hS.ruidoSuelo(q.mul(0.032)).mul(5.2)))).mul(0.24))
        .add(sin(vPosMundo.y.mul(2.15)).mul(0.07)).toVar();
      If(uForm.uEstiloFormacion.lessThan(0.5), () => {
        const capaCaliza = float(0.84)
          .add(smoothstep(-0.25, 0.25, sin(vPosMundo.y.mul(1.35).add(hS.ruidoSuelo(q.mul(0.04)).mul(3.5)))).mul(0.22))
          .add(sin(vPosMundo.y.mul(3.8)).mul(0.07));
        estrato.assign(mix(estrato, capaCaliza, 0.65));
      }).ElseIf(uForm.uEstiloFormacion.greaterThan(1.5).and(uForm.uEstiloFormacion.lessThan(2.5)), () => {
        estrato.assign(mix(estrato, float(0.92).add(sin(vPosMundo.x.add(vPosMundo.z).mul(1.85)).mul(0.10)), 0.55));
      });
      const pMacro = abs(vNormMundo.x).greaterThan(abs(vNormMundo.z)).select(vPosMundo.zy, vPosMundo.xy);
      const macroOnd = hS.ruidoSuelo(pMacro.mul(0.034).add(vec2(vPosMundo.x.sub(vPosMundo.z).mul(0.016), 2.4)));
      const grietaMacro = hS.ruidoSuelo(vec2(pMacro.x.mul(0.105).add(macroOnd.mul(1.55)), pMacro.y.mul(0.062).sub(macroOnd)).add(vec2(7.3, -4.1)));
      const cavidadMacro = mix(0.64, 1.20, smoothstep(0.18, 0.82, macroOnd))
        .mul(mix(0.68, 1.08, smoothstep(0.12, 0.54, grietaMacro)));
      col.mulAssign(estrato.mul(cavidadMacro));
      col.mulAssign(float(0.87).add(hS.ruidoSuelo(q.mul(0.65).add(4.2)).mul(0.17)).mul(mix(1.0, aoTex, 0.72)));
    });
    If(srcU.uRuptura.greaterThan(0.5), () => {
      const mg = hS.ruidoSuelo(q.mul(0.009).add(11.0)).mul(0.6).add(hS.ruidoSuelo(q.mul(0.018).sub(4.0)).mul(0.4));
      col.mulAssign(mix(vec3(0.90, 0.92, 0.96), vec3(1.05, 1.03, 0.96), mg));
    });

    const tMojado = rocaMojada(vPosMundo);
    col.mulAssign(mix(vec3(1.0), vec3(0.50, 0.53, 0.57), tMojado));
    If(srcU.uSombraNubes.greaterThan(0.01), () => {
      const qn = q.mul(0.0035).add(vec2(srcU.uTiempo.mul(0.012), srcU.uTiempo.mul(0.005)));
      const nn = hS.ruidoSuelo(qn).mul(0.55)
        .add(hS.ruidoSuelo(qn.mul(2.3).add(5.1)).mul(0.3))
        .add(hS.ruidoSuelo(qn.mul(5.2).sub(2.7)).mul(0.15));
      col.mulAssign(mix(1.0, 0.6, smoothstep(0.5, 0.66, nn).mul(srcU.uSombraNubes)));
    });
    If(srcU.uNubesAW.greaterThan(0.5), () => {
      col.mulAssign(float(1.0).sub(cloudShadowTSL(srcU, vPosMundo).mul(0.62)));
    });

    const roughOut = mix(uForm.uEstiloFormacion.greaterThan(2.5).select(float(0.26), float(0.92)), tRoughPbr, srcU.uPbrActivo)
      .mul(float(1.0).sub(tMojado.mul(0.45)));
    return TerrenoOutTSL(col, tNormPert, nW, roughOut, tMojado);
  })();

  m.colorNode = resF.get('col');
  m.roughnessNode = resF.get('rough');
  m.normalNode = Fn(() => {
    const pert = vec3(0.0).toVar();
    const huellaN = max(length(dFdx(vPosMundo)), length(dFdy(vPosMundo))).toConst();
    If(srcU.uPbrActivo.greaterThan(0.5), () => {
      const escNorm = uForm.uEstiloFormacion.greaterThan(2.5).select(float(0.68), float(1.62));
      pert.assign(resF.get('nPert').mul(escNorm));
      const nW = resF.get('nTri');
      const pr = smoothstep(0.14, 0.56, float(1.0).sub(abs(nW.y)));
      If(pr.greaterThan(0.01).and(huellaN.lessThan(2.2)), () => {
        const ejeX = abs(nW.x).greaterThan(abs(nW.z));
        const pq = ejeX.select(vPosMundo.zy, vPosMundo.xy).mul(0.85);
        const dn = hS.pendienteRuido(pq);
        const dm = hS.pendienteRuido(pq.mul(0.26).add(vec2(4.1, -2.3)));
        const T = ejeX.select(vec3(0.0, 0.0, 1.0), vec3(1.0, 0.0, 0.0));
        const B = vec3(0.0, 1.0, 0.0);
        const fMicro = uForm.uEstiloFormacion.greaterThan(2.5).select(float(0.20), float(0.48)).mul(float(1.0).sub(smoothstep(0.12, 0.55, huellaN)));
        const fMacro = uForm.uEstiloFormacion.greaterThan(2.5).select(float(0.10), float(0.26)).mul(float(1.0).sub(smoothstep(0.6, 2.2, huellaN)));
        pert.addAssign(T.mul(dn.x).add(B.mul(dn.y)).mul(fMicro).add(T.mul(dm.x).add(B.mul(dm.y)).mul(fMacro)).mul(pr));
      });
    });
    return normalize(normalViewGeometry.sub(cameraViewMatrix.toMat3().mul(pert)));
  })();

  m.emissiveNode = Fn(() => {
    const nW = resF.get('nTri');
    const relieveSky = clamp(float(0.56).add(nW.y.mul(0.68).add(0.32).mul(0.44)), 0.36, 1.12);
    const em = vec3(0.055, 0.064, 0.078).mul(relieveSky).toVar();
    If(srcU.uReboteActivo.greaterThan(0.5), () => {
      const pendiente = float(1.0).sub(abs(nW.y));
      const relReb = clamp(float(0.62).add(nW.y.mul(0.55).add(0.45).mul(0.48)), 0.45, 1.15);
      const contra = clamp(dot(nW, normalize(srcU.uDirSol)).negate(), 0.0, 1.0).mul(smoothstep(0.2, 0.7, pendiente));
      em.addAssign(resF.get('col').mul(srcU.uRebote).mul(relReb).mul(smoothstep(0.32, 0.78, pendiente).mul(0.20).add(contra.mul(0.62))));
    });
    return em;
  })();

  m.outputNode = Fn(() => {
    const outCol = output.rgb.toVar();
    If(srcU.uNeblinaCalida.greaterThan(0.001), () => {
      const dCamB = length(cameraPosition.sub(vPosMundo));
      const fDistB = smoothstep(32.0, 140.0, dCamB);
      const altRelB = smoothstep(5.0, 42.0, vPosMundo.y.sub(srcU.uBaseAltura));
      const brumaC = clamp(fDistB.mul(0.24).add(fDistB.mul(altRelB).mul(0.22)).mul(srcU.uNeblinaCalida), 0.0, 0.42);
      outCol.assign(mix(outCol, srcU.uColorBrumaCalida, brumaC));
      const fLejosH = smoothstep(72.0, 310.0, dCamB);
      const altHorizH = smoothstep(3.0, 52.0, vPosMundo.y.sub(srcU.uBaseAltura));
      const brumaHorizH = clamp(
        pow(max(fLejosH, 1e-5), 1.15).mul(float(0.42).add(altHorizH.mul(0.36)))
          .mul(smoothstep(0.0, 0.38, srcU.uNeblinaCalida))
          .mul(float(0.62).add(srcU.uNeblinaCalida.mul(0.38))),
        0.0, 0.78
      );
      outCol.assign(mix(outCol, srcU.uColorBrumaCalida, brumaHorizH));
    });
    return vec4(outCol, output.a);
  })();

  return m;
}

// --- Caminos: pesos de cada superficie por vértice (aPesosA/aPesosB), aExtra.y = línea blanca, aExtra.z = opacidad, aExtra.w = ancho en metros
export function materialCamino(suelos) {
  const m = new THREE.MeshStandardNodeMaterial({
    vertexColors: true, roughness: 0.90, alphaHash: true,
    polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2
  });
  const capas = E.TIPOS_CAMINO.map(t => capaCamino(t[0])).concat([0]).slice(0, 8);
  const u = {
    uRuido: texture(texturaRuido()),
    uCapas: texture(suelos.capas),
    uCapasNorm: texture(suelos.normales),
    uCapaTipo: uniformArrayCompat(capas),
    uRuptura: uniform(1)
  };
  m.userData.u = u;
  m.userData.tslTipo = 'camino';

  const hS = crearHelpersSuelo(u.uCapas, u.uCapasNorm, u.uRuido);
  const vPa = varying(attribute('aPesosA', 'vec4'), 'vCamPa');
  const vPb = varying(attribute('aPesosB', 'vec4'), 'vCamPb');
  const vExtra = varying(attribute('aExtra', 'vec4'), 'vCamExtra');
  const vPosCam = varying(positionWorld, 'vPosCam');
  const vUvCam = varying(positionWorld.xz.div(4.0), 'vUvCam');

  const resC = Fn(() => {
    const pw = array([vPa.x, vPa.y, vPa.z, vPa.w, vPb.x, vPb.y, vPb.z, vPb.w]);
    const acc = vec3(0.0).toVar();
    const accH = float(0.0).toVar();
    const accN = vec2(0.0).toVar();
    const accR = float(0.0).toVar();
    const accAO = float(0.0).toVar();
    const tot = float(0.0).toVar();
    const suelto = float(0.0).toVar();
    const pesoGrava = float(0.0).toVar();
    const pesoTierra = float(0.0).toVar();
    const cdx = dFdx(vUvCam).toConst(), cdy = dFdy(vUvCam).toConst();

    Loop({ start: 0, end: 8, type: 'int', condition: '<' }, ({ i }) => {
      const pI = pw.element(i);
      If(pI.greaterThan(0.01), () => {
        const capI = u.uCapaTipo.element(i);
        const res = hS.muestraCompleta(capI, vUvCam, cdx, cdy, u.uRuptura, float(1.0));
        const ch = res.get('ch'), np = res.get('np');
        acc.addAssign(ch.rgb.mul(pI));
        accH.addAssign(ch.a.mul(pI));
        accN.addAssign(np.rg.mul(2.0).sub(1.0).mul(pI));
        accR.addAssign(np.b.mul(pI));
        accAO.addAssign(np.a.mul(pI));
        If(abs(capI.sub(14.0)).lessThan(0.5).or(abs(capI.sub(2.0)).lessThan(0.5)), () => { pesoTierra.addAssign(pI); });
        If(capI.greaterThan(12.5).and(capI.lessThan(14.5)).or(abs(capI.sub(7.0)).lessThan(0.5)), () => { suelto.addAssign(pI); });
        If(abs(capI.sub(13.0)).lessThan(0.5), () => { pesoGrava.addAssign(pI); });
        tot.addAssign(pI);
      });
    });

    const colCam = tot.greaterThan(0.0).select(acc.div(max(tot, 1e-6)), vec3(0.5)).toVar();
    const hPiedra = tot.greaterThan(0.0).select(accH.div(max(tot, 1e-6)), float(0.5));
    const cNormPert = tot.greaterThan(0.0).select(accN.div(max(tot, 1e-6)), vec2(0.0)).toVar();
    const cRoughPbr = tot.greaterThan(0.0).select(clamp(accR.div(max(tot, 1e-6)), 0.35, 0.98), float(0.90)).toVar();
    const aoCam = tot.greaterThan(0.0).select(clamp(accAO.div(max(tot, 1e-6)), 0.58, 1.0), float(1.0)).toVar();
    const cPesoTierra = tot.greaterThan(0.0).select(clamp(pesoTierra.div(max(tot, 1e-6)), 0.0, 1.0), float(0.0));
    const cCharco = float(0.0).toVar();
    const alfa = vExtra.z.toVar();

    // Detalle cercano en caminos de tierra
    If(cPesoTierra.greaterThan(0.02), () => {
      const wp = vPosCam.xz;
      const manchaHum = hS.fbmSuelo(wp.mul(0.34).add(vec2(3.7, -8.1)));
      const rodada = smoothstep(0.10, 0.72, abs(vExtra.x));
      const nGrav = hS.fbmSuelo(wp.mul(0.95).sub(vec2(5.4, 2.8)));
      const gravMask = smoothstep(0.36, 0.74, nGrav.add(rodada.mul(0.22))).mul(cPesoTierra);
      const resG = hS.muestraCompleta(float(8.0), vUvCam.mul(2.15), cdx.mul(2.15), cdy.mul(2.15), u.uRuptura, float(1.0));
      const chGrav = resG.get('ch'), npGrav = resG.get('np');
      const granoFino = hS.ruidoSuelo(wp.mul(11.5).add(vec2(1.9, -4.3)));
      const piedrecilla = smoothstep(0.70, 0.92, granoFino).mul(float(0.45).add(gravMask.mul(0.55)));
      const tierraVar = colCam.mul(mix(vec3(0.76, 0.74, 0.72), vec3(1.16, 1.11, 1.04), manchaHum))
        .mul(mix(1.06, 0.88, rodada.mul(0.65))).toVar();
      tierraVar.assign(mix(tierraVar, chGrav.rgb.mul(vec3(0.92, 0.90, 0.86)), gravMask.mul(0.44)));
      tierraVar.assign(mix(tierraVar, tierraVar.mul(1.24).add(vec3(0.05, 0.048, 0.044)), piedrecilla.mul(0.48).mul(cPesoTierra)));
      colCam.assign(mix(colCam, tierraVar, cPesoTierra));
      cNormPert.assign(mix(cNormPert, cNormPert.mul(1.35).add(npGrav.rg.mul(2.0).sub(1.0).mul(float(0.45).add(gravMask.mul(0.55)))), cPesoTierra));
      cRoughPbr.assign(mix(cRoughPbr, mix(0.95, 0.78, gravMask.mul(0.6).add(piedrecilla.mul(0.4))), cPesoTierra));
      aoCam.assign(mix(aoCam, aoCam.mul(mix(0.84, 1.06, chGrav.a.mul(0.55).add(granoFino.mul(0.45)))), cPesoTierra));
    });

    // Piedra colocada: variación por zona
    If(vExtra.x.greaterThanEqual(0.0).and(suelto.lessThan(0.5)), () => {
      colCam.mulAssign(
        mix(vec3(0.82, 0.83, 0.84), vec3(1.15, 1.12, 1.06), hS.fbmSuelo(vPosCam.xz.mul(0.21).add(6.3)))
          .mul(mix(1.06, 0.88, smoothstep(0.35, 0.95, vExtra.x)))
      );
    });

    // Tierra, grava y barro: rodadas, charcos y hierba central
    If(vExtra.x.greaterThanEqual(0.0).and(suelto.greaterThan(0.02)), () => {
      const wr = vPosCam.xz;
      const nR = hS.fbmSuelo(wr.mul(0.37).add(vec2(8.2, 1.7)));
      const nL = hS.fbmSuelo(wr.mul(0.13).sub(vec2(3.9, 6.4)));
      const dEje = vExtra.x.mul(vExtra.w).mul(0.5).add(nR.sub(0.5).mul(0.34));
      const carro = smoothstep(1.9, 2.6, vExtra.w).mul(suelto);
      const rod = float(1.0).sub(smoothstep(0.10, 0.34, abs(dEje.sub(max(0.72, vExtra.w.mul(0.2))))))
        .mul(carro).mul(smoothstep(0.10, 0.36, nL));
      colCam.mulAssign(mix(vec3(1.0), vec3(0.60, 0.57, 0.54), rod));
      const charco = smoothstep(0.55, 0.9, rod)
        .mul(smoothstep(0.71, 0.77, hS.ruidoSuelo(wr.mul(0.55).add(vec2(1.3, 9.6))).sub(hPiedra.mul(0.06))))
        .mul(max(0.0, suelto.sub(pesoGrava)));
      colCam.mulAssign(mix(1.0, 0.48, charco));
      cRoughPbr.assign(mix(cRoughPbr, 0.12, charco));
      cNormPert.mulAssign(float(1.0).sub(charco.mul(0.92)));
      cCharco.assign(charco);
      const medio = float(1.0).sub(smoothstep(0.12, 0.42, dEje.add(hS.ruidoSuelo(wr.mul(3.1)).sub(0.5).mul(0.30))))
        .mul(carro).mul(smoothstep(0.40, 0.58, nL));
      If(medio.greaterThan(0.02), () => {
        const hierbaMedio = hS.muestraCapa(float(0.0), wr.mul(0.25), dFdx(wr).mul(0.25), dFdy(wr).mul(0.25), float(0.0)).mul(vec3(1.45, 1.30, 1.05));
        colCam.assign(mix(colCam, hierbaMedio, smoothstep(0.25, 0.75, medio.add(float(0.5).sub(hPiedra).mul(0.35))).mul(0.9)));
      });
    });

    // Bordes orgánicos e irregulares
    If(vExtra.x.greaterThanEqual(0.0).and(vExtra.y.lessThan(0.01)).and(u.uRuptura.greaterThan(0.5)), () => {
      const nB = hS.fbmSuelo(vPosCam.xz.mul(0.72).add(vec2(4.1, -7.3)));
      const nF = hS.ruidoSuelo(vPosCam.xz.mul(2.25).add(vec2(-2.9, 6.1)));
      const borde = vExtra.x
        .add(nB.sub(0.5).mul(mix(0.36, 0.62, suelto)))
        .add(nF.sub(0.5).mul(mix(0.14, 0.24, suelto)))
        .sub(hPiedra.sub(0.48).mul(0.30));
      const polvo = smoothstep(0.66, 1.06, borde).mul(0.52);
      const tierraBorde = hS.muestraCapa(float(2.0), vPosCam.xz.mul(0.25), cdx.mul(0.5), cdy.mul(0.5), u.uRuptura);
      colCam.assign(mix(colCam, tierraBorde, polvo));
      alfa.mulAssign(float(1.0).sub(smoothstep(0.84, 1.12, borde)));
    });

    colCam.mulAssign(mix(1.0, aoCam, 0.65));
    colCam.assign(mix(colCam, vec3(0.86), clamp(vExtra.y, 0.0, 1.0)));
    return CaminoOutTSL(colCam, alfa, cNormPert, cRoughPbr, cPesoTierra, cCharco);
  })();

  m.colorNode = resC.get('col');
  m.opacityNode = resC.get('alfa');
  m.roughnessNode = resC.get('rough');
  m.normalNode = Fn(() => {
    const cPT = resC.get('pesoTierra');
    const cCh = resC.get('charco');
    const escCam = mix(1.22, 1.85, cPT);
    const nP = resC.get('nPert');
    const pertW = vec3(nP.x, 0.0, nP.y).mul(escCam).toVar();
    If(cPT.greaterThan(0.02), () => {
      const gp = vPosCam.xz.mul(5.8);
      const dG = hS.pendienteRuido(gp).mul(0.62).add(hS.pendienteRuido(gp.mul(2.6).add(vec2(4.3, -2.1))).mul(0.988));
      pertW.addAssign(vec3(dG.x, 0.0, dG.y).mul(0.42).mul(cPT).mul(float(1.0).sub(cCh)));
    });
    return normalize(normalViewGeometry.sub(cameraViewMatrix.toMat3().mul(pertW)));
  })();

  return m;
}
export const escalaCamino = tipo => (CAPA_CAMINO[tipo] || CAPA_CAMINO.tierra)[1];
export const capaCamino = tipo => (CAPA_CAMINO[tipo] || CAPA_CAMINO.tierra)[0];

// UV en metros para formas básicas (proyección según la normal de cada cara): la textura no se estira con el tamaño
// También genera uv2 para que aoMap funcione en Three.js.
export function uvEnMetros(geo, metros) {
  const p = geo.attributes.position, n = geo.attributes.normal;
  if (!p || !n) return geo;
  const uv = new Float32Array(p.count * 2);
  for (let i = 0; i < p.count; i++) {
    const ax = Math.abs(n.getX(i)), ay = Math.abs(n.getY(i)), az = Math.abs(n.getZ(i));
    let a, b;
    if (ay >= ax && ay >= az) { a = p.getX(i); b = p.getZ(i); } else if (ax >= az) { a = p.getZ(i); b = p.getY(i); } else { a = p.getX(i); b = p.getY(i); }
    uv[i * 2] = a / metros; uv[i * 2 + 1] = b / metros;
  }
  geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  geo.setAttribute('uv2', new THREE.BufferAttribute(new Float32Array(uv), 2));
  return geo;
}
