// Rocas del campo con fotos reales de roca (assets/rocas/, recortadas del atlas del terreno: ambientCG, CC0)
// y formas esculpidas con Blender (tools/blender/rocas.py): canto rodado, losa, bloque fracturado, aguja, roca partida…
// Material TSL (WebGPU / WebGLBackend): la textura se proyecta desde los tres ejes del mundo (sin costuras ni estiramientos),
// con su mapa de relieve y una segunda pasada a otra escala que rompe la repetición.
import * as THREE from 'three/webgpu';
import {
  Fn, If, float, vec2, vec3, vec4, mat2, uniform, texture, varying,
  positionWorld, normalWorldGeometry, cameraPosition, output,
  abs, dot, normalize, length, pow, max, clamp, mix, smoothstep,
  transformNormalToView
} from 'three/tsl';
import { ruido2TSL } from './tsl-ayuda.js';
import { ROCAS } from './esculturas/rocas-datos.js';
import { leerEscultura } from './esculturas/leer.js';
const rutaMundos = r => (typeof r === 'string' && r && !/^([a-z][a-z0-9+.-]*:|\/)/i.test(r) ? (globalThis.MUNDOS_BASE || '') : '') + r; // MUNDOS_BASE: carpeta de esta copia (p. ej. 'vendor/mundos/')

export const FORMAS_ROCA = [['variada', 'Variadas'], ['canto', 'Canto rodado'], ['losa', 'Losa'], ['bloque', 'Bloque fracturado'], ['aguja', 'Aguja'], ['partida', 'Roca partida'], ['risco', 'Risco (columna de caras planas)']];
export const PIEDRAS = [['mezcla', 'Mezcla'], ['granito', 'Granito con líquenes'], ['gris', 'Caliza gris'], ['musgo', 'Con musgo'], ['estratos', 'En estratos'], ['ocre', 'Arenisca ocre'], ['oscura', 'Pizarra oscura'], ['nevada', 'Roca con nieve']];
const FORMAS = ['canto', 'losa', 'bloque', 'aguja', 'partida', 'risco'];
// Calibración equilibrada para las texturas PBR HD 512px de roca (conserva detalle en sombra sin quemar luces)
const GANANCIA = { granito: 1.05, gris: 1.08, musgo: 1.10, estratos: 1.05, ocre: 1.08, oscura: 1.20, nevada: 1.06 };

// Ruido de valor 3D sencillo (determinista)
function ruido3(semilla) {
  const h = (x, y, z) => { const s = Math.sin(x * 127.1 + y * 311.7 + z * 74.7 + semilla * 17.3) * 43758.5453; return s - Math.floor(s); };
  const n = (x, y, z) => {
    const ix = Math.floor(x), iy = Math.floor(y), iz = Math.floor(z);
    let fx = x - ix, fy = y - iy, fz = z - iz;
    fx = fx * fx * (3 - 2 * fx); fy = fy * fy * (3 - 2 * fy); fz = fz * fz * (3 - 2 * fz);
    const l = (a, b, t) => a + (b - a) * t;
    return l(l(l(h(ix, iy, iz), h(ix + 1, iy, iz), fx), l(h(ix, iy + 1, iz), h(ix + 1, iy + 1, iz), fx), fy),
      l(l(h(ix, iy, iz + 1), h(ix + 1, iy, iz + 1), fx), l(h(ix, iy + 1, iz + 1), h(ix + 1, iy + 1, iz + 1), fx), fy), fz) * 2 - 1;
  };
  return (x, y, z) => n(x, y, z) * 0.6 + n(x * 2.1, y * 2.1, z * 2.1) * 0.28 + n(x * 4.7, y * 4.7, z * 4.7) * 0.12;
}

// Proyecta las coordenadas de la foto desde el eje al que mira cada vértice (para los materiales que no la proyectan solos)
function ponerUV(g, esc) {
  const p = g.attributes.position, n = g.attributes.normal, uv = new Float32Array(p.count * 2);
  for (let i = 0; i < p.count; i++) {
    const ax = Math.abs(n.getX(i)), ay = Math.abs(n.getY(i)), az = Math.abs(n.getZ(i)), x = p.getX(i), y = p.getY(i), z = p.getZ(i);
    const arriba = ay >= ax && ay >= az, lado = ax >= az;
    uv[i * 2] = (arriba || !lado ? x : z) * esc;
    uv[i * 2 + 1] = (arriba ? z : y) * esc;
  }
  g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  g.setAttribute('uv2', new THREE.BufferAttribute(new Float32Array(uv), 2));
}

