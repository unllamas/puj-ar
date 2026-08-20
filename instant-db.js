const { init, id } = require('@instantdb/admin');

const appId = String(process.env.INSTANT_APP_ID || '').trim();
const adminToken = String(process.env.INSTANT_APP_ADMIN_TOKEN || '').trim();
let db;

function isInstantConfigured() {
  return Boolean(appId && adminToken);
}

function instantConfigError() {
  return new Error('InstantDB no está configurado. Completá INSTANT_APP_ID e INSTANT_APP_ADMIN_TOKEN.');
}

function getDb() {
  if (!isInstantConfigured()) throw instantConfigError();
  if (!db) db = init({ appId, adminToken });
  return db;
}

async function queryBids(where) {
  const query = where ? { bids: { $: { where } } } : { bids: {} };
  const result = await getDb().query(query);
  return result?.bids || [];
}

async function findBid(bidId) {
  return (await queryBids({ id: bidId }))[0] || null;
}

function bidFields(bid) {
  const fields = {
    amount: bid.amount,
    createAt: bid.createAt,
    description: bid.description,
    name: bid.name,
    type: bid.type,
    sourceUrl: bid.sourceUrl,
  };
  if (bid.imageUrl) fields.imageUrl = bid.imageUrl;
  return fields;
}

function xAvatarFallbackUrl(name) {
  const handle = String(name || '').replace(/^@/, '').trim();
  return /^[A-Za-z0-9_]{1,15}$/.test(handle) ? `https://unavatar.io/x/${encodeURIComponent(handle)}` : null;
}

function normalizeStoredImage(record) {
  const imageUrl = record.imageUrl || null;
  if (record.type !== 'x' || !imageUrl) return imageUrl;
  if (/pbs\.twimg\.com\/(?:profile_banners|media|card_img)\//i.test(imageUrl)) {
    return xAvatarFallbackUrl(record.name);
  }
  return imageUrl;
}

function hydrateBid(record) {
  if (!record) return null;
  return {
    id: record.id,
    amount: Number(record.amount),
    createAt: Number(record.createAt),
    description: record.description,
    name: record.name,
    type: record.type,
    imageUrl: normalizeStoredImage(record),
    sourceUrl: record.sourceUrl,
  };
}

const bidsStore = {
  async list() {
    return (await queryBids()).map(hydrateBid);
  },
  async get(bidId) {
    return hydrateBid(await findBid(bidId));
  },
  async insert(bid) {
    const entityId = bid.id || id();
    await getDb().transact(getDb().tx.bids[entityId].update(bidFields(bid)));
    return { ...bid, id: entityId };
  },
};

module.exports = {
  appId,
  bidsStore,
  getDb,
  instantConfigError,
  isInstantConfigured,
};
