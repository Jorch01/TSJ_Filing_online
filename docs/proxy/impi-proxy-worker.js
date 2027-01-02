// ============================================================
// IMPI CORS Proxy - Cloudflare Worker
// ============================================================
// Proxy que permite a TSJ Filing Online comunicarse con las APIs
// de MARCia y SIGA del IMPI, manejando CSRF tokens y sesiones.
//
// DESPLIEGUE (una sola vez, gratis):
//
// 1. Crea cuenta en https://dash.cloudflare.com/ (gratis, 100k req/día)
// 2. Ve a Workers & Pages → Create Application → Create Worker
// 3. Borra el código de ejemplo y pega TODO el contenido de este archivo
// 4. Click en "Deploy"
// 5. Copia la URL del worker (ej: https://impi-proxy.tu-cuenta.workers.dev)
// 6. Abre docs/js/impi-search.js y actualiza la variable IMPI_PROXY_URL:
//      var IMPI_PROXY_URL = 'https://impi-proxy.tu-cuenta.workers.dev';
// 7. Commit, push, y listo. Todos los usuarios tendrán búsqueda IMPI.
//
// NOTA: Los usuarios finales NO necesitan configurar nada.
//
// AL ACTUALIZAR: publica el worker y el sitio juntos. El cliente y el proxy se
// entienden por las cabeceras X-IMPI-Client y X-IMPI-Session; un cliente viejo
// contra este worker sigue funcionando (cae al Map en memoria, como antes),
// pero no gana la recuperación de sesión hasta que se publique el sitio.
// Las sesiones no necesitan recursos extra. Los límites del plan gratuito sí:
// un KV namespace enlazado como CUOTAS y el secreto CUOTA_SECRETO (ver la
// sección CUOTAS). Ambos caben en el plan gratuito de Cloudflare.
//
// ADEMÁS DEL IMPI: la ruta /api/sesiones consulta las listas de sesión de los
// Tribunales Colegiados en SISE (ver la sección SESIONES SISE). No pide
// configurar nada; si existe el KV de las cuotas, lo usa para recordar
// resultados.
// ============================================================

// Sirve para confirmar, desde /health, que el worker publicado es el esperado.
// Actualízala cuando el cambio valga la pena verificar tras desplegar.
const WORKER_VERSION = '2027-01-02-limpieza-contadores';

const ALLOWED_ORIGINS = [
    'https://jorch01.github.io',
    'https://tsjia.empirica.mx',
    // El sitio del despacho (verificador de viabilidad de marca): ver la
    // sección SITIO PÚBLICO.
    'https://empirica.mx',
    'https://www.empirica.mx'
];

// Desarrollo local, en cualquier puerto.
const LOCAL_ORIGIN_RE = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

const MARCIA_BASE = 'https://marcia.impi.gob.mx';
const SIGA_BASE = 'https://siga.impi.gob.mx:5007';
const MARCANET_BASE = 'https://acervomarcas.impi.gob.mx:8181';

// Almacén de sesiones en memoria del isolate. SIGA y Marcanet lo usan como
// caché: si la entrada no está, ensureSigaSession/ensureMarcanetSession la
// vuelven a crear solas, así que perderla no rompe nada.
//
// MARCia no puede depender de esto: su sesión la crea el cliente con una
// llamada explícita a /marcia/csrf y la usa en llamadas posteriores. Como
// Cloudflare recicla los isolates y reparte las peticiones entre colos, la
// sesión podía no existir ya al paginar o al abrir un detalle, y la respuesta
// era "No active session". Por eso la sesión de MARCia viaja ahora con el
// cliente (ver más abajo) y el Map solo queda como respaldo para clientes que
// todavía no reenvían el token.
const sessions = new Map();

// ==================== SESIÓN MARCia SIN ESTADO EN EL SERVIDOR ====================
// El cliente conserva el token CSRF y las cookies de MARCia y los reenvía en
// cada petición. No es información privilegiada: cualquiera obtiene lo mismo
// visitando marcia.impi.gob.mx. La ventaja es que no hay estado que perder ni
// que compartir entre usuarios distintos.

const SESSION_HEADER = 'X-IMPI-Session';
const CLIENT_HEADER = 'X-IMPI-Client';
const CUOTA_HEADER = 'X-TSJ-Cuota';

// ==================== CUOTAS (INICIO) ====================
// Sin Premium, el IMPI se usa con límite: 2 estudios de viabilidad en total y
// 5 búsquedas al mes. La cuenta se lleva AQUÍ, no en el navegador: borrar los
// datos o abrir otro navegador no la reinicia.
//
// Cómo se reconoce a quien busca, sin cuentas ni registro:
//   - la IP junto con una "huella amplia" del equipo (pantalla, zona horaria,
//     núcleos, idioma, plataforma, pantalla táctil): es la misma en Chrome,
//     Safari o Firefox de la misma computadora;
//   - una "huella fina" (lo anterior más el navegador, la tarjeta gráfica y un
//     dibujo de prueba) y el id de dispositivo de la app.
// Se cuenta con cada una y manda la que más lleve. Nada de esto identifica a
// la persona: se guardan solo resúmenes SHA-256.
//
// Antes de cada búsqueda la app pide permiso a /cuota; si queda cupo, el
// proxy responde con un pase firmado y de vida corta (cabecera X-TSJ-Cuota)
// sin el cual las rutas de búsqueda no responden. Así no basta con llamar al
// proxy directamente para saltarse el límite.
//
// Necesita en Cloudflare (Settings → Variables / Bindings del worker):
//   - un KV namespace con el nombre de enlace CUOTAS;
//   - un secreto CUOTA_SECRETO (cualquier texto largo y aleatorio).
// Sin ellos el worker funciona como antes, sin límites del lado del servidor
// (la app sigue contando en el navegador).
const CUOTAS = {
    // ronda: al subirla (aquí y en cuotas-impi.js) todos vuelven a tener sus
    // estudios, porque lo contado en la anterior deja de leerse. La 2 empezó
    // el 1 de enero de 2027: desde el 12 de diciembre Marcanet 2.0 no respondía
    // y los estudios se descontaban sin dar resultado.
    viabilidad: { limite: 2, periodo: 'siempre', ronda: 2, vidaPase: 30 * 60 * 1000 },
    busqueda: { limite: 5, periodo: 'mes', vidaPase: 10 * 60 * 1000 },
    // Revisar las marcas vigiladas y las búsquedas guardadas en segundo plano:
    // no gasta búsquedas, pero tiene un tope diario por si alguien lo usa
    // para buscar sin límite.
    vigilancia: { limite: 60, periodo: 'dia', vidaPase: 10 * 60 * 1000 },
    // Sesiones de los Tribunales Colegiados (/api/sesiones): es de Premium,
    // con 2 consultas de prueba, en total, para quien no lo tiene.
    sesiones: { limite: 2, periodo: 'siempre', vidaPase: 10 * 60 * 1000 },
    // El verificador de viabilidad de marca del sitio público (empirica.mx): 1
    // estudio al mes por IP. Se pide por su propio camino (atenderCuotaSitio,
    // con Turnstile), no por atenderCuota.
    viabilidad_sitio: { limite: 1, periodo: 'mes', vidaPase: 30 * 60 * 1000 }
};
// Los días que se guarda un contador después de su último uso, según su
// periodo. Son los que promete el aviso de privacidad (docs/legal/, sección
// 7): si cambia uno, cambia el otro. 393 días son los 13 meses más cortos.
const CUOTA_DIAS = { mes: 40, dia: 2, siempre: 393 };
// Las rutas que hacen una búsqueda nueva necesitan pase; paginar, ver un
// detalle o pedir la sesión, no.
const RUTAS_CON_PASE = ['/marcia/search', '/marcia/imagen', '/siga/search', '/marcanet/fonetica', '/marcanet/expediente', '/marcanet/registro', '/marcanet/titular',
    '/marcanet2/fonetica', '/marcanet2/simple', '/marcanet2/figurativa'];
const LICENCIAS_API = 'https://script.google.com/macros/s/AKfycbyK8kudH83BoBEN-NHLo7sPpdsIuqTdnusZcr08aRO_oXtv0frwzo8bpG9JWn9EoHbrLQ/exec';

function cuotasActivas(env) {
    return !!(env && env.CUOTAS && env.CUOTA_SECRETO);
}

async function sha256Hex(texto) {
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(texto)));
    return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}

