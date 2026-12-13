import test from 'node:test';
import assert from 'node:assert/strict';

const HOME = 'https://miora.design/';
const LOCAL_KEYS = ['__user_id', '__user_traits', 'user', 'team', 'org'];
const AUTH_KEYS = ['authToken', 'refreshToken', '__user_id', '__user_traits', 'user', 'team', 'org'];
const SESSION_KEYS = ['miora_active_subject'];
const INDEXED_DBS = ['miora-session-cache'];

const b64url = (value) => Buffer.from(JSON.stringify(value)).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const token = `${b64url({ alg: 'RS256' })}.${b64url({ sub: '752959194138040', exp: 1797319128 })}.c2lnbmF0dXJlc2lnbmF0dXJl`;
const credential = { accessToken: token, uid: '752959194138040', expiresAt: 1797319128 };

function fakeChrome(options = {}) {
  const calls = { removed: [], sets: [], scripts: [], updates: [], reloads: [], created: [], order: [] };
  const cookies = options.cookies ?? [
    { name: 'authToken', domain: '.miora.design', path: '/', secure: true, storeId: '0' },
    { name: 'i18nextLng', domain: 'miora.design', path: '/', secure: true, storeId: '0' },
    { name: 'elsewhere', domain: '.example.com', path: '/', secure: true, storeId: '0' },
  ];
  const tabs = options.tabs ?? [];
  const chrome = {
    cookies: {
      getAllCookieStores: async () => options.stores ?? [{ id: '0', tabIds: tabs.map((tab) => tab.id) }],
      getAll: async (filter) => cookies.filter((cookie) => (!filter.domain || cookie.domain.endsWith(filter.domain)) && (!filter.storeId || cookie.storeId === filter.storeId)),
      remove: async (details) => {
        calls.removed.push(details);
        calls.order.push('cookie-remove');
        return details.name === 'elsewhere' ? null : { name: details.name };
      },
      set: async (details) => {
        calls.sets.push(details);
        calls.order.push('cookie-set');
        return { ...details };
      },
    },
    tabs: {
      query: async ({ windowId }) => tabs.filter((tab) => tab.windowId === windowId),
      create: async ({ windowId, url, active }) => {
        const tab = { id: 900, windowId, url, status: 'complete' };
        tabs.push(tab);
        calls.created.push({ windowId, url, active });
        calls.order.push('tab-create');
        return tab;
      },
      get: async (tabId) => tabs.find((tab) => tab.id === tabId) ?? null,
      update: async (tabId, patch) => {
        calls.updates.push({ tabId, ...patch });
        calls.order.push('tab-update');
        const tab = tabs.find((item) => item.id === tabId);
        if (tab) Object.assign(tab, patch, { status: 'complete' });
        return tab;
      },
      reload: async (tabId) => {
        calls.reloads.push(tabId);
        calls.order.push('tab-reload');
        const tab = tabs.find((item) => item.id === tabId);
        if (tab) tab.status = 'complete';
      },
    },
    scripting: {
      executeScript: async ({ target, args }) => {
        calls.scripts.push({ tabId: target.tabId, args });
        calls.order.push('inject');
        if (options.failInjectTabs?.has(target.tabId)) return [{ result: { ok: false, error: 'tab unreachable' } }];
        return [{ result: { ok: true } }];
      },
    },
    windows: {
      get: async (id) => options.windows?.find((window) => window.id === id) ?? { id, incognito: false },
    },
  };
  return { chrome, calls, tabs };
}

const load = async (fake) => {
  globalThis.chrome = fake.chrome;
  return import('../extension/switch.mjs');
};

test('storeIdForWindow follows the window tabs into the incognito store', async () => {
  const fake = fakeChrome({
    stores: [{ id: '0', tabIds: [1, 2] }, { id: '3', tabIds: [7] }],
    tabs: [{ id: 2, windowId: 10, url: HOME }, { id: 7, windowId: 11, url: HOME }],
    windows: [{ id: 10, incognito: false }, { id: 11, incognito: true }],
  });
  const { storeIdForWindow } = await load(fake);
  assert.equal(await storeIdForWindow(10), '0');
  assert.equal(await storeIdForWindow(11), '3');
});

test('storeIdForWindow falls back to the regular store only for non-incognito windows', async () => {
  const fake = fakeChrome({
    stores: [{ id: '0', tabIds: [] }],
    tabs: [],
    windows: [{ id: 10, incognito: false }, { id: 11, incognito: true }],
  });
  const { storeIdForWindow } = await load(fake);
  assert.equal(await storeIdForWindow(10), '0');
  await assert.rejects(() => storeIdForWindow(11), /允许在无痕模式下运行/);
});

