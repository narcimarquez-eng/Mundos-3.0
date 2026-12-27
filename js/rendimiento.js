// Página de prueba de rendimiento (rendimiento.html). Recorre un mapa en Baja, Media y Alta y dice cuál conviene.
// Cada calidad se prueba en una página recién cargada (el estado va en sessionStorage): así un móvil con poca memoria no
// arrastra el mundo anterior y, si el navegador se cierra a mitad, al volver se sabe con cuál no pudo.
// No envía nada: el resultado se queda en la pantalla y se puede copiar.
//   rendimiento.html?blueprint=<ruta .json>   otro mapa      ?id=<id>   un escenario guardado en este navegador
import { crearMundo } from './runtime.js';
import { NIVELES_PRUEBA, ORDEN, DESGLOSE, resumir, seguir, recomendar, calidadJuegos, paradas, informe } from './rendimiento-nucleo.js';
import { guardarMedida } from './calidad-dispositivo.js';
import { obtenerInfoGPU } from './motor-webgpu.js';

const $ = id => document.getElementById(id), E = window.Escenario, A = window.Almacen, CLAVE = 'mundos.prueba-rendimiento';
const qs = new URLSearchParams(location.search);
const ES_MARCO = qs.get('marco') === '1';
const SEG = Math.max(0.5, Number(qs.get('segundos')) || 4), DESCARTE = Math.min(600, SEG * 250); // por parada; al saltar de sitio hay un tirón que no cuenta
const leer = () => { try { return JSON.parse(sessionStorage.getItem(CLAVE)); } catch (e) { return null; } };
const guardar = s => { try { if (s) sessionStorage.setItem(CLAVE, JSON.stringify(s)); else sessionStorage.removeItem(CLAVE); } catch (e) { /* sin almacenamiento */ } };
const ver = id => { for (const s of ['inicio', 'prueba', 'resultado']) $(s).hidden = s !== id; };
const espera = ms => new Promise(r => setTimeout(r, ms));

function equipo(renderer) {
  const info = obtenerInfoGPU(renderer);
  return `${info.api} · ${info.gpu} · pantalla ${screen.width}×${screen.height} a ${Math.round((devicePixelRatio || 1) * 100) / 100}× · ${navigator.hardwareConcurrency || '?'} núcleos`;
}

function aplicarNivel(escena, n) {
  Object.assign(escena.o, { maxLuces: n.maxLuces, resolucionDinamica: null, pradera: n.hierba });
  escena.setFotorrealismo({ perfil: n.perfil, pixelRatio: n.pixelRatio, bloom: n.bloom, ssao: n.ssao, autoFps: false }, { sinReconstruir: true, persistir: false });
  if (escena.pradera && escena.pradera.setVisible) escena.pradera.setVisible(n.hierba);
}

async function entrarPantallaCompleta() {
  try {
    const d = document.documentElement;
    if (document.fullscreenElement || document.webkitFullscreenElement) return true;
    const pedir = d.requestFullscreen ? d.requestFullscreen({ navigationUI: 'hide' })
      : (d.webkitRequestFullscreen ? d.webkitRequestFullscreen() : null);
    if (pedir && typeof pedir.then === 'function') await pedir;
    return !!(document.fullscreenElement || document.webkitFullscreenElement);
  } catch (e) { return false; }
}

async function salirPantallaCompleta() {
  try {
    if (!document.fullscreenElement && !document.webkitFullscreenElement) return;
    const salir = document.exitFullscreen ? document.exitFullscreen()
      : (document.webkitExitFullscreen ? document.webkitExitFullscreen() : null);
    if (salir && typeof salir.then === 'function') await salir;
  } catch (e) { /* nada */ }
}

function actualizarEstadoUI(estado, clave, texto, f) {
  const paso = Math.max(0, estado.niveles.indexOf(clave));
  $('aviso').textContent = texto;
  $('barra').style.width = Math.round((paso + (f || 0)) / Math.max(1, estado.niveles.length) * 100) + '%';
}