function b64url(bytes) {
    let s = '';
    for (const b of bytes) s += String.fromCharCode(b);
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function firmar(secreto, texto) {
    const clave = await crypto.subtle.importKey('raw', new TextEncoder().encode(secreto), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    return b64url(new Uint8Array(await crypto.subtle.sign('HMAC', clave, new TextEncoder().encode(texto))));
}

async function crearPase(secreto, tipo, premium, ahora) {
    const datos = b64url(new TextEncoder().encode(JSON.stringify({ t: tipo, p: !!premium, e: ahora + CUOTAS[tipo].vidaPase })));
    return datos + '.' + await firmar(secreto, datos);
}

/** El pase si es auténtico y no ha vencido; si no, null. */
async function leerPase(secreto, pase, ahora) {
    if (!pase || typeof pase !== 'string' || pase.indexOf('.') < 0) return null;
    const [datos, firma] = pase.split('.');
    if (await firmar(secreto, datos) !== firma) return null;
    try {
        const s = atob(datos.replace(/-/g, '+').replace(/_/g, '/'));
        const json = JSON.parse(decodeURIComponent(escape(s)));
        return json.e > ahora && CUOTAS[json.t] ? json : null;
    } catch (e) { return null; }
}

function periodoDe(tipo, ahora) {
    const d = new Date(ahora);
    if (CUOTAS[tipo].periodo === 'mes') return d.toISOString().slice(0, 7);
    if (CUOTAS[tipo].periodo === 'dia') return d.toISOString().slice(0, 10);
    return 'siempre' + (CUOTAS[tipo].ronda ? '-' + CUOTAS[tipo].ronda : '');
}

// La huella y el id de dispositivo los manda el navegador, así que quien
// llame al proxy a mano puede inventar unos nuevos en cada intento. Por eso la
// IP sola cuenta SIEMPRE, con su propio tope: más holgado que el de un equipo,
// porque en un despacho varias computadoras salen a internet con la misma IP.
const FACTOR_IP = 3;

/** Los resúmenes con los que se cuenta a quien busca: { equipo: [...], ip }. */
async function identidades(ip, cuerpo) {
    const h = (cuerpo && cuerpo.huella) || {};
    const equipo = [];
    if (ip && h.amplia) equipo.push('a:' + await sha256Hex('ip+amplia|' + ip + '|' + h.amplia));
    if (h.fina) equipo.push('f:' + await sha256Hex('fina|' + h.fina));
    if (cuerpo && cuerpo.dispositivo) equipo.push('d:' + await sha256Hex('disp|' + cuerpo.dispositivo));
    return { equipo, ip: ip ? 'i:' + await sha256Hex('ip|' + ip) : null };
}

/** ¿La licencia es Premium vigente? Se pregunta a la API de licencias y se recuerda unas horas. */
async function esPremium(env, licencia, consultar) {
    if (!licencia || !licencia.codigo || !licencia.dispositivoId) return false;
    // "lic2": las respuestas guardadas antes de exigir dispositivo registrado
    // no se reutilizan.
    const clave = 'lic2:' + await sha256Hex(licencia.codigo + '|' + licencia.dispositivoId);
    const guardada = await env.CUOTAS.get(clave);
    if (guardada) return guardada === '1';
    let valido = false;
    try {
        // Por POST: el código de licencia no va en la URL, que acaba en registros.
        const r = await consultar(LICENCIAS_API, {
            method: 'POST',
            headers: { 'Content-Type': 'text/plain;charset=utf-8' },
            body: JSON.stringify({ action: 'verificar', codigo: licencia.codigo, dispositivo_id: licencia.dispositivoId })
        });
        const d = await r.json();
        // "valido" también llega como true para un dispositivo que NO está
        // registrado mientras la licencia tenga lugares libres (requiereRegistro):
        // así un código compartido daba Premium en equipos ilimitados.
        valido = !!(d && d.valido && !d.requiereRegistro);
    } catch (e) { valido = false; }
    await env.CUOTAS.put(clave, valido ? '1' : '0', { expirationTtl: valido ? 6 * 3600 : 600 });
    return valido;
}

/**
 * POST /cuota { tipo, huella: { amplia, fina }, dispositivo, licencia? }
 * → { servidor, permitido, premium, usados, limite, pase }
 */
async function atenderCuota(env, ip, cuerpo, ahora, consultar) {
    const tipo = cuerpo && cuerpo.tipo;
    if (!CUOTAS[tipo] || tipo === 'viabilidad_sitio') return { status: 400, datos: { error: 'Tipo de cuota desconocido' } };
    if (!cuotasActivas(env)) return { status: 200, datos: { servidor: false, permitido: true } };
    const { limite } = CUOTAS[tipo];
    if (await esPremium(env, cuerpo.licencia, consultar)) {
        return { status: 200, datos: { servidor: true, permitido: true, premium: true, limite: null, usados: null, pase: await crearPase(env.CUOTA_SECRETO, tipo, true, ahora) } };
    }
    const periodo = periodoDe(tipo, ahora);
    const prefijo = 'c:' + tipo + ':' + periodo + ':';
    const ids = await identidades(ip, cuerpo);
    // Sin datos del equipo, la IP es la única cuenta y lleva el tope normal.
    const claves = ids.equipo.map(id => prefijo + id);
    const claveIp = ids.ip ? prefijo + ids.ip : null;
    if (!claves.length && !claveIp) return { status: 400, datos: { error: 'Sin datos para contar' } };
    const topeIp = claves.length ? limite * FACTOR_IP : limite;
    const [valores, valorIp] = await Promise.all([
        Promise.all(claves.map(k => env.CUOTAS.get(k))),
        claveIp ? env.CUOTAS.get(claveIp) : null
    ]);
    const usadosIp = parseInt(valorIp, 10) || 0;
    const usados = claves.length ? Math.max(0, ...valores.map(v => parseInt(v, 10) || 0)) : usadosIp;
    if (usados >= limite || usadosIp >= topeIp) {
        return { status: 200, datos: { servidor: true, permitido: false, usados: Math.max(usados, usadosIp >= topeIp ? limite : 0), limite } };
    }
    const nuevo = usados + 1;
    const opciones = { expirationTtl: CUOTA_DIAS[CUOTAS[tipo].periodo] * 86400 };
    const escrituras = claves.map(k => env.CUOTAS.put(k, String(nuevo), opciones));
    if (claveIp) escrituras.push(env.CUOTAS.put(claveIp, String(usadosIp + 1), opciones));
    await Promise.all(escrituras);
    return { status: 200, datos: { servidor: true, permitido: true, usados: nuevo, limite, pase: await crearPase(env.CUOTA_SECRETO, tipo, false, ahora) } };
}

/** null si la ruta puede seguir; si no, el motivo para responder 402. */
async function revisarPase(env, path, request, ahora) {
    if (!cuotasActivas(env) || !RUTAS_CON_PASE.includes(path)) return null;
    const pase = await leerPase(env.CUOTA_SECRETO, request.headers.get(CUOTA_HEADER), ahora);
    if (!pase) return 'Se alcanzó el límite de búsquedas gratuitas o el permiso venció. Activa Premium para seguir buscando.';
    // El pase del verificador del sitio solo sirve para las búsquedas del
    // estudio y desde los orígenes del sitio (ver SITIO PÚBLICO).
    if (pase.t === 'viabilidad_sitio' && !paseSitioValido(path, request.headers.get('Origin'))) {
        return 'Este permiso solo sirve para el verificador de marca del sitio.';
    }
    return null;
}

/**
 * Para las sesiones, que son de Premium con unas consultas de prueba: null si
 * puede seguir; si no, el motivo para responder 402. Vale el pase dado a una
 * licencia vigente o el de una consulta de prueba de sesiones; el de una
 * búsqueda gratuita del IMPI no abre esta puerta.
 */
// Las listas de sesión COMPLETAS (/api/sesiones?lista=…) de los tres
// Tribunales Colegiados del Vigésimo Séptimo Circuito con residencia en Cancún
// se consultan libres, sin pase ni Premium: es la consulta abierta de la app
// para Quintana Roo. Las de los demás colegiados del país son de Premium, sin
// consultas de prueba. La vigilancia de los asuntos propios (?exp=…) no cambia:
// Premium, con 2 consultas de prueba. Son los OrganismoId de SISE (los mismos
// pjfOrgId del catálogo de la app).
const SESIONES_LISTAS_LIBRES = ['462', '944', '1319'];

async function revisarPaseSesiones(env, request, ahora, url) {
    const lista = url ? String(url.searchParams.get('lista') || '').trim() : '';
    // Una "lista" mal escrita la rechaza la ruta (400) sin preguntar a SISE.
    if (lista && (!/^\d{1,6}$/.test(lista) || SESIONES_LISTAS_LIBRES.includes(lista))) return null;
    if (!cuotasActivas(env)) return null;
    const pase = await leerPase(env.CUOTA_SECRETO, request.headers.get(CUOTA_HEADER), ahora);
    if (lista) {
        return pase && pase.p === true ? null
            : 'Las listas de sesión de los Tribunales Colegiados fuera de Cancún son de Premium.';
    }
    return pase && (pase.p === true || pase.t === 'sesiones') ? null
        : 'La consulta de sesiones de los Tribunales Colegiados es de Premium: las consultas de prueba se agotaron o el permiso venció.';
}
// ---- Limpieza de una sola vez (se quita al terminar) ----
// Borra los contadores de estudios de la ronda anterior, que ya no se leen, y
// pone fecha de borrado a los que se guardaron sin ella. No recibe parámetros
// y repetirla no cambia nada más. Responde cantidades, nunca una clave.
const LIMPIEZA_LOTE = 100;
const LIMPIEZA_BORRAR = 'c:viabilidad:siempre:';
// No se sabe cuándo fue el último uso, así que se toma el más antiguo posible
// más 393 días: las sesiones se cuentan desde el 27 de octubre de 2026 y la
// ronda 2 de estudios, desde el 1 de enero de 2027.
const LIMPIEZA_FECHAR = {
    'c:sesiones:siempre:': Date.UTC(2027, 10, 24) / 1000,
    'c:viabilidad:siempre-2:': Date.UTC(2028, 0, 29) / 1000
};

async function limpiarContadores(kv, hacer) {
    const claves = [];
    let cursor, completa = false;
    for (let pagina = 0; pagina < 20 && !completa; pagina++) {
        const l = await kv.list(cursor ? { cursor } : {});
        claves.push(...l.keys);
        completa = !!l.list_complete;
        cursor = l.cursor;
    }
    const grupos = {};
    for (const k of claves) {
        const familia = (/^(c:[a-z_]+:(?:siempre(?:-\d+)?|[\d-]+)|lic2?|ses):/.exec(k.name) || [])[1] || 'otros';
        const g = grupos[familia] || (grupos[familia] = { total: 0, sinFecha: 0 });
        g.total++;
        if (!k.expiration) g.sinFecha++;
    }
    const esDe = (nombre, prefijo) => nombre.startsWith(prefijo) && /^[afdi]:[0-9a-f]{64}$/.test(nombre.slice(prefijo.length));
    const porFechar = claves.filter(k => !k.expiration)
        .map(k => ({ clave: k.name, prefijo: Object.keys(LIMPIEZA_FECHAR).find(p => esDe(k.name, p)) }))
        .filter(x => x.prefijo);
    const porBorrar = claves.filter(k => esDe(k.name, LIMPIEZA_BORRAR)).map(k => k.name);
    const r = { completa, grupos, porFechar: porFechar.length, porBorrar: porBorrar.length };
    if (!hacer) return r;

    const tanda = porFechar.slice(0, LIMPIEZA_LOTE);
    const fechados = await Promise.all(tanda.map(async ({ clave, prefijo }) => {
        const valor = await kv.get(clave);
        if (!/^\d{1,6}$/.test(valor || '')) return 0;
        await kv.put(clave, valor, { expiration: LIMPIEZA_FECHAR[prefijo] });
        return 1;
    }));
    const borrar = porBorrar.slice(0, LIMPIEZA_LOTE - tanda.length);
    await Promise.all(borrar.map(clave => kv.delete(clave)));
    return { ...r, fechados: fechados.reduce((a, b) => a + b, 0), borrados: borrar.length };
}

// ==================== CUOTAS (FIN) ====================

// ==================== SITIO PÚBLICO (INICIO) ====================
// El verificador de viabilidad de marca de empirica.mx usa este mismo proxy,
// con reglas propias que NO cambian lo que hace la app:
//   - solo desde los orígenes del sitio (SITIO_ORIGINS); sin cabecera Origin, no;
//   - Cloudflare Turnstile en cada estudio (secreto TURNSTILE_SECRET);
//   - 1 estudio al mes por IP (CUOTAS.viabilidad_sitio), sin Premium ni huellas;
//   - el pase solo abre las 3 búsquedas del estudio, y solo desde el sitio;
//   - las respuestas idénticas de Marcanet, de SIGA y de las fichas de MARCia
//     se recuerdan una hora (Cache API), solo para el sitio, y nunca un vacío
//     ni un error.
// Sin TURNSTILE_SECRET, o sin las cuotas (KV CUOTAS + secreto CUOTA_SECRETO),
// el estudio del sitio queda apagado: no se concede ningún pase.
const SITIO_ORIGINS = ['https://empirica.mx', 'https://www.empirica.mx'];
// Desde diciembre de 2026 el estudio del sitio busca en Marcanet 2.0 (fonética y
// simple); las rutas de MARCia y de la Marcanet anterior se quedan mientras
// el IMPI las mantenga (hasta el 31-dic-2026).
const RUTAS_PASE_SITIO = ['/marcia/search', '/siga/search', '/marcanet/fonetica', '/marcanet2/fonetica', '/marcanet2/simple'];
const TURNSTILE_VERIFICAR = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const CACHE_SITIO_SEGUNDOS = 3600;
const MCN2_RUTAS_CACHE = ['/marcanet2/fonetica', '/marcanet2/simple', '/marcanet2/detalles', '/marcanet2/expediente'];

function esOrigenSitio(origin) {
    return SITIO_ORIGINS.includes(origin);
}

/** ¿Puede un pase del sitio abrir esta ruta desde este origen? */
function paseSitioValido(path, origin) {
    return esOrigenSitio(origin) && RUTAS_PASE_SITIO.includes(path);
}

/** Valida el token de Turnstile con Cloudflare. { ok, apagado?, error? } */
async function verificarTurnstile(env, token, ip, consultar) {
    if (!env || !env.TURNSTILE_SECRET) return { ok: false, apagado: true };
    if (typeof token !== 'string' || !token || token.length > 2048) return { ok: false };
    let cuerpo = 'secret=' + encodeURIComponent(env.TURNSTILE_SECRET) + '&response=' + encodeURIComponent(token);
    if (ip) cuerpo += '&remoteip=' + encodeURIComponent(ip);
    try {
        const r = await consultar(TURNSTILE_VERIFICAR, {
            method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: cuerpo
        });
        const datos = await r.json();
        return { ok: !!(datos && datos.success === true) };
    } catch (e) {
        return { ok: false, error: true };
    }
}

/**
 * POST /cuota { tipo: 'viabilidad_sitio', turnstile } desde el sitio.
 * → { servidor, permitido, usados, limite, pase }
 * Primero se verifica a la persona (Turnstile) y solo entonces se cuenta: un
 * intento fallido no gasta el estudio del mes.
 */
async function atenderCuotaSitio(env, ip, origin, cuerpo, ahora, consultar) {
    if (!esOrigenSitio(origin)) return { status: 403, datos: { error: 'Origen no permitido' } };
    if (!cuotasActivas(env)) return { status: 503, datos: { error: 'El verificador no está disponible por ahora' } };
    const t = await verificarTurnstile(env, cuerpo && cuerpo.turnstile, ip, consultar);
    if (t.apagado) return { status: 503, datos: { error: 'El verificador no está disponible por ahora' } };
    if (!t.ok) return { status: 403, datos: { error: 'No pudimos verificar que eres una persona. Inténtalo de nuevo.', turnstile: false } };
    if (!ip) return { status: 400, datos: { error: 'Sin datos para contar' } };
    const { limite } = CUOTAS.viabilidad_sitio;
    const clave = 'c:viabilidad_sitio:' + periodoDe('viabilidad_sitio', ahora) + ':i:' + await sha256Hex('ip|' + ip);
    const usados = parseInt(await env.CUOTAS.get(clave), 10) || 0;
    if (usados >= limite) return { status: 200, datos: { servidor: true, permitido: false, usados, limite } };
    await env.CUOTAS.put(clave, String(usados + 1), { expirationTtl: CUOTA_DIAS.mes * 86400 });
    return { status: 200, datos: { servidor: true, permitido: true, usados: usados + 1, limite, pase: await crearPase(env.CUOTA_SECRETO, 'viabilidad_sitio', false, ahora) } };
}

/** Rutas cuya respuesta no depende de quién pregunta ni de la sesión. */
function esRutaCacheableSitio(path, method) {
    if (method === 'POST') return path === '/marcanet/fonetica' || path === '/siga/search' || path === '/marcanet/full-detail' || MCN2_RUTAS_CACHE.includes(path);
    if (method === 'GET') return path.indexOf('/marcia/view/') === 0;
    return false;
}

/** Solo se recuerda lo que respondió bien: nunca un vacío ni un error. */
function respuestaCacheable(path, datos) {
    if (!datos || typeof datos !== 'object' || Array.isArray(datos) || datos.error) return false;
    if (path === '/marcanet/fonetica') return !datos.isFormPage && Array.isArray(datos.results) && datos.results.length > 0;
    if (path === '/siga/search') return datos.successed !== false && Array.isArray(datos.data);
    if (path === '/marcanet/full-detail') return !!datos.detail;
    if (path === '/marcanet2/fonetica' || path === '/marcanet2/simple' || path === '/marcanet2/detalles') return !datos.error && Array.isArray(datos.results) && datos.results.length > 0;
    if (path === '/marcanet2/expediente') return !datos.error && !!datos.expediente && datos.expediente.productos.length > 0;
    return path.indexOf('/marcia/view/') === 0 && Object.keys(datos).length > 0;
}

async function urlCacheSitio(path, cuerpo) {
    return 'https://cache.impi-proxy.invalid/sitio/' + await sha256Hex(path + '|' + cuerpo);
}
// ==================== SITIO PÚBLICO (FIN) ====================
const SESSION_TTL_MS = 30 * 60 * 1000;

// El token vuelve del cliente, así que se valida antes de reenviarlo al IMPI:
// nada de saltos de línea (inyección de cabeceras) ni tamaños desmedidos.
const CSRF_RE = /^[A-Za-z0-9._~+/=-]{1,256}$/;
const COOKIE_RE = /^[ -~]{0,4096}$/;   // ASCII imprimible: excluye CR y LF

// Las cookies se normalizan al extraerlas para que siempre sean serializables.
function sanearCookies(str) {
    return String(str || '').replace(/[^ -~]/g, '').slice(0, 4096);
}

function serializarSesion(session) {
    try {
        return btoa(JSON.stringify({
            c: session.csrf,
            k: sanearCookies(session.cookies),
            t: session.timestamp || Date.now()
        }));
    } catch (e) {
        return '';
    }
}

function deserializarSesion(token) {
    if (!token) return null;
    let raw;
    try { raw = JSON.parse(atob(token)); } catch (e) { return null; }
    if (!raw || typeof raw !== 'object') return null;

    const csrf = String(raw.c || '');
    const cookies = String(raw.k || '');
    const timestamp = Number(raw.t) || 0;

    if (!CSRF_RE.test(csrf)) return null;
    if (!COOKIE_RE.test(cookies)) return null;
    if (!timestamp || Date.now() - timestamp > SESSION_TTL_MS) return null;

    return { csrf, cookies, timestamp };
}

// La sesión que trae el cliente manda; si no trae (cliente viejo), se cae al
// Map en memoria.
function obtenerSesionMARCia(request) {
    const delCliente = deserializarSesion(request.headers.get(SESSION_HEADER));
    if (delCliente) return delCliente;
    return sessions.get(getSessionKey(request)) || null;
}

function respuestaSinSesionMARCia() {
    // El texto importa: el cliente lo reconoce para rehacer la sesión y
    // reintentar una vez.
    return new Response(JSON.stringify({ error: 'No active session. Call /marcia/csrf first.' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' }
    });
}

// Devuelve una sesión nueva con las cookies que haya rotado el IMPI, sin mutar
// la recibida.
function conCookiesActualizadas(session, response) {
    const nuevas = extractCookies(response);
    if (!nuevas) return session;
    const mezcla = Object.assign(parseCookies(session.cookies), parseCookies(nuevas));
    return {
        csrf: session.csrf,
        cookies: sanearCookies(Object.entries(mezcla).map(([k, v]) => k + '=' + v).join('; ')),
        timestamp: Date.now()
    };
}

// Responde adjuntando la sesión actualizada para que el cliente la guarde.
function respuestaConSesion(data, status, session, request) {
    const headers = { 'Content-Type': 'application/json' };
    const token = serializarSesion(session);
    if (token) headers[SESSION_HEADER] = token;

    // Mantener al día también la copia en memoria, que es lo único que tienen
    // los clientes que aún no reenvían el token.
    if (request) {
        const key = getSessionKey(request);
        if (sessions.has(key)) sessions.set(key, session);
    }
    return new Response(JSON.stringify(data), { status, headers });
}

export default {
    async fetch(request, env, ctx) {
        // Manejar preflight CORS
        if (request.method === 'OPTIONS') {
            return handleCORS(request);
        }

        const url = new URL(request.url);
        const origin = request.headers.get('Origin') || '';

        // Limpiar sesiones expiradas
        limpiarSesionesViejas();

        // Verificar origen permitido
        if (!isOriginAllowed(origin)) {
            return new Response('Forbidden', { status: 403 });
        }

        const path = url.pathname;

        try {
            let response;

            // ===== Cuotas =====
            if (path === '/cuota' && request.method === 'POST') {
                let cuerpo = {};
                try { cuerpo = await request.json(); } catch (e) { /* cuerpo vacío */ }
                const consultar = (u, o) => fetch(u, { redirect: 'follow', ...(o || {}) });
                const ipCliente = request.headers.get('CF-Connecting-IP') || '';
                // El estudio del sitio público va por su propio camino (Turnstile, 1 al mes por IP).
                const r = cuerpo && cuerpo.tipo === 'viabilidad_sitio'
                    ? await atenderCuotaSitio(env, ipCliente, origin, cuerpo, Date.now(), consultar)
                    : await atenderCuota(env, ipCliente, cuerpo, Date.now(), consultar);
                return addCORSHeaders(new Response(JSON.stringify(r.datos), { status: r.status, headers: { 'Content-Type': 'application/json' } }), origin);
            }
            // ===== Limpieza de una sola vez (se quita al terminar) =====
            if (path === '/limpieza' && env.CUOTAS) {
                const r = await limpiarContadores(env.CUOTAS, request.method === 'POST');
                return addCORSHeaders(new Response(JSON.stringify(r), { status: 200, headers: { 'Content-Type': 'application/json' } }), origin);
            }
            const sinPase = await revisarPase(env, path, request, Date.now());
            if (sinPase) {
                return addCORSHeaders(new Response(JSON.stringify({ error: sinPase, cuota: true }), { status: 402, headers: { 'Content-Type': 'application/json' } }), origin);
            }

            // ===== Caché corta (solo el sitio público, con su pase) =====
            let claveCacheSitio = null;
            if (esOrigenSitio(origin) && cuotasActivas(env) && typeof caches !== 'undefined' && esRutaCacheableSitio(path, request.method)) {
                const paseSitio = await leerPase(env.CUOTA_SECRETO, request.headers.get(CUOTA_HEADER), Date.now());
                if (paseSitio && paseSitio.t === 'viabilidad_sitio') {
                    const cuerpoPeticion = request.method === 'POST' ? await request.clone().text() : '';
                    claveCacheSitio = new Request(await urlCacheSitio(path, cuerpoPeticion));
                    const guardada = await caches.default.match(claveCacheSitio);
                    if (guardada) {
                        return addCORSHeaders(new Response(guardada.body, {
                            status: 200, headers: { 'Content-Type': 'application/json', 'X-Cache': 'HIT' }
                        }), origin);
                    }
                }
            }

            // ===== Rutas MARCia =====
            if (path === '/marcia/csrf') {
                response = await handleMarciaCsrf(request);
            } else if (path === '/marcia/search') {
                response = await handleMarciaSearch(request);
            } else if (path === '/marcia/results') {
                response = await handleMarciaResults(request);
            } else if (path.startsWith('/marcia/view/')) {
                const markId = path.replace('/marcia/view/', '');
                response = await handleMarciaView(request, markId);
            } else if (path === '/marcia/imagen') {
                response = await handleMarciaImagen(request);
            } else if (path.startsWith('/marcia/miniatura/')) {
                response = await handleMarciaMiniatura(request, path.slice('/marcia/miniatura/'.length));
            }
            // ===== Rutas SIGA =====
            else if (path === '/siga/csrf') {
                response = await handleSigaCsrf(request);
            } else if (path === '/siga/search') {
                response = await handleSigaSearch(request);
            } else if (path === '/siga/ficha') {
                response = await handleSigaFicha(request);
            } else if (path === '/siga/areas') {
                response = await handleSigaAreas(request);
            }
            // ===== Rutas Marcanet =====
            else if (path === '/marcanet/session') {
                response = await handleMarcanetSession(request);
            } else if (path === '/marcanet/fonetica') {
                response = await handleMarcanetFonetica(request);
            } else if (path === '/marcanet/expediente') {
                response = await handleMarcanetExpediente(request);
            } else if (path === '/marcanet/registro') {
                response = await handleMarcanetRegistro(request);
            } else if (path === '/marcanet/titular') {
                response = await handleMarcanetTitular(request);
            } else if (path === '/marcanet/detail-link') {
                response = await handleMarcanetDetailLink(request);
            } else if (path === '/marcanet/full-detail') {
                // Ver la ficha de un expediente o registro no gasta búsquedas.
                // Pero con solo la denominación, esta ruta hace una búsqueda en
                // MARCia: esa parte necesita pase, igual que las demás búsquedas.
                // Sin él, se responde con lo que dé Marcanet y sin buscar.
                const conPase = !cuotasActivas(env) || !!(await leerPase(env.CUOTA_SECRETO, request.headers.get(CUOTA_HEADER), Date.now()));
                response = await handleMarcanetFullDetail(request, { buscarPorNombre: conPase });
            }
            // ===== Marcanet 2.0 (sustituye a Marcanet y MARCia desde el 31-dic-2026) =====
            else if (path.startsWith('/marcanet2/logo/')) {
                response = request.method === 'GET'
                    ? await atenderMcn2Logo(path.slice('/marcanet2/logo/'.length), (u, o) => fetch(u, o))
                    : jsonSimple({ error: 'Solo GET' }, 405);
            }
            else if (MCN2_RUTAS.includes(path)) {
                let cuerpo = {};
                if (request.method === 'POST') { try { cuerpo = await request.json(); } catch (e) { /* cuerpo vacío */ } }
                const r = request.method === 'POST'
                    ? await atenderMcn2(path, cuerpo, (u, o) => fetch(u, o), Date.now(), env && env.CUOTA_SECRETO)
                    : { status: 405, datos: { error: 'Solo POST' } };
                response = new Response(JSON.stringify(r.datos), { status: r.status, headers: { 'Content-Type': 'application/json; charset=utf-8' } });
            }
            // ===== Sesiones de los Tribunales Colegiados (SISE) =====
            else if (path === '/api/sesiones') {
                const sinPremium = request.method === 'GET' ? await revisarPaseSesiones(env, request, Date.now(), url) : null;
                if (request.method !== 'GET') {
                    response = new Response(JSON.stringify({ error: 'Solo GET' }), { status: 405, headers: { 'Content-Type': 'application/json; charset=utf-8' } });
                } else if (sinPremium) {
                    response = new Response(JSON.stringify({ error: sinPremium, premium: true }), { status: 402, headers: { 'Content-Type': 'application/json; charset=utf-8' } });
                } else {
                    const r = await atenderSesiones(url, env, {
                        fetch: (destino, opciones) => fetch(destino, opciones),
                        esperar: (ms) => new Promise(listo => setTimeout(listo, ms)),
                        ahora: () => Date.now(),
                        ip: request.headers.get('CF-Connecting-IP') || ''
                    });
                    response = new Response(JSON.stringify(r.datos), {
                        status: r.status,
                        headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
                    });
                }
            }
            // ===== Health check =====
            else if (path === '/health') {
                response = new Response(JSON.stringify({
                    status: 'ok',
                    version: WORKER_VERSION,
                    services: ['marcia', 'marcia-logotipo', 'siga', 'marcanet', 'marcanet2', 'sesiones', 'sesiones-listas'],
                    cuotas: cuotasActivas(env),
                    sitio: { turnstile: !!(env && env.TURNSTILE_SECRET) },
                    timestamp: new Date().toISOString()
                }), { headers: { 'Content-Type': 'application/json' } });
            }
            else {
                response = new Response('Not Found', { status: 404 });
            }

            // Lo que respondió bien se recuerda una hora para el sitio público.
            if (claveCacheSitio && response && response.status === 200) {
                try {
                    const texto = await response.clone().text();
                    if (respuestaCacheable(path, JSON.parse(texto))) {
                        const guardar = caches.default.put(claveCacheSitio, new Response(texto, {
                            headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=' + CACHE_SITIO_SEGUNDOS }
                        }));
                        if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(guardar); else await guardar;
                    }
                } catch (e) { /* si no se pudo guardar, la respuesta sale igual */ }
            }

            // Agregar headers CORS a la respuesta
            return addCORSHeaders(response, origin);

        } catch (error) {
            const errResponse = new Response(JSON.stringify({
                error: error.message,
                service: path.split('/')[1] || 'unknown'
            }), {
                status: 500,
                headers: { 'Content-Type': 'application/json' }
            });
            return addCORSHeaders(errResponse, origin);
        }
    }
};

// ==================== RESPUESTAS DEL IMPI (INICIO) ====================
// Cuando un servicio del IMPI se cae responde con error y el cuerpo vacío
// (MARCia daba 500 sin nada). Leerlo como JSON tronaba con "Unexpected end of
// JSON input" y ese texto técnico llegaba tal cual a la pantalla. Aquí se
// devuelve un mensaje que se entiende.
async function jsonDelIMPI(resp, servicio) {
    const texto = await resp.text();
    try {
        return { data: JSON.parse(texto) };
    } catch (e) {
        const mensaje = servicio + ' (IMPI) no está respondiendo' +
            (resp.status >= 400 ? ' (error ' + resp.status + ' de su servidor)' : '') +
            '. Suele ser temporal: intenta de nuevo más tarde.';
        return {
            respuesta: new Response(JSON.stringify({ error: mensaje, servicio, status: resp.status }), {
                status: 502,
                headers: { 'Content-Type': 'application/json' }
            })
        };
    }
}
// ==================== RESPUESTAS DEL IMPI (FIN) ====================

// ==================== MARCANET 2.0 (INICIO) ====================
// El IMPI retira Marcanet y MARCia el 31 de diciembre de 2026 y concentra sus
// búsquedas en Marcanet 2.0 (marcanet2.impi.gob.mx), que es una API JSON:
//   POST /marcanet2/fonetica   { denominacion, clases: ['25'], umbral }   (sin clases: todas)
//   POST /marcanet2/simple     { texto, clases, paginas }   (denominaciones que contienen el texto; hasta 3 páginas de 100)
//                              { texto, titular, apoderado, expediente, registro, clases, producto, viena,
//                                estatus, tipoSolicitud, fecha: { campo, desde, hasta }, pagina, porPagina }
//                                (con «pagina»: una sola página y un «continuar» para pedir las demás)
//   POST /marcanet2/figurativa { imagen (base64), clases, porPagina }   (logotipos parecidos, del más al menos)
//   POST /marcanet2/pagina     { continuar, pagina, porPagina }   (otra página de una búsqueda; no gasta búsquedas)
//   POST /marcanet2/numero     { expediente } o { registro }   (el número exacto; para la cartera y lo vigilado,
//                                no gasta búsquedas, como las fichas)
//   POST /marcanet2/detalles   { claves: [{ t, a, e }] }   (estatus, registro y vigencia; hasta 50)
//   POST /marcanet2/expediente { t, a, e }   (la ficha: productos y servicios, Viena, titulares)
// Un expediente se identifica por tipo de solicitud, año y número (t, a, e).
// Todo sale compacto y sin datos de contacto de los titulares:
//   { t, a, e, registro, clases, denominacion, estatus, vigencia, presentacion,
//     registroFecha, tipoSolicitud, tipoMarca, titulares, puntaje, imagen }
// «continuar» lleva la búsqueda firmada (con CUOTA_SECRETO), así que paginar
// no pide otro pase ni deja cambiar lo que se busca.
// La API pide un par antifalsificación (su cookie más la cabecera
// X-XSRF-TOKEN): se pide uno, se reusa unos minutos y, si el IMPI lo rechaza,
// se pide otro una vez.
// También pide saber qué programa consulta: sin la cabecera User-Agent responde
// 403, y el fetch de Cloudflare no la pone solo. Va en todas las peticiones.
const MCN2_ORIGEN = 'https://marcanet2.impi.gob.mx';
const MCN2_BASE = MCN2_ORIGEN + '/ApiBusquedaMarcas/';
const MCN2_AGENTE = 'consulta-marcas/1.0';
const MCN2_MAX_RESULTADOS = 300;   // de la fonética, los más parecidos (llega a dar 1000)
const MCN2_PAGINAS = 3;            // de la simple; su página es de 100 como máximo
const MCN2_POR_PAGINA = 100;
const MCN2_MAX_CLAVES = 50;
const MCN2_MAX_CLASES = 20;
const MCN2_VIDA_PERMISO = 10 * 60 * 1000;
const MCN2_VIDA_CONTINUAR = 2 * 60 * 60 * 1000;
const MCN2_MAX_IMAGEN = 3000000;   // caracteres de base64 (unos 2 MB de imagen)
const MCN2_MAX_PAGINA = 1000;
const MCN2_RUTAS = ['/marcanet2/fonetica', '/marcanet2/simple', '/marcanet2/figurativa', '/marcanet2/pagina', '/marcanet2/numero', '/marcanet2/detalles', '/marcanet2/expediente'];
// Las miniaturas de los logotipos las sirve el IMPI desde su CDN.
const MCN2_IMAGEN_CDN = /^https:\/\/[a-z0-9]+\.cloudfront\.net\/[\w\/.%-]+$/i;
let mcn2Permiso = null;

const MCN2_CAIDO = 'Marcanet (IMPI) no está respondiendo';
const MCN2_TEMPORAL = '. Suele ser temporal: intenta de nuevo en unos minutos.';

function mcn2Texto(v, max) {
    return String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max || 300);
}

/** "2036-07-15T00:00:00" → "2036-07-15"; lo que no sea fecha, null. */
function mcn2Fecha(v) {
    const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(v || ''));
    return m ? m[1] : null;
}

/** Las clases de Niza válidas, como texto y sin repetir. */
function mcn2Clases(v) {
    const vistas = [];
    for (const x of Array.isArray(v) ? v : []) {
        const n = Number(x);
        if (Number.isInteger(n) && n >= 1 && n <= 45 && !vistas.includes(String(n))) vistas.push(String(n));
    }
    return vistas.slice(0, MCN2_MAX_CLASES);
}

/** { t, a, e } con números razonables; si no, null. */
function mcn2Clave(c) {
    const t = Number(c && c.t), a = Number(c && c.a), e = Number(c && c.e);
    if (!Number.isInteger(t) || t < 1 || t > 99) return null;
    if (!Number.isInteger(a) || a < 1800 || a > 2200) return null;
    if (!Number.isInteger(e) || e < 1 || e > 99999999) return null;
    return { t, a, e };
}

function mcn2Cookies(resp) {
    let lista = [];
    if (typeof resp.headers.getSetCookie === 'function') lista = resp.headers.getSetCookie();
    if (!lista.length) {
        const crudo = resp.headers.get('set-cookie');
        // Varias cookies en una sola cabecera: se separan en la coma que va
        // antes de «nombre=», no en la de las fechas («Sat, 19 Dec…»).
        if (crudo) lista = crudo.split(/,(?=\s*[^;,=\s]+=)/);
    }
    return lista.map(c => String(c).split(';')[0].trim()).filter(Boolean);
}

async function mcn2PermisoDe(consultar, ahora, renovar) {
    if (!renovar && mcn2Permiso && mcn2Permiso.hasta > ahora) return mcn2Permiso;
    const resp = await consultar(MCN2_BASE + 'antiforgery/token', {
        headers: { 'User-Agent': MCN2_AGENTE, 'Accept': 'application/json', 'Referer': MCN2_ORIGEN + '/' }
    });
    try { await resp.text(); } catch (e) { /* sin cuerpo */ }
    const cookies = mcn2Cookies(resp);
    const xsrf = cookies.map(c => /^XSRF-TOKEN=(.+)$/.exec(c)).find(Boolean);
    if (!resp.ok || !xsrf) throw new Error(MCN2_CAIDO + ' (no entregó su permiso de consulta' + (resp.ok ? '' : ', error ' + resp.status + ' de su servidor') + ')' + MCN2_TEMPORAL);
    let valor = xsrf[1];
    try { valor = decodeURIComponent(valor); } catch (e) { /* ya venía limpio */ }
    mcn2Permiso = { cookies, xsrf: valor, hasta: ahora + MCN2_VIDA_PERMISO };
    return mcn2Permiso;
}

/** Una petición a la API; devuelve su «Data» o lanza un error que se entiende. */
async function mcn2Pedir(consultar, ruta, cuerpo, ahora) {
    for (let intento = 0; intento < 2; intento++) {
        const permiso = await mcn2PermisoDe(consultar, ahora, intento > 0);
        const resp = await consultar(MCN2_BASE + ruta, {
            method: 'POST',
            headers: {
                'User-Agent': MCN2_AGENTE, 'Content-Type': 'application/json', 'Accept': 'application/json',
                'X-XSRF-TOKEN': permiso.xsrf, 'Cookie': permiso.cookies.join('; '),
                'Origin': MCN2_ORIGEN, 'Referer': MCN2_ORIGEN + '/'
            },
            body: JSON.stringify(cuerpo)
        });
        // Un permiso vencido o rechazado llega como 400, 401 o 403: otro, una vez.
        if ((resp.status === 400 || resp.status === 401 || resp.status === 403) && intento === 0) {
            try { await resp.text(); } catch (e) { /* nada */ }
            mcn2Permiso = null;
            continue;
        }
        const texto = await resp.text();
        let datos = null;
        try { datos = JSON.parse(texto); } catch (e) { /* no es JSON */ }
        if (!resp.ok || !datos || typeof datos !== 'object') {
            throw new Error(MCN2_CAIDO + (resp.status >= 400 ? ' (error ' + resp.status + ' de su servidor)' : '') + MCN2_TEMPORAL);
        }
        if (datos.Result && datos.Result.Status === false) {
            throw new Error('Marcanet (IMPI) rechazó la consulta' + (datos.Result.Error ? ': ' + mcn2Texto(datos.Result.Error, 200) : '') + MCN2_TEMPORAL);
        }
        return datos.Data;
    }
    throw new Error(MCN2_CAIDO + MCN2_TEMPORAL);
}

function mcn2Titulares(lista, campoNombre, campoRelacion) {
    const todos = (Array.isArray(lista) ? lista : []).map(i => ({
        nombre: mcn2Texto(i && i[campoNombre], 200),
        relacion: campoRelacion ? mcn2Texto(i && i[campoRelacion], 60).toUpperCase() : 'TITULAR'
    })).filter(i => i.nombre);
    // Solo el titular actual; los anteriores, licenciatarios y apoderados, no.
    const titulares = todos.filter(i => i.relacion === 'TITULAR').map(i => i.nombre);
    return Array.from(new Set(titulares.length ? titulares : todos.slice(0, 1).map(i => i.nombre)));
}

/** Un resultado de búsqueda (o de result-details), compacto. */
function mcn2Compacto(r) {
    const g = (r && r.DatosGenerales) || {};
    const registro = Number(g.Registro);
    return {
        t: Number(g.IdTipoSolicitud) || 0, a: Number(g.AnoSolicitud) || 0, e: Number(g.Expediente) || 0,
        registro: registro > 0 ? registro : null,
        clases: mcn2Texto(g.TxtClases, 160),
        denominacion: mcn2Texto(g.Denominacion || (r && r.SignoDistintivo && r.SignoDistintivo.Denominacion), 300),
        estatus: g.Estatus == null || g.Estatus === '' ? null : mcn2Texto(g.Estatus, 60),
        vigencia: mcn2Fecha(g.FechaVigencia),
        presentacion: mcn2Fecha(g.FechaRecepcion),
        registroFecha: mcn2Fecha(g.FechaRegistro),
        tipoSolicitud: mcn2Texto(g.TipoSolicitud, 80),
        tipoMarca: mcn2Texto(g.TipoMarca, 40),
        titulares: mcn2Titulares(r && r.Interesado, 'NombreInteresado', 'RelacionDescripcion'),
        puntaje: r && r.Coincidencia && r.Coincidencia.Score != null ? Number(r.Coincidencia.Score) : null,
        imagen: r && r.SignoDistintivo && MCN2_IMAGEN_CDN.test(String(r.SignoDistintivo.Imagen || '')) ? String(r.SignoDistintivo.Imagen) : null
    };
}

/** Solo los nombres de una lista de personas (sin domicilio, teléfono ni correo). */
function mcn2Nombres(lista, max) {
    return Array.from(new Set((Array.isArray(lista) ? lista : []).map(i => mcn2Texto(i && i.Nombre, 200)).filter(Boolean))).slice(0, max || 10);
}

/** La ficha de un expediente, compacta: lo que ampara en cada clase. */
function mcn2Expediente(d) {
    if (!d || typeof d !== 'object') return null;
    const registro = Number(d.NumRegistro);
    const productos = (Array.isArray(d.ProductosServicios) ? d.ProductosServicios : [])
        .map(p => ({ clase: Number(p && p.Clase), texto: mcn2Texto(p && p.Producto, 2000) }))
        .filter(p => Number.isInteger(p.clase) && p.clase >= 1 && p.clase <= 45);
    return {
        t: Number(d.TipoSolicitud) || 0, a: Number(d.AnoSolicitud) || 0, e: Number(d.ExpedienteNumero) || 0,
        registro: registro > 0 ? registro : null,
        denominacion: mcn2Texto(d.Denominacion && d.Denominacion.Texto, 300),
        vigencia: mcn2Fecha(d.FechaVigencia),
        presentacion: mcn2Fecha(d.FechaPresentacion),
        registroFecha: mcn2Fecha(d.FechaRegistro),
        tipoSolicitud: mcn2Texto(d.TipoSolicitudDescripcion, 80),
        titulares: mcn2Titulares(d.Titulares, 'Nombre', null),
        productos,
        baja: !!Number(d.IndBaja),
        clases: mcn2Texto(d.TextoClases, 160),
        tipoMarca: mcn2Texto(d.TipoComposicionDescripcion || d.TipoMarcaDescripcion, 40),
        origen: mcn2Texto(d.OrigenDescripcion, 60),
        oficina: mcn2Texto(d.OficinaReceptoraDescripcion, 80),
        primerUso: mcn2Fecha(d.FechaPrimerUso),
        oposicion: mcn2Fecha(d.FechaOposicion),
        descripcion: mcn2Texto(d.DescripcionMarca, 1000),
        leyendas: mcn2Texto(d.LeyendasFiguras, 500),
        traduccion: mcn2Texto(d.Traduccion, 300),
        transliteracion: mcn2Texto(d.Transliteracion, 300),
        viena: (Array.isArray(d.CodigoViena) ? d.CodigoViena : []).map(v => ({
            codigo: mcn2Texto(v && v.Codigo, 20), descripcion: mcn2Texto(v && v.Descripcion, 300)
        })).filter(v => v.codigo).slice(0, 40),
        licenciatarios: mcn2Nombres(d.Licenciatarios, 10),
        titularesAnteriores: mcn2Nombres(d.TitularesAnteriores, 10),
        nacionalidad: mcn2Texto(Array.isArray(d.Titulares) && d.Titulares[0] && d.Titulares[0].Nacionalidad, 10)
    };
}

function mcn2BusquedaSimple(texto, clases, pagina) {
    return mcn2BusquedaCampos({ texto, clases }, pagina, MCN2_POR_PAGINA);
}

const MCN2_CAMPOS_FECHA = { presentacion: 'FECHA_PRESENTACION', registro: 'FECHA_REGISTRO', vigencia: 'FECHA_VIGENCIA' };

/** Lo que se puede buscar con la búsqueda simple, limpio. */
function mcn2Consulta(c) {
    c = c || {};
    const numero = v => { const t = String(v == null ? '' : v).replace(/[\s,.]/g, ''); return /^\d{1,8}$/.test(t) ? String(Number(t)) : ''; };
    const dia = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : '';
    const f = c.fecha && typeof c.fecha === 'object' ? c.fecha : {};
    const fecha = MCN2_CAMPOS_FECHA[f.campo] && (dia(f.desde) || dia(f.hasta)) ? { campo: f.campo, desde: dia(f.desde), hasta: dia(f.hasta) } : null;
    const tipo = Number(c.tipoSolicitud);
    return {
        texto: mcn2Texto(c.texto, 100),
        titular: mcn2Texto(c.titular, 150),
        apoderado: mcn2Texto(c.apoderado, 150),
        expediente: numero(c.expediente),
        registro: numero(c.registro),
        clases: mcn2Clases(c.clases),
        producto: mcn2Texto(c.producto, 100),
        viena: /^\d{1,2}(\.\d{1,2}){0,2}$/.test(String(c.viena || '').trim()) ? String(c.viena).trim() : '',
        // 1 en trámite, 2 concedido, 3 terminado (los valores de Marcanet 2.0)
        estatus: ['1', '2', '3'].includes(String(c.estatus)) ? String(c.estatus) : '',
        tipoSolicitud: Number.isInteger(tipo) && tipo >= 1 && tipo <= 99 ? String(tipo) : '',
        fecha
    };
}

/** ¿Trae algo que buscar? (las fechas, el estatus o el tipo solos no bastan) */
function mcn2HayQueBuscar(q) {
    return q.texto.length >= 2 || q.titular.length >= 2 || q.apoderado.length >= 2 || !!q.expediente || !!q.registro ||
        q.producto.length >= 2 || !!q.viena;
}

/**
 * La búsqueda simple de Marcanet 2.0: un grupo por campo (se cumplen todos) y
 * uno con las clases (basta una). Denominación y titular «contienen» el
 * texto; expediente y registro son el número exacto.
 */
function mcn2BusquedaCampos(q, pagina, porPagina) {
    const campos = [['texto', 'NOM_DENOMINACION'], ['titular', 'NOMBRE_TITULAR'], ['apoderado', 'NOMBRE_APODERADO'], ['expediente', 'EXPEDIENTE'],
        ['registro', 'REGISTRO'], ['producto', 'PRODUCTO'], ['viena', 'COD_VIENA'], ['estatus', 'FT_ESTATUS_SOLICITUD'], ['tipoSolicitud', 'TIPO_SOLICITUD']];
    const condicion = (campo, operador, valor) => ({ GroupOperator: 1, Conditions: [{ Type: 0, Field: campo, Operator: operador, Value: valor }], SubGroups: [] });
    const grupos = campos.filter(([k]) => q[k]).map(([k, campo]) => condicion(campo, 0, q[k]));
    if (q.clases && q.clases.length) grupos.push({ GroupOperator: 1, Conditions: q.clases.map(c => ({ Type: 0, Field: 'COD_CLASE', Operator: 0, Value: c })), SubGroups: [] });
    // Fechas: «Entre» (3) va como «desde|hasta»; con una sola, >= (4) o <= (5).
    if (q.fecha && MCN2_CAMPOS_FECHA[q.fecha.campo]) {
        const campo = MCN2_CAMPOS_FECHA[q.fecha.campo];
        if (q.fecha.desde && q.fecha.hasta) grupos.push(condicion(campo, 3, q.fecha.desde + '|' + q.fecha.hasta));
        else if (q.fecha.desde) grupos.push(condicion(campo, 4, q.fecha.desde));
        else if (q.fecha.hasta) grupos.push(condicion(campo, 5, q.fecha.hasta));
    }
    return {
        UseNameSimilarity: false, UseSynonyms: false,
        SearchGroup: { SubGroups: grupos, GroupOperator: 0, Conditions: [] },
        OrderBy: null, NumeroPagina: pagina, LargoPagina: porPagina
    };
}

function mcn2Entero(v, min, max, defecto) {
    const n = Math.round(Number(v));
    return Number.isFinite(n) && n >= min ? Math.min(max, n) : defecto;
}

/** La búsqueda, firmada, para pedir sus otras páginas sin otro pase. */
async function mcn2Continuar(secreto, consulta, ahora) {
    const datos = b64url(new TextEncoder().encode(JSON.stringify({ q: consulta, e: ahora + MCN2_VIDA_CONTINUAR })));
    return datos + '.' + (secreto ? await firmar(secreto, datos) : 'sin-firma');
}

async function mcn2LeerContinuar(secreto, token, ahora) {
    if (typeof token !== 'string' || token.length > 4000 || token.indexOf('.') < 0) return null;
    const [datos, firma] = token.split('.');
    if (secreto && await firmar(secreto, datos) !== firma) return null;
    try {
        const s = atob(datos.replace(/-/g, '+').replace(/_/g, '/'));
        const json = JSON.parse(decodeURIComponent(escape(s)));
        return json && json.e > ahora && json.q && typeof json.q === 'object' ? json.q : null;
    } catch (e) { return null; }
}

/** Una página de resultados, con lo necesario para pedir las demás. */
async function mcn2Pagina(data, pagina, consulta, secreto, ahora) {
    const lote = (data && Array.isArray(data.Results)) ? data.Results : [];
    const results = lote.map(mcn2Compacto).filter(r => r.e && (r.denominacion || r.imagen));
    const total = Number(data && data.TotalRecords) || 0;
    return {
        status: 200,
        datos: {
            total, pagina,
            paginas: Number(data && data.TotalPages) || (total ? Math.ceil(total / consulta.porPagina) : 1),
            hayMas: !!(data && data.HasNextPage),
            results,
            continuar: await mcn2Continuar(secreto, consulta, ahora)
        }
    };
}

function mcn2PeticionFigurativa(consulta, imagen, pagina) {
    return {
        file: imagen || null, ignore_quality: 1, datasets: 'MXS',
        classes: consulta.clases && consulta.clases.length ? consulta.clases.join(',') : null,
        search_id: imagen ? null : consulta.searchId, results_per_page: consulta.porPagina, page: pagina
    };
}

/**
 * GET /marcanet2/logo/{tipo}-{año}-{expediente}: el logotipo de un expediente
 * (api/Logo, que Marcanet 2.0 sirve sin permiso). La app lo necesita como
 * datos para ponerlo en el PDF: en pantalla lo pide directo, pero el IMPI no
 * da permiso (CORS) para leerlo desde otra página. `consultar` es fetch.
 */
async function atenderMcn2Logo(clave, consultar) {
    const m = /^(\d{1,2})-(\d{4})-(\d{1,8})$/.exec(String(clave || ''));
    if (!m) return jsonSimple({ error: 'Expediente no válido' }, 400);
    let resp;
    try {
        resp = await consultar(MCN2_BASE + 'api/Logo?Type=' + Number(m[1]) + '&Year=' + Number(m[2]) + '&Number=' + Number(m[3]), {
            headers: { 'User-Agent': MCN2_AGENTE, 'Accept': 'image/png,image/jpeg,image/*;q=0.8', 'Referer': MCN2_ORIGEN + '/' }
        });
    } catch (e) {
        return jsonSimple({ error: MCN2_CAIDO + MCN2_TEMPORAL }, 502);
    }
    if (!resp.ok) return jsonSimple({ error: 'Marcanet 2.0 no tiene imagen para este expediente', status: resp.status }, resp.status === 404 ? 404 : 502);
    const bytes = new Uint8Array(await resp.arrayBuffer());
    if (bytes.length > MINIATURA_MAX_BYTES) return jsonSimple({ error: 'La imagen es demasiado grande' }, 502);
    const tipo = tipoDeMiniatura(resp.headers.get('Content-Type'), bytes);
    if (!tipo) return jsonSimple({ error: 'Marcanet 2.0 no devolvió una imagen para este expediente' }, 502);
    return new Response(bytes, { status: 200, headers: { 'Content-Type': tipo, 'Cache-Control': 'public, max-age=86400' } });
}

/**
 * Atiende una ruta /marcanet2/…; `consultar` es fetch (inyectado para las
 * pruebas). → { status, datos }
 */
async function atenderMcn2(path, cuerpo, consultar, ahora, secreto) {
    cuerpo = cuerpo && typeof cuerpo === 'object' ? cuerpo : {};
    try {
        if (path === '/marcanet2/fonetica') {
            const denominacion = mcn2Texto(cuerpo.denominacion, 100);
            if (!denominacion) return { status: 400, datos: { error: 'Falta la denominación' } };
            const clases = mcn2Clases(cuerpo.clases);
            const umbral = Math.min(100, Math.max(60, Math.round(Number(cuerpo.umbral) || 75)));
            const data = await mcn2Pedir(consultar, 'api/search/phonetic',
                { NomDenominacion: denominacion, Umbral: umbral, Ids: null, CodigosViena: null, ClaseNiza: clases.length ? clases : null }, ahora);
            const todos = (data && Array.isArray(data.Results)) ? data.Results : [];
            const results = todos.map(mcn2Compacto).filter(r => r.e && r.denominacion)
                .sort((x, y) => (y.puntaje || 0) - (x.puntaje || 0)).slice(0, MCN2_MAX_RESULTADOS);
            return { status: 200, datos: { total: Number(data && data.TotalRecords) || todos.length, results } };
        }
        if (path === '/marcanet2/simple' && cuerpo.pagina != null) {
            const q = mcn2Consulta(cuerpo);
            if (!mcn2HayQueBuscar(q)) {
                return { status: 400, datos: { error: 'Falta lo que se va a buscar' } };
            }
            const consulta = Object.assign({ tipo: 'simple', porPagina: mcn2Entero(cuerpo.porPagina, 10, MCN2_POR_PAGINA, 50) }, q);
            const pagina = mcn2Entero(cuerpo.pagina, 1, MCN2_MAX_PAGINA, 1);
            const data = await mcn2Pedir(consultar, 'api/search/simple', mcn2BusquedaCampos(consulta, pagina, consulta.porPagina), ahora);
            return await mcn2Pagina(data, pagina, consulta, secreto, ahora);
        }
        if (path === '/marcanet2/figurativa') {
            const imagen = typeof cuerpo.imagen === 'string' ? cuerpo.imagen.replace(/^data:image\/[\w.+-]+;base64,/i, '').replace(/\s+/g, '') : '';
            if (!imagen) return { status: 400, datos: { error: 'Falta la imagen' } };
            if (imagen.length > MCN2_MAX_IMAGEN || !/^[A-Za-z0-9+/]+={0,2}$/.test(imagen)) {
                return { status: 400, datos: { error: 'La imagen no es válida o pesa más de 2 MB' } };
            }
            const consulta = { tipo: 'figurativa', searchId: null, clases: mcn2Clases(cuerpo.clases), porPagina: mcn2Entero(cuerpo.porPagina, 10, MCN2_POR_PAGINA, 50) };
            const data = await mcn2Pedir(consultar, 'api/search/figurative', mcn2PeticionFigurativa(consulta, imagen, 1), ahora);
            consulta.searchId = data && data.SearchId != null ? mcn2Entero(data.SearchId, 1, 1e12, null) : null;
            return await mcn2Pagina(data, 1, consulta, secreto, ahora);
        }
        if (path === '/marcanet2/pagina') {
            const consulta = await mcn2LeerContinuar(secreto, cuerpo.continuar, ahora);
            if (!consulta || (consulta.tipo !== 'simple' && consulta.tipo !== 'figurativa')) {
                return { status: 400, datos: { error: 'La búsqueda ya venció: vuelve a buscar.', vencida: true } };
            }
            const pagina = mcn2Entero(cuerpo.pagina, 1, MCN2_MAX_PAGINA, 1);
            // Para exportar se puede pedir de 100 en 100; lo buscado no cambia.
            if (cuerpo.porPagina != null) consulta.porPagina = mcn2Entero(cuerpo.porPagina, 10, MCN2_POR_PAGINA, consulta.porPagina);
            const data = consulta.tipo === 'figurativa'
                ? await mcn2Pedir(consultar, 'api/search/figurative', mcn2PeticionFigurativa(consulta, null, pagina), ahora)
                : await mcn2Pedir(consultar, 'api/search/simple', mcn2BusquedaCampos(consulta, pagina, consulta.porPagina), ahora);
            return await mcn2Pagina(data, pagina, consulta, secreto, ahora);
        }
        if (path === '/marcanet2/simple') {
            const texto = mcn2Texto(cuerpo.texto, 100);
            if (texto.length < 2) return { status: 400, datos: { error: 'Falta el texto a buscar' } };
            const clases = mcn2Clases(cuerpo.clases);
            // Cada página tarda unos 3 segundos: quien llama puede pedir menos.
            const paginas = Math.min(MCN2_PAGINAS, Math.max(1, Math.round(Number(cuerpo.paginas) || MCN2_PAGINAS)));
            const results = [];
            let total = 0;
            for (let pagina = 1; pagina <= paginas; pagina++) {
                const data = await mcn2Pedir(consultar, 'api/search/simple', mcn2BusquedaSimple(texto, clases, pagina), ahora);
                const lote = (data && Array.isArray(data.Results)) ? data.Results : [];
                total = Number(data && data.TotalRecords) || total;
                results.push(...lote.map(mcn2Compacto).filter(r => r.e && r.denominacion));
                if (!data || !data.HasNextPage || !lote.length) break;
            }
            return { status: 200, datos: { total: total || results.length, results } };
        }
        if (path === '/marcanet2/numero') {
            const q = mcn2Consulta({ expediente: cuerpo.expediente, registro: cuerpo.registro });
            if (!q.expediente && !q.registro) return { status: 400, datos: { error: 'Falta el número de expediente o de registro' } };
            // Solo uno de los dos: un número exacto da a lo más unos cuantos expedientes.
            const solo = q.expediente ? { texto: '', expediente: q.expediente } : { texto: '', registro: q.registro };
            const data = await mcn2Pedir(consultar, 'api/search/simple', mcn2BusquedaCampos(solo, 1, 10), ahora);
            const lote = (data && Array.isArray(data.Results)) ? data.Results : [];
            return { status: 200, datos: { results: lote.map(mcn2Compacto).filter(r => r.e) } };
        }
        if (path === '/marcanet2/detalles') {
            const claves = (Array.isArray(cuerpo.claves) ? cuerpo.claves : []).map(mcn2Clave).filter(Boolean).slice(0, MCN2_MAX_CLAVES);
            if (!claves.length) return { status: 400, datos: { error: 'Faltan los expedientes' } };
            const data = await mcn2Pedir(consultar, 'api/Expediente/result-details',
                { Keys: claves.map(c => ({ TipoSolicitud: c.t, AnoSolicitud: c.a, Expediente: c.e })) }, ahora);
            const lista = Array.isArray(data) ? data : (data && Array.isArray(data.Results) ? data.Results : []);
            return { status: 200, datos: { results: lista.map(mcn2Compacto).filter(r => r.e) } };
        }
        if (path === '/marcanet2/expediente') {
            const c = mcn2Clave(cuerpo);
            if (!c) return { status: 400, datos: { error: 'Falta el expediente' } };
            const data = await mcn2Pedir(consultar, 'api/Expediente', { Type: c.t, Year: c.a, Expediente: c.e }, ahora);
            return { status: 200, datos: { expediente: mcn2Expediente(data) } };
        }
        return { status: 404, datos: { error: 'Ruta desconocida' } };
    } catch (e) {
        return { status: 502, datos: { error: (e && e.message) || (MCN2_CAIDO + MCN2_TEMPORAL), servicio: 'marcanet2' } };
    }
}
// ==================== MARCANET 2.0 (FIN) ====================

// ==================== LOGOTIPO MARCia (INICIO) ====================
// La búsqueda por logotipo de MARCia va en dos pasos: se sube la imagen
// (POST /marcas/search/internal/image/upload/bulk, con un solo campo
// «files») y se busca en /record con el id que devuelve, como cualquier otra
// búsqueda: { _type: 'Search$Quick', query, images: [{ id, segment }] }. Aquí
// está la subida (/marcia/imagen); la búsqueda sigue por /marcia/search.
//
// Lo que acepta MARCia (revisado en su sitio en noviembre de 2026): PNG, JPG,
// GIF y BMP. WEBP, SVG y un archivo que no es imagen le dan error 500 con el
// cuerpo vacío; su servidor corta lo que pase de ~8 MiB (413) y reduce las
// imágenes grandes. La app ya manda la imagen redibujada y reducida; esto es
// la última revisión antes de reenviarla, para no pasarle al IMPI otra cosa.
const IMAGEN_MAX_BYTES = 5 * 1024 * 1024;
const IMAGEN_FORMATOS = [
    { tipo: 'image/png', ext: 'png', firma: [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A] },
    { tipo: 'image/jpeg', ext: 'jpg', firma: [0xFF, 0xD8, 0xFF] },
    { tipo: 'image/gif', ext: 'gif', firma: [0x47, 0x49, 0x46, 0x38] },
    { tipo: 'image/bmp', ext: 'bmp', firma: [0x42, 0x4D] }
];
// El id de una imagen subida (un UUID hoy) y el de una marca (RM202002404330).
const ID_IMAGEN_RE = /^[A-Za-z0-9_-]{1,100}$/;
const ID_MARCA_RE = /^[A-Z]{1,4}[0-9]{4,20}$/;
// Las miniaturas de los resultados pesan unos KB; esto es un tope generoso.
const MINIATURA_MAX_BYTES = 1024 * 1024;

/** El formato de la imagen por sus primeros bytes, no por el nombre ni por el tipo que declara. */
function formatoDeImagen(bytes) {
    if (!bytes || !bytes.length) return null;
    return IMAGEN_FORMATOS.find(f => f.firma.every((b, i) => bytes[i] === b)) || null;
}

/** { formato } si la imagen se puede mandar a MARCia; si no, { error, status }. */
function revisarImagen(bytes) {
    if (!bytes || !bytes.length) return { error: 'No llegó ninguna imagen.', status: 400 };
    if (bytes.length > IMAGEN_MAX_BYTES) return { error: 'La imagen pesa más de 5 MB. Usa una más ligera.', status: 413 };
    const formato = formatoDeImagen(bytes);
    if (!formato) return { error: 'MARCia solo acepta imágenes PNG, JPG, GIF o BMP.', status: 415 };
    return { formato };
}

/** Un recorte como los de MARCia: { mode: 0 (lazo) o 1 (rectángulo), polygon: [[x, y], …] }. */
function segmentoValido(s) {
    if (!s || typeof s !== 'object' || (s.mode !== 0 && s.mode !== 1)) return false;
    const p = s.polygon;
    return Array.isArray(p) && p.length >= 3 && p.length <= 2000 &&
        p.every(v => Array.isArray(v) && v.length === 2 && v.every(n => typeof n === 'number' && isFinite(n) && n >= 0 && n <= 100000));
}

/**
 * Lo que responde MARCia al subir: [{ id, width, height, autoSegmentCrop,
 * autoSegmentLasso }]. Se pasa solo lo que sirve para buscar; null si no trae
 * ninguna imagen utilizable.
 */
function leerSubidaImagen(data) {
    if (!Array.isArray(data)) return null;
    const imagenes = data.filter(x => x && typeof x.id === 'string' && ID_IMAGEN_RE.test(x.id)).map(x => ({
        id: x.id,
        width: Math.max(0, Math.round(Number(x.width) || 0)),
        height: Math.max(0, Math.round(Number(x.height) || 0)),
        autoSegmentCrop: segmentoValido(x.autoSegmentCrop) ? { mode: x.autoSegmentCrop.mode, polygon: x.autoSegmentCrop.polygon } : null
    }));
    return imagenes.length ? imagenes : null;
}

/**
 * La página de MARCia declara la fecha de su última indexación
 * (window.VARS.lastIndexingDate, «02 Feb 2020» en noviembre de 2026). La app
 * la muestra junto a los resultados por logotipo. null si no viene.
 */
function fechaIndexacion(html) {
    const m = String(html || '').match(/lastIndexingDate\s*:\s*['"]([^'"<>]{1,40})['"]/);
    return m ? m[1].trim() : null;
}
/**
 * El tipo de una miniatura: el que declara MARCia si es de imagen; si no, por
 * sus primeros bytes. null si no es una imagen (por ejemplo, una página de
 * error en HTML).
 */
function tipoDeMiniatura(declarado, bytes) {
    const t = String(declarado || '').split(';')[0].trim().toLowerCase();
    if (/^image\/(png|jpeg|gif|bmp|webp)$/.test(t)) return t;
    const f = formatoDeImagen(bytes);
    if (f) return f.tipo;
    const ascii = (a, b) => String.fromCharCode.apply(null, Array.prototype.slice.call(bytes, a, b));
    return bytes && bytes.length > 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP' ? 'image/webp' : null;
}
// ==================== LOGOTIPO MARCia (FIN) ====================

// ==================== MARCia HANDLERS ====================

async function handleMarciaCsrf(request) {
    const sessionKey = getSessionKey(request);

    // Fetch la página de MARCia para obtener CSRF token y cookies
    const resp = await fetch(MARCIA_BASE + '/marcas/search/quick', {
        headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
            'Accept': 'text/html,application/xhtml+xml'
        },
        redirect: 'follow'
    });

    const html = await resp.text();

    // Extraer CSRF token
    const csrfMatch = html.match(/<meta\s+name="_csrf"\s+content="([^"]+)"/);
    if (!csrfMatch) {
        return new Response(JSON.stringify({ error: 'No CSRF token found' }), {
            status: 502,
            headers: { 'Content-Type': 'application/json' }
        });
    }

    const session = {
        csrf: csrfMatch[1],
        cookies: sanearCookies(extractCookies(resp)),
        timestamp: Date.now()
    };

    // Se guarda también en memoria para los clientes que todavía no reenvían
    // el token de sesión.
    sessions.set(sessionKey, session);

    // La sesión viaja en la cabecera; el cuerpo se mantiene igual que antes,
    // más la fecha de indexación que declara MARCia (para la búsqueda por
    // logotipo).
    return respuestaConSesion({ csrf: session.csrf, sessionActive: true, indexacion: fechaIndexacion(html) }, 200, session, null);
}

