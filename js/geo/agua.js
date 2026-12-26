// Cascadas reales: caída parabólica multicapa, rocas húmedas, nacimiento con musgo, poza y bruma
import * as THREE from 'three/webgpu';
import {
  Fn, If, Discard, float, vec2, vec3, vec4, uniform, texture, varying,
  attribute, uv, positionLocal, positionWorld, normalWorldGeometry, cameraPosition,
  fwidth, abs, dot, normalize, length, sqrt, pow, atan, sin, cos,
  min, max, clamp as clampTSL, mix, smoothstep, select
} from 'three/tsl';
import { hash21TSL, ruido2TSL } from '../tsl-ayuda.js';
import { geoRocaForma, geoBoulderAcantilado, materialRoca } from '../rocas.js';
import { crearMaterialPolyHaven, cargarSetPolyHavenPorId } from '../fotorrealismo.js';
import { E, _texturasMusgoReal, _geosVegetacionRuina, clamp, prepararGeoDetalle, crearRnd, piedraDeBioma, texturaBruma, texturaGotaSalpicadura } from './comun.js';

// ---------------------------------------------------------------------------
// 1. CASCADA REAL (salto parabólico multicapa + choque con rocas + dispersión + poza + bruma)
// ---------------------------------------------------------------------------
function geoVeloCascada(ancho, alto, salto, segX, segY, desfaseZ, ensanche, perfil, obstaculos) {
  const geo = new THREE.BufferGeometry();
  const pos = [], uv = [], imp = [], idx = [];
  const listaObs = Array.isArray(obstaculos) ? obstaculos : [];
  for (let iy = 0; iy <= segY; iy++) {
    const ty = iy / segY; // 0 = labio superior, 1 = pie de la cascada
    const factorAncho = (perfil && typeof perfil.anchoEn === 'function')
      ? perfil.anchoEn(ty)
      : (0.90 + ty * ensanche);
    const w = ancho * factorAncho;
    for (let ix = 0; ix <= segX; ix++) {
      const tx = ix / segX;
      let x = (tx - 0.5) * w;
      let y, z;
      let espumaPerfil = 0;
      if (perfil) {
        const pt = perfil(x, tx, ty, desfaseZ);
        y = pt.y;
        z = pt.z;
        if (pt.espumaExtra) espumaPerfil = pt.espumaExtra;
      } else {
        // Respaldo sin terreno: caída parabólica clásica
        y = alto * (1 - Math.pow(ty, 1.52));
        z = desfaseZ + salto * (1 - Math.pow(1 - ty, 1.85));
      }
      // Ligera ondulación orgánica pegada a la roca (sin despegar la lámina dejando huecos laterales)
      const curva = Math.sin(tx * Math.PI) * (0.04 + ty * 0.06) + Math.sin(tx * 11.3 + ty * 4.7) * 0.032;
      z += curva;

      // Deformación física 3D al chocar con las rocas del salto y flancos:
      // 1) Rebote balístico hacia afuera (+Z) al golpear la corona de la roca
      // 2) División / apertura lateral (±X) rodeando el volumen de piedra
      // 3) Acumulación de espuma blanca (aImpacto.x), desvío de estrías (aImpacto.y) y calado sobre el lomo (aImpacto.z)
      let pushX = 0;
      let pushZ = 0;
      let espumaChoque = espumaPerfil;
      let desvioX = 0;
      let abertura = 0;

      for (let oi = 0; oi < listaObs.length; oi++) {
        const o = listaObs[oi];
        if (o.tipo === 'poza') continue; // Las rocas de la poza dispersan spray/gotas al pie, no el velo aéreo
        const rxEf = Math.max(0.45, o.rx * 1.18 + 0.26);
        const dx = x - o.x;
        const ax = Math.abs(dx);
        const maxX = rxEf * 2.15;
        if (ax > maxX) continue;

        const dy = y - o.y;
        const ryEf = Math.max(0.35, o.ry * 1.12 + 0.24);
        const dyBajo = o.yCorona - y; // > 0 por debajo de la corona de impacto
        const longEstela = Math.max(2.2, o.ry * 3.4 + o.velImpacto * 0.58);
        if (dy > ryEf * 1.55 || dyBajo > longEstela) continue;

        // Comprobar cercanía en profundidad Z entre el chorro y la roca
        const dzProx = Math.abs(z - o.zFrente);
        const alcanceZ = Math.max(1.35, o.rz * 1.65 + 0.75);
        if (dzProx > alcanceZ && dyBajo < ryEf * 0.6) continue;
        const pesoZ = clamp(1 - dzProx / (alcanceZ * 1.35), 0.15, 1.0);

        const signo = dx >= 0 ? 1 : -1;
        // Perfil lateral suave del impacto (más ancho conforme la estela se abre aguas abajo)
        const ensancheEstela = dyBajo > 0 ? (1 + clamp(dyBajo / longEstela, 0, 1) * 0.68) : 1.0;
        const nx = ax / (rxEf * ensancheEstela);
        const envX = nx < 1.35 ? Math.pow(Math.max(0, 1 - (nx / 1.35) * (nx / 1.35)), 1.45) : 0;
        if (envX <= 0.001) continue;

        const fuerza = o.fuerza * pesoZ;

        // A) Zona de golpe directo en la corona / frente de la roca
        const ny = dy / ryEf;
        const dist2 = (dx / rxEf) * (dx / rxEf) + ny * ny;
        if (dist2 < 1.95) {
          const hit = Math.pow(Math.max(0, 1 - dist2 / 1.95), 1.35) * fuerza;
          // Si el chorro toca la roca, rebota hacia adelante por encima de su cara frontal
          const zObjRoca = o.zFrente + 0.16 + Math.min(0.85, o.velImpacto * 0.14);
          const saltoRoca = Math.max(0.22, zObjRoca - z);
          pushZ = Math.max(pushZ, saltoRoca * hit);

          // Desvío lateral máximo en los hombros de la roca (solo rocas interiores y amortiguado en los bordes para no estrechar el contorno)
          const factorHombro = Math.sin(clamp(ax / rxEf, 0, 1) * Math.PI * 0.85);
          if (o.tipo !== 'flanco') {
            pushX += signo * factorHombro * Math.min(0.45, rxEf * 0.30) * hit;
          }
          desvioX += signo * factorHombro * hit * 1.05;

          // Cresta muy espumosa justo donde rompe el agua contra la piedra
          espumaChoque = Math.max(espumaChoque, hit * 1.25);

          // Abertura orgánica en el centro frontal del lomo para que la piedra húmeda asome rodeada de espuma
          if (o.tipo === 'saliente' && dist2 < 0.78 && z < o.zFrente + 0.45) {
            const pNariz = Math.pow(Math.max(0, 1 - dist2 / 0.78), 1.3) * fuerza;
            abertura = Math.max(abertura, pNariz * 0.88);
          }
        }

        // B) Estela turbulenta y arco de caída tras el rebote (debajo de la corona)
        if (dyBajo > -ryEf * 0.25 && dyBajo < longEstela) {
          const uEst = clamp((dyBajo + ryEf * 0.25) / (longEstela + ryEf * 0.25), 0, 1);
          // Arco parabólico de rebote: sube hacia afuera tras el choque y cae por gravedad
          const arcoZ = Math.sin(Math.pow(uEst, 0.72) * Math.PI) * (0.24 + Math.min(0.65, o.velImpacto * 0.12));
          pushZ = Math.max(pushZ, arcoZ * envX * fuerza);

          // Separación progresiva en "V" aguas abajo del bloque (interna, sin pinzar el contorno exterior)
          const vSplit = Math.sin(clamp(nx, 0, 1.15) * Math.PI * 0.82) * Math.sin(uEst * Math.PI * 0.85);
          if (o.tipo !== 'flanco') {
            pushX += signo * vSplit * Math.min(0.32, rxEf * 0.20) * fuerza * (1 - uEst * 0.45);
          }
          desvioX += signo * vSplit * fuerza * (1 - uEst * 0.55) * 0.85;

          // Estela blanca aireada desvaneciéndose suavemente aguas abajo
          const estelaEsp = envX * Math.pow(1 - uEst, 0.78) * fuerza * 0.95;
          espumaChoque = Math.max(espumaChoque, estelaEsp);
        }
      }

      // Amortiguar pushX a 0 en los bordes laterales (tx=0 y tx=1) para garantizar que la silueta se ensanche siempre con cada golpe
      const mascaraInterior = Math.sin(tx * Math.PI);
      x += clamp(pushX * mascaraInterior, -ancho * 0.14, ancho * 0.14);
      z += clamp(pushZ, 0, Math.min(0.55, Math.max(0.26, salto * 0.22)));

      pos.push(x, y, z);
      uv.push(tx, 1 - ty); // v = 1 arriba, v = 0 abajo
      imp.push(clamp(espumaChoque, 0, 1.45), clamp(desvioX, -1.2, 1.2), clamp(abertura, 0, 1.0));
    }
  }
  const stride = segX + 1;
  for (let iy = 0; iy < segY; iy++) {
    for (let ix = 0; ix < segX; ix++) {
      const a = iy * stride + ix, b = a + 1, c = a + stride, d = c + 1;
      idx.push(a, c, b, b, c, d);
    }
  }
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  geo.setAttribute('aImpacto', new THREE.Float32BufferAttribute(imp, 3));
  geo.setIndex(idx);
  geo.computeVertexNormals();
  return geo;
}

// Construye abanicos 3D de agua dispersada que salen despedidos desde las rocas golpeadas por el chorro (1 sola malla fusionada)
function construirVelosDispersion(obstaculos, alto, yPieCentro, rnd) {
  const candidatos = obstaculos
    .filter(o => o.tipo === 'saliente' || (o.tipo === 'flanco' && o.fuerza >= 0.55))
    .sort((a, b) => (b.fuerza * b.velImpacto) - (a.fuerza * a.velImpacto))
    .slice(0, 6);
  if (!candidatos.length) return null;

  const pos = [], uv = [], imp = [], idx = [];
  let vBase = 0;

  for (let ci = 0; ci < candidatos.length; ci++) {
    const o = candidatos[ci];
    // Cada saliente genera 2 abanicos laterales (izquierda y derecha) y 1 pluma frontal central
    const lados = o.tipo === 'saliente' ? [-1, 0, 1] : [o.x >= 0 ? -1 : 1];
    for (let li = 0; li < lados.length; li++) {
      const lado = lados[li];
      const esCentro = lado === 0;
      const anchoAbanico = esCentro
        ? clamp(o.rx * 0.72, 0.38, 1.15)
        : clamp(o.rx * 0.56, 0.32, 0.92);
      const caidaDisp = clamp(Math.min(o.yCorona - yPieCentro + 0.2, 1.1 + o.velImpacto * 0.42), 0.9, Math.max(1.4, alto * 0.22));
      const empujeZ = (esCentro ? 0.52 : 0.38) + Math.min(0.75, o.velImpacto * 0.14) + rnd() * 0.14;
      const empujeX = lado * (0.28 + Math.min(0.55, o.velImpacto * 0.10) + rnd() * 0.12);
      const reboteY = (esCentro ? 0.22 : 0.16) + Math.min(0.36, o.velImpacto * 0.05);

      const segU = 5;
      const segV = 7;
      const xOrig = o.x + lado * o.rx * 0.32;
      const yOrig = o.yCorona - o.ry * 0.08;
      const zOrig = o.zFrente + 0.04;

      for (let iv = 0; iv <= segV; iv++) {
        const tv = iv / segV; // 0 = choque en la roca, 1 = dispersión al caer
        const wCur = anchoAbanico * (0.48 + tv * 0.82);
        // Trayectoria parabólica real: sube brevemente por el choque y cae acelerada por gravedad
        const yC = yOrig + reboteY * Math.sin(Math.min(1, tv * 1.8) * Math.PI * 0.5) - caidaDisp * Math.pow(tv, 1.62);
        const zC = zOrig + empujeZ * Math.pow(tv, 0.82);
        const xC = xOrig + empujeX * Math.pow(tv, 0.88);

        for (let iu = 0; iu <= segU; iu++) {
          const tu = iu / segU;
          const off = (tu - 0.5) * wCur;
          // Orientar ligeramente el abanico en ángulo respecto al eje lateral para darle volumen 3D
          const ang = lado * 0.42;
          const vx = xC + off * Math.cos(ang);
          const vz = zC - off * Math.sin(ang) + Math.sin(tu * Math.PI) * (0.14 + tv * 0.22);
          const vy = yC - Math.abs(tu - 0.5) * 0.28 * tv;

          pos.push(vx, vy, vz);
          uv.push(tu, 1 - tv);
          // Espuma muy intensa al romper contra la piedra, afinándose hacia spray al final del abanico
          imp.push(1.25 - tv * 0.45, lado * 0.65, 0.0);
        }
      }

      const st = segU + 1;
      for (let iv = 0; iv < segV; iv++) {
        for (let iu = 0; iu < segU; iu++) {
          const a = vBase + iv * st + iu, b = a + 1, c = a + st, d = c + 1;
          idx.push(a, c, b, b, c, d);
        }
      }
      vBase += (segU + 1) * (segV + 1);
    }
  }

  if (!pos.length) return null;
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  geo.setAttribute('aImpacto', new THREE.Float32BufferAttribute(imp, 3));
  geo.setIndex(idx);
  geo.computeVertexNormals();
  return geo;
}

