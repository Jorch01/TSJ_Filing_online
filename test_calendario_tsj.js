#!/usr/bin/env node
/**
 * Pruebas de los días inhábiles que marca la agenda.
 *
 *   node test_calendario_tsj.js
 *
 * Hasta el 1 de enero de 2027 la agenda repetía cada año los días de 2026: en
 * 2027 marcaba como hábiles 17 festivos y como inhábiles 11 días que no lo son.
 * Además marcaba el segundo periodo vacacional, en el que los plazos sí corren.
 *
 * Las fechas se cotejan con los acuerdos del Órgano de Administración Judicial
 * de Quintana Roo, con el día de la semana que dice cada acuerdo:
 *   Acuerdo General 6/2025 (año 2026) y Acuerdo General 20/2026 (año 2027).
 *
 * Se carga el código real de docs/js/, no una copia.
 */

process.env.TZ = 'America/Cancun';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const fuente = fs.readFileSync(path.join(__dirname, 'docs', 'js', 'app.js'), 'utf8');

/** Una declaración de nivel superior (function / const / let) tal cual está. */
function extraer(nombre) {
    const l = fuente.split('\n');
    const pat = new RegExp('^function\\s+' + nombre + '\\s*\\(|^(?:const|let)\\s+' + nombre + '\\s*=');
    const i = l.findIndex(x => pat.test(x));
    if (i === -1) throw new Error(`No se encontró "${nombre}" en app.js (¿se renombró?)`);
    if (/;\s*(\/\/.*)?$/.test(l[i])) return l[i];
    for (let j = i + 1; j < l.length; j++) if (/^[}\])]/.test(l[j])) return l.slice(i, j + 1).join('\n');
    throw new Error(`Declaración incompleta de "${nombre}" en app.js`);
}

const sb = { Date, String, Number };
vm.createContext(sb);
vm.runInContext(['diasInhabilesTSJ', 'ANIOS_CALENDARIO_TSJ', 'DIAS_NO_LABORABLES_TSJ', 'SEGUNDO_PERIODO_TSJ',
    'fechaLocalISO', 'notaCalendarioJudicial', 'esDiaInhabil'].map(extraer).join('\n') +
    '\nthis.dias = DIAS_NO_LABORABLES_TSJ; this.segundos = SEGUNDO_PERIODO_TSJ; this.anios = ANIOS_CALENDARIO_TSJ;', sb);

let pasadas = 0, fallidas = 0;
function verificar(descripcion, condicion, detalle) {
    if (condicion) { pasadas++; console.log('  ✓ ' + descripcion); return; }
    fallidas++;
    console.log('  ✗ ' + descripcion + (detalle ? '\n      ' + detalle : ''));
}
const igual = (d, real, esperado) => verificar(d, JSON.stringify(real) === JSON.stringify(esperado),
    `esperado ${JSON.stringify(esperado)}, obtenido ${JSON.stringify(real)}`);

const SEMANA = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];
const fecha = iso => { const [a, m, d] = iso.split('-').map(Number); return new Date(a, m - 1, d); };
const estado = iso => sb.esDiaInhabil(fecha(iso));
/** Los días de lunes a viernes de un rango, como texto. */
function laborables(desde, hasta) {
    const r = [];
    for (const d = fecha(desde), fin = fecha(hasta); d <= fin; d.setDate(d.getDate() + 1)) {
        if (d.getDay() > 0 && d.getDay() < 6) r.push(sb.fechaLocalISO(d));
    }
    return r;
}

// Como los enumera cada acuerdo: día de la semana, fecha y motivo.
const ACUERDOS = {
    2026: [
        ['lunes', '2026-02-02', 'Constitución'],
        ['lunes', '2026-02-16', 'Carnestolendas'], ['martes', '2026-02-17', 'Carnestolendas'], ['miércoles', '2026-02-18', 'Carnestolendas'],
        ['lunes', '2026-03-16', 'Juárez'],
        ['lunes', '2026-03-30', 'Semana Santa'], ['martes', '2026-03-31', 'Semana Santa'], ['miércoles', '2026-04-01', 'Semana Santa'],
        ['jueves', '2026-04-02', 'Semana Santa'], ['viernes', '2026-04-03', 'Semana Santa'],
        ['viernes', '2026-05-01', 'Trabajo'], ['lunes', '2026-05-04', 'Puebla'], ['viernes', '2026-06-12', 'Empleado Estatal'],
        ['miércoles', '2026-09-16', 'Independencia'], ['lunes', '2026-10-12', 'Pluricultural'], ['lunes', '2026-11-02', 'Muertos'],
        ['lunes', '2026-11-16', 'Revolución'], ['viernes', '2026-12-25', 'Navidad'], ['viernes', '2027-01-01', 'Año Nuevo']
    ],
    2027: [
        ['lunes', '2027-02-01', 'Constitución'],
        ['lunes', '2027-02-08', 'Carnestolendas'], ['martes', '2027-02-09', 'Carnestolendas'], ['miércoles', '2027-02-10', 'Carnestolendas'],
        ['lunes', '2027-03-15', 'Juárez'],
        ['lunes', '2027-03-22', 'Semana Santa'], ['martes', '2027-03-23', 'Semana Santa'], ['miércoles', '2027-03-24', 'Semana Santa'],
        ['jueves', '2027-03-25', 'Semana Santa'], ['viernes', '2027-03-26', 'Semana Santa'],
        ['viernes', '2027-04-30', 'Trabajo'], ['lunes', '2027-05-03', 'Puebla'], ['viernes', '2027-06-11', 'Empleado Estatal'],
        ['jueves', '2027-09-16', 'Independencia'], ['lunes', '2027-10-11', 'Pluricultural'],
        ['lunes', '2027-11-01', 'Muertos'], ['martes', '2027-11-02', 'Muertos'], ['lunes', '2027-11-15', 'Revolución']
    ]
};

