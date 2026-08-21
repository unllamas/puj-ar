(() => {
  const POSTHOG_API_HOST = 'https://us.i.posthog.com';
  const pendingEvents = [];
  let trackerReady = false;

  function flushEvents() {
    if (!trackerReady || typeof window.posthog?.capture !== 'function') return;
    while (pendingEvents.length) {
      const [name, data] = pendingEvents.shift();
      window.posthog.capture(name, data);
    }
  }

  window.trackAnalyticsEvent = (name, data = {}) => {
    if (!name || typeof name !== 'string') return;
    if (trackerReady && typeof window.posthog?.capture === 'function') {
      window.posthog.capture(name, data);
      return;
    }
    if (pendingEvents.length < 25) pendingEvents.push([name, data]);
  };

  fetch('/api/config', { cache: 'no-store' })
    .then((response) => response.json())
    .then((config) => {
      const analytics = config?.analytics;
      if (!analytics?.enabled || analytics.provider !== 'posthog' || !analytics.projectApiKey) return;

      const script = document.createElement('script');
      script.async = true;
      script.src = `${POSTHOG_API_HOST}/static/array.js`;
      script.addEventListener('load', () => {
        if (typeof window.posthog?.init !== 'function') return;
        window.posthog.init(analytics.projectApiKey, {
          api_host: POSTHOG_API_HOST,
          capture_pageview: true,
          autocapture: false,
          person_profiles: 'identified_only',
        });
        trackerReady = true;
        flushEvents();
      });
      document.head.appendChild(script);
    })
    .catch(() => {
      // Analytics nunca debe bloquear la experiencia principal.
    });
})();
