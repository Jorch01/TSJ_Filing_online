#!/usr/bin/env node
/**
 * Préstamo de expedientes del archivo de los juzgados mercantiles de Cancún.
 *
 *   node test_prestamo_expediente.js
 *
 * El TSJ lo recibe en un formulario público de su portal de gestión judicial
 * que no acepta datos por la dirección y se envía con un token de seguridad.
 * La app abre ese formulario y, al lado, los datos tal como los pide. Aquí se
 * fija a qué expedientes aplica, cómo se parten el número y el año, qué hace
 * el asistente con «pide en préstamo el…» y que todo esté conectado.
 *
 * Se carga el código real de docs/js/, no una copia.
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const RAIZ = __dirname;
const JS = path.join(RAIZ, 'docs', 'js');
const leer = (f) => fs.readFileSync(path.join(RAIZ, f), 'utf8');

let pasadas = 0, fallidas = 0;
const fallos = [];
function verificar(d, c, det) {
    if (c) { pasadas++; return; }
    fallidas++; fallos.push(d + (det ? `\n      ${det}` : ''));
}
function igual(d, real, esperado) {
    verificar(d, JSON.stringify(real) === JSON.stringify(esperado),
        `esperado ${JSON.stringify(esperado)}, obtenido ${JSON.stringify(real)}`);
}

function extraerIndentado(fuente, nombre) {
    const re = new RegExp('^([ \\t]*)(?:async )?function ' + nombre + '\\s*\\([\\s\\S]*?\\n\\1\\}', 'm');
    const m = re.exec(fuente);
    if (!m) throw new Error(`No se encontró "${nombre}" (¿se renombró?)`);
    return m[0];
}

// El motor, con el catálogo del TSJ cargado (para reconocer nombres largos).
const sb = { console };
vm.createContext(sb);
vm.runInContext(leer('docs/js/juzgados.js'), sb, { filename: 'juzgados.js' });
vm.runInContext(leer('docs/js/prestamo-expediente.js'), sb, { filename: 'prestamo-expediente.js' });
const P = sb.PRESTAMO_EXPEDIENTE;
verificar('el motor se carga sin navegador', !!P && typeof P.juzgadoDePrestamo === 'function');

// ==================== EL FORMULARIO ====================

igual('la dirección es la del formulario, sin el residuo «?crear=…»', P.URL_PRESTAMO, 'https://gestionjudicial.tsjqroo.gob.mx/Prestamo/Solicitar');
igual('las opciones del formulario del TSJ: tipo de documento', P.TIPOS_DOCUMENTO, ['DEMANDA', 'AMPARO', 'EXHORTO', 'DESPACHO', 'EXPEDIENTILLO', 'CARTA ROGATORIA']);
igual('y tipo de identificación', P.TIPOS_IDENTIFICACION, ['INE', 'PASAPORTE', 'CÉDULA', 'ID RESIDENCIA']);

// ==================== A QUÉ EXPEDIENTES APLICA ====================

for (const j of ['JUZGADO PRIMERO MERCANTIL CANCUN', 'JUZGADO SEGUNDO MERCANTIL CANCUN', 'JUZGADO TERCERO MERCANTIL CANCUN', 'JUZGADO ORAL MERCANTIL CANCUN']) {
    igual(`aplica: ${j}`, P.juzgadoDePrestamo(j), j);
    verificar(`${j} existe en el catálogo del TSJ`, vm.runInContext(`typeof JUZGADOS !== 'undefined' && JUZGADOS[${JSON.stringify(j)}] != null`, sb));
}
igual('aplica: con acentos y en minúsculas', P.juzgadoDePrestamo('Juzgado Primero Mercantil Cancún'), 'JUZGADO PRIMERO MERCANTIL CANCUN');
igual('aplica: el nombre largo de un acuerdo',
    P.juzgadoDePrestamo('Juzgado Segundo Mercantil de Primera Instancia del Distrito Judicial de Cancún, Quintana Roo'), 'JUZGADO SEGUNDO MERCANTIL CANCUN');
igual('aplica: un expediente del TSJ en un mercantil de Cancún', P.juzgadoDePrestamo({ institucion: 'TSJ', juzgado: 'JUZGADO ORAL MERCANTIL CANCUN' }), 'JUZGADO ORAL MERCANTIL CANCUN');
igual('aplica: sin institución se toma como del TSJ', P.juzgadoDePrestamo({ juzgado: 'JUZGADO TERCERO MERCANTIL CANCUN' }), 'JUZGADO TERCERO MERCANTIL CANCUN');
igual('no aplica: el mercantil de Playa', P.juzgadoDePrestamo('JUZGADO MERCANTIL PLAYA'), null);
igual('no aplica: el mercantil de Chetumal', P.juzgadoDePrestamo('JUZGADO MERCANTIL CHETUMAL'), null);
igual('no aplica: un civil de Cancún', P.juzgadoDePrestamo('JUZGADO PRIMERO CIVIL CANCUN'), null);
igual('no aplica: una sala civil y mercantil', P.juzgadoDePrestamo('PRIMERA SALA CIVIL MERCANTIL Y FAMILIAR'), null);
igual('no aplica: un expediente federal aunque diga "mercantil"', P.juzgadoDePrestamo({ institucion: 'PJF', juzgado: 'JUZGADO PRIMERO MERCANTIL CANCUN' }), null);
igual('no aplica: sin juzgado', [P.juzgadoDePrestamo(''), P.juzgadoDePrestamo(null), P.juzgadoDePrestamo({ institucion: 'TSJ' })], [null, null, null]);

// ==================== NÚMERO Y AÑO ====================

igual('número y año por separado', P.numeroYAnio('123/2025'), { numero: '123', anio: '2025' });
igual('sin ceros a la izquierda', P.numeroYAnio('0123/2025'), { numero: '123', anio: '2025' });
igual('con espacios', P.numeroYAnio(' 45 / 2026 '), { numero: '45', anio: '2026' });
igual('dictado: "diagonal"', P.numeroYAnio('88 diagonal 2024'), { numero: '88', anio: '2024' });
igual('con guion', P.numeroYAnio('7-2020'), { numero: '7', anio: '2020' });
igual('año de dos cifras', P.numeroYAnio('123/25'), { numero: '123', anio: '2025' });
igual('con un sufijo', P.numeroYAnio('123/2025-II'), { numero: '123', anio: '2025' });
igual('un número que el formulario no acepta (más de 9999) queda vacío', P.numeroYAnio('12345/2025'), { numero: '', anio: '2025' });
igual('solo el número', P.numeroYAnio('123'), { numero: '123', anio: '' });
igual('nada', [P.numeroYAnio(''), P.numeroYAnio(null), P.numeroYAnio('Sucesión García')], [{ numero: '', anio: '' }, { numero: '', anio: '' }, { numero: '', anio: '' }]);

{
    const t = P.resumenParaCopiar({ juzgado: 'JUZGADO PRIMERO MERCANTIL CANCUN', tipoDocumento: 'DEMANDA', numero: '123', anio: '2025', solicitante: 'Jorge Pérez', correo: 'j@x.mx', identificacion: 'INE' });
    verificar('«Copiar todo»: cada dato con el nombre que usa el formulario',
        ['Órgano judicial: JUZGADO PRIMERO MERCANTIL CANCUN', 'Tipo de documento: DEMANDA', 'Tipo de competencia: MERCANTIL',
         'Número de expediente: 123 / Año: 2025', 'Solicitante: Jorge Pérez', 'Correo: j@x.mx', 'Identificación: INE',
         'Formulario: https://gestionjudicial.tsjqroo.gob.mx/Prestamo/Solicitar'].every(x => t.includes(x)), t);
    verificar('«Copiar todo»: sin líneas vacías si faltan los datos del solicitante',
        !/\n\n|Solicitante: \n|Correo: \n/.test(P.resumenParaCopiar({ juzgado: 'X', numero: '1', anio: '2026' })));
}

// ==================== EL ASISTENTE ====================

const VOZ = leer('docs/js/voice-assistant.js');

async function asistente(casos) {
    for (const caso of casos) {
        const abiertos = [];
        let panelCerrado = false;
        const s = {
            console,
            textoLimpio: (v) => (typeof v === 'string' ? v.trim() : ''),
            ErrorAviso: (m) => { const e = new Error(m); e._esAviso = true; return e; },
            cerrarPanel: () => { panelCerrado = true; },
            resolverExpedienteDeParametros: async () => {
                if (caso.lanza) throw caso.lanza;
                return caso.expediente || null;
            },
            PRESTAMO_EXPEDIENTE: { juzgadoDePrestamo: P.juzgadoDePrestamo, abrir: async (d) => { abiertos.push(d); } }
        };
        vm.createContext(s);
        vm.runInContext(extraerIndentado(VOZ, 'accPrestamoExpediente'), s, { filename: 'voice-assistant.js:accPrestamoExpediente' });
        let mensaje = null, error = null;
        try { mensaje = await s.accPrestamoExpediente(caso.p); } catch (e) { error = e; }
        caso.revisar({ abiertos, panelCerrado, mensaje, error });
    }
}

const casosAsistente = [
    {
        p: { expedienteId: 12 }, expediente: { id: 12, numero: '123/2025', institucion: 'TSJ', juzgado: 'JUZGADO PRIMERO MERCANTIL CANCUN' },
        revisar: (r) => {
            igual('asistente: un expediente suyo abre la ventana con su número y su juzgado', r.abiertos, [{ numero: '123/2025', juzgado: 'JUZGADO PRIMERO MERCANTIL CANCUN', etiqueta: '123/2025' }]);
            verificar('asistente: y cierra su panel para dejarla a la vista', r.panelCerrado);
            verificar('asistente: no dice que ya quedó solicitado', !!r.mensaje && /envíalo allá/.test(r.mensaje) && !/solicitado|enviado/.test(r.mensaje), r.mensaje);
        }
    },
    {
        p: { expedienteId: null, expedienteRef: null, numero: '88/2024', juzgado: 'juzgado segundo mercantil de cancún' },
        revisar: (r) => igual('asistente: uno sin registrar, con número y juzgado dictados', r.abiertos, [{ numero: '88/2024', juzgado: 'JUZGADO SEGUNDO MERCANTIL CANCUN', etiqueta: '88/2024' }])
    },
    {
        p: { numero: '88/2024', juzgado: null },
        revisar: (r) => verificar('asistente: sin juzgado, pregunta en cuál mercantil está y no abre nada',
            !!r.error && r.error._esAviso && /En qué juzgado mercantil de Cancún está el 88\/2024/.test(r.error.message) && !r.abiertos.length, r.error && r.error.message)
    },
    {
        p: {},
        revisar: (r) => verificar('asistente: sin expediente ni número, lo pide', !!r.error && r.error._esAviso && /De qué expediente/.test(r.error.message), r.error && r.error.message)
    },
    {
        p: { expedienteId: 5 }, expediente: { id: 5, numero: '45/2026', institucion: 'TSJ', juzgado: 'JUZGADO PRIMERO CIVIL CANCUN' },
        revisar: (r) => verificar('asistente: un expediente civil no aplica, y lo explica',
            !!r.error && r.error._esAviso && /juzgados mercantiles de Cancún/.test(r.error.message) && /JUZGADO PRIMERO CIVIL CANCUN/.test(r.error.message) && !r.abiertos.length, r.error && r.error.message)
    },
    {
        p: { expedienteId: 9 }, expediente: { id: 9, numero: '486/2026', institucion: 'PJF', juzgado: 'Primer Tribunal Colegiado del Vigésimo Séptimo Circuito' },
        revisar: (r) => verificar('asistente: un expediente federal no aplica', !!r.error && r.error._esAviso && !r.abiertos.length)
    },
    {
        p: { expedienteRef: '999/2026' }, lanza: Object.assign(new Error('No tienes el expediente 999/2026 en tu catálogo.'), { _esAviso: true }),
        revisar: (r) => verificar('asistente: si la referencia no está en su catálogo, se dice eso (no se inventa un juzgado)', !!r.error && /No tienes el expediente 999\/2026/.test(r.error.message) && !r.abiertos.length)
    }
];

// ==================== QUE TODO ESTÉ CONECTADO ====================

function pruebasDeConexion() {
    const index = leer('docs/index.html');
    const iPen = index.indexOf('js/estrados-penales.js');
    const iPre = index.indexOf('<script src="js/prestamo-expediente.js"></script>');
    verificar('index.html carga el módulo', iPre > 0 && iPre > iPen);
    verificar('sw.js lo guarda para usar la app sin conexión', leer('docs/sw.js').includes("'js/prestamo-expediente.js'"));

    const app = leer('docs/js/app.js');
    verificar('app: el botón sale en la tarjeta, en la fila de la tabla y en la tarjeta del archivo', (app.match(/_botonPrestamo\(exp, true\)/g) || []).length === 3);
    verificar('app: y en el detalle del expediente', /_esPrestamoMercantil\(exp\) \? `<button[^`]*PRESTAMO_EXPEDIENTE\.abrirDeExpediente\(\$\{exp\.id\}\);[^`]*📂 Préstamo/.test(app));
    verificar('app: el botón no es gris (btn-secondary): la delegación de las tarjetas lo tomaría por «Editar»',
        /function _botonPrestamo[\s\S]*?class="btn btn-sm btn-info"/.test(app) && !/function _botonPrestamo[^}]*btn-secondary/.test(app.replace(/\/\/[^\n]*/g, '')));
    verificar('app: la tarjeta del archivo también (es justo el caso del archivo del juzgado)', /function renderCardArchivado[\s\S]*?_botonPrestamo\(exp, true\)[\s\S]*?\n\}/.test(app));

    verificar('asistente: la acción existe', /'prestamo_expediente', 'responder'/.test(VOZ) && /case 'prestamo_expediente': mensajeFinal = await accPrestamoExpediente\(p\)/.test(VOZ));
    verificar('asistente: el modelo la conoce, solo para los cuatro mercantiles de Cancún', /19\. "prestamo_expediente"/.test(VOZ) &&
        ['JUZGADO PRIMERO MERCANTIL CANCUN', 'JUZGADO SEGUNDO MERCANTIL CANCUN', 'JUZGADO TERCERO MERCANTIL CANCUN', 'JUZGADO ORAL MERCANTIL CANCUN'].every(j => VOZ.includes(j)));
    verificar('asistente: el modelo sabe que no se envía nada', /NO envía ni guarda nada/.test(VOZ) && /Nunca digas que ya quedó solicitado/.test(VOZ));
    verificar('asistente: no es una acción que pida confirmación (no cambia datos)', !/ACCIONES_MUTANTES = new Set\(\[[^\]]*prestamo_expediente/.test(VOZ));
    verificar('asistente: el contexto reciente recuerda el número y el juzgado del préstamo', /accion === 'prestamo_expediente'\) \{\s*if \(aTexto\(p\.numero\)\) sueltos\.push\(\{ numero: p\.numero, institucion: 'TSJ', organo: p\.juzgado \}\)/.test(VOZ));
    verificar('asistente: está en la guía de comandos', /Pide en préstamo el expediente 123\/2025 del primero mercantil/.test(VOZ));

    const tour = leer('docs/js/tour.js');
    verificar('recorrido de Estrados: también, en la lista de Expedientes TSJ', /titulo: '¿Necesitas el expediente del archivo\?'/.test(tour) && /#lista-expedientes-tsj button\[onclick\*="PRESTAMO_EXPEDIENTE"\]/.test(tour));
    verificar('recorrido de Expedientes: tiene el paso del préstamo, solo si hay un mercantil de Cancún',
        /saltarSi: async \(\) => !document\.querySelector\('#lista-expedientes button\[onclick\*="PRESTAMO_EXPEDIENTE"\]'\)/.test(tour) && /titulo: 'Préstamo de expedientes mercantiles'/.test(tour));

    const sitioGen = leer('herramientas/generar-sitio.js');
    const estrados = leer('estrados-tsj-quintana-roo/index.html');
    verificar('guía del sitio: la página de estrados tiene la sección del préstamo', /id="prestamo-mercantil"/.test(estrados) && /Es para los juzgados Primero, Segundo, Tercero y Oral Mercantil de Cancún\./.test(estrados));
    verificar('guía del sitio: el directorio lleva al préstamo desde los mercantiles de Cancún (y solo desde ahí)', (estrados.match(/sitio-directorio-nota/g) || []).length === 1 && /Cancún - Mercantil[\s\S]{0,900}href="#prestamo-mercantil"/.test(estrados));
    verificar('guía del sitio: la pregunta frecuente está en la página y en sus datos estructurados', (estrados.match(/¿Cómo pido en préstamo un expediente de un juzgado mercantil de Cancún\?/g) || []).length >= 2);
    verificar('guía del sitio: enlaza el formulario oficial, en otra pestaña', estrados.includes('href="https://gestionjudicial.tsjqroo.gob.mx/Prestamo/Solicitar" target="_blank" rel="noopener"'));
    verificar('guía del sitio: la dirección y los juzgados salen del módulo de la app (una sola fuente)', /docs\/js\/prestamo-expediente\.js/.test(sitioGen) && /PRESTAMO\.url/.test(sitioGen));

    const modulo = leer('docs/js/prestamo-expediente.js');
    verificar('la ventana no envía nada al TSJ: solo un enlace que abre su formulario', !/fetch\(|XMLHttpRequest|\.submit\(|method="post"/i.test(modulo) && /target="_blank" rel="noopener"/.test(modulo));
    verificar('los datos del solicitante se guardan en la configuración local', /guardarConfig\(CLAVE_SOLICITANTE/.test(modulo));
}

(async () => {
    await asistente(casosAsistente);
    pruebasDeConexion();
    console.log(`\n  ${pasadas} pasadas, ${fallidas} fallidas\n`);
    if (fallidas) {
        console.log('  Fallos:');
        fallos.forEach(f => console.log('   ✗ ' + f));
        process.exit(1);
    }
    console.log('  ✓ El préstamo de expedientes mercantiles de Cancún está integrado.');
})();