async function probar(estado, clave, alProgreso, esCancelada = () => false) {
  const n = NIVELES_PRUEBA[clave], t0 = performance.now();
  const decir = (t, f) => {
    if (typeof alProgreso === 'function') alProgreso(t, f);
    else actualizarEstadoUI(estado, clave, t, f);
  };
  ver('prueba'); decir(`${n.nombre}: cargando el mapa…`, 0.02);
  let mundo = null, alVisibilidad = null;
  try {
    mundo = await crearMundo({ contenedor: $('vista'), calidad: n.base, pradera: n.hierba });
    if (esCancelada()) return null;
    mundo.dibujar = false;
    let perdido = false;
    mundo.renderer.domElement.addEventListener('webglcontextlost', () => { perdido = true; });
    const prevLost = mundo.renderer.onDeviceLost;
    mundo.renderer.onDeviceLost = info => {
      perdido = true;
      if (typeof prevLost === 'function') prevLost(info);
    };
    const m = estado.mapa;
    if (m.id) {
      const datos = await A.cargarEscenario(m.id);
      if (!datos) throw new Error('No encuentro ese escenario en este navegador');
      await mundo.cargarEscenario(JSON.stringify(datos));
    } else await mundo.cargarBlueprint(m.ruta);
    if (esCancelada()) return null;
    const esc = mundo.esc;
    if (!n.aguaRealista) for (const el of esc.elementos) if (el.tipo === 'lago' && el.props) el.props.realista = false;
    aplicarNivel(mundo.escena, n);

    const sitios = paradas(E, esc), cam = mundo.camara;
    let altura = null;
    const colocar = (s, seg) => {
      const x = s.x + s.dir[0] * seg * 4.5, z = s.z + s.dir[1] * seg * 4.5, y = E.sueloEn(esc, x, z) + 2.6;
      altura = altura == null || seg === 0 ? y : altura + (y - altura) * 0.15;
      cam.position.set(x, altura, z);
      cam.lookAt(s.mira[0], E.sueloEn(esc, s.mira[0], s.mira[1]) + 3.5, s.mira[1]);
    };
    colocar(sitios[0], 0);
    decir(`${n.nombre}: preparando los gráficos…`, 0.1);
    await mundo.preparar();
    if (esCancelada()) return null;
    const carga = (performance.now() - t0) / 1000;

    const ms = [], cpu = [], porSitio = sitios.map(() => []);
    let sitio = 0, desde = 0, prev = 0, tCpu = 0, midiendo = false, oculta = false;
    alVisibilidad = () => { oculta = true; };
    document.addEventListener('visibilitychange', alVisibilidad);
    const dibujar = mundo.escena.render.bind(mundo.escena);
    mundo.escena.render = c => { dibujar(c); if (midiendo && tCpu) cpu.push(performance.now() - tCpu); };
    await new Promise((ok, mal) => {
      let calentar = true;
      const quitar = mundo.alFotograma(() => {
        const t = performance.now(), dt = t - prev; prev = t;
        if (esCancelada()) { quitar(); mundo.dibujar = false; return ok(); }
        if (perdido) { quitar(); return mal(new Error('perdido')); }
        if (!desde) desde = t;
        let seg = (t - desde) / 1000;
        const dura = calentar ? Math.min(0.5, SEG) : SEG;
        if (midiendo && !oculta && dt > 0) { ms.push(dt); porSitio[sitio].push(dt); }
        oculta = false;
        if (seg >= dura) {
          sitio++; desde = t; seg = 0; midiendo = false;
          if (sitio >= sitios.length) { if (!calentar) { quitar(); mundo.dibujar = false; return ok(); } calentar = false; sitio = 0; }
        }
        midiendo = !calentar && seg * 1000 >= DESCARTE;
        colocar(sitios[sitio], calentar ? 0 : seg);
        decir(calentar ? `${n.nombre}: calentando…` : `Midiendo en ${n.nombre}`, 0.2 + 0.8 * (calentar ? 0 : (sitio + seg / dura) / sitios.length));
        tCpu = performance.now();
      });
      desde = 0; mundo.dibujar = true;
    });
    if (esCancelada()) return null;
    const desglose = clave === 'media' && ms.length
      ? await desglosar(mundo, () => colocar(sitios[0], 0), sitios[0].nombre, () => decir(`${n.nombre}: midiendo qué pesa más…`, 1), esCancelada)
      : null;
    if (esCancelada()) return null;
    const r = resumir(ms, cpu);
    if (!r) throw new Error('No se ha podido medir: ¿se ha ocultado la página?');
    const c = mundo.renderer.domElement;
    estado.equipo = equipo(mundo.renderer);
    r.lugares = porSitio.map((l, i) => ({ nombre: sitios[i].nombre, ...resumir(l) })).filter(l => l.fps).map(({ nombre, fps, fpsPeor }) => ({ nombre, fps, fpsPeor }));
    return Object.assign(r, { carga, carga3d: mundo.escena.tiemposPreparar, desglose, ancho: c.width, alto: c.height });
  } finally {
    if (alVisibilidad) document.removeEventListener('visibilitychange', alVisibilidad);
    if (mundo) try { mundo.destruir(); } catch (e) { /* nada */ }
    $('vista').textContent = '';
  }
}

