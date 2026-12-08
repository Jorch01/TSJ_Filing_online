#!/usr/bin/env node
/**
 * Pruebas de las etiquetas (carpetas) que pone el asistente.
 *
 *   node test_voz_etiquetas.js
 *
 * Lo que pasaba: se le pidió crear un expediente para un cliente "y agregarle
 * la etiqueta, es el asunto de Zafiro". La etiqueta ya existía, pero el
 * expediente se creó sin ella: el modelo no sabía que la "etiqueta" de un
 * expediente es su carpeta, y la confirmación enseñaba el resumen del modelo
 * (que sí la prometía) en vez de lo que de verdad se iba a guardar.
 *
 * Ahora:
 *   - la etiqueta pedida se reconoce entre las que hay aunque se diga a medias
 *     ("el asunto de zafiro" → "Zafiro vs Constructora Sol") o con un desliz;
 *   - si no existe se crea, con un color que no esté tomado (un azul claro y
 *     uno marino son el mismo "azul"); si ya están todos, se repite el que
 *     lleva más tiempo sin usarse, que la primera vez es el de la más antigua;
 *   - la confirmación dice qué etiqueta se pone (o "ninguna") y con qué color;
 *   - "deshaz lo último" quita también la etiqueta que se creó.
 *
 * Se carga el código real de docs/js/: el núcleo de acciones completo y las
 * partes del asistente que acomodan la orden, deciden la carpeta y la aplican,
 * sobre una base de datos simulada.
 */

process.env.TZ = 'America/Cancun';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const JS = path.join(__dirname, 'docs', 'js');
const VOZ = fs.readFileSync(path.join(JS, 'voice-assistant.js'), 'utf8');

function extraerIndentado(fuente, nombre) {
    const re = new RegExp('^([ \\t]*)(?:async )?function ' + nombre + '\\s*\\([\\s\\S]*?\\n\\1\\}', 'm');
    const m = re.exec(fuente);
    if (!m) throw new Error(`No se encontró "${nombre}" en voice-assistant.js (¿se renombró?)`);
    return m[0];
}

function extraerSeccion(fuente, titulo) {
    const marca = fuente.indexOf('// ==================== ' + titulo);
    if (marca === -1) throw new Error(`No se encontró la sección "${titulo}" en voice-assistant.js`);
    const siguiente = fuente.indexOf('// ====================', marca + 30);
    return fuente.slice(marca, siguiente === -1 ? undefined : siguiente);
}

let pasadas = 0;
const fallos = [];
function verificar(descripcion, condicion, detalle) {
    if (condicion) { pasadas++; return; }
    fallos.push(descripcion + (detalle ? `\n      ${detalle}` : ''));
}
function igual(descripcion, real, esperado) {
    verificar(descripcion, JSON.stringify(real) === JSON.stringify(esperado),
        `esperado ${JSON.stringify(esperado)}, obtenido ${JSON.stringify(real)}`);
}
async function lanza(fn) {
    try { await fn(); return null; } catch (e) { return e; }
}

// Los colores de la paleta, por nombre, para leer las pruebas.
const AZUL = '#2f67e2', ROJO = '#cb2b29', VERDE = '#0a883f', NARANJA = '#b15307';

