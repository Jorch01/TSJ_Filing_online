#!/usr/bin/env node
/**
 * Genera las páginas públicas del sitio (las que encuentra Google):
 *
 *   /                                   presentación de la herramienta
 *   /estrados-tsj-quintana-roo/         los 52 juzgados y salas del TSJ
 *   /expedientes-pjf-quintana-roo/      los órganos federales del 27º circuito
 *   /calculadora-finiquito-liquidacion/ la calculadora laboral, funcionando
 *   /estrados-laborales-quintana-roo/   el TCA y las Juntas de Conciliación
 *   /estudio-viabilidad-marca-impi/     el estudio de viabilidad de marca
 *   /terminos-y-condiciones/            los términos de los planes Premium
 *
 * Las listas salen de los catálogos de la app (docs/js/juzgados.js,
 * docs/data/organismos.json, las unidades de docs/js/estrados-laborales.js),
 * los límites del plan gratuito de docs/js/cuotas-impi.js y los planes
 * Premium de PREMIUM_CONFIG en docs/js/app.js. La calculadora usa el mismo
 * formulario que la app (se copia de docs/index.html), así que nada se
 * captura dos veces.
 *
 * Uso:   node herramientas/generar-sitio.js
 * test_sitio.js comprueba que lo publicado es lo que genera este script: si
 * cambia un catálogo o el formulario, hay que volver a correrlo.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const RAIZ = path.join(__dirname, '..');
const SITIO = 'https://tsjia.empirica.mx';
const APP = '/docs/';
// Sin JavaScript, el botón de recomendar abre WhatsApp con este mensaje.
const WHATSAPP_RECOMENDAR = 'https://wa.me/?text=' + encodeURIComponent(
    'Te recomiendo TSJ Filing Online: estrados del TSJ de Quintana Roo, del PJF y del TCA, agenda de audiencias, IA que lee los acuerdos, calculadora de finiquito y estudio de viabilidad de marca en el IMPI. Gratis y sin registro. ' +
    'https://tsjia.empirica.mx/?utm_source=recomendacion&utm_medium=whatsapp&utm_campaign=colega');
const ACTUALIZADO = '2026-12-30';
// El sitio del despacho, sin www: con www redirige.
const DESPACHO = 'https://empirica.mx/';
// Quien ya tiene su cálculo puede pedir que lo revise un abogado. El mensaje es
// fijo: no lleva montos ni datos del formulario.
const WHATSAPP_REVISION_LABORAL = 'https://wa.me/529982570828?text=' + encodeURIComponent(
    'Hola, usé la calculadora de finiquito de TSJ Filing y quiero que un abogado revise mi caso.');

// ==================== DATOS DE LOS CATÁLOGOS ====================

function juzgadosTSJ() {
    const ctx = {};
    vm.createContext(ctx);
    vm.runInContext(fs.readFileSync(path.join(RAIZ, 'docs/js/juzgados.js'), 'utf8') +
        ';this.__CAT = CATEGORIAS_JUZGADOS;', ctx);
    // Los penales de primera instancia no tienen estrados (ver JUZGADOS_PENALES):
    // esta página es de los juzgados y salas que sí publican ahí.
    return ctx.__CAT.filter(c => !c.sinEstrados).map(c => ({ nombre: c.nombre, icono: c.icono, juzgados: [...c.juzgados] }));
}

function organosPJFQuintanaRoo() {
    const todos = JSON.parse(fs.readFileSync(path.join(RAIZ, 'docs/data/organismos.json'), 'utf8'));
    const qroo = todos.filter(o => o.circuito_id === 27).map(o => o.nombre);
    const grupo = (re) => qroo.filter(n => re.test(n)).sort((a, b) => a.localeCompare(b, 'es'));
    const colegiados = grupo(/Colegiado/);
    const laborales = grupo(/Laboral/);
    const distrito = grupo(/Juzgado/);
    const otros = qroo.filter(n => ![...colegiados, ...laborales, ...distrito].includes(n));
    return [
        { nombre: 'Tribunales Colegiados del Vigésimo Séptimo Circuito', icono: '🏛️', organos: colegiados },
        { nombre: 'Juzgados de Distrito en Quintana Roo', icono: '⚖️', organos: distrito },
        { nombre: 'Tribunales Laborales Federales', icono: '👷', organos: laborales },
        ...(otros.length ? [{ nombre: 'Otros órganos', icono: '📍', organos: otros }] : [])
    ].filter(g => g.organos.length);
}

function unidadesLaborales() {
    return require(path.join(RAIZ, 'docs/js/estrados-laborales.js')).UNIDADES;
}

// Los límites del plan gratuito (IMPI y consultas de sesiones de colegiados),
// los mismos que aplica la app.
function limitesIMPI() {
    return require(path.join(RAIZ, 'docs/js/cuotas-impi.js')).LIMITES;
}

// Los planes Premium, tal como los ofrece la app (PREMIUM_CONFIG.planes).
function planesPremium() {
    const js = fs.readFileSync(path.join(RAIZ, 'docs/js/app.js'), 'utf8');
    const m = /PREMIUM_CONFIG = \{[\s\S]*?planes: (\[[\s\S]*?\n    \])/.exec(js);
    if (!m) throw new Error('No se encontraron los planes Premium en docs/js/app.js');
    const wa = /whatsappVentas: '(\d+)'/.exec(js);
    if (!wa) throw new Error('No se encontró el WhatsApp de ventas en docs/js/app.js');
    return vm.runInNewContext('(' + m[1] + ')').map(p => ({ meses: p.meses, precio: p.precio, nombre: p.nombre,
        // Igual que en la app: el plan se pide por WhatsApp.
        whatsapp: `https://wa.me/${wa[1]}?text=` + encodeURIComponent(
            `Hola, quiero contratar el plan Premium de ${p.nombre} (${pesos(p.precio)}) de TSJ Filing Online. ` +
            '¿Me pueden enviar los datos para el pago? En cuanto pague les mando el comprobante por aquí.\n\n' +
            `Acepto los Términos y condiciones de TSJ Filing Online (versión ${TERMINOS.VERSION}): ${SITIO}/terminos-y-condiciones/`) }));
}

const pesos = (n) => '$' + n.toLocaleString('en-US') + ' MXN';

// El WhatsApp de Empírica (PREMIUM_CONFIG.whatsappVentas): planes y servicios.
function whatsappEmpirica() {
    const m = /whatsappVentas: '(\d+)'/.exec(fs.readFileSync(path.join(RAIZ, 'docs/js/app.js'), 'utf8'));
    if (!m) throw new Error('No se encontró el WhatsApp de ventas en docs/js/app.js');
    return m[1];
}

// Las marcas que caben en la cartera sin Premium (PREMIUM_CONFIG.limiteMarcas).
function limiteMarcas() {
    const m = /limiteMarcas: (\d+)/.exec(fs.readFileSync(path.join(RAIZ, 'docs/js/app.js'), 'utf8'));
    if (!m) throw new Error('No se encontró PREMIUM_CONFIG.limiteMarcas en docs/js/app.js');
    return Number(m[1]);
}

// La página pública de las listas de sesión de los Tribunales Colegiados.
const RUTA_SESIONES = '/sesiones-tribunales-colegiados-quintana-roo/';

// Los términos de los planes, los mismos que la app pide aceptar.
const TERMINOS = require(path.join(RAIZ, 'docs/js/terminos.js'));
const PRIVACIDAD = require(path.join(RAIZ, 'docs/js/privacidad.js'));
// El aviso del estudio de viabilidad, el mismo que muestra la app.
const AVISO_VIABILIDAD = require(path.join(RAIZ, 'docs/js/impi-viabilidad.js')).AVISO_VIABILIDAD;

// Los parámetros de la calculadora laboral, los mismos con que calcula la app.
const LABORAL = require(path.join(RAIZ, 'docs/js/calculadora-laboral.js')).PARAMETROS;
const anioDe = (p) => p.desde.slice(0, 4);
// El año de los títulos: el del último salario mínimo cargado.
const ANIO_LABORAL = anioDe(LABORAL.salarioMinimo[LABORAL.salarioMinimo.length - 1]);

function respuestaParametros() {
    const montos = (p) => `$${p.general.toFixed(2)} en la zona general y $${p.frontera.toFixed(2)} en la Zona Libre de la Frontera Norte`;
    const [antes, ahora] = LABORAL.salarioMinimo.slice(-2);
    const uma = LABORAL.uma[LABORAL.uma.length - 1];
    return `Los vigentes en la fecha de terminación. El salario mínimo diario de ${anioDe(ahora)} es de ${montos(ahora)}; el de ${anioDe(antes)}, de ${montos(antes)}. ` +
        `La UMA diaria es de $${uma.diaria.toFixed(2)} desde el 1 de febrero de ${anioDe(uma)}` +
        (anioDe(uma) < ANIO_LABORAL ? `; la de ${ANIO_LABORAL} la publica el INEGI en enero y rige desde el 1 de febrero.` : '.') +
        ' Si tu caso necesita otro valor, lo capturas en el formulario.';
}

function formularioCalculadora() {
    const html = fs.readFileSync(path.join(RAIZ, 'docs/index.html'), 'utf8');
    const inicio = html.indexOf('<div class="lab-layout">');
    const fin = html.indexOf('</section>', inicio);
    if (inicio < 0 || fin < 0) throw new Error('No se encontró el formulario de la calculadora en docs/index.html');
    let bloque = html.slice(inicio, fin).trimEnd();
    // Fuera de la app no hay expedientes ni notas: guardar lleva a la app.
    bloque = bloque.replace(/<div class="card-footer lab-acciones"[\s\S]*?<\/div>/, `<div class="card-footer lab-acciones" id="lab-acciones" style="display:none;">
                            <button class="btn btn-secondary btn-sm" onclick="copiarResumenLaboral()">📋 Copiar</button>
                            <button class="btn btn-secondary btn-sm" onclick="imprimirCalculoLaboral()">🖨️ Imprimir</button>
                            <button class="btn btn-secondary btn-sm" onclick="recomendarApp('calculadora_sitio', 'calculadora')">💬 Compartir calculadora</button>
                            <a class="btn btn-success btn-sm" href="${APP}?tour=1#laboral">📁 Guardar en un expediente (gratis)</a>
                            <a class="btn btn-secondary btn-sm" href="${esc(WHATSAPP_REVISION_LABORAL)}" target="_blank" rel="noopener" title="Abre WhatsApp con Empírica Legal Lab, despacho en Cancún" data-medir-origen="calculadora_laboral">⚖️ Que un abogado revise mi caso</a>
                        </div>`);
    return bloque;
}

// ==================== PIEZAS COMUNES ====================

const esc = (t) => String(t).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const titulo = (t) => t.toLowerCase().replace(/(^|\s|\()([a-záéíóúñ])/g, (m, a, b) => a + b.toUpperCase())
    .replace(/\b(Y|De|Del|En|La|Las|Los|Con|Por)\b/g, w => w.toLowerCase());

function cabeza({ ruta, tituloPagina, descripcion, jsonld = [], extraHead = '' }) {
    const url = SITIO + ruta;
    return `<!DOCTYPE html>
<html lang="es-MX">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>${esc(tituloPagina)}</title>
    <meta name="description" content="${esc(descripcion)}">
    <meta name="robots" content="index, follow, max-snippet:-1, max-image-preview:large">
    <meta name="author" content="Empírica Legal Lab">
    <meta name="theme-color" content="#2563a8">
    <meta name="geo.region" content="MX-ROO">
    <meta name="geo.placename" content="Quintana Roo">
    <link rel="canonical" href="${url}">
    <link rel="alternate" hreflang="es-MX" href="${url}">
    <meta name="google-site-verification" content="8SEvBo272NhP7QJE2_69Bz9hjjKkiZDN6hBu1u4pRl4">

    <meta property="og:type" content="website">
    <meta property="og:url" content="${url}">
    <meta property="og:title" content="${esc(tituloPagina)}">
    <meta property="og:description" content="${esc(descripcion)}">
    <meta property="og:locale" content="es_MX">
    <meta property="og:site_name" content="TSJ Filing Online">
    <meta property="og:image" content="${SITIO}/og-image.png">
    <meta property="og:image:width" content="1200">
    <meta property="og:image:height" content="630">
    <meta property="og:image:alt" content="TSJ Filing Online: expedientes, estrados y agenda para abogados de Quintana Roo">
    <meta name="twitter:card" content="summary_large_image">
    <meta name="twitter:title" content="${esc(tituloPagina)}">
    <meta name="twitter:description" content="${esc(descripcion)}">
    <meta name="twitter:image" content="${SITIO}/og-image.png">

    <link rel="icon" href="/docs/icons/icono.svg" type="image/svg+xml">
    <link rel="icon" href="/docs/icons/favicon-32.png" sizes="32x32" type="image/png">
    <link rel="apple-touch-icon" href="/docs/icons/apple-touch-icon.png">
    <link rel="stylesheet" href="/docs/css/styles.css">
    <link rel="stylesheet" href="/assets/sitio.css">
${jsonld.map(j => `    <script type="application/ld+json">\n${JSON.stringify(j, null, 2).replace(/^/gm, '    ')}\n    </script>`).join('\n')}
${extraHead}</head>
<body class="sitio">
    <a class="sitio-saltar" href="#contenido">Saltar al contenido</a>
    <header class="sitio-header">
        <div class="sitio-ancho sitio-header-fila">
            <a class="sitio-logo" href="/">⚖️ <span>TSJ Filing Online</span></a>
            <nav class="sitio-nav" aria-label="Secciones">
                <a href="/#funciones">Funciones</a>
                <a href="/estrados-tsj-quintana-roo/">Estrados TSJ</a>
                <a href="/expedientes-pjf-quintana-roo/">PJF</a>
                <a href="/estrados-laborales-quintana-roo/">TCA y Juntas</a>
                <a href="/calculadora-finiquito-liquidacion/">Calculadora laboral</a>
                <a href="/estudio-viabilidad-marca-impi/">Marcas IMPI</a>
                <a href="/#preguntas">Preguntas</a>
            </nav>
            <a class="btn btn-primary sitio-cta-header" href="${APP}?tour=1">Probar gratis</a>
        </div>
    </header>
    <main id="contenido">
`;
}

function pie() {
    return `    </main>

    <section class="sitio-cta-final">
        <div class="sitio-ancho">
            <h2>Deja de perseguir acuerdos. Empieza hoy.</h2>
            <p>Abre la app, agrega tu primer expediente con ayuda de la IA y ten tu agenda de audiencias al día. Sin registro y gratis para empezar.</p>
            <div class="sitio-cta-botones">
                <a class="btn btn-primary btn-lg" href="${APP}?tour=1">Probar gratis ahora →</a>
                <a class="btn btn-lg sitio-recomendar" href="${WHATSAPP_RECOMENDAR}" target="_blank" rel="noopener"
                   onclick="if (window.recomendarApp) { event.preventDefault(); recomendarApp('sitio'); }">🤝 Recomendar a un colega</a>
            </div>
        </div>
    </section>

    <footer class="sitio-footer">
        <div class="sitio-ancho sitio-footer-grid">
            <div>
                <strong>⚖️ TSJ Filing Online</strong>
                <p>Herramienta para abogados y despachos de Quintana Roo: expedientes del TSJ y del PJF, listas de sesión de los Tribunales Colegiados, estrados del TCA y las Juntas, agenda, IA, calculadora laboral y estudio de viabilidad de marca.</p>
                <p>Desarrollado por <a href="${DESPACHO}" rel="noopener">Empírica Legal Lab</a>.</p>
            </div>
            <div>
                <strong>Herramientas</strong>
                <ul>
                    <li><a href="${APP}">Abrir la app</a></li>
                    <li><a href="/estrados-tsj-quintana-roo/">Estrados del TSJ de Quintana Roo</a></li>
                    <li><a href="/expedientes-pjf-quintana-roo/">Expedientes federales en Quintana Roo</a></li>
                    <li><a href="${RUTA_SESIONES}">Listas de sesión de Tribunales Colegiados</a></li>
                    <li><a href="/estrados-laborales-quintana-roo/">Estrados del TCA y las Juntas de Quintana Roo</a></li>
                    <li><a href="/calculadora-finiquito-liquidacion/">Calculadora de finiquito y liquidación</a></li>
                    <li><a href="/estudio-viabilidad-marca-impi/">Estudio de viabilidad de marca (IMPI)</a></li>
                    <li><a href="${RUTA_PLAZOS_MARCA}">Declaración de uso y renovación de marca</a></li>
                    <li><a href="/#planes">Planes y precios</a></li>
                    <li><a href="/terminos-y-condiciones/">Términos y condiciones</a></li>
                    <li><a href="${PRIVACIDAD.RUTA}">Aviso de privacidad</a></li>
                </ul>
            </div>
            <div>
                <strong>Contacto</strong>
                <p><a href="mailto:jorge_clemente@empirica.mx">jorge_clemente@empirica.mx</a></p>
                <p class="sitio-legal">Herramienta independiente: no está afiliada al Tribunal Superior de Justicia de Quintana Roo, al Poder Judicial de la Federación, a la Secretaría del Trabajo de Quintana Roo ni al IMPI. Las consultas se hacen en sus portales oficiales.</p>
                <p class="sitio-legal">Usamos estadísticas de uso anónimas para mejorar el sitio; nunca datos de tus expedientes. <a href="${PRIVACIDAD.RUTA}">Aviso de privacidad</a>.</p>
            </div>
        </div>
    </footer>
    <script src="/docs/js/recomendar.js"></script>
    <script src="/docs/js/analitica.js"></script>
</body>
</html>
`;
}

const organizacion = {
    '@type': 'Organization',
    '@id': SITIO + '/#organizacion',
    name: 'Empírica Legal Lab',
    url: DESPACHO,
    email: 'jorge_clemente@empirica.mx'
};

const quintanaRoo = { '@type': 'State', name: 'Quintana Roo', containedInPlace: { '@type': 'Country', name: 'México' } };

function migas(...pasos) {
    return {
        '@context': 'https://schema.org',
        '@type': 'BreadcrumbList',
        itemListElement: [{ nombre: 'Inicio', ruta: '/' }, ...pasos].map((p, i) => ({
            '@type': 'ListItem', position: i + 1, name: p.nombre, item: SITIO + p.ruta
        }))
    };
}

function faq(preguntas) {
    return {
        '@context': 'https://schema.org',
        '@type': 'FAQPage',
        mainEntity: preguntas.map(([q, a]) => ({
            '@type': 'Question', name: q, acceptedAnswer: { '@type': 'Answer', text: a }
        }))
    };
}

function faqHTML(preguntas) {
    return preguntas.map(([q, a]) => `
                <details class="sitio-faq">
                    <summary>${esc(q)}</summary>
                    <p>${esc(a)}</p>
                </details>`).join('');
}

// ==================== PÁGINA DE INICIO ====================

function textoPlanes(planes) {
    const t = planes.map(p => `${p.nombre} por ${pesos(p.precio)}`);
    return t.slice(0, -1).join(', ') + ' o ' + t[t.length - 1];
}

const PREGUNTAS_INICIO = (lim, planes) => [
    ['¿Cuánto cuesta TSJ Filing Online?',
        `Es gratis para empezar: hasta 10 expedientes con todas las funciones básicas, ${lim.busqueda.limite} búsquedas al mes en el IMPI y ${lim.viabilidad.limite} estudios de viabilidad de marca. Premium quita esos límites y sincroniza entre computadora y celular: ${textoPlanes(planes)}.`],
    ['¿Cómo contrato Premium?',
        'Eliges tu plan en la app o en esta página y se abre WhatsApp con el mensaje listo. Te enviamos los datos para el pago, nos mandas el comprobante por el mismo chat y te damos tu código de activación, que ingresas en Configuración.'],
    ['¿Necesito crear una cuenta?',
        'No. Abres la app en el navegador y empiezas a trabajar. Tus expedientes, notas y agenda se guardan en tu propio dispositivo.'],
    ['¿Qué juzgados de Quintana Roo incluye?',
        'Los 52 juzgados y salas del Tribunal Superior de Justicia de Quintana Roo en Cancún, Playa del Carmen, Chetumal, Cozumel, Tulum, Felipe Carrillo Puerto, Isla Mujeres y Bacalar, además de los juzgados de distrito y tribunales colegiados federales del Vigésimo Séptimo Circuito.'],
    ['¿Cómo me ayuda la inteligencia artificial?',
        'Pegas el texto de un acuerdo o le tomas una foto y la IA identifica el número de expediente, el juzgado, las fechas de audiencia y los plazos. Con un clic se crean el expediente, los eventos en tu calendario y las notas. Usa Gemini de Google con una clave gratuita que configuras una sola vez.'],
    ['¿Cómo la instalo en mi celular?',
        'En iPhone: ábrela en Safari, toca Compartir y elige "Agregar a pantalla de inicio". En Android: ábrela en Chrome y toca "Instalar app" (o el menú ⋮ → Instalar app). Queda un ícono que la abre con un toque, a pantalla completa.'],
    ['¿Funciona sin internet?',
        'Sí. Después de abrirla una vez, abre aunque no haya señal, con tus expedientes, agenda y notas. Lo que cambies se sincroniza al volver la conexión.'],
    ['¿Mis datos están seguros?',
        'Tus datos viven en tu navegador, no en un servidor nuestro. Puedes exportar respaldos cuando quieras y, si activas la sincronización, viajan cifrados.'],
    ['¿Sirve para asuntos federales?',
        'Sí. Consultas expedientes del Poder Judicial de la Federación de todo el país, con acceso directo a los órganos de Quintana Roo, y los llevas en la misma agenda que los del TSJ.'],
    ['¿Me dice si mi asunto está listado para sesión en un Tribunal Colegiado?',
        `Sí. La app revisa las listas de sesión que publica el Poder Judicial de la Federación y te dice si tu amparo directo, amparo en revisión o queja está listado, con la fecha, el tipo de sesión, el magistrado ponente y el secretario. Con Premium lo revisa sola cada vez que la abres; el plan gratuito incluye ${lim.sesiones.limite} consultas de prueba.`],
    ['¿Puedo revisar los estrados del Tribunal de Conciliación y Arbitraje y de las Juntas?',
        'Sí. La app arma un marcador para tu navegador que, en la página oficial de estrados de la Secretaría del Trabajo, revisa el periodo que elijas en tramos de 15 días (el máximo que permite el sitio) y deja solo lo publicado de tus expedientes. Funciona en computadora, iPhone y Android.'],
    ['¿Qué es el estudio de viabilidad de marca?',
        `Escribes la marca y sus clases de Niza y la app busca a la vez en Marcanet 2.0 del IMPI, por nombre y por fonética, y en las gacetas de SIGA. Junta los antecedentes, los compara por escritura y por sonido y entrega un dictamen de riesgo con recomendaciones, que se descarga en PDF. Si la marca lleva diseño, busca también los logotipos parecidos. El plan gratuito incluye ${lim.viabilidad.limite}.`]
];

function paginaInicio(cat, pjf, lim, planes) {
    const totalJuzgados = cat.reduce((s, c) => s + c.juzgados.length, 0);
    const totalPJF = pjf.reduce((s, g) => s + g.organos.length, 0);
    const preguntas = PREGUNTAS_INICIO(lim, planes);
    const mensual = (p) => Math.round(p.precio / p.meses);
    const ahorro = (p) => Math.round((1 - mensual(p) / mensual(planes[0])) * 100);
    const funciones = [
        ['🏢', 'Estrados del TSJ en un clic', `Los ${totalJuzgados} juzgados y salas del TSJ de Quintana Roo. Busca por número o por nombre y revisa varios expedientes a la vez.`, '/estrados-tsj-quintana-roo/'],
        ['🤖', 'La IA lee los acuerdos por ti', 'Pega o fotografía un acuerdo: detecta expediente, juzgado, audiencias y plazos, y los guarda en tu agenda.'],
        ['🏛️', 'Expedientes federales (PJF)', `Consulta en el portal del PJF, con los ${totalPJF} órganos federales de Quintana Roo a la mano.`, '/expedientes-pjf-quintana-roo/'],
        ['📋', 'Sesiones de Tribunales Colegiados', 'Consulta gratis la lista de sesión completa de los colegiados de Cancún, y la app te dice si tu amparo directo, revisión o queja está listado: fecha, ponente y secretario.', RUTA_SESIONES],
        ['👷', 'Estrados del TCA y las Juntas', 'Revisa los estrados del Tribunal de Conciliación y Arbitraje y de las Juntas de Quintana Roo por periodos de 15 días, solo con lo de tus expedientes.', '/estrados-laborales-quintana-roo/'],
        ['📅', 'Agenda de audiencias y pendientes', 'Calendario con los días inhábiles del TSJ, pendientes con fecha límite y vista rápida de tu día.'],
        ['🧮', 'Calculadora de finiquito y liquidación', 'Finiquito, liquidación, 20 días, prima de antigüedad, salarios vencidos e ISR, con su artículo de la LFT.', '/calculadora-finiquito-liquidacion/'],
        ['🎤', 'Asistente de voz', '"Agenda audiencia del 120/2026 el martes a las 10." Díctale y listo.'],
        ['🧭', 'Estudio de viabilidad de marca', 'Marcanet 2.0 y SIGA del IMPI en una sola búsqueda, también por logotipo: antecedentes parecidos por clase de Niza y un dictamen de riesgo en PDF.', '/estudio-viabilidad-marca-impi/'],
        ['🔰', 'Marcas, logotipos y cartera', 'Busca marcas por similitud, fonética, expediente, titular o logotipo; lleva la cartera de tus clientes con sus plazos de declaración de uso y renovación, y vigila las gacetas.'],
        ['📅', 'Plazos de una marca', 'Calcula cuándo declarar el uso de una marca a los tres años y cuándo renovarla, con su periodo de gracia, según la LFPPI.', RUTA_PLAZOS_MARCA],
        ['📊', 'Estadísticas del despacho', 'Asuntos activos y cerrados, tiempos, resultados, clientes y responsables, con gráficas por periodo.'],
        ['📴', 'Funciona sin internet', 'Abre en el juzgado aunque no haya señal. Tus datos son tuyos y viven en tu dispositivo.']
    ];
    const ciudades = ['Cancún', 'Playa del Carmen', 'Chetumal', 'Cozumel', 'Tulum', 'Felipe Carrillo Puerto', 'Isla Mujeres', 'Bacalar'];
    const jsonld = [
        {
            '@context': 'https://schema.org',
            '@type': 'SoftwareApplication',
            '@id': SITIO + '/#app',
            name: 'TSJ Filing Online',
            url: SITIO + '/',
            applicationCategory: 'BusinessApplication',
            applicationSubCategory: 'Gestión de expedientes jurídicos',
            operatingSystem: 'Web, Android, iOS, Windows, macOS',
            inLanguage: 'es-MX',
            description: 'Gestión de expedientes del TSJ de Quintana Roo y del PJF: estrados, listas de sesión de los Tribunales Colegiados, agenda de audiencias, análisis de acuerdos con IA, calculadora laboral, búsqueda de marcas del IMPI (también por logotipo) y cartera de marcas.',
            image: SITIO + '/og-image.png',
            offers: [
                { '@type': 'Offer', name: 'Plan gratuito', price: '0', priceCurrency: 'MXN',
                    description: `Hasta 10 expedientes, ${lim.busqueda.limite} búsquedas al mes en el IMPI, ${lim.viabilidad.limite} estudios de viabilidad de marca, ${limiteMarcas()} marcas en la cartera y ${lim.sesiones.limite} consultas de sesiones de Tribunales Colegiados` },
                ...planes.map(p => ({ '@type': 'Offer', name: `Premium ${p.nombre}`, price: String(p.precio), priceCurrency: 'MXN',
                    description: `Premium por ${p.nombre}: expedientes, búsquedas en el IMPI, estudios de viabilidad y cartera de marcas sin límite, aviso automático de sesiones de Tribunales Colegiados y sincronización entre dispositivos` }))
            ],
            areaServed: quintanaRoo,
            audience: { '@type': 'Audience', audienceType: 'Abogados y despachos jurídicos' },
            publisher: organizacion,
            featureList: funciones.map(f => f[1])
        },
        { '@context': 'https://schema.org', ...organizacion },
        faq(preguntas)
    ];

    return cabeza({
        ruta: '/',
        tituloPagina: 'TSJ Filing Online | Expedientes y estrados del TSJ Quintana Roo',
        descripcion: 'Expedientes del TSJ de Quintana Roo y del PJF, listas de sesión de Tribunales Colegiados, estrados del TCA, agenda de audiencias, IA que lee acuerdos y marcas del IMPI. Gratis.',
        jsonld
    }) + `
        <section class="sitio-hero">
            <div class="sitio-ancho sitio-hero-grid">
                <div>
                    <p class="sitio-etiqueta">Para abogados y despachos de Quintana Roo</p>
                    <h1>Tus expedientes del TSJ de Quintana Roo y del PJF, al día y en un solo lugar</h1>
                    <p class="sitio-lead">Consulta los estrados del TSJ, del PJF y del Tribunal de Conciliación y Arbitraje, lleva tu agenda de audiencias y plazos, y deja que la inteligencia artificial lea los acuerdos por ti. Desde la computadora o el celular.</p>
                    <div class="sitio-hero-botones">
                        <a class="btn btn-primary btn-lg" href="${APP}?tour=1">Probar gratis ahora →</a>
                        <a class="btn btn-secondary btn-lg" href="/calculadora-finiquito-liquidacion/">🧮 Calcular un finiquito</a>
                    </div>
                    <ul class="sitio-garantias">
                        <li>✓ Sin registro</li>
                        <li>✓ Gratis hasta 10 expedientes</li>
                        <li>✓ Tus datos se quedan en tu dispositivo</li>
                    </ul>
                </div>
                <div class="sitio-hero-demo" aria-hidden="true">
                    <div class="demo-tarjeta">
                        <div class="demo-cabecera"><span class="demo-badge">⚖️ TSJ</span><span class="demo-cat">CANCÚN - Familiar</span></div>
                        <strong>1234/2026</strong>
                        <span>JUZGADO PRIMERO FAMILIAR ORAL CANCUN</span>
                        <div class="demo-botones"><span class="demo-btn">🌐 Estrados</span><span class="demo-chip">✅ 2</span></div>
                    </div>
                    <div class="demo-tarjeta demo-ia">
                        <span class="demo-titulo">🤖 La IA encontró en el acuerdo:</span>
                        <span>📅 Audiencia de juicio · martes 14 de octubre, 10:00</span>
                        <span>⏳ Término de 9 días para ofrecer pruebas</span>
                        <span class="demo-btn demo-ok">💾 Guardar todo</span>
                    </div>
                </div>
            </div>
        </section>

        <section class="sitio-ciudades" aria-label="Cobertura">
            <div class="sitio-ancho">
                <span>Juzgados de</span>
                ${ciudades.map(c => `<strong>${c}</strong>`).join('<span aria-hidden="true">·</span>')}
            </div>
        </section>

        <section class="sitio-seccion" id="funciones">
            <div class="sitio-ancho">
                <h2>Todo lo que necesitas para litigar en Quintana Roo</h2>
                <p class="sitio-sub">Hecho para el día a día de los juzgados locales y federales del estado.</p>
                <div class="sitio-funciones">
${funciones.map(([ico, t, d, enlace]) => `                    <article class="sitio-funcion">
                        <span class="sitio-funcion-icono">${ico}</span>
                        <h3>${esc(t)}</h3>
                        <p>${esc(d)}</p>
                        ${enlace ? `<a href="${enlace}">Ver más →</a>` : ''}
                    </article>`).join('\n')}
                </div>
            </div>
        </section>

        <section class="sitio-seccion sitio-alterna">
            <div class="sitio-ancho">
                <h2>Empieza en 3 pasos</h2>
                <ol class="sitio-pasos">
                    <li><strong>Abre la app y ponla en tu pantalla de inicio.</strong> Sin cuentas ni contraseñas: queda como un ícono más en tu celular.</li>
                    <li><strong>Pega o fotografía un acuerdo.</strong> La IA crea el expediente con su juzgado, audiencias y plazos. Un recorrido guiado te enseña cómo.</li>
                    <li><strong>Trabaja con tu agenda al día.</strong> Revisa estrados, marca pendientes y recibe tu día resumido al abrir la app.</li>
                </ol>
                <a class="btn btn-primary btn-lg" href="${APP}?tour=1">Empezar el recorrido guiado →</a>
            </div>
        </section>

        <section class="sitio-seccion" id="planes">
            <div class="sitio-ancho">
                <h2>Planes y precios</h2>
                <p class="sitio-sub">Empieza gratis. Si necesitas más, Premium quita los límites y sincroniza tus datos entre computadora y celular. Eliges tu plan, te enviamos por WhatsApp los datos para el pago y, con tu comprobante, tu código de activación.</p>
                <div class="sitio-funciones">
                    <article class="sitio-funcion">
                        <span class="sitio-funcion-icono">🆓</span>
                        <h3>Gratis</h3>
                        <p><strong>$0</strong>, sin registro.</p>
                        <ul class="sitio-lista">
                            <li>Hasta 10 expedientes</li>
                            <li>${lim.busqueda.limite} búsquedas al mes en el IMPI</li>
                            <li>${lim.viabilidad.limite} estudios de viabilidad de marca</li>
                            <li>${limiteMarcas()} marcas en la cartera de marcas</li>
                            <li>${lim.sesiones.limite} consultas de sesiones de Tribunales Colegiados</li>
                            <li>Estrados, agenda, IA y calculadora laboral</li>
                        </ul>
                        <a href="${APP}?tour=1">Empezar →</a>
                    </article>
${planes.map(p => `                    <article class="sitio-funcion">
                        <span class="sitio-funcion-icono">⭐</span>
                        <h3>Premium ${esc(p.nombre)}</h3>
                        <p><strong>${pesos(p.precio)}</strong> · ${pesos(mensual(p))} al mes${ahorro(p) > 0 ? ` · ahorras ${ahorro(p)}%` : ''}</p>
                        <ul class="sitio-lista">
                            <li>Expedientes ilimitados</li>
                            <li>Búsquedas en el IMPI y estudios de viabilidad sin límite</li>
                            <li>Cartera de marcas sin límite</li>
                            <li>Aviso automático de sesiones de Tribunales Colegiados</li>
                            <li>Sincronización entre dispositivos</li>
                        </ul>
                        <a href="${esc(p.whatsapp)}" target="_blank" rel="noopener" data-medir="premium_plan" data-medir-origen="sitio" data-medir-cantidad="${p.meses}">💬 Contratar por WhatsApp →</a>
                        <p class="sitio-legal">Al contratar aceptas los <a href="/terminos-y-condiciones/">Términos y condiciones</a>: sin devoluciones.</p>
                    </article>`).join('\n')}
                </div>
            </div>
        </section>

        <section class="sitio-seccion sitio-alterna" id="instalar">
            <div class="sitio-ancho">
                <h2>📲 Llévala en tu celular como una app</h2>
                <p class="sitio-sub">Sin tiendas de apps ni descargas pesadas: queda un ícono en tu pantalla de inicio que la abre con un toque, a pantalla completa y aunque no haya señal en el juzgado.</p>
                <div class="sitio-instalar">
                    <article>
                        <h3>iPhone y iPad</h3>
                        <ol>
                            <li>Abre <strong>tsjia.empirica.mx/docs</strong> en Safari.</li>
                            <li>Toca <strong>Compartir</strong> (el cuadro con la flecha hacia arriba).</li>
                            <li>Elige <strong>Agregar a pantalla de inicio</strong> y luego <strong>Agregar</strong>.</li>
                        </ol>
                    </article>
                    <article>
                        <h3>Android</h3>
                        <ol>
                            <li>Abre <strong>tsjia.empirica.mx/docs</strong> en Chrome.</li>
                            <li>Toca <strong>Instalar</strong> cuando la app te lo ofrezca, o el menú <strong>⋮</strong>.</li>
                            <li>Elige <strong>Instalar app</strong> y confirma.</li>
                        </ol>
                    </article>
                    <article class="sitio-instalar-icono">
                        <img src="/docs/icons/icono-192.png" alt="Ícono de TSJ Filing en la pantalla de inicio" width="96" height="96" loading="lazy">
                        <strong>TSJ Filing</strong>
                        <a class="btn btn-primary" href="${APP}?tour=1">Abrir e instalar →</a>
                    </article>
                </div>
            </div>
        </section>

        <section class="sitio-seccion" id="preguntas">
            <div class="sitio-ancho sitio-angosto">
                <h2>Preguntas frecuentes</h2>
${faqHTML(preguntas)}
            </div>
        </section>
` + pie();
}

// ==================== ESTRADOS DEL TSJ ====================

const PREGUNTAS_ESTRADOS = [
    ['¿Qué son los estrados electrónicos del TSJ de Quintana Roo?',
        'Es el tablero en línea donde el Tribunal Superior de Justicia de Quintana Roo publica los acuerdos de cada juzgado y sala. Consultarlo a diario es la forma de enterarse de lo que se acordó en un expediente.'],
    ['¿Cómo consulto un expediente en los estrados?',
        'Necesitas el juzgado y el número de expediente (por ejemplo 1234/2026) o el nombre de una de las partes. En TSJ Filing Online eliges el juzgado de la lista, escribes el número y se abre la consulta en el portal oficial del TSJ.'],
    ['¿Puedo revisar varios expedientes a la vez?',
        'Sí. Guarda tus expedientes y usa la selección masiva: se abren los estrados de todos los que marques, uno tras otro, para revisarlos de corrido.'],
    ['¿Cómo consulto un expediente de un juzgado familiar?',
        'Escribe "familiar" en la lista y elige el juzgado: los hay en Cancún, Playa del Carmen, Cozumel, Tulum, Chetumal, Felipe Carrillo Puerto, Isla Mujeres y Bacalar. Después escribe el número con su año, o el nombre de una de las partes, y se abre la consulta en el portal oficial del TSJ.'],
    ['¿Incluye las salas de segunda instancia?',
        'Sí, las salas civiles, mercantiles, familiares y penales del Tribunal, con su buscador de segunda instancia.'],
    ['¿Y las causas penales?',
        'Los juzgados penales del TSJ no publican sus acuerdos en los estrados electrónicos. De una causa penal se pueden consultar sus tocas en las salas penales, que se buscan por el número de la causa, y la agenda de audiencias del juzgado. TSJ Filing Online abre las dos cosas desde el expediente.']
];

function paginaEstrados(cat) {
    const total = cat.reduce((s, c) => s + c.juzgados.length, 0);
    return cabeza({
        ruta: '/estrados-tsj-quintana-roo/',
        tituloPagina: 'Estrados electrónicos del TSJ de Quintana Roo: consulta por juzgado',
        descripcion: `Consulta los estrados del TSJ de Quintana Roo en sus ${total} juzgados y salas: Cancún, Playa del Carmen, Chetumal, Cozumel y más. Por número o nombre, varios a la vez.`,
        jsonld: [
            migas({ nombre: 'Estrados del TSJ de Quintana Roo', ruta: '/estrados-tsj-quintana-roo/' }),
            faq(PREGUNTAS_ESTRADOS)
        ]
    }) + `
        <section class="sitio-hero sitio-hero-chico">
            <div class="sitio-ancho">
                <nav class="sitio-migas" aria-label="Ruta"><a href="/">Inicio</a> › Estrados del TSJ</nav>
                <h1>Estrados electrónicos del TSJ de Quintana Roo</h1>
                <p class="sitio-lead">Consulta los acuerdos de los ${total} juzgados y salas del Tribunal Superior de Justicia de Quintana Roo por número de expediente o por nombre. Guarda tus expedientes y revísalos todos de corrido cada mañana.</p>
                <div class="sitio-hero-botones">
                    <a class="btn btn-primary btn-lg" href="${APP}?tour=1#tribunales">Consultar estrados ahora →</a>
                </div>
            </div>
        </section>

        <section class="sitio-seccion">
            <div class="sitio-ancho">
                <h2>Cómo consultar un expediente en 3 pasos</h2>
                <ol class="sitio-pasos">
                    <li><strong>Elige el juzgado o la sala.</strong> Escribe parte del nombre (por ejemplo "familiar Cancún") para encontrarlo rápido.</li>
                    <li><strong>Escribe el número o el nombre.</strong> El número va con su año, como 1234/2026.</li>
                    <li><strong>Revisa el acuerdo.</strong> Se abre la consulta en el portal oficial del TSJ. Con "Buscar y Guardar" el expediente queda en tu lista para la próxima vez.</li>
                </ol>
                <p>¿Encontraste un acuerdo y necesitas un abogado? Conoce a los <a href="${DESPACHO}landing-abogados-cancun.html" rel="noopener">abogados de Empírica Legal Lab en Cancún</a>. Si es de divorcio, custodia, convivencias o pensión, sus <a href="${DESPACHO}landing-abogado-familiar-cancun.html" rel="noopener" data-medir-origen="estrados_familiar">abogados familiares</a> explican los plazos y qué hacer si te llegó una demanda.</p>
            </div>
        </section>

        <section class="sitio-seccion sitio-alterna">
            <div class="sitio-ancho">
                <h2>Juzgados y salas incluidos</h2>
                <p class="sitio-sub">Todos disponibles en la app para consultar estrados, guardar expedientes y llevar su agenda.</p>
                <div class="sitio-directorio">
${cat.map(c => `                    <section>
                        <h3>${c.icono} ${esc(titulo(c.nombre))}</h3>
                        <ul>
${c.juzgados.map(j => `                            <li>${esc(titulo(j))}</li>`).join('\n')}
                        </ul>
                    </section>`).join('\n')}
                </div>
            </div>
        </section>

        <section class="sitio-seccion">
            <div class="sitio-ancho sitio-angosto">
                <h2>Preguntas frecuentes</h2>
${faqHTML(PREGUNTAS_ESTRADOS)}
            </div>
        </section>
` + pie();
}

// ==================== PJF EN QUINTANA ROO ====================

const PREGUNTAS_PJF = [
    ['¿A qué circuito pertenece Quintana Roo?',
        'Al Vigésimo Séptimo Circuito del Poder Judicial de la Federación, con sede en Cancún y Chetumal.'],
    ['¿Cómo consulto un expediente federal?',
        'Eliges el circuito, el órgano jurisdiccional y el tipo de asunto (amparo indirecto, juicio de amparo directo, etc.) y escribes el número de expediente. La consulta se abre en el portal oficial del PJF.'],
    ['¿Puedo llevar los asuntos federales junto con los del TSJ?',
        'Sí. En TSJ Filing Online los expedientes federales y los del TSJ comparten agenda, pendientes y notas, y puedes filtrarlos por tribunal.'],
    ['¿Puedo saber si mi asunto está listado para sesión en un Tribunal Colegiado?',
        'Sí. La app revisa las listas de sesión que publica el PJF y te dice si tu amparo directo, amparo en revisión o queja está listado, con la fecha de la sesión, el magistrado ponente y el secretario.']
];

function paginaPJF(grupos) {
    const total = grupos.reduce((s, g) => s + g.organos.length, 0);
    return cabeza({
        ruta: '/expedientes-pjf-quintana-roo/',
        tituloPagina: 'Consulta de expedientes federales (PJF) en Quintana Roo | 27º Circuito',
        descripcion: `Consulta expedientes federales (PJF) en Quintana Roo: juzgados de distrito, tribunales colegiados y laborales del Vigésimo Séptimo Circuito en Cancún y Chetumal.`,
        jsonld: [
            migas({ nombre: 'Expedientes federales en Quintana Roo', ruta: '/expedientes-pjf-quintana-roo/' }),
            faq(PREGUNTAS_PJF)
        ]
    }) + `
        <section class="sitio-hero sitio-hero-chico">
            <div class="sitio-ancho">
                <nav class="sitio-migas" aria-label="Ruta"><a href="/">Inicio</a> › Expedientes federales</nav>
                <h1>Expedientes federales (PJF) en Quintana Roo</h1>
                <p class="sitio-lead">Consulta tus amparos y juicios federales del Vigésimo Séptimo Circuito y llévalos en la misma agenda que tus asuntos del TSJ.</p>
                <div class="sitio-hero-botones">
                    <a class="btn btn-primary btn-lg" href="${APP}?tour=1#pjf">Consultar un expediente federal →</a>
                </div>
            </div>
        </section>

        <section class="sitio-seccion">
            <div class="sitio-ancho">
                <h2>Órganos federales en Quintana Roo</h2>
                <p class="sitio-sub">También puedes consultar cualquier órgano del país: la app trae el catálogo completo del PJF.</p>
                <div class="sitio-directorio">
${grupos.map(g => `                    <section>
                        <h3>${g.icono} ${esc(g.nombre)}</h3>
                        <ul>
${g.organos.map(o => `                            <li>${esc(o)}</li>`).join('\n')}
                        </ul>
                    </section>`).join('\n')}
                </div>
            </div>
        </section>

        <section class="sitio-seccion sitio-alterna">
            <div class="sitio-ancho">
                <h2>📋 ¿Tu asunto ya está listado para sesión?</h2>
                <p class="sitio-sub">Si llevas amparos directos, amparos en revisión o quejas en un Tribunal Colegiado, la app revisa las listas de sesión del PJF y te dice cuáles están listados, con la fecha, el ponente y el secretario.</p>
                <a class="btn btn-primary" href="${RUTA_SESIONES}">Ver cómo funciona →</a>
            </div>
        </section>

        <section class="sitio-seccion">
            <div class="sitio-ancho sitio-angosto">
                <h2>Preguntas frecuentes</h2>
${faqHTML(PREGUNTAS_PJF)}
            </div>
        </section>
` + pie();
}

// ==================== SESIONES DE TRIBUNALES COLEGIADOS ====================

const PREGUNTAS_SESIONES = (lim, planes) => [
    ['¿Qué es la lista de sesión de un Tribunal Colegiado?',
        'Es la relación de asuntos que el tribunal verá en una sesión, ordinaria o extraordinaria. El Poder Judicial de la Federación la publica en su portal con el número de expediente, la autoridad, el magistrado ponente y el secretario proyectista de cada asunto.'],
    ['¿Puedo ver la lista de sesión completa de un tribunal colegiado?',
        'Sí. En la app, en Tribunales → PJF → «Listas de sesión», eliges el tribunal y el periodo y ves todo lo que tiene listado, día por día: tipo de asunto y número, ponente, secretario, autoridad y, después de la sesión, el resultado. Buscas dentro por número, ponente o autoridad y guardas cualquier asunto con un toque. Las de los tres colegiados de Cancún son gratis y sin límite; las de otros circuitos, con Premium.'],
    ['¿Cómo sé si mi amparo directo ya está listado para sesión?',
        'Registra el asunto en TSJ Filing Online con su tribunal colegiado, su tipo de asunto y su número. La app revisa las listas de sesión publicadas de ese tribunal y te dice si está listado, en qué fecha, en qué tipo de sesión y con qué ponente y secretario.'],
    ['¿Qué asuntos revisa?',
        'Los que se llevan en un Tribunal Colegiado de Circuito: amparo directo, amparo en revisión, queja, revisión fiscal, conflictos competenciales, inconformidades y los demás. Cada asunto se busca con su tipo, porque en una misma lista puede haber una queja y un amparo en revisión con el mismo número.'],
    ['¿De qué tribunales?',
        'De los Tribunales Colegiados del Vigésimo Séptimo Circuito, en Quintana Roo, y de cualquier otro Tribunal Colegiado de Circuito del país: la app trae el catálogo completo del PJF.'],
    ['¿Con cuánta anticipación aparece un asunto?',
        'La app ve las listas que el tribunal ya publicó. Las de las sesiones ordinarias suelen publicarse con varios días de anticipación; las de las extraordinarias pueden publicarse el mismo día. Puedes revisar de una a cuatro semanas.'],
    ['¿También me dice qué asuntos no están listados?',
        'Sí. Además de los que aparecen en una lista, la app enumera los asuntos que revisó y no encontró, para que sepas exactamente qué se buscó.'],
    ['¿Tiene costo?',
        `Consultar la lista completa de los tres colegiados de Cancún es gratis y sin límite. La revisión automática de tus asuntos es de Premium, con ${lim.sesiones.limite} consultas de prueba en el plan gratuito, igual que consultar las listas de colegiados de otros circuitos: ${textoPlanes(planes)}.`],
    ['¿De dónde salen los datos?',
        'De las listas de sesión que publica el propio Poder Judicial de la Federación en su portal de servicios en línea. TSJ Filing Online es una herramienta independiente: conviene confirmar la fecha en la lista oficial antes de la sesión.']
];

function paginaSesiones(pjf, lim, planes) {
    const preguntas = PREGUNTAS_SESIONES(lim, planes);
    // Los de Apelación no ven amparo directo y la app no los revisa.
    const colegiados = (pjf.find(g => /Colegiados/.test(g.nombre)) || { organos: [] }).organos.filter(o => !/Apelaci/.test(o));
    return cabeza({
        ruta: RUTA_SESIONES,
        tituloPagina: 'Lista de sesión de Tribunales Colegiados en Quintana Roo | PJF',
        descripcion: 'Consulta gratis las listas de sesión de los Tribunales Colegiados de Cancún y revisa si tu amparo directo, revisión o queja está listado: fecha y ponente.',
        jsonld: [
            {
                '@context': 'https://schema.org',
                '@type': 'WebApplication',
                name: 'Aviso de sesiones de Tribunales Colegiados',
                url: SITIO + RUTA_SESIONES,
                applicationCategory: 'BusinessApplication',
                operatingSystem: 'Web',
                inLanguage: 'es-MX',
                offers: [
                    { '@type': 'Offer', name: 'Plan gratuito', price: '0', priceCurrency: 'MXN', description: `Listas de sesión completas de los tres colegiados de Cancún, sin límite, y ${lim.sesiones.limite} consultas de prueba de la revisión automática` },
                    ...planes.map(p => ({ '@type': 'Offer', name: `Premium ${p.nombre}`, price: String(p.precio), priceCurrency: 'MXN', description: 'Revisión automática de las listas de sesión, sin límite' }))
                ],
                areaServed: quintanaRoo,
                publisher: organizacion,
                description: 'Revisa las listas de sesión de los Tribunales Colegiados de Circuito del Poder Judicial de la Federación y avisa si un amparo directo, amparo en revisión o queja registrado está listado, con fecha, ponente y secretario.'
            },
            migas({ nombre: 'Listas de sesión de Tribunales Colegiados', ruta: RUTA_SESIONES }),
            faq(preguntas)
        ]
    }) + `
        <section class="sitio-hero sitio-hero-chico">
            <div class="sitio-ancho">
                <nav class="sitio-migas" aria-label="Ruta"><a href="/">Inicio</a> › Listas de sesión de Tribunales Colegiados</nav>
                <h1>Listas de sesión de los Tribunales Colegiados en Quintana Roo</h1>
                <p class="sitio-lead">¿Tu amparo directo, tu revisión o tu queja ya están listados para sesión? Registra tus asuntos y la app revisa por ti las listas que publica el Poder Judicial de la Federación: fecha, tipo de sesión, magistrado ponente y secretario. Y la lista completa de los tres colegiados de Cancún la <a href="#listas-cancun">consultas gratis</a>.</p>
                <div class="sitio-hero-botones">
                    <a class="btn btn-primary btn-lg" href="${APP}?tour=1">Revisar mis asuntos →</a>
                </div>
            </div>
        </section>

        <section class="sitio-seccion" id="listas-cancun">
            <div class="sitio-ancho">
                <h2>📋 La lista completa de los colegiados de Cancún, gratis</h2>
                <p class="sitio-sub">En Tribunales → PJF → «Listas de sesión» ves todo lo que un tribunal colegiado tiene listado, aunque el asunto no sea tuyo o todavía no lo hayas registrado. Las de los tres Tribunales Colegiados del Vigésimo Séptimo Circuito, en Cancún, son gratis y sin límite; las de los colegiados de otros circuitos, con Premium.</p>
                <ul class="sitio-lista">
                    <li><strong>Día por día:</strong> cada asunto con su tipo y número, el magistrado ponente, el secretario y la autoridad; después de la sesión, el resultado.</li>
                    <li><strong>Busca dentro</strong> por número, tipo de asunto, ponente o autoridad. Los asuntos que ya llevas salen marcados.</li>
                    <li><strong>Guárdalo con un toque:</strong> queda en tus expedientes con su tribunal y su tipo de asunto, listo para que la app lo vigile.</li>
                    <li><strong>O pregúntaselo al asistente:</strong> «¿qué lista el primer colegiado del 27 esta semana?».</li>
                </ul>
                <div class="sitio-hero-botones">
                    <a class="btn btn-primary btn-lg" href="${APP}#listas-sesion">Ver las listas de Cancún →</a>
                </div>
            </div>
        </section>

        <section class="sitio-seccion">
            <div class="sitio-ancho">
                <h2>Cómo funciona</h2>
                <ol class="sitio-pasos">
                    <li><strong>Registra tu asunto.</strong> En la app eliges PJF, el circuito, el tribunal colegiado y el tipo de asunto, y escribes el número con su año.</li>
                    <li><strong>La app revisa las listas de sesión.</strong> Consulta las que el tribunal ya publicó, ordinarias y extraordinarias, para el periodo que elijas: de una a cuatro semanas.</li>
                    <li><strong>Ves el resultado en tu pantalla de inicio.</strong> Los asuntos listados, con su sesión, y los que se revisaron y no están en ninguna lista.</li>
                </ol>
            </div>
        </section>

        <section class="sitio-seccion sitio-alterna">
            <div class="sitio-ancho">
                <h2>Lo que te dice de cada asunto listado</h2>
                <ul class="sitio-lista">
                    <li><strong>La fecha de la sesión</strong> y si es ordinaria o extraordinaria.</li>
                    <li><strong>El magistrado ponente y el secretario proyectista.</strong></li>
                    <li><strong>El resultado</strong>, cuando el tribunal lo publica después de la sesión.</li>
                    <li><strong>Los que no están listados:</strong> la app enumera los asuntos que revisó y no encontró en ninguna lista.</li>
                </ul>
                <p>Sirve para amparos directos, amparos en revisión, quejas, revisiones fiscales y los demás asuntos de un Tribunal Colegiado de Circuito. Cada uno se busca con su tipo de asunto, porque en una misma lista puede haber dos con el mismo número.</p>
                <p>¿Necesitas quien lleve tu amparo? Conoce el servicio de <a href="${DESPACHO}landing-amparo-cancun.html" rel="noopener">abogado amparista en Cancún</a> de Empírica Legal Lab.</p>
            </div>
        </section>

        <section class="sitio-seccion">
            <div class="sitio-ancho">
                <h2>Tribunales Colegiados del Vigésimo Séptimo Circuito</h2>
                <p class="sitio-sub">Y cualquier otro Tribunal Colegiado de Circuito del país: la app trae el catálogo completo del PJF.</p>
                <div class="sitio-directorio">
                    <section>
                        <h3>🏛️ Quintana Roo</h3>
                        <ul>
${colegiados.map(o => `                            <li>${esc(o)}</li>`).join('\n')}
                        </ul>
                    </section>
                </div>
            </div>
        </section>

        <section class="sitio-seccion sitio-alterna">
            <div class="sitio-ancho">
                <h2>Gratis en Cancún, automático con Premium</h2>
                <ul class="sitio-lista">
                    <li><strong>Gratis y sin límite:</strong> las listas completas de los tres colegiados de Cancún.</li>
                    <li><strong>Plan gratuito:</strong> ${lim.sesiones.limite} consultas de prueba de la revisión de tus asuntos, cuando tú las pidas.</li>
                    <li><strong>Premium:</strong> la app revisa sola cada vez que la abres y cuando cambias tus expedientes, sin límite, y consultas las listas de los colegiados de cualquier circuito. <a href="/#planes">Ver planes Premium</a>.</li>
                    <li><strong>En el mismo lugar que lo demás:</strong> tus asuntos federales comparten agenda, pendientes y notas con los del TSJ. <a href="/expedientes-pjf-quintana-roo/">Expedientes federales en Quintana Roo</a>.</li>
                </ul>
            </div>
        </section>

        <section class="sitio-seccion">
            <div class="sitio-ancho sitio-angosto">
                <h2>Preguntas frecuentes</h2>
${faqHTML(preguntas)}
            </div>
        </section>
` + pie();
}

// ==================== CALCULADORA LABORAL ====================

const PREGUNTAS_LABORAL = [
    ['¿Qué incluye el finiquito?',
        'Lo que se debe siempre que termina la relación de trabajo, sin importar la causa: salarios pendientes, aguinaldo proporcional, vacaciones no disfrutadas y proporcionales, prima vacacional y otras prestaciones adeudadas. Se calcula con el salario base; el salario integrado solo entra en las indemnizaciones.'],
    ['¿Cuál es la diferencia entre finiquito y liquidación?',
        'El finiquito se paga en toda terminación. La liquidación se suma cuando hay despido injustificado u otra causa que da derecho a indemnización: tres meses de salario integrado, prima de antigüedad y, según el caso, 20 días por año y salarios vencidos.'],
    ['¿Cuándo se pagan los 20 días por año?',
        'Cuando el patrón se niega a reinstalar (artículos 49 y 50), cuando el trabajador rescinde por causa imputable al patrón (artículo 52) o en el reajuste por maquinaria nueva (artículo 439). En el despido injustificado del artículo 48 no son obligatorios, aunque suelen pactarse en convenio.'],
    ['¿Cómo se calcula la prima de antigüedad?',
        'Son 12 días de salario por cada año de servicio. El salario se topa al doble del salario mínimo de la zona —la general o la Zona Libre de la Frontera Norte— y nunca baja de un salario mínimo (artículos 485 y 486). En renuncia solo se paga con 15 años o más; en despido, siempre.'],
    ['¿Qué salario mínimo y qué UMA usa la calculadora?', respuestaParametros()],
    [`¿Cuántos días de vacaciones corresponden en ${ANIO_LABORAL}?`,
        '12 días el primer año, 14 el segundo, 16 el tercero, 18 el cuarto y 20 el quinto; a partir del sexto año, dos días más por cada cinco años de servicio (reforma de "vacaciones dignas").'],
    ['¿La indemnización paga ISR?',
        'Está exenta hasta 90 UMA por cada año de servicio; el excedente paga ISR a la tasa efectiva del último sueldo mensual (artículo 95 de la Ley del ISR). El aguinaldo está exento hasta 30 UMA y la prima vacacional hasta 15 UMA.']
];

function paginaCalculadora() {
    return cabeza({
        ruta: '/calculadora-finiquito-liquidacion/',
        tituloPagina: `Calculadora de finiquito y liquidación ${ANIO_LABORAL} (LFT) | Quintana Roo`,
        descripcion: `Calcula finiquito y liquidación ${ANIO_LABORAL} según la LFT: aguinaldo, vacaciones, prima de antigüedad, 3 meses, 20 días, salarios vencidos e ISR, con fórmulas y artículos.`,
        jsonld: [
            {
                '@context': 'https://schema.org',
                '@type': 'WebApplication',
                name: `Calculadora de finiquito y liquidación ${ANIO_LABORAL}`,
                url: SITIO + '/calculadora-finiquito-liquidacion/',
                applicationCategory: 'FinanceApplication',
                operatingSystem: 'Web',
                inLanguage: 'es-MX',
                offers: { '@type': 'Offer', price: '0', priceCurrency: 'MXN' },
                publisher: organizacion,
                description: 'Finiquito, liquidación, prima de antigüedad, salarios vencidos, indemnizaciones por riesgo de trabajo e ISR estimado según la LFT, con el salario mínimo y la UMA vigentes en la fecha de terminación.'
            },
            migas({ nombre: 'Calculadora de finiquito y liquidación', ruta: '/calculadora-finiquito-liquidacion/' }),
            faq(PREGUNTAS_LABORAL)
        ]
    }) + `
        <section class="sitio-hero sitio-hero-chico">
            <div class="sitio-ancho">
                <nav class="sitio-migas" aria-label="Ruta"><a href="/">Inicio</a> › Calculadora laboral</nav>
                <h1>Calculadora de finiquito y liquidación ${ANIO_LABORAL}</h1>
                <p class="sitio-lead">Conforme a la Ley Federal del Trabajo, con el salario mínimo y la UMA vigentes en la fecha de terminación. Cada concepto con su fórmula y su artículo, más la estimación del ISR.</p>
            </div>
        </section>

        <section class="sitio-seccion sitio-calculadora" id="page-laboral">
            <div class="sitio-ancho">
            ${formularioCalculadora()}
            </div>
        </section>

        <section class="sitio-seccion sitio-alterna">
            <div class="sitio-ancho sitio-angosto">
                <h2>Qué calcula</h2>
                <ul class="sitio-lista">
                    <li><strong>Finiquito:</strong> salarios devengados, aguinaldo proporcional, vacaciones proporcionales por año de servicio y pendientes, prima vacacional y otras percepciones, con el salario base.</li>
                    <li><strong>Liquidación:</strong> indemnización constitucional de 3 meses con salario integrado, 20 días por año cuando la ley los da, prima de antigüedad topada y salarios vencidos con su tope de 12 meses e intereses.</li>
                    <li><strong>Otros supuestos:</strong> rescisión por causa del patrón, cierre de la empresa, reajuste por maquinaria, incapacidad, muerte y riesgos de trabajo (1,095 y 5,000 días, con el tope de 2 salarios mínimos de la zona).</li>
                    <li><strong>ISR:</strong> exenciones en UMA y tasa efectiva del artículo 95 de la Ley del ISR con la tarifa mensual del Anexo 8 de la RMF.</li>
                </ul>
                <p>¿Llevas el juicio? <a href="${APP}?tour=1">Guarda el cálculo en el expediente</a>, agenda las audiencias y lleva los plazos en la misma herramienta.</p>
                <p>¿Necesitas quien lleve el asunto? Los <a href="${DESPACHO}landing-abogado-laboral-cancun.html" rel="noopener">abogados laborales de Empírica Legal Lab en Cancún</a> atienden despidos, liquidaciones y demandas de trabajadores y de empresas. En su página están también los plazos para reclamar.</p>
                <h2>Preguntas frecuentes</h2>
${faqHTML(PREGUNTAS_LABORAL)}
            </div>
        </section>
` + pie().replace('</body>', `    <script src="/docs/js/calculadora-laboral.js"></script>
    <script>window.addEventListener('load', () => prepararCalculadoraLaboral());</script>
</body>`);
}

// ==================== ESTRADOS LABORALES (TCA Y JUNTAS) ====================

const PREGUNTAS_LABORALES = [
    ['¿Dónde se publican los estrados del Tribunal de Conciliación y Arbitraje de Quintana Roo?',
        'En la página de estrados de la Secretaría del Trabajo y Previsión Social de Quintana Roo (sag-styps.qroo.gob.mx), junto con los de la Junta Local y las Juntas Especiales de Conciliación y Arbitraje.'],
    ['¿Por qué solo se puede revisar de 15 en 15 días?',
        'Es el límite del sitio oficial: cada consulta acepta un rango de 15 días como máximo y pasa por reCAPTCHA. La herramienta parte el periodo que elijas en tramos de 15 días y los consulta uno tras otro, así que revisar un mes o un trimestre es un solo clic.'],
    ['¿Se puede buscar por número de expediente?',
        'El sitio oficial no busca por expediente, solo por unidad y fechas. El marcador junta todo lo publicado en el periodo y deja en la tabla únicamente las publicaciones de los expedientes que le indicas.'],
    ['¿Funciona en el celular?',
        'Sí. En computadora se arrastra el botón a la barra de marcadores; en iPhone y Android se guarda un marcador con el código que da la app y se abre desde la barra de direcciones estando en la página de estrados. La app explica los pasos para cada navegador.'],
    ['¿Es seguro?',
        'El marcador solo llena el formulario oficial como si lo hicieras a mano: la página ejecuta su propio reCAPTCHA en cada consulta. No se salta ninguna protección ni manda tus datos a ningún lado.']
];

function paginaLaborales(unidades) {
    return cabeza({
        ruta: '/estrados-laborales-quintana-roo/',
        tituloPagina: 'Estrados del TCA y las Juntas de Conciliación de Quintana Roo',
        descripcion: 'Revisa los estrados del Tribunal de Conciliación y Arbitraje y de las Juntas de Quintana Roo por periodos de 15 días, solo con lo publicado de tus expedientes.',
        jsonld: [
            migas({ nombre: 'Estrados del TCA y las Juntas', ruta: '/estrados-laborales-quintana-roo/' }),
            faq(PREGUNTAS_LABORALES)
        ]
    }) + `
        <section class="sitio-hero sitio-hero-chico">
            <div class="sitio-ancho">
                <nav class="sitio-migas" aria-label="Ruta"><a href="/">Inicio</a> › Estrados del TCA y las Juntas</nav>
                <h1>Estrados del Tribunal de Conciliación y Arbitraje y de las Juntas de Quintana Roo</h1>
                <p class="sitio-lead">Revisa de una sola vez lo publicado para tus expedientes laborales en el periodo que elijas. La herramienta consulta el sitio oficial de 15 en 15 días y te deja solo lo tuyo.</p>
                <div class="sitio-hero-botones">
                    <a class="btn btn-primary btn-lg" href="${APP}?tour=1#estrados-laborales">Revisar estrados laborales →</a>
                </div>
            </div>
        </section>

        <section class="sitio-seccion">
            <div class="sitio-ancho">
                <h2>Cómo funciona</h2>
                <ol class="sitio-pasos">
                    <li><strong>Elige la unidad, los expedientes y el periodo.</strong> Una fecha de inicio o de fin y cuántos periodos de 15 días quieres revisar.</li>
                    <li><strong>Guarda el marcador en tu navegador.</strong> En computadora se arrastra a la barra de marcadores; en iPhone y Android se guarda con el código que da la app. Se hace una sola vez.</li>
                    <li><strong>Ábrelo en la página oficial de estrados.</strong> Llena el formulario tramo por tramo, junta lo publicado y deja en la tabla solo tus expedientes.</li>
                </ol>
            </div>
        </section>

        <section class="sitio-seccion sitio-alterna">
            <div class="sitio-ancho">
                <h2>Unidades incluidas</h2>
                <p class="sitio-sub">Las que publican estrados en el sitio de la Secretaría del Trabajo de Quintana Roo.</p>
                <div class="sitio-directorio">
                    <section>
                        <h3>👷 Tribunal y Juntas de Conciliación y Arbitraje</h3>
                        <ul>
${unidades.map(u => `                            <li>${esc(u.nombre)} (${esc(u.clave)})</li>`).join('\n')}
                        </ul>
                    </section>
                </div>
                <p>¿Calculas una liquidación para el mismo juicio? Usa la <a href="/calculadora-finiquito-liquidacion/">calculadora de finiquito y liquidación</a>.</p>
                <p>¿Necesitas quien lleve tu juicio? Conoce a los <a href="${DESPACHO}landing-abogado-laboral-cancun.html" rel="noopener">abogados laborales de Empírica Legal Lab en Cancún</a>.</p>
            </div>
        </section>

        <section class="sitio-seccion">
            <div class="sitio-ancho sitio-angosto">
                <h2>Preguntas frecuentes</h2>
${faqHTML(PREGUNTAS_LABORALES)}
            </div>
        </section>
` + pie();
}

// ==================== ESTUDIO DE VIABILIDAD DE MARCA ====================

const PREGUNTAS_VIABILIDAD = (lim, planes) => [
    ['¿Qué es un estudio de viabilidad de marca?',
        'Es la búsqueda de antecedentes que se hace antes de solicitar el registro de una marca en el IMPI: marcas idénticas o parecidas, por escritura o por sonido, en la misma clase de Niza o en clases relacionadas, que podrían impedir el registro.'],
    ['¿En qué bases del IMPI busca?',
        'En Marcanet 2.0, el buscador que el IMPI puso en lugar de Marcanet y MARCia: su búsqueda fonética, clase por clase, y la búsqueda por nombre; y en las gacetas de SIGA, donde aparecen solicitudes recién publicadas, renovaciones y caducidades.'],
    ['¿Qué entrega el estudio?',
        'Una sola lista de antecedentes sin repetidos, cada uno con su parecido por escritura y fonético, su clase, su vigencia y su titular; una clasificación del riesgo y un dictamen con observaciones y recomendaciones. Se descarga en PDF con membrete, se copia, se imprime o se exporta a CSV.'],
    ['¿Puedo buscar una marca por su logotipo?',
        'Sí. En la pestaña Marcas puedes elegir, arrastrar o pegar la imagen y limitar las clases, y el estudio de viabilidad de una marca mixta, figurativa o tridimensional puede incluir su logotipo. La búsqueda figurativa de Marcanet 2.0 ordena los resultados del más parecido al menos parecido, pero no dice cuánto se parecen: por eso la app los lista aparte, sin calificarlos, para revisarlos a ojo. Conviene complementarla con la búsqueda por nombre y por códigos de Viena.'],
    ['¿Puedo llevar las marcas de mis clientes?',
        'Sí. La cartera de marcas guarda las marcas de cada cliente con su expediente, registro, clases, titular y estatus, y calcula los plazos de declaración de uso (a los tres años del registro) y de renovación, con sus seis meses de gracia. Cada plazo se puede pasar a tus pendientes, el estatus se actualiza desde Marcanet 2.0, y el reporte por cliente sale en PDF o CSV.'],
    ['¿Cuántos estudios puedo hacer gratis?',
        `El plan gratuito incluye ${lim.viabilidad.limite} estudios de viabilidad y ${lim.busqueda.limite} búsquedas al mes en Marcanet 2.0 y SIGA. Con Premium no hay límite: ${textoPlanes(planes)}.`],
    ['¿Sustituye la opinión de un abogado?',
        'No. ' + AVISO_VIABILIDAD + ' Los umbrales de la herramienta son orientativos y la decisión final es del IMPI.']
];

function paginaViabilidad(lim, planes) {
    const preguntas = PREGUNTAS_VIABILIDAD(lim, planes);
    return cabeza({
        ruta: '/estudio-viabilidad-marca-impi/',
        tituloPagina: 'Estudio de viabilidad de marca en el IMPI | Quintana Roo',
        descripcion: 'Busca a la vez en Marcanet 2.0 y SIGA del IMPI, también por logotipo: antecedentes parecidos por clase de Niza y un dictamen de riesgo en PDF.',
        jsonld: [
            {
                '@context': 'https://schema.org',
                '@type': 'WebApplication',
                name: 'Estudio de viabilidad de marca',
                url: SITIO + '/estudio-viabilidad-marca-impi/',
                applicationCategory: 'BusinessApplication',
                operatingSystem: 'Web',
                inLanguage: 'es-MX',
                offers: [
                    { '@type': 'Offer', name: 'Plan gratuito', price: '0', priceCurrency: 'MXN', description: `${lim.viabilidad.limite} estudios de viabilidad` },
                    ...planes.map(p => ({ '@type': 'Offer', name: `Premium ${p.nombre}`, price: String(p.precio), priceCurrency: 'MXN', description: 'Estudios de viabilidad sin límite' }))
                ],
                publisher: organizacion,
                description: 'Búsqueda de antecedentes en Marcanet 2.0 y SIGA del IMPI, también por logotipo; comparación por escritura y fonética por clase de Niza, dictamen de riesgo en PDF y cartera de marcas con plazos de declaración de uso y renovación.'
            },
            migas({ nombre: 'Estudio de viabilidad de marca', ruta: '/estudio-viabilidad-marca-impi/' }),
            faq(preguntas)
        ]
    }) + `
        <section class="sitio-hero sitio-hero-chico">
            <div class="sitio-ancho">
                <nav class="sitio-migas" aria-label="Ruta"><a href="/">Inicio</a> › Estudio de viabilidad de marca</nav>
                <h1>Estudio de viabilidad de marca en el IMPI</h1>
                <p class="sitio-lead">Escribe la marca y sus clases: la app busca a la vez en Marcanet 2.0 y SIGA, junta los antecedentes parecidos y te da un dictamen de riesgo, en PDF, antes de presentar la solicitud. Si la marca lleva diseño, busca también su logotipo.</p>
                <div class="sitio-hero-botones">
                    <a class="btn btn-primary btn-lg" href="${APP}?tour=1#impi">Hacer un estudio gratis →</a>
                </div>
                <p class="sitio-aviso">⚠️ ${esc(AVISO_VIABILIDAD)}</p>
            </div>
        </section>

        <section class="sitio-seccion">
            <div class="sitio-ancho">
                <h2>Tres fuentes del IMPI, un solo dictamen</h2>
                <ul class="sitio-lista">
                    <li><strong>Marcanet 2.0:</strong> la búsqueda fonética oficial del IMPI, clase por clase, con las marcas idénticas y parecidas. Sustituye a Marcanet y MARCia desde el 31 de diciembre de 2026.</li>
                    <li><strong>SIGA:</strong> lo publicado en las gacetas, incluidas solicitudes recientes que todavía pueden no verse en las otras.</li>
                </ul>
                <p>Cada antecedente se compara con tu propuesta por escritura y por cómo suena en español, por clase de Niza (la misma o una relacionada), por vigencia y por titular. Con eso se clasifica el riesgo y se arma el dictamen con observaciones y recomendaciones.</p>
                <p><strong>Con logotipo:</strong> si la marca es mixta, figurativa o tridimensional, el estudio busca también su imagen en Marcanet 2.0, en tus clases. Marcanet 2.0 ordena del más parecido al menos parecido sin medir cuánto se parecen, así que esos logotipos se listan aparte, con su imagen, para revisarlos a ojo; no cuentan en el dictamen.</p>
                <p>¿Vas a presentar la solicitud? Empírica Legal Lab la prepara y le da seguimiento ante el IMPI: conoce el servicio de <a href="${DESPACHO}landing-registro-marcas-mexico.html" rel="noopener">registro de marcas en México</a>.</p>
            </div>
        </section>

        <section class="sitio-seccion sitio-alterna">
            <div class="sitio-ancho">
                <h2>Más herramientas del IMPI en la app</h2>
                <ul class="sitio-lista">
                    <li><strong>Búsqueda en Marcanet 2.0 y SIGA</strong> por denominación, fonética, expediente, registro, titular o logotipo, o en las tres a la vez.</li>
                    <li><strong>Cartera de marcas:</strong> las marcas de cada cliente con sus plazos de declaración de uso y renovación, avisos en tus pendientes y reporte en PDF. <a href="${RUTA_PLAZOS_MARCA}">Calcula los plazos de una marca</a>.</li>
                    <li><strong>Reportes en PDF</strong> con membrete, listos para entregar, con las reservas del caso.</li>
                    <li><strong>Vigilancia de marcas:</strong> guarda búsquedas y recibe avisos cuando aparezcan publicaciones nuevas en las gacetas.</li>
                    <li><strong>Gratis:</strong> ${lim.viabilidad.limite} estudios de viabilidad y ${lim.busqueda.limite} búsquedas al mes. <a href="/#planes">Ver planes Premium</a>.</li>
                </ul>
            </div>
        </section>

        <section class="sitio-seccion">
            <div class="sitio-ancho sitio-angosto">
                <h2>Preguntas frecuentes</h2>
${faqHTML(preguntas)}
            </div>
        </section>
` + pie();
}

// ==================== PLAZOS DE MARCA (DECLARACIÓN DE USO Y RENOVACIÓN) ====================
// Revisado contra el texto vigente de la LFPPI (última reforma DOF 03-04-2026)
// y la Ley de la Propiedad Industrial abrogada. El cálculo es el de la cartera
// de marcas de la app (docs/js/cartera-marcas.js), que carga la página.

const RUTA_PLAZOS_MARCA = '/calculadora-declaracion-uso-renovacion-marca/';

const PREGUNTAS_PLAZOS_MARCA = [
    ['¿Cuándo debo presentar la declaración de uso de mi marca?',
        'Dentro de los tres meses posteriores a que se cumplan tres años de otorgado el registro (artículo 233 de la LFPPI). Por ejemplo, si el registro se otorgó el 15 de marzo de 2023, la declaración se presenta del 15 de marzo al 15 de junio de 2026.'],
    ['¿Qué pasa si no declaro el uso?',
        'El registro caduca de pleno derecho, sin que el IMPI tenga que declararlo (artículo 233). Además, la protección continúa solo en los productos o servicios cuyo uso se declaró.'],
    ['Mi marca se registró antes de 2018, ¿también debe declarar el uso a los tres años?',
        'No. Los registros otorgados antes del 10 de agosto de 2018 están exceptuados de esa declaración (transitorio décimo primero de la LFPPI); solo se renuevan, y al renovar se declara el uso. Los otorgados desde esa fecha sí la presentan.'],
    ['¿Cuándo se renueva una marca y desde cuándo corre su vigencia?',
        'La vigencia es de diez años y se renueva por periodos iguales. Con la LFPPI se cuenta desde el otorgamiento (artículo 178); para las solicitudes presentadas antes del 5 de noviembre de 2020 se cuenta, como en la ley anterior, desde la presentación. La renovación se pide dentro de los seis meses anteriores al vencimiento (artículo 237).'],
    ['¿Hay periodo de gracia para renovar?',
        'Sí: el IMPI da trámite a las solicitudes de renovación presentadas dentro de los seis meses posteriores al fin de la vigencia (artículo 237). Vencido ese plazo sin pedirla, el registro caduca de pleno derecho (artículo 238).'],
    ['¿Qué dice la ley después de la reforma de abril de 2026?',
        'Con la reforma publicada en el Diario Oficial el 3 de abril de 2026, el artículo 237 establece que al pedir la renovación se declara el uso real y efectivo de la marca, indicando los productos o servicios; si no se declara, el IMPI requiere subsanarlo en dos meses y, si no se hace, el registro caduca. Si la renovación la presenta quien tiene un gravamen inscrito, no se declara el uso, y el IMPI debe resolver la renovación en un plazo máximo de tres meses.']
];

function paginaPlazosMarca(whatsapp) {
    return cabeza({
        ruta: RUTA_PLAZOS_MARCA,
        tituloPagina: 'Declaración de uso y renovación de marca: calculadora LFPPI',
        descripcion: 'Calcula cuándo declarar el uso de tu marca a los tres años del registro y cuándo renovarla ante el IMPI, con su periodo de gracia, según la LFPPI vigente (2026).',
        jsonld: [
            {
                '@context': 'https://schema.org',
                '@type': 'WebApplication',
                name: 'Calculadora de declaración de uso y renovación de marca',
                url: SITIO + RUTA_PLAZOS_MARCA,
                applicationCategory: 'BusinessApplication',
                operatingSystem: 'Web',
                inLanguage: 'es-MX',
                offers: { '@type': 'Offer', price: '0', priceCurrency: 'MXN' },
                publisher: organizacion,
                description: 'Calcula los plazos de declaración de uso (artículo 233 de la LFPPI) y de renovación con su periodo de gracia (artículos 178, 237 y 238) de una marca registrada ante el IMPI.'
            },
            migas({ nombre: 'Calculadora de declaración de uso y renovación de marca', ruta: RUTA_PLAZOS_MARCA }),
            faq(PREGUNTAS_PLAZOS_MARCA)
        ]
    }) + `
        <section class="sitio-hero sitio-hero-chico">
            <div class="sitio-ancho">
                <nav class="sitio-migas" aria-label="Ruta"><a href="/">Inicio</a> › <a href="/estudio-viabilidad-marca-impi/">Marcas IMPI</a> › Plazos de una marca</nav>
                <h1>Calculadora de declaración de uso y renovación de marca</h1>
                <p class="sitio-lead">Con las fechas del título de registro, calcula cuándo declarar el uso de la marca a los tres años, cuándo renovarla y hasta cuándo corre el periodo de gracia, según la Ley Federal de Protección a la Propiedad Industrial vigente.</p>
            </div>
        </section>

        <section class="sitio-seccion sitio-calculadora">
            <div class="sitio-ancho sitio-angosto">
                <form id="pm-form" class="pm-form" data-whatsapp="${esc(whatsapp)}" novalidate>
                    <div class="pm-campos">
                        <label for="pm-concesion">Otorgamiento del registro <small>(fecha de concesión)</small><input type="date" id="pm-concesion"></label>
                        <label for="pm-presentacion">Presentación de la solicitud <small>(opcional)</small><input type="date" id="pm-presentacion"></label>
                        <label for="pm-vigencia">Fin de la vigencia <small>(opcional: viene en el título y en Marcanet 2.0)</small><input type="date" id="pm-vigencia"></label>
                    </div>
                </form>
                <div id="pm-resultado" class="pm-resultado" aria-live="polite">
                    <noscript><p>La calculadora necesita JavaScript.</p></noscript>
                </div>
                <div class="pm-acciones">
                    <a class="btn btn-primary" href="${APP}?tour=1#impi">📁 Llévala en la cartera de marcas: avisos y pendientes (gratis hasta ${limiteMarcas()} marcas)</a>
                </div>
                <p class="sitio-aviso">⚠️ Es un cálculo de apoyo, con reservas: confírmalo en el título de registro, en el expediente (Marcanet 2.0) y con un especialista en propiedad industrial antes de decidir. Los días inhábiles del IMPI pueden mover el inicio o el fin de un plazo. No es una opinión jurídica. Empírica Legal Lab presta el servicio de esta herramienta; si un tercero te presenta este cálculo, Empírica Legal Lab no lo emitió ni lo revisó.</p>
            </div>
        </section>

        <section class="sitio-seccion sitio-alterna">
            <div class="sitio-ancho sitio-angosto">
                <h2>La declaración de uso a los tres años</h2>
                <p>El titular de una marca debe declarar su uso real y efectivo, indicando los productos o servicios a los que se aplica, «durante los tres meses posteriores, contados a partir de que se cumpla el tercer año de haberse otorgado el registro» (artículo 233 de la LFPPI). Si no la presenta, el registro caduca de pleno derecho, y la protección continúa solo en los productos o servicios cuyo uso se declaró.</p>
                <p>La obligación viene de la reforma de 2018 a la ley anterior (en vigor desde el 10 de agosto de 2018) y la LFPPI la mantuvo: la presentan los registros otorgados desde esa fecha. Los otorgados antes están exceptuados (transitorio décimo primero).</p>
                <h2>La renovación y su periodo de gracia</h2>
                <ul class="sitio-lista">
                    <li><strong>Vigencia:</strong> diez años, renovables por periodos iguales. Se cuenta desde el otorgamiento con la LFPPI (artículo 178) y desde la presentación de la solicitud para las presentadas antes del 5 de noviembre de 2020.</li>
                    <li><strong>Renovación:</strong> dentro de los seis meses anteriores al vencimiento; al pedirla se declara también el uso de la marca (artículo 237).</li>
                    <li><strong>Periodo de gracia:</strong> el IMPI da trámite a las solicitudes presentadas dentro de los seis meses posteriores al fin de la vigencia. Pasado ese plazo sin pedirla, el registro caduca de pleno derecho (artículo 238).</li>
                </ul>
                <p>¿Llevas varias marcas? En la <a href="${APP}?tour=1#impi">cartera de marcas de la app</a> cada plazo pasa a tus pendientes, el estatus se actualiza desde el IMPI y el reporte por cliente sale en PDF. También puedes hacer el <a href="/estudio-viabilidad-marca-impi/">estudio de viabilidad de una marca nueva</a>.</p>
                <p>¿Prefieres que un despacho lleve tu marca y sus plazos? Conoce el servicio de <a href="${DESPACHO}landing-registro-marcas-mexico.html" rel="noopener">registro de marcas en México</a> de Empírica Legal Lab.</p>
                <h2>Preguntas frecuentes</h2>
${faqHTML(PREGUNTAS_PLAZOS_MARCA)}
            </div>
        </section>
` + pie().replace('</body>', `    <script src="/docs/js/cartera-marcas.js"></script>
    <script src="/docs/js/plazos-marca.js"></script>
    <script>window.addEventListener('load', () => prepararPlazosMarca());</script>
</body>`);
}

// ==================== TÉRMINOS Y CONDICIONES ====================

function paginaTerminos() {
    return cabeza({
        ruta: '/terminos-y-condiciones/',
        tituloPagina: 'Términos y condiciones de TSJ Filing Online | Quintana Roo',
        descripcion: 'Términos y condiciones de los planes Premium de TSJ Filing Online: contratación, vigencia, sin devoluciones, continuidad del servicio y responsabilidad.',
        jsonld: [migas({ nombre: 'Términos y condiciones', ruta: '/terminos-y-condiciones/' })]
    }) + `
        <section class="sitio-hero sitio-hero-chico">
            <div class="sitio-ancho">
                <nav class="sitio-migas" aria-label="Ruta"><a href="/">Inicio</a> › Términos y condiciones</nav>
                <h1>Términos y condiciones de los planes Premium</h1>
                <p class="sitio-lead">Versión ${TERMINOS.VERSION}, vigente desde el ${TERMINOS.VIGENTES_DESDE}. Para contratar o activar un plan hay que aceptarlos en la app.</p>
            </div>
        </section>

        <section class="sitio-seccion">
            <div class="sitio-ancho sitio-angosto sitio-terminos">
${TERMINOS.html(2).replace(/<section/g, '\n                <section')}
            </div>
        </section>
` + pie();
}

// ==================== AVISO DE PRIVACIDAD ====================
// El texto vive en docs/legal/aviso-privacidad-integral.md: aquí se pasa a
// HTML con lo poco de Markdown que usa (títulos, párrafos, negritas, código,
// listas numeradas, tablas y citas), sin dependencias.

function enLinea(texto) {
    return esc(texto)
        .replace(/`([^`]+)`/g, '<code>$1</code>')
        .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
        .replace(/(^|[^*])\*([^*]+)\*/g, '$1<em>$2</em>');
}

