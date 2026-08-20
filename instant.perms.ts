// Bids contain only public leaderboard data, so anonymous visitors can read
// them. Visitor hashes remain private and every write still goes through the
// backend Admin SDK.
export default {
  $default: {
    allow: {
      view: 'false',
      create: 'false',
      update: 'false',
      delete: 'false',
    },
  },
  bids: {
    allow: { view: 'true' },
  },
};