// Una base como la del despacho del caso real: la etiqueta "Zafiro vs
// Constructora Sol" ya existe, junto con otras tres, y una archivada.
function crearSandbox() {
    let secuencia = 100;
    const base = { expedientes: [], archivados: [], carpetas: [], eventos: [], notas: [], pendientes: [],
        mensajes: [], confirmaciones: [], fallos: [], hablado: [], refrescosCarpetas: 0 };
    const copia = (x) => x === undefined ? undefined : JSON.parse(JSON.stringify(x));

    const sb = {
        console: { log() {}, warn() {}, error() {} },
        Date, Map, Set, Promise, JSON, Object, Array, String, Number, isNaN, parseInt, setTimeout, Math, Error,
        // --- Base de datos simulada, con las firmas de database.js ---
        agregarExpediente: async (e) => { const id = ++secuencia; base.expedientes.push({ ...copia(e), id }); return id; },
        obtenerExpedientes: async () => copia(base.expedientes),
        obtenerExpedientesArchivados: async () => copia(base.archivados),
        obtenerExpediente: async (id) => copia(base.expedientes.concat(base.archivados).find(e => e.id === id) || null),
        actualizarExpediente: async (id, cambios) => { Object.assign(base.expedientes.find(e => e.id === id), copia(cambios)); },
        eliminarExpediente: async (id) => { base.expedientes = base.expedientes.filter(e => e.id !== id); },
        eliminarDependenciasDeExpediente: async () => {},
        obtenerCarpetas: async () => copia(base.carpetas),
        obtenerCarpeta: async (id) => copia(base.carpetas.find(c => c.id === id) || null),
        agregarCarpeta: async (c) => {
            const id = ++secuencia;
            base.carpetas.push({ ...copia(c), id, archivada: false, fechaCreacion: new Date(Date.UTC(2026, 11, 1) + id).toISOString() });
            return id;
        },
        eliminarCarpeta: async (id) => { base.carpetas = base.carpetas.filter(c => c.id !== id); },
        cargarCarpetasUI: async () => { base.refrescosCarpetas++; },
        obtenerEventos: async () => copia(base.eventos),
        // --- Lo que el asistente pinta o dice: se anota ---
        agregarMensaje: (rol, html) => { base.mensajes.push(html); return null; },
        esc: (t) => String(t == null ? '' : t),
        hablar: (t) => { base.hablado.push(t); },
        seguirEscuchando: () => {},
        pedirConfirmacion: (r, resumen, detalles) => { base.confirmaciones.push({ r, resumen, detalles }); },
        informarFallo: (e) => { base.fallos.push(e.message); }
    };
    sb.window = sb;
    vm.createContext(sb);

    vm.runInContext(fs.readFileSync(path.join(JS, 'acciones-core.js'), 'utf8'), sb, { filename: 'acciones-core.js' });
    vm.runInContext(`var pilaDeshacer = []; var loteDeshacer = null; var conversacion = [];
                     var estado = ''; var Estado = { ESPERANDO_DATO: 'esperando_dato' };`, sb);
    for (const n of ['normalizar', 'pad', 'normalizarHora', 'fechaLocalISO', 'textoLimpio', 'toast',
                     'registrarDeshacer', 'accDeshacer', 'revertirEntrada', 'enLote', 'ErrorAviso', 'ErrorEleccion',
                     'resolverExpedienteDeParametros', 'matchJuzgadoTSJ', 'carpetaDelPlan',
                     'accCrearExpediente', 'accEditarExpediente', 'accMoverACarpeta',
                     'accCrearEvento', 'accCrearPendiente', 'accCrearNota', 'accArchivarExpediente']) {
        vm.runInContext(extraerIndentado(VOZ, n), sb, { filename: 'voice-assistant.js:' + n });
    }
    for (const seccion of ['ÓRDENES DEL MODELO', 'ETIQUETAS (CARPETAS)', 'TEXTO DE LA CONFIRMACIÓN', 'VARIAS ACCIONES A LA VEZ']) {
        vm.runInContext(extraerSeccion(VOZ, seccion), sb, { filename: 'voice-assistant.js:' + seccion });
    }
    const busquedas = /^[ \t]*const ACCIONES_BUSQUEDA = new Set\(\[[^\]]*\]\);/m.exec(VOZ);
    if (!busquedas) throw new Error('No se encontró ACCIONES_BUSQUEDA (¿se renombró?)');
    vm.runInContext(busquedas[0].trim(), sb, { filename: 'voice-assistant.js:ACCIONES_BUSQUEDA' });

    const fecha = (dia) => new Date(Date.UTC(2025, 0, dia)).toISOString();
    base.carpetas.push(
        // Hechas a mano: el formulario proponía siempre el mismo azul.
        { id: 1, nombre: 'Zafiro vs Constructora Sol', color: '#3b82f6', fechaCreacion: fecha(1) },
        { id: 2, nombre: 'AHO', color: '#3b82f6', fechaCreacion: fecha(2) },
        { id: 3, nombre: 'Caso Pérez vs IMSS', color: '#ef4444', fechaCreacion: fecha(3) },
        { id: 4, nombre: 'Pérez Ruiz', color: '#22c55e', fechaCreacion: fecha(4) },
        { id: 5, nombre: 'Ramírez laboral', color: '#9333ea', fechaCreacion: fecha(5), archivada: true }
    );
    base.expedientes.push(
        { id: 10, numero: '123/2025', institucion: 'OTRO', juzgado: 'IMSS', carpetaId: 3 },
        { id: 11, numero: '45/2026', institucion: 'OTRO', juzgado: 'SAT' },
        { id: 12, numero: '78/2024', institucion: 'OTRO', juzgado: 'Notaría 12' }
    );
    return { sb, base };
}

