#!/usr/bin/env node
/**
 * Pruebas de la interfaz en un navegador de verdad (Chromium vía Playwright).
 *
 *   node test_ui_navegador.js
 *
 * Existen porque test_template_csv.js NO puede ver esta clase de fallos: allí
 * Blob y el DOM están simulados y no hay CSS, así que un botón que no descarga
 * o un tooltip que tapa el botón pasaban las 125 pruebas sin despeinarse.
 *
 * Requiere Playwright. Si no está instalado, la prueba se salta con aviso en
 * vez de fallar, para no romper a quien solo quiera correr las de Node.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');

let chromium;
try {
    ({ chromium } = require('playwright'));
} catch (e) {
    // En CI omitirlas sería un verde falso: el candado daría por buenas 135
    // comprobaciones que no llegaron a ejecutarse.
    if (process.env.CI) {
        console.error('✗ Playwright no está instalado y estamos en CI. Instálalo antes de correr esto.');
        process.exit(1);
    }
    console.log('⚠ Playwright no está instalado; se omiten las pruebas de navegador.');
    console.log('  Para ejecutarlas:  npm install playwright');
    process.exit(0);
}

const RAIZ = path.join(__dirname, 'docs');
const PUERTO = 8123;
const TIPOS = {
    '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml', '.xml': 'application/xml', '.txt': 'text/plain', '.png': 'image/png',
    '.webmanifest': 'application/manifest+json'
};

// raiz: docs/ para la app; la del repositorio para las páginas públicas.
function servidorEstatico(puerto, raiz = RAIZ) {
    return new Promise(resolve => {
        const s = http.createServer((req, res) => {
            const rel = decodeURIComponent(req.url.split('?')[0]);
            const archivo = path.join(raiz, rel.endsWith('/') ? rel + 'index.html' : rel);
            if (!archivo.startsWith(raiz)) { res.writeHead(403); res.end(); return; }
            fs.readFile(archivo, (err, datos) => {
                if (err) { res.writeHead(404); res.end('404'); return; }
                res.writeHead(200, { 'Content-Type': TIPOS[path.extname(archivo)] || 'application/octet-stream' });
                res.end(datos);
            });
        });
        s.listen(puerto, () => resolve(s));
    });
}

let pasadas = 0, fallidas = 0;
const fallos = [];

function verificar(descripcion, condicion, detalle) {
    if (condicion) { pasadas++; return; }
    fallidas++;
    fallos.push(descripcion + (detalle ? `\n      ${detalle}` : ''));
}

function igual(descripcion, real, esperado) {
    verificar(descripcion, JSON.stringify(real) === JSON.stringify(esperado),
        `esperado ${JSON.stringify(esperado)}, obtenido ${JSON.stringify(real)}`);
}

// ¿Se solapan dos rectángulos?
function seSolapan(a, b) {
    if (!a || !b) return false;
    return a.x < b.x + b.width && a.x + a.width > b.x &&
           a.y < b.y + b.height && a.y + a.height > b.y;
}

/** Comprueba el botón "Descargar Template" de una sección: tooltip y descarga. */
async function probarBotonTemplate(page, zona, indice) {
    const contenedor = page.locator('.tooltip-container')
        .filter({ hasText: 'Descargar Template' }).nth(indice);
    const boton = contenedor.locator('button').first();
    const tooltip = contenedor.locator('.tooltip-content').first();
    const caja = await boton.boundingBox().catch(() => null);
    verificar(`${zona}: el botón se ve`, !!caja, 'el botón no tiene caja (oculto)');
    if (!caja) return;

    // ---- El tooltip no debe tapar el botón ----
    await page.mouse.move(5, 5);
    await page.waitForTimeout(250);
    await boton.hover();
    await page.waitForTimeout(400);

    const cajaTooltip = await tooltip.boundingBox().catch(() => null);
    const visibilidad = await tooltip.evaluate(el => getComputedStyle(el).visibility);

    igual(`${zona}: el tooltip aparece al pasar el ratón`, visibilidad, 'visible');
    verificar(`${zona}: el tooltip NO tapa el botón`, !seSolapan(caja, cajaTooltip),
        `botón ${JSON.stringify(caja)} vs tooltip ${JSON.stringify(cajaTooltip)}`);

    if (cajaTooltip) {
        const alto = await page.evaluate(() => document.documentElement.clientHeight);
        const ancho = await page.evaluate(() => document.documentElement.clientWidth);
        verificar(`${zona}: el tooltip cabe en la pantalla`,
            cajaTooltip.y >= -1 && cajaTooltip.y + cajaTooltip.height <= alto + 1 &&
            cajaTooltip.x >= -1 && cajaTooltip.x + cajaTooltip.width <= ancho + 1,
            `tooltip ${JSON.stringify(cajaTooltip)} en ventana ${ancho}x${alto}`);
    }

    // ---- El botón descarga de verdad, con un clic normal ----
    let descarga = null;
    let errorClic = null;
    const espera = page.waitForEvent('download', { timeout: 10000 })
        .then(d => { descarga = d; }).catch(() => {});
    try {
        await boton.click({ timeout: 5000 });   // sin force: como lo pulsa el usuario
    } catch (e) {
        errorClic = e.message.split('\n')[0];
    }
    await espera;

    verificar(`${zona}: el clic llega al botón`, !errorClic, errorClic);
    verificar(`${zona}: el botón descarga el archivo`, !!descarga,
        'no llegó ningún evento de descarga');

    if (descarga) {
        igual(`${zona}: el archivo se llama como toca`,
            descarga.suggestedFilename(), 'template_expedientes.csv');

        const ruta = await descarga.path();
        const contenido = ruta ? fs.readFileSync(ruta, 'utf8') : '';
        verificar(`${zona}: el archivo no llega vacío`, contenido.length > 10000,
            `${contenido.length} bytes`);
        verificar(`${zona}: lleva el BOM para Excel`, contenido.charCodeAt(0) === 0xFEFF);
        verificar(`${zona}: trae el encabezado de columnas`,
            contenido.includes('expediente,tipo,institucion,juzgado'));
        verificar(`${zona}: trae el catálogo del TSJ`,
            contenido.includes('JUZGADO PRIMERO CIVIL CANCUN'));
        verificar(`${zona}: trae el catálogo federal`,
            /# ID=\d+ \| "/.test(contenido));
    }
}

// DOMPurify llega de jsdelivr con un <script> que detiene la carga de la
// página hasta que la CDN contesta. Si la CDN se atasca, page.goto se agota a
// los 30 s y la prueba falla sin que la app tenga nada mal: pasó en CI. CI
// instala la misma versión desde npm y aquí se sirve esa copia; si no está
// instalada, las páginas la piden a la CDN como antes.
const URL_DOMPURIFY = 'https://cdn.jsdelivr.net/npm/dompurify@3.4.17/dist/purify.min.js';

function copiaLocalDOMPurify() {
    try {
        const ruta = require.resolve('dompurify/dist/purify.min.js');
        const version = require(require.resolve('dompurify/package.json')).version;
        if (!URL_DOMPURIFY.includes('@' + version + '/')) {
            console.log(`⚠ DOMPurify ${version} instalado, pero la página pide otra versión: se usará la CDN.`);
            return null;
        }
        return fs.readFileSync(ruta, 'utf8');
    } catch (e) {
        return null;
    }
}

function servirDOMPurifyLocal(navegador) {
    const copia = copiaLocalDOMPurify();
    if (!copia) {
        if (process.env.CI) console.log('⚠ DOMPurify no está instalado: las páginas dependerán de jsdelivr.');
        return navegador;
    }
    const nuevoContexto = navegador.newContext.bind(navegador);
    navegador.newContext = async (opciones) => {
        const contexto = await nuevoContexto(opciones);
        // El <script> lleva crossorigin: la respuesta necesita su encabezado CORS.
        await contexto.route(URL_DOMPURIFY, r => r.fulfill({ status: 200, contentType: 'text/javascript; charset=utf-8', headers: { 'Access-Control-Allow-Origin': '*' }, body: copia }));
        return contexto;
    };
    return navegador;
}

// pdfmake (reportes-pdf.js) se carga del CDN al pedir un PDF. En CI se
// instala con npm: se sirve esa copia, que es idéntica (misma huella SRI).
const URL_PDFMAKE = 'https://cdn.jsdelivr.net/npm/pdfmake@0.2.20/build/pdfmake.min.js';

function servirPdfmakeLocal(navegador) {
    let copia = null;
    try {
        const version = require(require.resolve('pdfmake/package.json')).version;
        if (URL_PDFMAKE.includes('@' + version + '/')) copia = fs.readFileSync(require.resolve('pdfmake/build/pdfmake.min.js'), 'utf8');
        else console.log(`⚠ pdfmake ${version} instalado, pero la app pide otra versión: se usará la CDN.`);
    } catch (e) {
        if (process.env.CI) console.log('⚠ pdfmake no está instalado: los PDF dependerán de jsdelivr.');
    }
    if (!copia) return navegador;
    const nuevoContexto = navegador.newContext.bind(navegador);
    navegador.newContext = async (opciones) => {
        const contexto = await nuevoContexto(opciones);
        await contexto.route(URL_PDFMAKE, r => r.fulfill({ status: 200, contentType: 'text/javascript; charset=utf-8', headers: { 'Access-Control-Allow-Origin': '*' }, body: copia }));
        return contexto;
    };
    return navegador;
}

async function abrirChromium() {
    return conAvisoDePrivacidadVisto(sinSesionesReales(servirPdfmakeLocal(servirDOMPurifyLocal(await lanzarChromium()))));
}

// El aviso de privacidad sale al pie la primera vez y la IA pide permiso antes
// de su primer uso. Para el resto de las pruebas, cada contexto nace como el de
// alguien que ya los vio y aceptó; la sección de privacidad los prueba abriendo
// la app con ?privacidad=probar.
function conAvisoDePrivacidadVisto(navegador) {
    const version = require('./docs/js/privacidad.js').VERSION;
    const nuevoContexto = navegador.newContext.bind(navegador);
    navegador.newContext = async (opciones) => {
        const contexto = await nuevoContexto(opciones);
        await contexto.addInitScript((v) => {
            if (location.search.includes('privacidad=probar')) return;
            try {
                localStorage.setItem('tsj_aviso_privacidad_visto', v);
                localStorage.setItem('tsj_ia_consentimiento', v);
            } catch (e) { /* páginas sin almacenamiento */ }
        }, version);
        return contexto;
    };
    return navegador;
}

// La tarjeta de sesiones de los Tribunales Colegiados consulta al proxy en
// cuanto hay Premium y un asunto en un colegiado. Para que ninguna sección
// llegue por eso al proxy publicado (y a SISE), cada contexto nace con una
// respuesta vacía; la sección de sesiones pone encima la suya.
function sinSesionesReales(navegador) {
    const nuevoContexto = navegador.newContext.bind(navegador);
    navegador.newContext = async (opciones) => {
        const contexto = await nuevoContexto(opciones);
        await contexto.route('**/api/sesiones**', r => r.fulfill({
            status: 200, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*' },
            body: JSON.stringify({ version: 2, cache: false, completo: true, sesiones: [], errores: [], resumen: {} })
        }));
        return contexto;
    };
    return navegador;
}

/**
 * Abre Chromium venga de donde venga. En CI lo instala Playwright y su ruta
 * por omisión funciona; en un contenedor con los navegadores preinstalados la
 * versión suele no coincidir con la del paquete npm y hay que buscarla. Antes
 * había una ruta fija, que servía en un sitio y fallaba en el otro.
 */
async function lanzarChromium() {
    if (process.env.CHROMIUM_PATH) {
        return chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
    }
    try {
        return await chromium.launch();
    } catch (e) {
        const base = process.env.PLAYWRIGHT_BROWSERS_PATH;
        if (!base || !fs.existsSync(base)) throw e;

        // Cualquier chromium instalado sirve para estas pruebas.
        for (const dir of fs.readdirSync(base)) {
            if (!/^chromium/.test(dir)) continue;
            for (const rel of ['chrome-linux/chrome', 'chrome-headless-shell-linux64/chrome-headless-shell']) {
                const ruta = path.join(base, dir, rel);
                if (fs.existsSync(ruta)) return chromium.launch({ executablePath: ruta });
            }
        }
        throw e;
    }
}

/**
 * Estadísticas y "recomendar a un colega", en un navegador de verdad.
 * Con un ID de prueba (TSJ_GA_ID) y el script de Google interceptado: se
 * revisa lo que la app pondría en dataLayer, sin que salga nada a internet.
 */
async function probarAnaliticaYRecomendar(navegador) {
    const contexto = await navegador.newContext({ viewport: { width: 1400, height: 900 } });
    await contexto.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: `http://localhost:${PUERTO}` });
    await contexto.route('**/googletagmanager.com/**', r => r.fulfill({ status: 200, contentType: 'text/javascript', body: '' }));
    await contexto.addInitScript(() => { window.TSJ_GA_ID = 'G-PRUEBA'; });
    const page = await contexto.newPage();
    const errores = [];
    page.on('pageerror', e => errores.push(e.message));
    try {
        await page.goto(`http://localhost:${PUERTO}/`, { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => typeof medir === 'function' && typeof crearExpedienteCore === 'function' &&
            typeof db !== 'undefined' && !!db, { timeout: 15000 });
        await page.waitForTimeout(600);
        const r = await page.evaluate(async () => {
            const pausa = (ms) => new Promise(res => setTimeout(res, ms));
            try { localStorage.setItem('tour_bienvenida_visto', '1'); } catch (e) {}
            document.getElementById('tour-oferta')?.remove();
            const eventos = () => (window.dataLayer || []).filter(a => a[0] === 'event').map(a => [a[1], a[2]]);
            const out = {};
            out.abierta = eventos().some(e => e[0] === 'app_abierta');
            navegarA('calendario');
            out.seccion = eventos().some(e => e[0] === 'seccion_vista' && e[1].seccion === 'calendario');

            // Primer expediente: se cuenta (sin datos) y se ofrece recomendar una vez.
            await crearExpedienteCore({ numero: '9876/2026', nombre: 'Rosa Canul Pech', institucion: 'TSJ',
                juzgado: 'JUZGADO PRIMERO CIVIL CANCUN', comentario: 'Cliente confidencial' });
            await pausa(3000);
            out.alta = eventos().find(e => e[0] === 'expediente_creado');
            out.oferta = !!document.getElementById('rec-oferta');
            [...document.querySelectorAll('#rec-oferta button')].find(b => /Ahora no/.test(b.textContent))?.click();
            await crearExpedienteCore({ numero: '9877/2026', institucion: 'TSJ', juzgado: 'JUZGADO PRIMERO CIVIL CANCUN' });
            await pausa(3000);
            out.unaVez = !document.getElementById('rec-oferta');

            // La calculadora se mide por tipo de cálculo, sin importes.
            navegarA('laboral');
            const fijar = (id, v) => { const el = document.getElementById(id); el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); };
            fijar('lab-ingreso', '2020-01-15'); fijar('lab-baja', '2026-09-26'); fijar('lab-salario', '15000');
            await pausa(100);
            out.calculo = eventos().find(e => e[0] === 'calculo_laboral');

            // Recomendar en la computadora: ventanita con WhatsApp y copiar.
            await recomendarApp('menu');
            const modal = document.getElementById('modal-recomendar');
            out.modal = !!modal;
            out.whatsapp = modal?.querySelector('a[data-canal="whatsapp"]')?.href || '';
            modal.querySelector('[data-canal="copiar"]').click();
            await pausa(300);
            out.copiado = await navigator.clipboard.readText().catch(() => '');
            out.compartir = eventos().find(e => e[0] === 'compartir');
            cerrarModalRecomendar();

            // Nada de lo que se envía lleva datos del expediente.
            out.todo = JSON.stringify(window.dataLayer);

            // Desactivar desde Configuración: deja de enviar.
            navegarA('config');
            const casilla = document.getElementById('config-analitica');
            out.casillaMarcada = casilla.checked;
            casilla.click();
            const antes = eventos().length;
            navegarA('notas');
            out.apagada = eventos().length === antes;
            casilla.click();
            return out;
        });
        igual('estadísticas: registra que se abrió la app', r.abierta, true);
        igual('estadísticas: registra la sección visitada', r.seccion, true);
        igual('estadísticas: cuenta el alta de expediente sin datos', r.alta, ['expediente_creado', { cantidad: 1 }]);
        verificar('estadísticas: nunca envía número, nombre, juzgado ni notas',
            !/9876|Rosa|Canul|JUZGADO|confidencial|15000/i.test(r.todo), r.todo.slice(0, 300));
        igual('estadísticas: la calculadora cuenta el tipo de cálculo', r.calculo, ['calculo_laboral', { supuesto: 'despidoInjustificado', origen: 'app' }]);
        igual('estadísticas: Configuración empieza con ellas activadas', r.casillaMarcada, true);
        igual('estadísticas: desactivarlas deja de enviar', r.apagada, true);
        igual('recomendar: se ofrece tras el primer expediente', r.oferta, true);
        igual('recomendar: solo una vez', r.unaVez, true);
        igual('recomendar: en la computadora abre sus opciones', r.modal, true);
        verificar('recomendar: WhatsApp con el mensaje y el enlace medible',
            /^https:\/\/wa\.me\/\?text=/.test(r.whatsapp) && /utm_source%3Drecomendacion/.test(r.whatsapp), r.whatsapp);
        verificar('recomendar: copiar deja el mensaje con el enlace',
            /TSJ Filing Online/.test(r.copiado) && /tsjia\.empirica\.mx\/\?utm_source=recomendacion&utm_medium=copiar/.test(r.copiado), r.copiado);
        igual('recomendar: se mide por canal', r.compartir, ['compartir', { canal: 'copiar', origen: 'menu' }]);
        igual('estadísticas y recomendar: sin errores de JavaScript', errores, []);
    } finally {
        await contexto.close();
    }

    // En el celular: el menú de compartir del teléfono.
    const movil = await navegador.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    await movil.addInitScript(() => {
        window.__compartido = null;
        navigator.share = async (datos) => { window.__compartido = datos; };
    });
    const pm = await movil.newPage();
    try {
        await pm.goto(`http://localhost:${PUERTO}/`, { waitUntil: 'domcontentloaded' });
        await pm.waitForFunction(() => typeof recomendarApp === 'function' && typeof db !== 'undefined' && !!db, { timeout: 15000 });
        const m = await pm.evaluate(async () => {
            document.getElementById('menuToggle').click();
            await new Promise(res => setTimeout(res, 100));
            const boton = document.querySelector('#mobileNav .nav-recomendar');
            boton.click();
            await new Promise(res => setTimeout(res, 200));
            return { compartido: window.__compartido, modal: !!document.getElementById('modal-recomendar'),
                pagina: !!document.querySelector('.page.active') };
        });
        verificar('recomendar celular: abre el menú de compartir del teléfono',
            !!m.compartido && /utm_medium=nativo/.test(m.compartido.url) && /Quintana Roo/.test(m.compartido.text), JSON.stringify(m.compartido));
        igual('recomendar celular: sin ventanita extra', m.modal, false);
        igual('recomendar celular: sin dejar la página en blanco', m.pagina, true);
    } finally {
        await movil.close();
    }
}

/**
 * Instalar en el celular: es lo primero que enseña el recorrido, con los
 * pasos de cada plataforma, y la app tiene lo que los sistemas piden para
 * ponerla en la pantalla de inicio con su ícono.
 */
async function probarInstalacion(navegador) {
    const UA = {
        iphone: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
        android: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36'
    };
    const abrir = async (opciones = {}, antes) => {
        const contexto = await navegador.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, ...opciones });
        if (antes) await contexto.addInitScript(antes);
        const page = await contexto.newPage();
        const errores = [];
        page.on('pageerror', e => errores.push(e.message));
        await page.goto(`http://localhost:${PUERTO}/`, { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => typeof iniciarTour === 'function' && typeof instalarApp === 'function' &&
            typeof db !== 'undefined' && !!db, { timeout: 15000 });
        await page.evaluate(() => { try { localStorage.setItem('tour_bienvenida_visto', '1'); } catch (e) {} document.getElementById('tour-oferta')?.remove(); });
        return { contexto, page, errores };
    };
    // El segundo paso del primer recorrido (el primero tras la bienvenida).
    const pasoInstalar = (page) => page.evaluate(async () => {
        await iniciarTour('primerosPasos');
        await new Promise(res => setTimeout(res, 300));
        pasoTour(1);
        await new Promise(res => setTimeout(res, 500));
        const t = document.querySelector('.tour-tarjeta');
        const r = { titulo: t?.querySelector('.tour-titulo')?.textContent || '', texto: t?.textContent || '',
            progreso: t?.querySelector('.tour-progreso')?.textContent || '' };
        terminarTour();
        return r;
    });

    // Lo que piden Android/Chrome y el iPhone.
    let { contexto, page, errores } = await abrir();
    const manifiesto = await page.evaluate(async () => {
        const href = document.querySelector('link[rel="manifest"]').href;
        const m = await (await fetch(href)).json();
        const cargan = async (src) => {
            const img = new Image();
            img.src = new URL(src, href).href;
            try { await img.decode(); return [img.naturalWidth, img.naturalHeight]; } catch (e) { return null; }
        };
        const apple = document.querySelector('link[rel="apple-touch-icon"]');
        return {
            nombre: m.short_name, display: m.display, inicio: m.start_url, alcance: m.scope,
            i192: await cargan(m.icons.find(i => i.sizes === '192x192').src),
            i512: await cargan(m.icons.find(i => i.sizes === '512x512' && i.purpose === 'any').src),
            maskable: !!m.icons.find(i => i.purpose === 'maskable'),
            apple: apple ? await cargan(apple.getAttribute('href')) : null,
            titulo: document.querySelector('meta[name="apple-mobile-web-app-title"]')?.content
        };
    });
    igual('instalar: el manifiesto la abre como app a pantalla completa', [manifiesto.display, manifiesto.alcance], ['standalone', '/docs/']);
    verificar('instalar: arranca dentro de la app', manifiesto.inicio.startsWith('/docs/'), manifiesto.inicio);
    igual('instalar: ícono de 192 px para Android', manifiesto.i192, [192, 192]);
    igual('instalar: ícono de 512 px para Android', manifiesto.i512, [512, 512]);
    igual('instalar: ícono adaptable (maskable)', manifiesto.maskable, true);
    igual('instalar: ícono para la pantalla de inicio del iPhone', manifiesto.apple, [180, 180]);
    igual('instalar: nombre corto bajo el ícono', manifiesto.titulo, 'TSJ Filing');

    // Instalación nativa (Android/Chrome): el botón abre la ventana del navegador.
    const nativo = await page.evaluate(async () => {
        let pedida = false;
        const evento = new Event('beforeinstallprompt');
        evento.prompt = () => { pedida = true; };
        evento.userChoice = Promise.resolve({ outcome: 'accepted' });
        window.dispatchEvent(evento);
        await iniciarTour('instalar');
        await new Promise(res => setTimeout(res, 300));
        const boton = [...document.querySelectorAll('.tour-tarjeta button')].find(b => /Instalar la app/.test(b.textContent));
        boton?.click();
        await new Promise(res => setTimeout(res, 100));
        terminarTour();
        return { boton: !!boton, pedida };
    });
    igual('instalar: con Chrome, un botón "Instalar la app"', nativo.boton, true);
    igual('instalar: que abre la ventana de instalación del navegador', nativo.pedida, true);
    // El botón del menú abre las instrucciones sin dejar la página en blanco.
    const menu = await page.evaluate(async () => {
        document.getElementById('menuToggle').click();
        await new Promise(res => setTimeout(res, 100));
        const boton = document.querySelector('#mobileNav .nav-instalar');
        const visible = !!boton && boton.getBoundingClientRect().height > 0;
        boton.click();
        await new Promise(res => setTimeout(res, 150));
        const r = { visible, modal: !!document.getElementById('modal-instalar'),
            pagina: !!document.querySelector('.page.active') };
        cerrarModalInstalar();
        return r;
    });
    igual('instalar: está en el menú del celular', menu.visible, true);
    igual('instalar: el menú abre las instrucciones', menu.modal, true);
    igual('instalar: sin dejar la página en blanco', menu.pagina, true);
    igual('instalar: sin errores de JavaScript', errores, []);
    await contexto.close();

    // iPhone: los pasos de Safari, justo después de la bienvenida.
    ({ contexto, page, errores } = await abrir({ userAgent: UA.iphone }));
    const ios = await pasoInstalar(page);
    verificar('instalar iPhone: es lo primero tras la bienvenida', /Antes que nada/.test(ios.titulo) && /2 de/.test(ios.progreso), `${ios.titulo} · ${ios.progreso}`);
    verificar('instalar iPhone: enseña Compartir → Agregar a pantalla de inicio',
        /Compartir/.test(ios.texto) && /Agregar a pantalla de inicio/.test(ios.texto), ios.texto);
    await contexto.close();

    // Android sin ventana nativa: el menú ⋮.
    ({ contexto, page, errores } = await abrir({ userAgent: UA.android }));
    const android = await pasoInstalar(page);
    verificar('instalar Android: enseña Instalar app desde el menú',
        /Instalar app/.test(android.texto) && /Agregar a pantalla principal/.test(android.texto), android.texto);
    await contexto.close();

    // Ya instalada: el paso se salta y el botón del menú desaparece.
    ({ contexto, page, errores } = await abrir({ userAgent: UA.iphone },
        () => Object.defineProperty(navigator, 'standalone', { get: () => true })));
    const yaInstalada = await pasoInstalar(page);
    igual('instalar: si ya está instalada, el recorrido no lo pide', /Antes que nada/.test(yaInstalada.titulo), false);
    igual('instalar: y el menú ya no lo ofrece', await page.evaluate(() =>
        getComputedStyle(document.querySelector('#mobileNav .nav-instalar')).display), 'none');
    await contexto.close();
}

/**
 * Recorrido guiado: se ofrece (no se impone) a quien llega sin expedientes,
 * no se repite, y cada paso señala un elemento que existe.
 */
async function probarRecorridoGuiado(navegador) {
    const contexto = await navegador.newContext({ viewport: { width: 1400, height: 900 } });
    const page = await contexto.newPage();
    const errores = [];
    page.on('pageerror', e => errores.push(e.message));
    try {
        await page.goto(`http://localhost:${PUERTO}/`, { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => typeof iniciarTour === 'function' && typeof db !== 'undefined' && !!db, { timeout: 15000 });
        const oferta = await page.waitForSelector('#tour-oferta', { timeout: 6000 }).then(() => true).catch(() => false);
        igual('recorrido: se ofrece a quien llega por primera vez', oferta, true);
        const r = await page.evaluate(async () => {
            const pausa = (ms) => new Promise(res => setTimeout(res, ms));
            const out = {};
            const o = document.getElementById('tour-oferta').getBoundingClientRect();
            const fabs = ['voz-fab', 'fab-feedback', 'tour-fab'].map(id => document.getElementById(id)?.getBoundingClientRect()).filter(Boolean);
            out.noTapaBotones = fabs.every(f => o.right <= f.left || o.left >= f.right || o.bottom <= f.top || o.top >= f.bottom);
            out.sinOscurecer = !document.querySelector('.tour-resaltado');
            [...document.querySelectorAll('#tour-oferta button')].find(b => /Ahora no/.test(b.textContent)).click();
            await pausa(100);
            out.cierra = !document.getElementById('tour-oferta');
            out.recuerda = localStorage.getItem('tour_bienvenida_visto') === '1';

            // El botón 🧭 abre los recorridos, por grupos.
            document.getElementById('tour-fab').click();
            await pausa(100);
            out.menu = [...document.querySelectorAll('#tour-menu button')].length;
            out.grupos = [...document.querySelectorAll('#tour-menu .tour-menu-grupo')].map(g => g.textContent);
            document.body.click();
            await pausa(50);
            out.menuCierra = !document.getElementById('tour-menu');

            // Un paso se arma solo cuando el anterior terminó de armarse.
            const titulo = () => document.querySelector('.tour-tarjeta .tour-titulo')?.textContent || '';
            const esperarOtro = async (antes) => {
                for (let t = 0; t < 60 && document.querySelector('.tour-tarjeta') && titulo() === antes; t++) await pausa(100);
                await pausa(300);   // el resaltado se desliza 0.2 s hasta su lugar
            };

            // Cada recorrido, paso por paso: el elemento señalado existe, la
            // tarjeta no lo tapa y la cuenta "n de m" no incluye los que se saltan.
            out.sinObjetivo = [];
            out.tapados = [];
            out.cuentas = [];
            out.pasos = 0;
            for (const [clave, rec] of Object.entries(RECORRIDOS_TOUR)) {
                await iniciarTour(clave);
                await esperarOtro('');
                let vistos = 0, total = 0;
                for (let i = 0; i < rec.pasos.length; i++) {
                    const tarjeta = document.querySelector('.tour-tarjeta');
                    if (!tarjeta) break;
                    const paso = rec.pasos.find(p => tarjeta.querySelector('.tour-titulo')?.textContent === p.titulo);
                    if (paso && paso.objetivo && tarjeta.classList.contains('centrada')) out.sinObjetivo.push(`${clave}: ${paso.titulo}`);
                    const r = document.querySelector('.tour-resaltado');
                    if (r && !r.classList.contains('sin-objetivo')) {
                        const a = tarjeta.getBoundingClientRect(), b = r.getBoundingClientRect();
                        if (!(a.right <= b.left || a.left >= b.right || a.bottom <= b.top || a.top >= b.bottom)) out.tapados.push(`${clave}: ${paso && paso.titulo}`);
                    }
                    const m = /(\d+) de (\d+)/.exec(tarjeta.querySelector('.tour-progreso')?.textContent || '');
                    vistos++;
                    total = m ? +m[2] : 0;
                    if (!m || +m[1] !== vistos) out.cuentas.push(`${clave}: paso ${vistos} dice "${m && m[0]}"`);
                    out.pasos++;
                    const sig = tarjeta.querySelector('.tour-siguiente');
                    if (/Terminar/.test(sig.textContent)) { sig.click(); break; }
                    const antes = titulo();
                    sig.click();
                    await esperarOtro(antes);
                }
                if (total && total !== vistos) out.cuentas.push(`${clave}: se vieron ${vistos} y decía ${total}`);
                await pausa(150);
                if (document.querySelector('.tour-tarjeta')) terminarTour();
            }

            // Lo completado queda marcado en el menú; el de la página abierta, primero.
            navegarA('laboral');
            await pausa(200);
            document.getElementById('tour-fab').click();
            await pausa(100);
            const botones = [...document.querySelectorAll('#tour-menu button')];
            out.primeroEsDeLaPagina = /En esta página/.test(botones[0]?.textContent || '') && /Calculadora/.test(botones[0]?.textContent || '');
            out.marcados = document.querySelectorAll('#tour-menu .tour-hecho').length;
            cerrarMenuTour();

            // Dos clics seguidos en "Siguiente" avanzan un paso, no dos ni en desorden.
            await iniciarTour('agenda');
            await esperarOtro('');
            const primero = titulo();
            pasoTour(1); pasoTour(1);
            await esperarOtro(primero);
            await pausa(400);
            out.dobleClic = titulo();
            terminarTour();

            // Estrados laborales: señala dentro de su ventana y la cierra al terminar.
            await iniciarTour('laborales');
            await esperarOtro('');
            pasoTour(1);
            await esperarOtro('El Tribunal de Conciliación y Arbitraje y las Juntas');
            out.laboralesVentana = !!document.querySelector('#modal-overlay.active .estl') &&
                !document.querySelector('.tour-tarjeta').classList.contains('centrada');
            terminarTour();
            await pausa(100);
            out.laboralesCierra = !document.querySelector('#modal-overlay.active');

            // Durante el recorrido la página se sigue usando y Esc lo cierra.
            await iniciarTour('laboral');
            await pausa(400);
            const campo = document.getElementById('lab-ingreso');
            const c = campo.getBoundingClientRect();
            const debajo = document.elementFromPoint(c.left + c.width / 2, c.top + c.height / 2);
            out.noBloquea = debajo === campo || campo.contains(debajo);
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
            await pausa(100);
            out.escCierra = !document.querySelector('.tour-tarjeta') && !document.querySelector('.tour-resaltado');
            return out;
        });
        igual('recorrido: la oferta no tapa los botones flotantes', r.noTapaBotones, true);
        igual('recorrido: ofrecer no oscurece la pantalla', r.sinOscurecer, true);
        igual('recorrido: "Ahora no" la cierra', r.cierra, true);
        igual('recorrido: y se recuerda', r.recuerda, true);
        igual('recorrido: el botón 🧭 lista los recorridos', r.menu, 16);
        igual('recorrido: agrupados', r.grupos, ['Para empezar', 'Tu despacho', 'Tribunales', 'Herramientas', 'La app']);
        igual('recorrido: el menú se cierra al tocar fuera', r.menuCierra, true);
        igual('recorrido: cada paso señala un elemento que existe', r.sinObjetivo, []);
        igual('recorrido: la tarjeta no tapa lo que señala', r.tapados, []);
        igual('recorrido: "n de m" cuenta solo los pasos que se ven', r.cuentas, []);
        verificar('recorrido: se recorren todos los pasos', r.pasos >= 60, String(r.pasos));
        igual('recorrido: el de la página abierta va primero en el menú', r.primeroEsDeLaPagina, true);
        igual('recorrido: los terminados quedan marcados con ✓', r.marcados, 16);
        igual('recorrido: dos clics seguidos avanzan un solo paso', r.dobleClic, 'Audiencias, vencimientos y recordatorios');
        igual('recorrido: estrados laborales señala dentro de su ventana', r.laboralesVentana, true);
        igual('recorrido: y la cierra al terminar', r.laboralesCierra, true);
        igual('recorrido: no bloquea la página', r.noBloquea, true);
        igual('recorrido: Esc lo cierra', r.escCierra, true);

        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForTimeout(3000);
        igual('recorrido: no se vuelve a ofrecer', await page.evaluate(() => !!document.getElementById('tour-oferta')), false);
        // Una vez al día como máximo: el mismo día, ni con ?tour=1.
        await page.goto(`http://localhost:${PUERTO}/?tour=1`, { waitUntil: 'domcontentloaded' });
        const mismoDia = await page.waitForSelector('#tour-oferta', { timeout: 4000 }).then(() => true).catch(() => false);
        igual('recorrido: el mismo día no se vuelve a ofrecer, ni con ?tour=1', mismoDia, false);
        // Al día siguiente, ?tour=1 (desde las páginas públicas) sí lo ofrece.
        await page.evaluate(() => localStorage.setItem('tour_oferta_dia', '2000-01-01'));
        await page.goto(`http://localhost:${PUERTO}/?tour=1`, { waitUntil: 'domcontentloaded' });
        const pedido = await page.waitForSelector('#tour-oferta', { timeout: 6000 }).then(() => true).catch(() => false);
        igual('recorrido: otro día, ?tour=1 (desde las páginas públicas) lo ofrece de nuevo', pedido, true);
        igual('recorrido: y anota que hoy ya se ofreció', await page.evaluate(() => localStorage.getItem('tour_oferta_dia') !== '2000-01-01'), true);
        await page.goto(`http://localhost:${PUERTO}/#laboral`, { waitUntil: 'domcontentloaded' });
        await page.waitForTimeout(1200);
        igual('enlace directo: #laboral abre la calculadora',
            await page.evaluate(() => document.getElementById('page-laboral').classList.contains('active')), true);
        igual('recorrido: sin errores de JavaScript', errores, []);
    } finally {
        await contexto.close();
    }
    await probarRecorridosEnCelular(navegador);
}

/**
 * En el celular la pantalla es angosta y lo que se señala suele ser más alto
 * que ella: cada paso de cada recorrido debe encontrar su elemento y la
 * tarjeta no debe taparlo.
 */
async function probarRecorridosEnCelular(navegador) {
    const contexto = await navegador.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const page = await contexto.newPage();
    const errores = [];
    page.on('pageerror', e => errores.push(e.message));
    try {
        await page.goto(`http://localhost:${PUERTO}/`, { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => typeof iniciarTour === 'function' && typeof db !== 'undefined' && !!db, { timeout: 15000 });
        await page.evaluate(() => localStorage.setItem('tour_bienvenida_visto', '1'));
        await page.waitForTimeout(2200);
        const r = await page.evaluate(async () => {
            const pausa = (ms) => new Promise(res => setTimeout(res, ms));
            const titulo = () => document.querySelector('.tour-tarjeta .tour-titulo')?.textContent || '';
            const esperarOtro = async (antes) => {
                for (let t = 0; t < 60 && document.querySelector('.tour-tarjeta') && titulo() === antes; t++) await pausa(100);
                await pausa(300);
            };
            const out = { sinObjetivo: [], tapados: [], fuera: [], pasos: 0 };
            const vw = document.documentElement.clientWidth, vh = window.innerHeight;
            for (const [clave, rec] of Object.entries(RECORRIDOS_TOUR)) {
                await iniciarTour(clave);
                await esperarOtro('');
                for (let i = 0; i < rec.pasos.length; i++) {
                    const tarjeta = document.querySelector('.tour-tarjeta');
                    if (!tarjeta) break;
                    const paso = rec.pasos.find(p => tarjeta.querySelector('.tour-titulo')?.textContent === p.titulo);
                    if (paso && paso.objetivo && tarjeta.classList.contains('centrada')) out.sinObjetivo.push(`${clave}: ${paso.titulo}`);
                    const a = tarjeta.getBoundingClientRect();
                    if (a.left < 0 || a.top < 0 || a.right > vw + 1 || a.bottom > vh + 1) out.fuera.push(`${clave}: ${paso && paso.titulo}`);
                    const r = document.querySelector('.tour-resaltado');
                    if (r && !r.classList.contains('sin-objetivo')) {
                        const b = r.getBoundingClientRect();
                        // Lo que mide más que la pantalla se tapa por fuerza: basta con que se vea su parte de arriba.
                        const cabe = b.height + a.height + 24 <= vh;
                        if (cabe && !(a.right <= b.left || a.left >= b.right || a.bottom <= b.top || a.top >= b.bottom)) out.tapados.push(`${clave}: ${paso && paso.titulo}`);
                    }
                    out.pasos++;
                    const sig = tarjeta.querySelector('.tour-siguiente');
                    if (/Terminar/.test(sig.textContent)) { sig.click(); break; }
                    const antes = titulo();
                    sig.click();
                    await esperarOtro(antes);
                }
                await pausa(150);
                if (document.querySelector('.tour-tarjeta')) terminarTour();
            }
            return out;
        });
        igual('recorrido en el celular: cada paso señala un elemento que existe', r.sinObjetivo, []);
        igual('recorrido en el celular: la tarjeta no tapa lo que señala', r.tapados, []);
        igual('recorrido en el celular: la tarjeta cabe en la pantalla', r.fuera, []);
        verificar('recorrido en el celular: se recorren todos los pasos', r.pasos >= 60, String(r.pasos));
        igual('recorrido en el celular: sin errores de JavaScript', errores, []);
    } finally {
        await contexto.close();
    }
}

/** Páginas públicas: se ven, la calculadora calcula y llevan a la app. */
async function probarSitioPublico(navegador) {
    const servidor = await servidorEstatico(PUERTO + 1, __dirname);
    const contexto = await navegador.newContext({ viewport: { width: 1300, height: 900 } });
    const page = await contexto.newPage();
    const errores = [];
    page.on('pageerror', e => errores.push(e.message));
    try {
        for (const ruta of ['/', '/estrados-tsj-quintana-roo/', '/expedientes-pjf-quintana-roo/', '/calculadora-finiquito-liquidacion/', '/calculadora-declaracion-uso-renovacion-marca/']) {
            const resp = await page.goto(`http://localhost:${PUERTO + 1}${ruta}`, { waitUntil: 'load' });
            const r = await page.evaluate(() => ({
                h1: document.querySelector('h1')?.textContent || '',
                estilos: getComputedStyle(document.querySelector('.sitio-header')).position === 'sticky',
                cta: [...document.querySelectorAll('a[href^="/docs/"]')].length,
                ancho: document.documentElement.scrollWidth <= window.innerWidth
            }));
            igual(`sitio ${ruta}: responde`, resp.status(), 200);
            verificar(`sitio ${ruta}: tiene título principal`, r.h1.length > 10, r.h1);
            igual(`sitio ${ruta}: con sus estilos`, r.estilos, true);
            verificar(`sitio ${ruta}: invita a abrir la app`, r.cta >= 2, String(r.cta));
            igual(`sitio ${ruta}: botón para recomendar por WhatsApp`,
                await page.evaluate(() => /^https:\/\/wa\.me\/\?text=.*utm_source%3Drecomendacion/.test(document.querySelector('.sitio-recomendar')?.href || '')), true);
            igual(`sitio ${ruta}: sin desbordarse a lo ancho`, r.ancho, true);
        }
        // La calculadora pública calcula de verdad.
        await page.goto(`http://localhost:${PUERTO + 1}/calculadora-finiquito-liquidacion/`, { waitUntil: 'load' });
        const calc = await page.evaluate(async () => {
            const fijar = (id, v) => { const el = document.getElementById(id); el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); };
            fijar('lab-ingreso', '2020-01-15'); fijar('lab-baja', '2026-09-26'); fijar('lab-salario', '15000');
            await new Promise(res => setTimeout(res, 100));
            const esperado = CalculadoraLaboral.calcular({ supuesto: 'despidoInjustificado', fechaIngreso: '2020-01-15',
                fechaBaja: '2026-09-26', salario: 15000, periodo: 'mensual', calcularISR: true });
            return {
                total: document.getElementById('lab-total-bruto')?.textContent,
                esperado: CalculadoraLaboral.dinero(esperado.totales.bruto),
                guardar: !!document.querySelector('#lab-acciones a[href*="/docs/"]')
            };
        });
        igual('sitio calculadora: calcula igual que la app', calc.total, calc.esperado);
        igual('sitio calculadora: guardar lleva a la app', calc.guardar, true);
        // La de plazos de marca: con la fecha de otorgamiento, los plazos al momento.
        await page.goto(`http://localhost:${PUERTO + 1}/calculadora-declaracion-uso-renovacion-marca/`, { waitUntil: 'load' });
        const marca = await page.evaluate(async () => {
            const antes = document.getElementById('pm-resultado').textContent;
            const d = new Date(); d.setFullYear(d.getFullYear() - 3); d.setDate(d.getDate() - 10);
            const iso = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
            const el = document.getElementById('pm-concesion');
            el.value = iso; el.dispatchEvent(new Event('input', { bubbles: true }));
            await new Promise(res => setTimeout(res, 100));
            const plazos = [...document.querySelectorAll('#pm-resultado .pm-plazo')].map(li => li.querySelector('strong').textContent + ': ' + li.querySelector('.pm-estado').textContent);
            const ayuda = document.querySelector('#pm-resultado a[data-medir="servicio_sitio"]');
            return {
                antes, plazos,
                ayuda: ayuda ? decodeURIComponent(ayuda.getAttribute('href')) : '',
                motorIgual: JSON.stringify(calcularPlazosMarca({ concesion: iso }).plazos.map(p => p.desde)) ===
                    JSON.stringify(CARTERA_MARCAS.plazosDe({ registro: '1', estatus: 'REGISTRADA', fechaConcesion: iso }, CARTERA_MARCAS.hoyTexto()).map(p => p.desde))
            };
        });
        verificar('sitio plazos de marca: antes de escribir, pide la fecha', /Escribe la fecha en que se otorgó el registro/.test(marca.antes), marca.antes);
        igual('sitio plazos de marca: declaración de uso en curso, renovación y gracia por venir', marca.plazos,
            ['Declaración de uso: En curso', 'Renovación: Por venir', 'Renovación con periodo de gracia: Por venir']);
        verificar('sitio plazos de marca: ofrece la ayuda de Empírica por WhatsApp', /^https:\/\/wa\.me\/\d+\?text=Hola, Empírica Legal Lab\. Usé la calculadora de plazos de marca: la declaración de uso/.test(marca.ayuda), marca.ayuda);
        igual('sitio plazos de marca: calcula con el mismo motor que la cartera de la app', marca.motorIgual, true);
        // En el celular tampoco se desborda.
        await page.setViewportSize({ width: 390, height: 844 });
        for (const ruta of ['/', '/calculadora-finiquito-liquidacion/', '/calculadora-declaracion-uso-renovacion-marca/']) {
            await page.goto(`http://localhost:${PUERTO + 1}${ruta}`, { waitUntil: 'load' });
            igual(`sitio ${ruta} en celular: sin desbordarse`,
                await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
        }
        igual('sitio: sin errores de JavaScript', errores, []);
    } finally {
        await contexto.close();
        servidor.close();
    }
}

/**
 * Sin internet: con la app ya visitada una vez, cortar la red y recargar
 * debe abrirla igual, con los datos guardados y el aviso de sin conexión.
 */
async function probarSinConexion(navegador) {
    const contexto = await navegador.newContext({ viewport: { width: 1400, height: 900 } });
    const page = await contexto.newPage();
    const errores = [];
    page.on('pageerror', e => errores.push(e.message));
    try {
        await page.goto(`http://localhost:${PUERTO}/`, { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => typeof crearExpedienteCore === 'function' && typeof db !== 'undefined' && !!db,
            { timeout: 15000 });
        const listo = await page.evaluate(async () => {
            const reg = await Promise.race([
                navigator.serviceWorker.ready,
                new Promise(res => setTimeout(() => res(null), 10000))
            ]);
            return !!reg;
        });
        igual('sin conexión: el service worker se instala', listo, true);
        // Que controle la página (la primera visita la controla tras activarse).
        await page.waitForFunction(() => !!navigator.serviceWorker.controller, { timeout: 10000 }).catch(() => {});
        await page.evaluate(() => crearExpedienteCore({ numero: '404/2026', institucion: 'TSJ',
            juzgado: 'JUZGADO PRIMERO CIVIL CANCUN', comentario: 'Guardado antes de perder la señal' }));
        await page.waitForTimeout(500);

        await contexto.setOffline(true);
        await page.reload({ waitUntil: 'domcontentloaded' });
        const abre = await page.waitForFunction(() => typeof navegarA === 'function' && typeof db !== 'undefined' && !!db,
            { timeout: 15000 }).then(() => true).catch(() => false);
        igual('sin conexión: la app abre sin internet', abre, true);
        if (!abre) return;
        await page.waitForTimeout(800);
        const r = await page.evaluate(async () => {
            navegarA('expedientes');
            await new Promise(res => setTimeout(res, 400));
            const titulos = [...document.querySelectorAll('#lista-expedientes .expediente-titulo')].map(h => h.textContent);
            const aviso = document.getElementById('aviso-sin-conexion');
            navegarA('laboral');
            await new Promise(res => setTimeout(res, 300));
            document.getElementById('lab-ingreso').value = '2024-01-01';
            document.getElementById('lab-baja').value = '2026-01-01';
            document.getElementById('lab-salario').value = '9000';
            const calc = recalcularLaboral();
            return {
                datos: titulos.includes('404/2026'),
                aviso: !!aviso && !aviso.hidden && getComputedStyle(aviso).display !== 'none' && aviso.getBoundingClientRect().height > 0,
                estilos: getComputedStyle(document.querySelector('.card')).borderRadius !== '0px',
                calculadora: calc.ok && calc.totales.bruto > 0,
                cierra: (() => { aviso.querySelector('.aviso-cerrar').click(); return aviso.hidden; })()
            };
        });
        igual('sin conexión: los expedientes guardados siguen ahí', r.datos, true);
        igual('sin conexión: avisa que no hay internet', r.aviso, true);
        igual('sin conexión: con sus estilos', r.estilos, true);
        igual('sin conexión: la calculadora laboral funciona', r.calculadora, true);
        igual('sin conexión: el aviso se puede cerrar', r.cierra, true);

        await contexto.setOffline(false);
        await page.evaluate(() => window.dispatchEvent(new Event('online')));
        await page.waitForTimeout(300);
        igual('sin conexión: el aviso se quita al volver la red',
            await page.evaluate(() => document.getElementById('aviso-sin-conexion').hidden), true);
        igual('sin conexión: sin errores de JavaScript', errores, []);
    } finally {
        await contexto.close();
    }
}

/**
 * Datos con HTML malicioso (de una importación, de la sincronización o de la
 * IA que lee un acuerdo) se muestran como texto y no se ejecutan: título y
 * descripción de un evento, su color, el expediente escrito a mano en una
 * nota y el historial de cambios de un expediente.
 */
async function probarSinXSS(navegador) {
    const contexto = await navegador.newContext({ viewport: { width: 1400, height: 900 } });
    const page = await contexto.newPage();
    const errores = [];
    page.on('pageerror', e => errores.push(e.message));
    page.on('dialog', d => d.dismiss().catch(() => {}));
    try {
        await page.goto(`http://localhost:${PUERTO}/`, { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => typeof crearEventoCore === 'function' && typeof db !== 'undefined' && !!db,
            { timeout: 15000 });
        await page.waitForTimeout(600);
        const r = await page.evaluate(async () => {
            const pausa = (ms) => new Promise(res => setTimeout(res, ms));
            document.getElementById('tour-oferta')?.remove();
            window.__xss = [];
            const carga = (n) => `<img src=x onerror="window.__xss.push(${n})">`;
            const manana = new Date(); manana.setDate(manana.getDate() + 1); manana.setHours(10, 0, 0, 0);

            const id = await crearExpedienteCore({ numero: '777/2026', nombre: 'Prueba', institucion: 'TSJ',
                juzgado: 'JUZGADO PRIMERO CIVIL CANCUN', comentario: 'limpio' });
            await actualizarExpedienteCore(id, { comentario: carga(1) });
            await crearEventoCore({ titulo: 'Audiencia ' + carga(2), fechaInicio: manana.toISOString(), tipo: 'audiencia',
                descripcion: carga(3), expedienteTexto: carga(4), color: 'red;" onmouseover="window.__xss.push(5)' });
            await crearNotaCore({ titulo: 'Nota', contenido: 'x', expedienteTexto: carga(6), color: '#fff; background-image:url(x)' });

            const out = {};
            navegarA('inicio');
            await pausa(500);
            if (typeof cargarDashboard === 'function') await cargarDashboard();
            await pausa(300);
            const titulo = document.querySelector('#eventos-hoy .list-item-title');
            out.tituloEvento = titulo ? titulo.textContent : null;
            const item = document.querySelector('#eventos-hoy .list-item-with-tooltip');
            out.estiloEvento = item ? item.getAttribute('style') : null;
            item && item.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
            navegarA('calendario');
            await pausa(500);
            navegarA('notas');
            await pausa(500);
            const nota = document.querySelector('#page-notas .nota-card');
            out.expedienteNota = nota ? (nota.querySelector('.nota-expediente') || {}).textContent : null;
            out.fondoNota = nota ? nota.getAttribute('style') : null;
            await verHistorialExpediente(id);
            await pausa(500);
            out.historial = (document.querySelector('.cambio-nuevo') || {}).textContent || null;
            await pausa(300);
            out.ejecutados = window.__xss.slice();
            out.imagenesInyectadas = document.querySelectorAll('img[src="x"]').length;
            return out;
        });
        igual('sin XSS: ningún código inyectado se ejecutó', r.ejecutados, []);
        igual('sin XSS: ninguna etiqueta inyectada llegó al documento', r.imagenesInyectadas, 0);
        verificar('sin XSS: el título del evento se ve como texto', /Audiencia <img src=x onerror=/.test(r.tituloEvento || ''), r.tituloEvento);
        verificar('sin XSS: un color raro del evento no entra al atributo style', !/onmouseover|red;/.test(r.estiloEvento || '') && /#3788d8/i.test(r.estiloEvento || ''), r.estiloEvento);
        verificar('sin XSS: el expediente escrito a mano en la nota se ve como texto', /<img src=x onerror=/.test(r.expedienteNota || ''), r.expedienteNota);
        verificar('sin XSS: el color de la nota no admite CSS de más', !/url\(/.test(r.fondoNota || '') && /#fff3cd/i.test(r.fondoNota || ''), r.fondoNota);
        verificar('sin XSS: el historial muestra el valor como texto', /<img src=x onerror=/.test(r.historial || ''), r.historial);
        igual('sin XSS: sin errores de JavaScript', errores, []);
    } finally {
        await contexto.close();
    }
}

/**
 * Íconos propios en lugar de emojis (js/iconos.js). Recorre cada sección y
 * revisa que no quede un emoji a la vista, ni en títulos o etiquetas.
 */
async function probarIconosSinEmojis(navegador) {
    const contexto = await navegador.newContext({ viewport: { width: 1400, height: 900 } });
    const page = await contexto.newPage();
    const errores = [];
    page.on('pageerror', e => errores.push(e.message));
    try {
        await page.goto(`http://localhost:${PUERTO}/`, { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => typeof crearExpedienteCore === 'function' && typeof db !== 'undefined' && !!db && window.IconosEmoji,
            { timeout: 15000 });
        await page.waitForTimeout(600);
        const r = await page.evaluate(async () => {
            const pausa = (ms) => new Promise(res => setTimeout(res, ms));
            document.getElementById('tour-oferta')?.remove();
            await crearExpedienteCore({ numero: '1234/2026', nombre: 'Rosa Canul Pech', institucion: 'TSJ', juzgado: 'JUZGADO PRIMERO CIVIL CANCUN' });
            if (typeof cargarExpedientes === 'function') await cargarExpedientes();
            const emoji = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
            const out = { visibles: [], atributos: [] };
            for (const pg of ['inicio', 'expedientes', 'calendario', 'pendientes', 'notas', 'busqueda', 'pjf', 'laboral', 'impi', 'estadisticas', 'config']) {
                navegarA(pg);
                await pausa(400);
                const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
                let n;
                while ((n = w.nextNode())) {
                    const el = n.parentElement;
                    if (emoji.test(n.nodeValue) && el && el.offsetParent !== null && !el.closest('script, style')) out.visibles.push(`${pg}: ${n.nodeValue.trim().slice(0, 30)}`);
                }
                document.querySelectorAll('[title], [aria-label], [placeholder]').forEach(el => {
                    ['title', 'aria-label', 'placeholder'].forEach(a => { const v = el.getAttribute(a); if (v && emoji.test(v)) out.atributos.push(`${pg}: ${a}="${v.slice(0, 30)}"`); });
                });
            }
            // Lo que se agrega después también se convierte.
            const caja = document.createElement('div');
            caja.innerHTML = '<button type="button" title="📋 Copiar">📋 Copiar</button><select><option>⚖️ Juzgado</option></select>';
            document.body.appendChild(caja);
            await pausa(50);
            out.nuevoIcono = caja.querySelector('button use')?.getAttribute('href');
            out.nuevoTexto = caja.querySelector('button').textContent.trim();
            out.nuevoTitulo = caja.querySelector('button').title;
            out.opcion = caja.querySelector('option').textContent;
            caja.remove();
            return out;
        });
        igual('íconos: ningún emoji a la vista en las secciones', [...new Set(r.visibles)], []);
        igual('íconos: ni en títulos, etiquetas o textos de ayuda', [...new Set(r.atributos)], []);
        igual('íconos: lo que se pinta después también lleva su ícono', [r.nuevoIcono, r.nuevoTexto, r.nuevoTitulo], ['#i-portapapeles', 'Copiar', 'Copiar']);
        igual('íconos: en una opción de lista el emoji solo se quita', r.opcion, 'Juzgado');
        igual('íconos: sin errores de JavaScript', errores, []);
    } finally {
        await contexto.close();
    }
}

/**
 * Búsqueda global en juzgados específicos.
 *
 * Con el filtro "isla" solo se ven los 2 de Isla Mujeres, pero el título
 * "OTROS MUNICIPIOS (9)" marcaba los 9 del grupo; los 7 ocultos seguían
 * marcados y cada búsqueda abría 9 ventanas.
 */
async function probarBusquedaGlobalEspecificos(navegador) {
    const contexto = await navegador.newContext({ viewport: { width: 1400, height: 900 } });
    const page = await contexto.newPage();
    const errores = [];
    page.on('pageerror', e => errores.push(e.message));
    try {
        await page.goto(`http://localhost:${PUERTO}/`, { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => typeof ejecutarBusquedaGlobal === 'function' && typeof db !== 'undefined' && !!db,
            { timeout: 15000 });
        await page.waitForTimeout(600);
        await page.evaluate(() => {
            try { localStorage.setItem('tour_bienvenida_visto', '1'); } catch (e) {}
            document.getElementById('tour-oferta')?.remove();
            window.__abiertas = [];
            window.open = (u) => { window.__abiertas.push(u); return { focus() {} }; };
            window.confirm = (m) => { window.__confirmacion = m; return true; };
            navegarA('busqueda');
        });
        await page.waitForTimeout(300);
        const estado = () => page.evaluate(() => ({
            marcadas: document.querySelectorAll('.juzgado-global-cb:checked').length,
            resumen: document.getElementById('juzgados-global-resumen').textContent,
            boton: document.getElementById('btn-busqueda-global').textContent.trim()
        }));
        const buscar = async (valor) => {
            await page.fill('#busqueda-global-valor', valor);
            await page.evaluate(() => { window.__abiertas = []; });
            await page.click('#btn-busqueda-global');
            await page.waitForFunction(() => /búsqueda/.test(window.__confirmacion || ''), { timeout: 5000 });
            await page.waitForTimeout(2500);
            return page.evaluate(() => window.__abiertas.length);
        };

        await page.check('input[name="tipo-busqueda-global"][value="nombre"]');
        await page.selectOption('#busqueda-global-ambito', 'especificos');
        await page.fill('#filtro-juzgados-global', 'isla');
        await page.click('.juzgado-grupo:has-text("OTROS MUNICIPIOS") .juzgado-grupo-titulo');
        let e = await estado();
        igual('búsqueda global: el título del grupo marca solo los que se ven', e.marcadas, 2);
        igual('búsqueda global: el botón dice cuántos', e.boton, 'Buscar en 2 juzgados');
        igual('búsqueda global: la primera búsqueda abre 2', await buscar('Juan Pérez'), 2);
        verificar('búsqueda global: la confirmación nombra los juzgados',
            /ISLA MUJERES/.test(await page.evaluate(() => window.__confirmacion)));
        await page.evaluate(() => { window.__confirmacion = ''; });
        igual('búsqueda global: repetirla con otro nombre sigue abriendo 2', await buscar('María López'), 2);

        // Marcados que el filtro esconde: se avisa y se pueden quitar.
        await page.fill('#filtro-juzgados-global', '');
        await page.click('.juzgado-grupo:has-text("OTROS MUNICIPIOS") .juzgado-grupo-titulo');
        await page.fill('#filtro-juzgados-global', 'isla');
        e = await estado();
        verificar('búsqueda global: avisa de los marcados que no se ven', /7 no se ven por el filtro/.test(e.resumen), e.resumen);
        await page.click('#juzgados-global-resumen a');
        igual('búsqueda global: "Quitar todos" deja ninguno', (await estado()).marcadas, 0);
        igual('búsqueda global: sin errores de JavaScript', errores, []);
    } finally {
        await contexto.close();
    }
}

/**
 * El calendario y el asistente con el navegador en Cancún (UTC-5).
 *
 * Con el reloj en UTC —el de las máquinas de CI— los fallos de fechas no se
 * ven: el formulario de edición usaba la hora de Greenwich, y abrir una
 * audiencia de las 10:00 y guardarla sin tocar nada la movía a las 15:00.
 */
async function probarCalendarioEnCancun(navegador) {
    const contexto = await navegador.newContext({
        timezoneId: 'America/Cancun', locale: 'es-MX', viewport: { width: 1400, height: 900 }
    });
    const page = await contexto.newPage();
    const errores = [];
    page.on('pageerror', e => errores.push(e.message));

    try {
        await page.goto(`http://localhost:${PUERTO}/`, { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => typeof crearEventoCore === 'function' && typeof db !== 'undefined' && !!db,
            { timeout: 15000 });
        await page.waitForTimeout(800);

        // ---- El formulario de edición, en hora local ----
        const form = await page.evaluate(async () => {
            const r = {};
            const pausa = (ms) => new Promise(res => setTimeout(res, ms));
            const diez = new Date(2026, 9, 1, 10).toISOString();
            const veinte = new Date(2026, 9, 1, 20).toISOString();
            const id10 = await crearEventoCore({ titulo: 'A las diez', tipo: 'audiencia', fechaInicio: diez });
            const id20 = await crearEventoCore({ titulo: 'A las ocho de la noche', tipo: 'audiencia', fechaInicio: veinte });
            navegarA('calendario');

            for (const [id, clave, original] of [[id10, 'diez', diez], [id20, 'veinte', veinte]]) {
                await editarEvento(id);
                r[clave + 'Formulario'] = document.getElementById('evento-fecha').value;
                document.getElementById('evento-form').requestSubmit();   // sin tocar nada
                await pausa(400);
                r[clave + 'Intacto'] = (await obtenerEventos()).find(e => e.id === id).fechaInicio === original;
            }

            seleccionarDia(new Date(2026, 9, 5).getTime());
            await mostrarFormularioEvento();
            r.nuevo = document.getElementById('evento-fecha').value;
            r.diaSeleccionadoIntacto = diaSeleccionado.getHours() === 0;
            cerrarModal();

            await editarEvento(id10);
            document.getElementById('evento-fecha').value = '2026-10-08T11:15';
            document.getElementById('evento-form').requestSubmit();
            await pausa(400);
            r.cambiado = (await obtenerEventos()).find(e => e.id === id10).fechaInicio === new Date(2026, 9, 8, 11, 15).toISOString();
            return r;
        });
        igual('cancún: una audiencia de las 10:00 se abre a las 10:00', form.diezFormulario, '2026-10-01T10:00');
        igual('cancún: guardarla sin tocar nada no la mueve', form.diezIntacto, true);
        igual('cancún: una de las 20:00 se abre en su día, no en el siguiente', form.veinteFormulario, '2026-10-01T20:00');
        igual('cancún: y guardarla tampoco la cambia de día', form.veinteIntacto, true);
        igual('cancún: un evento nuevo propone las 9:00', form.nuevo, '2026-10-05T09:00');
        igual('cancún: abrir el formulario no altera el día seleccionado', form.diaSeleccionadoIntacto, true);
        igual('cancún: cambiar la fecha en el formulario la guarda tal cual', form.cambiado, true);

        // ---- Cambiar la fecha y sincronizar ya no la regresa ----
        const sync = await page.evaluate(async () => {
            const nueva = new Date(2026, 9, 19, 9).toISOString();
            const id = await crearEventoCore({ titulo: 'Audiencia sync', tipo: 'audiencia',
                fechaInicio: new Date(2026, 9, 12, 9).toISOString() });
            // La nube tiene la versión de antes del cambio.
            const nube = JSON.parse(JSON.stringify(await obtenerTodosLosDatos()));
            nube.metadata = { ultimaModificacion: Date.now(), dispositivo: 'otro', version: '2.0' };

            await actualizarEventoCore(id, { fechaInicio: nueva });

            const local = await obtenerTodosLosDatos();
            local.metadata = { ultimaModificacion: Date.now(), dispositivo: 'este', version: '2.0' };
            const fusion = fusionarDatos(local, nube);
            await aplicarDatosLocalmente(fusion);
            const aqui = (await obtenerEventos()).filter(e => e.titulo === 'Audiencia sync');

            // Una nube que ya arrastra el duplicado que dejaba el fallo: la
            // versión vieja y la nueva, con el mismo id.
            const sucia = JSON.parse(JSON.stringify(nube));
            sucia.eventos = sucia.eventos.concat(fusion.eventos.filter(e => e.titulo === 'Audiencia sync'));
            const otraVez = await obtenerTodosLosDatos();
            otraVez.metadata = local.metadata;
            const limpia = fusionarDatos(otraVez, sucia);
            await aplicarDatosLocalmente(limpia);
            const despues = (await obtenerEventos()).filter(e => e.titulo === 'Audiencia sync');
            return {
                aqui: aqui.length,
                fechaNueva: !!aqui[0] && aqui[0].fechaInicio === nueva,
                subeALaNube: fusion.eventos.filter(e => e.titulo === 'Audiencia sync').length,
                duplicadoLimpio: limpia.eventos.filter(e => e.titulo === 'Audiencia sync').length,
                sigueNueva: despues.length === 1 && despues[0].fechaInicio === nueva
            };
        });
        igual('sync: tras sincronizar sigue habiendo un solo evento', sync.aqui, 1);
        igual('sync: con la fecha nueva (antes volvía la vieja)', sync.fechaNueva, true);
        igual('sync: y a la nube sube uno solo', sync.subeALaNube, 1);
        igual('sync: el duplicado que ya estuviera en la nube se limpia', sync.duplicadoLimpio, 1);
        igual('sync: y la fecha sigue siendo la nueva', sync.sigueNueva, true);

        // ---- Google Calendar y meses ----
        const varios = await page.evaluate(async () => {
            const id = await crearEventoCore({ titulo: 'Para Google', tipo: 'otro',
                fechaInicio: new Date(2026, 9, 1, 20).toISOString(), todoElDia: true });
            const ev = await obtenerEvento(id);

            navegarA('calendario');
            fechaCalendario = new Date(2026, 9, 31);
            mesSiguiente();
            await new Promise(res => setTimeout(res, 250));
            const siguiente = document.getElementById('mes-actual').textContent;
            fechaCalendario = new Date(2026, 9, 31);
            mesAnterior();
            await new Promise(res => setTimeout(res, 250));
            const anterior = document.getElementById('mes-actual').textContent;

            return {
                obtenerEvento: !!ev && ev.id === id,
                urlGoogle: decodeURIComponent(GCAL.urlAgregarGCal(ev)),
                siguiente, anterior
            };
        });
        igual('google: obtenerEvento existe y devuelve el evento (sin él no se guardaba el id de Google)',
            varios.obtenerEvento, true);
        verificar('google: todo el día en su día local, hasta el siguiente',
            varios.urlGoogle.includes('dates=20261001/20261002'), varios.urlGoogle);
        igual('meses: desde el 31 de octubre, "siguiente" es noviembre', varios.siguiente, 'Noviembre 2026');
        igual('meses: y "anterior" es septiembre', varios.anterior, 'Septiembre 2026');

        // ---- Un pendiente no va al calendario ----
        const pend = await page.evaluate(async () => {
            const antes = (await obtenerEventos()).length;
            const idP = await crearPendienteCore({ titulo: 'Contestar demanda (UI)',
                fechaLimite: new Date(2026, 9, 5).toISOString(), todoElDia: true });
            await actualizarPendienteCore(idP, { prioridad: 'alta' });
            return { nuevos: (await obtenerEventos()).length - antes, eventoId: (await obtenerPendiente(idP)).eventoId };
        });
        igual('pendiente: con fecha no crea nada en el calendario', pend, { nuevos: 0, eventoId: null });

        // ---- El asistente de punta a punta, con el modelo simulado ----
        const voz = await page.evaluate(async () => {
            const r = {};
            const pausa = (ms) => new Promise(res => setTimeout(res, ms));
            const esperar = async (condicion, ms = 5000) => {
                const hasta = Date.now() + ms;
                while (Date.now() < hasta) { if (await condicion()) return true; await pausa(50); }
                return false;
            };
            const confirmacion = () => document.getElementById('voz-confirmacion');
            const confirmacionVisible = () => confirmacion() && confirmacion().style.display !== 'none';

            try { localStorage.setItem('voz_auto_escucha', '0'); } catch (e) { /* sin almacenamiento */ }
            await guardarConfig('ia_api_key', 'CLAVE-DE-PRUEBA');
            let respuesta = null;
            const historiales = [];
            window.llamarIA = async (_, opciones) => {
                historiales.push(JSON.parse(JSON.stringify((opciones && opciones.historial) || [])));
                return JSON.stringify(respuesta);
            };
            const abiertas = [];
            const openOriginal = window.open;
            window.open = (url, nombre) => { abiertas.push({ url, nombre }); return { focus() {} }; };

            const decir = async (texto, delModelo) => {
                respuesta = delModelo;
                const mensajes = document.querySelectorAll('#voz-chat .voz-msg').length;
                document.getElementById('voz-input').value = texto;
                document.getElementById('voz-enviar').click();
                // Hasta que conteste: con una confirmación o con un mensaje.
                await esperar(() => confirmacionVisible() || document.querySelectorAll('#voz-chat .voz-msg').length > mensajes + 1);
            };

            try {
                await VOZ.abrir();
                const tts = document.getElementById('voz-tts-toggle');
                if (tts && tts.querySelector('use[href="#i-sonido"]')) tts.click();

                // 1) La queja y el amparo directo: se confirma viendo la lista exacta.
                await decir('busca la queja y el amparo directo 486/2026 en el primer colegiado del 27', {
                    accion: 'buscar_pjf', faltan_datos: false, resumen: 'Buscar',
                    parametros: { numero: '486/2026', organismo: 'primer tribunal colegiado del 27 circuito',
                                  tiposAsunto: ['queja', 'amparo directo'] }
                });
                r.confirmaBusqueda = confirmacionVisible();
                r.listaBusqueda = [...document.querySelectorAll('#voz-confirmacion-texto li')].map(li => li.textContent);
                r.abiertasAntesDeConfirmar = abiertas.length;
                document.getElementById('voz-btn-confirmar').click();
                await esperar(() => abiertas.length >= 2, 3000);
                r.abiertas = abiertas.map(a => a.url);

                // 2) TSJ y PJF en la misma orden.
                abiertas.length = 0;
                await decir('busca el 123/2025 en el primero civil de Cancún y el amparo indirecto 45/2026 en el primero de distrito de Quintana Roo', {
                    accion: 'buscar_varios', faltan_datos: false, resumen: 'Buscar',
                    parametros: { busquedas: [
                        { accion: 'buscar_tsj', parametros: { valor: '123/2025', tipoBusqueda: 'numero', juzgado: 'JUZGADO PRIMERO CIVIL CANCUN' } },
                        { accion: 'buscar_pjf', parametros: { numero: '45/2026', organismo: 'juzgado primero de distrito en quintana roo', tiposAsunto: ['amparo indirecto'] } }
                    ] }
                });
                r.confirmaMixta = confirmacionVisible();
                document.getElementById('voz-btn-confirmar').click();
                await esperar(() => abiertas.length >= 2, 3000);
                r.mixtas = abiertas.map(a => a.url);

                // 3) Cambiar un evento: la confirmación dice el antes y el después.
                const id = await crearEventoCore({ titulo: 'Audiencia por voz', tipo: 'audiencia',
                    fechaInicio: new Date(2026, 9, 1, 10).toISOString(), descripcion: 'Sala 3' });
                await decir('cambia la audiencia por voz al viernes a las 12', {
                    accion: 'editar_evento', faltan_datos: false, resumen: 'Cambiar',
                    parametros: { ediciones: [{ eventoId: null, buscar: { texto: 'audiencia por voz' },
                        cambios: { fecha: '2026-10-02', hora: '12:00', descripcion: '' } }] }
                });
                r.textoConfirmacionEvento = document.getElementById('voz-confirmacion-texto').textContent;
                document.getElementById('voz-btn-confirmar').click();
                await pausa(600);
                const editado = await obtenerEvento(id);
                r.eventoMovido = editado.fechaInicio === new Date(2026, 9, 2, 12).toISOString();
                r.descripcionIntacta = editado.descripcion === 'Sala 3';

                // 4) Dos juntas el mismo día: se ofrecen para elegir.
                await crearEventoCore({ titulo: 'Junta A', tipo: 'otro', fechaInicio: new Date(2026, 9, 20, 9).toISOString() });
                const idB = await crearEventoCore({ titulo: 'Junta B', tipo: 'otro', fechaInicio: new Date(2026, 9, 20, 17).toISOString() });
                await decir('mueve la junta del 20 al 21', {
                    accion: 'editar_evento', faltan_datos: false, resumen: 'Mover',
                    parametros: { ediciones: [{ eventoId: null, buscar: { texto: 'junta', fecha: '2026-10-20' },
                        cambios: { fecha: '2026-10-21' } }] }
                });
                const filas = [...document.querySelectorAll('#voz-chat .voz-resultado')].filter(f => /Junta [AB]/.test(f.textContent));
                r.opciones = filas.length;
                const filaB = filas.find(f => /Junta B/.test(f.textContent));
                if (filaB) filaB.querySelector('button').click();
                await esperar(confirmacionVisible, 3000);
                r.confirmaLaElegida = /Junta B/.test(document.getElementById('voz-confirmacion-texto').textContent);
                document.getElementById('voz-btn-confirmar').click();
                await pausa(600);
                r.juntaB = (await obtenerEvento(idB)).fechaInicio === new Date(2026, 9, 21, 17).toISOString();

                // 5) Cálculo laboral: pide lo que falta, de uno en uno, y calcula.
                const ultimoMensaje = () => { const m = document.querySelectorAll('#voz-chat .voz-msg'); return m[m.length - 1].textContent; };
                await decir('calcula la liquidación de un trabajador que despidieron hoy', {
                    accion: 'calcular_laboral', faltan_datos: false, resumen: 'Calcular',
                    parametros: { supuesto: 'despidoInjustificado', fechaBaja: '2026-09-26' }
                });
                r.laboralPide1 = ultimoMensaje();
                await decir('entró el 15 de enero de 2020 y ganaba 15 mil', {
                    accion: 'calcular_laboral', faltan_datos: false, resumen: 'Calcular',
                    parametros: { supuesto: 'despidoInjustificado', fechaIngreso: '2020-01-15', fechaBaja: '2026-09-26', salario: '15,000' }
                });
                r.laboralHistorial = historiales[historiales.length - 1].map(t => t.content).join('\n');
                r.laboralPide2 = ultimoMensaje();
                await decir('al mes', {
                    accion: 'calcular_laboral', faltan_datos: false, resumen: 'Calcular',
                    parametros: { supuesto: 'despidoInjustificado', fechaIngreso: '2020-01-15', fechaBaja: '2026-09-26', salario: 15000, periodo: 'al mes' }
                });
                const esperado = CalculadoraLaboral.calcular({ supuesto: 'despidoInjustificado', fechaIngreso: '2020-01-15',
                    fechaBaja: '2026-09-26', salario: 15000, periodo: 'mensual' });
                r.laboralTotalEsperado = CalculadoraLaboral.dinero(esperado.totales.bruto);
                r.laboralResultado = ultimoMensaje();
                const botones = [...document.querySelectorAll('#voz-chat .voz-laboral-btns button')];
                r.laboralBotones = botones.map(b => b.textContent);
                const notasAntes = (await obtenerNotas()).length;
                botones.find(b => /Guardar/.test(b.textContent)).click();
                await esperar(async () => (await obtenerNotas()).length > notasAntes, 3000);
                const nota = (await obtenerNotas()).find(n => /TOTAL BRUTO/.test(n.contenido) && n.titulo.includes(r.laboralTotalEsperado));
                r.laboralNota = !!nota;
                if (nota) await eliminarNotaCore(nota.id);
                botones.find(b => /calculadora/.test(b.textContent)).click();
                await esperar(() => document.getElementById('page-laboral').classList.contains('active') &&
                    document.getElementById('lab-total-bruto')?.textContent === r.laboralTotalEsperado, 3000);
                r.laboralFormulario = [document.getElementById('lab-supuesto').value, document.getElementById('lab-ingreso').value,
                    document.getElementById('lab-salario').value, document.getElementById('lab-periodo').value,
                    document.getElementById('lab-total-bruto')?.textContent];
            } finally {
                window.open = openOriginal;
            }
            return r;
        });
        igual('voz: dos tipos de asunto piden confirmación', voz.confirmaBusqueda, true);
        igual('voz: enseñando las dos consultas', voz.listaBusqueda.length, 2);
        verificar('voz: con sus nombres', voz.listaBusqueda.some(t => /Queja 486\/2026/.test(t)) &&
            voz.listaBusqueda.some(t => /Amparo Directo 486\/2026/.test(t)), JSON.stringify(voz.listaBusqueda));
        igual('voz: nada se abre antes de confirmar', voz.abiertasAntesDeConfirmar, 0);
        igual('voz: al confirmar se abren las dos', voz.abiertas.length, 2);
        igual('voz: TSJ y PJF en una orden también se confirman', voz.confirmaMixta, true);
        verificar('voz: y se abren las dos, cada una en su portal',
            voz.mixtas.length === 2 && voz.mixtas.some(u => /tsjqroo/.test(u)) && voz.mixtas.some(u => /dgej\.cjf/.test(u)),
            JSON.stringify(voz.mixtas));
        verificar('voz: la confirmación del evento enseña el antes y el después en hora local',
            /1 de octubre( de 2026)?, 10:00 → viernes, 2 de octubre( de 2026)?, 12:00/.test(voz.textoConfirmacionEvento), voz.textoConfirmacionEvento);
        igual('voz: el evento queda donde se pidió', voz.eventoMovido, true);
        igual('voz: sin perder su descripción', voz.descripcionIntacta, true);
        igual('voz: con dos juntas ese día, ofrece las dos', voz.opciones, 2);
        igual('voz: al elegir una, confirma esa', voz.confirmaLaElegida, true);
        igual('voz: y mueve la elegida', voz.juntaB, true);
        verificar('voz laboral: sin fecha de ingreso, la pide', /¿En qué fecha entró a trabajar\?/.test(voz.laboralPide1), voz.laboralPide1);
        verificar('voz laboral: enseña lo que ya lleva', /Llevo: Despido injustificado/.test(voz.laboralPide1), voz.laboralPide1);
        verificar('voz laboral: el modelo ve la pregunta que se hizo', /En qué fecha entró a trabajar/.test(voz.laboralHistorial), voz.laboralHistorial);
        verificar('voz laboral: con salario sin periodo, pregunta cada cuándo', /\$15,000\.00 eran por día, por semana, por quincena o por mes/.test(voz.laboralPide2), voz.laboralPide2);
        verificar('voz laboral: completo, calcula con el motor', voz.laboralResultado.includes('Total bruto: ' + voz.laboralTotalEsperado), voz.laboralResultado);
        verificar('voz laboral: sugiere sumar el juicio', /cuántos meses duró/.test(voz.laboralResultado), voz.laboralResultado);
        igual('voz laboral: ofrece abrir, guardar y copiar', voz.laboralBotones.length, 3);
        igual('voz laboral: guardar crea la nota', voz.laboralNota, true);
        igual('voz laboral: abre la calculadora con los datos',
            voz.laboralFormulario, ['despidoInjustificado', '2020-01-15', '15000', 'mensual', voz.laboralTotalEsperado]);

        igual('cancún: la página no lanza errores de JavaScript', errores, []);
    } finally {
        await contexto.close();
    }
}

/**
 * Lo que da de alta la IA tiene que poder consultarse en su tribunal sin que
 * nadie teclee ids: el expediente federal con su órgano y su tipo de asunto,
 * el del TSJ con el nombre del catálogo. Antes la búsqueda pedía "ID de
 * Organismo" y un tipo de asunto en un selector que solo ofrecía "Otro" y no
 * dejaba escribir. Y los anuncios destacados se turnan al cambiar de pantalla.
 */
async function probarAltaConIAyConsulta(navegador) {
    const contexto = await navegador.newContext({ viewport: { width: 1400, height: 900 } });
    const page = await contexto.newPage();
    const errores = [];
    page.on('pageerror', e => errores.push(e.message));

    try {
        await page.goto(`http://localhost:${PUERTO}/`, { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => typeof guardarResultadosIA === 'function' && typeof db !== 'undefined' && !!db,
            { timeout: 15000 });
        await page.waitForTimeout(1200);   // los anuncios se pintan a los 500 ms

        // ---- Alta desde el análisis de un acuerdo ----
        const alta = await page.evaluate(async () => {
            const guardar = async (resultado) => {
                resultadosIAActuales = { expedienteId: null, expedienteTexto: null, fechas: [],
                    puntos_importantes: [], acciones_requeridas: [], montos: [], ...resultado };
                await guardarResultadosIA();
                return (await obtenerExpedientes()).find(e => e.numero === resultado.numero_expediente) || null;
            };
            return {
                federal: await guardar({ numero_expediente: '321/2026', institucion: 'PJF',
                    juzgado_origen: 'JUZGADO SEGUNDO DE DISTRITO EN EL ESTADO DE QUINTANA ROO, CON RESIDENCIA EN CANCÚN',
                    tipo_asunto: 'Juicio de Amparo Indirecto' }),
                colegiado: await guardar({ numero_expediente: '486/2026', institucion: 'PJF',
                    juzgado_origen: 'Primer Tribunal Colegiado del Vigésimo Séptimo Circuito', tipo_asunto: null }),
                estatal: await guardar({ numero_expediente: '654/2026', institucion: 'TSJ',
                    juzgado_origen: 'Juzgado Primero Civil de Primera Instancia del Distrito Judicial de Cancún, Quintana Roo' }),
                malEtiquetado: await guardar({ numero_expediente: '777/2026', institucion: 'TSJ',
                    juzgado_origen: 'Juzgado Tercero de Distrito en el Estado de Quintana Roo' }),
                sinOrgano: await guardar({ numero_expediente: '888/2026', institucion: 'PJF', juzgado_origen: null })
            };
        });

        const f = alta.federal || {};
        igual('alta IA: el federal queda con su órgano del catálogo', f.pjfOrgId, '790');
        igual('alta IA: y con el tipo de asunto que dice el acuerdo (Amparo Indirecto)', f.pjfTipoAsunto, '1');
        igual('alta IA: con el nombre oficial del órgano',
            f.juzgado, 'Juzgado Segundo de Distrito en el Estado de Quintana Roo');
        igual('alta IA: y en la categoría federal', f.categoria, 'PJF Federal');
        igual('alta IA: un colegiado sin tipo dicho queda como Amparo Directo',
            [alta.colegiado && alta.colegiado.pjfOrgId, alta.colegiado && alta.colegiado.pjfTipoAsunto], ['462', '10']);
        igual('alta IA: el del TSJ queda con el nombre del catálogo',
            alta.estatal && alta.estatal.juzgado, 'JUZGADO PRIMERO CIVIL CANCUN');
        igual('alta IA: y en su categoría', alta.estatal && alta.estatal.categoria, 'CANCÚN - Civil');
        igual('alta IA: un Juzgado de Distrito marcado como TSJ se guarda como federal',
            [alta.malEtiquetado && alta.malEtiquetado.institucion, alta.malEtiquetado && alta.malEtiquetado.pjfOrgId],
            ['PJF', '425']);
        igual('alta IA: sin órgano en el acuerdo no se inventa uno',
            [alta.sinOrgano && alta.sinOrgano.institucion, alta.sinOrgano && alta.sinOrgano.pjfOrgId],
            ['PJF', undefined]);

        // ---- Buscar en el PJF: directo, sin preguntar nada ----
        const consulta = await page.evaluate(async (idFederal) => {
            const abiertas = [];
            const openOriginal = window.open;
            window.open = (url) => { abiertas.push(url); return { focus() {} }; };
            try {
                await abrirBusquedaPJFGuardado(idFederal);
                const modalFederal = document.getElementById('modal-overlay').classList.contains('active');
                // Uno guardado antes de este arreglo, sin los datos: se deducen al buscarlo.
                const idViejo = await agregarExpediente({ numero: '15/2025', institucion: 'PJF', categoria: 'PJF Federal',
                    juzgado: 'Tercer Tribunal Colegiado del Vigésimo Séptimo Circuito, con residencia en Cancún, Quintana Roo',
                    comentario: 'Amparo en revisión contra la sentencia' });
                await abrirBusquedaPJFGuardado(idViejo);
                const modalViejo = document.getElementById('modal-overlay').classList.contains('active');
                return { abiertas, modalFederal, modalViejo, viejo: await obtenerExpediente(idViejo) };
            } finally {
                window.open = openOriginal;
            }
        }, f.id);

        igual('buscar PJF: no se abre ningún cuadro que pida datos', [consulta.modalFederal, consulta.modalViejo], [false, false]);
        verificar('buscar PJF: abre el portal con el órgano y el tipo de asunto guardados',
            /[?&]tipoasunto=1&organismo=790&expediente=321%2F2026/.test(consulta.abiertas[0] || ''), consulta.abiertas[0]);
        verificar('buscar PJF: uno viejo sin datos también abre directo, con lo deducido',
            /[?&]tipoasunto=11&organismo=1319&/.test(consulta.abiertas[1] || ''), consulta.abiertas[1]);
        igual('buscar PJF: y lo deducido se queda guardado',
            [consulta.viejo.pjfOrgId, consulta.viejo.pjfTipoAsunto], ['1319', '11']);
        verificar('buscar PJF: sin cambiarle el nombre que tenía',
            /con residencia en Cancún/.test(consulta.viejo.juzgado), consulta.viejo.juzgado);

        // ---- Cuando el nombre no basta: se elige de listas, no se teclean ids ----
        const selector = await page.evaluate(async (id) => {
            await abrirBusquedaPJFGuardado(id);
            const $ = (x) => document.getElementById(x);
            const visible = (x) => getComputedStyle($(x)).display !== 'none';
            const r = {
                modal: $('modal-overlay').classList.contains('active'),
                pideId: /ID de Organismo/i.test($('modal-body').textContent),
                organoEs: $('_pjf-pick-org') && $('_pjf-pick-org').tagName,
                circuito: $('_pjf-pick-circuito') && $('_pjf-pick-circuito').value,
                organos: [...$('_pjf-pick-org').options].map(o => o.value).filter(Boolean),
                tipoSinOrgano: $('_pjf-pick-tipo').disabled,
                manualSinOrgano: visible('_pjf-pick-manual-wrap')
            };
            $('_pjf-pick-org').value = '790';
            $('_pjf-pick-org').dispatchEvent(new Event('change'));
            const tipo = $('_pjf-pick-tipo');
            r.tipoSugerido = tipo.options[tipo.selectedIndex] && tipo.options[tipo.selectedIndex].text;
            r.manualConOrgano = visible('_pjf-pick-manual-wrap');
            tipo.value = '__manual__';
            tipo.dispatchEvent(new Event('change'));
            r.manualAlElegirOtro = visible('_pjf-pick-manual-wrap');
            tipo.value = '1';
            tipo.dispatchEvent(new Event('change'));

            const abiertas = [];
            const openOriginal = window.open;
            window.open = (url) => { abiertas.push(url); return { focus() {} }; };
            try { await _confirmarAbrirPJF(); } finally { window.open = openOriginal; }
            r.abiertas = abiertas;
            r.cerrado = !$('modal-overlay').classList.contains('active');
            r.guardado = await obtenerExpediente(id);
            return r;
        }, alta.sinOrgano.id);

        igual('selector: se abre solo cuando el nombre no basta', selector.modal, true);
        igual('selector: ya no pide el "ID de Organismo"', selector.pideId, false);
        igual('selector: el órgano se elige de una lista', selector.organoEs, 'SELECT');
        igual('selector: empezando por el circuito de Quintana Roo', selector.circuito, '54');
        verificar('selector: con los órganos de ese circuito',
            selector.organos.includes('790') && selector.organos.includes('462'), JSON.stringify(selector.organos));
        igual('selector: el tipo espera a que haya órgano', [selector.tipoSinOrgano, selector.manualSinOrgano], [true, false]);
        igual('selector: con el órgano, el tipo más probable ya viene elegido', selector.tipoSugerido, 'Amparo Indirecto');
        igual('selector: sin campo de id a la vista', selector.manualConOrgano, false);
        igual('selector: "Otro" sí deja escribir', selector.manualAlElegirOtro, true);
        verificar('selector: abre el portal con lo elegido',
            /[?&]tipoasunto=1&organismo=790&expediente=888%2F2026/.test(selector.abiertas[0] || ''), selector.abiertas[0]);
        igual('selector: y lo guarda, con el nombre del órgano en lugar de "Por determinar"',
            [selector.guardado.pjfOrgId, selector.guardado.pjfTipoAsunto, selector.guardado.juzgado],
            ['790', '1', 'Juzgado Segundo de Distrito en el Estado de Quintana Roo']);

        // ---- El fallo de "solo sale Otro y no deja escribir" ----
        // Un órgano que el catálogo no conoce no tiene tipos: "Otro" es la única
        // opción y viene ya elegida, así que el campo nunca aparecía.
        const soloOtro = await page.evaluate(async () => {
            const id = await agregarExpediente({ numero: '99/2026', institucion: 'PJF', categoria: 'PJF Federal',
                juzgado: 'Órgano de una importación', pjfOrgId: '987654' });
            await abrirBusquedaPJFGuardado(id);
            const tipo = document.getElementById('_pjf-pick-tipo');
            const r = {
                organo: document.getElementById('_pjf-pick-org').value,
                opciones: [...tipo.options].map(o => o.value),
                campoVisible: getComputedStyle(document.getElementById('_pjf-pick-manual-wrap')).display !== 'none'
            };
            document.getElementById('_pjf-pick-tipo-manual').value = '27';
            const abiertas = [];
            const openOriginal = window.open;
            window.open = (url) => { abiertas.push(url); return { focus() {} }; };
            try { await _confirmarAbrirPJF(); } finally { window.open = openOriginal; }
            r.abiertas = abiertas;
            return r;
        });
        igual('solo "Otro": se respeta el órgano guardado', soloOtro.organo, '987654');
        igual('solo "Otro": es la única opción', soloOtro.opciones, ['__manual__']);
        igual('solo "Otro": y el campo para escribirlo se ve sin tener que cambiar nada', soloOtro.campoVisible, true);
        verificar('solo "Otro": lo escrito llega al portal',
            /[?&]tipoasunto=27&organismo=987654&/.test(soloOtro.abiertas[0] || ''), soloOtro.abiertas[0]);

        // ---- El del TSJ, con su botón de estrados en la tarjeta ----
        const tarjeta = await page.evaluate(async (id) => {
            navegarA('expedientes');
            await cargarExpedientes();
            await new Promise(r => setTimeout(r, 400));
            const card = document.querySelector(`#lista-expedientes [data-id="${id}"]`);
            return { hay: !!card, estrados: !!card && /abrirEstradosExpediente\(/.test(card.innerHTML) };
        }, alta.estatal.id);
        igual('alta IA: el del TSJ sale en Expedientes con su botón de estrados', tarjeta, { hay: true, estrados: true });

        // ---- Anuncios: uno y otro, al cambiar de pantalla ----
        const anuncios = await page.evaluate(async () => {
            const pausa = (ms) => new Promise(r => setTimeout(r, ms));
            const visto = (pagina) => {
                const cuerpo = document.querySelector(`#page-${pagina} .ad-banner .ad-body`);
                const t = cuerpo ? cuerpo.textContent : '';
                return /Edictos/.test(t) ? 'edictos' : /asociarte/.test(t) ? 'socio'
                    : /anunciarte|Espacio/.test(t) ? 'relleno' : '?';
            };
            const ir = async (p) => { navegarA(p); await pausa(30); return visto(p); };

            const recorrido = [];
            for (const p of ['inicio', 'expedientes', 'calendario', 'notas', 'expedientes']) recorrido.push(await ir(p));
            await ir('pendientes');                      // sin anuncio: no gasta turno
            const trasPendientes = await ir('calendario');
            const enConfig = await ir('config');         // solo el de relleno: tampoco
            const trasConfig = await ir('notas');
            const mismaPantalla = await ir('notas');     // pulsar donde ya se está no es cambiar

            document.body.classList.add('ads-hidden');   // premium sin anuncios
            const turno = _turnoAnuncio;
            await ir('expedientes');
            await ir('calendario');
            const ocultosNoGiran = _turnoAnuncio === turno;
            document.body.classList.remove('ads-hidden');

            const enlace = document.querySelector('#page-notas .ad-detallado');
            const ad = ANUNCIOS_CONFIG.find(a => a.id === 'socio-desarrollador');
            return {
                recorrido, ultimo: recorrido[recorrido.length - 1], trasPendientes, enConfig, trasConfig,
                mismaPantalla, ocultosNoGiran,
                ad: ad ? { titulo: ad.titulo, contenido: ad.contenido, llamada: ad.llamada, enlace: ad.enlace } : null,
                pintado: enlace ? { href: enlace.getAttribute('href'), target: enlace.getAttribute('target'),
                                    rel: enlace.getAttribute('rel') } : null
            };
        });

        verificar('anuncios: cada pantalla enseña uno de los dos destacados',
            anuncios.recorrido.every(a => a === 'edictos' || a === 'socio'), JSON.stringify(anuncios.recorrido));
        verificar('anuncios: y al cambiar de pantalla sale el otro',
            anuncios.recorrido.every((a, i, l) => i === 0 || a !== l[i - 1]), JSON.stringify(anuncios.recorrido));
        verificar('anuncios: una pantalla sin anuncio no se salta el turno',
            anuncios.trasPendientes !== anuncios.ultimo, JSON.stringify(anuncios));
        igual('anuncios: Configuración conserva la invitación a anunciarse', anuncios.enConfig, 'relleno');
        verificar('anuncios: y tampoco se salta el turno',
            anuncios.trasConfig !== anuncios.trasPendientes, JSON.stringify(anuncios));
        igual('anuncios: volver a pulsar la misma pantalla no lo cambia', anuncios.mismaPantalla, anuncios.trasConfig);
        igual('anuncios: con los anuncios ocultos no se gira nada', anuncios.ocultosNoGiran, true);

        const ad = anuncios.ad || {};
        verificar('asociarse: pregunta si quiere asociarse con el desarrollador',
            /asociarte con el desarrollador/.test(ad.titulo || ''), ad.titulo);
        verificar('asociarse: el texto no es largo', (ad.contenido || '').length <= 350, `${(ad.contenido || '').length} caracteres`);
        verificar('asociarse: dice a quién busca y qué se ofrece',
            /socios/.test(ad.contenido || '') && /experiencia, clientes o capital/.test(ad.contenido || ''), ad.contenido);
        verificar('asociarse: invita a consultar por WhatsApp', /WhatsApp/.test(ad.llamada || ''), ad.llamada);
        verificar('asociarse: con el número de WhatsApp y el mensaje escrito',
            (ad.enlace || '').startsWith('https://wa.me/529981399930?text=') &&
            /asociarme/.test(decodeURIComponent((ad.enlace || '').split('text=')[1] || '')), ad.enlace);
        if (anuncios.pintado) {
            verificar('asociarse: el enlace no lo descarta el sanitizador', anuncios.pintado.href !== '#', anuncios.pintado.href);
            igual('asociarse: se abre en otra pestaña', anuncios.pintado.target, '_blank');
            verificar('asociarse: sin acceso a la ventana de origen', /noopener/.test(anuncios.pintado.rel || ''),
                anuncios.pintado.rel);
        }

        igual('alta IA y anuncios: sin errores de JavaScript', errores, []);
    } finally {
        await contexto.close();
    }
}

/**
 * Cuentas compartidas del despacho: una función que no está en ningún menú y
 * se abre solo pidiéndosela al asistente. Se recorre como la usaría el
 * despacho: crear la cuenta, el caso de 1,000 y 600, liquidar, anular,
 * archivar de común acuerdo, PIN, exportar, y lo que llega de otro
 * dispositivo de la misma licencia.
 */
async function probarCuentasCompartidas(navegador) {
    const contexto = await navegador.newContext({ acceptDownloads: true, viewport: { width: 1280, height: 860 },
        locale: 'es-MX', timezoneId: 'America/Cancun' });
    const page = await contexto.newPage();
    const errores = [];
    page.on('pageerror', e => errores.push(e.message));
    const pausa = (ms) => page.waitForTimeout(ms);
    const saldos = () => page.$$eval('.cta-saldo', els => els.map(e =>
        e.querySelector('.cta-saldo-nombre').textContent.replace(' (tú)', '') + ' ' +
        (e.classList.contains('positivo') ? '+' : e.classList.contains('negativo') ? '-' : '') +
        e.querySelector('.cta-saldo-monto').textContent));
    const decirAlAsistente = async (texto) => {
        await page.fill('#voz-input', texto);
        await page.press('#voz-input', 'Enter');
        await pausa(400);
    };
    const responderDialogo = async (valor) => {
        if (valor !== undefined) await page.fill('#cta-dialogo input[name="valor"]', valor);
        await page.click('#cta-dialogo button[type="submit"]');
        await pausa(350);
    };
    const registrarGasto = async (concepto, monto, pagoNombre, categoria) => {
        await page.click('[data-acc="nuevo-gasto"]');
        await pausa(250);
        await page.fill('#cta-cuerpo input[name="concepto"]', concepto);
        await page.fill('#cta-cuerpo input[name="monto"]', monto);
        await page.selectOption('#cta-cuerpo select[name="pagadoPor"]', { label: pagoNombre });
        if (categoria) await page.fill('#cta-cuerpo input[name="categoria"]', categoria);
        await page.click('#cta-cuerpo button[type="submit"]');
        await pausa(600);
    };

    try {
        await page.goto(`http://localhost:${PUERTO}/`, { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => window.CUENTAS && window.VOZ && typeof db !== 'undefined' && !!db, { timeout: 15000 });
        await pausa(1200);

        // ---- Oculta ----
        const oculta = await page.evaluate(() => ({
            texto: /cuentas compartidas/i.test(document.body.innerText),
            enMenu: [...document.querySelectorAll('nav a, nav button, .mobile-nav a, .mobile-nav button')]
                .some(el => /cuentas/i.test(el.textContent)),
            ventana: !!document.getElementById('cta-overlay')
        }));
        igual('cuentas: no aparecen en ningún lado de la app', oculta, { texto: false, enMenu: false, ventana: false });

        // ---- Se piden al asistente ----
        await page.evaluate(() => VOZ.abrir());
        await pausa(400);
        await decirAlAsistente('abre las cuentas');
        const chat = await page.textContent('#voz-chat');
        verificar('cuentas: el asistente las abre aunque no haya API key', /Todavía no hay cuentas compartidas/.test(chat), chat.slice(-200));
        await page.click('#voz-chat .voz-chip:has-text("Nueva cuenta")');
        await pausa(500);
        igual('cuentas: al elegir se cierra el asistente', await page.evaluate(() => document.getElementById('voz-panel').classList.contains('activo')), false);
        igual('cuentas: y se abre la ventana de cuentas', await page.isVisible('#cta-overlay'), true);
        igual('cuentas: con el formulario de cuenta nueva', (await page.textContent('#cta-titulo')).trim(), 'Nueva cuenta compartida');
        igual('cuentas: el botón del asistente no tapa la ventana', await page.isVisible('#voz-fab'), false);

        // ---- Crear: de 2 a 20 participantes ----
        verificar('cuentas: con dos participantes no se puede quitar ninguno',
            await page.$$eval('#cta-nuevos [data-acc="quitar-fila"]', bs => bs.every(b => b.disabled)));
        const agregar = page.locator('[data-acc="agregar-fila"]');
        for (let i = 0; i < 25 && !(await agregar.isDisabled()); i++) await agregar.click();
        igual('cuentas: se pueden agregar hasta 20 participantes, no más', await page.locator('#cta-nuevos .cta-nuevo').count(), 20);
        igual('cuentas: con 20 el botón de agregar se apaga', await agregar.isDisabled(), true);
        while (await page.locator('#cta-nuevos .cta-nuevo').count() > 2) {
            await page.locator('#cta-nuevos [data-acc="quitar-fila"]').last().click();
        }
        await page.fill('#cta-cuerpo input[name="nombre"]', 'Gastos de oficina');
        const nombres = page.locator('#cta-nuevos input[name="p-nombre"]');
        await nombres.nth(0).fill('Jorge');
        await nombres.nth(1).fill('Frida');
        await page.selectOption('#cta-cuerpo select[name="yo"]', 'Jorge');
        await page.click('#cta-cuerpo button[type="submit"]');
        await pausa(700);
        igual('cuentas: creada, se abre', (await page.textContent('#cta-titulo')).trim(), 'Gastos de oficina');
        verificar('cuentas: dice que soy Jorge', /Estás como\s+Jorge/.test(await page.textContent('.cta-yo')));

        // ---- El caso con el que se pidió ----
        await registrarGasto('Renta de octubre', '1,000', 'Jorge', 'Renta');
        igual('cuentas: Jorge paga 1,000 mitad y mitad: 500 a su favor', await saldos(), ['Jorge +$500.00', 'Frida -$500.00']);
        await registrarGasto('Papelería', '600', 'Frida', 'Papelería');
        igual('cuentas: Frida paga 600: se descuentan 300 y queda la diferencia', await saldos(), ['Jorge +$200.00', 'Frida -$200.00']);
        verificar('cuentas: dice cómo quedar a mano', /Frida paga \$200\.00 a Jorge/.test(await page.textContent('.cta-pagos')));
        igual('cuentas: el histórico tiene los dos', await page.locator('.cta-mov').count(), 2);

        // Un 70-30 en un gasto suelto.
        await page.click('[data-acc="nuevo-gasto"]');
        await pausa(250);
        await page.fill('#cta-cuerpo input[name="concepto"]', 'Luz');
        await page.fill('#cta-cuerpo input[name="monto"]', '100');
        const pcts = page.locator('#cta-cuerpo .cta-reparto-fila input[type="text"]');
        await pcts.nth(0).fill('70');
        await pcts.nth(1).fill('20');
        await page.click('#cta-cuerpo button[type="submit"]');
        await pausa(300);
        verificar('cuentas: un reparto que no suma 100% no se guarda',
            /suman 90%/.test(await page.textContent('#cta-error')));
        await pcts.nth(1).fill('30');
        await pausa(150);
        igual('cuentas: se ve cuánto le toca a cada quien', (await page.textContent('[data-cuota]')).trim(), '$70.00');
        await page.click('#cta-cuerpo button[type="submit"]');
        await pausa(600);
        igual('cuentas: 70-30 sobre 100 pagados por Jorge', await saldos(), ['Jorge +$230.00', 'Frida -$230.00']);

        // ---- Liquidar y anular ----
        await page.click('[data-acc="liquidar"]');
        await pausa(300);
        igual('cuentas: "registrar este pago" propone el monto', await page.inputValue('#cta-cuerpo input[name="monto"]'), '230.00');
        await page.click('#cta-cuerpo button[type="submit"]');
        await pausa(600);
        igual('cuentas: tras el pago quedan a mano', await saldos(), ['Jorge $0.00', 'Frida $0.00']);
        verificar('cuentas: lo dice', /Todos están a mano/.test(await page.textContent('#cta-cuerpo')));

        await page.locator('.cta-mov').first().locator('[data-acc="anular"]').click();
        await pausa(300);
        await responderDialogo('');
        verificar('cuentas: anular pide el motivo', /Escribe el motivo/.test(await page.textContent('#cta-dialogo')));
        await responderDialogo('Se registró por error');
        igual('cuentas: el pago anulado deja de contar', await saldos(), ['Jorge +$230.00', 'Frida -$230.00']);
        verificar('cuentas: pero sigue en el histórico con su motivo',
            /Se registró por error/.test(await page.textContent('.cta-anulado')));

        // ---- Exportar ----
        const espera = page.waitForEvent('download', { timeout: 8000 });
        await page.click('[data-acc="csv"]');
        const descarga = await espera.catch(() => null);
        verificar('cuentas: exporta el estado de cuenta en CSV', !!descarga && /^cuenta-gastos-de-oficina-\d{4}-\d{2}-\d{2}\.csv$/.test(descarga.suggestedFilename()),
            descarga && descarga.suggestedFilename());
        if (descarga) {
            const csv = fs.readFileSync(await descarga.path(), 'utf8');
            verificar('cuentas: el CSV trae cada movimiento con la parte de cada quien',
                csv.includes('Renta de octubre') && csv.includes('Parte de Frida') && csv.includes('Anulado'), csv.slice(0, 300));
        }

        // ---- Archivar de común acuerdo ----
        await page.click('[data-acc="solicitar-archivo"]');
        await pausa(300);
        verificar('cuentas: al pedir archivo avisa que hay saldo pendiente', /saldos pendientes/.test(await page.textContent('#cta-dialogo')));
        await responderDialogo('Cerramos el trimestre');
        verificar('cuentas: pedirlo no la archiva: falta Frida', /pidió archivar/.test(await page.textContent('.cta-banner')));
        verificar('cuentas: y se sigue pudiendo registrar', await page.isVisible('[data-acc="nuevo-gasto"]'));

        await page.click('[data-acc="cambiar-yo"]');
        await pausa(300);
        await page.click('#cta-dialogo [data-dialogo]:has-text("Frida")');
        await pausa(400);
        await page.click('[data-acc="confirmar-archivo"]');
        await pausa(300);
        await responderDialogo();
        verificar('cuentas: con la conformidad de los dos queda archivada', /Cuenta archivada/.test(await page.textContent('.cta-banner')));
        igual('cuentas: archivada ya no admite movimientos', await page.isVisible('[data-acc="nuevo-gasto"]'), false);
        igual('cuentas: los saldos se conservan', await saldos(), ['Jorge +$230.00', 'Frida -$230.00']);

        await page.click('[data-acc="reactivar"]');
        await pausa(300);
        await responderDialogo('Falta un recibo');
        igual('cuentas: reactivada vuelve a admitir movimientos', await page.isVisible('[data-acc="nuevo-gasto"]'), true);

        // ---- PIN ----
        await page.click('[data-acc="ajustes"]');
        await pausa(300);
        await page.click('[data-acc="pin-poner"]');
        await pausa(300);
        await responderDialogo('12');
        verificar('cuentas: el PIN pide de 4 a 8 dígitos', /de 4 a 8 dígitos/.test(await page.textContent('#cta-dialogo')));
        await responderDialogo('2468');
        await responderDialogo('2468');
        verificar('cuentas: el PIN queda puesto', /Cambiar mi PIN/.test(await page.textContent('#cta-cuerpo')));
        // Ningún valor guardado es el PIN; lo que se guarda es su huella. (Buscar
        // "2468" en el texto daba falsos fallos: una huella SHA-256 contiene esos
        // dígitos por casualidad una de cada ~800 veces.)
        const pinGuardado = await page.evaluate(async () => {
            const valores = [];
            const recorrer = (v) => {
                if (v && typeof v === 'object') Object.values(v).forEach(recorrer);
                else valores.push(String(v));
            };
            const cuentas = await obtenerCuentasCompartidas();
            recorrer(cuentas);
            const huellas = cuentas.flatMap(c => c.eventos).filter(e => e.tipo === 'pin' && e.pinHash).map(e => e.pinHash);
            return { enClaro: valores.some(v => v === '2468'), huellas };
        });
        verificar('cuentas: el PIN no se guarda en claro',
            !pinGuardado.enClaro && pinGuardado.huellas.length > 0 && pinGuardado.huellas.every(h => /^[0-9a-f]{64}$/.test(h)), JSON.stringify(pinGuardado));
        await page.click('[data-acc="volver"]');
        await pausa(300);
        await page.click('[data-acc="cambiar-yo"]');
        await pausa(300);
        await page.click('#cta-dialogo [data-dialogo]:has-text("Jorge")');
        await pausa(300);
        await page.click('[data-acc="cambiar-yo"]');
        await pausa(300);
        await page.click('#cta-dialogo [data-dialogo]:has-text("Frida")');
        await pausa(300);
        await responderDialogo('0000');
        verificar('cuentas: con otro PIN no se puede actuar como Frida', /PIN incorrecto/.test(await page.textContent('#cta-dialogo')));
        await responderDialogo('2468');
        verificar('cuentas: con el suyo sí', /Estás como\s+Frida/.test(await page.textContent('.cta-yo')));

        // ---- Lo que llega de otro dispositivo de la licencia ----
        const otro = await page.evaluate(async () => {
            const local = await obtenerTodosLosDatos();
            local.metadata = { ultimaModificacion: Date.now(), dispositivo: 'este', version: '2.0' };
            const nube = JSON.parse(JSON.stringify(local));
            const c = nube.cuentas[0];
            const ids = c.eventos[0].participantes.map(p => p.id);
            c.eventos.push({ id: 'ev_zzzotro', fecha: new Date(Date.now() + 1000).toISOString(), dispositivo: 'otro', tipo: 'gasto', por: ids[1],
                mov: { concepto: 'Internet (desde otro dispositivo)', monto: 50000, pagadoPor: ids[1], reparto: { [ids[0]]: 50, [ids[1]]: 50 }, fechaMov: '2026-10-22' } });
            const fusion = fusionarDatos(local, nube);
            const subeAlgo = huellaContenido(fusion) !== huellaContenido(local);
            await aplicarDatosLocalmente(fusion);
            await new Promise(r => setTimeout(r, 400));
            return { subeAlgo, cuentas: fusion.cuentas.length };
        });
        igual('cuentas: lo de otro dispositivo se junta, sin duplicar la cuenta', otro.cuentas, 1);
        verificar('cuentas: y la ventana abierta se actualiza sola',
            /Internet \(desde otro dispositivo\)/.test(await page.textContent('#cta-historial')));
        igual('cuentas: con el saldo nuevo', await saldos(), ['Jorge -$20.00', 'Frida +$20.00']);

        // ---- El catálogo desde el asistente, eligiendo por número ----
        await page.keyboard.press('Escape');
        await pausa(200);
        igual('cuentas: Escape la cierra', await page.isVisible('#cta-overlay'), false);
        await page.evaluate(() => VOZ.abrir());
        await pausa(300);
        await decirAlAsistente('muéstrame las cuentas');
        verificar('cuentas: el catálogo enseña la cuenta con su saldo',
            /1\. Gastos de oficina[\s\S]*Jorge debe \$20\.00 a Frida/.test(await page.textContent('#voz-chat')));
        await decirAlAsistente('la 1');
        await pausa(400);
        igual('cuentas: "la 1" abre la primera', (await page.textContent('#cta-titulo')).trim(), 'Gastos de oficina');

        // ---- Corregir, repetir y ajustes ----
        await page.locator('.cta-mov:has-text("Papelería")').locator('[data-acc="corregir"]').click();
        await pausa(300);
        igual('cuentas: corregir abre el gasto con sus datos', await page.inputValue('#cta-cuerpo input[name="monto"]'), '600.00');
        await page.fill('#cta-cuerpo input[name="monto"]', '800');
        await page.click('#cta-cuerpo button[type="submit"]');
        // Frida tiene PIN y corregir anula el original: se lo pide.
        await responderDialogo('2468');
        await pausa(400);
        igual('cuentas: la corrección sustituye al original', await saldos(), ['Jorge -$120.00', 'Frida +$120.00']);
        verificar('cuentas: y el original queda anulado en el histórico',
            /Corregido: se registró de nuevo/.test(await page.textContent('#cta-historial')));

        await page.locator('.cta-mov:has-text("Renta de octubre")').first().locator('[data-acc="repetir"]').click();
        await pausa(300);
        igual('cuentas: repetir propone el mismo concepto', await page.inputValue('#cta-cuerpo input[name="concepto"]'), 'Renta de octubre');
        await page.click('[data-acc="volver"]');
        await pausa(300);

        // ---- Pagaron varios: un café de 190 mitad y mitad, Jorge 50 y Frida 140 ----
        await page.click('[data-acc="nuevo-gasto"]');
        await pausa(250);
        igual('cuentas: «¿Cuánto puso cada quien?» no aparece si pagó una sola persona', await page.isVisible('#cta-aportes'), false);
        await page.fill('#cta-cuerpo input[name="concepto"]', 'Café');
        await page.fill('#cta-cuerpo input[name="monto"]', '190');
        await page.selectOption('#cta-cuerpo select[name="pagadoPor"]', { label: 'Pagaron varios' });
        await pausa(150);
        igual('cuentas: al elegir «varios» pide cuánto puso cada quien', await page.isVisible('#cta-aportes'), true);
        const aporteDe = (nombre) => page.locator(`#cta-aportes .cta-aporte-fila:has-text("${nombre}") input`);
        await aporteDe('Jorge').fill('50');
        await pausa(150);
        igual('cuentas: con dos que pagaron, lo del otro se completa solo', await aporteDe('Frida').inputValue(), '140.00');
        verificar('cuentas: y dice que cuadra con el monto', /Suman \$190\.00/.test(await page.textContent('#cta-aportes-suma')) &&
            await page.locator('#cta-aportes-suma use[href="#i-check"]').count() === 1);
        igual('cuentas: antes de guardar dice cómo queda el gasto', (await page.textContent('#cta-efecto')).trim(), 'Con este gasto, Jorge te debe $45.00.');
        await aporteDe('Frida').fill('130');
        await pausa(150);
        verificar('cuentas: si no cuadra dice cuánto falta', /faltan \$10\.00/.test(await page.textContent('#cta-aportes-suma')));
        await page.click('#cta-cuerpo button[type="submit"]');
        await pausa(300);
        verificar('cuentas: y no lo guarda', /faltan \$10\.00/.test(await page.textContent('#cta-error')));
        await page.locator('#cta-aportes .cta-aporte-fila:has-text("Frida") [data-acc="aporte-resto"]').click();
        await pausa(150);
        igual('cuentas: «El resto» pone lo que falta', await aporteDe('Frida').inputValue(), '140.00');
        await page.click('#cta-cuerpo button[type="submit"]');
        await pausa(600);
        igual('cuentas: el café deja a Jorge debiendo 45 más', await saldos(), ['Jorge -$165.00', 'Frida +$165.00']);
        verificar('cuentas: el histórico dice cuánto puso cada quien',
            /Pagaron Jorge \(\$50\.00\) y Frida \(\$140\.00\)/.test(await page.textContent('.cta-mov:has-text("Café")')));
        await page.locator('.cta-mov:has-text("Café")').locator('[data-acc="repetir"]').click();
        await pausa(300);
        igual('cuentas: repetir un gasto de varios conserva lo que puso cada quien',
            [await page.inputValue('#cta-cuerpo select[name="pagadoPor"]'), await aporteDe('Jorge').inputValue(), await aporteDe('Frida').inputValue()],
            ['__varios', '50.00', '140.00']);
        await page.click('[data-acc="volver"]');
        await pausa(300);

        await page.click('[data-acc="ajustes"]');
        await pausa(300);
        await page.fill('#cta-cuerpo form[data-form="agregar-participante"] input[name="nombre"]', 'Ana');
        await page.click('#cta-cuerpo form[data-form="agregar-participante"] button[type="submit"]');
        await pausa(500);
        verificar('cuentas: se puede sumar a alguien más', /Ana/.test(await page.textContent('.cta-participantes')));
        const repartoAjustes = page.locator('#cta-cuerpo form[data-form="reparto"] .cta-reparto-fila input[type="text"]');
        await repartoAjustes.nth(0).fill('70');
        await repartoAjustes.nth(1).fill('30');
        await repartoAjustes.nth(2).fill('0');
        await page.click('#cta-cuerpo form[data-form="reparto"] button[type="submit"]');
        await pausa(500);
        await page.locator('[data-acc="renombrar"]').nth(2).click();
        await pausa(300);
        await responderDialogo('Ana López');
        verificar('cuentas: se puede renombrar', /Ana López/.test(await page.textContent('.cta-participantes')));
        await page.click('[data-acc="volver"]');
        await pausa(300);
        igual('cuentas: quien se suma no hereda saldo', (await saldos())[2], 'Ana López $0.00');
        await page.click('[data-acc="nuevo-gasto"]');
        await pausa(300);
        igual('cuentas: el gasto nuevo propone el reparto habitual guardado (70-30, Ana fuera)',
            await page.$$eval('#cta-cuerpo .cta-reparto-fila input[type="text"]', ins => ins.map(i => i.value)), ['70', '30', '0']);
        await page.click('[data-acc="volver"]');
        await pausa(300);

        // Una cuenta vacía se puede eliminar.
        await page.evaluate(() => CUENTAS.abrirNueva());
        await pausa(300);
        await page.fill('#cta-cuerpo input[name="nombre"]', 'Por error');
        await page.locator('#cta-nuevos input[name="p-nombre"]').nth(0).fill('Uno');
        await page.locator('#cta-nuevos input[name="p-nombre"]').nth(1).fill('Dos');
        await page.click('#cta-cuerpo button[type="submit"]');
        await pausa(600);
        await page.click('[data-acc="ajustes"]');
        await pausa(300);
        await page.click('[data-acc="eliminar-cuenta"]');
        await pausa(300);
        await responderDialogo();
        await pausa(300);
        verificar('cuentas: la cuenta vacía desaparece del catálogo',
            !/Por error/.test(await page.textContent('#cta-cuerpo')) && /Gastos de oficina/.test(await page.textContent('#cta-cuerpo')));
        await page.click('.cta-tarjeta:has-text("Gastos de oficina")');
        await pausa(400);

        // ---- En el teléfono ----
        await page.setViewportSize({ width: 390, height: 844 });
        await pausa(300);
        const anchoCuenta = await page.evaluate(() => { const c = document.getElementById('cta-cuerpo'); return c.scrollWidth - c.clientWidth; });
        igual('cuentas: en el teléfono la cuenta no se sale a lo ancho', anchoCuenta, 0);
        await page.click('[data-acc="nuevo-gasto"]');
        await pausa(300);
        const anchoGasto = await page.evaluate(() => { const c = document.getElementById('cta-cuerpo'); return c.scrollWidth - c.clientWidth; });
        igual('cuentas: ni el formulario de gasto', anchoGasto, 0);

        igual('cuentas: sin errores de JavaScript', errores, []);
    } finally {
        await contexto.close();
    }
}

// El mismo asunto dos veces en el índice (dos carpetas para la misma
// demanda): sus pendientes entran una sola vez, lo desmarcado no se pierde al
// cambiar una asignación y los duplicados que ya existían se proponen cerrar.
async function probarSeguimientoRepetidos(navegador) {
    const contexto = await navegador.newContext({ viewport: { width: 1280, height: 900 }, locale: 'es-MX', timezoneId: 'America/Cancun' });
    const page = await contexto.newPage();
    const errores = [];
    page.on('pageerror', e => errores.push(e.message));
    const pausa = (ms) => page.waitForTimeout(ms);
    const SEG = require('./docs/js/seguimiento.js');
    // Todo cae en la semana del reporte, corra cuando corra la prueba.
    const lunes = SEG.semanaDelReporte(new Date().toLocaleDateString('en-CA', { timeZone: 'America/Cancun' })).lunes;
    const indice = [
        { carpeta: 'asuntos lopez / vs arquitectos', asunto: 'Ana López Mar vs Constructora Alfa — juicio ordinario civil', cliente: 'Ana López Mar', materia: 'civil',
          expedientes: ['Exp. 174/2026'], estado: 'ACTIVO', prioridad: 'ALTA',
          pendientes: [{ accion: 'Revisar acuerdo recaído al escrito de 29-sep en el exp. 174/2026', tipo: 'SEGUIMIENTO', fecha_limite: lunes },
                       { accion: 'Coordinar con el actuario la diligencia de emplazamiento', tipo: 'AUDIENCIA/DILIGENCIA', fecha_limite: lunes }] },
        { carpeta: 'litigio / 174-2026 lopez', asunto: 'López vs Constructora Alfa (exp. 174/2026-IV)', cliente: 'Ana López', materia: 'civil',
          expedientes: ['174/2026-IV'], estado: 'ACTIVO',
          pendientes: [{ accion: 'Revisar el acuerdo recaído al escrito del 29 de septiembre (exp. 174/2026)', tipo: 'SEGUIMIENTO', fecha_limite: lunes },
                       { accion: 'Coordinar con actuario la diligencia de emplazamiento al demandado', tipo: 'AUDIENCIA/DILIGENCIA', fecha_limite: lunes }] },
        { carpeta: 'fit and more', asunto: 'Gimnasio Fit and More — subarriendo del local', cliente: 'Persona Sin Expediente', materia: 'civil',
          expedientes: [], estado: 'ACTIVO',
          pendientes: [{ accion: 'Enviar a la clienta el contrato de subarriendo revisado', tipo: 'ENTREGABLE', fecha_limite: lunes }] }
    ];
    const elegirArchivo = async () => {
        await page.evaluate(() => VOZ.abrir());
        await pausa(300);
        await page.fill('#voz-input', 'actualiza mis pendientes');
        await page.press('#voz-input', 'Enter');
        await pausa(500);
        await page.setInputFiles('#seg-archivo', { name: 'indice_asuntos.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(indice)) });
        await pausa(500);
    };
    const cifras = () => page.$$eval('.seg-cifras li', ls => ls.map(l => l.textContent.trim()));
    const abiertos = () => page.evaluate(async () => (await obtenerPendientes())
        .filter(p => p.origen && p.origen.tipo === 'seguimiento' && !p.completado).map(p => p.titulo).sort());
    const subarriendo = '.seg-p:has-text("contrato de subarriendo") input[type="checkbox"]';

    try {
        await page.goto(`http://localhost:${PUERTO}/`, { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => window.SEGUIMIENTO && typeof crearExpedienteCore === 'function' && typeof db !== 'undefined' && !!db, { timeout: 15000 });
        await pausa(1000);
        const lopez = await page.evaluate(() => crearExpedienteCore({ numero: '174/2026', institucion: 'TSJ', juzgado: 'JUZGADO CUARTO CIVIL CANCUN', nombre: 'López vs Alfa', cliente: 'Ana López Mar' }));

        // ---- El índice trae dos veces la misma demanda ----
        await elegirArchivo();
        igual('repetidos: los pendientes del asunto repetido no se cuentan dos veces', await cifras(), ['3 nuevos', '0 se actualizan', '0 sin cambios', '0 ya no aparecen']);
        verificar('repetidos: el resumen lo explica', /2 repetidos en otro asunto del índice se importan una sola vez/.test(await page.textContent('.seg-resumen')));
        verificar('repetidos: y se pueden ver', /Repetidos en el índice \(2\)/.test(await page.textContent('#seg-repetidos-indice summary')));

        // Desmarcar algo y luego corregir una asignación ya no lo vuelve a marcar.
        await page.locator(subarriendo).uncheck();
        // Se abre la lista y se corrige enseguida, antes de que llegue el aviso
        // de que se abrió ("toggle"): al volver a pintar, la lista sigue abierta.
        const abierta = await page.evaluate((id) => {
            const lista = document.getElementById('seg-asignacion');
            lista.open = true;
            const sel = lista.querySelector('.seg-exp[data-asunto="fit and more"]');
            sel.value = String(id);
            sel.dispatchEvent(new Event('change'));
            return document.getElementById('seg-asignacion').open;
        }, lopez);
        verificar('repetidos: la lista de asignación sigue abierta al corregir en ella', abierta);
        await pausa(200);
        verificar('repetidos: lo desmarcado sigue desmarcado tras cambiar una asignación', !(await page.locator(subarriendo).isChecked()));
        await page.selectOption('.seg-exp[data-asunto="fit and more"]', '');
        await pausa(200);
        await page.locator(subarriendo).check();
        await page.click('#seg-aplicar');
        await pausa(1500);
        igual('repetidos: se crean tres, no cinco', (await abiertos()).length, 3);

        // ---- Un duplicado de antes del arreglo ----
        await page.evaluate((id) => crearPendienteCore({ titulo: 'Coordinar con actuario la diligencia de emplazamiento al demandado', expedienteId: id, prioridad: 'alta',
            origen: { tipo: 'seguimiento', asunto: 'litigio / 174-2026 lopez' } }), lopez);
        await pausa(500);
        igual('repetidos: (el duplicado viejo existe)', (await abiertos()).length, 4);
        await elegirArchivo();
        verificar('repetidos: el duplicado se propone para cerrar', /Repetidos que ya tenías \(1\)/.test(await page.textContent('#seg-repetidos summary')));
        igual('repetidos: nada nuevo', (await cifras())[0], '0 nuevos');
        await page.click('#seg-aplicar');
        await pausa(1500);
        const quedan = await abiertos();
        igual('repetidos: el duplicado quedó cerrado y el original sigue', [quedan.length, quedan.filter(t => /actuario/.test(t)).length], [3, 1]);
        igual('repetidos: sin errores en la página', errores, []);
    } finally {
        await contexto.close();
    }
}

/**
 * Estadísticas del despacho, en un navegador de verdad: el formulario guarda
 * los datos nuevos (cliente, responsable, tipo, inicio, resultado), la página
 * los cuenta, los filtros y las tablas responden, se exporta, y nada se sale
 * de la pantalla en el teléfono.
 */
// Importar el seguimiento semanal (indice_asuntos.json) dos veces: la segunda
// no duplica, actualiza lo que cambió y propone terminar lo que ya no aparece.
async function probarSeguimientoSemanal(navegador) {
    const contexto = await navegador.newContext({ viewport: { width: 1280, height: 900 }, locale: 'es-MX', timezoneId: 'America/Cancun' });
    const page = await contexto.newPage();
    const errores = [];
    page.on('pageerror', e => errores.push(e.message));
    const pausa = (ms) => page.waitForTimeout(ms);
    // Las fechas se escribieron para la revisión del viernes 23-oct-2026 (semana
    // del 26 al 30). Se recorren a la semana que toca hoy, para que lo que entra
    // en el reporte siga entrando corra cuando corra la prueba.
    const SEG = require('./docs/js/seguimiento.js');
    const ahora = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Cancun' });
    const corrimiento = Math.round((Date.parse(SEG.semanaDelReporte(ahora).lunes) - Date.parse('2026-10-26')) / 864e5);
    const F = (f) => { const d = new Date(Date.parse(f) + corrimiento * 864e5); return d.toISOString().slice(0, 10); };
    const indice = [
        { carpeta: 'asunto laboral perez', asunto: 'Juan Pérez Ruiz vs. Fiscalía General del Estado', cliente: 'Juan Pérez Ruiz',
          expedientes: ['DIT-021/2026 (también DIT-21/2026)'], estado: 'EN ESPERA', prioridad: 'MEDIA',
          pendientes: [
              { accion: 'Revisar la lista de estrados para detectar la interlocutoria del incidente', tipo: 'SEGUIMIENTO', fecha_limite: F('2026-10-27'), nota: '' },
              { accion: 'Si declara la incompetencia, preparar amparo indirecto', tipo: 'ESCRITO', fecha_limite: null, nota: 'Inferido' }
          ] },
        { carpeta: 'asuntos lopez / vs arquitectos', asunto: 'Ana López Mar vs Constructora Alfa', cliente: 'Ana López Mar',
          expedientes: ['Exp. 174/2026 (juicio ordinario civil)'], estado: 'ACTIVO', prioridad: 'ALTA',
          audiencias: [{ fecha: F('2027-03-15'), hora: '10:00', descripcion: 'Audiencia de desahogo de pruebas', lugar: 'Juzgado Primero Civil, Cancún' }],
          pendientes: [
              { accion: 'Revisar acuerdo recaído al escrito de 29-sep en el exp. 174/2026', tipo: 'SEGUIMIENTO', fecha_limite: F('2026-10-23'), nota: 'No consta acuerdo' },
              { accion: 'Coordinar con el actuario la nueva diligencia de emplazamiento', tipo: 'AUDIENCIA/DILIGENCIA', fecha_limite: F('2026-10-30'), nota: '' }
          ] },
        { carpeta: 'fit and more', asunto: 'Gimnasio Fit and More — subarriendo del local', cliente: 'Persona Sin Expediente',
          expedientes: [], estado: 'ACTIVO', prioridad: 'MEDIA',
          pendientes: [{ accion: 'Enviar a la clienta el contrato de subarriendo revisado', tipo: 'ENTREGABLE', fecha_limite: F('2026-10-26') }] },
        { carpeta: 'asunto concluido', asunto: 'Algo que ya terminó', cliente: 'X', expedientes: [], estado: 'CONCLUIDO',
          pendientes: [{ accion: 'Archivar', tipo: 'SEGUIMIENTO', fecha_limite: F('2026-10-26') }] }
    ];
    const elegirArchivo = async (datos) => {
        // Sin botón: se pide al asistente.
        await page.evaluate(() => VOZ.abrir());
        await pausa(300);
        await page.fill('#voz-input', 'actualiza mis pendientes');
        await page.press('#voz-input', 'Enter');
        await pausa(500);
        await page.setInputFiles('#seg-archivo', { name: 'indice_asuntos.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(datos)) });
        await pausa(500);
    };
    const cifras = () => page.$$eval('.seg-cifras li', ls => ls.map(l => l.textContent.trim()));
    const importados = () => page.evaluate(async () => (await obtenerPendientes())
        .filter(p => p.origen && p.origen.tipo === 'seguimiento')
        .map(p => ({ titulo: p.titulo, exp: p.expedienteId, dia: p.fechaLimite ? p.fechaLimite.slice(0, 10) : null, local: p.fechaLimite ? new Date(p.fechaLimite).toLocaleDateString('en-CA') : null,
            prioridad: p.prioridad, completado: !!p.completado, eventoId: p.eventoId, texto: p.expedienteTexto }))
        .sort((a, b) => a.titulo.localeCompare(b.titulo)));

    try {
        await page.goto(`http://localhost:${PUERTO}/`, { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => window.SEGUIMIENTO && typeof crearExpedienteCore === 'function' && typeof db !== 'undefined' && !!db, { timeout: 15000 });
        await pausa(1000);
        const ids = await page.evaluate(async () => ({
            perez: await crearExpedienteCore({ numero: 'DIT-21/2026', institucion: 'TSJ', juzgado: 'JUZGADO PRIMERO CIVIL CANCUN', nombre: 'Pérez vs FGE', cliente: 'Juan Pérez Ruiz' }),
            lopez: await crearExpedienteCore({ numero: '174/2026', institucion: 'TSJ', juzgado: 'JUZGADO PRIMERO CIVIL CANCUN', nombre: 'López vs Alfa', cliente: 'Ana López Mar' })
        }));
        verificar('seguimiento: no hay botón a la vista', !(await page.evaluate(() => /seguimiento semanal/i.test(document.body.innerText))));

        // ---- Primera importación ----
        await elegirArchivo(indice);
        igual('seguimiento: "actualiza mis pendientes" lleva a Pendientes y abre la importación',
            [await page.evaluate(() => document.getElementById('page-pendientes').classList.contains('active')), (await page.textContent('#modal-titulo')).trim()],
            [true, 'Seguimiento semanal']);
        igual('seguimiento: la vista previa dice qué va a pasar', await cifras(), ['5 nuevos', '0 se actualizan', '0 sin cambios', '0 ya no aparecen']);
        verificar('seguimiento: avisa que el concluido no se importa', /1 concluidos no se importan/.test(await page.textContent('.seg-resumen')));
        const porAsignar = await page.$$eval('.seg-asignar strong', s => s.map(x => x.textContent));
        igual('seguimiento: solo pregunta por el asunto que no se pudo unir por número', porAsignar, ['Gimnasio Fit and More — subarriendo del local']);
        // Uno se desmarca: no se crea y no debe volver la semana siguiente.
        await page.locator('.seg-p:has-text("contrato de subarriendo") input[type="checkbox"]').uncheck();
        await page.click('#seg-aplicar');
        await pausa(1500);
        let lista = await importados();
        igual('seguimiento: se crean los cuatro que quedaron marcados', lista.length, 4);
        igual('seguimiento: el desmarcado no se creó', lista.some(p => /subarriendo/.test(p.titulo)), false);
        const revisar = lista.find(p => /29-sep/.test(p.titulo));
        igual('seguimiento: cuelgan de su expediente, con fecha y prioridad',
            [revisar.exp, revisar.local, revisar.prioridad], [ids.lopez, F('2026-10-23'), 'alta']);
        igual('seguimiento: los pendientes no van al calendario (solo sus audiencias)', revisar.eventoId || null, null);
        const audiencias = () => page.evaluate(async () => (await obtenerEventos())
            .filter(e => e.titulo === 'Audiencia de desahogo de pruebas')
            .map(e => ({ tipo: e.tipo, exp: e.expedienteId, hora: new Date(e.fechaInicio).getHours() })));
        igual('seguimiento: la audiencia futura queda en el calendario, a su hora y en su expediente',
            await audiencias(), [{ tipo: 'audiencia', exp: ids.lopez, hora: 10 }]);
        verificar('seguimiento: aparecen en la lista de pendientes', /Coordinar con el actuario/.test(await page.textContent('#lista-pendientes')));

        // ---- El viernes siguiente ----
        const siguiente = JSON.parse(JSON.stringify(indice));
        siguiente[0].pendientes[0].fecha_limite = F('2026-11-03');
        siguiente[0].pendientes.splice(1, 1);
        await page.setViewportSize({ width: 390, height: 844 });
        await elegirArchivo(siguiente);
        igual('seguimiento: la segunda vez no duplica ni vuelve a proponer lo desmarcado', await cifras(), ['0 nuevos', '1 se actualizan', '2 sin cambios', '1 ya no aparecen']);
        verificar('seguimiento: avisa cuántos desmarcados se saltaron', /1 que desmarcaste antes no se proponen/.test(await page.textContent('.seg-resumen')));
        const desborde = await page.evaluate(() => {
            const b = document.getElementById('modal-body');
            return b.scrollWidth - b.clientWidth;
        });
        verificar('seguimiento: la vista previa cabe en un celular', desborde <= 1, 'desborde de ' + desborde + 'px');
        // Este asunto ya no se quiere importar: desde la próxima vez no se muestra.
        await page.click('#seg-asignacion summary');
        await page.selectOption('.seg-exp[data-asunto="fit and more"]', 'omitir');
        await pausa(200);
        await page.click('#seg-aplicar');
        await pausa(1500);
        lista = await importados();
        igual('seguimiento: siguen siendo cuatro', lista.length, 4);
        igual('seguimiento: la fecha nueva se aplicó', lista.find(p => /estrados/.test(p.titulo)).local, F('2026-11-03'));
        igual('seguimiento: el que ya no aparece quedó terminado', lista.find(p => /amparo/.test(p.titulo)).completado, true);
        igual('seguimiento: la audiencia no se duplica', (await audiencias()).length, 1);
        igual('seguimiento: el asunto que no se importa queda anotado para los demás dispositivos',
            await page.evaluate(async () => (await obtenerSeguimientoOmitidos()).map(o => [o.asunto, o.omitir])), [['fit and more', true]]);

        // ---- La semana siguiente, con el asunto que se pidió no importar ----
        await elegirArchivo(siguiente);
        const asignar = () => page.$$eval('.seg-asignar strong', s => s.map(x => x.textContent));
        igual('seguimiento: el asunto que no se importa ya no se muestra aunque venga en el índice', await asignar(), []);
        verificar('seguimiento: solo se cuenta', /1 que pediste no importar/.test(await page.textContent('.seg-resumen')));
        verificar('seguimiento: y se puede recuperar desde su bloque', /Asuntos que pediste no importar \(1\)/.test(await page.textContent('#seg-omitidos summary')));
        verificar('seguimiento: sin nada que traer, no hay qué importar', await page.isDisabled('#seg-aplicar'));
        await page.click('#seg-omitidos summary');
        // Marcarla vuelve a pintar la vista: se hace clic, sin esperar a que siga marcada.
        await page.click('[data-restaurar="fit and more"]');
        await pausa(200);
        igual('seguimiento: al recuperarlo vuelve a la lista', await asignar(), ['Gimnasio Fit and More — subarriendo del local']);
        verificar('seguimiento: y recuperarlo se puede guardar', !(await page.isDisabled('#seg-aplicar')));
        await page.click('#seg-aplicar');
        await pausa(1000);
        igual('seguimiento: ya no queda como "no importar"',
            await page.evaluate(() => Object.prototype.hasOwnProperty.call(JSON.parse(localStorage.getItem('seguimiento_asignaciones') || '{}'), 'fit and more')), false);
        igual('seguimiento: y la recuperación queda anotada para sincronizarse',
            await page.evaluate(async () => (await obtenerSeguimientoOmitidos()).map(o => [o.asunto, o.omitir])), [['fit and more', false]]);

        // ---- Otro dispositivo lo deja de importar después: la sincronización lo trae ----
        await page.evaluate(() => aplicarSeguimientoOmitidos([{ asunto: 'fit and more', omitir: true, el: new Date(Date.now() + 60000).toISOString() }]));
        await elegirArchivo(siguiente);
        igual('seguimiento: lo que se dejó de importar en otro dispositivo tampoco se muestra aquí', await asignar(), []);
        verificar('seguimiento: y se puede recuperar aquí', /Asuntos que pediste no importar \(1\)/.test(await page.textContent('#seg-omitidos summary')));
        await page.evaluate(() => cerrarModal());
        igual('seguimiento: sin errores en la página', errores, []);
    } finally {
        await contexto.close();
    }
}

// Estrados laborales: desde un expediente del TCA se arma el marcador y, en una
// copia simulada de la página de la Secretaría del Trabajo (mismos ids:
// formulario, unidad, fechas con calendario y tabla de DataTables), el
// marcador consulta periodo por periodo y deja en la tabla solo el expediente.
/**
 * Cartera de marcas (cartera-marcas.js): alta por el formulario, el mismo
 * expediente no se duplica, los plazos pasan a Pendientes, el reporte sale en
 * PDF con el formato de Empírica y desde MARCia se agrega con «➕ Cartera».
 */
async function probarCarteraDeMarcas(navegador) {
    console.log('\nCartera de marcas');
    const contexto = await navegador.newContext({ acceptDownloads: true, viewport: { width: 1280, height: 900 }, locale: 'es-MX', timezoneId: 'America/Cancun' });
    await contexto.addInitScript(() => { try { localStorage.setItem('tour_bienvenida_visto', '1'); } catch (e) {} });
    const page = await contexto.newPage();
    const errores = [];
    page.on('pageerror', e => errores.push(e.message));
    try {
        await page.goto(`http://localhost:${PUERTO}/`, { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => typeof db !== 'undefined' && !!db && window.CARTERA_MARCAS && window.REPORTES_PDF, { timeout: 15000 });
        await page.waitForTimeout(800);
        const r = await page.evaluate(async () => {
            const pausa = ms => new Promise(res => setTimeout(res, ms));
            const out = {};
            const avisos = [];
            const original = window.mostrarToast;
            window.mostrarToast = (m, t) => { avisos.push(m); return original(m, t); };
            navegarA('impi'); await pausa(300);
            cambiarTabIMPI('cartera'); await pausa(300);
            out.vacia = /Tu cartera está vacía/.test(document.getElementById('cm-lista').textContent);
            const poner = (id, v) => { document.getElementById('cm-f-' + id).value = v; };
            const dia = d => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
            const hoy = new Date();
            // Otorgada hace tres años y diez días: la declaración de uso está en curso.
            const concesion = new Date(hoy.getFullYear() - 3, hoy.getMonth(), hoy.getDate() - 10);
            document.querySelector('[data-cm="agregar"]').click(); await pausa(500);
            poner('denominacion', 'LUNAFARDO'); poner('registro', '2500000'); poner('expediente', '2700001'); poner('clases', '43');
            poner('titular', 'Juan Pérez Ruiz'); poner('cliente', 'Grupo Pérez'); poner('estatus', 'REGISTRADA'); poner('fechaConcesion', dia(concesion));
            document.getElementById('cm-guardar').click(); await pausa(800);
            const fila = document.querySelector('#cm-lista tr[data-uid]');
            out.fila = fila ? fila.textContent.replace(/\s+/g, ' ') : '';
            out.insignia = (document.querySelector('.impi-tab[data-impi-tab="cartera"] .cm-insignia') || {}).textContent || '';
            // El mismo expediente, escrito con ceros a la izquierda.
            document.querySelector('[data-cm="agregar"]').click(); await pausa(500);
            poner('denominacion', 'OTRA'); poner('expediente', '02700001');
            document.getElementById('cm-guardar').click(); await pausa(600);
            out.duplicado = avisos.some(a => /ya estaba en la cartera/.test(a));
            out.cuantas = (await CARTERA_MARCAS.leer()).length;
            // Al guardarla, sus plazos pasan solos a Pendientes (con avisos a 30, 14 y 7 días).
            const deLuna = (await obtenerPendientes()).filter(x => /«LUNAFARDO»/.test(x.titulo));
            const p = deLuna.find(x => /^Declaración de uso: «LUNAFARDO»/.test(x.titulo));
            out.pendiente = p ? { prioridad: p.prioridad, conFecha: !!p.fechaLimite, texto: p.expedienteTexto } : null;
            out.automaticos = deLuna.map(x => [x.titulo.split(':')[0], x.diasAviso, x.origen && x.origen.tipo]).sort();
            out.avisoAlta = avisos.some(a => /Marca agregada a la cartera · 2 pendientes creados con sus plazos/.test(a));
            document.querySelector('#cm-lista tr[data-uid] [data-cm="plazos"]').click(); await pausa(400);
            out.verPendiente = !!document.querySelector('[data-cm-plazo="ver"]') && !document.querySelector('[data-cm-plazo="pendiente"]');
            cerrarModal(); await pausa(200);
            // Editarla no los duplica.
            document.querySelector('#cm-lista tr[data-uid] [data-cm="editar"]').click(); await pausa(500);
            document.getElementById('cm-guardar').click(); await pausa(700);
            out.sinDuplicar = (await obtenerPendientes()).filter(x => /«LUNAFARDO»/.test(x.titulo)).length;
            cerrarModal();
            // Desde MARCia: el botón del resultado abre el alta prellenada, sin abrir la ficha.
            marciaState.results = [{ id: 'RM1', applicationNumber: '999', registrationNumber: '', title: 'SOLAR', status: 'EN TRÁMITE', owners: ['X'], dates: { application: '01/01/2026' }, classes: [9] }];
            marciaState.totalResults = 1;
            cambiarTabIMPI('marcia'); renderizarResultadosMARCia(); await pausa(200);
            document.querySelector('#marcia-results-list [data-cartera]').click(); await pausa(600);
            out.desdeMARCia = [document.getElementById('cm-f-denominacion').value, document.getElementById('cm-f-expediente').value, document.getElementById('cm-f-clases').value];
            out.fichaCerrada = document.getElementById('marcia-detail-section').style.display === 'none';
            cerrarModal();
            cambiarTabIMPI('cartera'); await pausa(200);
            return out;
        });
        igual('cartera: empieza vacía', r.vacia, true);
        verificar('cartera: la marca aparece con su plazo de declaración de uso en curso', /LUNAFARDO/.test(r.fila) && /Declaración de uso: en curso/.test(r.fila), r.fila);
        igual('cartera: la pestaña avisa del plazo', r.insignia, '1');
        igual('cartera: el mismo expediente no se duplica', [r.duplicado, r.cuantas], [true, 1]);
        igual('cartera: el plazo pasa solo a Pendientes, con prioridad alta', r.pendiente, { prioridad: 'alta', conFecha: true, texto: 'Marca LUNAFARDO — Grupo Pérez' });
        igual('cartera: declaración y renovación, con avisos a 30, 14 y 7 días', r.automaticos,
            [['Declaración de uso', [30, 14, 7], 'cartera_marcas'], ['Renovación', [30, 14, 7], 'cartera_marcas']]);
        igual('cartera: al guardar dice cuántos pendientes creó', r.avisoAlta, true);
        igual('cartera: y el plazo ya ofrece ver su pendiente', r.verPendiente, true);
        igual('cartera: editar la marca no los duplica', r.sinDuplicar, 2);
        igual('cartera: desde MARCia se agrega con sus datos', r.desdeMARCia, ['SOLAR', '999', '9']);
        igual('cartera: sin abrir la ficha', r.fichaCerrada, true);

        // El reporte en PDF.
        await page.click('[data-cm="pdf"]');
        await page.waitForSelector('#rpdf-generar', { timeout: 5000 });
        const espera = page.waitForEvent('download', { timeout: 30000 });
        await page.click('#rpdf-generar');
        const pdf = await espera.catch(() => null);
        verificar('cartera: el reporte se descarga en PDF', !!pdf && /^Cartera de marcas - .*\.pdf$/.test(pdf.suggestedFilename()), pdf && pdf.suggestedFilename());
        if (pdf) verificar('cartera: y es un PDF', fs.readFileSync(await pdf.path()).slice(0, 5).toString() === '%PDF-');

        // El CSV.
        const esperaCsv = page.waitForEvent('download', { timeout: 8000 });
        await page.click('[data-cm="csv"]');
        const csv = await esperaCsv.catch(() => null);
        verificar('cartera: exporta a CSV', !!csv && /LUNAFARDO/.test(fs.readFileSync(await csv.path(), 'utf8')));
        igual('cartera: sin errores de JavaScript', errores, []);
    } finally {
        await contexto.close();
    }
}

/**
 * Búsqueda por logotipo en MARCia. El IMPI no se consulta: proxyFetch se
 * sustituye por un simulador con la forma que tiene MARCia (revisada en su
 * sitio): la subida devuelve { imagenes: [{ id, width, height, autoSegmentCrop }] }
 * y los resultados traen la imagen como ruta («/marcas/image/RM…»).
 */
async function probarBusquedaPorLogotipo(navegador) {
    console.log('\nBúsqueda por logotipo (MARCia)');
    const contexto = await navegador.newContext({ acceptDownloads: true, viewport: { width: 1280, height: 900 }, locale: 'es-MX' });
    await contexto.addInitScript(() => { try { localStorage.setItem('tour_bienvenida_visto', '1'); } catch (e) {} });
    await contexto.route('**/cuota', r => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ servidor: false, permitido: true }) }));
    // Las imágenes de los resultados se piden directo a MARCia: aquí, un PNG local.
    const PNG_1PX = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
    let imagenesPedidas = 0;
    await contexto.route('https://marcia.impi.gob.mx/marcas/image/**', r => { imagenesPedidas++; return r.fulfill({ status: 200, contentType: 'image/png', body: PNG_1PX }); });
    const page = await contexto.newPage();
    const errores = [];
    page.on('pageerror', e => errores.push(e.message));
    try {
        await page.goto(`http://localhost:${PUERTO}/`, { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => typeof db !== 'undefined' && !!db && typeof elegirLogotipoMARCia === 'function', { timeout: 15000 });
        await page.waitForTimeout(800);

        // Un logotipo de 1600 × 1200, con fondo transparente y un cuadro negro.
        const pngBase64 = await page.evaluate(() => {
            const c = document.createElement('canvas'); c.width = 1600; c.height = 1200;
            const x = c.getContext('2d'); x.fillStyle = '#000'; x.fillRect(400, 300, 800, 600);
            return c.toDataURL('image/png').split(',')[1];
        });
        await page.evaluate(() => {
            window.__avisos = [];
            const original = window.mostrarToast;
            window.mostrarToast = (m, t) => { window.__avisos.push(m); return original(m, t); };
            window.__llamadas = [];
            window.__subidas = [];
            window.__fallaSubida = 0;
            const marca = (id, title, fecha) => ({ id, applicationNumber: id.slice(-7), title, status: 'REGISTRADO', appType: 'REGISTRO DE MARCA',
                owners: ['TITULAR DE ' + title], dates: { application: fecha }, goodsAndServices: '', classes: [], images: '/marcas/image/' + id });
            window.proxyFetch = async (ruta, opciones) => {
                const cuerpo = opciones && opciones.body;
                const esForm = cuerpo instanceof FormData;
                window.__llamadas.push({ ruta, body: esForm ? 'FORM' : (cuerpo ? JSON.parse(cuerpo) : null), contentType: ((opciones && opciones.headers) || {})['Content-Type'] || null });
                if (ruta === '/marcia/csrf') return { csrf: 'x', sessionActive: true, indexacion: '02 Feb 2020' };
                if (ruta === '/marcia/imagen') {
                    if (window.__fallaSubida > 0) { window.__fallaSubida--; throw new Error('No active session. Call /marcia/csrf first.'); }
                    const f = cuerpo.get('files');
                    const bmp = await createImageBitmap(f);
                    const c = document.createElement('canvas'); c.width = bmp.width; c.height = bmp.height;
                    const x = c.getContext('2d'); x.drawImage(bmp, 0, 0);
                    window.__subidas.push({ campos: Array.from(cuerpo.keys()), nombre: f.name, tipo: f.type, ancho: bmp.width, alto: bmp.height,
                        esquina: Array.from(x.getImageData(2, 2, 1, 1).data), centro: Array.from(x.getImageData(Math.floor(bmp.width / 2), Math.floor(bmp.height / 2), 1, 1).data) });
                    return { imagenes: [{ id: 'img-' + window.__subidas.length, width: 400, height: 300,
                        autoSegmentCrop: { mode: 1, polygon: [[100, 75], [300, 75], [300, 225], [100, 225], [100, 75]] } }] };
                }
                if (ruta === '/marcia/search') return { id: 'busq-' + window.__llamadas.length, count: 2 };
                if (ruta === '/marcia/results') {
                    const r = [marca('RM202002404330', 'THE GLAMPING COMPANY', '13/8/2020'), marca('RM202002377940', 'INEDIA', '13/7/2020')];
                    return { resultPage: r, totalResults: r.length, aggregates: { STATUS: [{ key: 'REGISTRADO', docCount: 2 }], NICE_CLASSES: [], VIENNA_CODES: [{ key: '26.01.01', docCount: 2 }] } };
                }
                if (ruta.indexOf('/marcia/view/') === 0) {
                    return { result: marca('RM202002404330', 'THE GLAMPING COMPANY', '13/8/2020'), details: { generalInformation: { title: 'THE GLAMPING COMPANY' } } };
                }
                if (ruta === '/marcanet/fonetica') return { results: [] };
                if (ruta === '/siga/search') return { successed: true, data: [] };
                throw new Error('ruta inesperada ' + ruta);
            };
            navegarA('impi');
            cambiarTabIMPI('marcia');
        });
        await page.waitForTimeout(300);

        const antes = await page.evaluate(() => ({
            boton: document.getElementById('marcia-logo-elegir').textContent.trim(),
            vista: document.getElementById('marcia-logo-vista').hidden,
            visible: !!document.getElementById('marcia-logo-elegir').offsetParent
        }));
        igual('logotipo: el botón está a la vista y sin imagen elegida', [antes.visible, antes.vista, /Buscar por logotipo/.test(antes.boton)], [true, true, true]);

        await page.setInputFiles('#marcia-logo-input', { name: 'logo cliente.png', mimeType: 'image/png', buffer: Buffer.from(pngBase64, 'base64') });
        await page.waitForFunction(() => !!marciaState.logo, { timeout: 5000 }).catch(() => {});
        const elegido = await page.evaluate(() => ({
            vista: document.getElementById('marcia-logo-vista').hidden,
            nombre: document.getElementById('marcia-logo-nombre').textContent,
            etiqueta: document.getElementById('marcia-query-label').textContent,
            boton: document.getElementById('marcia-logo-elegir').textContent.trim(),
            src: document.getElementById('marcia-logo-img').getAttribute('src') || ''
        }));
        igual('logotipo: se ve la imagen elegida, ya reducida a 800 px', [elegido.vista, elegido.nombre], [false, 'logo cliente.png · 800 × 600 px']);
        verificar('logotipo: la vista previa es la imagen preparada', /^blob:/.test(elegido.src), elegido.src);
        igual('logotipo: el nombre pasa a ser opcional y el botón dice «Cambiar»', [elegido.etiqueta, /Cambiar logotipo/.test(elegido.boton)], ['Nombre de la marca (opcional)', true]);

        // Solo con la imagen.
        await page.evaluate(() => { document.getElementById('marcia-query').value = ''; });
        await page.click('button.btn-primary[onclick="buscarMARCia()"]');
        await page.waitForFunction(() => document.querySelectorAll('#marcia-results-list .impi-result-card').length === 2, { timeout: 8000 }).catch(() => {});
        const r1 = await page.evaluate(() => {
            const aviso = document.getElementById('marcia-logo-aviso');
            const poly = aviso.querySelector('polygon');
            const svg = aviso.querySelector('svg');
            return {
                rutas: window.__llamadas.map(l => l.ruta),
                subidaSinJson: (window.__llamadas.find(l => l.ruta === '/marcia/imagen') || {}).contentType,
                busqueda: (window.__llamadas.find(l => l.ruta === '/marcia/search') || {}).body,
                subida: window.__subidas[0],
                imagenes: Array.from(document.querySelectorAll('#marcia-results-list .impi-mark-image')).map(i => i.getAttribute('src')),
                aviso: aviso.hidden ? '' : aviso.textContent.replace(/\s+/g, ' '),
                puntos: poly ? poly.getAttribute('points') : '',
                viewBox: svg ? svg.getAttribute('viewBox') : '',
                guardar: document.getElementById('marcia-save-search-btn').style.display,
                cartera: CARTERA_MARCAS.desdeResultadoMARCia(marciaState.results[0]).imagen
            };
        });
        igual('logotipo: sesión, subida, búsqueda y resultados, en ese orden', r1.rutas, ['/marcia/csrf', '/marcia/imagen', '/marcia/search', '/marcia/results']);
        igual('logotipo: la subida va como formulario (sin Content-Type JSON)', r1.subidaSinJson, null);
        igual('logotipo: un solo campo «files», en PNG de 800 × 600', r1.subida && [r1.subida.campos, r1.subida.nombre, r1.subida.tipo, r1.subida.ancho, r1.subida.alto],
            [['files'], 'logotipo.png', 'image/png', 800, 600]);
        igual('logotipo: lo transparente se vuelve blanco y el dibujo se conserva', r1.subida && [r1.subida.esquina, r1.subida.centro], [[255, 255, 255, 255], [0, 0, 0, 255]]);
        igual('logotipo: la búsqueda lleva el id y el recorte de MARCia', r1.busqueda,
            { _type: 'Search$Quick', query: '', images: [{ id: 'img-1', segment: { mode: 1, polygon: [[100, 75], [300, 75], [300, 225], [100, 225], [100, 75]] } }] });
        igual('logotipo: las imágenes de los resultados se piden a MARCia', r1.imagenes,
            ['https://marcia.impi.gob.mx/marcas/image/RM202002404330', 'https://marcia.impi.gob.mx/marcas/image/RM202002377940']);
        verificar('logotipo: el aviso dice cómo ordena MARCia y que no da porcentaje', /Búsqueda por logotipo/.test(r1.aviso) && /del más parecido al menos parecido/.test(r1.aviso) && /no da un porcentaje/.test(r1.aviso), r1.aviso);
        verificar('logotipo: y la fecha de indexación que declara, con la solicitud más reciente', /«02 Feb 2020»/.test(r1.aviso) && /más reciente es del 13\/08\/2020/.test(r1.aviso), r1.aviso);
        igual('logotipo: el recuadro marca la parte que comparó', [r1.viewBox, r1.puntos], ['0 0 400 300', '100,75 300,75 300,225 100,225 100,75']);
        igual('logotipo: la búsqueda por logotipo no se ofrece para guardar', r1.guardar, 'none');
        igual('logotipo: a la cartera llega la imagen completa', r1.cartera, 'https://marcia.impi.gob.mx/marcas/image/RM202002404330');

        // El CSV numera el orden de parecido y lleva la imagen.
        const esperaCsv = page.waitForEvent('download', { timeout: 8000 });
        await page.click('#btn-export-marcia');
        const csv = await esperaCsv.catch(() => null);
        const textoCsv = csv ? fs.readFileSync(await csv.path(), 'utf8') : '';
        verificar('logotipo: el CSV numera el parecido', /^﻿?Parecido \(1 = el más parecido\),Denominación/.test(textoCsv) && /\n"1","THE GLAMPING COMPANY"/.test(textoCsv), textoCsv.slice(0, 200));
        verificar('logotipo: y trae la imagen de cada marca', textoCsv.includes('"https://marcia.impi.gob.mx/marcas/image/RM202002377940"'), textoCsv.slice(0, 400));
        verificar('logotipo: con su propio nombre de archivo', !!csv && /^marcas_impi_logotipo_\d{4}-\d{2}-\d{2}\.csv$/.test(csv.suggestedFilename()), csv && csv.suggestedFilename());

        // La ficha también muestra su imagen.
        const ficha = await page.evaluate(async () => {
            await verDetalleMARCia('RM202002404330');
            const img = document.querySelector('#marcia-detail-content .impi-detail-image');
            const src = img ? img.getAttribute('src') : '';
            cerrarDetalleMARCia();
            return src;
        });
        igual('logotipo: la ficha muestra la imagen de MARCia', ficha, 'https://marcia.impi.gob.mx/marcas/image/RM202002404330');

        // Imagen y nombre; y si la sesión se perdió al subir, se rehace una vez.
        const r2 = await page.evaluate(async () => {
            window.__llamadas = [];
            window.__fallaSubida = 1;
            document.getElementById('marcia-query').value = 'SOLAR';
            await buscarMARCia();
            return {
                rutas: window.__llamadas.map(l => l.ruta),
                busqueda: (window.__llamadas.find(l => l.ruta === '/marcia/search') || {}).body,
                aviso: document.getElementById('marcia-logo-aviso').textContent.replace(/\s+/g, ' ')
            };
        });
        igual('logotipo: sesión perdida al subir: se rehace y se sube otra vez', r2.rutas, ['/marcia/csrf', '/marcia/imagen', '/marcia/csrf', '/marcia/imagen', '/marcia/search', '/marcia/results']);
        // La subida que falló no cuenta: la buena es la segunda.
        igual('logotipo: con nombre, la búsqueda lleva los dos', r2.busqueda && [r2.busqueda.query, r2.busqueda.images.length, r2.busqueda.images[0].id], ['SOLAR', 1, 'img-2']);
        verificar('logotipo: el aviso dice el nombre y que acota de forma aproximada', /y el nombre «SOLAR»/.test(r2.aviso) && /de forma aproximada/.test(r2.aviso), r2.aviso);

        // Buscar en las 3 es por nombre, aunque haya un logotipo elegido.
        const r3 = await page.evaluate(async () => {
            window.__llamadas = [];
            document.getElementById('impi-unified-query').value = 'LUNA';
            await buscarEnLas3();
            return {
                imagen: window.__llamadas.some(l => l.ruta === '/marcia/imagen'),
                busqueda: (window.__llamadas.find(l => l.ruta === '/marcia/search') || {}).body,
                aviso: document.getElementById('marcia-logo-aviso').hidden,
                logo: !!marciaState.logo
            };
        });
        igual('logotipo: «buscar en las 3» no sube el logotipo', [r3.imagen, r3.busqueda && r3.busqueda.query, r3.busqueda && r3.busqueda.images], [false, 'LUNA', []]);
        igual('logotipo: sus resultados no llevan el aviso, y el logotipo sigue elegido', [r3.aviso, r3.logo], [true, true]);

        // Quitar el logotipo: vuelve a ser una búsqueda por nombre, que sí se guarda.
        await page.click('#marcia-logo-quitar');
        const r4 = await page.evaluate(async () => {
            window.__llamadas = [];
            document.getElementById('marcia-query').value = 'LUNA';
            await buscarMARCia();
            return {
                vista: document.getElementById('marcia-logo-vista').hidden,
                imagen: window.__llamadas.some(l => l.ruta === '/marcia/imagen'),
                busqueda: (window.__llamadas.find(l => l.ruta === '/marcia/search') || {}).body,
                aviso: document.getElementById('marcia-logo-aviso').hidden,
                guardar: document.getElementById('marcia-save-search-btn').style.display,
                etiqueta: document.getElementById('marcia-query-label').textContent
            };
        });
        igual('logotipo: al quitarlo, la búsqueda es por nombre', [r4.vista, r4.imagen, r4.busqueda && r4.busqueda.images, r4.aviso], [true, false, [], true]);
        igual('logotipo: y esa sí se puede guardar', [r4.guardar, r4.etiqueta], ['', 'Nombre de la marca']);

        // Sin nombre ni logotipo, no se busca.
        const r5 = await page.evaluate(async () => {
            window.__llamadas = []; window.__avisos = [];
            document.getElementById('marcia-query').value = '';
            await buscarMARCia();
            return { llamadas: window.__llamadas.length, aviso: window.__avisos.join(' | ') };
        });
        igual('logotipo: sin nombre ni logotipo no se busca', [r5.llamadas, /Escribe un nombre o elige un logotipo/.test(r5.aviso)], [0, true]);

        // Otros formatos: WEBP y SVG se convierten; un texto con nombre de .png, no.
        const formatos = await page.evaluate(async () => {
            const out = {};
            const c = document.createElement('canvas'); c.width = 300; c.height = 200;
            c.getContext('2d').fillRect(10, 10, 50, 50);
            const webp = await new Promise(r => c.toBlob(r, 'image/webp'));
            out.webp = await elegirLogotipoMARCia(new File([webp], 'logo.webp', { type: 'image/webp' }));
            out.webpTipo = marciaState.logo && marciaState.logo.blob.type;
            const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="60"><circle cx="30" cy="30" r="20" fill="red"/></svg>';
            out.svg = await elegirLogotipoMARCia(new File([svg], 'logo.svg', { type: 'image/svg+xml' }));
            out.svgTam = marciaState.logo && [marciaState.logo.blob.type, marciaState.logo.ancho, marciaState.logo.alto];
            window.__avisos = [];
            out.texto = await elegirLogotipoMARCia(new File(['esto no es una imagen'], 'logo.png', { type: 'image/png' }));
            out.textoAviso = window.__avisos.join(' | ');
            out.sigueSvg = marciaState.logo && marciaState.logo.nombre;
            out.pdf = await elegirLogotipoMARCia(new File(['%PDF-1.4'], 'logo.pdf', { type: 'application/pdf' }));
            // Pegar (Ctrl+V) una imagen en la búsqueda de MARCia.
            const dt = new DataTransfer();
            dt.items.add(new File([webp], 'pegada.webp', { type: 'image/webp' }));
            document.getElementById('marcia-query').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
            await new Promise(r => setTimeout(r, 600));
            out.pegada = marciaState.logo && marciaState.logo.nombre;
            // Arrastrarla al recuadro.
            const dt2 = new DataTransfer();
            dt2.items.add(new File([webp], 'arrastrada.webp', { type: 'image/webp' }));
            document.getElementById('marcia-logo-zona').dispatchEvent(new DragEvent('drop', { dataTransfer: dt2, bubbles: true, cancelable: true }));
            await new Promise(r => setTimeout(r, 600));
            out.arrastrada = marciaState.logo && marciaState.logo.nombre;
            limpiarFormularioMARCia();
            out.limpio = [marciaState.logo, document.getElementById('marcia-logo-vista').hidden];
            return out;
        });
        igual('logotipo: un WEBP se acepta y se sube en PNG', [formatos.webp, formatos.webpTipo], [true, 'image/png']);
        igual('logotipo: un SVG también, con su tamaño', [formatos.svg, formatos.svgTam], [true, ['image/png', 120, 60]]);
        igual('logotipo: un texto con nombre de .png no se acepta y avisa', [formatos.texto, /No pude leer esa imagen/.test(formatos.textoAviso), formatos.sigueSvg], [false, true, 'logo.svg']);
        igual('logotipo: un PDF tampoco', formatos.pdf, false);
        igual('logotipo: se puede pegar con Ctrl+V', formatos.pegada, 'pegada.webp');
        igual('logotipo: o arrastrar al recuadro', formatos.arrastrada, 'arrastrada.webp');
        igual('logotipo: «Limpiar» lo quita', formatos.limpio, [null, true]);
        verificar('logotipo: las imágenes de los resultados sí se cargaron', imagenesPedidas >= 2, String(imagenesPedidas));
        igual('logotipo: sin errores de JavaScript', errores, []);
    } finally {
        await contexto.close();
    }
}

/**
 * El estudio de viabilidad con logotipo: además de las búsquedas por palabra,
 * busca el logotipo por imagen en MARCia, en cada clase del estudio, y lista
 * los más parecidos sin calificarlos (MARCia no dice cuánto se parecen).
 */
async function probarViabilidadConLogotipo(navegador) {
    console.log('\nEstudio de viabilidad con logotipo');
    const contexto = await navegador.newContext({ acceptDownloads: true, viewport: { width: 1280, height: 900 }, locale: 'es-MX' });
    await contexto.addInitScript(() => { try { localStorage.setItem('tour_bienvenida_visto', '1'); } catch (e) {} });
    await contexto.route('**/cuota', r => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ servidor: false, permitido: true }) }));
    const PNG_1PX = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
    // En pantalla, las imágenes se piden a MARCia; para el PDF, al proxy.
    await contexto.route('https://marcia.impi.gob.mx/marcas/image/**', r => r.fulfill({ status: 200, contentType: 'image/png', body: PNG_1PX }));
    const miniaturas = [];
    await contexto.route('**/marcia/miniatura/**', r => {
        miniaturas.push(r.request().url().split('/').pop());
        return r.fulfill({ status: 200, contentType: 'image/png', headers: { 'Access-Control-Allow-Origin': '*' }, body: PNG_1PX });
    });
    const page = await contexto.newPage();
    const errores = [];
    page.on('pageerror', e => errores.push(e.message));
    try {
        await page.goto(`http://localhost:${PUERTO}/`, { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => window.VIABILIDAD && typeof db !== 'undefined' && !!db && typeof subirLogotipoMARCia === 'function', { timeout: 15000 });
        await page.waitForTimeout(800);
        const pngBase64 = await page.evaluate(() => {
            const c = document.createElement('canvas'); c.width = 500; c.height = 500;
            const x = c.getContext('2d'); x.fillStyle = '#1E3F39'; x.beginPath(); x.arc(250, 250, 180, 0, Math.PI * 2); x.fill();
            return c.toDataURL('image/png').split(',')[1];
        });
        await page.evaluate(() => {
            window.__llamadas = [];
            window.__logoFalla = false;
            const marca = (id, title, status, fecha) => ({ id, applicationNumber: id.slice(-7), registrationNumber: status === 'REGISTRADO' ? '2' + id.slice(-6) : '', title, status,
                appType: 'REGISTRO DE MARCA', owners: ['TITULAR DE ' + title], dates: { application: fecha }, goodsAndServices: '', classes: [], images: '/marcas/image/' + id });
            window.proxyFetch = async (ruta, opciones) => {
                const cuerpo = opciones && opciones.body;
                const body = cuerpo instanceof FormData ? 'FORM' : (cuerpo ? JSON.parse(cuerpo) : null);
                window.__llamadas.push({ ruta, body });
                if (ruta === '/marcia/csrf') return { indexacion: '02 Feb 2020' };
                if (ruta === '/marcia/imagen') {
                    if (window.__logoFalla) throw new Error('MARCia no pudo procesar la imagen (error 500 de su servidor).');
                    return { imagenes: [{ id: 'img-logo', width: 500, height: 500, autoSegmentCrop: { mode: 1, polygon: [[70, 70], [430, 70], [430, 430], [70, 430], [70, 70]] } }] };
                }
                if (ruta === '/marcia/search') return { id: body.images && body.images.length ? 'logo' : 'texto', count: body.images && body.images.length ? 1000 : 0 };
                if (ruta === '/marcia/results') {
                    if (body.searchId !== 'logo') return { resultPage: [], totalResults: 0, aggregates: { NICE_CLASSES: [] } };
                    const clase = body.niceClassFilter[0];
                    const r = clase === '30'
                        ? [marca('RM202002404330', 'THE GLAMPING COMPANY', 'EN TRÁMITE', '13/8/2020'), marca('RM201900111111', 'CIRCULO VERDE', 'REGISTRADO', '10/2/2019')]
                        : [marca('RM201900111111', 'CIRCULO VERDE', 'REGISTRADO', '10/2/2019'), marca('RM202002377940', 'INEDIA', 'REGISTRADO', '13/7/2020')];
                    return { resultPage: r.slice(0, body.pageSize), totalResults: 1000, aggregates: {} };
                }
                if (ruta.indexOf('/marcia/view/') === 0) throw new Error('HTTP 404');
                // La fonética de Marcanet siempre encuentra algo (vacía cuenta como falla).
                if (ruta === '/marcanet/fonetica') return { results: [{ 'Denominación': 'ZAPATERIA EL SOL', 'Expediente': '999999', 'Clase': '25', 'Titular': 'OTRO' }] };
                if (ruta === '/marcanet/full-detail') return { detail: {} };
                if (ruta === '/siga/search') return { successed: true, data: [] };
                throw new Error('Ruta no simulada: ' + ruta);
            };
            navegarA('impi');
            cambiarTabIMPI('viabilidad');
        });
        await page.waitForTimeout(300);

        igual('viabilidad+logo: con marca nominativa no se pide logotipo', await page.evaluate(() => document.getElementById('vb-logo-grupo').hidden), true);
        await page.selectOption('#vb-tipo', 'mixta');
        igual('viabilidad+logo: con marca mixta, sí', await page.evaluate(() => document.getElementById('vb-logo-grupo').hidden), false);
        await page.setInputFiles('#vb-logo-input', { name: 'circulo.png', mimeType: 'image/png', buffer: Buffer.from(pngBase64, 'base64') });
        await page.waitForFunction(() => !document.getElementById('vb-logo-vista').hidden, { timeout: 5000 }).catch(() => {});
        igual('viabilidad+logo: se ve la imagen elegida', await page.evaluate(() => [document.getElementById('vb-logo-nombre').textContent, /^blob:/.test(document.getElementById('vb-logo-img').src)]), ['circulo.png', true]);

        await page.fill('#vb-denominacion', 'Circulo Azul');
        await page.selectOption('#vb-clase-agregar', '30');
        await page.selectOption('#vb-clase-agregar', '43');
        await page.click('#vb-ejecutar');
        await page.waitForSelector('.vb-reporte .vb-logotipo', { timeout: 20000 }).catch(() => {});
        await page.waitForTimeout(300);
        const r = await page.evaluate(() => {
            const sec = document.querySelector('.vb-logotipo');
            const ll = window.__llamadas;
            const iLogo = ll.findIndex(l => l.ruta === '/marcia/imagen');
            const ultimaTexto = ll.map((l, i) => (l.ruta === '/marcia/search' && l.body.images.length === 0 ? i : -1)).filter(i => i >= 0).pop();
            return {
                subidas: ll.filter(l => l.ruta === '/marcia/imagen').length,
                despuesDeLasDePalabra: iLogo > ultimaTexto,
                busqueda: (ll.find(l => l.ruta === '/marcia/search' && l.body.images.length) || {}).body,
                porClase: ll.filter(l => l.ruta === '/marcia/results' && l.body.searchId === 'logo').map(l => [l.body.niceClassFilter, l.body.pageSize]),
                paso: ((Array.from(document.querySelectorAll('#vb-progreso li')).find(li => /logotipos parecidos/.test(li.textContent)) || {}).className || ''),
                titulos: sec ? Array.from(sec.querySelectorAll('.vb-logo-item strong')).map(x => x.textContent) : [],
                lugares: sec ? Array.from(sec.querySelectorAll('.vb-logo-lugar')).map(x => x.textContent) : [],
                imagenes: sec ? Array.from(sec.querySelectorAll('.vb-logo-marco img')).map(x => x.getAttribute('src')) : [],
                propio: sec && sec.querySelector('.vb-logo-propio') ? sec.querySelector('.vb-logo-propio').getAttribute('src').slice(0, 23) : '',
                nota: sec ? sec.querySelector('.vb-nota').textContent : '',
                ver: sec ? sec.querySelectorAll('[data-vb="detalle"]').length : 0,
                recomendaciones: Array.from(document.querySelectorAll('.vb-recomendaciones li')).map(li => li.textContent),
                guardado: (() => { try { const x = JSON.parse(localStorage.getItem('impi_estudios_viabilidad'))[0].reporte.logotipo; return [x.marcas.length, /^data:image\/jpeg;base64,/.test(x.miniatura)]; } catch (e) { return null; } })()
            };
        });
        igual('viabilidad+logo: sube el logotipo una vez, después de las búsquedas por palabra', [r.subidas, r.despuesDeLasDePalabra], [1, true]);
        igual('viabilidad+logo: busca por imagen con el recorte de MARCia, sin nombre', r.busqueda && [r.busqueda._type, r.busqueda.query, r.busqueda.images[0].id, r.busqueda.images[0].segment.mode], ['Search$Quick', '', 'img-logo', 1]);
        igual('viabilidad+logo: lee los primeros 12 de cada clase', r.porClase, [[['30'], 12], [['43'], 12]]);
        verificar('viabilidad+logo: el paso queda en verde', /vb-paso-ok/.test(r.paso), r.paso);
        igual('viabilidad+logo: una vez por marca, en el orden de MARCia', r.titulos, ['CIRCULO VERDE', 'THE GLAMPING COMPANY', 'INEDIA']);
        igual('viabilidad+logo: con su lugar', r.lugares, ['1.º', '1.º', '2.º']);
        verificar('viabilidad+logo: con sus imágenes de MARCia', r.imagenes.length === 3 && r.imagenes.every(u => /^https:\/\/marcia\.impi\.gob\.mx\/marcas\/image\/RM/.test(u)), JSON.stringify(r.imagenes));
        igual('viabilidad+logo: el logotipo buscado, en miniatura', r.propio, 'data:image/jpeg;base64,');
        verificar('viabilidad+logo: explica que no se califican y la indexación de MARCia', /no dice cuánto se parecen/.test(r.nota) && /«02 Feb 2020»/.test(r.nota) && /13\/08\/2020/.test(r.nota), r.nota);
        igual('viabilidad+logo: cada uno se puede abrir en MARCia', r.ver, 3);
        verificar('viabilidad+logo: la recomendación de revisarlos a ojo', r.recomendaciones.some(x => /^Revisa a ojo los 3 logotipos/.test(x)), r.recomendaciones.join(' | '));
        igual('viabilidad+logo: el estudio reciente guarda los logotipos y la miniatura', r.guardado, [3, true]);

        const esperaCsv = page.waitForEvent('download', { timeout: 8000 });
        await page.click('[data-vb="csv"]');
        const csv = await esperaCsv.catch(() => null);
        const textoCsv = csv ? fs.readFileSync(await csv.path(), 'utf8') : '';
        verificar('viabilidad+logo: el CSV trae los logotipos con su lugar e imagen', /Logotipos parecidos \(MARCia, búsqueda por imagen; sin calificar\)/.test(textoCsv) &&
            /Lugar en MARCia,Marca/.test(textoCsv) && /\n1,CIRCULO VERDE,.*https:\/\/marcia\.impi\.gob\.mx\/marcas\/image\/RM201900111111/.test(textoCsv), textoCsv.slice(-500));

        await page.click('[data-vb="pdf"]');
        await page.waitForSelector('#rpdf-generar', { timeout: 5000 });
        const esperaPdf = page.waitForEvent('download', { timeout: 40000 });
        await page.click('#rpdf-generar');
        const pdf = await esperaPdf.catch(() => null);
        if (pdf) {
            const bytes = fs.readFileSync(await pdf.path()).toString('latin1');
            const imagenesPdf = (bytes.match(/\/Subtype\s*\/Image/g) || []).length;
            verificar('viabilidad+logo: el PDF lleva el logo de Empírica, el buscado y los 3 parecidos', bytes.startsWith('%PDF-') && imagenesPdf >= 5, 'imágenes: ' + imagenesPdf);
        } else {
            verificar('viabilidad+logo: el PDF se descarga', false);
        }
        igual('viabilidad+logo: las miniaturas del PDF se piden al proxy', miniaturas.slice().sort(), ['RM201900111111', 'RM202002377940', 'RM202002404330']);

        // Si la búsqueda por imagen falla, se reintenta sola y, si sigue, «Reintentar lo que faltó» la repite.
        await page.evaluate(() => { window.__logoFalla = true; window.__llamadas = []; });
        await page.click('#vb-ejecutar');
        await page.waitForFunction(() => { const s = document.querySelector('.vb-logotipo'); return s && /no respondió/.test(s.textContent); }, { timeout: 25000 }).catch(() => {});
        const fallo = await page.evaluate(() => ({
            intentos: window.__llamadas.filter(l => l.ruta === '/marcia/imagen').length,
            texto: (document.querySelector('.vb-logotipo') || {}).textContent || '',
            boton: !!document.querySelector('[data-vb="reintentar"]')
        }));
        igual('viabilidad+logo: si falla, se intenta dos veces y lo dice', [fallo.intentos, /La búsqueda por imagen no respondió/.test(fallo.texto)], [2, true]);
        igual('viabilidad+logo: y se ofrece reintentar', fallo.boton, true);
        await page.evaluate(() => { window.__logoFalla = false; window.__llamadas = []; });
        await page.click('[data-vb="reintentar"]');
        await page.waitForFunction(() => document.querySelectorAll('.vb-logotipo .vb-logo-item').length === 3, { timeout: 20000 }).catch(() => {});
        const reintento = await page.evaluate(() => ({
            items: document.querySelectorAll('.vb-logotipo .vb-logo-item').length,
            soloLogo: window.__llamadas.every(l => /^\/marcia\//.test(l.ruta)) && window.__llamadas.some(l => l.ruta === '/marcia/imagen')
        }));
        igual('viabilidad+logo: el reintento trae los logotipos, sin repetir lo demás', [reintento.items, reintento.soloLogo], [3, true]);
        igual('viabilidad+logo: sin errores de JavaScript', errores, []);
    } finally {
        await contexto.close();
    }
}

/**
 * La cartera sin Premium: caben 3 marcas; la 4.ª abre el aviso con los
 * planes, pero las que ya están se siguen viendo. Con Premium, sin límite.
 * Cada plazo ofrece «¿Te ayudamos a presentarla?» (WhatsApp con Empírica), y
 * el límite y ese botón se miden en la analítica.
 */
async function probarCupoDeCartera(navegador) {
    console.log('\nCartera: plan gratuito y servicios');
    const contexto = await navegador.newContext({ viewport: { width: 1280, height: 900 }, locale: 'es-MX' });
    await contexto.route('**/googletagmanager.com/**', r => r.fulfill({ status: 200, contentType: 'text/javascript', body: '' }));
    await contexto.addInitScript(() => { window.TSJ_GA_ID = 'G-PRUEBA'; try { localStorage.setItem('tour_bienvenida_visto', '1'); } catch (e) {} });
    const page = await contexto.newPage();
    const errores = [];
    page.on('pageerror', e => errores.push(e.message));
    try {
        await page.goto(`http://localhost:${PUERTO}/`, { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => typeof db !== 'undefined' && !!db && window.CARTERA_MARCAS && typeof medir === 'function', { timeout: 15000 });
        await page.waitForTimeout(800);
        const r = await page.evaluate(async () => {
            const pausa = ms => new Promise(res => setTimeout(res, ms));
            const eventos = () => (window.dataLayer || []).filter(a => a[0] === 'event').map(a => [a[1], a[2]]);
            const out = {};
            estadoPremium.activo = false;
            navegarA('impi'); await pausa(200);
            cambiarTabIMPI('cartera'); await pausa(400);
            const cupoTexto = () => { const el = document.getElementById('cm-cupo'); return el && !el.hidden ? el.textContent.replace(/\s+/g, ' ').trim() : ''; };
            out.cupoVacio = cupoTexto();
            const alta = async (datos) => {
                document.querySelector('[data-cm="agregar"]').click(); await pausa(400);
                const titulo = document.getElementById('modal-titulo').textContent;
                if (!/Agregar marca/.test(titulo)) return titulo;
                for (const [k, v] of Object.entries(datos)) document.getElementById('cm-f-' + k).value = v;
                document.getElementById('cm-guardar').click(); await pausa(600);
                return 'ok';
            };
            const hace3 = new Date(); hace3.setFullYear(hace3.getFullYear() - 3); hace3.setDate(hace3.getDate() - 10);
            const dia = d => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
            out.altas = [
                await alta({ denominacion: 'UNO', registro: '2500001', estatus: 'REGISTRADA', fechaConcesion: dia(hace3), titular: 'Ana' }),
                await alta({ denominacion: 'DOS', expediente: '2700002' }),
                await alta({ denominacion: 'TRES', expediente: '2700003' })
            ];
            out.cupoLleno = cupoTexto();
            out.verPlanes = !!document.querySelector('#cm-cupo [data-cm="planes"]');
            // La cuarta: el aviso con los planes, sin formulario.
            const cuarta = await alta({ denominacion: 'CUATRO', expediente: '2700004' });
            out.cuarta = cuarta;
            out.aviso = document.getElementById('modal-body').textContent.replace(/\s+/g, ' ');
            out.limiteMedido = eventos().find(e => e[0] === 'limite_alcanzado');
            cerrarModal(); await pausa(200);
            out.siguenTres = document.querySelectorAll('#cm-lista tr[data-uid]').length;
            // Desde MARCia: una nueva también topa; una que ya está, se abre.
            await CARTERA_MARCAS.agregarDesde({ denominacion: 'NUEVA DE MARCIA', expediente: '9999999' }); await pausa(400);
            out.desdeMARCia = document.getElementById('modal-titulo').textContent;
            cerrarModal(); await pausa(200);
            await CARTERA_MARCAS.agregarDesde({ denominacion: 'DOS', expediente: '2700002' }); await pausa(400);
            out.yaEstaba = document.getElementById('modal-titulo').textContent;
            cerrarModal(); await pausa(200);
            // El plazo de UNO ofrece ayuda de Empírica por WhatsApp.
            document.querySelector('#cm-lista tr[data-uid] [data-cm="plazos"]').click(); await pausa(400);
            const enlace = document.querySelector('.cm-servicio');
            out.servicio = enlace ? { texto: enlace.textContent.trim(), href: enlace.getAttribute('href'), destino: enlace.getAttribute('target') } : null;
            if (enlace) {
                enlace.addEventListener('click', e => e.preventDefault());
                enlace.click();
            }
            out.servicioMedido = eventos().find(e => e[0] === 'servicio_cartera');
            cerrarModal(); await pausa(200);
            // Con Premium: sin aviso de cupo y la cuarta sí entra.
            estadoPremium.activo = true;
            await CARTERA_MARCAS.refrescar(); await pausa(300);
            out.cupoPremium = cupoTexto();
            out.cuartaPremium = await alta({ denominacion: 'CUATRO', expediente: '2700004' });
            out.cuatro = (await CARTERA_MARCAS.leer()).filter(m => !m.eliminada).length;
            // Si el Premium vence, las cuatro siguen a la vista.
            estadoPremium.activo = false;
            await CARTERA_MARCAS.refrescar(); await pausa(300);
            out.vencido = [document.querySelectorAll('#cm-lista tr[data-uid]').length, cupoTexto()];
            out.medidas = ['elegirPlanPremium', 'subirLogotipoMARCia', 'mostrarModalLimite'].map(f => !!(window[f] && window[f].__medida));
            out.todo = JSON.stringify(window.dataLayer);
            return out;
        });
        igual('cupo: sin Premium se ve cuántas caben', r.cupoVacio, '0 de 3 marcas en el plan gratuito');
        igual('cupo: caben tres', r.altas, ['ok', 'ok', 'ok']);
        igual('cupo: lleno, lo dice y ofrece los planes', [r.cupoLleno, r.verPlanes], ['3 de 3 marcas en el plan gratuito · Ver planes', true]);
        verificar('cupo: la cuarta abre el aviso del límite', /Límite de la cartera de marcas/.test(r.cuarta), r.cuarta);
        verificar('cupo: que dice cuántas caben y que las que hay siguen a la vista', /hasta 3 marcas en la cartera/.test(r.aviso) && /siguen a la vista/.test(r.aviso), r.aviso);
        igual('cupo: y no borra ni oculta nada', r.siguenTres, 3);
        verificar('cupo: desde MARCia, una nueva también topa', /Límite de la cartera de marcas/.test(r.desdeMARCia), r.desdeMARCia);
        verificar('cupo: una que ya está se abre para revisarla', /DOS/.test(r.yaEstaba), r.yaEstaba);
        verificar('servicios: el plazo ofrece ayuda de Empírica', !!r.servicio && /¿Te ayudamos a presentarla\?/.test(r.servicio.texto) && r.servicio.destino === '_blank', JSON.stringify(r.servicio));
        verificar('servicios: por WhatsApp, con la marca y el plazo', !!r.servicio && r.servicio.href.startsWith('https://wa.me/529981399930?text=') &&
            /declaración de uso de la marca «UNO» \(Reg\. 2500001; titular: Ana\)/.test(decodeURIComponent(r.servicio.href.split('text=')[1])), r.servicio && decodeURIComponent(r.servicio.href));
        igual('analítica: el límite se mide, con dónde se topó', r.limiteMedido && r.limiteMedido[1], { origen: 'marcas' });
        igual('analítica: y el clic en «¿Te ayudamos?»', r.servicioMedido && r.servicioMedido[1], { origen: 'declaracion_uso' });
        verificar('analítica: sin datos de las marcas', !/UNO|2500001|Ana/.test(r.todo), r.todo.slice(0, 300));
        igual('analítica: también el plan elegido, la búsqueda por logotipo y el límite', r.medidas, [true, true, true]);
        igual('premium: sin aviso de cupo y la cuarta entra', [r.cupoPremium, r.cuartaPremium, r.cuatro], ['', 'ok', 4]);
        igual('premium vencido: las cuatro siguen a la vista', r.vencido, [4, '4 marcas; el plan gratuito permite 3 (las que tienes siguen a la vista) · Ver planes']);
        igual('cupo: sin errores de JavaScript', errores, []);
    } finally {
        await contexto.close();
    }
}

/**
 * Avisos por correo de los plazos de la cartera: un mes, dos semanas y una
 * semana antes de que venzan, uno por vez y sin repetir. Los demás pendientes
 * siguen con los de la configuración (1, 3 y 7 días). EmailJS se simula.
 */
async function probarAvisosDePlazos(navegador) {
    console.log('\nAvisos por correo de los plazos de marca');
    const contexto = await navegador.newContext({ viewport: { width: 1280, height: 900 }, locale: 'es-MX' });
    await contexto.addInitScript(() => { try { localStorage.setItem('tour_bienvenida_visto', '1'); } catch (e) {} });
    const page = await contexto.newPage();
    const errores = [];
    page.on('pageerror', e => errores.push(e.message));
    try {
        await page.goto(`http://localhost:${PUERTO}/`, { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => typeof db !== 'undefined' && !!db && typeof verificarRecordatoriosPendientes === 'function', { timeout: 15000 });
        await page.waitForTimeout(800);
        const r = await page.evaluate(async () => {
            const enviados = [];
            window.emailjs = { init() {}, send: async (s, t, params) => { enviados.push(params); return { status: 200 }; } };
            for (const [k, v] of [['email_service_id', 's'], ['email_public_key', 'k'], ['email_template_id', 't'], ['email_destino', 'yo@ejemplo.com'],
                ['recordatorios_config', JSON.stringify({ unDia: true, tresDias: true, unaSemana: true })]]) await guardarConfig(k, v);
            localStorage.removeItem('recordatorios_enviados');
            const en = n => { const d = new Date(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() + n); return d.toISOString(); };
            const marca = (titulo, dias) => crearPendienteCore({ titulo, fechaLimite: en(dias), diasAviso: [30, 14, 7], origen: { tipo: 'cartera_marcas' } });
            await marca('Renovación: «A»', 20);
            await marca('Renovación: «B»', 10);
            await marca('Declaración de uso: «C»', 5);
            await marca('Renovación: «D»', 40);
            await crearPendienteCore({ titulo: 'Contestar demanda', fechaLimite: en(5) });
            await crearPendienteCore({ titulo: 'Ofrecer pruebas', fechaLimite: en(20) });
            await verificarRecordatoriosPendientes(true);
            const primera = enviados.map(p => JSON.stringify(p));
            const titulos = (lista) => ['«A»', '«B»', '«C»', '«D»', 'Contestar demanda', 'Ofrecer pruebas'].filter(t => lista.some(x => x.includes(t)));
            const faltan = (lista, t) => (lista.find(x => x.includes(t)) || '').match(/Faltan: (\d+) d/);
            const out = {
                avisados: titulos(primera),
                diasA: faltan(primera, '«A»') && faltan(primera, '«A»')[1],
                claves: Object.keys(JSON.parse(localStorage.getItem('recordatorios_enviados') || '{}')).map(k => k.replace(/^pendiente_\d+_/, '')).sort()
            };
            enviados.length = 0;
            await verificarRecordatoriosPendientes(true);
            out.repetidos = enviados.length;
            return out;
        });
        igual('avisos: van los que están dentro de un mes; el de 40 días todavía no', r.avisados, ['«A»', '«B»', '«C»', 'Contestar demanda']);
        igual('avisos: a 20 días, el aviso de un mes dice cuánto falta', r.diasA, '20');
        igual('avisos: uno por pendiente, el más cercano (30, 14 y 7 para las marcas; 7 para lo demás)', r.claves, ['umbral14', 'umbral30', 'umbral7', 'umbral7']);
        igual('avisos: abrir la app otra vez no los repite', r.repetidos, 0);
        igual('avisos: sin errores de JavaScript', errores, []);
    } finally {
        await contexto.close();
    }
}

/**
 * Causas penales del TSJ: sus juzgados no publican en estrados. Un expediente
 * penal ofrece, en vez de los estrados, sus tocas en las salas penales y la
 * agenda de audiencias del juzgado.
 */
async function probarCausasPenales(navegador) {
    console.log('\nCausas penales: salas y agenda');
    const contexto = await navegador.newContext({ viewport: { width: 1280, height: 900 }, locale: 'es-MX', timezoneId: 'America/Cancun' });
    await contexto.addInitScript(() => { try { localStorage.setItem('tour_bienvenida_visto', '1'); } catch (e) {} });
    const page = await contexto.newPage();
    const errores = [];
    page.on('pageerror', e => errores.push(e.message));
    try {
        await page.goto(`http://localhost:${PUERTO}/`, { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => typeof crearExpedienteCore === 'function' && typeof db !== 'undefined' && !!db && window.ESTRADOS_PENALES,
            { timeout: 15000 });
        await page.waitForTimeout(800);

        // Alta desde el formulario: el juzgado penal está en la lista.
        const enLista = await page.evaluate(() => {
            const sel = document.getElementById('expediente-juzgado');
            return [...sel.querySelectorAll('option')].some(o => o.value === 'JUZGADO PENAL ORAL CANCUN');
        });
        igual('penal: el juzgado penal se puede elegir al dar de alta', enLista, true);

        const r = await page.evaluate(async () => {
            const abiertas = [];
            window.open = (url) => { abiertas.push(url); return { focus() {} }; };
            const id = await crearExpedienteCore({ numero: 'C.A. 339/2023', institucion: 'TSJ', juzgado: 'JUZGADO PENAL ORAL CANCUN' });
            const civil = await crearExpedienteCore({ numero: '1/2026', institucion: 'TSJ', juzgado: 'JUZGADO PRIMERO CIVIL CANCUN' });
            navegarA('expedientes');
            await cargarExpedientes();
            await new Promise(res => setTimeout(res, 300));
            const html = document.body.innerHTML;
            const out = {
                boton: html.includes(`ESTRADOS_PENALES.abrirDeExpediente(${id}, event)`),
                sinEstrados: !html.includes(`abrirEstradosExpediente(${id}, event)`),
                civilConEstrados: html.includes(`abrirEstradosExpediente(${civil}, event)`),
                categoria: (await obtenerExpediente(id)).categoria
            };
            await ESTRADOS_PENALES.abrirDeExpediente(id);
            await new Promise(res => setTimeout(res, 200));
            out.titulo = document.getElementById('modal-titulo').textContent;
            out.salas = [...document.querySelectorAll('#estp-salas a')].map(a => new URL(a.href).searchParams.get('int') + ':' + new URL(a.href).searchParams.get('findexp'));
            out.anteriores = document.querySelectorAll('#estp-anteriores a').length;
            out.juzgado = document.getElementById('estp-juzgado').value;
            document.getElementById('estp-fecha').value = '2026-11-24';
            document.getElementById('estp-agenda').click();
            out.agenda = abiertas[abiertas.length - 1] || null;
            // Otra causa escrita en la ventana: los enlaces se rehacen.
            const campo = document.getElementById('estp-valor');
            campo.value = '45/2025';
            campo.dispatchEvent(new Event('input'));
            out.otra = [...document.querySelectorAll('#estp-salas a')].every(a => new URL(a.href).searchParams.get('findexp') === '45/2025');
            cerrarModal();

            // La búsqueda del TSJ con un juzgado penal abre la misma ventana.
            navegarA('busqueda');
            await new Promise(res => setTimeout(res, 300));
            if (typeof poblarSelectJuzgados === 'function') poblarSelectJuzgados('tsj-juzgado');
            document.getElementById('tsj-juzgado').value = 'TRIBUNAL DE JUICIO ORAL CHETUMAL';
            document.getElementById('tsj-valor').value = '12/2026';
            const antes = abiertas.length;
            ejecutarBusquedaTSJ();
            await new Promise(res => setTimeout(res, 200));
            out.formulario = {
                modal: document.getElementById('modal-overlay').classList.contains('active') && /12\/2026/.test(document.getElementById('modal-titulo').textContent),
                juzgado: document.getElementById('estp-juzgado').value,
                sinVentanas: abiertas.length === antes
            };
            cerrarModal();

            // La búsqueda global no ofrece juzgados sin estrados.
            if (typeof poblarCheckboxesJuzgados === 'function') poblarCheckboxesJuzgados();
            out.enGlobal = !!document.querySelector('.juzgado-global-cb[value="JUZGADO PENAL ORAL CANCUN"]');
            return out;
        });
        igual('penal: el expediente penal lleva el botón de salas y agenda', [r.boton, r.sinEstrados], [true, true]);
        igual('penal: el civil sigue con sus estrados', r.civilConEstrados, true);
        igual('penal: queda en la categoría penal', r.categoria, 'PENAL - Juzgados y Tribunales de Juicio Oral');
        verificar('penal: la ventana dice la causa', /339\/2023/.test(r.titulo), r.titulo);
        igual('penal: busca la causa limpia en las cinco salas penales', r.salas.sort(), ['171:339/2023', '173:339/2023', '177:339/2023', '178:339/2023', '179:339/2023']);
        igual('penal: y aparte las salas anteriores', r.anteriores, 4);
        igual('penal: con el juzgado del expediente ya elegido para la agenda', r.juzgado, 'JUZGADO PENAL ORAL CANCUN');
        verificar('penal: la agenda abre la de su juzgado, desde la fecha elegida',
            !!r.agenda && /audiencias\/index\.php\?juzgado=154&area_id=1&fecha=2026-11-24$/.test(r.agenda), r.agenda);
        igual('penal: cambiar la causa en la ventana rehace las búsquedas', r.otra, true);
        igual('penal: la búsqueda del TSJ con un juzgado penal abre la ventana, sin ventanas vacías',
            r.formulario, { modal: true, juzgado: 'TRIBUNAL DE JUICIO ORAL CHETUMAL', sinVentanas: true });
        igual('penal: la búsqueda global no ofrece los juzgados sin estrados', r.enGlobal, false);
        igual('penal: sin errores de JavaScript', errores, []);
    } finally {
        await contexto.close();
    }
}

async function probarEstradosLaborales(navegador) {
    const contexto = await navegador.newContext({ viewport: { width: 1280, height: 900 }, locale: 'es-MX', timezoneId: 'America/Cancun' });
    const page = await contexto.newPage();
    const errores = [];
    page.on('pageerror', e => errores.push(e.message));
    const pausa = (ms) => page.waitForTimeout(ms);
    const EL = require('./docs/js/estrados-laborales.js');
    const N = EL.nucleo();
    const hoy = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Cancun' });
    const periodos = N.periodos(hoy, 'fin', 3, hoy, EL.MINIMO);
    // Lo publicado: en cada periodo una del expediente y una de otro; una del
    // mismo número en otra unidad; y una de antes del primer periodo.
    const filas = [];
    periodos.forEach(([a], i) => {
        filas.push({ u: '20', FECHA_ESTRADO: a, TIPO_EXP_DESC: 'DIT', NUM_EXP: 'DIT-21/2026', ACTOR: 'JUAN PÉREZ RUIZ', DEMANDADO: 'FGE', TIPO_ACUERDO_DESC: 'Acuerdo ' + (i + 1), RESOLUCION: '' });
        filas.push({ u: '20', FECHA_ESTRADO: a, TIPO_EXP_DESC: 'DIT', NUM_EXP: '55/2026', ACTOR: 'OTRA PERSONA', DEMANDADO: 'MUNICIPIO', TIPO_ACUERDO_DESC: 'Otro', RESOLUCION: '' });
    });
    filas.push({ u: '23', FECHA_ESTRADO: periodos[0][0], NUM_EXP: '21/2026', ACTOR: 'X', DEMANDADO: 'Y', TIPO_ACUERDO_DESC: 'De la Junta' });
    filas.push({ u: '20', FECHA_ESTRADO: N.sumar(periodos[0][0], -20), NUM_EXP: 'DIT-21/2026', ACTOR: 'JUAN PÉREZ RUIZ', DEMANDADO: 'FGE', TIPO_ACUERDO_DESC: 'Antiguo' });
    const simulada = `<!doctype html><meta charset="utf-8"><title>Estrados</title>
        <form id="formBusquedaEstrados"><select id="IdUR"><option value="20">TCA</option><option value="23">JLCA</option></select>
        <input id="FechaInicio"><input id="FechaFin"><button type="submit">Consultar</button></form><table id="tablaEstrados"></table>
        <script>
        const FILAS = ${JSON.stringify(filas)};
        window.consultas = [];
        for (const id of ['FechaInicio', 'FechaFin']) { const el = document.getElementById(id); el._flatpickr = { setDate(v) { el.value = v; }, clear() { el.value = ''; } }; }
        let datos = [], json, iniciada = false;
        const api = { ajax: { json: () => json }, clear() { datos = []; return api; }, draw() { return api; },
            rows: Object.assign(() => ({ data: () => ({ toArray: () => datos.slice() }) }), { add(r) { datos = datos.concat(r); return api; } }) };
        window.jQuery = () => ({ DataTable: () => api }); jQuery.fn = { DataTable: { isDataTable: () => iniciada } };
        window.tabla = () => datos;
        document.getElementById('formBusquedaEstrados').addEventListener('submit', (e) => {
            e.preventDefault();
            const q = { u: IdUR.value, i: FechaInicio.value, f: FechaFin.value };
            consultas.push(q);
            setTimeout(() => { iniciada = true; datos = FILAS.filter(r => r.u === q.u && r.FECHA_ESTRADO >= q.i && r.FECHA_ESTRADO <= q.f); json = { data: datos.slice() }; }, 120);
        });
        </script>`;
    await contexto.route(EL.URL_ESTRADOS + '**', r => r.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: simulada }));

    try {
        await page.goto(`http://localhost:${PUERTO}/`, { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => window.ESTRADOS_LABORALES && typeof crearExpedienteCore === 'function' && typeof db !== 'undefined' && !!db, { timeout: 15000 });
        await pausa(1000);
        const id = await page.evaluate(() => crearExpedienteCore({ numero: 'DIT-021/2026', institucion: 'OTRO', juzgado: 'Tribunal de Conciliación y Arbitraje', nombre: 'Pérez vs FGE' }));
        await page.evaluate(() => navegarA('expedientes'));
        await pausa(600);
        verificar('estrados laborales: el expediente del TCA tiene su botón', await page.locator(`button[onclick^="ESTRADOS_LABORALES.abrirDeExpediente(${id}"]`).count() > 0);
        await page.evaluate((i) => ESTRADOS_LABORALES.abrirDeExpediente(i), id);
        await pausa(400);
        verificar('estrados laborales: explica que el sitio solo deja periodos de 15 días', /periodo de 15 días como máximo/.test(await page.textContent('#modal-body')));
        igual('estrados laborales: propone el TCA y el número del expediente',
            [await page.inputValue('#estl-unidad'), await page.inputValue('#estl-buscar')], ['20', '21/2026']);
        await page.fill('#estl-cuantos', '3');
        await pausa(150);
        verificar('estrados laborales: enseña los tres periodos que se revisarán', /Se revisarán 3 periodos/.test(await page.textContent('#estl-lista')));
        await page.click('.estl-nav[data-nav="safari"]');
        verificar('estrados laborales: las instrucciones cambian por navegador', /Editar dirección/.test(await page.textContent('#estl-pasos')));
        await page.click('.estl-nav[data-nav="iphone"]');
        verificar('estrados laborales: en iPhone se abre desde el libro de Marcadores, no desde la barra',
            /libro de Marcadores/.test(await page.textContent('#estl-pasos')) && /No lo escribas en la barra/.test(await page.textContent('#estl-pasos')));
        igual('estrados laborales: en el teléfono no se ofrece arrastrar, sino copiar', await page.isVisible('#estl-enlace'), false);
        await page.click('.estl-nav[data-nav="android"]');
        verificar('estrados laborales: en Android se elige desde la barra de direcciones', /barra de direcciones/.test(await page.textContent('#estl-pasos')));
        verificar('estrados laborales: el código está a la vista para copiarlo a mano', /^javascript:/.test(await page.inputValue('#estl-codigo')));
        await page.click('.estl-nav[data-nav="safari"]');
        const href = await page.getAttribute('#estl-enlace', 'href');
        verificar('estrados laborales: el marcador es un javascript:', /^javascript:/.test(href || ''));
        await page.click('#estl-enlace');
        await pausa(200);
        verificar('estrados laborales: pulsarlo en la app no lo corre ahí', !(await page.evaluate(() => !!document.getElementById('tsjf-estrados'))));

        // En la página de estrados: se pulsa el marcador.
        const sitio = await contexto.newPage();
        sitio.on('pageerror', e => errores.push('sitio: ' + e.message));
        await sitio.goto(EL.URL_ESTRADOS, { waitUntil: 'domcontentloaded' });
        await sitio.evaluate((codigo) => { (0, eval)(codigo); }, decodeURIComponent(href.slice('javascript:'.length)));
        await sitio.waitForSelector('#tsjf-estrados');
        verificar('estrados laborales: el panel también explica los 15 días y los periodos', /periodos de 15 días/.test(await sitio.textContent('#tsjf-estrados')) &&
            /Se revisarán 3 periodos/.test(await sitio.textContent('#tsjf-estrados [data-lista]')));
        await sitio.click('#tsjf-estrados [data-ir]');
        await sitio.waitForFunction(() => /publicaciones de tus expedientes/.test(document.querySelector('#tsjf-estrados [data-estado]').textContent), null, { timeout: 30000 });
        const consultas = await sitio.evaluate(() => window.consultas);
        igual('estrados laborales: consulta los tres periodos en el TCA, con las fechas armadas',
            consultas, periodos.map(([i, f]) => ({ u: '20', i, f })));
        const enTabla = await sitio.evaluate(() => window.tabla().map(f => f.TIPO_ACUERDO_DESC));
        igual('estrados laborales: la tabla queda solo con lo del expediente, de todos los periodos', enTabla, ['Acuerdo 1', 'Acuerdo 2', 'Acuerdo 3']);
        verificar('estrados laborales: el panel lo resume', /3 publicaciones de tus expedientes/.test(await sitio.textContent('#tsjf-estrados')));

        // Pulsado fuera de la página de estrados, ofrece ir a ella.
        const otra = await contexto.newPage();
        await otra.goto(`http://localhost:${PUERTO}/`, { waitUntil: 'domcontentloaded' });
        otra.once('dialog', d => d.accept());
        await Promise.all([
            otra.waitForURL(EL.URL_ESTRADOS + '**', { timeout: 10000 }).catch(() => {}),
            otra.evaluate((codigo) => { (0, eval)(codigo); }, decodeURIComponent(href.slice('javascript:'.length)))
        ]);
        verificar('estrados laborales: fuera de la página de estrados, lleva a ella', otra.url().startsWith(EL.URL_ESTRADOS), otra.url());

        // Desde un teléfono, la ventana elige sola sus pasos.
        for (const [nombre, ua, esperado] of [
            ['iPhone', 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1', 'iphone'],
            ['Android', 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Mobile Safari/537.36', 'android']
        ]) {
            const movil = await navegador.newContext({ viewport: { width: 390, height: 844 }, userAgent: ua, isMobile: true, hasTouch: true });
            const pm = await movil.newPage();
            await pm.goto(`http://localhost:${PUERTO}/`, { waitUntil: 'domcontentloaded' });
            await pm.waitForFunction(() => window.ESTRADOS_LABORALES && typeof db !== 'undefined' && !!db, { timeout: 15000 });
            await pm.evaluate(() => ESTRADOS_LABORALES.abrir());
            await pm.waitForSelector('.estl-nav.activa');
            igual(`estrados laborales: en ${nombre} se eligen solos sus pasos`, await pm.getAttribute('.estl-nav.activa', 'data-nav'), esperado);
            const desborde = await pm.evaluate(() => { const b = document.getElementById('modal-body'); return b.scrollWidth - b.clientWidth; });
            verificar(`estrados laborales: la ventana cabe en la pantalla de ${nombre}`, desborde <= 1, 'desborde de ' + desborde + 'px');
            await movil.close();
        }
        igual('estrados laborales: sin errores', errores, []);
    } finally {
        await contexto.close();
    }
}

// Sesiones de los Tribunales Colegiados (sesiones-pjf.js): la tarjeta de
// Inicio que avisa si un asunto registrado en un tribunal colegiado (amparo
// directo, amparo en revisión, queja…) está listado para sesión. Es una
// función de Premium. El proxy se simula —test_sesiones.js prueba lo que hace
// con SISE y con las licencias—; aquí se mira lo que la app hace en pantalla.
async function probarSesionesPJF(navegador) {
    const contexto = await navegador.newContext({ viewport: { width: 1280, height: 900 }, locale: 'es-MX', timezoneId: 'America/Cancun' });
    const page = await contexto.newPage();
    const errores = [];
    page.on('pageerror', e => errores.push(e.message));
    const pausa = (ms) => page.waitForTimeout(ms);
    const S = require('./docs/js/sesiones-pjf.js');
    const TCC1 = 'Primer Tribunal Colegiado del Vigésimo Séptimo Circuito';
    const TCC3 = 'Tercer Tribunal Colegiado del Vigésimo Séptimo Circuito, con residencia en Cancún, Quintana Roo';
    const PASE = 'pase-de-premium.firma';
    const PASE_PRUEBA = 'pase-de-prueba.firma';

    // El proxy simulado. /cuota da el pase: de Premium si viene una licencia
    // (o lo niega, según `licencia`) y, sin ella, las 2 consultas de prueba.
    // /api/sesiones: el 677/2023 del primer tribunal sesiona el
    // jueves de la primera semana; el tercero no tiene nada (o falla, según
    // el modo). En modo 'anterior' responde como el proxy que solo revisaba
    // amparos directos: sin "version".
    const pedidas = [];
    const cuotas = [];
    let modo = 'listado';
    let licencia = 'reconocida';
    let pruebasUsadas = 0;
    await contexto.route('**/cuota', async (r) => {
        const cuerpo = JSON.parse(r.request().postData() || '{}');
        cuotas.push({ tipo: cuerpo.tipo, codigo: (cuerpo.licencia && cuerpo.licencia.codigo) || null });
        let datos;
        if (cuerpo.tipo !== 'sesiones') datos = { servidor: false, permitido: true };
        else if (cuerpo.licencia && licencia === 'reconocida') datos = { servidor: true, permitido: true, premium: true, pase: PASE };
        else if (cuerpo.licencia || pruebasUsadas >= 2) datos = { servidor: true, permitido: false, usados: 2, limite: 2 };
        else datos = { servidor: true, permitido: true, usados: ++pruebasUsadas, limite: 2, pase: PASE_PRUEBA };
        return r.fulfill({ status: 200, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify(datos) });
    });
    await contexto.route('**/api/sesiones**', async (r) => {
        const cabeceras = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*' };
        if (r.request().method() === 'OPTIONS') return r.fulfill({ status: 204, headers: cabeceras });
        const u = new URL(r.request().url());
        const exp = u.searchParams.get('exp') || '';
        pedidas.push({ desde: u.searchParams.get('desde'), hasta: u.searchParams.get('hasta'), filtro: u.searchParams.get('filtro'), exp, refresh: u.searchParams.get('refresh'), pase: r.request().headers()['x-tsj-cuota'] || null });
        if (modo === 'caido' && exp.startsWith('1319:')) {
            return r.fulfill({ status: 502, contentType: 'application/json', headers: cabeceras, body: JSON.stringify({ error: 'SISE no respondió' }) });
        }
        if (modo === 'callado') {
            // SISE no contesta: el proxy se rinde y lo dice (sin leer ninguna lista).
            return r.fulfill({ status: 200, contentType: 'application/json; charset=utf-8', headers: cabeceras, body: JSON.stringify({
                version: 3, modo: 'expedientes', desde: u.searchParams.get('desde'), hasta: u.searchParams.get('hasta'), filtro: 'sesion', cache: false, completo: false, sesiones: [],
                errores: [{ etapa: 'calendario', organismoId: exp.split(':')[0], mes: u.searchParams.get('desde').slice(0, 7), mensaje: 'SISE no respondió en 15 segundos', nota: 'No se revisaron los días de ese mes', sinRespuesta: true }],
                resumen: { organismos: 1, expedientes: 1, listasConsultadas: 0, listasFallidas: 0, llamadas: 1, sinRespuesta: 1 }
            }) });
        }
        const sesiones = [];
        if (modo !== 'vacio' && exp.includes('1319:16/2026~*')) {
            // Un expediente sin tipo de asunto: el proxy lo encuentra por número.
            sesiones.push({
                expediente: '16/2026', tipoAsunto: 'Queja', organismoId: '1319', neun: '5',
                fechaSesion: S.sumarDias(u.searchParams.get('desde'), 4), tipoSesion: 'Extraordinaria',
                ponente: 'Lina Victoria Bolio Pasos', secretario: '', resultado: '', sentencia: '', autoridad: 'Juzgado', coincidencia: 'numero'
            });
        }
        if (modo !== 'vacio' && exp.includes('462:677/2023')) {
            sesiones.push({
                expediente: '677/2023', tipoAsunto: 'Amparo Directo', organismoId: '462', neun: '33638865',
                fechaSesion: S.sumarDias(u.searchParams.get('desde'), 3), tipoSesion: 'Ordinaria',
                ponente: 'Maria Teresa <b>Rodriguez</b>', secretario: 'Carlos Hernández García',
                resultado: '', sentencia: '', autoridad: 'Junta Especial', coincidencia: 'expediente'
            });
        }
        return r.fulfill({
            status: 200, contentType: 'application/json; charset=utf-8', headers: cabeceras,
            body: JSON.stringify(Object.assign(modo === 'anterior' ? {} : { version: 2 },
                { desde: u.searchParams.get('desde'), hasta: u.searchParams.get('hasta'), filtro: 'sesion', cache: false, completo: true, sesiones, errores: [], resumen: {} }))
        });
    });

    const abrir = async () => {
        await page.goto(`http://localhost:${PUERTO}/`, { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => window.SESIONES_PJF && typeof crearExpedienteCore === 'function' && typeof db !== 'undefined' && !!db, { timeout: 15000 });
        await pausa(1800);
    };
    const tarjeta = () => page.evaluate(() => {
        const t = document.getElementById('sesiones-pjf');
        const cuerpo = document.getElementById('sesiones-pjf-cuerpo');
        const controles = t.querySelector('.sesiones-pjf-controles');
        return {
            visible: !t.hidden && t.offsetHeight > 0,
            controles: !!controles && controles.offsetHeight > 0,
            texto: cuerpo.innerText.replace(/\s+/g, ' ').trim(),
            filas: cuerpo.querySelectorAll('.sesiones-pjf-fila').length,
            html: cuerpo.innerHTML
        };
    });
    // La licencia, como la deja activar Premium (y guardada, para que
    // sobreviva a recargar). La verificación periódica se da por hecha hoy.
    const ponerPremium = (activo) => page.evaluate((a) => {
        estadoPremium.activo = a;
        estadoPremium.codigo = a ? 'LIC-PRUEBA' : null;
        estadoPremium.dispositivoId = a ? obtenerDeviceId() : null;
        guardarEstadoPremium();
        localStorage.setItem('_tsjLastVerif', String(Date.now()));
        return actualizarUIPremium();
    }, activo);
    // Lo que la app debe pedir hoy, calculado con su propio motor.
    const hoy = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Cancun' });
    const dosSemanas = S.rangoDeSemanas(hoy, 2);
    const cuatroSemanas = S.rangoDeSemanas(hoy, 4);

    try {
        // ---- Sin Premium: 2 consultas de prueba, cuando el usuario las pide ----
        await abrir();
        await page.evaluate(() => crearExpedienteCore({ numero: '5/2025', institucion: 'TSJ', juzgado: 'JUZGADO PRIMERO CIVIL CANCUN' }));
        await pausa(2200);
        let t = await tarjeta();
        igual('sesiones PJF: sin asuntos en tribunales colegiados, la tarjeta no aparece ni se consulta nada', [t.visible, pedidas.length], [false, 0]);

        await page.evaluate((a) => crearExpedienteCore({ numero: '677/2023', institucion: 'PJF', juzgado: a, pjfOrgId: '462', pjfTipoAsunto: '10' }), TCC1);
        await pausa(2500);
        t = await tarjeta();
        verificar('sesiones PJF: sin Premium, quien lleva asuntos en colegiados ve la oferta: función de Premium con 2 consultas de prueba',
            t.visible && /Función de Premium, con 2 consultas de prueba/.test(t.texto) && /tu asunto en un tribunal colegiado/.test(t.texto) &&
            /Te quedan 2 de 2 consultas de prueba/.test(t.texto), t.texto);
        igual('sesiones PJF: sin Premium nada se consulta solo, ni se pide pase, ni hay controles de periodo',
            [pedidas.length, cuotas.filter(c => c.tipo === 'sesiones').length, t.controles, t.filas], [0, 0, false, 0]);

        await page.click('#sesiones-pjf-cuerpo [data-sesiones-prueba]');
        await pausa(2000);
        t = await tarjeta();
        igual('sesiones PJF: "Consultar ahora" pide su pase de prueba (sin licencia) y consulta con él',
            [cuotas.filter(c => c.tipo === 'sesiones'), pedidas.map(p => [p.exp, p.pase])], [[{ tipo: 'sesiones', codigo: null }], [['462:677/2023', PASE_PRUEBA]]]);
        verificar('sesiones PJF: muestra el asunto listado y cuánto queda de la prueba',
            t.filas === 1 && t.texto.includes('Amparo Directo 677/2023') && /Sin Premium la app no lo revisa sola\. Te queda 1 de 2 consultas de prueba/.test(t.texto), t.texto);
        await page.evaluate(() => navegarA('config'));
        await pausa(600);
        igual('sesiones PJF: en Configuración, la barra del plan gratuito cuenta la consulta usada', await page.textContent('#limit-sesiones'), '1 / 2');
        await page.evaluate(() => navegarA('inicio'));

        let antes = pedidas.length;
        await abrir();
        t = await tarjeta();
        igual('sesiones PJF: al reabrir sin Premium se enseña lo último consultado, sin gastar otra consulta',
            [pedidas.length - antes, cuotas.filter(c => c.tipo === 'sesiones').length, t.filas, /Te queda 1 de 2 consultas de prueba/.test(t.texto)], [0, 1, 1, true]);

        await page.click('#sesiones-pjf-cuerpo [data-sesiones-prueba]');
        await pausa(2000);
        t = await tarjeta();
        igual('sesiones PJF: "Consultar de nuevo" gasta la segunda y vuelve a preguntar al proxy',
            [cuotas.filter(c => c.tipo === 'sesiones').length, pedidas.slice(antes).map(p => [p.exp, p.refresh, p.pase])], [2, [['462:677/2023', '1', PASE_PRUEBA]]]);
        verificar('sesiones PJF: tras la segunda ya no ofrece otra: solo Premium',
            t.filas === 1 && /Ya usaste tus 2 consultas de prueba/.test(t.texto) && !/Consultar de nuevo/.test(t.texto) && /Ver planes Premium/.test(t.texto), t.texto);

        // Un fallo no gasta otra consulta: el permiso dura unos minutos.
        modo = 'caido';
        await page.evaluate((b) => crearExpedienteCore({ numero: '88/2026', institucion: 'PJF', juzgado: b, pjfOrgId: '1319', pjfTipoAsunto: '10' }), TCC3);
        await pausa(2500);
        t = await tarjeta();
        antes = pedidas.length;
        verificar('sesiones PJF: agotada la prueba, un asunto nuevo ya no se puede consultar: invitación a Premium, sin llamar a nadie',
            /Función exclusiva de Premium/.test(t.texto) && /Ya usaste tus 2 consultas de prueba/.test(t.texto) && /alguno de tus 2 asuntos/.test(t.texto) &&
            !/Consultar ahora/.test(t.texto) && t.filas === 0, t.texto);
        await page.click('#sesiones-pjf-cuerpo [data-sesiones-premium]');
        await pausa(600);
        igual('sesiones PJF: el botón lleva a los planes Premium', await page.evaluate(() => document.querySelector('.page.active').id), 'page-config');
        igual('sesiones PJF: y nada de esto consultó', [pedidas.length - antes, cuotas.filter(c => c.tipo === 'sesiones').length], [0, 2]);
        modo = 'listado';
        await page.evaluate(async () => { for (const e of await obtenerExpedientes()) if (e.numero === '88/2026') await eliminarExpedienteCore(e.id, true); });
        await pausa(2500);

        // ---- Se activa Premium (sin recargar) ----
        await page.evaluate(() => navegarA('inicio'));
        antes = pedidas.length;
        await ponerPremium(true);
        await pausa(3000);
        t = await tarjeta();
        verificar('sesiones PJF: al activar Premium la tarjeta cambia sola: resultado, controles de periodo y nada de la prueba',
            t.visible && t.filas === 1 && t.controles && !/consultas de prueba|Ver planes Premium/.test(t.texto), t.texto);
        igual('sesiones PJF: (lo consultado hace un momento se recuerda: no hace falta preguntar otra vez)', pedidas.length - antes, 0);
        await page.click('#sesiones-pjf-actualizar');
        await pausa(2000);
        igual('sesiones PJF: con Premium el pase se pide con la licencia', cuotas.filter(c => c.tipo === 'sesiones').slice(-1), [{ tipo: 'sesiones', codigo: 'LIC-PRUEBA' }]);
        igual('sesiones PJF: y la consulta viaja con ese pase, del lunes de esta semana al viernes de la siguiente',
            pedidas.slice(antes), [{ desde: dosSemanas.desde, hasta: dosSemanas.hasta, filtro: 'sesion', exp: '462:677/2023', refresh: '1', pase: PASE }]);

        // ---- Un asunto nuevo se revisa sin recargar la página ----
        // (El fallo: se daba de alta, se volvía a Inicio y la tarjeta no se enteraba.)
        antes = pedidas.length;
        await page.evaluate(async (b) => {
            navegarA('expedientes');
            await crearExpedienteCore({ numero: '88/2026', institucion: 'PJF', juzgado: b, pjfOrgId: '1319', pjfTipoAsunto: '10' });
            await crearExpedienteCore({ numero: '90/2026', institucion: 'PJF', juzgado: b, pjfOrgId: '1319', pjfTipoAsunto: '11' });
            // Fuera: un juzgado de distrito y un Colegiado de Apelación.
            await crearExpedienteCore({ numero: '50/2026', institucion: 'PJF', juzgado: 'Juzgado Segundo de Distrito en el Estado de Quintana Roo', pjfTipoAsunto: 'Amparo Indirecto' });
            await crearExpedienteCore({ numero: '12/2026', institucion: 'PJF', juzgado: 'Tribunal Colegiado de Apelación del Vigésimo Séptimo Circuito, con residencia en Cancún, Quintana Roo', pjfOrgId: '4372', pjfTipoAsunto: '10' });
            navegarA('inicio');
        }, TCC3);
        await pausa(3000);
        t = await tarjeta();
        // (Si entre un alta y la siguiente pasa más de un segundo hay una
        // consulta intermedia; lo que cuenta es cómo queda al final.)
        igual('sesiones PJF: al dar de alta asuntos y volver a Inicio se consulta de nuevo, sin recargar: una vez por tribunal, cada asunto con su tipo',
            pedidas.slice(antes).slice(-2).map(p => [p.exp, p.refresh, p.pase]), [
                ['462:677/2023', null, PASE],
                ['1319:88/2026,1319:90/2026~amparo en revision', null, PASE]
            ]);
        verificar('sesiones PJF: (y sí hubo consulta nueva)', pedidas.length > antes);
        igual('sesiones PJF: el asunto listado sale en una fila', t.filas, 1);
        verificar('sesiones PJF: con su fecha, tipo de sesión, expediente, tribunal y ponente',
            t.texto.includes(S.fechaLarga(S.sumarDias(dosSemanas.desde, 3), hoy)) && /Sesión ordinaria/.test(t.texto) &&
            t.texto.includes('Amparo Directo 677/2023') && t.texto.includes(TCC1) && /Ponente: Maria Teresa/.test(t.texto), t.texto);
        verificar('sesiones PJF: lo que viene de fuera se pinta como texto, no como HTML', t.html.includes('&lt;b&gt;Rodriguez&lt;/b&gt;') && !/<b>Rodriguez/.test(t.html));
        verificar('sesiones PJF: dice cuántos revisó y en qué periodo', t.texto.includes('Se revisaron 3 asuntos en 2 tribunales colegiados, sesiones ' + S.periodoTexto(dosSemanas)), t.texto);
        const sin = () => page.evaluate(() => {
            const d = document.querySelector('#sesiones-pjf-cuerpo .sesiones-pjf-sin');
            return d ? { titulo: d.querySelector('summary').textContent, abierta: d.open, asuntos: [...d.querySelectorAll('.sesiones-pjf-sin-fila strong')].map(x => x.textContent), tribunales: [...d.querySelectorAll('.sesiones-pjf-sin-fila small')].map(x => x.textContent) } : null;
        });
        let noListados = await sin();
        igual('sesiones PJF: debajo, los asuntos que se revisaron y no están en ninguna lista, con su tipo',
            [noListados.titulo, noListados.asuntos, noListados.abierta], ['2 asuntos revisados sin sesión listada', ['Amparo Directo 88/2026', 'Amparo en revisión 90/2026'], true]);
        verificar('sesiones PJF: cada uno con su tribunal', noListados.tribunales.every(x => x === TCC3), JSON.stringify(noListados.tribunales));
        igual('sesiones PJF: el selector marca 2 semanas', await page.inputValue('#sesiones-pjf-semanas'), '2');

        await page.click('#sesiones-pjf-cuerpo [data-sesiones-expediente]');
        await pausa(500);
        igual('sesiones PJF: tocar la fila abre el expediente',
            await page.evaluate(() => [document.getElementById('modal-overlay').classList.contains('active'), document.getElementById('modal-titulo').textContent]), [true, '677/2023']);
        await page.evaluate(() => cerrarModal());

        antes = pedidas.length;
        await page.evaluate(async () => { await crearNotaCore({ titulo: 'Una nota cualquiera' }); navegarA('notas'); navegarA('inicio'); });
        await pausa(2500);
        igual('sesiones PJF: si los asuntos no cambiaron (una nota nueva, ir y volver a Inicio) no se vuelve a consultar', pedidas.length - antes, 0);

        await abrir();
        t = await tarjeta();
        igual('sesiones PJF: al reabrir la app el resultado se recuerda y no se vuelve a consultar', [pedidas.length - antes, t.filas], [0, 1]);

        await page.selectOption('#sesiones-pjf-semanas', '4');
        await pausa(1500);
        igual('sesiones PJF: cambiar a 4 semanas consulta el periodo nuevo',
            pedidas.slice(antes).map(p => [p.desde, p.hasta, p.refresh]), [[cuatroSemanas.desde, cuatroSemanas.hasta, null], [cuatroSemanas.desde, cuatroSemanas.hasta, null]]);

        antes = pedidas.length;
        await abrir();
        igual('sesiones PJF: y el periodo elegido se conserva al reabrir', [await page.inputValue('#sesiones-pjf-semanas'), pedidas.length - antes], ['4', 0]);

        modo = 'vacio';
        await page.click('#sesiones-pjf-actualizar');
        await pausa(1500);
        t = await tarjeta();
        igual('sesiones PJF: "Actualizar" vuelve a consultar con refresh=1', pedidas.slice(antes).map(p => p.refresh), ['1', '1']);
        verificar('sesiones PJF: sin coincidencias dice "Sin asuntos listados en el periodo"', t.filas === 0 && t.texto.startsWith('Sin asuntos listados en el periodo'), t.texto);
        noListados = await sin();
        igual('sesiones PJF: y enumera, a la vista, los expedientes que no dieron resultado',
            [noListados.titulo, noListados.asuntos, noListados.abierta],
            ['3 asuntos revisados sin sesión listada', ['Amparo Directo 677/2023', 'Amparo Directo 88/2026', 'Amparo en revisión 90/2026'], true]);
        await page.click('#sesiones-pjf-cuerpo .sesiones-pjf-sin-fila >> nth=2');
        await pausa(500);
        igual('sesiones PJF: tocar uno de ellos abre su expediente',
            await page.evaluate(() => [document.getElementById('modal-overlay').classList.contains('active'), document.getElementById('modal-titulo').textContent]), [true, '90/2026']);
        await page.evaluate(() => cerrarModal());

        modo = 'caido';
        await page.click('#sesiones-pjf-actualizar');
        await pausa(1500);
        t = await tarjeta();
        verificar('sesiones PJF: si un tribunal no se pudo revisar, se avisa cuál y por qué',
            /No se pudieron revisar todas las listas/.test(t.texto) && t.texto.includes(TCC3) && /SISE no respondió/.test(t.texto), t.texto);
        verificar('sesiones PJF: y lo que sí se revisó se muestra igual', t.filas === 1 && t.texto.includes('Amparo Directo 677/2023'));
        verificar('sesiones PJF: sin afirmar que no hay asuntos listados', !/Sin asuntos listados/.test(t.texto));
        igual('sesiones PJF: ni dar por "sin sesión" los asuntos del tribunal que no se pudo revisar', await sin(), null);

        // SISE no contesta: con el primer tribunal ya se sabe; el segundo no
        // se pregunta (sería otra espera) y queda para «Reintentar».
        modo = 'callado';
        antes = pedidas.length;
        await page.click('#sesiones-pjf-actualizar');
        await pausa(1500);
        t = await tarjeta();
        igual('sesiones PJF: si SISE no contesta, no se sigue preguntando por los demás tribunales', pedidas.length - antes, 1);
        verificar('sesiones PJF: y lo dice, con «Reintentar» y sin afirmar que no hay asuntos',
            /No se pudieron revisar todas las listas/.test(t.texto) && /no respondió a tiempo/.test(t.texto) && /no se consultó porque el sistema del PJF no está respondiendo/.test(t.texto) &&
            t.texto.includes(TCC3) && !/Sin asuntos listados/.test(t.texto) && await page.locator('#sesiones-pjf-cuerpo [data-sesiones-reintentar]').count() === 1, t.texto);

        modo = 'listado';
        antes = pedidas.length;
        await abrir();
        t = await tarjeta();
        verificar('sesiones PJF: un resultado incompleto no se recuerda: al reabrir se vuelve a consultar', pedidas.length - antes === 2 && !/No se pudieron/.test(t.texto), t.texto);

        // Con el proxy anterior publicado (solo amparos directos, sin "version").
        modo = 'anterior';
        await page.click('#sesiones-pjf-actualizar');
        await pausa(1500);
        t = await tarjeta();
        verificar('sesiones PJF: un proxy anterior no se da por bueno para un amparo en revisión: se avisa que hay que publicarlo',
            /No se pudieron revisar todas las listas/.test(t.texto) && t.texto.includes(TCC3) && /publicarlo de nuevo/.test(t.texto) && !/Sin asuntos listados/.test(t.texto), t.texto);
        verificar('sesiones PJF: y el tribunal que solo tiene amparos directos sí se revisa con él', t.filas === 1 && t.texto.includes('Amparo Directo 677/2023'));

        // Un expediente de colegiado sin tipo de asunto: se busca por número.
        // Y se revisa en cuanto se guarda, sin salir de Inicio ni recargar.
        modo = 'listado';
        antes = pedidas.length;
        const idSinTipo = await page.evaluate((b) => crearExpedienteCore({ numero: '16/2026', institucion: 'PJF', juzgado: b, pjfOrgId: '1319' }), TCC3);
        await pausa(3000);
        t = await tarjeta();
        igual('sesiones PJF: un expediente sin tipo de asunto se pregunta por número ("~*"), nada más guardarlo',
            pedidas.slice(antes).map(p => p.exp), ['462:677/2023', '1319:88/2026,1319:90/2026~amparo en revision,1319:16/2026~*']);
        verificar('sesiones PJF: y si aparece, se muestra con el tipo que dice la lista y el aviso de que coincide solo por número',
            t.filas === 2 && t.texto.includes('Queja 16/2026') && /Coincide por número/.test(t.texto), t.texto);

        antes = pedidas.length;
        await page.evaluate((id) => actualizarExpedienteCore(id, { pjfTipoAsunto: '15' }), idSinTipo);
        await pausa(3000);
        igual('sesiones PJF: al corregirle el tipo de asunto se vuelve a buscar, ya como queja',
            pedidas.slice(antes).map(p => p.exp), ['462:677/2023', '1319:88/2026,1319:90/2026~amparo en revision,1319:16/2026~queja']);

        // ---- El servidor no reconoce la licencia ----
        // (Al reabrir, porque un permiso ya dado sirve unos minutos.)
        licencia = 'desconocida';
        await abrir();
        antes = pedidas.length;
        await page.click('#sesiones-pjf-actualizar');
        await pausa(2000);
        t = await tarjeta();
        verificar('sesiones PJF: si el servidor no reconoce la licencia, se dice y no se consulta',
            pedidas.length === antes && /no reconoció tu licencia Premium/.test(t.texto) && !/Sin asuntos listados/.test(t.texto), t.texto);
        licencia = 'reconocida';

        // ---- La licencia vence ----
        await ponerPremium(false);
        await pausa(2500);
        t = await tarjeta();
        antes = pedidas.length;
        verificar('sesiones PJF: al vencer la licencia deja de consultar sola: queda lo último consultado, sin controles, y la invitación a Premium (la prueba ya se gastó)',
            t.visible && !t.controles && /Ya usaste tus 2 consultas de prueba/.test(t.texto) && /Ver planes Premium/.test(t.texto) && !/Consultar de nuevo|Consultar ahora/.test(t.texto), t.texto);
        await abrir();
        t = await tarjeta();
        igual('sesiones PJF: y al reabrir sin Premium sigue sin consultarse nada', [pedidas.length - antes, /Ya usaste tus 2 consultas de prueba/.test(t.texto), t.controles], [0, true, false]);
        await page.evaluate((b) => crearExpedienteCore({ numero: '91/2026', institucion: 'PJF', juzgado: b, pjfOrgId: '1319', pjfTipoAsunto: '10' }), TCC3);
        await pausa(2500);
        t = await tarjeta();
        verificar('sesiones PJF: con un asunto nuevo y sin consultas de prueba, solo queda la invitación a Premium',
            pedidas.length === antes && /Función exclusiva de Premium/.test(t.texto) && /Ya usaste tus 2 consultas de prueba/.test(t.texto) && t.filas === 0, t.texto);

        await page.setViewportSize({ width: 390, height: 844 });
        await pausa(300);
        igual('sesiones PJF: en un teléfono la tarjeta cabe en la pantalla',
            await page.evaluate(() => { const c = document.getElementById('sesiones-pjf'); return c.scrollWidth - c.clientWidth <= 1 && document.documentElement.scrollWidth <= document.documentElement.clientWidth; }), true);
        await page.setViewportSize({ width: 1280, height: 900 });

        // ---- Sin asuntos en colegiados, la tarjeta se va ----
        await page.evaluate(async () => {
            for (const e of await obtenerExpedientes()) if (e.institucion === 'PJF') await eliminarExpedienteCore(e.id, true);
        });
        await pausa(2500);
        igual('sesiones PJF: al borrar los asuntos de colegiados la tarjeta desaparece', (await tarjeta()).visible, false);
        igual('sesiones PJF: sin errores', errores, []);
    } finally {
        await contexto.close();
    }
}

// Límites del plan gratuito en el IMPI (cuotas-impi.js): 5 búsquedas al mes y
// 2 estudios de viabilidad. Primero sin cuotas en el proxy (cuenta local que
// no se borra), luego con un proxy que lleva la cuenta (otro navegador del
// mismo equipo) y que exige el pase.
async function probarCuotasIMPI(navegador) {
    let servidor = { servidor: false, permitido: true };
    const recibidos = [];
    const preparar = async (contexto) => {
        await contexto.route('**/cuota', async (r) => {
            recibidos.push(JSON.parse(r.request().postData() || '{}'));
            r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(servidor) });
        });
    };
    const contexto = await navegador.newContext({ viewport: { width: 1280, height: 900 }, locale: 'es-MX' });
    await preparar(contexto);
    const page = await contexto.newPage();
    const errores = [];
    page.on('pageerror', e => errores.push(e.message));
    const listo = (p) => p.waitForFunction(() => window.CUOTAS_IMPI && typeof db !== 'undefined' && !!db, { timeout: 15000 });
    const autorizar = (p, tipo) => p.evaluate((t) => CUOTAS_IMPI.autorizar(t), tipo);
    const modal = (p) => p.evaluate(() => document.getElementById('modal-overlay').classList.contains('active') ? document.getElementById('modal-body').textContent : '');
    try {
        await page.goto(`http://localhost:${PUERTO}/`, { waitUntil: 'domcontentloaded' });
        await listo(page);
        await page.waitForTimeout(800);
        const cinco = [];
        for (let i = 0; i < 5; i++) cinco.push(await autorizar(page, 'busqueda'));
        igual('cuotas: las 5 búsquedas del mes se permiten', cinco, [true, true, true, true, true]);
        igual('cuotas: la sexta no', await autorizar(page, 'busqueda'), false);
        verificar('cuotas: y avisa con la ventana de Premium', /5 búsquedas del IMPI de este mes/.test(await modal(page)) && /desde \$300 MXN por 3 meses/.test(await modal(page)));
        verificar('cuotas: la huella del equipo viaja al proxy', recibidos.length === 5 && recibidos.every(c => /^[0-9a-f]{64}$/.test(c.huella.amplia) && /^[0-9a-f]{64}$/.test(c.huella.fina) && c.tipo === 'busqueda'));
        await page.evaluate(() => cerrarModal());

        // Borrar el almacén del navegador no reinicia la cuenta.
        await page.evaluate(() => localStorage.clear());
        await page.reload({ waitUntil: 'domcontentloaded' });
        await listo(page);
        igual('cuotas: borrar el almacén del navegador no reinicia la cuenta', await autorizar(page, 'busqueda'), false);
        await page.evaluate(() => cerrarModal());

        // La búsqueda bloqueada no llega al proxy.
        const llamadas = await page.evaluate(async () => {
            window.__llamadas = [];
            window.proxyFetch = async (ruta) => { window.__llamadas.push(ruta); return { results: [], items: [] }; };
            navegarA('impi');
            document.getElementById('siga-query').value = 'nike';
            await buscarSIGA();
            cerrarModal();
            return window.__llamadas;
        });
        igual('cuotas: sin cupo, la búsqueda no sale', llamadas, []);

        // Viabilidad: 2 para siempre.
        igual('cuotas: dos estudios de viabilidad', [await autorizar(page, 'viabilidad'), await autorizar(page, 'viabilidad')], [true, true]);
        igual('cuotas: el tercero no', await autorizar(page, 'viabilidad'), false);
        verificar('cuotas: y lo explica', /2 estudios de viabilidad gratuitos/.test(await modal(page)));
        await page.evaluate(() => cerrarModal());

        // En Configuración se ve lo usado.
        await page.evaluate(() => { navegarA('config'); actualizarUIPremium(); });
        await page.waitForTimeout(500);
        igual('cuotas: Configuración muestra lo usado', [await page.textContent('#limit-impi'), await page.textContent('#limit-viabilidad')], ['5 / 5', '2 / 2']);
        verificar('cuotas: y los planes nuevos', /3 meses[\s\S]*\$300 MXN[\s\S]*6 meses[\s\S]*\$530 MXN[\s\S]*1 año[\s\S]*\$1,000 MXN/.test(await page.textContent('#pricing-planes')));
        // Se contrata por WhatsApp: el mensaje pide los datos de pago del plan
        // elegido y lleva el ID de dispositivo para dar de alta la licencia.
        const pedido = await page.evaluate(() => {
            const a = document.querySelectorAll('#pricing-planes a')[1];
            const u = new URL(a.href);
            return { destino: u.origin + u.pathname, texto: u.searchParams.get('text'), dispositivo: obtenerDeviceId(), nueva: a.target };
        });
        igual('planes: el botón abre WhatsApp de ventas', [pedido.destino, pedido.nueva], ['https://wa.me/529981399930', '_blank']);
        verificar('planes: con el plan elegido y la petición de datos de pago',
            /plan Premium de 6 meses \(\$530 MXN\)/.test(pedido.texto) && /datos para el pago/.test(pedido.texto) && /comprobante/.test(pedido.texto), pedido.texto);
        verificar('planes: y el ID de dispositivo', pedido.texto.includes('ID de dispositivo: ' + pedido.dispositivo), pedido.texto);

        // Términos y condiciones: hay que aceptarlos antes de contratar.
        await page.evaluate(() => { localStorage.removeItem('tsj_terminos_aceptados'); window.__abiertas = []; window.open = (u) => { window.__abiertas.push(u); return null; }; renderizarPlanesPremium(); });
        await page.click('#pricing-planes a >> nth=1');
        await page.waitForTimeout(300);
        verificar('términos: elegir un plan sin aceptarlos los muestra primero', /Términos y condiciones/.test(await page.textContent('#modal-titulo')) &&
            /Sin devoluciones/.test(await page.textContent('#modal-body')) && /caso fortuito o fuerza mayor/.test(await page.textContent('#modal-body')));
        igual('términos: sin la casilla no se puede continuar, ni se abre WhatsApp',
            [await page.isDisabled('#terminos-aceptar'), await page.evaluate(() => window.__abiertas.length)], [true, 0]);
        await page.check('#terminos-check');
        await page.click('#terminos-aceptar');
        await page.waitForTimeout(300);
        const abierta = await page.evaluate(() => window.__abiertas[0] || '');
        verificar('términos: al aceptar, se abre WhatsApp con el plan y la aceptación en el mensaje',
            /^https:\/\/wa\.me\/529981399930\?/.test(abierta) && /plan Premium de 6 meses/.test(decodeURIComponent(abierta)) &&
            /Acepto los Términos y condiciones de TSJ Filing Online \(versión \d{4}-\d{2}-\d{2}\)/.test(decodeURIComponent(abierta)), decodeURIComponent(abierta));
        verificar('términos: se recuerda la versión y la fecha', await page.evaluate(() => {
            const t = JSON.parse(localStorage.getItem('tsj_terminos_aceptados') || '{}');
            return t.version === TERMINOS.VERSION && !isNaN(Date.parse(t.fecha));
        }));
        verificar('términos: ya aceptados, el enlace del plan lleva la aceptación', /Acepto%20los%20T%C3%A9rminos/.test(await page.getAttribute('#pricing-planes a >> nth=0', 'href')));
        await page.evaluate(() => { localStorage.removeItem('tsj_terminos_aceptados'); document.getElementById('premium-username').value = 'Prueba'; document.getElementById('premium-code').value = 'CODIGO-1'; });
        await page.evaluate(() => activarPremium());
        await page.waitForTimeout(300);
        verificar('términos: activar un código también los pide', /Términos y condiciones/.test(await page.textContent('#modal-titulo')) && await page.isVisible('#terminos-check'));
        await page.evaluate(() => { localStorage.setItem('tsj_terminos_aceptados', JSON.stringify({ version: TERMINOS.VERSION, fecha: new Date().toISOString() })); cerrarModal(); });

        // Con Premium no hay límite.
        igual('cuotas: con Premium no hay límite', await page.evaluate(async () => {
            estadoPremium.activo = true; estadoPremium.codigo = 'LIC'; estadoPremium.dispositivoId = 'D';
            const r = await CUOTAS_IMPI.autorizar('busqueda');
            estadoPremium.activo = false;
            return r;
        }), true);
        verificar('cuotas: y el proxy recibe la licencia para verificarla', recibidos[recibidos.length - 1].licencia && recibidos[recibidos.length - 1].licencia.codigo === 'LIC');

        // Otro navegador del mismo equipo: el proxy ya lleva 5.
        const otro = await navegador.newContext({ viewport: { width: 1280, height: 900 }, locale: 'es-MX' });
        await preparar(otro);
        const p2 = await otro.newPage();
        await p2.goto(`http://localhost:${PUERTO}/`, { waitUntil: 'domcontentloaded' });
        await listo(p2);
        servidor = { servidor: true, permitido: false, usados: 5, limite: 5 };
        igual('cuotas: en otro navegador, si el proxy ya lleva 5, no se permite', await autorizar(p2, 'busqueda'), false);
        await p2.evaluate(() => cerrarModal());
        igual('cuotas: y la cuenta local se pone al día', await p2.evaluate(async () => (await CUOTAS_IMPI.resumen()).busqueda.usados), 5);

        // Con cupo, el pase viaja en las búsquedas; un 402 del proxy avisa.
        servidor = { servidor: true, permitido: true, usados: 1, limite: 5, pase: 'PASE.FIRMA' };
        const cabeceras = [];
        await otro.route('**/siga/search', (r) => { cabeceras.push(r.request().headers()['x-tsj-cuota']); r.fulfill({ status: 402, contentType: 'application/json', body: '{"error":"sin pase","cuota":true}' }); });
        await p2.evaluate(async () => { await CUOTAS_IMPI.autorizar('viabilidad'); try { await proxyFetch('/siga/search', { method: 'POST', body: '{}' }); } catch (e) { /* 402 */ } });
        igual('cuotas: el pase del proxy viaja en la búsqueda', cabeceras, ['PASE.FIRMA']);
        verificar('cuotas: si el proxy dice que no hay cupo (402), se avisa', /Límite gratuito|búsquedas del IMPI/.test(await p2.textContent('#modal-titulo') + await modal(p2)));
        await otro.close();
        igual('cuotas: sin errores', errores, []);
    } finally {
        await contexto.close();
    }
}

/**
 * Celular (390 px, pantalla táctil, tema oscuro): lo que se toca mide al menos
 * 44 px, los botones primarios llegan a contraste AA, los interruptores tienen
 * nombre y el selector de tribunal no finge ser un tablist.
 */
/**
 * Aviso de privacidad: el simplificado al pie la primera vez (y no otra vez),
 * el permiso antes del primer uso de la IA, y el consentimiento expreso en la
 * casilla de los términos.
 */
async function probarAvisoPrivacidad(navegador) {
    console.log('\nAviso de privacidad');
    const contexto = await navegador.newContext({ viewport: { width: 1300, height: 900 } });
    await contexto.addInitScript(() => { try { localStorage.setItem('tour_bienvenida_visto', '1'); } catch (e) {} });
    const page = await contexto.newPage();
    try {
        const url = `http://localhost:${PUERTO}/index.html?privacidad=probar`;
        await page.goto(url, { waitUntil: 'load' });
        await page.waitForSelector('#aviso-privacidad-pie', { timeout: 15000 });
        const pie = await page.evaluate(() => {
            const a = document.getElementById('aviso-privacidad-pie');
            const enlace = a.querySelector('a');
            return { texto: a.textContent, href: enlace && enlace.href, z: getComputedStyle(a).zIndex };
        });
        verificar('privacidad: la primera vez sale el aviso simplificado con el responsable',
            /Empírica Legal Lab, S\.A\.S\. de C\.V\./.test(pie.texto), pie.texto);
        igual('privacidad: con el enlace al aviso integral', pie.href, 'https://tsjia.empirica.mx/aviso-de-privacidad/');
        verificar('privacidad: debajo de las ventanas, para no tapar sus botones', Number(pie.z) < 1250, pie.z);
        await page.click('#aviso-privacidad-pie button');
        await page.reload({ waitUntil: 'load' });
        await page.waitForTimeout(1500);
        igual('privacidad: visto una vez, ya no vuelve a salir', await page.$('#aviso-privacidad-pie'), null);

        // La IA pide permiso antes de mandar nada a Google.
        const enviado = await page.evaluate(async () => {
            await guardarConfig('ia_api_key', 'CLAVE-DE-PRUEBA');
            await guardarConfig('ia_modelo', 'gemini-de-prueba');
            window.__llamadasIA = 0;
            const original = window.fetch;
            window.fetch = (u, o) => {
                if (/generativelanguage/.test(String(u))) { window.__llamadasIA++; return Promise.resolve(new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'OK' }] } }] }), { status: 200 })); }
                return original(u, o);
            };
            window.__respuestaIA = llamarIA('analiza este acuerdo').then(r => r, e => 'ERROR: ' + e.message);
            return true;
        });
        await page.waitForSelector('dialog.dialogo-ia-consentimiento[open]', { timeout: 5000 });
        const dialogo = await page.evaluate(() => ({
            texto: document.querySelector('dialog.dialogo-ia-consentimiento').textContent,
            llamadas: window.__llamadasIA,
            aceptarDeshabilitado: document.getElementById('ia-consentimiento-aceptar').disabled
        }));
        verificar('privacidad: antes del primer uso de la IA se explica qué se manda a Google', enviado && /nivel gratuito/.test(dialogo.texto) && /secreto profesional/.test(dialogo.texto), dialogo.texto.slice(0, 200));
        igual('privacidad: y no se manda nada mientras no acepte', dialogo.llamadas, 0);
        igual('privacidad: el botón espera a que marque la casilla', dialogo.aceptarDeshabilitado, true);
        await page.click('button:has-text("Ahora no")');
        igual('privacidad: si dice que no, la IA no se usa', await page.evaluate(() => window.__respuestaIA.then(r => [r.startsWith('ERROR'), window.__llamadasIA])), [true, 0]);

        await page.evaluate(() => { window.__respuestaIA = llamarIA('otra vez').then(r => r, e => 'ERROR: ' + e.message); });
        await page.waitForSelector('dialog.dialogo-ia-consentimiento[open]', { timeout: 5000 });
        await page.check('#ia-consentimiento-check');
        await page.click('#ia-consentimiento-aceptar');
        igual('privacidad: si acepta, la IA responde', await page.evaluate(() => window.__respuestaIA), 'OK');
        igual('privacidad: y ya no vuelve a preguntar', await page.evaluate(async () => { await llamarIA('tercera'); return [!!document.querySelector('dialog.dialogo-ia-consentimiento'), window.__llamadasIA]; }), [false, 2]);
        await page.evaluate(() => retirarConsentimientoIA());
        igual('privacidad: el permiso se retira en Configuración', await page.evaluate(() => consentimientoIADado()), false);

        // La casilla de los términos es también el consentimiento expreso.
        const casilla = await page.evaluate(() => {
            pedirAceptacionTerminos(() => {});
            const etiqueta = document.querySelector('.terminos-acepto');
            const r = { texto: etiqueta.textContent, enlace: (etiqueta.querySelector('a') || {}).href };
            document.getElementById('terminos-check').click();
            aceptarTerminos();
            const guardado = JSON.parse(localStorage.getItem('tsj_terminos_aceptados'));
            r.privacidad = guardado.privacidad;
            r.mensaje = decodeURIComponent(enlaceSolicitudPremium(PREMIUM_CONFIG.planes[0]));
            localStorage.setItem('tsj_terminos_aceptados', JSON.stringify(Object.assign(guardado, { privacidad: 'vieja' })));
            r.conAvisoViejo = !!terminosAceptados();
            return r;
        });
        verificar('privacidad: la casilla de los términos incluye el consentimiento de datos financieros y fiscales',
            /financieros y fiscales/.test(casilla.texto) && casilla.enlace === 'https://tsjia.empirica.mx/aviso-de-privacidad/', casilla.texto);
        igual('privacidad: se guarda la versión del aviso aceptada', casilla.privacidad, require('./docs/js/privacidad.js').VERSION);
        verificar('privacidad: y el mensaje de WhatsApp lo dice', /Aviso de privacidad \(versión /.test(casilla.mensaje), casilla.mensaje.slice(-200));
        igual('privacidad: si cambia el aviso, la casilla se vuelve a pedir', casilla.conAvisoViejo, false);
    } finally {
        await contexto.close();
    }
}

/**
 * La aceptación de términos y aviso de privacidad se puede hacer de verdad:
 * con clics reales (sin el scroll automático de page.check), la casilla y el
 * botón «Aceptar y continuar» están a la vista dentro de la ventana, todo el
 * recuadro de la frase «He leído y acepto…» marca la casilla, y lo mismo vale
 * para el permiso de la IA. Antes el pie de la ventana quedaba fuera de la
 * parte visible (y la casilla era un cuadrito de 13 px partido en columnas).
 */
async function probarAceptacionVisible(navegador) {
    console.log('\nAceptación de términos y aviso: a la vista y clicable');
    const tamanos = [
        { nombre: 'laptop 1366×768', ctx: { viewport: { width: 1366, height: 768 } } },
        { nombre: 'pantalla baja 1024×600', ctx: { viewport: { width: 1024, height: 600 } } },
        { nombre: 'celular chico 360×640', ctx: { viewport: { width: 360, height: 640 }, isMobile: true, hasTouch: true } }
    ];
    for (const t of tamanos) {
        const contexto = await navegador.newContext(t.ctx);
        await contexto.addInitScript(() => { try { localStorage.setItem('tour_bienvenida_visto', '1'); } catch (e) {} });
        const page = await contexto.newPage();
        const errores = [];
        page.on('pageerror', e => errores.push(e.message));
        try {
            // ?privacidad=probar: como alguien que abre la app por primera vez (con el
            // aviso simplificado al pie y sin el permiso de la IA ya dado).
            await page.goto(`http://localhost:${PUERTO}/index.html?privacidad=probar`, { waitUntil: 'load' });
            await page.waitForSelector('#aviso-privacidad-pie', { timeout: 15000 });
            await page.evaluate(() => {
                window.__abiertas = []; window.open = (u) => { window.__abiertas.push(u); return null; };
                navegarA('config');
                document.getElementById('tour-oferta')?.remove();
                const a = document.querySelectorAll('#pricing-planes a')[1];
                a.scrollIntoView();
                a.click();
            });
            await page.waitForTimeout(400);

            const g = await page.evaluate(() => {
                const m = document.querySelector('#modal-overlay .modal').getBoundingClientRect();
                const b = document.getElementById('terminos-aceptar').getBoundingClientRect();
                const caja = document.querySelector('.terminos-acepto');
                const c = caja.getBoundingClientRect();
                const casilla = document.getElementById('terminos-check').getBoundingClientRect();
                const texto = (caja.querySelector('span') || caja).getBoundingClientRect();
                return {
                    botonVisible: b.top >= m.top && b.bottom <= m.bottom && b.bottom <= innerHeight,
                    cajaEmpiezaVisible: c.top >= m.top && c.top < m.bottom,
                    casilla: Math.round(casilla.width),
                    // Una sola columna de texto: el enlace al aviso va dentro de la frase.
                    enlaceEnLaFrase: !!caja.querySelector('span a'),
                    textoAncho: texto.width / c.width,
                    x: texto.x + 24, y: texto.y + 8
                };
            });
            verificar(`aceptación (${t.nombre}): «Aceptar y continuar» se ve sin hacer scroll en la ventana`, g.botonVisible);
            verificar(`aceptación (${t.nombre}): el recuadro de la casilla empieza a la vista`, g.cajaEmpiezaVisible);
            verificar(`aceptación (${t.nombre}): la casilla ya no es un cuadrito (≥ 20 px)`, g.casilla >= 20, `${g.casilla}px`);
            verificar(`aceptación (${t.nombre}): el aviso de privacidad es un enlace dentro de la frase, no una columna aparte`,
                g.enlaceEnLaFrase && g.textoAncho > 0.7, `ancho del texto ${g.textoAncho}`);
            igual(`aceptación (${t.nombre}): sin marcar, el botón está deshabilitado`, await page.isDisabled('#terminos-aceptar'), true);

            // Clic real en el TEXTO del recuadro (no en el cuadrito): marca la casilla.
            await page.mouse.click(g.x, g.y);
            await page.waitForTimeout(150);
            igual(`aceptación (${t.nombre}): un clic en cualquier parte del recuadro marca la casilla y habilita el botón`,
                await page.evaluate(() => [document.getElementById('terminos-check').checked, document.getElementById('terminos-aceptar').disabled]), [true, false]);
            // Otro clic en el recuadro la desmarca (es una casilla, no un botón de una sola vez).
            await page.mouse.click(g.x, g.y);
            igual(`aceptación (${t.nombre}): y otro clic la desmarca`, await page.isChecked('#terminos-check'), false);
            await page.mouse.click(g.x, g.y);

            // Clic real en el botón, sin scroll previo: se aceptan y se abre WhatsApp.
            const b = await page.evaluate(() => { const r = document.getElementById('terminos-aceptar').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; });
            await page.mouse.click(b.x, b.y);
            await page.waitForTimeout(300);
            const fin = await page.evaluate(() => ({
                abiertas: window.__abiertas.length,
                modal: document.getElementById('modal-overlay').classList.contains('active'),
                guardado: JSON.parse(localStorage.getItem('tsj_terminos_aceptados') || '{}')
            }));
            igual(`aceptación (${t.nombre}): al aceptar con clics reales se cierra la ventana y se abre WhatsApp`, [fin.abiertas, fin.modal], [1, false]);
            verificar(`aceptación (${t.nombre}): y se guarda la versión de los términos y del aviso`,
                fin.guardado.version === require('./docs/js/terminos.js').VERSION && fin.guardado.privacidad === require('./docs/js/privacidad.js').VERSION);

            // El enlace al aviso abre aparte y no marca la casilla por accidente.
            await page.evaluate(() => { localStorage.removeItem('tsj_terminos_aceptados'); pedirAceptacionTerminos(() => {}); });
            await page.waitForTimeout(200);
            const enlace = await page.evaluate(() => { const a = document.querySelector('.terminos-acepto a'); return { href: a.href, target: a.target }; });
            igual(`aceptación (${t.nombre}): el enlace al aviso abre en otra pestaña`, enlace, { href: 'https://tsjia.empirica.mx/aviso-de-privacidad/', target: '_blank' });
            await page.evaluate(() => cerrarModal());

            // Permiso de la IA: botones siempre a la vista; todo el recuadro marca la casilla.
            await page.evaluate(() => { asegurarConsentimientoIA(); });
            await page.waitForSelector('dialog.dialogo-ia-consentimiento[open]', { timeout: 5000 });
            const ia = await page.evaluate(() => {
                const d = document.querySelector('dialog.dialogo-ia-consentimiento').getBoundingClientRect();
                const b = document.getElementById('ia-consentimiento-aceptar').getBoundingClientRect();
                return { visible: b.top >= d.top && b.bottom <= d.bottom && b.bottom <= innerHeight };
            });
            verificar(`permiso de IA (${t.nombre}): el botón «Usar la IA» se ve sin hacer scroll`, ia.visible);
            await page.evaluate(() => document.querySelector('dialog .acepto-caja').scrollIntoView({ block: 'nearest' }));
            const ia2 = await page.evaluate(() => { const t = document.querySelector('dialog .acepto-caja span').getBoundingClientRect(); return { x: t.x + 24, y: t.y + 8 }; });
            await page.mouse.click(ia2.x, ia2.y);
            igual(`permiso de IA (${t.nombre}): un clic en el texto marca la casilla y habilita el botón`,
                await page.evaluate(() => [document.getElementById('ia-consentimiento-check').checked, document.getElementById('ia-consentimiento-aceptar').disabled]), [true, false]);
            await page.click('button:has-text("Ahora no")');
            igual(`aceptación (${t.nombre}): sin errores de JavaScript`, errores, []);
        } finally {
            await contexto.close();
        }
    }
}

/**
 * Tribunales › Otros: los asuntos ante autoridades que no son el TSJ, el PJF ni
 * los tribunales laborales (institución OTRO) tienen su propio apartado junto a
 * los demás: lista, filtro por autoridad y carpeta, búsqueda, vistas, archivo.
 * Antes solo se veían en la lista general de Expedientes.
 */
async function probarApartadoOtros(navegador) {
    console.log('\nTribunales › Otros');
    for (const t of [
        { nombre: 'escritorio', ctx: { viewport: { width: 1280, height: 800 } } },
        { nombre: 'celular 360 px', ctx: { viewport: { width: 360, height: 740 }, isMobile: true, hasTouch: true } }
    ]) {
        const contexto = await navegador.newContext(t.ctx);
        await contexto.addInitScript(() => { try { localStorage.setItem('tour_bienvenida_visto', '1'); } catch (e) {} });
        const page = await contexto.newPage();
        const errores = [];
        page.on('pageerror', e => errores.push(e.message));
        try {
            await page.goto(`http://localhost:${PUERTO}/index.html`, { waitUntil: 'load' });
            await page.waitForFunction(() => typeof crearExpedienteCore === 'function' && typeof db !== 'undefined' && !!db, { timeout: 15000 });
            await page.waitForTimeout(800);
            const r = await page.evaluate(async () => {
                const pausa = (ms) => new Promise(res => setTimeout(res, ms));
                const visible = (id) => document.getElementById(id).classList.contains('active');
                const titulos = (sel) => [...document.querySelectorAll(sel + ' .expediente-titulo')].map(e => e.textContent.trim()).sort();
                await crearExpedienteCore({ numero: '45/2026', institucion: 'OTRO', juzgado: 'IMSS', comentario: 'Queja' });
                await crearExpedienteCore({ numero: 'TJA-9/2025', institucion: 'OTRO', juzgado: 'Tribunal de Justicia Administrativa de Yucatán' });
                await crearExpedienteCore({ numero: '77/2026', institucion: 'OTRO', juzgado: 'IMSS' });
                await crearExpedienteCore({ numero: '8/2026', institucion: 'TSJ', juzgado: 'JUZGADO PRIMERO CIVIL CANCUN' });
                await crearExpedienteCore({ numero: '9/2026', institucion: 'PJF', juzgado: 'Primer Tribunal Colegiado' });
                const out = {};
                out.selectores = ['busqueda', 'pjf', 'otros'].map(p => [...document.querySelectorAll(`#page-${p} .tribunal-opcion`)].map(b => b.textContent.trim()));
                navegarA('tribunales'); navegarA('otros');
                await pausa(400);
                out.visible = visible('page-otros');
                out.menu = document.querySelector('.nav-btn[data-page="tribunales"]').classList.contains('active');
                out.tarjetas = titulos('#lista-expedientes-otros');
                out.autoridades = [...document.querySelectorAll('#filtro-autoridad-otros option')].map(o => o.textContent);
                out.conteo = document.getElementById('count-expedientes-otros').textContent;
                const sel = document.getElementById('filtro-autoridad-otros');
                sel.value = 'IMSS'; await cargarExpedientesOtros();
                out.imss = titulos('#lista-expedientes-otros');
                out.conteoImss = document.getElementById('count-expedientes-otros').textContent;
                sel.value = '';
                const q = document.getElementById('buscar-expediente-otros');
                q.value = 'yucat'; await cargarExpedientesOtros();
                out.busqueda = titulos('#lista-expedientes-otros');
                q.value = ''; await cargarExpedientesOtros();
                cambiarVistaExpedientesOtros('table');
                out.filas = document.querySelectorAll('#tabla-expedientes-body-otros tr').length;
                out.tabla = getComputedStyle(document.getElementById('tabla-expedientes-otros')).display;
                cambiarVistaExpedientesOtros('cards');
                navegarA('busqueda'); await pausa(300);
                out.tsj = titulos('#lista-expedientes-tsj');
                document.querySelector('#page-busqueda .tribunal-opcion[onclick*="otros"]').click();
                await pausa(300);
                out.desdeTSJ = visible('page-otros');
                navegarA('pjf'); await pausa(300);
                document.querySelector('#page-pjf .tribunal-opcion[onclick*="otros"]').click();
                await pausa(300);
                out.desdePJF = visible('page-otros');
                const id = (await obtenerExpedientes()).find(e => e.numero === '77/2026').id;
                await archivarExpedienteCore(id, true, 'concluido', '');
                await pausa(300);
                out.trasArchivar = titulos('#lista-expedientes-otros');
                abrirArchivoOtros(); await pausa(300);
                out.archivo = titulos('#lista-archivo-otros');
                out.badge = document.getElementById('count-archivo-badge-otros').textContent;
                cerrarArchivoOtros();
                navegarA('inicio'); navegarA('tribunales');
                out.recuerda = visible('page-otros');
                out.desborda = document.documentElement.scrollWidth > document.documentElement.clientWidth;
                out.botonesPequenos = [...document.querySelectorAll('#page-otros .tribunal-opcion')]
                    .map(b => b.getBoundingClientRect()).filter(r => r.height < 40 || r.width < 40).length;
                return out;
            });
            const n = `otros (${t.nombre})`;
            igual(`${n}: los tres selectores de tribunal ofrecen "Otros" al final`, r.selectores.map(x => x[x.length - 1]), ['Otros', 'Otros', 'Otros']);
            verificar(`${n}: y el de Otros ofrece también TSJ, PJF y Laboral`, r.selectores[2].length === 4 && /TSJ/.test(r.selectores[2][0]) && /PJF/.test(r.selectores[2][1]) && /Laboral/.test(r.selectores[2][2]), JSON.stringify(r.selectores[2]));
            igual(`${n}: la página se abre y el menú sigue marcando Tribunales`, [r.visible, r.menu], [true, true]);
            igual(`${n}: lista solo los asuntos de otras autoridades`, r.tarjetas, ['45/2026', '77/2026', 'TJA-9/2025']);
            igual(`${n}: el filtro ofrece cada autoridad una sola vez`, r.autoridades, ['Todas las autoridades', 'IMSS', 'Tribunal de Justicia Administrativa de Yucatán']);
            igual(`${n}: filtrar por autoridad`, [r.imss, r.conteoImss], [['45/2026', '77/2026'], '2 de 3 expedientes']);
            igual(`${n}: la búsqueda también (por autoridad, número o comentario)`, r.busqueda, ['TJA-9/2025']);
            igual(`${n}: vista de tabla`, [r.filas, r.tabla], [3, 'block']);
            igual(`${n}: lo de Otros no se cuela en el TSJ`, r.tsj, ['8/2026']);
            igual(`${n}: se llega desde el selector del TSJ y del PJF`, [r.desdeTSJ, r.desdePJF], [true, true]);
            igual(`${n}: archivar saca el asunto de la lista y lo pasa al archivo`, [r.trasArchivar, r.archivo, r.badge], [['45/2026', 'TJA-9/2025'], ['77/2026'], '1']);
            igual(`${n}: "Tribunales" recuerda que se quedó en Otros`, r.recuerda, true);
            igual(`${n}: la página no se desborda a lo ancho`, r.desborda, false);
            igual(`${n}: los botones del selector se pueden tocar`, r.botonesPequenos, 0);
            igual(`${n}: sin errores de JavaScript`, errores, []);
        } finally {
            await contexto.close();
        }
    }
}

/**
 * Asistente: "crea un recordatorio para el viernes en todos los asuntos de AHO".
 * El modelo devuelve UNA orden "varias"; el asistente la prepara completa, enseña
 * la lista, crea un recordatorio por expediente al confirmar y un solo "deshaz lo
 * último" los revierte. Antes decía que no podía manejar esa petición.
 */
async function probarAsistenteVarias(navegador) {
    console.log('\nAsistente: varias peticiones en una orden');
    const contexto = await navegador.newContext({ viewport: { width: 1280, height: 850 } });
    await contexto.addInitScript(() => { try { localStorage.setItem('tour_bienvenida_visto', '1'); localStorage.setItem('voz_tts_activado', '0'); } catch (e) {} });
    const page = await contexto.newPage();
    const errores = [];
    page.on('pageerror', e => errores.push(e.message));
    try {
        await page.goto(`http://localhost:${PUERTO}/index.html`, { waitUntil: 'load' });
        await page.waitForFunction(() => typeof crearExpedienteCore === 'function' && typeof db !== 'undefined' && !!db, { timeout: 15000 });
        await page.waitForTimeout(800);
        await page.evaluate(async () => {
            await guardarConfig('ia_api_key', 'CLAVE-DE-PRUEBA');
            const carpeta = await agregarCarpeta({ nombre: 'AHO', color: '#2f7d4f' });
            const juz = 'JUZGADO PRIMERO CIVIL CANCUN';
            await crearExpedienteCore({ numero: '123/2025', institucion: 'TSJ', juzgado: juz, carpetaId: carpeta });
            await crearExpedienteCore({ numero: '45/2026', institucion: 'TSJ', juzgado: juz, cliente: 'AHO' });
            await crearExpedienteCore({ numero: '78/2024', institucion: 'TSJ', juzgado: juz, tipo: 'AHO' });
            await crearExpedienteCore({ numero: '9/2026', institucion: 'TSJ', juzgado: juz, cliente: 'Ahorro Popular' });
            window.__sistemas = [];
            // El "modelo": con el prompt nuevo devuelve la orden múltiple.
            window.llamarIA = async (p, op) => {
                window.__sistemas.push(op.sistema);
                return JSON.stringify({ accion: 'varias', faltan_datos: false, pregunta: null, resumen: 'x',
                    parametros: { acciones: [{ accion: 'crear_evento', parametros: { titulo: 'Revisar acuerdos', tipo: 'recordatorio', fecha: '2026-12-04', paraTodosLosDe: 'AHO' } }] } });
            };
        });
        await page.click('#voz-fab');
        await page.waitForSelector('#voz-input', { state: 'visible' });
        await page.fill('#voz-input', 'crea un recordatorio para el viernes en todos los asuntos de AHO');
        await page.click('#voz-enviar');
        await page.waitForSelector('#voz-confirmacion', { state: 'visible', timeout: 8000 });
        const conf = await page.textContent('#voz-confirmacion-texto');
        verificar('asistente: la confirmación dice qué se hará (lo pone la app)', /Agendar 3 eventos/.test(conf), conf);
        verificar('asistente: y enseña cada expediente afectado, sin "Ahorro Popular"',
            ['123/2025', '45/2026', '78/2024'].every(n => conf.includes(n)) && !conf.includes('9/2026'), conf);
        igual('asistente: antes de confirmar no se crea nada', await page.evaluate(async () => (await obtenerEventos()).length), 0);
        const sistema = await page.evaluate(() => window.__sistemas[0]);
        verificar('asistente: el modelo ve el cliente y el tipo de asunto de cada expediente', /"cliente":"AHO"/.test(sistema) && /"tipo":"AHO"/.test(sistema));
        verificar('asistente: y conoce la acción para varios expedientes', /18\. "varias"/.test(sistema) && /paraTodosLosDe/.test(sistema));

        await page.click('#voz-btn-confirmar');
        await page.waitForTimeout(1200);
        const eventos = await page.evaluate(async () => {
            const exps = await obtenerExpedientes();
            return (await obtenerEventos()).map(e => ({ t: e.titulo, tipo: e.tipo, exp: (exps.find(x => x.id === e.expedienteId) || {}).numero })).sort((a, b) => String(a.exp).localeCompare(String(b.exp)));
        });
        igual('asistente: al confirmar queda un recordatorio en cada asunto de AHO', eventos,
            [{ t: 'Revisar acuerdos', tipo: 'recordatorio', exp: '123/2025' }, { t: 'Revisar acuerdos', tipo: 'recordatorio', exp: '45/2026' }, { t: 'Revisar acuerdos', tipo: 'recordatorio', exp: '78/2024' }]);
        verificar('asistente: y lo cuenta', /3 eventos agendados/.test(await page.textContent('#voz-chat')));

        await page.evaluate(() => { window.llamarIA = async () => JSON.stringify({ accion: 'deshacer', parametros: {}, faltan_datos: false, pregunta: null, resumen: 'Deshacer' }); });
        await page.fill('#voz-input', 'deshaz lo último');
        await page.click('#voz-enviar');
        await page.waitForTimeout(1200);
        igual('asistente: un solo "deshaz lo último" quita los tres', await page.evaluate(async () => (await obtenerEventos()).length), 0);

        // Un expediente que no existe: no se hace nada a medias y se dice qué falta.
        await page.evaluate(() => {
            window.llamarIA = async () => JSON.stringify({ accion: 'varias', faltan_datos: false, pregunta: null, resumen: 'x',
                parametros: { acciones: [{ accion: 'crear_evento', parametros: { titulo: 'X', fecha: '2026-12-04', expedienteId: null, expedienteRef: '123/2025' } }, { accion: 'crear_evento', parametros: { titulo: 'X', fecha: '2026-12-04', expedienteRef: 'No existe 999' } }] } });
        });
        await page.fill('#voz-input', 'recordatorio en el 123 y en otro que no existe');
        await page.click('#voz-enviar');
        await page.waitForTimeout(1200);
        verificar('asistente: si un expediente no se identifica, no hace nada y lo dice', /no hice nada/.test(await page.textContent('#voz-chat')) && /No existe 999/.test(await page.textContent('#voz-chat')));
        igual('asistente: ni pide confirmar ni crea nada', [await page.isVisible('#voz-confirmacion'), await page.evaluate(async () => (await obtenerEventos()).length)], [false, 0]);
        igual('asistente: sin errores de JavaScript', errores, []);
    } finally {
        await contexto.close();
    }
}

/**
 * Peticiones encadenadas: «ábreme los estrados del 456/2025 del primero civil»
 * y luego «regístralo». Antes, al terminar cada acción el asistente olvidaba
 * de qué se hablaba y volvía a preguntar el número y el juzgado. El modelo
 * simulado solo puede completar la orden con lo que la app le pase en el
 * CONTEXTO RECIENTE del prompt: si no llega, pregunta, como hacía antes.
 */
async function probarAsistenteEncadenado(navegador) {
    console.log('\nAsistente: peticiones encadenadas');
    const contexto = await navegador.newContext({ viewport: { width: 1280, height: 850 } });
    await contexto.addInitScript(() => { try { localStorage.setItem('tour_bienvenida_visto', '1'); localStorage.setItem('voz_tts_activado', '0'); } catch (e) {} });
    const page = await contexto.newPage();
    const errores = [];
    page.on('pageerror', e => errores.push(e.message));
    try {
        await page.goto(`http://localhost:${PUERTO}/index.html`, { waitUntil: 'load' });
        await page.waitForFunction(() => typeof crearExpedienteCore === 'function' && typeof db !== 'undefined' && !!db, { timeout: 15000 });
        await page.waitForTimeout(800);
        await page.evaluate(async () => {
            await guardarConfig('ia_api_key', 'CLAVE-DE-PRUEBA');
            window.__abiertas = [];
            window.open = (url) => { window.__abiertas.push(url); return { focus() {} }; };
            window.__sistemas = [];
            // Lo que el modelo ve de lo anterior: el CONTEXTO RECIENTE del prompt.
            const contextoDe = (sistema) => {
                const m = /CONTEXTO RECIENTE \([^\n]*\):\n(\[.*\])\n/.exec(sistema);
                return m ? JSON.parse(m[1]) : [];
            };
            const orden = (accion, parametros) => JSON.stringify({ accion, parametros, faltan_datos: false, pregunta: null, resumen: 'x' });
            const pregunta = (texto) => JSON.stringify({ accion: 'responder', parametros: {}, faltan_datos: true, pregunta: texto, resumen: null });
            window.llamarIA = async (_, op) => {
                window.__sistemas.push(op.sistema);
                const dicho = [...op.historial].reverse().find(t => t.role === 'user').content;
                const ctx = contextoDe(op.sistema);
                const ultimo = ctx[0] && ctx[0].asuntos ? ctx[0].asuntos[0] : null;
                if (/^ábreme los estrados del 456\/2025/.test(dicho)) {
                    return orden('buscar_tsj', { valor: '456/2025', tipoBusqueda: 'numero', juzgado: 'JUZGADO PRIMERO CIVIL CANCUN' });
                }
                if (/^abre el expediente 789\/2025/.test(dicho)) {
                    return orden('abrir_expediente', { expedienteId: null, expedienteRef: '789/2025' });
                }
                if (/^ábreme el amparo directo 486\/2026/.test(dicho)) {
                    return orden('buscar_pjf', { numero: '486/2026', organismo: 'primer tribunal colegiado del 27 circuito', tipoAsunto: 'amparo directo' });
                }
                if (/^regístralo/.test(dicho)) {
                    const numero = ultimo && (ultimo.numero || ultimo.referencia);
                    const juzgadoDicho = /segundo civil/.test(dicho) ? 'JUZGADO SEGUNDO CIVIL CANCUN' : null;
                    const juzgado = juzgadoDicho || (ultimo && ultimo.juzgado);
                    if (!numero || !juzgado || (ultimo && ultimo.enCatalogo)) return pregunta('¿Qué número y en qué juzgado lo registro?');
                    return orden('crear_expediente', { tipoRegistro: 'numero', valor: numero, institucion: ultimo.institucion || 'TSJ',
                        juzgado, tipoAsunto: ultimo.tipoAsunto || null, comentario: '' });
                }
                if (/^agéndale/.test(dicho)) {
                    if (!ultimo || !ultimo.expedienteId) return pregunta('¿De qué expediente?');
                    return orden('crear_evento', { titulo: 'Audiencia', tipo: 'audiencia', fecha: '2026-12-10', hora: '10:00', todoElDia: false, expedienteId: ultimo.expedienteId, descripcion: '' });
                }
                return orden('responder', {});
            };
        });
        await page.click('#voz-fab');
        await page.waitForSelector('#voz-input', { state: 'visible' });

        const decir = async (texto) => {
            const antes = await page.evaluate(() => document.querySelectorAll('#voz-chat .voz-msg-asistente').length);
            await page.fill('#voz-input', texto);
            await page.click('#voz-enviar');
            await page.waitForFunction((n) => document.querySelectorAll('#voz-chat .voz-msg-asistente').length > n ||
                (document.getElementById('voz-confirmacion') || {}).style?.display === 'block', antes, { timeout: 8000 });
            await page.waitForTimeout(250);
        };
        const ultimoMensaje = () => page.evaluate(() => [...document.querySelectorAll('#voz-chat .voz-msg-asistente')].pop().textContent);
        // Si no llega a pedir confirmación (volvió a preguntar), se anota el
        // fallo y se sigue: no se corta el resto de las pruebas.
        const confirmar = async (que) => {
            try {
                await page.waitForSelector('#voz-confirmacion', { state: 'visible', timeout: 6000 });
            } catch (e) {
                verificar(`encadenado: ${que} llega a la confirmación`, false, 'en su lugar dijo: ' + await ultimoMensaje());
                return '';
            }
            const texto = await page.textContent('#voz-confirmacion-texto');
            await page.click('#voz-btn-confirmar');
            await page.waitForTimeout(900);
            return texto;
        };
        const expedientes = () => page.evaluate(async () => (await obtenerExpedientes()).map(e => ({ id: e.id, numero: e.numero, juzgado: e.juzgado, institucion: e.institucion, pjfOrgId: e.pjfOrgId || null, pjfTipoAsunto: e.pjfTipoAsunto || null })));

        // 1) Estrados de un asunto que no tiene → «regístralo» → «agéndale».
        await decir('ábreme los estrados del 456/2025 del primero civil de Cancún');
        verificar('encadenado: abre los estrados del 456/2025', (await page.evaluate(() => window.__abiertas.slice())).some(u => u.includes(encodeURIComponent('456/2025'))));
        await decir('regístralo');
        const conf1 = await confirmar('«regístralo»');
        verificar('encadenado: «regístralo» no vuelve a preguntar: propone el alta con el número y el juzgado', /Crear un expediente/.test(conf1), conf1);
        let exps = await expedientes();
        const alta = exps.find(e => e.numero === '456/2025');
        igual('encadenado: queda registrado en el juzgado que se consultó', alta && [alta.institucion, alta.juzgado], ['TSJ', 'JUZGADO PRIMERO CIVIL CANCUN']);
        const sistemaAlta = await page.evaluate(() => window.__sistemas[window.__sistemas.length - 1]);
        verificar('encadenado: el modelo vio el asunto en el CONTEXTO RECIENTE, sin estar en el catálogo',
            /CONTEXTO RECIENTE/.test(sistemaAlta) && /"numero":"456\/2025","institucion":"TSJ","juzgado":"JUZGADO PRIMERO CIVIL CANCUN","enCatalogo":false/.test(sistemaAlta), sistemaAlta.slice(sistemaAlta.indexOf('CONTEXTO RECIENTE'), sistemaAlta.indexOf('CONTEXTO RECIENTE') + 400));

        await decir('agéndale la audiencia el jueves a las 10');
        await confirmar('«agéndale»');
        const evento = await page.evaluate(async () => (await obtenerEventos()).map(e => ({ exp: e.expedienteId, titulo: e.titulo }))[0]);
        igual('encadenado: «agéndale» va al expediente recién registrado (el contexto ya trae su id)', evento || null, alta ? { exp: alta.id, titulo: 'Audiencia' } : 'sin alta');

        // 2) Un expediente que no tiene: lo dice, y «regístralo en el segundo civil» usa ese número.
        await decir('abre el expediente 789/2025');
        const aviso = await ultimoMensaje();
        verificar('no lo tiene: lo dice y ofrece darlo de alta', /No tienes el expediente 789\/2025 en tu catálogo/.test(aviso) && /darlo de alta/.test(aviso), aviso);
        await decir('regístralo en el segundo civil de Cancún');
        await confirmar('«regístralo en el segundo civil»');
        exps = await expedientes();
        const alta2 = exps.find(e => e.numero === '789/2025');
        igual('no lo tiene: se registra con el número de antes y el juzgado que dijo ahora', alta2 && alta2.juzgado, 'JUZGADO SEGUNDO CIVIL CANCUN');

        // 3) Del PJF: el órgano y el tipo de asunto pasan tal cual al alta.
        await decir('ábreme el amparo directo 486/2026 del primer colegiado del 27 circuito');
        await decir('regístralo');
        const conf3 = await confirmar('«regístralo» (PJF)');
        exps = await expedientes();
        const alta3 = exps.find(e => e.numero === '486/2026');
        verificar('PJF: «regístralo» lo da de alta en el órgano y con el tipo de asunto de la consulta',
            !!alta3 && alta3.institucion === 'PJF' && String(alta3.pjfOrgId) === '462' && !!alta3.pjfTipoAsunto, JSON.stringify(alta3) + ' · ' + conf3);
        verificar('PJF: y lo dice', /como Amparo Directo/i.test(await ultimoMensaje()), await ultimoMensaje());

        // 4) Lo que ya está registrado no se vuelve a crear.
        await decir('regístralo');
        const repetido = await ultimoMensaje();
        verificar('lo ya registrado no se duplica: el modelo lo ve en el catálogo y pregunta', /Qué número y en qué juzgado/.test(repetido) &&
            (await expedientes()).filter(e => e.numero === '486/2026').length === 1, repetido);

        igual('encadenado: sin errores de JavaScript', errores, []);
    } finally {
        await contexto.close();
    }
}

/**
 * Listas de sesión de los Tribunales Colegiados (pestaña del apartado PJF):
 * las de los tres colegiados de Cancún son libres; las de otros circuitos, de
 * Premium. El proxy se simula con la lista real de SISE de test_fixtures/.
 */
async function probarListasDeSesion(navegador) {
    console.log('\nListas de sesión de los Tribunales Colegiados');
    const vm = require('vm');
    const W = fs.readFileSync(path.join(RAIZ, 'proxy', 'impi-proxy-worker.js'), 'utf8');
    const seccion = W.slice(W.indexOf('// ==================== SESIONES SISE (INICIO)'), W.indexOf('// ==================== SESIONES SISE (FIN)'));
    const C = { URL, setTimeout, clearTimeout, AbortController, sha256Hex: async (t) => t };
    vm.createContext(C);
    vm.runInContext(seccion + ';this.leer = sesParsearReporte;', C);
    const hoyISO = new Date().toISOString().slice(0, 10);
    const filas = C.leer(fs.readFileSync(path.join(RAIZ, '..', 'test_fixtures', 'sise_reporte_462_sesion_2026-11-12.html'), 'utf8'))
        .map(r => Object.assign({}, r, { organismoId: '462', fechaSesion: hoyISO, tipoSesion: 'Ordinaria', coincidencia: null }));
    const respuesta = (org, sesiones) => JSON.stringify({ version: 3, modo: 'lista', organismoId: org, desde: hoyISO, hasta: hoyISO, filtro: 'sesion',
        generado: new Date().toISOString(), cache: false, completo: true, sesiones, errores: [], resumen: {} });

    const contexto = await navegador.newContext({ viewport: { width: 1280, height: 900 } });
    await contexto.addInitScript(() => { try { localStorage.setItem('tour_bienvenida_visto', '1'); localStorage.setItem('voz_tts_activado', '0'); } catch (e) {} });
    const pedidas = [];
    let forzar402 = false;
    let siseCallado = false;
    await contexto.route(/\/api\/sesiones\?/, (ruta) => {
        const u = new URL(ruta.request().url());
        const pase = ruta.request().headers()['x-tsj-cuota'] || '';
        const org = u.searchParams.get('lista');
        pedidas.push({ org, pase, exp: u.searchParams.get('exp'), refresh: u.searchParams.get('refresh') });
        if (org === '944' && siseCallado) {
            // Lo que responde el proxy cuando SISE no contesta y se rinde.
            return ruta.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(Object.assign(JSON.parse(respuesta('944', [])), {
                completo: false,
                errores: [{ etapa: 'calendario', organismoId: '944', mes: hoyISO.slice(0, 7), mensaje: 'SISE no respondió en 15 segundos', nota: 'No se revisaron los días de ese mes', sinRespuesta: true }],
                resumen: { organismos: 1, expedientes: 0, listasConsultadas: 0, listasFallidas: 0, llamadas: 1, sinRespuesta: 1 }
            })) });
        }
        if (org === '462') return ruta.fulfill({ status: 200, contentType: 'application/json', body: respuesta('462', filas) });
        if (org === '1319') return ruta.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'SISE no responde' }) });
        if (org === '1535') {
            if (forzar402 || pase !== 'PASE-PREMIUM') return ruta.fulfill({ status: 402, contentType: 'application/json', body: JSON.stringify({ error: 'Premium', premium: true }) });
            return ruta.fulfill({ status: 200, contentType: 'application/json', body: respuesta('1535', filas.slice(0, 2).map(x => Object.assign({}, x, { organismoId: '1535' }))) });
        }
        return ruta.fulfill({ status: 200, contentType: 'application/json', body: respuesta(org, []) });
    });
    const page = await contexto.newPage();
    const errores = [];
    page.on('pageerror', e => errores.push(e.message));
    // Como lo hace una persona: abrir la cortina, buscar y tocar el tribunal.
    const elegir = async (busqueda, id) => {
        await page.click('#lses-tribunal-boton');
        await page.fill('#lses-tribunal-buscar', busqueda);
        await page.click('#lses-op-' + id);
    };
    const grupos = () => page.evaluate(() => [...document.querySelectorAll('.lses-grupo')].map(g => g.firstElementChild.textContent));
    try {
        await page.goto(`http://localhost:${PUERTO}/index.html`, { waitUntil: 'load' });
        await page.waitForFunction(() => typeof crearExpedienteCore === 'function' && typeof db !== 'undefined' && !!db && typeof LISTAS_SESION !== 'undefined', { timeout: 15000 });
        await page.waitForTimeout(600);
        await page.evaluate(async () => {
            await crearExpedienteCore({ institucion: 'PJF', numero: '677/2023', juzgado: 'Primer Tribunal Colegiado del Vigésimo Séptimo Circuito', pjfOrgId: '462', pjfTipoAsunto: '10' });
            navegarA('pjf');
            cambiarTabPJF('sesiones');
        });
        await page.waitForSelector('.lses-fila', { timeout: 15000 });
        await page.waitForTimeout(300);
        const r = await page.evaluate(() => ({
            elegido: document.getElementById('lses-tribunal').value,
            grupo: document.getElementById('lses-tribunal').selectedOptions[0].parentElement.label,
            filas: document.querySelectorAll('.lses-fila').length,
            tuyos: [...document.querySelectorAll('.lses-fila.propio strong')].map(x => x.textContent),
            resumen: document.querySelector('.lses-resumen').textContent
        }));
        igual('listas: al abrir la pestaña consulta sola el Primer Colegiado de Cancún (gratis)', [r.elegido, r.grupo], ['462', 'Cancún · gratis']);
        igual('listas: trae la lista completa (41 asuntos)', [r.filas, /41 asuntos listados/.test(r.resumen)], [41, true]);
        igual('listas: sin pase, y sin mandar nada del usuario', pedidas.map(p => [p.org, p.pase, p.exp]), [['462', '', null]]);
        igual('listas: el asunto que ya llevas sale marcado', r.tuyos, ['Amparo Directo 677/2023']);

        await page.fill('#lses-buscar', '552/2023');
        await page.waitForTimeout(150);
        igual('listas: el buscador encuentra por número', await page.locator('.lses-fila').count(), 1);
        await page.click('.lses-fila [data-lses-guardar]');
        await page.waitForTimeout(800);
        const alta = await page.evaluate(async () => (await obtenerExpedientes()).filter(e => e.numero === '552/2023').map(e => [e.institucion, String(e.pjfOrgId), String(e.pjfTipoAsunto), !!e.neun]));
        igual('listas: «+ Guardar» lo da de alta con su órgano, su tipo de asunto (Amparo Directo = 10) y su NEUN', alta, [['PJF', '462', '10', true]]);
        verificar('listas: y la fila pasa a ser tuya, con «Abrir»', await page.locator('.lses-fila.propio [data-lses-abrir]').count() === 1);
        await page.fill('#lses-buscar', '');
        await page.waitForTimeout(150);

        // ---- El tribunal se elige en una cortina con buscador ----
        verificar('listas: el botón dice qué tribunal está elegido', (await page.textContent('#lses-tribunal-texto')) === 'Primer Tribunal Colegiado del Vigésimo Séptimo Circuito');
        await page.click('#lses-tribunal-boton');
        await page.waitForTimeout(150);
        const cortina = await page.evaluate(() => ({
            abierta: !document.getElementById('lses-cortina').hidden,
            expandido: document.getElementById('lses-tribunal-boton').getAttribute('aria-expanded'),
            foco: document.activeElement.id,
            cuenta: document.getElementById('lses-cortina-cuenta').textContent,
            elegido: (document.querySelector('.lses-op[aria-selected="true"]') || {}).id
        }));
        const enOrden = await grupos();
        igual('listas: al desplegarlo, la cortina abre con el buscador listo para escribir', [cortina.abierta, cortina.expandido, cortina.foco], [true, 'true', 'lses-tribunal-buscar']);
        verificar('listas: con todos los colegiados del país', /^\d{3} tribunales colegiados$/.test(cortina.cuenta), cortina.cuenta);
        igual('listas: Cancún primero; luego los circuitos por número, con su estado', enOrden.slice(0, 4),
            ['Cancún · Circuito 27', 'Circuito 1 · Ciudad de México', 'Circuito 2 · Estado de México', 'Circuito 3 · Jalisco']);
        verificar('listas: el 11 va después del 10 (antes mandaba el id del catálogo)',
            enOrden.indexOf('Circuito 11 · Michoacán') === enOrden.indexOf('Circuito 10 · Tabasco y Veracruz') + 1, enOrden.join(' | '));
        igual('listas: y marca el tribunal elegido', cortina.elegido, 'lses-op-462');

        await page.fill('#lses-tribunal-buscar', '14');
        await page.waitForTimeout(100);
        igual('listas: buscar «14» deja solo el circuito 14', [await grupos(), await page.locator('.lses-op').count()], [['Circuito 14 · Yucatán'], 3]);
        await page.fill('#lses-tribunal-buscar', 'merida penal');
        await page.waitForTimeout(100);
        igual('listas: por ciudad y por nombre a la vez', await page.evaluate(() => [...document.querySelectorAll('.lses-op')].map(o => o.textContent)),
            ['Tribunal Colegiado en Materias Penal y Administrativa del Decimocuarto Circuito']);
        await page.fill('#lses-tribunal-buscar', 'xyz');
        await page.waitForTimeout(100);
        verificar('listas: si nada coincide, lo dice y sugiere cómo buscar',
            /Ninguno coincide con «xyz»\. Prueba con el número del circuito/.test(await page.textContent('#lses-cortina-cuenta')) && (await page.locator('.lses-op').count()) === 0);

        // Con el teclado: flechas y Enter eligen; Escape cierra.
        const antesDeElegir = pedidas.length;
        await page.fill('#lses-tribunal-buscar', '14');
        await page.keyboard.press('ArrowDown');
        await page.keyboard.press('Enter');
        await page.waitForTimeout(500);
        const teclado = await page.evaluate(() => ({
            valor: document.getElementById('lses-tribunal').value,
            boton: document.getElementById('lses-tribunal-texto').textContent,
            abierta: !document.getElementById('lses-cortina').hidden,
            foco: document.activeElement.id,
            premium: document.querySelectorAll('[data-lses-premium]').length
        }));
        igual('listas: flecha abajo y Enter eligen; la cortina se cierra y el foco vuelve al botón',
            [teclado.valor, teclado.boton, teclado.abierta, teclado.foco], ['952', 'Tribunal Colegiado en Materias de Trabajo y Administrativa del Decimocuarto Circuito', false, 'lses-tribunal-boton']);
        verificar('listas: y como es de otro circuito, sin Premium ofrece Premium sin consultar', teclado.premium === 1 && pedidas.length === antesDeElegir);
        await page.keyboard.press('ArrowDown');
        await page.waitForTimeout(100);
        verificar('listas: con el foco en el botón, flecha abajo la despliega', await page.evaluate(() => !document.getElementById('lses-cortina').hidden && document.activeElement.id === 'lses-tribunal-buscar'));
        await page.keyboard.press('Escape');
        await page.waitForTimeout(100);
        igual('listas: Escape la cierra y regresa al botón', await page.evaluate(() => [document.getElementById('lses-cortina').hidden, document.activeElement.id]), [true, 'lses-tribunal-boton']);
        await page.keyboard.press('y');
        await page.waitForTimeout(100);
        igual('listas: escribir sobre el botón empieza la búsqueda', await page.evaluate(() => [!document.getElementById('lses-cortina').hidden, document.getElementById('lses-tribunal-buscar').value]), [true, 'y']);
        await page.click('#lses-nota');
        await page.waitForTimeout(100);
        verificar('listas: un clic fuera la cierra sin cambiar nada', await page.evaluate(() => document.getElementById('lses-cortina').hidden && document.getElementById('lses-tribunal').value === '952'));

        // En el celular: la cortina se abre justo debajo del campo y no desborda.
        await page.setViewportSize({ width: 390, height: 844 });
        await page.click('#lses-tribunal-boton');
        await page.waitForTimeout(200);
        const celular = await page.evaluate(() => {
            const b = document.getElementById('lses-tribunal-boton').getBoundingClientRect();
            const c = document.getElementById('lses-cortina').getBoundingClientRect();
            const p = document.getElementById('lses-periodo').getBoundingClientRect();
            return { debajo: c.top >= b.bottom && c.top - b.bottom < 24 && p.top > c.bottom, ancho: document.documentElement.scrollWidth <= innerWidth, dentro: c.left >= 0 && c.right <= innerWidth };
        });
        igual('listas: en el celular se abre justo debajo del campo, sin desbordar la pantalla', celular, { debajo: true, ancho: true, dentro: true });
        await page.keyboard.press('Escape');
        await page.setViewportSize({ width: 1280, height: 900 });
        await page.waitForTimeout(150);

        // Otro circuito sin Premium: no se pregunta nada al proxy.
        const antes = pedidas.length;
        await elegir('tuxtla', '1535');
        await page.waitForTimeout(500);
        verificar('listas: un colegiado de otro circuito, sin Premium, ofrece Premium y no consulta', (await page.locator('[data-lses-premium]').count()) === 1 && pedidas.length === antes);

        // Con Premium: la consulta lleva el pase de la licencia.
        await page.evaluate(() => {
            estadoPremium.activo = true;
            CUOTAS_IMPI.autorizar = async () => true;
            CUOTAS_IMPI.pase = () => 'PASE-PREMIUM';
            CUOTAS_IMPI.vencePase = () => Date.now() + 600000;
        });
        await page.click('#lses-consultar');
        await page.waitForSelector('.lses-fila', { timeout: 8000 });
        igual('listas: con Premium sí consulta otro circuito, con el pase de su licencia', [pedidas[pedidas.length - 1].org, pedidas[pedidas.length - 1].pase, await page.locator('.lses-fila').count()], ['1535', 'PASE-PREMIUM', 2]);

        forzar402 = true;
        await page.click('#lses-consultar');
        await page.waitForTimeout(800);
        verificar('listas: si el proxy dice que no hay Premium (402), lo dice', (await page.locator('[data-lses-premium]').count()) === 1);
        await page.evaluate(() => { estadoPremium.activo = false; });

        // SISE no contestó y el proxy se rindió: ni «Sin asuntos listados» ni
        // una lista vacía, sino el aviso y «Intentar de nuevo».
        siseCallado = true;
        await elegir('segundo 27', '944');
        await page.waitForTimeout(800);
        const callado = await page.textContent('#lses-resultado');
        verificar('listas: si SISE no contestó, lo dice en vez de «Sin asuntos listados»',
            /no respondió a tiempo/.test(callado) && !/Sin asuntos listados/.test(callado) && (await page.locator('.lses-fila').count()) === 0, callado);
        siseCallado = false;
        const antesDeReintentar = pedidas.length;
        await page.click('[data-lses-reintentar]');
        await page.waitForSelector('.lses-resumen', { timeout: 8000 });
        igual('listas: «Intentar de nuevo» vuelve a preguntar, sin lo recordado, y ya muestra la lista',
            [pedidas.length - antesDeReintentar, pedidas[pedidas.length - 1].org, pedidas[pedidas.length - 1].refresh, /Sin asuntos listados/.test(await page.textContent('.lses-resumen'))],
            [1, '944', '1', true]);

        await elegir('cancun', '1319');
        await page.waitForTimeout(800);
        verificar('listas: si el PJF falla, lo dice y deja reintentar', (await page.locator('[data-lses-reintentar]').count()) === 1, await page.textContent('#lses-resultado'));
        igual('listas: sin errores de JavaScript', errores, []);
    } finally {
        await contexto.close();
    }
}

/**
 * «Ábreme los estrados del 120, 121 y 130…»: el asistente abre TODOS los que
 * se le piden. El navegador deja abrir una ventana por clic, así que se
 * simula igual: la primera pasa y las que se abren solas después las bloquea.
 * La lista numerada del chat dice cuáles se abrieron y «Abrir la siguiente»
 * abre las demás, una por clic, hasta la última.
 */
async function probarAsistenteVariosEstrados(navegador) {
    console.log('\nAsistente: varios estrados en una orden');
    const contexto = await navegador.newContext({ viewport: { width: 1280, height: 850 } });
    await contexto.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: `http://localhost:${PUERTO}` });
    await contexto.addInitScript(() => { try { localStorage.setItem('tour_bienvenida_visto', '1'); localStorage.setItem('voz_tts_activado', '0'); } catch (e) {} });
    const page = await contexto.newPage();
    const errores = [];
    page.on('pageerror', e => errores.push(e.message));
    try {
        await page.goto(`http://localhost:${PUERTO}/index.html`, { waitUntil: 'load' });
        await page.waitForFunction(() => typeof crearExpedienteCore === 'function' && typeof db !== 'undefined' && !!db, { timeout: 15000 });
        await page.waitForTimeout(800);
        await page.evaluate(async () => {
            await guardarConfig('ia_api_key', 'CLAVE-DE-PRUEBA');
            // El bloqueador de ventanas: una por clic (__permitidas), las demás, null.
            window.__abiertas = [];
            window.__permitidas = 0;
            window.open = (url) => {
                if (window.__permitidas > 0) { window.__permitidas--; window.__abiertas.push(url); return { focus() {} }; }
                return null;
            };
            window.llamarIA = async () => JSON.stringify({ accion: 'buscar_tsj', faltan_datos: false, pregunta: null, resumen: 'Estrados',
                parametros: { valor: null, valores: ['120/2026', '121/2026', '130/2025'], tipoBusqueda: 'numero', juzgado: 'JUZGADO PRIMERO FAMILIAR ORAL CANCUN' } });
        });
        await page.click('#voz-fab');
        await page.waitForSelector('#voz-input', { state: 'visible' });
        await page.fill('#voz-input', 'ábreme los estrados del 120/2026, 121/2026 y 130/2025 del primero familiar oral de Cancún');
        await page.click('#voz-enviar');
        await page.waitForSelector('#voz-confirmacion', { state: 'visible', timeout: 8000 });
        const conf = await page.textContent('#voz-confirmacion');
        verificar('estrados: pide confirmar las tres', /Abrir 3 consultas/.test(conf) && ['120/2026', '121/2026', '130/2025'].every(n => conf.includes(n)), conf);
        // El clic en «Confirmar» deja abrir una ventana; las otras las bloquea.
        await page.evaluate(() => { window.__permitidas = 1; });
        await page.click('#voz-btn-confirmar');
        await page.waitForTimeout(1800);
        const leer = () => page.evaluate(() => {
            const lista = [...document.querySelectorAll('#voz-chat .voz-indexada')].pop();
            if (!lista) return null;
            return {
                indices: [...lista.querySelectorAll('.voz-indice')].map(x => x.textContent),
                // El estado de cada fila (el texto lleva íconos en vez de ✓ y ⛔).
                estados: [...lista.querySelectorAll('.voz-indexada-fila')].map(x => x.dataset.estado),
                siguiente: lista.querySelector('.voz-siguiente').textContent.trim(),
                deshabilitado: lista.querySelector('.voz-siguiente').disabled,
                aviso: lista.querySelector('.voz-indexada-aviso').hidden ? '' : lista.querySelector('.voz-indexada-aviso').textContent,
                abiertas: window.__abiertas.slice()
            };
        });
        let r = await leer();
        igual('estrados: la lista numerada, del 1 al 3', r && r.indices, ['1', '2', '3']);
        igual('estrados: la primera se abrió; las otras dos las bloqueó el navegador', r && r.estados, ['abierta', 'bloqueada', 'bloqueada']);
        verificar('estrados: «Abrir la siguiente» apunta a la 2', !!r && /Abrir la 2 de 3$/.test(r.siguiente), r && r.siguiente);
        verificar('estrados: y explica por qué y cómo evitarlo', !!r && /bloqueó 2 ventanas/.test(r.aviso) && /ventanas emergentes/.test(r.aviso), r && r.aviso);
        // Un clic, una ventana: la 2 y luego la 3.
        for (let k = 0; k < 2; k++) {
            await page.evaluate(() => {
                window.__permitidas = 1;
                [...document.querySelectorAll('#voz-chat .voz-indexada')].pop().querySelector('.voz-siguiente').click();
            });
            await page.waitForTimeout(200);
        }
        r = await leer();
        igual('estrados: con dos clics quedan las tres abiertas', r.estados, ['abierta', 'abierta', 'abierta']);
        igual('estrados: y el botón lo dice', [/Abriste las 3$/.test(r.siguiente), r.deshabilitado, r.aviso], [true, true, '']);
        verificar('estrados: una ventana por número, en orden', r.abiertas.length === 3 &&
            ['120/2026', '121/2026', '130/2025'].every((n, i) => r.abiertas[i].includes(encodeURIComponent(n))), JSON.stringify(r.abiertas));
        await page.evaluate(() => [...document.querySelectorAll('#voz-chat .voz-indexada')].pop().querySelector('.voz-indexada-barra .voz-chip:not(.voz-siguiente)').click());
        await page.waitForTimeout(300);
        const copiado = await page.evaluate(() => navigator.clipboard.readText().catch(() => ''));
        verificar('estrados: «Copiar los enlaces» los deja numerados', /^1\. 120\/2026 — JUZGADO PRIMERO FAMILIAR ORAL CANCUN\nhttps?:\/\//.test(copiado) && /\n\n3\. 130\/2025/.test(copiado), copiado.slice(0, 200));

        // «Los estrados de todos los de la carpeta García»: la app arma cada uno.
        await page.evaluate(async () => {
            const carpeta = await agregarCarpeta({ nombre: 'García', color: '#2f7d4f' });
            await crearExpedienteCore({ numero: '15/2026', institucion: 'TSJ', juzgado: 'JUZGADO PRIMERO FAMILIAR ORAL CANCUN', carpetaId: carpeta });
            await crearExpedienteCore({ numero: '88/2025', institucion: 'TSJ', juzgado: 'JUZGADO SEGUNDO FAMILIAR ORAL CANCUN', carpetaId: carpeta });
            await crearExpedienteCore({ numero: '7/2026', institucion: 'OTRO', juzgado: 'TRIBUNAL DE JUSTICIA ADMINISTRATIVA DE YUCATAN', carpetaId: carpeta });
            window.__abiertas = [];
            window.llamarIA = async () => JSON.stringify({ accion: 'buscar_varios', faltan_datos: false, pregunta: null, resumen: 'Estrados de García',
                parametros: { busquedas: [], paraTodosLosDe: 'García' } });
        });
        await page.fill('#voz-input', 'abre los estrados de todos los de la carpeta García');
        await page.click('#voz-enviar');
        await page.waitForSelector('#voz-confirmacion', { state: 'visible', timeout: 8000 });
        const conf2 = await page.textContent('#voz-confirmacion');
        verificar('grupo: confirma los dos del TSJ de la carpeta', /Abrir 2 consultas/.test(conf2) && conf2.includes('15/2026') && conf2.includes('88/2025'), conf2);
        verificar('grupo: y avisa del que no tiene estrados', /1 de “García” sin estrados electrónicos/.test(conf2), conf2);
        igual('grupo: sin errores de JavaScript', errores, []);
    } finally {
        await contexto.close();
    }
}

/**
 * La orden real que falló con el modelo de verdad: «Ábreme los estrados del
 * 120/2026 y 121/2026 del primero familiar oral de Cancún, y el amparo directo
 * 486/2026 del primer colegiado del 27 circuito». Primero contestó «Listo.» y
 * no abrió nada; después, «“buscar_tsj” no se puede combinar con otras en una
 * sola orden». Aquí el modelo simulado contesta como lo hizo el real (las
 * búsquedas dentro de "varias", una acción inventada, dos objetos seguidos…)
 * y la app tiene que abrir las tres igual, o decir que no entendió; nunca un
 * «Listo.» sin haber hecho nada.
 */
async function probarAsistenteOrdenesDelModelo(navegador) {
    console.log('\nAsistente: lo que contesta el modelo (la orden que falló)');
    const contexto = await navegador.newContext({ viewport: { width: 1280, height: 850 } });
    await contexto.addInitScript(() => { try { localStorage.setItem('tour_bienvenida_visto', '1'); localStorage.setItem('voz_tts_activado', '0'); } catch (e) {} });
    const page = await contexto.newPage();
    const errores = [];
    page.on('pageerror', e => errores.push(e.message));
    const ORDEN = 'Ábreme los estrados del 120/2026 y 121/2026 del primero familiar oral de Cancún, y el amparo directo 486/2026 del primer colegiado del 27 circuito';
    const TSJ = { valores: ['120/2026', '121/2026'], tipoBusqueda: 'numero', juzgado: 'JUZGADO PRIMERO FAMILIAR ORAL CANCUN' };
    const PJF = { numero: '486/2026', organismo: 'primer tribunal colegiado del 27 circuito', tipoAsunto: 'amparo directo' };
    const BIEN = { accion: 'buscar_varios', faltan_datos: false, pregunta: null, resumen: 'Estrados',
        parametros: { busquedas: [{ accion: 'buscar_tsj', parametros: TSJ }, { accion: 'buscar_pjf', parametros: PJF }] } };
    // El modelo simulado: contesta, en orden, lo que se le dé; anota qué vio.
    const contestara = (...respuestas) => page.evaluate((rs) => {
        window.__llamadas = [];
        window.llamarIA = async (prompt, op) => {
            window.__llamadas.push(op.historial.map(m => m.content));
            return rs[Math.min(window.__llamadas.length - 1, rs.length - 1)];
        };
    }, respuestas);
    const ordenar = async () => {
        await page.evaluate(() => { document.getElementById('voz-chat').innerHTML = ''; });
        await page.fill('#voz-input', ORDEN);
        await page.click('#voz-enviar');
    };
    const chat = () => page.evaluate(() => [...document.querySelectorAll('#voz-chat .voz-msg-asistente')].map(x => x.textContent.trim()));
    const confirmacion = async () => {
        await page.waitForSelector('#voz-confirmacion', { state: 'visible', timeout: 8000 });
        return page.textContent('#voz-confirmacion');
    };
    const lasTres = (c) => /Abrir 3 consultas/.test(c) && ['120/2026', '121/2026', '486/2026'].every(n => c.includes(n));
    const cancelar = async () => { await page.click('#voz-btn-cancelar'); await page.waitForTimeout(200); };
    try {
        await page.goto(`http://localhost:${PUERTO}/index.html`, { waitUntil: 'load' });
        await page.waitForFunction(() => typeof crearExpedienteCore === 'function' && typeof db !== 'undefined' && !!db, { timeout: 15000 });
        await page.waitForTimeout(800);
        await page.evaluate(async () => {
            await guardarConfig('ia_api_key', 'CLAVE-DE-PRUEBA');
            window.__abiertas = [];
            window.__permitidas = 0;
            window.open = (url) => {
                if (window.__permitidas > 0) { window.__permitidas--; window.__abiertas.push(url); return { focus() {} }; }
                return null;
            };
        });
        await page.click('#voz-fab');
        await page.waitForSelector('#voz-input', { state: 'visible' });

        // 1) Lo que contestó el modelo la segunda vez: las búsquedas en "varias".
        await contestara('```json\n' + JSON.stringify({ accion: 'varias', faltan_datos: false, pregunta: null, resumen: 'Abrir estrados',
            parametros: { acciones: [{ accion: 'buscar_tsj', parametros: TSJ }, { accion: 'buscar_pjf', parametros: PJF }] } }) + '\n```');
        await ordenar();
        let conf = await confirmacion();
        verificar('orden real: con las búsquedas en "varias", pide abrir las tres', lasTres(conf), conf);
        igual('orden real: sin volver a preguntarle al modelo', await page.evaluate(() => window.__llamadas.length), 1);
        verificar('orden real: ya no dice que no se pueden combinar', !(await chat()).some(m => /no se puede combinar/.test(m)), JSON.stringify(await chat()));
        await page.evaluate(() => { window.__permitidas = 1; });
        await page.click('#voz-btn-confirmar');
        await page.waitForTimeout(1600);
        for (let k = 0; k < 2; k++) {
            await page.evaluate(() => {
                window.__permitidas = 1;
                [...document.querySelectorAll('#voz-chat .voz-indexada')].pop().querySelector('.voz-siguiente').click();
            });
            await page.waitForTimeout(200);
        }
        const r = await page.evaluate(() => {
            const lista = [...document.querySelectorAll('#voz-chat .voz-indexada')].pop();
            return {
                estados: lista ? [...lista.querySelectorAll('.voz-indexada-fila')].map(x => x.dataset.estado) : null,
                abiertas: window.__abiertas.slice()
            };
        });
        igual('orden real: la lista numerada con las tres, abiertas', r.estados, ['abierta', 'abierta', 'abierta']);
        const enTSJ = r.abiertas.filter(u => /tsjqroo/.test(u)).map(u => decodeURIComponent((/findexp=([^&]+)/.exec(u) || [])[1] || ''));
        const enPJF = r.abiertas.filter(u => /dgej\.cjf\.gob\.mx/.test(u));
        igual('orden real: el 120/2026 y el 121/2026 en el TSJ', enTSJ, ['120/2026', '121/2026']);
        verificar('orden real: y el amparo directo 486/2026 en el primer colegiado del 27',
            enPJF.length === 1 && /[?&]expediente=486%2F2026/.test(enPJF[0]) && /[?&]organismo=462(&|$)/.test(enPJF[0]) && /[?&]tipoasunto=10(&|$)/.test(enPJF[0]), JSON.stringify(enPJF));

        // 2) La primera vez dijo «Listo.» sin abrir nada: así contesta un
        //    modelo que manda una lista, o "acciones" sin "accion".
        for (const [nombre, respuesta] of [
            ['una lista de acciones', JSON.stringify([{ accion: 'buscar_tsj', parametros: TSJ }, { accion: 'buscar_pjf', parametros: PJF }])],
            ['"acciones" sin "accion"', JSON.stringify({ acciones: [{ accion: 'buscar_tsj', parametros: TSJ }, { accion: 'buscar_pjf', parametros: PJF }] })],
            ['dos objetos seguidos', '```json\n' + JSON.stringify({ accion: 'buscar_tsj', parametros: TSJ }) + '\n```\n```json\n' + JSON.stringify({ accion: 'buscar_pjf', parametros: PJF }) + '\n```']
        ]) {
            await contestara(respuesta);
            await ordenar();
            conf = await confirmacion();
            verificar(`${nombre}: pide abrir las tres, en vez de «Listo.»`, lasTres(conf), conf);
            await cancelar();
        }

        // 3) Lo que no se puede acomodar se le devuelve al modelo, una vez.
        await contestara(JSON.stringify({ accion: 'abrir_estrados', parametros: { descripcion: 'los tres asuntos' } }), JSON.stringify(BIEN));
        await ordenar();
        conf = await confirmacion();
        verificar('acción inventada: al rehacerla el modelo, abre las tres', lasTres(conf), conf);
        const vio = await page.evaluate(() => window.__llamadas.map(h => h[h.length - 1]));
        verificar('acción inventada: el modelo ve qué estuvo mal', vio.length === 2 && /"abrir_estrados" no existe/.test(vio[1]) && /buscar_varios/.test(vio[1]), JSON.stringify(vio));
        await cancelar();

        // 4) Si ni así sirve, dice que no entendió y que no hizo nada.
        await contestara(JSON.stringify({ accion: 'abrir_estrados', parametros: {} }));
        await ordenar();
        await page.waitForFunction(() => [...document.querySelectorAll('#voz-chat .voz-msg-asistente')].length > 0, null, { timeout: 8000 });
        let msgs = await chat();
        verificar('dos veces inventada: dice que no entendió y no hizo nada', msgs.some(m => /No entendí qué hacer con eso, así que no hice nada/.test(m)), JSON.stringify(msgs));
        verificar('dos veces inventada: nunca «Listo.»', !msgs.some(m => /^✅?\s*Listo\.?$/.test(m)), JSON.stringify(msgs));
        igual('dos veces inventada: no insiste más de una vez', await page.evaluate(() => window.__llamadas.length), 2);

        await contestara(JSON.stringify({ accion: 'responder', respuesta: '', resumen: '' }));
        await ordenar();
        await page.waitForFunction(() => [...document.querySelectorAll('#voz-chat .voz-msg-asistente')].length > 0, null, { timeout: 8000 });
        msgs = await chat();
        verificar('una respuesta vacía tampoco es «Listo.»', msgs.some(m => /No entendí qué hacer con eso/.test(m)) && !msgs.some(m => /^Listo\.?$/.test(m)), JSON.stringify(msgs));
        igual('sin errores de JavaScript', errores, []);
    } finally {
        await contexto.close();
    }
}

/**
 * «Crea el expediente para el cliente y agrégale la etiqueta, es el asunto de
 * Zafiro»: la etiqueta ya existía y el expediente se creó sin ella. La
 * etiqueta es la carpeta: la que ya existe se pone aunque se nombre a medias,
 * la que no existe se crea con un color que no esté tomado, y la confirmación
 * dice cuál se pone de verdad. Un solo «deshaz» quita también la que se creó.
 */
async function probarAsistenteEtiquetas(navegador) {
    console.log('\nAsistente: etiquetas (carpetas) de los expedientes');
    const contexto = await navegador.newContext({ viewport: { width: 1280, height: 850 } });
    await contexto.addInitScript(() => { try { localStorage.setItem('tour_bienvenida_visto', '1'); localStorage.setItem('voz_tts_activado', '0'); } catch (e) {} });
    const page = await contexto.newPage();
    const errores = [];
    page.on('pageerror', e => errores.push(e.message));
    const JUZGADO = 'JUZGADO PRIMERO CIVIL CANCUN';
    // El modelo simulado: contesta, en orden, lo que se le dé; anota qué vio.
    const contestara = (...respuestas) => page.evaluate((rs) => {
        window.__llamadas = [];
        window.llamarIA = async (prompt, op) => {
            window.__llamadas.push({ sistema: op.sistema, historial: op.historial.map(m => m.content) });
            return JSON.stringify(rs[Math.min(window.__llamadas.length - 1, rs.length - 1)]);
        };
    }, respuestas);
    const ordenar = async (texto) => {
        await page.fill('#voz-input', texto);
        await page.click('#voz-enviar');
    };
    const confirmacion = async () => {
        await page.waitForSelector('#voz-confirmacion', { state: 'visible', timeout: 8000 });
        return page.textContent('#voz-confirmacion');
    };
    const confirmar = async () => { await page.click('#voz-btn-confirmar'); await page.waitForTimeout(1200); };
    const ultimoMensaje = () => page.evaluate(() => {
        const m = [...document.querySelectorAll('#voz-chat .voz-msg-asistente')].pop();
        return m ? m.textContent.trim() : '';
    });
    // La etiqueta como se ve en la lista de expedientes (el 📁 se pinta como ícono).
    const etiquetaEnLista = (id) => page.evaluate((id) => {
        const b = document.querySelector(`#lista-expedientes [data-id="${id}"] .carpeta-badge`);
        return b ? { texto: b.textContent.replace('📁', '').trim(), color: (/;\s*color:\s*(#[0-9a-f]{6})/i.exec(b.getAttribute('style')) || [])[1] } : null;
    }, id);
    // La confirmación sin los emojis, que también se pintan como íconos.
    const confirmacionEnTexto = async () => (await confirmacion()).replace(/📁/g, '').replace(/\s+/g, ' ');
    const nCarpetas = () => page.evaluate(async () => (await obtenerCarpetas()).length);
    try {
        await page.goto(`http://localhost:${PUERTO}/index.html`, { waitUntil: 'load' });
        await page.waitForFunction(() => typeof crearExpedienteCore === 'function' && typeof db !== 'undefined' && !!db, { timeout: 15000 });
        await page.waitForTimeout(800);
        const ids = await page.evaluate(async (juzgado) => {
            await guardarConfig('ia_api_key', 'CLAVE-DE-PRUEBA');
            const zafiro = await agregarCarpeta({ nombre: 'Zafiro vs Constructora Sol', color: '#2f67e2' }); // azul
            await agregarCarpeta({ nombre: 'AHO', color: '#cb2b29' }); // rojo
            await cargarCarpetasUI();
            const exp78 = await crearExpedienteCore({ numero: '78/2024', institucion: 'TSJ', juzgado });
            return { zafiro, exp78 };
        }, JUZGADO);
        await page.click('#voz-fab');
        await page.waitForSelector('#voz-input', { state: 'visible' });

        // 1) El caso real. El modelo contesta primero sin la etiqueta, aunque
        //    su resumen la menciona (así se perdió), y luego la nombra a medias.
        const CREAR = { accion: 'crear_expediente', faltan_datos: false, pregunta: null,
            resumen: 'Crear el expediente 345/2026 para Juan Pérez con la etiqueta del asunto de Zafiro',
            parametros: { tipoRegistro: 'numero', valor: '345/2026', institucion: 'TSJ', juzgado: JUZGADO, cliente: 'Juan Pérez', carpetaId: null } };
        await contestara(CREAR, { ...CREAR, parametros: { ...CREAR.parametros, etiqueta: 'asunto de zafiro' } });
        await ordenar('crea el expediente 345/2026 del primero civil de Cancún para el cliente Juan Pérez y agrégale la etiqueta, es el asunto de zafiro');
        let conf = await confirmacionEnTexto();
        verificar('etiquetas: la que ya existe se pone aunque se diga a medias', conf.includes('Etiqueta: Zafiro vs Constructora Sol'), conf);
        verificar('etiquetas: la confirmación dice también el cliente', conf.includes('Cliente: Juan Pérez'), conf);
        const vio = await page.evaluate(() => window.__llamadas.map(l => l.historial[l.historial.length - 1]));
        verificar('etiquetas: si el modelo la olvida, se le pide que la ponga', vio.length === 2 && /no la pusiste en "carpeta"/.test(vio[1]), JSON.stringify(vio));
        const sistema = await page.evaluate(() => window.__llamadas[0].sistema);
        verificar('etiquetas: el modelo sabe que la etiqueta es la carpeta y ve las que hay',
            /ETIQUETA = CARPETA/.test(sistema) && sistema.includes('"nombre":"Zafiro vs Constructora Sol"'));
        await confirmar();
        const creado = await page.evaluate(async () => (await obtenerExpedientes()).find(e => e.numero === '345/2026') || null);
        igual('etiquetas: el expediente queda con su etiqueta y su cliente', creado && [creado.carpetaId, creado.cliente], [ids.zafiro, 'Juan Pérez']);
        igual('etiquetas: sin crear otra carpeta', await nCarpetas(), 2);
        const fin = await ultimoMensaje();
        verificar('etiquetas: lo dice al terminar', /con la etiqueta “Zafiro vs Constructora Sol”/.test(fin), fin);
        igual('etiquetas: y se ve en la lista, con su color', creado && await etiquetaEnLista(creado.id), { texto: 'Zafiro vs Constructora Sol', color: '#2f67e2' });

        // 2) Una que no existe: se crea con un color libre (azul y rojo ya están tomados).
        await contestara({ accion: 'mover_a_carpeta', faltan_datos: false, pregunta: null, resumen: 'Ponerle la etiqueta Grupo Sol al 78/2024',
            parametros: { expedienteId: null, expedienteRef: '78/2024', carpeta: 'Grupo Sol' } });
        await ordenar('ponle la etiqueta Grupo Sol al 78/2024');
        conf = await confirmacionEnTexto();
        verificar('etiqueta nueva: avisa que la crea y en qué color', conf.includes('Etiqueta nueva: Grupo Sol, en verde'), conf);
        igual('etiqueta nueva: antes de confirmar no se crea', await nCarpetas(), 2);
        await confirmar();
        const nueva = await page.evaluate(async (id) => {
            const c = (await obtenerCarpetas()).find(x => x.nombre === 'Grupo Sol');
            const e = await obtenerExpediente(id);
            return c ? { color: c.color, puesta: e.carpetaId === c.id } : null;
        }, ids.exp78);
        igual('etiqueta nueva: se crea en el primer color libre y se le pone', nueva, { color: '#0a883f', puesta: true });
        igual('etiqueta nueva: se ve en la lista sin recargar', await etiquetaEnLista(ids.exp78), { texto: 'Grupo Sol', color: '#0a883f' });

        // 3) «Deshaz lo último» quita la etiqueta y la carpeta que se creó.
        await contestara({ accion: 'deshacer', parametros: {}, faltan_datos: false, pregunta: null, resumen: 'Deshacer' });
        await ordenar('deshaz lo último');
        await page.waitForTimeout(1200);
        const tras = await page.evaluate(async (id) => ({
            carpetas: (await obtenerCarpetas()).map(c => c.nombre).sort(),
            carpetaId: (await obtenerExpediente(id)).carpetaId ?? null
        }), ids.exp78);
        igual('deshacer: un solo paso quita la etiqueta y la carpeta nueva', tras, { carpetas: ['AHO', 'Zafiro vs Constructora Sol'], carpetaId: null });
        igual('deshacer: y ya no se ve en la lista', await etiquetaEnLista(ids.exp78), null);

        // 4) Un nombre que encaja con dos: pregunta cuál, sin hacer nada.
        await page.evaluate(async () => {
            await agregarCarpeta({ nombre: 'Pérez Ruiz', color: '#0a883f' });       // verde
            await agregarCarpeta({ nombre: 'Pérez vs IMSS', color: '#b15307' });    // naranja
            await cargarCarpetasUI();
        });
        await contestara({ accion: 'mover_a_carpeta', faltan_datos: false, pregunta: null, resumen: 'Etiquetar el 78/2024 como Pérez',
            parametros: { expedienteRef: '78/2024', carpeta: 'Pérez' } });
        await ordenar('ponle la etiqueta Pérez al 78/2024');
        await page.waitForFunction(() => /etiquetas:/.test(([...document.querySelectorAll('#voz-chat .voz-msg-asistente')].pop() || {}).textContent || ''), null, { timeout: 8000 });
        const pregunta = await ultimoMensaje();
        verificar('dos que encajan: pregunta cuál', /“Pérez” puede ser 2 etiquetas/.test(pregunta) && pregunta.includes('Pérez Ruiz') && pregunta.includes('Pérez vs IMSS'), pregunta);
        igual('dos que encajan: no pide confirmar ni cambia nada',
            [await page.isVisible('#voz-confirmacion'), await page.evaluate(async (id) => (await obtenerExpediente(id)).carpetaId ?? null, ids.exp78)], [false, null]);

        // 5) El formulario de carpetas también propone un color libre.
        await page.evaluate(() => abrirGestionCarpetas());
        await page.waitForSelector('#nueva-carpeta-color', { state: 'attached', timeout: 5000 });
        igual('formulario: propone el siguiente color libre (morado)', await page.inputValue('#nueva-carpeta-color'), '#894ace');
        igual('sin errores de JavaScript', errores, []);
    } finally {
        await contexto.close();
    }
}

/**
 * El asistente lee acuerdos: fotos tomadas con la cámara (una por toque, se
 * acumulan), fotos y PDF de la galería, o el texto pegado. Lo que lee se
 * enseña con una casilla por cosa y el expediente al que va; al confirmar se
 * guarda solo lo marcado —audiencias al calendario, plazos y pendientes a
 * Pendientes, la nota en el expediente (que se da de alta si no existe)— y
 * «deshaz lo último» lo quita todo. La IA está simulada: se revisa lo que se
 * le manda (las fotos ya achicadas, el PDF tal cual, el texto en el prompt).
 */
async function probarAsistenteAcuerdos(navegador) {
    console.log('\nAsistente: leer acuerdos (fotos, PDF o texto)');
    const contexto = await navegador.newContext({ viewport: { width: 1280, height: 900 }, locale: 'es-MX', timezoneId: 'America/Cancun' });
    await contexto.addInitScript(() => { try { localStorage.setItem('tour_bienvenida_visto', '1'); localStorage.setItem('voz_tts_activado', '0'); } catch (e) {} });
    const page = await contexto.newPage();
    const errores = [];
    page.on('pageerror', e => errores.push(e.message));
    const CIVIL1 = 'JUZGADO PRIMERO CIVIL CANCUN';
    const FAMILIAR2 = 'JUZGADO SEGUNDO FAMILIAR ORAL CANCUN';
    const ACUERDO = {
        numero_expediente: '123/2025',
        juzgado_origen: 'Juzgado Primero Civil de Primera Instancia del Distrito Judicial de Cancún',
        institucion: 'TSJ', tipo_asunto: null, actor: 'Ana Ruiz', demandado: 'Constructora Sol',
        fecha_acuerdo: '2026-12-01', tipo_acuerdo: 'auto',
        resumen: 'Se admiten las pruebas ofrecidas y se fija fecha para su desahogo.',
        fechas: [
            { tipo: 'audiencia', fecha: '2026-12-15', hora: '10:00', descripcion: 'Audiencia de desahogo de pruebas' },
            { tipo: 'vencimiento', fecha: '2026-12-10', hora: null, descripcion: 'Vence el plazo para exhibir el pliego de posiciones' }
        ],
        acciones_requeridas: ['Preparar a los testigos'],
        puntos_importantes: ['Si no comparecen, se les tendrá por confesos'],
        montos: [{ concepto: 'Multa por incomparecencia', cantidad: '$5,000.00' }],
        expediente_segun_usuario: null
    };
    const TEXTO_ACUERDO = 'Cancún, Quintana Roo, a tres de diciembre de dos mil veintiséis. Expediente 88/2026. ' +
        'Visto el escrito de cuenta, se tiene por presentada la demanda y se admite a trámite en la vía ordinaria civil. ' +
        'Emplácese a la parte demandada para que dentro del término de nueve días produzca su contestación. ' +
        'Notifíquese personalmente. Así lo proveyó y firma el Juez Segundo Civil de Primera Instancia del Distrito Judicial de Cancún.';
    // La IA simulada: lee el acuerdo (lo que llega con el prompt de lectura) y,
    // para lo demás, contesta la orden que se le dé.
    const simularIA = (lectura, orden) => page.evaluate(([lectura, orden]) => {
        window.__lecturas = [];
        window.llamarIA = async (prompt, op = {}) => {
            if (/Lee el acuerdo judicial/.test(prompt || '')) {
                window.__lecturas.push({ prompt, maxTokens: op.maxTokens, adjuntos: (op.adjuntos || []).map(a => ({ mimeType: a.mimeType, datos: a.datos })) });
                if (lectura === 'FALLA') throw new Error('Sin conexión');
                return JSON.stringify(lectura);
            }
            return JSON.stringify(orden || { accion: 'responder', respuesta: 'Listo.', faltan_datos: false, pregunta: null });
        };
    }, [lectura, orden]);
    // Una "foto" del tamaño que se pida, hecha en la página.
    const foto = async (ancho, alto, texto) => Buffer.from(await page.evaluate(([w, h, t]) => {
        const c = document.createElement('canvas');
        c.width = w; c.height = h;
        const x = c.getContext('2d');
        x.fillStyle = '#fff'; x.fillRect(0, 0, w, h);
        x.fillStyle = '#000'; x.font = '64px serif'; x.fillText(t, 80, 160);
        return c.toDataURL('image/png').split(',')[1];
    }, [ancho, alto, texto]), 'base64');
    const PDF = Buffer.from('%PDF-1.4\n1 0 obj<< /Type /Catalog >>endobj\ntrailer<< /Root 1 0 R >>\n%%EOF\n');
    const elegir = async (boton, archivos) => {
        const [selector] = await Promise.all([page.waitForEvent('filechooser', { timeout: 5000 }), page.click(boton)]);
        await selector.setFiles(archivos);
        return selector;
    };
    const fichas = () => page.$$eval('#voz-adjuntos .voz-adjunto', fs => fs.length);
    const esperarFichas = (n) => page.waitForFunction((n) => document.querySelectorAll('#voz-adjuntos .voz-adjunto').length === n, n, { timeout: 8000 });
    const confirmacion = async () => {
        await page.waitForSelector('#voz-confirmacion', { state: 'visible', timeout: 8000 });
        return (await page.textContent('#voz-confirmacion-texto')).replace(/\s+/g, ' ');
    };
    const ultimoMensaje = () => page.evaluate(() => {
        const m = [...document.querySelectorAll('#voz-chat .voz-msg-asistente')].pop();
        return m ? m.textContent.replace(/\s+/g, ' ').trim() : '';
    });
    const datosDe = (id) => page.evaluate(async (id) => ({
        eventos: (await obtenerEventos()).filter(e => e.expedienteId === id),
        pendientes: (await obtenerPendientes()).filter(p => p.expedienteId === id),
        notas: (await obtenerNotas()).filter(n => n.expedienteId === id)
    }), id);
    try {
        await page.goto(`http://localhost:${PUERTO}/index.html`, { waitUntil: 'load' });
        await page.waitForFunction(() => typeof crearExpedienteCore === 'function' && typeof db !== 'undefined' && !!db && window.IconosEmoji, { timeout: 15000 });
        await page.waitForTimeout(800);
        const ids = await page.evaluate(async ([civil, familiar]) => {
            await guardarConfig('ia_api_key', 'CLAVE-DE-PRUEBA');
            const civil1 = await crearExpedienteCore({ numero: '123/2025', institucion: 'TSJ', juzgado: civil, actor: 'Ana Ruiz' });
            const familiar2 = await crearExpedienteCore({ numero: '123/2025', institucion: 'TSJ', juzgado: familiar });
            return { civil1, familiar2 };
        }, [CIVIL1, FAMILIAR2]);
        await page.click('#voz-fab');
        await page.waitForSelector('#voz-input', { state: 'visible' });
        // La bienvenida sale después de leer la clave de la IA (asíncrono).
        await page.waitForSelector('#voz-chat .voz-msg-asistente', { timeout: 8000 });

        // 1) Los botones: cámara y galería, con sus íconos.
        const botones = await page.evaluate(() => {
            const q = (s) => document.querySelector(s);
            return {
                iconos: [q('#voz-foto use')?.getAttribute('href'), q('#voz-galeria use')?.getAttribute('href')],
                etiquetas: [q('#voz-foto').getAttribute('aria-label'), q('#voz-galeria').getAttribute('aria-label')],
                camara: [q('#voz-archivo-camara').accept, q('#voz-archivo-camara').getAttribute('capture'), q('#voz-archivo-camara').multiple],
                galeria: [q('#voz-archivo-galeria').accept, q('#voz-archivo-galeria').multiple],
                bienvenida: (document.querySelector('#voz-chat .voz-msg-asistente') || {}).textContent || ''
            };
        });
        igual('acuerdos: botones de cámara y galería con sus íconos', botones.iconos, ['#i-camara', '#i-imagen']);
        igual('acuerdos: con nombre para lectores de pantalla', botones.etiquetas, ['Tomar foto del acuerdo', 'Elegir fotos o PDF del acuerdo']);
        igual('acuerdos: la cámara abre la cámara trasera', botones.camara, ['image/*', 'environment', false]);
        igual('acuerdos: la galería deja elegir varias fotos o un PDF', botones.galeria, ['image/*,application/pdf', true]);
        verificar('acuerdos: la bienvenida dice que lee acuerdos', /También leo acuerdos/.test(botones.bienvenida), botones.bienvenida);

        // 2) Dos fotos con la cámara, una por toque: se acumulan.
        await simularIA({ acuerdos: [ACUERDO] });
        const grande = await foto(3000, 4000, 'EXPEDIENTE 123/2025 - página 1');
        const chica = await foto(800, 1000, 'página 2');
        let selector = await elegir('#voz-foto', { name: 'pagina1.png', mimeType: 'image/png', buffer: grande });
        igual('cámara: un toque, una foto', selector.isMultiple(), false);
        await esperarFichas(1);
        await elegir('#voz-foto', { name: 'pagina2.png', mimeType: 'image/png', buffer: chica });
        await esperarFichas(2);
        // 3) De la galería, varias a la vez y un PDF.
        selector = await elegir('#voz-galeria', [
            { name: 'otra.png', mimeType: 'image/png', buffer: chica },
            { name: 'acuerdo.pdf', mimeType: 'application/pdf', buffer: PDF }
        ]);
        igual('galería: deja elegir varios', selector.isMultiple(), true);
        await esperarFichas(4);
        let bandeja = await page.evaluate(() => ({
            quitar: [...document.querySelectorAll('#voz-adjuntos .voz-adjunto-quitar')].map(b => b.getAttribute('aria-label')),
            miniaturas: [...document.querySelectorAll('#voz-adjuntos .voz-adjunto img')].map(i => i.src.startsWith('data:image/jpeg;base64,')),
            pista: (document.querySelector('#voz-adjuntos .voz-adjuntos-hint') || {}).textContent || '',
            placeholder: document.getElementById('voz-input').placeholder
        }));
        igual('bandeja: cada cosa con su botón para quitarla', bandeja.quitar, ['Quitar foto 1', 'Quitar foto 2', 'Quitar foto 3', 'Quitar PDF acuerdo.pdf']);
        igual('bandeja: miniaturas de las fotos', bandeja.miniaturas, [true, true, true]);
        verificar('bandeja: dice qué se va a leer y cómo agregar páginas', /Toca ➤ para que lea 3 fotos y un PDF\. ¿Tiene más páginas\?/.test(bandeja.pista), bandeja.pista);
        igual('bandeja: el campo pide de qué expediente es', bandeja.placeholder, 'De qué expediente es (opcional)…');
        // Se quita la tercera foto (se eligió por error).
        await page.click('#voz-adjuntos .voz-adjunto-quitar[aria-label="Quitar foto 3"]');
        await esperarFichas(3);

        // 4) ➤ con la indicación: lee todo junto y enseña lo que encontró.
        await page.fill('#voz-input', 'es del primero civil');
        await page.click('#voz-enviar');
        let conf = await confirmacion();
        const lectura = await page.evaluate(async () => {
            const l = window.__lecturas[0];
            const medida = (b64) => new Promise(ok => { const i = new Image(); i.onload = () => ok([i.naturalWidth, i.naturalHeight]); i.onerror = () => ok(null); i.src = 'data:image/jpeg;base64,' + b64; });
            return {
                tipos: l.adjuntos.map(a => a.mimeType),
                medidas: [await medida(l.adjuntos[0].datos), await medida(l.adjuntos[1].datos)],
                pdf: l.adjuntos[2].datos,
                indicacion: /LO QUE DIJO EL USUARIO[^\n]*es del primero civil/.test(l.prompt),
                maxTokens: l.maxTokens
            };
        });
        igual('lectura: van las dos fotos y el PDF, en orden', lectura.tipos, ['image/jpeg', 'image/jpeg', 'application/pdf']);
        igual('lectura: la foto grande se achica (lado largo 2048) y la chica no', lectura.medidas, [[1536, 2048], [800, 1000]]);
        igual('lectura: el PDF va tal cual', lectura.pdf, PDF.toString('base64'));
        igual('lectura: con lo que escribió como pista del expediente', lectura.indicacion, true);
        const enviado = await page.evaluate(() => {
            const m = [...document.querySelectorAll('#voz-chat .voz-msg-usuario')].pop();
            return { miniaturas: m.querySelectorAll('.voz-msg-adjuntos img').length, pdf: m.querySelectorAll('.voz-msg-adjuntos .voz-adjunto-doc').length, texto: m.textContent.trim(),
                bandejaOculta: document.getElementById('voz-adjuntos').hidden };
        });
        igual('chat: lo mandado se ve como mensaje suyo, y la bandeja se vacía', enviado, { miniaturas: 2, pdf: 1, texto: 'PDFes del primero civil', bandejaOculta: true });

        const revision = await page.evaluate(() => {
            const card = document.querySelector('.voz-revision .voz-acuerdo');
            const sel = card.querySelector('select');
            return {
                titulo: card.querySelector('.voz-acuerdo-titulo').textContent,
                destino: sel.value,
                opciones: [...sel.options].map(o => o.textContent),
                grupos: [...card.querySelectorAll('.voz-acuerdo-grupo')].map(g => g.textContent.trim()),
                casillas: [...card.querySelectorAll('.voz-check')].map(l => [l.querySelector('input').checked, l.textContent.replace(/\s+/g, ' ').trim()])
            };
        });
        verificar('revisión: el acuerdo con su número y órgano', /^Exp\. 123\/2025 · Juzgado Primero Civil/.test(revision.titulo), revision.titulo);
        igual('revisión: va al 123/2025 del primero civil (no al del familiar)', revision.destino, 'id:' + ids.civil1);
        igual('revisión: se puede mandar a otro o dejar sin expediente', revision.opciones,
            [`123/2025 · ${CIVIL1}`, 'Sin expediente (con el número 123/2025)', `123/2025 · ${FAMILIAR2}`]);
        igual('revisión: audiencias al calendario, lo demás a Pendientes y la nota', revision.grupos, ['Al calendario', 'A Pendientes', 'En el expediente']);
        igual('revisión: una casilla por cosa, todas marcadas', revision.casillas.map(c => c[0]), [true, true, true, true]);
        verificar('revisión: la audiencia con su fecha y hora', /^Audiencia de desahogo de pruebas — martes, 15 de diciembre( de 2026)? a las 10:00/.test(revision.casillas[0][1]), revision.casillas[0][1]);
        verificar('revisión: lo que hay que hacer, sin fecha', revision.casillas[2][1] === 'Preparar a los testigos (sin fecha)', revision.casillas[2][1]);
        verificar('revisión: la nota dice qué lleva', /^Nota con el resumen, 1 punto importante y 1 monto/.test(revision.casillas[3][1]), revision.casillas[3][1]);
        verificar('confirmación: la redacta la app con lo marcado', conf.includes(`Guardar lo que dice el acuerdo: 1 audiencia en el calendario, 2 pendientes y la nota del acuerdo, en el expediente 123/2025 (${CIVIL1})`), conf);

        // 5) Desmarcar y cambiar el expediente cambia lo que se confirma.
        await page.click('.voz-revision .voz-acuerdo .voz-check >> text=Preparar a los testigos');
        conf = await confirmacion();
        verificar('confirmación: desmarcar se refleja al momento', conf.includes('1 audiencia en el calendario, 1 pendiente y la nota del acuerdo'), conf);
        await page.selectOption('.voz-revision select', 'id:' + ids.familiar2);
        conf = await confirmacion();
        verificar('confirmación: y el expediente elegido', conf.includes(`en el expediente 123/2025 (${FAMILIAR2})`), conf);
        await page.selectOption('.voz-revision select', 'id:' + ids.civil1);
        igual('nada se guarda antes de confirmar', await datosDe(ids.civil1), { eventos: [], pendientes: [], notas: [] });

        // 6) Confirmar guarda lo marcado.
        await page.click('#voz-btn-confirmar');
        await page.waitForFunction(() => /Listo: guardé/.test(([...document.querySelectorAll('#voz-chat .voz-msg-asistente')].pop() || {}).textContent || ''), null, { timeout: 8000 });
        const fin = await ultimoMensaje();
        verificar('guardar: lo dice como quedó', fin.includes('Listo: guardé 1 audiencia en el calendario, 1 pendiente y la nota del acuerdo, en el expediente 123/2025.'), fin);
        const guardado = await datosDe(ids.civil1);
        igual('guardar: la audiencia en el calendario, a su hora y marcada como leída por la IA',
            guardado.eventos.map(e => [e.tipo, e.fechaInicio, e.origenIA, /^Juzgado Primero Civil de Primera Instancia/.test(e.juzgadoOrigen || '')]),
            [['audiencia', '2026-12-15T15:00:00.000Z', true, true]]);
        igual('guardar: el plazo en Pendientes, con su fecha', guardado.pendientes.map(p => [p.titulo, p.fechaLimite]),
            [['Vence el plazo para exhibir el pliego de posiciones', '2026-12-10T05:00:00.000Z']]);
        igual('guardar: la nota en el expediente', guardado.notas.map(n => n.titulo), ['Análisis IA - Exp. 123/2025 - acuerdo del 1/12/2026']);
        verificar('guardar: la nota dice de dónde salió', guardado.notas[0] && /Leído por el asistente \(2 fotos y un PDF\)/.test(guardado.notas[0].contenido), guardado.notas[0] && guardado.notas[0].contenido);
        igual('guardar: lo desmarcado no se guarda', (await datosDe(ids.familiar2)), { eventos: [], pendientes: [], notas: [] });
        igual('revisión: confirmada ya no cambia', await page.evaluate(() => {
            const r = document.querySelector('.voz-revision');
            return [r.classList.contains('voz-revision-cerrada'), [...r.querySelectorAll('input, select')].every(x => x.disabled)];
        }), [true, true]);

        // 7) «Deshaz lo último» lo quita todo de una vez.
        await simularIA('FALLA', { accion: 'deshacer', parametros: {}, faltan_datos: false, pregunta: null, resumen: 'Deshacer' });
        await page.fill('#voz-input', 'deshaz lo último');
        await page.click('#voz-enviar');
        await page.waitForFunction(() => /Deshecho/.test(([...document.querySelectorAll('#voz-chat .voz-msg-asistente')].pop() || {}).textContent || ''), null, { timeout: 8000 });
        igual('deshacer: quita la audiencia, el pendiente y la nota', await datosDe(ids.civil1), { eventos: [], pendientes: [], notas: [] });

        // 8) Pegar el texto de un acuerdo: va a la bandeja, no al campo.
        const ACUERDO_NUEVO = { ...ACUERDO, numero_expediente: '88/2026', juzgado_origen: 'Juzgado Segundo Civil de Primera Instancia del Distrito Judicial de Cancún',
            fecha_acuerdo: '2026-12-03', tipo_acuerdo: 'admisión', resumen: 'Se admite la demanda y se ordena emplazar.', fechas: [],
            acciones_requeridas: ['Emplazar a la parte demandada'], puntos_importantes: [], montos: [] };
        await simularIA({ acuerdos: [ACUERDO_NUEVO] });
        await page.evaluate((texto) => {
            const dt = new DataTransfer();
            dt.setData('text/plain', texto);
            document.getElementById('voz-input').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
        }, TEXTO_ACUERDO);
        await esperarFichas(1);
        igual('pegar: el acuerdo queda en la bandeja, no en el campo', [await page.inputValue('#voz-input'),
            await page.getAttribute('#voz-adjuntos .voz-adjunto-quitar', 'aria-label')], ['', 'Quitar texto del acuerdo']);
        await page.click('#voz-enviar');
        conf = await confirmacion();
        const leido = await page.evaluate(() => ({ adjuntos: window.__lecturas[0].adjuntos.length, texto: window.__lecturas[0].prompt.includes('Emplácese a la parte demandada') }));
        igual('pegar: el texto va en el prompt, sin archivos', leido, { adjuntos: 0, texto: true });
        igual('pegar: un número que no tiene, en su juzgado: se propone darlo de alta', await page.inputValue('.voz-revision:not(.voz-revision-cerrada) select'), 'nuevo');
        verificar('confirmación: dice que lo da de alta', conf.includes('en el expediente 88/2026, que se da de alta en JUZGADO SEGUNDO CIVIL CANCUN'), conf);
        await page.click('#voz-btn-confirmar');
        await page.waitForFunction(() => /Listo: guardé/.test(([...document.querySelectorAll('#voz-chat .voz-msg-asistente')].pop() || {}).textContent || ''), null, { timeout: 8000 });
        const alta = await page.evaluate(async () => {
            const e = (await obtenerExpedientes()).find(x => x.numero === '88/2026');
            return e ? { juzgado: e.juzgado, institucion: e.institucion, pendientes: (await obtenerPendientes()).filter(p => p.expedienteId === e.id).map(p => p.titulo),
                notas: (await obtenerNotas()).filter(n => n.expedienteId === e.id).length } : null;
        });
        igual('alta: el expediente nuevo, en su juzgado del catálogo, con lo leído', alta,
            { juzgado: 'JUZGADO SEGUNDO CIVIL CANCUN', institucion: 'TSJ', pendientes: ['Emplazar a la parte demandada'], notas: 1 });
        verificar('alta: se ve en la lista de expedientes', await page.evaluate(() => /88\/2026/.test(document.getElementById('lista-expedientes')?.textContent || '')));

        // 9) Si falla la lectura, lo mandado vuelve a la bandeja.
        await simularIA('FALLA');
        await elegir('#voz-galeria', { name: 'pagina.png', mimeType: 'image/png', buffer: chica });
        await esperarFichas(1);
        await page.click('#voz-enviar');
        await page.waitForFunction(() => /No pude leer el acuerdo/.test(([...document.querySelectorAll('#voz-chat .voz-msg-asistente')].pop() || {}).textContent || ''), null, { timeout: 8000 });
        verificar('falla: dice qué pasó y cómo reintentar', /No pude leer el acuerdo: Sin conexión\. Lo que mandaste sigue abajo: toca ➤ para intentarlo otra vez\./.test(await ultimoMensaje()), await ultimoMensaje());
        igual('falla: la foto sigue en la bandeja', await fichas(), 1);
        await page.click('#voz-adjuntos .voz-adjunto-quitar');
        await esperarFichas(0);

        // 10) «Analiza este acuerdo» sin mandar nada: lo pide, con los mismos botones.
        await simularIA({ acuerdos: [ACUERDO] }, { accion: 'analizar_acuerdo', faltan_datos: false, pregunta: null, resumen: 'Leer el acuerdo',
            parametros: { acuerdoEnElMensaje: false, expedienteId: null, expedienteRef: '123/2025 del familiar' } });
        await page.fill('#voz-input', 'analiza el acuerdo del 123/2025 del familiar');
        await page.click('#voz-enviar');
        await page.waitForFunction(() => /Mándame el acuerdo/.test(([...document.querySelectorAll('#voz-chat .voz-msg-asistente')].pop() || {}).textContent || ''), null, { timeout: 8000 });
        await elegir('#voz-chat .voz-msg-asistente:last-child .voz-chip:first-child', { name: 'foto.png', mimeType: 'image/png', buffer: chica });
        await esperarFichas(1);
        await page.click('#voz-enviar');
        conf = await confirmacion();
        verificar('pedido: recuerda de qué expediente dijo que era', conf.includes(`en el expediente 123/2025 (${FAMILIAR2})`), conf);
        // «No, es del primero civil» mientras espera: cambia el expediente sin leer otra vez.
        await page.fill('#voz-input', 'no, es del 123/2025 del primero civil');
        await page.click('#voz-enviar');
        await page.waitForFunction(() => /Va al expediente 123\/2025/.test(([...document.querySelectorAll('#voz-chat .voz-msg-asistente')].pop() || {}).textContent || ''), null, { timeout: 8000 });
        igual('corrección: cambia el expediente en la revisión', await page.inputValue('.voz-revision:not(.voz-revision-cerrada) select'), 'id:' + ids.civil1);
        igual('corrección: sin volver a leer el acuerdo', await page.evaluate(() => window.__lecturas.length), 1);
        await page.click('#voz-btn-cancelar');
        igual('cancelar: no guarda nada', await datosDe(ids.civil1), { eventos: [], pendientes: [], notas: [] });

        // 11) En el panel no queda ningún emoji a la vista (salvo la flecha de enviar).
        const sueltos = await page.evaluate(() => {
            const emoji = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
            const out = [];
            const w = document.createTreeWalker(document.getElementById('voz-panel'), NodeFilter.SHOW_TEXT);
            let n;
            while ((n = w.nextNode())) {
                const t = n.nodeValue.replace(/➤/g, '');
                if (emoji.test(t) && n.parentElement && n.parentElement.offsetParent !== null) out.push(t.trim().slice(0, 40));
            }
            return out;
        });
        igual('íconos: en el asistente, ningún emoji a la vista', sueltos, []);

        // 12) En un celular caben los botones sin desbordar.
        await page.setViewportSize({ width: 375, height: 760 });
        await page.waitForTimeout(300);
        const celular = await page.evaluate(() => {
            const pie = document.querySelector('#voz-panel .voz-footer');
            const input = document.getElementById('voz-input').getBoundingClientRect();
            const visibles = ['voz-mic', 'voz-foto', 'voz-galeria', 'voz-enviar'].map(id => {
                const r = document.getElementById(id).getBoundingClientRect();
                return r.width > 0 && r.right <= window.innerWidth + 0.5;
            });
            return { desborda: pie.scrollWidth > pie.clientWidth + 1, anchoCampo: input.width >= 100, visibles };
        });
        igual('celular: los cuatro botones y el campo caben', celular, { desborda: false, anchoCampo: true, visibles: [true, true, true, true] });
        igual('sin errores de JavaScript', errores, []);
    } finally {
        await contexto.close();
    }
}

/**
 * Dos asuntos del PJF con el mismo número ante el mismo órgano pero de distinto
 * tipo de asunto (un amparo directo y un recurso de revisión 577/2026 del mismo
 * tribunal) son asuntos distintos. El barrido de duplicados, que corre en cada
 * repintado de la lista, los tomaba por uno solo y borraba el recién agregado.
 */
async function probarAsuntosConMismoNumero(navegador) {
    console.log('\nAsuntos con el mismo número y órgano, de distinto tipo');
    const contexto = await navegador.newContext({ viewport: { width: 1280, height: 850 } });
    await contexto.addInitScript(() => { try { localStorage.setItem('tour_bienvenida_visto', '1'); } catch (e) {} });
    const page = await contexto.newPage();
    const errores = [];
    page.on('pageerror', e => errores.push(e.message));
    try {
        await page.goto(`http://localhost:${PUERTO}/index.html`, { waitUntil: 'load' });
        await page.waitForFunction(() => typeof crearExpedienteCore === 'function' && typeof db !== 'undefined' && !!db, { timeout: 15000 });
        await page.waitForTimeout(800);
        const r = await page.evaluate(async () => {
            const pausa = (ms) => new Promise(res => setTimeout(res, ms));
            const avisos = [];
            const original = mostrarToast;
            window.mostrarToast = (m, t) => { avisos.push(m); return original(m, t); };
            const TCA = 'Tribunal Colegiado en Materia Administrativa del Vigésimo Circuito';
            const base = { numero: '577/2026', institucion: 'PJF', juzgado: TCA, pjfOrgId: '321' };
            await crearExpedienteCore({ ...base, pjfTipoAsunto: '4', comentario: 'Amparo directo' });
            await cargarExpedientes();
            // El expediente nuevo: el recurso de revisión del mismo número y órgano.
            const idRecurso = await crearExpedienteCore({ ...base, pjfTipoAsunto: '9', comentario: 'Recurso de revisión' });
            await cargarExpedientes();
            await cargarExpedientes();
            await pausa(300);
            const out = {};
            const todos = await obtenerExpedientes();
            out.quedan = todos.filter(e => e.numero === '577/2026').map(e => e.comentario).sort();
            out.recursoSigue = todos.some(e => e.id === idRecurso);
            out.avisoDeBorrado = avisos.filter(m => /repetid/i.test(m));
            navegarA('pjf'); cambiarTabPJF('expedientes');
            await pausa(500);
            out.enLista = [...document.querySelectorAll('#lista-expedientes-pjf .expediente-titulo')].map(e => e.textContent.trim());

            // Lo que SÍ es una copia idéntica sigue quitándose, y se avisa.
            await crearExpedienteCore({ ...base, pjfTipoAsunto: '9', comentario: 'Recurso de revisión (copia)' });
            await cargarExpedientes();
            await pausa(300);
            out.trasCopia = (await obtenerExpedientes()).filter(e => e.numero === '577/2026').length;
            out.avisoCopia = avisos.filter(m => /repetid/i.test(m)).length;
            return out;
        });
        igual('asuntos con mismo número: los dos siguen en la base tras repintar la lista', r.quedan, ['Amparo directo', 'Recurso de revisión']);
        igual('asuntos con mismo número: el recién agregado no desaparece', r.recursoSigue, true);
        igual('asuntos con mismo número: y no se anuncia ningún borrado', r.avisoDeBorrado, []);
        igual('asuntos con mismo número: se ven los dos en Expedientes PJF', r.enLista, ['577/2026', '577/2026']);
        igual('asuntos con mismo número: una copia idéntica sí se sigue quitando', r.trasCopia, 2);

        // La lápida de un borrado lleva solo número, nombre y juzgado: al sincronizar
        // se llevaba también al otro asunto (o a la copia que se queda) si no se
        // había editado después.
        const s = await page.evaluate(async () => {
            const pausa = (ms) => new Promise(res => setTimeout(res, ms));
            const out = {};
            const base = { numero: '900/2026', institucion: 'PJF', juzgado: 'Tribunal Colegiado Prueba', pjfOrgId: '777' };
            const idAmparo = await crearExpedienteCore({ ...base, pjfTipoAsunto: '4', comentario: 'Amparo' });
            const idRecurso = await crearExpedienteCore({ ...base, pjfTipoAsunto: '9', comentario: 'Recurso' });
            await pausa(30);
            // Se borra a mano uno de los dos.
            await eliminarExpediente(idRecurso, true);
            const lapidas = await obtenerEliminados();
            const clavesEliminadas = new Map(lapidas.map(l => [l.clave, l.fecha]));
            // Lo que haría otro dispositivo, o este mismo al volver la lápida de la nube.
            const fusion = fusionarExpedientes(await obtenerExpedientes(), [], clavesEliminadas);
            out.fusionConserva = fusion.filter(e => e.numero === '900/2026').map(e => e.comentario);
            await aplicarEliminacionesRemotas(lapidas);
            out.trasAplicar = (await obtenerExpedientes()).filter(e => e.numero === '900/2026').map(e => e.comentario);

            // Una lápida que el error ya dejó: el expediente se ve aquí y lo borraría la nube.
            const idViejo = await crearExpedienteCore({ numero: '901/2026', institucion: 'PJF', juzgado: 'Tribunal Colegiado Prueba', pjfOrgId: '777', pjfTipoAsunto: '4' });
            await pausa(30);
            await registrarEliminacion('expediente', { numero: '901/2026', juzgado: 'Tribunal Colegiado Prueba' });
            out.rescatados = await rescatarExpedientesBajoLapida();
            out.segundoRescate = await rescatarExpedientesBajoLapida();
            await aplicarEliminacionesRemotas(await obtenerEliminados());
            out.rescatadoSigue = (await obtenerExpedientes()).some(e => e.id === idViejo);

            // Y un borrado legítimo —el único con esos datos— sigue llegando a una copia vieja sin editar.
            const idCopia = await crearExpedienteCore({ numero: '902/2026', institucion: 'PJF', juzgado: 'Tribunal Colegiado Prueba', pjfOrgId: '777' });
            await pausa(30);
            await registrarEliminacion('expediente', { numero: '902/2026', juzgado: 'Tribunal Colegiado Prueba' });
            await aplicarEliminacionesRemotas(await obtenerEliminados());
            out.borradoLegitimo = !(await obtenerExpedientes()).some(e => e.id === idCopia);
            return out;
        });
        igual('lápidas: al sincronizar, el asunto que no se borró no se va con la lápida del otro', s.fusionConserva, ['Amparo']);
        igual('lápidas: ni al aplicar los borrados de la nube', s.trasAplicar, ['Amparo']);
        igual('lápidas: un expediente que ya quedó bajo una lápida se rescata al abrir la app', [s.rescatados, s.segundoRescate, s.rescatadoSigue], [1, 0, true]);
        igual('lápidas: un borrado legítimo sigue llegando a una copia vieja sin editar', s.borradoLegitimo, true);
        verificar('asuntos con mismo número: y se avisa de ello', r.avisoCopia === 1, `avisos: ${r.avisoCopia}`);
        igual('asuntos con mismo número: sin errores de JavaScript', errores, []);
    } finally {
        await contexto.close();
    }
}

/**
 * Importar un CSV con dos filas del mismo tribunal y el mismo número pero de
 * distinto tipo de asunto federal (un amparo directo y un recurso de revisión
 * 577/2026): son dos asuntos. Se importaba uno solo y el otro se contaba como
 * «fila repetida». Y volver a importar el mismo archivo no debe duplicar nada.
 */
async function probarImportacionPorTipoDeAsunto(navegador) {
    console.log('\nImportación: mismo número y tribunal, distinto tipo de asunto');
    const contexto = await navegador.newContext({ viewport: { width: 1280, height: 850 } });
    await contexto.addInitScript(() => { try { localStorage.setItem('tour_bienvenida_visto', '1'); } catch (e) {} });
    const page = await contexto.newPage();
    const errores = [];
    page.on('pageerror', e => errores.push(e.message));
    try {
        await page.goto(`http://localhost:${PUERTO}/index.html`, { waitUntil: 'load' });
        await page.waitForFunction(() => typeof importarExpedientes === 'function' && typeof db !== 'undefined' && !!db, { timeout: 20000 });
        await page.waitForTimeout(800);
        const r = await page.evaluate(async () => {
            window.confirm = () => true;
            window.mostrarInformeImportacion = () => {};
            if (typeof asegurarCatalogosPJF === 'function') await asegurarCatalogosPJF();
            await cargarCatalogosPJF().catch(() => {});
            const org = String(pjfOrganismos[0].id), org2 = String(pjfOrganismos[1].id);
            const importar = async (filas) => {
                const csv = 'expediente,tipo,institucion,juzgado,organismo_id,tipo_asunto_id,comentario,pendiente\n' + filas.join('\n') + '\n';
                await importarExpedientes({ target: { files: [new File([csv], 'prueba.csv', { type: 'text/csv' })], value: '' } });
            };
            const de = async (numero) => (await obtenerExpedientes()).filter(e => e.numero === numero)
                .map(e => (e.pjfTipoAsunto || '-') + ':' + (e.comentario || '')).sort();
            const out = {};

            // 1) Dos tipos de asunto en el mismo tribunal y número.
            await importar([`577/2026,numero,PJF,,${org},10,Amparo directo,`, `577/2026,numero,PJF,,${org},9,Recurso de revisión,`]);
            out.dosTipos = await de('577/2026');
            // 2) El mismo archivo otra vez no duplica nada.
            await importar([`577/2026,numero,PJF,,${org},10,Amparo directo,`, `577/2026,numero,PJF,,${org},9,Recurso de revisión,`]);
            out.reimportado = await de('577/2026');

            // 3) Varias filas del mismo asunto sin tipo siguen siendo uno (y aportan pendientes).
            await importar([`600/2026,numero,PJF,,${org},,Primero,Revisar`, `600/2026,numero,PJF,,${org},,Segundo,Contestar`]);
            out.sinTipo = await de('600/2026');
            out.pendientes = (await obtenerPendientes()).filter(p => ['Revisar', 'Contestar'].includes(p.titulo)).length;

            // 4) Una fila sin tipo y otra del mismo asunto con tipo: es uno, con el tipo.
            await importar([`610/2026,numero,PJF,,${org},,Sin tipo,`, `610/2026,numero,PJF,,${org},10,Con tipo,`]);
            out.adopta = await de('610/2026');

            // 5) Ya registrado sin tipo (de antes) y el archivo trae el tipo: es el mismo.
            await crearExpedienteCore({ numero: '620/2026', institucion: 'PJF', juzgado: pjfOrganismos[0].nombre, pjfOrgId: org });
            await importar([`620/2026,numero,PJF,,${org},10,Del archivo,`]);
            out.yaSinTipo = await de('620/2026');

            // 6) Ya registrado con otro tipo: el del archivo es otro asunto.
            await crearExpedienteCore({ numero: '630/2026', institucion: 'PJF', juzgado: pjfOrganismos[0].nombre, pjfOrgId: org, pjfTipoAsunto: '10', comentario: 'Amparo guardado' });
            await importar([`630/2026,numero,PJF,,${org},9,Recurso del archivo,`]);
            out.otroTipo = await de('630/2026');

            // 7) El mismo número en otro tribunal es otro asunto (como siempre).
            await importar([`640/2026,numero,PJF,,${org},10,Aquí,`, `640/2026,numero,PJF,,${org2},10,Allá,`]);
            out.otroTribunal = await de('640/2026');
            return out;
        });
        igual('importar: dos tipos de asunto del mismo número y tribunal son dos asuntos', r.dosTipos, ['10:Amparo directo', '9:Recurso de revisión']);
        igual('importar: el mismo archivo otra vez no duplica nada', r.reimportado, ['10:Amparo directo', '9:Recurso de revisión']);
        igual('importar: varias filas del mismo asunto sin tipo siguen siendo uno', r.sinTipo.length, 1);
        igual('importar: y aportan sus pendientes', r.pendientes, 2);
        igual('importar: una fila sin tipo y otra del mismo asunto con tipo son uno, con el tipo', r.adopta.length === 1 && r.adopta[0].startsWith('10:'), true);
        igual('importar: lo ya registrado sin tipo se reconoce (no se duplica)', r.yaSinTipo, ['-:']);
        igual('importar: lo ya registrado con otro tipo no se confunde con el del archivo', r.otroTipo, ['10:Amparo guardado', '9:Recurso del archivo']);
        igual('importar: el mismo número en otro tribunal es otro asunto', r.otroTribunal.length, 2);
        igual('importar: sin errores de JavaScript', errores, []);
    } finally {
        await contexto.close();
    }
}

/**
 * Análisis de un acuerdo con IA: a qué expediente se vincula. El número solo no
 * lo dice —cada juzgado numera desde 1 cada año y, en el PJF, cada tipo de
 * asunto lleva su propia numeración—, pero se vinculaba al primer expediente con
 * ese número, de cualquier juzgado: las fechas y notas del acuerdo acababan en
 * el asunto de otro órgano.
 */
async function probarVinculoDeAnalisisIA(navegador) {
    console.log('\nAnálisis con IA: a qué expediente se vincula');
    const contexto = await navegador.newContext({ viewport: { width: 1280, height: 850 } });
    await contexto.addInitScript(() => { try { localStorage.setItem('tour_bienvenida_visto', '1'); } catch (e) {} });
    const page = await contexto.newPage();
    const errores = [];
    page.on('pageerror', e => errores.push(e.message));
    try {
        await page.goto(`http://localhost:${PUERTO}/index.html`, { waitUntil: 'load' });
        await page.waitForFunction(() => typeof guardarResultadosIA === 'function' && typeof db !== 'undefined' && !!db, { timeout: 20000 });
        await page.waitForTimeout(800);
        const r = await page.evaluate(async () => {
            const avisos = [];
            const original = mostrarToast;
            window.mostrarToast = (m, t) => { avisos.push(m); return original(m, t); };
            const out = {};
            const notasDe = async (numero) => (await obtenerNotas()).filter(n => n.numeroExpediente === numero || n.expedienteTexto === numero);
            const analizarTSJ = async (extra) => {
                avisos.length = 0;
                resultadosIAActuales = { numero_expediente: '123/2025', institucion: 'TSJ', fechas: [], puntos_importantes: [], acciones_requeridas: [],
                    montos: [{ concepto: 'Prueba', cantidad: '1' }], resumen: 'x', tipo_acuerdo: 'auto', ...extra };
                await guardarResultadosIA();
            };
            // El acuerdo trae el nombre del juzgado como lo escribió el tribunal; la app lo
            // reconoce y lo guarda con el del catálogo.
            const PRIMERO = 'JUZGADO PRIMERO CIVIL CANCUN', SEGUNDO = 'JUZGADO SEGUNDO DE LO FAMILIAR CANCUN';
            const SEGUNDO_EN_EL_ACUERDO = 'Juzgado Segundo Familiar de Cancún';
            const idA = await crearExpedienteCore({ numero: '123/2025', institucion: 'TSJ', juzgado: PRIMERO, comentario: 'Mío' });

            // 1) El mismo número en OTRO juzgado: es otro asunto.
            await analizarTSJ({ juzgado_origen: SEGUNDO_EN_EL_ACUERDO });
            const tras1 = (await obtenerExpedientes()).filter(e => e.numero === '123/2025');
            out.otroJuzgado = { expedientes: tras1.map(e => e.juzgado).sort(), notaEnElMio: (await obtenerNotas()).filter(n => n.expedienteId === idA).length };
            const idB = (tras1.find(e => e.juzgado === SEGUNDO) || {}).id;
            out.notaEnElNuevo = (await obtenerNotas()).filter(n => n.expedienteId === idB).length;

            // 2) El mismo juzgado: se vincula al que ya existe, sin crear otro.
            await analizarTSJ({ juzgado_origen: PRIMERO });
            out.mismoJuzgado = { cuantos: (await obtenerExpedientes()).filter(e => e.numero === '123/2025').length, notaEnElMio: (await obtenerNotas()).filter(n => n.expedienteId === idA).length };

            // 3) Sin órgano en el acuerdo y dos expedientes con ese número: no se adivina.
            await analizarTSJ({ juzgado_origen: null });
            out.ambiguo = {
                cuantos: (await obtenerExpedientes()).filter(e => e.numero === '123/2025').length,
                suelta: (await obtenerNotas()).filter(n => n.expedienteTexto === '123/2025' && (n.expedienteId == null)).length,
                aviso: avisos.some(m => /Tienes 2 expedientes con el número "123\/2025"/.test(m))
            };

            // 4) Sin órgano y un solo expediente con ese número: se vincula, como siempre.
            const idC = await crearExpedienteCore({ numero: '45/2025', institucion: 'TSJ', juzgado: PRIMERO });
            await analizarTSJ({ numero_expediente: '45/2025', juzgado_origen: null });
            out.unico = { cuantos: (await obtenerExpedientes()).filter(e => e.numero === '45/2025').length, vinculada: (await obtenerNotas()).filter(n => n.expedienteId === idC).length };

            // ---- PJF: tipo de asunto en un mismo tribunal ----
            await asegurarCatalogosPJF();
            const org = pjfOrganismos.find(o => /tribunal colegiado en materia administrativa del vig/i.test(o.nombre));
            const federal = async (tipo) => { const e = { numero: '577/2026', juzgado: org.nombre, institucion: 'PJF', categoria: 'PJF Federal' }; await _completarExpedientePJFNuevo(e, tipo); return crearExpedienteCore(e); };
            const idAmparo = await federal('Amparo Directo');
            const idRecurso = await federal('Recurso de revisión');
            const analizarPJF = async (extra) => {
                avisos.length = 0;
                resultadosIAPJFActuales = { numero_expediente: '577/2026', juzgado_origen: org.nombre, fechas: [], puntos_importantes: [], acciones_requeridas: [],
                    montos: [{ concepto: 'Prueba', cantidad: '1' }], resumen: 'x', tipo_acuerdo: 'auto', ...extra };
                await guardarResultadosIAPJF();
            };
            const cuantosPJF = async () => (await obtenerExpedientes()).filter(e => e.numero === '577/2026').length;

            await analizarPJF({ tipo_asunto: 'Recurso de revisión' });
            out.recurso = { cuantos: await cuantosPJF(), alRecurso: (await obtenerNotas()).filter(n => n.expedienteId === idRecurso).length, alAmparo: (await obtenerNotas()).filter(n => n.expedienteId === idAmparo).length };
            await analizarPJF({ tipo_asunto: 'Queja' });
            out.queja = { cuantos: await cuantosPJF(), alAmparoOAlRecurso: (await obtenerNotas()).filter(n => n.expedienteId === idAmparo || n.expedienteId === idRecurso).length };
            // Sin tipo, el catálogo supone «amparo directo»: eso no es un dato, y hay dos asuntos de ese número.
            const antes = await cuantosPJF();
            await analizarPJF({ tipo_asunto: null });
            out.sinTipo = { creo: (await cuantosPJF()) - antes, aviso: avisos.some(m => /expedientes PJF con el número "577\/2026"/.test(m)) };
            // El mismo número en otro tribunal federal.
            const otro = pjfOrganismos.find(o => /tribunal colegiado/i.test(o.nombre) && o.id !== org.id);
            await analizarPJF({ tipo_asunto: 'Amparo Directo', juzgado_origen: otro.nombre });
            out.otroTribunal = (await obtenerExpedientes()).filter(e => e.numero === '577/2026' && String(e.pjfOrgId) === String(otro.id)).length;
            return out;
        });
        igual('IA TSJ: el mismo número de otro juzgado crea otro expediente, con el nombre del catálogo', r.otroJuzgado.expedientes, ['JUZGADO PRIMERO CIVIL CANCUN', 'JUZGADO SEGUNDO DE LO FAMILIAR CANCUN']);
        igual('IA TSJ: y la nota no queda en el expediente del otro juzgado', [r.otroJuzgado.notaEnElMio, r.notaEnElNuevo], [0, 1]);
        igual('IA TSJ: el mismo juzgado se vincula al que ya existe, sin crear otro', r.mismoJuzgado, { cuantos: 2, notaEnElMio: 1 });
        igual('IA TSJ: sin órgano y dos expedientes con ese número no se adivina: nota suelta y aviso', r.ambiguo, { cuantos: 2, suelta: 1, aviso: true });
        igual('IA TSJ: sin órgano y un solo expediente con ese número, se vincula', r.unico, { cuantos: 1, vinculada: 1 });
        igual('IA PJF: el recurso de revisión se vincula al recurso, no al amparo del mismo número y tribunal', r.recurso, { cuantos: 2, alRecurso: 1, alAmparo: 0 });
        igual('IA PJF: una queja del mismo número y tribunal es otro asunto', r.queja, { cuantos: 3, alAmparoOAlRecurso: 1 });
        igual('IA PJF: sin tipo en el acuerdo y varios asuntos del mismo número no se adivina', r.sinTipo, { creo: 0, aviso: true });
        igual('IA PJF: el mismo número en otro tribunal es otro asunto', r.otroTribunal, 1);
        igual('IA: sin errores de JavaScript', errores, []);
    } finally {
        await contexto.close();
    }
}

/**
 * Asistente: el micrófono solo se enciende al tocarlo (antes se encendía solo al
 * abrir el panel y después de cada pregunta), salvo con «manos libres»; y
 * «dame un resumen de mis pendientes» da un resumen por urgencia.
 */
async function probarAsistenteMicrofonoYPendientes(navegador) {
    console.log('\nAsistente: micrófono al tocarlo y resumen de pendientes');
    const contexto = await navegador.newContext({ viewport: { width: 1280, height: 850 } });
    await contexto.addInitScript(() => {
        try {
            localStorage.setItem('tour_bienvenida_visto', '1');
            localStorage.setItem('voz_tts_activado', '0');
            // Quien tenía activada la escucha automática de antes no debe heredarla.
            localStorage.setItem('voz_auto_escucha', '1');
        } catch (e) {}
        // Un reconocimiento de voz de mentira que cuenta cuántas veces se enciende.
        window.__micEncendidos = 0;
        window.SpeechRecognition = class {
            start() { window.__micEncendidos++; setTimeout(() => this.onstart && this.onstart(), 0); }
            stop() { setTimeout(() => this.onend && this.onend(), 0); }
        };
    });
    const page = await contexto.newPage();
    const errores = [];
    page.on('pageerror', e => errores.push(e.message));
    try {
        await page.goto(`http://localhost:${PUERTO}/index.html`, { waitUntil: 'load' });
        await page.waitForFunction(() => typeof crearPendienteCore === 'function' && typeof db !== 'undefined' && !!db, { timeout: 15000 });
        await page.waitForTimeout(800);
        await page.evaluate(async () => {
            await guardarConfig('ia_api_key', 'CLAVE-DE-PRUEBA');
            window.__respuesta = { accion: 'crear_evento', parametros: { titulo: 'Audiencia' }, faltan_datos: true, pregunta: '¿Para qué día?', resumen: '' };
            window.llamarIA = async () => JSON.stringify(window.__respuesta);
        });
        const mic = () => page.evaluate(() => window.__micEncendidos);
        const pausa = (ms) => page.waitForTimeout(ms);

        await page.click('#voz-fab');
        await page.waitForSelector('#voz-input', { state: 'visible' });
        await pausa(400);
        igual('micrófono: no se enciende solo al abrir el asistente (aunque estuviera activada la opción vieja)', await mic(), 0);

        await page.fill('#voz-input', 'agenda una audiencia');
        await page.click('#voz-enviar');
        await pausa(900);
        igual('micrófono: tampoco después de que el asistente pregunta algo', await mic(), 0);
        verificar('micrófono: y se dice cómo contestar', /Toca el micrófono para contestar/.test(await page.textContent('#voz-status')), await page.textContent('#voz-status'));

        await page.click('#voz-mic');
        await pausa(200);
        igual('micrófono: se enciende al tocarlo', await mic(), 1);
        await page.click('#voz-mic');
        await pausa(300);

        // Con «manos libres» sí escucha solo al abrir.
        verificar('micrófono: la opción de Configuración viene apagada', await page.evaluate(() => !document.getElementById('voz-cfg-auto').checked));
        await page.evaluate(() => { const c = document.getElementById('voz-cfg-auto'); c.checked = true; c.dispatchEvent(new Event('change')); });
        await page.click('#voz-cerrar');
        await pausa(200);
        await page.click('#voz-fab');
        await pausa(400);
        igual('micrófono: con «manos libres» escucha al abrir', await mic(), 2);
        await page.evaluate(() => { const c = document.getElementById('voz-cfg-auto'); c.checked = false; c.dispatchEvent(new Event('change')); });
        await page.click('#voz-mic');
        await pausa(300);

        // El resumen de pendientes.
        await page.evaluate(async () => {
            const id = await crearExpedienteCore({ numero: '123/2025', institucion: 'TSJ', juzgado: 'JUZGADO PRIMERO CIVIL CANCUN' });
            const d = (n) => { const x = new Date(); x.setDate(x.getDate() + n); x.setHours(12, 0, 0, 0); return x.toISOString(); };
            await crearPendienteCore({ expedienteId: id, titulo: 'Contestar la demanda', prioridad: 'alta', fechaLimite: d(-2) });
            await crearPendienteCore({ expedienteId: id, titulo: 'Revisar acuerdo', fechaLimite: d(3) });
            await crearPendienteCore({ titulo: 'Pedir copias', prioridad: '' });
            window.__respuesta = { accion: 'consultar_pendientes', parametros: {}, faltan_datos: false, pregunta: null, resumen: 'Resumen' };
        });
        await page.fill('#voz-input', 'dame un resumen de mis pendientes');
        await page.click('#voz-enviar');
        await pausa(900);
        const chat = await page.textContent('#voz-chat');
        verificar('resumen: dice cuántos hay por hacer', /3 pendientes por hacer/.test(chat), chat.slice(-400));
        verificar('resumen: con sus cifras', /1 vencidos · 1 esta semana · 1 sin fecha · 1 de prioridad alta/.test(chat), chat.slice(-400));
        verificar('resumen: por secciones, con el expediente', /Vencidos \(1\)/.test(chat) && /Contestar la demanda — 123\/2025/.test(chat) && /Sin fecha \(1\)/.test(chat), chat.slice(-400));
        igual('resumen: sin errores en la respuesta', /No pude|⚠️/.test(chat.slice(-300)), false);
        await page.click('#voz-chat button:has-text("Abrir Pendientes")');
        await pausa(300);
        igual('resumen: el botón lleva a Pendientes y cierra el asistente',
            await page.evaluate(() => [document.getElementById('page-pendientes').classList.contains('active'), document.getElementById('voz-panel').classList.contains('activo')]), [true, false]);
        igual('asistente: sin errores de JavaScript', errores, []);
    } finally {
        await contexto.close();
    }
}

async function probarAccesibilidadCelular(navegador) {
    const contexto = await navegador.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    await contexto.addInitScript(() => {
        try { localStorage.setItem('tour_bienvenida_visto', '1'); localStorage.setItem('tema_oscuro', 'true'); } catch (e) {}
    });
    const page = await contexto.newPage();
    try {
        await page.goto(`http://localhost:${PUERTO}/index.html`, { waitUntil: 'load' });
        await page.waitForTimeout(800);
        await page.evaluate(() => { document.getElementById('tour-oferta')?.remove(); });

        const luminancia = (rgb) => {
            const c = rgb.match(/\d+(\.\d+)?/g).slice(0, 3).map(n => { n /= 255; return n <= 0.03928 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4; });
            return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
        };
        const revisar = async (pagina) => {
            await page.evaluate((n) => { navegarA(n); }, pagina);
            await page.waitForTimeout(400);
            return page.evaluate(() => {
                const pg = document.querySelector('.page.active');
                const visible = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden'; };
                const chicos = [...pg.querySelectorAll('.btn, .pjf-tab, .impi-tab, .view-btn, select, input:not([type=checkbox]):not([type=radio]):not([type=range]):not([type=hidden])')]
                    .filter(visible).map(e => ({ n: e.className + ' ' + (e.id || ''), h: Math.round(e.getBoundingClientRect().height), w: Math.round(e.getBoundingClientRect().width) }))
                    .filter(x => x.h < 44 || x.w < 44);
                const btn = pg.querySelector('.btn-primary');
                const cs = btn && getComputedStyle(btn);
                return { chicos, fondo: cs && cs.backgroundColor, texto: cs && cs.color, desborde: document.documentElement.scrollWidth - document.documentElement.clientWidth };
            });
        };

        for (const pagina of ['expedientes', 'calendario', 'pendientes', 'notas', 'busqueda', 'pjf', 'impi', 'laboral', 'config']) {
            const r = await revisar(pagina);
            verificar(`celular ${pagina}: todo lo que se toca mide 44 px`, r.chicos.length === 0, JSON.stringify(r.chicos.slice(0, 4)));
            igual(`celular ${pagina}: sin desborde horizontal`, r.desborde, 0);
            if (r.fondo) {
                const [a, b] = [luminancia(r.fondo), luminancia(r.texto)].sort((x, y) => y - x);
                verificar(`celular ${pagina}: botón primario con contraste AA en tema oscuro`, (a + 0.05) / (b + 0.05) >= 4.5, `${r.texto} sobre ${r.fondo}`);
            }
        }

        const a11y = await page.evaluate(() => ({
            sinNombre: [...document.querySelectorAll('label.switch > input[type=checkbox]')].filter(i => !i.getAttribute('aria-label')).map(i => i.id),
            tablistFalso: [...document.querySelectorAll('[role=tablist]')].filter(t => [...t.children].some(h => h.getAttribute('role') !== 'tab')).length
        }));
        igual('celular: todos los interruptores tienen nombre accesible', a11y.sinNombre, []);
        igual('celular: ningún tablist con hijos que no son pestañas', a11y.tablistFalso, 0);
    } catch (e) {
        verificar('celular: la prueba corrió sin excepciones', false, e.message);
    } finally {
        await contexto.close();
    }
}

async function probarEstadisticas(navegador) {
    const contexto = await navegador.newContext({ acceptDownloads: true, viewport: { width: 1280, height: 900 },
        locale: 'es-MX', timezoneId: 'America/Cancun' });
    const page = await contexto.newPage();
    const errores = [];
    page.on('pageerror', e => errores.push(e.message));
    const pausa = (ms) => page.waitForTimeout(ms);
    const kpi = (etiqueta) => page.evaluate((t) => {
        const k = [...document.querySelectorAll('#est-raiz .est-kpi')].find(x => x.querySelector('.est-kpi-etiqueta').textContent === t);
        return k ? k.querySelector('.est-kpi-valor').textContent : null;
    }, etiqueta);

    try {
        await page.goto(`http://localhost:${PUERTO}/`, { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => window.ESTADISTICAS && typeof db !== 'undefined' && !!db, { timeout: 15000 });
        await pausa(1000);

        // ---- El formulario guarda lo nuevo ----
        await page.evaluate(() => { navegarA('expedientes'); mostrarFormularioExpediente(); });
        await pausa(400);
        await page.fill('#expediente-valor', '501/2025');
        await page.selectOption('#expediente-juzgado', 'JUZGADO PRIMERO FAMILIAR ORAL CANCUN');
        await page.fill('#expediente-cliente', 'Grupo Hotelero Caribe');
        await page.fill('#expediente-abogado', 'Frida');
        await page.fill('#expediente-tipo', 'Divorcio');
        await page.fill('#expediente-inicio', '2025-01-15');
        await page.click('#expediente-form button[type="submit"]');
        await pausa(700);
        const guardado = await page.evaluate(async () => {
            const e = (await obtenerExpedientes()).find(x => x.numero === '501/2025');
            return e && { id: e.id, cliente: e.cliente, abogado: e.abogado, tipo: e.tipo, inicio: e.fechaInicioAsunto };
        });
        igual('estadísticas: el expediente guarda cliente, responsable, tipo e inicio',
            guardado && [guardado.cliente, guardado.abogado, guardado.tipo, guardado.inicio], ['Grupo Hotelero Caribe', 'Frida', 'Divorcio', '2025-01-15']);
        verificar('estadísticas: la tarjeta muestra cliente y responsable',
            /Grupo Hotelero Caribe[\s\S]*Frida/.test(await page.textContent('#lista-expedientes')));
        await page.evaluate((id) => editarExpediente(id), guardado.id);
        await pausa(500);
        igual('estadísticas: al editar, el formulario trae lo guardado',
            [await page.inputValue('#expediente-cliente'), await page.inputValue('#expediente-inicio')], ['Grupo Hotelero Caribe', '2025-01-15']);
        verificar('estadísticas: el formulario sugiere los clientes ya capturados',
            await page.$$eval('#lista-clientes-expediente option', os => os.some(o => o.value === 'Grupo Hotelero Caribe')));
        await page.evaluate(() => cerrarFormularioExpediente());

        // Un despacho de prueba, con fechas fijas respecto a hoy.
        await page.evaluate(async () => {
            const dia = 864e5, ahora = Date.now();
            const hace = (d) => new Date(ahora - d * dia).toISOString();
            await enLoteCore(async () => {
                const a = await crearExpedienteCore({ numero: '502/2025', institucion: 'TSJ', juzgado: 'JUZGADO PRIMERO CIVIL CANCUN', cliente: 'María López', abogado: 'Jorge', tipo: 'Juicio ordinario civil' });
                const b = await crearExpedienteCore({ numero: '503/2025', institucion: 'TSJ', juzgado: 'JUZGADO PRIMERO MERCANTIL CANCUN', cliente: 'maria lopez', abogado: 'Jorge' });
                await crearExpedienteCore({ numero: '50/2026', institucion: 'PJF', juzgado: 'Juzgado Segundo de Distrito en el Estado de Quintana Roo', pjfTipoAsunto: 'Amparo Indirecto' });
                await crearPendienteCore({ titulo: 'Contestar vista', expedienteId: a, fechaLimite: hace(3) });
                await crearPendienteCore({ titulo: 'Ofrecer pruebas', expedienteId: b, fechaLimite: hace(-3) });
                await crearEventoCore({ titulo: 'Audiencia', tipo: 'audiencia', expedienteId: a, fechaInicio: hace(-6) });
            });
        });
        // Se archiva con resultado desde el diálogo.
        await page.evaluate((id) => mostrarDialogoArchivar(id), guardado.id);
        await pausa(300);
        await page.selectOption('#resultado-archivo', 'favorable');
        await page.click('#modal-body .btn-warning');
        await pausa(700);
        igual('estadísticas: archivar guarda el resultado', await page.evaluate(async (id) => (await obtenerExpediente(id)).resultado, guardado.id), 'favorable');

        // ---- La página ----
        await page.click('.header-nav .nav-btn[data-page="estadisticas"]');
        await pausa(900);
        igual('estadísticas: el menú abre la página', await page.isVisible('#page-estadisticas'), true);
        igual('estadísticas: activos', await kpi('Expedientes activos'), '3');
        igual('estadísticas: cerrados en el periodo', await kpi('Cerrados en el periodo'), '1');
        igual('estadísticas: pendientes abiertos', await kpi('Pendientes abiertos'), '2');
        igual('estadísticas: audiencias próximas', await kpi('Audiencias próximas'), '1');
        igual('estadísticas: resultados favorables', await kpi('Resultados favorables'), '100%');
        verificar('estadísticas: la duración sale del inicio capturado (enero de 2025), no del alta de hoy',
            /meses|años/.test(await kpi('Duración típica')), await kpi('Duración típica'));
        verificar('estadísticas: "María López" y "maria lopez" son un cliente',
            /María López[\s\S]{0,40}2/.test(await page.textContent('[data-tarjeta="clientes"]')) &&
            !/maria lopez/.test(await page.textContent('[data-tarjeta="clientes"]')));
        // Los últimos 12 meses empiezan el día siguiente de hace un año: tocan
        // 13 meses del calendario, salvo el último día de un mes, en que son
        // justo 12 (del 1 del mes siguiente). Se cuenta con el reloj de la página.
        const mesesTendencia = await page.evaluate(() => {
            const d = new Date();
            return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getDate() === 1 ? 12 : 13;
        });
        igual('estadísticas: la tendencia tiene una columna por mes', await page.locator('[data-tarjeta="tendencia"] .est-grupo').count(), mesesTendencia);

        // Descripción emergente al pasar el ratón.
        await page.locator('[data-tarjeta="tendencia"] .est-grupo').last().hover();
        await pausa(200);
        const emergente = await page.evaluate(() => { const t = document.getElementById('est-tip'); return t && !t.hidden ? t.textContent : ''; });
        verificar('estadísticas: al pasar sobre un mes se ven sus cifras', /Nuevos/.test(emergente) && /Cerrados/.test(emergente), emergente);

        // Filtros.
        await page.selectOption('[data-filtro="cliente"]', 'María López');
        await pausa(700);
        igual('estadísticas: filtrar por cliente', await kpi('Expedientes activos'), '2');
        igual('estadísticas: y sus pendientes', await kpi('Pendientes abiertos'), '2');
        await page.click('[data-acc="limpiar"]');
        await pausa(700);
        igual('estadísticas: quitar filtros', await kpi('Expedientes activos'), '3');
        await page.selectOption('[data-filtro="periodo"]', 'rango');
        await pausa(600);
        igual('estadísticas: "otro rango" pide las fechas', await page.locator('[data-filtro="desde"]').count(), 1);
        await page.selectOption('[data-filtro="periodo"]', '12m');
        await pausa(600);

        // Toda gráfica se puede ver como tabla, y las tablas se ordenan.
        await page.click('[data-tarjeta="materia"] [data-acc="alternar"]');
        await pausa(500);
        verificar('estadísticas: la gráfica se puede ver como tabla',
            await page.locator('[data-tarjeta="materia"] table').count() === 1);
        await page.click('[data-tarjeta="materia"] th button:has-text("Total")');
        await pausa(500);
        igual('estadísticas: ordenar por una columna', await page.getAttribute('[data-tarjeta="materia"] th[aria-sort]', 'aria-sort'), 'descending');

        // Exportar.
        const espera = page.waitForEvent('download', { timeout: 8000 });
        await page.click('[data-acc="csv-todo"]');
        const descarga = await espera.catch(() => null);
        verificar('estadísticas: exporta todo a CSV', !!descarga && /^estadisticas-\d{4}-\d{2}-\d{2}\.csv$/.test(descarga.suggestedFilename()), descarga && descarga.suggestedFilename());
        if (descarga) {
            const csv = fs.readFileSync(await descarga.path(), 'utf8');
            verificar('estadísticas: el CSV trae las tablas con sus datos',
                csv.includes('Expedientes y pendientes por cliente') && csv.includes('María López') && csv.includes('Carga por responsable'), csv.slice(0, 200));
        }

        // Un cambio en los datos se ve sin salir de la página.
        await page.evaluate(async () => { await crearExpedienteCore({ numero: '504/2025', institucion: 'TSJ', juzgado: 'JUZGADO PRIMERO CIVIL CANCUN' }); });
        await pausa(900);
        igual('estadísticas: se actualiza sola al cambiar los datos', await kpi('Expedientes activos'), '4');

        // Un expediente quieto se manda al archivo desde "sin movimiento".
        const quieto = await page.evaluate(async () => {
            const hace = new Date(Date.now() - 120 * 864e5).toISOString();
            // Directo en la base: el alta normal lo fecha hoy y deja historial de hoy.
            return new Promise((res, rej) => {
                const r = db.transaction(['expedientes'], 'readwrite').objectStore('expedientes').add({ numero: '77/2024', institucion: 'TSJ',
                    juzgado: 'JUZGADO PRIMERO CIVIL CANCUN', activo: true, fechaCreacion: hace, fechaActualizacion: hace });
                r.onsuccess = () => res(r.result);
                r.onerror = () => rej(r.error);
            });
        });
        await page.evaluate(() => refrescarEstadisticasSiVisible());
        await pausa(900);
        const boton = page.locator('[data-tarjeta="sinmov"] button[data-acc="archivar"][data-id="' + quieto + '"]');
        igual('estadísticas: "sin movimiento" trae el botón de archivar', await boton.count(), 1);
        await boton.click();
        await pausa(300);
        verificar('estadísticas: abre el diálogo de archivar', /Archivar Expediente/.test(await page.textContent('#modal-titulo')));
        await page.selectOption('#motivo-archivo', 'abandonado');
        await page.click('#modal-body .btn-warning');
        await pausa(1000);
        igual('estadísticas: queda archivado con su motivo',
            await page.evaluate(async (id) => { const e = await obtenerExpediente(id); return [!!e.archivado, e.motivoArchivo]; }, quieto), [true, 'abandonado']);
        igual('estadísticas: y sale de "sin movimiento" sin recargar',
            await page.locator('[data-tarjeta="sinmov"] button[data-acc="archivar"][data-id="' + quieto + '"]').count(), 0);
        const csvQuietos = await page.evaluate(() => {
            let texto = '';
            const original = window.descargarArchivo;
            window.descargarArchivo = (n, c) => { texto = c; };
            document.querySelector('[data-tarjeta="sinmov"] [data-acc="csv"]').click();
            window.descargarArchivo = original;
            return texto;
        });
        verificar('estadísticas: el CSV no lleva la columna del botón', /Último movimiento\r?\n|Último movimiento$/m.test(csvQuietos) && !/Último movimiento,\r?\n/.test(csvQuietos), csvQuietos.slice(0, 300));

        // El asistente sabe llevar aquí.
        await page.evaluate(() => navegarA('inicio'));
        await page.evaluate(() => VOZ.ejecutar('navegar', { pagina: 'estadisticas' }));
        await pausa(600);
        igual('estadísticas: el asistente lleva a la página', await page.isVisible('#page-estadisticas'), true);

        // En el teléfono.
        await page.setViewportSize({ width: 390, height: 844 });
        await pausa(500);
        igual('estadísticas: en el teléfono nada se sale a lo ancho',
            await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 0);

        igual('estadísticas: sin errores de JavaScript', errores, []);
    } finally {
        await contexto.close();
    }
}

/**
 * Estudio de viabilidad de marca, en un navegador de verdad. El IMPI no se
 * consulta: proxyFetch se sustituye por un simulador que responde con la
 * forma documentada de cada API (docs/data/) y que puede fallar a propósito.
 * Se prueba lo que hace la app con esas respuestas: el formulario, las
 * consultas que lanza, el reporte y sus acciones.
 */
async function probarViabilidadMarca(navegador) {
    const contexto = await navegador.newContext({ acceptDownloads: true, viewport: { width: 1280, height: 900 }, locale: 'es-MX' });
    // Las cuotas se piden al proxy real: aquí se simula uno sin límites activados.
    let pedidasCuota = 0;
    await contexto.route('**/cuota', r => { pedidasCuota++; return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ servidor: false, permitido: true }) }); });
    const page = await contexto.newPage();
    const errores = [];
    page.on('pageerror', e => errores.push(e.message));
    const pausa = (ms) => page.waitForTimeout(ms);

    const simulador = (modo) => {
        const fallaSIGA = modo === true;
        window.__marcanetVacia = modo === 'marcanet-vacia';
        // En el primer estudio, MARCia falla una vez su búsqueda principal (como hace a veces).
        window.__marciaFallaUna = modo === false;
        window.__marciaFallaClase = modo === 'marcia-clase' ? '43' : null;
        // Con Marcanet vacía, tampoco se dejan leer las fichas de MARCia.
        window.__marciaVistaFalla = modo === 'marcanet-vacia';
        window.__llamadas = [];
        window.__fonetica = 0;
        const marca = (id, title, status, owners, classes) => ({ id, applicationNumber: id.slice(-6), registrationNumber: status === 'REGISTRADO' ? '9' + id.slice(-5) : '',
            title, status, appType: 'REGISTRO DE MARCA', owners, dates: { application: '10/02/2019', expiry: '10/02/2029' }, goodsAndServices: '', classes: classes || [], images: '' });
        window.proxyFetch = async (ruta, opciones) => {
            const body = opciones && opciones.body ? JSON.parse(opciones.body) : null;
            window.__llamadas.push({ ruta, body, cliente: ((opciones && opciones.headers) || {})['X-IMPI-Client'] || null });
            if (ruta === '/marcia/csrf') return {};
            if (ruta === '/marcia/search') return { id: (body.query.titleOption || 'identica') + ':' + body.query.title.toUpperCase(), count: 5 };
            if (ruta === '/marcia/results') {
                const [opcion, titulo] = body.searchId.split(':');
                const clase = body.niceClassFilter[0];
                if (window.__marciaFallaUna && opcion === 'similar' && clase === '30') { window.__marciaFallaUna = false; throw new Error('Unexpected end of JSON input'); }
                if (window.__marciaFallaClase && clase === window.__marciaFallaClase) throw new Error('Unexpected end of JSON input');
                let r = [];
                if (opcion === 'similar' && titulo === 'LUNA AZUL' && clase === '30') {
                    r = [marca('RM201900111111', 'LUNA AZUL', 'REGISTRADO', ['CAFES DEL SURESTE SA DE CV']),
                         marca('RM201500333333', 'LUNA ROJA', 'REGISTRADO', ['ALIMENTOS ROJOS SA']),
                         marca('RM201700888888', 'LUNA ASUL', 'REGISTRADO', ['TOSTADORES DEL GOLFO  '])];
                }
                if (opcion === 'similar' && titulo === 'LUNA AZUL' && clase === '43') {
                    // Otro expediente de LUNA AZUL del mismo titular: una sola marca.
                    r = [marca('RM201800444444', 'LA LUNA AZUL CAFETERIA', 'REGISTRADO', ['JUAN LOPEZ']),
                         marca('RM201000555555', 'SOL Y MAR', 'REGISTRADO', ['MARISCOS SA']),
                         marca('RM201900222222', 'LUNA AZUL', 'REGISTRADO', ['CAFES DEL SURESTE SA DE CV'])];
                }
                if (opcion === 'identica' && !clase) r = [marca('RM202000777777', 'LUNA AZUL', 'REGISTRADO', ['MODAS LUNA AZUL SA'], [25]),
                    marca('RM202100999999', 'LUNARES', 'REGISTRADO', ['BOUTIQUE LUNARES'], [25])];
                return { resultPage: r, totalResults: r.length, aggregates: { NICE_CLASSES: [{ key: '30', docCount: 2 }, { key: '43', docCount: 1 }] } };
            }
            // La ficha de MARCia de cada expediente: su clase y lo que ampara.
            if (ruta.startsWith('/marcia/view/')) {
                if (window.__marciaVistaFalla) throw new Error('HTTP 500');
                const id = ruta.slice('/marcia/view/'.length);
                const fichas = { RM201900111111: [30, 'CAFÉ EN GRANO; CAFÉ MOLIDO.'], RM201900222222: [43, 'SERVICIOS DE CAFETERÍA.'], RM201700888888: [30, 'CAFÉ TOSTADO.'],
                    RM201500333333: [30, 'CAFÉ.'], RM201800444444: [43, 'CAFETERÍA.'], RM202000777777: [25, 'ROPA.'], RM202100999999: [25, 'ROPA.'], RM202000123456: [3, 'COSMÉTICOS.'] };
                if (!fichas[id]) throw new Error('HTTP 404');
                return { details: { generalInformation: { applicationNumber: id.slice(-6) }, productsAndServices: [{ classes: fichas[id][0], goodsAndServices: fichas[id][1] }] },
                    result: { id, applicationNumber: id.slice(-6), status: 'REGISTRADO' } };
            }
            if (ruta === '/marcanet/fonetica') {
                // La primera llega vacía, como hace Marcanet con la sesión recién abierta.
                window.__fonetica = (window.__fonetica || 0) + 1;
                // LUNAZUL solo está en Marcanet, sin fecha: su año sale de su ficha.
                return { results: window.__fonetica === 1 || window.__marcanetVacia ? [] : [{ 'Denominación': 'LUNA AZUL', 'Expediente': '111111', 'Clase': '30', 'Titular': 'CAFES DEL SURESTE', 'Situación': 'REGISTRADA' },
                    { 'Denominación': 'LUNAZUL', 'Expediente': '123456', 'Clase': '3', 'Titular': 'COSMETICOS  LUNAZUL SA' }] };
            }
            // La ficha de cada expediente: LUNA ROJA resulta abandonada.
            if (ruta === '/marcanet/full-detail') {
                if (body.expediente === '333333') return { detail: { 'Fecha de presentación': '01/03/2015', 'Denominación': 'LUNA ROJA', '1': 'Publicado en la Gaceta, Solicitudes Abandonadas' } };
                if (body.expediente === '111111') return { detail: { 'Fecha de presentación': '10/02/2019', 'Número de registro': '911111', 'Fecha de vigencia': '10/02/2029', 'Denominación': 'LUNA AZUL' } };
                if (body.expediente === '123456') return { detail: { 'Fecha de presentación': '05/05/2020 10:00:00 AM', 'Denominación': 'LUNAZUL' } };
                return { detail: {} };
            }
            if (ruta === '/siga/search') {
                if (fallaSIGA) throw new Error('HTTP 502');
                // El historial de un antecedente, buscado por su nombre.
                if (body.Busqueda === 'LUNA ASUL') return { successed: true, data: [{ fichaId: 31, gaceta: 'Conservación de los Derechos', seccion: 'Marcas Renovadas en el Mes',
                    fechaPuestaCirculacion: '15/03/2024', datos: [{ descripcion: 'Expediente', datoTxt: '888888' }, { descripcion: 'Denominación', datoTxt: 'LUNA ASUL' }] }] };
                return { successed: true, data: [{ fichaId: 7, gaceta: 'Solicitudes', seccion: 'Solicitudes publicadas', ejemplar: 'Octubre de 2026',
                    datos: [{ descripcion: 'Denominación', datoTxt: 'LUNA AZUL CAFÉ' }, { descripcion: 'Clase', datoTxt: '43' }] }] };
            }
            throw new Error('Ruta no simulada: ' + ruta);
        };
    };

    try {
        await page.goto(`http://localhost:${PUERTO}/`, { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => window.VIABILIDAD && typeof db !== 'undefined' && !!db, { timeout: 15000 });
        await pausa(800);
        await page.evaluate(() => navegarA('impi'));
        await page.evaluate(simulador, false);
        await pausa(200);

        igual('viabilidad: es la pestaña que abre IMPI', await page.isVisible('#vb-form'), true);
        verificar('viabilidad: el aviso de que los resultados no son concluyentes, a la vista antes de buscar',
            /dependen por completo de búsquedas en sistemas externos/.test(await page.textContent('#vb-form')) && /nunca son concluyentes/.test(await page.textContent('#vb-form')) &&
            /consulta siempre a un especialista/.test(await page.textContent('#vb-form')));
        igual('viabilidad: las otras herramientas siguen ahí (y la cartera)', await page.locator('.impi-tab').count(), 5);

        // Sin clase no se hace nada.
        await page.fill('#vb-denominacion', 'Luna Azul');
        await page.click('#vb-ejecutar');
        await pausa(300);
        igual('viabilidad: sin clase no consulta al IMPI', await page.evaluate(() => window.__llamadas.length), 0);

        await page.selectOption('#vb-clase-agregar', '30');
        await page.selectOption('#vb-clase-agregar', '43');
        await page.selectOption('#vb-clase-agregar', '30');
        igual('viabilidad: las clases elegidas, sin repetir', await page.locator('#vb-clases-elegidas .vb-chip').count(), 2);
        await page.fill('#vb-solicitante', 'Juan López');
        await page.click('#vb-ejecutar');
        await page.waitForSelector('.vb-reporte', { timeout: 15000 });
        await pausa(300);

        const llamadas = await page.evaluate(() => window.__llamadas.map(l => l.ruta + ' ' + JSON.stringify(l.body ? (l.body.niceClassFilter || l.body.clase || (l.body.query && l.body.query.titleOption) || l.body.Busqueda || '') : '')));
        verificar('viabilidad: consulta las tres fuentes', ['/marcia/search', '/marcanet/fonetica', '/siga/search'].every(r => llamadas.some(l => l.startsWith(r))), llamadas.join(' | '));
        igual('viabilidad: si MARCia falla una clase, la repite y el estudio sale completo',
            [await page.evaluate(() => window.__llamadas.filter(l => l.ruta === '/marcia/results' && l.body.searchId === 'similar:LUNA AZUL' && l.body.niceClassFilter[0] === '30').length),
             /MARCia 8 resultados revisados/.test((await page.textContent('.vb-fuentes')).replace(/\s+/g, ' '))], [2, true]);
        verificar('viabilidad: MARCia busca parecidas y también idénticas', llamadas.includes('/marcia/search "similar"') && llamadas.includes('/marcia/search ""'), llamadas.join(' | '));
        verificar('viabilidad: pide a MARCia cada clase que tiene resultados', llamadas.includes('/marcia/results ["30"]') && llamadas.includes('/marcia/results ["43"]'));
        const foneticas = await page.evaluate(() => window.__llamadas.filter(l => l.ruta === '/marcanet/fonetica').map(l => l.body));
        igual('viabilidad: Marcanet no filtra por clase: una sola búsqueda (repetida una vez si llega vacía)',
            foneticas.map(b => b.clase + '/' + b.maxResultados), ['30/60', '30/60']);
        const fichas = await page.evaluate(() => window.__llamadas.filter(l => l.ruta === '/marcanet/full-detail').map(l => l.body.expediente));
        verificar('viabilidad: confirma en Marcanet el estatus de los de riesgo alto y medio', fichas.includes('111111') && fichas.includes('333333'), fichas.join(', '));
        verificar('viabilidad: y lo dice en los pasos', /estatus y vigencia/.test(await page.textContent('#vb-progreso')));
        const vistas = await page.evaluate(() => window.__llamadas.filter(l => l.ruta.startsWith('/marcia/view/')).map(l => l.ruta.slice('/marcia/view/'.length)));
        igual('viabilidad: lee en MARCia la clase y los productos de todos los que se parecen, primero los de riesgo alto y medio',
            [vistas.slice(0, 3).sort(), vistas.slice().sort()], [['RM201700888888', 'RM201900111111', 'RM201900222222'],
                ['RM201500333333', 'RM201700888888', 'RM201800444444', 'RM201900111111', 'RM201900222222', 'RM202000123456', 'RM202000777777', 'RM202100999999']]);
        const progreso = (await page.textContent('#vb-progreso')).replace(/\s+/g, ' ');
        verificar('viabilidad: y lo dice en los pasos y en las fuentes', /MARCia: clase y productos de los 3 antecedentes principales/.test(progreso) &&
            /Marcanet: fecha y estatus de 1 antecedente más/.test(progreso) && /MARCia: clase y productos de 5 antecedentes más/.test(progreso) &&
            /Fichas de MARCia 8 de 8 \(clase y productos\)/.test((await page.textContent('.vb-fuentes')).replace(/\s+/g, ' ')),
            progreso + ' | ' + (await page.textContent('.vb-fuentes')).replace(/\s+/g, ' '));
        igual('viabilidad: al que solo está en Marcanet se le pide su ficha para saber su año (y su estatus)',
            await page.evaluate(() => window.__llamadas.filter(l => l.ruta === '/marcanet/full-detail' && l.body.expediente === '123456').length), 1);
        const historial = await page.evaluate(() => window.__llamadas.filter(l => l.ruta === '/siga/search').map(l => l.body.Busqueda));
        igual('viabilidad: busca en SIGA la denominación y el nombre de los antecedentes principales', historial, ['Luna Azul', 'LUNA ASUL']);
        verificar('viabilidad: busca también cada palabra distintiva', llamadas.includes('/marcia/search "similar"') && await page.evaluate(() =>
            window.__llamadas.some(l => l.ruta === '/marcia/search' && l.body.query.title === 'LUNA') && window.__llamadas.some(l => l.ruta === '/marcia/search' && l.body.query.title === 'AZUL')));

        const dictamen = await page.textContent('.vb-dictamen');
        verificar('viabilidad: el dictamen es "baja" por la idéntica en la misma clase', /Viabilidad baja/.test(dictamen), dictamen);
        const filas = await page.$$eval('.vb-tabla tbody tr', trs => trs.map(tr => tr.innerText.replace(/\s+/g, ' ')));
        verificar('viabilidad: la marca que vieron MARCia y Marcanet sale una vez, con las dos fuentes',
            filas.filter(f => /^\s*Alto LUNA AZUL/.test(f)).length === 1 && filas.some(f => /LUNA AZUL.*MARCia, Marcanet/.test(f)), filas.join('\n'));
        const azul = filas.find(f => /^\s*Alto LUNA AZUL/.test(f)) || '';
        verificar('viabilidad: los dos expedientes de LUNA AZUL de un mismo titular van en una fila', /Reg\. 911111 y 1 más/.test(azul) && /Sus 2 expedientes/.test(azul) && /30, 43/.test(azul), azul);
        verificar('viabilidad: con lo que ampara, según su ficha en MARCia', /Ampara: 30: CAFÉ EN GRANO; CAFÉ MOLIDO\./.test(azul) && /Misma clase, según MARCia/.test(azul), azul);
        await page.click('.vb-miembros summary');
        const deLaMarca = (await page.textContent('.vb-miembros')).replace(/\s+/g, ' ');
        verificar('viabilidad: y se ven sus expedientes, cada uno con su clase', /Reg\. 911111 · clase 30/.test(deLaMarca) && /Reg\. 922222 · clase 43/.test(deLaMarca), deLaMarca);
        verificar('viabilidad: la del mismo solicitante no es obstáculo', filas.some(f => /Propia LA LUNA AZUL CAFETERIA/.test(f)), filas.join('\n'));
        verificar('viabilidad: la idéntica en otra clase sale como riesgo bajo', filas.some(f => /Bajo LUNA AZUL.*25/.test(f)), filas.join('\n'));
        verificar('viabilidad: el historial en Gaceta del antecedente', filas.some(f => /LUNA ASUL.*En Gaceta: Renovada 15\/03\/2024/.test(f)), filas.join('\n'));
        verificar('viabilidad: el titular sin espacios de más', filas.some(f => /TOSTADORES DEL GOLFO(?! {2})/.test(f)), filas.join('\n'));
        verificar('viabilidad: lo que no se parece no se muestra', !filas.some(f => /SOL Y MAR/.test(f)), filas.join('\n'));
        verificar('viabilidad: pero se cuenta como descartado', /1 descartado por no parecerse/.test(await page.textContent('.vb-conteo')) &&
            /Se descartaron 1 resultado/.test(await page.textContent('.vb-reporte')), await page.textContent('.vb-conteo'));
        verificar('viabilidad: y las publicaciones en Gaceta', /LUNA AZUL CAFÉ/.test(await page.textContent('.vb-reporte')));

        // Acciones del reporte.
        const espera = page.waitForEvent('download', { timeout: 8000 });
        await page.click('[data-vb="csv"]');
        const descarga = await espera.catch(() => null);
        verificar('viabilidad: exporta a CSV', !!descarga && /^viabilidad-luna-azul-\d{4}-\d{2}-\d{2}\.csv$/.test(descarga.suggestedFilename()), descarga && descarga.suggestedFilename());
        if (descarga) {
            const csv = fs.readFileSync(await descarga.path(), 'utf8');
            verificar('viabilidad: el CSV trae dictamen y antecedentes', /Viabilidad baja/.test(csv) && /LUNA ROJA/.test(csv), csv.slice(0, 200));
            verificar('viabilidad: y el aviso', /Aviso,.*nunca son concluyentes/.test(csv));
            verificar('viabilidad: y también los descartados, marcados', /\ndescartado,SOL Y MAR,/.test(csv), csv);
            verificar('viabilidad: con su historial en Gaceta', /Renovada 15\/03\/2024/.test(csv));
            verificar('viabilidad: y de qué fichas salió cada dato', /,Fichas leídas\r?\n/.test(csv) && /,LUNA AZUL,111111,.*,Marcanet MARCia\r?\n/.test(csv), csv.split('\n').slice(4, 7).join('\n'));
        }
        // El PDF con el formato de Empírica: se piden para quién es y quién lo presenta.
        await page.click('[data-vb="pdf"]');
        await page.waitForSelector('#rpdf-generar', { timeout: 5000 });
        verificar('pdf: antes de generarlo explica el aviso', /herramienta de apoyo/.test(await page.textContent('.rpdf-nota')));
        await page.fill('#rpdf-para', 'Juan López');
        await page.fill('#rpdf-presenta', 'Lic. Ana Torres');
        const esperaPdf = page.waitForEvent('download', { timeout: 30000 });
        await page.click('#rpdf-generar');
        const pdf = await esperaPdf.catch(() => null);
        verificar('pdf: se descarga con un nombre claro, sin acentos', !!pdf && /^Estudio de viabilidad - Luna Azul - Juan Lopez - \d{4}-\d{2}-\d{2}\.pdf$/.test(pdf.suggestedFilename()), pdf && pdf.suggestedFilename());
        if (pdf) {
            const bytes = fs.readFileSync(await pdf.path());
            verificar('pdf: es un PDF con las fuentes de Empírica', bytes.slice(0, 5).toString() === '%PDF-' && /Lora/.test(bytes.toString('latin1')) && bytes.length > 30000, bytes.length + ' bytes');
        }
        await pausa(400);
        verificar('pdf: se recuerda quién lo presenta', await page.evaluate(() => localStorage.getItem('reportes_pdf_presentado_por')) === 'Lic. Ana Torres');
        await page.click('[data-vb="nota"]');
        await pausa(700);
        verificar('viabilidad: se guarda como nota', await page.evaluate(async () => (await obtenerNotas()).some(n => /Viabilidad de marca: Luna Azul/.test(n.titulo) && /DICTAMEN/.test(n.contenido))));
        await page.click('[data-vb="vigilar"]');
        await pausa(700);
        const vigiladas = await page.evaluate(() => savedSearchesState.searches.map(s => (s.tool || 'siga') + ':' + (s.subtype || '') + ':' + s.query));
        verificar('viabilidad: vigila la denominación en Gaceta y la marca de riesgo alto',
            vigiladas.includes('siga::Luna Azul') && vigiladas.some(v => v.startsWith('marcia:marca:')), vigiladas.join(' | '));
        igual('viabilidad: lo ya publicado no llegará como novedad en la primera revisión',
            await page.evaluate(() => (savedSearchesState.searches.find(s => s.query === 'Luna Azul') || {}).lastFichaIds), [7]);
        await page.click('[data-vb="ver-bajos"]');
        await pausa(200);
        verificar('viabilidad: se pueden ver también los de riesgo bajo', /Ocultar/.test(await page.textContent('[data-vb="ver-bajos"]')));
        const conBajos = await page.$$eval('.vb-tabla tbody tr', trs => trs.map(tr => tr.innerText.replace(/\s+/g, ' ')));
        verificar('viabilidad: la abandonada, según su ficha, ya no estorba', conBajos.some(f => /Bajo LUNA ROJA.*ABANDONADA.*ficha en Marcanet/.test(f)), conBajos.join('\n'));
        verificar('viabilidad: los bajos que sí se parecen aparecen al pedirlos', conBajos.some(f => /Bajo LUNARES/.test(f)) && !conBajos.some(f => /SOL Y MAR/.test(f)), conBajos.join('\n'));
        verificar('viabilidad: también con su clase según MARCia y su titular sin espacios de más',
            conBajos.some(f => /Bajo LUNAZUL Exp\. 123456 3 Otra clase, según MARCia EN TRÁMITE según su ficha en Marcanet COSMETICOS LUNAZUL SA/.test(f)), conBajos.join('\n'));

        // Estudios recientes.
        verificar('viabilidad: queda en los estudios recientes', /Luna Azul/.test(await page.textContent('#vb-recientes')));

        // Si una fuente no responde, el resultado lo dice.
        await page.evaluate(simulador, true);
        await page.click('[data-vb="repetir-reciente"]');
        await page.waitForFunction(() => /no respondió/.test((document.querySelector('.vb-dictamen') || {}).textContent || ''), null, { timeout: 15000 }).catch(() => {});
        verificar('viabilidad: si SIGA falla, el dictamen avisa que es parcial', /SIGA no respondió/.test(await page.textContent('.vb-dictamen')));
        verificar('viabilidad: y la fuente aparece sin respuesta', /SIGA sin respuesta/.test((await page.textContent('.vb-fuentes')).replace(/\s+/g, ' ')));

        // Marcanet a veces responde vacía: se espera y se repite; si sigue
        // vacía, no se da por hecho que "no hay nada".
        await page.evaluate(simulador, 'marcanet-vacia');
        // Es el tercer estudio y el plan gratuito da dos: este va con Premium.
        await page.evaluate(() => { estadoPremium.activo = true; estadoPremium.codigo = 'LIC-PRUEBA'; estadoPremium.dispositivoId = 'D'; });
        await page.click('[data-vb="repetir-reciente"]');
        await page.waitForFunction(() => /Marcanet no respondió/.test((document.querySelector('.vb-dictamen') || {}).textContent || ''), null, { timeout: 30000 }).catch(() => {});
        verificar('viabilidad: Marcanet vacía tres veces cuenta como sin respuesta, no como "no hay nada"',
            /Marcanet no respondió/.test(await page.textContent('.vb-dictamen')) &&
            /Marcanet sin respuesta: respondió vacía tres veces/.test((await page.textContent('.vb-fuentes')).replace(/\s+/g, ' ')),
            (await page.textContent('.vb-fuentes')).replace(/\s+/g, ' '));
        igual('viabilidad: antes la pidió tres veces, con pausas', await page.evaluate(() => window.__fonetica), 3);
        const clientes = await page.evaluate(() => window.__llamadas.filter(l => l.ruta === '/marcanet/fonetica').map(l => l.cliente));
        verificar('viabilidad: la tercera, con una sesión nueva en el proxy (otro identificador de cliente)',
            clientes.length === 3 && clientes[0] === null && clientes[1] === null && /-m[0-9a-z]+$/.test(clientes[2] || ''), JSON.stringify(clientes));
        verificar('viabilidad: el reporte ofrece reintentar lo que faltó', await page.isVisible('[data-vb="reintentar"]'));
        verificar('viabilidad: y avisa que no se leyó ninguna ficha de MARCia', /Fichas de MARCia 0 de \d/.test((await page.textContent('.vb-fuentes')).replace(/\s+/g, ' ')),
            (await page.textContent('.vb-fuentes')).replace(/\s+/g, ' '));

        // Reintentar: Marcanet ya responde. Solo se pide lo que faltó y no
        // cuenta como otro estudio.
        const cuotasAntes = pedidasCuota;
        const recientesAntes = await page.evaluate(() => JSON.parse(localStorage.getItem('impi_estudios_viabilidad') || '[]').length);
        await page.evaluate(() => { window.__llamadas = []; window.__marcanetVacia = false; window.__marciaVistaFalla = false; window.__fonetica = 1; });   // la siguiente ya trae resultados
        await page.click('[data-vb="reintentar"]');
        await page.waitForFunction(() => !/no respondió/.test((document.querySelector('.vb-dictamen') || {}).textContent || ''), null, { timeout: 20000 }).catch(() => {});
        const rutas = await page.evaluate(() => window.__llamadas.map(l => l.ruta));
        verificar('reintentar: completa el estudio (Marcanet ya cuenta)', !/no respondió/.test(await page.textContent('.vb-dictamen')) &&
            /Marcanet 2 resultados revisados/.test((await page.textContent('.vb-fuentes')).replace(/\s+/g, ' ')), (await page.textContent('.vb-fuentes')).replace(/\s+/g, ' '));
        verificar('reintentar: solo vuelve a pedir lo que faltó (no MARCia ni SIGA de nuevo)',
            rutas.includes('/marcanet/fonetica') && !rutas.includes('/marcia/search') && !rutas.includes('/siga/search'), rutas.join(', '));
        verificar('reintentar: también vuelve a pedir las fichas de MARCia que no se leyeron', rutas.some(r => r.startsWith('/marcia/view/')) &&
            /Fichas de MARCia (\d) de \1/.test((await page.textContent('.vb-fuentes')).replace(/\s+/g, ' ')), (await page.textContent('.vb-fuentes')).replace(/\s+/g, ' '));
        igual('reintentar: no cuenta como otro estudio', pedidasCuota, cuotasAntes);
        igual('reintentar: completa el estudio reciente, no agrega otro',
            await page.evaluate(() => JSON.parse(localStorage.getItem('impi_estudios_viabilidad') || '[]').length), recientesAntes);
        verificar('reintentar: ya completo, el botón desaparece', !(await page.isVisible('[data-vb="reintentar"]')));

        // MARCia falla una clase aunque se repita: lo de las otras clases se
        // queda, y el estudio dice que MARCia respondió a medias.
        await page.evaluate(simulador, 'marcia-clase');
        await page.evaluate(() => { window.__fonetica = 1; });
        await page.click('[data-vb="repetir-reciente"]');
        await page.waitForFunction(() => /a medias/.test((document.querySelector('.vb-dictamen') || {}).textContent || ''), null, { timeout: 30000 }).catch(() => {});
        const fuentesMedias = (await page.textContent('.vb-fuentes')).replace(/\s+/g, ' ');
        verificar('MARCia a medias: conserva las otras clases y dice cuál faltó',
            /MARCia respondió a medias; el resultado es parcial/.test(await page.textContent('.vb-dictamen')) && /faltaron las clases 43/.test(fuentesMedias) &&
            (await page.$$eval('.vb-tabla tbody tr', trs => trs.map(t => t.innerText))).some(t => /LUNA AZUL/.test(t)), fuentesMedias);
        verificar('MARCia a medias: se puede reintentar', await page.isVisible('[data-vb="reintentar"]'));

        // En el teléfono.
        await page.setViewportSize({ width: 390, height: 844 });
        await pausa(400);
        igual('viabilidad: en el teléfono nada se sale a lo ancho',
            await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 0);
        const ancho = await page.evaluate(() => { const r = document.querySelector('.vb-reporte').getBoundingClientRect(); return r.right <= document.documentElement.clientWidth + 1; });
        igual('viabilidad: ni el reporte se sale de su tarjeta', ancho, true);

        igual('viabilidad: sin errores de JavaScript', errores, []);
    } finally {
        await contexto.close();
    }
}

/**
 * Que un abogado no pierda expedientes, plazos ni notas.
 *
 * Cada contexto de Chromium es un dispositivo con su propio IndexedDB; todos
 * hablan con el Apps Script de verdad (codigo.gs ejecutado en Node, ver
 * test_fixtures/apps_script_simulado.js) sobre una misma hoja. Así se ven los
 * fallos que solo aparecen con red real de por medio: una descarga que no
 * llega, una subida cortada, dos pestañas, dos dispositivos.
 */
async function probarQueNoSePierdenDatos(navegador) {
    const { crearAppsScriptSimulado } = require('./test_fixtures/apps_script_simulado.js');
    const CODIGO = 'LIC-DATOS';
    const JUZGADO = 'JUZGADO PRIMERO CIVIL CANCUN';

    // Un dispositivo: contexto nuevo, la app abierta y la licencia puesta.
    // "fallos" decide qué le pasa a cada acción del Apps Script:
    //   'antes'   la petición no llega (sin señal)
    //   'despues' el servidor la procesa pero la respuesta se pierde
    //   número    milisegundos de espera antes de responder (red lenta)
    const abrirDispositivo = async (nube, fallos = {}, opciones = {}) => {
        const ctx = await navegador.newContext({ acceptDownloads: true, viewport: { width: 1200, height: 800 } });
        if (opciones.persistencia !== undefined) {
            await ctx.addInitScript((p) => {
                if (navigator.storage) {
                    navigator.storage.persist = async () => p;
                    navigator.storage.persisted = async () => p;
                }
            }, opciones.persistencia);
        }
        await ctx.route('https://script.google.com/**', async (r) => {
            const req = r.request();
            const params = req.method() === 'GET'
                ? Object.fromEntries(new URL(req.url()).searchParams)
                : JSON.parse(req.postData() || '{}');
            const modo = fallos[params.action];
            if (modo === 'antes') return r.abort('internetdisconnected');
            if (typeof modo === 'number') await new Promise(x => setTimeout(x, modo));
            // Lo que la app mande por GET llega como en Google: por doGet.
            if (req.method() === 'GET') nube.peticionesGet = (nube.peticionesGet || []).concat(params.action);
            const respuesta = nube.llamar(params, req.method());
            if (modo === 'despues') { fallos[params.action] = null; return r.abort('connectionreset'); }
            return r.fulfill({ status: 200, contentType: 'application/json',
                headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify(respuesta) });
        });
        const pagina = await ctx.newPage();
        const errores = [];
        pagina.on('pageerror', e => errores.push(e.message));
        await pagina.goto(`http://localhost:${PUERTO}/`, { waitUntil: 'domcontentloaded' });
        await pagina.waitForFunction(() => typeof crearExpedienteCore === 'function' && typeof db !== 'undefined' && !!db,
            { timeout: 20000 });
        // El dispositivo se registra en la licencia como lo haría al activarla:
        // si no, la verificación periódica de la app la da por inválida y
        // apaga la sincronización a media prueba.
        const idDispositivo = await pagina.evaluate(() => obtenerDeviceId());
        nube.llamar({ action: 'registrar_dispositivo', codigo: CODIGO, dispositivo_id: idDispositivo, usuario: 'Prueba' });
        await pagina.evaluate((codigo) => {
            estadoPremium.activo = true; estadoPremium.codigo = codigo; estadoPremium.dispositivoId = obtenerDeviceId();
            // Los reintentos esperan 2, 4 y 8 s; aquí basta con un instante.
            // Los plazos largos (el tiempo límite de cada petición) se quedan.
            const original = window.setTimeout;
            window.setTimeout = (f, ms, ...a) => original(f, (ms >= 1000 && ms <= 9000) ? 20 : ms, ...a);
        }, CODIGO);
        return { ctx, pagina, fallos, errores };
    };
    const resumen = (pagina) => pagina.evaluate(async () => ({
        expedientes: (await obtenerExpedientes()).map(e => e.numero).sort(),
        archivados: (await obtenerExpedientesArchivados()).map(e => e.numero).sort(),
        notas: (await obtenerNotas()).map(n => n.titulo).sort(),
        pendienteSync: hayPendienteSync()
    }));
    const sincronizar = (pagina) => pagina.evaluate(async () => {
        const toasts = [];
        const original = window.mostrarToast;
        window.mostrarToast = (m, t) => { toasts.push([m, t]); };
        try { await sincronizarDatos(); } finally { window.mostrarToast = original; }
        return toasts;
    });
    const abiertos = [];
    const abrir = async (...a) => { const d = await abrirDispositivo(...a); abiertos.push(d); return d; };

    try {
        // ---- 1. Teléfono sin datos y sin señal: la nube no se vacía ----
        // El caso más grave encontrado: Safari borró los datos del teléfono (o
        // es uno nuevo), la descarga falla por mala señal y la subida sí pasa.
        // Antes se subía la base vacía encima de todo lo de la nube.
        {
            const nube = crearAppsScriptSimulado(CODIGO);
            const pc = await abrir(nube);
            await pc.pagina.evaluate(async (j) => {
                for (let i = 0; i < 5; i++) await crearExpedienteCore({ numero: `${100 + i}/2026`, institucion: 'TSJ', juzgado: j });
                await crearNotaCore({ titulo: 'Plazo para contestar', contenido: 'vence el viernes' });
            }, JUZGADO);
            await sincronizar(pc.pagina);
            const antes = nube.bloque();
            verificar('datos: la computadora subió a la nube', antes.length > 1000, String(antes.length));

            const telefono = await abrir(nube, { obtener_sync: 'antes' });
            const avisos = await sincronizar(telefono.pagina);
            igual('datos: si la descarga falla, la nube queda como estaba', nube.bloque() === antes, true);
            verificar('datos: y se avisa que no se subió nada',
                avisos.some(([m, t]) => t === 'error' && /No se subió nada/.test(m)), JSON.stringify(avisos));

            telefono.fallos.obtener_sync = null;
            await sincronizar(telefono.pagina);
            const r = await resumen(telefono.pagina);
            igual('datos: con señal, el teléfono recibe los cinco expedientes', r.expedientes.length, 5);
            igual('datos: y la nota', r.notas, ['Plazo para contestar']);
            igual('datos: la app no manda nada a la nube por GET (el código no va en la URL)', nube.peticionesGet || [], []);

            // Un dispositivo que no está registrado en la licencia no recibe nada.
            const intruso = await nube.llamar({ action: 'obtener_sync', codigo: CODIGO, dispositivo_id: 'NO-REGISTRADO' }, 'POST');
            verificar('datos: con el código pero sin un dispositivo registrado, la nube no entrega los datos',
                intruso.success === false && intruso.datos === undefined, JSON.stringify(intruso).slice(0, 200));

            // Un bloque que no se puede leer (cortado) tampoco se pisa.
            nube.hoja._datos[1][10] = String(nube.hoja._datos[1][10]).slice(0, 200);
            const dañado = nube.bloque();
            const otro = await abrir(nube);
            await otro.pagina.evaluate(async (j) => crearExpedienteCore({ numero: '999/2026', institucion: 'TSJ', juzgado: j }), JUZGADO);
            await sincronizar(otro.pagina);
            igual('datos: un bloque ilegible en la nube no se sobrescribe', nube.bloque() === dañado, true);
            igual('datos: y el expediente de este dispositivo sigue aquí',
                (await resumen(otro.pagina)).expedientes, ['999/2026']);
        }

        // ---- 2. Red cortada a media subida ----
        {
            const nube = crearAppsScriptSimulado(CODIGO);
            const a = await abrir(nube, { guardar_sync: 'antes' });
            await a.pagina.evaluate(async (j) => {
                await crearExpedienteCore({ numero: '200/2026', institucion: 'TSJ', juzgado: j });
                marcarPendienteSync();
            }, JUZGADO);
            await sincronizar(a.pagina);
            igual('datos: subida que no llegó: el cambio queda pendiente', (await resumen(a.pagina)).pendienteSync, true);
            igual('datos: y la nube no tiene nada a medias', nube.bloque(), '');

            // Cambio local + sincronización fallida: alerta permanente, visible
            // en cualquier sección y con su botón para sincronizar.
            const alertaSync = (p) => p.evaluate(() => {
                const el = document.getElementById('alerta-sync');
                const btn = el && el.querySelector('.alerta-sync-btn');
                return {
                    visible: !!el && !el.hidden && el.offsetHeight > 0,
                    boton: !!btn && btn.offsetHeight > 0 && !btn.disabled,
                    cerrable: !!el && !!el.querySelector('[aria-label="Cerrar"], .btn-close')
                };
            });
            igual('alerta: tras fallar la subida con cambios, se muestra la alerta permanente',
                await alertaSync(a.pagina), { visible: true, boton: true, cerrable: false });
            await a.pagina.evaluate(() => navegarA('calendario'));
            igual('alerta: sigue visible al cambiar de sección', (await alertaSync(a.pagina)).visible, true);

            // El servidor escribe, pero la respuesta no vuelve (se cortó al
            // final). El reintento choca con la versión nueva, vuelve a bajar y
            // termina bien, sin duplicar.
            a.fallos.guardar_sync = 'despues';
            await sincronizar(a.pagina);
            igual('datos: respuesta perdida: tras reintentar ya no queda pendiente', (await resumen(a.pagina)).pendienteSync, false);
            igual('alerta: al sincronizar bien, la alerta desaparece', (await alertaSync(a.pagina)).visible, false);
            const b = await abrir(nube);
            await sincronizar(b.pagina);
            igual('datos: el otro dispositivo recibe el expediente una sola vez', (await resumen(b.pagina)).expedientes, ['200/2026']);
        }

        // ---- 3. Lo que se guarda mientras viaja una subida ----
        // Antes se borraba el aviso de pendiente al terminar y esa nota se
        // quedaba solo aquí, sin que nada lo indicara.
        {
            const nube = crearAppsScriptSimulado(CODIGO);
            const a = await abrir(nube, { guardar_sync: 1500 });
            await a.pagina.evaluate(async (j) => {
                await crearExpedienteCore({ numero: '300/2026', institucion: 'TSJ', juzgado: j });
                marcarPendienteSync();
                const enCurso = sincronizarDatos();
                await new Promise(x => setTimeout(x, 600));
                await agregarNota({ titulo: 'Nota escrita durante la subida', contenido: 'audiencia el 3' });
                await marcarYSincronizar();
                await enCurso;
            }, JUZGADO);
            await a.pagina.waitForFunction(() => !hayPendienteSync() && !syncState.syncInProgress, { timeout: 15000 }).catch(() => {});
            const b = await abrir(nube);
            await sincronizar(b.pagina);
            igual('datos: la nota escrita durante una subida también llega a la nube',
                (await resumen(b.pagina)).notas, ['Nota escrita durante la subida']);

            // ---- Dos pestañas del mismo dispositivo ----
            // Mientras una sube, la otra guarda: el candado entre pestañas
            // hace que la segunda no suba, y lo suyo debe ir en otra vuelta.
            const pestana2 = await a.ctx.newPage();
            await pestana2.goto(`http://localhost:${PUERTO}/`, { waitUntil: 'domcontentloaded' });
            await pestana2.waitForFunction(() => typeof crearExpedienteCore === 'function' && typeof db !== 'undefined' && !!db, { timeout: 20000 });
            await pestana2.evaluate((c) => { estadoPremium.activo = true; estadoPremium.codigo = c; estadoPremium.dispositivoId = obtenerDeviceId(); }, CODIGO);
            const subida = a.pagina.evaluate(async (j) => {
                await crearExpedienteCore({ numero: '301/2026', institucion: 'TSJ', juzgado: j });
                marcarPendienteSync();
                await sincronizarDatos();
            }, JUZGADO);
            await a.pagina.waitForTimeout(500);
            await pestana2.evaluate(async () => {
                await agregarNota({ titulo: 'Nota de la otra pestaña', contenido: 'x' });
                await marcarYSincronizar();
            });
            await subida;
            await a.pagina.waitForFunction(() => !hayPendienteSync() && !syncState.syncInProgress, { timeout: 15000 }).catch(() => {});
            await sincronizar(b.pagina);
            const rb = await resumen(b.pagina);
            igual('datos: lo guardado en otra pestaña durante la subida llega a la nube',
                rb.notas.includes('Nota de la otra pestaña') && rb.expedientes.includes('301/2026'), true);

            // ---- Una versión nueva de la base con la app abierta ----
            // La pestaña vieja suelta la base en vez de bloquear la nueva.
            // Antes la nueva se quedaba colgada (y la app, en blanco).
            await sincronizar(a.pagina);   // aplicar datos abría conexiones que nunca cerraba
            const apertura = await pestana2.evaluate(() => new Promise(res => {
                const q = indexedDB.open('TSJFilingDB', 99);
                q.onblocked = () => res('bloqueada');
                q.onsuccess = () => { q.result.close(); res('abrió'); };
                q.onerror = () => res('error');
                setTimeout(() => res('colgada'), 5000);
            }));
            igual('datos: otra pestaña abierta no bloquea una versión nueva de la base', apertura, 'abrió');
            verificar('datos: y la pestaña vieja avisa que hay que recargar',
                await a.pagina.evaluate(() => /Recarga esta página/.test(document.body.innerText)) ||
                await a.pagina.evaluate(() => db === null));
            await pestana2.close();
        }

        // ---- 4a. Dos dispositivos dan de alta cosas entre sincronizaciones ----
        // Cada base numera por su cuenta desde el último id que bajó: los dos
        // expedientes nuevos salen con el mismo id. Antes cada dispositivo
        // veía solo el suyo (el otro lo pisaba al guardar) y las notas de los
        // dos colgaban del que sobrevivía.
        {
            const nube = crearAppsScriptSimulado(CODIGO);
            const pc = await abrir(nube);
            await pc.pagina.evaluate(async (j) => crearExpedienteCore({ numero: '10/2026', institucion: 'TSJ', juzgado: j }), JUZGADO);
            await sincronizar(pc.pagina);
            const tel = await abrir(nube);
            await sincronizar(tel.pagina);
            await pc.pagina.evaluate(async (j) => {
                const id = await crearExpedienteCore({ numero: '11/2026', institucion: 'TSJ', juzgado: j });
                await crearNotaCore({ titulo: 'Contestar demanda', contenido: 'de la computadora', expedienteId: id });
                await crearPendienteCore({ titulo: 'Copias certificadas', fechaLimite: '2026-12-01', expedienteId: id });
                await sincronizarDatos();
            }, JUZGADO);
            // El teléfono no bajó lo nuevo antes de capturar (sin señal).
            tel.fallos.obtener_sync = 'antes';
            await tel.pagina.evaluate(async (j) => {
                const id = await crearExpedienteCore({ numero: '12/2026', institucion: 'TSJ', juzgado: j });
                await crearNotaCore({ titulo: 'Ofrecer pruebas', contenido: 'del teléfono', expedienteId: id });
                await crearPendienteCore({ titulo: 'Ratificar perito', fechaLimite: '2026-12-02', expedienteId: id });
            }, JUZGADO);
            tel.fallos.obtener_sync = null;
            await sincronizar(tel.pagina); await sincronizar(pc.pagina); await sincronizar(tel.pagina);
            const vista = (d) => d.pagina.evaluate(async () => {
                const exps = await obtenerExpedientes();
                const num = (id) => (exps.find(e => e.id === id) || {}).numero;
                const eventos = await obtenerEventos();
                return {
                    expedientes: exps.map(e => e.numero).sort(),
                    ids: new Set(exps.map(e => e.id)).size === exps.length,
                    notas: (await obtenerNotas()).map(n => `${n.titulo}→${num(n.expedienteId)}`).sort(),
                    pendientes: (await obtenerPendientes()).map(p => `${p.titulo}→${num(p.expedienteId)}→${p.fechaLimite ? 'con fecha' : 'sin fecha'}${eventos.some(e => e.id === p.eventoId || e.pendienteId === p.id) ? ' y agendado' : ''}`).sort()
                };
            });
            for (const [nombre, d] of [['computadora', pc], ['teléfono', tel]]) {
                const v = await vista(d);
                igual(`ids: en la ${nombre} están los tres expedientes`, v.expedientes, ['10/2026', '11/2026', '12/2026']);
                igual(`ids: en la ${nombre} ningún id se repite`, v.ids, true);
                igual(`ids: en la ${nombre} cada nota sigue en su expediente`, v.notas,
                    ['Contestar demanda→11/2026', 'Ofrecer pruebas→12/2026']);
                igual(`ids: en la ${nombre} cada pendiente, en su expediente, con su fecha y fuera del calendario`, v.pendientes,
                    ['Copias certificadas→11/2026→con fecha', 'Ratificar perito→12/2026→con fecha']);
            }
            // Y se quedan quietos: otra vuelta no cambia nada ni vuelve a subir.
            const antes = nube.bloque();
            await sincronizar(pc.pagina); await sincronizar(tel.pagina);
            igual('ids: los dos dispositivos convergen (nada más que subir)', nube.bloque() === antes, true);

            // Dos notas sin texto, solo título, el mismo día y en el mismo
            // expediente: son dos, no una. Y borrar una no se lleva a la otra.
            await pc.pagina.evaluate(async () => {
                const e = (await obtenerExpedientes()).find(x => x.numero === '10/2026');
                await crearNotaCore({ titulo: 'Llamar al cliente', contenido: '', expedienteId: e.id });
                await crearNotaCore({ titulo: 'Pagar derechos', contenido: '', expedienteId: e.id });
                await sincronizarDatos();
                const borrar = (await obtenerNotas()).find(n => n.titulo === 'Pagar derechos');
                await eliminarNotaCore(borrar.id);
                await sincronizarDatos();
            });
            await sincronizar(tel.pagina);
            igual('notas: dos notas solo con título no se funden en una, y borrar una deja la otra',
                (await tel.pagina.evaluate(async () => (await obtenerNotas()).map(n => n.titulo).sort())),
                ['Contestar demanda', 'Llamar al cliente', 'Ofrecer pruebas']);
        }

        // ---- 4b. Dos dispositivos sin conexión editan el mismo expediente ----
        {
            const nube = crearAppsScriptSimulado(CODIGO);
            const pc = await abrir(nube);
            await pc.pagina.evaluate(async (j) => {
                await crearExpedienteCore({ numero: '400/2026', institucion: 'TSJ', juzgado: j, comentario: 'inicial', actor: 'Pérez' });
                await crearExpedienteCore({ numero: '401/2026', institucion: 'TSJ', juzgado: j });
            }, JUZGADO);
            await sincronizar(pc.pagina);
            const tel = await abrir(nube);
            await sincronizar(tel.pagina);

            // Los dos sin red; cada uno cambia un campo distinto y escribe una nota.
            pc.fallos.obtener_sync = 'antes'; tel.fallos.obtener_sync = 'antes';
            await pc.pagina.evaluate(async () => {
                const e = (await obtenerExpedientes()).find(x => x.numero === '400/2026');
                await actualizarExpediente(e.id, { comentario: 'audiencia movida al 20' });
                await agregarNota({ titulo: 'Nota de la computadora', contenido: '', expedienteId: e.id });
                marcarPendienteSync(); await sincronizarDatos();
            });
            await tel.pagina.evaluate(async () => {
                const e = (await obtenerExpedientes()).find(x => x.numero === '400/2026');
                await actualizarExpediente(e.id, { actor: 'Pérez López' });
                await agregarNota({ titulo: 'Nota del teléfono', contenido: '', expedienteId: e.id });
                // Y borra el otro expediente.
                const b = (await obtenerExpedientes()).find(x => x.numero === '401/2026');
                await eliminarExpediente(b.id, true);
                marcarPendienteSync(); await sincronizarDatos();
            });
            igual('datos: sin conexión, los cambios quedan pendientes', [(await resumen(pc.pagina)).pendienteSync, (await resumen(tel.pagina)).pendienteSync], [true, true]);
            pc.fallos.obtener_sync = null; tel.fallos.obtener_sync = null;
            await sincronizar(tel.pagina); await sincronizar(pc.pagina); await sincronizar(tel.pagina);
            for (const [nombre, d] of [['computadora', pc], ['teléfono', tel]]) {
                const r = await d.pagina.evaluate(async () => {
                    const e = (await obtenerExpedientes()).find(x => x.numero === '400/2026');
                    return { e: e && [e.comentario, e.actor], notas: (await obtenerNotas()).filter(n => n.expedienteId === (e && e.id)).map(n => n.titulo).sort(),
                             todos: (await obtenerExpedientes()).map(x => x.numero).sort() };
                });
                igual(`datos: en la ${nombre} se juntan las dos ediciones`, r.e, ['audiencia movida al 20', 'Pérez López']);
                igual(`datos: en la ${nombre} están las dos notas, en su expediente`, r.notas, ['Nota de la computadora', 'Nota del teléfono']);
                igual(`datos: en la ${nombre} el borrado también llegó`, r.todos, ['400/2026']);
            }

            // ---- 5. Restaurar un respaldo viejo no deshace lo más nuevo ----
            const respaldoViejo = await pc.pagina.evaluate(() => exportarTodosDatos());
            await tel.pagina.evaluate(async () => {
                const e = (await obtenerExpedientes()).find(x => x.numero === '400/2026');
                await new Promise(x => setTimeout(x, 30));
                await actualizarExpediente(e.id, { comentario: 'NUEVO: sentencia el 30' });
            });
            await sincronizar(tel.pagina);
            await pc.pagina.evaluate(async (d) => { await importarTodosDatos(d, true); }, respaldoViejo);
            await sincronizar(pc.pagina); await sincronizar(tel.pagina);
            const comentario = (d) => d.pagina.evaluate(async () => (await obtenerExpedientes()).find(x => x.numero === '400/2026').comentario);
            igual('datos: restaurar un respaldo viejo no pisa la edición más nueva del otro dispositivo',
                [await comentario(pc), await comentario(tel)], ['NUEVO: sentencia el 30', 'NUEVO: sentencia el 30']);
        }

        // ---- 6. Respaldo JSON completo y restauración en otro dispositivo ----
        {
            const nube = crearAppsScriptSimulado(CODIGO);
            const a = await abrir(nube);
            const exportado = await a.pagina.evaluate(async (j) => {
                const carpetaId = await agregarCarpeta({ nombre: 'Caso Hernández' });
                const e1 = await crearExpedienteCore({ numero: '600/2026', institucion: 'TSJ', juzgado: j });
                const e2 = await crearExpedienteCore({ numero: '601/2026', institucion: 'TSJ', juzgado: j });
                await actualizarExpediente(e1, { carpetaId });
                await crearNotaCore({ titulo: 'Nota del archivado', contenido: 'se concluyó', expedienteId: e2 });
                await crearEventoCore({ titulo: 'Audiencia constitucional', tipo: 'audiencia', fechaInicio: '2026-12-10T10:00', expedienteId: e1 });
                await crearPendienteCore({ titulo: 'Presentar alegatos', fechaLimite: '2026-12-05', expedienteId: e1 });
                await archivarExpedienteDB(e2, true, 'concluido');
                return await exportarTodosDatos();
            }, JUZGADO);
            igual('respaldo: incluye los expedientes archivados', exportado.expedientes.map(e => e.numero).sort(), ['600/2026', '601/2026']);

            // Otro dispositivo, sin sincronización: solo el archivo.
            const b = await abrir(nube);
            await b.pagina.evaluate(() => { estadoPremium.activo = false; estadoPremium.codigo = null; });
            const r = await b.pagina.evaluate(async (d) => {
                // Como lo traía un respaldo de antes: el pendiente con su evento
                // espejo en el calendario. Al restaurar, el espejo se quita.
                const pOrig = d.pendientes.find(x => x.titulo === 'Presentar alegatos');
                d.eventos.push({ id: 99901, titulo: 'Presentar alegatos', tipo: 'recordatorio', fechaInicio: pOrig.fechaLimite,
                    todoElDia: true, expedienteId: pOrig.expedienteId, descripcion: 'Pendiente del expediente.', pendienteId: pOrig.id });
                pOrig.eventoId = 99901;
                await importarTodosDatos(d, true);
                const limpieza = await sacarPendientesDelCalendarioCore();
                const exps = [...await obtenerExpedientes(), ...await obtenerExpedientesArchivados()];
                const porId = new Map(exps.map(e => [e.id, e]));
                const carpetas = await obtenerCarpetas();
                const notas = await obtenerNotas();
                const eventos = await obtenerEventos();
                const pendientes = await obtenerPendientes();
                const p = pendientes.find(x => x.titulo === 'Presentar alegatos');
                const espejo = p && eventos.find(ev => ev.id === p.eventoId);
                return {
                    archivados: (await obtenerExpedientesArchivados()).map(e => e.numero),
                    carpeta: (carpetas.find(c => c.id === (exps.find(e => e.numero === '600/2026') || {}).carpetaId) || {}).nombre,
                    notaEn: (porId.get((notas.find(n => n.titulo === 'Nota del archivado') || {}).expedienteId) || {}).numero,
                    eventoEn: (porId.get((eventos.find(ev => ev.titulo === 'Audiencia constitucional') || {}).expedienteId) || {}).numero,
                    pendienteEn: p && (porId.get(p.expedienteId) || {}).numero,
                    espejo: !!espejo || eventos.some(ev => ev.titulo === 'Presentar alegatos'),
                    retirados: limpieza.retirados,
                    sellosConservados: exps.find(e => e.numero === '600/2026').fechaCreacion === d.expedientes.find(e => e.numero === '600/2026').fechaCreacion
                };
            }, exportado);
            igual('respaldo: el archivado vuelve archivado', r.archivados, ['601/2026']);
            igual('respaldo: el expediente vuelve a su carpeta', r.carpeta, 'Caso Hernández');
            igual('respaldo: la nota del archivado sigue en su expediente', r.notaEn, '601/2026');
            igual('respaldo: el evento sigue en su expediente', r.eventoEn, '600/2026');
            igual('respaldo: el pendiente sigue en su expediente', r.pendienteEn, '600/2026');
            igual('respaldo: y su evento de antes sale del calendario', [r.espejo, r.retirados], [false, 1]);
            igual('respaldo: se conservan las fechas originales', r.sellosConservados, true);

            // Una importación que falla a medias deja todo como estaba.
            const fallida = await b.pagina.evaluate(async (d) => {
                const antes = (await obtenerNotas()).length + (await obtenerExpedientes()).length;
                const original = window.agregarNota;
                let n = 0;
                window.agregarNota = async (...a) => { if (++n === 1) throw new Error('QuotaExceededError'); return original(...a); };
                let error = null;
                try { await importarTodosDatos({ expedientes: [{ numero: '1/2020', juzgado: 'X' }], notas: [{ titulo: 'z' }] }, true); }
                catch (e) { error = e.message; }
                window.agregarNota = original;
                return { error, igual: (await obtenerNotas()).length + (await obtenerExpedientes()).length === antes,
                         archivados: (await obtenerExpedientesArchivados()).length };
            }, exportado);
            verificar('respaldo: si la importación falla, se avisa', /No se cambió nada/.test(fallida.error || ''), fallida.error);
            igual('respaldo: y los datos que había siguen ahí', [fallida.igual, fallida.archivados], [true, 1]);

            // La importación desde la pantalla avisa que reemplaza y guarda antes una copia.
            const descarga = b.pagina.waitForEvent('download', { timeout: 10000 }).catch(() => null);
            const aviso = await b.pagina.evaluate(async (d) => {
                let mensaje = '';
                window.confirm = (m) => { mensaje = m; return true; };
                const archivo = new File([JSON.stringify(d)], 'respaldo.json', { type: 'application/json' });
                await importarDatos({ target: { files: [archivo], value: '' } });
                return mensaje;
            }, exportado);
            verificar('respaldo: el aviso dice que reemplaza lo que hay', /REEMPLAZA/.test(aviso), aviso);
            const copia = await descarga;
            verificar('respaldo: y antes descarga una copia de lo actual',
                !!copia && /^tsj_antes_de_importar_/.test(copia.suggestedFilename()), copia && copia.suggestedFilename());
        }

        // ---- 7. Miles de expedientes caben en la sincronización ----
        {
            const nube = crearAppsScriptSimulado(CODIGO);
            const a = await abrir(nube);
            const n = await a.pagina.evaluate(async (j) => {
                const ahora = new Date().toISOString();
                await new Promise((res, rej) => {
                    const tx = db.transaction(['expedientes', 'notas'], 'readwrite');
                    // Texto que no se repite, como el de verdad: con texto
                    // calcado la compresión lo deja en nada y no se prueba el límite.
                    const azar = () => Math.random().toString(36).slice(2, 10);
                    for (let i = 0; i < 3000; i++) {
                        const e = { id: i + 1, numero: `${i + 1}/2025`, institucion: 'TSJ', juzgado: j, nombre: `${azar()} ${azar()} contra ${azar()} SA de CV`,
                                    comentario: `Pendiente contestar ${azar()} ${azar()}`, activo: true, fechaCreacion: ahora, fechaActualizacion: ahora, _fieldTimestamps: {} };
                        for (const k of Object.keys(e)) if (k !== 'id' && k !== '_fieldTimestamps') e._fieldTimestamps[k] = ahora;
                        tx.objectStore('expedientes').put(e);
                        if (i % 2 === 0) tx.objectStore('notas').put({ titulo: `Nota ${i}`, contenido: `Audiencia ${azar()} ${azar()} ${azar()}`, expedienteId: i + 1, fechaCreacion: ahora, fechaActualizacion: ahora });
                    }
                    tx.oncomplete = res; tx.onerror = () => rej(tx.error);
                });
                return (await obtenerExpedientes()).length;
            }, JUZGADO);
            const avisos = await sincronizar(a.pagina);
            verificar('datos: 3 000 expedientes ocupan más que las 4 celdas de antes', nube.bloque().length > 196000, String(nube.bloque().length));
            verificar('datos: y aun así se sincronizan', !avisos.some(([, t]) => t === 'error'), JSON.stringify(avisos));
            const b = await abrir(nube);
            await sincronizar(b.pagina);
            igual('datos: el otro dispositivo recibe los 3 000', (await resumen(b.pagina)).expedientes.length, n);
        }

        // ---- 8. Almacenamiento persistente ----
        {
            const nube = crearAppsScriptSimulado(CODIGO);
            const sinPermiso = await abrir(nube, {}, { persistencia: false });
            const r = await sinPermiso.pagina.evaluate(async (j) => {
                estadoPremium.activo = false;
                await crearExpedienteCore({ numero: '800/2026', institucion: 'TSJ', juzgado: j });
                const avisos = [];
                window.mostrarToast = (m, t) => avisos.push([m, t]);
                try { localStorage.removeItem('aviso_almacenamiento_no_persistente'); } catch (e) {}
                const estado = await revisarAlmacenamientoPersistente({ haySync: false });
                const segunda = await revisarAlmacenamientoPersistente({ haySync: false });
                return { estado, avisos, segunda: !!segunda.avisado };
            }, JUZGADO);
            igual('almacenamiento: se pide que el navegador no borre los datos', r.estado.soportado, true);
            verificar('almacenamiento: si lo niega, se avisa de que puede borrarlos',
                r.avisos.some(([m]) => /puede borrar los datos/.test(m)), JSON.stringify(r.avisos));
            igual('almacenamiento: y no se repite el aviso cada vez', r.segunda, false);

            const conPermiso = await abrir(nube, {}, { persistencia: true });
            const r2 = await conPermiso.pagina.evaluate(async () => {
                const avisos = [];
                window.mostrarToast = (m, t) => avisos.push([m, t]);
                try { localStorage.removeItem('aviso_almacenamiento_no_persistente'); } catch (e) {}
                return { estado: await revisarAlmacenamientoPersistente({}), avisos };
            });
            igual('almacenamiento: si lo concede, no hay aviso', [r2.estado.persistente, r2.avisos.length], [true, 0]);
        }

        for (const d of abiertos) igual('datos: sin errores de JavaScript', d.errores, []);
    } finally {
        for (const d of abiertos) await d.ctx.close().catch(() => {});
    }
}

async function main() {
    verificar('la copia local de DOMPurify es la que pide la página',
        fs.readFileSync(path.join(RAIZ, 'index.html'), 'utf8').includes(`<script src="${URL_DOMPURIFY}"`),
        'index.html cambió la versión de DOMPurify: actualiza URL_DOMPURIFY y el workflow');
    const servidor = await servidorEstatico(PUERTO);
    const navegador = await abrirChromium();
    const contexto = await navegador.newContext({ acceptDownloads: true, viewport: { width: 1400, height: 900 } });
    const page = await contexto.newPage();

    const erroresPagina = [];
    page.on('pageerror', e => erroresPagina.push(e.message));

    try {
        await page.goto(`http://localhost:${PUERTO}/`, { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => typeof descargarTemplateExpedientes === 'function', { timeout: 15000 });
        await page.waitForTimeout(1200);

        // ---- Sección de Expedientes (TSJ) ----
        await page.evaluate(() => navegarA('expedientes'));
        await page.waitForTimeout(600);
        await probarBotonTemplate(page, 'TSJ', 0);

        // ---- Sección federal (PJF) ----
        await page.evaluate(() => navegarA('pjf'));
        await page.waitForTimeout(600);
        // Dentro de PJF hay pestañas; abrir la de expedientes
        await page.evaluate(() => {
            const tab = [...document.querySelectorAll('[onclick]')]
                .find(el => /pjf-tab-expedientes|cambiarTabPJF\('expedientes'\)/.test(el.getAttribute('onclick') || ''));
            if (tab) tab.click();
        });
        await page.waitForTimeout(600);
        await probarBotonTemplate(page, 'PJF', 2);

        // ---- Tribunales TSJ: su pestaña de expedientes lleva el mismo botón ----
        await page.evaluate(() => { navegarA('busqueda'); cambiarTabTSJ('expedientes'); });
        await page.waitForTimeout(600);
        await probarBotonTemplate(page, 'Tribunales TSJ', 1);
        await page.evaluate(() => cambiarTabTSJ('busqueda'));

        // ---- La descarga cumple lo que Safari y Firefox exigen ----
        // Chromium se traga un <a> suelto y un revoke inmediato, así que este
        // fallo no se ve mirando si descarga: hay que comprobar la mecánica.
        const mecanica = await page.evaluate(() => {
            const resultado = { enElDocumento: null, revocadoEnElActo: false, nombre: null };

            const clickOriginal = HTMLAnchorElement.prototype.click;
            const revokeOriginal = URL.revokeObjectURL;
            let urlUsada = null;

            HTMLAnchorElement.prototype.click = function () {
                if (this.download) {
                    resultado.enElDocumento = document.body.contains(this);
                    resultado.nombre = this.download;
                    urlUsada = this.href;
                }
                // No se llama al original: no queremos descargar de verdad aquí.
            };
            URL.revokeObjectURL = function (u) {
                if (u === urlUsada) resultado.revocadoEnElActo = true;
                return revokeOriginal.call(URL, u);
            };

            try {
                descargarArchivo('prueba.txt', 'hola', 'text/plain');
            } finally {
                HTMLAnchorElement.prototype.click = clickOriginal;
                URL.revokeObjectURL = revokeOriginal;
            }
            return resultado;
        });

        igual('descarga: el enlace está en el documento al pulsarlo',
            mecanica.enElDocumento, true);
        igual('descarga: la URL del blob no se revoca en el mismo turno',
            mecanica.revocadoEnElActo, false);
        igual('descarga: el enlace lleva el nombre del archivo', mecanica.nombre, 'prueba.txt');

        // ---- Ningún tooltip debe quedar sin colocar ----
        const sinColocar = await page.evaluate(() => {
            const malos = [];
            document.querySelectorAll('.tooltip-container').forEach((c, i) => {
                const t = c.querySelector('.tooltip-content');
                if (!t) return;
                const disparador = c.querySelector('.help-btn') || c.querySelector('button, a');
                if (!disparador) return;
                disparador.dispatchEvent(new MouseEvent('mouseenter', { bubbles: false }));
                if (!t.style.top || !t.style.left) {
                    malos.push(i + ': ' + (disparador.textContent || '').trim().slice(0, 30));
                }
            });
            return malos;
        });
        igual('todos los tooltips quedan colocados al hacer hover', sinColocar, []);

        // ---- Borrar todo debe vaciar TODOS los stores ----
        // El fallo original: se limpiaban 4 de 9, y los pendientes y las
        // búsquedas del IMPI sobrevivían a "eliminar todos los datos".
        page.on('dialog', d => d.accept());
        await page.evaluate(async () => {
            const carpetaId = await agregarCarpeta({ nombre: 'Caso de prueba', color: '#3b82f6' });
            const id = await crearExpedienteCore({
                numero: '1/2025', juzgado: 'JUZGADO PRIMERO CIVIL CANCUN',
                institucion: 'TSJ', carpetaId });
            await crearPendienteCore({ titulo: 'Tarea', expedienteId: id,
                fechaLimite: new Date(2026, 2, 15).toISOString() });
            await crearNotaCore({ titulo: 'Nota', expedienteId: id });
            await guardarConfig('email_destino', 'x@y.z');
            await new Promise(r => {
                const q = db.transaction(['sigaGuardadas'], 'readwrite')
                    .objectStore('sigaGuardadas').add({ query: 'nike', tool: 'impi' });
                q.onsuccess = () => r(); q.onerror = () => r();
            });
        });

        const contarStores = () => page.evaluate(async () => {
            const leer = (store) => new Promise(r => {
                const q = db.transaction([store], 'readonly').objectStore(store).getAll();
                q.onsuccess = () => r((q.result || []).length);
                q.onerror = () => r(0);
            });
            const out = {};
            for (const s of Array.from(db.objectStoreNames)) out[s] = await leer(s);
            return out;
        });

        const antes = await contarStores();
        verificar('borrar todo: había datos que borrar',
            Object.values(antes).some(n => n > 0), JSON.stringify(antes));
        verificar('borrar todo: había pendientes antes', antes.pendientes > 0, JSON.stringify(antes));
        verificar('borrar todo: había búsquedas del IMPI antes',
            antes.sigaGuardadas > 0, JSON.stringify(antes));

        await page.evaluate(() => eliminarTodosDatos());
        await page.waitForTimeout(2000);

        const despues = await contarStores();
        igual('borrar todo: no sobrevive nada en ningún store',
            Object.entries(despues).filter(([, n]) => n > 0), []);

        // ---- Selección múltiple en Pendientes ----
        await page.evaluate(async () => {
            const id = await crearExpedienteCore({
                numero: '9/2025', juzgado: 'JUZGADO PRIMERO CIVIL CANCUN', institucion: 'TSJ' });
            for (let i = 1; i <= 4; i++) {
                await crearPendienteCore({ titulo: 'Tarea ' + i, expedienteId: id,
                    fechaLimite: i === 1 ? new Date(2026, 2, 15).toISOString() : null });
            }
            navegarA('pendientes');
        });
        await page.waitForTimeout(800);

        igual('selección: la barra empieza oculta',
            await page.locator('#bulk-actions-pendientes').isVisible(), false);

        await page.click('#btn-toggle-seleccion-pendientes');
        await page.waitForTimeout(400);
        igual('selección: al activarla aparece la barra',
            await page.locator('#bulk-actions-pendientes').isVisible(), true);
        igual('selección: cada pendiente recibe su casilla',
            await page.locator('.pendiente-seleccion input').count(), 4);

        await page.click('#check-todos-pendientes');
        await page.waitForTimeout(300);
        igual('selección: "todos" marca los 4',
            (await page.locator('#conteo-seleccion-pendientes').textContent()).trim(), '4 seleccionados');

        await page.locator('.pendiente-seleccion input').first().uncheck();
        await page.waitForTimeout(300);
        igual('selección: al desmarcar uno quedan 3',
            (await page.locator('#conteo-seleccion-pendientes').textContent()).trim(), '3 seleccionados');
        igual('selección: la casilla de cabecera queda a medias',
            await page.locator('#check-todos-pendientes').evaluate(el => el.indeterminate), true);

        const eventosAntes = await page.evaluate(async () => (await obtenerEventos()).length);
        await page.click('button:has-text("Eliminar seleccionados")');
        await page.waitForTimeout(1500);

        igual('selección: quedan los pendientes no seleccionados',
            await page.evaluate(async () => (await obtenerPendientes()).length), 1);
        igual('selección: el modo se cierra al terminar',
            await page.locator('#bulk-actions-pendientes').isVisible(), false);
        verificar('selección: los eventos de los borrados se van con ellos',
            await page.evaluate(async () => (await obtenerEventos()).length) <= eventosAntes);

        // ---- La carpeta del expediente se exige desde el pendiente ----
        // El campo de carpeta se pinta al vuelo según el expediente elegido:
        // con el DOM simulado de las pruebas de Node eso no se ve, y un
        // selector que no llegue a existir pasaría por "no hace falta carpeta".
        const expSinCarpeta = await page.evaluate(async () =>
            (await obtenerExpedientes()).find(e => e.numero === '9/2025').id);

        await page.evaluate(() => navegarA('pendientes'));
        await page.waitForTimeout(600);
        igual('carpeta: el pendiente de un expediente sin carpeta lo avisa',
            await page.locator('.pendiente-carpeta.sin-carpeta').count() > 0, true);

        await page.evaluate((id) => mostrarFormularioPendiente(null, id), expSinCarpeta);
        await page.waitForTimeout(500);

        igual('carpeta: el campo aparece al haber expediente',
            await page.locator('#pendiente-carpeta-group').isVisible(), true);
        igual('carpeta: se marca obligatoria',
            (await page.locator('#pendiente-carpeta-obligatoria').textContent()).trim(), '*');

        await page.fill('#pendiente-titulo', 'Presentar promoción');
        await page.click('#modal-footer .btn-primary');
        await page.waitForTimeout(700);

        igual('carpeta: sin elegirla no se guarda el pendiente',
            await page.evaluate(async () => (await obtenerPendientes()).length), 1);
        igual('carpeta: el formulario sigue abierto para arreglarlo',
            await page.locator('#pendiente-carpeta-group').isVisible(), true);

        await page.selectOption('#pendiente-carpeta', '__nueva__');
        await page.waitForTimeout(300);
        igual('carpeta: "crear nueva" abre su campo',
            await page.locator('#pendiente-carpeta-nueva').isVisible(), true);
        await page.fill('#pendiente-carpeta-nueva', 'Caso desde el pendiente');
        await page.click('#modal-footer .btn-primary');
        await page.waitForTimeout(1200);

        const trasCarpeta = await page.evaluate(async (id) => ({
            pendientes: (await obtenerPendientes()).length,
            carpetas: (await obtenerCarpetas()).map(c => c.nombre),
            carpetaDelExpediente: (await obtenerExpediente(id)).carpetaId
        }), expSinCarpeta);

        igual('carpeta: con ella puesta, el pendiente se guarda', trasCarpeta.pendientes, 2);
        verificar('carpeta: la carpeta nueva se crea',
            trasCarpeta.carpetas.includes('Caso desde el pendiente'), JSON.stringify(trasCarpeta.carpetas));
        verificar('carpeta: el expediente queda etiquetado',
            trasCarpeta.carpetaDelExpediente != null, JSON.stringify(trasCarpeta));

        await page.waitForTimeout(400);
        igual('carpeta: ya no queda ningún aviso de "sin carpeta"',
            await page.locator('.pendiente-carpeta.sin-carpeta').count(), 0);
        igual('carpeta: la etiqueta se ve en la lista',
            await page.locator('.pendiente-carpeta:has-text("Caso desde el pendiente")').count() > 0, true);

        // Un pendiente general no tiene expediente al que ponerle carpeta, así
        // que no debe pedirla: es la mitad de la regla que se olvida.
        await page.evaluate(() => mostrarFormularioPendiente());
        await page.waitForTimeout(500);
        igual('carpeta: un pendiente general no la pide',
            await page.locator('#pendiente-carpeta-group').isVisible(), false);
        await page.fill('#pendiente-titulo', 'Llamar al cliente');
        await page.click('#modal-footer .btn-primary');
        await page.waitForTimeout(1000);
        igual('carpeta: el pendiente general se guarda sin ella',
            await page.evaluate(async () => (await obtenerPendientes()).length), 3);

        // ---- Botón flotante de mejoras y fallos ----
        // Vive fuera de las secciones para estar en todas; eso solo se puede
        // comprobar navegando de verdad, y hay otro flotante (el micrófono)
        // con el que no debe chocar.
        const seccionesFAB = ['inicio', 'expedientes', 'calendario', 'pendientes',
                              'notas', 'busqueda', 'pjf', 'config'];
        const sinBoton = [];
        for (const seccion of seccionesFAB) {
            await page.evaluate(s => navegarA(s), seccion);
            await page.waitForTimeout(200);
            if (!(await page.locator('#fab-feedback').isVisible().catch(() => false))) {
                sinBoton.push(seccion);
            }
        }
        igual('feedback: el botón se ve en todas las secciones', sinBoton, []);

        const cajaFB = await page.locator('#fab-feedback').boundingBox().catch(() => null);
        const cajaVoz = await page.locator('#voz-fab').boundingBox().catch(() => null);
        verificar('feedback: no se solapa con el micrófono del asistente',
            !seSolapan(cajaFB, cajaVoz),
            `feedback ${JSON.stringify(cajaFB)} vs voz ${JSON.stringify(cajaVoz)}`);
        verificar('feedback: queda dentro de la pantalla',
            !!cajaFB && cajaFB.y >= 0 && cajaFB.x >= 0, JSON.stringify(cajaFB));

        // Un solo formulario para las dos cosas: se abre en "mejora" y se
        // puede cambiar sin perder lo escrito.
        await page.click('#fab-feedback');
        await page.waitForTimeout(500);
        igual('feedback: abre como sugerencia de mejora',
            (await page.locator('#modal-titulo').textContent()).trim(), 'Sugerir una mejora');

        await page.fill('#reporte-descripcion', 'texto que no se debe perder');
        await page.click('.reporte-tipo-btn[data-tipo="problema"]');
        await page.waitForTimeout(300);
        igual('feedback: cambia a reporte de problema',
            (await page.locator('#modal-titulo').textContent()).trim(), 'Reportar un problema');
        igual('feedback: cambiar de tipo no borra lo escrito',
            await page.inputValue('#reporte-descripcion'), 'texto que no se debe perder');

        const contextoFB = await page.locator('#modal-body pre').textContent();
        verificar('feedback: adjunta la sección donde estaba el usuario',
            /Sección abierta:/.test(contextoFB), contextoFB.slice(0, 120));
        verificar('feedback: adjunta si la licencia es premium o gratuita',
            /Licencia:/.test(contextoFB), contextoFB.slice(0, 120));
        verificar('feedback: adjunta cuántos registros hay',
            /Registros:/.test(contextoFB), contextoFB.slice(0, 200));

        await page.evaluate(() => cerrarModal());
        await page.waitForTimeout(300);

        // ---- Anuncio de edictos ----
        // El sanitizador de anuncios convierte en "#" todo lo que no empiece
        // por http, así que un enlace mal formado se pierde en silencio.
        const anuncio = await page.evaluate(() => {
            const ad = ANUNCIOS_CONFIG.find(a => a.id === 'edictos');
            if (!ad) return null;
            const contenedor = document.querySelector('#page-expedientes .ad-banner');
            if (contenedor) {
                contenedor.style.display = 'block';
                contenedor.querySelector('.ad-body').innerHTML = generarHTMLAnuncio(ad);
            }
            const a = document.querySelector('#page-expedientes .ad-detallado');
            return a ? { href: a.getAttribute('href'), target: a.getAttribute('target'),
                         rel: a.getAttribute('rel'),
                         titulo: (a.querySelector('.ad-titulo') || {}).textContent || '',
                         llamada: (a.querySelector('.ad-llamada') || {}).textContent || '' } : null;
        });

        verificar('anuncio: el de edictos está configurado y se pinta', !!anuncio);
        if (anuncio) {
            verificar('anuncio: enlaza a WhatsApp con el número correcto',
                anuncio.href.startsWith('https://wa.me/529981399930?text='), anuncio.href);
            verificar('anuncio: el enlace no lo descarta el sanitizador',
                anuncio.href !== '#', anuncio.href);
            igual('anuncio: se abre en otra pestaña', anuncio.target, '_blank');
            verificar('anuncio: sin dejar acceso a la ventana de origen',
                /noopener/.test(anuncio.rel || ''), anuncio.rel);
            verificar('anuncio: tiene titular', anuncio.titulo.includes('Edictos'), anuncio.titulo);
            verificar('anuncio: y llamada a la acción',
                anuncio.llamada.includes('WhatsApp'), anuncio.llamada);
        }

        // ---- ...y que además se vea ----
        // La comprobación de arriba pinta el anuncio a mano, así que pasaba
        // aunque en la página no saliera nunca: el reparto sorteaba entre los
        // cuatro anuncios por igual y el de pago caía una de cada cuatro veces.
        // Esto ejecuta el reparto de verdad y mira lo que queda en pantalla.
        // Los destacados (edictos y la invitación a asociarse) se turnan: en
        // un turno salen unos, en el siguiente los otros, y entre los dos
        // turnos el de edictos ocupa todos los huecos destacados.
        const reparto = await page.evaluate(() => {
            const contar = () => {
                mostrarAnuncios();
                const cuerpos = [...document.querySelectorAll('.ad-banner .ad-body')];
                return {
                    huecos: cuerpos.length,
                    conEdictos: cuerpos.filter(b => /Edictos/.test(b.textContent)).length,
                    conSocio: cuerpos.filter(b => /asociarte/.test(b.textContent)).length,
                    conRelleno: cuerpos.filter(b => /anunciarte aquí|Espacio/.test(b.textContent)).length
                };
            };
            const turno = _turnoAnuncio;
            const uno = contar();
            _turnoAnuncio++;
            const otro = contar();
            _turnoAnuncio = turno;
            mostrarAnuncios();
            return { uno, otro };
        });
        const { uno, otro } = reparto;

        verificar('anuncio: hay huecos de anuncio en la página', uno.huecos > 0,
            JSON.stringify(reparto));
        verificar('anuncio: el reparto real lo saca en pantalla, no una vez de cada cuatro',
            Math.max(uno.conEdictos, otro.conEdictos) >= uno.huecos - 1, JSON.stringify(reparto));
        verificar('anuncio: y en el turno siguiente sale la invitación a asociarse',
            Math.max(uno.conSocio, otro.conSocio) >= uno.huecos - 1 &&
            Math.min(uno.conEdictos, otro.conEdictos) === 0, JSON.stringify(reparto));
        verificar('anuncio: queda un hueco para la invitación a anunciarse',
            uno.conRelleno >= 1 && otro.conRelleno >= 1, JSON.stringify(reparto));

        // Y no depende de la suerte: diez repartos seguidos, siempre igual.
        const constante = await page.evaluate(() => {
            const cuenta = [];
            for (let i = 0; i < 10; i++) {
                mostrarAnuncios();
                cuenta.push([...document.querySelectorAll('.ad-banner .ad-body')]
                    .filter(b => /Edictos/.test(b.textContent)).length);
            }
            return cuenta;
        });
        igual('anuncio: sale siempre, no según el sorteo',
            [...new Set(constante)].length, 1);

        // ---- El anuncio cubre también Yucatán ----
        const cobertura = await page.evaluate(() => {
            const ad = ANUNCIOS_CONFIG.find(a => a.id === 'edictos');
            return { titulo: ad.titulo, contenido: ad.contenido, enlace: ad.enlace };
        });
        verificar('anuncio: el titular nombra los dos estados',
            /Quintana Roo/.test(cobertura.titulo) && /Yucatán/.test(cobertura.titulo), cobertura.titulo);
        verificar('anuncio: el texto también lo dice', /Yucatán/.test(cobertura.contenido), cobertura.contenido);
        verificar('anuncio: y el mensaje de WhatsApp que se manda',
            /Yucat%C3%A1n/.test(cobertura.enlace), cobertura.enlace);

        // ---- Detalle de un expediente ----
        // Pulsar la tarjeta tiene que reunir en un sitio los pendientes y las
        // fechas del expediente, que antes había que ir a buscar a dos
        // pantallas distintas.
        await page.evaluate(async () => {
            const id = await crearExpedienteCore({
                numero: '77/2026', juzgado: 'JUZGADO PRIMERO CIVIL CANCUN', institucion: 'TSJ',
                actor: 'Pérez', demandado: 'García', comentario: 'Contestación presentada' });
            await crearPendienteCore({ titulo: 'Presentar pruebas', expedienteId: id,
                fechaLimite: new Date(2027, 4, 10).toISOString(), prioridad: 'alta' });
            await crearPendienteCore({ titulo: 'Ya hecho', expedienteId: id });
            await crearEventoCore({ titulo: 'Audiencia de ley', tipo: 'audiencia',
                fechaInicio: new Date(2027, 4, 20, 10, 0).toISOString(), expedienteId: id });
            // Otro expediente con sus cosas: no deben aparecer en el detalle del primero.
            const otro = await crearExpedienteCore({
                numero: '88/2026', juzgado: 'JUZGADO PRIMERO CIVIL CANCUN', institucion: 'TSJ' });
            await crearPendienteCore({ titulo: 'De otro expediente', expedienteId: otro });
            await crearEventoCore({ titulo: 'Audiencia ajena', tipo: 'audiencia',
                fechaInicio: new Date(2027, 5, 1).toISOString(), expedienteId: otro });
            navegarA('expedientes');
        });
        await page.waitForTimeout(900);

        await page.locator('.expediente-card', { hasText: '77/2026' }).first().click();
        await page.waitForTimeout(700);

        const detalle = await page.evaluate(() => {
            const cuerpo = document.getElementById('modal-body');
            return {
                abierto: document.getElementById('modal-overlay').classList.contains('active'),
                titulo: document.getElementById('modal-titulo').textContent,
                texto: cuerpo.textContent,
                pendientes: cuerpo.querySelectorAll('.detalle-bloque')[1].querySelectorAll('.detalle-item').length,
                eventos: cuerpo.querySelectorAll('.detalle-bloque')[2].querySelectorAll('.detalle-item').length
            };
        });

        igual('detalle: pulsar la tarjeta abre el detalle', detalle.abierto, true);
        igual('detalle: con el número del expediente por título', detalle.titulo, '77/2026');
        verificar('detalle: muestra actor y demandado',
            /Pérez/.test(detalle.texto) && /García/.test(detalle.texto));
        igual('detalle: lista sus dos pendientes', detalle.pendientes, 2);
        igual('detalle: y su fecha del calendario', detalle.eventos, 1);
        verificar('detalle: nombra el pendiente', /Presentar pruebas/.test(detalle.texto));
        verificar('detalle: y la audiencia', /Audiencia de ley/.test(detalle.texto));
        verificar('detalle: sin colar lo de otro expediente',
            !/De otro expediente/.test(detalle.texto) && !/Audiencia ajena/.test(detalle.texto),
            detalle.texto.slice(0, 200));

        await page.evaluate(() => cerrarModal());
        await page.waitForTimeout(300);

        // Pulsar un botón de la tarjeta hace lo del botón y NADA más: si el
        // detalle se abriera también, cada botón tendría dos efectos.
        const guardas = await page.evaluate(() => {
            const original = verDetalleExpediente;
            let llamadas = 0;
            window.verDetalleExpediente = () => { llamadas++; };

            const tarjeta = [...document.querySelectorAll('.expediente-card')]
                .find(c => c.textContent.includes('77/2026'));
            window.getSelection().removeAllRanges();

            // Se llama a la guarda directamente. Un clic real no probaría nada:
            // los botones de hoy frenan la propagación por su cuenta, así que
            // el detalle no se abriría aunque la guarda no existiese — y el día
            // que se añada un botón que no la frene, esto lo cubre.
            _clicEnTarjetaExpediente(
                { target: tarjeta.querySelector('button[title="Ver pendientes"]'), currentTarget: tarjeta }, 1);
            const trasBoton = llamadas;

            _clicEnTarjetaExpediente(
                { target: tarjeta.querySelector('.expediente-titulo'), currentTarget: tarjeta }, 1);
            const trasCuerpo = llamadas;

            window.verDetalleExpediente = original;
            return { trasBoton, trasCuerpo };
        });

        igual('detalle: pulsar un botón de la tarjeta no abre además el detalle',
            guardas.trasBoton, 0);
        igual('detalle: pulsar el cuerpo de la tarjeta sí lo abre',
            guardas.trasCuerpo, 1);

        await page.evaluate(() => cerrarModal());
        await page.waitForTimeout(300);

        // Editar desde el detalle abierto en el inicio (lo que sale al buscar):
        // el formulario vive en Expedientes, y se llenaba oculto. El modal se
        // cerraba y en el iPhone parecía que Editar no hacía nada.
        await page.evaluate(async () => {
            navegarA('inicio');
            const id = (await obtenerExpedientes()).find(e => e.numero === '77/2026').id;
            await verDetalleExpediente(id);
        });
        await page.waitForTimeout(400);
        await page.click('#modal-footer button:has-text("Editar")');
        await page.waitForTimeout(500);
        const edicion = await page.evaluate(() => ({
            pagina: document.querySelector('.page.active')?.id,
            formularioVisible: document.getElementById('form-expediente').offsetParent !== null,
            valor: document.getElementById('expediente-valor').value
        }));
        igual('editar desde el inicio: lleva a Expedientes', edicion.pagina, 'page-expedientes');
        igual('editar desde el inicio: el formulario se ve', edicion.formularioVisible, true);
        igual('editar desde el inicio: con el expediente cargado', edicion.valor, '77/2026');
        await page.evaluate(() => cerrarFormularioExpediente());

        // ---- Reporte de errores ----
        await page.evaluate(() => navegarA('config'));
        await page.waitForTimeout(500);
        await page.click('#page-config button:has-text("Reportar")');
        await page.waitForTimeout(600);

        const formulario = await page.evaluate(() => {
            const cuerpo = document.getElementById('modal-body');
            return {
                hayTextarea: !!document.getElementById('reporte-descripcion'),
                obligatorio: document.getElementById('reporte-descripcion')?.required,
                contexto: document.getElementById('form-reporte-bug')?.dataset.contexto || '',
                muestraLoQueEnvia: /datos técnicos/i.test(cuerpo.textContent)
            };
        });

        igual('reporte: el botón abre el formulario', formulario.hayTextarea, true);
        igual('reporte: la descripción es obligatoria', formulario.obligatorio, true);
        igual('reporte: se enseña lo que se va a mandar', formulario.muestraLoQueEnvia, true);
        verificar('reporte: el contexto lleva navegador y versión',
            /Navegador:/.test(formulario.contexto) && /Versión:/.test(formulario.contexto),
            formulario.contexto);
        verificar('reporte: y cuántos registros hay',
            /expedientes=\d+/.test(formulario.contexto), formulario.contexto);

        // Lo importante: el contexto NO puede llevar datos de los expedientes.
        // Son asuntos de clientes y no tienen por qué salir del navegador.
        verificar('reporte: sin números de expediente ni nombres de las partes',
            !/77\/2026/.test(formulario.contexto) && !/Pérez/.test(formulario.contexto) &&
            !/Presentar pruebas/.test(formulario.contexto) && !/CANCUN/.test(formulario.contexto),
            formulario.contexto);

        // Se envía sin llegar a Google: se intercepta y se mira qué manda.
        const envio = await page.evaluate(async () => {
            const original = window.fetch;
            let capturado = null;
            window.fetch = (url, opciones) => {
                capturado = { url, cuerpo: JSON.parse(opciones.body) };
                return Promise.resolve(new Response('{"success":true}', { status: 200 }));
            };
            document.getElementById('reporte-descripcion').value = 'El botón X no responde';
            document.getElementById('reporte-contacto').value = 'yo@ejemplo.mx';
            try {
                await enviarReporteBug(new Event('submit'));
            } finally {
                window.fetch = original;
            }
            return { capturado, cerrado: !document.getElementById('modal-overlay').classList.contains('active') };
        });

        verificar('reporte: se envía al script de Apps Script',
            /script\.google\.com/.test(envio.capturado?.url || ''), envio.capturado?.url);
        igual('reporte: con la acción correcta', envio.capturado?.cuerpo.action, 'reportar_bug');
        verificar('reporte: y el texto que se escribió',
            (envio.capturado?.cuerpo.descripcion || '').includes('El botón X no responde'),
            envio.capturado?.cuerpo.descripcion);
        // El tipo va marcado dentro del texto: así se distingue una mejora de
        // un fallo en la hoja sin volver a desplegar el Apps Script.
        verificar('reporte: el texto dice de qué tipo es',
            /^\[(PROBLEMA|MEJORA)\] /.test(envio.capturado?.cuerpo.descripcion || ''),
            envio.capturado?.cuerpo.descripcion);
        igual('reporte: y el tipo viaja también en su propio campo',
            envio.capturado?.cuerpo.tipo, 'problema');
        igual('reporte: con el correo de contacto', envio.capturado?.cuerpo.contacto, 'yo@ejemplo.mx');
        igual('reporte: al enviar se cierra el formulario', envio.cerrado, true);

        // Si falla el envío, el texto no se pierde.
        await page.evaluate(() => mostrarModalReporteBug());
        await page.waitForTimeout(500);
        const respaldo = await page.evaluate(async () => {
            const original = window.fetch;
            window.fetch = () => Promise.reject(new TypeError('Failed to fetch'));
            document.getElementById('reporte-descripcion').value = 'no hay red';
            try { await enviarReporteBug(new Event('submit')); } finally { window.fetch = original; }
            const campo = document.getElementById('reporte-respaldo');
            const enlace = document.querySelector('#modal-footer a[href^="mailto:"]');
            return { texto: campo ? campo.value : null, destino: enlace ? enlace.getAttribute('href') : null };
        });

        verificar('reporte: si falla el envío, el texto sigue ahí',
            /no hay red/.test(respaldo.texto || ''), respaldo.texto);
        verificar('reporte: y se ofrece mandarlo al correo de soporte',
            (respaldo.destino || '').startsWith('mailto:jorge_clemente@empirica.mx'), respaldo.destino);

        await page.evaluate(() => cerrarModal());

        // ---- Capa de IA (Gemini) ----
        // Todo con la red simulada: no se llama a Google en una prueba.
        const ia = await page.evaluate(async () => {
            const resultados = {};

            // Traducción del historial: Gemini llama "model" a lo que la API
            // de Groq llamaba "assistant".
            const contenidos = _contenidosGemini(null, { historial: [
                { role: 'user', content: 'hola' },
                { role: 'assistant', content: 'qué tal' }
            ]});
            resultados.roles = contenidos.map(c => c.role);
            resultados.textos = contenidos.map(c => c.parts[0].text);

            // Al tener que elegir solos, Flash antes que Pro.
            resultados.elegido = _elegirModelo(['gemini-9.9-pro', 'gemini-9.9-flash']);
            resultados.elegidoSinFlash = _elegirModelo(['gemini-9.9-pro']);
            // Del más nuevo al más viejo, las estables antes que las de prueba,
            // y nada de voz ni imágenes.
            resultados.elegidoNuevo = _elegirModelo(['gemini-2.0-flash', 'gemini-3.8-flash-preview-tts', 'gemini-3.8-flash', 'gemini-3.9-flash-preview', 'gemini-2.5-flash']);
            resultados.reconoceRetirado = _esModeloInexistente('This model models/gemini-2.5-flash is no longer available to new users.');

            // El mensaje exacto que dio el fallo que rompió el asistente.
            resultados.reconoceGroq = _esModeloInexistente(
                'The model `llama-3.3-70b-versatile` does not exist or you do not have access to it.');
            resultados.reconoceGemini = _esModeloInexistente(
                'models/gemini-2.5-flash is not found for API version v1beta');
            resultados.noConfundeOtros = _esModeloInexistente('Quota exceeded for this project');

            // JSON con los adornos que suelen venir alrededor.
            resultados.json = _extraerJSON('```json\n{"a":1}\n```');

            return resultados;
        });

        igual('ia: el historial se traduce a los roles de Gemini', ia.roles, ['user', 'model']);
        igual('ia: sin perder el texto', ia.textos, ['hola', 'qué tal']);
        igual('ia: se prefiere Flash sobre Pro', ia.elegido, 'gemini-9.9-flash');
        igual('ia: pero se coge Pro si es lo único', ia.elegidoSinFlash, 'gemini-9.9-pro');
        igual('ia: entre los Flash, el estable más nuevo (ni voz ni versiones de prueba)', ia.elegidoNuevo, 'gemini-3.8-flash');
        igual('ia: reconoce el modelo que Google ya no da a claves nuevas', ia.reconoceRetirado, true);
        igual('ia: reconoce el error que rompió el asistente', ia.reconoceGroq, true);
        igual('ia: y el equivalente de Gemini', ia.reconoceGemini, true);
        igual('ia: sin confundirlo con otros errores', ia.noConfundeOtros, false);
        igual('ia: extrae el JSON de entre los adornos', ia.json, { a: 1 });

        // La petición que se manda de verdad.
        const peticion = await page.evaluate(async () => {
            await guardarConfig('ia_api_key', 'CLAVE-DE-PRUEBA');
            await guardarConfig('ia_modelo', 'gemini-de-prueba');

            const original = window.fetch;
            let capturada = null;
            window.fetch = (url, opciones) => {
                capturada = { url, cuerpo: JSON.parse(opciones.body), cabeceras: opciones.headers };
                return Promise.resolve(new Response(JSON.stringify({
                    candidates: [{ content: { parts: [{ text: 'OK' }] } }]
                }), { status: 200 }));
            };
            let texto;
            try { texto = await llamarIA('hola', { sistema: 'eres útil' }); }
            finally { window.fetch = original; }
            return { capturada, texto };
        });

        verificar('ia: llama al modelo configurado',
            /models\/gemini-de-prueba:generateContent/.test(peticion.capturada.url), peticion.capturada.url);
        igual('ia: la clave viaja en la cabecera',
            peticion.capturada.cabeceras['x-goog-api-key'], 'CLAVE-DE-PRUEBA');
        verificar('ia: y NUNCA en la url, que acaba en historiales y registros',
            !/CLAVE-DE-PRUEBA/.test(peticion.capturada.url), peticion.capturada.url);
        igual('ia: el prompt de sistema va aparte, no como un turno más',
            peticion.capturada.cuerpo.systemInstruction.parts[0].text, 'eres útil');
        igual('ia: y devuelve el texto del modelo', peticion.texto, 'OK');

        // ---- Lo que rompió el asistente no puede volver a romperlo ----
        // Si el proveedor retira el modelo guardado, la app busca uno vivo,
        // lo guarda y sigue, sin que nadie tenga que tocar el código.
        const recuperacion = await page.evaluate(async () => {
            await guardarConfig('ia_modelo', 'modelo-retirado');

            const original = window.fetch;
            const urls = [];
            window.fetch = (url, opciones) => {
                urls.push(url);
                if (/\/models\?/.test(url)) {
                    return Promise.resolve(new Response(JSON.stringify({ models: [
                        { name: 'models/gemini-nuevo-pro', supportedGenerationMethods: ['generateContent'] },
                        { name: 'models/gemini-nuevo-flash', supportedGenerationMethods: ['generateContent'] },
                        { name: 'models/solo-embeddings', supportedGenerationMethods: ['embedContent'] }
                    ]}), { status: 200 }));
                }
                if (/modelo-retirado/.test(url)) {
                    // 404 con el cuerpo vacío: así llegó el que dejó al
                    // asistente sin recuperarse. Fiarse solo del texto del
                    // mensaje no bastaba.
                    return Promise.resolve(new Response('', { status: 404 }));
                }
                return Promise.resolve(new Response(JSON.stringify({
                    candidates: [{ content: { parts: [{ text: 'respuesta buena' }] } }]
                }), { status: 200 }));
            };

            let texto, error = null;
            try { texto = await llamarIA('hola'); }
            catch (e) { error = e.message; }
            finally { window.fetch = original; }

            return { texto, error, urls, guardado: await obtenerConfig('ia_modelo') };
        });

        igual('ia: si retiran el modelo, la respuesta llega igual',
            recuperacion.texto, 'respuesta buena');
        verificar('ia: preguntando a la API qué modelos quedan',
            recuperacion.urls.some(u => /\/models\?/.test(u)), JSON.stringify(recuperacion.urls));
        igual('ia: se queda con uno que existe y descarta el de embeddings',
            recuperacion.guardado, 'gemini-nuevo-flash');
        igual('ia: sin dar error al usuario', recuperacion.error, null);

        // Google sigue listando modelos que ya no deja usar: si el primero
        // también falla, se prueba el siguiente.
        const segundaOpcion = await page.evaluate(async () => {
            await guardarConfig('ia_modelo', 'gemini-2.5-flash');
            const original = window.fetch;
            const intentos = [];
            window.fetch = (url) => {
                if (/\/models\?/.test(url)) {
                    return Promise.resolve(new Response(JSON.stringify({ models: [
                        { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] },
                        { name: 'models/gemini-9.0-flash', supportedGenerationMethods: ['generateContent'] },
                        { name: 'models/gemini-8.0-flash', supportedGenerationMethods: ['generateContent'] }
                    ]}), { status: 200 }));
                }
                const m = /models\/([^:]+):generateContent/.exec(url);
                if (m) intentos.push(m[1]);
                if (/gemini-2\.5-flash|gemini-9\.0-flash/.test(url)) {
                    return Promise.resolve(new Response(JSON.stringify({ error: { message: 'This model is no longer available to new users.' } }), { status: 404 }));
                }
                return Promise.resolve(new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'con el de respaldo' }] } }] }), { status: 200 }));
            };
            let texto, error = null;
            try { texto = await llamarIA('hola'); } catch (e) { error = e.message; } finally { window.fetch = original; }
            return { texto, error, intentos, guardado: await obtenerConfig('ia_modelo') };
        });
        igual('ia: si el primer reemplazo tampoco sirve, prueba el siguiente', segundaOpcion.texto, 'con el de respaldo');
        igual('ia: en orden y sin repetir el que falló', segundaOpcion.intentos, ['gemini-2.5-flash', 'gemini-9.0-flash', 'gemini-8.0-flash']);
        igual('ia: y guarda el que respondió', segundaOpcion.guardado, 'gemini-8.0-flash');

        // "Probar conexión" no debe guardar nada.
        const prueba = await page.evaluate(async () => {
            await guardarConfig('ia_api_key', 'LA-GUARDADA');
            await guardarConfig('ia_modelo', 'EL-GUARDADO');
            document.getElementById('ia-api-key').value = 'ESCRITA-EN-PANTALLA';
            const select = document.getElementById('ia-modelo');
            select.add(new Option('ESCRITO-EN-PANTALLA', 'ESCRITO-EN-PANTALLA'));
            select.value = 'ESCRITO-EN-PANTALLA';

            const original = window.fetch;
            let urlUsada = null, cabecerasUsadas = null;
            window.fetch = (url, opciones) => {
                urlUsada = url;
                cabecerasUsadas = (opciones || {}).headers || {};
                return Promise.resolve(new Response(JSON.stringify({
                    candidates: [{ content: { parts: [{ text: 'OK' }] } }]
                }), { status: 200 }));
            };
            try { await probarIA(); } finally { window.fetch = original; }

            return { urlUsada, cabecerasUsadas,
                     key: await obtenerConfig('ia_api_key'),
                     modelo: await obtenerConfig('ia_modelo') };
        });

        verificar('ia: probar usa el modelo escrito en pantalla',
            /ESCRITO-EN-PANTALLA/.test(prueba.urlUsada), prueba.urlUsada);
        igual('ia: y la clave escrita en pantalla',
            prueba.cabecerasUsadas['x-goog-api-key'], 'ESCRITA-EN-PANTALLA');
        igual('ia: probar no pisa la clave guardada', prueba.key, 'LA-GUARDADA');

        // Una clave rechazada tiene que decirse como lo que es, no como
        // "modelo no encontrado": son dos problemas con arreglos distintos.
        const claveMala = await page.evaluate(async () => {
            const original = window.fetch;
            window.fetch = () => Promise.resolve(new Response(JSON.stringify({
                error: { message: 'ACCESS_TOKEN_TYPE_UNSUPPORTED' } }), { status: 401 }));
            let mensaje = null;
            try { await listarModelosIA('CLAVE-QUE-NO-VALE'); }
            catch (e) { mensaje = e.message; }
            finally { window.fetch = original; }
            return mensaje;
        });

        verificar('ia: una clave rechazada dice que el problema es la clave',
            /clave no fue aceptada/.test(claveMala || ''), claveMala);
        verificar('ia: y dónde se saca una buena',
            /aistudio\.google\.com/.test(claveMala || ''), claveMala);
        igual('ia: ni el modelo guardado', prueba.modelo, 'EL-GUARDADO');

        // ---- Enlaces #expedientes/<id> ----
        // El aviso "no está visible en la lista actual (¿archivado o en otra
        // vista?)" salía en cada arranque: el hash se quedaba en la url y el
        // enlace roto se volvía a disparar para siempre.
        await page.evaluate(() => navegarA('expedientes'));
        await page.waitForTimeout(500);

        const enlaceRoto = await page.evaluate(async () => {
            history.replaceState(null, '', '#expedientes/999999');
            const avisos = [];
            const originalToast = window.mostrarToast;
            window.mostrarToast = (m, t) => avisos.push({ m, t });
            try { await mostrarExpediente(999999); } finally { window.mostrarToast = originalToast; }
            return { avisos, hash: location.hash };
        });

        verificar('enlace: uno a un expediente inexistente lo dice claro',
            /ya no existe/.test(enlaceRoto.avisos[0]?.m || ''), JSON.stringify(enlaceRoto.avisos));
        verificar('enlace: sin encogerse de hombros con "¿archivado o en otra vista?"',
            !/otra vista/.test(enlaceRoto.avisos[0]?.m || ''), enlaceRoto.avisos[0]?.m);
        igual('enlace: y se olvida, para no repetirse en cada arranque',
            enlaceRoto.hash, '');

        // Uno archivado: existe, así que se abre su detalle en vez de dejarlo
        // en un aviso que no lleva a ningún sitio.
        const enlaceArchivado = await page.evaluate(async () => {
            const id = await crearExpedienteCore({
                numero: '55/2026', juzgado: 'JUZGADO PRIMERO CIVIL CANCUN', institucion: 'TSJ' });
            await archivarExpedienteDB(id, true, 'concluido', 'Archivo 2026');
            await cargarExpedientes();
            await new Promise(r => setTimeout(r, 400));

            history.replaceState(null, '', '#expedientes/' + id);
            const avisos = [];
            const originalToast = window.mostrarToast;
            window.mostrarToast = (m, t) => avisos.push({ m, t });
            try { await mostrarExpediente(id); } finally { window.mostrarToast = originalToast; }

            return {
                avisos,
                hash: location.hash,
                detalleAbierto: document.getElementById('modal-overlay').classList.contains('active'),
                tituloDetalle: document.getElementById('modal-titulo').textContent
            };
        });

        verificar('enlace: uno archivado dice que está archivado',
            /archivado/.test(enlaceArchivado.avisos[0]?.m || ''), JSON.stringify(enlaceArchivado.avisos));
        igual('enlace: y abre su detalle igualmente', enlaceArchivado.detalleAbierto, true);
        igual('enlace: con el expediente correcto', enlaceArchivado.tituloDetalle, '55/2026');
        igual('enlace: el hash tampoco se queda', enlaceArchivado.hash, '');

        await page.evaluate(() => cerrarModal());
        await page.waitForTimeout(300);

        // Uno que sí está en la lista: se resalta y el enlace SÍ se conserva,
        // que para eso está —compartirlo o recargarlo.
        const enlaceBueno = await page.evaluate(async () => {
            const tarjeta = [...document.querySelectorAll('#page-expedientes .expediente-card')]
                .find(c => c.textContent.includes('77/2026'));
            const id = parseInt(tarjeta.dataset.id);
            await mostrarExpediente(id);
            return {
                hash: location.hash,
                resaltado: tarjeta.classList.contains('expediente-destacado'),
                esperado: '#expedientes/' + id
            };
        });

        igual('enlace: uno que sí está en la lista se resalta', enlaceBueno.resaltado, true);
        igual('enlace: y se conserva para poder compartirlo',
            enlaceBueno.hash, enlaceBueno.esperado);

        await page.evaluate(() => { history.replaceState(null, '', location.pathname); });

        // ---- Los pendientes no van al calendario ----
        // El calendario es para las audiencias y las citas. Un pendiente con
        // fecha y hora la conserva (el <input type="datetime-local"> siempre
        // devuelve hora; 00:00 es el día completo), pero no se agenda.
        await page.evaluate(() => navegarA('pendientes'));
        await page.waitForTimeout(400);
        await page.evaluate(() => mostrarFormularioPendiente());
        await page.waitForTimeout(400);
        const ayudaPendiente = await page.textContent('#pendiente-form');
        await page.fill('#pendiente-titulo', 'Pendiente con hora');
        await page.fill('#pendiente-fecha', '2027-06-15T11:45');
        await page.evaluate(() => document.getElementById('pendiente-form').requestSubmit());
        await page.waitForTimeout(700);
        await page.evaluate(() => mostrarFormularioPendiente());
        await page.waitForTimeout(400);
        await page.fill('#pendiente-titulo', 'Vence el plazo');
        await page.fill('#pendiente-fecha', '2027-06-16T00:00');
        await page.evaluate(() => document.getElementById('pendiente-form').requestSubmit());
        await page.waitForTimeout(700);

        const delFormulario = await page.evaluate(async () => {
            const eventos = await obtenerEventos();
            const ver = async (titulo) => {
                const p = (await obtenerPendientes()).find(x => x.titulo === titulo);
                if (!p) return null;
                const f = new Date(p.fechaLimite);
                return { hora: [f.getHours(), f.getMinutes()], todoElDia: p.todoElDia, eventoId: p.eventoId,
                    enCalendario: eventos.some(e => e.titulo === titulo) };
            };
            return { conHora: await ver('Pendiente con hora'), sinHora: await ver('Vence el plazo') };
        });
        verificar('pendiente: el formulario explica que no va al calendario',
            /no se agendan en el calendario/.test(ayudaPendiente), ayudaPendiente);
        igual('pendiente con hora: se guarda a las 11:45, no como día completo',
            delFormulario.conHora && [delFormulario.conHora.hora, delFormulario.conHora.todoElDia], [[11, 45], false]);
        igual('pendiente sin hora: cuenta como el día completo', delFormulario.sinHora && delFormulario.sinHora.todoElDia, true);
        igual('pendientes: ninguno llega al calendario',
            [delFormulario.conHora, delFormulario.sinHora].map(x => x && [x.enCalendario, x.eventoId]), [[false, null], [false, null]]);

        // ---- Lo que ya estaba agendado sale del calendario al abrir la app ----
        // Pendientes que una versión anterior agendó: al abrir la app se
        // quitan del calendario (siguen en Pendientes) y se avisa. En un
        // navegador aparte, sin la sincronización que configuraron las pruebas
        // anteriores: la sincronización también limpia (sin aviso) y podría
        // adelantarse al arranque.
        const ctxLimpio = await navegador.newContext({ viewport: { width: 1280, height: 800 } });
        try {
            const sembrar = await ctxLimpio.newPage();
            sembrar.on('pageerror', e => erroresPagina.push(e.message));
            await sembrar.goto(`http://localhost:${PUERTO}/`, { waitUntil: 'domcontentloaded' });
            await sembrar.waitForFunction(() => typeof agregarPendiente === 'function' && typeof db !== 'undefined' && !!db, { timeout: 15000 });
            await sembrar.waitForTimeout(1500);
            await sembrar.evaluate(async () => {
                const idP = await agregarPendiente({ titulo: 'Agendado por una versión anterior',
                    fechaLimite: new Date(2027, 6, 8).toISOString(), completado: false, eventoId: null });
                const idE = await agregarEvento({ titulo: 'Agendado por una versión anterior', tipo: 'recordatorio',
                    fechaInicio: new Date(2027, 6, 8).toISOString(), todoElDia: true,
                    descripcion: 'Pendiente del expediente.', pendienteId: idP, alerta: true });
                await actualizarPendiente(idP, { eventoId: idE });
                await agregarEvento({ titulo: 'Restaurado sin vínculo', tipo: 'recordatorio',
                    fechaInicio: new Date(2027, 6, 9).toISOString(), todoElDia: true, descripcion: 'Pendiente del expediente.' });
                await agregarEvento({ titulo: 'Audiencia que se queda', tipo: 'audiencia',
                    fechaInicio: new Date(2027, 6, 8, 10).toISOString(), todoElDia: false });
            });

            const otraPestana = await ctxLimpio.newPage();
            otraPestana.on('pageerror', e => erroresPagina.push(e.message));
            // El aviso dura 3 segundos: se anota en cuanto aparece.
            await otraPestana.addInitScript(() => {
                window.__avisos = [];
                const mirar = () => {
                    const c = document.getElementById('toast-container');
                    if (!c) { setTimeout(mirar, 20); return; }
                    new MutationObserver(() => {
                        for (const n of c.children) if (!window.__avisos.includes(n.textContent)) window.__avisos.push(n.textContent);
                    }).observe(c, { childList: true });
                };
                mirar();
            });
            await otraPestana.goto(`http://localhost:${PUERTO}/`, { waitUntil: 'domcontentloaded' });
            await otraPestana.waitForFunction(() => (window.__avisos || []).some(t => /del calendario/.test(t)), { timeout: 15000 }).catch(() => {});
            const alAbrir = await otraPestana.evaluate(async () => {
                const eventos = await obtenerEventos();
                const p = (await obtenerPendientes()).find(x => x.titulo === 'Agendado por una versión anterior');
                return {
                    quedan: ['Agendado por una versión anterior', 'Restaurado sin vínculo', 'Audiencia que se queda']
                        .map(t => eventos.some(e => e.titulo === t)),
                    pendiente: p ? { eventoId: p.eventoId, conFecha: !!p.fechaLimite } : null,
                    aviso: (window.__avisos || []).join(' | ')
                };
            });
            igual('al abrir: los pendientes agendados salen del calendario y la audiencia se queda', alAbrir.quedan, [false, false, true]);
            igual('al abrir: el pendiente sigue en Pendientes, con su fecha y sin vínculo', alAbrir.pendiente, { eventoId: null, conFecha: true });
            verificar('al abrir: se avisa cuántos se quitaron', /Se quitaron 2 pendientes del calendario/.test(alAbrir.aviso), alAbrir.aviso);
        } finally {
            await ctxLimpio.close();
        }

        // ---- Búsqueda rápida de expedientes en Inicio (SOLO MÓVIL) ----
        // En escritorio no debe aparecer: ahí el menú está a la vista y hay
        // Ctrl+K. Si se colara, ocuparía sitio en el panel sin aportar nada.
        await page.evaluate(() => navegarA('inicio'));
        await page.waitForTimeout(400);

        igual('rápida: en escritorio no se ve',
            await page.locator('#busqueda-rapida').isVisible(), false);

        // A partir de aquí, un teléfono.
        await page.setViewportSize({ width: 390, height: 844 });
        await page.waitForTimeout(400);

        igual('rápida: en el móvil sí se ve',
            await page.locator('#busqueda-rapida-input').isVisible(), true);

        // "Visible al abrir" quiere decir sin tener que bajar: si cae por
        // debajo del primer pantallazo, no sirve de nada.
        const caja = await page.locator('#busqueda-rapida-input').boundingBox();
        verificar('rápida: está a la vista sin bajar la página',
            caja && caja.y >= 0 && caja.y < 844, JSON.stringify(caja));

        // Buscar por número, aunque se escriba solo la parte de antes del año.
        await page.fill('#busqueda-rapida-input', '77');
        await page.waitForTimeout(500);

        const porNumero = await page.evaluate(() => ({
            abierto: !document.getElementById('busqueda-rapida-resultados').hidden,
            titulos: [...document.querySelectorAll('.busqueda-rapida-item .bri-titulo')]
                .map(e => e.textContent.trim())
        }));
        igual('rápida: buscar "77" abre resultados', porNumero.abierto, true);
        verificar('rápida: y encuentra el 77/2026 sin escribir el año',
            porNumero.titulos.includes('77/2026'), JSON.stringify(porNumero.titulos));

        // Por una parte del expediente, no solo por el número.
        await page.fill('#busqueda-rapida-input', 'perez');
        await page.waitForTimeout(500);
        const porParte = await page.evaluate(() =>
            [...document.querySelectorAll('.busqueda-rapida-item .bri-titulo')].map(e => e.textContent.trim()));
        verificar('rápida: encuentra por el nombre de la parte, y sin acentos',
            porParte.includes('77/2026'), JSON.stringify(porParte));

        // Tocar un resultado abre su ficha: es a lo que se venía.
        await page.click('.busqueda-rapida-item');
        await page.waitForTimeout(700);
        const fichaAbierta = await page.evaluate(() => ({
            abierta: document.getElementById('modal-overlay').classList.contains('active'),
            titulo: document.getElementById('modal-titulo').textContent,
            panelCerrado: document.getElementById('busqueda-rapida-resultados').hidden
        }));
        igual('rápida: tocar el resultado abre la ficha del expediente', fichaAbierta.abierta, true);
        igual('rápida: y es la del expediente que se tocó', fichaAbierta.titulo, '77/2026');
        igual('rápida: el desplegable se cierra al abrirla', fichaAbierta.panelCerrado, true);

        await page.evaluate(() => cerrarModal());
        await page.waitForTimeout(300);

        // Un archivado se ofrece igual, pero marcado: decir "no existe" sobre
        // algo que sí está es peor que ofrecerlo con su etiqueta.
        await page.fill('#busqueda-rapida-input', '55/2026');
        await page.waitForTimeout(500);
        const archivado = await page.evaluate(() => {
            const item = document.querySelector('.busqueda-rapida-item');
            return item ? { texto: item.textContent, chip: !!item.querySelector('.bri-chip.archivado') } : null;
        });
        verificar('rápida: un expediente archivado también sale',
            archivado && /55\/2026/.test(archivado.texto), JSON.stringify(archivado));
        igual('rápida: y sale marcado como archivado', archivado && archivado.chip, true);

        // Lo que no existe se dice, no se deja el desplegable en blanco.
        await page.fill('#busqueda-rapida-input', 'zzzzzz');
        await page.waitForTimeout(500);
        const sinNada = await page.evaluate(() => ({
            abierto: !document.getElementById('busqueda-rapida-resultados').hidden,
            texto: (document.querySelector('.busqueda-rapida-vacio') || {}).textContent || ''
        }));
        igual('rápida: sin resultados el desplegable sigue abierto', sinNada.abierto, true);
        verificar('rápida: y lo dice con la consulta delante',
            /zzzzzz/.test(sinNada.texto), sinNada.texto);

        // La ✕ limpia y cierra.
        igual('rápida: con texto aparece la ✕',
            await page.locator('#busqueda-rapida-limpiar').isVisible(), true);
        await page.click('#busqueda-rapida-limpiar');
        await page.waitForTimeout(300);
        const limpio = await page.evaluate(() => ({
            valor: document.getElementById('busqueda-rapida-input').value,
            cerrado: document.getElementById('busqueda-rapida-resultados').hidden
        }));
        igual('rápida: la ✕ vacía el campo', limpio.valor, '');
        igual('rápida: y cierra el desplegable', limpio.cerrado, true);

        // El teclado del móvil trae "buscar": entrar abre el primer resultado.
        await page.fill('#busqueda-rapida-input', '88');
        await page.waitForTimeout(500);
        await page.press('#busqueda-rapida-input', 'Enter');
        await page.waitForTimeout(700);
        const conEnter = await page.evaluate(() => ({
            abierta: document.getElementById('modal-overlay').classList.contains('active'),
            titulo: document.getElementById('modal-titulo').textContent
        }));
        igual('rápida: entrar abre el primer resultado', conEnter.abierta, true);
        igual('rápida: y es el que se buscaba', conEnter.titulo, '88/2026');

        await page.evaluate(() => { cerrarModal(); limpiarBusquedaRapida(); });
        await page.waitForTimeout(300);

        // Con una consulta amplia no caben todos: hay que poder llegar a la
        // lista completa en vez de quedarse con los primeros ocho.
        await page.evaluate(async () => {
            for (let i = 1; i <= 10; i++) {
                await crearExpedienteCore({
                    numero: `${600 + i}/2026`, institucion: 'TSJ',
                    juzgado: 'JUZGADO PRIMERO CIVIL CANCUN',
                    comentario: 'asuntoamplio'
                });
            }
            await cargarExpedientes();
        });
        await page.fill('#busqueda-rapida-input', 'asuntoamplio');
        await page.waitForTimeout(600);

        const conMuchos = await page.evaluate(() => ({
            mostrados: document.querySelectorAll('.busqueda-rapida-item').length,
            hayMas: !!document.querySelector('.busqueda-rapida-mas'),
            textoMas: (document.querySelector('.busqueda-rapida-mas') || {}).textContent || ''
        }));
        igual('rápida: no vuelca la lista entera en el desplegable', conMuchos.mostrados, 8);
        igual('rápida: y avisa de los que no caben', conMuchos.hayMas, true);
        verificar('rápida: diciendo cuántos faltan', /2 más/.test(conMuchos.textoMas), conMuchos.textoMas);

        await page.click('.busqueda-rapida-mas');
        await page.waitForTimeout(700);
        const enLaLista = await page.evaluate(() => ({
            pagina: document.querySelector('.page.active').id,
            filtro: document.getElementById('buscar-expediente').value,
            encontrados: document.querySelectorAll('#lista-expedientes .expediente-card').length
        }));
        igual('rápida: "ver los demás" lleva a Expedientes', enLaLista.pagina, 'page-expedientes');
        igual('rápida: con la búsqueda ya puesta', enLaLista.filtro, 'asuntoamplio');
        igual('rápida: y la lista filtrada, con los diez', enLaLista.encontrados, 10);

        await page.evaluate(() => {
            document.getElementById('buscar-expediente').value = '';
            filtrarExpedientes();
            navegarA('inicio');
        });
        await page.waitForTimeout(500);

        // De vuelta al escritorio: sigue sin aparecer.
        await page.setViewportSize({ width: 1400, height: 900 });
        await page.waitForTimeout(400);
        igual('rápida: al volver al escritorio se esconde otra vez',
            await page.locator('#busqueda-rapida').isVisible(), false);

        // ---- Notas fijadas arriba ----
        const fijadas = await page.evaluate(async () => {
            const pausa = (ms) => new Promise(res => setTimeout(res, ms));
            cerrarModal();
            for (const t of ['Nota uno', 'Nota dos', 'Nota tres']) await crearNotaCore({ titulo: t, contenido: 'x' });
            navegarA('notas');
            await cargarNotas();
            const titulos = () => [...document.querySelectorAll('#lista-notas .nota-card .nota-titulo')].map(h => h.textContent)
                .filter(t => /^Nota (uno|dos|tres)$/.test(t));
            const boton = (titulo) => [...document.querySelectorAll('#lista-notas .nota-card')]
                .find(c => c.querySelector('.nota-titulo').textContent === titulo).querySelector('.nota-fijar');
            const r = { antes: titulos() };
            boton('Nota tres').click();
            await pausa(500);
            r.abrioEditor = document.getElementById('modal-overlay').classList.contains('active');
            r.despues = titulos();
            r.marcada = [...document.querySelectorAll('#lista-notas .nota-card.fijada .nota-titulo')].map(h => h.textContent);
            // Filtrar sigue respetando las fijadas.
            document.getElementById('buscar-nota').value = 'nota';
            await filtrarNotas();
            r.filtrada = titulos();
            document.getElementById('buscar-nota').value = '';
            await cargarNotas();
            boton('Nota tres').click();
            await pausa(500);
            r.desfijada = titulos();
            return r;
        });
        igual('notas: sin fijar, en su orden de siempre', fijadas.antes, ['Nota uno', 'Nota dos', 'Nota tres']);
        igual('notas: la fijada pasa hasta arriba', fijadas.despues, ['Nota tres', 'Nota uno', 'Nota dos']);
        igual('notas: y se ve marcada', fijadas.marcada, ['Nota tres']);
        igual('notas: fijar no abre el editor de la nota', fijadas.abrioEditor, false);
        igual('notas: al buscar sigue arriba', fijadas.filtrada, ['Nota tres', 'Nota uno', 'Nota dos']);
        igual('notas: desfijada vuelve a su sitio', fijadas.desfijada, ['Nota uno', 'Nota dos', 'Nota tres']);

        // ---- Inicio: las tarjetas se tocan y abren su vista rápida ----
        const inicio = await page.evaluate(async () => {
            const pausa = (ms) => new Promise(res => setTimeout(res, ms));
            cerrarModal();
            const dia = (n, h = 0) => { const d = new Date(); d.setDate(d.getDate() + n); d.setHours(h, 0, 0, 0); return d.toISOString(); };
            const idVencido = await crearPendienteCore({ titulo: 'Inicio: vencido', fechaLimite: dia(-1), todoElDia: true });
            await crearPendienteCore({ titulo: 'Inicio: esta semana', fechaLimite: dia(3), todoElDia: true });
            await crearEventoCore({ titulo: 'Inicio: audiencia', tipo: 'audiencia', fechaInicio: dia(1, 10) });
            navegarA('inicio');
            await cargarEstadisticas();
            const valor = (id) => Number(document.getElementById(id).textContent);
            const panel = () => document.getElementById('panel-rapido');
            const filas = () => [...panel().querySelectorAll('.panel-rapido-fila strong')].map(s => s.textContent);
            const r = {};
            r.urgentesAntes = valor('stat-pendientes');

            document.getElementById('stat-card-pendientes').click();
            await pausa(200);
            r.abierto = !panel().hidden;
            r.expandido = document.getElementById('stat-card-pendientes').getAttribute('aria-expanded');
            r.filasPendientes = filas();
            // Terminarlo desde el propio inicio.
            const fila = [...panel().querySelectorAll('.panel-rapido-fila')].find(f => /Inicio: vencido/.test(f.textContent));
            fila.querySelector('.panel-rapido-hecho').click();
            await pausa(700);
            r.urgentesDespues = valor('stat-pendientes');
            r.terminado = (await obtenerPendiente(idVencido)).completado;
            r.siguePanel = !panel().hidden && !filas().includes('Inicio: vencido');

            document.getElementById('stat-card-eventos').click();
            await pausa(200);
            r.filasEventos = filas();
            r.soloUnoExpandido = [...document.querySelectorAll('.stat-interactiva[aria-expanded="true"]')].length;
            const filaEvento = [...panel().querySelectorAll('.panel-rapido-abrir')].find(b => /Inicio: audiencia/.test(b.textContent));
            filaEvento.click();
            await pausa(400);
            r.enCalendario = document.getElementById('page-calendario').classList.contains('active');
            r.editorAbierto = document.getElementById('modal-overlay').classList.contains('active') &&
                document.getElementById('evento-titulo').value === 'Inicio: audiencia';
            r.panelCerrado = panel().hidden;
            cerrarModal();

            const nota = (await obtenerNotas()).find(n => n.titulo === 'Nota uno');
            await actualizarNotaCore(nota.id, { fijada: true, fijadaEn: new Date().toISOString() });
            navegarA('inicio');
            r.contadorFijadas = Number(document.getElementById('stat-notas').textContent);
            document.getElementById('stat-card-notas').click();
            await pausa(200);
            r.filasNotas = filas();
            document.getElementById('stat-card-notas').click();
            await pausa(100);
            r.cerradoConOtroClic = panel().hidden;
            document.getElementById('stat-card-expedientes').click();
            await pausa(200);
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
            r.cerradoConEscape = panel().hidden;
            return r;
        });
        verificar('inicio: cuenta los pendientes vencidos o de hoy', inicio.urgentesAntes >= 1, String(inicio.urgentesAntes));
        igual('inicio: tocar la tarjeta abre su vista rápida', inicio.abierto, true);
        igual('inicio: y lo anuncia a los lectores de pantalla', inicio.expandido, 'true');
        verificar('inicio: con lo vencido y lo de la semana', inicio.filasPendientes.includes('Inicio: vencido') &&
            inicio.filasPendientes.includes('Inicio: esta semana'), JSON.stringify(inicio.filasPendientes));
        igual('inicio: un pendiente se termina desde ahí', inicio.terminado, true);
        igual('inicio: y el contador baja al momento', inicio.urgentesDespues, inicio.urgentesAntes - 1);
        igual('inicio: la lista abierta se actualiza sola', inicio.siguePanel, true);
        verificar('inicio: la vista de eventos trae la audiencia de mañana', inicio.filasEventos.includes('Inicio: audiencia'),
            JSON.stringify(inicio.filasEventos));
        igual('inicio: solo una tarjeta abierta a la vez', inicio.soloUnoExpandido, 1);
        igual('inicio: tocar un evento lleva al calendario', inicio.enCalendario, true);
        igual('inicio: con el evento abierto para editar', inicio.editorAbierto, true);
        igual('inicio: y la vista rápida se cierra', inicio.panelCerrado, true);
        igual('inicio: la tarjeta cuenta las notas fijadas', inicio.contadorFijadas, 1);
        igual('inicio: y su vista las muestra', inicio.filasNotas, ['Nota uno']);
        igual('inicio: tocar otra vez la tarjeta la cierra', inicio.cerradoConOtroClic, true);
        igual('inicio: y Esc también', inicio.cerradoConEscape, true);

        // ---- Tribunales: un solo apartado para TSJ y PJF ----
        const trib = await page.evaluate(async () => {
            const pausa = (ms) => new Promise(res => setTimeout(res, ms));
            const visible = (id) => document.getElementById(id).classList.contains('active');
            const botonMenu = () => document.querySelector('.main-nav .nav-btn[data-page="tribunales"], nav .nav-btn[data-page="tribunales"]');
            const r = {};
            r.entradasMenu = [...document.querySelectorAll('.nav-btn')].map(b => b.dataset.page)
                .filter(p => ['busqueda', 'pjf', 'tribunales'].includes(p));
            try { localStorage.removeItem('tribunal_actual'); } catch (e) {}
            botonMenu().click();
            await pausa(200);
            r.abreTSJ = visible('page-busqueda');
            r.menuMarcado = botonMenu().classList.contains('active');
            // Cambiar al PJF desde el selector.
            document.querySelector('#page-busqueda .tribunal-opcion:not(.activa)').click();
            await pausa(200);
            r.pasaAPJF = visible('page-pjf');
            r.menuSigueMarcado = botonMenu().classList.contains('active');
            r.pestanasPJF = [...document.querySelectorAll('#page-pjf .pjf-tab')].map(t => t.textContent.trim());
            navegarA('inicio');
            botonMenu().click();
            await pausa(200);
            r.recuerdaPJF = visible('page-pjf');
            // Pestañas del TSJ.
            navegarA('busqueda');
            const pjfAntes = document.querySelector('#page-pjf .pjf-tab.active')?.dataset.pjfTab;
            cambiarTabTSJ('ia');
            r.tsjIA = visible('tsj-tab-ia') && !visible('tsj-tab-busqueda');
            r.pjfIntacto = document.querySelector('#page-pjf .pjf-tab.active')?.dataset.pjfTab === pjfAntes;
            cambiarTabTSJ('busqueda');

            // Notas y calendario filtrados por tribunal.
            const idPJF = await crearExpedienteCore({ numero: '9/2026', institucion: 'PJF', juzgado: 'Primer Tribunal Colegiado' });
            const idTSJ = await crearExpedienteCore({ numero: '8/2026', institucion: 'TSJ', juzgado: 'JUZGADO PRIMERO CIVIL CANCUN' });
            await crearNotaCore({ titulo: 'Nota federal', expedienteId: idPJF });
            await crearNotaCore({ titulo: 'Nota estatal', expedienteId: idTSJ });
            navegarA('notas');
            actualizarSelectExpedientes();
            await pausa(200);
            const select = document.getElementById('filtro-expediente-nota');
            select.value = '__pjf__';
            await filtrarNotas();
            const titulos = () => [...document.querySelectorAll('#lista-notas .nota-titulo')].map(h => h.textContent);
            r.notasPJF = titulos().filter(t => /^Nota (federal|estatal)$/.test(t));
            select.value = '__tsj__';
            await filtrarNotas();
            r.notasTSJ = titulos().filter(t => /^Nota (federal|estatal)$/.test(t));
            select.value = '';
            await filtrarNotas();

            const hoy = new Date(); hoy.setHours(11, 0, 0, 0);
            await crearEventoCore({ titulo: 'Evento federal', tipo: 'audiencia', fechaInicio: hoy.toISOString(), expedienteId: idPJF });
            await crearEventoCore({ titulo: 'Evento estatal', tipo: 'audiencia', fechaInicio: hoy.toISOString(), expedienteId: idTSJ });
            navegarA('calendario');
            irAHoy();
            await pausa(300);
            const eventosPanel = () => [...document.querySelectorAll('#lista-eventos-panel .evento-titulo')]
                .map(e => e.textContent).filter(t => /Evento (federal|estatal)/.test(t));
            r.calTodos = eventosPanel().length;
            cambiarFiltroTribunalCalendario('PJF');
            await pausa(300);
            r.calPJF = eventosPanel().map(t => t.replace(/PJF$/, '').trim());
            r.selectRefleja = document.getElementById('filtro-tribunal-calendario').value;
            cambiarFiltroTribunalCalendario('');
            await pausa(300);
            r.calDeVuelta = eventosPanel().length;
            return r;
        });
        igual('tribunales: una sola entrada en cada menú', trib.entradasMenu, ['tribunales', 'tribunales']);
        igual('tribunales: abre el TSJ la primera vez', trib.abreTSJ, true);
        igual('tribunales: y marca su botón del menú', trib.menuMarcado, true);
        igual('tribunales: el selector cambia al PJF', trib.pasaAPJF, true);
        igual('tribunales: sin dejar de marcar el menú', trib.menuSigueMarcado, true);
        verificar('tribunales: el PJF ya no duplica notas ni calendario',
            !trib.pestanasPJF.some(t => /Notas PJF|Calendario PJF/.test(t)), JSON.stringify(trib.pestanasPJF));
        igual('tribunales: recuerda el último tribunal', trib.recuerdaPJF, true);
        igual('tribunales: el TSJ tiene sus pestañas', trib.tsjIA, true);
        igual('tribunales: cambiarlas no mueve las del PJF', trib.pjfIntacto, true);
        igual('notas: filtro "Solo PJF"', trib.notasPJF, ['Nota federal']);
        igual('notas: filtro "Solo TSJ"', trib.notasTSJ, ['Nota estatal']);
        igual('calendario: sin filtro se ven los dos', trib.calTodos, 2);
        igual('calendario: "Solo PJF" deja el federal', trib.calPJF, ['Evento federal']);
        igual('calendario: y el selector lo refleja', trib.selectRefleja, 'PJF');
        igual('calendario: quitar el filtro los devuelve', trib.calDeVuelta, 2);

        // ---- Tribunales TSJ: las mismas tres pestañas y el mismo formato que el PJF ----
        const tsj = await page.evaluate(async () => {
            const pausa = (ms) => new Promise(res => setTimeout(res, ms));
            const visible = (el) => !!el && el.offsetParent !== null;
            const r = {};
            const premiumAntes = estadoPremium.activo;
            estadoPremium.activo = true;          // que el límite gratuito no esconda nada
            const abiertas = [];
            const openOriginal = window.open;
            window.open = (url) => { abiertas.push(url); return { focus() {} }; };
            try {
                navegarA('busqueda');
                await pausa(200);
                const pestanas = (sel) => [...document.querySelectorAll(sel)].map(t => t.querySelector('use')?.getAttribute('href'));
                r.pestanasTSJ = [...document.querySelectorAll('#page-busqueda .pjf-tab')].map(t => t.textContent.trim());
                // Las pestañas que tienen los dos, iguales y en el mismo orden. "Listas
                // de sesión" es solo del PJF: solo los colegiados federales sesionan así.
                r.mismosIconos = JSON.stringify(pestanas('#page-busqueda .pjf-tab')) === JSON.stringify(pestanas('#page-pjf .pjf-tab:not([data-pjf-tab="sesiones"])'));
                r.pestanaSoloPJF = !!document.querySelector('#page-pjf .pjf-tab[data-pjf-tab="sesiones"]') && !document.querySelector('#page-busqueda .pjf-tab[data-pjf-tab="sesiones"], #page-busqueda .pjf-tab[onclick*="sesiones"]');

                // Búsqueda: una consulta como la del PJF.
                cambiarTabTSJ('busqueda');
                const select = document.getElementById('tsj-juzgado');
                r.juzgadosCargados = select.options.length > 10;
                const buscador = document.getElementById('tsj-juzgado-search');
                buscador.value = 'familiar';
                buscador.dispatchEvent(new Event('input'));
                const opcionesVisibles = [...select.options].filter(o => o.value && o.style.display !== 'none');
                r.filtraJuzgados = opcionesVisibles.length > 0 &&
                    opcionesVisibles.every(o => /familiar/i.test(o.textContent));
                const juzgado = opcionesVisibles[0].value;
                select.value = juzgado;
                document.getElementById('tsj-valor').value = '612/2026';
                r.botonesPie = [...document.querySelectorAll('#tsj-tab-busqueda .card-footer')[0].querySelectorAll('button')]
                    .map(b => b.textContent.trim());
                ejecutarBusquedaTSJ();
                r.abreEstrados = abiertas.length === 1 && /tsjqroo\.gob\.mx\/estrados\/.*findexp=612%2F2026/.test(abiertas[0]);
                const antes = (await obtenerExpedientes()).filter(e => e.numero === '612/2026').length;
                await ejecutarBusquedaTSJyGuardar();
                await ejecutarBusquedaTSJyGuardar();   // la segunda no lo repite
                const guardados = (await obtenerExpedientes()).filter(e => e.numero === '612/2026');
                r.guardaUnaVez = antes === 0 && guardados.length === 1 &&
                    guardados[0].institucion === 'TSJ' && guardados[0].juzgado === juzgado;
                limpiarFormularioTSJ();
                r.limpia = select.value === '' && document.getElementById('tsj-valor').value === '' && buscador.value === '';
                document.querySelector('input[name="tsj-tipo-busqueda"][value="nombre"]').click();
                r.placeholderNombre = /Juan/.test(document.getElementById('tsj-valor').placeholder);
                limpiarFormularioTSJ();

                // Expedientes TSJ: la lista de "Mis Expedientes Federales", con los del TSJ.
                document.querySelector('#page-busqueda .pjf-tab[data-tsj-tab="expedientes"]').click();
                await pausa(300);
                r.pestanaExpedientes = document.getElementById('tsj-tab-expedientes').classList.contains('active');
                const titulos = (sel) => [...document.querySelectorAll(sel)].map(h => h.textContent.trim());
                const enLista = titulos('#lista-expedientes-tsj .expediente-titulo');
                r.soloTSJ = enLista.includes('8/2026') && enLista.includes('612/2026') && !enLista.includes('9/2026');
                r.conEstrados = !!document.querySelector('#lista-expedientes-tsj .expediente-card[data-id="' +
                    guardados[0].id + '"] button[onclick^="abrirEstradosExpediente"]');
                r.contador = document.getElementById('count-expedientes-tsj').textContent;

                const buscar = document.getElementById('buscar-expediente-tsj');
                buscar.value = '612/2026';
                await filtrarExpedientesTSJ();
                r.filtra = titulos('#lista-expedientes-tsj .expediente-titulo');
                buscar.value = '';
                await filtrarExpedientesTSJ();

                cambiarVistaExpedientesTSJ('table');
                r.vistaTabla = visible(document.getElementById('tabla-expedientes-tsj')) &&
                    !visible(document.getElementById('lista-expedientes-tsj')) &&
                    document.querySelectorAll('#tabla-expedientes-body-tsj tr').length === enLista.length;
                cambiarVistaExpedientesTSJ('cards');

                // Selección masiva: abre los estrados de los elegidos.
                toggleModoSeleccionTSJ();
                await pausa(200);
                r.barraSeleccion = visible(document.getElementById('bulk-actions-tsj'));
                r.casillas = document.querySelectorAll('#lista-expedientes-tsj .pjf-check').length === enLista.length;
                const casilla = document.querySelector(`#lista-expedientes-tsj .pjf-check[data-exp-id="${guardados[0].id}"]`);
                casilla.click();
                r.contadorSeleccion = document.getElementById('count-tsj-seleccionados').textContent;
                abiertas.length = 0;
                await abrirExpedientesTSJSeleccionados();
                await pausa(100);
                r.abreSeleccionados = abiertas.length === 1 && /findexp=612%2F2026/.test(abiertas[0]);
                toggleModoSeleccionTSJ();
                await pausa(200);
                r.seleccionCerrada = !visible(document.getElementById('bulk-actions-tsj')) &&
                    document.querySelectorAll('#lista-expedientes-tsj .pjf-check').length === 0;

                // Archivo del TSJ.
                await archivarExpedienteDB(guardados[0].id, true, 'concluido');
                await cargarExpedientes();
                await pausa(200);
                r.salioDeLaLista = !titulos('#lista-expedientes-tsj .expediente-titulo').includes('612/2026');
                r.badgeArchivo = document.getElementById('count-archivo-badge-tsj').style.display !== 'none';
                abrirArchivoTSJ();
                await pausa(200);
                r.archivoTSJ = titulos('#lista-archivo-tsj .expediente-titulo').includes('612/2026') &&
                    !visible(document.getElementById('lista-expedientes-tsj'));
                cerrarArchivoTSJ();
                r.archivoCerrado = visible(document.getElementById('lista-expedientes-tsj')) &&
                    !visible(document.getElementById('archivo-section-tsj'));
                await eliminarExpedienteCore(guardados[0].id, true);
                cambiarTabTSJ('busqueda');
            } finally {
                window.open = openOriginal;
                estadoPremium.activo = premiumAntes;
            }
            return r;
        });
        igual('tribunales TSJ: tres pestañas como el PJF', tsj.pestanasTSJ,
            ['Búsqueda', 'Expedientes TSJ', 'Análisis IA']);
        igual('tribunales TSJ: con los mismos iconos y orden que las del PJF', tsj.mismosIconos, true);
        igual('tribunales: «Listas de sesión» es solo del PJF', tsj.pestanaSoloPJF, true);
        igual('tribunales TSJ: la consulta trae el catálogo de juzgados', tsj.juzgadosCargados, true);
        igual('tribunales TSJ: y se filtra escribiendo', tsj.filtraJuzgados, true);
        igual('tribunales TSJ: los botones de la consulta son los del PJF', tsj.botonesPie,
            ['Limpiar', 'Buscar y Guardar Expediente', 'Buscar en TSJ']);
        igual('tribunales TSJ: "Buscar en TSJ" abre los estrados', tsj.abreEstrados, true);
        igual('tribunales TSJ: "Buscar y Guardar" lo guarda una sola vez', tsj.guardaUnaVez, true);
        igual('tribunales TSJ: "Limpiar" vacía la consulta', tsj.limpia, true);
        igual('tribunales TSJ: buscar por nombre cambia la pista', tsj.placeholderNombre, true);
        igual('tribunales TSJ: la pestaña Expedientes se abre', tsj.pestanaExpedientes, true);
        igual('tribunales TSJ: con los del TSJ y sin los federales', tsj.soloTSJ, true);
        igual('tribunales TSJ: cada tarjeta abre sus estrados', tsj.conEstrados, true);
        verificar('tribunales TSJ: cuenta los expedientes', /^\d+ expedientes?$/.test(tsj.contador), tsj.contador);
        igual('tribunales TSJ: el buscador filtra la lista', tsj.filtra, ['612/2026']);
        igual('tribunales TSJ: la vista de tabla', tsj.vistaTabla, true);
        igual('tribunales TSJ: la selección masiva muestra su barra', tsj.barraSeleccion, true);
        igual('tribunales TSJ: y una casilla por expediente', tsj.casillas, true);
        igual('tribunales TSJ: cuenta los elegidos', tsj.contadorSeleccion, '1 seleccionado');
        igual('tribunales TSJ: y abre los estrados de los elegidos', tsj.abreSeleccionados, true);
        igual('tribunales TSJ: cancelar la selección quita las casillas', tsj.seleccionCerrada, true);
        igual('tribunales TSJ: archivar lo saca de la lista', tsj.salioDeLaLista, true);
        igual('tribunales TSJ: y lo cuenta en el botón del archivo', tsj.badgeArchivo, true);
        igual('tribunales TSJ: el archivo del TSJ lo muestra', tsj.archivoTSJ, true);
        igual('tribunales TSJ: y volver regresa a la lista', tsj.archivoCerrado, true);

        // ---- Tarjetas: las acciones caben, el anuncio va al pie y el encabezado respira en el celular ----
        const ajustes = await page.evaluate(async () => {
            const pausa = (ms) => new Promise(res => setTimeout(res, ms));
            const r = {};
            const premiumAntes = estadoPremium.activo;
            estadoPremium.activo = true;
            const id = await crearExpedienteCore({ numero: '733/2026', institucion: 'TSJ',
                juzgado: 'JUZGADO PRIMERO FAMILIAR ORAL CANCUN', comentario: 'Prueba de acciones' });
            try {
                navegarA('busqueda');
                cambiarTabTSJ('expedientes');
                await pausa(300);
                const tarjeta = () => document.querySelector(`#lista-expedientes-tsj .expediente-card[data-id="${id}"]`);
                const caja = tarjeta().getBoundingClientRect();
                const botones = [...tarjeta().querySelectorAll('.expediente-actions > .btn, .expediente-actions > .acciones-mas > .btn')];
                r.nadaSeSale = botones.length > 0 && botones.every(b => {
                    const c = b.getBoundingClientRect();
                    return c.right <= caja.right + 0.5 && c.left >= caja.left - 0.5;
                });
                const fecha = tarjeta().querySelector('.expediente-fecha');
                r.fechaUnaLinea = fecha.getBoundingClientRect().height < 24;

                // El menú "⋯": cerrado no se ve; abierto muestra las cuatro acciones.
                const menu = tarjeta().querySelector('.acciones-mas');
                const boton = menu.querySelector(':scope > button');
                const abierto = () => menu.classList.contains('abierto');
                const lista = menu.querySelector('.acciones-mas-lista');
                r.cerradoOculto = lista.getBoundingClientRect().height === 0;
                boton.click();
                await pausa(100);
                r.abierto = abierto() && lista.getBoundingClientRect().height > 0 &&
                    boton.getAttribute('aria-expanded') === 'true';
                r.opciones = [...lista.querySelectorAll('button')].map(b => b.textContent.trim());
                r.noAbreDetalle = !document.getElementById('modal-overlay').classList.contains('active');
                document.body.click();
                await pausa(50);
                r.cierraFuera = !abierto();
                boton.click();
                await pausa(50);
                document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
                r.cierraEsc = !abierto();
                // Elegir una opción la ejecuta y cierra el menú.
                boton.click();
                await pausa(50);
                [...lista.querySelectorAll('button')].find(b => /Historial/.test(b.textContent)).click();
                await pausa(300);
                r.historialAbre = document.getElementById('modal-overlay').classList.contains('active');
                r.cierraAlElegir = !abierto();
                cerrarModal();

                // El anuncio del TSJ va después del contenido.
                const pagina = document.getElementById('page-busqueda');
                const anuncio = document.getElementById('ad-banner-busqueda');
                const ultimaPestana = document.getElementById('tsj-tab-ia');
                r.anuncioAlPie = anuncio.parentElement === pagina &&
                    !!(ultimaPestana.compareDocumentPosition(anuncio) & Node.DOCUMENT_POSITION_FOLLOWING);
            } finally {
                await eliminarExpedienteCore(id, true);
                estadoPremium.activo = premiumAntes;
                cambiarTabTSJ('busqueda');
            }
            return r;
        });
        igual('tarjetas: ningún botón se sale de la tarjeta', ajustes.nadaSeSale, true);
        igual('tarjetas: la fecha cabe en una línea', ajustes.fechaUnaLinea, true);
        igual('tarjetas: el menú ⋯ empieza cerrado', ajustes.cerradoOculto, true);
        igual('tarjetas: y se abre al tocarlo', ajustes.abierto, true);
        igual('tarjetas: con las acciones de uso ocasional', ajustes.opciones,
            ['Historial', 'Timeline', 'Archivar', 'Eliminar']);
        igual('tarjetas: abrir el menú no abre el detalle del expediente', ajustes.noAbreDetalle, true);
        igual('tarjetas: el menú se cierra al tocar fuera', ajustes.cierraFuera, true);
        igual('tarjetas: y con Esc', ajustes.cierraEsc, true);
        igual('tarjetas: elegir "Historial" lo abre', ajustes.historialAbre, true);
        igual('tarjetas: y cierra el menú', ajustes.cierraAlElegir, true);
        igual('tribunales TSJ: el anuncio va al pie', ajustes.anuncioAlPie, true);

        // En el celular, el título de la lista no se aplasta con los botones.
        await page.setViewportSize({ width: 390, height: 844 });
        await page.waitForTimeout(300);
        const movil = await page.evaluate(async () => {
            navegarA('busqueda');
            cambiarTabTSJ('expedientes');
            await new Promise(res => setTimeout(res, 300));
            const r = {};
            for (const [nombre, sel] of [['TSJ', '#tsj-tab-expedientes'], ['PJF', '#pjf-tab-expedientes']]) {
                if (nombre === 'PJF') { navegarA('pjf'); cambiarTabPJF('expedientes'); await new Promise(res => setTimeout(res, 300)); }
                const h3 = document.querySelector(`${sel} .card-header h3`);
                const botones = document.querySelector(`${sel} .card-header .header-buttons`);
                const t = h3.getBoundingClientRect(), b = botones.getBoundingClientRect();
                const cabecera = document.querySelector(`${sel} .card-header`).getBoundingClientRect();
                const ultimoBoton = Math.max(...[...botones.querySelectorAll('.btn')]
                    .map(x => x.getBoundingClientRect().right));
                const buscador = document.querySelector(`${sel} .filters-section .search-box`).getBoundingClientRect();
                r[nombre] = { unaLinea: t.height < 30, arribaDeLosBotones: t.bottom <= b.top + 1,
                    dentro: ultimoBoton <= cabecera.right + 0.5,
                    buscadorNormal: buscador.height < 60 };
            }
            navegarA('busqueda');
            cambiarTabTSJ('busqueda');
            return r;
        });
        await page.setViewportSize({ width: 1400, height: 900 });
        for (const z of ['TSJ', 'PJF']) {
            igual(`celular ${z}: el título de la lista cabe en una línea`, movil[z].unaLinea, true);
            igual(`celular ${z}: y queda arriba de los botones`, movil[z].arribaDeLosBotones, true);
            igual(`celular ${z}: sin salirse de la tarjeta`, movil[z].dentro, true);
            igual(`celular ${z}: el buscador de la lista tiene su altura normal`, movil[z].buscadorNormal, true);
        }

        // ---- Calculadora laboral ----
        const lab = await page.evaluate(async () => {
            const pausa = (ms) => new Promise(res => setTimeout(res, ms));
            const r = {};
            const botonMenu = document.querySelector('.main-nav .nav-btn[data-page="laboral"], nav .nav-btn[data-page="laboral"]');
            r.enMenu = !!botonMenu;
            botonMenu.click();
            await pausa(300);
            r.pagina = document.getElementById('page-laboral').classList.contains('active');
            r.bajaHoy = !!document.getElementById('lab-baja').value;
            const fijar = (id, v) => { const el = document.getElementById(id); el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); };
            fijar('lab-ingreso', '2020-01-15');
            fijar('lab-baja', '2026-09-26');
            fijar('lab-salario', '15000');
            await pausa(100);
            const esperado = CalculadoraLaboral.calcular({ supuesto: 'despidoInjustificado', fechaIngreso: '2020-01-15',
                fechaBaja: '2026-09-26', salario: 15000, periodo: 'mensual', calcularISR: true });
            r.totalPintado = document.getElementById('lab-total-bruto')?.textContent;
            r.totalEsperado = CalculadoraLaboral.dinero(esperado.totales.bruto);
            r.filas = document.querySelectorAll('#lab-resultados .lab-tabla tbody tr').length;
            r.ayudaVacaciones = document.getElementById('lab-vac-pendientes-ayuda').textContent;
            const visible = (id) => document.getElementById(id).style.display !== 'none';
            r.camposDespido = [visible('lab-grupo-veinte'), visible('lab-grupo-juicio'), visible('lab-grupo-incapacidad')];
            const bases = () => document.querySelector('#lab-resultados .lab-bases')?.textContent.replace(/\s+/g, ' ') || '';
            const formulas = () => [...document.querySelectorAll('#lab-resultados .lab-formula')].map(f => f.textContent);
            r.basesDespido = bases();
            r.primaDespido = formulas().find(t => /^12 días/.test(t)) || '';
            r.ayudaZona = document.getElementById('lab-zona').parentElement.querySelector('.form-help')?.textContent || '';
            const sel = document.getElementById('lab-supuesto');
            sel.value = 'renuncia'; sel.dispatchEvent(new Event('change'));
            await pausa(50);
            r.camposRenuncia = [visible('lab-grupo-veinte'), visible('lab-grupo-juicio'), visible('lab-grupo-incapacidad')];
            r.basesRenuncia = bases();
            r.formulasRenuncia = formulas();
            sel.value = 'incapacidadParcial'; sel.dispatchEvent(new Event('change'));
            await pausa(50);
            r.campoPorcentaje = visible('lab-grupo-incapacidad');
            sel.value = 'despidoInjustificado'; sel.dispatchEvent(new Event('change'));
            document.getElementById('lab-veinte').click();
            await pausa(50);
            r.conVeinte = [...document.querySelectorAll('#lab-resultados .lab-tabla td strong')].some(s => /20 días por año/.test(s.textContent));
            document.getElementById('lab-veinte').click();

            // Guardar como nota ligada a nada.
            const antes = (await obtenerNotas()).length;
            await guardarCalculoComoNota();
            const notas = await obtenerNotas();
            const nueva = notas.find(n => /Despido injustificado/.test(n.titulo) && /TOTAL BRUTO/.test(n.contenido));
            r.nota = notas.length === antes + 1 && !!nueva;
            if (nueva) await eliminarNotaCore(nueva.id);
            return r;
        });
        igual('laboral: está en el menú', lab.enMenu, true);
        igual('laboral: abre su página', lab.pagina, true);
        igual('laboral: la fecha de terminación empieza en hoy', lab.bajaHoy, true);
        igual('laboral: el total pintado es el del motor', lab.totalPintado, lab.totalEsperado);
        verificar('laboral: desglosa los conceptos', lab.filas >= 5, String(lab.filas));
        verificar('laboral: recuerda las vacaciones del último año cumplido',
            /año 6 de servicio, son 22 días/.test(lab.ayudaVacaciones), lab.ayudaVacaciones);
        igual('laboral: el despido muestra 20 días opcionales y juicio', lab.camposDespido, [true, true, false]);
        igual('laboral: la renuncia los oculta', lab.camposRenuncia, [false, false, false]);
        igual('laboral: la renuncia no enseña salario integrado', /integrado/i.test(lab.basesRenuncia), false);
        verificar('laboral: enseña el salario base del finiquito', /Salario base \(finiquito\): \$500\.00/.test(lab.basesRenuncia), lab.basesRenuncia);
        verificar('laboral: y cada fórmula del finiquito va con el salario base',
            lab.formulasRenuncia.length >= 3 && lab.formulasRenuncia.every(f => /\(salario base\)/.test(f)), JSON.stringify(lab.formulasRenuncia));
        verificar('laboral: el despido sí enseña el integrado, para las indemnizaciones',
            /Salario integrado \(indemnizaciones\): \$528\.\d\d/.test(lab.basesDespido), lab.basesDespido);
        verificar('laboral: y el salario mínimo de la zona con su tope',
            /Salario mínimo \(zona general\): \$315\.04, tope de 2: \$630\.08/.test(lab.basesDespido), lab.basesDespido);
        verificar('laboral: la prima de antigüedad dice su tope de la zona',
            /no rebasa el tope de 2 veces el salario mínimo de la zona general: \$630\.08/.test(lab.primaDespido), lab.primaDespido);
        verificar('laboral: la zona explica qué topes fija', /tope de 2 salarios mínimos/.test(lab.ayudaZona), lab.ayudaZona);
        igual('laboral: la incapacidad parcial pide el porcentaje', lab.campoPorcentaje, true);
        igual('laboral: sumar los 20 días los agrega al desglose', lab.conVeinte, true);
        igual('laboral: guardar el cálculo crea una nota', lab.nota, true);

        igual('la página no lanza errores de JavaScript', erroresPagina, []);

        // ---- El calendario y el asistente, con el reloj en Cancún ----
        await probarCalendarioEnCancun(navegador);

        // ---- Sin internet ----
        await probarSinConexion(navegador);

        // ---- Que no se pierdan datos: dos dispositivos, dos pestañas, red cortada ----
        await probarQueNoSePierdenDatos(navegador);

        // ---- Alta con IA, consulta en su tribunal y anuncios ----
        await probarAltaConIAyConsulta(navegador);

        // ---- Cuentas compartidas (solo desde el asistente) ----
        await probarCuentasCompartidas(navegador);

        // ---- Estadísticas del despacho ----
        await probarEstadisticas(navegador);

        // ---- Accesibilidad en celular ----
        await probarAccesibilidadCelular(navegador);

        // ---- Búsqueda global en juzgados específicos ----
        await probarBusquedaGlobalEspecificos(navegador);

        // ---- Íconos propios en lugar de emojis ----
        await probarIconosSinEmojis(navegador);

        // ---- Datos maliciosos se muestran como texto (XSS) ----
        await probarSinXSS(navegador);

        // ---- Seguimiento semanal (indice_asuntos.json) ----
        await probarSeguimientoSemanal(navegador);
        await probarSeguimientoRepetidos(navegador);

        // ---- Estrados laborales (TCA y Juntas) ----
        await probarEstradosLaborales(navegador);
        await probarCausasPenales(navegador);

        // ---- Cartera de marcas y reportes en PDF ----
        await probarCarteraDeMarcas(navegador);

        // ---- Búsqueda por logotipo en MARCia ----
        await probarBusquedaPorLogotipo(navegador);
        await probarViabilidadConLogotipo(navegador);
        await probarCupoDeCartera(navegador);
        await probarAvisosDePlazos(navegador);

        // ---- Sesiones de los Tribunales Colegiados ----
        await probarSesionesPJF(navegador);

        // ---- Estudio de viabilidad de marca (IMPI) ----
        await probarViabilidadMarca(navegador);

        // ---- Límites del plan gratuito en el IMPI ----
        await probarCuotasIMPI(navegador);

        // ---- Recorrido guiado y páginas públicas ----
        await probarRecorridoGuiado(navegador);
        await probarInstalacion(navegador);
        await probarAnaliticaYRecomendar(navegador);
        await probarSitioPublico(navegador);
        await probarAvisoPrivacidad(navegador);
        await probarAceptacionVisible(navegador);
        await probarApartadoOtros(navegador);
        await probarAsistenteVarias(navegador);
        await probarAsistenteVariosEstrados(navegador);
        await probarAsistenteEncadenado(navegador);
        await probarListasDeSesion(navegador);
        await probarAsistenteOrdenesDelModelo(navegador);
        await probarAsistenteEtiquetas(navegador);
        await probarAsuntosConMismoNumero(navegador);
        await probarImportacionPorTipoDeAsunto(navegador);
        await probarVinculoDeAnalisisIA(navegador);
        await probarAsistenteMicrofonoYPendientes(navegador);
        await probarAsistenteAcuerdos(navegador);

    } finally {
        await navegador.close();
        servidor.close();
    }

    console.log(`\n${pasadas} pruebas pasadas, ${fallidas} fallidas\n`);
    if (fallidas > 0) {
        console.log('FALLOS:');
        fallos.forEach(f => console.log('  ✗ ' + f));
        process.exit(1);
    }
    console.log('✓ La interfaz responde: template, pendientes y carpetas se comportan en un navegador de verdad.');
}

main().catch(e => { console.error(e); process.exit(1); });
