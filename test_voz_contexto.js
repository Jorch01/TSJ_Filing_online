#!/usr/bin/env node
/**
 * Peticiones encadenadas al asistente: el CONTEXTO RECIENTE.
 *
 *   node test_voz_contexto.js
 *
 * Al terminar cada acción el asistente vacía la conversación con el modelo
 * (así no repite nada que no se le pidió). Con ella se iba también de qué se
 * hablaba: «ábreme los estrados del 456/2025 del primero civil» y después
 * «regístralo» volvía a pedir el número y el juzgado. Ahora cada intercambio
 * deja un resumen —qué pidió, qué hizo la app y con qué asuntos— que va en el
 * prompt del siguiente. Aquí se fija qué se recuerda de cada tipo de orden,
 * cómo se agrupa, cómo se sabe si el asunto ya está en el catálogo y cuándo
 * caduca.
 *
 * Se carga el código real de docs/js/voice-assistant.js, no una copia.
 */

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

// Un asistente nuevo: la sección del contexto con los ayudantes que usa.
function nuevo() {
    const sb = { console: { log() {}, warn() {}, error() {} }, Date };
    vm.createContext(sb);
    vm.runInContext('var conversacion = [];', sb);
    for (const n of ['normalizar', 'textoLimpio', 'nombreDeAccion', 'textosDe']) {
        vm.runInContext(extraerIndentado(VOZ, n), sb, { filename: 'voice-assistant.js:' + n });
    }
    vm.runInContext(extraerSeccion(VOZ, 'CONTEXTO RECIENTE'), sb, { filename: 'voice-assistant.js:contexto' });
    // Acceso a las variables de la sección (son let: no quedan en el sandbox).
    vm.runInContext(`
        globalThis.__ctx = {
            pedir(t) { pedidosDelIntercambio.push(t); conversacion.push({ role: 'user', content: t }); },
            orden(o) { ordenEnCurso = o; },
            cerrar: (r) => cerrarIntercambio(r),
            ver: (exps, ahora) => contextoParaElModelo(exps, ahora == null ? Date.now() : ahora),
            crudo: () => contextoReciente,
            envejecer(ms) { contextoReciente.forEach(c => { c.cuando -= ms; }); },
            pendientes: () => pedidosDelIntercambio.slice(),
            conversacion: () => conversacion.slice(),
            orden_: () => ordenEnCurso,
            asuntos: (accion, p, plan) => agruparAsuntos(asuntosDeOrden(accion, p, plan)),
            clave: (v) => claveDeNumero(v),
            esNumero: (v) => pareceNumeroDeExpediente(v),
            MAX_CONTEXTO, VIDA_CONTEXTO_MS
        };`, sb);
    return sb.__ctx;
}

// Una búsqueda del TSJ ya resuelta, como la arma planBuscarTSJ.
const consultaTSJ = (numero, juzgado) => ({ institucion: 'TSJ', numero, organo: juzgado, tipo: '', etiqueta: `${numero} — ${juzgado}`, url: 'https://x', ventana: null });
const consultaPJF = (numero, organo, tipo) => ({ institucion: 'PJF', numero, organo, tipo, etiqueta: `${tipo} ${numero} — ${organo}`, url: 'https://y', ventana: 'v' });
const P1_27 = 'Primer Tribunal Colegiado del Vigésimo Séptimo Circuito';

// ==================== LO BÁSICO ====================

{
    const c = nuevo();
    c.pedir('ábreme los estrados del 456/2025 del primero civil de Cancún');
    c.orden({ accion: 'buscar_tsj', parametros: { valor: '456/2025', juzgado: 'JUZGADO PRIMERO CIVIL CANCUN' },
              _plan: { consultas: [consultaTSJ('456/2025', 'JUZGADO PRIMERO CIVIL CANCUN')], avisos: [] } });
    c.cerrar('Abrí la búsqueda de "456/2025" en JUZGADO PRIMERO CIVIL CANCUN.');
    const ctx = c.ver([]);
    igual('estrados del TSJ: se recuerda qué pidió', ctx[0].pidio, ['ábreme los estrados del 456/2025 del primero civil de Cancún']);
    igual('estrados del TSJ: qué hizo la app', [ctx[0].hizo, ctx[0].resultado], ['buscar_tsj', 'Abrí la búsqueda de "456/2025" en JUZGADO PRIMERO CIVIL CANCUN.']);
    igual('estrados del TSJ: el asunto con su número y su juzgado exacto, y que no está en el catálogo',
        ctx[0].asuntos, [{ numero: '456/2025', institucion: 'TSJ', juzgado: 'JUZGADO PRIMERO CIVIL CANCUN', enCatalogo: false }]);
    verificar('estrados del TSJ: dice hace cuánto', /^hace /.test(ctx[0].hace), ctx[0].hace);
    igual('al cerrar se vacían la conversación, lo pedido y la orden', [c.conversacion().length, c.pendientes().length, c.orden_()], [0, 0, null]);
}