const correr = (sb, codigo) => vm.runInContext(codigo, sb);
const pasar = (sb, nombre, valor) => { sb[nombre] = JSON.parse(JSON.stringify(valor)); };

// ==================== EL COLOR DE UNA ETIQUETA NUEVA ====================

function pruebaColores() {
    const { sb } = crearSandbox();
    const color = (carpetas) => { pasar(sb, '__c', carpetas); return correr(sb, 'colorParaCarpetaNueva(__c)'); };
    const c = (id, hex, extra = {}) => ({ id, nombre: 'C' + id, color: hex, fechaCreacion: new Date(Date.UTC(2025, 0, id)).toISOString(), ...extra });

    igual('sin etiquetas: el primer color de la paleta', color([]).color, AZUL);
    igual('el azul que proponía el formulario ya ocupa el azul', color([c(1, '#3b82f6')]).color, ROJO);
    igual('un azul claro también es "azul"', color([c(1, '#93c5fd')]).color, ROJO);
    igual('y un azul marino', color([c(1, '#1e40af')]).color, ROJO);
    igual('se salta todos los tomados, en orden', color([c(1, '#3b82f6'), c(2, '#ef4444'), c(3, '#22c55e')]).color, NARANJA);
    igual('un gris no ocupa ningún color', color([c(1, '#6c757d'), c(2, '#000000'), c(3, '#ffffff')]).color, AZUL);
    igual('una etiqueta sin color válido, tampoco', color([c(1, 'no-es-color'), c(2, undefined)]).color, AZUL);
    igual('las archivadas ya no están a la vista: no cuentan', color([c(1, '#3b82f6', { archivada: true })]).color, AZUL);
    // Un rojo anaranjado se confunde con los dos.
    const ambos = color([c(1, '#3b82f6'), c(2, '#c2410c')]);
    verificar('un color a medio camino ocupa los dos tonos', ambos.color !== ROJO && ambos.color !== NARANJA, JSON.stringify(ambos));
    igual('dice el nombre del color', color([]).nombre, 'azul');
    igual('y que no se repite', color([]).repetido, false);

    // Todos tomados: se repite el de la etiqueta más antigua, y luego el siguiente.
    const paleta = correr(sb, 'PALETA_CARPETAS.map(t => t.color)');
    verificar('la paleta tiene varios colores', paleta.length >= 10, String(paleta.length));
    const todas = paleta.map((hex, i) => c(i + 1, hex));
    // La más antigua es la última de la paleta: se repite la suya.
    todas[todas.length - 1].fechaCreacion = new Date(Date.UTC(2020, 0, 1)).toISOString();
    const repetido = color(todas);
    igual('todos tomados: repite el de la etiqueta más antigua', repetido.color, paleta[paleta.length - 1]);
    igual('y avisa que es repetido', repetido.repetido, true);
    // Ya repetido, la próxima repite el que sigue sin usarse más tiempo: el primero.
    const siguiente = color(todas.concat(c(99, repetido.color)));
    igual('la siguiente repite el que lleva más tiempo sin usarse', siguiente.color, paleta[0]);

    // Distancia de tono: lo que es "el mismo color" y lo que no.
    const d = (a, b) => correr(sb, `distanciaDeTonos(${JSON.stringify(a)}, ${JSON.stringify(b)})`);
    verificar('azul claro y azul: mismo tono', d('#93c5fd', AZUL) < 0.35);
    verificar('azul y rojo: muy distintos', d(AZUL, ROJO) > 1);
    verificar('rojo y naranja de la paleta no se confunden entre sí', d(ROJO, NARANJA) > 0.35);
    verificar('dos colores de la paleta nunca se confunden', paleta.every((a, i) => paleta.every((b, j) => i === j || d(a, b) > 0.35)));
}

// ==================== CUÁL ETIQUETA SE NOMBRÓ ====================

