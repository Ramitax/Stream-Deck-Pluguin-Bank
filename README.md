# Santander Cards para Stream Deck

Una tecla de Stream Deck que muestra la fecha de cierre, la fecha de vencimiento y el monto actual
de una tarjeta de crédito, leídos del propio sitio del banco. Funciona con Santander Argentina y
MercadoPago Argentina.

El banco permite una sola sesión de online banking por usuario, así que este plugin nunca tiene una.
Un pequeño recolector inicia sesión una vez al encender la PC, lee las tarjetas desde adentro de la
página del banco y escribe un archivo de caché. El plugin sólo lee ese archivo. Por eso la tecla
dibuja al instante y sin red, y por eso el plugin no puede pelearse con el navegador que estás usando.

## La tecla

Cada instancia elige su banco y su tarjeta, así que dos teclas del mismo deck pueden mostrar dos
tarjetas distintas. Las fechas van en `dd/MM`: `C` es el cierre, `V` el vencimiento y `M` el monto
actual redondeado a miles, de modo que `490000` se ve como `490 k` y un monto ausente como `—`. Un
borde fino, en uno de siete colores que se elige en el panel de la tecla, distingue la instancia.

Cara de la tecla de Santander:

```
   VISA 4242
 C      18/12
 V      07/01
 M      490 k
```

El sitio de MercadoPago no publica vencimiento, así que `V` queda en un guion:

```
   MERCADO PAGO
 C      27/12
 V          —
 M      123 k
```

Una caché de más de 35 días atenúa la tecla y le agrega una pequeña insignia `!`. Al presionar la
tecla, o al usar el botón Actualizar del panel, corre el recolector de ese banco y la tecla se vuelve
a dibujar al terminar.

## Cómo funciona

El plugin no habla nunca con un banco. Lo hace un recolector aparte, una vez, y deja un archivo:

```
       inicio de sesión de Windows                      Stream Deck
 ┌────────────────────────────────┐          ┌──────────────────────────────────┐
 │ Tarea programada               │          │ Plugin (Node, sin navegador)     │
 │   SantanderCardsCollector      │          │   lee un JSON por banco          │
 │   node bin/collector.js        │          │   dibuja la cara de la tecla     │
 │                                │          │   como un SVG                    │
 │ abre su propio espacio en      │          └───────────────┬──────────────────┘
 │ ego lite                       │                          │ lee
 │ inicia sesión / abre la página │                          │
 │ lee los endpoints del banco    │   escribe                │
 └───────────────┬────────────────┘  ───────►  cache-<banco>.json  ◄──────────────┘
                 │                          %LOCALAPPDATA%\santander-cards-sd\
                 ▼
         el sitio del banco
```

