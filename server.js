require('dotenv').config();

const crypto = require('crypto');
const dns = require('dns').promises;
const express = require('express');
const net = require('net');
const path = require('path');

const app = express();
const PORT = Number(process.env.PORT || 3000);
const MOCK = process.env.TALO_MOCK === '1';
const MIN_BID_USD = Math.max(1, Math.floor(Number(process.env.MIN_BID_USD || 1)));
const BID_INCREMENT_USD = 1;
const TTL_MS = Number(process.env.PAYMENT_TTL_MINUTES || 15) * 60 * 1000;
const MOCK_CONFIRM_AFTER_MS = Math.max(1, Number(process.env.MOCK_CONFIRM_AFTER_SECONDS || 5)) * 1000;
const YADIO_CONVERT_URL = process.env.YADIO_CONVERT_URL || 'https://api.yadio.io/convert/1/USD/ARS';
const YADIO_RATE_CACHE_MS = Math.max(10, Number(process.env.YADIO_RATE_CACHE_SECONDS || 60)) * 1000;
const YADIO_MOCK_RATE_ARS = Math.max(1, Number(process.env.YADIO_MOCK_RATE_ARS || 1000));
const METADATA_TIMEOUT_MS = Math.max(1, Number(process.env.METADATA_TIMEOUT_SECONDS || 5)) * 1000;
const METADATA_MAX_BYTES = Math.max(50_000, Number(process.env.METADATA_MAX_BYTES || 500_000));
const X_API_BASE_URL = String(process.env.X_API_BASE_URL || 'https://api.x.com').replace(/\/$/, '');
const VISIT_WINDOW_MS = 24 * 60 * 60 * 1000;
const VISITOR_HASH_SALT = process.env.VISITOR_HASH_SALT || crypto.randomBytes(32).toString('hex');
const PAGE_SIZE = 25;
const PUBLIC_URL = String(process.env.PUBLIC_URL || '').replace(/\/$/, '');
const TALO_ENVIRONMENT = process.env.TALO_ENVIRONMENT || (MOCK ? 'sandbox' : 'production');
const TRUST_PROXY = process.env.TRUST_PROXY === '1';

let yadioRateCache = { rate: null, fetchedAt: 0 };

/*
 * Persistencia temporal, intencionalmente vacía al iniciar.
 *
 * Este contrato es el único punto que conoce la lógica de negocio. Cuando se
 * elija Supabase o InstantDB, se puede reemplazar por un adaptador con los
 * mismos métodos sin volver a tocar el flujo de puja ni el de pagos.
 */
const bids = new Map();
const recentVisitors = new Map();
const store = {
  list: () => [...bids.values()],
  get: (id) => bids.get(id),
  insert: (bid) => bids.set(bid.id, bid),
  update: (id, changes) => {
    const bid = bids.get(id);
    if (!bid) return null;
    Object.assign(bid, changes);
    return bid;
  },
  remove: (id) => bids.delete(id),
  clear: () => bids.clear(),
};

/*
 * Métrica temporal de visitantes únicos aproximados.
 *
 * No se guarda la IP cruda: sólo un hash con salt diario/operativo y se
 * eliminan entradas con más de 24 horas. Este contrato puede migrarse a una
 * tabla visitor_events o a un agregado equivalente en Supabase/InstantDB.
 */
const metrics = {
  recordVisitor: (visitorKey, visitedAt) => recentVisitors.set(visitorKey, visitedAt),
  prune: () => {
    const cutoff = Date.now() - VISIT_WINDOW_MS;
    for (const [key, visitedAt] of recentVisitors) {
      if (visitedAt < cutoff) recentVisitors.delete(key);
    }
  },
  visitors24h: () => {
    metrics.prune();
    return recentVisitors.size;
  },
  clear: () => recentVisitors.clear(),
  seedVisitors: (count, now) => {
    metrics.clear();
    for (let index = 0; index < count; index += 1) {
      metrics.recordVisitor(`mock-visitor-${index}`, now - (index % 1_440) * 60 * 1000);
    }
  },
};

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

function recordPageVisit(req) {
  if (req.method !== 'GET' || req.path !== '/' || /bot|crawler|spider|headless/i.test(req.get('user-agent') || '')) return;
  const now = Date.now();
  const day = new Date(now).toISOString().slice(0, 10);
  const source = `${day}:${VISITOR_HASH_SALT}:${req.ip}:${req.get('user-agent') || 'unknown'}`;
  const visitorKey = crypto.createHash('sha256').update(source).digest('hex');
  metrics.recordVisitor(visitorKey, now);
  metrics.prune();
}