function pruebaNombres() {
    const { sb, base } = crearSandbox();
    pasar(sb, '__c', base.carpetas);
    const buscar = (texto, opciones) => {
        const r = correr(sb, `buscarCarpetaPorNombre(${JSON.stringify(texto)}, __c, ${JSON.stringify(opciones || {})})`);
        return r.carpeta ? r.carpeta.nombre : r.estado === 'ambigua' ? 'AMBIGUA: ' + r.candidatas.map(x => x.nombre).join(' | ') : 'NINGUNA';
    };
    igual('el caso real: "el asunto de zafiro"', buscar('el asunto de zafiro'), 'Zafiro vs Constructora Sol');
    igual('una parte del nombre basta', buscar('Zafiro'), 'Zafiro vs Constructora Sol');
    igual('con un desliz al dictar', buscar('safiro'), 'Zafiro vs Constructora Sol');
    igual('o en plural', buscar('los zafiros'), 'Zafiro vs Constructora Sol');
    igual('"contra" es "vs"', buscar('zafiro contra constructora sol'), 'Zafiro vs Constructora Sol');
    igual('mayúsculas y acentos dan igual', buscar('aho'), 'AHO');
    igual('"la etiqueta" y "la carpeta" no son parte del nombre', [buscar('la etiqueta AHO'), buscar('carpeta de aho')], ['AHO', 'AHO']);
    igual('una palabra corta va exacta: "AHO" no es "AHORA"', buscar('ahora'), 'NINGUNA');
    igual('si encajan dos igual, no escoge', buscar('Pérez'), 'AMBIGUA: Caso Pérez vs IMSS | Pérez Ruiz');
    igual('con más datos, sí', buscar('Pérez IMSS'), 'Caso Pérez vs IMSS');
    igual('decir más que su nombre es otra etiqueta: "AHO Sur" no es "AHO"', buscar('AHO Sur'), 'NINGUNA');
    igual('una archivada vale por su nombre (crear otra igual se fusionaría)', buscar('Ramírez laboral'), 'Ramírez laboral');
    igual('pero no por parecido', buscar('ramirez'), 'NINGUNA');
    igual('pidiendo una NUEVA no se busca por parecido', buscar('zafiro', { soloExacta: true }), 'NINGUNA');
    igual('aunque por su nombre exacto sigue siendo la misma', buscar('AHO', { soloExacta: true }), 'AHO');

    const limpio = (t) => correr(sb, `nombreParaCarpetaNueva(${JSON.stringify(t)})`);
    igual('el nombre de una nueva va sin "la etiqueta nueva"', limpio('la etiqueta nueva Grupo Sol'), 'Grupo Sol');
    igual('sin comillas', limpio('“Grupo Sol”'), 'Grupo Sol');
    igual('"Caso" sí puede ser parte del nombre', limpio('Caso Martínez'), 'Caso Martínez');
    igual('"carpeta de X" es X', limpio('carpeta de García'), 'García');
    igual('sin nombre no queda nada', limpio('la etiqueta'), '');
}

// ==================== LA ORDEN DEL MODELO ====================

