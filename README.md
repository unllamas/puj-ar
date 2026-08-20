# Primereá.ar

Ranking argentino de sitios y perfiles de X/Twitter. Una persona ingresa una URL o un `@handle`, elige cuánto quiere ofertar en USD y, al confirmar, recibe los datos de transferencia de Talo Pay en ARS.

## Estado actual

| Área | Estado | Detalle |
| --- | --- | --- |
| UI inspirada en outbid.lol | ✅ Integrado | Landing, selector de oferta, ranking, modal QR y footer. |
| Ranking | ✅ Integrado | Ordena por monto confirmado en USD; las pujas pendientes no ocupan lugar. |
| Oferta mínima | ✅ Integrado | Entrada general desde US$1. Para ser #1: último #1 confirmado + US$1. |
| Paginación | ✅ Integrado | 25 registros por página. |
| Persistencia | ✅ InstantDB integrado | Backend con `@instantdb/admin`; schema y permisos publicados en el app configurado. Las credenciales viven sólo en `.env`. |
| Normalización de URL/handle | ✅ Integrado | Acepta `@handle`, URLs con protocolo, `www.` y dominios sin protocolo. |
| Metadata de sitios | ✅ Integrado | Lee Open Graph, Twitter Cards, `<title>`, descripción y canonical server-side. |
| Metadata oficial de X | 🟡 Preparado | Usa X API si se configura `X_BEARER_TOKEN`; sin token intenta metadata pública de X. |
| Conversión USD/ARS | ✅ Integrado | Yadio consulta la cotización USD/ARS y guarda la tasa usada en cada puja. |
| Creación de pagos | ✅ Integrado | Talo Pay con transferencia en ARS. |
| Verificación real de pagos | 🟡 Preparado | Webhook + consulta autenticada a Talo; requiere credenciales y URL HTTPS pública. |
| Base de datos | 🟡 Integración lista | `targets`, `bids`, `leaderboardEntries` y `visits` definidos; el ranking público se sirve con una proyección segura. |
| Autenticación de usuarios | ⏳ Pendiente | No es necesaria para el MVP de puja rápida, pero será necesaria para administración y disputas. |
| Visitas últimas 24 hs | ✅ InstantDB | Guarda un hash anónimo por visitante y ventana móvil de 24 hs; el hash crudo no es público. |

## Flujos funcionales

### 1. Persona nueva: no hay reclamos

1. El sitio muestra el formulario principal y el monto inicial `US$1`.
2. El ranking permanece oculto mientras no existan pagos confirmados.
3. La primera oferta válida puede entrar con `US$1`.

### 2. Primera persona reclama el #1 por US$1

1. Ingresa una URL o un `@handle`.
2. El backend normaliza el destino y obtiene la metadata.
3. Se convierte `US$1` a ARS usando Yadio.
4. Se crea una orden de Talo por el monto exacto en ARS.
5. Se abre el modal con QR, alias, monto, conversión y vencimiento.
6. El puesto sólo se confirma después de que Talo informa un pago `SUCCESS` por el monto exacto.
7. Al confirmarse, la persona ocupa el #1 y el próximo mínimo para #1 pasa a ser `US$2`.

### 3. Segunda persona quiere el #1 por US$2

1. El frontend muestra que el mínimo actual para #1 es `US$2`.
2. Si oferta `US$2`, queda proyectada para el #1.
3. Mientras espera el pago, el backend vuelve a calcular su posición contra los pagos confirmados.
4. Si otra persona confirma antes una oferta superior, el modal muestra que fue sobrepujada.
5. Al confirmarse la segunda oferta de `US$2`, el primer puesto queda en `US$2` y el próximo mínimo para #1 pasa a `US$3`.

### 4. Tercera persona oferta US$4

1. El mínimo vigente para #1 es `US$3`.
2. La persona decide ofertar `US$4`.
3. Si paga y Talo confirma el monto exacto, pasa al #1.
4. Como el último #1 confirmado vale `US$4`, el próximo mínimo para #1 pasa a `US$5`.

### 5. Cuarta persona quiere el #1 por US$5

1. El frontend muestra `US$5` como mínimo para superar al líder de `US$4`.
2. La persona puede ofertar exactamente `US$5` o más.
3. Una oferta menor a `US$5` no queda primera, pero sí puede entrar en la posición que corresponda a su monto.

### Regla de ranking

