const projectApiKey = String(process.env.POSTHOG_KEY || '').trim();

function getClientConfig() {
  const enabled = /^phc_[^\s]+$/i.test(projectApiKey);
  return {
    enabled,
    provider: 'posthog',
    projectApiKey: enabled ? projectApiKey : null,
  };
}

module.exports = { getClientConfig };