function markdownAHtml(md) {
    const lineas = md.replace(/\r/g, '').split('\n');
    const out = [];
    let i = 0;
    while (i < lineas.length) {
        const l = lineas[i];
        if (!l.trim()) { i++; continue; }
        let m;
        if ((m = /^(#{2,4})\s+(.*)$/.exec(l))) {
            const n = m[1].length;
            out.push(`<h${n}>${enLinea(m[2])}</h${n}>`);
            i++;
        } else if (/^\|/.test(l)) {
            const filas = [];
            while (i < lineas.length && /^\|/.test(lineas[i])) filas.push(lineas[i++]);
            const celdas = (f) => f.replace(/^\|/, '').replace(/\|\s*$/, '').split('|').map(c => c.trim());
            const cuerpo = filas.slice(2).map(f => '<tr>' + celdas(f).map(c => `<td>${enLinea(c)}</td>`).join('') + '</tr>').join('');
            out.push('<div class="sitio-tabla"><table><thead><tr>' + celdas(filas[0]).map(c => `<th>${enLinea(c)}</th>`).join('') +
                '</tr></thead><tbody>' + cuerpo + '</tbody></table></div>');
        } else if (/^\d+\.\s/.test(l)) {
            const items = [];
            while (i < lineas.length && /^\d+\.\s/.test(lineas[i])) items.push(lineas[i++].replace(/^\d+\.\s+/, ''));
            const inicio = parseInt(l, 10);
            out.push(`<ol${inicio !== 1 ? ` start="${inicio}"` : ''}>` + items.map(x => `<li>${enLinea(x)}</li>`).join('') + '</ol>');
        } else if (/^>\s?/.test(l)) {
            const partes = [];
            while (i < lineas.length && /^>/.test(lineas[i])) partes.push(lineas[i++].replace(/^>\s?/, ''));
            out.push(`<blockquote><p>${enLinea(partes.join(' '))}</p></blockquote>`);
        } else {
            const partes = [];
            while (i < lineas.length && lineas[i].trim() && !/^(#|\||>|\d+\.\s)/.test(lineas[i])) partes.push(lineas[i++]);
            out.push(`<p>${enLinea(partes.join(' '))}</p>`);
        }
    }
    return out.join('\n');
}

function paginaPrivacidad() {
    const md = fs.readFileSync(path.join(RAIZ, 'docs/legal/aviso-privacidad-integral.md'), 'utf8')
        // El título y la nota de versión ya van en la cabecera de la página.
        .replace(/^# .*\n/, '').replace(/^\s*>[^\n]*\n/, '');
    return cabeza({
        ruta: PRIVACIDAD.RUTA,
        tituloPagina: 'Aviso de privacidad de TSJ Filing Online | Quintana Roo',
        descripcion: 'Aviso de privacidad integral de TSJ Filing Online: qué datos personales trata Empírica Legal Lab, para qué, con quién los comparte y cómo ejercer tus derechos ARCO.',
        jsonld: [migas({ nombre: 'Aviso de privacidad', ruta: PRIVACIDAD.RUTA })]
    }) + `
        <section class="sitio-hero sitio-hero-chico">
            <div class="sitio-ancho">
                <nav class="sitio-migas" aria-label="Ruta"><a href="/">Inicio</a> › Aviso de privacidad</nav>
                <h1>Aviso de privacidad integral</h1>
                <p class="sitio-lead">Versión ${PRIVACIDAD.VERSION}, vigente desde el ${PRIVACIDAD.VIGENTE_DESDE}. Responsable: ${esc(PRIVACIDAD.RESPONSABLE)}.</p>
            </div>
        </section>

        <section class="sitio-seccion">
            <div class="sitio-ancho sitio-angosto sitio-terminos">
${markdownAHtml(md)}
            </div>
        </section>
` + pie();
}

// ==================== SITEMAP ====================

function sitemap() {
    const urls = [
        ['/', '1.0'],
        ['/calculadora-finiquito-liquidacion/', '0.9'],
        ['/estrados-tsj-quintana-roo/', '0.9'],
        ['/estrados-laborales-quintana-roo/', '0.8'],
        ['/estudio-viabilidad-marca-impi/', '0.8'],
        [RUTA_PLAZOS_MARCA, '0.8'],
        ['/expedientes-pjf-quintana-roo/', '0.8'],
        [RUTA_SESIONES, '0.8'],
        ['/terminos-y-condiciones/', '0.3'],
        [PRIVACIDAD.RUTA, '0.3'],
        ['/docs/', '0.7']
    ];
    return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.map(([u, p]) => `    <url>
        <loc>${SITIO}${u}</loc>
        <lastmod>${ACTUALIZADO}</lastmod>
        <changefreq>monthly</changefreq>
        <priority>${p}</priority>
    </url>`).join('\n')}
</urlset>
`;
}

// ==================== SALIDA ====================

function generar() {
    const cat = juzgadosTSJ();
    const pjf = organosPJFQuintanaRoo();
    const lim = limitesIMPI();
    const planes = planesPremium();
    return {
        'index.html': paginaInicio(cat, pjf, lim, planes),
        'estrados-tsj-quintana-roo/index.html': paginaEstrados(cat),
        'expedientes-pjf-quintana-roo/index.html': paginaPJF(pjf),
        [RUTA_SESIONES.slice(1) + 'index.html']: paginaSesiones(pjf, lim, planes),
        'calculadora-finiquito-liquidacion/index.html': paginaCalculadora(),
        'estrados-laborales-quintana-roo/index.html': paginaLaborales(unidadesLaborales()),
        'estudio-viabilidad-marca-impi/index.html': paginaViabilidad(lim, planes),
        [RUTA_PLAZOS_MARCA.slice(1) + 'index.html']: paginaPlazosMarca(whatsappEmpirica()),
        'terminos-y-condiciones/index.html': paginaTerminos(),
        [PRIVACIDAD.RUTA.slice(1) + 'index.html']: paginaPrivacidad(),
        'sitemap.xml': sitemap()
    };
}

if (require.main === module) {
    for (const [ruta, contenido] of Object.entries(generar())) {
        const destino = path.join(RAIZ, ruta);
        fs.mkdirSync(path.dirname(destino), { recursive: true });
        fs.writeFileSync(destino, contenido);
        console.log('✓', ruta);
    }
}

module.exports = { generar };
