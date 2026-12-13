import { AUTH_KEYS, HOME_URL, INDEXED_DB_NAMES, SESSION_KEYS, SITE_DOMAIN, credentialExpiry, sanitizeCredential } from './accounts.mjs';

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
    if (cookie.partitionKey !== undefined) details.partitionKey = cookie.partitionKey;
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
// the page origin's localStorage/sessionStorage/IndexedDB but not its JS objects.
// authToken is overwritten in place (never removed) so sibling tabs do not see a
// removal event and bounce themselves to the login page mid-switch.
export function applyCredentialToTab(tabId, credential) {
  return chrome.scripting.executeScript({
    target: { tabId },
    world: 'ISOLATED',
    args: [credential, LOCAL_KEYS_TO_CLEAR, SESSION_KEYS, INDEXED_DB_NAMES],
    func: (cred, localKeys, sessionKeys, dbNames) => {
      try {
        for (const key of localKeys) localStorage.removeItem(key);
        for (const key of sessionKeys) sessionStorage.removeItem(key);
        for (const name of dbNames) {
          try { indexedDB?.deleteDatabase(name); } catch { /* ignore */ }
        }
        // Write/clear companion keys BEFORE authToken so sibling tabs reacting to the
        // authToken storage event never observe a torn (new authToken + old refreshToken) state.
        if (cred.refreshToken) localStorage.setItem('refreshToken', cred.refreshToken);
        else localStorage.removeItem('refreshToken');
        if (cred.uid) localStorage.setItem('__user_id', cred.uid);
        else localStorage.removeItem('__user_id');
        localStorage.setItem('authToken', cred.accessToken);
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
    args: [AUTH_KEYS, SESSION_KEYS, INDEXED_DB_NAMES],
    func: (authKeys, sessionKeys, dbNames) => {
      try {
        for (const key of authKeys) localStorage.removeItem(key);
        for (const key of sessionKeys) sessionStorage.removeItem(key);
        for (const name of dbNames) {
          try { indexedDB?.deleteDatabase(name); } catch { /* ignore */ }
        }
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

// Only the apex origin (https://miora.design) owns the site's localStorage auth keys.
export function isPrimarySiteUrl(url) {
  if (typeof url !== 'string') return false;
  try {
    const { protocol, hostname } = new URL(url);
    return protocol === 'https:' && hostname === SITE_DOMAIN;
  } catch {
    return false;
  }
}

export async function findSiteTabs(windowId) {
  const tabs = await chrome.tabs.query({ windowId });
  return tabs.filter((tab) => isPrimarySiteUrl(tab.url) && !tab.discarded);
}

export async function findSiteTab(windowId) {
  const matches = await findSiteTabs(windowId);
  return matches.find((tab) => tab.active) ?? matches[0] ?? null;
}

async function waitForLoad(tabId, timeout = 25000) {
  const stop = Date.now() + timeout;
  while (Date.now() < stop) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) return false;
    if (tab.status === 'complete' && isPrimarySiteUrl(tab.url)) return true;
    await delay(180);
  }
  return false;
}

async function createSiteTab(windowId) {
  const tab = await chrome.tabs.create({ windowId, url: HOME_URL, active: false });
  await waitForLoad(tab.id);
  return (await chrome.tabs.get(tab.id).catch(() => null)) ?? tab;
}

// Ensures a primary miora.design tab exists in the window and is ready for injection.
// It is kept in the background so a toolbar popup does not close before the work is done.
export async function ensureSiteTab(windowId) {
  const existing = await findSiteTab(windowId);
  if (existing) {
    if (existing.status === 'loading') await waitForLoad(existing.id, 10000);
    return { tab: (await chrome.tabs.get(existing.id).catch(() => null)) ?? existing, created: false };
  }
  return { tab: await createSiteTab(windowId), created: true };
}

function waitForNavigationComplete(tabId, action, timeout = 25000) {
  if (!chrome.tabs?.onUpdated?.addListener) {
    return Promise.resolve().then(action).then(() => waitForLoad(tabId, timeout));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    let sawLoading = false;
    const cleanup = () => {
      clearTimeout(timer);
      try { chrome.tabs.onUpdated.removeListener(onUpdated); } catch { /* ignore */ }
      try { chrome.tabs.onRemoved?.removeListener(onRemoved); } catch { /* ignore */ }
    };
    const finish = (value) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };
    const onUpdated = (id, changeInfo, updatedTab) => {
      if (id !== tabId) return;
      if (changeInfo.status === 'loading') sawLoading = true;
      if (changeInfo.status === 'complete' && isPrimarySiteUrl(updatedTab?.url)) finish(true);
    };
    const onRemoved = (id) => {
      if (id === tabId) finish(false);
    };
    const timer = setTimeout(async () => {
      if (settled) return;
      const current = await chrome.tabs.get(tabId).catch(() => null);
      finish(Boolean(current && current.status === 'complete' && isPrimarySiteUrl(current.url)));
    }, timeout);

    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved?.addListener(onRemoved);

    Promise.resolve().then(action).then(async () => {
      if (settled || sawLoading) return;
      await delay(250);
      if (settled || sawLoading) return;
      const current = await chrome.tabs.get(tabId).catch(() => null);
      if (!current) finish(false);
      else if (current.status === 'complete' && isPrimarySiteUrl(current.url)) finish(true);
    }).catch((error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    });
  });
}

async function loadSite(tab) {
  const current = await chrome.tabs.get(tab.id).catch(() => null);
  return waitForNavigationComplete(tab.id, async () => {
    if (current && current.url === HOME_URL) {
      await chrome.tabs.reload(tab.id);
      await chrome.tabs.update(tab.id, { active: true });
    } else {
      await chrome.tabs.update(tab.id, { url: HOME_URL, active: true });
    }
  });
}

// Full switch: overwrite the site's login state in the tab, wipe this session's
// cookies for miora.design, write the new token cookie, then reload the site.
// Injection happens first so a failure leaves the old session untouched.
export async function switchAccount(windowId, account) {
  const credential = sanitizeCredential(account?.credential);
  if (!credential) throw new Error('该账号没有可用的登录令牌，只能复制邮箱。');
  const storeId = await storeIdForWindow(windowId);
  let { tab, created } = await ensureSiteTab(windowId);
  let injected;
  try {
    injected = await applyCredentialToTab(tab.id, credential);
  } catch (cause) {
    injected = { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
  }
  // An existing tab may have navigated away or hit an error page; retry once on a fresh tab.
  if (!injected.ok && !created) {
    tab = await createSiteTab(windowId);
    try {
      injected = await applyCredentialToTab(tab.id, credential);
    } catch (cause) {
      injected = { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
    }
  }
  if (!injected.ok) throw new Error(`写入登录状态失败：${injected.error}`);
  const removed = await clearSiteCookies(storeId);
  await setAuthCookie(storeId, credential);
  const loaded = await loadSite(tab);
  return { removed, tabId: tab.id, storeId, loaded, uid: credential.uid ?? null };
}

// Clears cookies + login state without logging a new account in.
export async function signOutOfSite(windowId) {
  const storeId = await storeIdForWindow(windowId);
  const removed = await clearSiteCookies(storeId);
  const siteTabs = await findSiteTabs(windowId);
  if (!siteTabs.length) return { removed, tabId: null };
  const primary = siteTabs.find((tab) => tab.active) ?? siteTabs[0];
  for (const tab of siteTabs) {
    try {
      await clearSiteStateInTab(tab.id);
    } catch {
      // The tab may be mid-navigation; the cookie wipe above already logged it out.
    }
    await chrome.tabs.reload(tab.id).catch(() => {});
  }
  return { removed, tabId: primary.id };
}
