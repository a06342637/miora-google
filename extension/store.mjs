import { STORAGE_KEY, storedAccounts } from './accounts.mjs';

export async function readAccounts() {
  return storedAccounts((await chrome.storage.local.get(STORAGE_KEY))[STORAGE_KEY]);
}

export async function mutateAccounts(transform) {
  // Spanning mode keeps ordinary and incognito popups in the same Web Locks scope.
  const commit = async () => {
    const result = transform(await readAccounts());
    if (!result.skipWrite) {
      await chrome.storage.local.set({ [STORAGE_KEY]: storedAccounts(result.accounts) });
    }
    return result;
  };
  return navigator.locks.request(STORAGE_KEY, commit);
}
