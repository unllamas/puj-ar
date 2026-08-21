(() => {
  const pendingEvents = [];

  function sendEvent(name, data = {}) {
    if (!name || typeof name !== 'string') return;
    if (typeof window.vmtrc === 'function') {
      Promise.resolve(window.vmtrc('trackEvent', name, { eventData: data })).catch(() => {});
      return;
    }
    pendingEvents.push({ name, data });
  }

  window.trackAnalyticsEvent = sendEvent;

  fetch('/api/config', { cache: 'no-store' })
    .then((response) => (response.ok ? response.json() : null))
    .then((config) => {
      if (!config?.vemetricProjectToken) return;

      window.vmtrcq = window.vmtrcq || [];
      window.vmtrc =
        window.vmtrc || function (...args) {
          window.vmtrcq.push(args);
        };

      const script = document.createElement('script');
      script.defer = true;
      script.id = 'vmtrc-scr';
      script.src = 'https://cdn.vemetric.com/main.js';
      script.dataset.token = config.vemetricProjectToken;
      script.dataset.trackPageViews = 'true';
      script.dataset.trackOutboundLinks = 'true';
      script.onload = () => {
        pendingEvents.splice(0).forEach(({ name, data }) => sendEvent(name, data));
      };
      document.head.appendChild(script);
    })
    .catch(() => {});
})();
