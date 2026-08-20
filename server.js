require('dotenv').config();

const crypto = require('crypto');
const dns = require('dns').promises;
const express = require('express');
const net = require('net');
const path = require('path');
const {
  appId: INSTANT_APP_ID,
  bidsStore,
  instantConfigError,
  isInstantConfigured,
  leaderboardStore,
  targetsStore,
  visitsStore,
} = require('./instant-db');

const app = express();
const PORT = Number(process.env.PORT || 3000);
const MIN_BID_USD = Math.max(1, Math.floor(Number(process.env.MIN_BID_USD || 1)));
const BID_INCREMENT_USD = 1;
const TTL_MS = Number(process.env.PAYMENT_TTL_MINUTES || 15) * 60 * 1000;
const YADIO_CONVERT_URL = process.env.YADIO_CONVERT_URL || 'https://api.yadio.io/convert/1/USD/ARS';
const YADIO_RATE_CACHE_MS = Math.max(10, Number(process.env.YADIO_RATE_CACHE_SECONDS || 60)) * 1000;
const METADATA_TIMEOUT_MS = Math.max(1, Number(process.env.METADATA_TIMEOUT_SECONDS || 5)) * 1000;
const METADATA_MAX_BYTES = Math.max(50_000, Number(process.env.METADATA_MAX_BYTES || 500_000));
const X_API_BASE_URL = String(process.env.X_API_BASE_URL || 'https://api.x.com').replace(/\/$/, '');
const VISIT_WINDOW_MS = 24 * 60 * 60 * 1000;
const VISITOR_HASH_SALT = process.env.VISITOR_HASH_SALT || crypto.randomBytes(32).toString('hex');
const PAGE_SIZE = 25;
const PUBLIC_URL = String(process.env.PUBLIC_URL || '').replace(/\/$/, '');
const TALO_ENVIRONMENT = process.env.TALO_ENVIRONMENT || 'production';
const TRUST_PROXY = process.env.TRUST_PROXY === '1';

let yadioRateCache = { rate: null, fetchedAt: 0 };

const store = bidsStore;

/* Visitantes anónimos persistidos en InstantDB; la API sólo expone el agregado. */
const metrics = {
  recordVisitor: (visitorKey, visitedAt, requestPath) => visitsStore.upsert(visitorKey, visitedAt, requestPath),
  prune: async () => {
    const cutoff = Date.now() - VISIT_WINDOW_MS;
    const visitors = await visitsStore.list();
    await Promise.all(
      visitors
        .filter((visitor) => Number(visitor.lastSeenAt) < cutoff)
        .map((visitor) => visitsStore.remove(visitor.visitorKey)),
    );
  },
  visitors24h: async () => {
    await metrics.prune();
    const cutoff = Date.now() - VISIT_WINDOW_MS;
    const visitors = await visitsStore.list();
    return visitors.filter((visitor) => Number(visitor.lastSeenAt) >= cutoff).length;
  },
};

function ensureInstantConfigured() {
  if (!isInstantConfigured()) {
    throw instantConfigError();
  }
}

function targetKey(normalizedTarget) {
  if (normalizedTarget.type === 'x') return `x:${normalizedTarget.handle.toLowerCase()}`;
  return `website:${normalizedTarget.url.toLowerCase()}`;
}

async function recordPageVisit(req) {
  if (req.method !== 'GET' || req.path !== '/' || /bot|crawler|spider|headless/i.test(req.get('user-agent') || '')) return;
  ensureInstantConfigured();
  const now = Date.now();
  const day = new Date(now).toISOString().slice(0, 10);
  const source = `${day}:${VISITOR_HASH_SALT}:${req.ip}:${req.get('user-agent') || 'unknown'}`;
  const visitorKey = crypto.createHash('sha256').update(source).digest('hex');
  await metrics.recordVisitor(visitorKey, now, req.path);
}

/* El tracking no bloquea la respuesta HTML; los errores quedan visibles en logs. */
app.use((req, res, next) => {
  recordPageVisit(req).catch((error) => {
    if (error.message !== instantConfigError().message) console.warn(`No se pudo guardar la visita: ${error.message}`);
  });
  next();
});

/* ============================================================
   SEGURIDAD Y VALIDACIÓN
   ============================================================ */