async function handleMarciaSearch(request) {
    const session = obtenerSesionMARCia(request);
    if (!session) return respuestaSinSesionMARCia();

    const body = await request.json();

    const resp = await fetch(MARCIA_BASE + '/marcas/search/internal/record', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Accept': 'application/json',
            'X-XSRF-TOKEN': session.csrf,
            'Cookie': session.cookies,
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
            'Referer': MARCIA_BASE + '/marcas/search/quick',
            'Origin': MARCIA_BASE
        },
        body: JSON.stringify(body)
    });

    const leido = await jsonDelIMPI(resp, 'MARCia');
    if (leido.respuesta) return leido.respuesta;
    return respuestaConSesion(leido.data, resp.status, conCookiesActualizadas(session, resp), request);
}

async function handleMarciaResults(request) {
    const session = obtenerSesionMARCia(request);
    if (!session) return respuestaSinSesionMARCia();

    const body = await request.json();

    const resp = await fetch(MARCIA_BASE + '/marcas/search/internal/result', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Accept': 'application/json',
            'X-XSRF-TOKEN': session.csrf,
            'Cookie': session.cookies,
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
            'Referer': MARCIA_BASE + '/marcas/search/result',
            'Origin': MARCIA_BASE
        },
        body: JSON.stringify(body)
    });

    const leido = await jsonDelIMPI(resp, 'MARCia');
    if (leido.respuesta) return leido.respuesta;
    return respuestaConSesion(leido.data, resp.status, conCookiesActualizadas(session, resp), request);
}