// Quieto en el primer lugar, quita una cosa cada vez y mide el fotograma: lo que baja es lo que cuesta. Una pantalla de
// 60 Hz no baja de 16,7 ms, así que solo dice algo si el equipo va justo
async function desglosar(mundo, colocar, lugar, decir, esCancelada = () => false) {
  const e = mundo.escena, r = mundo.renderer, pr = r.getPixelRatio(), dura = Math.min(1500, SEG * 375), sal = [];
  const pueblos = e.esc.elementos.filter(q => q.tipo === 'pueblo').map(q => e.objetos.get(q.id)).filter(Boolean);
  const bloomActivo = !!(e.post && e.post.o && e.post.o.bloom);
  const poner = {
    sombras: v => { r.shadowMap.autoUpdate = v; r.shadowMap.needsUpdate = v; },
    suelo: v => { e.gTerreno.visible = v; },
    hierba: v => { if (e.pradera && e.pradera.setVisible) e.pradera.setVisible(v); },
    pueblo: v => { for (const g of pueblos) g.visible = v; },
    'árboles': v => { e.vegetacion.grupo.visible = v; },
    efectos: v => { if (bloomActivo && e.post && e.post.configurar) e.post.configurar({ bloom: v }); },
    'la mitad de píxeles': v => { r.setPixelRatio(v ? pr : pr * Math.SQRT1_2); }
  };
  decir();
  for (const nombre of DESGLOSE) {
    if (esCancelada()) break;
    if (nombre === 'pueblo' && !pueblos.length || nombre === 'efectos' && !bloomActivo) continue;
    if (poner[nombre]) poner[nombre](false);
    const v = [];
    await new Promise(ok => {
      let t0 = 0, prev = 0;
      const quitar = mundo.alFotograma(() => {
        if (esCancelada()) { quitar(); ok(); return; }
        const t = performance.now();
        colocar();
        if (!t0) t0 = t; else if (t - t0 > dura * 0.3) v.push(t - prev);
        prev = t;
        if (t - t0 > dura) { quitar(); ok(); }
      });
      mundo.dibujar = true;
    });
    if (poner[nombre]) poner[nombre](true);
    if (v.length) sal.push({ lugar, nombre, ms: v.reduce((a, b) => a + b, 0) / v.length });
  }
  mundo.dibujar = false;
  return sal;
}

// Ejecución aislada dentro de <iframe id="marco">: cada calidad arranca con su propio contexto JS y WebGPU
// para no heredar texturas ni cachés de módulos del dispositivo anterior sin salir de pantalla completa.
async function ejecutarMarco() {
  document.body.classList.add('en-marco');
  $('estado').hidden = true;
  const clave = qs.get('nivel');
  const estado = leer();
  let enviado = false;
  const enviarResultado = (resultado, infoEquipo) => {
    if (enviado) return;
    enviado = true;
    if (window.parent && window.parent !== window) {
      window.parent.postMessage({ tipo: 'rendimiento:resultado', clave, resultado, equipo: infoEquipo || null }, location.origin);
    }
  };
  const alErrorGlobal = ev => {
    const msg = (ev && (ev.message || (ev.reason && ev.reason.message))) || 'Error inesperado en la prueba';
    enviarResultado({ fallo: msg }, estado && estado.equipo);
  };
  window.addEventListener('error', alErrorGlobal);
  window.addEventListener('unhandledrejection', alErrorGlobal);
  if (!estado || !clave || !NIVELES_PRUEBA[clave]) {
    enviarResultado({ fallo: 'Faltan datos para iniciar la calidad solicitada' });
    return;
  }
  let r;
  try {
    r = await probar(estado, clave, (texto, fraccion) => {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage({ tipo: 'rendimiento:progreso', clave, texto, fraccion }, location.origin);
      }
    });
  } catch (e) {
    console.error(e);
    r = { fallo: e.message === 'perdido' ? 'La gráfica se quedó sin memoria' : e.message || 'Ha fallado' };
  } finally {
    window.removeEventListener('error', alErrorGlobal);
    window.removeEventListener('unhandledrejection', alErrorGlobal);
  }
  enviarResultado(r, estado.equipo);
}