{
    const c = nuevo();
    c.pedir('busca la queja y el amparo directo 486/2026 en el primer colegiado del 27');
    c.orden({ accion: 'buscar_pjf', parametros: {}, _plan: { consultas: [consultaPJF('486/2026', P1_27, 'Queja'), consultaPJF('486/2026', P1_27, 'Amparo Directo')], avisos: [] } });
    c.cerrar('Abriendo…');
    igual('PJF: el mismo número con dos tipos es UN asunto con sus tipos', c.ver([])[0].asuntos,
        [{ numero: '486/2026', institucion: 'PJF', juzgado: P1_27, tiposAsunto: ['Queja', 'Amparo Directo'], enCatalogo: false }]);
}

{
    const c = nuevo();
    c.pedir('busca el 77/2026 en todos los juzgados');
    const consultas = Array.from({ length: 9 }, (_, i) => consultaTSJ('77/2026', 'JUZGADO ' + (i + 1)));
    c.orden({ accion: 'buscar_tsj', parametros: {}, _plan: { consultas, avisos: [] } });
    c.cerrar('Son 9 consultas…');
    const a = c.ver([])[0].asuntos[0];
    igual('muchos juzgados: los órganos van en lista, recortada', a.organos, ['JUZGADO 1', 'JUZGADO 2', 'JUZGADO 3', 'JUZGADO 4', 'JUZGADO 5', 'y 4 más']);
    verificar('muchos juzgados: sin "juzgado" suelto (no hay uno solo)', a.juzgado === undefined);
}

// ==================== SIN PLAN: DE LOS PARÁMETROS ====================

{
    const c = nuevo();
    c.pedir('busca el 123/2025 en el primero civil y el amparo indirecto 45/2026 en el primero de distrito');
    c.orden({ accion: 'buscar_varios', parametros: { busquedas: [
        { accion: 'buscar_tsj', parametros: { valor: '123/2025', juzgado: 'JUZGADO PRIMERO CIVIL CANCUN' } },
        { accion: 'buscar_pjf', parametros: { numero: '45/2026', organismo: 'juzgado primero de distrito en quintana roo', tipoAsunto: 'amparo indirecto' } }
    ] } });
    c.cerrar('No pude abrir…');
    igual('varias búsquedas sin plan: un asunto por cada una, de los parámetros', c.ver([])[0].asuntos, [
        { numero: '123/2025', institucion: 'TSJ', juzgado: 'JUZGADO PRIMERO CIVIL CANCUN', enCatalogo: false },
        { numero: '45/2026', institucion: 'PJF', juzgado: 'juzgado primero de distrito en quintana roo', tipoAsunto: 'amparo indirecto', enCatalogo: false }
    ]);
}

igual('"varias" para un grupo: se recuerda el grupo',
    nuevo().asuntos('varias', { acciones: [{ accion: 'crear_pendiente', parametros: { titulo: 'x', paraTodosLosDe: 'AHO' } }] }),
    [{ grupo: 'AHO' }]);
igual('crear_expediente: número, institución, juzgado y tipo',
    nuevo().asuntos('crear_expediente', { tipoRegistro: 'numero', valor: '12/2026', institucion: 'PJF', juzgado: 'primer colegiado del 27', tipoAsunto: 'amparo directo' }),
    [{ numero: '12/2026', institucion: 'PJF', juzgado: 'primer colegiado del 27', tipoAsunto: 'amparo directo' }]);
igual('crear_expediente por nombre', nuevo().asuntos('crear_expediente', { tipoRegistro: 'nombre', valor: 'Sucesión García', juzgado: 'JUZGADO PRIMERO FAMILIAR CANCUN' }),
    [{ nombre: 'Sucesión García', institucion: 'TSJ', juzgado: 'JUZGADO PRIMERO FAMILIAR CANCUN' }]);
igual('una referencia que es el mismo número no se repite',
    nuevo().asuntos('buscar_tsj', { valor: '123/2025', juzgado: 'JUZGADO PRIMERO CIVIL CANCUN', expedienteRef: '123 diagonal 2025' }),
    [{ numero: '123/2025', institucion: 'TSJ', juzgado: 'JUZGADO PRIMERO CIVIL CANCUN' }]);