async function handleMarciaView(request, markId) {
    const session = obtenerSesionMARCia(request);
    if (!session) return respuestaSinSesionMARCia();

    const resp = await fetch(MARCIA_BASE + '/marcas/search/internal/view/' + encodeURIComponent(markId), {
        headers: {
            'Accept': 'application/json',
            'X-XSRF-TOKEN': session.csrf,
            'Cookie': session.cookies,
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
            'Referer': MARCIA_BASE + '/marcas/search/result',
            'Origin': MARCIA_BASE
        }
    });

    const leido = await jsonDelIMPI(resp, 'MARCia');
    if (leido.respuesta) return leido.respuesta;
    return respuestaConSesion(leido.data, resp.status, conCookiesActualizadas(session, resp), request);
}

/**
 * POST /marcia/imagen (multipart, campo «files»): sube el logotipo a MARCia
 * con la sesión del cliente. → { imagenes: [{ id, width, height, autoSegmentCrop }] }
 */
async function handleMarciaImagen(request) {
    if (request.method !== 'POST') return jsonSimple({ error: 'Solo POST' }, 405);
    const session = obtenerSesionMARCia(request);
    if (!session) return respuestaSinSesionMARCia();

    let archivo = null;
    try {
        archivo = (await request.formData()).get('files');
    } catch (e) { /* no era un formulario */ }
    if (!archivo || typeof archivo === 'string' || typeof archivo.arrayBuffer !== 'function') {
        return jsonSimple({ error: 'No llegó ninguna imagen.' }, 400);
    }
    const bytes = new Uint8Array(await archivo.arrayBuffer());
    const revision = revisarImagen(bytes);
    if (revision.error) return jsonSimple({ error: revision.error }, revision.status);

    // Se arma un formulario nuevo: solo la imagen, con un nombre neutro (el
    // del archivo de la persona no le importa al IMPI).
    const envio = new FormData();
    envio.append('files', new Blob([bytes], { type: revision.formato.tipo }), 'logotipo.' + revision.formato.ext);

    const resp = await fetch(MARCIA_BASE + '/marcas/search/internal/image/upload/bulk', {
        method: 'POST',
        headers: {
            'Accept': 'application/json, text/plain, */*',
            'X-XSRF-TOKEN': session.csrf,
            'Cookie': session.cookies,
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
            'Referer': MARCIA_BASE + '/marcas/search/quick',
            'Origin': MARCIA_BASE
        },
        body: envio
    });

    // Sin una sesión válida MARCia responde 404 con una página HTML: se trata
    // como sesión perdida, para que la app la rehaga y reintente una vez.
    if (resp.status === 404 || resp.status === 401 || resp.status === 403) return respuestaSinSesionMARCia();
    if (resp.status === 413) return jsonSimple({ error: 'La imagen es demasiado grande para MARCia. Usa una más ligera.' }, 413);
    const texto = await resp.text();
    let data = null;
    try { data = JSON.parse(texto); } catch (e) { /* MARCia responde 500 vacío si no pudo leer la imagen */ }
    const imagenes = resp.ok ? leerSubidaImagen(data) : null;
    if (!imagenes) {
        return jsonSimple({
            error: resp.ok
                ? 'MARCia respondió algo inesperado al subir la imagen. Intenta de nuevo.'
                : 'MARCia no pudo procesar la imagen (error ' + resp.status + ' de su servidor). Prueba con otra en PNG o JPG; si sigue igual, MARCia puede estar fallando: intenta más tarde.',
            status: resp.status
        }, 502);
    }
    return respuestaConSesion({ imagenes }, 200, conCookiesActualizadas(session, resp), request);
}

/**
 * GET /marcia/miniatura/{id}: la imagen de una marca de los resultados
 * (/marcas/image/{id}, que MARCia sirve sin sesión). La app la necesita como
 * datos para ponerla en el PDF: en pantalla la pide directo a MARCia, pero
 * MARCia no da permiso (CORS) para leerla desde otra página.
 */
async function handleMarciaMiniatura(request, id) {
    if (request.method !== 'GET') return jsonSimple({ error: 'Solo GET' }, 405);
    if (!ID_MARCA_RE.test(id)) return jsonSimple({ error: 'Id de marca no válido' }, 400);
    const resp = await fetch(MARCIA_BASE + '/marcas/image/' + id, {
        headers: {
            'Accept': 'image/avif,image/webp,image/png,image/jpeg,image/*;q=0.8',
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
            'Referer': MARCIA_BASE + '/marcas/search/result'
        }
    });
    if (!resp.ok) return jsonSimple({ error: 'MARCia no tiene imagen para esta marca', status: resp.status }, resp.status === 404 ? 404 : 502);
    const bytes = new Uint8Array(await resp.arrayBuffer());
    if (bytes.length > MINIATURA_MAX_BYTES) return jsonSimple({ error: 'La imagen es demasiado grande' }, 502);
    const tipo = tipoDeMiniatura(resp.headers.get('Content-Type'), bytes);
    if (!tipo) return jsonSimple({ error: 'MARCia no devolvió una imagen para esta marca' }, 502);
    return new Response(bytes, { status: 200, headers: { 'Content-Type': tipo, 'Cache-Control': 'public, max-age=86400' } });
}

function jsonSimple(datos, status) {
    return new Response(JSON.stringify(datos), { status: status || 200, headers: { 'Content-Type': 'application/json' } });
}

// ==================== SIGA HANDLERS ====================

const SIGA_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

// Obtiene sesión SIGA: llama /antiforgery/token para obtener XSRF-TOKEN cookie
async function ensureSigaSession(request) {
    const sessionKey = 'siga_' + getSessionKey(request);
    let session = sessions.get(sessionKey);

    // Reusar sesión si tiene menos de 10 min
    if (session && session.xsrfToken && (Date.now() - session.timestamp < 10 * 60 * 1000)) {
        return session;
    }

    // GET /antiforgery/token → sets .AspNetCore.Antiforgery + XSRF-TOKEN cookies
    const afResp = await fetch(SIGA_BASE + '/antiforgery/token', {
        headers: {
            'User-Agent': SIGA_UA,
            'Accept': 'application/json',
            'Origin': 'https://siga.impi.gob.mx',
            'Referer': 'https://siga.impi.gob.mx/'
        }
    });

    if (!afResp.ok) {
        throw new Error('SIGA antiforgery endpoint no disponible. Status: ' + afResp.status);
    }

    // Extraer cookies del Set-Cookie header
    let xsrfToken = '';
    let allCookies = '';

    // Method 1: getSetCookie() (standard in CF Workers)
    const setCookies = (typeof afResp.headers.getSetCookie === 'function')
        ? afResp.headers.getSetCookie() : [];

    for (const sc of setCookies) {
        const match = sc.match(/XSRF-TOKEN=([^;]+)/i);
        if (match) xsrfToken = match[1];
        const cookiePart = sc.split(';')[0];
        allCookies += (allCookies ? '; ' : '') + cookiePart;
    }

    // Method 2: fallback via raw set-cookie header
    if (!xsrfToken) {
        const raw = afResp.headers.get('set-cookie') || '';
        const xsrfMatch = raw.match(/XSRF-TOKEN=([^;,]+)/i);
        if (xsrfMatch) xsrfToken = xsrfMatch[1];
        if (!allCookies && raw) {
            // Extract cookie name=value pairs from raw header
            const parts = raw.split(/,(?=\s*[A-Za-z._-]+=)/);
            allCookies = parts.map(p => p.split(';')[0].trim()).filter(Boolean).join('; ');
        }
    }

    if (!xsrfToken) {
        throw new Error('No se pudo obtener XSRF-TOKEN de SIGA');
    }

    session = { cookies: allCookies, xsrfToken: xsrfToken, timestamp: Date.now() };
    sessions.set(sessionKey, session);
    return session;
}

// Build standard SIGA headers with CSRF credentials
function sigaHeaders(session, contentType) {
    const h = {
        'Accept': 'application/json',
        'User-Agent': SIGA_UA,
        'Origin': 'https://siga.impi.gob.mx',
        'Referer': 'https://siga.impi.gob.mx/',
        'X-XSRF-TOKEN': session.xsrfToken,
        'Cookie': session.cookies
    };
    if (contentType) h['Content-Type'] = contentType;
    return h;
}

async function handleSigaCsrf(request) {
    try {
        await ensureSigaSession(request);
        return new Response(JSON.stringify({ sessionActive: true }), {
            headers: { 'Content-Type': 'application/json' }
        });
    } catch (e) {
        return new Response(JSON.stringify({ error: e.message }), {
            status: 502,
            headers: { 'Content-Type': 'application/json' }
        });
    }
}

async function handleSigaSearch(request) {
    const body = await request.json();

    const sigaPayload = {
        Busqueda: body.Busqueda || '',
        // Como texto: SIGA rechaza el área numérica con un 400.
        IdArea: String(body.IdArea || '2'),
        IdGaceta: body.IdGaceta || [],
        FechaDesde: body.FechaDesde || '',
        FechaHasta: body.FechaHasta || '',
        ReCaptchaToken: ''
    };

    // Intentar con sesión existente, reintentar con tokens frescos si falla CSRF
    for (let attempt = 0; attempt < 2; attempt++) {
        let session;
        try {
            if (attempt > 0) {
                // Invalidar sesión vieja para forzar tokens frescos
                const sk = 'siga_' + getSessionKey(request);
                sessions.delete(sk);
            }
            session = await ensureSigaSession(request);
        } catch (e) {
            return new Response(JSON.stringify({ error: 'No se pudo conectar a SIGA: ' + e.message }), {
                status: 502,
                headers: { 'Content-Type': 'application/json' }
            });
        }

        const resp = await fetch(SIGA_BASE + '/api/BusquedaFicha/GetFichas', {
            method: 'POST',
            headers: sigaHeaders(session, 'application/json'),
            body: JSON.stringify(sigaPayload)
        });

        // Si 400 con error CSRF, reintentar con sesión fresca
        if (resp.status === 400 && attempt === 0) {
            const text = await resp.text();
            if (text.includes('CSRF') || text.includes('error_code')) {
                continue; // retry
            }
            // 400 por otra razón, devolver
            return sigaJsonResponseFromText(resp.status, text);
        }

        const sessionKey = 'siga_' + getSessionKey(request);
        updateSessionCookies(sessionKey, resp);

        return sigaJsonResponse(resp);
    }
}

async function handleSigaFicha(request) {
    const body = await request.json();

    for (let attempt = 0; attempt < 2; attempt++) {
        let session;
        try {
            if (attempt > 0) {
                sessions.delete('siga_' + getSessionKey(request));
            }
            session = await ensureSigaSession(request);
        } catch (e) {
            return new Response(JSON.stringify({ error: 'No se pudo conectar a SIGA: ' + e.message }), {
                status: 502,
                headers: { 'Content-Type': 'application/json' }
            });
        }

        const resp = await fetch(SIGA_BASE + '/api/BusquedaFicha/GetFichaInfo', {
            method: 'POST',
            headers: sigaHeaders(session, 'application/json'),
            body: JSON.stringify(body)
        });

        if (resp.status === 400 && attempt === 0) {
            const text = await resp.text();
            if (text.includes('CSRF') || text.includes('error_code')) {
                continue;
            }
            return sigaJsonResponseFromText(resp.status, text);
        }

        const sessionKey = 'siga_' + getSessionKey(request);
        updateSessionCookies(sessionKey, resp);

        return sigaJsonResponse(resp);
    }
}

async function handleSigaAreas(request) {
    let session;
    try {
        session = await ensureSigaSession(request);
    } catch (e) {
        return new Response(JSON.stringify({ error: e.message }), {
            status: 502,
            headers: { 'Content-Type': 'application/json' }
        });
    }

    const resp = await fetch(SIGA_BASE + '/api/BusquedaEstructurada/GetAreas', {
        headers: sigaHeaders(session)
    });

    return sigaJsonResponse(resp);
}

// Parse SIGA JSON response from already-fetched Response object
async function sigaJsonResponse(resp) {
    const respText = await resp.text();
    return sigaJsonResponseFromText(resp.status, respText);
}

// Parse SIGA JSON response from status + text (used when body already consumed)
function sigaJsonResponseFromText(status, respText) {
    let data;
    try {
        data = JSON.parse(respText);
    } catch (e) {
        return new Response(JSON.stringify({
            error: 'Respuesta no-JSON de SIGA',
            status: status,
            body: respText.substring(0, 1000)
        }), {
            status: 502,
            headers: { 'Content-Type': 'application/json' }
        });
    }

    // If SIGA returned an error response, normalize it for the frontend
    if (status >= 400) {
        return new Response(JSON.stringify({
            error: data.message || data.error || ('SIGA error ' + status),
            error_code: data.error_code,
            status: status
        }), {
            status: status,
            headers: { 'Content-Type': 'application/json' }
        });
    }

    return new Response(JSON.stringify(data), {
        status: status,
        headers: { 'Content-Type': 'application/json' }
    });
}

// ==================== MARCANET HANDLERS ====================

const MARCANET_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

function marcanetHeaders(session) {
    return {
        'User-Agent': MARCANET_UA,
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'es-MX,es;q=0.9,en;q=0.8',
        'Cookie': session.cookies || '',
        'Referer': MARCANET_BASE + '/marcanet/vistas/common/home.pgi',
        'Origin': MARCANET_BASE
    };
}