- Entrar al board cuesta como mínimo `US$1`.
- Para ser #1 se necesita superar el último monto confirmado del #1 por `US$1`.
- Una persona puede pagar más de ese mínimo y establecer un nuevo mínimo a partir de su monto real.
- El ranking se ordena por `amountUsd` descendente y, en empate, gana la confirmación anterior.
- Los pagos pendientes no reservan una posición hasta confirmarse.
- Al cargar o actualizar la página, el selector se sincroniza con el mínimo vigente para reclamar el #1 y muestra `#1`. Después de usar `+` o `−`, se respeta la elección manual del usuario.

## Normalización del destino

El input acepta:

```text
@usuario
https://x.com/usuario
www.ejemplo.com
ejemplo.com
https://ejemplo.com/producto
```

Reglas:

- Si el primer carácter es `@`, se interpreta como handle de X/Twitter.
- `x.com/usuario`, `twitter.com/usuario` y sus variantes `www.` se convierten en un perfil de X.
- A un dominio sin protocolo se le agrega `https://`.
- Se eliminan fragmentos `#...` y credenciales embebidas; los protocolos no HTTP(S) se rechazan.
- Se rechazan dominios incompletos, URLs inválidas y destinos locales o privados.
- El backend no acepta título, descripción ni imagen desde el cliente.

## Metadata para el leaderboard

La ficha se resuelve en el backend antes de crear el pago y no se puede personalizar desde el frontend.

### Sitios web

Se intentan obtener para enriquecer la ficha, aunque el título HTML no se usa como nombre del ranking:

1. `og:description`, `twitter:description` o `<meta name="description">`.
2. `og:image` o `twitter:image`.
3. URL canonical para detectar el destino principal.
4. `og:title`, `twitter:title` o `<title>` sólo como metadata transitoria.

El título visible y persistido es siempre el dominio normalizado, por ejemplo `ejemplo.com`.

### X/Twitter