function pruebaOrden() {
    const { sb } = crearSandbox();
    const acomodar = (orden) => { pasar(sb, '__o', orden); return correr(sb, 'normalizarOrden(__o)'); };

    let o = acomodar({ accion: 'crear_expediente', parametros: { valor: '9/2026', etiqueta: 'Zafiro' } });
    igual('"etiqueta" es la carpeta', o.parametros.carpeta, 'Zafiro');
    o = acomodar({ accion: 'crear_expediente', parametros: { valor: '9/2026', etiquetas: ['Zafiro', 'Urgente'] } });
    igual('de una lista, la primera', o.parametros.carpeta, 'Zafiro');
    igual('y las demás se avisan: lleva una sola', o.parametros.carpetasDeMas, ['Urgente']);
    o = acomodar({ accion: 'crear_expediente', parametros: { valor: '9/2026', carpetaId: 'Zafiro' } });
    igual('un nombre puesto en carpetaId es un nombre', [o.parametros.carpeta, o.parametros.carpetaId], ['Zafiro', null]);
    o = acomodar({ accion: 'mover_a_carpeta', parametros: { expedienteId: 11, carpeta: { id: 2, nombre: 'AHO' } } });
    igual('un objeto {id, nombre}', [o.parametros.carpetaId, o.parametros.carpeta], [2, 'AHO']);
    o = acomodar({ accion: 'mover_a_carpeta', parametros: { expedienteId: 11, carpetaId: '2' } });
    igual('un id en texto', o.parametros.carpetaId, 2);
    o = acomodar({ accion: 'crear_expediente', parametros: { valor: '9/2026', carpeta: 'Grupo Sol', etiquetaNueva: true } });
    igual('"etiquetaNueva" es carpetaNueva', o.parametros.carpetaNueva, true);

    // Crear y etiquetar en dos partes es una sola cosa.
    o = acomodar({ accion: 'varias', parametros: { acciones: [
        { accion: 'crear_expediente', parametros: { valor: '345/2026', institucion: 'OTRO', cliente: 'Juan Pérez' } },
        { accion: 'mover_a_carpeta', parametros: { expedienteRef: '345/2026', carpeta: 'Zafiro' } }
    ] } });
    igual('crear + etiquetar ese mismo expediente → crear_expediente con su carpeta', [o.accion, o.parametros.carpeta, o.parametros.cliente], ['crear_expediente', 'Zafiro', 'Juan Pérez']);
    o = acomodar([
        { accion: 'crear_expediente', parametros: { valor: '345/2026', institucion: 'OTRO' } },
        { accion: 'mover_a_carpeta', parametros: { etiqueta: 'Zafiro' } }
    ]);
    igual('también si llega como lista y sin decir cuál expediente', [o.accion, o.parametros.carpeta], ['crear_expediente', 'Zafiro']);
    o = acomodar({ accion: 'varias', parametros: { acciones: [
        { accion: 'crear_expediente', parametros: { valor: '345/2026', institucion: 'OTRO' } },
        { accion: 'mover_a_carpeta', parametros: { expedienteRef: '1345/2026', carpeta: 'Zafiro' } }
    ] } });
    igual('pero no si la etiqueta es para otro expediente', o.accion, 'varias');

    o = acomodar({ accion: 'editar_expediente', parametros: { expedienteRef: '45/2026', cambios: { etiqueta: 'AHO' } } });
    igual('editar solo la etiqueta es mover_a_carpeta', [o.accion, o.parametros.carpeta, o.parametros.expedienteRef], ['mover_a_carpeta', 'AHO', '45/2026']);
    o = acomodar({ accion: 'editar_expediente', parametros: { expedienteRef: '45/2026', carpeta: 'AHO', cambios: { comentario: 'x' } } });
    igual('con otros cambios, la carpeta suelta entra a "cambios"', [o.accion, o.parametros.cambios.carpeta, o.parametros.carpeta], ['editar_expediente', 'AHO', undefined]);

    // El resumen promete etiqueta y los parámetros no la traen: se rehace.
    const problema = (orden) => { pasar(sb, '__o', orden); return correr(sb, 'problemaDeOrden(normalizarOrden(__o))'); };
    verificar('resumen con etiqueta y sin "carpeta": se le pide rehacerla',
        /etiqueta/.test(problema({ accion: 'crear_expediente', parametros: { valor: '9/2026' }, resumen: 'Crear el expediente 9/2026 con la etiqueta Zafiro' }) || ''));
    igual('"sin etiqueta" no es problema', problema({ accion: 'crear_expediente', parametros: { valor: '9/2026' }, resumen: 'Crear el 9/2026 sin etiqueta' }), null);
    igual('con la carpeta puesta, tampoco', problema({ accion: 'crear_expediente', parametros: { valor: '9/2026', carpeta: 'Zafiro' }, resumen: 'Crear el 9/2026 con la etiqueta Zafiro' }), null);
}

// ==================== EL CASO REAL: CREAR CON SU ETIQUETA ====================

async function pruebaCasoReal() {
    const { sb, base } = crearSandbox();
    // Lo que manda el modelo para "crea el expediente 345/2026 … para el
    // cliente Juan Pérez y agrégale la etiqueta, es el asunto de zafiro".
    pasar(sb, '__r', { accion: 'crear_expediente', resumen: 'Crear el expediente 345/2026 con la etiqueta del asunto de Zafiro',
        parametros: { tipoRegistro: 'numero', valor: '345/2026', institucion: 'OTRO', juzgado: 'Junta Local', cliente: 'Juan Pérez', carpeta: 'el asunto de zafiro' } });
    await correr(sb, 'prepararConCarpeta(normalizarOrden(__r))');
    igual('se pide confirmar, sin fallos', [base.confirmaciones.length, base.fallos], [1, []]);
    const conf = base.confirmaciones[0];
    verificar('la confirmación dice cuál etiqueta se pone, ya resuelta', conf.detalles.includes('Etiqueta: 📁 Zafiro vs Constructora Sol'), JSON.stringify(conf.detalles));
    verificar('y el cliente', conf.detalles.includes('Cliente: Juan Pérez'), JSON.stringify(conf.detalles));
    igual('preparar no crea nada', [base.expedientes.length, base.carpetas.length], [3, 5]);

    // "Sí": se ejecuta con lo que se enseñó.
    sb.__conf = conf;
    const msg = await correr(sb, 'accCrearExpediente(__conf.r.parametros, __conf.r._plan)');
    const nuevo = base.expedientes.find(e => e.numero === '345/2026');
    igual('el expediente queda con la etiqueta que ya existía', nuevo && nuevo.carpetaId, 1);
    igual('y con su cliente', nuevo && nuevo.cliente, 'Juan Pérez');
    igual('no se crea otra etiqueta', base.carpetas.length, 5);
    verificar('el mensaje lo dice', /con la etiqueta “Zafiro vs Constructora Sol”/.test(msg), msg);

    await correr(sb, 'accDeshacer()');
    igual('deshacer quita el expediente', base.expedientes.some(e => e.numero === '345/2026'), false);
    igual('pero no la etiqueta, que ya existía', base.carpetas.some(c => c.id === 1), true);
}

