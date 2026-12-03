#!/usr/bin/env node
/**
 * Listas de sesión de los Tribunales Colegiados: la consulta libre (la pestaña
 * "📋 Listas de sesión" del apartado PJF, docs/js/listas-sesion.js).
 *
 *   node test_listas_sesion.js
 *
 * Se fija: qué colegiados son gratis (los tres de Cancún, igual que en el
 * proxy) y cómo se ofrecen los demás; la consulta que se manda (solo tribunal
 * y periodo); el periodo; cómo se busca dentro de la lista; la agrupación por
 * día; qué filas son del usuario (NEUN, número y tipo); y que todo esté
 * conectado en la app. Con la lista real de SISE de test_fixtures/.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const L = require('./docs/js/listas-sesion.js');

let pasadas = 0;
const fallos = [];
function verificar(d, c, det) {
    if (c) { pasadas++; return; }
    fallos.push(d + (det !== undefined ? '\n      ' + det : ''));
}
const igual = (d, a, b) => verificar(d, JSON.stringify(a) === JSON.stringify(b), `obtenido ${JSON.stringify(a)}, esperado ${JSON.stringify(b)}`);
const leer = (f) => fs.readFileSync(path.join(__dirname, f), 'utf8');

// La lista real del Primer Colegiado del 27º (12/11/2026), leída con el mismo
// lector del proxy.
const WORKER = leer('docs/proxy/impi-proxy-worker.js');
const seccion = WORKER.slice(WORKER.indexOf('// ==================== SESIONES SISE (INICIO)'), WORKER.indexOf('// ==================== SESIONES SISE (FIN)'));
const C = { URL, setTimeout, clearTimeout, AbortController, sha256Hex: async (t) => t };
vm.createContext(C);
vm.runInContext(seccion + ';this.leerLista = sesParsearReporte;', C);
const SESIONES = C.leerLista(leer('test_fixtures/sise_reporte_462_sesion_2026-11-12.html'))
    .map(r => Object.assign({}, r, { organismoId: '462', tipoSesion: 'Ordinaria', coincidencia: null }));

// ---------- Quién es gratis ----------
const delProxy = vm.runInNewContext(/const SESIONES_LISTAS_LIBRES = (\[[^\]]*\]);/.exec(WORKER)[1]);
igual('los colegiados gratis son los mismos en la app y en el proxy (el proxy manda)', L.CONFIG.libres, delProxy);
const catalogo = JSON.parse(leer('docs/data/pjf_catalogos_completos.json')).organos;
const cancun = catalogo.filter(o => o.tipoOrganismoId === 4 && /Vigésimo Séptimo Circuito/.test(o.nombre)).map(o => String(o.id)).sort();
igual('y son exactamente los colegiados del 27º circuito (Cancún) del catálogo', [...L.CONFIG.libres].sort(), cancun);
igual('esLibre', ['462', 944, '1319', '1535', ''].map(L.esLibre), [true, true, true, false, false]);

{
    // Como lo arma la app (pjf-search.js): sin los órganos de prueba y con circuito_id.
    const organos = catalogo.filter(o => !/prueba/i.test(o.nombre)).map(o => ({ id: o.id, nombre: o.nombre, circuito: o.circuito, circuito_id: Number(o.circuitoId), tipoOrganismoId: o.tipoOrganismoId, estado: o.estado || '', ciudad: o.ciudad || '' }));
    const c = L.colegiados(organos);
    igual('para elegir: primero los tres de Cancún, en orden', c.cancun.map(o => String(o.id)), ['462', '944', '1319']);
    const otros = c.otros.reduce((n, g) => n + g.organos.length, 0);
    igual('luego los demás colegiados del país, agrupados por circuito', c.cancun.length + otros, organos.filter(o => o.tipoOrganismoId === 4).length);
    verificar('(y del catálogo crudo también se ordena: circuitoId)', /PRIMER/i.test(L.colegiados(catalogo.filter(o => !/prueba/i.test(o.nombre))).otros[0].circuito));
    verificar('sin los de Cancún repetidos, ni órganos que no son colegiados de circuito',
        c.otros.every(g => g.organos.every(o => !L.esLibre(o.id) && o.tipoOrganismoId === 4)));
    verificar('los circuitos van en orden (el Primero antes que el Segundo)', c.otros.length > 2 && /PRIMER/i.test(c.otros[0].circuito) && /SEGUNDO/i.test(c.otros[1].circuito), c.otros.slice(0, 2).map(g => g.circuito).join(' / '));
    // El id del catálogo no es el número (el Décimo Cuarto es el 38): antes
    // salían 1…10, 20, 30, 14, 19, 18, 11…
    igual('y por su número, del 1 al 32 (el 27 son los de Cancún, arriba)', c.otros.map(g => g.numero),
        Array.from({ length: 32 }, (_, i) => i + 1).filter(n => n !== 27));

    console.log('\n── El buscador de tribunales');
    igual('el número sale del nombre del circuito',
        ['PRIMER CIRCUITO', 'DÉCIMO CIRCUITO', 'DÉCIMO PRIMER CIRCUITO', 'DÉCIMO CUARTO CIRCUITO', 'VIGÉSIMO CIRCUITO', 'VIGÉSIMO SÉPTIMO CIRCUITO', 'TRIGÉSIMO SEGUNDO CIRCUITO'].map(L.numeroDeCircuito),
        [1, 10, 11, 14, 20, 27, 32]);
    igual('también del nombre de un tribunal, escrito junto o con número', [
        L.numeroDeCircuito('Segundo Tribunal Colegiado en Materias Penal y de Trabajo del Decimotercer Circuito, con residencia en San Bartolo Coyotepec, Oaxaca'),
        L.numeroDeCircuito('Primer Tribunal Colegiado del Vigésimo Séptimo Circuito'), L.numeroDeCircuito('27 circuito'),
        L.numeroDeCircuito('Tribunal Colegiado de Circuito'), L.numeroDeCircuito('')], [13, 27, 27, null, null]);
    igual('cada circuito, con su número y su estado', c.otros.slice(0, 3).map(L.etiquetaCircuito), ['Circuito 1 · Ciudad de México', 'Circuito 2 · Estado de México', 'Circuito 3 · Jalisco']);
    igual('el Décimo, que abarca dos estados, los dice los dos', L.etiquetaCircuito(c.otros.find(g => g.numero === 10)), 'Circuito 10 · Tabasco y Veracruz');

    const hallados = (texto) => { const r = L.buscarTribunales(c, texto); return r.cancun.concat(...r.otros.map(g => g.organos)); };
    const total = c.cancun.length + otros;
    igual('sin texto, todos', hallados('   ').length, total);
    igual('por número de circuito: "14" son los tres de Yucatán', hallados('14').map(o => o.estado), ['Yucatán', 'Yucatán', 'Yucatán']);
    verificar('"14" no confunde el circuito 1 ni el Décimo Cuarto Tribunal del Primer Circuito', hallados('14').every(o => L.numeroDeCircuito(o.circuito) === 14));
    igual('"circuito 14" y "14º" también', [hallados('circuito 14').length, hallados('14º').length], [3, 3]);
    igual('"27" trae los de Cancún, que van en su grupo', L.buscarTribunales(c, '27').cancun.map(o => String(o.id)), ['462', '944', '1319']);
    igual('por estado y por ciudad, sin acentos', [hallados('yucatan').length, hallados('Mérida').length, hallados('TIJUANA').length], [3, 3, 2]);
    igual('por nombre, con varias palabras a la vez', hallados('penal 14').map(o => o.nombre), ['Tribunal Colegiado en Materias Penal y Administrativa del Decimocuarto Circuito']);
    igual('como se dicta: "primer colegiado del 27"', hallados('primer colegiado del 27').map(o => String(o.id)), ['462']);
    verificar('"décimo cuarto" encuentra los de ese circuito (aunque el nombre diga "Decimocuarto")', hallados('décimo cuarto').filter(o => o.estado === 'Yucatán').length === 3);
    igual('"cancún" y "gratis" son los tres de Cancún', [hallados('cancún').length, hallados('gratis').length], [3, 3]);
    igual('"cdmx" es la Ciudad de México', hallados('cdmx').length, c.otros.find(g => g.numero === 1).organos.length);
    igual('lo que no coincide con nada, vacío y sin grupos', [hallados('zzz').length, L.buscarTribunales(c, 'zzz').otros.length], [0, 0]);
    verificar('los grupos que quedan conservan su número y su estado', L.buscarTribunales(c, 'merida').otros.every(g => g.numero === 14 && g.estados[0] === 'Yucatán'));
}

// ---------- La consulta ----------
igual('esta semana: de lunes a viernes', L.rangoDeSemanas('2026-12-02', 1), { desde: '2026-11-30', hasta: '2026-12-04' });
igual('esta y la próxima (la de siempre)', L.rangoDeSemanas('2026-12-02', L.periodo('dos').semanas), { desde: '2026-11-30', hasta: '2026-12-11' });
igual('4 semanas como mucho', L.rangoDeSemanas('2026-12-02', 9), { desde: '2026-11-30', hasta: '2026-12-25' });
igual('en domingo, "esta semana" es la que empieza mañana', L.rangoDeSemanas('2026-12-06', 1), { desde: '2026-12-07', hasta: '2026-12-11' });
igual('un periodo desconocido es el de siempre', L.periodo('raro').clave, 'dos');
{
    const u = new URL(L.urlLista('https://proxy.test/', '462', { desde: '2026-11-30', hasta: '2026-12-11' }, 'sesion'));
    igual('al proxy solo va el tribunal y el periodo: nada del usuario', [u.pathname, [...u.searchParams.keys()]], ['/api/sesiones', ['lista', 'desde', 'hasta', 'filtro']]);
    igual('con su tribunal y fechas', [u.searchParams.get('lista'), u.searchParams.get('desde'), u.searchParams.get('hasta'), u.searchParams.get('filtro')], ['462', '2026-11-30', '2026-12-11', 'sesion']);
    verificar('"refresh" solo cuando se pide', !u.searchParams.has('refresh') && new URL(L.urlLista('https://p.t', '462', { desde: 'a', hasta: 'b' }, 'lista', true)).searchParams.get('refresh') === '1');
    igual('un filtro raro se vuelve "sesion"', new URL(L.urlLista('https://p.t', '1', { desde: 'a', hasta: 'b' }, 'otro')).searchParams.get('filtro'), 'sesion');
}

// ---------- Buscar dentro ----------
igual('la lista real tiene 41 asuntos', SESIONES.length, 41);
igual('buscar un número compara número y año ("0677/23" es 677/2023)', L.filtrar(SESIONES, '0677/23').map(s => s.expediente), ['677/2023']);
verificar('buscar por ponente (sin acentos ni mayúsculas)', (() => { const p = SESIONES[0].ponente; const r = L.filtrar(SESIONES, p.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').split(' ').slice(0, 2).join(' ')); return r.length > 0 && r.every(s => s.ponente === p); })());
verificar('varias palabras: todas deben estar', L.filtrar(SESIONES, 'amparo directo junta').every(s => /amparo directo/i.test(s.tipoAsunto) && /junta/i.test(s.autoridad)));
igual('sin texto, todas', L.filtrar(SESIONES, '  ').length, 41);
igual('nada que coincida, ninguna', L.filtrar(SESIONES, 'zzzz').length, 0);

// ---------- Por día ----------
{
    const mezcla = [
        { fechaSesion: '2026-12-10', tipoSesion: 'Ordinaria', tipoAsunto: 'Queja', expediente: '9/2026' },
        { fechaSesion: '2026-12-03', tipoSesion: 'Ordinaria', tipoAsunto: 'Amparo Directo', expediente: '120/2025' },
        { fechaSesion: '2026-12-03', tipoSesion: 'Extraordinaria', tipoAsunto: 'Amparo Directo', expediente: '7/2026' },
        { fechaSesion: '2026-12-03', tipoSesion: 'Ordinaria', tipoAsunto: 'Amparo Directo', expediente: '15/2025' }
    ];
    const d = L.agruparPorDia(mezcla);
    igual('agrupadas por día, en orden', d.map(x => x.fecha), ['2026-12-03', '2026-12-10']);
    igual('con los tipos de sesión del día', d[0].tipos, ['Ordinaria', 'Extraordinaria']);
    igual('y en cada día por tipo de asunto, año y número', d[0].asuntos.map(s => s.expediente), ['15/2025', '120/2025', '7/2026']);
}
igual('fechas en palabras', [L.fechaLarga('2026-12-03', '2026-12-02'), L.fechaLarga('2026-12-02', '2026-12-02'), L.fechaLarga('2026-12-10', '2026-12-02')],
    ['Mañana, jueves 3 de diciembre', 'Hoy, miércoles 2 de diciembre', 'Jueves 10 de diciembre']);
igual('el periodo en palabras', [L.periodoTexto({ desde: '2026-12-07', hasta: '2026-12-11' }), L.periodoTexto({ desde: '2026-11-30', hasta: '2026-12-11' })], ['del 7 al 11 de diciembre', 'del 30 de noviembre al 11 de diciembre']);

// ---------- Lo tuyo ----------
{
    const tipos = new Map([['10', 'Amparo Directo'], ['15', 'Queja']]);
    const fila = SESIONES.find(s => s.expediente === '677/2023');
    const mios = [
        { id: 1, institucion: 'PJF', numero: 'AD 0677/2023', pjfOrgId: '462', pjfTipoAsunto: '10' },
        { id: 2, institucion: 'PJF', numero: '677/2023', pjfOrgId: '944', pjfTipoAsunto: '10' },
        { id: 3, institucion: 'TSJ', numero: '677/2023', juzgado: 'X' }
    ];
    igual('tuyo: mismo tribunal, número y tipo de asunto', L.propioDe(fila, mios, '462', tipos), 1);
    igual('el mismo número en otro tribunal no es tuyo', L.propioDe(fila, mios.slice(1), '462', tipos), null);
    igual('con otro tipo de asunto, tampoco (en una lista hay quejas y amparos con el mismo número)', L.propioDe(fila, [{ id: 4, institucion: 'PJF', numero: '677/2023', pjfOrgId: '462', pjfTipoAsunto: '15' }], '462', tipos), null);
    igual('sin tipo de asunto, coincide por el número', L.propioDe(fila, [{ id: 5, institucion: 'PJF', numero: '677/2023', pjfOrgId: 462 }], '462', tipos), 5);
    igual('el NEUN manda sobre lo demás', L.propioDe(fila, [{ id: 6, institucion: 'PJF', numero: 'otro', pjfOrgId: '462', neun: fila.neun }], '462', tipos), 6);
    const marcadas = L.marcarPropios(SESIONES, mios, '462', tipos);
    igual('en la lista real, solo esa fila es tuya', marcadas.filter(s => s.propioId != null).map(s => s.expediente), ['677/2023']);
    verificar('marcar no cambia la lista original', SESIONES.every(s => !('propioId' in s)));
}

// ---------- Conectado en la app ----------
{
    const index = leer('docs/index.html');
    verificar('la pestaña está en el apartado PJF', /data-pjf-tab="sesiones" onclick="cambiarTabPJF\('sesiones'\)">📋 Listas de sesión/.test(index) && /id="pjf-tab-sesiones"[\s\S]{0,2500}id="listas-sesion"/.test(index));
    verificar('index.html carga el módulo después de sesiones-pjf.js', index.indexOf('js/listas-sesion.js') > index.indexOf('js/sesiones-pjf.js') && index.includes('<script src="js/listas-sesion.js"></script>'));
    verificar('sw.js lo guarda para usar sin conexión', leer('docs/sw.js').includes("'js/listas-sesion.js'"));
    verificar('cambiarTabPJF la arma al abrir la pestaña', /tab === 'sesiones'\) \{[\s\S]{0,200}LISTAS_SESION\.mostrar\(\)/.test(leer('docs/js/app.js')));
    const modulo = leer('docs/js/listas-sesion.js');
    verificar('fuera de Cancún, sin Premium no se consulta nada (lo dice la app antes de preguntar al proxy)', /if \(!libre && !esPremium\(\)\) \{ actual = null; pintarPremium\(\); return null; \}/.test(modulo));
    verificar('con Premium, la consulta lleva su pase', /cabeceras\[CONFIG\.cabeceraPase\] = pase\.pase/.test(modulo) && /CUOTAS_IMPI\.autorizar\(CONFIG\.tipoCuota/.test(modulo));
    verificar('lo de Cancún no pide pase ni gasta consultas', /if \(libre\) return \{ ok: true, pase: null \};/.test(modulo));
    verificar('"Guardar" da de alta el expediente con su órgano, tipo de asunto y NEUN', /institucion: 'PJF'/.test(modulo) && /pjfOrgId: String\(actual\.organismoId\)/.test(modulo) && /exp\.pjfTipoAsunto = String\(tipo\.id\)/.test(modulo) && /exp\.neun = String\(s\.neun\)/.test(modulo));
    verificar('la analítica solo cuenta si fue de Cancún u otro circuito', /medir\('lista_sesion', \{ origen: libre \? 'cancun' : 'otros' \}\)/.test(modulo));
    verificar('lo que viene de SISE se escapa antes de pintarse', !/innerHTML\s*=\s*[^;]*\bs\.(expediente|ponente|autoridad)\b(?![^;]*esc\()/.test(modulo));
}

// ---------- El asistente ----------
const VOZ = leer('docs/js/voice-assistant.js');
function extraerIndentado(fuente, nombre) {
    const re = new RegExp('^([ \\t]*)(?:async )?function ' + nombre + '\\s*\\([\\s\\S]*?\\n\\1\\}', 'm');
    const m = re.exec(fuente);
    if (!m) throw new Error('No se encontró ' + nombre);
    return m[0];
}
async function asistente(p, opciones) {
    const llamadas = [];
    let panelCerrado = false;
    const TCC1 = { id: 462, nombre: 'Primer Tribunal Colegiado del Vigésimo Séptimo Circuito', tipoOrganismoId: 4 };
    const JUZ = { id: 1000, nombre: 'Juzgado Primero de Distrito en el Estado de Quintana Roo', tipoOrganismoId: 2 };
    const s = {
        console,
        textoLimpio: (v) => (typeof v === 'string' ? v.trim() : ''),
        ErrorAviso: (m) => { const e = new Error(m); e._esAviso = true; return e; },
        cerrarPanel: () => { panelCerrado = true; },
        asegurarCatalogosPJF: async () => true,
        buscarOrganismoPJF: (t) => (/primer colegiado/i.test(t) ? TCC1 : /juzgado/i.test(t) ? JUZ : null),
        LISTAS_SESION: Object.assign({}, L, {
            abrirCon: async (d) => {
                llamadas.push(d);
                if (opciones && opciones.sinResultado) return null;
                return { sesiones: opciones && opciones.sesiones ? opciones.sesiones : SESIONES.map(x => Object.assign({}, x, { fechaSesion: '2026-12-03' })),
                    nombre: TCC1.nombre, rango: { desde: '2026-11-30', hasta: '2026-12-11' },
                    ...(opciones && opciones.incompleta ? { completo: false, sinRespuesta: true } : {}) };
            }
        })
    };
    vm.createContext(s);
    vm.runInContext(extraerIndentado(VOZ, 'accConsultarListaSesion'), s);
    let mensaje = null, error = null;
    try { mensaje = await s.accConsultarListaSesion(p); } catch (e) { error = e; }
    return { mensaje, error, llamadas, panelCerrado };
}

(async () => {
    {
        const r = await asistente({ organismo: 'primer colegiado del 27 circuito', periodo: 'esta' });
        igual('asistente: abre la pestaña con el tribunal dicho y el periodo', r.llamadas, [{ organismoId: 462, periodo: 'esta', filtro: undefined, buscar: '' }]);
        verificar('asistente: cierra su panel para dejar la lista a la vista', r.panelCerrado);
        verificar('asistente: dice cuántos asuntos y de qué periodo', /tiene 41 asuntos listados del 30 de noviembre al 11 de diciembre/.test(r.mensaje), r.mensaje);
    }
    {
        const r = await asistente({ organismo: 'primer colegiado', numero: '677/2023' });
        verificar('asistente: «¿está listado el 677/2023?» → sí, y cuándo', /Sí: el 677\/2023 está listado en .* para el jueves 3 de diciembre/.test(r.mensaje), r.mensaje);
        igual('asistente: y deja escrito el número en el buscador de la lista', r.llamadas[0].buscar, '677/2023');
    }
    {
        const r = await asistente({ organismo: 'primer colegiado', numero: '999/2026' });
        verificar('asistente: si no está, lo dice con el periodo revisado', /El 999\/2026 no aparece en la lista de sesión de .* del 30 de noviembre al 11 de diciembre/.test(r.mensaje), r.mensaje);
    }
    {
        const r = await asistente({ organismo: 'juzgado primero de distrito' });
        verificar('asistente: un órgano que no es colegiado no abre nada y lo explica', !!r.error && r.error._esAviso && /No identifiqué el tribunal colegiado/.test(r.error.message) && !r.llamadas.length, r.error && r.error.message);
    }
    {
        const r = await asistente({});
        igual('asistente: sin tribunal, usa el último elegido (no manda organismoId)', r.llamadas[0].organismoId, undefined);
    }
    {
        const r = await asistente({ organismo: 'primer colegiado' }, { sinResultado: true });
        verificar('asistente: si la pestaña no pudo consultar (Premium o error), no inventa resultados', /Te abrí las listas de sesión de/.test(r.mensaje), r.mensaje);
    }
    {
        const r = await asistente({ organismo: 'primer colegiado' }, { sesiones: [] });
        verificar('asistente: sin asuntos listados, lo dice', /no tiene asuntos listados/.test(r.mensaje), r.mensaje);
    }
    {
        // SISE no contestó: no hay lista que leer, y decir «no tiene asuntos
        // listados» sería falso.
        const r = await asistente({ organismo: 'primer colegiado' }, { sesiones: [], incompleta: true });
        verificar('asistente: si el PJF no contestó, lo dice como aviso, sin afirmar que no hay asuntos',
            !r.mensaje && !!r.error && r.error._esAviso && /no respondió y no pude leer la lista de sesión de Primer Tribunal Colegiado/.test(r.error.message) && /Vuelve a intentarlo/.test(r.error.message),
            (r.error && r.error.message) || r.mensaje);
        const n = await asistente({ organismo: 'primer colegiado', numero: '999/2026' }, { sesiones: [], incompleta: true });
        verificar('asistente: ni que un número «no aparece»', !!n.error && n.error._esAviso && !/no aparece/.test(n.error.message), (n.error && n.error.message) || n.mensaje);
    }
    {
        const r = await asistente({ organismo: 'primer colegiado', numero: '999/2026' }, { incompleta: true });
        verificar('asistente: con la lista a medias, «no aparece en lo que pude leer» y advierte que faltaron listas',
            /El 999\/2026 no aparece en lo que pude leer de la lista de sesión/.test(r.mensaje) && /no se pudieron leer todas las listas del periodo/.test(r.mensaje), r.mensaje);
        const t = await asistente({ organismo: 'primer colegiado' }, { incompleta: true });
        verificar('asistente: y al contar los asuntos también lo advierte', /tiene 41 asuntos listados/.test(t.mensaje) && /no se pudieron leer todas las listas/.test(t.mensaje), t.mensaje);
    }
    verificar('asistente: la acción existe y el modelo la conoce', /'consultar_lista_sesion', 'responder'/.test(VOZ) && /case 'consultar_lista_sesion': mensajeFinal = await accConsultarListaSesion\(p\)/.test(VOZ) && /19\. "consultar_lista_sesion"/.test(VOZ));
    verificar('asistente: el modelo distingue la lista de sesión de los estrados (buscar_pjf)', /Para ver los acuerdos o estrados de un expediente es buscar_pjf, no esta/.test(VOZ));
    verificar('asistente: no pide confirmación (no cambia nada)', !/ACCIONES_MUTANTES = new Set\(\[[^\]]*consultar_lista_sesion/.test(VOZ));
    verificar('asistente: el contexto reciente recuerda el número y el tribunal', /accion === 'consultar_lista_sesion'\) \{\s*if \(aTexto\(p\.numero\)\) sueltos\.push\(\{ numero: p\.numero, institucion: 'PJF', organo: p\.organismo \}\)/.test(VOZ));

    // ---------- Cuando el PJF no contesta ----------
    const APP_LISTAS = leer('docs/js/listas-sesion.js');
    const PROXY = leer('docs/proxy/impi-proxy-worker.js');
    const presupuesto = Number(/presupuestoMs: (\d+)/.exec(PROXY)[1]);
    verificar('la app espera un minuto como mucho, más de lo que tarda el proxy en rendirse', L.CONFIG.esperaMs <= 60000 && L.CONFIG.esperaMs >= presupuesto + 10000, L.CONFIG.esperaMs + ' vs ' + presupuesto);
    verificar('sin nada leído no pinta «Sin asuntos listados»: avisa que el PJF no respondió y ofrece intentar de nuevo',
        /if \(!actual\.completo && !total\) \{\s*pintarAviso\(actual\.sinRespuesta[\s\S]{0,400}no respondió a tiempo[\s\S]{0,400}, true\);\s*return;/.test(APP_LISTAS));
    verificar('una lista a medias también ofrece «Intentar de nuevo»', /Lo que ves puede estar incompleto\. <button type="button" class="btn btn-sm btn-secondary" data-lses-reintentar>/.test(APP_LISTAS));

    // ---------- Guía y recorrido ----------
    const guia = leer('sesiones-tribunales-colegiados-quintana-roo/index.html');
    verificar('guía del sitio: sección de la consulta gratis en Cancún, con enlace directo a la pestaña', /id="listas-cancun"/.test(guia) && /href="\/docs\/#listas-sesion"/.test(guia));
    verificar('guía del sitio: la pregunta frecuente de la lista completa (en la página y en sus datos estructurados)', (guia.match(/¿Puedo ver la lista de sesión completa de un tribunal colegiado\?/g) || []).length >= 2);
    verificar('guía del sitio: el costo dice que Cancún es gratis y lo demás Premium', /Consultar la lista completa de los tres colegiados de Cancún es gratis y sin límite/.test(guia));
    verificar('la app abre la pestaña con #listas-sesion', /seccion === 'listas-sesion'\) \{[\s\S]{0,200}cambiarTabPJF\('sesiones'\)/.test(leer('docs/js/app.js')));
    verificar('recorrido de sesiones: señala la pestaña nueva', /objetivo: '#page-pjf \.pjf-tab\[data-pjf-tab="sesiones"\]'/.test(leer('docs/js/tour.js')));

    console.log(`\n  ${pasadas} pasadas, ${fallos.length} fallidas\n`);
    if (fallos.length) { console.log('  Fallos:'); fallos.forEach(f => console.log('   ✗ ' + f)); process.exit(1); }
    console.log('  ✓ Las listas de sesión de los colegiados se consultan como se acordó.');
})();