// Inicializar sesión Marcanet (obtener cookies del home)
async function ensureMarcanetSession(request) {
    const sessionKey = 'marcanet_' + getSessionKey(request);
    let session = sessions.get(sessionKey);

    if (session && session.cookies && (Date.now() - session.timestamp < 15 * 60 * 1000)) {
        return session;
    }

    const resp = await fetch(MARCANET_BASE + '/marcanet/vistas/common/home.pgi', {
        headers: {
            'User-Agent': MARCANET_UA,
            'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'Accept-Language': 'es-MX,es;q=0.9,en;q=0.8'
        },
        redirect: 'follow'
    });

    const cookies = extractCookies(resp);
    session = { cookies, timestamp: Date.now() };
    sessions.set(sessionKey, session);
    return session;
}

// Obtener ViewState de una página PrimeFaces/JSF
function extractViewState(html) {
    // Buscar javax.faces.ViewState en inputs hidden - multiple patterns
    const match = html.match(/name="javax\.faces\.ViewState"[^>]*value="([^"]*)"/i) ||
                  html.match(/id="j_id1:javax\.faces\.ViewState:0"[^>]*value="([^"]*)"/i) ||
                  html.match(/javax\.faces\.ViewState[^>]*value="([^"]*)"/i) ||
                  // value before name order
                  html.match(/value="([^"]*)"[^>]*name="javax\.faces\.ViewState"/i) ||
                  // ViewState in any hidden input near "ViewState" text
                  html.match(/ViewState[^>]*value="([^"]+)"/i);
    return match ? match[1] : null;
}

// Parsear respuesta PrimeFaces AJAX (XML partial-response)
function parsePrimeFacesResponse(xmlText) {
    const updates = {};
    // Extraer bloques <update id="..."><![CDATA[...]]></update>
    const updateMatches = xmlText.match(/<update\s+id="([^"]*)">([\s\S]*?)<\/update>/gi) || [];
    for (const upd of updateMatches) {
        const idMatch = upd.match(/<update\s+id="([^"]*)"/i);
        const cdataMatch = upd.match(/<!\[CDATA\[([\s\S]*?)\]\]>/);
        if (idMatch) {
            updates[idMatch[1]] = cdataMatch ? cdataMatch[1] : upd.replace(/<\/?update[^>]*>/gi, '');
        }
    }
    return updates;
}

// Obtener página de formulario PrimeFaces y extraer ViewState
async function getMarcanetFormPage(session, sessionKey, formUrl) {
    const resp = await fetch(formUrl, {
        headers: marcanetHeaders(session),
        redirect: 'follow'
    });
    updateSessionCookies(sessionKey, resp);
    const html = await resp.text();
    const viewState = extractViewState(html);
    return { html, viewState };
}

// Enviar AJAX PrimeFaces
async function sendPrimeFacesAjax(session, sessionKey, formUrl, params) {
    const formData = new URLSearchParams();
    formData.append('javax.faces.partial.ajax', 'true');
    // JSF toma el primer valor: si la petición trae su propio execute (la
    // paginación ejecuta solo la tabla), no se antepone @all.
    if (!('javax.faces.partial.execute' in params)) formData.append('javax.faces.partial.execute', '@all');
    for (const [k, v] of Object.entries(params)) {
        formData.append(k, v);
    }

    const resp = await fetch(formUrl, {
        method: 'POST',
        headers: Object.assign({}, marcanetHeaders(session), {
            'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
            'Faces-Request': 'partial/ajax',
            'X-Requested-With': 'XMLHttpRequest',
            'Accept': 'application/xml, text/xml, */*; q=0.01'
        }),
        body: formData.toString(),
        redirect: 'follow'
    });

    updateSessionCookies(sessionKey, resp);
    const text = await resp.text();
    return { text, updates: parsePrimeFacesResponse(text) };
}

// Handler: inicializar sesión
async function handleMarcanetSession(request) {
    try {
        const session = await ensureMarcanetSession(request);
        return new Response(JSON.stringify({ sessionActive: true }), {
            headers: { 'Content-Type': 'application/json' }
        });
    } catch (e) {
        return new Response(JSON.stringify({ error: 'No se pudo iniciar sesión con Marcanet: ' + e.message }), {
            status: 502,
            headers: { 'Content-Type': 'application/json' }
        });
    }
}

// Palabras clave que indican que una tabla es un formulario, no datos
const FORM_LABEL_BLACKLIST = [
    'tipo de búsqueda', 'tipo de busqueda', 'buscar', 'limpiar',
    'seleccione', 'ingrese', 'escriba', 'captur'
];

// Detectar si una tabla contiene elementos de formulario
function isFormTable(tableHTML) {
    return /<(?:input|select|textarea|button)\b/i.test(tableHTML);
}

// Detectar si un row parece ser un label de formulario
function isFormLabelRow(rowData) {
    const keys = Object.keys(rowData).filter(function(k) { return !k.startsWith('_'); });
    const vals = keys.map(function(k) { return (rowData[k] || '').toLowerCase(); });
    const allText = keys.concat(vals).join(' ').toLowerCase();
    return FORM_LABEL_BLACKLIST.some(function(bl) { return allText.indexOf(bl) >= 0; });
}

// Parsear tabla HTML de resultados Marcanet a JSON
function parseMarcanetResultsHTML(html) {
    // Extraer todas las tablas
    const allTables = html.match(/<table[\s\S]*?<\/table>/gi) || [];

    // Filtrar tablas que son formularios (contienen <input>, <select>, etc.)
    const dataTables = allTables.filter(function(t) { return !isFormTable(t); });

    // Si no hay tablas sin formularios, intentar con todas pero con filtrado estricto
    const candidates = dataTables.length > 0 ? dataTables : allTables;

    // Buscar la mejor tabla candidata (más filas de datos, no de formulario)
    let bestResults = [];
    for (const t of candidates) {
        const parsed = parseMarcanetTable(t);
        // Filtrar filas que parecen ser labels de formulario
        const realData = parsed.filter(function(row) { return !isFormLabelRow(row); });
        if (realData.length > bestResults.length) {
            bestResults = realData;
        }
    }

    return bestResults;
}

function parseMarcanetTable(tableHTML, encabezadosRespaldo) {
    const results = [];
    // Extraer encabezados
    let headers = [];
    const thMatches = tableHTML.match(/<th[^>]*>([\s\S]*?)<\/th>/gi) || [];
    for (const th of thMatches) {
        const text = th.replace(/<[^>]+>/g, '').trim();
        headers.push(text);
    }
    // Las páginas siguientes de una tabla llegan sin encabezados: se usan
    // los de la primera.
    if (!headers.length && encabezadosRespaldo) headers = encabezadosRespaldo;

    // Extraer filas de datos
    const rows = tableHTML.match(/<tr[^>]*>([\s\S]*?)<\/tr>/gi) || [];
    for (const row of rows) {
        const cells = row.match(/<td[^>]*>([\s\S]*?)<\/td>/gi);
        if (!cells || cells.length < 2) continue;

        const rowData = {};
        cells.forEach(function(cell, idx) {
            // Extraer texto limpio y también enlaces
            const linkMatch = cell.match(/href="([^"]*?)"/i);
            // Strip <script> blocks before removing tags to avoid script content leaking into text
            const cleanCell = cell.replace(/<script[\s\S]*?<\/script>/gi, '');
            const text = cleanCell.replace(/<[^>]+>/g, '').trim();
            const headerName = headers[idx] || ('col' + idx);
            rowData[headerName] = text;
            if (linkMatch) rowData['_link_' + idx] = linkMatch[1];

            // Capturar onclick con JavaScript (ej: onclick="verDetalle('123')" o location.href='...')
            const onclickMatch = cell.match(/onclick="([^"]*)"/i);
            if (onclickMatch) {
                rowData['_onclick_' + idx] = onclickMatch[1];
                // Extraer URL de window.open('...') - common in PrimeFaces Marcanet
                const winOpenMatch = onclickMatch[1].match(/window\.open\s*\(\s*'([^']*)'/i);
                if (winOpenMatch) {
                    // Decode HTML entities (&amp; → &)
                    rowData['_link_' + idx] = winOpenMatch[1].replace(/&amp;/g, '&');
                }
                // Extraer URL de location.href='...'
                const locMatch = onclickMatch[1].match(/location\.href\s*=\s*'([^']*)'/i);
                if (locMatch) rowData['_link_' + idx] = locMatch[1];
                // Extraer parámetros de funciones JS como verDetalle('123')
                const funcMatch = onclickMatch[1].match(/\w+\s*\(\s*'([^']*)'/i);
                if (funcMatch && !rowData['_link_' + idx]) rowData['_js_param_' + idx] = funcMatch[1];
            }

            // Capturar onclick en <a> tags dentro del cell
            const aOnclickMatch = cell.match(/<a[^>]*onclick="([^"]*)"/i);
            if (aOnclickMatch) {
                rowData['_onclick_' + idx] = aOnclickMatch[1];
                const winOpenMatch2 = aOnclickMatch[1].match(/window\.open\s*\(\s*'([^']*)'/i);
                if (winOpenMatch2) rowData['_link_' + idx] = winOpenMatch2[1].replace(/&amp;/g, '&');
                const locMatch2 = aOnclickMatch[1].match(/location\.href\s*=\s*'([^']*)'/i);
                if (locMatch2) rowData['_link_' + idx] = locMatch2[1];
            }
        });

        // También capturar onclick en el <tr> mismo
        const trOnclick = row.match(/<tr[^>]*onclick="([^"]*)"/i);
        if (trOnclick) {
            rowData['_tr_onclick'] = trOnclick[1];
            const locMatch3 = trOnclick[1].match(/location\.href\s*=\s*'([^']*)'/i);
            if (locMatch3) rowData['_link_tr'] = locMatch3[1];
        }

        // Solo agregar filas con datos significativos
        const values = Object.values(rowData).filter(function(v) { return v && !String(v).startsWith('_'); });
        if (values.length >= 2) results.push(rowData);
    }
    return results;
}

// Parsear detalle de expediente HTML a JSON
function parseMarcanetDetailHTML(html) {
    const detail = {};

    // Strip <script> blocks to avoid script content leaking into text
    const cleanHtml = html.replace(/<script[\s\S]*?<\/script>/gi, '');

    // Labels de formulario que NO son datos de marcas
    const detailBlacklist = ['tipo de búsqueda', 'tipo de busqueda', 'buscar', 'limpiar',
        'seleccione', 'ingrese', 'escriba', 'captur', 'acción', 'accion'];

    function isBlacklisted(label) {
        const l = label.toLowerCase();
        return detailBlacklist.some(function(bl) { return l.indexOf(bl) >= 0; });
    }

    // PrimeFaces ui-outputlabel + value pattern
    // <label class="ui-outputlabel">Expediente:</label> <span>123456</span>
    const pfLabelMatches = cleanHtml.match(/<label[^>]*class="[^"]*ui-outputlabel[^"]*"[^>]*>[\s\S]*?<\/label>\s*(?:<[^>]*>)?\s*[\s\S]*?(?=<label|<\/div|<\/td|$)/gi) || [];
    for (const lv of pfLabelMatches) {
        const labelMatch = lv.match(/<label[^>]*>([\s\S]*?)<\/label>/i);
        if (!labelMatch) continue;
        const label = labelMatch[1].replace(/<[^>]+>/g, '').replace(/[:\s*]+$/, '').trim();
        const valueText = lv.substring(lv.indexOf('</label>') + 8).replace(/<[^>]+>/g, '').trim();
        if (label && valueText && !isBlacklisted(label) && !detail[label]) {
            detail[label] = valueText;
        }
    }

    // PrimeFaces control_label_impi pattern
    // <span class="control_label_impi">Label</span> ... <span>Value</span>
    const impiLabelMatches = cleanHtml.match(/<span[^>]*class="[^"]*control_label_impi[^"]*"[^>]*>[\s\S]*?<\/span>[\s\S]*?(?=<span[^>]*class="[^"]*control_label_impi|<\/tr|<\/div|$)/gi) || [];
    for (const lv of impiLabelMatches) {
        const parts = lv.replace(/<[^>]+>/g, '|').split('|').map(s => s.trim()).filter(Boolean);
        if (parts.length >= 2 && !isBlacklisted(parts[0]) && !detail[parts[0]]) {
            const label = parts[0].replace(/[:\s*]+$/, '').trim();
            const value = parts.slice(1).join(' ').trim();
            if (label && value) detail[label] = value;
        }
    }

    // Extraer todos los pares campo/valor de tablas
    const rows = cleanHtml.match(/<tr[^>]*>([\s\S]*?)<\/tr>/gi) || [];
    for (const row of rows) {
        // Saltar filas que contienen elementos de formulario
        if (/<(?:input|select|textarea|button)\b/i.test(row)) continue;

        const cells = row.match(/<td[^>]*>([\s\S]*?)<\/td>/gi);
        if (!cells || cells.length < 2) continue;
        const label = cells[0].replace(/<[^>]+>/g, '').trim();
        const value = cells[1].replace(/<[^>]+>/g, '').trim();
        if (label && value) {
            if (!isBlacklisted(label) && !detail[label]) {
                detail[label] = value;
            }
        }
    }

    // También extraer datos de tablas con 3+ columnas (filas de datos tabulares)
    for (const row of rows) {
        if (/<(?:input|select|textarea|button)\b/i.test(row)) continue;
        const cells = row.match(/<td[^>]*>([\s\S]*?)<\/td>/gi);
        if (!cells || cells.length < 3) continue;
        for (let i = 0; i < cells.length - 1; i += 2) {
            const label = cells[i].replace(/<[^>]+>/g, '').trim();
            const value = cells[i + 1].replace(/<[^>]+>/g, '').trim();
            if (label && value && !detail[label] && !isBlacklisted(label)) {
                detail[label] = value;
            }
        }
    }

    // Extraer datos de listas de definición <dl><dt>/<dd>
    const dtMatches = cleanHtml.match(/<dt[^>]*>([\s\S]*?)<\/dt>\s*<dd[^>]*>([\s\S]*?)<\/dd>/gi) || [];
    for (const dtdd of dtMatches) {
        const dtMatch = dtdd.match(/<dt[^>]*>([\s\S]*?)<\/dt>/i);
        const ddMatch = dtdd.match(/<dd[^>]*>([\s\S]*?)<\/dd>/i);
        if (dtMatch && ddMatch) {
            const label = dtMatch[1].replace(/<[^>]+>/g, '').trim();
            const value = ddMatch[1].replace(/<[^>]+>/g, '').trim();
            if (label && value && !detail[label]) {
                detail[label] = value;
            }
        }
    }

    // Extraer datos de divs con label/value pattern
    const labelValueDivs = cleanHtml.match(/<(?:span|label|strong|b)[^>]*class="[^"]*label[^"]*"[^>]*>([\s\S]*?)<\/(?:span|label|strong|b)>\s*:?\s*<(?:span|div)[^>]*>([\s\S]*?)<\/(?:span|div)>/gi) || [];
    for (const lv of labelValueDivs) {
        const parts = lv.replace(/<[^>]+>/g, '|').split('|').map(function(s) { return s.trim(); }).filter(Boolean);
        if (parts.length >= 2 && !detail[parts[0]]) {
            detail[parts[0]] = parts.slice(1).join(' ').trim();
        }
    }

    // Intentar extraer imagen si existe
    const imgMatches = cleanHtml.match(/<img[^>]*src="([^"]*?)"[^>]*>/gi) || [];
    for (const img of imgMatches) {
        const srcMatch = img.match(/src="([^"]*?)"/i);
        if (srcMatch && srcMatch[1] && !srcMatch[1].includes('logo') && !srcMatch[1].includes('banner') && !srcMatch[1].includes('icon')) {
            detail._imagen = srcMatch[1].startsWith('http') ? srcMatch[1] : MARCANET_BASE + srcMatch[1];
            break;
        }
    }

    // Extraer título si existe en un h1/h2/h3
    const titleMatch = html.match(/<h[1-3][^>]*>([\s\S]*?)<\/h[1-3]>/i);
    if (titleMatch) {
        detail._titulo = titleMatch[1].replace(/<[^>]+>/g, '').trim();
    }

    return detail;
}

