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

function hydrateBid(record) {
  if (!record) return null;
  return {
    id: record.id,
    amount: Number(record.amount),
    createAt: Number(record.createAt),
    description: record.description,
    name: record.name,
    type: record.type,
    imageUrl: record.imageUrl || null,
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

const visitsStore = {
  async upsert(visitorKey, visitedAt, path) {
    const result = await getDb().query({ visits: { $: { where: { visitorKey } } } });
    const existing = result?.visits?.[0];
    const entityId = existing?.id || id();
    await getDb().transact(
      getDb().tx.visits[entityId].update({
        visitorKey,
        lastSeenAt: visitedAt,
        path: path || '/',
      }),
    );
    return { id: entityId, visitorKey, lastSeenAt: visitedAt, path: path || '/' };
  },
  async list() {
    const result = await getDb().query({ visits: {} });
    return result?.visits || [];
  },
  async remove(visitorKey) {
    const result = await getDb().query({ visits: { $: { where: { visitorKey } } } });
    const existing = result?.visits?.[0];
    if (!existing) return false;
    await getDb().transact(getDb().tx.visits[existing.id].delete());
    return true;
  },
};

module.exports = {
  appId,
  bidsStore,
  getDb,
  instantConfigError,
  isInstantConfigured,
  visitsStore,
};
