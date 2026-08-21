# puj.ar

Ranking argentino de sitios y perfiles de X/Twitter. Una persona ingresa una URL o un `@handle`, elige cuánto quiere ofertar en pesos argentinos y, al confirmar, recibe los datos de transferencia de Talo Pay.

## Estado actual

| Área | Estado | Detalle |
| --- | --- | --- |
| UI inspirada en outbid.lol | ✅ Integrado | Landing, selector de oferta, ranking, modal QR y footer. |
| Ranking | ✅ Integrado | Ordena por monto confirmado en ARS; las pujas pendientes no ocupan lugar. |
| Oferta mínima | ✅ Integrado | Entrada general desde $1.000. Para ser #1: último #1 confirmado + $1.000. |
| Paginación | ✅ Integrado | 25 registros por página; la página se conserva con `?page=N`. |
| Persistencia | ✅ InstantDB integrado | Backend con `@instantdb/admin`; schema y permisos publicados en el app configurado. Las credenciales viven sólo en `.env`. |
| Normalización de URL/handle | ✅ Integrado | Acepta `@handle`, URLs con protocolo, `www.` y dominios sin protocolo. |
| Metadata de sitios | ✅ Integrado | Lee Open Graph, Twitter Cards, `<title>`, descripción y canonical server-side. |
| Metadata oficial de X | 🟡 Preparado | Usa X API si se configura `X_BEARER_TOKEN`; sin token conserva nombre/descripción y usa un avatar por handle, nunca la portada de `og:image`. |
| Monto de puja | ✅ Integrado | La oferta se expresa directamente en ARS y aumenta o disminuye de a $1.000. |
| Creación de pagos | ✅ Talo sandbox/production | `TALO_ENVIRONMENT=sandbox` o `production` selecciona el endpoint de Talo. |
| Verificación real de pagos | ✅ Integrada | Webhook + consulta autenticada a Talo; requiere credenciales y URL HTTPS pública. |
| Base de datos | ✅ Integración lista | `bids` es la fuente única del ranking; los visitantes ya no se guardan en InstantDB. |
| Autenticación de usuarios | ⏳ Pendiente | No es necesaria para el MVP de puja rápida, pero será necesaria para administración y disputas. |
| Analytics | ✅ Vemetric integrado | Vemetric registra pageviews, outbound clicks y eventos; la landing muestra únicamente visitantes de las últimas 24 horas. |

## Flujos funcionales

### 1. Persona nueva: no hay reclamos

1. El sitio muestra el formulario principal y el monto inicial `$1.000`.
2. El ranking permanece oculto mientras no existan pagos confirmados.
3. La primera oferta válida puede entrar con `$1.000`.

### 2. Primera persona reclama el #1 por $1.000

1. Ingresa una URL o un `@handle`.
2. El backend normaliza el destino.
3. Se crea una orden de Talo por `$1.000` exactos.
4. Se abre el modal con QR, alias, monto y vencimiento.
5. El puesto sólo se confirma después de que Talo informa un pago `SUCCESS` por el monto exacto.
6. Recién después del pago exitoso se consulta la metadata y se persiste el bid.
7. Al confirmarse, la persona ocupa el #1 y el próximo mínimo para #1 pasa a ser `$2.000`.

### 3. Segunda persona quiere el #1 por $2.000

1. El frontend muestra que el mínimo actual para #1 es `$2.000`.
2. Si oferta `$2.000`, queda proyectada para el #1.
3. Mientras espera el pago, el backend vuelve a calcular su posición contra los pagos confirmados.
4. Si otra persona confirma antes una oferta superior, el modal muestra que fue sobrepujada.
5. Al confirmarse la segunda oferta de `$2.000`, el primer puesto queda en `$2.000` y el próximo mínimo para #1 pasa a `$3.000`.

### 4. Tercera persona oferta $4.000