app.disable('x-powered-by');
app.set('trust proxy', TRUST_PROXY);
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  if (req.path.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');
  next();
});

const hits = new Map();
function rateLimit(max, windowMs) {
  return (req, res, next) => {
    const key = `${req.ip}:${req.path}`;
    const now = Date.now();
    const entry = hits.get(key) || { count: 0, reset: now + windowMs };
    if (now > entry.reset) {
      entry.count = 0;
      entry.reset = now + windowMs;
    }
    entry.count += 1;
    hits.set(key, entry);
    if (entry.count > max) return res.status(429).json({ error: 'Pará la mano, demasiados requests.' });
    next();
  };
}

const cleanText = (value, max) =>
  String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, max);

function validHttpUrl(raw) {
  try {
    const url = new URL(String(raw));
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    return url.href;
  } catch {
    return null;
  }
}

function websiteFaviconUrl(rawUrl) {
  try {
    const domain = new URL(rawUrl).hostname.replace(/^www\./, '');
    return `https://www.google.com/s2/favicons?domain=${encodeURIComponent(domain)}&sz=128`;
  } catch {
    return null;
  }
}

function normalizeXProfileImageUrl(rawUrl) {
  const imageUrl = validHttpUrl(rawUrl || '');
  if (!imageUrl) return null;
  return imageUrl.replace(/_(?:normal|bigger|mini|200x200)(\.[a-z\d]+)$/i, '_400x400$1');
}

function handleFromTarget(target) {
  const value = String(target).trim();
  if (!value.startsWith('@')) return null;
  const handle = value.slice(1);
  return /^[A-Za-z0-9_]{1,15}$/.test(handle) ? handle : null;
}

function handleFromXUrl(target) {
  try {
    const url = new URL(target);
    const host = url.hostname.toLowerCase().replace(/^www\./, '');
    if (!['x.com', 'twitter.com'].includes(host)) return null;
    const firstSegment = url.pathname.split('/').filter(Boolean)[0] || '';
    return /^[A-Za-z0-9_]{1,15}$/.test(firstSegment) ? firstSegment : null;
  } catch {
    return null;
  }
}

function targetFallbackMetadata(normalizedTarget) {
  return {
    title: normalizedTarget.label,
    description: normalizedTarget.type === 'x' ? `Perfil de ${normalizedTarget.label}` : `Sitio web: ${normalizedTarget.label}`,
    imageUrl: normalizedTarget.type === 'website' ? websiteFaviconUrl(normalizedTarget.url) : null,
    url: normalizedTarget.url,
  };
}

function decodeHtml(value) {
  return String(value || '')
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([\da-f]+);/gi, (_, code) => String.fromCodePoint(Number.parseInt(code, 16)))
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>');
}

function metadataText(value, max) {
  return cleanText(decodeHtml(String(value || '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' '), max);
}

function htmlAttribute(tag, attribute) {
  const matcher = new RegExp(`${attribute}\\s*=\\s*(["'])(.*?)\\1`, 'i');
  return tag.match(matcher)?.[2] || '';
}

function extractPageMetadata(html, pageUrl, fallback) {
  const metadata = {};
  const tags = html.match(/<meta\b[^>]*>/gi) || [];
  for (const tag of tags) {
    const key = (htmlAttribute(tag, 'property') || htmlAttribute(tag, 'name')).toLowerCase();
    const content = htmlAttribute(tag, 'content');
    if (!key || !content) continue;
    if (['og:title', 'twitter:title'].includes(key) && !metadata.title) metadata.title = metadataText(content, 120);
    if (['og:description', 'twitter:description', 'description'].includes(key) && !metadata.description) metadata.description = metadataText(content, 240);
    if (['og:image', 'twitter:image', 'twitter:image:src'].includes(key) && !metadata.imageUrl) metadata.imageUrl = content;
  }

  const titleTag = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1];
  if (!metadata.title && titleTag) metadata.title = metadataText(titleTag, 120);

  const canonicalTag = (html.match(/<link\b[^>]*>/gi) || []).find((tag) => htmlAttribute(tag, 'rel').toLowerCase().split(/\s+/).includes('canonical'));
  const canonical = canonicalTag ? htmlAttribute(canonicalTag, 'href') : '';
  const imageUrl = metadata.imageUrl ? new URL(metadata.imageUrl, pageUrl).href : null;
  const canonicalUrl = canonical ? new URL(canonical, pageUrl).href : pageUrl;

  return {
    title: metadata.title || fallback.title,
    description: metadata.description || fallback.description,
    imageUrl: imageUrl && validHttpUrl(imageUrl) ? imageUrl : fallback.imageUrl,
    url: validHttpUrl(canonicalUrl) || fallback.url,
  };
}

function isPrivateAddress(address) {
  if (net.isIPv4(address)) {
    const [a, b] = address.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }

  const value = String(address).toLowerCase();
  return value === '::' || value === '::1' || value.startsWith('fc') || value.startsWith('fd') || value.startsWith('fe80:');
}

async function assertPublicUrl(rawUrl) {
  const url = validHttpUrl(rawUrl);
  if (!url) throw new Error('El destino no es una URL pública válida.');
  const hostname = new URL(url).hostname.toLowerCase();
  if (hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local')) {
    throw new Error('No se permiten destinos locales.');
  }

  const addresses = await dns.lookup(hostname, { all: true });
  if (!addresses.length || addresses.some(({ address }) => isPrivateAddress(address))) {
    throw new Error('El destino no apunta a una dirección pública.');
  }
  return url;
}

async function readLimitedBody(response) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > METADATA_MAX_BYTES) throw new Error('La página de destino es demasiado grande.');
    chunks.push(value);
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(body);
}

