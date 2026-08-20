// The vanilla page keeps its visual stack on CDN. InstantDB is loaded as an
// ESM module only when the server exposes a public app id; no admin secret
// ever reaches this file.
(async () => {
  try {
    const response = await fetch('/api/config', { cache: 'no-store' });
    const config = await response.json();
    if (!config.instantAppId) return;

    const { init } = await import('https://esm.sh/@instantdb/core@1.0.65');
    const db = init({ appId: config.instantAppId });
    window.instantDb = db;
    window.dispatchEvent(new CustomEvent('instant-ready', { detail: { db } }));

    // Bids are the source of truth. The API remains responsible for
    // pagination and ranking calculations; this subscription only makes the
    // board refresh quickly after a confirmed payment.
    db.subscribeQuery({ bids: {} }, (payload) => {
      if (payload.type === 'ok') window.dispatchEvent(new Event('instant-leaderboard-change'));
    });
  } catch (error) {
    console.warn('InstantDB no está disponible en el navegador:', error);
  }
})();
