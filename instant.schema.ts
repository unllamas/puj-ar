import { i } from '@instantdb/core';

const schema = i.schema({
  entities: {
    // A bid is created only after the payment is confirmed. The implicit
    // InstantDB entity id is the bid id used by the application.
    bids: i.entity({
      // Confirmed bid amount in Argentine pesos (ARS).
      amount: i.number().indexed(),
      createAt: i.number().indexed(),
      description: i.string(),
      name: i.string().indexed(),
      type: i.string().indexed(),
      imageUrl: i.string().optional(),
      sourceUrl: i.string(),
    }),
  },
});

export default schema;