const GEOS = {};
// Geometría de una roca de radio ~1, apoyada en y = 0 (con un poco enterrado). variante: 0, 1, 2…
export function geoRocaForma(forma, variante = 0) {
  const vIdx = Math.abs(Math.floor(Number(variante) || 0));
  if (!FORMAS.includes(forma)) forma = FORMAS[vIdx % FORMAS.length];
  const clave = forma + vIdx % 3;
  if (GEOS[clave]) return GEOS[clave];
  const { geo: g, sombra } = leerEscultura(ROCAS[clave]), p = g.attributes.position, N = ruido3(vIdx % 3 * 7.31 + FORMAS.indexOf(forma) * 3.17 + 1);
  g.computeBoundingBox();
  const alto = g.boundingBox.max.y - g.boundingBox.min.y, col = new Float32Array(p.count * 3);
  // color por vértice: la sombra de grietas y huecos, y más oscuro abajo (suciedad y contacto con el suelo)
  for (let i = 0; i < p.count; i++) {
    const y = p.getY(i) / alto, tierra = 0.74 + Math.min(1, Math.max(0, y + 0.1) * 2.2) * 0.26;
    const c = Math.min(1.1, (0.42 + 0.7 * sombra[i]) * tierra + N(p.getX(i) * 3, p.getY(i) * 3, p.getZ(i) * 3) * 0.08);
    col[i * 3] = c; col[i * 3 + 1] = c * 0.98; col[i * 3 + 2] = c * 0.95;
  }
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  ponerUV(g, 0.55);
  g.computeBoundingSphere();
  g.userData.compartida = true;
  return (GEOS[clave] = g);
}

// Bloques y formaciones de las paredes: centrados para empotrarse. El color de vértice es claro para fundirse con el
// shader del acantilado; solo oscurece grietas y huecos.
function geoPared(clave, semilla, escUV) {
  if (GEOS[clave]) return GEOS[clave];
  const { geo: g, sombra } = leerEscultura(ROCAS[clave]), p = g.attributes.position, n = g.attributes.normal, N = ruido3(semilla), col = new Float32Array(p.count * 3);
  for (let i = 0; i < p.count; i++) {
    const c = Math.min(1.08, (0.90 + n.getY(i) * 0.07 + N(p.getX(i) * 2.2, p.getY(i) * 2.2, p.getZ(i) * 2.2) * 0.06) * (0.62 + 0.46 * sombra[i]));
    col[i * 3] = c; col[i * 3 + 1] = c * 0.99; col[i * 3 + 2] = c * 0.975;
  }
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  ponerUV(g, escUV);
  g.computeBoundingSphere();
  g.userData.compartida = true;
  return (GEOS[clave] = g);
}
export function geoBoulderAcantilado() { return geoPared('saliente', 47.13, 0.42); }
// Formaciones globales de acantilado (contrafuertes angulosos, estratos, columnas de basalto u obsidiana)
const SEM_FORMACION = { caliza_estratificada: 617, granito_anguloso: 823, basalto_columnar: 911, volcanica_obsidiana: 947 };
export function geoFormacionAcantilado(estilo) {
  const clave = SEM_FORMACION[estilo] ? estilo : 'granito_anguloso';
  return geoPared(clave, SEM_FORMACION[clave], 0.35);
}
// Trozo de pared con repisas y grietas, de 2 × 2 y mirando a +Z, para pegar a un acantilado (js/detalle-acantilado.js)
export function geoLienzo(variante) { return geoPared('lienzo' + (variante ? 1 : 0), 733 + (variante ? 1 : 0), 0.35); }
// Piedra caída, de radio 1 y muy pocas caras
export function geoCascote(variante) { return geoPared('cascote' + (variante ? 1 : 0), 757 + (variante ? 1 : 0), 0.42); }