test('clearSiteCookies removes every miora.design cookie with a matching url and store', async () => {
  const fake = fakeChrome();
  const { clearSiteCookies } = await load(fake);
  const removed = await clearSiteCookies('0');
  assert.equal(removed, 2);
  assert.deepEqual(fake.calls.removed.map((item) => ({ url: item.url, name: item.name, storeId: item.storeId })), [
    { url: 'https://miora.design/', name: 'authToken', storeId: '0' },
    { url: 'https://miora.design/', name: 'i18nextLng', storeId: '0' },
  ]);
});

test('setAuthCookie mirrors the site cookie attributes', async () => {
  const fake = fakeChrome();
  const { setAuthCookie } = await load(fake);
  await setAuthCookie('3', credential);
  assert.deepEqual(fake.calls.sets[0], {
    url: HOME,
    name: 'authToken',
    value: token,
    path: '/',
    secure: true,
    sameSite: 'lax',
    storeId: '3',
    expirationDate: 1797319128,
  });
});

test('switchAccount injects first, then clears cookies, sets the cookie and loads the site', async () => {
  const fake = fakeChrome({ tabs: [{ id: 5, windowId: 10, url: 'https://miora.design/login', status: 'complete' }] });
  const { switchAccount } = await load(fake);
  const result = await switchAccount(10, { email: 'a@b.com', tags: [], credential });
  assert.equal(result.removed, 2);
  assert.equal(result.tabId, 5);
  assert.equal(result.loaded, true);
  assert.equal(fake.calls.scripts.length, 1);
  assert.deepEqual(fake.calls.scripts[0].args, [credential, LOCAL_KEYS, SESSION_KEYS, INDEXED_DBS]);
  assert.equal(fake.calls.sets[0].value, token);
  assert.deepEqual(fake.calls.updates.at(-1), { tabId: 5, url: HOME, active: true });
  // A failed injection must never leave the user logged out: inject precedes the wipe.
  const firstInject = fake.calls.order.indexOf('inject');
  const firstRemove = fake.calls.order.indexOf('cookie-remove');
  assert.ok(firstInject >= 0 && firstInject < firstRemove, `order was ${fake.calls.order.join(',')}`);
});

test('switchAccount reuses an existing tab on the home page without re-navigating', async () => {
  const fake = fakeChrome({ tabs: [{ id: 6, windowId: 10, url: HOME, status: 'complete' }] });
  const { switchAccount } = await load(fake);
  const result = await switchAccount(10, { email: 'a@b.com', tags: [], credential });
  assert.equal(result.tabId, 6);
  assert.deepEqual(fake.calls.reloads, [6]);
  assert.deepEqual(fake.calls.updates, [{ tabId: 6, active: true }]);
});

test('switchAccount opens a background site tab when the window has none', async () => {
  const fake = fakeChrome({ tabs: [{ id: 4, windowId: 10, url: 'https://example.com/' }] });
  const { switchAccount } = await load(fake);
  const result = await switchAccount(10, { email: 'a@b.com', tags: [], credential });
  assert.deepEqual(fake.calls.created, [{ windowId: 10, url: HOME, active: false }]);
  assert.equal(result.tabId, 900);
  assert.equal(fake.calls.scripts.at(-1).tabId, 900);
  assert.deepEqual(fake.calls.updates.at(-1), { tabId: 900, active: true });
});

test('switchAccount refuses an account without a token and touches nothing', async () => {
  const fake = fakeChrome();
  const { switchAccount } = await load(fake);
  await assert.rejects(() => switchAccount(10, { email: 'a@b.com', tags: [] }), /没有可用的登录令牌/);
  assert.deepEqual(fake.calls.order, []);
});

test('signOutOfSite clears cookies and the tab session without writing a new token', async () => {
  const fake = fakeChrome({ tabs: [{ id: 5, windowId: 10, url: HOME, status: 'complete' }] });
  const { signOutOfSite } = await load(fake);
  const result = await signOutOfSite(10);
  assert.equal(result.removed, 2);
  assert.equal(result.tabId, 5);
  assert.equal(fake.calls.sets.length, 0);
  assert.deepEqual(fake.calls.scripts[0].args, [AUTH_KEYS, SESSION_KEYS, INDEXED_DBS]);
  assert.deepEqual(fake.calls.reloads, [5]);
});

test('switchAccount ignores subdomain or discarded tabs and retries on a fresh tab if injection fails', async () => {
  const fake = fakeChrome({
    tabs: [
      { id: 1, windowId: 10, url: 'https://docs.miora.design/guide', status: 'complete' },
      { id: 2, windowId: 10, url: HOME, status: 'complete', discarded: true },
    ],
  });
  const { switchAccount } = await load(fake);
  const credWithRefresh = { ...credential, refreshToken: 'opaque-refresh-token-123456' };
  const result = await switchAccount(10, { email: 'a@b.com', tags: [], credential: credWithRefresh });
  assert.equal(result.tabId, 900);
  assert.equal(fake.calls.scripts[0].args[0].refreshToken, 'opaque-refresh-token-123456');

  const failing = fakeChrome({
    tabs: [{ id: 5, windowId: 10, url: HOME, status: 'complete' }],
    failInjectTabs: new Set([5]),
  });
  const { switchAccount: switchRetry } = await load(failing);
  const retried = await switchRetry(10, { email: 'a@b.com', tags: [], credential: credWithRefresh });
  assert.equal(retried.tabId, 900);
  assert.equal(failing.calls.scripts.length, 2);
});