app.use((req, res, next) => {
  recordPageVisit(req);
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
  if (MOCK) return fallback;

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
    return { type: 'web', handle: null, url: parsedUrl.href, label };
  } catch {
    throw new Error('La URL no es válida. Usá un dominio como dominio.com.');
  }
}

function getConfirmedBids() {
  return store
    .list()
    .filter((bid) => bid.status === 'confirmed')
    .sort((a, b) => b.amountUsd - a.amountUsd || a.confirmedAt - b.confirmedAt);
}

// La posición se proyecta sólo contra pagos confirmados: una orden pendiente
// no ocupa un puesto hasta que Talo confirma el pago.
function projectedPosition(amountUsd) {
  return 1 + getConfirmedBids().filter((bid) => bid.amountUsd >= amountUsd).length;
}

function currentPosition(bid) {
  if (bid.status === 'confirmed') {
    return getConfirmedBids().findIndex((entry) => entry.id === bid.id) + 1;
  }
  return projectedPosition(bid.amountUsd);
}

function minimumTopBidUsd() {
  const topAmountUsd = getConfirmedBids()[0]?.amountUsd || 0;
  return Math.max(MIN_BID_USD, topAmountUsd + BID_INCREMENT_USD);
}

async function getUsdArsRate() {
  if (MOCK) return YADIO_MOCK_RATE_ARS;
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

function confirmBid(bid) {
  if (bid.status === 'confirmed') return;
  bid.status = 'confirmed';
  bid.paymentStatus = 'SUCCESS';
  bid.confirmedAt = Date.now();
  bid.positionAtPayment = currentPosition(bid);
  bid.position = bid.positionAtPayment;
}

function expireOldBids() {
  const now = Date.now();
  for (const bid of store.list()) {
    if (bid.status === 'pending' && now > bid.expiresAt) {
      store.update(bid.id, { status: 'expired', paymentStatus: 'EXPIRED' });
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
  if (MOCK) {
    return {
      paymentId: `mock_${externalId}`,
      paymentStatus: 'PENDING',
      alias: 'primerea.ar.talo',
      cvu: '0000000000000000000000',
      qrData: `PAGO-MOCK|primerea.ar.talo|ARS ${amountArs}|${externalId}`,
      paymentUrl: null,
      expiresAt: null,
    };
  }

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

    const bid = store.list().find((entry) => entry.paymentId === paymentId || entry.id === externalId);
    // Responder 200 para eventos que no pertenecen a esta instancia: evita
    // reintentos infinitos y no revela información de nuestras órdenes.
    if (!bid) return res.json({ ok: true });
    if (externalId && externalId !== bid.id) return res.status(400).json({ error: 'Orden no coincide.' });

    const verified = MOCK
      ? { paymentStatus: 'SUCCESS', amount: bid.amountArs, externalId: bid.id }
      : await getTaloPayment(paymentId || bid.paymentId);

    // La fuente de verdad es el GET autenticado a Talo, nunca el estado del
    // payload entrante. Sólo un SUCCESS por el monto exacto confirma la puja.
    if (verified.externalId && verified.externalId !== bid.id) {
      return res.status(400).json({ error: 'Pago no coincide con la orden.' });
    }
    if (bid.status === 'pending' && paymentIsConfirmed(verified, bid)) {
      confirmBid(bid);
    } else if (['EXPIRED', 'UNDERPAID', 'OVERPAID'].includes(verified.paymentStatus)) {
      store.update(bid.id, { paymentStatus: verified.paymentStatus });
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

const MOCK_X_PROFILES = [
  {
    handle: 'OpenAI',
    displayName: 'OpenAI',
    sourceUrl: 'https://x.com/OpenAI',
    description: 'OpenAI’s mission is to ensure that artificial general intelligence benefits all of humanity. We’re hiring.',
    imageUrl: 'https://pbs.twimg.com/profile_images/1885410181409820672/ztsaR0JW_400x400.jpg',
  },
  {
    handle: 'github',
    displayName: 'GitHub',
    sourceUrl: 'https://x.com/github',
    description: 'The AI-powered developer platform to build, scale, and deliver secure software.',
    imageUrl: 'https://pbs.twimg.com/profile_images/2051404708766507008/ATxxTJXO_400x400.jpg',
  },
  {
    handle: 'vercel',
    displayName: 'Vercel',
    sourceUrl: 'https://x.com/vercel',
    description: 'Agentic Infrastructure for apps and agents.',
    imageUrl: 'https://pbs.twimg.com/profile_images/1767351110228918272/3Pndc5OT_400x400.png',
  },
  {
    handle: 'NASA',
    displayName: 'NASA',
    sourceUrl: 'https://x.com/NASA',
    description: 'Making the seemingly impossible, possible. ✨',
    imageUrl: 'https://pbs.twimg.com/profile_images/1321163587679784960/0ZxKlEKB_400x400.jpg',
  },
  {
    handle: 'Android',
    displayName: 'Android',
    sourceUrl: 'https://x.com/Android',
    description: 'Android is for everyone',
    imageUrl: 'https://pbs.twimg.com/profile_images/2056417083861422080/r0ST1nl8_400x400.jpg',
  },
  {
    handle: 'googlechrome',
    displayName: 'Chrome',
    sourceUrl: 'https://x.com/googlechrome',
    description: 'The official X account for the Google Chrome browser.',
    imageUrl: 'https://pbs.twimg.com/profile_images/1605280848089169920/IuDGmUk__400x400.png',
  },
  {
    handle: 'Microsoft',
    displayName: 'Microsoft',
    sourceUrl: 'https://x.com/Microsoft',
    description: 'We’re on a mission to empower every person and every organization on the planet to achieve more.',
    imageUrl: 'https://pbs.twimg.com/profile_images/1917930887674531840/MRgAH1cv_400x400.jpg',
  },
  {
    handle: 'satyanadella',
    displayName: 'Satya Nadella',
    sourceUrl: 'https://x.com/satyanadella',
    description: 'Chairman and CEO at Microsoft',
    imageUrl: 'https://pbs.twimg.com/profile_images/1221837516816306177/_Ld4un5A_400x400.jpg',
  },
  {
    handle: 'sama',
    displayName: 'Sam Altman',
    sourceUrl: 'https://x.com/sama',
    description: 'AI is cool i guess',
    imageUrl: 'https://pbs.twimg.com/profile_images/2046764873200394240/r7BxVezs_400x400.jpg',
  },
  {
    handle: 'MKBHD',
    displayName: 'Marques Brownlee',
    sourceUrl: 'https://x.com/MKBHD',
    description: 'Web Video Producer | ⋈ | Pro Ultimate Frisbee Player | Host of @WVFRM @TheStudio',
    imageUrl: 'https://pbs.twimg.com/profile_images/1990855181785759745/CP3H7WsL_400x400.jpg',
  },
  {
    handle: 'MrBeast',
    displayName: 'MrBeast',
    sourceUrl: 'https://x.com/MrBeast',
    description: 'I want to make the world a better place',
    imageUrl: 'https://pbs.twimg.com/profile_images/2008838029776158720/oDvxIJ1X_400x400.jpg',
  },
  {
    handle: 'BillGates',
    displayName: 'Bill Gates',
    sourceUrl: 'https://x.com/BillGates',
    description: 'Sharing things I’m learning through my foundation work and other interests.',
    imageUrl: 'https://pbs.twimg.com/profile_images/1879013694367252480/Gxa-Pspq_400x400.jpg',
  },
  {
    handle: 'naval',
    displayName: 'Naval',
    sourceUrl: 'https://x.com/naval',
    description: 'Incompressible',
    imageUrl: 'https://pbs.twimg.com/profile_images/1256841238298292232/ycqwaMI2_400x400.jpg',
  },
  {
    handle: 'paulg',
    displayName: 'Paul Graham',
    sourceUrl: 'https://x.com/paulg',
    description: 'Essays on startups, programming, and other things.',
    imageUrl: 'https://pbs.twimg.com/profile_images/1824002576/pg-railsconf_400x400.jpg',
  },
  {
    handle: 'elonmusk',
    displayName: 'Elon Musk',
    sourceUrl: 'https://x.com/elonmusk',
    description: 'Building the future of AI and space technology.',
    imageUrl: 'https://pbs.twimg.com/profile_images/2053244804520427520/m8mdWZCG_400x400.jpg',
  },
];

const MOCK_WEBSITES = [
  {
    displayName: 'GitHub',
    sourceUrl: 'https://github.com',
    description: 'The complete developer platform to build, scale, and deliver secure software.',
  },
  {
    displayName: 'Vercel',
    sourceUrl: 'https://vercel.com',
    description: 'The frontend cloud for developers to build, scale, and secure a faster web.',
  },
  {
    displayName: 'OpenAI',
    sourceUrl: 'https://openai.com',
    description: 'An AI research and deployment company building safe and beneficial AI.',
  },
  {
    displayName: 'Tailwind CSS',
    sourceUrl: 'https://tailwindcss.com',
    description: 'A utility-first CSS framework for rapidly building custom user interfaces.',
  },
  {
    displayName: 'Lucide',
    sourceUrl: 'https://lucide.dev',
    description: 'Beautiful and consistent open-source icons made by the community.',
  },
  {
    displayName: 'Supabase',
    sourceUrl: 'https://supabase.com',
    description: 'The open source Firebase alternative built around Postgres.',
  },
  {
    displayName: 'Astro',
    sourceUrl: 'https://astro.build',
    description: 'The web framework for content-driven websites.',
  },
  {
    displayName: 'MDN Web Docs',
    sourceUrl: 'https://developer.mozilla.org',
    description: 'Resources for developers, by developers.',
  },
  {
    displayName: 'npm',
    sourceUrl: 'https://www.npmjs.com',
    description: 'The package manager for JavaScript and the world’s largest software registry.',
  },
  {
    displayName: 'Stripe',
    sourceUrl: 'https://stripe.com',
    description: 'Financial infrastructure for the internet.',
  },
  {
    displayName: 'Figma',
    sourceUrl: 'https://www.figma.com',
    description: 'The collaborative interface design tool.',
  },
  {
    displayName: 'Notion',
    sourceUrl: 'https://www.notion.so',
    description: 'One workspace for notes, docs, projects, and knowledge.',
  },
  {
    displayName: 'Linear',
    sourceUrl: 'https://linear.app',
    description: 'The purpose-built tool for planning and building products.',
  },
  {
    displayName: 'Wikipedia',
    sourceUrl: 'https://www.wikipedia.org',
    description: 'The free encyclopedia that anyone can edit.',
  },
  {
    displayName: 'Argentina.gob.ar',
    sourceUrl: 'https://www.argentina.gob.ar',
    description: 'El sitio oficial del Estado argentino.',
  },
];

const MOCK_TARGETS = [
  ...MOCK_X_PROFILES.map((profile) => ({ ...profile, identityType: 'x' })),
  ...MOCK_WEBSITES.map((website) => ({ ...website, identityType: 'website' })),
];

function buildMockBid(index, usdArsRate, now) {
  const id = crypto.randomUUID();
  const target = MOCK_TARGETS[index % MOCK_TARGETS.length];
  const identityType = target.identityType;
  const sourceUrl = target.sourceUrl;
  const handle = target.handle || null;
  const displayName = target.displayName;
  const description = target.description;
  const imageUrl = identityType === 'website' ? websiteFaviconUrl(sourceUrl) : target.imageUrl;
  const amountUsd = Math.max(1, MOCK_TARGETS.length - index);
  const confirmedAt = now - (index + 1) * 7 * 60 * 1000;
  const createdAt = confirmedAt - 2_000;

  return {
    id,
    identityType,
    sourceUrl,
    displayName,
    imageUrl,
    description,
    amountUsd,
    amountUsdCents: amountUsd * 100,
    amountArs: Math.round(amountUsd * usdArsRate),
    usdArsRate,
    paymentProvider: 'talo',
    paymentId: `mock_seed_payment_${id}`,
    paymentAlias: 'primerea.ar.talo',
    paymentCvu: '0000000000000000000000',
    paymentUrl: null,
    externalId: id,
    takeoverStartedAt: null,
    createdAt,
    confirmedAt,
    expiresAt: createdAt + TTL_MS,
    type: identityType,
    handle,
    title: displayName,
    url: sourceUrl,
    status: 'confirmed',
    paymentStatus: 'SUCCESS',
    positionAtPayment: index + 1,
  };
}

app.post('/api/mock/seed', rateLimit(3, 60_000), async (req, res) => {
  if (!MOCK) return res.status(404).json({ error: 'El generador mock sólo está disponible en TALO_MOCK=1.' });
  const requestedCount = Number.parseInt(req.body?.count, 10);
  const count = Number.isInteger(requestedCount) ? Math.min(Math.max(requestedCount, 1), 100) : MOCK_TARGETS.length;
  const usdArsRate = await getUsdArsRate();
  const now = Date.now();

  store.clear();
  for (let index = 0; index < count; index += 1) {
    store.insert(buildMockBid(index, usdArsRate, now));
  }
  metrics.seedVisitors(4044, now);

  return res.json({ ok: true, count, usdArsRate });
});

app.get('/api/leaderboard', async (req, res) => {
  try {
    const usdArsRate = await getUsdArsRate();
    expireOldBids();
    const allEntries = getConfirmedBids();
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
      minimumTopBidUsd: minimumTopBidUsd(),
      topAmountUsd,
      usdArsRate,
      visits24h: metrics.visitors24h(),
      mockMode: MOCK,
      page: safePage,
      pageSize: PAGE_SIZE,
      total,
      totalPages,
      projectedPosition: Number.isFinite(requestedAmountUsd) ? projectedPosition(requestedAmountUsd) : null,
      entries: entries.map((bid, index) => ({
        position: pageStart + index + 1,
        identityType: bid.identityType || bid.type,
        sourceUrl: bid.sourceUrl || bid.url,
        displayName: bid.displayName || bid.title,
        title: bid.title,
        description: bid.description,
        url: bid.url,
        imageUrl: bid.imageUrl,
        amountUsd: bid.amountUsd,
        amountUsdCents: bid.amountUsdCents || bid.amountUsd * 100,
        amountArs: bid.amountArs,
        positionAtPayment: bid.positionAtPayment,
        confirmedAt: bid.confirmedAt,
        type: bid.type,
        handle: bid.handle,
      })),
    });
  } catch (error) {
    console.error('Error obteniendo cotización Yadio:', error.message);
    return res.status(502).json({ error: 'No pudimos obtener la cotización USD/ARS.' });
  }
});

app.post('/api/bids', rateLimit(5, 60_000), async (req, res) => {
  let bid;
  try {
    expireOldBids();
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

    const id = crypto.randomUUID();
    bid = {
      id,
      identityType: normalizedTarget.type,
      sourceUrl: metadata.url,
      displayName: metadata.title,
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
      title: metadata.title,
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
      initialProjectedPosition: projectedPosition(amountUsd),
    };
    store.insert(bid);

    const payment = await createTaloPayment({
      amountArs,
      externalId: id,
      motive: `Puja ${metadata.title} - US$${amountUsd}`,
    });
    const providerExpiresAt = payment.expiresAt && payment.expiresAt > Date.now() ? payment.expiresAt : null;
    store.update(id, {
      paymentId: payment.paymentId,
      paymentAlias: payment.alias,
      paymentCvu: payment.cvu,
      paymentUrl: payment.paymentUrl,
      qrData: payment.qrData,
      paymentStatus: payment.paymentStatus,
      expiresAt: providerExpiresAt ? Math.min(bid.expiresAt, providerExpiresAt) : bid.expiresAt,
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
      expiresAt: store.get(id).expiresAt,
      projectedPosition: bid.initialProjectedPosition,
    });
  } catch (error) {
    if (bid) store.remove(bid.id);
    if (error.message.includes('Pegá') || error.message.includes('URL')) {
      return res.status(400).json({ error: error.message });
    }
    console.error('Error creando puja/pago:', error.message);
    return res.status(502).json({ error: 'No pudimos generar el pago. Probá de nuevo.' });
  }
});

app.get('/api/bids/:id/status', rateLimit(60, 60_000), async (req, res) => {
  expireOldBids();
  const bid = store.get(req.params.id);
  if (!bid) return res.status(404).json({ error: 'No existe esa puja.' });

  // Este atajo sólo existe en modo mock local. En producción, la confirmación
  // siempre llega de Talo vía webhook y/o consulta autenticada.
  if (MOCK && bid.status === 'pending' && Date.now() - bid.createdAt > MOCK_CONFIRM_AFTER_MS) confirmBid(bid);

  const position = currentPosition(bid);
  const topAmountUsd = getConfirmedBids()[0]?.amountUsd || 0;
  return res.json({
    status: bid.status,
    paymentStatus: bid.paymentStatus,
    secondsLeft: Math.max(0, Math.floor((bid.expiresAt - Date.now()) / 1000)),
    projectedPosition: position,
    outbid: bid.status === 'pending' && position > bid.initialProjectedPosition,
    amountToBeatUsd: topAmountUsd + BID_INCREMENT_USD,
  });
});

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`🧉 Primereá.ar corriendo en http://localhost:${PORT} ${MOCK ? '(MODO MOCK)' : ''}`);
  });
}

module.exports = app;
