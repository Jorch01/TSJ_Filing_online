#!/usr/bin/env node
/**
 * Pruebas de Marcanet 2.0 en el Worker (docs/proxy/impi-proxy-worker.js,
 * sección MARCANET 2.0).
 *
 *   node test_marcanet2.js
 *
 * El IMPI retira Marcanet y MARCia el 31-dic-2026; Marcanet 2.0 es una API
 * JSON con permiso antifalsificación. Lo que se fija aquí:
 *   - se pide el permiso (cookie + X-XSRF-TOKEN), se reusa y, si el IMPI lo
 *     rechaza, se pide otro una sola vez;
 *   - cada ruta arma la petición que espera el IMPI (fonética, simple por
 *     páginas, result-details, expediente) y valida lo que recibe;
 *   - las respuestas salen compactas, sin domicilios ni datos de contacto, y
 *     con el titular actual (no los anteriores ni los licenciatarios);
 *   - si el IMPI falla o no responde JSON, el error se entiende (502).
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');

let pasadas = 0;
const fallos = [];
function verificar(descripcion, condicion, detalle) {
    if (condicion) { pasadas++; console.log('  ✓ ' + descripcion); }
    else { fallos.push(descripcion); console.log('  ✗ ' + descripcion + (detalle !== undefined ? '\n      ' + detalle : '')); }
}
const igual = (d, a, b) => verificar(d, JSON.stringify(a) === JSON.stringify(b), `obtenido ${JSON.stringify(a)}, esperado ${JSON.stringify(b)}`);

const FUENTE = fs.readFileSync(path.join(__dirname, 'docs', 'proxy', 'impi-proxy-worker.js'), 'utf8');
const INICIO = '// ==================== MARCANET 2.0 (INICIO) ====================';
const FIN = '// ==================== MARCANET 2.0 (FIN) ====================';

function cargar() {
    const W = { JSON, Math, Date, Promise, String, Number, Array, Object, RegExp, Error, Set, decodeURIComponent, encodeURIComponent };
    vm.createContext(W);
    vm.runInContext(FUENTE.slice(FUENTE.indexOf(INICIO), FUENTE.indexOf(FIN)) +
        '\nthis.atenderMcn2 = atenderMcn2; this.mcn2Compacto = mcn2Compacto; this.mcn2Expediente = mcn2Expediente; this.MCN2_RUTAS = MCN2_RUTAS;' +
        ' this.olvidarPermiso = () => { mcn2Permiso = null; };', W);
    return W;
}

// Lo que responde el IMPI, tal como lo vimos en diciembre de 2026.
const resultado = (exp, denominacion, extra) => Object.assign({
    DetailsAvailable: null, No: '1',
    DatosGenerales: Object.assign({
        Origen: '', TipoSolicitud: 'REGISTRO DE MARCA', TipoMarca: '', IdTipoSolicitud: 1, AnoSolicitud: 1985, Expediente: exp,
        Registro: null, TxtClases: '25', Denominacion: denominacion, Estatus: null, FechaRecepcion: null, FechaRegistro: null,
        FechaVigencia: null, FechaPrimerUso: null, FechaPublicacionGaceta: null
    }, (extra && extra.g) || {}),
    Interesado: (extra && extra.interesados) || [{ NombreInteresado: 'PROBRAND MEXICO, S.A. DE C.V.', RelacionDescripcion: 'TITULAR' }],
    SignoDistintivo: { Denominacion: denominacion, Imagen: null, Clases: null },
    Coincidencia: { Score: extra && extra.puntaje != null ? extra.puntaje : 90 }
});
const ok = (Data) => ({ Result: { Code: 200, TraceId: null, Error: null, Status: true }, Data });

/** fetch simulado: anota las llamadas y responde con `rutas[ruta](cuerpo, llamada)`. */
function impi(rutas, opciones) {
    opciones = opciones || {};
    const llamadas = [];
    let permisos = 0;
    const consultar = async (url, init) => {
        const u = String(url);
        const llamada = { url: u, init, cuerpo: init && init.body ? JSON.parse(init.body) : null };
        llamadas.push(llamada);
        if (u.endsWith('/antiforgery/token')) {
            permisos++;
            if (opciones.sinPermiso) return respuesta('', 500, []);
            return respuesta('', 200, [
                'AWSALB=abc; Expires=Sat, 19 Dec 2026 16:23:27 GMT; Path=/',
                '.AspNetCore.Antiforgery.x=cookie' + permisos + '; path=/; secure; samesite=strict; httponly',
                'XSRF-TOKEN=tok%2F' + permisos + '; path=/; secure; samesite=strict'
            ]);
        }
        const ruta = u.replace('https://marcanet2.impi.gob.mx/ApiBusquedaMarcas/', '');
        if (!rutas[ruta]) throw new Error('fetch inesperado: ' + u);
        const r = await rutas[ruta](llamada.cuerpo, llamada);
        return typeof r === 'object' && r.__resp ? r.__resp : respuesta(JSON.stringify(r), 200, []);
    };
    consultar.llamadas = llamadas;
    consultar.permisos = () => permisos;
    return consultar;
}
function respuesta(texto, status, cookies) {
    return {
        ok: status < 400, status,
        headers: { getSetCookie: () => cookies || [], get: () => null },
        text: async () => texto
    };
}
const cruda = (texto, status) => ({ __resp: respuesta(texto, status, []) });
const AHORA = Date.parse('2026-12-12T12:00:00Z');