1. El mínimo vigente para #1 es `$3.000`.
2. La persona decide ofertar `$4.000`.
3. Si paga y Talo confirma el monto exacto, pasa al #1.
4. Como el último #1 confirmado vale `$4.000`, el próximo mínimo para #1 pasa a `$5.000`.

### 5. Cuarta persona quiere el #1 por $5.000

1. El frontend muestra `$5.000` como mínimo para superar al líder de `$4.000`.
2. La persona puede ofertar exactamente `$5.000` o más.
3. Una oferta menor a `$5.000` no queda primera, pero sí puede entrar en la posición que corresponda a su monto.

### 6. Handle o website ya existente

1. Mientras escribe, el frontend consulta si el destino ya forma parte del ranking.
2. Si existe, el selector reemplaza el monto mostrado por la diferencia necesaria para quedar #1.
3. No se muestra una ayuda adicional debajo del input.
4. Internamente, el frontend calcula el valor final como monto actual + diferencia.
5. Al pujar, el backend vuelve a validar el monto actual antes de crear el pago.
6. Si el destino vale `$4.000` y el nuevo valor final es `$7.000`, Talo recibe una orden por `$3.000`.
7. Cuando el pago se confirma, se actualiza la entrada existente y no se crea un duplicado.

### Regla de ranking

- Entrar al board cuesta como mínimo `$1.000`.
- Para ser #1 se necesita superar el último monto confirmado del #1 por `$1.000`.
- Una persona puede pagar más de ese mínimo y establecer un nuevo mínimo a partir de su monto real.
- Un mismo handle o website sólo puede tener una entrada confirmada. Para cambiarlo, se paga la diferencia entre el nuevo valor final y su monto actual.
- El ranking se ordena por `amount` descendente y, en empate, gana el `createAt` más antiguo.
- Los pagos pendientes no reservan una posición hasta confirmarse.
- Cada `+` suma `$1.000` y cada `−` resta `$1.000`, respetando el mínimo vigente.
- Al cargar o actualizar la página, el selector se sincroniza con el mínimo vigente para reclamar el #1 y muestra `#1`. Para destinos existentes muestra la diferencia necesaria; después de usar `+` o `−`, se respeta la elección manual del usuario.
- Los enlaces de las cards agregan `utm_source=puj.ar` al abrir el sitio o perfil, preservando sus parámetros y fragments existentes.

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

La ficha se resuelve en el backend después de confirmar el pago y no se puede personalizar desde el frontend.

### Sitios web

Se intentan obtener para enriquecer la ficha, aunque el título HTML no se usa como nombre del ranking:

1. `og:description`, `twitter:description` o `<meta name="description">`.
2. `og:image` o `twitter:image`.
3. URL canonical para detectar el destino principal.
4. `og:title`, `twitter:title` o `<title>` sólo como metadata transitoria.

El título visible y persistido es siempre el dominio normalizado, por ejemplo `ejemplo.com`.

### X/Twitter

