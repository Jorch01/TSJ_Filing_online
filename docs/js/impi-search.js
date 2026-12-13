// ==================== BÚSQUEDA IMPI (Marcanet 2.0 + SIGA) ====================
// Búsqueda de marcas en Marcanet 2.0 (marcanet2.impi.gob.mx), que desde el
// 31-dic-2026 sustituye a MARCia y al Marcanet anterior, y de gacetas en SIGA.
// Usa un proxy CORS (Cloudflare Worker): las rutas /marcanet2/* y /siga/*.
// Las pestañas conservan sus ids internos («marcia» para la búsqueda de
// marcas, «marcanet» para la fonética y los expedientes) porque las búsquedas
// guardadas y la cartera los usan.
//
// SETUP (solo developer):
// 1. Despliega docs/proxy/impi-proxy-worker.js en Cloudflare Workers (gratis)
// 2. Actualiza IMPI_PROXY_URL abajo con la URL de tu worker
// 3. Listo - todos los usuarios tendrán acceso a la búsqueda IMPI

// ==================== CONFIGURACIÓN ====================

// URL del proxy CORS desplegado en Cloudflare Workers.
// El developer debe actualizar esta URL después de desplegar el worker.
// Dejar vacío '' desactiva la funcionalidad IMPI.
var IMPI_PROXY_URL = 'https://throbbing-scene-1c2b.enlilh.workers.dev/';

// ==================== ESTADO GLOBAL ====================

var marciaState = {
    searchId: null,
    // La última búsqueda, como se guarda: { _type: 'mcn2', consulta } (o
    // { _type: 'mcn2-logo' } por logotipo, que no se guarda).
    lastPayload: null,
    // Para pedir las otras páginas sin gastar otra búsqueda (lo firma el proxy).
    continuar: null,
    lastError: null,
    results: [],
    totalResults: 0,
    pageNumber: 0,
    pageSize: 50,
    aggregates: null,
    filters: { status: [], niceClass: [], viennaCode: [] },
    searchMode: 'rapida',
    searching: false,
    // Marca abierta en el detalle, para el botón de vigilancia.
    detalleActual: null,
    // El logotipo elegido en el formulario: { blob, url, nombre, ancho, alto }.
    logo: null,
    // El de la última búsqueda, para el aviso sobre los resultados y para
    // volver a subirlo si la sesión se pierde: { blob, url, ancho, alto,
    // subida: { width, height, autoSegmentCrop }, query }. null si fue por texto.
    busquedaLogo: null,
    indexacion: null
};

var sigaState = {
    results: [],
    searching: false,
    lastError: null,
    currentQuery: null, // { Busqueda, IdArea, FechaDesde, FechaHasta }
    savedSearches: [],
    lastAutoCheck: null
};

var marcanetState = {
    searchMode: 'fonetica', // 'fonetica', 'expediente', 'registro', 'titular'
    // Resultados compactos de Marcanet 2.0: { t, a, e, denominacion, registro, … }
    results: [],
    total: 0,
    searching: false,
    lastError: null,
    detail: null
};

function getProxyUrl() {
    return IMPI_PROXY_URL.replace(/\/+$/, '');
}

// ==================== SPINNER COMPARTIDO ====================
// El spinner #impi-loading lo comparten las tres herramientas. Con búsquedas
// simultáneas (buscarEnLas3) un contador evita que la primera en terminar lo
// apague mientras las otras siguen corriendo.

var impiLoadingCount = 0;

function mostrarCargandoIMPI() {
    impiLoadingCount++;
    var el = document.getElementById('impi-loading');
    if (el) el.style.display = 'flex';
}

function ocultarCargandoIMPI() {
    impiLoadingCount = Math.max(0, impiLoadingCount - 1);
    if (impiLoadingCount > 0) return;
    var el = document.getElementById('impi-loading');
    if (el) el.style.display = 'none';
}


// ==================== TABS IMPI ====================

function cambiarTabIMPI(tab) {
    document.querySelectorAll('.impi-tab').forEach(function(t) {
        t.classList.toggle('active', t.dataset.impiTab === tab);
    });
    document.querySelectorAll('.impi-tab-content').forEach(function(c) {
        c.classList.remove('active');
    });
    var content = document.getElementById('impi-tab-' + tab);
    if (content) content.classList.add('active');

}

// ==================== PROXY HELPERS ====================

// Sesión de MARCia (token CSRF + cookies) tal como la devuelve el proxy. La
// conserva el cliente y la reenvía en cada petición: el worker ya no depende
// de mantenerla en memoria, que es lo que hacía fallar la paginación y los
// detalles cuando Cloudflare reciclaba el isolate.
var impiSessionToken = null;

// Id estable de este navegador. El proxy separa sesiones por este id; antes
// las agrupaba por IP, así que dos personas en la misma red compartían la
// sesión del IMPI y se pisaban entre sí.
var impiClientId = null;

function obtenerClientId() {
    if (impiClientId) return impiClientId;
    try {
        impiClientId = localStorage.getItem('impi_client_id');
    } catch (e) { /* modo privado o storage bloqueado */ }
    if (!impiClientId) {
        impiClientId = 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 12);
        try { localStorage.setItem('impi_client_id', impiClientId); } catch (e) { /* se queda en memoria */ }
    }
    return impiClientId;
}

// La fonética de Marcanet 2.0: las marcas que suenan parecido, de la más a la
// menos parecida (el proxy ya reintenta si el IMPI rechaza el permiso).
async function marcanetFonetica(denominacion, clase) {
    var clases = String(clase || '').split(/[^0-9]+/).filter(Boolean);
    return proxyFetch('/marcanet2/fonetica', { method: 'POST', body: JSON.stringify({ denominacion: denominacion, clases: clases, umbral: 75 }) });
}

async function proxyFetch(path, options) {
    var proxy = getProxyUrl();
    if (!proxy) {
        throw new Error('PROXY_NOT_CONFIGURED');
    }

    var headers = {
        'Accept': 'application/json',
        'X-IMPI-Client': obtenerClientId()
    };
    // Un formulario (el logotipo) lleva su propio Content-Type con el boundary,
    // que pone el navegador; todo lo demás va en JSON.
    var esFormulario = typeof FormData !== 'undefined' && options && options.body instanceof FormData;
    if (!esFormulario) headers['Content-Type'] = 'application/json';
    if (impiSessionToken) headers['X-IMPI-Session'] = impiSessionToken;
    // El pase del plan gratuito (cuotas-impi.js): sin él, el proxy no busca.
    var paseCuota = typeof CUOTAS_IMPI !== 'undefined' ? CUOTAS_IMPI.pase() : null;
    if (paseCuota) headers['X-TSJ-Cuota'] = paseCuota;

    var init = Object.assign({}, options);
    init.headers = Object.assign(headers, (options && options.headers) || {});

    var resp = await fetch(proxy + path, init);

    // El proxy devuelve la sesión con las cookies que haya rotado el IMPI.
    var sesionActualizada = resp.headers.get('X-IMPI-Session');
    if (sesionActualizada) impiSessionToken = sesionActualizada;

    if (resp.status === 402 && typeof CUOTAS_IMPI !== 'undefined') {
        CUOTAS_IMPI.agotado();
        throw new Error('Límite del plan gratuito alcanzado');
    }
    if (!resp.ok) {
        var errData;
        try { errData = await resp.json(); } catch (e) { errData = { error: 'HTTP ' + resp.status }; }
        throw new Error(errData.error || 'HTTP ' + resp.status);
    }
    return resp.json();
}

// Antes de una búsqueda nueva: ¿queda cupo en el plan gratuito? (cuotas-impi.js)
// opts.cuotaAutorizada: ya se pidió (buscar en las 3 cuenta una sola vez).
async function autorizarBusquedaIMPI(opts, tipo) {
    if (opts && opts.cuotaAutorizada) return true;
    if (typeof CUOTAS_IMPI === 'undefined') return true;
    return CUOTAS_IMPI.autorizar(tipo || 'busqueda', { silencioso: tipo === 'vigilancia' });
}

function mostrarErrorProxy() {
    mostrarToast('El servicio de búsqueda IMPI no está disponible en este momento.', 'warning');
}

// ==================== MARCANET 2.0: CLIENTE ====================
// Un expediente se identifica por tipo de solicitud, año y número: la «clave»
// «t-a-e» (p. ej. «1-1985-3572276»), que es también el id de sus resultados,
// de las marcas vigiladas y de la cartera.

var MCN2_ORIGEN = 'https://marcanet2.impi.gob.mx';
var MCN2_LOGO = MCN2_ORIGEN + '/ApiBusquedaMarcas/api/Logo';
var MCN2_POR_PAGINA = 50;

function claveMcn2(r) {
    return r && Number(r.e) > 0 ? [Number(r.t) || 1, Number(r.a) || 0, Number(r.e)].join('-') : '';
}

function deClaveMcn2(k) {
    var m = /^(\d{1,2})-(\d{4})-(\d{1,8})$/.exec(String(k || '').trim());
    return m ? { t: Number(m[1]), a: Number(m[2]), e: Number(m[3]) } : null;
}

/** «2036-07-15» → «15/07/2036»; lo demás, ''. */
function fechaCortaMcn2(iso) {
    var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ''));
    return m ? m[3] + '/' + m[2] + '/' + m[1] : '';
}