(async () => {
    console.log('\nEl permiso antifalsificación');
    {
        const W = cargar();
        const c = impi({ 'api/search/phonetic': () => ok({ TotalRecords: 1, Results: [resultado(349809, 'LUNAZUL')] }) });
        const r = await W.atenderMcn2('/marcanet2/fonetica', { denominacion: 'Luna Azul', clases: [25] }, c, AHORA);
        igual('responde 200', r.status, 200);
        const busqueda = c.llamadas[1];
        igual('primero pide el permiso y luego busca', c.llamadas.map(l => l.url.split('/').slice(-2).join('/')), ['antiforgery/token', 'search/phonetic']);
        igual('manda la cabecera X-XSRF-TOKEN decodificada', busqueda.init.headers['X-XSRF-TOKEN'], 'tok/1');
        verificar('y las cookies del permiso (sin atributos)', busqueda.init.headers.Cookie === 'AWSALB=abc; .AspNetCore.Antiforgery.x=cookie1; XSRF-TOKEN=tok%2F1', busqueda.init.headers.Cookie);
        igual('como lo hace la página de Marcanet 2.0', [busqueda.init.method, busqueda.init.headers.Origin, busqueda.init.headers['Content-Type']], ['POST', 'https://marcanet2.impi.gob.mx', 'application/json']);
        await W.atenderMcn2('/marcanet2/fonetica', { denominacion: 'Sol' }, c, AHORA + 60000);
        igual('la segunda búsqueda reusa el permiso', c.permisos(), 1);
        await W.atenderMcn2('/marcanet2/fonetica', { denominacion: 'Sol' }, c, AHORA + 11 * 60000);
        igual('pasados 10 minutos, pide otro', c.permisos(), 2);
    }
    {
        const W = cargar();
        let intentos = 0;
        const c = impi({ 'api/search/phonetic': () => (++intentos === 1 ? cruda('', 400) : ok({ TotalRecords: 0, Results: [] })) });
        const r = await W.atenderMcn2('/marcanet2/fonetica', { denominacion: 'Luna' }, c, AHORA);
        igual('si el IMPI rechaza el permiso (400), pide otro y repite una vez', [r.status, c.permisos(), intentos], [200, 2, 2]);
        const W2 = cargar();
        const c2 = impi({ 'api/search/phonetic': () => cruda('', 403) });
        const r2 = await W2.atenderMcn2('/marcanet2/fonetica', { denominacion: 'Luna' }, c2, AHORA);
        verificar('si lo vuelve a rechazar, 502 con un mensaje que se entiende', r2.status === 502 && /Marcanet \(IMPI\) no está respondiendo \(error 403/.test(r2.datos.error), JSON.stringify(r2));
        igual('y no insiste más', c2.permisos(), 2);
        const W3 = cargar();
        const r3 = await W3.atenderMcn2('/marcanet2/fonetica', { denominacion: 'Luna' }, impi({}, { sinPermiso: true }), AHORA);
        verificar('si no entrega el permiso: 502', r3.status === 502 && /no entregó su permiso/.test(r3.datos.error), JSON.stringify(r3));
    }

    console.log('\nBúsqueda fonética');
    {
        const W = cargar();
        let pedido;
        const muchos = Array.from({ length: 400 }, (_, i) => resultado(1000 + i, 'LUNA ' + i, { puntaje: 76 + (i % 20) }));
        const c = impi({ 'api/search/phonetic': (cuerpo) => { pedido = cuerpo; return ok({ TotalRecords: 1000, Results: muchos }); } });
        const r = await W.atenderMcn2('/marcanet2/fonetica', { denominacion: '  Luna   Azul ', clases: [43, '35', 43, 0, 46, 'x'], umbral: 75 }, c, AHORA);
        igual('pide la denominación limpia, las clases válidas sin repetir y el umbral', pedido,
            { NomDenominacion: 'Luna Azul', Umbral: 75, Ids: null, CodigosViena: null, ClaseNiza: ['43', '35'] });
        igual('se queda con los 300 más parecidos y dice cuántos había', [r.datos.total, r.datos.results.length, r.datos.results[0].puntaje, r.datos.results[299].puntaje >= 76], [1000, 300, 95, true]);
        verificar('ordenados de más a menos parecido', r.datos.results.every((x, i, a) => i === 0 || a[i - 1].puntaje >= x.puntaje));
        await W.atenderMcn2('/marcanet2/fonetica', { denominacion: 'Luna', clases: [] }, c, AHORA);
        igual('sin clases busca en todas (ClaseNiza null)', pedido.ClaseNiza, null);
        await W.atenderMcn2('/marcanet2/fonetica', { denominacion: 'Luna', umbral: 10 }, c, AHORA);
        igual('el umbral no baja de 60', pedido.Umbral, 60);
        const vacia = await W.atenderMcn2('/marcanet2/fonetica', { denominacion: '   ' }, c, AHORA);
        igual('sin denominación: 400 sin ir al IMPI', [vacia.status, vacia.datos.error], [400, 'Falta la denominación']);
        const nada = await W.atenderMcn2('/marcanet2/fonetica', { denominacion: 'Xqzw' }, impi({ 'api/search/phonetic': () => ok({ TotalRecords: 0, Results: [] }) }), AHORA);
        igual('sin resultados: 200 y lista vacía', [nada.status, nada.datos.total, nada.datos.results], [200, 0, []]);
    }

    console.log('\nLo que sale de cada resultado');
    {
        const W = cargar();
        const r = W.mcn2Compacto(resultado(22700, 'BIMBO', {
            g: { AnoSolicitud: 1900, Registro: 46460, TxtClases: '2 5 29 30 31 32 46', Estatus: 'En trámite', FechaRegistro: '1944-01-15T00:00:00', FechaVigencia: '2033-09-22T00:00:00', TipoMarca: 'MIXTA' },
            interesados: [
                { NombreInteresado: 'GRUPO BIMBO, S.A. DE C.V.', RelacionDescripcion: 'TITULAR ANTERIOR' },
                { NombreInteresado: 'EMBOTELLADORA SABINAS, S.A. DE C.V.', RelacionDescripcion: 'LICENCIATARIO' },
                { NombreInteresado: 'GRUPO BIMBO, S.A.B. DE C.V.', RelacionDescripcion: 'TITULAR' }
            ],
            puntaje: 100
        }));
        igual('compacto: clave, registro, clases, estatus, fechas y titular actual', r, {
            t: 1, a: 1900, e: 22700, registro: 46460, clases: '2 5 29 30 31 32 46', denominacion: 'BIMBO', estatus: 'En trámite',
            vigencia: '2033-09-22', presentacion: null, registroFecha: '1944-01-15', tipoSolicitud: 'REGISTRO DE MARCA', tipoMarca: 'MIXTA',
            titulares: ['GRUPO BIMBO, S.A.B. DE C.V.'], puntaje: 100
        });
        const sinTitular = W.mcn2Compacto(resultado(5, 'X', { interesados: [{ NombreInteresado: 'ALGUIEN', RelacionDescripcion: 'TITULAR ANTERIOR' }] }));
        igual('si no hay titular actual, el primer interesado', sinTitular.titulares, ['ALGUIEN']);
        igual('registro -1 o null: sin registro', [W.mcn2Compacto(resultado(5, 'X', { g: { Registro: -1 } })).registro, W.mcn2Compacto(resultado(5, 'X')).registro], [null, null]);
    }

    console.log('\nBúsqueda simple (contiene la palabra), por páginas');
    {
        const W = cargar();
        const paginas = [];
        const pagina = (n, hay) => ok({ TotalRecords: 250, HasNextPage: hay, Results: Array.from({ length: hay ? 100 : 50 }, (_, i) => resultado(n * 1000 + i, 'LUNA ' + i, { g: { Estatus: 'Concedido', Registro: 5000 + i } })) });
        const c = impi({ 'api/search/simple': (cuerpo) => { paginas.push(cuerpo); return pagina(cuerpo.NumeroPagina, cuerpo.NumeroPagina < 3); } });
        const r = await W.atenderMcn2('/marcanet2/simple', { texto: 'luna', clases: [43, 35] }, c, AHORA);
        igual('lee las 3 páginas y junta los 250', [paginas.length, r.datos.total, r.datos.results.length], [3, 250, 250]);
        igual('con la búsqueda que arma la página de Marcanet 2.0', paginas[0], {
            UseNameSimilarity: false, UseSynonyms: false,
            SearchGroup: {
                SubGroups: [
                    { GroupOperator: 1, Conditions: [{ Type: 0, Field: 'NOM_DENOMINACION', Operator: 0, Value: 'luna' }], SubGroups: [] },
                    { GroupOperator: 1, Conditions: [{ Type: 0, Field: 'COD_CLASE', Operator: 0, Value: '43' }, { Type: 0, Field: 'COD_CLASE', Operator: 0, Value: '35' }], SubGroups: [] }
                ],
                GroupOperator: 0, Conditions: []
            },
            OrderBy: null, NumeroPagina: 1, LargoPagina: 100
        });
        igual('trae estatus y registro (la fonética no)', [r.datos.results[0].estatus, r.datos.results[0].registro], ['Concedido', 5000]);
        paginas.length = 0;
        await W.atenderMcn2('/marcanet2/simple', { texto: 'luna', clases: [43], paginas: 1 }, c, AHORA);
        igual('se le pueden pedir menos páginas', paginas.length, 1);
        paginas.length = 0;
        await W.atenderMcn2('/marcanet2/simple', { texto: 'luna', paginas: 9 }, c, AHORA);
        igual('nunca más de 3; sin clases no filtra por clase', [paginas.length, paginas[0].SearchGroup.SubGroups.length], [3, 1]);
        const corta = await W.atenderMcn2('/marcanet2/simple', { texto: 'a' }, c, AHORA);
        igual('texto de menos de 2 letras: 400', corta.status, 400);
    }

    console.log('\nEstatus de varios expedientes (result-details)');
    {
        const W = cargar();
        let pedido;
        const c = impi({ 'api/Expediente/result-details': (cuerpo) => { pedido = cuerpo; return ok([resultado(349809, 'LUNAZUL', { g: { Registro: 595506, Estatus: 'En trámite', FechaVigencia: '2008-10-08T00:00:00' } })]); } });
        const claves = [{ t: 1, a: 1985, e: 349809 }, { t: 1, a: 1985, e: 'x' }, { t: 1, a: 3000, e: 5 }].concat(Array.from({ length: 60 }, (_, i) => ({ t: 1, a: 1985, e: i + 1 })));
        const r = await W.atenderMcn2('/marcanet2/detalles', { claves }, c, AHORA);
        igual('pide solo las claves válidas, hasta 50, con los nombres del IMPI', [pedido.Keys.length, pedido.Keys[0]], [50, { TipoSolicitud: 1, AnoSolicitud: 1985, Expediente: 349809 }]);
        igual('devuelve el estatus compacto', [r.status, r.datos.results[0].estatus, r.datos.results[0].vigencia], [200, 'En trámite', '2008-10-08']);
        igual('sin claves válidas: 400', (await W.atenderMcn2('/marcanet2/detalles', { claves: [{ t: 'a' }] }, c, AHORA)).status, 400);
    }

    console.log('\nFicha de un expediente');
    {
        const W = cargar();
        let pedido;
        const c = impi({ 'api/Expediente': (cuerpo) => { pedido = cuerpo; return ok({
            TipoSolicitud: 1, AnoSolicitud: 1985, ExpedienteNumero: 3572276, NumRegistro: 3075802, FechaPresentacion: '2026-03-10T00:00:00',
            FechaRegistro: '2026-07-15T00:00:00', FechaVigencia: '2036-07-15T00:00:00', IndBaja: 0, TipoSolicitudDescripcion: 'REGISTRO DE MARCA',
            Denominacion: { Texto: 'BIMBO PROTEIN +' },
            Titulares: [{ Codigo: 1, Nombre: 'GRUPO BIMBO, S.A.B. DE C.V.', Email: 'alguien@ejemplo.com', Telefono: '555', Direccion: { Calle: 'PROLONGACIÓN PASEO DE LA REFORMA 1000' } }],
            ProductosServicios: [{ Clase: 30, TipoClase: 'I', Producto: 'PAN, PASTELES' }, { Clase: 99, Producto: 'NO VALE' }],
            Apoderados: [{ Nombre: 'APODERADO' }]
        }); } });
        const r = await W.atenderMcn2('/marcanet2/expediente', { t: 1, a: 1985, e: 3572276 }, c, AHORA);
        igual('pide el expediente con los nombres del IMPI', pedido, { Type: 1, Year: 1985, Expediente: 3572276 });
        igual('devuelve lo que ampara por clase, el registro y las fechas', r.datos.expediente, {
            t: 1, a: 1985, e: 3572276, registro: 3075802, denominacion: 'BIMBO PROTEIN +', vigencia: '2036-07-15', presentacion: '2026-03-10',
            registroFecha: '2026-07-15', tipoSolicitud: 'REGISTRO DE MARCA', titulares: ['GRUPO BIMBO, S.A.B. DE C.V.'],
            productos: [{ clase: 30, texto: 'PAN, PASTELES' }], baja: false
        });
        const texto = JSON.stringify(r.datos);
        verificar('sin correos, teléfonos, domicilios ni apoderados', !/alguien@|555|REFORMA|APODERADO/.test(texto), texto);
        igual('sin expediente válido: 400', (await W.atenderMcn2('/marcanet2/expediente', { t: 1, a: 1985 }, c, AHORA)).status, 400);
    }

    console.log('\nCuando el IMPI falla');
    {
        const W = cargar();
        const html = await W.atenderMcn2('/marcanet2/fonetica', { denominacion: 'Luna' }, impi({ 'api/search/phonetic': () => cruda('<html>Service Unavailable</html>', 503) }), AHORA);
        verificar('HTML con 503: 502 y mensaje claro', html.status === 502 && /no está respondiendo \(error 503 de su servidor\)\. Suele ser temporal/.test(html.datos.error), JSON.stringify(html.datos));
        const rechazo = await W.atenderMcn2('/marcanet2/fonetica', { denominacion: 'Luna' }, impi({ 'api/search/phonetic': () => ({ Result: { Status: false, Error: 'Timeout de la base' }, Data: null }) }), AHORA);
        verificar('Status false: 502 con su motivo', rechazo.status === 502 && /rechazó la consulta: Timeout de la base/.test(rechazo.datos.error), JSON.stringify(rechazo.datos));
        const red = await W.atenderMcn2('/marcanet2/simple', { texto: 'Luna' }, async () => { throw new Error('sin red'); }, AHORA);
        igual('sin red: 502', red.status, 502);
        igual('ruta desconocida: 404', (await W.atenderMcn2('/marcanet2/otra', {}, impi({}), AHORA)).status, 404);
        igual('las cuatro rutas', W.MCN2_RUTAS, ['/marcanet2/fonetica', '/marcanet2/simple', '/marcanet2/detalles', '/marcanet2/expediente']);
    }

    console.log('\n' + pasadas + ' pasadas, ' + fallos.length + ' fallidas');
    if (fallos.length) { console.log('\nFallaron:\n  - ' + fallos.join('\n  - ')); process.exit(1); }
})().catch(e => { console.error(e); process.exit(1); });
