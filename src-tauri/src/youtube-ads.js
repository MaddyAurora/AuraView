// Second layer behind the native response filter: a full page load (an entered
// link, reload or new tab) carries its ad schedule inside the document. Remove it
// before the player reads it, even if the native rewrite could not run in time.
(() => {
  if (!/(^|\.)youtube(?:-nocookie)?\.com$/i.test(location.hostname || '')) return;
  const keys = ['adPlacements', 'playerAds', 'adSlots', 'adBreakHeartbeatParams'];
  const strip = (response) => {
    if (response && typeof response === 'object') {
      for (const key of keys) { try { delete response[key]; } catch { /* Frozen by the page. */ } }
    }
    return response;
  };
  try {
    let value = strip(window.ytInitialPlayerResponse);
    Object.defineProperty(window, 'ytInitialPlayerResponse', {
      configurable: true, enumerable: true, get: () => value, set: (next) => { value = strip(next); },
    });
  } catch { /* The native filter still applies. */ }
})();