/** El logotipo: la miniatura de la búsqueda por imagen o el de su expediente (no para las nominativas). */
function urlLogoMcn2(r) {
    if (!r) return '';
    if (r.imagen && /^https:\/\/[a-z0-9]+\.cloudfront\.net\//i.test(r.imagen)) return r.imagen;
    if (!(Number(r.e) > 0) || !r.tipoMarca || /NOMINATIVA/i.test(r.tipoMarca) && !/MIXTA/i.test(r.tipoMarca)) return '';
    return MCN2_LOGO + '?Type=' + encodeURIComponent(r.t || 1) + '&Year=' + encodeURIComponent(r.a) + '&Number=' + encodeURIComponent(r.e);
}

/** El visor de documentos del expediente (ViDoc del IMPI), como lo arma Marcanet 2.0. */
function urlVidocMcn2(r) {
    var tipos = { 1: 'M', 2: 'N', 3: 'A', 4: 'MC', 11: 'DOI', 12: 'DO', 13: 'DCI', 14: 'DI', 15: '6TER', 16: 'MF', 17: 'MN', 20: 'DON', 21: 'IGN', 22: 'DOI', 23: 'IGI', 24: 'DN' };
    if (!r || !(Number(r.e) > 0) || !(Number(r.a) > 1900)) return '';
    var tipo = tipos[Number(r.t) || 1] || String(r.t);
    var id = 'MA/' + tipo + '/' + r.a + '/' + String(r.e).padStart(7, '0');
    return 'https://vidoc.impi.gob.mx/ViDoc/visormarcas.do?usr=VIDOC&texp=MA&tdoc=E&id=' + encodeURIComponent(id);
}

/**
 * La situación, en corto, para la etiqueta de un resultado. Marcanet 2.0 deja
 * «En trámite» a registros vigentes, así que manda el número de registro y su
 * vigencia; sin registro, «Terminado» es una solicitud que acabó sin él.
 */
function situacionMcn2(r, ahora) {
    var hoy = new Date(ahora || Date.now()).toISOString().slice(0, 10);
    var est = String((r && r.estatus) || '').toLowerCase();
    var terminado = /termin/.test(est);
    if (r && Number(r.registro) > 0) {
        if (r.vigencia && r.vigencia < hoy) return 'Registro vencido';
        return terminado ? 'Terminada' : 'Registrada';
    }
    if (terminado) return 'Concluida sin registro';
    if (/concedid/.test(est)) return 'Concedida';
    if (/tr[aá]mite/.test(est)) return 'En trámite';
    return (r && r.estatus) || 'Sin estatus';
}

function claseEstatusIMPI(status) {
    var s = String(status || '').toLowerCase();
    if (/registrad|concedid|vigente/.test(s) && !/vencid|sin registro/.test(s)) return 'impi-status-registered';
    if (/tr[aá]mite/.test(s)) return 'impi-status-pending';
    return 'impi-status-cancelled';
}

/** Un resultado de Marcanet 2.0 en la forma que pintan la lista, el CSV y la cartera. */
function aResultadoMcn2(r, ahora) {
    var x = r || {};
    return {
        id: claveMcn2(x),
        title: x.denominacion || '(sin denominación: marca de diseño)',
        status: situacionMcn2(x, ahora),
        images: urlLogoMcn2(x),
        owners: Array.isArray(x.titulares) ? x.titulares : [],
        classes: String(x.clases || '').split(/\s+/).filter(Boolean),
        dates: { application: fechaCortaMcn2(x.presentacion), registration: fechaCortaMcn2(x.registroFecha), expiry: fechaCortaMcn2(x.vigencia) },
        applicationNumber: x.e ? String(x.e) : '',
        registrationNumber: Number(x.registro) > 0 ? String(x.registro) : '',
        appType: [x.tipoSolicitud, x.tipoMarca].filter(Boolean).join(' · '),
        parecido: x.puntaje != null ? Number(x.puntaje) : null,
        mcn2: x
    };
}

/**
 * Lo que se guardó con MARCia, en una consulta de Marcanet 2.0: las búsquedas
 * guardadas antes del cambio siguen funcionando.
 */
function consultaDesdePayload(payload) {
    var p = payload || {};
    if (p._type === 'mcn2' && p.consulta) return p.consulta;
    if (p._type === 'Search$Quick') return { texto: String(p.query || '').trim() };
    if (p._type === 'Search$Structured' && p.query) {
        var q = p.query, c = {};
        if (q.title) c.texto = q.title;
        if (q.name && q.name.name) c[(q.name.types || [])[0] === 'AGENT' ? 'apoderado' : 'titular'] = q.name.name;
        if (q.number && q.number.name) c[(q.number.types || [])[0] === 'REGISTRATION' ? 'registro' : 'expediente'] = q.number.name;
        if (q.classes && q.classes.length) c.clases = q.classes.map(String);
        var estatus = { 'REGISTRADO': '2', 'EN TRÁMITE': '1', 'Cancelado': '3' }[(q.status || [])[0]];
        if (estatus) c.estatus = estatus;
        var tipos = { 'MARCA': 1, 'NOMBRE COMERCIAL': 2, 'AVISO COMERCIAL': 3, 'MARCAS FAMOSAS': 16, 'MARCAS NOTORIAS': 17,
            'DENOMINACIONES COMUNES INTERNACIONALES': 13, 'ARTICULO 6TER (CONVENIO DE PARIS)': 15 };
        if (tipos[(q.appType || [])[0]]) c.tipoSolicitud = tipos[(q.appType || [])[0]];
        if (q.goodsAndServices) c.producto = q.goodsAndServices;
        if (q.date && q.date.date && (q.date.date.from || q.date.date.to)) {
            c.fecha = { campo: (q.date.types || [])[0] === 'REGISTRATION' ? 'registro' : 'presentacion', desde: q.date.date.from || '', hasta: q.date.date.to || '' };
        }
        return c;
    }
    return null;
}

/**
 * La clave de un expediente a partir de su número (o del registro). Sirve
 * para la cartera y para lo que se vigilaba con MARCia; no gasta búsquedas.
 * Si hay varios con ese número, el que coincide con el registro o el de marca.
 */
async function buscarClaveMcn2(expediente, registro) {
    var exp = String(expediente || '').replace(/\D/g, ''), reg = String(registro || '').replace(/\D/g, '');
    if (!exp && !reg) return null;
    var data = await proxyFetch('/marcanet2/numero', { method: 'POST', body: JSON.stringify(exp ? { expediente: exp } : { registro: reg }) });
    var lista = (data && data.results) || [];
    var elegido = lista.find(function (r) { return reg && String(r.registro) === reg; }) ||
        lista.find(function (r) { return Number(r.t) === 1; }) || lista[0];
    return elegido || null;
}

/** Estatus y vigencia (result-details) y la ficha (expediente) de una clave, a la vez. */
async function fichaMcn2(clave) {
    var k = typeof clave === 'string' ? deClaveMcn2(clave) : clave;
    if (!k) throw new Error('Expediente no válido');
    var res = await Promise.all([
        proxyFetch('/marcanet2/detalles', { method: 'POST', body: JSON.stringify({ claves: [k] }) })
            .then(function (d) { return ((d && d.results) || [])[0] || null; }, function () { return null; }),
        proxyFetch('/marcanet2/expediente', { method: 'POST', body: JSON.stringify(k) })
            .then(function (d) { return (d && d.expediente) || null; })
    ]);
    return { clave: k, detalle: res[0], expediente: res[1] };
}

/** Junta lo de la búsqueda, el estatus y la ficha en un solo registro compacto. */
function unirMcn2(fila, detalle, exp) {
    var r = {};
    [fila, exp, detalle].forEach(function (fuente) {
        if (!fuente) return;
        Object.keys(fuente).forEach(function (k) {
            var v = fuente[k];
            if (v != null && v !== '' && !(Array.isArray(v) && !v.length)) r[k] = v;
        });
    });
    return r;
}

// La ficha de un expediente: la misma en la pestaña de marcas y en la de
// fonética y expedientes. Sin datos de contacto (el proxy no los pasa).
function htmlFichaMcn2(r, exp) {
    var x = r || {}, f = exp || {};
    var logo = urlLogoMcn2(x);
    var situacion = situacionMcn2(x);
    var V = typeof VIABILIDAD !== 'undefined' && VIABILIDAD.estadoMcn2 ? VIABILIDAD : null;
    var estado = V ? V.estadoMcn2({ registro: x.registro, vigencia: x.vigencia, estatus: x.estatus }, Date.now()).estado : situacion;
    var titulares = (f.titulares && f.titulares.length ? f.titulares : x.titulares) || [];
    var productos = (f.productos || []).map(function (p) {
        return '<div class="impi-detail-product"><strong>Clase ' + san(String(p.clase)) + ':</strong> ' + san(p.texto) + '</div>';
    }).join('');
    var viena = (f.viena || []).map(function (v) {
        return '<div class="impi-detail-product"><strong>' + san(v.codigo) + '</strong> ' + san(v.descripcion) + '</div>';
    }).join('');
    var personas = function (titulo, lista) {
        return lista && lista.length ? '<div class="impi-detail-section"><h4>' + titulo + '</h4>' +
            lista.map(function (n) { return '<div class="impi-detail-owner"><strong>' + san(n) + '</strong></div>'; }).join('') + '</div>' : '';
    };
    var vidoc = urlVidocMcn2(x);
    return '<div class="impi-detail-grid">' +
            '<div class="impi-detail-left">' + (logo ? '<img src="' + attr(logo) + '" class="impi-detail-image" alt="Logotipo" onerror="this.style.display=\'none\'">' : '') + '</div>' +
            '<div class="impi-detail-right">' +
                '<h2>' + san(x.denominacion || '(sin denominación: marca de diseño)') + '</h2>' +
                '<span class="impi-status-badge ' + claseEstatusIMPI(situacion) + '">' + san(situacion) + '</span>' +
                '<div class="impi-detail-fields">' +
                    campo('Situación', estado) +
                    campo('Estatus en Marcanet', x.estatus) +
                    campo('Tipo de solicitud', x.tipoSolicitud) +
                    campo('Tipo de marca', x.tipoMarca) +
                    campo('No. Expediente', x.e ? String(x.e) : '') +
                    campo('No. Registro', Number(x.registro) > 0 ? String(x.registro) : '') +
                    campo('Clases', x.clases) +
                    campo('Fecha de presentación', fechaCortaMcn2(x.presentacion)) +
                    campo('Fecha de registro', fechaCortaMcn2(x.registroFecha)) +
                    campo('Vigencia', fechaCortaMcn2(x.vigencia)) +
                    campo('Primer uso', fechaCortaMcn2(f.primerUso)) +
                    campo('Publicación para oposición', fechaCortaMcn2(f.oposicion)) +
                    campo('Origen', f.origen) +
                    campo('Oficina', f.oficina) +
                    campo('Nacionalidad del titular', f.nacionalidad) +
                    campo('Leyendas y figuras no reservables', f.leyendas) +
                    campo('Descripción', f.descripcion) +
                    campo('Traducción', f.traduccion) +
                    campo('Transliteración', f.transliteracion) +
                    (f.baja ? campo('Aviso', 'Marcanet marca este expediente como dado de baja') : '') +
                '</div>' +
            '</div>' +
        '</div>' +
        personas('Titulares', titulares) +
        personas('Titulares anteriores', f.titularesAnteriores) +
        personas('Licenciatarios', f.licenciatarios) +
        (productos ? '<div class="impi-detail-section"><h4>Productos y servicios</h4>' + productos + '</div>' : '') +
        (viena ? '<div class="impi-detail-section"><h4>Códigos de Viena</h4>' + viena + '</div>' : '') +
        '<div class="impi-detail-section" style="text-align:center">' +
            (vidoc ? '<a href="' + attr(vidoc) + '" target="_blank" rel="noopener" class="btn btn-sm btn-outline">📄 Ver los documentos del expediente (ViDoc)</a> ' : '') +
            '<a href="' + MCN2_ORIGEN + '/" target="_blank" rel="noopener" class="btn btn-sm btn-outline">↗️ Abrir Marcanet 2.0</a>' +
        '</div>' +
        '<div style="text-align:center;margin-top:8px;font-size:0.8em;color:var(--text-secondary)">Fuente: Marcanet 2.0 (IMPI). La situación se lee del número de registro y su vigencia; confírmala en el expediente.</div>';
}


// ==================== MARCia: TOGGLE ====================

function toggleMarciaSearchMode(mode) {
    marciaState.searchMode = mode;
    document.getElementById('marcia-form-rapida').style.display = mode === 'rapida' ? '' : 'none';
    document.getElementById('marcia-form-avanzada').style.display = mode === 'avanzada' ? '' : 'none';
    document.getElementById('btn-marcia-rapida').classList.toggle('active', mode === 'rapida');
    document.getElementById('btn-marcia-avanzada').classList.toggle('active', mode === 'avanzada');
}

// ==================== BÚSQUEDA POR LOGOTIPO (Marcanet 2.0) ====================
// La búsqueda figurativa de Marcanet 2.0 recibe la imagen en base64 (y, si se
// quiere, las clases) y devuelve los logotipos del más al menos parecido (su
// puntaje no es un porcentaje: no se muestra).
//
// Antes de mandarla, la imagen se redibuja aquí: sobre fondo blanco (como
// están las marcas del IMPI; un fondo transparente podría leerse como negro),
// con el lado mayor en 800 px como máximo, en PNG (o en JPG, si en PNG pesa
// demasiado). Al redibujarla también pierde los metadatos de la foto (EXIF,
// ubicación).

var LOGO_LADO_MAX = 800;
var LOGO_MAX_BYTES = 2 * 1024 * 1024;     // lo que se manda (el proxy acepta hasta 2 MB)
var LOGO_MAX_ARCHIVO = 25 * 1024 * 1024;  // lo que se acepta elegir
var MARCIA_ORIGEN = 'https://marcia.impi.gob.mx';

function lienzoABlob(canvas, tipo, calidad) {
    return new Promise(function (listo) {
        try { canvas.toBlob(function (b) { listo(b); }, tipo, calidad); } catch (e) { listo(null); }
    });
}

function cargarImagenDeUrl(url) {
    return new Promise(function (listo, falla) {
        var img = new Image();
        img.onload = function () { listo(img); };
        img.onerror = function () { falla(new Error('No pude leer esa imagen. Usa un PNG, JPG, GIF, BMP, WEBP o SVG.')); };
        img.src = url;
    });
}

/** El archivo elegido, listo para buscarlo: { blob, ancho, alto }. */
async function prepararLogotipo(archivo) {
    if (!archivo) throw new Error('No elegiste ninguna imagen');
    // Cualquier imagen que el navegador sepa abrir (HEIC en Safari, AVIF…):
    // se redibuja en PNG. Lo que no es imagen, ni se intenta.
    if (archivo.type && !/^image\//i.test(archivo.type)) {
        throw new Error('Ese archivo no es una imagen. Usa un PNG, JPG, GIF, BMP, WEBP o SVG.');
    }
    if (archivo.size > LOGO_MAX_ARCHIVO) throw new Error('La imagen pesa más de 25 MB. Usa una más ligera.');
    var url = URL.createObjectURL(archivo);
    try {
        var img = await cargarImagenDeUrl(url);
        var w = img.naturalWidth || LOGO_LADO_MAX, h = img.naturalHeight || LOGO_LADO_MAX;
        var escala = Math.min(1, LOGO_LADO_MAX / Math.max(w, h));
        var ancho = Math.max(1, Math.round(w * escala)), alto = Math.max(1, Math.round(h * escala));
        var canvas = document.createElement('canvas');
        canvas.width = ancho;
        canvas.height = alto;
        var ctx = canvas.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, ancho, alto);
        ctx.drawImage(img, 0, 0, ancho, alto);
        var blob = await lienzoABlob(canvas, 'image/png');
        if (!blob || blob.size > LOGO_MAX_BYTES) blob = await lienzoABlob(canvas, 'image/jpeg', 0.9);
        if (!blob) throw new Error('No pude preparar esa imagen. Prueba con otra en PNG o JPG.');
        return { blob: blob, ancho: ancho, alto: alto };
    } finally {
        URL.revokeObjectURL(url);
    }
}

function urlDeBlob(blob) {
    try { return URL.createObjectURL(blob); } catch (e) { return ''; }
}

function soltarUrlDeBlob(u) {
    if (u) { try { URL.revokeObjectURL(u); } catch (e) { /* ya no existía */ } }
}

async function elegirLogotipoMARCia(archivo) {
    var listo;
    try {
        listo = await prepararLogotipo(archivo);
    } catch (e) {
        mostrarToast(e.message, 'warning');
        return false;
    }
    quitarLogotipoMARCia(true);
    marciaState.logo = {
        blob: listo.blob, url: urlDeBlob(listo.blob),
        nombre: String((archivo && archivo.name) || 'Imagen pegada').slice(0, 80),
        ancho: listo.ancho, alto: listo.alto
    };
    if (marciaState.searchMode !== 'rapida') toggleMarciaSearchMode('rapida');
    pintarLogotipoMARCia();
    return true;
}

function quitarLogotipoMARCia(sinPintar) {
    if (marciaState.logo) soltarUrlDeBlob(marciaState.logo.url);
    marciaState.logo = null;
    var input = document.getElementById('marcia-logo-input');
    if (input) input.value = '';
    if (!sinPintar) pintarLogotipoMARCia();
}

function pintarLogotipoMARCia() {
    var logo = marciaState.logo;
    var vista = document.getElementById('marcia-logo-vista');
    if (vista) vista.hidden = !logo;
    var boton = document.getElementById('marcia-logo-elegir');
    if (boton) boton.textContent = logo ? '🖼️ Cambiar logotipo' : '🖼️ Buscar por logotipo';
    if (logo) {
        var img = document.getElementById('marcia-logo-img');
        if (img) img.src = logo.url;
        var nombre = document.getElementById('marcia-logo-nombre');
        if (nombre) nombre.textContent = logo.nombre + ' · ' + logo.ancho + ' × ' + logo.alto + ' px';
    }
    var q = document.getElementById('marcia-query');
    if (q) q.placeholder = logo ? 'Con logotipo no se usa el nombre: busca el nombre aparte' : 'Ej: Coca Cola, Nike, Apple...';
    var etiqueta = document.getElementById('marcia-query-label');
    if (etiqueta) etiqueta.textContent = logo ? 'Nombre de la marca (no se usa con logotipo)' : 'Nombre de la marca';
    var clases = document.getElementById('marcia-logo-clases-grupo');
    if (clases) clases.hidden = !logo;
}

/** El logotipo en base64 (sin el prefijo data:), como lo recibe la búsqueda figurativa. */
async function subirLogotipoMARCia(blob) {
    var datos = await new Promise(function (listo, falla) {
        var lector = new FileReader();
        lector.onload = function () { listo(String(lector.result || '')); };
        lector.onerror = function () { falla(new Error('No pude leer el logotipo')); };
        lector.readAsDataURL(blob);
    });
    var base64 = datos.slice(datos.indexOf(',') + 1);
    if (!base64) throw new Error('No pude leer el logotipo');
    return base64;
}

// MARCia da las imágenes de sus resultados como una ruta de su sitio
// («/marcas/image/RM…»), que se pide directo a MARCia y sin sesión.
function imagenDeMARCia(u) {
    var v = typeof u === 'string' ? u.trim() : '';
    if (/^\/marcas\/[\w\/.%-]+$/.test(v) && v.indexOf('..') < 0) return MARCIA_ORIGEN + v;
    return /^https:\/\//i.test(v) ? v : '';
}

/** dd/mm/aaaa (a veces sin ceros: 13/8/2020) → aaaa-mm-dd, o ''. */
function fechaIsoMARCia(t) {
    var m = String(t || '').match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    return m ? m[3] + '-' + ('0' + m[2]).slice(-2) + '-' + ('0' + m[1]).slice(-2) : '';
}

/** La solicitud más reciente entre unos resultados, como dd/mm/aaaa, o ''. */
function solicitudMasReciente(resultados) {
    var mejor = '';
    (resultados || []).forEach(function (r) {
        var f = fechaIsoMARCia(r && r.dates && r.dates.application);
        if (f && f > mejor) mejor = f;
    });
    return mejor ? mejor.slice(8, 10) + '/' + mejor.slice(5, 7) + '/' + mejor.slice(0, 4) : '';
}

// El aviso sobre los resultados de una búsqueda por logotipo: la imagen, cómo
// ordena Marcanet 2.0 y que lo más reciente puede faltar.
function renderizarAvisoLogotipoMARCia() {
    var el = document.getElementById('marcia-logo-aviso');
    if (!el) return;
    var b = marciaState.busquedaLogo;
    if (!b) { el.hidden = true; el.innerHTML = ''; return; }
    var reciente = solicitudMasReciente(marciaState.results);
    el.innerHTML =
        '<div class="marcia-logo-comparado" style="aspect-ratio:' + (b.ancho || 1) + ' / ' + (b.alto || 1) + '">' +
            '<img src="' + attr(b.url) + '" alt="Tu logotipo">' +
        '</div>' +
        '<div class="marcia-logo-texto">' +
            '<strong>🖼️ Búsqueda por logotipo' + (b.clases && b.clases.length ? ' en ' + (b.clases.length === 1 ? 'la clase ' : 'las clases ') + san(b.clases.join(', ')) : ' en todas las clases') + '</strong>' +
            '<p>Marcanet 2.0 ordena los logotipos del más parecido al menos parecido a tu imagen, pero no dice cuánto se parecen: revísalos a ojo.</p>' +
            '<p class="marcia-logo-indice">⚠️ ' + (reciente ? 'Entre los resultados de esta página, la solicitud más reciente es del ' + san(reciente) + '. ' : '') +
                'Las solicitudes más recientes podrían no estar todavía en la búsqueda por imagen: compleméntala con la búsqueda por nombre y por códigos de Viena.</p>' +
        '</div>';
    el.hidden = false;
}

