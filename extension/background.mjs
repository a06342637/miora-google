import { syncStoredCredential } from './accounts.mjs';
import { mutateAccounts } from './store.mjs';
import { isPrimarySiteUrl, signOutOfSite, storeIdForWindow, switchAccount } from './switch.mjs';

// Lock at the cookie-store (browsing session) level rather than windowId: multiple
// regular windows share one localStorage & cookie store, whereas incognito has its own.
const busyStores = new Set();

// The popup may be destroyed the moment a tab is activated, so the actual switch
// runs here in the service worker and the popup only listens for the receipt.
function respond(promise, sendResponse) {
  promise.then(
    (result) => sendResponse({ ok: true, ...result }),
    (error) => sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) }),
  );
  return true;
}

async function lockKeyForWindow(windowId) {
  try {
    return `store:${await storeIdForWindow(windowId)}`;
  } catch {
    return `win:${windowId}`;
  }
}

async function lockKeyForTab(tab) {
  if (Number.isInteger(tab?.id)) {
    try {
      const stores = await chrome.cookies.getAllCookieStores();
      const match = stores.find((store) => (store.tabIds || []).includes(tab.id));
      if (match) return `store:${match.id}`;
    } catch {
      // Fall back to window lookup.
    }
  }
  return Number.isInteger(tab?.windowId) ? lockKeyForWindow(tab.windowId) : null;
}

async function runExclusive(windowId, work) {
  const key = await lockKeyForWindow(windowId);
  if (busyStores.has(key)) {
    throw new Error('当前浏览会话正在切换账号，请稍候。');
  }
  busyStores.add(key);
  try {
    return await work();
  } finally {
    busyStores.delete(key);
  }
}

async function handleSyncCredential(sender, credential) {
  if (!isPrimarySiteUrl(sender?.tab?.url)) return { updated: false };
  const key = await lockKeyForTab(sender?.tab);
  if (key && busyStores.has(key)) return { updated: false, deferred: true };
  const result = await mutateAccounts((existing) => {
    const synced = syncStoredCredential(existing, credential);
    return synced.updated ? synced : { ...synced, skipWrite: true };
  });
  return { updated: Boolean(result.updated), email: result.email ?? null };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== 'object') return false;
  if (sender.id && sender.id !== chrome.runtime.id) return false;
  if (message.type === 'miora:switch') {
    return respond(runExclusive(message.windowId, () => switchAccount(message.windowId, message.account)), sendResponse);
  }
  if (message.type === 'miora:signout') {
    return respond(runExclusive(message.windowId, () => signOutOfSite(message.windowId)), sendResponse);
  }
  if (message.type === 'miora:sync-credential') {
    return respond(handleSyncCredential(sender, message.credential), sendResponse);
  }
  return false;
});