- Con `X_BEARER_TOKEN`, se consulta X API para obtener nombre, username, descripción, foto y URL del perfil. La API entrega la foto mediante `profile_image_url`.
- Si no hay `X_BEARER_TOKEN`, se consulta temporalmente el endpoint público de FxTwitter para obtener nombre, descripción y avatar del perfil.
- Si ambos proveedores no están disponibles, se intenta leer la metadata pública de `x.com`, pero nunca se usa su `og:image` como avatar porque puede ser la portada.
- Si no se obtiene una descripción, se utiliza un fallback generado por el backend (`Perfil de @handle`).
- Si el proveedor bloquea la consulta o no publica metadata, se utiliza un fallback generado por el backend (`@handle` y descripción básica). No se permite editarlo desde el cliente.
- La integración oficial requiere credenciales y un plan habilitado en X API; X documenta actualmente acceso con pricing pay-per-use en su [Developer Platform](https://docs.x.com/).

## Modelo de datos de InstantDB

El esquema está en [`instant.schema.ts`](./instant.schema.ts) y se publica con `npx instant-cli@latest push schema`. `bids` es la única fuente de verdad del leaderboard.

### `bids`

Se crea una fila únicamente después de que el pago se confirma. Contiene sólo:

- `id`: id implícito de InstantDB y de la puja.
- `amount`: oferta confirmada en ARS.
- `clicks`: cantidad de clicks registrados sobre la ficha pública.
- `createAt`: timestamp de confirmación y creación del registro.
- `description`: metadata obtenida server-side.
- `name`: `@handle` para X o `dominio.com` para websites.
- `type`: `x` o `website`.
- `imageUrl`: foto de perfil de X o favicon del website.
- `sourceUrl`: URL final normalizada/canonical.

No se guardan estados de pago, alias, CVU, QR, posiciones calculadas ni títulos HTML. Mientras el pago está pendiente, la puja vive sólo en memoria para poder completar el flujo; si el proceso se reinicia, esa operación pendiente no se recupera.

### Visitantes y analytics

Los visitantes no se guardan en InstantDB. Vemetric administra pageviews, outbound clicks y eventos desde su dashboard. La UI muestra únicamente la cantidad de visitantes de las últimas 24 horas cuando existe una API key privada configurada. Los clicks de cada bid sí se guardan en InstantDB porque forman parte de la tabla pública del ranking.

### Registro de ranking

El registro persistido queda reducido a:

```json
{
  "id": "uuid",
  "amount": 4000,
  "clicks": 12,
  "createAt": 1787221129381,
  "description": "Descripción obtenida del sitio",
  "name": "ejemplo.com",
  "type": "website",
  "imageUrl": "https://www.google.com/s2/favicons?domain=ejemplo.com&sz=128",
  "sourceUrl": "https://ejemplo.com/"
}
```

El #1 siempre es `bids[0]` después de ordenar por `amount DESC, createAt ASC`. El campo `amount` representa pesos argentinos.

## Integraciones

### Vemetric — ✅ Integrado

Vemetric se utiliza para pageviews, outbound clicks, eventos de producto y un resumen público de visitantes. No se utiliza como base de datos de negocio.

#### Tracking del navegador

`public/analytics-client.js` obtiene el `VEMETRIC_PROJECT_TOKEN` desde `GET /api/config` y carga el script oficial de Vemetric. Vemetric registra automáticamente pageviews y outbound clicks, y recibe los eventos de producto definidos más abajo.

#### Configuración

Requiere `VEMETRIC_PROJECT_TOKEN` para el tracker público. Para mostrar estadísticas dentro de puj.ar también requiere `VEMETRIC_API_KEY`, que sólo se utiliza en el backend y nunca se entrega al navegador. El endpoint local `/api/analytics/summary` consulta la API de Vemetric y cachea la respuesta durante 60 segundos.

Vemetric documenta que la API permite consultar métricas agregadas como `users`, `pageviews` y `events`, con rangos como `24hrs` y `30days`. El backend consulta únicamente `users` para `24hrs` y la UI pública muestra ese valor; la sección se oculta automáticamente si no hay API key o la consulta falla.

#### Eventos implementados

Los nombres están en `snake_case`, tienen menos de 50 caracteres y no incluyen target, alias, CVU, payment ID ni otros datos sensibles.

| Evento | Cuándo se dispara | Datos |
| --- | --- | --- |
| `bid_started` | Se envía el formulario con una URL o handle | `identity_type`, `amount_ars` |
| `bid_creation_failed` | El backend rechaza la puja o falla la conexión | `reason` |
| `payment_modal_opened` | Se crea la orden y se abre el modal | `amount_ars`, `projected_position` |
| `bid_amount_adjusted` | Se usa `+` o `−` | `direction`, `amount_ars` |
| `payment_alias_copied` | Se copia el alias | — |
| `bid_outbid` | Otra puja cambia la posición proyectada | `amount_ars` |
| `payment_expired` | Se vence el tiempo de pago | `amount_ars` |
| `bid_confirmed` | El frontend detecta la confirmación de Talo | `amount_ars`, `position` |
| `leaderboard_entry_clicked` | Se abre una ficha del ranking | `position`, `identity_type` |
| `leaderboard_page_changed` | Se cambia de página | `direction`, `page` |

#### Eventos candidatos para una segunda etapa

Todavía no se implementan porque necesitan decisiones de producto o de backend:

- `metadata_resolved`: permitiría medir si se pudo obtener correctamente la foto y descripción.
- `metadata_fallback_used`: permitiría detectar sitios que bloquean el resolver o perfiles de X sin datos públicos.
- `payment_status_checked`: útil para medir latencia, pero puede generar demasiado volumen.
- `payment_underpaid` y `payment_overpaid`: útiles para soporte y prevención de errores.
- `talo_webhook_received`: mejor para observabilidad del backend que para funnels de usuario.
- `ranking_refreshed`: no conviene como evento de producto porque el frontend actualiza cada 15 segundos.

#### Funnels recomendados

Los funnels se pueden crear en el panel de Vemetric usando los eventos anteriores. No hace falta crear otra tabla ni guardar estados en InstantDB.

**Funnel principal: de visita a puja confirmada**

```text
Pageview /
→ bid_started
→ payment_modal_opened
→ bid_confirmed
```

Mide la conversión completa de visitante a participante confirmado.

**Funnel de pago**

```text
bid_started
→ payment_modal_opened
→ payment_alias_copied
→ bid_confirmed
```

Mide si el problema está en la generación de la orden, en la transferencia o en la confirmación.

**Funnel de competencia**

```text
payment_modal_opened
→ bid_outbid
→ bid_amount_adjusted
→ payment_modal_opened
→ bid_confirmed
```

Mide cuántas personas continúan después de ser sobrepujadas.

**Funnel de calidad de metadata**

Se podrá activar cuando implementemos `metadata_resolved` y `metadata_fallback_used`:

```text
bid_started
→ metadata_resolved
→ payment_modal_opened
→ bid_confirmed
```

En Vemetric también se pueden segmentar estos funnels por `identity_type` (`x` o `website`) y por `amount_ars`.

### Talo Pay — ✅ Integrado con selector de ambiente

El backend usa [`talo-pay`](https://www.npmjs.com/package/talo-pay) para:

- Crear pagos de transferencia en ARS.
- Entregar alias, CVU, QR/payment URL y vencimiento.
- Validar pagos desde el webhook y desde una consulta autenticada a Talo.
- Confirmar sólo pagos `SUCCESS` cuyo monto coincida exactamente con `paymentAmountArs`.
- Consultar el estado autenticado mientras el modal está abierto, además de procesar el webhook.

El SDK selecciona el endpoint según `TALO_ENVIRONMENT`:

- `sandbox` → `https://sandbox-api.talo.com.ar`
- `production` → `https://api.talo.com.ar`

Las credenciales de `TALO_CLIENT_ID`, `TALO_CLIENT_SECRET` y `TALO_USER_ID` deben corresponder al ambiente elegido. `PUBLIC_URL` debe ser una URL HTTP(S) accesible por Talo para validar el webhook; en desarrollo se puede usar un túnel HTTPS.

Para pasar de sandbox a producción:

```env
TALO_ENVIRONMENT=production
TALO_CLIENT_ID=...
TALO_CLIENT_SECRET=...
TALO_USER_ID=...
```

No se exponen credenciales ni el ambiente al frontend.

### X API — 🟡 Preparado

La consulta prevista es el endpoint de usuarios por username con los campos de perfil. X requiere credenciales, autenticación y un plan habilitado para usar sus endpoints; por eso la integración es opcional hasta configurar `X_BEARER_TOKEN`.

### InstantDB — ✅ Integrado

El backend usa [`@instantdb/admin`](https://www.instantdb.com/docs/backend) desde `instant-db.js`. El frontend carga [`@instantdb/core`](https://www.instantdb.com/docs/start-vanilla) como ESM y se suscribe directamente a `bids` para refrescar el ranking después de una confirmación.

Los permisos de [`instant.perms.ts`](./instant.perms.ts) dejan `bids` públicos en lectura porque sólo contienen datos del ranking. Las escrituras de `bids` se realizan únicamente desde el backend con `INSTANT_APP_ADMIN_TOKEN`.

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
- `amountArs`: monto en ARS para calcular la posición proyectada.

Devuelve `pageSize: 25`, total, páginas, mínimo general, mínimo para #1 y las entradas confirmadas, incluyendo `confirmedAt` para mostrar hace cuánto se confirmó cada puja y `clicks` para mostrar la cantidad de clicks de cada bid.

El endpoint local `/api/analytics/summary` consulta Vemetric server-side y no persiste métricas en InstantDB. Si no existe `VEMETRIC_API_KEY`, la sección pública de estadísticas permanece oculta.

### `GET /api/bids/lookup`

Consulta si una URL o handle ya está en el ranking sin resolver metadata ni crear un pago. Recibe `target` y `amountArs` y devuelve el monto actual, la diferencia estimada, el mínimo para actualizarlo y si la oferta puede quedar #1. El frontend lo consulta con debounce mientras la persona escribe. Si el destino ya existe, la UI muestra esa diferencia directamente en el selector; antes de crear la orden convierte internamente la diferencia al valor final del ranking.

### `POST /api/bids`

Body mínimo:

```json
{
  "target": "@usuario",
  "amountArs": 2000
}
```

El servidor normaliza el target, comprueba si ya existe, calcula la diferencia y crea el pago Talo por el importe exacto a transferir. `amountArs` en la respuesta es el importe del pago; `finalAmountArs` es el valor final del ranking y `previousAmountArs` es el monto que ya tenía el destino.

Si ya existe una orden pendiente para el mismo handle o website y Talo ya devolvió sus datos, el endpoint reutiliza esa orden y responde con `reused: true` en lugar de crear otro pago.

### `GET /api/bids/:id/status`

Consulta estado de pago, tiempo restante, posición proyectada, si la puja fue sobrepujada y el monto ARS necesario para el nuevo #1.

### `POST /api/bids/:id/click`

Incrementa en uno el contador público de clicks de una puja confirmada. El navegador lo envía con `sendBeacon` cuando una persona abre el sitio o perfil desde el ranking.

### `POST /api/bids/:id/cancel`

Cancela una puja pendiente cuando la persona cierra el modal. El pago no se confirma si Talo envía posteriormente un webhook para esa orden. Si la cancelación no llega al backend, un nuevo intento reutiliza la orden pendiente existente para evitar duplicar pagos.

### `POST /api/webhooks/talo`

Recibe eventos de Talo. Si existe `TALO_WEBHOOK_SECRET`, valida HMAC antes de consultar el pago real en Talo.

## Seguridad implementada

- Credenciales de Talo sólo en backend.
- Validación de monto entero, mínimo y rango máximo.
- Comparación del monto confirmado por Talo contra el monto ARS de la puja.
- Confirmación basada en consulta autenticada a Talo, no sólo en el payload del webhook.
- Validación opcional de firma HMAC del webhook.
- Rate limit básico: hasta 10 intentos de creación de puja por minuto por IP y hasta 60 consultas de estado por minuto. Cuando se alcanza el límite, la API devuelve `429`, `Retry-After` y los segundos restantes.
- Metadata de websites y perfiles cacheada durante 5 minutos para evitar repetir DNS, HTML y consultas a X para el mismo target.
- Headers de seguridad HTTP y respuestas API sin cache.
- Sanitización de texto y validación de URLs.
- Resolver de metadata con timeout, límite de bytes, redirects limitados y bloqueo de IPs privadas para reducir SSRF.
- El frontend no envía a Vemetric target, alias, CVU, payment ID ni URLs introducidas por el usuario.
- El endpoint de clicks aplica un límite de 60 registros por minuto y por IP/puja.

## Variables de entorno

Copiar `.env.example` a `.env`:

```env
TALO_ENVIRONMENT=sandbox
TALO_USER_ID=
TALO_CLIENT_ID=
TALO_CLIENT_SECRET=
TALO_WEBHOOK_SECRET=
PUBLIC_URL=

MIN_BID_ARS=1000

METADATA_TIMEOUT_SECONDS=5
METADATA_MAX_BYTES=500000
X_BEARER_TOKEN=
X_API_BASE_URL=https://api.x.com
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

Con `INSTANT_APP_ID` e `INSTANT_APP_ADMIN_TOKEN` completos, el servidor persiste pujas confirmadas y clicks en InstantDB. Sin esas variables, la API de ranking responde `503` para evitar volver silenciosamente a datos temporales. Vemetric es independiente de InstantDB y se activa agregando `VEMETRIC_PROJECT_TOKEN`; las estadísticas públicas requieren además `VEMETRIC_API_KEY`.

## Prueba de persistencia con Talo Sandbox

Esta prueba usa únicamente fondos ficticios de Talo Sandbox. Confirmar antes que `.env` tenga:

```env
TALO_ENVIRONMENT=sandbox
TALO_USER_ID=<user_id_de_sandbox>
TALO_CLIENT_ID=<client_id_de_sandbox>
TALO_CLIENT_SECRET=<client_secret_de_sandbox>
PUBLIC_URL=https://puj.ar/
```

Con el servidor levantado, crear una orden:

```bash
curl -X POST http://localhost:3000/api/bids \
  -H 'Content-Type: application/json' \
  -d '{"target":"https://example.com","amountArs":1000}'
```

La respuesta debe ser `201 Created` y contener `bidId`, `cvu`, `alias`, `paymentUrl`, `amountArs` y `expiresAt`. Guardar el `bidId`, el `cvu` y el `amountArs` de esa respuesta.

En Sandbox también aparece temporalmente el botón `Simular pago Sandbox` debajo del monto del modal. Ese botón llama a `POST /api/bids/:id/mock-payment`, que usa `talo.sandbox.simulateCvuTransfer` con el CVU y el monto exacto. No está disponible cuando `TALO_ENVIRONMENT=production`.

Consultar el estado inicial:

```bash
curl http://localhost:3000/api/bids/<bidId>/status
```

El resultado esperado antes de transferir es `paymentStatus: "PENDING"`.

### Simular la transferencia

Para validar el modal con una transferencia aceptada, el monto enviado debe ser exactamente el `amountArs` de la orden. En Sandbox no se usa dinero real: el SDK simula una transferencia entrante al CVU de la orden.

Si iniciás la orden desde la UI, podés obtener `bidId`, `cvu` y `amountArs` desde la respuesta `POST /api/bids` en DevTools → Network. No alcanza con abrir el modal o copiar el alias: también hay que simular la transferencia.

Talo expone en Sandbox un faucet que simula una transferencia entrante al CVU del pago. La forma recomendada en este proyecto es usar el SDK, que obtiene el token automáticamente:

```bash
TEST_CVU='<cvu_de_la_respuesta>' TEST_AMOUNT_ARS='<amountArs_de_la_respuesta>' node <<'NODE'
require('dotenv').config();
const { TaloClient } = require('talo-pay');

(async () => {
  if (process.env.TALO_ENVIRONMENT !== 'sandbox') {
    throw new Error('Esta prueba sólo puede ejecutarse con TALO_ENVIRONMENT=sandbox.');
  }

  const talo = new TaloClient({
    clientId: process.env.TALO_CLIENT_ID,
    clientSecret: process.env.TALO_CLIENT_SECRET,
    userId: process.env.TALO_USER_ID,
    environment: 'sandbox',
  });

  const result = await talo.sandbox.simulateCvuTransfer(process.env.TEST_CVU, {
    amount: Number(process.env.TEST_AMOUNT_ARS),
  });
  console.log(result);
})().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
NODE
```

El monto simulado debe ser exactamente igual a `amountArs`. Si se envía menos o más, Talo puede dejar el pago en `UNDERPAID` u `OVERPAID` y la puja no se confirma automáticamente.

### Verificar la confirmación

Esperar unos segundos y consultar nuevamente:

```bash
curl http://localhost:3000/api/bids/<bidId>/status
```

El resultado esperado es:

```json
{
  "status": "confirmed",
  "paymentStatus": "SUCCESS"
}
```

El primer polling puede continuar en `PENDING` mientras Talo procesa el faucet. Repetir la consulta después de unos segundos. El backend verifica el estado directamente contra Talo y, cuando recibe `SUCCESS` por el monto exacto, persiste la puja en InstantDB. Si el webhook público está operativo, también puede completar la confirmación por esa vía.

Para verificar la persistencia, consultar:

```bash
curl 'http://localhost:3000/api/leaderboard?page=1'
```

La entrada confirmada aparecerá ordenada por `amountArs` en la respuesta de la API y por `amount` en InstantDB. Talo documenta el faucet como `POST /cvu/{cvu}/faucet` y la consulta del pago como `GET /payments/{paymentId}` en su [Payments API](https://docs.talo.com.ar/transfers/payments-api). También dispone de un [simulador web de transacciones Sandbox](https://docs.talo.com.ar/sandbox/simulator).

## Roadmap

### P0 — Antes de exponer pagos reales

- [x] Configurar la selección sandbox/production de Talo desde una variable de entorno.
- [x] Validar creación de pagos y transferencias en Talo sandbox.
- [ ] Exponer `PUBLIC_URL` HTTPS y probar webhook real.
- [ ] Definir política para pagos vencidos, duplicados, underpaid y overpaid.
- [x] Elegir InstantDB y reemplazar el store en memoria.
- [x] Persistir únicamente `bids` confirmadas.
- [x] Crear/configurar el app InstantDB, cargar credenciales y ejecutar `push schema` / `push perms`.
- [ ] Incorporar idempotencia persistente para webhooks y creación de pagos.
- [ ] Registrar auditoría de cambios de posición y montos confirmados.

### P1 — Metadata y operación

- [ ] Configurar `X_BEARER_TOKEN` y probar perfiles públicos, protegidos, suspendidos y inexistentes.
- [ ] Agregar cache persistente de metadata con fecha de actualización.
- [ ] Definir qué hacer si un sitio no publica Open Graph o cambia su metadata después del pago.
- [ ] Incorporar dashboard administrativo para revisar pagos y pujas.
- [x] Integrar Vemetric para pageviews, outbound clicks y eventos de producto.
- [x] Instrumentar eventos principales de puja, pago y ranking.
- [ ] Crear los funnels recomendados en el panel de Vemetric y validar tasas reales.
- [x] Persistir clicks públicos por bid y mostrarlos en el ranking.

### P2 — Producto

- [ ] Autenticación de usuarios y recuperación de una puja propia.
- [ ] Sistema de reportes/moderación para URLs maliciosas o contenido inapropiado.
- [ ] Historial público de ganadores y movimientos del #1.
- [ ] Tests automatizados de ranking, normalización, metadata, Talo y webhooks.
- [ ] Observabilidad: logs estructurados, alertas, métricas de error y tracing.

## Estructura

```text
.
├── public/
│   ├── index.html        # UI, ranking, paginación, modales y eventos
│   ├── analytics-client.js # Inicializa Vemetric y eventos
│   └── assets/            # Imágenes ASCII del hero y footer
├── instant.schema.ts     # Schema reducido de bids
├── instant.perms.ts     # Lectura pública de bids; escrituras sólo backend
├── instant-db.js        # Adaptadores del Admin SDK
├── server.js             # API, lógica de ranking, metadata y Talo
├── .env.example         # Configuración documentada
├── package.json
└── README.md
```
