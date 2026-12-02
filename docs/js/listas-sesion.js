/**
 * Listas de sesión de los Tribunales Colegiados: la consulta libre.
 *
 * La pestaña "📋 Listas de sesión" del apartado PJF: eliges un tribunal
 * colegiado y un periodo, y ves la lista COMPLETA de lo que se va a sesionar
 * (o lo que se sesionó, con su resultado), agrupada por día: tipo de asunto y
 * número, NEUN, ponente, secretario y autoridad. Se busca dentro, los asuntos
 * que ya llevas salen marcados y cualquiera se guarda como expediente en un
 * toque (con su órgano y tipo de asunto), para que después la app lo vigile.
 *
 * Es distinta de la tarjeta de Inicio (sesiones-pjf.js), que revisa solo tus
 * asuntos y es de Premium. Esta es la consulta abierta:
 *   - los tres colegiados del Vigésimo Séptimo Circuito, con residencia en
 *     Cancún, gratis y sin tope;
 *   - los de otros circuitos, con Premium.
 * La regla la aplica el proxy (sección CUOTAS, SESIONES_LISTAS_LIBRES): aquí
 * solo se enseña lo mismo para no hacer esperar a nadie en vano.
 *
 * Las listas son las del buscador oficial del PJF (SISE), que el navegador no
 * puede pedir directamente: las consulta el proxy (/api/sesiones?lista=…) y las
 * recuerda 6 horas para todos. No se manda nada del usuario: solo el tribunal
 * y el periodo.
 *
 * Dos partes: el motor (puro, se prueba en Node) y lo del navegador.
 */