igual('abrir un expediente: la referencia tal cual', nuevo().asuntos('abrir_expediente', { expedienteId: null, expedienteRef: '789/2025' }), [{ referencia: '789/2025' }]);
igual('un id del catálogo se recuerda', nuevo().asuntos('crear_nota', { expedienteId: 7, titulo: 'x' }), [{ expedienteId: 7 }]);
igual('responder sin parámetros: sin asuntos', nuevo().asuntos('responder', {}), []);

// ==================== ¿YA ESTÁ EN SU CATÁLOGO? ====================

{
    const catalogo = [
        { id: 31, numero: '456/2025', institucion: 'TSJ', juzgado: 'JUZGADO SEGUNDO CIVIL CANCUN' },
        { id: 32, numero: '0456/2025', institucion: 'TSJ', juzgado: 'JUZGADO PRIMERO CIVIL CANCUN' },
        { id: 40, numero: '12/2026', institucion: 'PJF', juzgado: P1_27, _arch: true }
    ];
    const c = nuevo();
    c.pedir('ábreme los estrados del 456/2025 del primero civil');
    c.orden({ accion: 'buscar_tsj', parametros: {}, _plan: { consultas: [consultaTSJ('456/2025', 'JUZGADO PRIMERO CIVIL CANCUN')], avisos: [] } });
    c.cerrar('ok');
    igual('catálogo: mismo número en dos juzgados → el del juzgado consultado (y "0456" es "456")',
        [c.ver(catalogo)[0].asuntos[0].enCatalogo, c.ver(catalogo)[0].asuntos[0].expedienteId], [true, 32]);

    const d = nuevo();
    d.pedir('qué sabes del 456/2025');
    d.orden({ accion: 'buscar_local', parametros: { consulta: '456/2025' } });
    d.cerrar('Encontré 2');
    igual('catálogo: sin juzgado y con dos coincidencias, no se adivina', d.ver(catalogo)[0].asuntos[0],
        { referencia: '456/2025', enCatalogo: true, coincidenEnCatalogo: 2 });

    const e = nuevo();
    e.pedir('agrégale una nota al 12/2026');
    e.orden({ accion: 'crear_nota', parametros: { expedienteId: 40 } });
    e.cerrar('Nota creada');
    igual('catálogo: por id, con su número, juzgado y si está archivado', e.ver(catalogo)[0].asuntos[0],
        { expedienteId: 40, enCatalogo: true, numero: '12/2026', juzgado: P1_27, institucion: 'PJF', archivado: true });

    const f = nuevo();
    f.pedir('abre los estrados del 999/2026 del primero civil');
    f.orden({ accion: 'buscar_tsj', parametros: {}, _plan: { consultas: [consultaTSJ('999/2026', 'JUZGADO PRIMERO CIVIL CANCUN')], avisos: [] } });
    f.cerrar('ok');
    igual('catálogo: lo que no está queda enCatalogo:false', f.ver(catalogo)[0].asuntos[0].enCatalogo, false);
    // Lo registra después: en el siguiente prompt ya aparece con su id.
    const conAlta = catalogo.concat({ id: 50, numero: '999/2026', institucion: 'TSJ', juzgado: 'JUZGADO PRIMERO CIVIL CANCUN' });
    igual('catálogo: en cuanto lo registra, el mismo contexto trae su id', [f.ver(conAlta)[0].asuntos[0].enCatalogo, f.ver(conAlta)[0].asuntos[0].expedienteId], [true, 50]);
}

// ==================== CUÁNTO Y CUÁNTO TIEMPO ====================

{
    const c = nuevo();
    for (let i = 1; i <= 6; i++) {
        c.pedir(`orden ${i}`);
        c.orden({ accion: 'buscar_local', parametros: { consulta: `${i}/2026` } });
        c.cerrar('r' + i);
    }
    const ctx = c.ver([]);
    igual(`se recuerdan los últimos ${c.MAX_CONTEXTO}, del más reciente al más antiguo`, ctx.map(x => x.pidio[0]), ['orden 6', 'orden 5', 'orden 4', 'orden 3']);
    c.envejecer(c.VIDA_CONTEXTO_MS + 1000);
    igual('pasada la media hora, se olvida', c.ver([]).length, 0);
}

