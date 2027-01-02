#!/usr/bin/env node
/**
 * Pruebas de los límites del plan gratuito en el IMPI.
 *
 *   node test_cuotas_impi.js
 *
 * Sin Premium: 2 estudios de viabilidad en total y 5 búsquedas al mes. Lo que
 * se fija aquí:
 *   - el proxy (docs/proxy/impi-proxy-worker.js, sección CUOTAS) cuenta por
 *     IP + huella amplia, huella fina e id de dispositivo, y manda la mayor:
 *     otro navegador en el mismo equipo, o el mismo navegador desde otra red,
 *     no reinicia la cuenta;
 *   - el mes nuevo sí reinicia las búsquedas, pero no los estudios;
 *   - una licencia Premium vigente no cuenta; una inválida, sí;
 *   - las rutas de búsqueda exigen un pase firmado y vigente; uno alterado o
 *     vencido no sirve; sin KV ni secreto el proxy funciona como antes;
 *   - la cuenta local (cuotas-impi.js) junta sus copias y manda la mayor;
 *   - ningún contador se guarda más de lo que promete el aviso de privacidad.
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const Q = require('./docs/js/cuotas-impi.js');

let pasadas = 0;
const fallos = [];
function verificar(descripcion, condicion, detalle) {
    if (condicion) { pasadas++; console.log('  ✓ ' + descripcion); }
    else { fallos.push(descripcion); console.log('  ✗ ' + descripcion + (detalle !== undefined ? '\n      ' + detalle : '')); }
}
const igual = (d, a, b) => verificar(d, JSON.stringify(a) === JSON.stringify(b), `obtenido ${JSON.stringify(a)}, esperado ${JSON.stringify(b)}`);

// La sección CUOTAS del worker, tal cual, en un contexto aislado.
const WORKER = fs.readFileSync(path.join(__dirname, 'docs', 'proxy', 'impi-proxy-worker.js'), 'utf8');
const seccion = WORKER.slice(WORKER.indexOf('// ==================== CUOTAS (INICIO)'), WORKER.indexOf('// ==================== CUOTAS (FIN)'));
const W = { crypto: globalThis.crypto, TextEncoder, btoa, atob, escape, decodeURIComponent, JSON, Math, Date, Promise, String, parseInt, encodeURIComponent, Uint8Array };
vm.createContext(W);
vm.runInContext("const CUOTA_HEADER = 'X-TSJ-Cuota';\n" + seccion +
    '\nthis.atenderCuota = atenderCuota; this.revisarPase = revisarPase; this.leerPase = leerPase; this.crearPase = crearPase; this.identidades = identidades; this.CUOTAS = CUOTAS; this.CUOTA_DIAS = CUOTA_DIAS;', W);

function kv() {
    const m = new Map(), dias = new Map();
    return { m, dias, get: async (k) => (m.has(k) ? m.get(k) : null),
        put: async (k, v, o) => { m.set(k, v); dias.set(k, o && o.expirationTtl ? o.expirationTtl / 86400 : 'sin fecha'); } };
}
const env = () => ({ CUOTAS: kv(), CUOTA_SECRETO: 'secreto-de-prueba-largo' });
const MES1 = Date.parse('2026-10-15T12:00:00Z');
const MES2 = Date.parse('2026-11-02T12:00:00Z');
const chrome = { huella: { amplia: 'equipo-1', fina: 'chrome-1' }, dispositivo: 'disp-chrome' };
const safari = { huella: { amplia: 'equipo-1', fina: 'safari-1' }, dispositivo: 'disp-safari' };
const otroEquipo = { huella: { amplia: 'equipo-2', fina: 'chrome-2' }, dispositivo: 'disp-2' };
const sinLicencia = async () => { throw new Error('no debería consultarse'); };
const peticion = (pase) => ({ headers: { get: (h) => (h === 'X-TSJ-Cuota' ? pase : null) } });

(async () => {
    console.log('\nEl proxy cuenta las búsquedas');
    {
        const e = env();
        const pedir = (quien, ip, ahora) => W.atenderCuota(e, ip, { tipo: 'busqueda', ...quien }, ahora || MES1, sinLicencia);
        const r = [];
        for (let i = 0; i < 5; i++) r.push((await pedir(chrome, '1.1.1.1')).datos);
        igual('las 5 del mes se permiten', r.map(x => x.permitido), [true, true, true, true, true]);
        igual('y cuenta 1 a 5', r.map(x => x.usados), [1, 2, 3, 4, 5]);
        verificar('cada una trae su pase', r.every(x => typeof x.pase === 'string' && x.pase.includes('.')));
        const sexta = (await pedir(chrome, '1.1.1.1')).datos;
        igual('la sexta, no', [sexta.permitido, sexta.usados, sexta.limite, sexta.pase], [false, 5, 5, undefined]);
        igual('en Safari del mismo equipo y la misma red, tampoco', (await pedir(safari, '1.1.1.1')).datos.permitido, false);
        igual('el mismo Chrome desde otra red, tampoco', (await pedir(chrome, '9.9.9.9')).datos.permitido, false);
        igual('otro equipo tiene sus propias 5', (await pedir(otroEquipo, '1.1.1.1')).datos.usados, 1);
        igual('el mes siguiente se vuelve a poder', (await pedir(chrome, '1.1.1.1', MES2)).datos.usados, 1);
    }

    console.log('\nLos estudios de viabilidad, 2 para siempre');
    {
        const e = env();
        const pedir = (quien, ahora) => W.atenderCuota(e, '1.1.1.1', { tipo: 'viabilidad', ...quien }, ahora, sinLicencia);
        igual('dos sí', [(await pedir(chrome, MES1)).datos.permitido, (await pedir(chrome, MES1)).datos.permitido], [true, true]);
        igual('el tercero no', (await pedir(chrome, MES1)).datos.permitido, false);
        igual('ni el mes siguiente', (await pedir(chrome, MES2)).datos.permitido, false);
        igual('ni desde otro navegador', (await pedir(safari, MES2)).datos.permitido, false);
        igual('los estudios no gastan búsquedas', (await W.atenderCuota(e, '1.1.1.1', { tipo: 'busqueda', ...chrome }, MES1, sinLicencia)).datos.usados, 1);
    }

    console.log('\nLa ronda 2 de los estudios: los gastados antes ya no cuentan');
    {
        // Lo que dejó guardado la primera ronda, sin número: el equipo con sus
        // 2 estudios, la red con sus 6, y las 2 consultas de sesiones.
        const e = env();
        const ids = await W.identidades('1.1.1.1', chrome);
        for (const tipo of ['viabilidad', 'sesiones']) {
            for (const id of ids.equipo) e.CUOTAS.m.set('c:' + tipo + ':siempre:' + id, '2');
            e.CUOTAS.m.set('c:' + tipo + ':siempre:' + ids.ip, '6');
        }
        const antes = [...e.CUOTAS.m];
        const pedir = (tipo, quien) => W.atenderCuota(e, '1.1.1.1', { tipo, ...quien }, MES1, sinLicencia);
        const r = [];
        for (let i = 0; i < 3; i++) r.push((await pedir('viabilidad', chrome)).datos);
        igual('quien ya había gastado los 2 vuelve a tener 2, no más', r.map(x => [x.permitido, x.usados]), [[true, 1], [true, 2], [false, 2]]);
        igual('y otro equipo de la misma red también', (await pedir('viabilidad', otroEquipo)).datos.usados, 1);
        igual('las consultas de sesiones no se reinician', (await pedir('sesiones', chrome)).datos.permitido, false);
        igual('no se borra ni se cambia nada de lo anterior', antes.every(([k, v]) => e.CUOTAS.m.get(k) === v), true);
        igual('la app y el proxy van en la misma ronda', Q.LIMITES.viabilidad.ronda, W.CUOTAS.viabilidad.ronda);
    }

    console.log('\nCada contador se borra solo, en el plazo del aviso de privacidad');
    {
        const plazoDe = async (tipo) => {
            const e = env();
            await W.atenderCuota(e, '1.1.1.1', { tipo, ...chrome }, MES1, sinLicencia);
            return [e.CUOTAS.dias.size, [...new Set(e.CUOTAS.dias.values())]];
        };
        igual('las búsquedas del mes: 40 días en las 4 cuentas', await plazoDe('busqueda'), [4, [40]]);
        igual('las revisiones del día: 2 días', await plazoDe('vigilancia'), [4, [2]]);
        igual('los estudios: 13 meses', await plazoDe('viabilidad'), [4, [393]]);
        igual('las consultas de sesiones: 13 meses', await plazoDe('sesiones'), [4, [393]]);
        let pasados = 0;
        for (let d = new Date(Date.UTC(2027, 0, 1)); d.getUTCFullYear() < 2031; d.setUTCDate(d.getUTCDate() + 1)) {
            const limite = new Date(d); limite.setUTCMonth(limite.getUTCMonth() + 13);
            if (d.getTime() + W.CUOTA_DIAS.siempre * 86400000 > limite.getTime()) pasados++;
        }
        igual('393 días nunca pasan de 13 meses, sea cual sea el día del último uso', pasados, 0);
        igual('la app olvida en el mismo plazo que el proxy', Q.DIAS_OLVIDO, W.CUOTA_DIAS.siempre);
        const aviso = fs.readFileSync(path.join(__dirname, 'docs', 'legal', 'aviso-privacidad-integral.md'), 'utf8');
        verificar('el aviso de privacidad promete esos mismos plazos (si cambia, hay que cambiar CUOTA_DIAS)',
            aviso.includes('Mensuales: 40 días. Diarios: 2 días. Totales (estudios de viabilidad y consultas de sesiones): 13 meses desde el último uso'));
    }

    console.log('\nPremium');
    {
        const e = env();
        let consultas = 0;
        const api = (valido) => async (url, o) => { consultas++; const c = JSON.parse((o && o.body) || '{}'); verificar('se consulta la API de licencias por POST, sin el código en la URL', o && o.method === 'POST' && c.action === 'verificar' && c.codigo === 'LIC-1' && c.dispositivo_id === 'D1' && !/LIC-1/.test(url)); return { json: async () => ({ valido }) }; };
        const prem = { tipo: 'busqueda', ...chrome, licencia: { codigo: 'LIC-1', dispositivoId: 'D1' } };
        for (let i = 0; i < 8; i++) {
            const r = (await W.atenderCuota(e, '1.1.1.1', prem, MES1, api(true))).datos;
            if (!r.permitido || !r.premium || !r.pase) { verificar('con licencia vigente no hay límite', false, JSON.stringify(r)); break; }
        }
        igual('con licencia vigente no hay límite y se consulta una sola vez (se recuerda)', consultas, 1);
        const e2 = env();
        const falsa = (await W.atenderCuota(e2, '1.1.1.1', { ...prem, licencia: { codigo: 'LIC-1', dispositivoId: 'D1' } }, MES1, api(false))).datos;
        igual('una licencia inválida cuenta como gratuita', [falsa.premium, falsa.usados], [undefined, 1]);
    }

    console.log('\nLa IP cuenta aunque el navegador invente huellas nuevas');
    {
        const e = env();
        let n = 0;
        const inventado = () => ({ huella: { amplia: 'h-' + (++n), fina: 'f-' + n }, dispositivo: 'd-' + n });
        const r = [];
        for (let i = 0; i < 16; i++) r.push((await W.atenderCuota(e, '5.5.5.5', { tipo: 'busqueda', ...inventado() }, MES1, sinLicencia)).datos.permitido);
        igual('con huellas nuevas en cada intento, la IP se detiene en 3 veces el límite (15)', r.filter(Boolean).length, 15);
        igual('y el intento 16 ya no', r[15], false);
        igual('otra IP no se ve afectada', (await W.atenderCuota(e, '6.6.6.6', { tipo: 'busqueda', ...chrome }, MES1, sinLicencia)).datos.permitido, true);
        const s = [];
        for (let i = 0; i < 8; i++) s.push((await W.atenderCuota(e, '5.5.5.5', { tipo: 'sesiones', ...inventado() }, MES1, sinLicencia)).datos.permitido);
        igual('las consultas de prueba de sesiones: 6 por IP, aunque cambie la huella', s.filter(Boolean).length, 6);
        const e2 = env();
        const sinHuella = [];
        for (let i = 0; i < 6; i++) sinHuella.push((await W.atenderCuota(e2, '7.7.7.7', { tipo: 'busqueda' }, MES1, sinLicencia)).datos.permitido);
        igual('sin datos del equipo, la IP lleva el límite normal (5)', sinHuella.filter(Boolean).length, 5);
    }

    console.log('\nPremium solo en un dispositivo registrado');
    {
        const e = env();
        const prem = { tipo: 'busqueda', ...chrome, licencia: { codigo: 'LIC-2', dispositivoId: 'NUEVO' } };
        const r = (await W.atenderCuota(e, '1.1.1.1', prem, MES1, async () => ({ json: async () => ({ valido: true, requiereRegistro: true }) }))).datos;
        igual('un código válido en un dispositivo sin registrar cuenta como gratuito', [r.premium, r.usados], [undefined, 1]);
    }

    console.log('\nLa ficha completa de Marcanet');
    {
        const ruta = WORKER.slice(WORKER.indexOf("path === '/marcanet/full-detail'"), WORKER.indexOf('// ===== Sesiones de los Tribunales Colegiados'));
        verificar('la búsqueda por denominación solo corre con un pase vigente', /leerPase\(env\.CUOTA_SECRETO/.test(ruta) && /buscarPorNombre: conPase/.test(ruta));
        const manejador = WORKER.slice(WORKER.indexOf('async function handleMarcanetFullDetail'), WORKER.indexOf('// ==================== SESIONES SISE (INICIO)'));
        verificar('sin pase no se busca por nombre', /if \(searchNum \|\| \(denominacion && buscarPorNombre\)\)/.test(manejador));
        verificar('la respuesta ya no lleva diagnósticos internos (debugSnippets)', !/debug:\s*debugSnippets/.test(manejador));
    }

    console.log('\nLos pases');
    {
        const e = env();
        const pase = (await W.atenderCuota(e, '1.1.1.1', { tipo: 'busqueda', ...chrome }, MES1, sinLicencia)).datos.pase;
        igual('una búsqueda con pase pasa', await W.revisarPase(e, '/marcia/search', peticion(pase), MES1), null);
        verificar('sin pase no', !!(await W.revisarPase(e, '/siga/search', peticion(null), MES1)));
        const [datos, firma] = pase.split('.');
        verificar('un pase alterado no', !!(await W.revisarPase(e, '/marcanet/fonetica', peticion(datos + 'x.' + firma), MES1)));
        verificar('uno firmado con otro secreto no', !!(await W.revisarPase(e, '/marcanet/fonetica',
            peticion(await W.crearPase('otro-secreto', 'busqueda', false, MES1)), MES1)));
        verificar('uno vencido no', !!(await W.revisarPase(e, '/marcia/search', peticion(pase), MES1 + 11 * 60 * 1000)));
        igual('paginar o ver un detalle no necesita pase', await W.revisarPase(e, '/marcia/results', peticion(null), MES1), null);
        igual('sin KV ni secreto el proxy funciona como antes', await W.revisarPase({}, '/marcia/search', peticion(null), MES1), null);
        igual('y /cuota dice que no lleva la cuenta', (await W.atenderCuota({}, '1.1.1.1', { tipo: 'busqueda', ...chrome }, MES1, sinLicencia)).datos, { servidor: false, permitido: true });
        igual('un tipo desconocido se rechaza', (await W.atenderCuota(e, '1.1.1.1', { tipo: 'otra' }, MES1, sinLicencia)).status, 400);
        verificar('las revisiones automáticas tienen tope diario', W.CUOTAS.vigilancia.periodo === 'dia' && W.CUOTAS.vigilancia.limite > 0);
    }

    console.log('\nLa cuenta en el navegador');
    {
        igual('límites: 2 estudios para siempre y 5 búsquedas al mes',
            [Q.LIMITES.viabilidad.limite, Q.LIMITES.viabilidad.periodo, Q.LIMITES.busqueda.limite, Q.LIMITES.busqueda.periodo], [2, 'siempre', 5, 'mes']);
        const ronda = Q.LIMITES.viabilidad.ronda;
        const DIA = 86400000;
        const hasta = MES1 + 200 * DIA, despues = MES1 + 300 * DIA;
        const a = { busqueda: { mes: '2026-10', n: 2 }, viabilidad: { ronda, n: 1, hasta } };
        const b = { busqueda: { mes: '2026-10', n: 4 }, sesiones: { n: 1, hasta } };
        const c = { busqueda: { mes: '2026-09', n: 5 }, viabilidad: { ronda, n: 2, hasta: despues } };
        igual('de varias copias manda la mayor del mes en curso', Q.combinar([a, b, c], MES1),
            { viabilidad: { ronda, n: 2, hasta: despues }, busqueda: { mes: '2026-10', n: 4 }, sesiones: { n: 1, hasta } });
        const vieja = { busqueda: { mes: '2026-10', n: 3 }, viabilidad: { n: 2 }, sesiones: { n: 2 } };
        igual('una copia de la ronda anterior no gasta estudios, pero sí lo demás', Q.estado(Q.combinar([vieja, {}], MES1), MES1),
            { viabilidad: { usados: 0, limite: 2, restantes: 2 }, busqueda: { usados: 3, limite: 5, restantes: 2 }, sesiones: { usados: 2, limite: 2, restantes: 0 } });
        igual('el primer estudio nuevo queda anotado en esta ronda y por 13 meses', Q.conUsados(vieja, 'viabilidad', 1, MES1).viabilidad, { ronda, n: 1, hasta: MES1 + 393 * DIA });
        igual('y aunque quede una copia vieja con 2, cuenta solo el nuevo', Q.usadosEn(Q.combinar([vieja, { viabilidad: { ronda, n: 1 } }], MES1), 'viabilidad', MES1), 1);
        const gastados = Q.conUsados({}, 'viabilidad', 2, MES1);
        igual('a los 13 meses del último uso se olvida, y un día antes no',
            [392, 393].map(d => Q.estado(Q.combinar([gastados], MES1 + d * DIA), MES1 + d * DIA).viabilidad.restantes), [0, 2]);
        igual('leer la cuenta no alarga su plazo', Q.combinar([Q.combinar([gastados], MES1 + 100 * DIA)], MES1 + 200 * DIA).viabilidad.hasta, gastados.viabilidad.hasta);
        igual('un "no" del proxy se recuerda solo el tiempo que se pide',
            [0, 1].map(d => Q.usadosEn(Q.conUsados({}, 'sesiones', 2, MES1, MES1 + DIA), 'sesiones', MES1 + d * DIA)), [2, 0]);
        igual('lo guardado antes sin fecha se olvida el 24 de noviembre de 2027',
            ['2027-11-23T12:00:00Z', '2027-11-24T12:00:00Z'].map(f => Q.usadosEn(vieja, 'sesiones', Date.parse(f))), [2, 0]);
        igual('lo de un mes anterior no cuenta', Q.usadosEn(c, 'busqueda', MES1), 0);
        igual('el estado dice cuántas quedan', Q.estado(Q.combinar([a, b], MES1), MES1),
            { viabilidad: { usados: 1, limite: 2, restantes: 1 }, busqueda: { usados: 4, limite: 5, restantes: 1 }, sesiones: { usados: 1, limite: 2, restantes: 1 } });
        igual('las consultas de prueba de las sesiones de colegiados: 2 en total, las mismas en la app y en el proxy',
            [Q.LIMITES.sesiones.limite, Q.LIMITES.sesiones.periodo, W.CUOTAS.sesiones.limite, W.CUOTAS.sesiones.periodo], [2, 'siempre', 2, 'siempre']);
    }

    console.log('\nEn la app');
    {
        const leer = (f) => fs.readFileSync(path.join(__dirname, 'docs', f), 'utf8');
        const html = leer('index.html');
        verificar('el script se carga antes del estudio de viabilidad',
            html.indexOf('<script src="js/cuotas-impi.js"></script>') > -1 &&
            html.indexOf('<script src="js/cuotas-impi.js"></script>') < html.indexOf('<script src="js/impi-viabilidad.js"></script>'));
        verificar('funciona sin internet', /'js\/cuotas-impi\.js'/.test(leer('sw.js')));
        const impi = leer('js/impi-search.js');
        for (const f of ['buscarMARCia', 'buscarSIGA', 'buscarMarcanet', 'buscarEnLas3']) {
            const cuerpo = impi.slice(impi.indexOf('async function ' + f + '('), impi.indexOf('\n}\n', impi.indexOf('async function ' + f + '(')));
            verificar(`${f} pide permiso antes de buscar`, /autorizarBusquedaIMPI\(/.test(cuerpo));
        }
        verificar('buscar en las 3 cuenta una sola vez', /buscarMARCia\(\{ silencioso: true, cuotaAutorizada: true(, sinLogo: true)? \}\)/.test(impi));
        verificar('el proxy recibe el pase en cada petición', /headers\['X-TSJ-Cuota'\] = paseCuota/.test(impi));
        verificar('el estudio de viabilidad pide permiso', /CUOTAS_IMPI\.autorizar\('viabilidad'\)/.test(leer('js/impi-viabilidad.js')));
        const cq = leer('js/cuotas-impi.js');
        verificar('la app sabe cuándo vence su pase (para reintentar sin gastar otro estudio)',
            /function vencePase\(\)/.test(cq) && /pase: \(\) => pase, vencePase,/.test(cq) && /Q\.vencePase\(\)/.test(leer('js/impi-viabilidad.js')));
        verificar('el proxy expone /cuota y deja pasar la cabecera del pase', WORKER.includes("path === '/cuota'") && /CLIENT_HEADER \+ ', ' \+ CUOTA_HEADER/.test(WORKER));
    }

    console.log('\nLimpieza de una sola vez');
    {
        vm.runInContext('this.limpiarContadores = limpiarContadores;', W);
        const h = (s) => require('crypto').createHash('sha256').update(s).digest('hex');
        const YA = Math.floor(Date.now() / 1000);
        const almacen = (pagina) => {
            const m = new Map(), cambios = { put: 0, delete: 0 };
            const poner = (clave, v, e) => m.set(clave, { v, e });
            for (let i = 0; i < 60; i++) for (const l of 'afdi') poner(`c:viabilidad:siempre:${l}:${h(l + i)}`, '2');
            for (let i = 0; i < 20; i++) poner(`c:sesiones:siempre:f:${h('s' + i)}`, String(1 + i % 2));
            for (let i = 0; i < 9; i++) poner(`c:viabilidad:siempre-2:a:${h('n' + i)}`, '1', i < 4 ? undefined : YA + 1000);
            for (let i = 0; i < 15; i++) poner(`c:busqueda:2027-01:i:${h('b' + i)}`, '3', YA + 1000);
            poner('c:viabilidad:siempre:otra-forma', '1'); poner('c:viabilidad_sitio:2027-01:i:' + h('x'), '1', YA + 1000);
            poner('lic2:' + h('l'), '1', YA + 1000); poner('ses:2:' + h('m'), '{}', YA + 1000); poner('algo raro', 'x');
            return {
                m, cambios,
                list: async (o) => {
                    const t = [...m].sort(([a], [b]) => (a < b ? -1 : 1)), desde = Number(o.cursor || 0);
                    return { keys: t.slice(desde, desde + pagina).map(([name, x]) => (x.e ? { name, expiration: x.e } : { name })), list_complete: desde + pagina >= t.length, cursor: String(desde + pagina) };
                },
                get: async (k) => (m.has(k) ? m.get(k).v : null),
                put: async (k, v, o) => { cambios.put++; m.set(k, { v, e: o.expiration }); },
                delete: async (k) => { cambios.delete++; m.delete(k); }
            };
        };
        const a = almacen(50), antes = new Map(a.m);
        const cuenta = await W.limpiarContadores(a, false);
        igual('contar no cambia nada', [a.cambios, a.m.size], [{ put: 0, delete: 0 }, antes.size]);
        igual('y separa lo que se borra de lo que recibe fecha', [cuenta.completa, cuenta.porBorrar, cuenta.porFechar], [true, 240, 24]);
        const vueltas = [cuenta];
        for (let i = 0; i < 4; i++) vueltas.push(await W.limpiarContadores(a, true));
        igual('por tandas de 100 operaciones, hasta que no queda nada', vueltas.slice(1).map(v => [v.fechados, v.borrados]), [[24, 76], [0, 100], [0, 64], [0, 0]]);
        const faltan = [...antes.keys()].filter(k => !a.m.has(k));
        verificar('borra solo los estudios de la ronda anterior', faltan.length === 240 && faltan.every(k => /^c:viabilidad:siempre:[afdi]:/.test(k)));
        verificar('no cambia el valor de ningún otro', [...a.m].every(([k, x]) => x.v === antes.get(k).v));
        verificar('no toca los que ya tenían fecha', [...antes].filter(([, x]) => x.e).every(([k, x]) => a.m.get(k).e === x.e));
        igual('las sesiones se borran el 24 de noviembre de 2027 y los estudios nuevos, el 29 de enero de 2028',
            ['c:sesiones:siempre:', 'c:viabilidad:siempre-2:'].map(p => [...new Set([...a.m].filter(([k]) => k.startsWith(p) && !antes.get(k).e).map(([, x]) => new Date(x.e * 1000).toISOString().slice(0, 10)))]),
            [['2027-11-24'], ['2028-01-29']]);
        verificar('la respuesta no lleva ninguna clave', !/[0-9a-f]{20}|raro|otra-forma/.test(JSON.stringify(vueltas)), JSON.stringify(vueltas[0]));
    }

    console.log(`\n${pasadas} pasadas, ${fallos.length} fallidas`);
    if (fallos.length) {
        console.log('\nFallaron:\n  - ' + fallos.join('\n  - '));
        process.exit(1);
    }
})();
