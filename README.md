# Primereá.ar

Ranking argentino de sitios y perfiles de X/Twitter. Una persona ingresa una URL o un `@handle`, elige cuánto quiere ofertar en USD y, al confirmar, recibe los datos de transferencia de Talo Pay en ARS.

## Estado actual

| Área | Estado | Detalle |
| --- | --- | --- |
| UI inspirada en outbid.lol | ✅ Integrado | Landing, selector de oferta, ranking, modal QR y footer. |
| Ranking | ✅ Integrado | Ordena por monto confirmado en USD; las pujas pendientes no ocupan lugar. |
| Oferta mínima | ✅ Integrado | Entrada general desde US$1. Para ser #1: último #1 confirmado + US$1. |
| Paginación | ✅ Integrado | 25 registros por página. |
| Persistencia | 🧪 Mock temporal | `Map` en memoria; se pierde al reiniciar el proceso. |
| Normalización de URL/handle | ✅ Integrado | Acepta `@handle`, URLs con protocolo, `www.` y dominios sin protocolo. |
| Metadata de sitios | ✅ Integrado | Lee Open Graph, Twitter Cards, `<title>`, descripción y canonical server-side. |
| Metadata oficial de X | 🟡 Preparado | Usa X API si se configura `X_BEARER_TOKEN`; sin token intenta metadata pública de X. |
| Conversión USD/ARS | ✅ Integrado | Yadio en producción; tasa configurable en mock. |
| Creación de pagos | ✅ Integrado | Talo Pay con transferencia en ARS. |
| Verificación real de pagos | 🟡 Preparado | Webhook + consulta autenticada a Talo; requiere credenciales y URL HTTPS pública. |
| Verificación mock | 🧪 Integrado | Confirmación automática después de 5 segundos. |
| Base de datos | ⏳ Pendiente | Adaptador para Supabase o InstantDB todavía no elegido. |
| Autenticación de usuarios | ⏳ Pendiente | No es necesaria para el MVP de puja rápida, pero será necesaria para administración y disputas. |
| Visitas últimas 24 hs | 🧪 Mock temporal | El backend cuenta visitantes únicos aproximados en memoria y expone `visits24h`; falta persistir eventos/agregados en DB. |
| Generador de datos mock | 🧪 Temporal | Botón local que reemplaza el store en memoria con 30 entradas investigadas: 15 perfiles de X y 15 webs con imágenes reales; eliminar antes de producción. |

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

Se intentan obtener, en este orden:

1. `og:title` o `twitter:title`.
2. `og:description`, `twitter:description` o `<meta name="description">`.
3. `og:image` o `twitter:image`.
4. `<title>` como respaldo para el nombre.
5. URL canonical para detectar el destino principal.

### X/Twitter

