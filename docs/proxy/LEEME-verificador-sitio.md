# Verificador de viabilidad de marca en empirica.mx

El sitio del despacho (repositorio `empirica.mx-nuevo-feb-2026`) tiene un verificador de viabilidad de marca
en `landing-registro-marcas-cancun.html`. Usa **este mismo Worker** (`throbbing-scene-1c2b`), con reglas propias
que **no cambian lo que hace la app**.

## Qué hace el Worker para el sitio (sección `SITIO PÚBLICO` de `impi-proxy-worker.js`)

| Regla | Cómo |
|---|---|
| CORS | Se agregan `https://empirica.mx` y `https://www.empirica.mx` a `ALLOWED_ORIGINS`. **No se quitó ninguno** (la app sigue igual: `tsjia.empirica.mx`, `jorch01.github.io` y `localhost`). |
| Límite | **1 estudio al mes por IP** (`CUOTAS.viabilidad_sitio`). Cuenta solo la IP (guardada como resumen SHA-256), sin Premium ni huellas. |
| Turnstile | `POST /cuota { tipo: "viabilidad_sitio", turnstile }` verifica el token con Cloudflare **antes** de contar: un intento fallido no gasta el estudio. |
| Pase | El pase firmado dura 30 min. El del sitio **solo abre** las búsquedas del estudio (`/marcanet2/fonetica`, `/marcanet2/simple` y `/siga/search`; también `/marcia/search` y `/marcanet/fonetica` mientras existan), y **solo desde** los orígenes del sitio. No abre las demás rutas del IMPI ni las sesiones de tribunales. |
| Caché | 1 hora (Cache API), **solo para el sitio con su pase**: las cuatro rutas `/marcanet2/*`, `/siga/search` (y las anteriores `/marcanet/fonetica`, `/marcanet/full-detail` y `/marcia/view/*`). Nunca guarda vacíos ni errores. |
| Apagado seguro | Sin `TURNSTILE_SECRET`, sin el KV `CUOTAS` o sin `CUOTA_SECRETO`, el estudio del sitio **no concede ningún pase** (503). |

`/health` ahora incluye `sitio: { turnstile: true|false }` para saber si el secreto está puesto.

## Marcanet 2.0 (desde diciembre de 2026)

