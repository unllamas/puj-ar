require('dotenv').config();

const crypto = require('crypto');
const dns = require('dns').promises;
const express = require('express');
const net = require('net');
const path = require('path');
const { appId: INSTANT_APP_ID, bidsStore, instantConfigError, isInstantConfigured } = require('./instant-db');

const app = express();
const PORT = Number(process.env.PORT || 3000);
const MIN_BID_ARS = Math.max(1_000, Math.floor(Number(process.env.MIN_BID_ARS || 1_000)));
const BID_INCREMENT_ARS = 1_000;
const TTL_MS = Number(process.env.PAYMENT_TTL_MINUTES || 15) * 60 * 1000;
const METADATA_TIMEOUT_MS = Math.max(1, Number(process.env.METADATA_TIMEOUT_SECONDS || 5)) * 1000;
const METADATA_MAX_BYTES = Math.max(50_000, Number(process.env.METADATA_MAX_BYTES || 500_000));
const METADATA_CACHE_TTL_MS = 5 * 60_000;
const METADATA_CACHE_MAX_ENTRIES = 500;
const X_API_BASE_URL = String(process.env.X_API_BASE_URL || 'https://api.x.com').replace(/\/$/, '');
const FXTWITTER_API_BASE_URL = 'https://api.fxtwitter.com';
const PAGE_SIZE = 25;
const BID_CREATION_RATE_LIMIT = 10;
const BID_CREATION_RATE_WINDOW_MS = 60_000;
const BID_CLICK_RATE_LIMIT = 60;
const BID_CLICK_RATE_WINDOW_MS = 60_000;
const VEMETRIC_PROJECT_TOKEN = String(process.env.VEMETRIC_PROJECT_TOKEN || '').trim();
const VEMETRIC_API_KEY = String(process.env.VEMETRIC_API_KEY || '').trim();
const VEMETRIC_API_URL = 'https://api.vemetric.com/v1/analytics/query';
const VEMETRIC_CACHE_TTL_MS = 60_000;
const PUBLIC_URL = String(process.env.PUBLIC_URL || '').replace(/\/$/, '');
const TALO_ENVIRONMENT = String(process.env.TALO_ENVIRONMENT || 'sandbox')
  .trim()
  .toLowerCase();
if (!['sandbox', 'production'].includes(TALO_ENVIRONMENT)) {
  throw new Error('TALO_ENVIRONMENT debe ser sandbox o production.');
}
const TRUST_PROXY = process.env.TRUST_PROXY === '1';
const formatArs = (value) => `$${Number(value).toLocaleString('es-AR', { maximumFractionDigits: 0 })}`;

const store = bidsStore;
const pendingBids = new Map();
const completedBids = new Map();
const cancelledBids = new Map();
const activeTargetKeys = new Set();
const metadataCache = new Map();
const metadataInFlight = new Map();
let vemetricSummaryCache = null;
let vemetricSummaryInFlight = null;

function ensureInstantConfigured() {
  if (!isInstantConfigured()) {
    throw instantConfigError();
  }
}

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
    if (entry.count > max) {
      const retryAfterSeconds = Math.max(1, Math.ceil((entry.reset - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSeconds));
      return res.status(429).json({
        error: `Demasiados intentos. Esperá ${retryAfterSeconds} segundos y probá de nuevo.`,
        retryAfterSeconds,
      });
    }
    next();
  };
}

function metricFromVemetric(payload, metric) {
  const candidates = [
    payload?.[metric],
    payload?.data?.[metric],
    payload?.totals?.[metric],
    payload?.data?.totals?.[metric],
    payload?.rows?.[0]?.[metric],
    payload?.data?.rows?.[0]?.[metric],
  ];
  const value = candidates.find((candidate) => Number.isFinite(Number(candidate)));
  return value === undefined ? 0 : Number(value);
}

