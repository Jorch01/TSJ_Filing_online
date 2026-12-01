/**
 * Préstamo de expedientes del archivo de los juzgados mercantiles de Cancún.
 *
 * El TSJ recibe la solicitud en un formulario público de su portal de gestión
 * judicial: https://gestionjudicial.tsjqroo.gob.mx/Prestamo/Solicitar
 * (la dirección que se comparte suele llevar detrás «?crear=MvcCore.Helpers…»:
 * es un residuo de su sistema tras enviar un formulario y no cambia nada).
 *
 * Ese formulario no acepta datos por la dirección y se envía con un token de
 * seguridad, así que desde aquí no se puede rellenar ni enviar —y no se debe:
 * enviarlo crea la solicitud real en el juzgado—. Lo que sí hace la app: abre
 * el formulario en otra pestaña y, al lado, enseña los datos tal como los pide
 * (el número y el año por separado, el órgano, el tipo de documento, la
 * competencia y los datos del solicitante), cada uno con su botón de copiar.
 * Los datos del solicitante se recuerdan en este dispositivo para la próxima.
 *
 * Global: window.PRESTAMO_EXPEDIENTE = { ...Motor, abrir, abrirDeExpediente }
 */
(function (global) {
    'use strict';

    const URL_PRESTAMO = 'https://gestionjudicial.tsjqroo.gob.mx/Prestamo/Solicitar';

    // Los juzgados para los que el TSJ ofrece el préstamo en línea.
    const JUZGADOS_PRESTAMO = [
        'JUZGADO PRIMERO MERCANTIL CANCUN',
        'JUZGADO SEGUNDO MERCANTIL CANCUN',
        'JUZGADO TERCERO MERCANTIL CANCUN',
        'JUZGADO ORAL MERCANTIL CANCUN'
    ];

    // Las opciones del formulario del TSJ, con sus nombres de allá.
    const TIPOS_DOCUMENTO = ['DEMANDA', 'AMPARO', 'EXHORTO', 'DESPACHO', 'EXPEDIENTILLO', 'CARTA ROGATORIA'];
    const TIPOS_IDENTIFICACION = ['INE', 'PASAPORTE', 'CÉDULA', 'ID RESIDENCIA'];

    const CLAVE_SOLICITANTE = 'prestamo_solicitante';   // configuración local

    function sinAcentos(s) {
        return String(s == null ? '' : s).normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().replace(/\s+/g, ' ').trim();
    }

    /**
     * El juzgado del préstamo (nombre del catálogo) de un expediente o de un
     * nombre de juzgado; null si no es uno de los mercantiles de Cancún. Acepta
     * también el nombre largo de un acuerdo ("Juzgado Primero Mercantil de
     * Primera Instancia del Distrito Judicial de Cancún").
     */
    function juzgadoDePrestamo(expOJuzgado) {
        if (!expOJuzgado) return null;
        if (typeof expOJuzgado === 'object') {
            if ((expOJuzgado.institucion || 'TSJ') !== 'TSJ') return null;
            expOJuzgado = expOJuzgado.juzgado;
        }
        const tal = sinAcentos(expOJuzgado);
        if (!tal) return null;
        const exacto = JUZGADOS_PRESTAMO.find(j => j === tal);
        if (exacto) return exacto;
        let reconocido = null;
        try {
            if (typeof global.reconocerJuzgadoTSJ === 'function') reconocido = global.reconocerJuzgadoTSJ(String(expOJuzgado));
        } catch (e) { reconocido = null; }
        return reconocido && JUZGADOS_PRESTAMO.includes(reconocido) ? reconocido : null;
    }

    /**
     * El número y el año por separado, como los pide el formulario (número de
     * 1 a 9999, año de 1900 a 2099): "123/2025" → { numero: "123", anio: "2025" }.
     * "0123/2025" quita los ceros; "123/25" es 2025. Lo que no encaja deja el
     * campo vacío para escribirlo a mano.
     */
    function numeroYAnio(texto) {
        const t = String(texto == null ? '' : texto).trim();
        const m = /(\d{1,6})\s*(?:\/|-|diagonal|barra)\s*(\d{4}|\d{2})(?!\d)/i.exec(t);
        if (!m) {
            const solo = /^\s*0*(\d{1,4})\s*$/.exec(t);
            return { numero: solo ? solo[1] : '', anio: '' };
        }
        const n = String(parseInt(m[1], 10));
        let anio = m[2];
        if (anio.length === 2) {
            const yy = parseInt(anio, 10);
            const actual = new Date().getFullYear() % 100;
            anio = String(yy <= actual + 1 ? 2000 + yy : 1900 + yy);
        }
        const nValido = Number(n) >= 1 && Number(n) <= 9999;
        const aValido = Number(anio) >= 1900 && Number(anio) <= 2099;
        return { numero: nValido ? n : '', anio: aValido ? anio : '' };
    }

    /** El texto para pegar de una vez (en una nota, un correo, el WhatsApp del despacho). */
    function resumenParaCopiar(d) {
        return [
            'Solicitud de préstamo de expediente (TSJ Quintana Roo)',
            'Órgano judicial: ' + (d.juzgado || ''),
            'Tipo de documento: ' + (d.tipoDocumento || 'DEMANDA'),
            'Tipo de competencia: MERCANTIL',
            'Número de expediente: ' + (d.numero || '') + (d.anio ? ' / Año: ' + d.anio : ''),
            d.solicitante ? 'Solicitante: ' + d.solicitante : '',
            d.correo ? 'Correo: ' + d.correo : '',
            d.identificacion ? 'Identificación: ' + d.identificacion : '',
            'Formulario: ' + URL_PRESTAMO
        ].filter(Boolean).join('\n');
    }

    const Motor = { URL_PRESTAMO, JUZGADOS_PRESTAMO, TIPOS_DOCUMENTO, TIPOS_IDENTIFICACION, juzgadoDePrestamo, numeroYAnio, resumenParaCopiar };

    if (typeof module !== 'undefined' && module.exports) module.exports = Motor;
    global.PRESTAMO_EXPEDIENTE = Motor;
    if (typeof document === 'undefined') return;

    // ==================== VENTANA ====================

    const $ = (id) => document.getElementById(id);
    const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

    async function leerSolicitante() {
        try {
            const crudo = typeof obtenerConfig === 'function' ? await obtenerConfig(CLAVE_SOLICITANTE) : null;
            const d = crudo ? JSON.parse(crudo) : {};
            return { nombre: String(d.nombre || ''), correo: String(d.correo || ''), identificacion: String(d.identificacion || '') };
        } catch (e) {
            return { nombre: '', correo: '', identificacion: '' };
        }
    }

    async function guardarSolicitante(d) {
        try {
            if (typeof guardarConfig === 'function') await guardarConfig(CLAVE_SOLICITANTE, JSON.stringify(d));
        } catch (e) { /* sin base: no pasa nada, se escribe a mano */ }
    }

    async function copiar(texto, que) {
        let ok = false;
        try {
            await navigator.clipboard.writeText(texto);
            ok = true;
        } catch (e) {
            // Sin permiso para el portapapeles: el método antiguo.
            const area = document.createElement('textarea');
            area.value = texto;
            area.setAttribute('readonly', '');
            area.style.position = 'fixed';
            area.style.opacity = '0';
            document.body.appendChild(area);
            area.select();
            try { ok = document.execCommand('copy'); } catch (e2) { ok = false; }
            area.remove();
        }
        if (typeof mostrarToast === 'function') {
            mostrarToast(ok ? `${que} copiado` : 'No pude copiar; selecciónalo y cópialo a mano', ok ? 'success' : 'warning');
        }
        return ok;
    }

    function fila(id, etiqueta, control, nota) {
        return '<div class="prest-fila">' +
            `<label class="prest-etiqueta" for="${id}">${etiqueta}</label>` +
            '<div class="prest-control">' + control +
                `<button type="button" class="btn btn-sm btn-secondary prest-copiar" data-copiar="${id}" title="Copiar">📋</button>` +
            '</div>' +
            (nota ? `<p class="prest-nota">${nota}</p>` : '') +
        '</div>';
    }

    function opciones(lista, elegido) {
        return lista.map(v => `<option value="${esc(v)}"${v === elegido ? ' selected' : ''}>${esc(v)}</option>`).join('');
    }

    /**
     * Abre la ventana. datos: { numero, juzgado, etiqueta } — el número tal
     * cual ("123/2025"), el juzgado (se reconoce el nombre largo) y, si viene
     * de un expediente, cómo se llama en la app.
     */
    async function abrir(datos = {}) {
        const juzgado = juzgadoDePrestamo(datos.juzgado) || JUZGADOS_PRESTAMO[0];
        const { numero, anio } = numeroYAnio(datos.numero);
        const etiqueta = String(datos.etiqueta || datos.numero || '').trim();
        const solicitante = await leerSolicitante();

        $('modal-titulo').textContent = etiqueta ? `📂 Préstamo del expediente ${etiqueta}` : '📂 Préstamo de un expediente';
        $('modal-body').innerHTML =
            '<div class="prest">' +
                '<p class="prest-aviso">El préstamo de expedientes de los <strong>juzgados mercantiles de Cancún</strong> se pide en el portal del TSJ. ' +
                'Ese formulario no se puede llenar desde aquí: ábrelo, copia cada dato con 📋 y envíalo tú allá.</p>' +
                fila('prest-juzgado', 'Órgano judicial', `<select id="prest-juzgado">${opciones(JUZGADOS_PRESTAMO, juzgado)}</select>`) +
                fila('prest-tipo', 'Tipo de documento', `<select id="prest-tipo">${opciones(TIPOS_DOCUMENTO, 'DEMANDA')}</select>`,
                    'Un juicio es «Demanda»; elige otro si es un amparo, un exhorto o un despacho.') +
                fila('prest-competencia', 'Tipo de competencia', '<input id="prest-competencia" value="MERCANTIL" readonly>', 'Si el portal la pide.') +
                '<div class="prest-par">' +
                    fila('prest-numero', 'Número de expediente', `<input id="prest-numero" inputmode="numeric" value="${esc(numero)}" placeholder="123">`) +
                    fila('prest-anio', 'Año', `<input id="prest-anio" inputmode="numeric" value="${esc(anio)}" placeholder="2025">`) +
                '</div>' +
                '<h4 class="prest-titulo">Tus datos</h4>' +
                fila('prest-solicitante', 'Nombre del solicitante', `<input id="prest-solicitante" autocomplete="name" value="${esc(solicitante.nombre)}" placeholder="Como aparece en tu identificación">`) +
                fila('prest-correo', 'Correo electrónico', `<input id="prest-correo" type="email" autocomplete="email" value="${esc(solicitante.correo)}" placeholder="tu@correo.com">`) +
                fila('prest-identificacion', 'Tipo de identificación', `<select id="prest-identificacion"><option value=""></option>${opciones(TIPOS_IDENTIFICACION, solicitante.identificacion)}</select>`) +
                '<p class="prest-nota">Tus datos se guardan solo en este dispositivo, para no escribirlos la próxima vez.</p>' +
            '</div>';
        $('modal-footer').innerHTML =
            '<button class="btn btn-secondary" type="button" onclick="cerrarModal()">Cerrar</button>' +
            '<button class="btn btn-secondary" type="button" id="prest-copiar-todo">📋 Copiar todo</button>' +
            `<a class="btn btn-primary" id="prest-abrir" href="${esc(URL_PRESTAMO)}" target="_blank" rel="noopener">🌐 Abrir el formulario del TSJ</a>`;

        const valor = (id) => {
            const el = $(id);
            return el ? String(el.value || '').trim() : '';
        };
        const datosActuales = () => ({
            juzgado: valor('prest-juzgado'), tipoDocumento: valor('prest-tipo'),
            numero: valor('prest-numero'), anio: valor('prest-anio'),
            solicitante: valor('prest-solicitante'), correo: valor('prest-correo'), identificacion: valor('prest-identificacion')
        });
        const nombres = {
            'prest-juzgado': 'Órgano judicial', 'prest-tipo': 'Tipo de documento', 'prest-competencia': 'Tipo de competencia',
            'prest-numero': 'Número', 'prest-anio': 'Año', 'prest-solicitante': 'Nombre', 'prest-correo': 'Correo',
            'prest-identificacion': 'Tipo de identificación'
        };

        $('modal-body').querySelectorAll('.prest-copiar').forEach(b => {
            b.addEventListener('click', () => {
                const id = b.dataset.copiar;
                const v = valor(id);
                if (!v) { if (typeof mostrarToast === 'function') mostrarToast('Ese dato está vacío', 'warning'); return; }
                copiar(v, nombres[id] || 'Dato');
            });
        });
        $('prest-copiar-todo').addEventListener('click', () => copiar(resumenParaCopiar(datosActuales()), 'Todo'));

        // Los datos del solicitante se guardan al escribirlos.
        let espera = null;
        const recordar = () => {
            clearTimeout(espera);
            espera = setTimeout(() => {
                const d = datosActuales();
                guardarSolicitante({ nombre: d.solicitante, correo: d.correo, identificacion: d.identificacion });
            }, 400);
        };
        ['prest-solicitante', 'prest-correo'].forEach(id => $(id).addEventListener('input', recordar));
        $('prest-identificacion').addEventListener('change', recordar);

        if (typeof abrirModal === 'function') abrirModal(); else $('modal-overlay').classList.add('active');
    }

    /** Desde el botón de un expediente (también del archivo). */
    async function abrirDeExpediente(id, event) {
        if (event) { event.stopPropagation(); event.preventDefault(); }
        let exp = null;
        try {
            const todos = (await obtenerExpedientes()).concat(typeof obtenerExpedientesArchivados === 'function' ? await obtenerExpedientesArchivados() : []);
            exp = todos.find(e => e.id === id) || null;
        } catch (e) { /* sin base */ }
        if (!exp) {
            if (typeof mostrarToast === 'function') mostrarToast('El expediente ya no está disponible', 'warning');
            return;
        }
        await abrir({ numero: exp.numero || '', juzgado: exp.juzgado, etiqueta: exp.numero || exp.nombre });
    }

    global.PRESTAMO_EXPEDIENTE = { ...Motor, abrir, abrirDeExpediente };
})(typeof window !== 'undefined' ? window : globalThis);