async function pruebaEtiquetaNueva() {
    const { sb, base } = crearSandbox();
    pasar(sb, '__r', { accion: 'crear_expediente', resumen: 'Crear el expediente 9/2026',
        parametros: { tipoRegistro: 'numero', valor: '9/2026', institucion: 'OTRO', juzgado: 'SAT', carpeta: 'Grupo Sol' } });
    await correr(sb, 'prepararConCarpeta(normalizarOrden(__r))');
    const conf = base.confirmaciones[0];
    // Tomados: azul (dos), rojo y verde. La archivada (morado) no cuenta.
    verificar('la confirmación avisa que la etiqueta es nueva y su color', conf && conf.detalles.includes('Etiqueta nueva: 📁 Grupo Sol, en naranja'), conf && JSON.stringify(conf.detalles));
    igual('preparar no la crea todavía', base.carpetas.length, 5);

    sb.__conf = conf;
    const msg = await correr(sb, 'accCrearExpediente(__conf.r.parametros, __conf.r._plan)');
    const carpeta = base.carpetas.find(c => c.nombre === 'Grupo Sol');
    igual('se crea con el color libre', carpeta && carpeta.color, NARANJA);
    igual('y el expediente queda en ella', base.expedientes.find(e => e.numero === '9/2026').carpetaId, carpeta && carpeta.id);
    verificar('la pantalla se entera de la etiqueta nueva', base.refrescosCarpetas >= 1);
    verificar('el mensaje dice que es nueva y su color', /etiqueta nueva “Grupo Sol” \(naranja\)/.test(msg), msg);
    igual('un solo "deshaz" para las dos cosas', correr(sb, 'pilaDeshacer.length'), 1);

    await correr(sb, 'accDeshacer()');
    igual('deshacer quita el expediente', base.expedientes.some(e => e.numero === '9/2026'), false);
    igual('y la etiqueta que se creó para él', base.carpetas.some(c => c.nombre === 'Grupo Sol'), false);

    // Una nueva cuyo nombre limpio ya existe: no se duplica.
    base.confirmaciones.length = 0;
    pasar(sb, '__r', { accion: 'crear_expediente', parametros: { valor: '10/2026', institucion: 'OTRO', carpeta: 'la etiqueta nueva AHO', carpetaNueva: true } });
    await correr(sb, 'prepararConCarpeta(normalizarOrden(__r))');
    verificar('"la etiqueta nueva AHO" es la AHO que ya existe', base.confirmaciones[0] && base.confirmaciones[0].detalles.includes('Etiqueta: 📁 AHO'), JSON.stringify(base.confirmaciones[0] && base.confirmaciones[0].detalles));

    // Sin etiqueta: la confirmación lo dice, para notar si faltó.
    base.confirmaciones.length = 0;
    pasar(sb, '__r', { accion: 'crear_expediente', parametros: { valor: '11/2026', institucion: 'OTRO' } });
    await correr(sb, 'prepararConCarpeta(normalizarOrden(__r))');
    verificar('sin etiqueta, la confirmación dice "ninguna"', base.confirmaciones[0] && base.confirmaciones[0].detalles.includes('Etiqueta: ninguna'), JSON.stringify(base.confirmaciones[0] && base.confirmaciones[0].detalles));
}

