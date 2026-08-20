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

function withOptional(fields, key, value) {
  if (value !== undefined && value !== null && value !== '') fields[key] = value;
  return fields;
}

async function queryEntity(entity, where) {
  const query = where
    ? { [entity]: { $: { where } } }
    : { [entity]: {} };
  const result = await getDb().query(query);
  return result?.[entity] || [];
}

async function findBy(entity, key, value) {
  const records = await queryEntity(entity, { [key]: value });
  return records[0] || null;
}

async function upsertBy(entity, key, value, fields) {
  const existing = await findBy(entity, key, value);
  const entityId = existing?.id || id();
  await getDb().transact(getDb().tx[entity][entityId].update(fields));
  return { id: entityId, ...fields };
}

async function removeBy(entity, key, value) {
  const existing = await findBy(entity, key, value);
  if (!existing) return false;
  await getDb().transact(getDb().tx[entity][existing.id].delete());
  return true;
}

function targetFields(target) {
  const fields = {
    targetKey: target.targetKey,
    identityType: target.identityType,
    sourceUrl: target.sourceUrl,
    displayName: target.displayName,
    description: target.description,
    createdAt: target.createdAt,
    updatedAt: target.updatedAt,
  };
  withOptional(fields, 'handle', target.handle);
  withOptional(fields, 'imageUrl', target.imageUrl);
  return fields;
}

function bidFields(bid) {
  const fields = {
    bidKey: bid.id,
    targetKey: bid.targetKey,
    identityType: bid.identityType || bid.type,
    sourceUrl: bid.sourceUrl || bid.url,
    displayName: bid.displayName || bid.title,
    description: bid.description,
    amountUsd: bid.amountUsd,
    amountUsdCents: bid.amountUsdCents || bid.amountUsd * 100,
    usdArsRate: bid.usdArsRate,
    paymentProvider: bid.paymentProvider || 'talo',
    externalId: bid.externalId || bid.id,
    initialProjectedPosition: bid.initialProjectedPosition,
    createdAt: bid.createdAt,
    expiresAt: bid.expiresAt,
    status: bid.status,
    paymentStatus: bid.paymentStatus,
  };
  withOptional(fields, 'handle', bid.handle);
  withOptional(fields, 'imageUrl', bid.imageUrl);
  withOptional(fields, 'paymentId', bid.paymentId);
  withOptional(fields, 'paymentAlias', bid.paymentAlias);
  withOptional(fields, 'paymentCvu', bid.paymentCvu);
  withOptional(fields, 'paymentUrl', bid.paymentUrl);
  withOptional(fields, 'qrData', bid.qrData);
  withOptional(fields, 'takeoverStartedAt', bid.takeoverStartedAt);
  withOptional(fields, 'positionAtPayment', bid.positionAtPayment);
  withOptional(fields, 'position', bid.position);
  withOptional(fields, 'visits24hAtPayment', bid.visits24hAtPayment);
  withOptional(fields, 'confirmedAt', bid.confirmedAt);
  return fields;
}

function hydrateBid(record) {
  if (!record) return null;
  const bid = { ...record };
  delete bid.id;
  bid.id = bid.bidKey;
  bid.type = bid.identityType;
  bid.title = bid.displayName;
  bid.url = bid.sourceUrl;
  // amountArs is deliberately not persisted. Reconstruct it from the USD
  // offer and the USD/ARS rate captured at payment creation time.
  bid.amountArs = Math.max(1, Math.round(bid.amountUsd * bid.usdArsRate));
  return bid;
}

const bidsStore = {
  async list() {
    return (await queryEntity('bids')).map(hydrateBid);
  },
  async get(bidId) {
    return hydrateBid(await findBy('bids', 'bidKey', bidId));
  },
  async insert(bid) {
    await upsertBy('bids', 'bidKey', bid.id, bidFields(bid));
    return bid;
  },
  async update(bidId, changes) {
    const current = await this.get(bidId);
    if (!current) return null;
    const updated = { ...current, ...changes };
    await upsertBy('bids', 'bidKey', bidId, bidFields(updated));
    return updated;
  },
  async remove(bidId) {
    return removeBy('bids', 'bidKey', bidId);
  },
};

const targetsStore = {
  async upsert(target) {
    return upsertBy('targets', 'targetKey', target.targetKey, targetFields(target));
  },
};

function leaderboardFields(bid) {
  const fields = {
    bidKey: bid.id,
    identityType: bid.identityType || bid.type,
    sourceUrl: bid.sourceUrl || bid.url,
    displayName: bid.displayName || bid.title,
    description: bid.description,
    amountUsd: bid.amountUsd,
    amountUsdCents: bid.amountUsdCents || bid.amountUsd * 100,
    positionAtPayment: bid.positionAtPayment,
    confirmedAt: bid.confirmedAt,
    status: 'confirmed',
  };
  withOptional(fields, 'handle', bid.handle);
  withOptional(fields, 'imageUrl', bid.imageUrl);
  withOptional(fields, 'visits24hAtPayment', bid.visits24hAtPayment);
  return fields;
}

const leaderboardStore = {
  async upsert(bid) {
    return upsertBy('leaderboardEntries', 'bidKey', bid.id, leaderboardFields(bid));
  },
  async remove(bidId) {
    return removeBy('leaderboardEntries', 'bidKey', bidId);
  },
};

const visitsStore = {
  async upsert(visitorKey, visitedAt, path) {
    return upsertBy('visits', 'visitorKey', visitorKey, {
      visitorKey,
      lastSeenAt: visitedAt,
      path: path || '/',
    });
  },
  async list() {
    return queryEntity('visits');
  },
  async remove(visitorKey) {
    return removeBy('visits', 'visitorKey', visitorKey);
  },
};

module.exports = {
  appId,
  bidsStore,
  getDb,
  instantConfigError,
  isInstantConfigured,
  leaderboardStore,
  targetsStore,
  visitsStore,
};