// Estilos de agua predefinidos para cascadas (paletas naturales de montaña sin cian saturado; lava intacta)
const ESTILOS_AGUA_CASCADA = {
  cristalina: { base: '#2b4450', claro: '#7492a0', espuma: '#eef4f8', factorEspuma: 1.08, alfa: 0.72, vel: 1.0,  brumaCol: '#eef4f8' },
  espumosa:   { base: '#38525f', claro: '#91acb8', espuma: '#f4f8fb', factorEspuma: 1.38, alfa: 0.80, vel: 1.18, brumaCol: '#f2f7fa' },
  turquesa:   { base: '#274b57', claro: '#6c959f', espuma: '#ecf4f7', factorEspuma: 1.12, alfa: 0.74, vel: 1.04, brumaCol: '#ebf3f6' },
  esmeralda:  { base: '#244b43', claro: '#5f8a7d', espuma: '#e9f2ee', factorEspuma: 1.02, alfa: 0.74, vel: 0.96, brumaCol: '#e6f0ec' },
  oscura:     { base: '#1c2d38', claro: '#4d6675', espuma: '#dae5ed', factorEspuma: 0.92, alfa: 0.76, vel: 1.10, brumaCol: '#dbe5ec' },
  termal:     { base: '#446874', claro: '#8eb1bc', espuma: '#f1f7fa', factorEspuma: 1.16, alfa: 0.76, vel: 0.86, brumaCol: '#eef5f8' },
  hielo:      { base: '#4e738c', claro: '#98bcd0', espuma: '#f0f7fc', factorEspuma: 1.08, alfa: 0.78, vel: 0.72, brumaCol: '#ebf4fa' },
  lava:       { base: '#ff4d12', claro: '#ffae30', espuma: '#ffe27a', factorEspuma: 1.0,  alfa: 0.92, vel: 0.55, brumaCol: '#ff9d42' }
};

const CACHE_TEX_AGUA = new Map();
function texturaAguaCascada(estilo) {
  const k = estilo || 'cristalina';
  if (CACHE_TEX_AGUA.has(k)) return CACHE_TEX_AGUA.get(k);
  if (typeof document === 'undefined') return null;
  const tam = 256;
  const cv = document.createElement('canvas'); cv.width = cv.height = tam;
  const ctx = cv.getContext('2d');
  const def = ESTILOS_AGUA_CASCADA[k] || ESTILOS_AGUA_CASCADA.cristalina;
  const rnd = crearRnd(k.split('').reduce((a, c) => a * 37 + c.charCodeAt(0), 19));

  ctx.fillStyle = def.base;
  ctx.fillRect(0, 0, tam, tam);

  // Bandas verticales de flujo y filamentos espumosos en bucle (seamless en X e Y)
  const nHilos = k === 'espumosa' ? 190 : (k === 'hielo' ? 110 : 140);
  for (let i = 0; i < nHilos; i++) {
    const x = rnd() * tam;
    const y = rnd() * tam;
    const w = (k === 'espumosa' ? 2.5 : 1.5) + rnd() * (k === 'hielo' ? 6.5 : 4.5);
    const h = 28 + rnd() * 96;
    const esClaro = rnd() < (k === 'espumosa' ? 0.65 : 0.45);
    const g = ctx.createLinearGradient(x, y, x, y + h);
    const colA = esClaro ? def.espuma : def.claro;
    g.addColorStop(0, 'rgba(255,255,255,0)');
    g.addColorStop(0.35, colA);
    g.addColorStop(0.70, colA);
    g.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.globalAlpha = esClaro ? (0.22 + rnd() * 0.34) : (0.18 + rnd() * 0.28);
    ctx.fillStyle = g;
    for (const dy of [-tam, 0, tam]) {
      ctx.fillRect(x, y + dy, w, h);
    }
  }
  // Microburbujas y destellos cáusticos
  ctx.globalAlpha = 0.24;
  ctx.fillStyle = def.espuma;
  const nBurb = k === 'espumosa' ? 320 : 150;
  for (let i = 0; i < nBurb; i++) {
    const bx = rnd() * tam, by = rnd() * tam, r = 0.8 + rnd() * 2.4;
    ctx.beginPath(); ctx.arc(bx, by, r, 0, Math.PI * 2); ctx.fill();
  }
  ctx.globalAlpha = 1;

  const tex = new THREE.CanvasTexture(cv);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  CACHE_TEX_AGUA.set(k, tex);
  return tex;
}

// Obtiene la piedra y el color real de la montaña en (x, z) para que las rocas de la cascada se integren con la ladera
function colorYPiedraMontana(esc, x, z, p, lava) {
  const piedraAuto = (E && E.piedraPared && esc)
    ? E.piedraPared(esc, x, z)
    : piedraDeBioma(esc, 'auto');
  // Las texturas de roca (gris, granito, estratos, musgo...) ya contienen su propio albedo mineral:
  // usar un tinte cercano al blanco modulado solo por el bioma evita el doble oscurecimiento que volvía negras las piedras grises.
  const col = new THREE.Color(lava ? '#5a3f38' : '#f4f2ee');
  const bio = esc && esc.terreno && esc.terreno.bioma;
  const tinteP = E && E.BIOMAS && E.BIOMAS[bio] && E.BIOMAS[bio].tintePared;
  if (!lava && Array.isArray(tinteP)) {
    col.r = clamp(col.r * tinteP[0], 0.65, 1.0);
    col.g = clamp(col.g * tinteP[1], 0.65, 1.0);
    col.b = clamp(col.b * tinteP[2], 0.65, 1.0);
  }
  // Oscurecimiento muy sutil de humedad (el aspecto mojado se apoya sobre todo en roughness baja + brillo especular)
  col.multiplyScalar(lava ? 0.78 : 0.94);
  const piedra = (p.piedra && p.piedra !== 'auto') ? p.piedra : (lava ? 'oscura' : (piedraAuto || 'granito'));
  return { piedra, piedraMontana: piedraAuto || 'granito', colorBase: col };
}

