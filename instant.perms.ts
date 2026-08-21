// Bids contain only public leaderboard data, so anonymous visitors can read
// them. Analytics data lives in Vercel Web Analytics and never enters InstantDB.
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
