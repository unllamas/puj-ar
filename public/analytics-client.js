(() => {
  window.va = window.va || function (...args) {
    (window.vaq = window.vaq || []).push(args);
  };

  window.trackAnalyticsEvent = (name, data = {}) => {
    if (!name || typeof name !== 'string') return;
    window.va('event', { name, data });
  };

  const script = document.createElement('script');
  script.defer = true;
  script.src = '/_vercel/insights/script.js';
  document.head.appendChild(script);
})();