const TEX = {}, MATS = {};
const reflejo = relieve => relieve < 1 ? 0.78 : 1; // la piedra labrada tiene caras grandes: con todo el reflejo del cielo azulea
let pbrRocasActivo = true;
const ATMO_ROCA = {
  uNeblinaCalida: uniform(0.65),
  uColorBrumaCalida: uniform(new THREE.Color('#b6c8d6')),
  uBaseAltura: uniform(4.5)
};
export function setAtmosferaRocas(intensidad, color, baseAltura) {
  if (intensidad != null) ATMO_ROCA.uNeblinaCalida.value = intensidad;
  if (color) ATMO_ROCA.uColorBrumaCalida.value.copy(color);
  if (baseAltura != null) ATMO_ROCA.uBaseAltura.value = baseAltura;
}
export function setPBRRocas(activo) {
  pbrRocasActivo = !!activo;
  for (const m of Object.values(MATS)) {
    const ns = pbrRocasActivo ? 1.56 * m.userData.relieve : 0.0;
    if (m.normalScale) m.normalScale.set(ns, ns);
    if (m.userData._uNormalScale) m.userData._uNormalScale.value.set(ns, ns);
    m.roughness = pbrRocasActivo ? 0.90 : 0.72;
    m.envMapIntensity = (pbrRocasActivo ? 1.55 : 0.75) * reflejo(m.userData.relieve);
  }
}
function textura(nombre, normal) {
  const k = nombre + (normal ? '_n' : '');
  if (!TEX[k]) {
    const t = new THREE.TextureLoader().load(rutaMundos('assets/rocas/' + k + '.jpg'));
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.anisotropy = 4;
    if (!normal) t.colorSpace = THREE.SRGBColorSpace;
    TEX[k] = t;
  }
  return TEX[k];
}