async function fetchPublicHtml(startUrl) {
  let currentUrl = startUrl;
  for (let redirect = 0; redirect <= 3; redirect += 1) {
    currentUrl = await assertPublicUrl(currentUrl);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), METADATA_TIMEOUT_MS);
    try {
      const response = await fetch(currentUrl, {
        headers: { accept: 'text/html,application/xhtml+xml', 'user-agent': 'PrimereaBot/1.0 (+metadata)' },
        redirect: 'manual',
        signal: controller.signal,
      });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get('location');
        if (!location || redirect === 3) throw new Error('Demasiados redirects en el destino.');
        currentUrl = new URL(location, currentUrl).href;
        continue;
      }
      if (!response.ok) throw new Error(`El destino respondió ${response.status}.`);
      const contentType = response.headers.get('content-type') || '';
      if (contentType && !/text\/html|application\/xhtml\+xml/i.test(contentType)) {
        throw new Error('El destino no publica una página HTML.');
      }
      return { html: await readLimitedBody(response), url: currentUrl };
    } finally {
      clearTimeout(timeout);
    }
  }
  throw new Error('No pudimos seguir el destino.');
}

async function fetchXProfile(handle) {
  const token = process.env.X_BEARER_TOKEN;
  if (!token) return null;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), METADATA_TIMEOUT_MS);
  try {
    const query = new URLSearchParams({ 'user.fields': 'description,profile_image_url,url,name,username' });
    const response = await fetch(`${X_API_BASE_URL}/2/users/by/username/${encodeURIComponent(handle)}?${query}`, {
      headers: { accept: 'application/json', authorization: `Bearer ${token}` },
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`X API respondió ${response.status}.`);
    const user = (await response.json()).data;
    if (!user) throw new Error('X no encontró ese perfil.');
    return {
      title: metadataText(user.name || `@${user.username || handle}`, 120),
      description: metadataText(user.description || `Perfil de @${user.username || handle}`, 240),
      imageUrl: normalizeXProfileImageUrl(user.profile_image_url),
      url: `https://x.com/${user.username || handle}`,
    };
  } finally {
    clearTimeout(timeout);
  }
}

async function resolveTargetMetadata(normalizedTarget) {
  const fallback = targetFallbackMetadata(normalizedTarget);

  try {
    if (normalizedTarget.type === 'x') {
      const xProfile = await fetchXProfile(normalizedTarget.handle);
      if (xProfile) return { ...fallback, ...xProfile };
    }
    const page = await fetchPublicHtml(normalizedTarget.url);
    const metadata = { ...fallback, ...extractPageMetadata(page.html, page.url, fallback) };
    if (normalizedTarget.type === 'website') metadata.imageUrl = websiteFaviconUrl(metadata.url) || fallback.imageUrl;
    if (normalizedTarget.type === 'x') metadata.imageUrl = normalizeXProfileImageUrl(metadata.imageUrl);
    return metadata;
  } catch (error) {
    console.warn(`No se pudo obtener metadata de ${normalizedTarget.url}: ${error.message}`);
    return fallback;
  }
}

