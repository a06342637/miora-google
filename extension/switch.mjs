import { AUTH_KEYS, HOME_URL, SESSION_KEYS, SITE_DOMAIN, credentialExpiry } from './accounts.mjs';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function hostOf(cookie) {
  return String(cookie.domain || SITE_DOMAIN).replace(/^\./, '');
}

function cookieUrl(cookie) {
  const scheme = cookie.secure ? 'https' : 'http';
  const path = cookie.path && cookie.path.startsWith('/') ? cookie.path : '/';
  return `${scheme}://${hostOf(cookie)}${path}`;
}

// Cookie stores are per browsing session: the incognito window has its own store,
// and a spanning extension page must name it explicitly or it touches the wrong profile.
export async function storeIdForWindow(windowId) {
  const stores = await chrome.cookies.getAllCookieStores();
  const tabs = await chrome.tabs.query({ windowId }).catch(() => []);
  const owned = new Set(tabs.map((tab) => tab.id).filter((id) => Number.isInteger(id)));
  if (owned.size) {
    const match = stores.find((store) => (store.tabIds || []).some((id) => owned.has(id)));
    if (match) return match.id;
  }
  const window = await chrome.windows.get(windowId);
  if (!window.incognito) {
    const regular = stores.find((store) => store.id === '0') ?? stores.find((store) => !(store.tabIds || []).length);
    if (regular) return regular.id;
  }
  throw new Error('未找到该窗口的 Cookie 存储：无痕窗口需要先在扩展详情里打开「允许在无痕模式下运行」。');
}

// Removes every cookie for miora.design and its subdomains in one cookie store.
export async function clearSiteCookies(storeId) {
  const cookies = await chrome.cookies.getAll({ domain: SITE_DOMAIN, storeId });
  let removed = 0;
  for (const cookie of cookies) {
    const details = { url: cookieUrl(cookie), name: cookie.name };
    if (storeId !== undefined) details.storeId = storeId;
    try {
      const result = await chrome.cookies.remove(details);
      if (result) removed++;
    } catch {
      // A cookie may disappear between getAll and remove; keep clearing the rest.
    }
  }
  return removed;
}

export async function setAuthCookie(storeId, credential) {
  if (!credential?.accessToken) return null;
  const details = {
    url: HOME_URL,
    name: 'authToken',
    value: credential.accessToken,
    path: '/',
    secure: true,
    sameSite: 'lax',
  };
  if (storeId !== undefined) details.storeId = storeId;
  const info = credentialExpiry(credential);
  if (info && !info.expired) details.expirationDate = info.expiresAt;
  return chrome.cookies.set(details);
}

const LOCAL_KEYS_TO_CLEAR = AUTH_KEYS.filter((key) => key !== 'authToken' && key !== 'refreshToken');

// Rewrites the page's own login state. Runs in the ISOLATED world, which shares
// the page origin's localStorage/sessionStorage but not its JavaScript objects.
// authToken is overwritten in place (never removed) so sibling tabs do not see a
// removal event and bounce themselves to the login page mid-switch.
export function applyCredentialToTab(tabId, credential) {
  return chrome.scripting.executeScript({
    target: { tabId },
    world: 'ISOLATED',
    args: [credential, LOCAL_KEYS_TO_CLEAR, SESSION_KEYS],
    func: (cred, localKeys, sessionKeys) => {
      try {
        for (const key of localKeys) localStorage.removeItem(key);
        for (const key of sessionKeys) sessionStorage.removeItem(key);
        localStorage.setItem('authToken', cred.accessToken);
        if (cred.refreshToken) localStorage.setItem('refreshToken', cred.refreshToken);
        else localStorage.removeItem('refreshToken');
        if (cred.uid) localStorage.setItem('__user_id', cred.uid);
        else localStorage.removeItem('__user_id');
        return { ok: true, path: location.pathname };
      } catch (cause) {
        return { ok: false, error: String(cause) };
      }
    },
  }).then((results) => results?.[0]?.result ?? { ok: false, error: '注入失败' });
}

export function clearSiteStateInTab(tabId) {
  return chrome.scripting.executeScript({
    target: { tabId },
    world: 'ISOLATED',
    args: [AUTH_KEYS, SESSION_KEYS],
    func: (authKeys, sessionKeys) => {
      try {
        for (const key of authKeys) localStorage.removeItem(key);
        for (const key of sessionKeys) sessionStorage.removeItem(key);
        return { ok: true };
      } catch (cause) {
        return { ok: false, error: String(cause) };
      }
    },
  }).then((results) => results?.[0]?.result ?? { ok: false, error: '注入失败' });
}

export function isSiteUrl(url) {
  if (typeof url !== 'string') return false;
  try {
    const { protocol, hostname } = new URL(url);
    return protocol === 'https:' && (hostname === SITE_DOMAIN || hostname.endsWith(`.${SITE_DOMAIN}`));
  } catch {
    return false;
  }
}

export async function findSiteTab(windowId) {
  const tabs = await chrome.tabs.query({ windowId });
  return tabs.find((tab) => isSiteUrl(tab.url)) ?? null;
}

async function waitForLoad(tabId, timeout = 25000) {
  const stop = Date.now() + timeout;
  while (Date.now() < stop) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) return false;
    if (tab.status === 'complete' && isSiteUrl(tab.url)) return true;
    await delay(180);
  }
  return false;
}

// Ensures a miora.design tab exists in the window and is fully loaded. It is kept
// in the background so a toolbar popup does not close before the work is done.
export async function ensureSiteTab(windowId) {
  const existing = await findSiteTab(windowId);
  if (existing) return { tab: existing, created: false };
  const tab = await chrome.tabs.create({ windowId, url: HOME_URL, active: false });
  await waitForLoad(tab.id);
  return { tab: await chrome.tabs.get(tab.id), created: true };
}

async function loadSite(tab) {
  const current = await chrome.tabs.get(tab.id).catch(() => null);
  if (current && current.url === HOME_URL) {
    await chrome.tabs.reload(tab.id);
    await chrome.tabs.update(tab.id, { active: true });
  } else {
    await chrome.tabs.update(tab.id, { url: HOME_URL, active: true });
  }
  return waitForLoad(tab.id);
}

// Full switch: overwrite the site's login state in the tab, wipe this session's
// cookies for miora.design, write the new token cookie, then reload the site.
// Injection happens first so a failure leaves the old session untouched.
export async function switchAccount(windowId, account) {
  if (!account?.credential?.accessToken) throw new Error('该账号没有可用的登录令牌，只能复制邮箱。');
  const storeId = await storeIdForWindow(windowId);
  const { tab } = await ensureSiteTab(windowId);
  const injected = await applyCredentialToTab(tab.id, account.credential);
  if (!injected.ok) throw new Error(`写入登录状态失败：${injected.error}`);
  const removed = await clearSiteCookies(storeId);
  await setAuthCookie(storeId, account.credential);
  const loaded = await loadSite(tab);
  return { removed, tabId: tab.id, storeId, loaded, uid: account.credential.uid ?? null };
}

// Clears cookies + login state without logging a new account in.
export async function signOutOfSite(windowId) {
  const storeId = await storeIdForWindow(windowId);
  const removed = await clearSiteCookies(storeId);
  const existing = await findSiteTab(windowId);
  if (!existing) return { removed, tabId: null };
  try {
    await clearSiteStateInTab(existing.id);
  } catch {
    // The tab may be mid-navigation; the cookie wipe above already logged it out.
  }
  await chrome.tabs.reload(existing.id).catch(() => {});
  return { removed, tabId: existing.id };
}