- Con `X_BEARER_TOKEN`, se consulta X API para obtener nombre, username, descripción, foto y URL del perfil.
- Sin token, se intenta leer la metadata pública de `x.com`.
- Si el proveedor bloquea la consulta o no publica metadata, se utiliza un fallback generado por el backend (`@handle` y descripción básica). No se permite editarlo desde el cliente.
- La integración oficial requiere credenciales y un plan habilitado en X API; X documenta actualmente acceso con pricing pay-per-use en su [Developer Platform](https://docs.x.com/).

## Información a persistir en la base de datos

Cuando se elija Supabase o InstantDB, la persistencia debería separar la entidad de la puja de la métrica de visitas:

### `bids`

Una fila por intento de reclamo/pago, con al menos:

- `id`, `status`, `payment_status`, `payment_id` y `external_id`.
- `target_type`: `web` o `x`.
- `target_url`: URL normalizada que se muestra y abre desde el leaderboard.
- `x_handle`: handle normalizado cuando el destino es X/Twitter.
- `title`, `description`, `image_url`: metadata obtenida server-side.
- `amount_usd`: oferta usada para ordenar el ranking.
- `amount_ars`: monto exacto calculado y enviado a Talo.
- `usd_ars_rate`: cotización usada para esa orden.
- `position_at_payment`, `created_at`, `confirmed_at` y `expires_at`.

### `visitor_events` o agregado equivalente

Para el contador “visitas en las últimas 24 hs”:

- `visitor_hash`: hash irreversible de la visita; no guardar IP cruda.
- `visited_at`: timestamp de la visita.
- `path`: por ahora `/`.
- `day_bucket`: fecha UTC para rotar el salt.

La consulta debe contar visitantes únicos cuya visita esté dentro de las últimas 24 horas. El MVP ya expone esta métrica como `visits24h`, pero sólo en memoria; al migrar a DB se debe agregar retención/limpieza de eventos y un índice por `visited_at`.

### Registro compatible con el ejemplo de la competencia

La entidad de ranking usa nombres equivalentes al ejemplo recibido, pero conserva montos separados por moneda y los identificadores de Talo:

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
  "amountArs": 6335,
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

`amountUsd` es el valor de ranking en dólares enteros; `amountArs` es el monto exacto enviado a Talo. `amountUsdCents` queda disponible para una columna monetaria de DB compatible con servicios que prefieren importes en centavos.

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

En modo mock no se llama a Yadio: se usa `YADIO_MOCK_RATE_ARS`.

### X API — 🟡 Preparado

La consulta prevista es el endpoint de usuarios por username con los campos de perfil. X requiere credenciales, autenticación y un plan habilitado para usar sus endpoints; por eso la integración es opcional hasta configurar `X_BEARER_TOKEN`.

### Supabase / InstantDB — ⏳ Pendiente

El proyecto tiene un contrato de store aislado en `server.js`. Actualmente usa un `Map` en memoria para no bloquear el MVP mientras se decide la base de datos.

Al integrar persistencia se deben conservar, como mínimo:

- Puja y estado de pago.
- `amountUsd`, `amountArs` y `usdArsRate`.
- Posición al momento de confirmación.
- URL/handle, título, descripción e imagen obtenidos.
- `paymentId`, `externalId`, timestamps y vencimiento.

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

### `POST /api/mock/seed` — sólo mock

Disponible únicamente con `TALO_MOCK=1`. Vacía las pujas temporales, genera 30 entradas confirmadas —15 perfiles públicos de X/Twitter y 15 webs— y simula 4.044 visitantes en las últimas 24 horas. Los perfiles de X guardan su avatar en `pbs.twimg.com`; las webs guardan el favicon de Google para su dominio. La metadata se mantiene en el mismo shape que usará la futura base de datos y permite probar la UI, el footer y las 25 entradas por página. Es una herramienta temporal y debe eliminarse antes de conectar producción.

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
TALO_MOCK=1
TALO_ENVIRONMENT=sandbox
TALO_USER_ID=
TALO_CLIENT_ID=
TALO_CLIENT_SECRET=
TALO_WEBHOOK_SECRET=
PUBLIC_URL=

MIN_BID_USD=1
YADIO_MOCK_RATE_ARS=1000
YADIO_RATE_CACHE_SECONDS=60
YADIO_CONVERT_URL=https://api.yadio.io/convert/1/USD/ARS

METADATA_TIMEOUT_SECONDS=5
METADATA_MAX_BYTES=500000
X_BEARER_TOKEN=
X_API_BASE_URL=https://api.x.com
VISITOR_HASH_SALT=
TRUST_PROXY=0

MOCK_CONFIRM_AFTER_SECONDS=5
PAYMENT_TTL_MINUTES=15
PORT=3000
```

## Desarrollo local

```bash
npm install
cp .env.example .env
npm run dev
```

Para probar sin mover dinero:

```env
TALO_MOCK=1
YADIO_MOCK_RATE_ARS=1000
MOCK_CONFIRM_AFTER_SECONDS=5
```

La persistencia mock se reinicia al apagar el proceso y no se siembra automáticamente al iniciar. El catálogo de 30 destinos está hardcodeado sólo para el botón temporal de pruebas y debe reemplazarse por fixtures o datos de DB antes de producción.

## Roadmap

### P0 — Antes de exponer pagos reales

- [ ] Configurar Talo sandbox y validar creación de pagos.
- [ ] Exponer `PUBLIC_URL` HTTPS y probar webhook real.
- [ ] Definir política para pagos vencidos, duplicados, underpaid y overpaid.
- [ ] Elegir Supabase o InstantDB y reemplazar el store en memoria.
- [ ] Persistir `bids` y `visitor_events`/agregados de visitas de 24 horas.
- [ ] Incorporar idempotencia persistente para webhooks y creación de pagos.
- [ ] Registrar auditoría de cambios de posición y cotización usada.

### P1 — Metadata y operación

- [ ] Configurar `X_BEARER_TOKEN` y probar perfiles públicos, protegidos, suspendidos y inexistentes.
- [ ] Agregar cache persistente de metadata con fecha de actualización.
- [ ] Definir qué hacer si un sitio no publica Open Graph o cambia su metadata después del pago.
- [ ] Incorporar dashboard administrativo para revisar pagos y pujas.
- [ ] Implementar métricas reales de visitantes para reemplazar el contador mock.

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
│   └── index.html       # UI, ranking, paginación y modales
├── server.js            # API, lógica de ranking, metadata, Yadio y Talo
├── .env.example         # Configuración documentada
├── package.json
└── README.md
```
