(() => {
  const pendingEvents = [];
  let trackerReady = false;

  function flushEvents() {
    if (!trackerReady || !window.umami?.track) return;
    while (pendingEvents.length) {
      const [name, data] = pendingEvents.shift();
      window.umami.track(name, data);
    }
  }

  window.trackUmamiEvent = (name, data = {}) => {
    if (!name || typeof name !== 'string') return;
    if (trackerReady && window.umami?.track) {
      window.umami.track(name, data);
      return;
    }
    if (pendingEvents.length < 25) pendingEvents.push([name, data]);
  };

  fetch('/api/config', { cache: 'no-store' })
    .then((response) => response.json())
    .then((config) => {
      const umami = config?.umami;
      if (!umami?.enabled || !umami.websiteId || !umami.trackerUrl) return;

      const script = document.createElement('script');
      script.defer = true;
      script.src = umami.trackerUrl;
      script.dataset.websiteId = umami.websiteId;
      script.dataset.doNotTrack = 'true';
      script.dataset.excludeSearch = 'true';
      script.dataset.excludeHash = 'true';
      script.addEventListener('load', () => {
        trackerReady = true;
        flushEvents();
      });
      document.head.appendChild(script);
    })
    .catch(() => {
      // Analytics nunca debe bloquear la experiencia principal.
    });
})();