async function queryVemetric(dateRange) {
  const response = await fetch(VEMETRIC_API_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${VEMETRIC_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ dateRange, metrics: ['users', 'pageviews', 'events'] }),
  });
  if (!response.ok) throw new Error(`Vemetric API respondió ${response.status}.`);
  return response.json();
}

async function getVemetricSummary() {
  if (!VEMETRIC_API_KEY) return null;
  if (vemetricSummaryCache && vemetricSummaryCache.expiresAt > Date.now()) return vemetricSummaryCache.data;
  if (vemetricSummaryInFlight) return vemetricSummaryInFlight;

  vemetricSummaryInFlight = Promise.all([queryVemetric('24hrs'), queryVemetric('30days')])
    .then(([last24Hours, last30Days]) => {
      const data = {
        last24h: {
          users: metricFromVemetric(last24Hours, 'users'),
          pageviews: metricFromVemetric(last24Hours, 'pageviews'),
          events: metricFromVemetric(last24Hours, 'events'),
        },
        last30d: {
          users: metricFromVemetric(last30Days, 'users'),
          pageviews: metricFromVemetric(last30Days, 'pageviews'),
          events: metricFromVemetric(last30Days, 'events'),
        },
        updatedAt: Date.now(),
      };
      vemetricSummaryCache = { data, expiresAt: Date.now() + VEMETRIC_CACHE_TTL_MS };
      return data;
    })
    .finally(() => {
      vemetricSummaryInFlight = null;
    });

  return vemetricSummaryInFlight;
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
  const url = new URL(imageUrl);
  url.pathname = url.pathname.replace(/_(?:normal|bigger|mini|200x200)(\.[a-z\d]+)$/i, '_400x400$1');
  if (url.hostname.toLowerCase() === 'pbs.twimg.com' && url.searchParams.has('name')) {
    url.searchParams.set('name', 'large');
  }
  return url.href;
}

function xAvatarFallbackUrl(handle) {
  const normalizedHandle = String(handle || '').replace(/^@/, '').trim();
  return `https://unavatar.io/x/${encodeURIComponent(normalizedHandle)}`;
}

function safeXImageUrl(rawUrl, handle) {
  const imageUrl = normalizeXProfileImageUrl(rawUrl);
  if (!imageUrl || /pbs\.twimg\.com\/(?:profile_banners|media|card_img)\//i.test(imageUrl)) {
    return xAvatarFallbackUrl(handle);
  }
  return imageUrl;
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
    description:
      normalizedTarget.type === 'x' ? `Perfil de ${normalizedTarget.label}` : `Sitio web: ${normalizedTarget.label}`,
    imageUrl:
      normalizedTarget.type === 'website'
        ? websiteFaviconUrl(normalizedTarget.url)
        : xAvatarFallbackUrl(normalizedTarget.handle),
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
    if (['og:description', 'twitter:description', 'description'].includes(key) && !metadata.description)
      metadata.description = metadataText(content, 240);
    if (['og:image', 'twitter:image', 'twitter:image:src'].includes(key) && !metadata.imageUrl)
      metadata.imageUrl = content;
  }

  const titleTag = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1];
  if (!metadata.title && titleTag) metadata.title = metadataText(titleTag, 120);

  const canonicalTag = (html.match(/<link\b[^>]*>/gi) || []).find((tag) =>
    htmlAttribute(tag, 'rel').toLowerCase().split(/\s+/).includes('canonical'),
  );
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
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    );
  }

  const value = String(address).toLowerCase();
  return (
    value === '::' || value === '::1' || value.startsWith('fc') || value.startsWith('fd') || value.startsWith('fe80:')
  );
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
        headers: { accept: 'text/html,application/xhtml+xml', 'user-agent': 'PujArBot/1.0 (+metadata)' },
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
      imageUrl: safeXImageUrl(user.profile_image_url, user.username || handle),
      url: `https://x.com/${user.username || handle}`,
    };
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchFxTwitterProfile(handle) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), METADATA_TIMEOUT_MS);
  try {
    const response = await fetch(
      `${FXTWITTER_API_BASE_URL}/2/profile/${encodeURIComponent(handle)}?about_account=1`,
      { headers: { accept: 'application/json' }, signal: controller.signal },
    );
    if (!response.ok) throw new Error(`FxTwitter respondió ${response.status}.`);
    const user = (await response.json()).user;
    if (!user) throw new Error('FxTwitter no encontró ese perfil.');
    const username = user.screen_name || handle;
    return {
      title: metadataText(user.name || `@${username}`, 120),
      description: metadataText(user.description || `Perfil de @${username}`, 240),
      imageUrl: safeXImageUrl(user.avatar_url, username),
      url: `https://x.com/${username}`,
    };
  } finally {
    clearTimeout(timeout);
  }
}

