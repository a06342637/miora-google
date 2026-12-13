// 1. Suppress the site's false-positive "登录已过期，请重新登录" toast when an imported
//    access token has no refresh token and its JWT `iat` is from a previous calendar day
//    (the access token itself is still valid for days; genuinely expired tokens still
//    redirect to /login).
// 2. When an imported account *does* include a refresh token, the site rotates both
//    `authToken` and `refreshToken` in localStorage on silent refresh. Report rotated
//    credentials back to the extension service worker so subsequent switches use the
//    latest token pair instead of a revoked one.
(() => {
  const EXPIRY_MARGIN_MS = 60 * 1000;
  const NEEDLES = ['登录已过期', 'Session expired', 'sessionExpired'];
  const decoder = typeof TextDecoder === 'function' ? new TextDecoder() : null;
  let cached = { token: null, payload: null, alive: false, at: 0 };
  let lastSynced = { accessToken: null, refreshToken: null };

  const decodePayload = (token) => {
    if (typeof token !== 'string') return null;
    const part = token.split('.')[1];
    if (!part) return null;
    try {
      const base64 = part.replace(/-/g, '+').replace(/_/g, '/');
      const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
      const raw = atob(padded);
      const text = decoder
        ? decoder.decode(Uint8Array.from(raw, (char) => char.charCodeAt(0)))
        : raw;
      const payload = JSON.parse(text);
      return payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : null;
    } catch {
      return null;
    }
  };

  const inspectToken = () => {
    let token = null;
    try { token = localStorage.getItem('authToken'); } catch { return { token: null, payload: null, alive: false }; }
    if (!token) return { token: null, payload: null, alive: false };
    const now = Date.now();
    if (cached.token === token && now - cached.at < 5000) return cached;
    const payload = decodePayload(token);
    const alive = typeof payload?.exp === 'number' && payload.exp * 1000 - now > EXPIRY_MARGIN_MS;
    cached = { token, payload, alive, at: now };
    return cached;
  };

  const shouldSuppressToast = () => {
    if (!inspectToken().alive) return false;
    // Only suppress the false-positive daily refresh toast when no refresh token is stored.
    // If a refresh token *is* present and the toast still appears, refresh genuinely failed.
    try {
      return !localStorage.getItem('refreshToken');
    } catch {
      return false;
    }
  };

  let syncInFlightSince = 0;

  const syncCredential = () => {
    if (location.hostname !== 'miora.design') return;
    if (syncInFlightSince && Date.now() - syncInFlightSince < 10000) return;
    const { token, payload, alive } = inspectToken();
    if (!token || !alive || !payload?.sub) return;
    let refreshToken = null;
    try { refreshToken = localStorage.getItem('refreshToken'); } catch { return; }
    if (!refreshToken) return;
    if (lastSynced.accessToken === token && lastSynced.refreshToken === refreshToken) return;
    const credential = {
      accessToken: token,
      refreshToken,
      uid: String(payload.sub),
      expiresAt: Math.floor(payload.exp),
    };
    syncInFlightSince = Date.now();
    try {
      chrome.runtime?.sendMessage({ type: 'miora:sync-credential', credential }, (reply) => {
        syncInFlightSince = 0;
        if (chrome.runtime?.lastError) return;
        if (reply?.ok && !reply.deferred) {
          lastSynced = { accessToken: token, refreshToken };
        } else if (reply?.deferred) {
          setTimeout(syncCredential, 2000);
        }
      });
    } catch {
      syncInFlightSince = 0;
      // Extension context may be invalidated after an extension reload; ignore.
    }
  };

  const matches = (element) => {
    const text = element.textContent || '';
    return NEEDLES.some((needle) => text.includes(needle));
  };

  const sweep = (root = document) => {
    if (!root || !shouldSuppressToast()) return;
    if (root.nodeType === 1 && root.tagName === 'LI' && matches(root)) { root.remove(); return; }
    for (const item of root.querySelectorAll?.('li[data-sonner-toast], li, [data-title], [data-content]') ?? []) {
      if (!item.isConnected) continue;
      if (matches(item)) (item.closest('li') ?? item).remove();
    }
  };

  const observe = () => {
    const observer = new MutationObserver((mutations) => {
      if (!shouldSuppressToast()) return;
      for (const mutation of mutations) {
        for (const node of mutation.addedNodes) {
          if (node.nodeType !== 1) continue;
          const target = node.tagName === 'LI' ? node : node.closest?.('li') ?? node;
          if (matches(target) && target.tagName === 'LI') target.remove();
          else if (node.childElementCount) sweep(node);
        }
      }
    });
    observer.observe(document, { childList: true, subtree: true });
    sweep(document);
  };

  let syncTimer = null;
  const scheduleSync = (delayMs = 300) => {
    if (syncTimer) clearTimeout(syncTimer);
    syncTimer = setTimeout(() => {
      syncTimer = null;
      syncCredential();
    }, delayMs);
  };

  const boot = () => {
    try { observe(); } catch { /* ignore */ }
    // The toast can be raised a few seconds after hydration; sweep once more.
    setTimeout(() => sweep(document), 3000);
    setTimeout(() => sweep(document), 8000);
    // Capture credentials rotated by the site's silent refresh after boot.
    setTimeout(syncCredential, 1000);
    setTimeout(syncCredential, 3000);
    setTimeout(syncCredential, 8000);
    setTimeout(syncCredential, 15000);
    setInterval(syncCredential, 60000);
    window.addEventListener('storage', (event) => {
      if (event.key === 'authToken' || event.key === 'refreshToken') {
        cached.at = 0;
        if (event.key === 'authToken' && event.newValue !== lastSynced.accessToken) {
          lastSynced = { accessToken: null, refreshToken: null };
        }
        // Debounce so sibling tabs observe a settled (refreshToken + authToken) pair.
        scheduleSync(300);
      }
    });
    window.addEventListener('pagehide', syncCredential);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        scheduleSync(2000);
      } else {
        syncCredential();
      }
    });
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
  else boot();
})();