function crearMaterialCascada(opts) {
  const { colorHex, estiloAgua, alto, ancho, lava, bruma, tiempoUniform, capaInterna, esDispersion, aguaPolyHaven, faseTramo } = opts;
  const def = ESTILOS_AGUA_CASCADA[estiloAgua] || ESTILOS_AGUA_CASCADA.cristalina;
  // Templar tonos cian excesivos en escenarios previos hacia agua de montaña natural (salvo lava)
  const colEstilo = new THREE.Color(def.base);
  const col = new THREE.Color(colorHex || def.base);
  if (!lava) {
    col.lerp(colEstilo, 0.62);
    const hsl = { h: 0, s: 0, l: 0 };
    col.getHSL(hsl);
    col.setHSL(hsl.h, Math.min(hsl.s, 0.34), clamp(hsl.l, 0.16, 0.34));
  }
  const colClaro = new THREE.Color(def.claro);
  const colEsp = new THREE.Color(def.espuma);
  const texInicial = texturaAguaCascada(lava ? 'lava' : estiloAgua);
  const baseAlfa = esDispersion
    ? def.alfa * 0.68
    : (capaInterna ? def.alfa * 0.58 : def.alfa);
  const _texDummyAgua = new THREE.DataTexture(new Uint8Array([128, 128, 128, 255]), 1, 1);
  _texDummyAgua.minFilter = _texDummyAgua.magFilter = THREE.LinearFilter;
  _texDummyAgua.generateMipmaps = false;
  _texDummyAgua.needsUpdate = true;
  const uTiempoRef = tiempoUniform || { value: 0 };
  const uTiempo = uTiempoRef.isNode ? uTiempoRef : uniform(uTiempoRef.value || 0).onFrameUpdate(() => uTiempoRef.value || 0);
  const uColor = uniform(col);
  const uColorClaro = uniform(colClaro);
  const uColorEspuma = uniform(colEsp);
  const uAlto = uniform(Math.max(1, alto));
  const uAncho = uniform(Math.max(1, ancho));
  const uLava = uniform(lava ? 1.0 : 0.0);
  const uBruma = uniform(bruma);
  const uInterna = uniform(capaInterna ? 1.0 : 0.0);
  const uDispersion = uniform(esDispersion ? 1.0 : 0.0);
  const uFactorEspuma = uniform(esDispersion ? def.factorEspuma * 1.42 : def.factorEspuma);
  const uVelEstilo = uniform(esDispersion ? def.vel * 1.28 : def.vel);
  const uBaseAlpha = uniform(baseAlfa);
  const uFaseTramo = uniform(faseTramo || 0.0);
  const uTexAgua = texture(texInicial || _texDummyAgua);
  const uUsarTexAgua = uniform(texInicial ? (aguaPolyHaven ? 0.68 : 0.34) : 0.0);
  const uLuzDia = uniform(1.0);

  const aImpacto = attribute('aImpacto', 'vec3');
  const vImpacto = varying(aImpacto, 'vCascImpacto');

  const mat = new THREE.MeshBasicNodeMaterial({
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    toneMapped: false,
    fog: true
  });

  mat.positionNode = Fn(() => {
    const vUv = uv();
    const p = positionLocal.toVar();
    const caida = float(1.0).sub(vUv.y);
    const vel = select(uLava.greaterThan(0.5), float(1.6), float(5.0));
    const turbRoca = aImpacto.x;
    const vib = sin(vUv.y.mul(13.0).add(uTiempo.mul(vel)).add(vUv.x.mul(8.5)).add(uFaseTramo.mul(3.1)))
      .mul(caida.mul(0.065).add(turbRoca.mul(0.08)));
    const choqueAlta = sin(vUv.y.mul(26.0).add(uTiempo.mul(vel.mul(2.05))).sub(vUv.x.mul(15.0)).add(uFaseTramo))
      .mul(0.048).mul(turbRoca);
    p.z.addAssign(vib.add(choqueAlta));
    p.x.addAssign(aImpacto.y.mul(float(0.042).add(sin(uTiempo.mul(vel.mul(1.55)).add(vUv.y.mul(17.0))).mul(0.032))));
    If(uDispersion.greaterThan(0.5), () => {
      p.z.addAssign(sin(vUv.y.mul(18.0).add(uTiempo.mul(vel.mul(1.85))).add(vUv.x.mul(7.0))).mul(0.055).mul(caida));
    });
    return p;
  })();

  const resCasc = Fn(() => {
    const vUv = uv();
    const caida = float(1.0).sub(vUv.y);
    const vel = select(uLava.greaterThan(0.5), float(0.55), float(1.42).add(clampTSL(uAlto.mul(0.035), 0.0, 0.85))).mul(uVelEstilo);
    const sx = max(1.6, uAncho.mul(0.92));
    const sy = max(1.6, uAlto.mul(0.28));
    const impEsp = clampTSL(vImpacto.x, 0.0, 1.45);
    const impDesv = vImpacto.y;
    const impAbre = clampTSL(vImpacto.z, 0.0, 1.0);
    const uCurvo = vUv.x.sub(impDesv.mul(0.14));
    const agit = impEsp.mul(0.55);

    const outCol = vec3(0.0).toVar();
    const outAlfa = float(0.0).toVar();

    If(uLava.lessThan(0.5), () => {
      const x = uCurvo.mul(uAncho).add(uFaseTramo.mul(7.0));
      const y = caida.mul(uAlto);
      const t = uTiempo.mul(uVelEstilo);
      const huella = max(fwidth(x), 1e-4);
      const cae = sqrt(y.add(1.5)).mul(1.9).sub(t.mul(float(2.3).add(uInterna.mul(0.4))));
      const ondula = ruido2TSL(vec2(x.mul(0.35), y.mul(0.22).sub(t.mul(0.5)))).sub(0.5).mul(float(0.35).add(caida.mul(0.5)));
      const xo = x.add(ondula);
      const carril = ruido2TSL(vec2(xo.mul(0.62), y.mul(0.05).sub(t.mul(0.05)))).mul(0.62)
        .add(ruido2TSL(vec2(xo.mul(1.7).add(5.1), y.mul(0.09).sub(t.mul(0.16)))).mul(0.38));
      const h1Raw = ruido2TSL(vec2(xo.mul(2.6), cae));
      const h2Raw = ruido2TSL(vec2(xo.mul(6.1).add(3.7), cae.mul(1.6).add(2.0)));
      const h3Raw = ruido2TSL(vec2(xo.mul(14.0).sub(8.1), cae.mul(2.9)));
      const h1 = mix(0.5, h1Raw, float(1.0).sub(smoothstep(0.12, 0.40, huella)));
      const h2 = mix(0.5, h2Raw, float(1.0).sub(smoothstep(0.05, 0.17, huella)));
      const h3 = mix(0.5, h3Raw, float(1.0).sub(smoothstep(0.02, 0.075, huella)));
      const hilos = h1.mul(0.44).add(h2.mul(0.33)).add(h3.mul(0.23));
      const racha = ruido2TSL(vec2(xo.mul(1.1), cae.mul(0.75))).mul(0.55)
        .add(ruido2TSL(vec2(xo.mul(2.3).add(9.0), cae.mul(1.5))).mul(0.45));
      const nace = float(1.0).sub(smoothstep(0.0, 0.10, caida));
      const pie = smoothstep(0.80, 1.0, caida).mul(float(0.45).add(uBruma.mul(0.55)));
      const choque = impEsp.mul(float(0.55).add(racha.mul(0.6)));
      const caudal = carril.mul(0.80).add(racha.mul(0.62)).add(nace.mul(0.14)).add(pie.mul(0.30)).add(choque.mul(0.42))
        .add(uFactorEspuma.sub(1.0).mul(0.16)).sub(caida.mul(0.10));
      const cuerpo = smoothstep(0.38, 0.82, caudal.add(hilos.sub(0.5).mul(0.95)));

      const lado = min(vUv.x, float(1.0).sub(vUv.x)).mul(uAncho);
      const fleco = min(1.5, uAncho.mul(0.2));
      const ladoOff = select(vUv.x.greaterThan(0.5), float(31.0), float(0.0));
      const corte = float(0.12).add(ruido2TSL(vec2(y.mul(0.42).add(ladoOff).add(uFaseTramo), t.mul(0.12))).mul(0.88))
        .mul(fleco).mul(select(uDispersion.greaterThan(0.5), float(0.6), float(1.0)));
      const borde = smoothstep(corte.mul(0.25), corte.add(0.35), lado.add(hilos.sub(0.5).mul(1.5).mul(fleco).mul(0.6)))
        .mul(smoothstep(0.0, 0.12, lado));
      const arriba = smoothstep(0.0, float(0.02).add(h1.mul(0.05)), caida);
      const abajo = select(
        uDispersion.greaterThan(0.5),
        smoothstep(0.0, 0.55, vUv.y.add(hilos.sub(0.5).mul(0.5))),
        smoothstep(-0.01, 0.05, vUv.y)
      );
      const luz = clampTSL(float(0.34).add(hilos.sub(0.5).mul(1.35)).add(racha.mul(0.55)).add(choque.mul(0.35)).add(pie.mul(0.30)), 0.0, 1.0);
      const blanca = mix(mix(uColorClaro, vec3(0.60, 0.69, 0.75), 0.55), uColorEspuma.mul(0.97), luz);
      const fina = mix(uColor.mul(0.9), uColorClaro, float(0.35).add(hilos.mul(0.4)));
      const colW = mix(fina, blanca, smoothstep(0.10, 0.62, cuerpo.add(choque.mul(0.3)))).toVar();
      If(uUsarTexAgua.greaterThan(0.5), () => {
        const uvT = vec2(x.mul(0.3), vUv.y.mul(uAlto).mul(0.18).add(t.mul(0.45)));
        colW.mulAssign(float(0.72).add(dot(uTexAgua.sample(uvT).rgb, vec3(0.299, 0.587, 0.114)).mul(0.56)));
      });
      const ojo = normalize(cameraPosition.sub(positionWorld));
      const fres = pow(max(0.0, float(1.0).sub(abs(dot(normalize(normalWorldGeometry), ojo)))), 3.0);
      colW.assign(min(colW.add(vec3(0.07, 0.09, 0.11).mul(fres)), vec3(0.98)));
      const calado = float(1.0).sub(smoothstep(0.25, 0.9, impAbre.mul(float(0.7).add(h1.mul(0.5)))).mul(0.75));
      const alfaW = clampTSL(mix(0.10, 1.02, cuerpo).mul(uBaseAlpha).mul(1.28), 0.0, 0.97)
        .mul(borde).mul(arriba).mul(abajo).mul(calado).toVar();
      If(uDispersion.greaterThan(0.5), () => {
        alfaW.mulAssign(smoothstep(float(0.30).add(caida.mul(0.35)), 0.75, hilos.mul(0.6).add(racha.mul(0.6))));
      });
      If(alfaW.lessThan(0.02), () => { Discard(); });
      outCol.assign(colW.mul(uLuzDia));
      outAlfa.assign(alfaW);
    }).Else(() => {
      const q1 = vec2(uCurvo.mul(sx).mul(1.35).add(uFaseTramo.mul(2.7)), vUv.y.mul(sy).mul(0.78).add(uTiempo.mul(vel)));
      const q2 = vec2(uCurvo.mul(sx).mul(3.1).add(7.4).add(impDesv.mul(1.2)).add(uFaseTramo), vUv.y.mul(sy).mul(1.55).add(uTiempo.mul(vel.mul(1.46))));
      const q3 = vec2(uCurvo.mul(sx).mul(6.2).sub(3.1).sub(uFaseTramo.mul(1.9)), vUv.y.mul(sy).mul(2.55).add(uTiempo.mul(vel.mul(2.05))));
      const n1 = ruido2TSL(q1);
      const n2 = ruido2TSL(q2);
      const n3 = ruido2TSL(q3);
      const nChoque = ruido2TSL(vec2(uCurvo.mul(sx).mul(4.6).add(impDesv.mul(2.5)), vUv.y.mul(sy).mul(3.3).add(uTiempo.mul(vel.mul(2.25)))));
      const estrias = n1.mul(0.44).add(n2.mul(0.34)).add(n3.mul(0.22)).add(agit.mul(nChoque.sub(0.34)).mul(0.46));

      const texMuestra = vec3(1.0).toVar();
      If(uUsarTexAgua.greaterThan(0.01), () => {
        const uvT1 = vec2(uCurvo.mul(max(1.0, uAncho.mul(0.36))).add(uFaseTramo.mul(0.17)), vUv.y.mul(max(1.0, uAlto.mul(0.16))).add(uTiempo.mul(vel.mul(0.34))));
        const uvT2 = vec2(uCurvo.mul(max(1.0, uAncho.mul(0.58))).add(0.37), vUv.y.mul(max(1.0, uAlto.mul(0.26))).add(uTiempo.mul(vel.mul(0.54))));
        texMuestra.assign(mix(uTexAgua.sample(uvT1).rgb, uTexAgua.sample(uvT2).rgb, 0.44));
      });

      const nBordeL = ruido2TSL(vec2(vUv.y.mul(sy).mul(1.15).add(uFaseTramo.mul(4.1)), uTiempo.mul(vel.mul(0.24)).add(1.3)));
      const nBordeR = ruido2TSL(vec2(vUv.y.mul(sy).mul(1.25).sub(uFaseTramo.mul(3.3)), uTiempo.mul(vel.mul(0.26)).add(9.7)));
      const nFleco = ruido2TSL(vec2(vUv.x.mul(sx).mul(2.4).add(uFaseTramo), vUv.y.mul(sy).mul(1.80).add(uTiempo.mul(vel.mul(0.82)))));
      const nGotaB = ruido2TSL(vec2(vUv.x.mul(sx).mul(5.2).sub(uFaseTramo.mul(1.7)), vUv.y.mul(sy).mul(3.2).add(uTiempo.mul(vel.mul(1.35)))));
      const margenL = select(uDispersion.greaterThan(0.5), float(0.22), float(0.055));
      const cutL = margenL.add(nBordeL.mul(0.11)).add(n2.mul(0.05)).add(nGotaB.mul(0.035));
      const cutR = margenL.add(nBordeR.mul(0.11)).add(n3.mul(0.05)).add(nGotaB.mul(0.035));
      const suavL = smoothstep(float(0.015).add(nBordeL.mul(0.03)), cutL.add(0.13), vUv.x);
      const suavR = float(1.0).sub(smoothstep(float(1.0).sub(cutR).sub(0.13), float(0.985).sub(nBordeR.mul(0.03)), vUv.x));
      const zonaOrilla = float(1.0).sub(smoothstep(0.10, 0.28, min(vUv.x, float(1.0).sub(vUv.x))));
      const bordeL = suavL.mul(suavR).mul(mix(1.0, smoothstep(0.18, 0.78, nFleco.mul(0.55).add(nGotaB.mul(0.45))), zonaOrilla.mul(0.72))).toVar();

      const nBordeTop = ruido2TSL(vec2(vUv.x.mul(sx).mul(2.1).add(uFaseTramo.mul(2.3)), uTiempo.mul(vel.mul(0.22)).add(4.7))).mul(0.58)
        .add(ruido2TSL(vec2(vUv.x.mul(sx).mul(4.8).sub(uFaseTramo.mul(1.4)), vUv.y.mul(sy).mul(1.9).add(uTiempo.mul(vel.mul(0.85))))).mul(0.42));
      const topInicio = float(0.996).sub(nBordeTop.mul(0.032));
      const topPleno = select(uDispersion.greaterThan(0.5), float(0.84), float(0.915)).sub(nBordeTop.mul(0.055));
      const bordeT = float(1.0).sub(smoothstep(topPleno, topInicio, vUv.y));
      const bordeB = smoothstep(0.0, select(uDispersion.greaterThan(0.5), float(0.42), float(0.10).add(n2.mul(0.04))), vUv.y);
      const caladoRoca = float(1.0).sub(smoothstep(0.32, 0.94, impAbre.mul(float(0.72).add(n2.mul(0.38)))).mul(0.58));
      If(uDispersion.greaterThan(0.5), () => {
        const flecos = smoothstep(float(0.18).add(caida.mul(0.42)), 0.74, estrias.mul(0.7).add(nChoque.mul(0.45)));
        bordeL.mulAssign(mix(1.0, flecos, clampTSL(caida.mul(1.15), 0.0, 1.0)));
      });
      const incand = smoothstep(0.28, 0.82, estrias.add(float(1.0).sub(caida).mul(0.18)).add(impEsp.mul(0.36)));
      const rojo = max(uColor, vec3(0.85, 0.20, 0.03));
      const colL = mix(vec3(0.16, 0.05, 0.03), rojo, smoothstep(0.15, 0.55, incand))
        .mix(vec3(1.0, 0.82, 0.28), smoothstep(0.55, 0.90, incand)).toVar();
      If(uUsarTexAgua.greaterThan(0.5), () => {
        colL.assign(mix(colL, texMuestra.mul(vec3(1.35, 0.65, 0.25)), 0.35));
      });
      const alfaL = bordeL.mul(bordeT).mul(caladoRoca).mul(float(0.76).add(incand.mul(0.22)))
        .mul(mix(select(uDispersion.greaterThan(0.5), float(0.12), float(0.65)), float(1.0), bordeB));
      If(alfaL.lessThan(0.03), () => { Discard(); });
      outCol.assign(colL);
      outAlfa.assign(alfaL);
    });
    return vec4(outCol, outAlfa);
  })();

  mat.colorNode = resCasc.rgb;
  mat.opacityNode = resCasc.a;
  mat.uniforms = {
    uTiempo, uColor, uColorClaro, uColorEspuma, uAlto, uAncho, uLava, uBruma,
    uInterna, uDispersion, uFactorEspuma, uVelEstilo, uBaseAlpha, uFaseTramo,
    uTexAgua, uUsarTexAgua, uLuzDia
  };
  mat.userData.tslTipo = 'cascada-velo';

  if (aguaPolyHaven) {
    cargarSetPolyHavenPorId(aguaPolyHaven, set => {
      if (set && set.map) {
        mat.uniforms.uTexAgua.value = set.map;
        mat.uniforms.uUsarTexAgua.value = 0.72;
      }
    }, 'suelo');
  }
  return mat;
}