// ==================== MARCia: BÚSQUEDA ====================

// Busca en Marcanet 2.0: por nombre (contiene el texto), por logotipo o con
// el formulario avanzado.
// opts.silencioso: no emite toasts propios (lo usa buscarEnLas3, que resume).
// opts.payload: una búsqueda guardada (de Marcanet 2.0 o de MARCia, se convierte).
// Devuelve true si la búsqueda se completó, false si falló.
async function buscarMARCia(opts) {
    opts = opts || {};
    if (marciaState.searching) return false;

    var consulta = opts.payload ? consultaDesdePayload(opts.payload) : null;
    // El logotipo va solo en la búsqueda rápida del formulario; buscar en las
    // 3 (opts.sinLogo) y las búsquedas guardadas son por nombre.
    var logo = null, clasesLogo = [];
    if (!consulta) {
        if (opts.payload) {
            if (!opts.silencioso) mostrarToast('No se pudo leer esta búsqueda guardada: vuelve a capturarla.', 'warning');
            return false;
        }
        if (marciaState.searchMode === 'rapida') {
            var query = (document.getElementById('marcia-query').value || '').trim();
            logo = opts.sinLogo ? null : marciaState.logo;
            if (!query && !logo) {
                if (!opts.silencioso) mostrarToast('Escribe un nombre o elige un logotipo', 'warning');
                return false;
            }
            if (!logo && query.length < 2) {
                if (!opts.silencioso) mostrarToast('Escribe al menos dos letras', 'warning');
                return false;
            }
            if (logo) clasesLogo = String((document.getElementById('marcia-logo-clases') || {}).value || '').split(/[^0-9]+/).filter(Boolean).slice(0, 20);
            else consulta = { texto: query };
        } else {
            var avanzada = construirPayloadAvanzadoMARCia(opts.silencioso);
            if (!avanzada) return false;
            consulta = avanzada.consulta;
        }
    }

    if (!(await autorizarBusquedaIMPI(opts))) return false;

    marciaState.searching = true;
    marciaState.lastError = null;
    marciaState.pageNumber = 0;
    marciaState.filters = { status: [], niceClass: [], viennaCode: [] };
    var nuevoLogo = null;
    mostrarCargandoIMPI();

    try {
        var data;
        if (logo) {
            var base64 = await subirLogotipoMARCia(logo.blob);
            data = await proxyFetch('/marcanet2/figurativa', {
                method: 'POST', body: JSON.stringify({ imagen: base64, clases: clasesLogo, porPagina: MCN2_POR_PAGINA })
            });
            nuevoLogo = { blob: logo.blob, url: urlDeBlob(logo.blob), ancho: logo.ancho, alto: logo.alto, clases: clasesLogo };
            marciaState.lastPayload = { _type: 'mcn2-logo' };
        } else {
            data = await proxyFetch('/marcanet2/simple', {
                method: 'POST', body: JSON.stringify(Object.assign({}, consulta, { pagina: 1, porPagina: MCN2_POR_PAGINA }))
            });
            marciaState.lastPayload = { _type: 'mcn2', consulta: consulta };
        }
        marciaState.pageSize = MCN2_POR_PAGINA;
        marciaState.continuar = data.continuar || null;
        marciaState.searchId = marciaState.continuar;
        // Lo que se muestra desde ahora es esta búsqueda (con o sin logotipo).
        var anterior = marciaState.busquedaLogo;
        marciaState.busquedaLogo = nuevoLogo;
        if (anterior && anterior !== nuevoLogo) soltarUrlDeBlob(anterior.url);
        mostrarPaginaMcn2(data);
        return true;

    } catch (e) {
        marciaState.lastError = e.message;
        if (!opts.silencioso) {
            if (e.message === 'PROXY_NOT_CONFIGURED') {
                mostrarErrorProxy();
            } else {
                console.error('Error Marcanet 2.0:', e);
                mostrarToast('Error al buscar en Marcanet 2.0: ' + e.message, 'error');
            }
        }
        return false;
    } finally {
        marciaState.searching = false;
        if (nuevoLogo && marciaState.busquedaLogo !== nuevoLogo) soltarUrlDeBlob(nuevoLogo.url);
        ocultarCargandoIMPI();
    }
}

/** Pinta una página de resultados de Marcanet 2.0 en la pestaña de marcas. */
function mostrarPaginaMcn2(data) {
    var ahora = Date.now();
    marciaState.results = ((data && data.results) || []).map(function (r) { return aResultadoMcn2(r, ahora); });
    marciaState.totalResults = (data && data.total) || marciaState.results.length;
    marciaState.aggregates = null;
    renderizarResultadosMARCia();
    renderizarFiltrosMARCia();
    renderizarPaginacionMARCia();
    actualizarBotonesGuardar();
}

function construirPayloadAvanzadoMARCia(silencioso) {
    var val = function (id) { return ((document.getElementById(id) || {}).value || '').trim(); };
    var title = val('marcia-adv-title');
    var nombre = val('marcia-adv-name');
    var nombreTipo = val('marcia-adv-name-type') || 'OWNER';
    var number = val('marcia-adv-number').replace(/\D/g, '');
    var numberType = val('marcia-adv-number-type');
    var niceClass = val('marcia-adv-class');
    var status = val('marcia-adv-status');
    var appType = val('marcia-adv-apptype');
    var goods = val('marcia-adv-goods');
    var viena = val('marcia-adv-viena');
    var dateFrom = val('marcia-adv-date-from');
    var dateTo = val('marcia-adv-date-to');
    var dateType = val('marcia-adv-date-type');

    if (!title && !nombre && !number && !goods && !viena) {
        if (!silencioso) mostrarToast('Escribe al menos el nombre, el titular, el número, los productos o un código de Viena', 'warning');
        return null;
    }

    var consulta = {};
    if (title) consulta.texto = title;
    if (nombre) consulta[nombreTipo === 'AGENT' ? 'apoderado' : 'titular'] = nombre;
    if (number) consulta[numberType === 'REGISTRATION' ? 'registro' : 'expediente'] = number;
    if (niceClass) consulta.clases = [niceClass];
    if (/^[123]$/.test(status)) consulta.estatus = status;
    if (/^\d{1,2}$/.test(appType)) consulta.tipoSolicitud = Number(appType);
    if (goods) consulta.producto = goods;
    if (viena) consulta.viena = viena;
    if (dateFrom || dateTo) {
        consulta.fecha = { campo: { REGISTRATION: 'registro', EXPIRY: 'vigencia' }[dateType] || 'presentacion', desde: dateFrom || '', hasta: dateTo || '' };
    }
    return { _type: 'mcn2', consulta: consulta };
}

async function obtenerResultadosMARCia(opts) {
    opts = opts || {};
    if (!marciaState.continuar) return false;
    mostrarCargandoIMPI();

    try {
        var data = await proxyFetch('/marcanet2/pagina', {
            method: 'POST',
            body: JSON.stringify({ continuar: marciaState.continuar, pagina: marciaState.pageNumber + 1 })
        });
        mostrarPaginaMcn2(data);
        return true;
    } catch (e) {
        marciaState.lastError = e.message;
        if (!opts.silencioso) mostrarToast('Error obteniendo resultados: ' + e.message, 'error');
        return false;
    } finally {
        ocultarCargandoIMPI();
    }
}

// ==================== MARCia: RENDERIZADO ====================