function probarEnMarco(estado, clave, registrarCancel) {
  const n = NIVELES_PRUEBA[clave];
  actualizarEstadoUI(estado, clave, `${n.nombre}: cargando el mapa…`, 0.02);
  const params = new URLSearchParams();
  params.set('marco', '1');
  params.set('nivel', clave);
  for (const k of ['segundos', 'blueprint', 'id']) if (qs.get(k)) params.set(k, qs.get(k));
  const iframe = document.createElement('iframe');
  iframe.id = 'marco';
  iframe.allow = 'fullscreen';
  iframe.src = `${location.pathname}?${params.toString()}`;
  const pruebaEl = $('prueba');
  pruebaEl.insertBefore(iframe, $('estado'));

  return new Promise(resolve => {
    let terminado = false;
    const limpiar = () => {
      window.removeEventListener('message', alMensaje);
      iframe.onerror = null;
      try { iframe.src = 'about:blank'; } catch (e) { /* nada */ }
      iframe.remove();
    };
    const concluir = payload => {
      if (terminado) return;
      terminado = true;
      limpiar();
      resolve(payload);
    };
    const alMensaje = ev => {
      if (ev.origin !== location.origin || ev.source !== iframe.contentWindow) return;
      const d = ev.data;
      if (!d || typeof d !== 'object') return;
      if (d.tipo === 'rendimiento:progreso' && d.clave === clave) {
        actualizarEstadoUI(estado, clave, d.texto, d.fraccion);
      } else if (d.tipo === 'rendimiento:resultado' && d.clave === clave) {
        concluir({ resultado: d.resultado, equipo: d.equipo || null });
      }
    };
    window.addEventListener('message', alMensaje);
    iframe.onerror = () => concluir({ resultado: { fallo: 'No se pudo cargar el marco aislado' }, equipo: null });
    registrarCancel(() => concluir({ cancelado: true }));
  });
}

// Prueba terminada: los juegos del motor empezarán con esta calidad (si el jugador no ha elegido otra)
function terminar(estado) {
  const nivel = calidadJuegos(estado.resultados);
  estado.guardada = guardarMedida(estado.mapa.ruta || 'id:' + estado.mapa.id, nivel) ? nivel : null;
}

function mostrar(estado) {
  salirPantallaCompleta();
  ver('resultado');
  const res = estado.resultados, r = recomendar(res);
  $('veredicto').textContent = r.titulo; $('veredicto').className = r.estado;
  $('explica').textContent = r.texto;
  $('mapa-probado').textContent = estado.mapa.nombre;
  $('guardada').hidden = !estado.guardada;
  if (estado.guardada) $('guardada').textContent = `En este dispositivo, los juegos empezarán en calidad ${NIVELES_PRUEBA[estado.guardada].nombre}. Puedes cambiarla en el menú de cada juego.`;
  const cuerpo = $('tabla').tBodies[0]; cuerpo.textContent = '';
  for (const k of ORDEN) {
    const v = res[k], fila = cuerpo.insertRow(), celda = t => { const c = fila.insertCell(); c.textContent = t; return c; };
    if (k === r.nivel) fila.className = 'elegida';
    celda(NIVELES_PRUEBA[k].nombre);
    if (!v || v.fallo) { celda(v ? v.fallo : 'No se probó').colSpan = 3; continue; }
    celda(String(Math.round(v.fps))); celda(String(Math.round(v.fpsPeor))); celda(`${v.carga.toFixed(0)} s`);
  }
  const texto = informe({ mapa: estado.mapa.nombre, equipo: estado.equipo || 'desconocido', resultados: res });
  $('informe').textContent = texto;
  $('copiar').onclick = async () => {
    try { await navigator.clipboard.writeText(texto); $('copiar').textContent = '✓ Copiado'; }
    catch (e) { const s = getSelection(), g = document.createRange(); $('detalle').open = true; g.selectNodeContents($('informe')); s.removeAllRanges(); s.addRange(g); $('copiar').textContent = 'Seleccionado: cópialo'; }
  };
  $('otra').onclick = () => { guardar(null); location.reload(); };
}

