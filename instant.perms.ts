// Public reads are limited to the profile/website metadata and the safe
// leaderboard projection. All writes go through the backend admin token.
// Raw visitor hashes and payment details are never exposed to anonymous users.
export default {
  $default: {
    allow: {
      view: 'false',
      create: 'false',
      update: 'false',
      delete: 'false',
    },
  },
  targets: {
    allow: { view: 'true' },
  },
  leaderboardEntries: {
    allow: { view: 'true' },
  },
};
