// The site's auth guard refreshes the access token once per local calendar day
// (frontend-common-vendor `Ui()` compares the JWT `iat` day with today). An imported
// key has no refresh token, so that silent refresh immediately reports
// "登录已过期，请重新登录" as a non-dismissible toast even though the access token is
// still valid for days. Hide only that toast while the stored token has not expired;
// a genuinely expired token still redirects to /login, so nothing real is masked.
(() => {
  const EXPIRY_MARGIN_MS = 60 * 1000;
  const NEEDLES = ['登录已过期', 'Session expired', 'sessionExpired'];
  let cached = { token: null, alive: false, at: 0 };

  const tokenAlive = () => {
    let token = null;
    try { token = localStorage.getItem('authToken'); } catch { return false; }
    if (!token) return false;
    const now = Date.now();
    if (cached.token === token && now - cached.at < 5000) return cached.alive;
    let alive = false;
    const part = token.split('.')[1];
    if (part) {
      try {
        const base64 = part.replace(/-/g, '+').replace(/_/g, '/');
        const payload = JSON.parse(atob(base64 + '='.repeat((4 - (base64.length % 4)) % 4)));
        alive = typeof payload.exp === 'number' && payload.exp * 1000 - now > EXPIRY_MARGIN_MS;
      } catch { alive = false; }
    }
    cached = { token, alive, at: now };
    return alive;
  };

  const matches = (element) => {
    const text = element.textContent || '';
    return NEEDLES.some((needle) => text.includes(needle));
  };

  const sweep = (root) => {
    if (!tokenAlive()) return;
    if (root.nodeType === 1 && root.tagName === 'LI' && matches(root)) { root.remove(); return; }
    for (const item of root.querySelectorAll?.('li[data-sonner-toast], li, [data-title], [data-content]') ?? []) {
      if (!item.isConnected) continue;
      if (matches(item)) (item.closest('li') ?? item).remove();
    }
  };

  const observe = () => {
    const observer = new MutationObserver((mutations) => {
      if (!tokenAlive()) return;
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

  const boot = () => {
    try { observe(); } catch { /* ignore */ }
    // The toast can be raised a few seconds after hydration; sweep once more.
    setTimeout(sweep, 3000);
    setTimeout(sweep, 8000);
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
  else boot();
})();
