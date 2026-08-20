const VISIT_WINDOW_MS = 24 * 60 * 60 * 1000;
const UMAMI_API_BASE_URL = 'https://api.umami.is/v1';
const websiteId = String(process.env.UMAMI_WEBSITE_ID || '').trim();
const apiKey = String(process.env.UMAMI_API_KEY || '').trim();
const cacheMs = 30_000;

let cache = { visitors24h: null, updatedAt: null, fetchedAt: 0 };
let inFlight;

function isTrackerConfigured() {
  return Boolean(websiteId);
}

function isApiConfigured() {
  return Boolean(websiteId && apiKey);
}

function getClientConfig() {
  return {
    enabled: isTrackerConfigured(),
    websiteId: isTrackerConfigured() ? websiteId : null,
    trackerUrl: isTrackerConfigured() ? 'https://cloud.umami.is/script.js' : null,
  };
}

function getCachedSummary() {
  if (!cache.fetchedAt || Date.now() - cache.fetchedAt >= cacheMs) return null;
  return { visitors24h: cache.visitors24h, updatedAt: cache.updatedAt };
}

async function fetchSummary() {
  if (!isApiConfigured()) return null;

  const endAt = Date.now();
  const startAt = endAt - VISIT_WINDOW_MS;
  const url = new URL(`${UMAMI_API_BASE_URL}/websites/${encodeURIComponent(websiteId)}/stats`);
  url.searchParams.set('startAt', String(startAt));
  url.searchParams.set('endAt', String(endAt));

  const response = await fetch(url, {
    headers: {
      accept: 'application/json',
      authorization: `Bearer ${apiKey}`,
    },
  });
  if (!response.ok) throw new Error(`Umami respondió ${response.status}.`);

  const payload = await response.json();
  const data = payload?.data || payload;
  const visitors24h = Number(data?.visitors);
  if (!Number.isFinite(visitors24h) || visitors24h < 0) {
    throw new Error('Umami devolvió una cantidad de visitantes inválida.');
  }

  cache = {
    visitors24h: Math.floor(visitors24h),
    updatedAt: new Date().toISOString(),
    fetchedAt: Date.now(),
  };
  return { visitors24h: cache.visitors24h, updatedAt: cache.updatedAt };
}

async function getVisitors24h() {
  const cached = getCachedSummary();
  if (cached) return cached;
  if (!isApiConfigured()) return null;
  if (inFlight) return inFlight;

  inFlight = fetchSummary()
    .catch((error) => {
      if (cache.visitors24h !== null) {
        console.warn(`No se pudo actualizar Umami; usamos el último valor conocido: ${error.message}`);
        return { visitors24h: cache.visitors24h, updatedAt: cache.updatedAt };
      }
      console.warn(`No se pudo consultar Umami: ${error.message}`);
      return null;
    })
    .finally(() => {
      inFlight = null;
    });

  return inFlight;
}

module.exports = { getClientConfig, getVisitors24h };