async function resolveTargetMetadataUncached(normalizedTarget) {
  const fallback = targetFallbackMetadata(normalizedTarget);

  try {
    if (normalizedTarget.type === 'x') {
      const xProfile = await fetchXProfile(normalizedTarget.handle);
      if (xProfile) return { ...fallback, ...xProfile };
      const fxTwitterProfile = await fetchFxTwitterProfile(normalizedTarget.handle);
      if (fxTwitterProfile) return { ...fallback, ...fxTwitterProfile };
    }
    const page = await fetchPublicHtml(normalizedTarget.url);
    const metadata = { ...fallback, ...extractPageMetadata(page.html, page.url, fallback) };
    if (normalizedTarget.type === 'website') metadata.imageUrl = websiteFaviconUrl(metadata.url) || fallback.imageUrl;
    // Nunca usar og:image/twitter:image de x.com como avatar: normalmente es
    // la portada del perfil. Si X API no respondió, conservar el fallback por
    // handle en lugar de almacenar una imagen editorial de la página.
    if (normalizedTarget.type === 'x') metadata.imageUrl = fallback.imageUrl;
    return metadata;
  } catch (error) {
    console.warn(`No se pudo obtener metadata de ${normalizedTarget.url}: ${error.message}`);
    return fallback;
  }
}

async function resolveTargetMetadata(normalizedTarget) {
  const cacheKey = `${normalizedTarget.type}:${normalizedTarget.url}`;
  const cached = metadataCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.metadata;

  const existingRequest = metadataInFlight.get(cacheKey);
  if (existingRequest) return existingRequest;

  const request = resolveTargetMetadataUncached(normalizedTarget)
    .then((metadata) => {
      metadataCache.set(cacheKey, { metadata, expiresAt: Date.now() + METADATA_CACHE_TTL_MS });
      while (metadataCache.size > METADATA_CACHE_MAX_ENTRIES) {
        metadataCache.delete(metadataCache.keys().next().value);
      }
      return metadata;
    })
    .finally(() => metadataInFlight.delete(cacheKey));

  metadataInFlight.set(cacheKey, request);
  return request;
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
  const sorted = (await store.list()).sort((a, b) => b.amount - a.amount || a.createAt - b.createAt);
  const seenTargets = new Set();
  return sorted.filter((bid) => {
    const key = bidIdentityKey(bid);
    if (!key) return true;
    if (seenTargets.has(key)) return false;
    seenTargets.add(key);
    return true;
  });
}

function targetIdentityKey(target) {
  if (target.type === 'x') return `x:${String(target.handle).toLowerCase()}`;
  const hostname = new URL(target.url).hostname.toLowerCase().replace(/^www\./, '');
  return `website:${hostname}`;
}

function bidIdentityKey(bid) {
  if (bid.type === 'x') {
    const handle = handleFromXUrl(bid.sourceUrl) || String(bid.name || '').replace(/^@/, '');
    return `x:${handle.toLowerCase()}`;
  }
  try {
    const hostname = new URL(bid.sourceUrl).hostname.toLowerCase().replace(/^www\./, '');
    return `website:${hostname}`;
  } catch {
    return null;
  }
}

