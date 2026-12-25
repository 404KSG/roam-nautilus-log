// Desk alone may use hash navigation when Roam rejects its normal open API
// because the shared mutation quota is exhausted.
export async function openDeskMainWindow(uid, { host, open, isActive = () => true }) {
  const provider = host?.roamAlphaAPI;
  const graph = provider?.graph?.name;
  const location = host?.location;
  const hash = location?.hash;
  const pathname = location?.pathname, search = location?.search;
  const route = typeof hash === 'string' && hash.match(/^#\/(app|offline)\/([^/?#]+)(?:[/?#]|$)/);
  let routeGraph = '';
  try { routeGraph = route ? decodeURIComponent(route[2]) : ''; } catch (_) { /* invalid route */ }
  let routeChanged = false;
  const onRouteChange = () => { routeChanged = true; };
  host?.addEventListener?.('hashchange', onRouteChange);
  host?.addEventListener?.('popstate', onRouteChange);
  try {
    await open(uid);
  } catch (error) {
    const message = typeof error?.message === 'string' ? error.message : '';
    const rateLimit = /(?:^|\b)roamAlphaApi maximum mutation rate limit exceeded: 1500 per 60000 milliseconds(?:\b|$)/.test(message);
    if (!rateLimit || !provider || typeof graph !== 'string' || !graph || !route || routeGraph !== graph
      || typeof uid !== 'string' || !/^[A-Za-z0-9_-]+$/.test(uid)
      || routeChanged || location !== host.location || location.hash !== hash
      || location.pathname !== pathname || location.search !== search
      || host.roamAlphaAPI !== provider || provider.graph?.name !== graph || !isActive()) throw error;
    location.hash = `#/${route[1]}/${encodeURIComponent(graph)}/page/${uid}`;
  } finally {
    host?.removeEventListener?.('hashchange', onRouteChange);
    host?.removeEventListener?.('popstate', onRouteChange);
  }
}