test('clearSiteCookies preserves partitionKey when removing partitioned cookies and waitForNavigationComplete waits for onUpdated', async () => {
  const listeners = new Set();
  const fake = fakeChrome({
    cookies: [
      { name: 'authToken', domain: '.miora.design', path: '/', secure: true, storeId: '0', partitionKey: { topLevelSite: 'https://miora.design' } },
    ],
    tabs: [{ id: 6, windowId: 10, url: HOME, status: 'complete' }],
  });
  fake.chrome.tabs.onUpdated = {
    addListener: (fn) => listeners.add(fn),
    removeListener: (fn) => listeners.delete(fn),
  };
  fake.chrome.tabs.reload = async (tabId) => {
    fake.calls.reloads.push(tabId);
    const tab = fake.tabs.find((item) => item.id === tabId);
    if (tab) tab.status = 'loading';
    for (const fn of [...listeners]) fn(tabId, { status: 'loading' }, { ...tab });
    setTimeout(() => {
      if (tab) tab.status = 'complete';
      for (const fn of [...listeners]) fn(tabId, { status: 'complete' }, { ...tab });
    }, 30);
  };
  const { switchAccount } = await load(fake);
  const res = await switchAccount(10, { email: 'a@b.com', tags: [], credential });
  assert.equal(res.loaded, true);
  assert.deepEqual(fake.calls.removed[0].partitionKey, { topLevelSite: 'https://miora.design' });
  assert.equal(listeners.size, 0, 'onUpdated listener must be cleaned up');
});

test('applyCredentialToTab writes refreshToken and __user_id before authToken when alternating new and old credentials', async () => {
  const ops = [];
  const storage = new Map([['refreshToken', 'stale-refresh'], ['authToken', 'old-auth'], ['user', '{}']]);
  const origLocalDesc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const origSessionDesc = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  const origLocationDesc = Object.getOwnPropertyDescriptor(globalThis, 'location');
  const fakeLocal = {
    setItem: (k, v) => { ops.push(`set:${k}`); storage.set(k, v); },
    removeItem: (k) => { ops.push(`rm:${k}`); storage.delete(k); },
    getItem: (k) => storage.get(k) ?? null,
  };
  const fakeSession = { removeItem: (k) => ops.push(`srm:${k}`) };
  const fake = fakeChrome({ tabs: [{ id: 5, windowId: 10, url: HOME, status: 'complete' }] });
  fake.chrome.scripting.executeScript = async ({ func, args }) => {
    Object.defineProperty(globalThis, 'localStorage', { value: fakeLocal, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'sessionStorage', { value: fakeSession, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'location', { value: { pathname: '/' }, configurable: true, writable: true });
    try {
      return [{ result: func(...args) }];
    } finally {
      if (origLocalDesc) Object.defineProperty(globalThis, 'localStorage', origLocalDesc); else delete globalThis.localStorage;
      if (origSessionDesc) Object.defineProperty(globalThis, 'sessionStorage', origSessionDesc); else delete globalThis.sessionStorage;
      if (origLocationDesc) Object.defineProperty(globalThis, 'location', origLocationDesc); else delete globalThis.location;
    }
  };
  const { switchAccount } = await load(fake);

  // Switch to new credential (with refreshToken).
  await switchAccount(10, { email: 'new@b.com', tags: [], credential: { ...credential, refreshToken: 'fresh_refresh_123456' } });
  assert.equal(storage.get('refreshToken'), 'fresh_refresh_123456');
  assert.ok(ops.indexOf('set:refreshToken') < ops.indexOf('set:authToken'), `expected refreshToken before authToken: ${ops}`);

  // Switch to old credential (without refreshToken) — must clear old refreshToken before writing authToken.
  ops.length = 0;
  await switchAccount(10, { email: 'old@b.com', tags: [], credential });
  assert.equal(storage.get('refreshToken'), undefined);
  assert.ok(ops.indexOf('rm:refreshToken') < ops.indexOf('set:authToken'), `expected rm:refreshToken before set:authToken: ${ops}`);
});

test('isSiteUrl matches the apex and subdomains over https only', async () => {
  const fake = fakeChrome();
  const { isSiteUrl } = await load(fake);
  assert.equal(isSiteUrl('https://miora.design/'), true);
  assert.equal(isSiteUrl('https://www.miora.design/login?x=1'), true);
  assert.equal(isSiteUrl('http://miora.design/'), false);
  assert.equal(isSiteUrl('https://miora.design.evil.com/'), false);
  assert.equal(isSiteUrl('chrome-extension://abc/popup.html'), false);
  assert.equal(isSiteUrl(undefined), false);
});
