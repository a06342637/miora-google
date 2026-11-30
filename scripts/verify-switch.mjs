// End-to-end check of the real switch flow against the live site.
// Usage: node scripts/verify-switch.mjs <token-record.json> [--headful]
//   <token-record.json> = one imported record, e.g. the 11.txt shape
//   {"provider":"miora","nickname":"a@b.com","tags":[],"credential":{"access_token":"...","uid":"...","expires_at":123}}
// Prints PASS/FAIL per check and exits non-zero if any check fails.
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const recordPath = process.argv[2];
if (!recordPath) {
  console.log('usage: node scripts/verify-switch.mjs <token-record.json> [--headful]');
  process.exit(0);
}

const extension = fileURLToPath(new URL('../extension/', import.meta.url));
const record = JSON.parse(readFileSync(recordPath, 'utf8'));
const token = record.credential.access_token;
const email = record.nickname;
const profile = await mkdtemp(join(tmpdir(), 'miora-switch-'));
const headless = !process.argv.includes('--headful');

const context = await chromium.launchPersistentContext(profile, {
  channel: 'chromium',
  headless,
  args: [
    '--no-first-run',
    '--no-default-browser-check',
    `--disable-extensions-except=${resolve(extension)}`,
    `--load-extension=${resolve(extension)}`,
  ],
});
context.setDefaultTimeout(20000);
let failed = 0;
const check = (label, ok, extra = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra ? '  ' + extra : ''}`);
  if (!ok) failed++;
};
const skip = (label, why) => console.log(`SKIP  ${label}  ${why}`);
const waitFor = async (probe, tries, interval = 500) => {
  for (let i = 0; i < tries; i++) {
    const value = await probe();
    if (value) return value;
    await new Promise((r) => setTimeout(r, interval));
  }
  return null;
};

try {
  const cdp = await context.browser().newBrowserCDPSession();
  const loaded = await waitFor(async () => (await cdp.send('Extensions.getExtensions')).extensions.find((item) => item.enabled), 60);
  const id = loaded?.id;
  console.log('extension id:', id);
  check('extension enabled', Boolean(id));

  const site = await context.newPage();
  await site.goto('https://miora.design/', { waitUntil: 'domcontentloaded' });

  const ext = await context.newPage();
  const popupUrl = `chrome-extension://${id}/popup.html`;
  const opened = await waitFor(async () => {
    try {
      await ext.goto(popupUrl);
      return ext.url() === popupUrl;
    } catch {
      return false;
    }
  }, 20);
  check('popup page opens', Boolean(opened));

  await ext.getByRole('button', { name: /批量导入/ }).click();
  await ext.getByLabel('邮箱或 JSON').fill(JSON.stringify(record));
  await ext.getByRole('button', { name: '保存到本地' }).click();
  await ext.getByText(email, { exact: true }).waitFor();
  check('token account imported through the popup', true);
  check('imported row shows a token badge', /令牌/.test(await ext.locator(`[data-email="${email}"].select .badge`).textContent().catch(() => '')));

  await ext.locator(`[data-email="${email}"].row-switch`).click();

  const injected = await waitFor(async () => {
    for (const tab of context.pages().filter((page) => page.url().startsWith('https://miora.design'))) {
      const value = await tab.evaluate(() => localStorage.getItem('authToken')).catch(() => null);
      if (value === token) return tab;
    }
    return null;
  }, 60);
  check('authToken written into localStorage', Boolean(injected));
  if (!injected) throw new Error('token never appeared in the site tab');

  const profileCalls = [];
  injected.on('response', (response) => {
    if (response.url().includes('/api/ai/user/profile')) profileCalls.push(response.status());
  });
  await injected.reload({ waitUntil: 'domcontentloaded' });
  await injected.waitForTimeout(6000);
  check('authenticated profile request returns 200', profileCalls.includes(200), `statuses=${JSON.stringify(profileCalls)}`);
  const state = await injected.evaluate(() => ({ text: document.body.innerText.slice(0, 300).replace(/\s+/g, ' ') }));
  check('site shows a logged-in shell (no 登录 prompt)', !/登录 \/ 注册|Sign in/.test(state.text), state.text.slice(0, 60));

  await ext.getByRole('button', { name: /仅清理本站 Cookie/ }).click();
  const cleared = await waitFor(async () => (await injected.evaluate(() => localStorage.getItem('authToken')).catch(() => 'gone')) === null, 30);
  check('sign-out clears authToken in the tab', Boolean(cleared));
  const cookies = await ext.evaluate(() => chrome.cookies.getAll({ domain: 'miora.design' }));
  const authCookies = cookies.filter((cookie) => cookie.name === 'authToken');
  check('no authToken cookie remains', authCookies.length === 0, `left=${cookies.map((cookie) => cookie.name).join(',') || 'none'}`);

  // Incognito: Chrome 137+ disables flag-loaded extensions when the incognito
  // toggle is flipped, so this section only runs where the platform allows it.
  const settings = context.pages()[0] ?? await context.newPage();
  await settings.goto(`chrome://extensions/?id=${id}`);
  const toggle = settings.locator('#allow-incognito cr-toggle[aria-checked="false"]');
  if (!(await toggle.count())) {
    skip('incognito switch', 'incognito toggle unavailable for this extension');
  } else {
    await toggle.click().catch(() => {});
    await settings.waitForTimeout(2500);
    const stillEnabled = (await cdp.send('Extensions.getExtensions')).extensions.some((item) => item.id === id && item.enabled);
    if (!stillEnabled) {
      skip('incognito switch', 'Chrome disables flag-loaded extensions when incognito is enabled (load it unpacked via chrome://extensions instead)');
    } else {
      await ext.close().catch(() => {});
      const popup2 = await context.newPage();
      await popup2.goto(popupUrl);
      await popup2.evaluate(async () => { await chrome.windows.create({ incognito: true, url: 'https://miora.design/' }); });
      const incognitoWindow = await waitFor(async () => popup2.evaluate(async () => {
        const windows = await chrome.windows.getAll({ populate: true });
        const win = windows.find((item) => item.incognito && item.tabs.some((tab) => (tab.url || '').startsWith('https://miora.design')));
        return win ? { id: win.id } : null;
      }), 30);
      check('incognito window available', Boolean(incognitoWindow));
      if (incognitoWindow) {
        const stored = await popup2.evaluate(async () => (await chrome.storage.local.get('miora.accounts.v1'))['miora.accounts.v1'].find((item) => item.credential));
        const result = await popup2.evaluate(async ({ windowId, stored }) => {
          const module = await import(chrome.runtime.getURL('switch.mjs'));
          return module.switchAccount(windowId, stored);
        }, { windowId: incognitoWindow.id, stored });
        check('switch inside incognito reported a completed load', result.loaded === true, JSON.stringify(result));
        const incognitoToken = await waitFor(() => popup2.evaluate(async () => {
          const windows = await chrome.windows.getAll({ populate: true });
          const win = windows.find((item) => item.incognito);
          const tab = win?.tabs.find((item) => (item.url || '').startsWith('https://miora.design'));
          if (!tab) return null;
          const [res] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => localStorage.getItem('authToken') });
          return res?.result || null;
        }), 40);
        check('incognito tab carries the token', incognitoToken === token, (incognitoToken ?? '').slice(0, 18));
      }
    }
  }
} catch (error) {
  failed++;
  console.log('ERROR', error?.message ?? error);
} finally {
  console.log(failed ? `\n${failed} check(s) failed` : '\nALL CHECKS PASSED');
  await context.close().catch(() => {});
  await rm(profile, { recursive: true, force: true }).catch(() => {});
  process.exitCode = failed ? 1 : 0;
}