function normalizeTarget(rawTarget) {
  let target = cleanText(rawTarget, 512);
  if (!target) throw new Error('Pegá una URL o un @handle de X.');

  const directHandle = handleFromTarget(target);
  if (directHandle) {
    return {
      type: 'x',
      handle: directHandle,
      url: `https://x.com/${directHandle}`,
      label: `@${directHandle}`,
    };
  }

  // Permite pegar x.com/usuario, www.sitio.com o sitio.com sin escribir https://.
  if (!/^[a-z][a-z\d+.-]*:\/\//i.test(target)) target = `https://${target}`;
  const url = validHttpUrl(target);
  if (!url) throw new Error('La URL no es válida. Usá http:// o https://.');

  const xHandle = handleFromXUrl(url);
  if (xHandle) {
    return {
      type: 'x',
      handle: xHandle,
      url: `https://x.com/${xHandle}`,
      label: `@${xHandle}`,
    };
  }

  let label;
  try {
    const parsedUrl = new URL(url);
    if (!parsedUrl.hostname.includes('.') && parsedUrl.hostname !== 'localhost') throw new Error('Dominio incompleto.');
    parsedUrl.hash = '';
    label = parsedUrl.hostname.replace(/^www\./i, '');
    return { type: 'website', handle: null, url: parsedUrl.href, label };
  } catch {
    throw new Error('La URL no es válida. Usá un dominio como dominio.com.');
  }
}

async function getConfirmedBids() {
  return (await store.list())
    .filter((bid) => bid.status === 'confirmed')
    .sort((a, b) => b.amountUsd - a.amountUsd || a.confirmedAt - b.confirmedAt);
}

// La posición se proyecta sólo contra pagos confirmados: una orden pendiente
// no ocupa un puesto hasta que Talo confirma el pago.
async function projectedPosition(amountUsd) {
  return 1 + (await getConfirmedBids()).filter((bid) => bid.amountUsd >= amountUsd).length;
}

async function currentPosition(bid) {
  if (bid.status === 'confirmed') {
    return (await getConfirmedBids()).findIndex((entry) => entry.id === bid.id) + 1;
  }
  return projectedPosition(bid.amountUsd);
}

async function minimumTopBidUsd() {
  const topAmountUsd = (await getConfirmedBids())[0]?.amountUsd || 0;
  return Math.max(MIN_BID_USD, topAmountUsd + BID_INCREMENT_USD);
}

async function getUsdArsRate() {
  if (yadioRateCache.rate && Date.now() - yadioRateCache.fetchedAt < YADIO_RATE_CACHE_MS) {
    return yadioRateCache.rate;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5_000);
  try {
    const response = await fetch(YADIO_CONVERT_URL, {
      headers: { accept: 'application/json' },
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`Yadio respondió ${response.status}.`);
    const payload = await response.json();
    const rate = Number(payload.result ?? payload.rate ?? payload.ARS ?? payload.data?.result ?? payload.data?.rate);
    if (!Number.isFinite(rate) || rate <= 0) throw new Error('Yadio devolvió una cotización inválida.');
    yadioRateCache = { rate, fetchedAt: Date.now() };
    return rate;
  } finally {
    clearTimeout(timeout);
  }
}

async function confirmBid(bid) {
  if (bid.status === 'confirmed') return bid;
  const confirmedAt = Date.now();
  const positionAtPayment = await projectedPosition(bid.amountUsd);
  const updated = await store.update(bid.id, {
    status: 'confirmed',
    paymentStatus: 'SUCCESS',
    confirmedAt,
    positionAtPayment,
    position: positionAtPayment,
  });
  if (updated) await leaderboardStore.upsert(updated);
  return updated;
}

async function expireOldBids() {
  const now = Date.now();
  for (const bid of await store.list()) {
    if (bid.status === 'pending' && now > bid.expiresAt) {
      await store.update(bid.id, { status: 'expired', paymentStatus: 'EXPIRED' });
    }
  }
}

/* ============================================================
   TALO PAY
   ============================================================ */

let taloClient;
function getTalo() {
  if (taloClient) return taloClient;
  if (!process.env.TALO_CLIENT_ID || !process.env.TALO_CLIENT_SECRET || !process.env.TALO_USER_ID) {
    throw new Error('Faltan TALO_CLIENT_ID, TALO_CLIENT_SECRET o TALO_USER_ID.');
  }

  const { TaloClient } = require('talo-pay');
  taloClient = new TaloClient({
    clientId: process.env.TALO_CLIENT_ID,
    clientSecret: process.env.TALO_CLIENT_SECRET,
    userId: process.env.TALO_USER_ID,
    environment: TALO_ENVIRONMENT,
  });
  return taloClient;
}

function unwrapPayment(payment) {
  return payment?.data || payment;
}

function paymentData(payment) {
  const data = unwrapPayment(payment) || {};
  const quote = data.quotes?.[0] || {};
  const expiresAt = data.expiration_timestamp ? new Date(data.expiration_timestamp).getTime() : null;

  return {
    paymentId: data.id,
    paymentStatus: data.payment_status || data.status || 'PENDING',
    externalId: data.external_id,
    alias: quote.alias || data.alias || null,
    cvu: quote.address || quote.cvu || data.cvu || null,
    paymentUrl: data.payment_url || null,
    // Talo entrega una URL de pago que funciona como contenido del QR.
    qrData: data.payment_url || quote.address || quote.alias || null,
    expiresAt: Number.isFinite(expiresAt) ? expiresAt : null,
    amount: Number(data.price?.amount ?? data.amount),
  };
}

async function createTaloPayment({ amountArs, externalId, motive }) {
  const payment = await getTalo().payments.create({
    user_id: process.env.TALO_USER_ID,
    price: { currency: 'ARS', amount: amountArs },
    external_id: externalId,
    webhook_url: PUBLIC_URL ? `${PUBLIC_URL}/api/webhooks/talo` : undefined,
    motive,
    payment_options: ['transfer'],
  });
  const normalized = paymentData(payment);
  if (!normalized.paymentId || !normalized.alias) throw new Error('Talo no devolvió los datos de transferencia.');
  return normalized;
}

async function getTaloPayment(paymentId) {
  return paymentData(await getTalo().payments.get(paymentId));
}

function verifyWebhookSignature(rawBody, receivedSignature) {
  const secret = process.env.TALO_WEBHOOK_SECRET;
  // La firma HMAC es opcional en la API actual de Talo; si se configura,
  // cualquier webhook sin firma válida se rechaza antes de consultar Talo.
  if (!secret) return true;
  const signature = String(receivedSignature || '').replace(/^sha256=/i, '');
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  return signature.length === expected.length && crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
}

function paymentIsConfirmed(payment, bid) {
  return payment.paymentStatus === 'SUCCESS' && (!payment.amount || payment.amount === bid.amountArs);
}

/*
 * El webhook se registra antes de express.json() porque necesitamos el body
 * original para validar HMAC si Talo lo habilita para la cuenta.
 */
app.post('/api/webhooks/talo', express.raw({ type: '*/*', limit: '100kb' }), async (req, res) => {
  const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body || '');
  if (!verifyWebhookSignature(rawBody, req.headers['x-talo-signature'])) {
    return res.status(401).json({ error: 'Firma inválida.' });
  }

  try {
    const event = JSON.parse(rawBody.toString('utf8'));
    const paymentId = event.paymentId || event.data?.id || event.payment_id;
    const externalId = event.externalId || event.data?.external_id || event.external_id;
    if (!paymentId && !externalId) return res.status(400).json({ error: 'Webhook sin identificador.' });

    const bid = (await store.list()).find((entry) => entry.paymentId === paymentId || entry.id === externalId);
    // Responder 200 para eventos que no pertenecen a esta instancia: evita
    // reintentos infinitos y no revela información de nuestras órdenes.
    if (!bid) return res.json({ ok: true });
    if (externalId && externalId !== bid.id) return res.status(400).json({ error: 'Orden no coincide.' });

    const verified = await getTaloPayment(paymentId || bid.paymentId);

    // La fuente de verdad es el GET autenticado a Talo, nunca el estado del
    // payload entrante. Sólo un SUCCESS por el monto exacto confirma la puja.
    if (verified.externalId && verified.externalId !== bid.id) {
      return res.status(400).json({ error: 'Pago no coincide con la orden.' });
    }
    if (bid.status === 'pending' && paymentIsConfirmed(verified, bid)) {
      await confirmBid(bid);
    } else if (['EXPIRED', 'UNDERPAID', 'OVERPAID'].includes(verified.paymentStatus)) {
      await store.update(bid.id, { paymentStatus: verified.paymentStatus });
    }

    return res.json({ ok: true });
  } catch (error) {
    console.error('Error procesando webhook de Talo:', error.message);
    return res.status(400).json({ error: 'Webhook inválido.' });
  }
});

app.use(express.json({ limit: '20kb' }));
app.use(express.static(path.join(__dirname, 'public')));

/* ============================================================
   API
   ============================================================ */

app.get('/api/config', (req, res) => {
  res.json({ instantAppId: INSTANT_APP_ID || null });
});

app.get('/api/leaderboard', async (req, res) => {
  try {
    ensureInstantConfigured();
    const usdArsRate = await getUsdArsRate();
    await expireOldBids();
    const allEntries = await getConfirmedBids();
    const requestedPage = Number.parseInt(req.query.page, 10);
    const page = Number.isInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;
    const total = allEntries.length;
    const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    const safePage = Math.min(page, totalPages);
    const pageStart = (safePage - 1) * PAGE_SIZE;
    const entries = allEntries.slice(pageStart, pageStart + PAGE_SIZE);
    const requestedAmountUsd = Number(req.query.amountUsd ?? req.query.amount);
    const topAmountUsd = allEntries[0]?.amountUsd || 0;
    res.json({
      minBidUsd: MIN_BID_USD,
      minimumTopBidUsd: await minimumTopBidUsd(),
      topAmountUsd,
      usdArsRate,
      visits24h: await metrics.visitors24h(),
      page: safePage,
      pageSize: PAGE_SIZE,
      total,
      totalPages,
      projectedPosition: Number.isFinite(requestedAmountUsd) ? await projectedPosition(requestedAmountUsd) : null,
      entries: entries.map((bid, index) => ({
        position: pageStart + index + 1,
        identityType: bid.identityType || bid.type,
        sourceUrl: bid.sourceUrl || bid.url,
        displayName: bid.displayName || bid.title,
        title: bid.displayName || bid.title,
        description: bid.description,
        url: bid.sourceUrl || bid.url,
        imageUrl: bid.imageUrl,
        amountUsd: bid.amountUsd,
        amountUsdCents: bid.amountUsdCents || bid.amountUsd * 100,
        positionAtPayment: bid.positionAtPayment,
        confirmedAt: bid.confirmedAt,
        type: bid.type,
        handle: bid.handle,
      })),
    });
  } catch (error) {
    console.error('Error obteniendo leaderboard:', error.message);
    if (error.message.includes('InstantDB no está configurado')) {
      return res.status(503).json({ error: error.message });
    }
    return res.status(502).json({ error: 'No pudimos cargar el ranking.' });
  }
});

app.post('/api/bids', rateLimit(5, 60_000), async (req, res) => {
  let bid;
  let paymentCreated = false;
  try {
    ensureInstantConfigured();
    await expireOldBids();
    const { target, amountUsd: rawAmountUsd, amount } = req.body || {};
    const normalizedTarget = normalizeTarget(target);
    const amountUsd = Math.floor(Number(rawAmountUsd ?? amount));
    const requiredBidUsd = MIN_BID_USD;

    if (!Number.isSafeInteger(amountUsd) || amountUsd < requiredBidUsd) {
      return res.status(400).json({
        error: `El monto mínimo para entrar es US$${requiredBidUsd}.`,
        requiredBidUsd,
      });
    }
    if (amountUsd > 1_000_000) return res.status(400).json({ error: 'Monto fuera de rango.' });

    const metadata = await resolveTargetMetadata(normalizedTarget);
    const usdArsRate = await getUsdArsRate();
    const amountArs = Math.max(1, Math.round(amountUsd * usdArsRate));
    const displayName = normalizedTarget.label;
    const normalizedTargetKey = targetKey(normalizedTarget);
    const visits24hAtPayment = await metrics.visitors24h();

    const id = crypto.randomUUID();
    bid = {
      id,
      targetKey: normalizedTargetKey,
      identityType: normalizedTarget.type,
      sourceUrl: metadata.url,
      displayName,
      imageUrl: metadata.imageUrl,
      amountUsdCents: amountUsd * 100,
      paymentProvider: 'talo',
      externalId: id,
      takeoverStartedAt: null,
      paymentAlias: null,
      paymentCvu: null,
      paymentUrl: null,
      qrData: null,
      type: normalizedTarget.type,
      handle: normalizedTarget.handle,
      title: displayName,
      description: metadata.description,
      url: metadata.url,
      amountUsd,
      amountArs,
      usdArsRate,
      status: 'pending',
      paymentStatus: 'PENDING',
      createdAt: Date.now(),
      expiresAt: Date.now() + TTL_MS,
      paymentId: null,
      initialProjectedPosition: await projectedPosition(amountUsd),
      visits24hAtPayment,
    };
    await store.insert(bid);

    const payment = await createTaloPayment({
      amountArs,
      externalId: id,
      motive: `Puja ${displayName} - US$${amountUsd}`,
    });
    paymentCreated = true;
    const providerExpiresAt = payment.expiresAt && payment.expiresAt > Date.now() ? payment.expiresAt : null;
    const storedBid = await store.update(id, {
      paymentId: payment.paymentId,
      paymentAlias: payment.alias,
      paymentCvu: payment.cvu,
      paymentUrl: payment.paymentUrl,
      qrData: payment.qrData,
      paymentStatus: payment.paymentStatus,
      expiresAt: providerExpiresAt ? Math.min(bid.expiresAt, providerExpiresAt) : bid.expiresAt,
    });
    await targetsStore.upsert({
      targetKey: normalizedTargetKey,
      identityType: normalizedTarget.type,
      handle: normalizedTarget.handle,
      sourceUrl: metadata.url,
      displayName,
      description: metadata.description,
      imageUrl: metadata.imageUrl,
      createdAt: bid.createdAt,
      updatedAt: Date.now(),
    });

    return res.status(201).json({
      bidId: id,
      alias: payment.alias,
      cvu: payment.cvu,
      qrData: payment.qrData,
      paymentUrl: payment.paymentUrl,
      amountUsd,
      amountArs,
      usdArsRate,
      expiresAt: storedBid.expiresAt,
      projectedPosition: bid.initialProjectedPosition,
    });
  } catch (error) {
    // Si Talo ya creó la orden, conservamos la puja pendiente para que el
    // webhook pueda encontrarla por externalId aunque falle un write posterior.
    if (bid && !paymentCreated) await store.remove(bid.id);
    if (error.message.includes('Pegá') || error.message.includes('URL')) {
      return res.status(400).json({ error: error.message });
    }
    if (error.message.includes('InstantDB no está configurado')) {
      return res.status(503).json({ error: error.message });
    }
    console.error('Error creando puja/pago:', error.message);
    return res.status(502).json({ error: 'No pudimos generar el pago. Probá de nuevo.' });
  }
});

app.get('/api/bids/:id/status', rateLimit(60, 60_000), async (req, res) => {
  try {
    ensureInstantConfigured();
    await expireOldBids();
    const bid = await store.get(req.params.id);
    if (!bid) return res.status(404).json({ error: 'No existe esa puja.' });

    const position = await currentPosition(bid);
    const topAmountUsd = (await getConfirmedBids())[0]?.amountUsd || 0;
    return res.json({
      status: bid.status,
      paymentStatus: bid.paymentStatus,
      secondsLeft: Math.max(0, Math.floor((bid.expiresAt - Date.now()) / 1000)),
      projectedPosition: position,
      outbid: bid.status === 'pending' && position > bid.initialProjectedPosition,
      amountToBeatUsd: topAmountUsd + BID_INCREMENT_USD,
    });
  } catch (error) {
    if (error.message.includes('InstantDB no está configurado')) return res.status(503).json({ error: error.message });
    console.error('Error obteniendo estado de puja:', error.message);
    return res.status(502).json({ error: 'No pudimos consultar el estado de la puja.' });
  }
});

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`🧉 Primereá.ar corriendo en http://localhost:${PORT}`);
  });
}

module.exports = app;