El recolector (`src/core/collector.ts` más `src/providers/*.ts`) abre su propio espacio en
[ego lite](https://lite.ego.app), un navegador real en la misma máquina, y lee los datos del banco.
Para Santander inicia sesión y llama a los endpoints de tarjetas desde adentro de la página; para
MercadoPago abre la página de inicio y lee el payload que viene embebido en ella. Escribe
`cache-<proveedor>.json` y siempre cierra su propio espacio del navegador al terminar.

El plugin (`src/plugin.ts`, `src/actions/card-key.ts`) sólo lee ese archivo. No guarda sesión ni
token, no hace ninguna llamada de red en tiempo de ejecución, y lo único que arranca es el recolector,
cuando se presiona la tecla o el botón del panel.

Por qué la separación: el banco permite una sola sesión de Online Banking por usuario y lo dice
textualmente, porque al iniciar una segunda te pide terminar la anterior. Un plugin que mantuviera su
propia sesión se pelearía con el navegador que estás usando, así que el recolector es dueño del único
inicio de sesión y el plugin no es dueño de nada. Cuando el banco informa que hay otra sesión abierta,
el recolector lo informa y se detiene. Nunca cierra por su cuenta una sesión ajena.

Archivos de datos, todos bajo `%LOCALAPPDATA%\santander-cards-sd\`:

| Archivo | Contenido |
| --- | --- |
| `cache-<proveedor>.json` | la última lectura buena: una entrada por tarjeta con fechas ISO y el monto. Sin secretos |
| `state.json` | cómo terminó la última recolección y el último error |
| `credentials-<proveedor>.bin` | credencial cifrada con DPAPI, sólo para los bancos que la necesitan |
| `plugin.log` | el log del plugin |

## Bancos soportados

| Banco | Id del proveedor | En la tecla | Cómo lee |
| --- | --- | --- | --- |
| Santander Argentina | `santander` | cierre, vencimiento, saldo actual | abre el formulario de ingreso con una credencial guardada y llama a los endpoints de tarjetas desde adentro de la página |
| MercadoPago (AR) | `mercadopago` | cierre, monto actual | abre la página de inicio con la sesión que ya está en sus cookies; no necesita credencial |

MercadoPago no tiene vencimiento. El sitio no lo publica (`vencim*`, `due_date`, `next_due` y
`payment_due` no aparecen en ninguna parte de la página), así que `V` es un guion a propósito. También
publica una sola tarjeta: no hay listado, así que el proveedor expone una única entrada, mientras que
Santander lista todas las tarjetas de crédito habilitadas de la cuenta. Su fecha de cierre no trae año
en la página (`Cierra el 27/dic`), así que el recolector la resuelve contra la fecha actual en la zona
horaria de Argentina y la pasa al año siguiente cuando el resultado quedaría a más de 60 días en el
pasado.

Santander lee como máximo seis tarjetas de crédito por vuelta, con una llamada de límites por tarjeta.

## Requisitos

- Windows 10 o posterior. El manifest declara una sola plataforma y el almacén de credenciales usa
  DPAPI de Windows.
- Stream Deck 7.1 o posterior, el nivel de API que necesita el comportamiento de settings del SDK.
- Node.js 20 o posterior. Stream Deck corre el plugin con su propio runtime de Node; la tarea
  programada corre el recolector con el binario `node` que la registró.
- [ego lite](https://lite.ego.app), el navegador que maneja el recolector, instalado en la misma
  máquina.

## Instalación

```bash
npm install
npm run build
npm run install-plugin
```

Después, reiniciar Stream Deck.

`npm run build` compila `src/` en `com.ramiro.santandercards.sdPlugin/bin/` y copia `ui/` al lado.
`npm run install-plugin` crea un junction de directorio desde
`%APPDATA%\Elgato\StreamDeck\Plugins\com.ramiro.santandercards.sdPlugin` hacia este árbol de trabajo,
de modo que el plugin instalado es siempre el código que acabás de compilar. Un junction no necesita
permisos de administrador, y `npm run build` es entonces el único paso entre una edición y un reinicio
de Stream Deck.

La carpeta del plugin es un paquete aparte, porque incluye el SDK con el que corre. Si clonaste sin
instalar ese subpaquete:

```bash
(cd com.ramiro.santandercards.sdPlugin && npm install)
```

El plugin es sólo para Windows por diseño y no está publicado en ningún lado; se instala desde esta
copia del repositorio.

## Configurar tus propias cuentas

1. Arrastrar la acción a una tecla y abrir el panel de propiedades de esa tecla.
2. Banco: elegir el banco.
3. Tarjeta: elegir la tarjeta que muestra esa tecla. La lista sale de la caché de ese banco, así que
   no hay ninguna llamada al banco mientras el panel está abierto.
4. Color: elegir el acento de esta instancia.
5. Actualizar: correr el recolector del banco seleccionado y redibujar. Presionar la tecla hace lo
   mismo.

### Credenciales

Santander necesita una credencial; MercadoPago no, porque su sesión es la de tu navegador.

En el selector "Credenciales de" del panel, elegir el banco, completar DNI, Usuario y Clave, y
Guardar. Borrar vacía el archivo de ese banco y nada más.

La credencial se cifra con DPAPI de Windows (`CurrentUser`) a través de PowerShell y se guarda como
`%LOCALAPPDATA%\santander-cards-sd\credentials-<banco>.bin`. Nunca se escribe en texto plano, nunca se
ingresa en el repositorio y nunca sale de la máquina. Sólo la lee el recolector, y sólo para el banco
que está por recolectar. Un banco que no necesita credencial muestra "No requiere credenciales" y
oculta el formulario.

### El recolector de arranque

El recolector se registra una vez como tarea programada de Windows, para que las fechas estén en caché
cuando arranca la PC:

```bash
node scripts/install-startup.mjs            # registra o actualiza la tarea
node scripts/install-startup.mjs --status   # informa si existe y su último resultado
node scripts/install-startup.mjs --remove   # elimina la tarea
```

La tarea se llama `SantanderCardsCollector`: corre en tu inicio de sesión, oculta, como el usuario
actual con privilegios mínimos, no necesita permisos de administrador y ejecuta
`node <plugin>/bin/collector.js`. Nunca reintenta después de un fallo; el próximo intento es el
próximo inicio de sesión o tu próximo Actualizar.

## Agregar otro banco

Un banco es un módulo más una línea en `src/providers/registry.ts`. El resto del plugin habla
`ProviderId` y le pregunta al registro, así que nada más cambia. El contrato es `ProviderDefinition`
en `src/core/types.ts`:

| Miembro | Qué es |
| --- | --- |
| `id` | el id del proveedor, que se agrega a la unión `ProviderId` en `src/core/types.ts` |
| `name` | el nombre que muestra el selector Banco |
| `loginUrl` | la página que abre el recolector |
| `requiresCredentials` | `true` cuando el recolector necesita una credencial guardada (formulario de ingreso), `false` cuando la sesión ya vive en el navegador |
| `readInPage(page)` | la lectura tipada: `{ reason, cards, counts, error }`, ejecutada dentro de la página |
| `pageReadsSource()` | la misma lectura como código de script de ego-browser, porque el script del navegador no puede importar TypeScript |
| `loginSource()` | el arranque: el flujo de ingreso, o las constantes y helpers que necesita la lectura de la página de inicio |
| `collectorBodySource()` | el paso del recolector una vez que su propia página existe |

`src/providers/santander.ts` cubre un formulario de ingreso, llamadas en página a los endpoints de
tarjetas del banco y una credencial obligatoria. `src/providers/mercadopago.ts` cubre una sesión por
cookie, un payload parseado en el lugar y ninguna credencial.

Como la lectura existe dos veces, una tipada y otra como código de script, `npm run check:providers` y
`npm run check:mercadopago` manejan las dos copias contra los mismos fixtures y fallan si no coinciden.

## Desarrollo

```bash
npm install
npm run build
npm run check
```

`npm run check` corre nueve suites. Ninguna abre un navegador ni contacta a un banco: `ego-browser`, la
página de ego lite y `page.fetch` son todos stubs. Correr `npm run build` antes, porque los checks
importan desde `com.ramiro.santandercards.sdPlugin/bin/`.

| Suite | Qué fija |
| --- | --- |
| `check:manifest` | contrato del manifest: SDK 2, software 7.1, código en `bin/`, panel en `ui/`, una acción de teclado con UUID estable, el SDK resoluble desde la carpeta del plugin |
| `check:mapping` | payload del banco a registro de tarjeta: filtro de sólo crédito, hasta seis tarjetas, una llamada de límites por tarjeta con `idHash` codificado en URL, manejo del 401, una tarjeta ilegible que no descarta a las demás, listado vacío informado como error, `no-tab` / `no-token` / `stale`, y ningún token en el payload emitido |
| `check:guards` | las constantes de frescura (35 días de vencimiento, 24 h), que ningún módulo importe el login de desarrollo y que no haya lecturas fuera de la página |
| `check:login-script` | el script de ingreso sólo para desarrollo: parsea como módulo ES, usa los selectores del formulario y nunca embebe la credencial en texto plano |
| `check:collector` | el recolector generado: su propio espacio de navegador, siempre cerrado, `session-busy` clasificado y nunca forzado, caché escrita sólo con tarjetas, `state.json` actualizado en cada resultado |
| `check:providers` | el registro y el banco por defecto, manejo de `--provider` con un id desconocido, el `cache.json` legacy leído como de Santander, y la paridad entre lectura tipada y script inyectado |
| `check:mercadopago` | parseo de montos es-AR (`123.456 , 78` y `123.456,78`), la regla del año en la fecha de cierre, página sin sesión y página sin fecha de cierre, que nunca se complete un formulario, paridad entre las dos copias de la lectura |
| `check:inspector` | `ui/inspector.js` en `node:vm` con un DOM hecho a mano y un doble de WebSocket: los dos selectores, el estado de las credenciales, los frames de `setSettings` con exactamente `{ provider, cardId, accent }`, y que un payload ausente no rompa el render |
| `check:key-face` | redondeo del monto (`222485` → `222 k`, `5020` → `5 k`, `0` → `0 k`, `100` → `<1 k`, `null` → `—`) y validación del acento |

Otros scripts:

- `npm run watch` corre TypeScript en modo watch.
- `npm run clean` borra `bin/`.
- `npm run icons` regenera las imágenes del plugin y de la categoría.
- `node scripts/dev-login.mjs` informa si `.dev-credentials.json` (ignorado por git) sirve;
  `--refresh` hace una lectura real a través de una sesión de ego lite ya abierta.

## Límites y privacidad

El recolector maneja tu propia sesión iniciada en tu propio navegador, en tu máquina, y guarda una
credencial cifrada para los bancos que la necesitan con DPAPI de Windows bajo tu usuario de Windows.
Nada se sube a ningún lado salvo la petición al propio banco. Los tokens de sesión y las cookies
quedan dentro de la página: no se escriben a disco, no se cachean y no se loguean, y el espacio del
navegador del recolector se cierra al terminar. Nunca fuerza una sesión ajena: cuando el banco
responde que hay otra sesión abierta, el recolector lo informa y se detiene.

Muestra las fechas y el monto actuales y nada más. Sin historial de saldos, sin gráficos, sin
exportaciones, sin pagos, sin gestión de tarjetas, sin resúmenes. Un usuario de Windows, una máquina,
un directorio de datos, sin sincronización. macOS no está probado y el manifest declara sólo Windows.
Una recolección fallida no se reintenta: el próximo intento es tu próximo inicio de sesión o tu
próximo Actualizar.

El plugin no está afiliado con Santander, MercadoPago, Elgato ni ego lite. Esos nombres se usan sólo
para describir lo que el código lee. Leer tu propia cuenta mediante automatización puede violar los
términos de servicio de tu banco. Usalo con tus propias cuentas, bajo tu propio riesgo.

## Licencia

© 2026 Ramiro Ambrosetti. Todos los derechos reservados.