(function (global) {
    'use strict';

    // ==================== CONFIGURACIÓN ====================

    const CONFIG = {
        // Los colegiados de Cancún (Primero, Segundo y Tercero del Vigésimo
        // Séptimo Circuito): gratis. El proxy tiene la misma lista y es el que manda.
        libres: ['462', '944', '1319'],
        // Tribunales Colegiados de Circuito en el catálogo del PJF (los de
        // Apelación son otro tipo).
        tipoOrganismoId: 4,
        ruta: '/api/sesiones',
        periodos: [
            { clave: 'esta', semanas: 1, texto: 'Esta semana' },
            { clave: 'dos', semanas: 2, texto: 'Esta y la próxima semana' },
            { clave: 'cuatro', semanas: 4, texto: 'Las próximas 4 semanas' }
        ],
        periodoPorDefecto: 'dos',
        filtros: [
            { clave: 'sesion', texto: 'Por día de sesión' },
            { clave: 'lista', texto: 'Por día en que se publicó la lista' }
        ],
        tipoCuota: 'sesiones',
        cabeceraPase: 'X-TSJ-Cuota',
        horasEnMemoria: 6,
        // El proxy se rinde a los 40 segundos si SISE no contesta (y avisa);
        // esto es solo por si se cuelga la conexión.
        esperaMs: 60000
    };

    // ==================== MOTOR ====================

    const dos = (n) => String(n).padStart(2, '0');

    function isoLocal(fecha) {
        return fecha.getFullYear() + '-' + dos(fecha.getMonth() + 1) + '-' + dos(fecha.getDate());
    }

    function sumarDias(iso, n) {
        const d = new Date(iso + 'T00:00:00Z');
        d.setUTCDate(d.getUTCDate() + n);
        return d.toISOString().slice(0, 10);
    }

    /**
     * Del lunes de esta semana al viernes de la semana número `semanas`, como
     * la tarjeta de Inicio y el proxy. En domingo, "esta semana" es la que
     * empieza mañana (las semanas del calendario de SISE van de domingo a sábado).
     */
    function rangoDeSemanas(hoy, semanas) {
        const iso = typeof hoy === 'string' ? hoy : isoLocal(hoy);
        const n = Math.min(4, Math.max(1, parseInt(semanas, 10) || 2));
        const lunes = sumarDias(iso, 1 - new Date(iso + 'T00:00:00Z').getUTCDay());
        return { desde: lunes, hasta: sumarDias(lunes, 7 * (n - 1) + 4) };
    }

    function periodo(clave) {
        return CONFIG.periodos.find(p => p.clave === clave) || CONFIG.periodos.find(p => p.clave === CONFIG.periodoPorDefecto);
    }

    function sinAcentos(texto) {
        return String(texto || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
    }

    /** "AD 0677/2023-II" → "677/2023". Sin número y año, null. */
    function claveExpediente(texto) {
        const m = /(\d{1,7})\s*\/\s*(\d{4}|\d{2})(?!\d)/.exec(String(texto || ''));
        if (!m) return null;
        return parseInt(m[1], 10) + '/' + (m[2].length === 2 ? '20' + m[2] : m[2]);
    }

    function tipoNormal(texto) {
        return sinAcentos(texto).replace(/[^a-z0-9]+/g, ' ').trim();
    }

    function esLibre(organismoId) {
        return CONFIG.libres.includes(String(organismoId));
    }

    /**
     * Los tribunales colegiados del catálogo, para elegir: primero los de
     * Cancún (gratis), en el orden de CONFIG.libres; luego los demás,
     * agrupados por circuito.
     * organos: [{ id, nombre, circuito, circuito_id, tipoOrganismoId }]
     */
    function colegiados(organos) {
        const tcc = (organos || []).filter(o => o && Number(o.tipoOrganismoId) === CONFIG.tipoOrganismoId);
        const cancun = CONFIG.libres.map(id => tcc.find(o => String(o.id) === id)).filter(Boolean);
        const porCircuito = new Map();
        for (const o of tcc) {
            if (esLibre(o.id)) continue;
            const nombre = String(o.circuito || 'Sin circuito').trim();
            if (!porCircuito.has(nombre)) porCircuito.set(nombre, { circuito: nombre, orden: Number(o.circuito_id != null ? o.circuito_id : o.circuitoId) || 999, organos: [] });
            porCircuito.get(nombre).organos.push(o);
        }
        const otros = [...porCircuito.values()]
            .sort((a, b) => a.orden - b.orden || a.circuito.localeCompare(b.circuito, 'es'))
            .map(g => ({ circuito: g.circuito, organos: g.organos.sort((a, b) => String(a.nombre).localeCompare(String(b.nombre), 'es')) }));
        return { cancun, otros };
    }

    /** La consulta al proxy de la lista completa de un tribunal. */
    function urlLista(base, organismoId, rango, filtro, refrescar) {
        const q = new URLSearchParams();
        q.set('lista', String(organismoId));
        q.set('desde', rango.desde);
        q.set('hasta', rango.hasta);
        q.set('filtro', filtro === 'lista' ? 'lista' : 'sesion');
        if (refrescar) q.set('refresh', '1');
        return String(base || '').replace(/\/+$/, '') + CONFIG.ruta + '?' + q.toString();
    }

    function claveMemoria(organismoId, rango, filtro) {
        return [organismoId, rango.desde, rango.hasta, filtro].join('|');
    }

    function textoDeFila(s) {
        return sinAcentos([s.tipoAsunto, s.expediente, s.neun, s.ponente, s.secretario, s.autoridad, s.resultado, s.sentencia].join(' '));
    }

    /**
     * Las filas que coinciden con lo que se escribe en el buscador: un número
     * de expediente ("677/2023", "0677/23") compara número y año; lo demás,
     * palabra por palabra (tipo de asunto, ponente, secretario, autoridad…).
     */
    function filtrar(sesiones, texto) {
        const t = String(texto || '').trim();
        if (!t) return sesiones.slice();
        const numero = claveExpediente(t);
        const palabras = sinAcentos(t.replace(/(\d{1,7})\s*\/\s*(\d{4}|\d{2})/, ' ')).split(' ').filter(Boolean);
        return sesiones.filter(s => {
            if (numero && claveExpediente(s.expediente) !== numero) return false;
            const texto = textoDeFila(s);
            return palabras.every(p => texto.includes(p));
        });
    }

    /** Agrupadas por día, y en cada día por tipo de asunto y número. */
    function agruparPorDia(sesiones) {
        const dias = new Map();
        for (const s of sesiones) {
            const fecha = s.fechaSesion || '';
            if (!dias.has(fecha)) dias.set(fecha, { fecha, tipos: [], asuntos: [] });
            const d = dias.get(fecha);
            if (s.tipoSesion && !d.tipos.includes(s.tipoSesion)) d.tipos.push(s.tipoSesion);
            d.asuntos.push(s);
        }
        const num = (s) => {
            const c = claveExpediente(s.expediente);
            if (!c) return [9999, 999999];
            const [n, a] = c.split('/').map(Number);
            return [a, n];
        };
        return [...dias.values()]
            .sort((a, b) => a.fecha.localeCompare(b.fecha))
            .map(d => ({
                ...d,
                asuntos: d.asuntos.sort((x, y) => String(x.tipoAsunto).localeCompare(String(y.tipoAsunto), 'es') ||
                    num(x)[0] - num(y)[0] || num(x)[1] - num(y)[1])
            }));
    }

    /**
     * El id del expediente propio que corresponde a una fila, o null. El NEUN
     * manda; si no, número/año y tipo de asunto en el mismo tribunal. Un
     * expediente sin tipo de asunto coincide solo por el número.
     * tiposPorId: Map(id → nombre del tipo de asunto), del catálogo.
     */
    function propioDe(s, expedientes, organismoId, tiposPorId) {
        const mismos = (expedientes || []).filter(e => e && e.institucion === 'PJF' && String(e.pjfOrgId) === String(organismoId));
        if (s.neun) {
            const porNeun = mismos.find(e => e.neun && String(e.neun) === String(s.neun));
            if (porNeun) return porNeun.id;
        }
        const clave = claveExpediente(s.expediente);
        if (!clave) return null;
        const tipo = tipoNormal(s.tipoAsunto);
        for (const e of mismos) {
            if (claveExpediente(e.numero) !== clave) continue;
            const suyo = e.pjfTipoAsunto == null || e.pjfTipoAsunto === '' ? ''
                : tipoNormal((tiposPorId && tiposPorId.get(String(e.pjfTipoAsunto))) || e.pjfTipoAsunto);
            if (!suyo || /^\d+$/.test(suyo) || tipo === suyo || tipo.startsWith(suyo + ' ') || suyo.startsWith(tipo + ' ')) return e.id;
        }
        return null;
    }

    function marcarPropios(sesiones, expedientes, organismoId, tiposPorId) {
        return sesiones.map(s => Object.assign({}, s, { propioId: propioDe(s, expedientes, organismoId, tiposPorId) }));
    }

    const DIAS = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];
    const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];

    function fechaLarga(iso, hoy) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(String(iso || ''))) return String(iso || 'Sin fecha');
        const d = new Date(iso + 'T00:00:00Z');
        const texto = DIAS[d.getUTCDay()] + ' ' + d.getUTCDate() + ' de ' + MESES[d.getUTCMonth()];
        if (hoy && iso === hoy) return 'Hoy, ' + texto;
        if (hoy && iso === sumarDias(hoy, 1)) return 'Mañana, ' + texto;
        return texto.charAt(0).toUpperCase() + texto.slice(1);
    }

    function periodoTexto(rango) {
        const a = new Date(rango.desde + 'T00:00:00Z');
        const b = new Date(rango.hasta + 'T00:00:00Z');
        const mismoMes = a.getUTCMonth() === b.getUTCMonth() && a.getUTCFullYear() === b.getUTCFullYear();
        return 'del ' + a.getUTCDate() + (mismoMes ? '' : ' de ' + MESES[a.getUTCMonth()]) +
            ' al ' + b.getUTCDate() + ' de ' + MESES[b.getUTCMonth()];
    }

    const Motor = {
        CONFIG, isoLocal, sumarDias, rangoDeSemanas, periodo, claveExpediente, tipoNormal, esLibre, colegiados,
        urlLista, claveMemoria, filtrar, agruparPorDia, propioDe, marcarPropios, fechaLarga, periodoTexto
    };

    if (typeof module !== 'undefined' && module.exports) { module.exports = Motor; return; }

    // ==================== NAVEGADOR ====================

    const CLAVE_MEMORIA = 'listas_sesion_memoria_v1';
    const CLAVE_ELECCION = 'listas_sesion_eleccion';

    const $ = (id) => document.getElementById(id);
    const esc = (t) => String(t == null ? '' : t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' }[c]));

    let armado = false;
    let turno = 0;
    let actual = null;          // { organismoId, organo, rango, filtro, sesiones, completo, errores, generado }
    let permiso = null;         // { pase, hasta }

    function esPremium() {
        return typeof estadoPremium !== 'undefined' && !!(estadoPremium && estadoPremium.activo);
    }

    function proxy() {
        return typeof getProxyUrl === 'function' ? getProxyUrl() : '';
    }

    function hoy() { return isoLocal(new Date()); }

    function leerEleccion() {
        try {
            const e = JSON.parse(localStorage.getItem(CLAVE_ELECCION) || '{}');
            return { organismoId: String(e.organismoId || CONFIG.libres[0]), periodo: periodo(e.periodo).clave, filtro: e.filtro === 'lista' ? 'lista' : 'sesion' };
        } catch (e) {
            return { organismoId: CONFIG.libres[0], periodo: CONFIG.periodoPorDefecto, filtro: 'sesion' };
        }
    }

    function guardarEleccion(e) {
        try { localStorage.setItem(CLAVE_ELECCION, JSON.stringify(e)); } catch (err) { /* solo esta vez */ }
    }

    function leerMemoria(clave) {
        try {
            const todo = JSON.parse(localStorage.getItem(CLAVE_MEMORIA) || '{}');
            const r = todo[clave];
            return r && Date.now() - r.consultado < CONFIG.horasEnMemoria * 3600 * 1000 ? r : null;
        } catch (e) { return null; }
    }

    function guardarMemoria(clave, datos) {
        try {
            const todo = JSON.parse(localStorage.getItem(CLAVE_MEMORIA) || '{}');
            todo[clave] = Object.assign({}, datos, { consultado: Date.now() });
            const vigentes = Object.entries(todo)
                .filter(([, r]) => r && Date.now() - r.consultado < CONFIG.horasEnMemoria * 3600 * 1000)
                .sort((a, b) => b[1].consultado - a[1].consultado).slice(0, 6);
            localStorage.setItem(CLAVE_MEMORIA, JSON.stringify(Object.fromEntries(vigentes)));
        } catch (e) { /* sin almacén no se recuerda, y ya */ }
    }

    async function catalogo() {
        try { if (typeof asegurarCatalogosPJF === 'function') await asegurarCatalogosPJF(); } catch (e) { /* sin catálogo */ }
        const organos = typeof pjfOrganismos !== 'undefined' ? pjfOrganismos : [];
        const tipos = new Map();
        const delTipo = typeof pjfTiposOrgano !== 'undefined' ? pjfTiposOrgano[CONFIG.tipoOrganismoId] : null;
        ((delTipo && delTipo.tiposAsuntoArr) || []).forEach(t => tipos.set(String(t.id), t.nombre));
        return { organos, tipos };
    }

    function opcionesHTML(lista, elegido) {
        const op = (o) => `<option value="${esc(o.id)}"${String(o.id) === elegido ? ' selected' : ''}>${esc(o.nombre)}</option>`;
        return `<optgroup label="Cancún · gratis">${lista.cancun.map(op).join('')}</optgroup>` +
            lista.otros.map(g => `<optgroup label="${esc(g.circuito)} · Premium">${g.organos.map(op).join('')}</optgroup>`).join('');
    }

    async function armar() {
        const cont = $('listas-sesion');
        if (!cont || armado) return;
        armado = true;
        const { organos } = await catalogo();
        const lista = colegiados(organos);
        const e = leerEleccion();
        if (!lista.cancun.concat(...lista.otros.map(g => g.organos)).some(o => String(o.id) === e.organismoId)) e.organismoId = CONFIG.libres[0];
        cont.innerHTML =
            '<div class="lses-controles">' +
                '<label class="lses-campo lses-tribunal">Tribunal colegiado' +
                    `<select id="lses-tribunal">${opcionesHTML(lista, e.organismoId)}</select></label>` +
                '<label class="lses-campo">Periodo' +
                    `<select id="lses-periodo">${CONFIG.periodos.map(p => `<option value="${p.clave}"${p.clave === e.periodo ? ' selected' : ''}>${esc(p.texto)}</option>`).join('')}</select></label>` +
                '<label class="lses-campo">Buscar por' +
                    `<select id="lses-filtro">${CONFIG.filtros.map(f => `<option value="${f.clave}"${f.clave === e.filtro ? ' selected' : ''}>${esc(f.texto)}</option>`).join('')}</select></label>` +
                '<button type="button" class="btn btn-primary" id="lses-consultar">📋 Consultar la lista</button>' +
            '</div>' +
            '<p class="lses-nota" id="lses-nota"></p>' +
            '<div id="lses-resultado" class="lses-resultado" aria-live="polite"></div>';
        const cambio = () => {
            guardarEleccion({ organismoId: $('lses-tribunal').value, periodo: $('lses-periodo').value, filtro: $('lses-filtro').value });
            pintarNota();
            consultar({ automatico: true });
        };
        ['lses-tribunal', 'lses-periodo', 'lses-filtro'].forEach(id => $(id).addEventListener('change', cambio));
        $('lses-consultar').addEventListener('click', () => consultar({ refrescar: !!actual }));
        $('lses-resultado').addEventListener('click', alHacerClic);
        $('lses-resultado').addEventListener('input', (ev) => { if (ev.target.id === 'lses-buscar') pintarLista(); });
        pintarNota();
    }

    function eleccion() {
        return { organismoId: $('lses-tribunal').value, periodo: $('lses-periodo').value, filtro: $('lses-filtro').value };
    }

    function pintarNota() {
        const id = $('lses-tribunal').value;
        $('lses-nota').innerHTML = esLibre(id)
            ? 'Los tres colegiados de Cancún se consultan <strong>gratis y sin límite</strong>. La lista es la que publica el Poder Judicial de la Federación (SISE).'
            : (esPremium()
                ? 'Colegiado de otro circuito: incluido en tu Premium.'
                : 'Los colegiados fuera de Cancún se consultan con <strong>Premium</strong>.');
    }

    function pintarPremium() {
        $('lses-resultado').innerHTML =
            '<div class="lses-premium"><p><strong>Las listas de los colegiados fuera de Cancún son de Premium.</strong> ' +
            'Las de los tres colegiados de Cancún son gratis y sin límite.</p>' +
            '<p><button type="button" class="btn btn-sm btn-success" data-lses-premium>⭐ Ver planes Premium</button></p></div>';
    }

    function pintarAviso(mensaje, conReintento) {
        $('lses-resultado').innerHTML = '<div class="lses-aviso"><p>' + esc(mensaje) + '</p>' +
            (conReintento ? '<p><button type="button" class="btn btn-sm btn-secondary" data-lses-reintentar>Intentar de nuevo</button></p>' : '') + '</div>';
    }

    async function pedirPase(libre) {
        if (libre) return { ok: true, pase: null };
        if (!esPremium()) return { ok: false, pase: null };
        if (permiso && Date.now() < permiso.hasta) return { ok: true, pase: permiso.pase };
        if (typeof CUOTAS_IMPI === 'undefined' || typeof CUOTAS_IMPI.autorizar !== 'function') return { ok: true, pase: null };
        if (!await CUOTAS_IMPI.autorizar(CONFIG.tipoCuota, { silencioso: true })) return { ok: false, pase: null };
        const vence = typeof CUOTAS_IMPI.vencePase === 'function' ? CUOTAS_IMPI.vencePase() : null;
        permiso = { pase: CUOTAS_IMPI.pase(), hasta: Math.min(vence ? vence - 20000 : Infinity, Date.now() + 9 * 60000) };
        return { ok: true, pase: permiso.pase };
    }

    /**
     * Consulta la lista elegida. opciones.automatico: la pidió un cambio de
     * tribunal o periodo (sin Premium, uno de pago no se intenta solo).
     * opciones.refrescar: no usar lo recordado. opciones.buscar: texto que se
     * pone en el buscador al terminar (lo usa el asistente).
     */
    async function consultar(opciones = {}) {
        const e = eleccion();
        guardarEleccion(e);
        const libre = esLibre(e.organismoId);
        const rango = rangoDeSemanas(hoy(), periodo(e.periodo).semanas);
        const clave = claveMemoria(e.organismoId, rango, e.filtro);
        const miTurno = ++turno;
        const organo = typeof organismoPJFPorId === 'function' ? organismoPJFPorId(e.organismoId) : null;
        const nombre = organo ? organo.nombre : 'el tribunal ' + e.organismoId;

        if (!opciones.refrescar) {
            const recordado = leerMemoria(clave);
            if (recordado) { actual = Object.assign({}, recordado, { organismoId: e.organismoId, nombre, rango, filtro: e.filtro }); await pintar(opciones.buscar); return actual; }
        }
        if (!libre && !esPremium()) { actual = null; pintarPremium(); return null; }

        $('lses-resultado').innerHTML = '<div class="lses-cargando"><span class="loading-spinner"></span> Consultando la lista de ' + esc(nombre) + ' ' + esc(periodoTexto(rango)) +
            '… La primera consulta de un tribunal puede tardar unos segundos.</div>';
        $('lses-consultar').disabled = true;
        try {
            const pase = await pedirPase(libre);
            if (!pase.ok) { pintarPremium(); return null; }
            const control = new AbortController();
            const reloj = setTimeout(() => control.abort(), CONFIG.esperaMs);
            let resp, datos = null;
            try {
                const cabeceras = { 'Accept': 'application/json' };
                if (pase.pase) cabeceras[CONFIG.cabeceraPase] = pase.pase;
                resp = await fetch(urlLista(proxy(), e.organismoId, rango, e.filtro, opciones.refrescar), { headers: cabeceras, signal: control.signal });
                try { datos = await resp.json(); } catch (err) { /* no es JSON */ }
            } finally {
                clearTimeout(reloj);
            }
            if (miTurno !== turno) return null;
            if (resp.status === 402) { permiso = null; pintarPremium(); return null; }
            if (resp.status === 429) { pintarAviso('Demasiadas consultas seguidas. Espera unos minutos y vuelve a intentarlo.', true); return null; }
            if (!resp.ok || !datos || datos.modo !== 'lista') {
                pintarAviso((datos && datos.error) || 'No pude traer la lista en este momento. Vuelve a intentarlo en unos minutos.', true);
                return null;
            }
            const errores = Array.isArray(datos.errores) ? datos.errores : [];
            const resultado = {
                sesiones: datos.sesiones || [], completo: !!datos.completo, errores: errores.length,
                // SISE no contestó (el proxy se rindió): no es que no haya asuntos.
                sinRespuesta: errores.some(x => x && x.sinRespuesta),
                generado: datos.generado
            };
            if (resultado.completo) guardarMemoria(clave, resultado);
            actual = Object.assign({}, resultado, { organismoId: e.organismoId, nombre, rango, filtro: e.filtro });
            try { if (typeof medir === 'function') medir('lista_sesion', { origen: libre ? 'cancun' : 'otros' }); } catch (err) { /* medir no rompe nada */ }
            await pintar(opciones.buscar);
            return actual;
        } catch (err) {
            if (miTurno !== turno) return null;
            pintarAviso(err && err.name === 'AbortError'
                ? 'El sistema del Poder Judicial de la Federación (SISE) tardó demasiado en responder. Suele ser pasajero: vuelve a intentarlo en unos minutos.'
                : 'No pude conectarme para traer la lista. Revisa tu conexión y vuelve a intentarlo.', true);
            return null;
        } finally {
            if (miTurno === turno && $('lses-consultar')) $('lses-consultar').disabled = false;
        }
    }

    let expedientesPropios = [];
    let tiposPorId = new Map();

    async function pintar(buscar) {
        try { expedientesPropios = typeof obtenerExpedientes === 'function' ? await obtenerExpedientes() : []; } catch (e) { expedientesPropios = []; }
        tiposPorId = (await catalogo()).tipos;
        const total = actual.sesiones.length;
        // Sin nada leído, «Sin asuntos listados» sería falso: lo que pasó es
        // que el PJF no contestó.
        if (!actual.completo && !total) {
            pintarAviso(actual.sinRespuesta
                ? 'El sistema del Poder Judicial de la Federación (SISE) no respondió a tiempo y no pude leer la lista de ' + actual.nombre + '. Suele ser pasajero: vuelve a intentarlo en unos minutos.'
                : 'No pude leer la lista de ' + actual.nombre + ': el sistema del Poder Judicial de la Federación (SISE) falló. Vuelve a intentarlo en unos minutos.', true);
            return;
        }
        $('lses-resultado').innerHTML =
            '<div class="lses-resumen"><strong>' + (total ? total + (total === 1 ? ' asunto listado' : ' asuntos listados') : 'Sin asuntos listados') + '</strong> ' +
                esc(periodoTexto(actual.rango)) + ' · ' + esc(actual.nombre) +
                (actual.filtro === 'lista' ? ' · por día de publicación' : '') + '</div>' +
            (!actual.completo ? '<p class="lses-aviso">' + (actual.sinRespuesta
                ? 'El sistema del PJF (SISE) dejó de responder y no se pudieron leer todas las listas del periodo.'
                : 'No se pudieron leer todas las listas del periodo (' + actual.errores + ').') +
                ' Lo que ves puede estar incompleto. <button type="button" class="btn btn-sm btn-secondary" data-lses-reintentar>Intentar de nuevo</button></p>' : '') +
            (total ? '<input type="search" id="lses-buscar" class="lses-buscar" placeholder="Buscar en la lista: número, tipo de asunto, ponente, autoridad…" aria-label="Buscar en la lista de sesión">' : '') +
            '<div id="lses-lista"></div>';
        if (buscar && $('lses-buscar')) $('lses-buscar').value = buscar;
        pintarLista();
    }

    function filaHTML(s, h) {
        const resultado = [s.resultado, s.sentencia].filter(Boolean).join(' · ');
        const detalle = [s.ponente ? 'Ponente: ' + s.ponente : '', s.secretario ? 'Secretario: ' + s.secretario : ''].filter(Boolean).join(' · ');
        return '<li class="lses-fila' + (s.propioId != null ? ' propio' : '') + (s.fechaSesion < h ? ' pasada' : '') + '">' +
            '<div class="lses-texto"><strong>' + esc((s.tipoAsunto ? s.tipoAsunto + ' ' : '') + s.expediente) + '</strong>' +
                (s.propioId != null ? ' <span class="lses-tuyo">Tuyo</span>' : '') +
                (detalle ? '<small>' + esc(detalle) + '</small>' : '') +
                (s.autoridad ? '<small>Autoridad: ' + esc(s.autoridad) + '</small>' : '') +
                (s.neun ? '<small>NEUN ' + esc(s.neun) + '</small>' : '') +
                (resultado ? '<small class="lses-resultado-sesion">Resultado: ' + esc(resultado) + '</small>' : '') +
            '</div>' +
            '<div class="lses-acciones">' +
                (s.propioId != null
                    ? '<button type="button" class="btn btn-sm btn-secondary" data-lses-abrir="' + esc(s.propioId) + '">Abrir</button>'
                    : '<button type="button" class="btn btn-sm btn-primary" data-lses-guardar="' + esc(s._i) + '" title="Guardar en tus expedientes PJF, con su órgano y tipo de asunto">+ Guardar</button>') +
            '</div></li>';
    }

    function pintarLista() {
        const cont = $('lses-lista');
        if (!cont || !actual) return;
        const marcadas = marcarPropios(actual.sesiones, expedientesPropios, actual.organismoId, tiposPorId).map((s, i) => Object.assign(s, { _i: i }));
        actual._marcadas = marcadas;
        const visibles = filtrar(marcadas, $('lses-buscar') ? $('lses-buscar').value : '');
        if (!marcadas.length) {
            cont.innerHTML = '<p class="lses-nota">El tribunal no tiene asuntos listados en este periodo, o todavía no publica la lista.</p>';
            return;
        }
        if (!visibles.length) { cont.innerHTML = '<p class="lses-nota">Nada en la lista coincide con la búsqueda.</p>'; return; }
        const h = hoy();
        const propios = visibles.filter(s => s.propioId != null).length;
        cont.innerHTML = (propios ? '<p class="lses-tuyos">' + propios + (propios === 1 ? ' asunto tuyo está' : ' asuntos tuyos están') + ' en esta lista.</p>' : '') +
            agruparPorDia(visibles).map(d =>
                '<section class="lses-dia"><h4>' + esc(fechaLarga(d.fecha, h)) +
                    (d.tipos.length ? ' · Sesión ' + esc(d.tipos.join(' y ').toLowerCase()) : '') +
                    ' <span class="lses-cuenta">' + d.asuntos.length + '</span></h4>' +
                    '<ul class="lses-filas">' + d.asuntos.map(s => filaHTML(s, h)).join('') + '</ul></section>').join('');
    }

    async function guardar(indice) {
        const s = actual && actual._marcadas && actual._marcadas[indice];
        if (!s) return;
        if (typeof verificarLimiteExpedientes === 'function' && !(await verificarLimiteExpedientes())) return;
        const organo = typeof organismoPJFPorId === 'function' ? organismoPJFPorId(actual.organismoId) : null;
        const tipos = organo && typeof tiposAsuntoDeOrgano === 'function' ? tiposAsuntoDeOrgano(organo) : [];
        const tipo = tipos.find(t => tipoNormal(t.nombre) === tipoNormal(s.tipoAsunto)) ||
            (organo && typeof buscarTipoAsuntoPJF === 'function' ? buscarTipoAsuntoPJF(organo, s.tipoAsunto) : null);
        const exp = {
            institucion: 'PJF',
            numero: s.expediente,
            juzgado: organo ? organo.nombre : actual.nombre,
            pjfOrgId: String(actual.organismoId)
        };
        if (tipo) exp.pjfTipoAsunto = String(tipo.id);
        if (s.neun) exp.neun = String(s.neun);
        try {
            await crearExpedienteCore(exp);
            if (typeof mostrarToast === 'function') mostrarToast(`Guardado: ${s.tipoAsunto ? s.tipoAsunto + ' ' : ''}${s.expediente}`, 'success');
            if (typeof cargarExpedientesPJF === 'function') cargarExpedientesPJF();
            if (typeof SESIONES_PJF !== 'undefined' && typeof SESIONES_PJF.revisar === 'function') SESIONES_PJF.revisar();
            try { expedientesPropios = await obtenerExpedientes(); } catch (e) { /* se queda como estaba */ }
            pintarLista();
        } catch (e) {
            if (typeof mostrarToast === 'function') mostrarToast('No se pudo guardar: ' + e.message, 'error');
        }
    }

    function alHacerClic(ev) {
        const guardarBtn = ev.target.closest('[data-lses-guardar]');
        if (guardarBtn) { guardar(parseInt(guardarBtn.getAttribute('data-lses-guardar'), 10)); return; }
        const abrir = ev.target.closest('[data-lses-abrir]');
        if (abrir && typeof verDetalleExpediente === 'function') { verDetalleExpediente(parseInt(abrir.getAttribute('data-lses-abrir'), 10)); return; }
        if (ev.target.closest('[data-lses-reintentar]')) { consultar({ refrescar: true }); return; }
        if (ev.target.closest('[data-lses-premium]')) {
            if (typeof navegarA === 'function') navegarA('config');
            setTimeout(() => { const s = $('premium-section'); if (s) s.scrollIntoView({ behavior: 'smooth' }); }, 300);
        }
    }

    /** Al abrir la pestaña: la arma y, si lo elegido es libre, la consulta. */
    async function mostrar() {
        await armar();
        if (!$('lses-tribunal')) return;
        pintarNota();
        if (!actual && esLibre($('lses-tribunal').value)) consultar({ automatico: true });
    }

    /**
     * Desde fuera (el asistente): abre la pestaña con ese tribunal y periodo,
     * consulta y, si se da, deja escrito el número en el buscador.
     * datos: { organismoId, periodo: 'esta'|'dos'|'cuatro', filtro, buscar }
     */
    async function abrirCon(datos = {}) {
        if (typeof navegarA === 'function') navegarA('pjf');
        if (typeof cambiarTabPJF === 'function') cambiarTabPJF('sesiones');
        await armar();
        if (!$('lses-tribunal')) return null;
        if (datos.organismoId && [...$('lses-tribunal').options].some(o => o.value === String(datos.organismoId))) $('lses-tribunal').value = String(datos.organismoId);
        if (datos.periodo && CONFIG.periodos.some(p => p.clave === datos.periodo)) $('lses-periodo').value = datos.periodo;
        if (datos.filtro === 'lista' || datos.filtro === 'sesion') $('lses-filtro').value = datos.filtro;
        pintarNota();
        return consultar({ buscar: datos.buscar || '' });
    }

    global.LISTAS_SESION = Object.assign({}, Motor, { mostrar, abrirCon, consultar });
})(typeof window !== 'undefined' ? window : globalThis);