// Material de roca con la foto «piedra» (granito, gris, musgo, estratos, ocre, oscura, nevada) proyectada en 3 ejes.
// metrosPorFoto: cuántos metros cubre una repetición de la foto.
// tinte (opcional): color que multiplica la foto (para rocas sueltas; las instanciadas lo llevan por instancia).
// relieve (opcional): 1 = roca natural; menos, para piedra labrada.
export function materialRoca(piedra, metrosPorFoto, tinte, relieve = 1) {
  if (!PIEDRAS.some(p => p[0] === piedra) || piedra === 'mezcla') piedra = 'granito';
  const clave = piedra + (metrosPorFoto || 2.2) + (tinte ? '#' + tinte.getHexString() : '') + (relieve !== 1 ? 'r' + relieve : '');
  if (MATS[clave]) return MATS[clave];
  const ns = pbrRocasActivo ? 1.56 * relieve : 0.0;
  const texMap = textura(piedra);
  const texNorm = textura(piedra, true);
  const m = new THREE.MeshStandardNodeMaterial({
    normalScale: new THREE.Vector2(ns, ns),
    vertexColors: true, roughness: pbrRocasActivo ? 0.90 : 0.72, metalness: 0,
    envMapIntensity: (pbrRocasActivo ? 1.55 : 0.75) * reflejo(relieve)
  });
  if (tinte) m.color.copy(tinte);

  const uEscalaRoca = uniform(1 / (metrosPorFoto || 2.2));
  const uGananciaRoca = uniform(GANANCIA[piedra] || 1.25);
  const uNieveRoca = uniform(piedra === 'nevada' ? 1.0 : 0.0);
  const uNormalScale = uniform(new THREE.Vector2(ns, ns));
  const uTinte = uniform(tinte ? tinte.clone() : new THREE.Color(1, 1, 1));
  const tMap = texture(texMap);
  const tNorm = texture(texNorm);

  const vPosRoca = varying(positionWorld, 'vPosRoca');
  const vNorRoca = varying(normalWorldGeometry, 'vNorRoca');
  const giroR = mat2(0.8, -0.6, 0.6, 0.8);

  const datosTri = () => {
    const nRoca = normalize(vNorRoca);
    const aN = abs(nRoca);
    const bRaw = aN.mul(aN).mul(aN).mul(aN);
    const bRoca = bRaw.div(max(bRaw.x.add(bRaw.y).add(bRaw.z), 0.0001));
    const pRoca = vPosRoca.mul(uEscalaRoca);
    const qX = giroR.mul(pRoca.zy.mul(0.29)).add(vec2(0.31, 0.17));
    const qY = giroR.mul(pRoca.xz.mul(0.29)).add(vec2(0.19, 0.43));
    const qZ = giroR.mul(pRoca.xy.mul(0.29)).add(vec2(0.41, 0.23));
    const nMezR = smoothstep(0.20, 0.80,
      ruido2TSL(pRoca.zy.mul(0.24).add(4.1)).mul(bRoca.x)
        .add(ruido2TSL(pRoca.xz.mul(0.24).sub(2.7)).mul(bRoca.y))
        .add(ruido2TSL(pRoca.xy.mul(0.24).add(7.3)).mul(bRoca.z))
    );
    const wMacroR = mix(0.18, 0.80, nMezR);
    return { nRoca, bRoca, pRoca, qX, qY, qZ, wMacroR };
  };

  m.colorNode = Fn(() => {
    const { nRoca, bRoca, pRoca, qX, qY, qZ, wMacroR } = datosTri();
    const cRoca = tMap.sample(pRoca.zy).rgb.mul(bRoca.x)
      .add(tMap.sample(pRoca.xz).rgb.mul(bRoca.y))
      .add(tMap.sample(pRoca.xy).rgb.mul(bRoca.z));
    const c2Roca = tMap.sample(qX).rgb.mul(bRoca.x)
      .add(tMap.sample(qY).rgb.mul(bRoca.y))
      .add(tMap.sample(qZ).rgb.mul(bRoca.z));
    const colRoca = mix(cRoca, c2Roca, wMacroR).toVar();

    // Variación mineral pizarra fría + contraste de vetas/grietas para evitar bloques lisos y pardos
    const varMinR = ruido2TSL(vPosRoca.xy.mul(0.055).add(vec2(vPosRoca.z.mul(0.045), 3.7)));
    const grietaR = smoothstep(0.18, 0.84, ruido2TSL(vPosRoca.xz.mul(0.16).add(vec2(vPosRoca.y.mul(0.24), -1.9))));
    const lumRoca = dot(colRoca, vec3(0.299, 0.587, 0.114));
    const pizarraR = vec3(lumRoca).mul(mix(vec3(0.84, 0.88, 0.93), vec3(0.97, 0.99, 1.02), varMinR));
    colRoca.assign(mix(colRoca, pizarraR, 0.42));
    colRoca.mulAssign(mix(0.80, 1.14, grietaR));

    If(uNieveRoca.greaterThan(0.5), () => {
      const nNieve = ruido2TSL(vPosRoca.xz.mul(0.42).add(2.1)).sub(0.5).mul(0.26);
      const mantoNieve = smoothstep(0.46, 0.84, nRoca.y.add(nNieve));
      colRoca.assign(mix(colRoca, vec3(0.89, 0.93, 0.97), mantoNieve.mul(0.68)));
    }).Else(() => {
      // Parches orgánicos de musgo oscuro en caras superiores de las rocas (normal Y alta)
      const nMusgoR = ruido2TSL(vPosRoca.xz.mul(0.28).add(5.4)).mul(0.62)
        .add(ruido2TSL(vPosRoca.xz.mul(0.92).sub(3.1)).mul(0.38));
      const parMusgoR = smoothstep(0.46, 0.80, nRoca.y.add(nMusgoR.sub(0.48).mul(0.42)))
        .mul(smoothstep(0.28, 0.72, nMusgoR));
      const colMusgoR = mix(vec3(0.16, 0.24, 0.13), vec3(0.24, 0.32, 0.18), varMinR);
      colRoca.assign(mix(colRoca, colMusgoR, parMusgoR.mul(0.52)));
    });
    return colRoca.mul(uGananciaRoca).mul(uTinte);
  })();

  m.normalNode = Fn(() => {
    const { nRoca, bRoca, pRoca, qX, qY, qZ, wMacroR } = datosTri();
    const wN = wMacroR.mul(0.65);
    const nxR = mix(tNorm.sample(pRoca.zy).xyz, tNorm.sample(qX).xyz, wN).mul(2.0).sub(1.0);
    const nyR = mix(tNorm.sample(pRoca.xz).xyz, tNorm.sample(qY).xyz, wN).mul(2.0).sub(1.0);
    const nzR = mix(tNorm.sample(pRoca.xy).xyz, tNorm.sample(qZ).xyz, wN).mul(2.0).sub(1.0);
    const nx = vec3(nxR.xy.mul(uNormalScale).add(nRoca.zy), abs(nxR.z).mul(nRoca.x));
    const ny = vec3(nyR.xy.mul(uNormalScale).add(nRoca.xz), abs(nyR.z).mul(nRoca.y));
    const nz = vec3(nzR.xy.mul(uNormalScale).add(nRoca.xy), abs(nzR.z).mul(nRoca.z));
    const wRoca = normalize(
      vec3(nx.z, nx.y, nx.x).mul(bRoca.x)
        .add(vec3(ny.x, ny.z, ny.y).mul(bRoca.y))
        .add(nz.mul(bRoca.z))
    );
    return transformNormalToView(wRoca);
  })();

  // Suelo suave de relleno ambiental en caras de roca orientadas al cielo para evitar sombras empastadas
  m.emissiveNode = Fn(() => {
    const nW = normalize(vNorRoca);
    const relieveSky = clamp(float(0.56).add(nW.y.mul(0.68).add(0.32).mul(0.44)), 0.36, 1.12);
    const relieveFacet = float(0.86).add(clamp(dot(nW, normalize(vec3(0.45, 0.75, -0.48))).mul(0.5).add(0.5), 0.0, 1.0).mul(0.24));
    return vec3(0.055, 0.064, 0.078).mul(relieveSky.mul(relieveFacet)).mul(uTinte);
  })();

  // Bruma cálida y perspectiva aérea tras la niebla de escena
  m.outputNode = Fn(() => {
    const col = output.rgb.toVar();
    If(ATMO_ROCA.uNeblinaCalida.greaterThan(0.001), () => {
      const dCamR = length(cameraPosition.sub(vPosRoca));
      const fDistR = smoothstep(26.0, 138.0, dCamR);
      const altRelR = smoothstep(5.0, 40.0, vPosRoca.y.sub(ATMO_ROCA.uBaseAltura));
      const brumaR = clamp(fDistR.mul(0.24).add(fDistR.mul(altRelR).mul(0.22)).mul(ATMO_ROCA.uNeblinaCalida), 0.0, 0.38);
      col.assign(mix(col, ATMO_ROCA.uColorBrumaCalida, brumaR));
      const fLejosR = smoothstep(72.0, 310.0, dCamR);
      const altHorizR = smoothstep(3.0, 52.0, vPosRoca.y.sub(ATMO_ROCA.uBaseAltura));
      const brumaHorizR = clamp(
        fLejosR.mul(float(0.44).add(altHorizR.mul(0.34)))
          .mul(smoothstep(0.0, 0.35, ATMO_ROCA.uNeblinaCalida))
          .mul(float(0.62).add(ATMO_ROCA.uNeblinaCalida.mul(0.38))),
        0.0, 0.78
      );
      col.assign(mix(col, ATMO_ROCA.uColorBrumaCalida, brumaHorizR));
    });
    return vec4(col, output.a);
  })();

  m.userData.relieve = relieve;
  m.userData.unible = true; // el shader solo usa la posición del mundo (js/unir-piezas.js)
  m.userData.tslTipo = 'roca-triplanar';
  m.userData._uNormalScale = uNormalScale;
  return (MATS[clave] = m);
}

// Piedras que usa un pedregal en modo «mezcla», según su semilla (dos parecidas, como en un mismo terreno)
export function piedrasDe(piedra, semilla) {
  if (piedra && piedra !== 'mezcla') return [piedra];
  const juegos = [['granito', 'gris'], ['gris', 'musgo'], ['granito', 'musgo'], ['estratos', 'gris'], ['ocre', 'estratos'], ['oscura', 'gris']];
  return juegos[Math.abs(semilla | 0) % juegos.length];
}

// Tinte de las rocas a partir del color elegido: el gris por defecto deja la foto tal cual; otro color la tiñe
export function tinteRoca(color) {
  const c = new THREE.Color(color || '#7d7a74');
  const l = c.r * 0.3 + c.g * 0.59 + c.b * 0.11;
  return c.multiplyScalar(1 / Math.max(0.05, l)).lerp(new THREE.Color(1, 1, 1), 0.35);
}
// Forma de cada roca en el modo «variada»: más cantos y bloques, menos agujas
export function formaAzar(t) {
  return t < 0.33 ? 'canto' : t < 0.58 ? 'bloque' : t < 0.74 ? 'losa' : t < 0.9 ? 'partida' : 'aguja';
}