async function pruebaPreguntas() {
    const { sb, base } = crearSandbox();
    correr(sb, `conversacion = [{ role: 'user', content: 'ponle la etiqueta de Pérez al 45/2026' }, { role: 'assistant', content: '{}' }]`);
    pasar(sb, '__r', { accion: 'mover_a_carpeta', parametros: { expedienteRef: '45/2026', carpeta: 'Pérez' } });
    await correr(sb, 'prepararConCarpeta(normalizarOrden(__r))');
    igual('dos etiquetas encajan: no confirma nada', base.confirmaciones.length, 0);
    verificar('pregunta cuál, con las opciones', base.mensajes.some(m => /❓/.test(m) && /Caso Pérez vs IMSS/.test(m) && /Pérez Ruiz/.test(m)), JSON.stringify(base.mensajes));
    igual('y sigue escuchando la respuesta', correr(sb, 'estado'), 'esperando_dato');
    verificar('el modelo ve la pregunta para rehacer la orden', /La app preguntó/.test(correr(sb, 'conversacion[1].content')));

    base.mensajes.length = 0;
    pasar(sb, '__r', { accion: 'mover_a_carpeta', parametros: { expedienteRef: '45/2026', carpetaId: 99 } });
    await correr(sb, 'prepararConCarpeta(normalizarOrden(__r))');
    verificar('un id que no existe también se pregunta', base.mensajes.some(m => /No encontré esa carpeta/.test(m)), JSON.stringify(base.mensajes));
    igual('sin crear ni mover nada', [base.carpetas.length, base.expedientes.find(e => e.id === 11).carpetaId], [5, undefined]);
}

// ==================== PONERLA, CAMBIARLA, QUITARLA ====================

async function pruebaMover() {
    const { sb, base } = crearSandbox();
    pasar(sb, '__r', { accion: 'mover_a_carpeta', parametros: { expedienteRef: '45/2026', carpeta: 'zafiro' } });
    await correr(sb, 'prepararConCarpeta(normalizarOrden(__r))');
    sb.__conf = base.confirmaciones[0];
    verificar('confirmación: qué etiqueta', sb.__conf && sb.__conf.detalles.includes('Etiqueta: 📁 Zafiro vs Constructora Sol'), JSON.stringify(sb.__conf && sb.__conf.detalles));
    verificar('con un nombre que dice de etiquetas', /Cambiar la etiqueta \(carpeta\)/.test(sb.__conf.resumen), sb.__conf.resumen);
    let msg = await correr(sb, 'accMoverACarpeta(__conf.r.parametros, __conf.r._plan)');
    igual('queda con la etiqueta', base.expedientes.find(e => e.id === 11).carpetaId, 1);
    verificar('y lo dice', /movido a la carpeta “Zafiro vs Constructora Sol”/.test(msg), msg);

    // Sin plan (al reanudar tras elegir el expediente): se decide ahí mismo.
    msg = await correr(sb, `accMoverACarpeta({ expedienteId: 12, carpeta: 'Notarías' })`);
    const notarias = base.carpetas.find(c => c.nombre === 'Notarías');
    verificar('sin plan también crea la que falta, con color libre', notarias && notarias.color === NARANJA, JSON.stringify(notarias));
    igual('y lo pone', base.expedientes.find(e => e.id === 12).carpetaId, notarias && notarias.id);

    await correr(sb, 'accDeshacer()');
    igual('deshacer lo regresa sin carpeta', base.expedientes.find(e => e.id === 12).carpetaId, null);
    igual('y borra la etiqueta que se creó', base.carpetas.some(c => c.nombre === 'Notarías'), false);

    // Quitarla.
    base.confirmaciones.length = 0;
    pasar(sb, '__r', { accion: 'mover_a_carpeta', parametros: { expedienteRef: '123/2025', carpeta: null } });
    await correr(sb, 'prepararConCarpeta(normalizarOrden(__r))');
    verificar('quitarla también se dice', base.confirmaciones[0].detalles.includes('Etiqueta: se le quita la que tenga'), JSON.stringify(base.confirmaciones[0].detalles));
    sb.__conf = base.confirmaciones[0];
    await correr(sb, 'accMoverACarpeta(__conf.r.parametros, __conf.r._plan)');
    igual('y queda sin carpeta', base.expedientes.find(e => e.id === 10).carpetaId, null);

    // Editar el cliente y la etiqueta a la vez.
    base.confirmaciones.length = 0;
    pasar(sb, '__r', { accion: 'editar_expediente', parametros: { expedienteId: 10, cambios: { cliente: 'IMSS', etiqueta: 'AHO' } } });
    await correr(sb, 'prepararConCarpeta(normalizarOrden(__r))');
    sb.__conf = base.confirmaciones[0];
    verificar('editar: la confirmación enseña el cliente y la etiqueta', sb.__conf.detalles.includes('cliente → IMSS') && sb.__conf.detalles.includes('Etiqueta: 📁 AHO'), JSON.stringify(sb.__conf.detalles));
    await correr(sb, 'accEditarExpediente(__conf.r.parametros, __conf.r._plan)');
    const e10 = base.expedientes.find(e => e.id === 10);
    igual('y aplica los dos', [e10.cliente, e10.carpetaId], ['IMSS', 2]);
}

