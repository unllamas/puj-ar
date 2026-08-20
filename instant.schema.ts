import { i } from '@instantdb/core';

const schema = i.schema({
  entities: {
    // A bid is created only after the payment is confirmed. The implicit
    // InstantDB entity id is the bid id used by the application.
    bids: i.entity({
      amount: i.number().indexed(),
      createAt: i.number().indexed(),
      description: i.string(),
      name: i.string().indexed(),
      type: i.string().indexed(),
      imageUrl: i.string().optional(),
      sourceUrl: i.string(),
    }),

    // One row per anonymous visitor hash, used only for the 24h aggregate.
    visits: i.entity({
      visitorKey: i.string().unique().indexed(),
      lastSeenAt: i.number().indexed(),
      path: i.string(),
    }),
  },
});

export default schema;
