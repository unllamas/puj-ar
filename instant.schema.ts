import { i } from '@instantdb/core';

// The public entities intentionally contain only display data. Payment
// credentials and visitor hashes live in private entities written by the
// backend through @instantdb/admin.
const schema = i.schema({
  entities: {
    targets: i.entity({
      targetKey: i.string().unique().indexed(),
      identityType: i.string().indexed(),
      handle: i.string().optional().indexed(),
      sourceUrl: i.string(),
      displayName: i.string(),
      description: i.string(),
      imageUrl: i.string().optional(),
      createdAt: i.number().indexed(),
      updatedAt: i.number().indexed(),
    }),

    bids: i.entity({
      bidKey: i.string().unique().indexed(),
      targetKey: i.string().indexed(),
      identityType: i.string().indexed(),
      handle: i.string().optional().indexed(),
      sourceUrl: i.string(),
      displayName: i.string(),
      description: i.string(),
      imageUrl: i.string().optional(),
      amountUsd: i.number().indexed(),
      amountUsdCents: i.number(),
      usdArsRate: i.number(),
      paymentProvider: i.string(),
      externalId: i.string().unique().indexed(),
      paymentId: i.string().optional().indexed(),
      paymentAlias: i.string().optional(),
      paymentCvu: i.string().optional(),
      paymentUrl: i.string().optional(),
      qrData: i.string().optional(),
      takeoverStartedAt: i.number().optional(),
      initialProjectedPosition: i.number(),
      positionAtPayment: i.number().optional(),
      position: i.number().optional(),
      visits24hAtPayment: i.number().optional(),
      createdAt: i.number().indexed(),
      confirmedAt: i.number().optional().indexed(),
      expiresAt: i.number().indexed(),
      status: i.string().indexed(),
      paymentStatus: i.string().indexed(),
    }),

    // Safe, read-only projection consumed by the browser for live updates.
    // It never contains Talo alias/CVU/QR data.
    leaderboardEntries: i.entity({
      bidKey: i.string().unique().indexed(),
      identityType: i.string().indexed(),
      handle: i.string().optional().indexed(),
      sourceUrl: i.string(),
      displayName: i.string(),
      description: i.string(),
      imageUrl: i.string().optional(),
      amountUsd: i.number().indexed(),
      amountUsdCents: i.number(),
      positionAtPayment: i.number(),
      visits24hAtPayment: i.number().optional(),
      confirmedAt: i.number().indexed(),
      status: i.string().indexed(),
    }),

    // One row per anonymous visitor hash. This is intentionally private; the
    // aggregate is exposed through the public leaderboard API instead.
    visits: i.entity({
      visitorKey: i.string().unique().indexed(),
      lastSeenAt: i.number().indexed(),
      path: i.string(),
    }),
  },
});

export default schema;