for (const [anio, dias] of Object.entries(ACUERDOS)) {
    console.log(`\nLos festivos del acuerdo para ${anio}`);
    igual('caen en el día de la semana que dice el acuerdo', dias.filter(([s, f]) => SEMANA[fecha(f).getDay()] !== s), []);
    igual('todos salen como inhábiles y con su motivo', dias.filter(([, f, motivo]) => { const e = estado(f); return !e.inhabil || !e.razon.includes(motivo); }), []);
}

console.log('\nEl primer periodo vacacional suspende los plazos');
for (const [desde, hasta, antes, despues] of [
    ['2026-07-20', '2026-07-31', '2026-07-17', '2026-08-03'],
    ['2026-12-21', '2027-01-07', '2026-12-18', '2027-01-08'],
    ['2027-07-19', '2027-07-30', '2027-07-16', '2027-08-02'],
    ['2027-12-20', '2028-01-06', '2027-12-17', '2028-01-07']
]) {
    igual(`del ${desde} al ${hasta}, todos inhábiles`, laborables(desde, hasta).filter(f => !estado(f).inhabil), []);
    igual(`el último día laborable (${antes}) y el regreso (${despues}) son hábiles`, [estado(antes).inhabil, estado(despues).inhabil], [false, false]);
}
igual('el 25 de diciembre dice «Navidad», no «vacaciones»', estado('2026-12-25').razon, 'Navidad');

console.log('\nEn el segundo periodo los plazos sí corren');
for (const [desde, hasta] of [['2026-08-10', '2026-08-21'], ['2027-01-18', '2027-01-29'], ['2027-08-09', '2027-08-20'], ['2028-01-17', '2028-01-28']]) {
    igual(`del ${desde} al ${hasta}, todos hábiles`, laborables(desde, hasta).filter(f => estado(f).inhabil), []);
    verificar(`y la agenda lo avisa en ${desde.slice(0, 7)}`, sb.segundos.some(p => p.desde === desde && p.hasta === hasta));
}
verificar('la nota de enero de 2027 lo dice con sus fechas', /del 18 al 29 de enero de 2027, los plazos sí corren/.test(sb.notaCalendarioJudicial(fecha('2027-01-01'))), sb.notaCalendarioJudicial(fecha('2027-01-01')));
verificar('en los demás meses no estorba', !/segundo periodo/.test(sb.notaCalendarioJudicial(fecha('2027-03-01'))));
verificar('siempre aclara que los tribunales federales tienen otro calendario', /federales tienen otro calendario/.test(sb.notaCalendarioJudicial(fecha('2027-03-01'))));

console.log('\nLos días de 2026 ya no se repiten en 2027');
igual('los que marcaba de más vuelven a ser hábiles', ['2027-02-02', '2027-02-16', '2027-02-17', '2027-02-18', '2027-03-16', '2027-03-30', '2027-03-31',
    '2027-04-01', '2027-04-02', '2027-05-04', '2027-07-16', '2027-11-16'].filter(f => estado(f).inhabil), []);
igual('en 2027 hay 43 días inhábiles entre semana, ni uno más', laborables('2027-01-01', '2027-12-31').filter(f => estado(f).inhabil).length, 43);
igual('sábados y domingos siguen marcados', [estado('2027-01-09').razon, estado('2027-01-10').razon], ['Sábado', 'Domingo']);

console.log('\nUn año sin acuerdo cargado');
verificar('no inventa festivos', !estado('2029-02-05').inhabil && !estado('2025-03-17').inhabil);
verificar('y lo dice, para que nadie cuente un plazo con él', /no tiene los días inhábiles de 2029/.test(sb.notaCalendarioJudicial(fecha('2029-02-01'))));
igual('cada año que se dice cargado tiene sus festivos', sb.anios.filter(a => sb.dias.filter(d => d.desde.startsWith(a + '-')).length < 12), []);
igual('ningún rango está al revés', sb.dias.concat(sb.segundos).filter(d => !(d.desde <= d.hasta) || !/^\d{4}-\d\d-\d\d$/.test(d.desde + '') || !/^\d{4}-\d\d-\d\d$/.test(d.hasta + '')), []);

console.log('\nEn la pantalla');
const html = fs.readFileSync(path.join(__dirname, 'docs', 'index.html'), 'utf8');
verificar('la agenda tiene dónde escribir la nota', html.includes('id="calendario-judicial-nota"'));
verificar('y se escribe al pintar cada mes', /notaJudicial\.textContent = notaCalendarioJudicial\(fechaCalendario\)/.test(extraerAsync('renderizarCalendario')));

function extraerAsync(nombre) {
    const i = fuente.indexOf('async function ' + nombre + '(');
    return i < 0 ? '' : fuente.slice(i, fuente.indexOf('\n}\n', i));
}

console.log(`\n${pasadas} pasadas, ${fallidas} fallidas`);
process.exit(fallidas ? 1 : 0);