{
    const c = nuevo();
    c.orden({ accion: 'abrir_expediente', parametros: { expedienteId: 3 } });
    c.cerrar('Abrí el expediente.');
    igual('una acción que no pidió nadie (VOZ.ejecutar desde la app) no se anota', c.crudo().length, 0);

    c.pedir('¿qué audiencias tengo mañana?');
    c.pedir('las de la tarde');
    c.pedir('solo civiles');
    c.pedir('y las del 123');
    c.orden({ accion: 'consultar_agenda', parametros: {} });
    c.cerrar('');
    igual('de lo pedido van las tres últimas frases', c.ver([])[0].pidio, ['las de la tarde', 'solo civiles', 'y las del 123']);
    verificar('sin resultado explícito, no se inventa uno', !('resultado' in c.ver([])[0]) || c.ver([])[0].resultado === '');
}

{
    const c = nuevo();
    c.pedir('x'.repeat(1000));
    c.orden(null);
    c.cerrar('y'.repeat(1000));
    const ctx = c.ver([])[0];
    verificar('lo pedido y el resultado se recortan', ctx.pidio[0].length <= 240 && ctx.resultado.length <= 300, `${ctx.pidio[0].length} / ${ctx.resultado.length}`);
    verificar('sin orden (respuesta suelta): sin asuntos y sin acción', !ctx.asuntos && !ctx.hizo);
}

// ==================== NÚMEROS ====================

{
    const c = nuevo();
    igual('el mismo número dicho de varias formas', ['123/2025', '0123/2025', '123 / 2025', '123 diagonal 2025', '123 barra 2025'].map(c.clave),
        ['123/2025', '123/2025', '123/2025', '123/2025', '123/2025']);
    verificar('"0" solo no se borra', c.clave('0/2026') === '0/2026', c.clave('0/2026'));
    igual('¿parece número de expediente?', ['123/2025', '45 diagonal 2026', 'Juan Pérez', '123', '2025'].map(c.esNumero), [true, true, false, false, false]);
}

// ==================== EL PROMPT Y EL FLUJO ====================

{
    const prompt = extraerIndentado(VOZ, 'construirPromptSistema');
    verificar('prompt: lleva el CONTEXTO RECIENTE cuando hay', /contexto\.length \? `CONTEXTO RECIENTE/.test(prompt));
    verificar('prompt: "regístralo" sobre algo consultado es crear_expediente con los datos del contexto',
        /"regístralo"[^\n]*crear_expediente con valor = su número/.test(prompt));
    verificar('prompt: si ya está en el catálogo, se usa su expedienteId y no se crea otra vez', /enCatalogo:true con expedienteId[^\n]*no lo vuelvas a crear/.test(prompt));
    verificar('prompt: con varios asuntos se pregunta SOLO cuál', /pregunta SOLO cuál/.test(prompt));
    verificar('prompt: nunca repetir una acción del contexto', /Nunca repitas una acción del contexto/.test(prompt));
    verificar('prompt: antes de preguntar un dato, buscarlo en el contexto', /Antes de preguntar un dato, búscalo en el CONTEXTO RECIENTE/.test(prompt));
    verificar('prompt: el contexto se arma con TODOS los expedientes (no solo los que caben)', /contextoParaElModelo\(todos, Date\.now\(\)\)/.test(prompt));

    const flujo = extraerSeccion(VOZ, 'FLUJO PRINCIPAL');
    const crudos = (flujo.match(/conversacion = \[\];/g) || []).length;
    igual('flujo: el único vaciado directo es el de la conversación demasiado larga (los demás pasan por cerrarIntercambio)', crudos, 1);
    verificar('flujo: al cancelar también se recuerda lo que se iba a hacer', /if \(accionPendiente\) ordenEnCurso = accionPendiente;[\s\S]*?cerrarIntercambio\('El usuario lo canceló/.test(flujo));
    verificar('flujo: lo que se ejecuta de verdad es lo que se recuerda', /ordenEnCurso = \{ accion, parametros: p, _plan: plan \}/.test(flujo));
    verificar('flujo: lo que dice el usuario se anota, también las correcciones', (flujo.match(/pedidosDelIntercambio\.push\(texto\)/g) || []).length === 2);
    verificar('flujo: elegir entre varios expedientes no cierra el intercambio', /if \(e\._esEleccion\) \{[^}]*return;\s*\}/.test(flujo) && !/_esEleccion\) \{[^}]*cerrarIntercambio/.test(flujo));
}

console.log(`\n  ${pasadas} pasadas, ${fallidas} fallidas\n`);
if (fallidas) {
    console.log('  Fallos:');
    fallos.forEach(f => console.log('   ✗ ' + f));
    process.exit(1);
}
console.log('  ✓ El asistente recuerda de qué se habló: «regístralo» ya no vuelve a preguntar.');