function crearMaterialPozaEspuma(colorHex, estiloAgua, tiempoUniform, aguaPolyHaven) {
  const def = ESTILOS_AGUA_CASCADA[estiloAgua] || ESTILOS_AGUA_CASCADA.cristalina;
  const colEstilo = new THREE.Color(def.base);
  const col = new THREE.Color(colorHex || def.base);
  col.lerp(colEstilo, 0.62);
  const hsl = { h: 0, s: 0, l: 0 };
  col.getHSL(hsl);
  col.setHSL(hsl.h, Math.min(hsl.s, 0.34), clamp(hsl.l, 0.16, 0.32));
  const colClaro = new THREE.Color(def.claro);
  const colEsp = new THREE.Color(def.espuma);
  const texInicial = texturaAguaCascada(estiloAgua);
  const _texDummyPoza = new THREE.DataTexture(new Uint8Array([128, 128, 128, 255]), 1, 1);
  _texDummyPoza.minFilter = _texDummyPoza.magFilter = THREE.LinearFilter;
  _texDummyPoza.generateMipmaps = false;
  _texDummyPoza.needsUpdate = true;
  const uTiempoRef = tiempoUniform || { value: 0 };
  const uTiempo = uTiempoRef.isNode ? uTiempoRef : uniform(uTiempoRef.value || 0).onFrameUpdate(() => uTiempoRef.value || 0);
  const uColor = uniform(col);
  const uColorClaro = uniform(colClaro);
  const uColorEspuma = uniform(colEsp);
  const uTexAgua = texture(texInicial || _texDummyPoza);
  const uUsarTexAgua = uniform(texInicial ? (aguaPolyHaven ? 0.62 : 0.30) : 0.0);
  const uLuzDia = uniform(1.0);

  const mat = new THREE.MeshBasicNodeMaterial({
    transparent: true,
    depthWrite: false,
    toneMapped: false,
    fog: true
  });
  const resPoza = Fn(() => {
    const vUv = uv();
    const p = vUv.mul(2.0).sub(1.0);
    const r = length(p);
    If(r.greaterThan(1.0), () => { Discard(); });
    const ang = atan(p.y, p.x);
    const n = ruido2TSL(vec2(cos(ang).mul(3.0).add(r.mul(4.0)).sub(uTiempo.mul(0.9)), sin(ang).mul(3.0).add(r.mul(4.0))));
    const ondas = sin(r.mul(19.0).sub(uTiempo.mul(5.2)).add(n.mul(3.2))).mul(0.5).add(0.5);
    const nucleo = smoothstep(0.68, 0.08, r);
    const anillos = smoothstep(0.55, 0.90, ondas).mul(smoothstep(0.95, 0.18, r));
    const espuma = clampTSL(nucleo.mul(float(0.72).add(n.mul(0.35))).add(anillos.mul(0.62)), 0.0, 1.0);
    const base = mix(uColor.mul(0.85), uColorClaro.mul(0.78), 0.42).toVar();
    If(uUsarTexAgua.greaterThan(0.01), () => {
      const uvRad = vUv.mul(2.2).add(vec2(cos(ang), sin(ang)).mul(uTiempo.mul(-0.18)));
      const tx = uTexAgua.sample(uvRad).rgb;
      const lumTx = dot(tx, vec3(0.299, 0.587, 0.114));
      const txNat = mix(vec3(lumTx).mul(vec3(0.92, 0.96, 1.0)), tx, 0.42);
      base.assign(mix(base, base.mul(float(0.72).add(txNat.mul(0.58))), clampTSL(uUsarTexAgua, 0.0, 0.65)));
    });
    const colOut = min(mix(base, uColorEspuma.mul(0.86), espuma), vec3(0.92));
    const alfa = smoothstep(1.0, 0.25, r).mul(float(0.24).add(espuma.mul(0.56)));
    return vec4(colOut.mul(uLuzDia), alfa);
  })();
  mat.colorNode = resPoza.rgb;
  mat.opacityNode = resPoza.a;
  mat.uniforms = { uTiempo, uColor, uColorClaro, uColorEspuma, uTexAgua, uUsarTexAgua, uLuzDia };
  mat.userData.tslTipo = 'cascada-poza';

  if (aguaPolyHaven) {
    cargarSetPolyHavenPorId(aguaPolyHaven, set => {
      if (set && set.map) {
        mat.uniforms.uTexAgua.value = set.map;
        mat.uniforms.uUsarTexAgua.value = 0.72;
      }
    }, 'suelo');
  }
  return mat;
}

// Dónde nace y dónde cae una cascada, según el relieve (coordenadas locales del elemento). Lo usan crearCascadaReal
// y pieCascada (de ahí sale el río: js/uniones-agua.js)
function anclaCascada(el, ctx) {
  const p = el.props || {};
  const alto = Math.max(1.2, p.alto || 10);
  const salto = p.salto != null ? Math.max(0.4, p.salto) : Math.min(4.5, Math.max(1.4, alto * 0.22));
  // 0) Muestreo real del relieve de la montaña en coordenadas locales de la cascada
  const E = typeof window !== 'undefined' ? window.Escenario : null;
  const esc = ctx && ctx.esc;
  const tieneTerreno = !!(esc && E && typeof E.alturaEn === 'function');
  const rot = (el.rotY || 0) * Math.PI / 180;
  const cs = Math.cos(rot), sn = Math.sin(rot);
  const escS = Math.max(0.05, el.escala || 1);
  const baseY = ctx && ctx.baseY != null
    ? ctx.baseY
    : (tieneTerreno ? (E.alturaEn(esc, el.x || 0, el.z || 0) + (el.y || 0)) : (el.y || 0));

  const terrenoRelY = (lx, lz) => {
    if (!tieneTerreno) return 0;
    const wx = (el.x || 0) + (lx * cs + lz * sn) * escS;
    const wz = (el.z || 0) + (-lx * sn + lz * cs) * escS;
    return (E.alturaEn(esc, wx, wz) - baseY) / escS;
  };

  // Busca hacia atrás (-Z local, entrando en la montaña) el punto exacto donde la ladera alcanza yObj
  const maxBusq = Math.max(40, alto * 2.2 + 12);
  const buscarParedEnY = (lx, yObj, zDesde, zHasta) => {
    if (!tieneTerreno) return { encontrado: false, z: -0.5, h: 0 };
    const zIni = zDesde != null ? zDesde : (salto + 4);
    const zFin = zHasta != null ? zHasta : -maxBusq;
    const paso = 0.65;
    let zPrev = zIni;
    let hPrev = terrenoRelY(lx, zPrev);
    let bestZ = zPrev, bestH = hPrev;
    if (hPrev >= yObj) {
      // Ya estamos dentro de la montaña en zDesde: avanzar hacia +Z hasta salir a la cara frontal
      let zA = zPrev, hA = hPrev;
      const zLim = zIni + Math.max(18, salto * 3);
      for (let z = zIni + paso; z <= zLim; z += paso) {
        const h = terrenoRelY(lx, z);
        if (h < yObj) {
          const t = (hA - yObj) / Math.max(1e-4, hA - h);
          return { encontrado: true, z: zA + (z - zA) * t, h: yObj };
        }
        zA = z; hA = h;
      }
      return { encontrado: true, z: zIni, h: hPrev };
    }
    for (let z = zIni - paso; z >= zFin; z -= paso) {
      const h = terrenoRelY(lx, z);
      if (h > bestH) { bestH = h; bestZ = z; }
      if (h >= yObj) {
        const t = (yObj - hPrev) / Math.max(1e-4, h - hPrev);
        return { encontrado: true, z: zPrev + (z - zPrev) * t, h: yObj };
      }
      zPrev = z;
      hPrev = h;
    }
    return { encontrado: false, z: bestZ, h: bestH };
  };

  // Localizar dónde nace realmente la cascada en la pared de la montaña (y = alto)
  const hitCentroTop = buscarParedEnY(0, alto, salto + 4, -maxBusq);
  const hayMontanaReal = tieneTerreno && hitCentroTop.encontrado;
  const hayColina = tieneTerreno && hitCentroTop.h >= Math.max(2.5, alto * 0.22);
  // Si la montaña alcanza 'alto', anclamos el inicio justo en la roca de la pared; si no, al punto más alto detrás
  const zInicioCentro = hayMontanaReal
    ? hitCentroTop.z
    : (hayColina ? hitCentroTop.z : -0.6);
  const alturaCrestaMontana = hayMontanaReal ? alto : (hayColina ? hitCentroTop.h : 0);
  const necesitaContrafuerte = !hayMontanaReal && (!hayColina || (alto - alturaCrestaMontana) > 1.2);

  // Determinar dónde impacta el agua al pie de la montaña (avanzando desde zInicioCentro hacia +Z)
  let zPieCentro = zInicioCentro + salto;
  if (tieneTerreno) {
    // Asegurar que el pie caiga fuera de la pared rocosa donde el terreno ya baja cerca de la base
    const hitPie = buscarParedEnY(0, Math.min(1.5, alto * 0.12), Math.max(salto + 8, 10), zInicioCentro - 4);
    const zBaseLad = hitPie.encontrado ? hitPie.z : 0;
    zPieCentro = Math.max(zInicioCentro + Math.max(2.0, salto * 0.85), zBaseLad + Math.min(salto * 0.72, 3.6));
    // Evitar desplazamientos desproporcionados en laderas casi horizontales
    zPieCentro = Math.min(zPieCentro, zInicioCentro + Math.max(salto * 2.8, alto * 0.85));
  }
  const yPieCentro = tieneTerreno ? terrenoRelY(0, zPieCentro) : 0;
  return { E, esc, tieneTerreno, cs, sn, escS, baseY, terrenoRelY, buscarParedEnY, hayMontanaReal, hayColina, zInicioCentro, necesitaContrafuerte, zPieCentro, yPieCentro };
}

// Pie de la cascada en el mundo: { x, z, ancho } (null si es de lava)
export function pieCascada(el, ctx) {
  const p = el.props || {};
  if (p.lava || p.estiloAgua === 'lava') return null;
  const a = anclaCascada(el, ctx), k = a.zPieCentro * a.escS;
  return { x: (el.x || 0) + a.sn * k, z: (el.z || 0) + a.cs * k, ancho: Math.max(0.8, p.ancho || 5) * a.escS };
}

