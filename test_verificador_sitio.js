#!/usr/bin/env node
/**
 * Pruebas del módulo del verificador de marca para el sitio del despacho
 * (herramientas/generar-verificador-sitio.js).
 *
 *   node test_verificador_sitio.js
 *
 * Lo que se fija aquí:
 *   - el módulo se genera de docs/js/impi-viabilidad.js sin tocarlo, sin
 *     depender de la interfaz ni de la app (base de datos, sync, cuentas);
 *   - si alguien mete algo de la interfaz en las regiones que se extraen, el
 *     generador falla con un mensaje claro en vez de producir un módulo roto;
 *   - el módulo expone el mismo motor que la app y corre un estudio completo
 *     con Marcanet 2.0 y SIGA (búsquedas, estatus y fichas) en Node puro;
 *   - un estudio con respuestas del IMPI da el semáforo esperado, y si el IMPI
 *     (o solo la búsqueda de marcas) no responde dice "no concluyente" en vez
 *     de inventar un resultado.
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { generar, FUENTE } = require('./herramientas/generar-verificador-sitio.js');

let pasadas = 0;
const fallos = [];
function verificar(descripcion, condicion, detalle) {
    if (condicion) { pasadas++; console.log('  ✓ ' + descripcion); }
    else { fallos.push(descripcion); console.log('  ✗ ' + descripcion + (detalle !== undefined ? '\n      ' + detalle : '')); }
}
const igual = (d, a, b) => verificar(d, JSON.stringify(a) === JSON.stringify(b), `obtenido ${JSON.stringify(a)}, esperado ${JSON.stringify(b)}`);

const original = fs.readFileSync(FUENTE, 'utf8');
const App = require('./docs/js/impi-viabilidad.js');

function cargar(codigo) {
    // Un contexto sin navegador: nada de window ni document.
    const ctx = { console, setTimeout: (fn) => { fn(); return 0; }, clearTimeout() {}, Date, JSON, Math, Promise, Set, Map, Array, Object, String, Number, RegExp, Error, parseInt, parseFloat, isNaN, encodeURIComponent, Intl };
    ctx.globalThis = ctx;
    vm.createContext(ctx);
    vm.runInContext(codigo, ctx);
    return ctx.VerificadorMarca;
}

(async () => {
    console.log('\nLa generación');
    const codigo = generar(original);
    verificar('se genera de la app sin errores', typeof codigo === 'string' && codigo.length > 50000);
    verificar('es determinista: dos veces, lo mismo', generar(original) === codigo);
    verificar('trae su huella de lo extraído', /Huella de lo extraído: [0-9a-f]{16}/.test(codigo));
    verificar('no usa el navegador ni la app', !/\bdocument\.|\bwindow\.|localStorage|\btoast\(|guardarBusqueda|syncManager/.test(codigo.replace(/\/\*\*[\s\S]*?\*\//g, '')));
    verificar('la app no se toca: el generador solo lee su archivo', original === fs.readFileSync(FUENTE, 'utf8'));
    verificar('el archivo de la app sigue siendo el de siempre (motor + interfaz)', /global\.VIABILIDAD = Object\.assign/.test(original));

    console.log('\nSi la app cambia de forma que rompa la extracción');
    {
        const conUI = original.replace('async function consultarSIGA(entrada, crudo) {', "async function consultarSIGA(entrada, crudo) {\n        document.getElementById('x');");
        let msg = '';
        try { generar(conUI); } catch (e) { msg = e.message; }
        verificar('document dentro de la orquestación: el generador falla y dice qué', /orquestación.*usa document/.test(msg), msg);
        const conToast = original.replace('async function consultarSIGA(entrada, crudo) {', "async function consultarSIGA(entrada, crudo) {\n        toast('hola');");
        msg = '';
        try { generar(conToast); } catch (e) { msg = e.message; }
        verificar('toast() también', /toast\(\)/.test(msg), msg);
        const conDB = original.replace('const AVISO_VIABILIDAD =', "const x = db.guardar(1);\n    const AVISO_VIABILIDAD =");
        msg = '';
        try { generar(conDB); } catch (e) { msg = e.message; }
        verificar('y la base de datos de la app dentro del motor', /motor.*base de datos/.test(msg), msg);
        msg = '';
        try { generar(original.replace('    function consultaMARCia(titulo, opcion) {', '    function consultaMARCiaRenombrada(titulo, opcion) {')); } catch (e) { msg = e.message; }
        verificar('si cambia un marcador, lo dice', /No encontré la región/.test(msg), msg);
    }

    console.log('\nEl módulo');
    const V = cargar(codigo);
    verificar('corre sin navegador', V && typeof V.estudiar === 'function' && typeof V.reintentar === 'function');
    verificar('expone todo lo que expone el motor de la app', Object.keys(App).every(k => k in V), Object.keys(App).filter(k => !(k in V)).join(', '));
    {
        const entrada = { denominacion: 'Luna Azul', clases: [25], tipo: 'nominativa', productos: '', solicitante: '' };
        const crudo = { marcia: [], marcanet: [], siga: [], fuentes: { MARCia: { ok: true, total: 0 }, Marcanet: { ok: true, total: 0 }, SIGA: { ok: true, total: 0 } } };
        const ahora = Date.parse('2026-11-13T12:00:00Z');
        igual('el motor da el mismo resultado que el de la app', JSON.stringify(V.analizar(entrada, crudo, ahora)), JSON.stringify(App.analizar(entrada, crudo, ahora)));
        igual('el aviso de la app viene incluido', V.AVISO_VIABILIDAD, App.AVISO_VIABILIDAD);
    }

    console.log('\nUn estudio completo con Marcanet 2.0, con respuestas simuladas del IMPI');
    // Un resultado como lo entrega el proxy (compacto).
    const m2 = (e, denominacion, extra) => Object.assign({
        t: 1, a: 1985, e, registro: null, clases: '25', denominacion, estatus: null, vigencia: null, presentacion: null,
        registroFecha: null, tipoSolicitud: 'REGISTRO DE MARCA', tipoMarca: '', titulares: ['TITULAR DE ' + denominacion], puntaje: 90
    }, extra || {});
    function proxy(r, opciones) {
        opciones = opciones || {};
        const llamadas = [];
        const cuerpos = {};
        const f = async (ruta, init) => {
            llamadas.push(ruta);
            const cuerpo = init && init.body ? JSON.parse(init.body) : null;
            (cuerpos[ruta] = cuerpos[ruta] || []).push(cuerpo);
            if (opciones.caido || (opciones.caidas || []).includes(ruta)) throw new Error('Marcanet (IMPI) no está respondiendo');
            if (ruta === '/marcanet2/fonetica') return { total: (r.fonetica || []).length, results: cuerpo.clases.length ? (r.fonetica || []) : (r.todas || []) };
            if (ruta === '/marcanet2/simple') return { total: 0, results: (r.simple || {})[cuerpo.texto] || [] };
            if (ruta === '/marcanet2/detalles') return { results: (r.detalles || []).filter(d => cuerpo.claves.some(c => c.e === d.e)) };
            if (ruta === '/marcanet2/expediente') return { expediente: (r.expedientes || {})[cuerpo.e] || null };
            if (ruta === '/siga/search') return { successed: true, data: [] };
            throw new Error('ruta inesperada ' + ruta);
        };
        f.llamadas = llamadas;
        f.cuerpos = cuerpos;
        return f;
    }
    const ENTRADA = { denominacion: 'Luna Azul', tipo: 'nominativa', clases: [25], productos: '', solicitante: '', porPalabra: true };
    const riesgoDe = (rep, titulo) => (rep.antecedentes.find(a => a.titulo === titulo) || {}).riesgo;
    {
        const eventos = [];
        const pf = proxy({
            simple: { 'Luna Azul': [m2(1001, 'LUNA AZUL', { registro: 800001, estatus: 'Concedido', vigencia: '2031-02-10', registroFecha: '2021-02-10' })] },
            expedientes: { 1001: { t: 1, a: 1985, e: 1001, registro: 800001, productos: [{ clase: 25, texto: 'ROPA, CALZADO' }], presentacion: '2020-08-01', vigencia: '2031-02-10' } }
        });
        const { reporte, crudo } = await V.estudiar(ENTRADA, { proxyFetch: pf, clientId: () => 'cliente-1', progreso: (e) => eventos.push(e) });
        igual('una marca idéntica registrada en la misma clase: viabilidad baja', reporte.dictamen.nivel, 'baja');
        const a = reporte.antecedentes.find(x => x.titulo === 'LUNA AZUL');
        igual('de riesgo alto, registrada y vigente según Marcanet', [a.riesgo, a.estado, a.situacion], ['alto', 'REGISTRADA, vigente hasta 10/02/2031', 'vigente']);
        igual('con lo que ampara, de su ficha', a.ampara, '25: ROPA, CALZADO');
        igual('responden Marcanet y SIGA (MARCia ya no se consulta)', reporte.fuentes.map(x => [x.nombre, x.ok]), [['Marcanet', true], ['SIGA', true]]);
        verificar('ninguna ruta de MARCia ni de la Marcanet anterior', !pf.llamadas.some(r => /^\/marcia|^\/marcanet\//.test(r)), pf.llamadas.join(' '));
        igual('fonética en la clase y sus relacionadas, y otra en todas las clases', pf.cuerpos['/marcanet2/fonetica'].map(c => [c.clases.length > 1, c.umbral]), [[true, 75], [false, 90]]);
        verificar('la que contiene la denominación y las de cada palabra', ['Luna Azul', 'LUNA', 'AZUL'].every(t => pf.cuerpos['/marcanet2/simple'].some(c => c.texto.toUpperCase() === t.toUpperCase())),
            JSON.stringify(pf.cuerpos['/marcanet2/simple'].map(c => c.texto)));
        igual('pide la ficha solo de los de riesgo alto y medio', pf.cuerpos['/marcanet2/expediente'], [{ t: 1, a: 1985, e: 1001 }]);
        igual('lo que llegó con estatus no se vuelve a pedir', pf.cuerpos['/marcanet2/detalles'], undefined);
        verificar('avisa su progreso paso a paso', eventos.some(e => e.tipo === 'paso' && e.id === 'mcn2-fonetica') && eventos.some(e => e.tipo === 'marca' && e.estado === 'ok'));
        verificar('el crudo queda para poder reintentar', crudo && Array.isArray(crudo.marcanet2) && crudo.fuentes.Marcanet);
        verificar('el reporte trae observaciones, antecedentes y recomendaciones para el dictamen',
            Array.isArray(reporte.observaciones) && reporte.antecedentes.length >= 1 && reporte.recomendaciones.length >= 1);
    }
    {
        // La fonética no trae estatus: se pide en lote y se aplica.
        const pf = proxy({
            fonetica: [m2(2001, 'LUNA AZUL'), m2(2002, 'LUNAZUL', { puntaje: 90 })],
            detalles: [m2(2001, 'LUNA AZUL', { estatus: 'Terminado' }), m2(2002, 'LUNAZUL', { registro: 595506, estatus: 'En trámite', vigencia: '2008-10-08' })]
        });
        const { reporte } = await V.estudiar(ENTRADA, { proxyFetch: pf });
        igual('pide el estatus de lo que trajo la fonética, en una sola consulta', pf.cuerpos['/marcanet2/detalles'].map(c => c.claves.map(k => k.e).sort()), [[2001, 2002]]);
        const terminada = reporte.antecedentes.find(x => x.expediente === '2001');
        igual('«Terminado» sin registro: concluida, ya no estorba', [terminada.estado, terminada.situacion, terminada.riesgo], ['CONCLUIDA SIN REGISTRO', 'inactiva', 'bajo']);
        const vieja = reporte.antecedentes.find(x => x.expediente === '2002');
        igual('registrada con vigencia de 2008 y sin renovar: no estorba aunque diga «En trámite»', [vieja.estado, vieja.riesgo], ['REGISTRADA, vigencia terminada el 08/10/2008', 'bajo']);
        igual('así que la viabilidad es alta', reporte.dictamen.nivel, 'alta');
    }
    {
        const pf = proxy({ simple: { 'Luna Azul': [m2(3001, 'SOL ROJO', { registro: 9, estatus: 'Concedido', vigencia: '2030-01-01' })] } });
        const { reporte } = await V.estudiar(ENTRADA, { proxyFetch: pf });
        igual('sin parecidos: viabilidad alta', reporte.dictamen.nivel, 'alta');
        igual('sin antecedentes de riesgo', [reporte.conteo.alto, reporte.conteo.medio], [0, 0]);
    }
    {
        const pf = proxy({}, { caido: true });
        const { reporte } = await V.estudiar(ENTRADA, { proxyFetch: pf });
        igual('si el IMPI no responde: no concluyente, no un resultado inventado', reporte.dictamen.nivel, 'incompleta');
        verificar('y se puede reintentar lo que faltó', ['Marcanet', 'SIGA'].every(x => V.faltantes(reporte).includes(x)), JSON.stringify(V.faltantes(reporte)));
    }
    {
        const pf = proxy({}, { caidas: ['/marcanet2/fonetica', '/marcanet2/simple'] });
        const { reporte } = await V.estudiar(ENTRADA, { proxyFetch: pf });
        igual('si Marcanet no responde y SIGA sí: no concluyente (nunca un verde falso)', [reporte.dictamen.nivel, reporte.conteo.alto], ['incompleta', 0]);
        verificar('y dice por qué', /búsqueda de marcas del IMPI \(Marcanet\) no respondió/.test(reporte.dictamen.resumen), reporte.dictamen.resumen);
        igual('se puede reintentar Marcanet', V.faltantes(reporte), ['Marcanet']);
    }
    {
        const pf = proxy({ simple: { 'Luna Azul': [] } }, { caidas: ['/marcanet2/fonetica'] });
        const { reporte } = await V.estudiar(ENTRADA, { proxyFetch: pf });
        igual('si solo responden algunas búsquedas de Marcanet: resultado parcial y lo dice', [reporte.dictamen.nivel, reporte.dictamen.parcial, reporte.fuentes[0].parcial], ['alta', true, true]);
        verificar('«Marcanet respondió a medias»', /Marcanet respondió a medias; el resultado es parcial/.test(reporte.dictamen.resumen), reporte.dictamen.resumen);
    }
    {
        // El estatus no llega: lo de la fonética se trata como vigente y se puede reintentar.
        const r = { fonetica: [m2(4001, 'LUNA AZUL')], detalles: [m2(4001, 'LUNA AZUL', { registro: 700001, estatus: 'Concedido', vigencia: '2032-05-05' })] };
        const pf = proxy(r, { caidas: ['/marcanet2/detalles'] });
        const { reporte, crudo } = await V.estudiar(ENTRADA, { proxyFetch: pf });
        const a = reporte.antecedentes.find(x => x.expediente === '4001');
        igual('sin estatus, la idéntica cuenta como obstáculo (ante la duda, vigente)', [a.riesgo, a.situacion, reporte.dictamen.nivel], ['alto', 'desconocida', 'baja']);
        igual('falta el estatus', V.faltantes(reporte), ['estatus']);
        const otra = await V.reintentar(ENTRADA, crudo, reporte, { proxyFetch: proxy(r) });
        const b = otra.reporte.antecedentes.find(x => x.expediente === '4001');
        igual('al reintentar, llega y se aplica', [b.estado, V.faltantes(otra.reporte)], ['REGISTRADA, vigente hasta 05/05/2032', []]);
    }
    {
        // Una solicitud «en trámite» desde 2015 y una registrada que se venció hace poco y dice «En trámite».
        const pf = proxy({
            simple: { 'Luna Azul': [
                m2(5001, 'LUNA AZUL', { estatus: 'En trámite' }),
                m2(5002, 'LUNA AZUL', { clases: '25 42', registro: 600001, estatus: 'En trámite', vigencia: '2026-06-01' })
            ] },
            expedientes: {
                5001: { t: 1, a: 1985, e: 5001, registro: null, productos: [{ clase: 25, texto: 'ROPA' }], presentacion: '2015-03-02' },
                5002: { t: 1, a: 1985, e: 5002, registro: 600001, productos: [{ clase: 25, texto: 'CALZADO' }], presentacion: '2016-01-01', vigencia: '2026-06-01' }
            }
        });
        const { reporte } = await V.estudiar(ENTRADA, { proxyFetch: pf });
        const vieja = reporte.antecedentes.find(x => x.expediente === '5001');
        verificar('en trámite desde 2015 y sin registro: avisa que casi seguro se abandonó', vieja.motivos.some(m => /en trámite desde 02\/03\/2015, sin registro: lo más probable es que se haya abandonado/.test(m)), JSON.stringify(vieja.motivos));
        igual('y no cuenta como riesgo alto, sino medio (idéntica, misma clase)', vieja.riesgo, 'medio');
        const renovando = reporte.antecedentes.find(x => x.expediente === '5002');
        igual('vencida hace meses y «En trámite»: no se da por libre (puede estar renovándose)', [renovando.riesgo, renovando.vencida], ['alto', true]);
        verificar('y pide confirmar la renovación', renovando.motivos.some(m => /confirma si se renovó/.test(m)), JSON.stringify(renovando.motivos));
        verificar('su clase sale de la ficha (la búsqueda mostraba también la 42 de la clasificación anterior)', renovando.clases.join(',') === '25' && renovando.motivos.some(m => /Clase según su expediente en Marcanet \(la búsqueda mostraba 25, 42\)/.test(m)), JSON.stringify([renovando.clases, renovando.motivos]));
        igual('y no queda nada que reintentar', V.faltantes(reporte), []);
    }
    {
        // En trámite desde hace 4 años: solo el aviso, sigue siendo alto.
        const pf = proxy({
            simple: { 'Luna Azul': [m2(6001, 'LUNA AZUL', { estatus: 'En trámite' })] },
            expedientes: { 6001: { t: 1, a: 1985, e: 6001, registro: null, productos: [{ clase: 25, texto: 'ROPA' }], presentacion: '2022-10-01' } }
        });
        const { reporte } = await V.estudiar(ENTRADA, { proxyFetch: pf });
        const a = reporte.antecedentes.find(x => x.expediente === '6001');
        igual('en trámite desde 2022: sigue de riesgo alto', a.riesgo, 'alto');
        verificar('con el aviso de que puede estar abandonada', a.motivos.some(m => /en trámite desde 01\/10\/2022: puede estar abandonada/.test(m)), JSON.stringify(a.motivos));
    }
    {
        let error = '';
        try { await V.estudiar({ denominacion: 'X', clases: [25] }, {}); } catch (e) { error = e.message; }
        igual('sin proxyFetch avisa claramente', error, 'Falta proxyFetch');
    }

    console.log('\n' + pasadas + ' pasadas, ' + fallos.length + ' fallidas');
    if (fallos.length) { console.log('\nFallaron:\n  - ' + fallos.join('\n  - ')); process.exit(1); }
})().catch(e => { console.error(e); process.exit(1); });