function projectedPositionFromBids(amountArs, bids) {
  return 1 + bids.filter((bid) => bid.amount >= amountArs).length;
}

function minimumTopBidArsFromBids(bids) {
  const topAmountArs = bids[0]?.amount || 0;
  return Math.max(MIN_BID_ARS, topAmountArs + BID_INCREMENT_ARS);
}

function pendingPaymentResponse(bid, reused = false) {
  return {
    bidId: bid.id,
    alias: bid.paymentAlias,
    cvu: bid.paymentCvu,
    qrData: bid.qrData,
    paymentUrl: bid.paymentUrl,
    amountArs: bid.paymentAmountArs,
    finalAmountArs: bid.amountArs,
    previousAmountArs: bid.previousAmountArs,
    expiresAt: bid.expiresAt,
    projectedPosition: null,
    reused,
  };
}

async function confirmBid(bid) {
  if (cancelledBids.has(bid.id)) return null;
  if (!pendingBids.has(bid.id)) return completedBids.get(bid.id) || store.get(bid.id);
  const normalizedTarget = bid.normalizedTarget || normalizeTarget(bid.sourceUrl);
  const metadata = await resolveTargetMetadata(normalizedTarget);
  if (cancelledBids.has(bid.id) || !pendingBids.has(bid.id)) return null;
  const confirmedBids = await getConfirmedBids();
  const existingBid = confirmedBids.find((entry) => bidIdentityKey(entry) === bid.targetKey);
  const confirmedBid = {
    id: existingBid?.id || bid.id,
    amount: bid.amountArs,
    createAt: Date.now(),
    description: metadata.description,
    name: bid.displayName,
    type: bid.type,
    imageUrl:
      bid.type === 'x'
        ? safeXImageUrl(metadata.imageUrl, bid.handle || bid.displayName)
        : metadata.imageUrl,
    sourceUrl: metadata.url,
  };
  const savedBid = await store.insert(confirmedBid);
  bid.persistedBidId = confirmedBid.id;
  bid.status = 'confirmed';
  bid.paymentStatus = 'SUCCESS';
  completedBids.set(bid.id, bid);
  pendingBids.delete(bid.id);
  return savedBid;
}