export function crearCascadaReal(el, ctx) {
  const p = el.props || {};
  const ancho = Math.max(0.8, p.ancho || 5);
  const alto = Math.max(1.2, p.alto || 10);
  const salto = p.salto != null ? Math.max(0.4, p.salto) : Math.min(4.5, Math.max(1.4, alto * 0.22));
  const estiloAgua = p.lava ? 'lava' : (p.estiloAgua || 'cristalina');
  const lava = !!p.lava || estiloAgua === 'lava';
  const defEstilo = ESTILOS_AGUA_CASCADA[estiloAgua] || ESTILOS_AGUA_CASCADA.cristalina;
  const bruma = p.bruma == null ? 0.85 : clamp(p.bruma, 0, 1);
  const conRocas = p.rocas !== false;
  const conPoza = p.poza !== false;
  // Cascada realista (WateryJS, js/lago-wateryjs.js): un solo salto; la poza de aquí se oculta
  // mientras WateryJS dibuja la suya
  const realista = !!p.realista && !lava;
  const aguaPolyHaven = p.aguaPolyHaven || '';
  const semilla = p.semilla || 1;
  const rnd = crearRnd(semilla * 131 + Math.round((el.x || 0) * 13 + (el.z || 0) * 29 + ancho * 7));

  const g = new THREE.Group();
  const segX = Math.max(12, Math.min(30, Math.round(ancho * 3.2)));
  const segY = Math.max(16, Math.min(38, Math.round(alto * 1.75)));

  // 0) Relieve real de la montaña: dónde nace el chorro y dónde cae
  const { E, esc, tieneTerreno, cs, sn, escS, baseY, terrenoRelY, buscarParedEnY, hayMontanaReal, hayColina, zInicioCentro, necesitaContrafuerte, zPieCentro, yPieCentro } = anclaCascada(el, ctx);

  // Perfil 3D real del chorro pegado a la montaña en el inicio y saltando limpiamente sobre la pared hasta el pie
  const cacheCol = new Map();
  const obtenerColumna = (lx) => {
    const k = Math.round(lx * 4);
    if (cacheCol.has(k)) return cacheCol.get(k);
    let zTop = zInicioCentro;
    if (hayMontanaReal) {
      const hitT = buscarParedEnY(lx, alto, zPieCentro + 2, zInicioCentro - 12);
      if (hitT.encontrado) zTop = clamp(hitT.z, zInicioCentro - 3.2, zInicioCentro + 3.2);
    }
    const zPie = zPieCentro + (zTop - zInicioCentro) * 0.25;
    const yPie = tieneTerreno ? terrenoRelY(lx, zPie) : 0;
    // Muestrear la pared real con mayor densidad vertical para evitar que bultos entre muestras atraviesen la primera meseta
    const nM = 20;
    const zPared = new Float32Array(nM + 1);
    for (let i = 0; i <= nM; i++) {
      const ty = i / nM;
      const yM = alto + (yPie - alto) * ty;
      if (hayMontanaReal) {
        const hitM = buscarParedEnY(lx, yM, zPie + 3.0, zTop - 10);
        zPared[i] = hitM.encontrado ? hitM.z : (zTop + (zPie - zTop) * ty);
      } else {
        zPared[i] = zTop;
      }
    }
    const info = { zTop, zPie, yPie, zPared, nM };
    cacheCol.set(k, info);
    return info;
  };

  const muestrearZPared = (col, ty) => {
    const u = clamp(ty, 0, 1) * col.nM;
    const i0 = Math.floor(u), i1 = Math.min(col.nM, i0 + 1), fr = u - i0;
    return col.zPared[i0] + (col.zPared[i1] - col.zPared[i0]) * fr;
  };

  // Mesetas geológicas escalonadas integradas en la ladera (el agua corre sobre cada meseta y cae sin dejar huecos)
  const mesetas = realista ? [] : alto >= 10.5
    ? [
        { ty: 0.34, hw: 0.068, avance: clamp(0.85 + alto * 0.025, 0.90, 1.35) },
        { ty: 0.67, hw: 0.072, avance: clamp(0.95 + alto * 0.028, 1.00, 1.45) }
      ]
    : (alto >= 5.2
        ? [{ ty: 0.48, hw: 0.078, avance: clamp(0.85 + alto * 0.03, 0.85, 1.25) }]
        : []);

  const N_TAB = 120;
  const yFracTab = new Float32Array(N_TAB + 1);
  const zPasoTab = new Float32Array(N_TAB + 1);
  const espumaTab = new Float32Array(N_TAB + 1);
  const lipArcTab = new Float32Array(N_TAB + 1);
  const anchoTab = new Float32Array(N_TAB + 1);
  {
    let accY = 0;
    let accZ = 0;
    let accW = mesetas.length >= 2 ? 0.80 : (mesetas.length === 1 ? 0.82 : 0.86);
    const ensanchePorMeseta = mesetas.length >= 2 ? 0.20 : 0.30;
    for (let i = 0; i <= N_TAB; i++) {
      const t = i / N_TAB;
      let wY = 1.0;
      let wZ = 0.0;
      // Ensanchamiento continuo creciente entre golpes para que el agua nunca se estreche tras abrirse
      let wEns = 0.16 / N_TAB;
      let esp = 0.0;
      let lip = 0.0;
      for (let mi = 0; mi < mesetas.length; mi++) {
        const ms = mesetas[mi];
        const d = (t - ms.ty) / ms.hw;
        if (Math.abs(d) < 1.0) {
          const camp = 0.5 * (1 + Math.cos(d * Math.PI)); // 1 en el centro de la meseta, 0 en bordes
          wY = Math.min(wY, 1.0 - camp * 0.82); // meseta casi horizontal
          wZ += camp * (ms.avance / (ms.hw * N_TAB));
          // Al chocar contra las rocas de cada meseta, el agua se abre paso progresivamente sin volver a cerrarse
          wEns += camp * (ensanchePorMeseta / (ms.hw * N_TAB));
          const impZona = Math.exp(-Math.pow((d + 0.25) / 0.46, 2));
          const rebZona = Math.exp(-Math.pow((d - 0.52) / 0.44, 2));
          esp = Math.max(esp, impZona * 0.82 + rebZona * 0.58);
        }
        const dLip = (t - (ms.ty + ms.hw * 0.72)) / (ms.hw * 0.85);
        if (Math.abs(dLip) < 1.0) {
          lip = Math.max(lip, 0.5 * (1 + Math.cos(dLip * Math.PI)) * 0.10);
        }
      }
      if (i > 0) {
        accY += wY;
        accZ += wZ;
        accW += wEns;
      }
      yFracTab[i] = accY;
      zPasoTab[i] = accZ;
      anchoTab[i] = accW;
      espumaTab[i] = clamp(esp, 0, 1.0);
      lipArcTab[i] = lip;
    }
    const maxY = yFracTab[N_TAB] || 1;
    for (let i = 0; i <= N_TAB; i++) yFracTab[i] /= maxY;
  }

  const sampleTab = (tab, ty) => {
    const u = clamp(ty, 0, 1) * N_TAB;
    const i0 = Math.floor(u), i1 = Math.min(N_TAB, i0 + 1), fr = u - i0;
    return tab[i0] + (tab[i1] - tab[i0]) * fr;
  };

  // Perfil 3D continuo pegado al cauce excavado y sus mesetas escalonadas (envuelve salientes de la pared para que no atraviesen la 1ª meseta)
  const colCentro = obtenerColumna(0);
  const colIzq = obtenerColumna(-ancho * 0.32);
  const colDer = obtenerColumna(ancho * 0.32);
  // Cada columna rompe a su altura: el borde de un escalón natural no es una línea recta
  const quiebre = lx => (Math.sin(lx * 0.95 + semilla) * 0.5 + Math.sin(lx * 2.3 + semilla * 1.7) * 0.32 + Math.sin(lx * 5.1 + semilla * 2.9) * 0.18) * 0.062;
  const perfilVelo = (lx, tx, ty0, desfaseZ) => {
    const col = obtenerColumna(lx);
    const ty = mesetas.length ? clamp(ty0 + quiebre(lx) * Math.sin(clamp(ty0, 0, 1) * Math.PI), 0, 1) : ty0;
    const yFrac = sampleTab(yFracTab, ty);
    const yPieSuave = colCentro.yPie * 0.72 + col.yPie * 0.28;
    const y = alto + (yPieSuave - 0.35 - alto) * yFrac;
    const zTerr = sampleTab(zPasoTab, ty) * (hayMontanaReal ? 0.80 : 1.0);
    const lipArc = sampleTab(lipArcTab, ty);
    const espumaExtra = sampleTab(espumaTab, ty);

    let z;
    if (hayMontanaReal) {
      const zWCentro = muestrearZPared(colCentro, yFrac);
      const zWPromedio = (zWCentro * 0.5 + muestrearZPared(colIzq, yFrac) * 0.25 + muestrearZPared(colDer, yFrac) * 0.25);
      const zWLocal = muestrearZPared(col, yFrac);
      const zWBase = Math.max(zWCentro, zWPromedio);
      const zW = Math.max(zWBase, clamp(zWLocal - 0.12, zWBase - 0.6, zWBase + 0.85));
      const zTopSuave = Math.max(colCentro.zTop, (colIzq.zTop + colDer.zTop) * 0.5);
      const zIni = zTopSuave - 0.42;
      const zAdherido = zW + 0.30 + zTerr + lipArc;
      const uMez = clamp(ty / 0.08, 0, 1);
      const mez = uMez * uMez * (3 - 2 * uMez);
      z = zIni * (1 - mez) + zAdherido * mez;
    } else {
      const zIni = colCentro.zTop - 0.35;
      const zCaida = zIni + salto * 0.58 * Math.pow(yFrac, 1.32) + zTerr + lipArc;
      z = zCaida;
    }
    return { y, z: z + desfaseZ, yFrac, espumaExtra, lipArc };
  };
  perfilVelo.anchoEn = (ty) => sampleTab(anchoTab, ty);

  // Paleta de rocas en continuidad natural con la montaña (el aspecto húmedo viene del brillo especular, nunca volviendo negras las piedras grises)
  const infoMont = colorYPiedraMontana(ctx.esc, el.x || 0, el.z || 0, p, lava);
  const rocaModo = p.rocaModo || (p.rocaPolyHaven ? 'polyhaven' : 'montana');
  const ajustarRoca = (matBase, factorOsc, roughVal, envInt, normSc) => {
    const m = matBase.clone();
    if (!lava) {
      m.color = (m.color ? m.color.clone() : new THREE.Color('#f0eeea')).multiplyScalar(factorOsc);
      m.roughness = roughVal;
      m.metalness = 0.02;
      m.envMapIntensity = envInt;
      if (m.normalScale && m.normalScale.set) m.normalScale.set(normSc, normSc);
    }
    return m;
  };
  const paletaMats = [];
  if (rocaModo === 'polyhaven' && p.rocaPolyHaven) {
    paletaMats.push(crearMaterialPolyHaven(p.rocaPolyHaven, {
      vertexColors: true, roughness: lava ? 0.78 : 0.48, normalScale: 1.35, envMapIntensity: 1.25, fallbackCategoria: 'roca'
    }));
  } else if (rocaModo === 'piedra' && p.piedra === 'mezcla') {
    const lista = [infoMont.piedraMontana, 'granito', 'musgo', 'gris'].filter((v, i, a) => a.indexOf(v) === i).slice(0, 3);
    for (const pi of lista) paletaMats.push(ajustarRoca(materialRoca(pi, 2.5, infoMont.colorBase.clone()), 0.94 + rnd() * 0.05, 0.48 + rnd() * 0.10, 1.25, 1.35));
  } else if (rocaModo === 'piedra' && p.piedra && p.piedra !== 'auto') {
    paletaMats.push(ajustarRoca(materialRoca(p.piedra, 2.5, new THREE.Color('#f2f1ee')), 0.96, 0.48, 1.25, 1.35));
    paletaMats.push(ajustarRoca(materialRoca(p.piedra, 2.9, infoMont.colorBase.clone()), 0.92, 0.54, 1.20, 1.35));
  } else {
    // Misma piedra de la montaña sin doble oscurecimiento (mantiene detalle natural incluso en piedra gris)
    paletaMats.push(ajustarRoca(materialRoca(infoMont.piedraMontana, 2.5, infoMont.colorBase.clone()), 0.96, 0.52, 1.22, 1.35));
    paletaMats.push(ajustarRoca(materialRoca(infoMont.piedraMontana, 3.0, infoMont.colorBase.clone()), 0.92, 0.46, 1.28, 1.38));
    paletaMats.push(ajustarRoca(materialRoca('musgo', 2.4, infoMont.colorBase.clone()), 0.95, 0.56, 1.18, 1.30));
  }

  // Material exclusivo del lecho y mesetas: humedad realista por brillo especular suave y leve contraste (0.83 centro -> 0.98 flancos)
  const matLechoHumedo = (rocaModo === 'polyhaven' && p.rocaPolyHaven)
    ? crearMaterialPolyHaven(p.rocaPolyHaven, {
        vertexColors: true, roughness: lava ? 0.72 : 0.36, normalScale: 1.40, envMapIntensity: 1.38, fallbackCategoria: 'roca'
      })
    : ajustarRoca(materialRoca(infoMont.piedraMontana, 2.6, infoMont.colorBase.clone()), 1.0, 0.36, 1.40, 1.40);
  matLechoHumedo.vertexColors = true;

  const ponerRoca = (forma, v, rx, ry, rz, sx, sy, sz, rotY) => {
    const matR = paletaMats[Math.floor(rnd() * paletaMats.length)];
    const m = new THREE.Mesh(geoRocaForma(forma, v), matR);
    m.position.set(rx, ry, rz);
    m.scale.set(sx, sy, sz);
    m.rotation.set((rnd() - 0.5) * 0.22, rotY != null ? rotY : rnd() * Math.PI * 2, (rnd() - 0.5) * 0.20);
    m.castShadow = true;
    m.receiveShadow = true;
    g.add(m);
    return m;
  };

  // Si la cascada es más alta que el terreno local (p.ej. colocada en llano o loma baja),
  // erigir un contrafuerte rocoso macizo anclado hasta el suelo para que el inicio nunca flote en el aire
  if (necesitaContrafuerte) {
    const hBaseAp = Math.min(yPieCentro, tieneTerreno ? terrenoRelY(0, zInicioCentro - 1.5) : 0) - 1.2;
    const hAp = Math.max(2.0, alto - hBaseAp + 0.6);
    const zAp = zInicioCentro - 1.8;
    ponerRoca('risco', 0, 0, hBaseAp, zAp, ancho * 1.18, hAp * 0.62, Math.max(2.6, ancho * 0.58), 0);
    ponerRoca('bloque', 1, -ancho * 0.42, hBaseAp, zAp - 0.3, ancho * 0.65, hAp * 0.92, Math.max(2.4, ancho * 0.52), 0.3);
    ponerRoca('bloque', 2, ancho * 0.42, hBaseAp, zAp - 0.3, ancho * 0.65, hAp * 0.90, Math.max(2.4, ancho * 0.52), -0.3);
  }

  // Helper de contacto garantizado con el suelo (muestrea las 4 esquinas de la huella para no quedar jamás en voladizo)
  const alturaApoyoSuelo = (rx, rz, sx, sz) => {
    if (!tieneTerreno) return 0;
    const dx = Math.max(0.35, sx * 0.45);
    const dz = Math.max(0.35, sz * 0.45);
    return Math.min(
      terrenoRelY(rx, rz),
      terrenoRelY(rx - dx, rz),
      terrenoRelY(rx + dx, rz),
      terrenoRelY(rx, rz - dz),
      terrenoRelY(rx, rz + dz)
    );
  };

  // Helper de anclaje obligatorio en la pared de la montaña:
  // Si la montaña alcanza ryDeseado en la columna rx, empotra la roca en la pared real (sin hueco atrás).
  // Si no alcanza esa altura (o está en terreno llano sin contrafuerte), la baja al suelo real.
  const ponerRocaEnMontana = (forma, v, rx, ryDeseado, sx, sy, sz, opts) => {
    opts = opts || {};
    const yCentroRoca = ryDeseado + sy * 0.25;
    if (tieneTerreno) {
      const hitC = buscarParedEnY(rx, yCentroRoca, zPieCentro + 3.0, zInicioCentro - 18);
      if (hitC.encontrado) {
        // Muestrear también bordes laterales para que ninguna esquina de rocas anchas quede despegada en curvas de ladera
        const dxB = Math.min(2.2, sx * 0.38);
        const hitL = buscarParedEnY(rx - dxB, yCentroRoca, zPieCentro + 3.0, zInicioCentro - 18);
        const hitR = buscarParedEnY(rx + dxB, yCentroRoca, zPieCentro + 3.0, zInicioCentro - 18);
        let zAncla = hitC.z;
        if (hitL.encontrado) zAncla = Math.min(zAncla, hitL.z);
        if (hitR.encontrado) zAncla = Math.min(zAncla, hitR.z);
        // Evitar hundir la roca demasiado si un extremo se sale de una arista estrecha
        zAncla = Math.max(zAncla, hitC.z - Math.max(1.2, sz * 0.85));

        let rz = zAncla - sz * 0.18 + Math.min(0, opts.salienteZ || 0);
        let szFinal = sz;
        // Si se pide que sobresalga hacia el chorro (saliente/terraza), alargar su profundidad hacia atrás
        // hasta quedar empotrada sólidamente dentro de la pared de la montaña
        if (opts.zFrenteObjetivo != null && opts.zFrenteObjetivo > zAncla + 0.15) {
          const zFrente = Math.min(opts.zFrenteObjetivo, zAncla + Math.max(sz * 1.55, 3.8));
          const zFondo = zAncla - Math.max(0.85, sz * 0.50);
          rz = (zFrente + zFondo) * 0.5;
          szFinal = Math.max(sz, (zFrente - zFondo) * 0.78);
        }
        return ponerRoca(forma, v, rx, ryDeseado, rz, sx, sy, szFinal, opts.rotY);
      }
      if (necesitaContrafuerte && Math.abs(rx) <= ancho * 0.95) {
        // Apoyada en el contrafuerte rocoso anclado al suelo
        const rzC = zInicioCentro - 1.15 - sz * 0.1;
        return ponerRoca(forma, v, rx, ryDeseado, rzC, sx, sy, Math.max(sz, 1.5), opts.rotY);
      }
      // Sin pared a esa altura: asentar firmemente sobre el terreno real en esa posición
      const rzFallback = opts.rzFallback != null ? opts.rzFallback : zPieCentro;
      const hSuelo = alturaApoyoSuelo(rx, rzFallback, sx, sz);
      return ponerRoca(forma, v, rx, hSuelo - sy * 0.14, rzFallback, sx, sy, sz, opts.rotY);
    }
    return ponerRoca(forma, v, rx, ryDeseado, opts.rzFallback != null ? opts.rzFallback : -0.6, sx, sy, sz, opts.rotY);
  };

  // Registro de rocas que chocan con la corriente para deformar el velo, generar abanicos y proyectar salpicaduras reales
  const obstaculosAgua = [];
  const registrarObstaculo = (m, tipo, fuerza) => {
    if (!m) return;
    const sx = m.scale.x, sy = m.scale.y, sz = m.scale.z;
    const yCorona = m.position.y + sy * 0.60;
    const zFrente = m.position.z + sz * 0.56;
    const caidaSobreRoca = Math.max(1.2, alto - yCorona);
    obstaculosAgua.push({
      x: m.position.x,
      y: m.position.y + sy * 0.28,
      z: m.position.z,
      rx: sx * 0.86,
      ry: sy * 0.56,
      rz: sz * 0.74,
      yCorona,
      zFrente,
      fuerza: clamp(fuerza, 0.25, 1.25),
      velImpacto: Math.sqrt(caidaSobreRoca),
      tipo
    });
  };

  // 1) Rocas agrupadas con intención geológica: boca superior, acumulaciones en las mesetas y poza de impacto (sin rocas sueltas aleatorias por la pared)
  const cantRocas = p.cantidadRocas == null ? 16 : clamp(Math.round(p.cantidadRocas), 0, 40);
  const puntosBrumaRepisa = [];
  for (let mi = 0; mi < mesetas.length; mi++) {
    const ms = mesetas[mi];
    const ptM = perfilVelo(0, 0.5, ms.ty, 0);
    const wMeseta = ancho * sampleTab(anchoTab, ms.ty + ms.hw * 0.45);
    puntosBrumaRepisa.push({ x: 0, y: ptM.y + 0.24, z: ptM.z + 0.42, ancho: wMeseta });
  }

  if (conRocas && cantRocas > 0) {
    const tMin = Math.max(0.25, p.tamMinRocas == null ? 0.75 : p.tamMinRocas);
    const tMax = Math.max(tMin + 0.1, p.tamMaxRocas == null ? 2.6 : p.tamMaxRocas);
    const distModo = p.distribucionRocas || 'natural';
    const disp = clamp(p.dispersionRocas == null ? 1.0 : p.dispersionRocas, 0.4, 2.2);
    const FORMAS_MESETA = ['bloque', 'canto', 'partida', 'risco'];

    const tamAzar = (sesgo) => {
      const u = Math.pow(rnd(), sesgo || 1.15);
      return tMin + (tMax - tMin) * u;
    };

    // A) Nacimiento natural de la cascada: grieta/repisa enmarcada por grandes rocas húmedas + musgo y vegetación colgante
    const wTop = ancho * sampleTab(anchoTab, 0.02);
    const rocasNacimiento = [];
    for (const sxL of [-1, 1]) {
      // Hombros principales de la grieta/repisa superior (bloques húmedos grandes que abrazan el chorro)
      const scB = clamp(Math.max((tMin + tMax) * 0.72, ancho * 0.23), 1.45, 3.25);
      const sxB = scB * (1.28 + rnd() * 0.22);
      const syB = scB * (1.06 + rnd() * 0.20);
      const szB = scB * (1.32 + rnd() * 0.22);
      const rxB = sxL * (wTop * 0.52 + sxB * 0.16);
      const mHombro = ponerRocaEnMontana(sxL < 0 ? 'bloque' : 'risco', sxL > 0 ? 1 : 2, rxB, alto - syB * 0.58, sxB, syB, szB, {
        zFrenteObjetivo: zInicioCentro + 0.62 + rnd() * 0.16,
        rzFallback: zInicioCentro + 0.08
      });
      if (mHombro) {
        registrarObstaculo(mHombro, 'flanco', 0.72);
        rocasNacimiento.push({ mesh: mHombro, lado: sxL, rol: 'hombro' });
      }
      // Contrafuerte trasero-superior que cierra el nacimiento en forma de grieta natural
      const scC = scB * (0.74 + rnd() * 0.16);
      const sxC = scC * (1.18 + rnd() * 0.20);
      const syC = scC * (0.92 + rnd() * 0.18);
      const szC = scC * (1.15 + rnd() * 0.18);
      const rxC = sxL * (wTop * 0.31 + rnd() * 0.18);
      const mCima = ponerRocaEnMontana(sxL < 0 ? 'partida' : 'bloque', sxL > 0 ? 0 : 1, rxC, alto - syC * 0.22, sxC, syC, szC, {
        zFrenteObjetivo: zInicioCentro + 0.18,
        rzFallback: zInicioCentro - 0.35
      });
      if (mCima) rocasNacimiento.push({ mesh: mCima, lado: sxL, rol: 'cima' });
    }

    // 3 rocas húmedas más grandes en el labio superior para dividir el desborde y levantar espuma blanca desde arriba
    const labioOffsets = [-0.30, 0.03, 0.32];
    const formasLabio = ['canto', 'bloque', 'partida'];
    for (let li = 0; li < labioOffsets.length; li++) {
      const rxLab = (labioOffsets[li] + (rnd() - 0.5) * 0.07) * wTop;
      const scLab = clamp(Math.max((tMin + tMax) * (li === 1 ? 0.52 : 0.44), ancho * 0.145) * (0.92 + rnd() * 0.18), 0.92, 2.25);
      const sxLab = scLab * (1.16 + rnd() * 0.24);
      const syLab = scLab * (0.64 + rnd() * 0.18);
      const szLab = scLab * (1.10 + rnd() * 0.22);
      const mLabio = ponerRocaEnMontana(formasLabio[li], li % 3, rxLab, alto - syLab * 0.56, sxLab, syLab, szLab, {
        zFrenteObjetivo: zInicioCentro + (li === 1 ? 0.72 : 0.56) + rnd() * 0.16,
        rzFallback: zInicioCentro + 0.24
      });
      if (mLabio) {
        registrarObstaculo(mLabio, 'labio', 0.92);
        rocasNacimiento.push({ mesh: mLabio, lado: li === 0 ? -1 : (li === 2 ? 1 : 0), rol: 'labio' });
      }
    }

    // Vegetación y musgo húmedo enmarcando las rocas del nacimiento superior (solo agua, no lava)
    if (!lava && rocasNacimiento.length > 0) {
      const texMusgo = _texturasMusgoReal();
      const geosVeg = _geosVegetacionRuina();
      const dummyVeg = new THREE.Object3D();
      const colVeg = new THREE.Color();

      const parchesMusgo = [];
      const cortinasHiedra = [];
      for (let ri = 0; ri < rocasNacimiento.length; ri++) {
        const { mesh: mr, lado, rol } = rocasNacimiento[ri];
        const sx = mr.scale.x, sy = mr.scale.y, sz = mr.scale.z;
        const yCorona = mr.position.y + sy * 0.54;
        // Manta principal de musgo aterciopelado coronando cada roca del nacimiento
        const nParches = rol === 'hombro' ? 2 : 1;
        for (let pi = 0; pi < nParches; pi++) {
          const offX = pi === 0 ? (rnd() - 0.5) * sx * 0.25 : lado * sx * 0.24;
          const offZ = pi === 0 ? sz * 0.08 + (rnd() - 0.5) * sz * 0.18 : sz * 0.24;
          const escM = clamp(Math.min(sx, sz) * (rol === 'labio' ? 0.62 : 0.78) * (0.85 + rnd() * 0.30), 0.65, 2.35);
          parchesMusgo.push({
            x: mr.position.x + offX,
            y: yCorona - (pi === 0 ? 0.04 : sy * 0.10),
            z: mr.position.z + offZ,
            sx: escM * (0.95 + rnd() * 0.25),
            sy: escM * (0.68 + rnd() * 0.25),
            sz: escM * (0.92 + rnd() * 0.26),
            rx: (pi === 0 ? 0.12 : 0.24) + (rnd() - 0.5) * 0.12,
            ry: rnd() * Math.PI * 2,
            rz: -lado * (0.10 + rnd() * 0.14),
            tono: 0.80 + rnd() * 0.32
          });
        }
        // Cortinas de helechos/musgo colgante en los hombros y borde exterior del labio (enmarcan sin tapar el chorro)
        if (rol === 'hombro' || (rol === 'labio' && lado !== 0)) {
          const nC = rol === 'hombro' ? 2 : 1;
          for (let ci = 0; ci < nC; ci++) {
            const angLado = ci === 0 ? lado * (0.28 + rnd() * 0.24) : lado * (0.58 + rnd() * 0.24);
            const hCort = clamp(sy * (rol === 'hombro' ? 1.05 : 0.78) * (0.82 + rnd() * 0.34), 0.95, 2.95);
            const wCort = clamp(sx * (0.56 + rnd() * 0.26), 0.75, 2.25);
            cortinasHiedra.push({
              x: mr.position.x + lado * sx * (ci === 0 ? 0.16 : 0.42),
              y: yCorona - sy * 0.06,
              z: mr.position.z + sz * (ci === 0 ? 0.48 : 0.34),
              sx: wCort,
              sy: hCort,
              sz: 0.9 + rnd() * 0.25,
              ry: angLado,
              tono: 0.78 + rnd() * 0.30
            });
          }
        }
      }

      if (parchesMusgo.length > 0) {
        const matMusgoNac = new THREE.MeshStandardMaterial({
          map: texMusgo.parche,
          normalMap: texMusgo.parcheN,
          normalScale: new THREE.Vector2(1.05, 1.05),
          color: '#8faa74',
          roughness: 0.88,
          metalness: 0.0,
          alphaTest: 0.34,
          side: THREE.DoubleSide
        });
        const instMusgo = new THREE.InstancedMesh(geosVeg.musgo, matMusgoNac, parchesMusgo.length);
        instMusgo.castShadow = true;
        instMusgo.receiveShadow = true;
        for (let i = 0; i < parchesMusgo.length; i++) {
          const pm = parchesMusgo[i];
          dummyVeg.position.set(pm.x, pm.y, pm.z);
          dummyVeg.rotation.set(pm.rx, pm.ry, pm.rz);
          dummyVeg.scale.set(pm.sx, pm.sy, pm.sz);
          dummyVeg.updateMatrix();
          instMusgo.setMatrixAt(i, dummyVeg.matrix);
          colVeg.setRGB(0.84 * pm.tono, 0.98 * pm.tono, 0.76 * pm.tono);
          instMusgo.setColorAt(i, colVeg);
        }
        instMusgo.instanceMatrix.needsUpdate = true;
        if (instMusgo.instanceColor) instMusgo.instanceColor.needsUpdate = true;
        g.add(instMusgo);
      }

      if (cortinasHiedra.length > 0) {
        const matHiedraNac = new THREE.MeshStandardMaterial({
          map: texMusgo.hiedra,
          normalMap: texMusgo.hiedraN,
          normalScale: new THREE.Vector2(0.95, 0.95),
          color: '#82a06c',
          roughness: 0.84,
          metalness: 0.0,
          alphaTest: 0.36,
          side: THREE.DoubleSide
        });
        const instHiedra = new THREE.InstancedMesh(geosVeg.hiedra, matHiedraNac, cortinasHiedra.length);
        instHiedra.castShadow = true;
        instHiedra.receiveShadow = true;
        for (let i = 0; i < cortinasHiedra.length; i++) {
          const ch = cortinasHiedra[i];
          dummyVeg.position.set(ch.x, ch.y, ch.z);
          dummyVeg.rotation.set(0.08, ch.ry, 0);
          dummyVeg.scale.set(ch.sx, ch.sy, ch.sz);
          dummyVeg.updateMatrix();
          instHiedra.setMatrixAt(i, dummyVeg.matrix);
          colVeg.setRGB(0.82 * ch.tono, 0.98 * ch.tono, 0.78 * ch.tono);
          instHiedra.setColorAt(i, colVeg);
        }
        instHiedra.instanceMatrix.needsUpdate = true;
        if (instHiedra.instanceColor) instHiedra.instanceColor.needsUpdate = true;
        g.add(instHiedra);
      }
    }

    // B) Acumulaciones naturales de rocas en cada meseta para romper el chorro y abrir la cascada en abanico
    const nMesetasTotal = mesetas.length > 0 ? Math.max(mesetas.length * 4, Math.round(cantRocas * 0.62)) : 0;
    const nPoza = Math.max(3, cantRocas - Math.min(cantRocas - 2, nMesetasTotal));
    const zPieAterrizaje = perfilVelo(0, 0.5, 1.0, 0).z;
    const wPieFinal = ancho * sampleTab(anchoTab, 1.0);

    if (mesetas.length > 0 && nMesetasTotal > 0) {
      const porMeseta = Math.max(4, Math.round(nMesetasTotal / mesetas.length));
      for (let mi = 0; mi < mesetas.length; mi++) {
        const ms = mesetas[mi];
        const wAntes = ancho * sampleTab(anchoTab, ms.ty - ms.hw * 0.45);
        const wDespues = ancho * sampleTab(anchoTab, ms.ty + ms.hw * 0.55);
        const wM = (wAntes + wDespues) * 0.5;
        const ptCentro = perfilVelo(0, 0.5, ms.ty, 0);

        // 2 bloques de anclaje en los hombros exteriores de la meseta (enmarcan la apertura sin estrangular el chorro)
        for (const rj of [-1, 1]) {
          const rxH = rj * (wDespues * 0.52 + 0.30) + (rnd() - 0.5) * 0.22;
          const scH = clamp(tamAzar(0.95) * 0.82, 0.85, 2.05);
          const sxH = scH * (0.95 + rnd() * 0.32);
          const syH = scH * (0.62 + rnd() * 0.30);
          const szH = Math.max(1.35, ms.avance + scH * 0.72);
          const mHom = ponerRocaEnMontana(rj < 0 ? 'bloque' : 'risco', (mi + rj + 3) % 3, rxH, ptCentro.y - syH * 0.58, sxH, syH, szH, {
            zFrenteObjetivo: ptCentro.z + 0.12,
            rzFallback: ptCentro.z - 0.20
          });
          registrarObstaculo(mHom, 'flanco', 0.58);
        }

        // Acumulación escalonada de rocas de choque sobre la propia meseta (el agua rompe sobre ellas y se ensancha)
        const nChoque = Math.max(3, porMeseta - 1);
        for (let k = 0; k < nChoque; k++) {
          // Distribución orgánica en abanico sobre la meseta, evitando un patrón lineal rígido
          const fracX = nChoque === 1 ? 0 : ((k / (nChoque - 1)) * 2 - 1);
          const jitterX = (rnd() - 0.5) * (0.28 / Math.max(1, nChoque - 1));
          const rx = clamp(fracX * 0.72 + jitterX, -0.82, 0.82) * (wM * 0.52);
          const tyR = clamp(ms.ty + (rnd() - 0.35) * ms.hw * 0.85, 0.08, 0.92);
          const ptR = perfilVelo(rx, clamp(rx / Math.max(1, wM) + 0.5, 0, 1), tyR, 0);
          const esInterior = Math.abs(rx) < wAntes * 0.34;
          const sc = clamp(tamAzar(1.25) * (esInterior ? 0.64 : 0.78), 0.55, 1.65);
          const sx = sc * (0.92 + rnd() * 0.44);
          const sy = sc * (esInterior ? (0.48 + rnd() * 0.28) : (0.58 + rnd() * 0.36));
          const sz = Math.max(1.05, sc * (0.88 + rnd() * 0.42));
          const forma = FORMAS_MESETA[(mi * 3 + k) % FORMAS_MESETA.length];
          const mM = ponerRocaEnMontana(forma, (mi + k) % 3, rx, ptR.y - sy * 0.56, sx, sy, sz, {
            zFrenteObjetivo: ptR.z + (esInterior ? 0.20 : 0.12),
            rzFallback: ptR.z - 0.16
          });
          registrarObstaculo(mM, esInterior ? 'saliente' : 'flanco', esInterior ? 0.86 : 0.64);
        }
      }
    }

    // C) Cantos y bloques acumulados en la poza de impacto — asentados sobre la altura real del suelo
    for (let i = 0; i < nPoza; i++) {
      const enZonaChoque = nPoza >= 3 && i < Math.min(3, Math.floor(nPoza * 0.42));
      let rx, rz;
      if (enZonaChoque) {
        const uC = (i / Math.max(1, Math.min(3, Math.floor(nPoza * 0.42)) - 1)) * 2 - 1;
        rx = uC * wPieFinal * 0.32 + (rnd() - 0.5) * 0.45;
        rz = zPieAterrizaje + (rnd() - 0.25) * Math.max(0.85, salto * 0.24);
      } else {
        const ang = -0.30 + ((i + rnd() * 0.65) / Math.max(1, nPoza)) * (Math.PI + 0.60);
        const radX = wPieFinal * (0.42 + rnd() * 0.44 * disp);
        const radZ = Math.max(1.5, wPieFinal * 0.28 + salto * 0.32) * (0.62 + rnd() * 0.46 * disp);
        rx = Math.cos(ang) * radX + (distModo === 'caotica' ? (rnd() - 0.5) * ancho * 0.35 : 0);
        rz = zPieAterrizaje + Math.sin(ang) * radZ;
      }
      const sc = tamAzar(1.30) * (enZonaChoque ? 0.82 : 0.76);
      const sx = sc * (0.86 + rnd() * 0.55);
      const sy = sc * (0.46 + rnd() * 0.44);
      const sz = sc * (0.82 + rnd() * 0.48);
      const hApoyo = alturaApoyoSuelo(rx, rz, sx, sz);
      const forma = FORMAS_MESETA[i % FORMAS_MESETA.length];
      const mPoza = ponerRoca(forma, i % 3, rx, hApoyo - sy * 0.16, rz, sx, sy, sz);
      if (enZonaChoque || (Math.abs(rx) <= wPieFinal * 0.65 + sx * 0.65 && Math.abs(rz - zPieAterrizaje) <= Math.max(2.6, salto * 0.85) + sz * 0.65)) {
        registrarObstaculo(mPoza, 'poza', enZonaChoque ? 1.0 : 0.72);
      }
    }
  }

  // 2) Lecho húmedo embutido estrictamente detrás de la lámina de agua (sin bordes salientes a los lados)
  {
    const segXL = 18;
    const segYL = Math.max(28, segY + 10);
    const posL = [];
    const colL = [];
    const idxL = [];
    for (let iy = 0; iy <= segYL; iy++) {
      const ty = iy / segYL;
      const yFrac = sampleTab(yFracTab, ty);
      // Ajustado al ancho real del agua en cada altura para que actúe como cauce hundido y nunca como saliente lateral
      const wLecho = ancho * sampleTab(anchoTab, ty) * 1.04;
      for (let ix = 0; ix <= segXL; ix++) {
        const tx = ix / segXL;
        const lx = (tx - 0.5) * wLecho;
        const pt = perfilVelo(lx, tx, ty, 0);
        const col = obtenerColumna(lx);
        const zParedReal = hayMontanaReal ? muestrearZPared(col, yFrac) : (col.zTop - 0.55);

        // uEdge = 0 en el centro del cauce, 1 justo en el margen del agua donde se hunde hacia atrás en la montaña
        const uEdge = Math.abs(tx - 0.5) * 2;
        const tBorde = clamp((uEdge - 0.68) / 0.32, 0, 1);
        const enChorro = 1 - tBorde * tBorde * (3 - 2 * tBorde);

        const estrato = Math.sin(pt.y * 2.1 + lx * 0.55) * 0.045 + Math.cos(lx * 1.45 - pt.y * 0.85) * 0.035;
        // Hundido limpiamente detrás del agua sin reborde sobresaliente
        const zCentro = pt.z - 0.16 - (pt.lipArc || 0) * 0.88 + estrato * enChorro;
        const zBordeEmpotrado = Math.min(zParedReal - 1.95, zCentro - 1.65);

        let py = pt.y;
        let pz = zBordeEmpotrado + (zCentro - zBordeEmpotrado) * enChorro;
        if (iy === 0) { py += 0.30; pz -= 0.55; }
        if (iy === segYL) { py -= 1.05; }

        posL.push(lx, py, pz);

        // Transición suave de humedad estrictamente bajo el agua (0.84) fundiéndose con la roca del acantilado (0.98)
        const lumHumedad = 0.84 + (1 - enChorro) * 0.14 + estrato * 0.20;
        colL.push(
          clamp(lumHumedad * 0.99, 0.74, 1.0),
          clamp(lumHumedad * 0.99, 0.74, 1.0),
          clamp(lumHumedad * 1.00 - (1 - enChorro) * 0.02, 0.74, 1.0)
        );
      }
    }
    const strideL = segXL + 1;
    for (let iy = 0; iy < segYL; iy++) {
      for (let ix = 0; ix < segXL; ix++) {
        const a = iy * strideL + ix, b = a + 1, c = a + strideL, d = c + 1;
        idxL.push(a, c, b, b, c, d);
      }
    }
    const geoLecho = new THREE.BufferGeometry();
    geoLecho.setAttribute('position', new THREE.Float32BufferAttribute(posL, 3));
    geoLecho.setAttribute('color', new THREE.Float32BufferAttribute(colL, 3));
    geoLecho.setIndex(idxL);
    geoLecho.computeVertexNormals();
    prepararGeoDetalle(geoLecho, 2.8, 0.92);
    const meshLecho = new THREE.Mesh(geoLecho, matLechoHumedo);
    meshLecho.castShadow = true;
    meshLecho.receiveShadow = true;
    g.add(meshLecho);
  }

  // 2a) Lámina continua de agua corriendo por las mesetas escalonadas (1 capa principal + 1 velo interior pegado, cero huecos)
  const segXCont = Math.max(14, segX);
  const segYCont = Math.max(32, segY + 14);
  const matExt = crearMaterialCascada({
    colorHex: p.color, estiloAgua, alto, ancho, lava, bruma,
    tiempoUniform: ctx.tiempoAgua, capaInterna: false, aguaPolyHaven, faseTramo: 0.4
  });
  const veloExt = new THREE.Mesh(
    geoVeloCascada(ancho, alto, salto, segXCont, segYCont, 0.02, 0.28, perfilVelo, obstaculosAgua),
    matExt
  );
  veloExt.renderOrder = 3; veloExt.userData.aguaCascada = true;
  g.add(veloExt);

  const matInt = crearMaterialCascada({
    colorHex: p.color, estiloAgua, alto, ancho: ancho * 0.84, lava, bruma,
    tiempoUniform: ctx.tiempoAgua, capaInterna: true, aguaPolyHaven, faseTramo: 2.3
  });
  const veloInt = new THREE.Mesh(
    geoVeloCascada(ancho * 0.84, alto, salto, Math.max(10, Math.round(segXCont * 0.72)), Math.max(22, Math.round(segYCont * 0.78)), -0.06, 0.22, perfilVelo, obstaculosAgua),
    matInt
  );
  veloInt.renderOrder = 2; veloInt.userData.aguaCascada = true;
  g.add(veloInt);

  // 2b) Abanicos 3D de dispersión que saltan suavemente desde las piedras golpeadas por el chorro
  const geoDisp = construirVelosDispersion(obstaculosAgua, alto, yPieCentro, rnd);
  if (geoDisp) {
    const matDisp = crearMaterialCascada({
      colorHex: p.color,
      estiloAgua,
      alto: Math.max(3, alto * 0.45),
      ancho: Math.max(2, ancho * 0.5),
      lava,
      bruma: Math.max(0.55, bruma),
      tiempoUniform: ctx.tiempoAgua,
      capaInterna: false,
      esDispersion: true,
      aguaPolyHaven,
      faseTramo: 5.2
    });
    const veloDisp = new THREE.Mesh(geoDisp, matDisp);
    veloDisp.renderOrder = 4; veloDisp.userData.aguaCascada = true;
    g.add(veloDisp);
  }

  // 3) Poza de impacto en el punto exacto donde el agua toca el terreno al pie de la última meseta
  const zPozaFinal = perfilVelo(0, 0.5, 1.0, 0).z;
  let yPoza = tieneTerreno ? (terrenoRelY(0, zPozaFinal + 0.5) + 0.14) : 0.12;
  if (tieneTerreno && typeof E.aguaEn === 'function') { // si allí ya hay un río o un lago, la espuma va sobre su agua
    const zA = zPozaFinal + 1.5, yA = (E.aguaEn(esc, (el.x || 0) + zA * sn * escS, (el.z || 0) + zA * cs * escS) - baseY) / escS + 0.05;
    if (yA > yPoza && yA < yPoza + 2.5) yPoza = yA;
  }
  if (conPoza && !lava) {
    const rPoza = Math.max(ancho * 0.92, salto * 1.05, 3.0);
    const matPoza = crearMaterialPozaEspuma(p.color, estiloAgua, ctx.tiempoAgua, aguaPolyHaven);
    const poza = new THREE.Mesh(new THREE.PlaneGeometry(rPoza * 2.1, rPoza * 1.85).rotateX(-Math.PI / 2), matPoza);
    poza.position.set(0, yPoza, zPozaFinal + 0.45);
    poza.renderOrder = 3; poza.userData.aguaCascada = poza.userData.pozaCascada = true;
    g.add(poza);
  } else if (conPoza && lava) {
    const rPoza = Math.max(ancho * 0.78, 2.4);
    const pozaLava = new THREE.Mesh(
      new THREE.CircleGeometry(rPoza, 20).rotateX(-Math.PI / 2),
      new THREE.MeshBasicMaterial({ color: '#ff5a14', transparent: true, opacity: 0.72, depthWrite: false })
    );
    pozaLava.position.set(0, yPoza, zPozaFinal + 0.40);
    g.add(pozaLava);
  }

  // 4) Salpicaduras balísticas y spray fino dispersándose desde cada roca golpeada por el agua
  if (obstaculosAgua.length > 0) {
    const pesos = obstaculosAgua.map(o => o.fuerza * (o.tipo === 'saliente' ? 1.55 : (o.tipo === 'labio' ? 1.35 : (o.tipo === 'poza' ? 1.25 : 0.72))));
    const sumaPesos = pesos.reduce((a, b) => a + b, 0) || 1;
    const elegirObs = () => {
      let r = rnd() * sumaPesos;
      for (let i = 0; i < obstaculosAgua.length; i++) {
        r -= pesos[i];
        if (r <= 0) return obstaculosAgua[i];
      }
      return obstaculosAgua[obstaculosAgua.length - 1];
    };

    // 4a) Gotas balísticas lanzadas en abanico parabólico tras impactar contra la piedra
    const nGotas = Math.min(260, Math.max(75, Math.round(obstaculosAgua.length * 26 * Math.max(0.55, bruma))));
    const posGotas = new Float32Array(nGotas * 3);
    const semGotas = [];
    for (let i = 0; i < nGotas; i++) {
      const o = elegirObs();
      const factorVel = 0.55 + Math.min(1.45, o.velImpacto * 0.25);
      let x0, y0, z0, vx, vy0, vz;
      if (o.tipo === 'poza') {
        // Rompiente radial alrededor de la roca en la poza
        const ang = rnd() * Math.PI * 2;
        const rad = (0.25 + rnd() * 0.65) * Math.max(o.rx, o.rz);
        x0 = o.x + Math.cos(ang) * rad;
        z0 = o.z + Math.sin(ang) * rad;
        y0 = o.yCorona + (rnd() - 0.35) * o.ry * 0.45;
        const vMag = (1.5 + rnd() * 2.5) * factorVel * (lava ? 0.68 : 1.0);
        vx = Math.cos(ang) * vMag * 1.15;
        vz = Math.sin(ang) * vMag * 1.05 + 0.45;
        vy0 = (1.65 + rnd() * 2.45) * factorVel * (lava ? 0.78 : 1.0);
      } else {
        // Impacto aéreo en salientes o flancos: dispersión en abanico hacia los costados (±X), arriba y adelante (+Z)
        const ladoFlanco = o.tipo === 'flanco' ? (o.x >= 0 ? -1 : 1) : 0;
        const ang = o.tipo === 'flanco'
          ? (ladoFlanco * (0.25 + rnd() * 1.15))
          : ((rnd() - 0.5) * Math.PI * 1.18);
        x0 = o.x + Math.sin(ang) * o.rx * (0.35 + rnd() * 0.55);
        y0 = o.yCorona + (rnd() - 0.45) * o.ry * 0.45;
        z0 = o.zFrente + (rnd() - 0.2) * 0.28;
        const vMag = (1.65 + rnd() * 2.65) * factorVel * (lava ? 0.65 : 1.0);
        vx = Math.sin(ang) * vMag * 1.12;
        vz = Math.max(0.35, Math.cos(ang) * vMag * 1.15 + 0.55);
        vy0 = (0.95 + rnd() * 2.25) * factorVel * (lava ? 0.72 : 1.0);
      }
      semGotas.push({
        fase: rnd(),
        vida: 0.48 + rnd() * 0.68,
        x0, y0, z0,
        vx, vy0, vz,
        yMin: yPoza - 0.12
      });
    }
    const geoGotas = new THREE.BufferGeometry();
    geoGotas.setAttribute('position', new THREE.BufferAttribute(posGotas, 3));
    const matGotas = new THREE.PointsMaterial({
      map: texturaGotaSalpicadura(),
      color: lava ? '#ffc44d' : (defEstilo.espuma || '#f5fcff'),
      size: clamp(0.34 + ancho * 0.032, 0.34, 0.78),
      transparent: true,
      opacity: lava ? 0.92 : clamp(0.76 * Math.max(0.55, bruma), 0.45, 0.88),
      depthWrite: false,
      sizeAttenuation: true
    });
    const ptsGotas = new THREE.Points(geoGotas, matGotas);
    ptsGotas.renderOrder = 5;
    ptsGotas.frustumCulled = false;
    const gAcc = lava ? 11.2 : 14.8;
    ptsGotas.userData.animar = (t) => {
      const arr = geoGotas.attributes.position.array;
      for (let i = 0; i < nGotas; i++) {
        const s = semGotas[i];
        const age = ((t / s.vida + s.fase) % 1) * s.vida;
        const py = s.y0 + s.vy0 * age - 0.5 * gAcc * age * age;
        arr[i * 3] = s.x0 + s.vx * age;
        arr[i * 3 + 1] = py < s.yMin ? s.yMin : py;
        arr[i * 3 + 2] = s.z0 + s.vz * age;
      }
      geoGotas.attributes.position.needsUpdate = true;
    };
    ptsGotas.userData.animar(0);
    g.add(ptsGotas);

    // 4b) Nubes locales de spray pulverizado brotando justo de cada impacto contra roca
    if (bruma > 0.05) {
      const nSpray = Math.min(96, Math.max(22, Math.round(obstaculosAgua.length * 10 * bruma)));
      const posSpray = new Float32Array(nSpray * 3);
      const semSpray = [];
      for (let i = 0; i < nSpray; i++) {
        const o = elegirObs();
        const ang = (rnd() - 0.5) * Math.PI * 1.1;
        const fVel = 0.5 + Math.min(1.2, o.velImpacto * 0.22);
        semSpray.push({
          fase: rnd(),
          vida: 0.95 + rnd() * 1.15,
          x0: o.x + (rnd() - 0.5) * o.rx * 0.95,
          y0: o.yCorona + (rnd() - 0.4) * o.ry * 0.4,
          z0: o.zFrente + 0.12,
          vx: Math.sin(ang) * (0.75 + rnd() * 1.35) * fVel,
          vy: (0.25 + rnd() * 1.05) * fVel * (o.tipo === 'poza' ? 1.25 : 0.75),
          vz: (0.65 + rnd() * 1.45) * fVel
        });
      }
      const geoSpray = new THREE.BufferGeometry();
      geoSpray.setAttribute('position', new THREE.BufferAttribute(posSpray, 3));
      const matSpray = new THREE.PointsMaterial({
        map: texturaBruma(),
        color: defEstilo.brumaCol || (lava ? '#ff9d42' : '#eef7fc'),
        size: clamp(1.15 + ancho * 0.14, 1.15, 2.85),
        transparent: true,
        opacity: (lava ? 0.36 : 0.30) * bruma,
        depthWrite: false,
        sizeAttenuation: true
      });
      const ptsSpray = new THREE.Points(geoSpray, matSpray);
      ptsSpray.renderOrder = 4;
      ptsSpray.frustumCulled = false;
      ptsSpray.userData.animar = (t) => {
        const arr = geoSpray.attributes.position.array;
        for (let i = 0; i < nSpray; i++) {
          const s = semSpray[i];
          const u = ((t / s.vida) + s.fase) % 1;
          arr[i * 3] = s.x0 + s.vx * u * 1.6 + Math.sin(t * 1.7 + i) * 0.16 * u;
          arr[i * 3 + 1] = s.y0 + s.vy * u * 1.35 - 0.65 * u * u;
          arr[i * 3 + 2] = s.z0 + s.vz * u * 1.75;
        }
        geoSpray.attributes.position.needsUpdate = true;
      };
      ptsSpray.userData.animar(0);
      g.add(ptsSpray);
    }
  }

  // 5) Emisor ligero de vapor / bruma suave (billboards difusos de baja opacidad en la base y repisas)
  if (bruma > 0.03) {
    const baseCount = Math.max(22, Math.min(48, Math.round((22 + ancho * 2.8) * bruma)));
    const repCount = puntosBrumaRepisa.length * Math.max(6, Math.round(8 * bruma));
    const count = baseCount + repCount;
    const posArr = new Float32Array(count * 3);
    const semillas = [];
    for (let i = 0; i < baseCount; i++) {
      const x0 = (rnd() - 0.5) * ancho * 1.28;
      const z0 = zPozaFinal + 0.40 + (rnd() - 0.25) * Math.max(2.0, salto * 0.58);
      const y0 = tieneTerreno ? (terrenoRelY(x0, z0) + 0.35) : 0.35;
      semillas.push({
        fase: rnd(),
        x0, y0, z0,
        vx: (rnd() - 0.5) * 0.95,
        vy: (0.65 + rnd() * 0.95) * (lava ? 1.35 : (estiloAgua === 'termal' ? 1.3 : 1.0)),
        vz: 0.50 + rnd() * 1.15,
        vida: 2.0 + rnd() * 1.8,
        hEsc: 1.0
      });
    }
    for (let r = 0; r < puntosBrumaRepisa.length; r++) {
      const rep = puntosBrumaRepisa[r];
      const nR = Math.floor(repCount / puntosBrumaRepisa.length);
      for (let i = 0; i < nR; i++) {
        semillas.push({
          fase: rnd(),
          x0: rep.x + (rnd() - 0.5) * rep.ancho * 0.9,
          y0: rep.y + 0.15,
          z0: rep.z + (rnd() - 0.3) * 0.6,
          vx: (rnd() - 0.5) * 0.75,
          vy: 0.45 + rnd() * 0.65,
          vz: 0.40 + rnd() * 0.85,
          vida: 1.6 + rnd() * 1.4,
          hEsc: 0.55
        });
      }
    }
    const realCount = semillas.length;
    const geoPts = new THREE.BufferGeometry();
    geoPts.setAttribute('position', new THREE.BufferAttribute(posArr.subarray(0, realCount * 3), 3));
    const matPts = new THREE.PointsMaterial({
      map: texturaBruma(),
      color: defEstilo.brumaCol || (lava ? '#ff9d42' : '#eef4f8'),
      size: Math.max(2.4, Math.min(6.0, ancho * 0.58 + 1.8)),
      transparent: true,
      opacity: (lava ? 0.34 : (estiloAgua === 'termal' ? 0.34 : 0.23)) * bruma,
      depthWrite: false,
      sizeAttenuation: true
    });
    const pts = new THREE.Points(geoPts, matPts);
    pts.renderOrder = 4;
    pts.frustumCulled = false;
    pts.userData.animar = (t) => {
      const arr = geoPts.attributes.position.array;
      const hBase = Math.min(alto * 0.44, 4.8) * (0.55 + bruma * 0.45);
      for (let i = 0; i < realCount; i++) {
        const s = semillas[i];
        const u = ((t / s.vida) + s.fase) % 1;
        arr[i * 3] = s.x0 + s.vx * u * 2.4 + Math.sin(t * 1.15 + i) * 0.28;
        arr[i * 3 + 1] = s.y0 + u * hBase * s.hEsc * s.vy * 0.62;
        arr[i * 3 + 2] = s.z0 + s.vz * u * 2.25;
      }
      geoPts.attributes.position.needsUpdate = true;
    };
    pts.userData.animar(0);
    g.add(pts);
  }

  // Luz del día: el agua (velo, poza y bruma) no recibe luces de la escena, así que se oscurece aquí con la hora; la lava
  // brilla por sí misma y no cambia
  if (!lava) {
    const shaders = [], puntos = [];
    g.traverse(o => {
      const ms = Array.isArray(o.material) ? o.material : o.material ? [o.material] : [];
      for (const m of ms) {
        if (m.uniforms && m.uniforms.uLuzDia) shaders.push(m);
        else if (m.isPointsMaterial && m.color) puntos.push({ m, base: m.color.clone() });
      }
    });
    g.userData.actualizarLuzDia = estado => {
      const dia = estado ? clamp(estado.dia == null ? 1 : estado.dia, 0, 1) : 1;
      const k = 0.12 + 0.88 * Math.pow(dia, 0.8);
      for (const m of shaders) m.uniforms.uLuzDia.value = k;
      for (const q of puntos) q.m.color.copy(q.base).multiplyScalar(k);
    };
    g.userData.actualizarLuzDia(ctx && ctx.estadoLuzDia);
  }

  if (realista) {
    // Datos del salto en coordenadas locales (y sobre la base del elemento) para el chorro de WateryJS
    g.userData.wateryCascada = { ancho, alto, zLabio: zInicioCentro, zPie: zPieCentro, yPie: yPieCentro, zPoza: zPozaFinal, yPoza, semilla, color: p.color };
    // La poza la pone WateryJS: si ya está activa para esta cascada, la clásica nace oculta
    const lw = ctx && ctx.escena && ctx.escena.lagosWatery;
    if (lw && lw.cascadaActiva === el.id) g.traverse(o => { if (o.userData.pozaCascada) o.visible = false; });
  }
  g.userData.sinEscala = true;
  return g;
}

