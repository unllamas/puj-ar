(() => {
  const pendingEvents = [];
  window.trackAnalyticsEvent = (name, data = {}) => {
    if (!name || typeof name !== 'string') return;
    if (window.umami?.track) {
      window.umami.track(name, data);
      return;
    }
    pendingEvents.push({ name, data });
  };

  fetch('/api/config', { cache: 'no-store' })
    .then((response) => (response.ok ? response.json() : null))
    .then((config) => {
      if (!config?.umamiWebsiteId) return;
      const script = document.createElement('script');
      script.defer = true;
      script.src = 'https://cloud.umami.is/script.js';
      script.dataset.websiteId = config.umamiWebsiteId;
      script.onload = () => {
        pendingEvents.splice(0).forEach(({ name, data }) => window.umami?.track(name, data));
      };
      document.head.appendChild(script);
    })
    .catch(() => {});
})();