async function expireOldBids() {
  const now = Date.now();
  for (const [bidId, bid] of pendingBids) {
    if (now > bid.expiresAt) {
      pendingBids.delete(bidId);
    }
  }
  for (const [bidId, bid] of completedBids) {
    if (now > bid.expiresAt + TTL_MS) {
      completedBids.delete(bidId);
    }
  }
  for (const [bidId, expiresAt] of cancelledBids) {
    if (now > expiresAt) cancelledBids.delete(bidId);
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
  const webhookUrl = PUBLIC_URL ? `${PUBLIC_URL}/api/webhooks/talo` : null;
  if (!webhookUrl || !validHttpUrl(webhookUrl)) {
    throw new Error('Falta PUBLIC_URL con una URL HTTP(S) válida para crear pagos Talo.');
  }

  const payment = await getTalo().payments.create({
    user_id: process.env.TALO_USER_ID,
    price: { currency: 'ARS', amount: amountArs },
    external_id: externalId,
    webhook_url: webhookUrl,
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

async function refreshPendingTaloPayment(bid) {
  if (!bid.paymentId) return null;

  const verified = await getTaloPayment(bid.paymentId);
  if (verified.externalId && verified.externalId !== bid.id) {
    throw new Error('Pago Talo no coincide con la orden pendiente.');
  }

  bid.paymentStatus = verified.paymentStatus;
  if (paymentIsConfirmed(verified, bid)) await confirmBid(bid);
  return verified;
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
  return payment.paymentStatus === 'SUCCESS' && (!payment.amount || payment.amount === bid.paymentAmountArs);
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

    const bid = [...pendingBids.values()].find((entry) => entry.paymentId === paymentId || entry.id === externalId);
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
    if (pendingBids.has(bid.id) && paymentIsConfirmed(verified, bid)) {
      await confirmBid(bid);
    } else if (['EXPIRED', 'UNDERPAID', 'OVERPAID'].includes(verified.paymentStatus)) {
      bid.paymentStatus = verified.paymentStatus;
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
  res.json({
    instantAppId: INSTANT_APP_ID || null,
    mockPaymentEnabled: TALO_ENVIRONMENT === 'sandbox',
    vemetricProjectToken: VEMETRIC_PROJECT_TOKEN || null,
  });
});

app.get('/api/analytics/summary', rateLimit(30, 60_000), async (req, res) => {
  if (!VEMETRIC_API_KEY) return res.json({ enabled: false });
  try {
    const summary = await getVemetricSummary();
    return res.json({ enabled: true, provider: 'vemetric', ...summary });
  } catch (error) {
    console.error('Error consultando estadísticas de Vemetric:', error.message);
    return res.status(502).json({ enabled: false, error: 'No pudimos consultar las estadísticas.' });
  }
});

app.get('/api/leaderboard', async (req, res) => {
  try {
    ensureInstantConfigured();
    await expireOldBids();
    const allEntries = await getConfirmedBids();
    const requestedPage = Number.parseInt(req.query.page, 10);
    const page = Number.isInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;
    const total = allEntries.length;
    const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    const safePage = Math.min(page, totalPages);
    const pageStart = (safePage - 1) * PAGE_SIZE;
    const entries = allEntries.slice(pageStart, pageStart + PAGE_SIZE);
    const requestedAmountArs = Number(req.query.amountArs ?? req.query.amount);
    const topAmountArs = allEntries[0]?.amount || 0;
    res.json({
      minBidArs: MIN_BID_ARS,
      minimumTopBidArs: minimumTopBidArsFromBids(allEntries),
      topAmountArs,
      page: safePage,
      pageSize: PAGE_SIZE,
      total,
      totalPages,
      projectedPosition: Number.isFinite(requestedAmountArs)
        ? projectedPositionFromBids(requestedAmountArs, allEntries)
        : null,
      entries: entries.map((bid, index) => ({
        id: bid.id,
        position: pageStart + index + 1,
        identityType: bid.type,
        sourceUrl: bid.sourceUrl,
        displayName: bid.name,
        title: bid.name,
        description: bid.description,
        url: bid.sourceUrl,
        imageUrl: bid.imageUrl,
        amountArs: bid.amount,
        clicks: bid.clicks,
        positionAtPayment: pageStart + index + 1,
        confirmedAt: bid.createAt,
        type: bid.type,
        handle: bid.type === 'x' ? bid.name.replace(/^@/, '') : null,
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

app.get('/api/bids/lookup', rateLimit(120, 60_000), async (req, res) => {
  try {
    ensureInstantConfigured();
    const normalizedTarget = normalizeTarget(req.query.target);
    const targetKey = targetIdentityKey(normalizedTarget);
    const confirmedBids = await getConfirmedBids();
    const existingBid = confirmedBids.find((entry) => bidIdentityKey(entry) === targetKey) || null;
    const topAmountArs = confirmedBids[0]?.amount || 0;
    const minimumTopBidArs = minimumTopBidArsFromBids(confirmedBids);
    const requestedAmountArs = Number(req.query.amountArs);
    const selectedAmountArs = Number.isSafeInteger(requestedAmountArs)
      ? requestedAmountArs
      : minimumTopBidArs;
    const currentAmountArs = existingBid?.amount || 0;
    const minimumFinalAmountArs = existingBid ? currentAmountArs + BID_INCREMENT_ARS : MIN_BID_ARS;
    const paymentAmountArs = existingBid
      ? Math.max(0, selectedAmountArs - currentAmountArs)
      : Math.max(0, selectedAmountArs);
    const paymentToFirstArs = existingBid
      ? Math.max(0, minimumTopBidArs - currentAmountArs)
      : minimumTopBidArs;
    const comparisonBids = existingBid ? confirmedBids.filter((entry) => entry.id !== existingBid.id) : confirmedBids;

    return res.json({
      exists: Boolean(existingBid),
      targetKey,
      displayName: existingBid?.name || normalizedTarget.label,
      currentAmountArs,
      currentPosition: existingBid ? confirmedBids.findIndex((entry) => entry.id === existingBid.id) + 1 : null,
      topAmountArs,
      minimumTopBidArs,
      minimumFinalAmountArs,
      selectedAmountArs,
      paymentAmountArs,
      paymentToFirstArs,
      canUpdate: !existingBid || selectedAmountArs >= minimumFinalAmountArs,
      canBeFirst: selectedAmountArs >= minimumTopBidArs,
      projectedPosition: projectedPositionFromBids(selectedAmountArs, comparisonBids),
    });
  } catch (error) {
    if (error.message.includes('InstantDB no está configurado')) return res.status(503).json({ error: error.message });
    if (error.message.includes('Pegá') || error.message.includes('URL')) {
      return res.status(400).json({ error: error.message });
    }
    console.error('Error consultando target:', error.message);
    return res.status(502).json({ error: 'No pudimos consultar ese destino.' });
  }
});

app.post('/api/bids', rateLimit(BID_CREATION_RATE_LIMIT, BID_CREATION_RATE_WINDOW_MS), async (req, res) => {
  let bid;
  let paymentCreated = false;
  let targetKey = null;
  try {
    ensureInstantConfigured();
    await expireOldBids();
    const { target, amountArs: rawAmountArs, amount } = req.body || {};
    const normalizedTarget = normalizeTarget(target);
    targetKey = targetIdentityKey(normalizedTarget);
    const pendingDuplicate = [...pendingBids.values()].find((entry) => entry.targetKey === targetKey);
    if (pendingDuplicate) {
      // Una orden ya creada sigue siendo válida aunque la persona haya
      // cerrado el modal. Reutilizarla evita duplicar pagos Talo y permite
      // volver a abrir el mismo flujo durante las pruebas.
      if (pendingDuplicate.paymentId && pendingDuplicate.paymentAlias) {
        return res.status(200).json(pendingPaymentResponse(pendingDuplicate, true));
      }
      return res.status(409).json({ error: 'El pago anterior todavía se está generando. Probá de nuevo en unos segundos.' });
    }
    if (activeTargetKeys.has(targetKey)) {
      return res.status(409).json({ error: 'Ya hay un pago pendiente para este handle o website.' });
    }
    activeTargetKeys.add(targetKey);

    const confirmedBids = await getConfirmedBids();
    const existingBid = confirmedBids.find((entry) => bidIdentityKey(entry) === targetKey) || null;
    const previousAmountArs = existingBid?.amount || 0;
    const amountArs = Math.floor(Number(rawAmountArs ?? amount));
    const requiredBidArs = existingBid ? previousAmountArs + BID_INCREMENT_ARS : MIN_BID_ARS;

    if (!Number.isSafeInteger(amountArs) || amountArs < requiredBidArs || amountArs % BID_INCREMENT_ARS !== 0) {
      return res.status(400).json({
        error: existingBid
          ? `${existingBid.name} ya está en ${formatArs(previousAmountArs)}. Para subirlo, ofertá al menos ${formatArs(requiredBidArs)}.`
          : `El monto mínimo para entrar es ${formatArs(requiredBidArs)} y las pujas avanzan de a ${formatArs(BID_INCREMENT_ARS)}.`,
        requiredBidArs,
        existingAmountArs: previousAmountArs || null,
      });
    }
    if (amountArs > 1_000_000_000) return res.status(400).json({ error: 'Monto fuera de rango.' });
    const paymentAmountArs = amountArs - previousAmountArs;

    const displayName = normalizedTarget.label;
    const fallbackMetadata = targetFallbackMetadata(normalizedTarget);

    const id = crypto.randomUUID();
    bid = {
      id,
      identityType: normalizedTarget.type,
      sourceUrl: fallbackMetadata.url,
      displayName,
      imageUrl: fallbackMetadata.imageUrl,
      paymentProvider: 'talo',
      externalId: id,
      paymentAlias: null,
      paymentCvu: null,
      paymentUrl: null,
      qrData: null,
      type: normalizedTarget.type,
      handle: normalizedTarget.handle,
      title: displayName,
      description: fallbackMetadata.description,
      url: fallbackMetadata.url,
      amountArs,
      paymentAmountArs,
      previousAmountArs,
      targetKey,
      status: 'pending',
      paymentStatus: 'PENDING',
      createdAt: Date.now(),
      expiresAt: Date.now() + TTL_MS,
      paymentId: null,
      normalizedTarget,
      initialProjectedPosition: null,
      persistedBidId: existingBid?.id || null,
    };
    pendingBids.set(id, bid);

    // La creación del pago no espera metadata ni una lectura completa del
    // ranking. La metadata se resuelve sólo después de confirmar el pago.
    const paymentPromise = createTaloPayment({
      amountArs: paymentAmountArs,
      externalId: id,
      motive: existingBid
        ? `Actualización ${displayName} - diferencia ${formatArs(paymentAmountArs)} (final ${formatArs(amountArs)})`
        : `Puja ${displayName} - ${formatArs(amountArs)}`,
    }).then((payment) => {
      paymentCreated = true;
      const providerExpiresAt = payment.expiresAt && payment.expiresAt > Date.now() ? payment.expiresAt : null;
      Object.assign(bid, {
        paymentId: payment.paymentId,
        paymentAlias: payment.alias,
        paymentCvu: payment.cvu,
        paymentUrl: payment.paymentUrl,
        qrData: payment.qrData,
        paymentStatus: payment.paymentStatus,
        expiresAt: providerExpiresAt ? Math.min(bid.expiresAt, providerExpiresAt) : bid.expiresAt,
      });
      return payment;
    });
    const payment = await paymentPromise;
    return res.status(201).json(pendingPaymentResponse(bid));
  } catch (error) {
    // Las pujas pendientes viven sólo en memoria. Si Talo ya creó la orden,
    // conservamos esa entrada para que el webhook pueda confirmarla.
    if (bid && !paymentCreated) pendingBids.delete(bid.id);
    if (error.message.includes('Pegá') || error.message.includes('URL')) {
      return res.status(400).json({ error: error.message });
    }
    if (error.message.includes('InstantDB no está configurado')) {
      return res.status(503).json({ error: error.message });
    }
    console.error('Error creando puja/pago:', error.message);
    return res.status(502).json({ error: 'No pudimos generar el pago. Probá de nuevo.' });
  } finally {
    if (targetKey) activeTargetKeys.delete(targetKey);
  }
});

app.post('/api/bids/:id/click', rateLimit(BID_CLICK_RATE_LIMIT, BID_CLICK_RATE_WINDOW_MS), async (req, res) => {
  try {
    ensureInstantConfigured();
    const clicks = await store.incrementClicks(req.params.id);
    if (clicks === null) return res.status(404).json({ error: 'No existe esa puja.' });
    return res.json({ ok: true, clicks });
  } catch (error) {
    if (error.message.includes('InstantDB no está configurado')) return res.status(503).json({ error: error.message });
    console.error('Error contabilizando click de bid:', error.message);
    return res.status(502).json({ error: 'No pudimos contabilizar el click.' });
  }
});

app.post('/api/bids/:id/cancel', rateLimit(30, 60_000), (req, res) => {
  const bid = pendingBids.get(req.params.id);
  if (!bid) return res.status(204).end();

  pendingBids.delete(bid.id);
  activeTargetKeys.delete(bid.targetKey);
  cancelledBids.set(bid.id, Date.now() + TTL_MS);
  return res.status(204).end();
});

// Sólo disponible en Sandbox. Usa el faucet oficial de Talo para simular una
// transferencia entrante por el monto exacto de la orden.
app.post('/api/bids/:id/mock-payment', rateLimit(10, 60_000), async (req, res) => {
  try {
    if (TALO_ENVIRONMENT !== 'sandbox') return res.status(404).json({ error: 'Ruta no disponible fuera de Sandbox.' });
    const bid = pendingBids.get(req.params.id);
    if (!bid) return res.status(404).json({ error: 'No existe una puja pendiente.' });
    if (!bid.paymentCvu) return res.status(409).json({ error: 'La orden todavía no tiene CVU disponible.' });

    await getTalo().sandbox.simulateCvuTransfer(bid.paymentCvu, { amount: bid.paymentAmountArs });
    return res.json({ ok: true, amountArs: bid.paymentAmountArs, paymentStatus: 'PENDING' });
  } catch (error) {
    console.error('Error simulando pago Sandbox:', error.message);
    return res.status(502).json({ error: 'No pudimos simular la transferencia en Sandbox.' });
  }
});

app.get('/api/bids/:id/status', rateLimit(60, 60_000), async (req, res) => {
  try {
    ensureInstantConfigured();
    await expireOldBids();
    let bid = pendingBids.get(req.params.id) || completedBids.get(req.params.id);
    const wasPending = Boolean(bid);
    let confirmedBids = null;
    if (!bid) {
      confirmedBids = await getConfirmedBids();
      bid = confirmedBids.find((entry) => entry.id === req.params.id) || null;
    }
    if (!bid) return res.status(404).json({ error: 'No existe esa puja.' });

    let providerPayment = null;
    if (pendingBids.has(bid.id) && bid.paymentId) {
      try {
        providerPayment = await refreshPendingTaloPayment(bid);
      } catch (error) {
        // El webhook y el siguiente polling pueden completar la confirmación;
        // un fallo transitorio de Talo no debe cerrar el modal del usuario.
        console.warn(`No se pudo refrescar el pago Talo ${bid.paymentId}: ${error.message}`);
      }
    }

    const pending = pendingBids.has(bid.id);
    // La confirmación puede haber ocurrido durante el GET a Talo; en ese
    // caso necesitamos leer el ranking una sola vez con el estado final.
    if (wasPending || !confirmedBids) confirmedBids = await getConfirmedBids();
    const position = pending
      ? projectedPositionFromBids(bid.amountArs, confirmedBids)
      : confirmedBids.findIndex((entry) => entry.id === (bid.persistedBidId || bid.id)) + 1;
    if (pending && !Number.isInteger(bid.initialProjectedPosition)) {
      bid.initialProjectedPosition = position;
    }
    const topAmountArs = confirmedBids[0]?.amount || 0;
    return res.json({
      status: pending ? bid.status : 'confirmed',
      paymentStatus: pending ? bid.paymentStatus : providerPayment?.paymentStatus || 'SUCCESS',
      secondsLeft: pending ? Math.max(0, Math.floor((bid.expiresAt - Date.now()) / 1000)) : 0,
      projectedPosition: position,
      outbid: pending && position > bid.initialProjectedPosition,
      amountToBeatArs: topAmountArs + BID_INCREMENT_ARS,
    });
  } catch (error) {
    if (error.message.includes('InstantDB no está configurado')) return res.status(503).json({ error: error.message });
    console.error('Error obteniendo estado de puja:', error.message);
    return res.status(502).json({ error: 'No pudimos consultar el estado de la puja.' });
  }
});

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`🧉 puj.ar corriendo en http://localhost:${PORT}`);
  });
}

module.exports = app;