// La etiqueta que se crea queda vacía si falla el alta del expediente.
async function pruebaSiFallaElAlta() {
    const { sb, base } = crearSandbox();
    sb.agregarExpediente = async () => { throw new Error('la base no respondió'); };
    const e = await lanza(() => correr(sb, `accCrearExpediente({ valor: '1/2026', institucion: 'OTRO', carpeta: 'Grupo Mar' })`));
    verificar('el fallo se dice', e && /la base no respondió/.test(e.message), e && e.message);
    igual('y no deja una etiqueta huérfana', base.carpetas.some(c => c.nombre === 'Grupo Mar'), false);
}

// ==================== VARIAS A LA VEZ ====================

async function pruebaLote() {
    const { sb, base } = crearSandbox();
    pasar(sb, '__o', { acciones: [
        { accion: 'mover_a_carpeta', parametros: { expedienteId: 11, carpeta: 'Grupo Sol' } },
        { accion: 'mover_a_carpeta', parametros: { expedienteId: 12, carpeta: 'Grupo Sol' } },
        { accion: 'mover_a_carpeta', parametros: { expedienteId: 10, carpeta: 'Grupo Mar' } }
    ] });
    const plan = await correr(sb, 'planVarias(normalizarOrden({ accion: "varias", parametros: __o }).parametros)');
    verificar('la lista dice que son nuevas y su color',
        plan.detalles.filter(d => /carpeta nueva “Grupo Sol” \(naranja\)/.test(d)).length === 2 && plan.detalles.some(d => /carpeta nueva “Grupo Mar” \(morado\)/.test(d)),
        JSON.stringify(plan.detalles));
    sb.__plan = plan;
    await correr(sb, 'aplicarVarias(__plan)');
    const sol = base.carpetas.filter(c => c.nombre === 'Grupo Sol');
    igual('la misma etiqueta nueva se crea una sola vez', sol.length, 1);
    igual('y quedan los dos en ella', [11, 12].map(id => base.expedientes.find(e => e.id === id).carpetaId), [sol[0].id, sol[0].id]);
    const mar = base.carpetas.find(c => c.nombre === 'Grupo Mar');
    igual('dos nuevas en una orden: colores distintos', [sol[0].color, mar && mar.color], [NARANJA, '#894ace']);

    await correr(sb, 'accDeshacer()');
    igual('un solo "deshaz" quita las dos etiquetas nuevas', base.carpetas.filter(c => /Grupo/.test(c.nombre)).length, 0);
    igual('y regresa los expedientes', [10, 11, 12].map(id => base.expedientes.find(e => e.id === id).carpetaId), [3, null, null]);

    // Una ambigua frena toda la orden y dice cuáles.
    pasar(sb, '__o', { acciones: [{ accion: 'mover_a_carpeta', parametros: { expedienteId: 11, carpeta: 'Pérez' } }] });
    const e = await lanza(() => correr(sb, 'planVarias(normalizarOrden({ accion: "varias", parametros: __o }).parametros)'));
    verificar('en un lote, la ambigua se dice con sus opciones', e && e._esLote && /Caso Pérez vs IMSS/.test(e.message), e && e.message);
}

(async () => {
    try {
        pruebaColores();
        pruebaNombres();
        pruebaOrden();
        await pruebaCasoReal();
        await pruebaEtiquetaNueva();
        await pruebaPreguntas();
        await pruebaMover();
        await pruebaSiFallaElAlta();
        await pruebaLote();
    } catch (e) {
        fallos.push('excepción: ' + (e && e.stack || e));
    }
    console.log(`\n${pasadas} pasadas, ${fallos.length} fallidas`);
    if (fallos.length) {
        console.log('\nFallos:');
        fallos.forEach(f => console.log('  ✗ ' + f));
        process.exit(1);
    }
    console.log('\n✓ El asistente pone las etiquetas que se le piden, y las nuevas con un color libre.');
})();