// Handler: búsqueda fonética
async function handleMarcanetFonetica(request) {
    let session;
    try { session = await ensureMarcanetSession(request); } catch (e) {
        return new Response(JSON.stringify({ error: e.message }), { status: 502, headers: { 'Content-Type': 'application/json' } });
    }

    const body = await request.json();
    const denominacion = body.denominacion || '';
    const clase = body.clase || '';

    if (!denominacion) {
        return new Response(JSON.stringify({ error: 'Denominación requerida' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
    }

    const sessionKey = 'marcanet_' + getSessionKey(request);
    const formUrl = MARCANET_BASE + '/marcanet/vistas/common/datos/bsqFonetica.pgi';

    // Hasta cuántos resultados juntar leyendo las páginas siguientes (10 es
    // la primera página, lo de siempre). Solo el estudio de viabilidad pide más.
    const maxResultados = Math.max(0, Math.min(100, parseInt(body.maxResultados, 10) || 0));
    const depurar = body.depurar === true;

    // Una búsqueda: formulario nuevo (ViewState) y el AJAX de PrimeFaces.
    // Simular: PrimeFaces.ab({s:"frmBsqFonetica:busquedaId2", f:"frmBsqFonetica",
    //   u:"frmBsqFonetica:pnlBsqFonetica frmBsqFonetica:dlgListaFoneticos"})
    const buscar = async () => {
        const formPage = await getMarcanetFormPage(session, sessionKey, formUrl);
        const viewState = formPage.viewState;
        if (!viewState) throw new Error('No se encontró ViewState en formulario Marcanet');
        const ajaxParams = {
            'javax.faces.source': 'frmBsqFonetica:busquedaId2',
            'javax.faces.partial.render': 'frmBsqFonetica:pnlBsqFonetica frmBsqFonetica:dlgListaFoneticos',
            'frmBsqFonetica:busquedaId2': 'frmBsqFonetica:busquedaId2',
            'frmBsqFonetica': 'frmBsqFonetica',
            'frmBsqFonetica:denominacion': denominacion,
            'javax.faces.ViewState': viewState
        };
        if (clase) {
            ajaxParams['frmBsqFonetica:idClase'] = clase;
            ajaxParams['frmBsqFonetica:clase'] = clase;
        }
        const ajaxResp = await sendPrimeFacesAjax(session, sessionKey, formUrl, ajaxParams);
        const updates = ajaxResp.updates;

        // Los resultados deberían estar en el update de dlgListaFoneticos o pnlBsqFonetica
        let resultsHtml = '';
        for (const [updateId, updateHtml] of Object.entries(updates)) {
            if (updateId.includes('dlgListaFoneticos') || updateId.includes('pnlBsqFonetica') || updateId.includes('tblResultados')) {
                resultsHtml += updateHtml + '\n';
            }
        }
        // Si no se encontraron en updates específicos, buscar en todo el response
        if (!resultsHtml) resultsHtml = ajaxResp.text;

        // Filtrar resultados que son leyendas de formulario (como "TM = Tipo de marca")
        const results = parseMarcanetResultsHTML(resultsHtml).filter(function(r) {
            const vals = Object.values(r).filter(v => typeof v === 'string' && !v.startsWith('_'));
            // Si todos los valores contienen " = " son leyendas, no resultados
            const isLegend = vals.every(v => /^\w+ = /.test(v) || v.length < 3);
            return !isLegend;
        });
        return { ajaxResp, updates, resultsHtml, results, viewState };
    };

    let busqueda;
    try {
        busqueda = await buscar();
        // Marcanet a veces responde vacía (sesión recién abierta, o una
        // búsqueda sí y la siguiente no): una vez más antes de creerle.
        if (!busqueda.results.length) busqueda = await buscar();
    } catch (e) {
        return new Response(JSON.stringify({ error: 'No se pudo acceder al formulario de Marcanet: ' + e.message }),
            { status: 502, headers: { 'Content-Type': 'application/json' } });
    }
    let results = busqueda.results;
    const debugInfo = { updateKeys: Object.keys(busqueda.updates), rawLength: busqueda.ajaxResp.text.length };

    // Las páginas siguientes, si se pidieron y la primera vino llena.
    let paginacion = null;
    let primeraPagina = '';
    if (maxResultados > results.length) {
        const t = tablaMarcanet(busqueda.ajaxResp.text, results);
        if (t.id && results.length >= (t.porPagina || 10)) {
            const pag = await paginarMarcanet(params => sendPrimeFacesAjax(session, sessionKey, formUrl, params), {
                tabla: t.id, porPagina: t.porPagina || results.length, total: t.total, max: maxResultados, primeras: results,
                viewState: viewStateDe(busqueda.updates) || busqueda.viewState,
                encabezados: Object.keys(results[0]).filter(k => !k.startsWith('_')),
                extra: { 'frmBsqFonetica:denominacion': denominacion },
                alPedir: depurar ? (r => { if (!primeraPagina) primeraPagina = r.text; }) : null
            });
            results = results.concat(pag.filas);
            paginacion = pag.info;
        } else {
            paginacion = { tabla: t.id, porPagina: t.porPagina, total: t.total, leidas: 1, metodo: t.id ? 'una sola página' : 'sin tabla', error: '' };
        }
    }

    // Debug snippet
    const rawSnippet = busqueda.resultsHtml.substring(0, 2000).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    debugInfo.rawSnippet = rawSnippet.substring(0, 800);
    debugInfo.fullResponseSnippet = busqueda.ajaxResp.text.substring(0, 1500).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().substring(0, 500);

    const salida = {
        results: results,
        totalResults: results.length,
        rawLength: busqueda.ajaxResp.text.length,
        status: 200,
        debug: debugInfo
    };
    if (paginacion) salida.paginacion = paginacion;
    // Para revisar en vivo cómo responde Marcanet (lo pide quien mantiene el proxy).
    if (depurar) salida.depuracion = { busqueda: busqueda.ajaxResp.text.substring(0, 40000), pagina: primeraPagina.substring(0, 20000) };
    return new Response(JSON.stringify(salida), {
        headers: { 'Content-Type': 'application/json' }
    });
}

// ==================== MARCANET PÁGINAS (INICIO) ====================
// La fonética de Marcanet entrega 10 resultados: es la primera página de una
// tabla de PrimeFaces. Las demás se piden como lo hace su paginador, con un
// AJAX "page" sobre la tabla. Primero se intenta todo de una vez (pidiendo
// más filas por página) y, si no lo acepta, página por página. Si algo no
// cuadra se devuelve lo que ya se tenía: nunca menos que antes.

/** id de la tabla, filas por página y total, de la respuesta de la búsqueda. */
function tablaMarcanet(html, filas) {
    let id = null;
    const cw = /PrimeFaces\.cw\(\s*["']DataTable["']\s*,\s*["'][^"']*["']\s*,\s*\{\s*id\s*:\s*["']([^"']+)["']/.exec(html || '');
    if (cw) id = cw[1];
    if (!id) {
        // Del onclick de las filas: s:"frmBsqFonetica:resultadoExpediente:0:j_idt54"
        const texto = (filas || []).map(f => Object.keys(f).filter(k => k.startsWith('_onclick')).map(k => f[k]).join(' ')).join(' ') + ' ' + (html || '');
        const m = /s:(?:&quot;|")([A-Za-z0-9_]+:[A-Za-z0-9_]+):\d+:/.exec(texto);
        if (m) id = m[1];
    }
    let porPagina = null, total = null;
    if (cw) {
        const config = html.slice(cw.index, cw.index + 4000);
        const r = /\brows\s*:\s*(\d+)/.exec(config);
        const t = /\browCount\s*:\s*(\d+)/.exec(config);
        if (r) porPagina = parseInt(r[1], 10);
        if (t) total = parseInt(t[1], 10);
    }
    if (total == null) {
        // "(1 de 7)" o "1 - 10 de 63" en el paginador
        const m = /ui-paginator-current[^>]*>[^<]*?(\d+)\s*(?:de|of)\s*(\d+)\s*\)?\s*</i.exec(html || '');
        if (m && porPagina) total = /\(/.test(m[0]) ? parseInt(m[2], 10) * porPagina : parseInt(m[2], 10);
    }
    return { id, porPagina, total, paginador: /ui-paginator/.test(html || '') };
}

function claveFilaMarcanet(f) {
    return f['Expediente'] || f['Registro'] || JSON.stringify(Object.keys(f).filter(k => !k.startsWith('_')).map(k => f[k]));
}

function viewStateDe(updates) {
    for (const [id, v] of Object.entries(updates || {})) if (/javax\.faces\.ViewState/.test(id) && v && v.trim()) return v.trim();
    return null;
}

function parametrosPaginaMarcanet(tabla, primero, filas, viewState, extra) {
    const form = tabla.split(':')[0];
    return Object.assign({}, extra || {}, {
        'javax.faces.source': tabla,
        'javax.faces.partial.execute': tabla,
        'javax.faces.partial.render': tabla,
        'javax.faces.behavior.event': 'page',
        'javax.faces.partial.event': 'page',
        [tabla]: tabla,
        [tabla + '_pagination']: 'true',
        [tabla + '_first']: String(primero),
        [tabla + '_rows']: String(filas),
        [tabla + '_skipChildren']: 'true',
        [tabla + '_encodeFeature']: 'true',
        [form]: form,
        'javax.faces.ViewState': viewState
    });
}

/** Las filas de la respuesta de una página: llegan solas (<tr>…) o con la tabla. */
function filasDePaginaMarcanet(updates, tabla, encabezados) {
    let html = (updates || {})[tabla];
    if (html == null) html = Object.values(updates || {}).find(v => /<tr[\s>]/i.test(v)) || '';
    if (/<table[\s>]/i.test(html)) return parseMarcanetResultsHTML(html);
    return parseMarcanetTable('<table>' + html + '</table>', encabezados)
        .filter(r => !isFormLabelRow(r));
}

/**
 * enviar(params) → { text, updates }: el AJAX a Marcanet, ya con la sesión.
 * Devuelve las filas nuevas (sin las de la primera página) y qué pasó.
 */
async function paginarMarcanet(enviar, op) {
    const info = { tabla: op.tabla, porPagina: op.porPagina, total: op.total, leidas: 1, metodo: '', error: '' };
    const vistos = new Set(op.primeras.map(claveFilaMarcanet));
    const nuevas = [];
    const agregar = (filas) => {
        let n = 0;
        for (const f of filas) {
            const k = claveFilaMarcanet(f);
            if (!vistos.has(k)) { vistos.add(k); nuevas.push(f); n++; }
        }
        return n;
    };
    const objetivo = Math.min(op.max, op.total || op.max);
    const tengo = () => op.primeras.length + nuevas.length;
    let viewState = op.viewState;
    const pedir = async (primero, filas) => {
        info.leidas++;
        const r = await enviar(parametrosPaginaMarcanet(op.tabla, primero, filas, viewState, op.extra));
        viewState = viewStateDe(r.updates) || viewState;
        if (op.alPedir) op.alPedir(r);
        return filasDePaginaMarcanet(r.updates, op.tabla, op.encabezados);
    };
    try {
        // 1) Todo de una vez: PrimeFaces suele aceptar otro tamaño de página.
        if (agregar(await pedir(0, objetivo)) > 0) info.metodo = 'una';
        // 2) Lo que falte, página por página, hasta que una llegue vacía o repetida.
        if (tengo() < objetivo) {
            if (!info.metodo) info.metodo = 'paginas';
            const paso = op.porPagina || op.primeras.length || 10;
            for (let primero = Math.ceil(tengo() / paso) * paso; tengo() < objetivo && info.leidas < 12; primero += paso) {
                if (!agregar(await pedir(primero, paso))) break;
            }
        }
    } catch (e) {
        info.error = e.message;
    }
    if (!nuevas.length && !info.error) info.metodo = info.metodo || 'sin más páginas';
    return { filas: nuevas, info };
}
// ==================== MARCANET PÁGINAS (FIN) ====================

// Handler: búsqueda por número de expediente
async function handleMarcanetExpediente(request) {
    let session;
    try { session = await ensureMarcanetSession(request); } catch (e) {
        return new Response(JSON.stringify({ error: e.message }), { status: 502, headers: { 'Content-Type': 'application/json' } });
    }

    const body = await request.json();
    const expediente = body.expediente || '';

    if (!expediente) {
        return new Response(JSON.stringify({ error: 'Número de expediente requerido' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
    }

    // Intentar UCMServlet con el número de expediente codificado en Base64
    // Formato correcto: 1|1|1985|expediente (observado en URLs de Marcanet)
    const infoStr = '1|1|1985|' + expediente;
    const infoB64 = btoa(infoStr);

    const resp = await fetch(MARCANET_BASE + '/marcanet/UCMServlet?info=' + encodeURIComponent(infoB64), {
        headers: marcanetHeaders(session),
        redirect: 'follow'
    });

    const sessionKey = 'marcanet_' + getSessionKey(request);
    updateSessionCookies(sessionKey, resp);

    const html = await resp.text();
    const detail = parseMarcanetDetailHTML(html);

    // Si no hay datos suficientes del UCMServlet, intentar con la página de búsqueda
    if (Object.keys(detail).length < 3) {
        const formData = new URLSearchParams();
        formData.append('expediente', expediente);
        formData.append('p_expediente', expediente);
        formData.append('buscar', 'Buscar');

        const resp2 = await fetch(MARCANET_BASE + '/marcanet/vistas/common/datos/bsqExpediente.pgi', {
            method: 'POST',
            headers: Object.assign(marcanetHeaders(session), {
                'Content-Type': 'application/x-www-form-urlencoded'
            }),
            body: formData.toString(),
            redirect: 'follow'
        });

        updateSessionCookies(sessionKey, resp2);
        const html2 = await resp2.text();
        const detail2 = parseMarcanetDetailHTML(html2);
        Object.assign(detail, detail2);
    }

    const rawSnippet = html.substring(0, 1500).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    return new Response(JSON.stringify({
        detail: detail,
        fieldCount: Object.keys(detail).length,
        rawSnippet: rawSnippet.substring(0, 500)
    }), {
        headers: { 'Content-Type': 'application/json' }
    });
}

// Handler: búsqueda por número de registro
async function handleMarcanetRegistro(request) {
    let session;
    try { session = await ensureMarcanetSession(request); } catch (e) {
        return new Response(JSON.stringify({ error: e.message }), { status: 502, headers: { 'Content-Type': 'application/json' } });
    }

    const body = await request.json();
    const registro = body.registro || '';

    if (!registro) {
        return new Response(JSON.stringify({ error: 'Número de registro requerido' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
    }

    // UCMServlet con formato correcto: 1|1|1985|registro
    const infoStr = '1|1|1985|' + registro;
    const infoB64 = btoa(infoStr);

    const resp = await fetch(MARCANET_BASE + '/marcanet/UCMServlet?info=' + encodeURIComponent(infoB64), {
        headers: marcanetHeaders(session),
        redirect: 'follow'
    });

    const sessionKey = 'marcanet_' + getSessionKey(request);
    updateSessionCookies(sessionKey, resp);

    const html = await resp.text();
    const detail = parseMarcanetDetailHTML(html);

    // Fallback a la página de búsqueda por registro
    if (Object.keys(detail).length < 3) {
        const formData = new URLSearchParams();
        formData.append('registro', registro);
        formData.append('p_registro', registro);
        formData.append('buscar', 'Buscar');

        const resp2 = await fetch(MARCANET_BASE + '/marcanet/vistas/common/datos/bsqRegistroCompleto.pgi', {
            method: 'POST',
            headers: Object.assign(marcanetHeaders(session), {
                'Content-Type': 'application/x-www-form-urlencoded'
            }),
            body: formData.toString(),
            redirect: 'follow'
        });

        updateSessionCookies(sessionKey, resp2);
        const html2 = await resp2.text();
        const detail2 = parseMarcanetDetailHTML(html2);
        Object.assign(detail, detail2);
    }

    const rawSnippet2 = html.substring(0, 1500).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    return new Response(JSON.stringify({
        detail: detail,
        fieldCount: Object.keys(detail).length,
        rawSnippet: rawSnippet2.substring(0, 500)
    }), {
        headers: { 'Content-Type': 'application/json' }
    });
}

// Handler: búsqueda por titular
async function handleMarcanetTitular(request) {
    let session;
    try { session = await ensureMarcanetSession(request); } catch (e) {
        return new Response(JSON.stringify({ error: e.message }), { status: 502, headers: { 'Content-Type': 'application/json' } });
    }

    const body = await request.json();
    const titular = body.titular || '';

    if (!titular) {
        return new Response(JSON.stringify({ error: 'Nombre de titular requerido' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
    }

    const sessionKey = 'marcanet_' + getSessionKey(request);

    // Intentar múltiples URLs de formulario de titular
    const formUrls = [
        MARCANET_BASE + '/marcanet/vistas/common/datos/bsqTitularCompleta.pgi',
        MARCANET_BASE + '/marcanet/vistas/common/datos/bsqTitular.pgi'
    ];

    let viewState = null;
    let formHtml = '';
    let formUrl = formUrls[0];

    for (const url of formUrls) {
        try {
            const formPage = await getMarcanetFormPage(session, sessionKey, url);
            formHtml = formPage.html;
            if (formPage.viewState) {
                viewState = formPage.viewState;
                formUrl = url;
                break;
            }
        } catch (e) { /* intentar siguiente */ }
    }

    if (!viewState) {
        // Debug: extraer nombres de forms e inputs del HTML
        const formIds = (formHtml.match(/id="(frm[^"]*)"/gi) || []).map(m => m.match(/id="([^"]*)"/i)[1]);
        const inputNames = (formHtml.match(/name="([^"]*ViewState[^"]*)"/gi) || []).map(m => m.match(/name="([^"]*)"/i)[1]);
        const htmlSnippet = formHtml.substring(0, 3000).replace(/<script[\s\S]*?<\/script>/gi, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().substring(0, 500);
        return new Response(JSON.stringify({
            error: 'No se encontró ViewState en formulario de titular Marcanet',
            debug: { formIds, inputNames, htmlSnippet, htmlLength: formHtml.length }
        }), { status: 502, headers: { 'Content-Type': 'application/json' } });
    }

    // Descubrir IDs del formulario desde PrimeFaces widget definitions y HTML
    // PrimeFaces generates: PrimeFaces.cw("CommandButton","widget_formId_btnId",{id:"formId:btnId"})
    // and: PrimeFaces.cw("InputText","widget_formId_inputId",{id:"formId:inputId"})
    const pfWidgets = {};
    const widgetRegex = /PrimeFaces\.cw\("(\w+)","[^"]*",\{id:"([^"]*)"/g;
    let wm;
    while ((wm = widgetRegex.exec(formHtml)) !== null) {
        pfWidgets[wm[2]] = wm[1]; // e.g. "frmBsqTitular:nombre" -> "InputText"
    }

    // Find the form ID from <form> tags
    const formTagMatch = formHtml.match(/<form[^>]*id="(frm[^"]*)"/i);
    const formId = formTagMatch ? formTagMatch[1] : 'frmBsqTitular';

    // Find input fields (InputText widgets within our form)
    const inputIds = Object.entries(pfWidgets)
        .filter(([id, type]) => type === 'InputText' && id.startsWith(formId + ':'))
        .map(([id]) => id);

    // Find command buttons (for search)
    const buttonIds = Object.entries(pfWidgets)
        .filter(([id, type]) => (type === 'CommandButton' || type === 'CommandLink') && id.startsWith(formId + ':'))
        .map(([id]) => id);

    // Also look for submit buttons via HTML pattern
    const htmlBtnMatches = formHtml.match(/id="([^"]*)"[^>]*(?:type="submit"|class="[^"]*ui-button[^"]*")[^>]*/gi) || [];
    for (const btnHtml of htmlBtnMatches) {
        const btnIdMatch = btnHtml.match(/id="([^"]*)"/);
        if (btnIdMatch && btnIdMatch[1].startsWith(formId + ':') && !buttonIds.includes(btnIdMatch[1])) {
            buttonIds.push(btnIdMatch[1]);
        }
    }

    // Also look for PrimeFaces.ab() calls which reveal AJAX source/process/update
    const abCalls = [];
    const abRegex = /PrimeFaces\.ab\(\{([^}]+)\}\)/g;
    let abm;
    while ((abm = abRegex.exec(formHtml)) !== null) {
        const parts = abm[1];
        const sMatch = parts.match(/s:"([^"]*)"/);
        const uMatch = parts.match(/u:"([^"]*)"/);
        if (sMatch) abCalls.push({ source: sMatch[1], update: uMatch ? uMatch[1] : '' });
    }

    // Determine the best search button - prefer one with an ab() call, then busquedaId
    let searchBtn = formId + ':busquedaId2';
    let renderTargets = formId;
    if (abCalls.length > 0) {
        searchBtn = abCalls[0].source;
        if (abCalls[0].update) renderTargets = abCalls[0].update;
    } else if (buttonIds.length > 0) {
        // Prefer button with "busqueda" in name
        searchBtn = buttonIds.find(id => /busqueda/i.test(id)) || buttonIds[0];
    }

    // Find the titular input - prefer field with "titular" or "nombre" in id
    const titularInput = inputIds.find(id => /titular/i.test(id)) ||
                          inputIds.find(id => /nombre/i.test(id)) ||
                          inputIds[0] ||
                          formId + ':titular';

    // Build AJAX params
    const ajaxParams = {
        'javax.faces.source': searchBtn,
        'javax.faces.partial.render': renderTargets,
        [searchBtn]: searchBtn,
        [formId]: formId,
        'javax.faces.ViewState': viewState
    };
    // Set all discovered input fields - the titular value goes to the right input
    for (const inputId of inputIds) {
        ajaxParams[inputId] = (inputId === titularInput) ? titular : '';
    }
    // If no inputs discovered, set explicit titular fields
    if (inputIds.length === 0) {
        ajaxParams[formId + ':titular'] = titular;
        ajaxParams[formId + ':nombre'] = titular;
    }

    const ajaxResp = await sendPrimeFacesAjax(session, sessionKey, formUrl, ajaxParams);
    const updates = ajaxResp.updates;

    let resultsHtml = '';
    let results = [];
    const debugInfo = {
        updateKeys: Object.keys(updates), rawLength: ajaxResp.text.length,
        formId, searchBtn, titularInput, renderTargets,
        pfWidgets, inputIds, buttonIds, abCalls,
        formHtmlSnippet: formHtml.substring(0, 4000).replace(/<style[\s\S]*?<\/style>/gi, '')
            .replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().substring(0, 1000)
    };

    for (const [updateId, updateHtml] of Object.entries(updates)) {
        if (updateId.includes('dlgLista') || updateId.includes('pnlBsq') ||
            updateId.includes('tblResultados') || updateId.includes('resultadoTitular') ||
            updateId.includes('resultado')) {
            resultsHtml += updateHtml + '\n';
        }
    }

    if (!resultsHtml) resultsHtml = ajaxResp.text;

    results = parseMarcanetResultsHTML(resultsHtml);

    // Filtrar leyendas y filas de encabezado del formulario
    results = results.filter(function(r) {
        const vals = Object.values(r).filter(v => typeof v === 'string' && !v.startsWith('_'));
        // Filtrar filas que son solo labels del formulario
        if (vals.some(v => /^Por\s+(Titular|Fonética|Expediente)/i.test(v))) return false;
        if (vals.every(v => /^\w+ = /.test(v) || v.length < 3)) return false;
        return true;
    });

    const rawSnippet = resultsHtml.substring(0, 2000).replace(/<script[\s\S]*?<\/script>/gi, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    debugInfo.rawSnippet = rawSnippet.substring(0, 800);

    return new Response(JSON.stringify({
        results: results,
        totalResults: results.length,
        rawLength: ajaxResp.text.length,
        status: 200,
        debug: debugInfo
    }), {
        headers: { 'Content-Type': 'application/json' }
    });
}

// ==================== ENLACES MARCANET (INICIO) ====================
// El enlace llega del navegador. Solo se sigue si apunta a Marcanet: si no,
// cualquiera podría usar el proxy para pedir otras páginas a nombre del
// worker, y de paso mandarles las cookies de la sesión con el IMPI.
function urlMarcanet(link) {
    let url;
    try {
        url = new URL(/^https?:/i.test(link) ? link : MARCANET_BASE + (link.startsWith('/') ? '' : '/marcanet/') + link);
    } catch (e) {
        throw new Error('Enlace no válido');
    }
    // Mismo servidor del IMPI; el protocolo y el puerto son siempre los de MARCANET_BASE.
    if (url.hostname !== new URL(MARCANET_BASE).hostname || url.username || url.password) {
        throw new Error('El enlace no es de Marcanet');
    }
    return MARCANET_BASE + url.pathname + url.search;
}
// ==================== ENLACES MARCANET (FIN) ====================

// Handler: seguir un enlace directo de resultados Marcanet
async function handleMarcanetDetailLink(request) {
    let session;
    try { session = await ensureMarcanetSession(request); } catch (e) {
        return new Response(JSON.stringify({ error: e.message }), { status: 502, headers: { 'Content-Type': 'application/json' } });
    }

    const body = await request.json();
    const link = body.link || '';

    if (!link) {
        return new Response(JSON.stringify({ error: 'Link requerido' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
    }

    let url;
    try { url = urlMarcanet(link); } catch (e) {
        return new Response(JSON.stringify({ error: e.message }), { status: 400, headers: { 'Content-Type': 'application/json' } });
    }

    const resp = await fetch(url, {
        headers: marcanetHeaders(session),
        redirect: 'follow'
    });

    const sessionKey = 'marcanet_' + getSessionKey(request);
    updateSessionCookies(sessionKey, resp);

    const html = await resp.text();
    const detail = parseMarcanetDetailHTML(html);

    return new Response(JSON.stringify({
        detail: detail,
        fieldCount: Object.keys(detail).length,
        rawSnippet: html.substring(0, 1500).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().substring(0, 500)
    }), {
        headers: { 'Content-Type': 'application/json' }
    });
}

// Handler: obtener detalle completo combinando Marcanet + MARCia
async function handleMarcanetFullDetail(request, opciones = {}) {
    const body = await request.json();
    const buscarPorNombre = opciones.buscarPorNombre !== false;
    const expediente = body.expediente || '';
    const registro = body.registro || '';
    const link = body.link || '';
    const jsParam = body.jsParam || '';
    const denominacion = body.denominacion || '';

    if (!expediente && !registro && !link && !denominacion) {
        return new Response(JSON.stringify({ error: 'Se requiere expediente, registro, link o denominación' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
    }

    const allDetail = {};
    const sources = [];
    const debugSnippets = {};

    // Helper: merge sin sobreescribir
    function mergeDetail(newData, sourceName) {
        let added = 0;
        for (const k in newData) {
            if (!allDetail[k] || (typeof allDetail[k] === 'string' && !allDetail[k].trim())) {
                allDetail[k] = newData[k];
                added++;
            }
        }
        if (added > 0) sources.push(sourceName);
    }

    // 1. Obtener datos de Marcanet
    let session;
    try { session = await ensureMarcanetSession(request); } catch (e) { /* ignorar */ }

    if (session) {
        const sessionKey = 'marcanet_' + getSessionKey(request);
        const hdrs = marcanetHeaders(session);

        // === PRIORIDAD 1: Link directo del resultado (tiene URL completa con tipo/anio/expediente) ===
        if (link) {
            try {
                const url = urlMarcanet(link);
                const resp = await fetch(url, { headers: hdrs, redirect: 'follow' });
                updateSessionCookies(sessionKey, resp);
                const html = await resp.text();
                const detail = parseMarcanetDetailHTML(html);
                const nonInternal = Object.keys(detail).filter(k => !k.startsWith('_'));
                if (nonInternal.length > 0) {
                    Object.assign(allDetail, detail);
                    sources.push('marcanet-link');
                    debugSnippets['link'] = html.substring(0, 3000).replace(/<script[\s\S]*?<\/script>/gi, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().substring(0, 800);
                }
            } catch (e) { /* ignorar */ }
        }

        // === PRIORIDAD 2: detalleExpedienteParcial.pgi con parámetros conocidos ===
        if ((expediente || registro || jsParam) && Object.keys(allDetail).filter(k => !k.startsWith('_')).length < 3) {
            const numToTry = expediente || jsParam || registro;
            const detailUrls = [
                // GET con query params - formato Marcanet PrimeFaces: tipo=1&anio=1985&expediente=XXXXX
                { method: 'GET', url: MARCANET_BASE + '/marcanet/vistas/common/busquedas/detalleExpedienteParcial.pgi?tipo=1&anio=1985&expediente=' + numToTry },
                { method: 'GET', url: MARCANET_BASE + '/marcanet/vistas/common/busquedas/detalleExpedienteParcial.pgi?expediente=' + numToTry },
            ];

            for (const attempt of detailUrls) {
                try {
                    const fetchOpts = { headers: Object.assign({}, hdrs), redirect: 'follow' };
                    if (attempt.method === 'POST') {
                        fetchOpts.method = 'POST';
                        fetchOpts.headers['Content-Type'] = 'application/x-www-form-urlencoded';
                        fetchOpts.body = attempt.body;
                    }
                    const resp = await fetch(attempt.url, fetchOpts);
                    updateSessionCookies(sessionKey, resp);
                    const html = await resp.text();

                    // Solo procesar si no es un formulario vacío
                    const isForm = /<form[\s\S]{0,500}buscar/i.test(html);
                    const detail = parseMarcanetDetailHTML(html);
                    const nonInternalKeys = Object.keys(detail).filter(k => !k.startsWith('_'));

                    if (nonInternalKeys.length >= 3) {
                        // Encontramos datos reales
                        Object.assign(allDetail, detail);
                        sources.push('detalle-expediente');
                        debugSnippets['detalle'] = html.substring(0, 3000).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().substring(0, 800);
                        break;
                    } else if (nonInternalKeys.length > 0 && !isForm) {
                        mergeDetail(detail, 'detalle-parcial');
                        debugSnippets['detalle-parcial'] = html.substring(0, 2000).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().substring(0, 500);
                    }
                } catch (e) { /* siguiente intento */ }
            }
        }

        // === PRIORIDAD 3: UCMServlet con expediente ===
        if (expediente) {
            try {
                const infoStr = '1|1|1985|' + expediente;
                const resp = await fetch(MARCANET_BASE + '/marcanet/UCMServlet?info=' + encodeURIComponent(btoa(infoStr)), {
                    headers: hdrs, redirect: 'follow'
                });
                updateSessionCookies(sessionKey, resp);
                const html = await resp.text();
                const detail = parseMarcanetDetailHTML(html);
                mergeDetail(detail, 'marcanet-ucm');
            } catch (e) { /* ignorar */ }
        }

        // === PRIORIDAD 4: UCMServlet con registro ===
        if (registro) {
            try {
                const infoStr = '1|1|1985|' + registro;
                const resp = await fetch(MARCANET_BASE + '/marcanet/UCMServlet?info=' + encodeURIComponent(btoa(infoStr)), {
                    headers: hdrs, redirect: 'follow'
                });
                updateSessionCookies(sessionKey, resp);
                const html = await resp.text();
                const detail = parseMarcanetDetailHTML(html);
                mergeDetail(detail, 'marcanet-ucm-reg');
            } catch (e) { /* ignorar */ }
        }

        // === PRIORIDAD 5: Búsqueda por expediente via PrimeFaces AJAX ===
        if (expediente && Object.keys(allDetail).filter(k => !k.startsWith('_')).length < 3) {
            try {
                const bsqExpUrl = MARCANET_BASE + '/marcanet/vistas/common/datos/bsqExpediente.pgi';
                const formPage = await getMarcanetFormPage(session, sessionKey, bsqExpUrl);
                if (formPage.viewState) {
                    const ajaxResp = await sendPrimeFacesAjax(session, sessionKey, bsqExpUrl, {
                        'javax.faces.source': 'frmBsqExpediente:busquedaId2',
                        'javax.faces.partial.render': 'frmBsqExpediente:pnlBsqExpediente frmBsqExpediente:dlgListaExpedientes',
                        'frmBsqExpediente:busquedaId2': 'frmBsqExpediente:busquedaId2',
                        'frmBsqExpediente': 'frmBsqExpediente',
                        'frmBsqExpediente:expediente': expediente,
                        'javax.faces.ViewState': formPage.viewState
                    });
                    const detail = parseMarcanetDetailHTML(ajaxResp.text);
                    mergeDetail(detail, 'marcanet-bsq-exp');
                }
            } catch (e) { /* ignorar */ }
        }
    }

    // 2. Intentar enriquecer con MARCia (tiene datos más estructurados)
    let marciaData = null;
    const marciaSessionKey = getSessionKey(request);
    const marciaSession = sessions.get(marciaSessionKey);
    debugSnippets['marciaSessionExists'] = !!marciaSession;
    debugSnippets['marciaHasCsrf'] = !!(marciaSession && marciaSession.csrf);
    debugSnippets['marciaSessionKey'] = marciaSessionKey;

    // Siempre crear sesión MARCia fresca para enrichment
    // La sesión existente pudo haber sido modificada por /marcia/search y /marcia/results del cliente
    const enrichSessionKey = 'enrich_' + marciaSessionKey + '_' + Date.now();
    try {
        const csrfResp = await fetch(MARCIA_BASE + '/marcas/search/quick', {
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
                'Accept': 'text/html,application/xhtml+xml'
            },
            redirect: 'follow'
        });
        const csrfHtml = await csrfResp.text();
        const csrfMatch = csrfHtml.match(/<meta\s+name="_csrf"\s+content="([^"]+)"/);
        if (csrfMatch) {
            const freshSession = {
                csrf: csrfMatch[1],
                cookies: extractCookies(csrfResp),
                timestamp: Date.now()
            };
            sessions.set(enrichSessionKey, freshSession);
            debugSnippets['marciaFreshSession'] = true;
        } else {
            debugSnippets['marciaFreshSessionNoCsrf'] = true;
        }
    } catch (e) { debugSnippets['marciaSessionError'] = e.message; }

    const activeMarciaSession = sessions.get(enrichSessionKey);

    if (activeMarciaSession && activeMarciaSession.csrf) {
        const searchNum = expediente || registro || '';
        // Buscar por número O por denominación
        if (searchNum || (denominacion && buscarPorNombre)) {
            try {
                // Helper to get fresh headers (cookies may update between calls)
                const getMarciaHdrs = () => {
                    const s = sessions.get(enrichSessionKey);
                    return {
                        'Content-Type': 'application/json',
                        'Accept': 'application/json',
                        'X-XSRF-TOKEN': s.csrf,
                        'Cookie': s.cookies,
                        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
                        'Referer': MARCIA_BASE + '/marcas/search/quick',
                        'Origin': MARCIA_BASE
                    };
                };

                let searchBody;
                if (searchNum) {
                    // Búsqueda estructurada por número - match client format exactly
                    searchBody = {
                        _type: 'Search$Structured',
                        images: [],
                        query: {
                            title: '', titleOption: '',
                            name: null,
                            number: { name: searchNum, types: expediente ? ['APPLICATION'] : ['REGISTRATION'] },
                            date: null,
                            status: [], classes: [], codes: [], indicators: [],
                            markType: [], appType: [],
                            goodsAndServices: '',
                            wordSet: { l: null, op: 'AND', r: null }
                        }
                    };
                } else {
                    // Búsqueda por denominación (similar) - cuando no tenemos números
                    searchBody = {
                        _type: 'Search$Quick',
                        query: denominacion,
                        images: []
                    };
                }

                const searchResp = await fetch(MARCIA_BASE + '/marcas/search/internal/record', {
                    method: 'POST', headers: getMarciaHdrs(), body: JSON.stringify(searchBody)
                });
                debugSnippets['marciaSearchStatus'] = searchResp.status;

                if (!searchResp.ok) {
                    const errText = await searchResp.text();
                    debugSnippets['marciaSearchError'] = errText.substring(0, 300);
                } else {
                    updateSessionCookies(enrichSessionKey, searchResp);
                    const searchData = await searchResp.json();
                    debugSnippets['marciaSearchId'] = searchData.id || 'none';

                    if (searchData.id) {
                        const resultResp = await fetch(MARCIA_BASE + '/marcas/search/internal/result', {
                            method: 'POST', headers: getMarciaHdrs(),
                            body: JSON.stringify({
                                searchId: searchData.id,
                                pageSize: searchNum ? 1 : 5, pageNumber: 0,
                                statusFilter: [], viennaCodeFilter: [], niceClassFilter: []
                            })
                        });
                        debugSnippets['marciaResultStatus'] = resultResp.status;

                        if (resultResp.ok) {
                            updateSessionCookies(enrichSessionKey, resultResp);
                            const resultData = await resultResp.json();
                            debugSnippets['marciaResultCount'] = resultData.resultPage ? resultData.resultPage.length : 0;

                            if (resultData.resultPage && resultData.resultPage.length > 0) {
                                let bestMatch = resultData.resultPage[0];
                                if (!searchNum && denominacion) {
                                    const denomLower = denominacion.toLowerCase().trim();
                                    for (const rp of resultData.resultPage) {
                                        if (rp.title && rp.title.toLowerCase().trim() === denomLower) {
                                            bestMatch = rp;
                                            break;
                                        }
                                    }
                                }

                                const markId = bestMatch.id;
                                const viewResp = await fetch(MARCIA_BASE + '/marcas/search/internal/view/' + encodeURIComponent(markId), {
                                    headers: getMarciaHdrs()
                                });
                                debugSnippets['marciaViewStatus'] = viewResp.status;

                                if (viewResp.ok) {
                                    updateSessionCookies(enrichSessionKey, viewResp);
                                    marciaData = await viewResp.json();
                                    sources.push('marcia');
                                } else {
                                    debugSnippets['marciaViewError'] = (await viewResp.text()).substring(0, 300);
                                }
                            }
                        } else {
                            debugSnippets['marciaResultError'] = (await resultResp.text()).substring(0, 300);
                        }
                    }
                }
            } catch (e) {
                debugSnippets['marciaError'] = e.message;
            }
        }
    }

    // Limpiar sesión temporal de enrichment
    sessions.delete(enrichSessionKey);

    return new Response(JSON.stringify({
        detail: allDetail,
        marcia: marciaData,
        fieldCount: Object.keys(allDetail).filter(k => !k.startsWith('_')).length,
        // debugSnippets se queda en el Worker: llevaba la clave de la sesión
        // y mensajes de error internos.
        sources: sources
    }), {
        headers: { 'Content-Type': 'application/json' }
    });
}

// ==================== SESIONES SISE (INICIO) ====================
// Listas de sesión de los Tribunales Colegiados de Circuito (SISE, Poder
// Judicial de la Federación): ¿alguno de estos expedientes está listado?
//
//   GET /api/sesiones?desde=AAAA-MM-DD&hasta=AAAA-MM-DD
//                    &exp=462:677/2023,944:15/2025~queja
//                    [&filtro=sesion|lista] [&refresh=1]
//
// La app guarda los expedientes en el navegador, así que es ella quien dice
// cuáles buscar, separados por comas:
//
//   organismo:número/año            un amparo directo
//   organismo:número/año~queja      otro tipo de asunto, por su nombre
//   organismo:número/año~*          de cualquier tipo (solo por número)
//   organismo:número/año:NEUN       con su NEUN, que manda sobre lo demás
//
// O la lista COMPLETA de un tribunal, para consultarla tal cual (la pestaña
// "Listas de sesión" de la app):
//
//   GET /api/sesiones?lista=462[&desde=…&hasta=…][&filtro=…]
//
// Devuelve todos los asuntos listados en el periodo, no solo los de alguien.
// El acceso lo decide la sección CUOTAS (SESIONES_LISTAS_LIBRES): libre para
// los colegiados de Cancún, Premium para los demás. El resultado no tiene nada
// de nadie, así que se recuerda para todos: el segundo que consulta el mismo
// tribunal y periodo no le pide nada a SISE.
//
// Aquí no hay ningún id de tribunal escrito: el OrganismoId de SISE es el que
// la app ya guarda en cada expediente (pjfOrgId, del catálogo del PJF).
// Sin "desde" y "hasta" se revisa del lunes de esta semana al viernes de la
// siguiente; como mucho, 4 semanas.
//
// El buscador oficial no busca por rango: su listado se pide con un POST por
// día, por tribunal y por tipo de sesión, y no manda cabeceras CORS (por eso
// se consulta desde aquí y no desde el navegador). Para no pedir todos los
// días se pregunta antes al calendario del mes qué días tienen sesión; si el
// calendario falla, se piden todos los días hábiles (salvo que SISE no
// conteste: ver abajo).
//
// Una llamada que falla no tumba la respuesta: va en "errores", y "completo"
// dice si se pudo revisar todo. Solo una respuesta completa se recuerda.
//
// Cuando SISE no contesta, la consulta se rinde pronto en vez de colgarse
// minutos: cada llamada espera como mucho timeoutMs y la consulta entera
// presupuestoMs; una llamada sin respuesta no se reintenta, y tras
// maxSinRespuesta ya no se le pide nada más. Lo que no se pidió va a
// "errores" con sinRespuesta: true, y la app ofrece intentar de nuevo.
//
// Es una función de Premium, con 2 consultas de prueba para quien no lo
// tiene: con las cuotas activas (KV CUOTAS y el secreto CUOTA_SECRETO) la ruta
// exige el pase que /cuota da a una licencia vigente o, sin ella, las dos
// primeras veces (tipo "sesiones", ver la sección CUOTAS). Sin cuotas el
// worker no puede comprobar nada y la ruta queda abierta: ahí decide la app.
//
// No necesita nada más en Cloudflare. Si existe el KV de las cuotas, el
// resultado se recuerda ahí 6 horas; si no, en memoria.
const SESIONES = {
    base: 'https://www.dgej.cjf.gob.mx/SiseInternet/',
    reporte: 'Reportes/ListaSesion/ReporteSesion.aspx',
    calendario: 'Controles/ucCalendario.aspx',
    tiposSesion: { '20651': 'Ordinaria', '20652': 'Extraordinaria' },
    // "sesion": por el día de la sesión. "lista": por el día en que se
    // publicó la lista (la del 04/11/2026 traía las sesiones del 12/11/2026).
    filtros: ['sesion', 'lista'],
    filtroPorDefecto: 'sesion',
    // El tipo de asunto de un expediente que llega sin decirlo. En la misma
    // lista hay quejas, revisiones y amparos directos con el mismo número:
    // por eso el número/año solo cuenta junto con el tipo.
    tipoAsunto: 'Amparo Directo',
    zonaHoraria: 'America/Cancun',
    maxDias: 28,
    concurrencia: 3,
    pausaMs: 250,
    timeoutMs: 15000,
    reintentos: 1,
    presupuestoMs: 40000,
    maxSinRespuesta: 2,
    // El plan gratuito de Cloudflare permite 50 subpeticiones por consulta, y
    // leer y guardar en el KV también cuentan. Por eso la app pregunta
    // tribunal por tribunal.
    maxLlamadas: 44,
    maxExpedientes: 300,
    maxOrganismos: 12,
    cacheSegundos: 6 * 3600,
    // Cada consulta nueva le cuesta a SISE decenas de llamadas: un mismo
    // visitante no puede lanzar más de estas cada 10 minutos. (Lo recordado
    // no cuenta. Con 6 tribunales, abrir la app son 6.)
    topeConsultas: 40,
    topeVentanaMs: 10 * 60 * 1000,
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
};

// ---------- Fechas (siempre AAAA-MM-DD, sin horas ni husos) ----------

function sesFechaValida(iso) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(iso || ''))) return false;
    const d = new Date(iso + 'T00:00:00Z');
    return !isNaN(d) && d.toISOString().slice(0, 10) === iso;
}

function sesSumarDias(iso, n) {
    const d = new Date(iso + 'T00:00:00Z');
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
}

/** 0 = domingo … 6 = sábado. */
function sesDiaSemana(iso) {
    return new Date(iso + 'T00:00:00Z').getUTCDay();
}

/** El día que es "hoy" en la zona de los tribunales, no en la del servidor. */
function sesHoy(ahora, zona) {
    const partes = {};
    new Intl.DateTimeFormat('en-US', { timeZone: zona, year: 'numeric', month: '2-digit', day: '2-digit' })
        .formatToParts(new Date(ahora)).forEach(p => { partes[p.type] = p.value; });
    return partes.year + '-' + partes.month + '-' + partes.day;
}

/**
 * Del lunes de esta semana al viernes de la siguiente. Las semanas van de
 * domingo a sábado, como en el calendario de SISE: en domingo, "esta semana"
 * es la que empieza mañana.
 */
function sesRangoPorDefecto(hoy) {
    const lunes = sesSumarDias(hoy, 1 - sesDiaSemana(hoy));
    return { desde: lunes, hasta: sesSumarDias(lunes, 11) };
}

/** Los días de lunes a viernes entre dos fechas, ambas incluidas. */
function sesDiasHabiles(desde, hasta) {
    const dias = [];
    for (let d = desde; d <= hasta; d = sesSumarDias(d, 1)) {
        const n = sesDiaSemana(d);
        if (n >= 1 && n <= 5) dias.push(d);
    }
    return dias;
}

/** Los meses que toca un rango: [{ anio, mes, clave: 'AAAA-MM' }]. */
function sesMeses(desde, hasta) {
    const meses = [];
    let anio = +desde.slice(0, 4), mes = +desde.slice(5, 7);
    const fin = hasta.slice(0, 7);
    for (;;) {
        const clave = anio + '-' + String(mes).padStart(2, '0');
        if (clave > fin) break;
        meses.push({ anio, mes, clave });
        if (++mes > 12) { mes = 1; anio++; }
    }
    return meses;
}

/** "12/11/2026" → "2026-11-12" (o '' si no es una fecha). */
function sesFechaAISO(texto) {
    const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(String(texto || '').trim());
    return m ? m[3] + '-' + m[2].padStart(2, '0') + '-' + m[1].padStart(2, '0') : '';
}

/** "2026-11-12" → "12/11/2026", que es como lo pide SISE. */
function sesFechaSise(iso) {
    return iso.slice(8, 10) + '/' + iso.slice(5, 7) + '/' + iso.slice(0, 4);
}

// ---------- Lectura del HTML de SISE ----------

const SES_ENTIDADES = {
    nbsp: ' ', lt: '<', gt: '>', quot: '"', apos: "'",
    aacute: 'á', eacute: 'é', iacute: 'í', oacute: 'ó', uacute: 'ú', ntilde: 'ñ', uuml: 'ü',
    Aacute: 'Á', Eacute: 'É', Iacute: 'Í', Oacute: 'Ó', Uacute: 'Ú', Ntilde: 'Ñ', Uuml: 'Ü'
};

/** El texto de una celda: sin etiquetas, sin entidades y con los espacios y saltos de línea en uno. */
function sesTexto(html) {
    return String(html || '')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&([A-Za-z]+);/g, (m, n) => (SES_ENTIDADES[n] !== undefined ? SES_ENTIDADES[n] : m))
        .replace(/&#(\d+);/g, (m, n) => String.fromCharCode(+n))
        // "&amp;" al final: así "&amp;lt;" queda en "&lt;" y no en "<".
        .replace(/&amp;/g, '&')
        .replace(/\s+/g, ' ')
        .trim();
}

function sesSinAcentos(texto) {
    return String(texto || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
}

/** "AD 0677/2023-II" → "677/2023". Sin número y año, null. */
function sesClaveExpediente(texto) {
    const m = /(\d{1,7})\s*\/\s*(\d{4}|\d{2})(?!\d)/.exec(String(texto || ''));
    if (!m) return null;
    return parseInt(m[1], 10) + '/' + (m[2].length === 2 ? '20' + m[2] : m[2]);
}

/** La celda "No. Expediente" ("Amparo Directo\n677/2023") separada en tipo de asunto y número/año. */
function sesSepararExpediente(celda) {
    const texto = sesTexto(celda);
    const m = /^(.*?)\s*(\d+)\s*\/\s*(\d{4})(?!\d)/.exec(texto);
    if (!m) return { tipoAsunto: texto, expediente: '' };
    return { tipoAsunto: m[1].trim(), expediente: parseInt(m[2], 10) + '/' + m[3] };
}

const SES_COLUMNAS = {
    'neun': 'neun',
    'no. expediente': 'expediente',
    'autoridad': 'autoridad',
    'magistrado ponente': 'ponente',
    'secretario proyectista': 'secretario',
    'fecha de sesion': 'fechaSesion',
    'resultado': 'resultado',
    'sentencia': 'sentencia'
};

/**
 * Las filas de la lista de sesión. Un día sin sesión da []. Si lo que llegó
 * no es la lista (una página de error, otro formato), lanza un error: darlo
 * por "sin asuntos" sería decir que no hay nada listado sin haberlo visto.
 */
function sesParsearReporte(html) {
    const texto = String(html || '');
    // Se parte de la fila de títulos para no pasar las expresiones regulares
    // por el __VIEWSTATE, que pesa más que la propia tabla.
    const inicio = texto.search(/<tr[^>]*class\s*=\s*["']?trtitulo/i);
    if (inicio < 0) throw new Error('SISE respondió con una página que no es la lista de sesión');
    const resto = texto.slice(inicio);
    const fin = resto.search(/<\/table>/i);
    const filas = (fin < 0 ? resto : resto.slice(0, fin)).match(/<tr[\s\S]*?<\/tr>/gi) || [];
    const celdas = (fila) => fila.match(/<td[^>]*>[\s\S]*?<\/td>/gi) || [];

    const titulos = celdas(filas[0] || '').map(c => sesSinAcentos(sesTexto(c)));
    const columna = {};
    titulos.forEach((t, i) => { if (SES_COLUMNAS[t]) columna[SES_COLUMNAS[t]] = i; });
    for (const necesaria of ['neun', 'expediente', 'fechaSesion']) {
        if (columna[necesaria] === undefined) throw new Error('La lista de sesión de SISE cambió de columnas (falta "' + necesaria + '")');
    }

    const registros = [];
    for (const fila of filas.slice(1)) {
        const c = celdas(fila);
        // Una sola celda: la fila en blanco o "No se localizaron registros".
        if (c.length <= 1) continue;
        if (c.length !== titulos.length) throw new Error('La lista de sesión de SISE trae filas con otro número de columnas');
        const de = (nombre) => (columna[nombre] === undefined ? '' : sesTexto(c[columna[nombre]]));
        const exp = sesSepararExpediente(c[columna.expediente]);
        registros.push({
            neun: de('neun'),
            tipoAsunto: exp.tipoAsunto,
            expediente: exp.expediente,
            autoridad: de('autoridad'),
            ponente: de('ponente'),
            secretario: de('secretario'),
            fechaSesion: sesFechaAISO(de('fechaSesion')),
            resultado: de('resultado'),
            sentencia: de('sentencia')
        });
    }
    return registros;
}

/**
 * Los días con sesión que marca el calendario de un mes. Comprueba que sea el
 * mes pedido: el calendario lo dice en su flecha de "mes siguiente".
 */
function sesParsearCalendario(html, anio, mes) {
    const texto = String(html || '');
    const flecha = /irAdelante\(\s*'[^']*'\s*,\s*(\d{4})\s*,\s*(\d{1,2})\s*\)/.exec(texto);
    if (!flecha) throw new Error('SISE respondió con una página que no es el calendario de sesiones');
    const siguiente = mes === 12 ? [anio + 1, 1] : [anio, mes + 1];
    if (+flecha[1] !== siguiente[0] || +flecha[2] !== siguiente[1]) throw new Error('SISE devolvió el calendario de otro mes');
    const dias = [];
    const enlace = /ObtenerReporte\(\s*'(\d{1,2}\/\d{1,2}\/\d{4})'\s*\)/g;
    for (let m = enlace.exec(texto); m; m = enlace.exec(texto)) {
        const iso = sesFechaAISO(m[1]);
        if (iso && !dias.includes(iso)) dias.push(iso);
    }
    return dias;
}

// ---------- Qué expedientes se buscan ----------

/**
 * El nombre de un tipo de asunto, para compararlo: sin acentos, en minúsculas
 * y sin signos ("Amparo en revisión" → "amparo en revision").
 */
function sesTipoNormal(texto) {
    return sesSinAcentos(texto).replace(/[^a-z0-9]+/g, ' ').trim();
}

/**
 * "462:677/2023,944:15/2025:33638865~queja,944:8/2026~*" →
 * { porOrganismo: Map(organismo → [{ clave, neun, tipo }]), total, canon } o { error }.
 * tipo: el nombre normalizado del tipo de asunto, o '*' si vale cualquiera.
 */
function sesLeerExpedientes(parametro) {
    const porOrganismo = new Map();
    const porDefecto = sesTipoNormal(SESIONES.tipoAsunto);
    let total = 0;
    for (const trozo of String(parametro || '').split(',')) {
        const t = trozo.trim();
        if (!t) continue;
        const m = /^(\d{1,6}):([^:~]{1,40})(?::(\d{1,12}))?(?:~([^~]{1,80}))?$/.exec(t);
        const clave = m && sesClaveExpediente(m[2]);
        if (!clave) return { error: 'Expediente no reconocido: "' + t.slice(0, 40) + '". Se esperaba organismo:número/año' };
        const tipo = m[4] === undefined ? porDefecto : (m[4].trim() === '*' ? '*' : sesTipoNormal(m[4]));
        if (!tipo) return { error: 'Tipo de asunto no reconocido en "' + t.slice(0, 40) + '"' };
        if (!porOrganismo.has(m[1])) porOrganismo.set(m[1], []);
        const lista = porOrganismo.get(m[1]);
        const neun = m[3] || '';
        if (lista.some(e => e.clave === clave && e.neun === neun && e.tipo === tipo)) continue;
        lista.push({ clave, neun, tipo });
        total++;
    }
    if (!total) return { error: 'Falta "exp": los expedientes por buscar, como organismo:número/año separados por comas' };
    if (total > SESIONES.maxExpedientes) return { error: 'Demasiados expedientes en una consulta (máximo ' + SESIONES.maxExpedientes + ')' };
    if (porOrganismo.size > SESIONES.maxOrganismos) return { error: 'Demasiados tribunales en una consulta (máximo ' + SESIONES.maxOrganismos + ')' };
    const canon = [...porOrganismo.entries()]
        .map(([org, lista]) => lista.map(e => org + ':' + e.clave + ':' + e.neun + '~' + e.tipo))
        .flat().sort().join(',');
    return { porOrganismo, total, canon };
}

/**
 * Los registros de una lista que son de estos expedientes. El NEUN manda: es
 * único. Sin él, cuentan el número/año y el tipo de asunto ("expediente"); un
 * expediente que no dice su tipo coincide solo por el número ("numero").
 */
function sesCoincidencias(registros, expedientes) {
    const salida = [];
    for (const r of registros) {
        const porNeun = r.neun ? expedientes.find(e => e.neun && e.neun === r.neun) : null;
        if (porNeun) { salida.push({ registro: r, coincidencia: 'neun' }); continue; }
        if (!r.expediente) continue;
        const tipo = sesTipoNormal(r.tipoAsunto);
        const mismos = expedientes.filter(e => e.clave === r.expediente);
        if (mismos.some(e => e.tipo !== '*' && (tipo === e.tipo || tipo.startsWith(e.tipo + ' ')))) {
            salida.push({ registro: r, coincidencia: 'expediente' });
        } else if (mismos.some(e => e.tipo === '*')) {
            salida.push({ registro: r, coincidencia: 'numero' });
        }
    }
    return salida;
}

// ---------- Llamadas a SISE ----------

/** Un error de "SISE no contestó": la consulta no lo reintenta ni lo rodea. */
function sesSinRespuesta(mensaje) {
    const e = new Error(mensaje);
    e.sinRespuesta = true;
    return e;
}

/**
 * Por qué ya no vale la pena pedirle nada más a SISE en esta consulta, o ''.
 * deps.cuenta.limite (opcional) es la hora, según deps.ahora(), en que se
 * acaba el tiempo de la consulta.
 */
function sesMotivoParaNoPedir(deps) {
    const cuenta = deps.cuenta || {};
    if ((cuenta.sinRespuesta || 0) >= SESIONES.maxSinRespuesta) return 'SISE dejó de responder';
    if (cuenta.limite && deps.ahora && deps.ahora() >= cuenta.limite) return 'se acabó el tiempo de la consulta';
    return '';
}

/**
 * Un POST a SISE con su tiempo de espera y su reintento. `pares` son los
 * [Item, Valor] del cuerpo, en el orden en que los manda el portal.
 */
async function sesPedir(ruta, pares, deps) {
    const cuerpo = JSON.stringify(pares.map(([item, valor]) => ({ Item: item, Valor: String(valor) })));
    let ultimo;
    for (let intento = 0; intento <= SESIONES.reintentos; intento++) {
        const motivo = sesMotivoParaNoPedir(deps);
        // Si lo que se iba a hacer era el reintento, cuenta el error de verdad.
        if (motivo) throw ultimo || sesSinRespuesta('No se consultó: ' + motivo);
        if (deps.cuenta.hechas >= SESIONES.maxLlamadas) {
            throw new Error('No se consultó: se alcanzó el máximo de llamadas a SISE por consulta');
        }
        deps.cuenta.hechas++;
        if (intento > 0) await deps.esperar(SESIONES.pausaMs * 2);
        // Nunca más de lo que le queda a la consulta.
        const espera = deps.cuenta.limite && deps.ahora
            ? Math.max(1, Math.min(SESIONES.timeoutMs, deps.cuenta.limite - deps.ahora()))
            : SESIONES.timeoutMs;
        const control = new AbortController();
        const reloj = setTimeout(() => control.abort(), espera);
        try {
            const resp = await deps.fetch(SESIONES.base + ruta, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json; charset=utf-8',
                    'Accept': 'text/html, */*; q=0.01',
                    'Accept-Language': 'es-MX,es;q=0.9',
                    'User-Agent': SESIONES.userAgent
                },
                body: cuerpo,
                signal: control.signal
            });
            if (!resp.ok) {
                throw new Error(resp.status === 525 || resp.status === 526
                    ? 'Cloudflare no pudo validar el certificado de SISE (HTTP ' + resp.status + ')'
                    : 'SISE respondió con error ' + resp.status);
            }
            return await resp.text();
        } catch (e) {
            // Sin respuesta no se reintenta: si SISE está colgado, otra
            // llamada solo duplica la espera.
            if (control.signal.aborted) {
                deps.cuenta.sinRespuesta = (deps.cuenta.sinRespuesta || 0) + 1;
                throw sesSinRespuesta('SISE no respondió en ' + (Math.round(espera / 10) / 100) + ' segundos');
            }
            ultimo = e;
        } finally {
            clearTimeout(reloj);
        }
    }
    throw ultimo;
}

/** Corre las tareas de pocas en pocas, con una pausa entre una y la siguiente. */
async function sesEnTandas(tareas, deps) {
    let siguiente = 0;
    const obrero = async () => {
        while (siguiente < tareas.length) {
            await tareas[siguiente++]();
            // Si ya no se le va a pedir nada a SISE, lo que queda se descarta sin pausas.
            if (siguiente < tareas.length && !sesMotivoParaNoPedir(deps)) await deps.esperar(SESIONES.pausaMs);
        }
    };
    await Promise.all(Array.from({ length: Math.min(SESIONES.concurrencia, tareas.length) }, obrero));
}

/**
 * Busca los expedientes en las listas del rango.
 * → { sesiones, errores, completo, resumen }
 */
async function sesConsultar(consulta, deps) {
    // todo: la lista completa de cada tribunal, no solo los expedientes pedidos.
    const { porOrganismo, desde, hasta, filtro, todo } = consulta;
    const sesiones = [];
    const errores = [];
    const habiles = sesDiasHabiles(desde, hasta);

    // 1. El calendario de cada mes dice qué días hay sesión.
    const diasDe = new Map();
    const delCalendario = [];
    for (const org of porOrganismo.keys()) {
        diasDe.set(org, new Set());
        for (const mes of sesMeses(desde, hasta)) {
            delCalendario.push(async () => {
                try {
                    const html = await sesPedir(SESIONES.calendario,
                        [['AnioSiguiente', mes.anio], ['MesSiguiente', mes.mes], ['OrganismoId', org], ['TipoFiltro', filtro]], deps);
                    sesParsearCalendario(html, mes.anio, mes.mes)
                        .filter(d => d >= desde && d <= hasta)
                        .forEach(d => diasDe.get(org).add(d));
                } catch (e) {
                    // Sin calendario no se sabe qué días hay sesión: se piden
                    // todos los hábiles de ese mes. Salvo si SISE no contestó:
                    // pedirle veinte listas más solo alargaría la espera, y
                    // ese mes queda sin revisar.
                    const sinRespuesta = !!(e && e.sinRespuesta);
                    if (!sinRespuesta) habiles.filter(d => d.slice(0, 7) === mes.clave).forEach(d => diasDe.get(org).add(d));
                    errores.push({
                        etapa: 'calendario', organismoId: org, mes: mes.clave,
                        mensaje: (e && e.message) || String(e),
                        nota: sinRespuesta ? 'No se revisaron los días de ese mes' : 'Se consultaron todos los días hábiles del mes',
                        ...(sinRespuesta ? { sinRespuesta: true } : {})
                    });
                }
            });
        }
    }
    await sesEnTandas(delCalendario, deps);

    // 2. La lista de cada día con sesión, ordinaria y extraordinaria. Primero
    //    los días más cercanos: si se acaban las llamadas, que falten los lejanos.
    const pendientes = [];
    for (const [org, dias] of diasDe) {
        for (const dia of dias) {
            for (const tipo of Object.keys(SESIONES.tiposSesion)) pendientes.push({ org, dia, tipo });
        }
    }
    pendientes.sort((a, b) => (a.dia < b.dia ? -1 : a.dia > b.dia ? 1 : 0));

    const vistas = new Set();
    await sesEnTandas(pendientes.map(({ org, dia, tipo }) => async () => {
        try {
            const html = await sesPedir(SESIONES.reporte,
                [['Fecha', sesFechaSise(dia)], ['OrganismoId', org], ['TipoFiltro', filtro], ['TipoSesion', tipo]], deps);
            const registros = sesParsearReporte(html);
            const encontrados = todo
                ? registros.map(registro => ({ registro, coincidencia: null }))
                : sesCoincidencias(registros, porOrganismo.get(org));
            for (const { registro, coincidencia } of encontrados) {
                const fecha = registro.fechaSesion || dia;
                // Con el filtro "lista" un mismo asunto puede salir en dos listas.
                const unica = [org, registro.neun || registro.expediente, fecha, tipo].join('|');
                if (vistas.has(unica)) continue;
                vistas.add(unica);
                sesiones.push({
                    expediente: registro.expediente,
                    tipoAsunto: registro.tipoAsunto,
                    organismoId: org,
                    neun: registro.neun,
                    fechaSesion: fecha,
                    tipoSesion: SESIONES.tiposSesion[tipo],
                    ponente: registro.ponente,
                    secretario: registro.secretario,
                    resultado: registro.resultado,
                    sentencia: registro.sentencia,
                    autoridad: registro.autoridad,
                    coincidencia
                });
            }
        } catch (e) {
            errores.push({
                etapa: 'reporte', organismoId: org, fecha: dia, tipoSesion: SESIONES.tiposSesion[tipo],
                mensaje: (e && e.message) || String(e),
                ...(e && e.sinRespuesta ? { sinRespuesta: true } : {})
            });
        }
    }), deps);

    sesiones.sort((a, b) => (a.fechaSesion + '|' + a.organismoId + '|' + a.expediente)
        .localeCompare(b.fechaSesion + '|' + b.organismoId + '|' + b.expediente));

    const fallidas = errores.filter(e => e.etapa === 'reporte').length;
    const mesesSinRevisar = errores.filter(e => e.etapa === 'calendario' && e.sinRespuesta).length;
    return {
        sesiones,
        errores,
        // El calendario caído no deja huecos (se piden todos los días), salvo
        // si SISE no contestó; una lista que no se pudo leer, sí.
        completo: fallidas === 0 && mesesSinRevisar === 0,
        resumen: {
            organismos: porOrganismo.size,
            expedientes: [...porOrganismo.values()].reduce((n, lista) => n + lista.length, 0),
            listasConsultadas: pendientes.length,
            listasFallidas: fallidas,
            llamadas: deps.cuenta.hechas,
            // Llamadas que SISE no contestó a tiempo.
            sinRespuesta: deps.cuenta.sinRespuesta || 0
        }
    };
}

// ---------- Memoria de resultados ----------

// Respaldo cuando el worker no tiene KV: dura lo que viva el isolate.
const sesMemoria = new Map();

async function sesRecordar(env, clave, ahora) {
    const local = sesMemoria.get(clave);
    if (local && local.vence > ahora) return local.datos;
    if (env && env.CUOTAS) {
        try {
            const guardado = await env.CUOTAS.get(clave);
            if (guardado) return JSON.parse(guardado);
        } catch (e) { /* sin memoria se consulta de nuevo */ }
    }
    return null;
}

async function sesGuardar(env, clave, datos, ahora) {
    if (sesMemoria.size >= 200) sesMemoria.clear();
    sesMemoria.set(clave, { vence: ahora + SESIONES.cacheSegundos * 1000, datos });
    if (env && env.CUOTAS) {
        try {
            await env.CUOTAS.put(clave, JSON.stringify(datos), { expirationTtl: SESIONES.cacheSegundos });
        } catch (e) { /* se queda solo en memoria */ }
    }
}

// ---------- Tope por visitante ----------

// Vive en la memoria del isolate: no es una cuenta exacta (Cloudflare reparte
// las peticiones entre varios), pero impide usar este worker para bombardear
// a SISE desde una sola dirección.
const sesVisitas = new Map();

function sesDentroDelTope(ip, ahora) {
    const quien = ip || 'sin-ip';
    const recientes = (sesVisitas.get(quien) || []).filter(t => t > ahora - SESIONES.topeVentanaMs);
    const cabe = recientes.length < SESIONES.topeConsultas;
    if (cabe) recientes.push(ahora);
    if (sesVisitas.size >= 2000 && !sesVisitas.has(quien)) sesVisitas.clear();
    sesVisitas.set(quien, recientes);
    return cabe;
}

/**
 * GET /api/sesiones → { status, datos }.
 * deps: { fetch, esperar(ms), ahora(), ip } — se inyectan para poder probarlo.
 */
async function atenderSesiones(url, env, deps) {
    const p = url.searchParams;
    const mal = (error) => ({ status: 400, datos: { error } });

    const filtro = (p.get('filtro') || SESIONES.filtroPorDefecto).toLowerCase();
    if (!SESIONES.filtros.includes(filtro)) return mal('Filtro desconocido: usa "sesion" o "lista"');

    const ahora = deps.ahora();
    let desde = p.get('desde') || '';
    let hasta = p.get('hasta') || '';
    if (!desde && !hasta) ({ desde, hasta } = sesRangoPorDefecto(sesHoy(ahora, SESIONES.zonaHoraria)));
    if (!sesFechaValida(desde) || !sesFechaValida(hasta)) return mal('Indica "desde" y "hasta" como AAAA-MM-DD (o ninguno de los dos)');
    if (hasta < desde) return mal('"hasta" no puede ser anterior a "desde"');
    if (sesSumarDias(desde, SESIONES.maxDias - 1) < hasta) return mal('El rango máximo es de 4 semanas');

    // La lista completa de un tribunal, o los expedientes de alguien.
    const lista = String(p.get('lista') || '').trim();
    if (lista && !/^\d{1,6}$/.test(lista)) return mal('"lista" es el OrganismoId del tribunal colegiado (solo dígitos)');
    if (lista && p.get('exp')) return mal('Pide la lista completa ("lista") o tus expedientes ("exp"), no los dos');
    const pedidos = lista
        ? { porOrganismo: new Map([[lista, []]]), canon: 'lista:' + lista }
        : sesLeerExpedientes(p.get('exp'));
    if (pedidos.error) return mal(pedidos.error);

    const clave = 'ses:2:' + await sha256Hex([desde, hasta, filtro, pedidos.canon].join('|'));
    if (p.get('refresh') !== '1') {
        const guardado = await sesRecordar(env, clave, ahora);
        if (guardado) return { status: 200, datos: Object.assign({}, guardado, { cache: true }) };
    }

    if (!sesDentroDelTope(deps.ip, ahora)) {
        return { status: 429, datos: { error: 'Demasiadas consultas seguidas. Espera unos minutos y vuelve a intentarlo.' } };
    }

    // El tiempo de la consulta corre desde que llegó la petición.
    const resultado = await sesConsultar(
        { porOrganismo: pedidos.porOrganismo, desde, hasta, filtro, todo: !!lista },
        { fetch: deps.fetch, esperar: deps.esperar, ahora: deps.ahora, cuenta: { hechas: 0, sinRespuesta: 0, limite: ahora + SESIONES.presupuestoMs } });
    const datos = {
        // La app mira esto para saber qué entiende el proxy publicado: desde
        // la 2, "~tipo de asunto"; desde la 3, la lista completa (?lista=).
        version: 3,
        modo: lista ? 'lista' : 'expedientes',
        ...(lista ? { organismoId: lista } : {}),
        desde, hasta, filtro,
        generado: new Date(ahora).toISOString(),
        cache: false,
        completo: resultado.completo,
        sesiones: resultado.sesiones,
        errores: resultado.errores,
        resumen: resultado.resumen
    };
    if (datos.completo) await sesGuardar(env, clave, datos, ahora);
    return { status: 200, datos };
}
// ==================== SESIONES SISE (FIN) ====================

// ==================== HELPERS ====================

function isOriginAllowed(origin) {
    if (!origin) return true; // Peticiones no-navegador (pruebas con curl)
    if (LOCAL_ORIGIN_RE.test(origin)) return true;
    // Comparación exacta: con startsWith, un origen como
    // "http://localhost.dominio-ajeno.com" pasaba el filtro.
    return ALLOWED_ORIGINS.includes(origin);
}

// Solo se acepta un id de cliente con forma conocida, porque se usa para
// componer la clave del Map de sesiones.
const CLIENT_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

function getSessionKey(request) {
    // El id que manda el navegador separa a cada usuario. Antes la clave era
    // la IP, así que dos personas detrás de la misma salida a internet
    // compartían la sesión de MARCia, Marcanet y SIGA, y se pisaban las
    // cookies y el searchId entre sí.
    const clientId = request.headers.get(CLIENT_HEADER) || '';
    if (CLIENT_ID_RE.test(clientId)) return 'c:' + clientId;

    // Clientes viejos que aún no mandan el id: se conserva el comportamiento
    // anterior para no romperlos.
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    const origin = request.headers.get('Origin') || 'direct';
    return ip + ':' + origin;
}

function extractCookies(response) {
    const cookies = [];

    // Método 1: getSetCookie() - estándar en Cloudflare Workers
    if (typeof response.headers.getSetCookie === 'function') {
        const setCookies = response.headers.getSetCookie();
        for (const sc of setCookies) {
            const cookiePart = sc.split(';')[0].trim();
            if (cookiePart) cookies.push(cookiePart);
        }
    }

    // Método 2: getAll (legacy Workers)
    if (cookies.length === 0 && typeof response.headers.getAll === 'function') {
        try {
            const all = response.headers.getAll('set-cookie');
            for (const sc of all) {
                const cookiePart = sc.split(';')[0].trim();
                if (cookiePart) cookies.push(cookiePart);
            }
        } catch (e) { /* ignorar si no soporta */ }
    }

    // Método 3: get() puede devolver múltiples cookies separadas por coma
    if (cookies.length === 0) {
        const raw = response.headers.get('set-cookie');
        if (raw) {
            // Split por coma pero cuidando no partir valores de cookies que contengan comas
            const parts = raw.split(/,(?=\s*[A-Za-z_-]+=)/);
            for (const part of parts) {
                const cookiePart = part.split(';')[0].trim();
                if (cookiePart) cookies.push(cookiePart);
            }
        }
    }

    return cookies.join('; ');
}

function updateSessionCookies(sessionKey, response) {
    const session = sessions.get(sessionKey);
    if (!session) return;

    const newCookies = extractCookies(response);
    if (newCookies) {
        // Merge cookies
        const existing = parseCookies(session.cookies);
        const fresh = parseCookies(newCookies);
        Object.assign(existing, fresh);
        session.cookies = Object.entries(existing).map(([k, v]) => k + '=' + v).join('; ');
        session.timestamp = Date.now();
    }
}

function parseCookies(cookieStr) {
    const cookies = {};
    if (!cookieStr) return cookies;
    cookieStr.split(';').forEach(function(part) {
        const [key, ...rest] = part.trim().split('=');
        if (key && rest.length > 0) {
            cookies[key.trim()] = rest.join('=').trim();
        }
    });
    return cookies;
}

function handleCORS(request) {
    const origin = request.headers.get('Origin') || '';
    return new Response(null, {
        status: 204,
        headers: {
            'Access-Control-Allow-Origin': isOriginAllowed(origin) ? origin : '',
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type, Accept, ' + SESSION_HEADER + ', ' + CLIENT_HEADER + ', ' + CUOTA_HEADER,
            'Access-Control-Max-Age': '86400'
        }
    });
}

function addCORSHeaders(response, origin) {
    const newHeaders = new Headers(response.headers);
    newHeaders.set('Access-Control-Allow-Origin', origin || '*');
    newHeaders.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    newHeaders.set('Access-Control-Allow-Headers', 'Content-Type, Accept, ' + SESSION_HEADER + ', ' + CLIENT_HEADER + ', ' + CUOTA_HEADER);
    // Sin esto el navegador no deja al cliente leer la sesión actualizada.
    newHeaders.set('Access-Control-Expose-Headers', SESSION_HEADER);

    return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers: newHeaders
    });
}

// Limpiar sesiones viejas (> 30 min) en cada request
function limpiarSesionesViejas() {
    const now = Date.now();
    for (const [key, session] of sessions.entries()) {
        if (now - session.timestamp > 30 * 60 * 1000) {
            sessions.delete(key);
        }
    }
}
