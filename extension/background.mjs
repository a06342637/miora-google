import { signOutOfSite, switchAccount } from './switch.mjs';

// The popup may be destroyed the moment a tab is activated, so the actual switch
// runs here in the service worker and the popup only listens for the receipt.
function respond(promise, sendResponse) {
  promise.then(
    (result) => sendResponse({ ok: true, ...result }),
    (error) => sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) }),
  );
  return true;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== 'object') return false;
  if (sender.id && sender.id !== chrome.runtime.id) return false;
  if (message.type === 'miora:switch') {
    return respond(switchAccount(message.windowId, message.account), sendResponse);
  }
  if (message.type === 'miora:signout') {
    return respond(signOutOfSite(message.windowId), sendResponse);
  }
  return false;
});