async function rellenarMapas() {
  const lista = $('mapa'), pon = (valor, texto) => { const o = document.createElement('option'); o.value = valor; o.textContent = texto; lista.append(o); return o; };
  if (qs.get('blueprint')) pon('ruta:' + qs.get('blueprint'), qs.get('blueprint').split('/').pop().replace(/\.blueprint\.json$/, '')).selected = true;
  try { for (const e of await A.listar()) { const o = pon('id:' + e.id, `Tuyo: ${e.nombre || e.id}`); if (e.id === qs.get('id')) o.selected = true; } } catch (e) { /* sin almacén: solo los del proyecto */ }
}

async function ejecutarPruebas(estado) {
  let cancelada = false, cancelarMarco = null, bloqueo = null;
  ver('prueba');
  try { bloqueo = await navigator.wakeLock.request('screen'); } catch (e) { /* que no se apague la pantalla, si se puede */ }
  $('parar').onclick = async () => {
    cancelada = true;
    guardar(null);
    if (cancelarMarco) cancelarMarco();
    const marco = $('marco');
    if (marco) { try { marco.src = 'about:blank'; } catch (e) { /* nada */ } marco.remove(); }
    if (bloqueo) { bloqueo.release().catch(() => {}); bloqueo = null; }
    await salirPantallaCompleta();
    location.reload();
  };
  try {
    while (estado.siguiente && !cancelada) {
      const clave = estado.enCurso = estado.siguiente;
      guardar(estado);
      const res = await probarEnMarco(estado, clave, fn => { cancelarMarco = fn; });
      cancelarMarco = null;
      if (cancelada || (res && res.cancelado) || !leer()) return;
      const r = res && res.resultado ? res.resultado : { fallo: 'Ha fallado' };
      estado.resultados[clave] = r;
      if (res && res.equipo) estado.equipo = res.equipo;
      estado.enCurso = null;
      estado.siguiente = (seguir(r) && estado.niveles[estado.niveles.indexOf(clave) + 1]) || null;
      guardar(estado);
      if (estado.siguiente) await espera(300);
    }
  } finally {
    if (bloqueo) { bloqueo.release().catch(() => {}); bloqueo = null; }
  }
  if (cancelada || !leer()) return;
  terminar(estado);
  guardar(estado);
  await salirPantallaCompleta();
  mostrar(estado);
}

async function arrancar() {
  if (ES_MARCO) { await ejecutarMarco(); return; }
  const estado = leer();
  if (!estado) {
    $('empezar').onclick = async () => {
      const o = $('mapa').selectedOptions[0], [tipo, ...v] = o.value.split(':'), valor = v.join(':');
      const nuevo = { mapa: { nombre: o.textContent, [tipo === 'id' ? 'id' : 'ruta']: valor }, niveles: ORDEN, siguiente: ORDEN[0], resultados: {} };
      guardar(nuevo);
      await entrarPantallaCompleta();
      await espera(400);
      await ejecutarPruebas(nuevo);
    };
    ver('inicio');
    await rellenarMapas();
    return;
  }
  // La página se cerró o se recargó sola mientras medía: esa calidad no la aguanta
  if (estado.enCurso) {
    estado.resultados[estado.enCurso] = { fallo: 'El navegador se cerró o se recargó a mitad' };
    estado.enCurso = estado.siguiente = null;
    terminar(estado);
    guardar(estado);
  }
  if (!estado.siguiente) { mostrar(estado); return; }
  await ejecutarPruebas(estado);
}
arrancar();