- Con `X_BEARER_TOKEN`, se consulta X API para obtener nombre, username, descripción, foto y URL del perfil.
- Sin token, se intenta leer la metadata pública de `x.com`.
- Si el proveedor bloquea la consulta o no publica metadata, se utiliza un fallback generado por el backend (`@handle` y descripción básica). No se permite editarlo desde el cliente.
- La integración oficial requiere credenciales y un plan habilitado en X API; X documenta actualmente acceso con pricing pay-per-use en su [Developer Platform](https://docs.x.com/).

## Modelo de datos de InstantDB

El esquema está en [`instant.schema.ts`](./instant.schema.ts) y se publica con `npx instant-cli@latest push schema`. Se separan los datos visibles del ranking de los datos sensibles de pagos y visitas.

### `bids`

Una fila por intento de reclamo/pago, escrita sólo por el backend:

- `bidKey`, `status`, `paymentStatus`, `paymentId` y `externalId`.
- `identityType`, `sourceUrl`, `handle`, `displayName`, `description` e `imageUrl`.
- `amountUsd` y `amountUsdCents`: la oferta usada para ordenar el ranking.
- `usdArsRate`: cotización usada para reconstruir el importe de verificación.
- `positionAtPayment`, `createdAt`, `confirmedAt`, `expiresAt` y `visits24hAtPayment`.
- Datos de Talo (`paymentAlias`, `paymentCvu`, `paymentUrl`, `qrData`) sólo en el backend.

No se guarda `amountArs`: se calcula al crear el pago y se reconstruye como `round(amountUsd * usdArsRate)` para validar el importe exacto de Talo. Tampoco se guarda el título HTML del sitio: `displayName` es siempre `@handle` para X o el dominio (`dominio.com`) para websites.

### `targets`

Perfil normalizado de X o website, deduplicado por `targetKey`:

- `identityType`, `handle`, `sourceUrl` y `displayName`.
- `description`, `imageUrl`, `createdAt` y `updatedAt`.
- Para websites, `imageUrl` es el favicon de Google S2; para X, la foto de perfil devuelta por X.

### `leaderboardEntries`

Proyección pública y de sólo lectura que contiene únicamente los campos necesarios para el ranking: `displayName`, URL, descripción, imagen, oferta en USD, posición, visitas capturadas al pagar y `confirmedAt`. El navegador la suscribe con el cliente vanilla de InstantDB para refrescar el board.

### `visits`

Una fila por visitante anónimo aproximado:

- `visitorKey`: hash irreversible; no se guarda la IP cruda.
- `lastSeenAt`: timestamp indexado.
- `path`: por ahora `/`.

La consulta cuenta filas con `lastSeenAt` dentro de las últimas 24 horas y limpia las vencidas. `visits` es privado; sólo se publica el agregado `visits24h` mediante `/api/leaderboard`.

### Registro compatible con el ejemplo de la competencia

La entidad de ranking usa nombres equivalentes al ejemplo recibido, conserva la oferta en USD y la tasa usada para la conversión, junto con los identificadores de Talo:

```json
{
  "id": "uuid",
  "identityType": "website",
  "sourceUrl": "https://ejemplo.com/",
  "displayName": "Ejemplo.com",
  "imageUrl": "https://ejemplo.com/favicon.png",
  "description": "Descripción obtenida del sitio",
  "amountUsd": 4,
  "amountUsdCents": 400,
  "usdArsRate": 1583.67,
  "paymentProvider": "talo",
  "paymentId": "talo-payment-id",
  "paymentAlias": "primerea.ar.talo",
  "paymentCvu": "0000000000000000000000",
  "paymentUrl": null,
  "qrData": "...",
  "externalId": "uuid",
  "paymentStatus": "SUCCESS",
  "status": "confirmed",
  "takeoverStartedAt": null,
  "positionAtPayment": 1,
  "createdAt": "2026-08-20T07:24:10.218Z",
  "confirmedAt": "2026-08-20T07:24:15.218Z",
  "expiresAt": "2026-08-20T07:39:10.218Z"
}
```

`amountUsd` es el valor de ranking en dólares enteros. `amountUsdCents` queda disponible para una columna monetaria compatible con servicios que prefieren importes en centavos. El importe ARS exacto no se persiste.

## Integraciones

### Talo Pay — ✅ Código integrado / producción pendiente

El backend usa [`talo-pay`](https://www.npmjs.com/package/talo-pay) para:

- Crear pagos de transferencia en ARS.
- Entregar alias, CVU, QR/payment URL y vencimiento.
- Validar pagos desde el webhook y desde una consulta autenticada a Talo.
- Confirmar sólo pagos `SUCCESS` cuyo monto coincida exactamente con `amountArs`.

Para producción todavía faltan:

- `TALO_CLIENT_ID`.
- `TALO_CLIENT_SECRET`.
- `TALO_USER_ID`.
- `PUBLIC_URL` HTTPS accesible por Talo.
- Prueba de webhook en sandbox y luego producción.

### Yadio — ✅ Integrado

El backend consulta:

```text
GET https://api.yadio.io/convert/1/USD/ARS
```

Usa `result` como cotización ARS por USD, mantiene un cache corto y guarda la tasa utilizada junto a cada puja. El cliente ve el valor en USD y su aproximación en ARS.

### X API — 🟡 Preparado

La consulta prevista es el endpoint de usuarios por username con los campos de perfil. X requiere credenciales, autenticación y un plan habilitado para usar sus endpoints; por eso la integración es opcional hasta configurar `X_BEARER_TOKEN`.

### InstantDB — ✅ Integrado

El backend usa [`@instantdb/admin`](https://www.instantdb.com/docs/backend) desde `instant-db.js`; ya no depende de un `Map` en memoria. El frontend carga [`@instantdb/core`](https://www.instantdb.com/docs/start-vanilla) como ESM y se suscribe a `leaderboardEntries` para refrescar el ranking después de una confirmación.

Los permisos de [`instant.perms.ts`](./instant.perms.ts) dejan públicos sólo `targets` y `leaderboardEntries` en modo lectura. `bids` y `visits` quedan disponibles únicamente para el servidor con `INSTANT_APP_ADMIN_TOKEN`, porque contienen datos de pagos y hashes de visitantes.

Para conectar otro app o preparar un entorno nuevo:

```bash
pnpm install
npx instant-cli@latest login
npx instant-cli@latest init --app <APP_ID>
pnpm instant:push:schema
pnpm instant:push:perms
```

Luego completar `INSTANT_APP_ID` e `INSTANT_APP_ADMIN_TOKEN` en `.env`. El `appId` sí se entrega al navegador mediante `GET /api/config`; el admin token nunca sale del backend.

### CDN visual — ✅ Integrado

- Tailwind CSS vía CDN.
- Lucide Icons vía CDN.
- QRCode.js vía CDN para representar el contenido QR entregado por Talo.

## API local

### `GET /api/leaderboard`

Query params:

- `page`: página, inicia en `1`.
- `amountUsd`: monto para calcular la posición proyectada.

Devuelve `pageSize: 25`, total, páginas, mínimo general, mínimo para #1, tasa USD/ARS, `visits24h` y las entradas confirmadas, incluyendo `confirmedAt` para mostrar hace cuánto se confirmó cada puja.

### `POST /api/bids`

Body mínimo:

```json
{
  "target": "@usuario",
  "amountUsd": 2
}
```

El servidor normaliza el target, resuelve metadata, consulta Yadio, crea el pago Talo y devuelve los datos necesarios para el modal.

### `GET /api/bids/:id/status`

Consulta estado de pago, tiempo restante, posición proyectada, si la puja fue sobrepujada y el monto USD necesario para el nuevo #1.

### `POST /api/webhooks/talo`

Recibe eventos de Talo. Si existe `TALO_WEBHOOK_SECRET`, valida HMAC antes de consultar el pago real en Talo.

## Seguridad implementada

- Credenciales de Talo sólo en backend.
- Validación de monto entero, mínimo y rango máximo.
- Comparación de monto Talo vs. monto ARS calculado por servidor.
- Confirmación basada en consulta autenticada a Talo, no sólo en el payload del webhook.
- Validación opcional de firma HMAC del webhook.
- Rate limit básico para creación de pujas y consulta de estados.
- Headers de seguridad HTTP y respuestas API sin cache.
- Sanitización de texto y validación de URLs.
- Resolver de metadata con timeout, límite de bytes, redirects limitados y bloqueo de IPs privadas para reducir SSRF.
- Tracking de visitantes sin persistir IP cruda; usa hash con salt y ventana móvil de 24 horas.

## Variables de entorno

Copiar `.env.example` a `.env`:

```env
TALO_ENVIRONMENT=sandbox
TALO_USER_ID=
TALO_CLIENT_ID=
TALO_CLIENT_SECRET=
TALO_WEBHOOK_SECRET=
PUBLIC_URL=

MIN_BID_USD=1
YADIO_RATE_CACHE_SECONDS=60
YADIO_CONVERT_URL=https://api.yadio.io/convert/1/USD/ARS

METADATA_TIMEOUT_SECONDS=5
METADATA_MAX_BYTES=500000
X_BEARER_TOKEN=
X_API_BASE_URL=https://api.x.com
VISITOR_HASH_SALT=
TRUST_PROXY=0

PAYMENT_TTL_MINUTES=15
PORT=3000

INSTANT_APP_ID=
INSTANT_APP_ADMIN_TOKEN=
```

## Desarrollo local

```bash
pnpm install
cp .env.example .env
pnpm dev
```

Con `INSTANT_APP_ID` e `INSTANT_APP_ADMIN_TOKEN` completos, el servidor persiste pujas, perfiles/websites y visitas en InstantDB. Sin esas variables, la API de ranking responde `503` para evitar volver silenciosamente a datos temporales.

## Roadmap

### P0 — Antes de exponer pagos reales

- [ ] Configurar Talo sandbox y validar creación de pagos.
- [ ] Exponer `PUBLIC_URL` HTTPS y probar webhook real.
- [ ] Definir política para pagos vencidos, duplicados, underpaid y overpaid.
- [x] Elegir InstantDB y reemplazar el store en memoria.
- [x] Persistir `bids`, `targets` y visitas únicas de 24 horas.
- [x] Crear/configurar el app InstantDB, cargar credenciales y ejecutar `push schema` / `push perms`.
- [ ] Incorporar idempotencia persistente para webhooks y creación de pagos.
- [ ] Registrar auditoría de cambios de posición y cotización usada.

### P1 — Metadata y operación

- [ ] Configurar `X_BEARER_TOKEN` y probar perfiles públicos, protegidos, suspendidos y inexistentes.
- [ ] Agregar cache persistente de metadata con fecha de actualización.
- [ ] Definir qué hacer si un sitio no publica Open Graph o cambia su metadata después del pago.
- [ ] Incorporar dashboard administrativo para revisar pagos y pujas.
- [x] Persistir y consultar métricas reales de visitantes de las últimas 24 horas.

### P2 — Producto

- [ ] Autenticación de usuarios y recuperación de una puja propia.
- [ ] Sistema de reportes/moderación para URLs maliciosas o contenido inapropiado.
- [ ] Historial público de ganadores y movimientos del #1.
- [ ] Tests automatizados de ranking, normalización, metadata, Yadio, Talo y webhooks.
- [ ] Observabilidad: logs estructurados, alertas, métricas de error y tracing.

## Estructura

```text
.
├── public/
│   ├── index.html       # UI, ranking, paginación y modales
│   └── instant-client.js # Cliente público vanilla + suscripción del ranking
├── instant.schema.ts    # Schema de targets, bids, leaderboard y visits
├── instant.perms.ts     # Lectura pública segura; escrituras sólo backend
├── instant-db.js        # Adaptadores del Admin SDK
├── server.js            # API, lógica de ranking, metadata, Yadio y Talo
├── .env.example         # Configuración documentada
├── package.json
└── README.md
```