function san(str) {
    return typeof DOMPurify !== 'undefined' ? DOMPurify.sanitize(str || '') : (str || '').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// san() sanitiza HTML, no escapa comillas: sirve para texto entre etiquetas,
// pero dentro de un atributo (src="...", alt="...") un valor con comillas
// rompe el markup. attr() escapa todo lo que puede cerrar un atributo.
function attr(value) {
    return String(value === null || value === undefined ? '' : value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

// Solo se aceptan URLs de imagen http(s) o data:image para no inyectar
// esquemas raros en src. Las rutas de MARCia («/marcas/image/…») se piden a
// MARCia.
function urlImagenSegura(url) {
    var u = String(url || '').trim();
    if (u.charAt(0) === '/') return imagenDeMARCia(u);
    if (/^https?:\/\//i.test(u) || /^data:image\//i.test(u)) return u;
    return '';
}

function renderizarResultadosMARCia() {
    var section = document.getElementById('marcia-results-section');
    var list = document.getElementById('marcia-results-list');
    var countEl = document.getElementById('marcia-results-count');
    var exportBtn = document.getElementById('btn-export-marcia');

    section.style.display = '';
    document.getElementById('marcia-detail-section').style.display = 'none';
    countEl.textContent = marciaState.totalResults + ' resultado' + (marciaState.totalResults !== 1 ? 's' : '');
    renderizarAvisoLogotipoMARCia();
    if (exportBtn) exportBtn.style.display = marciaState.results.length > 0 ? '' : 'none';

    if (marciaState.results.length === 0) {
        list.innerHTML = '<div class="empty-state"><span class="empty-icon">🔍</span><h3>Sin resultados</h3><p>No se encontraron marcas con los criterios proporcionados.</p></div>';
        return;
    }

    var html = '';
    marciaState.results.forEach(function(r, idx) {
        var sc = claseEstatusIMPI(r.status);
        var imgUrl = urlImagenSegura(r.images);
        var imgHtml = imgUrl
            ? '<img src="' + attr(imgUrl) + '" alt="' + attr(r.title) + '" class="impi-mark-image" onerror="this.style.display=\'none\'">'
            : '<div class="impi-mark-placeholder">🔰</div>';
        var owners = (Array.isArray(r.owners) ? r.owners : (r.owners ? [r.owners] : [])).map(san).join(', ');
        var classes = (Array.isArray(r.classes) ? r.classes : (r.classes ? [r.classes] : [])).join(', ');
        var appDate = r.dates && r.dates.application ? r.dates.application : '';
        var gi = marciaState.pageNumber * marciaState.pageSize + idx + 1;

        html += '<div class="impi-result-card" data-mark-id="' + attr(r.id || '') + '">' +
            '<div class="impi-result-number">#' + gi + '</div>' +
            '<div class="impi-result-image">' + imgHtml + '</div>' +
            '<div class="impi-result-info">' +
                '<div class="impi-result-title">' + san(r.title || 'Sin denominación') + '</div>' +
                '<span class="impi-status-badge ' + sc + '">' + san(r.status) + '</span>' +
                '<div class="impi-result-meta">' +
                    (r.applicationNumber ? '<span><strong>Exp:</strong> ' + san(r.applicationNumber) + '</span>' : '') +
                    (r.registrationNumber ? '<span><strong>Reg:</strong> ' + san(r.registrationNumber) + '</span>' : '') +
                    (classes ? '<span><strong>Clase:</strong> ' + san(classes) + '</span>' : '') +
                    (appDate ? '<span><strong>Fecha:</strong> ' + san(appDate) + '</span>' : '') +
                    (r.dates && r.dates.expiry ? '<span><strong>Vigencia:</strong> ' + san(r.dates.expiry) + '</span>' : '') +
                '</div>' +
                (owners ? '<div class="impi-result-owner"><strong>Titular:</strong> ' + owners + '</div>' : '') +
                (r.appType ? '<div class="impi-result-type">' + san(r.appType) + '</div>' : '') +
                (typeof CARTERA_MARCAS !== 'undefined' ? '<button type="button" class="btn btn-sm btn-outline impi-cartera-btn" data-cartera="' + idx + '" title="Agregar a la cartera de marcas">➕ Cartera</button>' : '') +
            '</div></div>';
    });
    list.innerHTML = html;
}

// Categorías de primer nivel de la Clasificación de Viena (OMPI). Los códigos
// vienen como "27.05.13"; los dos primeros dígitos dan la categoría, que es lo
// que hace legible el filtro.
var VIENNA_CATEGORIAS = {
    '01': 'Cuerpos celestes y fenómenos naturales',
    '02': 'Seres humanos',
    '03': 'Animales',
    '04': 'Seres sobrenaturales o fantásticos',
    '05': 'Plantas',
    '06': 'Paisajes',
    '07': 'Construcciones y estructuras',
    '08': 'Productos alimenticios',
    '09': 'Textiles, vestimenta y calzado',
    '10': 'Tabaco, artículos de viaje y tocador',
    '11': 'Objetos domésticos',
    '12': 'Mobiliario e instalaciones sanitarias',
    '13': 'Iluminación, cocción y refrigeración',
    '14': 'Ferretería, herramientas y escaleras',
    '15': 'Maquinaria y motores',
    '16': 'Telecomunicaciones, cómputo y fotografía',
    '17': 'Relojería, joyería, pesas y medidas',
    '18': 'Transporte y equipos para animales',
    '19': 'Recipientes y embalajes',
    '20': 'Artículos de escritura y papelería',
    '21': 'Juegos, juguetes y artículos deportivos',
    '22': 'Instrumentos musicales, cuadros y esculturas',
    '23': 'Armas, municiones y armaduras',
    '24': 'Heráldica, monedas, emblemas y símbolos',
    '25': 'Motivos ornamentales y fondos',
    '26': 'Figuras y sólidos geométricos',
    '27': 'Formas de escritura y números',
    '28': 'Inscripciones en caracteres diversos',
    '29': 'Colores'
};

function descripcionViena(codigo) {
    var cat = String(codigo || '').split('.')[0];
    if (cat.length === 1) cat = '0' + cat;
    return VIENNA_CATEGORIAS[cat] || '';
}

// Cuántos chips se muestran por grupo antes de plegar el resto.
var MARCIA_CHIPS_VISIBLES = 12;
var marciaFiltrosExpandidos = { niceClass: false, viennaCode: false };

// Construye el HTML de un grupo de chips. Los valores vienen del API, así que
// van en data-* (escapados) y no interpolados en un onclick.
function chipsFiltroMARCia(tipo, agregado, etiquetar, titulo) {
    var seleccionados = marciaState.filters[tipo];
    var expandido = marciaFiltrosExpandidos[tipo];
    var visibles = expandido ? agregado : agregado.slice(0, MARCIA_CHIPS_VISIBLES);
    var ocultos = agregado.length - visibles.length;

    var html = visibles.map(function(item) {
        var active = seleccionados.indexOf(item.key) >= 0;
        var tip = titulo ? titulo(item.key) : '';
        return '<button class="impi-filter-chip' + (active ? ' active' : '') + '"' +
            ' data-filtro-tipo="' + attr(tipo) + '" data-filtro-valor="' + attr(item.key) + '"' +
            (tip ? ' title="' + attr(tip) + '"' : '') + '>' +
            san(etiquetar(item.key)) + ' (' + (item.docCount || 0) + ')</button>';
    }).join('');

    if (ocultos > 0) {
        html += '<button class="impi-filter-chip" data-filtro-expandir="' + attr(tipo) + '">+' + ocultos + ' más</button>';
    } else if (expandido && agregado.length > MARCIA_CHIPS_VISIBLES) {
        html += '<button class="impi-filter-chip" data-filtro-expandir="' + attr(tipo) + '">Ver menos</button>';
    }
    return html;
}

function renderizarFiltrosMARCia() {
    var el = document.getElementById('marcia-filters');
    if (!marciaState.aggregates) { el.style.display = 'none'; return; }

    var statusAgg = marciaState.aggregates.STATUS || [];
    var classAgg = marciaState.aggregates.NICE_CLASSES || [];
    var viennaAgg = marciaState.aggregates.VIENNA_CODES || [];

    if (statusAgg.length === 0 && classAgg.length === 0 && viennaAgg.length === 0) {
        el.style.display = 'none';
        return;
    }
    el.style.display = '';

    document.getElementById('marcia-filter-status').innerHTML =
        chipsFiltroMARCia('status', statusAgg, function(k) { return k; });
    document.getElementById('marcia-filter-classes').innerHTML =
        chipsFiltroMARCia('niceClass', classAgg, function(k) { return 'Clase ' + k; });
    document.getElementById('marcia-filter-vienna').innerHTML =
        chipsFiltroMARCia('viennaCode', viennaAgg, function(k) { return k; }, descripcionViena);

    mostrarGrupoFiltro('marcia-filter-group-status', statusAgg.length > 0);
    mostrarGrupoFiltro('marcia-filter-group-classes', classAgg.length > 0);
    mostrarGrupoFiltro('marcia-filter-group-vienna', viennaAgg.length > 0);
    mostrarGrupoFiltro('marcia-filter-group-reset', hayFiltrosActivosMARCia());
}

function mostrarGrupoFiltro(id, visible) {
    var g = document.getElementById(id);
    if (g) g.style.display = visible ? '' : 'none';
}

function hayFiltrosActivosMARCia() {
    var f = marciaState.filters;
    return f.status.length > 0 || f.niceClass.length > 0 || f.viennaCode.length > 0;
}

function toggleFiltroMARCia(tipo, valor) {
    var arr = marciaState.filters[tipo];
    if (!arr) return;
    var idx = arr.indexOf(valor);
    if (idx >= 0) arr.splice(idx, 1); else arr.push(valor);
    marciaState.pageNumber = 0;
    obtenerResultadosMARCia();
}

function limpiarFiltrosMARCia() {
    if (!hayFiltrosActivosMARCia()) return;
    marciaState.filters = { status: [], niceClass: [], viennaCode: [] };
    marciaState.pageNumber = 0;
    obtenerResultadosMARCia();
}

function renderizarPaginacionMARCia() {
    var el = document.getElementById('marcia-pagination');
    var totalPages = Math.ceil(marciaState.totalResults / marciaState.pageSize);
    if (totalPages <= 1) { el.style.display = 'none'; return; }
    el.style.display = 'flex';
    document.getElementById('marcia-page-info').textContent = 'Página ' + (marciaState.pageNumber + 1) + ' de ' + totalPages + ' (' + marciaState.totalResults + ' resultados)';
    document.getElementById('marcia-prev').disabled = marciaState.pageNumber === 0;
    document.getElementById('marcia-next').disabled = marciaState.pageNumber >= totalPages - 1;
}

function marciaPaginaAnterior() {
    if (marciaState.pageNumber > 0) { marciaState.pageNumber--; obtenerResultadosMARCia(); }
}
function marciaPaginaSiguiente() {
    var tp = Math.ceil(marciaState.totalResults / marciaState.pageSize);
    if (marciaState.pageNumber < tp - 1) { marciaState.pageNumber++; obtenerResultadosMARCia(); }
}

// ==================== MARCia: DETALLE ====================

async function verDetalleMARCia(markId) {
    if (!markId) return;
    var fila = marciaState.results.find(function (r) { return r.id === markId; });
    mostrarCargandoIMPI();

    try {
        var clave = deClaveMcn2(markId);
        if (!clave) {
            // Un id de MARCia (de un estudio o una búsqueda de antes): su
            // expediente son las últimas cifras («RM» + año + expediente).
            var m = /^[A-Z]{2}\d{4}(\d{6,8})$/.exec(String(markId));
            var r = m ? await buscarClaveMcn2(String(Number(m[1])), '') : null;
            if (!r) throw new Error('No encontré este expediente en Marcanet 2.0: búscalo por su número');
            clave = { t: r.t, a: r.a, e: r.e };
            if (!fila) fila = { mcn2: r };
        }
        var ficha = await fichaMcn2(clave);
        renderizarDetalleMARCia(unirMcn2(fila && fila.mcn2, ficha.detalle, ficha.expediente), ficha.expediente);
    } catch (e) {
        console.error('Marcanet 2.0 detail error:', e);
        mostrarToast('Error al obtener detalle: ' + e.message, 'error');
    } finally {
        ocultarCargandoIMPI();
    }
}

function renderizarDetalleMARCia(r, exp) {
    var section = document.getElementById('marcia-detail-section');
    var content = document.getElementById('marcia-detail-content');
    document.getElementById('marcia-results-section').style.display = 'none';

    // Datos que necesitan los botones "Vigilar" y "Cartera" de la cabecera.
    marciaState.detalleData = { mcn2: r, expediente: exp || null };
    var botonCartera = document.getElementById('marcia-cartera-btn');
    if (botonCartera) botonCartera.style.display = typeof CARTERA_MARCAS !== 'undefined' ? '' : 'none';
    var info = extraerEstadoMarca(r);
    marciaState.detalleActual = claveMcn2(r) ? {
        markId: claveMcn2(r),
        title: info.title,
        status: info.status,
        expiry: info.expiry,
        applicationNumber: info.applicationNumber,
        registrationNumber: info.registrationNumber
    } : null;

    content.innerHTML = htmlFichaMcn2(r, exp);
    section.style.display = '';
    actualizarBotonVigilar();
}

// ==================== CARTERA DE MARCAS ====================
// «➕ Cartera» en una ficha o un resultado: abre el alta de la cartera
// (cartera-marcas.js) con lo que trae, para ponerle cliente y guardar.

function agregarMarcaActualACartera() {
    if (typeof CARTERA_MARCAS === 'undefined' || !marciaState.detalleData) return;
    CARTERA_MARCAS.agregarDesde(CARTERA_MARCAS.desdeMcn2(marciaState.detalleData.mcn2, marciaState.detalleData.expediente, Date.now()));
}

function agregarResultadoMARCiaACartera(idx) {
    var r = marciaState.results[idx];
    if (typeof CARTERA_MARCAS === 'undefined' || !r) return;
    CARTERA_MARCAS.agregarDesde(CARTERA_MARCAS.desdeMcn2(r.mcn2, null, Date.now()));
}

function agregarDetalleMarcanetACartera() {
    var d = marcanetState.detalleCartera;
    if (typeof CARTERA_MARCAS === 'undefined' || !d) return;
    var datos = CARTERA_MARCAS.desdeMcn2(d.mcn2, d.expediente, Date.now());
    datos.ultimaRevision = new Date().toISOString();
    CARTERA_MARCAS.agregarDesde(datos);
}

// ==================== VIGILAR UNA MARCA ====================

function marcaYaVigilada(markId) {
    return savedSearchesState.searches.some(function(s) {
        return (s.tool || '') === 'marcia' && s.subtype === 'marca' && s.markId === markId;
    });
}

function actualizarBotonVigilar() {
    var btn = document.getElementById('marcia-watch-btn');
    if (!btn) return;
    var actual = marciaState.detalleActual;
    if (!actual || !actual.markId) { btn.style.display = 'none'; return; }

    var vigilada = marcaYaVigilada(actual.markId);
    btn.style.display = '';
    btn.disabled = vigilada;
    btn.textContent = vigilada ? '👁️ Ya la vigilas' : '👁️ Vigilar esta marca';
    btn.title = vigilada
        ? 'Esta marca ya está en tus búsquedas guardadas'
        : 'Avisa cuando cambie su estatus o se acerque su vencimiento';
}

// Guarda la marca abierta como vigilancia: se revisa su estatus y su vigencia
// en el auto-check diario, igual que las búsquedas guardadas.
function vigilarMarcaActual() {
    var actual = marciaState.detalleActual;
    if (!actual || !actual.markId) return;
    if (marcaYaVigilada(actual.markId)) {
        mostrarToast('Esta marca ya está en tus búsquedas guardadas', 'warning');
        return;
    }

    var identificador = actual.applicationNumber || actual.registrationNumber || actual.markId;
    guardarBusqueda('marcia', {
        query: identificador,
        subtype: 'marca',
        markId: actual.markId,
        label: actual.title || identificador,
        lastStatus: actual.status || '',
        expiryDate: actual.expiry || '',
        lastResultCount: 1
    });
    // El botón se refresca desde renderizarBusquedasGuardadas cuando el
    // guardado en IndexedDB confirma.
}

function campo(label, value) {
    if (!value) return '';
    return '<div class="impi-detail-field"><label>' + san(label) + '</label><span>' + san(value) + '</span></div>';
}

function cerrarDetalleMARCia() {
    document.getElementById('marcia-detail-section').style.display = 'none';
    document.getElementById('marcia-results-section').style.display = '';
}

// ==================== MARCia: LIMPIAR / EXPORTAR ====================

function limpiarFormularioMARCia() {
    document.getElementById('marcia-query').value = '';
    quitarLogotipoMARCia();
    if (marciaState.busquedaLogo) soltarUrlDeBlob(marciaState.busquedaLogo.url);
    marciaState.busquedaLogo = null;
    renderizarAvisoLogotipoMARCia();
    ['marcia-adv-title','marcia-adv-name','marcia-adv-number','marcia-adv-goods','marcia-adv-viena','marcia-adv-date-from','marcia-adv-date-to','marcia-logo-clases'].forEach(function(id) {
        var el = document.getElementById(id); if (el) el.value = '';
    });
    ['marcia-adv-title-option','marcia-adv-name-type','marcia-adv-number-type','marcia-adv-class','marcia-adv-status','marcia-adv-apptype','marcia-adv-date-type'].forEach(function(id) {
        var el = document.getElementById(id); if (el) el.selectedIndex = 0;
    });
    document.getElementById('marcia-results-section').style.display = 'none';
    document.getElementById('marcia-detail-section').style.display = 'none';
    marciaState.results = []; marciaState.searchId = null; marciaState.continuar = null; marciaState.totalResults = 0; marciaState.pageNumber = 0;
    marciaState.lastPayload = null; marciaState.lastError = null; marciaState.aggregates = null;
    marciaState.filters = { status: [], niceClass: [], viennaCode: [] };
    marciaFiltrosExpandidos = { niceClass: false, viennaCode: false };
}

function abrirMARCiaExterno() {
    window.open(MCN2_ORIGEN + '/', '_blank', 'noopener');
}

// Tope de filas por exportación: evita cientos de peticiones al IMPI en
// búsquedas muy amplias (cada página de 100 tarda unos 3 segundos).
var MARCIA_EXPORT_MAX = 1000;
var MARCIA_EXPORT_PAGE_SIZE = 100;

// Una celda que empieza con = + - @ la interpreta Excel/Sheets como fórmula.
// Se prefija con apóstrofo para que se lea como texto.
function csvCelda(valor) {
    if (valor === null || valor === undefined) valor = '';
    if (Array.isArray(valor)) valor = valor.join('; ');
    else if (typeof valor === 'object') valor = valor.name || valor.title || '';
    var texto = String(valor);
    if (/^[=+\-@\t\r]/.test(texto)) texto = "'" + texto;
    return '"' + texto.replace(/"/g, '""') + '"';
}

function filaCSVMarca(r) {
    return [
        r.title,
        r.applicationNumber,
        r.registrationNumber,
        r.status,
        r.appType,
        r.owners,
        r.classes,
        r.dates && r.dates.application ? r.dates.application : '',
        r.dates && r.dates.expiry ? r.dates.expiry : '',
        urlImagenSegura(r.images)
    ].map(csvCelda).join(',') + '\n';
}

// Trae todas las páginas de la búsqueda actual, de 100 en 100, sin gastar
// búsquedas. No toca marciaState.pageNumber para no alterar lo que ve el usuario.
async function obtenerTodasLasPaginasMARCia(limite) {
    var todas = [];
    var pagina = 1;
    var ahora = Date.now();
    while (todas.length < limite && marciaState.continuar) {
        var data = await proxyFetch('/marcanet2/pagina', {
            method: 'POST',
            body: JSON.stringify({ continuar: marciaState.continuar, pagina: pagina, porPagina: MARCIA_EXPORT_PAGE_SIZE })
        });
        var lote = (data.results || []).map(function (r) { return aResultadoMcn2(r, ahora); });
        if (lote.length === 0) break;
        todas = todas.concat(lote);
        if (!data.hayMas || lote.length < MARCIA_EXPORT_PAGE_SIZE) break;
        pagina++;
    }
    return todas.slice(0, limite);
}

async function exportarResultadosMARCia() {
    if (marciaState.results.length === 0) return;

    var total = marciaState.totalResults || marciaState.results.length;
    var aExportar = Math.min(total, MARCIA_EXPORT_MAX);
    var registros = marciaState.results;

    // La página visible es solo una parte: si hay más, se descargan todas.
    if (total > marciaState.results.length) {
        var mensaje = 'Se exportarán ' + aExportar + ' de ' + total + ' resultados';
        if (total > MARCIA_EXPORT_MAX) mensaje += ' (máximo ' + MARCIA_EXPORT_MAX + ' por exportación)';
        mensaje += '.\n\nRequiere consultar varias páginas del IMPI y puede tardar unos segundos. ¿Continuar?';
        if (!confirm(mensaje)) return;

        mostrarCargandoIMPI();
        try {
            registros = await obtenerTodasLasPaginasMARCia(aExportar);
        } catch (e) {
            mostrarToast('Error al descargar todos los resultados: ' + e.message, 'error');
            return;
        } finally {
            ocultarCargandoIMPI();
        }
    }

    if (registros.length === 0) { mostrarToast('No hay resultados para exportar', 'warning'); return; }

    // Por logotipo, el orden es el de parecido: se numera para que no se pierda.
    var porLogo = !!marciaState.busquedaLogo;
    var csv = (porLogo ? 'Parecido (1 = el más parecido),' : '') + 'Denominación,Expediente,Registro,Situación,Tipo,Titular,Clases,Fecha Presentación,Vigencia,Imagen\n';
    registros.forEach(function(r, i) { csv += (porLogo ? csvCelda(i + 1) + ',' : '') + filaCSVMarca(r); });

    descargarArchivo('marcas_impi_' + (porLogo ? 'logotipo_' : '') + new Date().toISOString().slice(0, 10) + '.csv',
                     '\ufeff' + csv, 'text/csv;charset=utf-8;');

    var aviso = 'CSV exportado con ' + registros.length + ' resultado' + (registros.length !== 1 ? 's' : '');
    if (total > registros.length) aviso += ' de ' + total;
    mostrarToast(aviso, 'success');
}

// ==================== SIGA: BÚSQUEDA ====================

async function buscarSIGA(opts) {
    opts = opts || {};
    if (sigaState.searching) return false;
    var query = (document.getElementById('siga-query').value || '').trim();
    if (!query) {
        if (!opts.silencioso) mostrarToast('Ingresa un término de búsqueda', 'warning');
        return false;
    }

    if (!(await autorizarBusquedaIMPI(opts))) return false;

    var area = document.getElementById('siga-area').value;
    var fechaDesde = document.getElementById('siga-fecha-desde').value || '';
    var fechaHasta = document.getElementById('siga-fecha-hasta').value || '';

    sigaState.searching = true;
    sigaState.lastError = null;
    sigaState.currentQuery = { Busqueda: query, IdArea: area, FechaDesde: fechaDesde, FechaHasta: fechaHasta };
    mostrarCargandoIMPI();

    try {
        var data = await proxyFetch('/siga/search', {
            method: 'POST',
            body: JSON.stringify({
                Busqueda: query,
                IdArea: area,
                IdGaceta: [],
                FechaDesde: fechaDesde,
                FechaHasta: fechaHasta
            })
        });

        if (data.successed === false) {
            throw new Error(data.message || 'Error en la búsqueda SIGA');
        }

        sigaState.results = data.data || [];
        renderizarResultadosSIGA();
        actualizarBotonesGuardar();
        return true;

    } catch (e) {
        sigaState.lastError = e.message;
        if (!opts.silencioso) {
            if (e.message === 'PROXY_NOT_CONFIGURED') {
                mostrarErrorProxy();
            } else {
                console.error('Error SIGA:', e);
                mostrarToast('Error al buscar en SIGA: ' + e.message, 'error');
            }
        }
        return false;
    } finally {
        sigaState.searching = false;
        ocultarCargandoIMPI();
    }
}

// ==================== SIGA: RENDERIZADO ====================

function renderizarResultadosSIGA() {
    var section = document.getElementById('siga-results-section');
    var list = document.getElementById('siga-results-list');
    var countEl = document.getElementById('siga-results-count');

    section.style.display = '';
    countEl.textContent = sigaState.results.length + ' resultado' + (sigaState.results.length !== 1 ? 's' : '');

    if (sigaState.results.length === 0) {
        list.innerHTML = '<div class="empty-state"><span class="empty-icon">📰</span><h3>Sin resultados</h3><p>No se encontraron fichas en las gacetas.</p></div>';
        return;
    }

    var html = '';
    sigaState.results.forEach(function(ficha, idx) {
        var datos = ficha.datos || [];
        var denominacion = '';
        var clase = '';
        var registro = '';
        var resolucion = '';

        datos.forEach(function(d) {
            var desc = (d.descripcion || '').toLowerCase();
            if (desc.includes('denominación') || desc.includes('denominacion')) denominacion = d.datoTxt || '';
            else if (desc.includes('clase')) clase = d.datoTxt || '';
            else if (desc.includes('registro')) registro = d.datoTxt || '';
            else if (desc.includes('resolución') || desc.includes('resolucion')) resolucion = d.datoTxt || '';
        });

        var collapseId = 'siga-detail-' + idx;

        // Header row (always visible)
        html += '<div class="impi-result-card siga-card">' +
            '<div class="impi-result-number">#' + (idx + 1) + '</div>' +
            '<div class="impi-result-info" style="width:100%">' +
                '<div class="siga-card-toggle" onclick="toggleSigaDetail(\'' + collapseId + '\', this)" role="button" tabindex="0">' +
                    '<div class="siga-card-summary">' +
                        '<div class="impi-result-title">' + san(denominacion || 'Ficha #' + ficha.fichaId) + '</div>' +
                        '<div class="siga-card-header">' +
                            '<span class="siga-badge-gaceta">' + san(ficha.gaceta || '') + '</span>' +
                            '<span class="siga-badge-seccion">' + san(ficha.seccion || '') + '</span>' +
                        '</div>' +
                        '<div class="impi-result-meta">' +
                            (resolucion ? '<span><strong>Resolución:</strong> ' + san(resolucion) + '</span>' : '') +
                            (registro ? '<span><strong>Registro:</strong> ' + san(registro) + '</span>' : '') +
                            (clase ? '<span><strong>Clase:</strong> ' + san(clase) + '</span>' : '') +
                            '<span><strong>Ejemplar:</strong> ' + san(ficha.ejemplar || '') + '</span>' +
                        '</div>' +
                    '</div>' +
                    '<span class="siga-chevron">&#9660;</span>' +
                '</div>' +
                // Collapsible detail section
                '<div id="' + collapseId + '" class="siga-detail-collapse">' +
                    '<div class="siga-detail-content">' +
                        // Publication info
                        '<div class="siga-detail-section">' +
                            '<div class="siga-detail-heading">Datos de publicación</div>' +
                            '<table class="siga-detail-table">' +
                                '<tr><td class="siga-detail-label">Gaceta</td><td>' + san(ficha.gaceta || '-') + '</td></tr>' +
                                '<tr><td class="siga-detail-label">Sección</td><td>' + san(ficha.seccion || '-') + '</td></tr>' +
                                '<tr><td class="siga-detail-label">Ejemplar</td><td>' + san(ficha.ejemplar || '-') + '</td></tr>' +
                                '<tr><td class="siga-detail-label">Fecha de publicación</td><td>' + san(ficha.fechaPuestaCirculacion || '-') + '</td></tr>' +
                                '<tr><td class="siga-detail-label">Área</td><td>' + san(ficha.areaId === 1 ? 'Patentes' : ficha.areaId === 2 ? 'Marcas' : ficha.areaId === 3 ? 'Protección a la PI' : String(ficha.areaId || '-')) + '</td></tr>' +
                            '</table>' +
                        '</div>' +
                        // All datos from the ficha
                        '<div class="siga-detail-section">' +
                            '<div class="siga-detail-heading">Datos de la ficha</div>' +
                            '<table class="siga-detail-table">' +
                                datos.sort(function(a, b) { return (a.orden || 0) - (b.orden || 0); }).map(function(d) {
                                    return '<tr><td class="siga-detail-label">' + san(d.descripcion || '') + '</td><td>' + san(d.datoTxt || '-') + '</td></tr>';
                                }).join('') +
                            '</table>' +
                        '</div>' +
                        (ficha.imagen ? '<div class="siga-detail-section"><div class="siga-detail-heading">Imagen</div><div class="siga-detail-img-wrap" id="siga-img-' + idx + '"><button class="btn-sm" onclick="cargarImagenSIGA(' + (Number(ficha.fichaId) || 0) + ', ' + idx + ')">Cargar imagen</button></div></div>' : '') +
                    '</div>' +
                '</div>' +
            '</div>' +
        '</div>';
    });

    list.innerHTML = html;
}

function toggleSigaDetail(id, toggleEl) {
    var el = document.getElementById(id);
    if (!el) return;
    var isOpen = el.classList.toggle('open');
    var chevron = toggleEl.querySelector('.siga-chevron');
    if (chevron) chevron.classList.toggle('open', isOpen);
}

async function cargarImagenSIGA(fichaId, idx) {
    var wrap = document.getElementById('siga-img-' + idx);
    if (!wrap) return;
    wrap.innerHTML = '<span class="siga-detail-loading">Cargando imagen...</span>';
    try {
        var data = await proxyFetch('/siga/ficha', {
            method: 'POST',
            body: JSON.stringify({ id: fichaId, reCaptchaToken: '' })
        });
        // La imagen llega del IMPI en base64: solo se usa si de verdad lo es,
        // para que una respuesta rara no pueda romper el atributo src.
        var b64 = data && data.data && typeof data.data.imagen === 'string' ? data.data.imagen.replace(/\s+/g, '') : '';
        if (b64 && /^[A-Za-z0-9+/]+=*$/.test(b64)) {
            wrap.innerHTML = '<img src="data:image/png;base64,' + b64 + '" alt="Imagen de marca" class="siga-detail-img" />';
        } else {
            wrap.innerHTML = '<span class="siga-detail-no-img">Imagen no disponible</span>';
        }
    } catch (e) {
        wrap.innerHTML = '<span class="siga-detail-no-img">Error al cargar imagen</span>';
    }
}

function limpiarFormularioSIGA() {
    document.getElementById('siga-query').value = '';
    document.getElementById('siga-area').value = '2';
    document.getElementById('siga-fecha-desde').value = '';
    document.getElementById('siga-fecha-hasta').value = '';
    document.getElementById('siga-results-section').style.display = 'none';
    sigaState.results = [];
}

// ==================== BÚSQUEDAS GUARDADAS (TODAS LAS HERRAMIENTAS) ====================

// Estado global de búsquedas guardadas (todas las herramientas)
var savedSearchesState = {
    searches: [] // { id, tool: 'siga'|'marcia'|'marcanet', query, label, ... }
};

// Helper: acceder al store sigaGuardadas de IndexedDB (usado para todas las herramientas)
function sigaDB(mode) {
    var tx = db.transaction(['sigaGuardadas'], mode);
    return tx.objectStore('sigaGuardadas');
}

async function cargarBusquedasGuardadas() {
    if (!db) return;
    return new Promise(function(resolve) {
        var store = sigaDB('readonly');
        var req = store.getAll();
        req.onsuccess = function() {
            var all = req.result || [];
            // Separar por herramienta
            sigaState.savedSearches = all.filter(function(s) { return !s.tool || s.tool === 'siga'; });
            savedSearchesState.searches = all;
            renderizarBusquedasGuardadas();
            resolve();
        };
        req.onerror = function() { resolve(); };
    });
}

// Guardar búsqueda genérica
function guardarBusqueda(tool, searchData) {
    if (!db) return;

    // Evitar duplicados
    var existe = savedSearchesState.searches.some(function(s) {
        return (s.tool || 'siga') === tool && s.query === searchData.query && (s.subtype || '') === (searchData.subtype || '');
    });
    if (existe) {
        mostrarToast('Esta búsqueda ya está guardada', 'warning');
        return;
    }

    var saved = Object.assign({
        tool: tool,
        fechaGuardado: new Date().toISOString(),
        lastChecked: new Date().toISOString(),
        newCount: 0,
        newFichas: []
    }, searchData);

    saved.fechaCreacion = saved.fechaCreacion || new Date().toISOString();
    saved.fechaActualizacion = new Date().toISOString();
    var store = sigaDB('readwrite');
    var req = store.add(saved);
    req.onsuccess = function() {
        saved.id = req.result;
        savedSearchesState.searches.push(saved);
        if (tool === 'siga') sigaState.savedSearches.push(saved);
        renderizarBusquedasGuardadas();
        mostrarToast('Búsqueda guardada.', 'success');
        if (typeof marcarYSincronizar === 'function') {
            marcarYSincronizar().catch(function() {});
        }
    };
    req.onerror = function() {
        console.error('Error guardando búsqueda:', req.error);
        mostrarToast('No se pudo guardar la búsqueda: ' + ((req.error && req.error.message) || 'error de almacenamiento'), 'error');
    };
}

function guardarBusquedaSIGA() {
    if (!db || !sigaState.currentQuery) return;

    var q = sigaState.currentQuery;
    // Evitar duplicados (legacy check)
    var existe = sigaState.savedSearches.some(function(s) {
        return s.query === q.Busqueda && s.area === q.IdArea;
    });
    if (existe) {
        mostrarToast('Esta búsqueda ya está guardada', 'warning');
        return;
    }

    // Generar hash de fichaIds actuales para detectar cambios después
    var fichaIds = sigaState.results.map(function(f) { return f.fichaId; }).sort();

    var saved = {
        tool: 'siga',
        query: q.Busqueda,
        area: q.IdArea,
        fechaDesde: q.FechaDesde || '',
        fechaHasta: q.FechaHasta || '',
        label: q.Busqueda + (q.IdArea === '1' ? ' (Patentes)' : q.IdArea === '3' ? ' (PI)' : ' (Marcas)'),
        fechaGuardado: new Date().toISOString(),
        lastChecked: new Date().toISOString(),
        lastResultCount: sigaState.results.length,
        lastFichaIds: fichaIds,
        newCount: 0,
        newFichas: []
    };

    saved.fechaCreacion = saved.fechaGuardado;
    saved.fechaActualizacion = saved.fechaGuardado;
    var store = sigaDB('readwrite');
    var req = store.add(saved);
    req.onsuccess = function() {
        saved.id = req.result;
        sigaState.savedSearches.push(saved);
        savedSearchesState.searches.push(saved);
        renderizarBusquedasGuardadas();
        mostrarToast('Búsqueda guardada. Se verificará automáticamente.', 'success');
        if (typeof marcarYSincronizar === 'function') {
            marcarYSincronizar().catch(function() {});
        }
    };
    req.onerror = function() {
        console.error('Error guardando búsqueda SIGA:', req.error);
        mostrarToast('No se pudo guardar la búsqueda: ' + ((req.error && req.error.message) || 'error de almacenamiento'), 'error');
    };
}

// Guardar búsqueda MARCia
function guardarBusquedaMARCia() {
    if (!db || marciaState.results.length === 0) return;
    // La imagen no se guarda, así que una búsqueda por logotipo no se podría repetir.
    if (marciaState.busquedaLogo) { mostrarToast('Las búsquedas por logotipo no se guardan: la imagen no se conserva.', 'warning'); return; }
    var query = '';
    if (marciaState.searchMode === 'rapida') {
        query = (document.getElementById('marcia-query').value || '').trim();
    } else {
        query = terminoActualMARCia();
    }
    if (!query) { mostrarToast('No se pudo determinar el término de búsqueda', 'warning'); return; }

    guardarBusqueda('marcia', {
        query: query,
        subtype: marciaState.searchMode,
        // Una búsqueda avanzada no se puede reconstruir desde un solo término,
        // así que se guarda la consulta completa para poder reejecutarla.
        payload: marciaState.lastPayload || null,
        label: query + ' (Marcas)',
        lastResultCount: marciaState.totalResults || marciaState.results.length,
        // Los ids son las claves de Marcanet 2.0 (tipo-año-expediente).
        lastResultIds: marciaState.results.slice(0, 100).map(function(r) { return r.id || ''; }).filter(Boolean).sort(),
        idsMcn2: true
    });
}

// Guardar búsqueda Marcanet
function guardarBusquedaMarcanet() {
    if (!db || marcanetState.results.length === 0) return;
    var mode = marcanetState.searchMode;
    var query = '';
    var inputMap = { fonetica: 'mcn-denominacion', expediente: 'mcn-num-expediente', registro: 'mcn-num-registro', titular: 'mcn-titular' };
    query = (document.getElementById(inputMap[mode]) || {}).value || '';
    query = query.trim();
    if (!query) { mostrarToast('No se pudo determinar el término de búsqueda', 'warning'); return; }

    var modeLabels = { fonetica: 'Fonética', expediente: 'Expediente', registro: 'Registro', titular: 'Titular' };
    var unico = (mode === 'expediente' || mode === 'registro') && marcanetState.results.length === 1 ? marcanetState.results[0] : null;
    guardarBusqueda('marcanet', {
        query: query,
        subtype: mode,
        clase: mode === 'fonetica' ? ((document.getElementById('mcn-clase') || {}).value || '') : '',
        label: query + ' (' + modeLabels[mode] + ')',
        lastResultCount: marcanetState.total || marcanetState.results.length,
        lastResultIds: marcanetState.results.slice(0, 100).map(claveMcn2).filter(Boolean).sort(),
        idsMcn2: true,
        // Un expediente o registro se vigila por su estatus, como una marca.
        lastStatus: unico ? situacionMcn2(unico) : '',
        expiryDate: unico ? fechaCortaMcn2(unico.vigencia) : '',
        estatusMcn2: !!unico
    });
}

function eliminarBusquedaGuardada(id) {
    if (!db) return;
    var store = sigaDB('readwrite');
    var req = store.delete(id);
    sigaState.savedSearches = sigaState.savedSearches.filter(function(s) { return s.id !== id; });
    savedSearchesState.searches = savedSearchesState.searches.filter(function(s) { return s.id !== id; });
    renderizarBusquedasGuardadas();
    req.onsuccess = function() {
        if (typeof marcarYSincronizar === 'function') {
            marcarYSincronizar().catch(function() {});
        }
    };
    req.onerror = function() {
        console.error('Error eliminando búsqueda guardada:', req.error);
        mostrarToast('No se pudo eliminar la búsqueda guardada', 'error');
    };
}

function renderizarBusquedasGuardadas() {
    var section = document.getElementById('siga-saved-section');
    var list = document.getElementById('siga-saved-list');
    if (!section || !list) return;

    var allSearches = savedSearchesState.searches;
    if (allSearches.length === 0) {
        section.style.display = 'none';
        actualizarBotonesGuardar();
        actualizarBotonVigilar();
        return;
    }

    section.style.display = '';
    var html = '';

    var toolIcons = { siga: '📰', marcia: '🔍', marcanet: '📋' };
    var toolColors = { siga: '#e67e22', marcia: '#3498db', marcanet: '#27ae60' };

    allSearches.forEach(function(s) {
        var tool = s.tool || 'siga';
        var toolLabel = tool.toUpperCase();
        if (tool === 'siga') {
            var areaLabel = s.area === '1' ? 'Patentes' : s.area === '3' ? 'Protección PI' : 'Marcas';
            toolLabel = 'SIGA · ' + areaLabel;
        } else if (tool === 'marcanet' && s.subtype) {
            var subtypeLabels = { fonetica: 'Fonética', expediente: 'Expediente', registro: 'Registro', titular: 'Titular' };
            toolLabel = 'Marcanet 2.0 · ' + (subtypeLabels[s.subtype] || s.subtype);
        } else if (tool === 'marcia') {
            toolLabel = s.subtype === 'marca' ? 'Marcanet 2.0 · Marca vigilada' : 'Marcanet 2.0 · Marcas';
        }

        var fechaCheck = s.lastChecked ? new Date(s.lastChecked).toLocaleDateString('es-MX', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : 'Nunca';
        var hasNew = s.newCount > 0;
        var cambio = s.statusChange || null;
        var vence = avisoVencimiento(s);
        var destacar = hasNew || cambio || (vence && vence.urgente);

        // Una marca vigilada muestra su denominación y su estatus, no un
        // conteo de resultados que siempre sería 1.
        var esVigilancia = s.subtype === 'marca' || s.subtype === 'expediente' || s.subtype === 'registro';
        // En una marca vigilada el label es la denominación, que dice más que
        // el número. En Marcanet el label solo repite lo que ya dice la etiqueta.
        var titulo = (s.subtype === 'marca' && s.label) ? s.label : s.query;
        var detalle = esVigilancia
            ? (s.lastStatus ? san(s.lastStatus) : 'Sin estatus aún')
            : (s.lastResultCount || 0) + ' resultado' + ((s.lastResultCount || 0) !== 1 ? 's' : '');

        html += '<div class="siga-saved-item' + (destacar ? ' siga-saved-has-new' : '') + '">' +
            '<div class="siga-saved-info">' +
                '<div class="siga-saved-query">' +
                    (esVigilancia ? '👁️' : (toolIcons[tool] || '')) + ' ' + san(titulo) +
                    (hasNew ? ' <span class="siga-new-badge">' + s.newCount + ' nueva' + (s.newCount > 1 ? 's' : '') + '</span>' : '') +
                    (cambio ? ' <span class="siga-status-badge" title="' + attr(cambio.de + ' → ' + cambio.a) + '">Cambió de estatus</span>' : '') +
                    (vence ? ' <span class="siga-expiry-badge' + (vence.urgente ? ' urgente' : '') + '">' + san(vence.texto) + '</span>' : '') +
                '</div>' +
                '<div class="siga-saved-meta">' +
                    '<span class="siga-badge-gaceta" style="background:' + (toolColors[tool] || '#888') + ';color:#fff">' + san(toolLabel) + '</span>' +
                    '<span>' + detalle + '</span>' +
                    '<span>Revisado: ' + fechaCheck + '</span>' +
                '</div>' +
            '</div>' +
            '<div class="siga-saved-actions">' +
                '<button class="btn btn-sm btn-primary" onclick="ejecutarBusquedaGuardada(' + s.id + ')" title="' + (esVigilancia ? 'Ver expediente' : 'Buscar ahora') + '">🔍</button>' +
                '<button class="btn btn-sm btn-secondary" onclick="verificarBusquedaGuardadaManual(' + s.id + ')" title="Verificar actualizaciones">🔄</button>' +
                '<button class="btn btn-sm btn-danger" onclick="eliminarBusquedaGuardada(' + s.id + ')" title="Eliminar">✕</button>' +
            '</div>' +
        '</div>';
    });
    list.innerHTML = html;

    // Badge global: novedades de las tres herramientas, más los cambios de
    // estatus y las vigencias urgentes de lo que se está vigilando.
    var totalNew = allSearches.reduce(function(sum, s) {
        var n = s.newCount || 0;
        if (s.statusChange) n += 1;
        var v = avisoVencimiento(s);
        if (v && v.urgente) n += 1;
        return sum + n;
    }, 0);
    var badge = document.getElementById('siga-updates-badge');
    if (badge) {
        badge.style.display = totalNew > 0 ? '' : 'none';
        badge.textContent = totalNew;
    }

    // Actualizar badge en el tab de SIGA
    actualizarTabBadge(totalNew);

    // Mostrar/ocultar botones de guardar y vigilar según estado actual
    actualizarBotonesGuardar();
    actualizarBotonVigilar();
}

function actualizarTabBadge(count) {
    var tab = document.querySelector('[data-impi-tab="siga"]');
    if (!tab) return;
    var existing = tab.querySelector('.siga-tab-badge');
    if (count > 0) {
        if (!existing) {
            existing = document.createElement('span');
            existing.className = 'siga-tab-badge';
            tab.appendChild(existing);
        }
        existing.textContent = count;
    } else if (existing) {
        existing.remove();
    }
}

function ejecutarBusquedaGuardada(id) {
    var saved = savedSearchesState.searches.find(function(s) { return s.id === id; });
    if (!saved) return;

    var tool = saved.tool || 'siga';

    // Limpiar las novedades ya vistas
    if (saved.newCount > 0 || saved.statusChange) {
        saved.newCount = 0;
        saved.newFichas = [];
        saved.newResultIds = [];
        delete saved.statusChange;
        actualizarBusquedaEnDB(saved);
        renderizarBusquedasGuardadas();
    }

    // Una marca vigilada abre su expediente, no una búsqueda.
    if (tool === 'marcia' && saved.subtype === 'marca') {
        cambiarTabIMPI('marcia');
        abrirMarcaVigilada(saved);
        return;
    }

    if (tool === 'siga') {
        cambiarTabIMPI('siga');
        document.getElementById('siga-query').value = saved.query;
        document.getElementById('siga-area').value = saved.area || '2';
        document.getElementById('siga-fecha-desde').value = saved.fechaDesde || '';
        document.getElementById('siga-fecha-hasta').value = saved.fechaHasta || '';
        buscarSIGA();
    } else if (tool === 'marcia') {
        cambiarTabIMPI('marcia');
        if (saved.subtype === 'avanzada') {
            toggleMarciaSearchMode('avanzada');
            // El formulario avanzado puede estar vacío o con otros criterios:
            // se reejecuta con la consulta guardada (las de MARCia se convierten).
            if (saved.payload) {
                buscarMARCia({ payload: saved.payload });
            } else {
                // Búsquedas guardadas antes de que se almacenara el payload.
                mostrarToast('Esta búsqueda avanzada se guardó sin sus criterios. Vuelve a capturarlos y guárdala de nuevo.', 'warning');
            }
        } else {
            toggleMarciaSearchMode('rapida');
            document.getElementById('marcia-query').value = saved.query;
            buscarMARCia();
        }
    } else if (tool === 'marcanet') {
        cambiarTabIMPI('marcanet');
        var mode = saved.subtype || 'fonetica';
        toggleMarcanetMode(mode);
        var inputMap = { fonetica: 'mcn-denominacion', expediente: 'mcn-num-expediente', registro: 'mcn-num-registro', titular: 'mcn-titular' };
        var input = document.getElementById(inputMap[mode]);
        if (input) input.value = saved.query;
        if (mode === 'fonetica' && saved.clase) {
            var claseInput = document.getElementById('mcn-clase');
            if (claseInput) claseInput.value = saved.clase;
        }
        buscarMarcanet();
    }
}

// Abre el expediente de una marca vigilada. Las que se vigilaban con MARCia
// tienen un id de MARCia: se busca su clave en Marcanet 2.0 por el número de
// expediente (sin gastar búsquedas) y se guarda para la próxima vez.
async function abrirMarcaVigilada(saved) {
    if (deClaveMcn2(saved.markId)) { verDetalleMARCia(saved.markId); return; }
    mostrarCargandoIMPI();
    try {
        var clave = await claveDeMarcaVigilada(saved);
        if (!clave) {
            mostrarToast('No encontré esta marca en Marcanet 2.0. Elimínala y vuelve a vigilarla desde su expediente.', 'warning');
            return;
        }
        actualizarBusquedaEnDB(saved);
        verDetalleMARCia(clave);
    } catch (e) {
        mostrarToast('Error al abrir la marca: ' + e.message, 'error');
    } finally {
        ocultarCargandoIMPI();
    }
}

/** La clave de Marcanet 2.0 de una marca vigilada; la de MARCia se convierte y se anota en saved. */
async function claveDeMarcaVigilada(saved) {
    if (deClaveMcn2(saved.markId)) return saved.markId;
    // MARCia: «RM» + año + expediente de 8 dígitos; si no, el número guardado.
    var m = /^[A-Z]{2}\d{4}(\d{6,8})$/.exec(String(saved.markId || ''));
    var expediente = m ? String(Number(m[1])) : String(saved.query || '').replace(/\D/g, '');
    var r = await buscarClaveMcn2(expediente, '');
    if (!r) return null;
    saved.markIdMarcia = saved.markId || '';
    saved.markId = claveMcn2(r);
    return saved.markId;
}

// ==================== VIGILANCIA: HELPERS ====================

// El IMPI entrega las fechas como DD/MM/YYYY, a veces sin cero a la izquierda.
function parsearFechaIMPI(txt) {
    var m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(String(txt || '').trim());
    if (!m) return null;
    var d = new Date(Number(m[3]), Number(m[2]) - 1, Number(m[1]));
    if (isNaN(d.getTime()) || d.getDate() !== Number(m[1])) return null;
    return d;
}

function diasHasta(fecha) {
    if (!fecha) return null;
    var hoy = new Date(); hoy.setHours(0, 0, 0, 0);
    var f = new Date(fecha.getTime()); f.setHours(0, 0, 0, 0);
    return Math.round((f - hoy) / 86400000);
}

// Nombre para mostrar en avisos. El mismo término puede estar guardado en
// varias herramientas, y el label ya trae la que corresponde.
function nombreBusqueda(saved) {
    return saved.label || saved.query || 'búsqueda sin nombre';
}

// Ventana de aviso para la vigencia de una marca vigilada.
var DIAS_AVISO_VENCIMIENTO = 180;
var DIAS_VENCIMIENTO_URGENTE = 30;

// Devuelve el aviso de vigencia de una marca vigilada, o null si no aplica.
function avisoVencimiento(saved) {
    var fecha = parsearFechaIMPI(saved.expiryDate);
    if (!fecha) return null;
    var dias = diasHasta(fecha);
    if (dias === null) return null;
    if (dias < 0) return { texto: 'Vencida', urgente: true, dias: dias };
    if (dias > DIAS_AVISO_VENCIMIENTO) return null;
    return {
        texto: dias === 0 ? 'Vence hoy' : 'Vence en ' + dias + ' día' + (dias !== 1 ? 's' : ''),
        urgente: dias <= DIAS_VENCIMIENTO_URGENTE,
        dias: dias
    };
}

// Ejecuta una búsqueda sin tocar el estado visible (marciaState), para que el
// monitoreo no pise lo que el usuario tiene en pantalla: la primera página,
// de 100.
async function buscarMARCiaEnSegundoPlano(consulta) {
    var data = await proxyFetch('/marcanet2/simple', {
        method: 'POST',
        body: JSON.stringify(Object.assign({}, consulta, { pagina: 1, porPagina: MARCIA_EXPORT_PAGE_SIZE }))
    });
    return { total: data.total || 0, resultados: data.results || [] };
}

/** El estatus y la vigencia de una clave (para la cartera y la vigilancia; no gasta búsquedas). */
async function obtenerMarcaEnSegundoPlano(clave) {
    var k = deClaveMcn2(clave);
    if (!k) return null;
    var data = await proxyFetch('/marcanet2/detalles', { method: 'POST', body: JSON.stringify({ claves: [k] }) });
    return ((data && data.results) || [])[0] || null;
}

// Lo que se anota de una marca vigilada, a partir de su registro de Marcanet 2.0.
function extraerEstadoMarca(data) {
    var r = (data && typeof data === 'object') ? data : {};
    return {
        title: r.denominacion || '',
        status: Number(r.e) > 0 ? situacionMcn2(r) : '',
        expiry: fechaCortaMcn2(r.vigencia),
        applicationNumber: Number(r.e) > 0 ? String(r.e) : '',
        registrationNumber: Number(r.registro) > 0 ? String(r.registro) : ''
    };
}

// Acumula las novedades hasta que el usuario abra la búsqueda (ahí se limpian).
// Si ayer aparecieron 3 resultados nuevos y hoy 2, y no ha visto ninguno, son 5
// sin ver: pisando el conteo el badge diría 2 y los 3 de ayer se perderían.
function acumularNovedades(saved, nuevas, campo) {
    if (nuevas.length === 0) return;
    var previas = saved[campo] || [];
    var sumadas = previas.concat(nuevas.filter(function(i) { return previas.indexOf(i) < 0; }));
    saved[campo] = sumadas;
    saved.newCount = sumadas.length;
}

// Compara el conjunto de ids actual contra el guardado y registra las
// novedades. baseComparable indica si los ids guardados se capturaron de la
// misma forma que los recién traídos; si no, esta pasada solo re-toma la línea
// base (comparar una página de 50 contra una de 100 daría falsos positivos).
function compararIdsGuardados(saved, idsActuales, baseComparable) {
    // Se compara contra el mismo recorte que se guarda. Si se comparara la
    // lista completa contra una línea base truncada, todo lo que cayera fuera
    // del tope aparecería como nuevo en cada revisión, para siempre.
    var actuales = idsActuales.slice(0, MAX_IDS_VIGILADOS);

    var previos = {};
    (saved.lastResultIds || []).forEach(function(i) { previos[i] = true; });
    var nuevas = baseComparable
        ? actuales.filter(function(i) { return !previos[i]; })
        : [];

    saved.lastResultIds = actuales;
    saved.idsBase = 'monitor';

    acumularNovedades(saved, nuevas, 'newResultIds');
    return nuevas.length;
}

// Registra un cambio de estatus sobre una marca o expediente vigilado. La
// primera revisión con Marcanet 2.0 solo anota el estatus: sus nombres son
// otros que los de MARCia, y compararlos daría un cambio que no ocurrió.
function registrarCambioEstatus(saved, estatusNuevo, vencimiento) {
    if (vencimiento) saved.expiryDate = vencimiento;
    if (!saved.estatusMcn2) {
        saved.estatusMcn2 = true;
        if (estatusNuevo) saved.lastStatus = estatusNuevo;
        return false;
    }
    var previo = saved.lastStatus || '';
    saved.lastStatus = estatusNuevo || previo;
    if (!previo || !estatusNuevo || previo === estatusNuevo) return false;
    saved.statusChange = { de: previo, a: estatusNuevo, fecha: new Date().toISOString() };
    return true;
}

// ==================== VIGILANCIA: VERIFICADORES POR HERRAMIENTA ====================

async function verificarGuardadaSIGA(saved) {
    var data = await proxyFetch('/siga/search', {
        method: 'POST',
        body: JSON.stringify({
            Busqueda: saved.query,
            IdArea: saved.area,
            IdGaceta: [],
            FechaDesde: saved.fechaDesde || '',
            FechaHasta: saved.fechaHasta || ''
        })
    });
    if (!data.successed) return null;

    var fichas = data.data || [];
    var currentIds = fichas.map(function(f) { return f.fichaId; }).sort();
    var previos = {};
    (saved.lastFichaIds || []).forEach(function(i) { previos[i] = true; });
    var nuevas = currentIds.filter(function(i) { return !previos[i]; });

    saved.lastResultCount = fichas.length;
    saved.lastFichaIds = currentIds;
    acumularNovedades(saved, nuevas, 'newFichas');
    return { total: fichas.length, nuevas: nuevas.length, cambioEstatus: false };
}

function payloadDeBusquedaGuardada(saved) {
    if (saved.payload) return saved.payload;
    if (!saved.query) return null;
    return { _type: 'mcn2', consulta: { texto: saved.query } };
}

async function verificarGuardadaMARCia(saved) {
    var consulta = consultaDesdePayload(payloadDeBusquedaGuardada(saved));
    if (!consulta) return null;

    var r = await buscarMARCiaEnSegundoPlano(consulta);
    var ids = r.resultados.map(claveMcn2).filter(Boolean).sort();

    // Los ids que se guardaron con MARCia no se parecen a las claves de
    // Marcanet 2.0: la primera revisión solo toma la línea base.
    var nuevas = compararIdsGuardados(saved, ids, saved.idsBase === 'monitor' && !!saved.idsMcn2);
    saved.idsMcn2 = true;
    saved.lastResultCount = r.total;
    return { total: r.total, nuevas: nuevas, cambioEstatus: false };
}

// Vigilancia de una marca concreta: interesa el cambio de estatus y la
// vigencia, no la aparición de resultados nuevos.
async function verificarMarcaVigilada(saved) {
    if (!saved.markId) return null;
    var clave = await claveDeMarcaVigilada(saved);
    if (!clave) return null;
    var data = await obtenerMarcaEnSegundoPlano(clave);
    var info = extraerEstadoMarca(data);
    if (!info.status && !info.expiry) return null;

    var cambio = registrarCambioEstatus(saved, info.status, info.expiry);
    if (info.title) saved.label = info.title;
    saved.lastResultCount = 1;
    return { total: 1, nuevas: 0, cambioEstatus: cambio };
}

async function verificarGuardadaMarcanet(saved) {
    var mode = saved.subtype || 'fonetica';

    // Expediente y registro: se vigila el estatus y la vigencia, como una
    // marca. Se buscan por número exacto, que no gasta búsquedas.
    if (mode === 'expediente' || mode === 'registro') {
        var r = await buscarClaveMcn2(mode === 'expediente' ? saved.query : '', mode === 'registro' ? saved.query : '');
        if (!r) return null;
        var cambio = registrarCambioEstatus(saved, situacionMcn2(r), fechaCortaMcn2(r.vigencia));
        saved.lastResultCount = 1;
        return { total: 1, nuevas: 0, cambioEstatus: cambio };
    }

    var data;
    if (mode === 'titular') {
        data = await proxyFetch('/marcanet2/simple', {
            method: 'POST', body: JSON.stringify({ titular: saved.query, pagina: 1, porPagina: 100 })
        });
    } else {
        data = await marcanetFonetica(saved.query, saved.clase || '');
    }

    var resultados = data.results || [];
    var ids = resultados.map(claveMcn2).filter(Boolean).sort();

    // La fonética trae la lista completa (hasta 300) y el titular, sus 100
    // primeras: comparables con lo guardado, salvo lo que se guardó con el
    // Marcanet anterior (números de expediente), que solo toma la línea base.
    var nuevas = compararIdsGuardados(saved, ids, !!saved.idsMcn2);
    saved.idsMcn2 = true;
    saved.lastResultCount = data.total || resultados.length;
    return { total: data.total || resultados.length, nuevas: nuevas, cambioEstatus: false };
}

// Verifica una búsqueda guardada de cualquier herramienta.
// Devuelve { total, nuevas, cambioEstatus } o null si no se pudo verificar.
async function verificarBusquedaGuardada(id) {
    var saved = savedSearchesState.searches.find(function(s) { return s.id === id; });
    if (!saved) return null;

    var tool = saved.tool || 'siga';
    // Revisar lo guardado no gasta búsquedas, pero necesita el pase del proxy.
    await autorizarBusquedaIMPI({}, 'vigilancia');
    try {
        var resultado;
        if (tool === 'siga') {
            resultado = await verificarGuardadaSIGA(saved);
        } else if (tool === 'marcia') {
            resultado = saved.subtype === 'marca'
                ? await verificarMarcaVigilada(saved)
                : await verificarGuardadaMARCia(saved);
        } else if (tool === 'marcanet') {
            resultado = await verificarGuardadaMarcanet(saved);
        } else {
            return null;
        }
        if (!resultado) return null;

        saved.lastChecked = new Date().toISOString();
        actualizarBusquedaEnDB(saved);
        renderizarBusquedasGuardadas();
        return resultado;
    } catch (e) {
        console.error('Error verificando búsqueda guardada:', e);
        return null;
    }
}

// Verificación manual desde el botón 🔄: además de actualizar, avisa el
// resultado, porque sin feedback parece que no hizo nada.
async function verificarBusquedaGuardadaManual(id) {
    var saved = savedSearchesState.searches.find(function(s) { return s.id === id; });
    if (!saved) return;

    mostrarCargandoIMPI();
    var resultado;
    try {
        resultado = await verificarBusquedaGuardada(id);
    } finally {
        ocultarCargandoIMPI();
    }

    if (!resultado) {
        mostrarToast('No se pudo verificar "' + nombreBusqueda(saved) + '" en este momento', 'warning');
    } else if (resultado.cambioEstatus) {
        mostrarToast('Cambio de estatus en "' + nombreBusqueda(saved) + '": ' +
            saved.statusChange.de + ' → ' + saved.statusChange.a, 'info');
    } else if (resultado.nuevas > 0) {
        mostrarToast(resultado.nuevas + ' resultado' + (resultado.nuevas > 1 ? 's nuevos' : ' nuevo') +
            ' en "' + nombreBusqueda(saved) + '"', 'info');
    } else {
        mostrarToast('Sin novedades en "' + nombreBusqueda(saved) + '"', 'success');
    }
}

function actualizarBusquedaEnDB(saved) {
    if (!db) return;
    saved.fechaActualizacion = new Date().toISOString();
    var store = sigaDB('readwrite');
    var req = store.put(saved);
    req.onsuccess = function() {
        // Propagar a otros dispositivos: las novedades detectadas por el
        // auto-monitor (newCount, newFichas, lastFichaIds) no son útiles si
        // se quedan locales. marcarYSincronizar marca pendiente y dispara
        // sync en background si hay premium.
        if (typeof marcarYSincronizar === 'function') {
            marcarYSincronizar().catch(function() { /* sync se reintenta solo */ });
        }
    };
}

// Cuántas búsquedas guardadas se revisan por día. Acota el trabajo contra los
// servidores del IMPI y el tiempo de arranque de la app.
var MAX_AUTOCHECK_POR_DIA = 12;

// Cuántos identificadores de resultados se conservan como línea base para
// detectar novedades. Debe ser >= a lo que trae una revisión.
var MAX_IDS_VIGILADOS = 200;

// Auto-check: verificar todas las búsquedas guardadas (máximo 1 vez al día).
// Cubre SIGA y Marcanet 2.0, incluidas las marcas y expedientes vigilados.
async function autoCheckBusquedasGuardadas() {
    if (!db || savedSearchesState.searches.length === 0) return;
    if (!getProxyUrl()) return;

    // Revisar si ya se verificó hoy
    var lastCheck = localStorage.getItem('siga_last_auto_check');
    var today = new Date().toDateString();
    if (lastCheck === today) return;

    localStorage.setItem('siga_last_auto_check', today);

    // Cada búsqueda cuesta dos o tres peticiones al IMPI (permiso y búsqueda),
    // así que con muchas guardadas el arranque se volvía pesado.
    // Se revisa un lote por día, empezando por lo más olvidado: en unos días
    // todas quedan al corriente y ninguna se queda sin revisar nunca.
    // Se ordena por el último intento, no por la última revisión exitosa: si
    // una búsqueda falla siempre, su lastChecked no avanzaría y acapararía el
    // lote todos los días, dejando a las demás sin revisar nunca.
    var ultimoIntento = function(s) {
        var a = s.lastChecked ? new Date(s.lastChecked).getTime() : 0;
        var b = s.lastCheckAttempt ? new Date(s.lastCheckAttempt).getTime() : 0;
        return Math.max(a, b);
    };
    var pendientes = savedSearchesState.searches.slice()
        .sort(function(a, b) { return ultimoIntento(a) - ultimoIntento(b); })
        .slice(0, MAX_AUTOCHECK_POR_DIA);
    var totalNuevas = 0;
    var conNovedades = [];
    var conCambioEstatus = [];

    for (var i = 0; i < pendientes.length; i++) {
        var result = await verificarBusquedaGuardada(pendientes[i].id);
        if (result) {
            if (result.nuevas > 0) {
                totalNuevas += result.nuevas;
                conNovedades.push(nombreBusqueda(pendientes[i]));
            }
            if (result.cambioEstatus) conCambioEstatus.push(nombreBusqueda(pendientes[i]));
        } else {
            // Falló: se anota el intento para que ceda su turno mañana en vez
            // de acaparar el lote indefinidamente.
            var fallida = savedSearchesState.searches.find(function(s) { return s.id === pendientes[i].id; });
            if (fallida) {
                fallida.lastCheckAttempt = new Date().toISOString();
                actualizarBusquedaEnDB(fallida);
            }
        }
        // Pequeña pausa entre requests para no saturar
        if (i < pendientes.length - 1) {
            await new Promise(function(r) { setTimeout(r, 500); });
        }
    }

    var avisos = [];
    if (totalNuevas > 0) {
        avisos.push(totalNuevas + ' resultado' + (totalNuevas > 1 ? 's nuevos' : ' nuevo') +
            ' en: ' + conNovedades.join(', '));
    }
    if (conCambioEstatus.length > 0) {
        avisos.push('Cambio de estatus en: ' + conCambioEstatus.join(', '));
    }

    // Vigencias próximas de las marcas vigiladas.
    var porVencer = savedSearchesState.searches
        .map(function(s) {
            var aviso = avisoVencimiento(s);
            return aviso ? nombreBusqueda(s) + ' (' + aviso.texto.toLowerCase() + ')' : null;
        })
        .filter(Boolean);
    if (porVencer.length > 0) avisos.push('Vigencia: ' + porVencer.join(', '));

    if (avisos.length > 0) mostrarToast(avisos.join(' · '), 'info');
}

// ==================== BUSCAR EN LAS 3 HERRAMIENTAS ====================

async function buscarEnLas3() {
    var queryInput = document.getElementById('impi-unified-query');
    var query = queryInput ? queryInput.value.trim() : '';
    if (!query) { mostrarToast('Ingresa un término de búsqueda', 'warning'); return; }

    // Las 3 juntas cuentan como una sola búsqueda del plan gratuito.
    if (!(await autorizarBusquedaIMPI({}))) return;

    // El spinner se mantiene tomado durante toda la operación: cada búsqueda
    // lo suelta al terminar, pero este contador evita que se apague antes.
    mostrarCargandoIMPI();

    // Llenar los 3 formularios con el mismo término
    var marciaQ = document.getElementById('marcia-query');
    if (marciaQ) marciaQ.value = query;
    toggleMarciaSearchMode('rapida');

    var mcnDenom = document.getElementById('mcn-denominacion');
    if (mcnDenom) mcnDenom.value = query;
    toggleMarcanetMode('fonetica');

    var sigaQ = document.getElementById('siga-query');
    if (sigaQ) sigaQ.value = query;

    // Lanzar las 3 búsquedas en paralelo. Cada una reporta su propio resultado
    // en silencio; aquí se emite un solo resumen.
    var acuerdos;
    try {
        acuerdos = await Promise.allSettled([
            buscarMARCia({ silencioso: true, cuotaAutorizada: true, sinLogo: true }),
            buscarMarcanet({ silencioso: true, cuotaAutorizada: true }),
            buscarSIGA({ silencioso: true, cuotaAutorizada: true })
        ]);
    } finally {
        ocultarCargandoIMPI();
    }
    var resultados = acuerdos.map(function(a) { return a.status === 'fulfilled' && a.value === true; });

    var estado = [
        { tab: 'marcia',   nombre: 'Por nombre', ok: resultados[0], count: marciaState.totalResults || marciaState.results.length, error: marciaState.lastError },
        { tab: 'marcanet', nombre: 'Fonética',   ok: resultados[1], count: marcanetState.total || marcanetState.results.length, error: marcanetState.lastError },
        { tab: 'siga',     nombre: 'SIGA',     ok: resultados[2], count: sigaState.results.length,     error: sigaState.lastError }
    ];

    var resumen = [];
    var errores = [];
    estado.forEach(function(s) {
        if (s.ok) {
            resumen.push(s.nombre + ': ' + s.count + ' resultado' + (s.count !== 1 ? 's' : ''));
        } else {
            errores.push(s.nombre + (s.error ? ': ' + s.error : ''));
        }
    });
    if (errores.length > 0) resumen.push('Sin respuesta de ' + errores.join(' | '));

    mostrarToast(resumen.join(' · '), errores.length > 0 ? 'warning' : 'success');

    // Mostrar el tab con más resultados
    var conResultados = estado.filter(function(s) { return s.ok && s.count > 0; });
    conResultados.sort(function(a, b) { return b.count - a.count; });
    if (conResultados.length > 0) cambiarTabIMPI(conResultados[0].tab);
}

// El término con el que se identifica la búsqueda MARCia actual. En modo
// avanzado el campo #marcia-query está vacío, así que hay que mirar el
// formulario avanzado (igual que guardarBusquedaMARCia).
function terminoActualMARCia() {
    if (marciaState.searchMode === 'rapida') {
        return ((document.getElementById('marcia-query') || {}).value || '').trim();
    }
    return (((document.getElementById('marcia-adv-title') || {}).value || '').trim() ||
            ((document.getElementById('marcia-adv-name') || {}).value || '').trim() ||
            ((document.getElementById('marcia-adv-number') || {}).value || '').trim() ||
            ((document.getElementById('marcia-adv-goods') || {}).value || '').trim() ||
            ((document.getElementById('marcia-adv-viena') || {}).value || '').trim());
}

// Actualizar visibilidad de botones de guardar
function actualizarBotonesGuardar() {
    // MARCia save button
    var marciaSaveBtn = document.getElementById('marcia-save-search-btn');
    if (marciaSaveBtn) {
        var marciaQuery = terminoActualMARCia();
        var yaGuardadaMarcia = savedSearchesState.searches.some(function(s) {
            return s.tool === 'marcia' && s.query === marciaQuery && (s.subtype || '') === marciaState.searchMode;
        });
        marciaSaveBtn.style.display = (marciaState.results.length > 0 && marciaQuery && !yaGuardadaMarcia && !marciaState.busquedaLogo) ? '' : 'none';
    }

    // Marcanet save button
    var mcnSaveBtn = document.getElementById('mcn-save-search-btn');
    if (mcnSaveBtn) {
        var inputMap = { fonetica: 'mcn-denominacion', expediente: 'mcn-num-expediente', registro: 'mcn-num-registro', titular: 'mcn-titular' };
        var mcnQuery = (document.getElementById(inputMap[marcanetState.searchMode]) || {}).value || '';
        var yaGuardadaMcn = savedSearchesState.searches.some(function(s) {
            return s.tool === 'marcanet' && s.query === mcnQuery.trim();
        });
        mcnSaveBtn.style.display = (marcanetState.results.length > 0 && !yaGuardadaMcn) ? '' : 'none';
    }

    // SIGA save button (existing logic)
    var sigaSaveBtn = document.getElementById('siga-save-search-btn');
    if (sigaSaveBtn && sigaState.currentQuery) {
        var yaGuardadaSiga = sigaState.savedSearches.some(function(s) {
            return s.query === sigaState.currentQuery.Busqueda && s.area === sigaState.currentQuery.IdArea;
        });
        sigaSaveBtn.style.display = (sigaState.results.length > 0 && !yaGuardadaSiga) ? '' : 'none';
    }
}

// ==================== ENTER KEY HANDLERS ====================

// ==================== Marcanet: TOGGLE MODO ====================

function toggleMarcanetMode(mode) {
    marcanetState.searchMode = mode;
    var modes = ['fonetica', 'expediente', 'registro', 'titular'];
    modes.forEach(function(m) {
        var form = document.getElementById('mcn-form-' + m);
        var btn = document.getElementById('btn-mcn-' + m);
        if (form) form.style.display = m === mode ? '' : 'none';
        if (btn) btn.classList.toggle('active', m === mode);
    });
}

// ==================== Marcanet: BÚSQUEDA ====================

async function buscarMarcanet(opts) {
    opts = opts || {};
    if (marcanetState.searching) return false;
    var mode = marcanetState.searchMode;
    // Solo cuenta si hay algo que buscar: un campo vacío se avisa sin gastar.
    var campoModo = { fonetica: 'mcn-denominacion', expediente: 'mcn-num-expediente', registro: 'mcn-num-registro', titular: 'mcn-titular' }[mode];
    var valor = campoModo ? ((document.getElementById(campoModo) || {}).value || '').trim() : '';
    if (mode === 'expediente' || mode === 'registro') valor = valor.replace(/\D/g, '');
    if (!valor) {
        var faltan = { fonetica: 'Ingresa una denominación para buscar.', expediente: 'Ingresa un número de expediente.', registro: 'Ingresa un número de registro.', titular: 'Ingresa un nombre de titular.' };
        if (!opts.silencioso) mostrarToast(faltan[mode] || 'Ingresa qué buscar.', 'warning');
        return false;
    }
    if (mode === 'titular' && valor.length < 3) {
        if (!opts.silencioso) mostrarToast('Escribe al menos tres letras del titular.', 'warning');
        return false;
    }
    if (!(await autorizarBusquedaIMPI(opts))) return false;
    marcanetState.searching = true;
    marcanetState.lastError = null;
    marcanetState.continuar = null;
    mostrarCargandoIMPI();

    try {
        var data;
        if (mode === 'fonetica') {
            data = await marcanetFonetica(valor, (document.getElementById('mcn-clase') || {}).value || '');
        } else {
            var consulta = {};
            consulta[mode] = valor;
            data = await proxyFetch('/marcanet2/simple', {
                method: 'POST', body: JSON.stringify(Object.assign(consulta, { pagina: 1, porPagina: 100 }))
            });
            marcanetState.continuar = data.hayMas ? data.continuar : null;
            marcanetState.pagina = 1;
        }
        marcanetState.results = data.results || [];
        marcanetState.total = data.total || marcanetState.results.length;

        // Un número que da un solo expediente abre directo su ficha.
        if ((mode === 'expediente' || mode === 'registro') && marcanetState.results.length === 1) {
            renderizarResultadosMarcanet();
            actualizarBotonesGuardar();
            await verDetalleMarcanetDesdeResultado(0);
            return true;
        }
        if ((mode === 'expediente' || mode === 'registro') && marcanetState.results.length === 0) {
            marcanetState.lastError = 'Sin datos para el ' + mode + ' ' + valor;
            if (!opts.silencioso) mostrarToast('No se encontraron datos para el ' + mode + ' ' + valor, 'warning');
        }
        renderizarResultadosMarcanet();
        actualizarBotonesGuardar();
        return true;

    } catch (e) {
        marcanetState.lastError = e.message;
        console.error('Marcanet 2.0 error:', e);
        if (!opts.silencioso) mostrarToast('Error en Marcanet 2.0: ' + e.message, 'error');
        return false;
    } finally {
        marcanetState.searching = false;
        ocultarCargandoIMPI();
    }
}

/** Las 100 siguientes de una búsqueda por titular (sin gastar otra búsqueda). */
async function cargarMasMarcanet() {
    if (!marcanetState.continuar || marcanetState.searching) return;
    marcanetState.searching = true;
    mostrarCargandoIMPI();
    try {
        var data = await proxyFetch('/marcanet2/pagina', {
            method: 'POST', body: JSON.stringify({ continuar: marcanetState.continuar, pagina: (marcanetState.pagina || 1) + 1, porPagina: 100 })
        });
        marcanetState.pagina = (marcanetState.pagina || 1) + 1;
        marcanetState.results = marcanetState.results.concat(data.results || []);
        if (!data.hayMas) marcanetState.continuar = null;
        renderizarResultadosMarcanet();
    } catch (e) {
        mostrarToast('Error al traer más resultados: ' + e.message, 'error');
    } finally {
        marcanetState.searching = false;
        ocultarCargandoIMPI();
    }
}

// ==================== Marcanet: RENDERIZAR RESULTADOS ====================

function renderizarResultadosMarcanet() {
    var section = document.getElementById('mcn-results-section');
    var list = document.getElementById('mcn-results-list');
    var countEl = document.getElementById('mcn-results-count');
    var detailSection = document.getElementById('mcn-detail-section');

    if (detailSection) detailSection.style.display = 'none';
    section.style.display = '';
    var n = marcanetState.results.length, total = marcanetState.total || n;
    countEl.textContent = (total > n ? n + ' de ' + total : n) + ' resultado' + (total !== 1 ? 's' : '');

    if (n === 0) {
        list.innerHTML = '<div class="empty-state"><span class="empty-icon">📋</span><h3>Sin resultados</h3><p>No se encontraron registros con los criterios proporcionados.</p>' +
            '<p style="margin-top: 8px; font-size: 0.85em; color: var(--text-secondary);">Si Marcanet 2.0 no responde, intenta directamente en <a href="' + MCN2_ORIGEN + '/" target="_blank" rel="noopener">marcanet2.impi.gob.mx</a></p></div>';
        return;
    }

    var fonetica = marcanetState.searchMode === 'fonetica';
    var html = '';
    marcanetState.results.forEach(function(r, idx) {
        var situacion = situacionMcn2(r);
        var titulares = (r.titulares || []).join(', ');
        html += '<div class="impi-result-card mcn-result-card" onclick="verDetalleMarcanetDesdeResultado(' + idx + ')">' +
            '<div class="impi-result-number">#' + (idx + 1) + '</div>' +
            '<div class="impi-result-info">' +
                '<div class="impi-result-title">' + san(r.denominacion || 'Sin denominación') + '</div>' +
                '<span class="impi-status-badge ' + claseEstatusIMPI(situacion) + '">' + san(situacion) + '</span>' +
                '<div class="impi-result-meta">' +
                    (r.e ? '<span><strong>Exp:</strong> ' + san(String(r.e)) + '</span>' : '') +
                    (r.registro ? '<span><strong>Reg:</strong> ' + san(String(r.registro)) + '</span>' : '') +
                    (r.clases ? '<span><strong>Clase:</strong> ' + san(r.clases) + '</span>' : '') +
                    (r.vigencia ? '<span><strong>Vigencia:</strong> ' + san(fechaCortaMcn2(r.vigencia)) + '</span>' : '') +
                    (fonetica && r.puntaje != null ? '<span><strong>Parecido:</strong> ' + san(String(Math.round(Number(r.puntaje)))) + '%</span>' : '') +
                    (r.tipoSolicitud && !/^marca$/i.test(r.tipoSolicitud) ? '<span>' + san(r.tipoSolicitud) + '</span>' : '') +
                '</div>' +
                (titulares ? '<div class="impi-result-owner"><strong>Titular:</strong> ' + san(titulares) + '</div>' : '') +
                '<div style="margin-top: 6px; font-size: 0.8em; color: var(--primary-color);">Click para ver expediente completo →</div>' +
            '</div></div>';
    });
    if (marcanetState.continuar) {
        html += '<div style="text-align:center;margin:12px 0"><button type="button" class="btn btn-sm btn-outline" onclick="cargarMasMarcanet()">Cargar 100 más</button></div>';
    }

    list.innerHTML = html;
}

// ==================== Marcanet 2.0: VER DETALLE ====================

async function verDetalleMarcanetDesdeResultado(idx) {
    var r = marcanetState.results[idx];
    if (!r) return;
    mostrarCargandoIMPI();
    try {
        var ficha = await fichaMcn2(claveMcn2(r));
        renderizarDetalleMarcanetCompleto(unirMcn2(r, ficha.detalle, ficha.expediente), ficha.expediente);
    } catch (e) {
        console.error('Marcanet 2.0 detail error:', e);
        mostrarToast('No se pudo abrir el expediente: ' + e.message, 'warning');
        // Lo que sí se tiene: los datos de la lista.
        renderizarDetalleMarcanetCompleto(r, null);
    } finally {
        ocultarCargandoIMPI();
    }
}

// La ficha en la pestaña de fonética y expedientes (la misma que en la de marcas).
function renderizarDetalleMarcanetCompleto(r, exp) {
    // Lo que necesita el botón "➕ Cartera" de la cabecera.
    marcanetState.detalleCartera = { mcn2: r || {}, expediente: exp || null };
    var botonCartera = document.getElementById('mcn-cartera-btn');
    if (botonCartera) botonCartera.style.display = typeof CARTERA_MARCAS !== 'undefined' ? '' : 'none';
    var section = document.getElementById('mcn-detail-section');
    var content = document.getElementById('mcn-detail-content');
    var resultsSection = document.getElementById('mcn-results-section');
    if (resultsSection) resultsSection.style.display = 'none';
    content.innerHTML = htmlFichaMcn2(r, exp);
    section.style.display = '';
}

function cerrarDetalleMarcanet() {
    document.getElementById('mcn-detail-section').style.display = 'none';
    if (marcanetState.results.length > 0) {
        document.getElementById('mcn-results-section').style.display = '';
    }
}

// ==================== DOMContentLoaded ====================

// Los ids de marca y los códigos de filtro vienen del IMPI, así que viajan en
// data-* y se leen aquí en vez de interpolarse dentro de un onclick.
function inicializarDelegacionMARCia() {
    var lista = document.getElementById('marcia-results-list');
    if (lista) {
        lista.addEventListener('click', function(e) {
            var cartera = e.target.closest('[data-cartera]');
            if (cartera) {
                e.stopPropagation();
                agregarResultadoMARCiaACartera(Number(cartera.dataset.cartera));
                return;
            }
            var card = e.target.closest('.impi-result-card[data-mark-id]');
            if (card) verDetalleMARCia(card.dataset.markId);
        });
    }

    var filtros = document.getElementById('marcia-filters');
    if (filtros) {
        filtros.addEventListener('click', function(e) {
            var chip = e.target.closest('.impi-filter-chip');
            if (!chip) return;
            if (chip.dataset.filtroExpandir) {
                var tipo = chip.dataset.filtroExpandir;
                marciaFiltrosExpandidos[tipo] = !marciaFiltrosExpandidos[tipo];
                renderizarFiltrosMARCia();
            } else if (chip.dataset.filtroTipo) {
                toggleFiltroMARCia(chip.dataset.filtroTipo, chip.dataset.filtroValor);
            }
        });
    }
}

// El logotipo se elige con el botón, se arrastra al recuadro o se pega
// (Ctrl+V) estando en la búsqueda de MARCia.
function inicializarLogotipoMARCia() {
    var input = document.getElementById('marcia-logo-input');
    var boton = document.getElementById('marcia-logo-elegir');
    var quitar = document.getElementById('marcia-logo-quitar');
    var zona = document.getElementById('marcia-logo-zona');
    if (!input || !boton) return;
    boton.addEventListener('click', function () { input.click(); });
    input.addEventListener('change', function () {
        if (input.files && input.files[0]) elegirLogotipoMARCia(input.files[0]);
    });
    if (quitar) quitar.addEventListener('click', function () { quitarLogotipoMARCia(); });
    if (zona) {
        ['dragenter', 'dragover'].forEach(function (tipo) {
            zona.addEventListener(tipo, function (e) {
                if (!e.dataTransfer || Array.from(e.dataTransfer.types || []).indexOf('Files') < 0) return;
                e.preventDefault();
                zona.classList.add('arrastrando');
            });
        });
        ['dragleave', 'drop'].forEach(function (tipo) {
            zona.addEventListener(tipo, function () { zona.classList.remove('arrastrando'); });
        });
        zona.addEventListener('drop', function (e) {
            var archivo = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
            if (!archivo) return;
            e.preventDefault();
            elegirLogotipoMARCia(archivo);
        });
    }
    var tarjeta = document.getElementById('marcia-form-rapida');
    var contenedor = tarjeta && tarjeta.closest('.card');
    if (contenedor) {
        contenedor.addEventListener('paste', function (e) {
            var items = (e.clipboardData && e.clipboardData.items) || [];
            for (var i = 0; i < items.length; i++) {
                if (items[i].kind === 'file' && /^image\//.test(items[i].type)) {
                    var archivo = items[i].getAsFile();
                    if (archivo) { e.preventDefault(); elegirLogotipoMARCia(archivo); }
                    return;
                }
            }
        });
    }
}

document.addEventListener('DOMContentLoaded', function() {
    inicializarDelegacionMARCia();
    inicializarLogotipoMARCia();

    // Enter key para búsqueda unificada
    var unifiedInput = document.getElementById('impi-unified-query');
    if (unifiedInput) {
        unifiedInput.addEventListener('keydown', function(e) {
            if (e.key === 'Enter') { e.preventDefault(); buscarEnLas3(); }
        });
    }

    var marciaInput = document.getElementById('marcia-query');
    if (marciaInput) {
        marciaInput.addEventListener('keydown', function(e) {
            if (e.key === 'Enter') { e.preventDefault(); buscarMARCia(); }
        });
    }
    var sigaInput = document.getElementById('siga-query');
    if (sigaInput) {
        sigaInput.addEventListener('keydown', function(e) {
            if (e.key === 'Enter') { e.preventDefault(); buscarSIGA(); }
        });
    }

    // Enter key para inputs de Marcanet
    ['mcn-denominacion', 'mcn-num-expediente', 'mcn-num-registro', 'mcn-titular'].forEach(function(id) {
        var el = document.getElementById(id);
        if (el) {
            el.addEventListener('keydown', function(e) {
                if (e.key === 'Enter') { e.preventDefault(); buscarMarcanet(); }
            });
        }
    });

    // Cargar búsquedas guardadas y auto-check al inicio
    // Esperar a que IndexedDB esté lista (initDB se llama en app.js)
    var waitForDB = setInterval(function() {
        if (db) {
            clearInterval(waitForDB);
            cargarBusquedasGuardadas().then(function() {
                autoCheckBusquedasGuardadas();
            });
        }
    }, 200);
});