El IMPI retira **Marcanet y MARCia el 31 de diciembre de 2026** (también ClasNiza) y concentra sus búsquedas en
[Marcanet 2.0](https://marcanet2.impi.gob.mx/), una API JSON. El verificador del sitio ya estudia con Marcanet 2.0 y SIGA.
El Worker (sección `MARCANET 2.0`) le habla así:

| Ruta del Worker | Qué hace en Marcanet 2.0 | ¿Pide pase? |
|---|---|---|
| `POST /marcanet2/fonetica` `{ denominacion, clases, umbral }` | Búsqueda fonética; sin clases, en todas. Devuelve los 300 más parecidos. | Sí |
| `POST /marcanet2/simple` `{ texto, clases, paginas }` | Denominaciones que contienen el texto; hasta 3 páginas de 100 (cada una tarda ~3 s). Trae estatus, registro y vigencia. | Sí |
| `POST /marcanet2/detalles` `{ claves: [{ t, a, e }] }` | Estatus, registro y vigencia de hasta 50 expedientes (`result-details`). | No |
| `POST /marcanet2/expediente` `{ t, a, e }` | Lo que ampara cada expediente, clase por clase. | No |

Un expediente se identifica por tipo de solicitud, año y número (`t`, `a`, `e`). Todo sale compacto y **sin domicilios, correos ni
teléfonos** de los titulares. La API pide un permiso antifalsificación (cookie + cabecera `X-XSRF-TOKEN`): el Worker lo pide, lo
reusa 10 minutos y, si el IMPI lo rechaza, pide otro una vez. También exige la cabecera `User-Agent`: sin ella responde 403 a todo,
y el `fetch` de Cloudflare no la pone solo. Por eso falló del 12 de diciembre de 2026 al 1 de enero de 2027.

Lo que hay que saber de sus datos (visto en diciembre de 2026):

- **Su «Estatus» se queda atrás.** Dice «En trámite» de marcas registradas hace décadas y de otras registradas este año. El motor
  da por registrada la que tiene número de registro, con la vigencia que reporta; sin registro, «Terminado» es una solicitud que
  acabó sin registro (no estorba).
- **Las solicitudes viejas siguen «En trámite».** Si una solicitud sin registro lleva más de 5 años así, el motor la cuenta como
  riesgo medio (no alto) y lo explica; de 3 a 5 años, solo avisa. La Gaceta (SIGA) puede corregirla a abandonada o negada.
- **Una registrada vencida hace menos de 2 años que dice «En trámite»** puede estar renovándose: no se da por libre.
- **Si Marcanet no responde, el dictamen es «No se pudo concluir»**, aunque SIGA sí responda: SIGA solo ve la Gaceta y no basta
  para decir que no hay marcas parecidas.

**Orden para publicar:** primero el Worker (con las rutas `/marcanet2/*`) y después el motor del sitio. Si el sitio se publica
antes, sus búsquedas fallan y el verificador dice «No se pudo concluir»: no da resultados falsos, pero no sirve.

La app (`tsjia.empirica.mx`) **todavía** usa MARCia y la Marcanet anterior en su estudio, su búsqueda y su búsqueda por logotipo:
hay que pasarla a Marcanet 2.0 antes del 31 de diciembre. El motor ya tiene lo necesario (`consultarMarcanet2`, `completarMcn2`).

## Lo que hay que hacer en Cloudflare (una sola vez)

1. **Crear el widget de Turnstile**: Cloudflare → Turnstile → *Add widget*. Hostnames: `empirica.mx` y `www.empirica.mx`.
   Modo *Managed*. Anota la **Site Key** (pública) y la **Secret Key**.
2. **Poner el secreto en el Worker** (la clave secreta nunca va en el repo):
   ```bash
   npx wrangler secret put TURNSTILE_SECRET --config docs/proxy/wrangler.toml
   ```
   o en el panel: Workers & Pages → `throbbing-scene-1c2b` → Settings → Variables and Secrets → *Add* (tipo *Secret*) → `TURNSTILE_SECRET`.
3. **Desplegar el Worker** (ver abajo).
4. **Poner la Site Key en el sitio**: `js/verificador-config.js` → `turnstileSiteKey: '...'` y publicar el sitio.

Mientras `turnstileSiteKey` esté vacía, el verificador del sitio dice que no está disponible y manda a WhatsApp; no llama al Worker.

## Desplegar el Worker

El flujo normal es el del repositorio: al llegar a `main`, `.github/workflows/desplegar-worker.yml` corre las pruebas y
despliega con wrangler (solo si existe el secreto `CLOUDFLARE_API_TOKEN`; si no, no hace nada y el Worker se publica a mano).
El workflow ahora también corre `test_viabilidad_sitio.js`, `test_verificador_sitio.js` y `test_marcanet2.js`.

Antes de producción, conviene comprobar el cambio:

```bash
node test_marcanet2.js && node test_viabilidad_sitio.js && node test_verificador_sitio.js && node test_cuotas_impi.js && node test_proxy_enlaces.js && node test_sesiones.js
```

Después de desplegar: `GET https://throbbing-scene-1c2b.enlilh.workers.dev/health` debe responder
`"version": "2026-12-12-marcanet2"`, `"cuotas": true`, `"sitio": { "turnstile": true }` y `marcanet2` entre sus `services`.

**Retroceder**: el cambio es aditivo. Si algo falla, basta volver a desplegar la versión anterior del archivo
(`2026-12-02-sise-rapido`); la app no depende de nada nuevo. El motor del sitio con Marcanet 2.0 sí depende de las rutas
`/marcanet2/*`: si se retrocede el Worker, hay que retroceder también el motor del sitio (o apagar el verificador).

## El módulo del sitio

El estudio del verificador lo hace `js/verificador-marca-motor.js` en el repo del sitio. **Es un archivo generado** desde
`docs/js/impi-viabilidad.js` (motor + orquestación de consultas), sin tocar la app:

```bash
node herramientas/generar-verificador-sitio.js ../empirica.mx-nuevo-feb-2026/js/verificador-marca-motor.js
node herramientas/generar-verificador-sitio.js --comprobar ../empirica.mx-nuevo-feb-2026/js/verificador-marca-motor.js   # ¿está al día?
```

Si se mejora el motor en la app, hay que volver a generar el módulo y publicar el sitio. `test_verificador_sitio.js` falla si alguien
mete algo de la interfaz de la app en las partes que se extraen.

## Probar de punta a punta

```bash
node herramientas/e2e-verificador-sitio.js ../empirica.mx-nuevo-feb-2026
```

Abre la landing en Chromium (escritorio y móvil) con el Worker completo en memoria; simula solo a Cloudflare, al IMPI y al Apps Script.
Necesita Playwright.

## Leads

El formulario de desbloqueo envía al Apps Script `contacto` del sitio (el mismo del formulario rápido): guarda en la hoja «Contactos» y
avisa por correo a `frida@empirica.mx` y `jorge_clemente@empirica.mx`, con `perfil = verificador-marca` y un resumen del estudio.

## Eventos de Google Analytics 4

`marca_estudio_iniciado`, `marca_resultado_mostrado` (con `semaforo`, `antecedentes`, `para_revisar`) y `generate_lead`
(`method: verificador_marca`). Ninguno lleva datos personales ni la denominación.

## Límite conocido

El límite es por IP: detrás de una red compartida (oficina, red móvil con IP compartida), varias personas comparten el estudio del mes.
El pase de 30 minutos permite reintentar lo que no respondió sin gastar otro estudio.
