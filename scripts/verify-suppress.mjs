// Verify the "登录已过期" false alarm is gone after switching from a stale session,
// while the account still works (profile API 200 with the imported key).
// Usage: node scripts/verify-suppress.mjs <prior-record.json> <new-record.json>
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const extension = fileURLToPath(new URL('../extension/', import.meta.url));
const prior = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const next = JSON.parse(readFileSync(process.argv[3], 'utf8'));
const profile = await mkdtemp(join(tmpdir(), 'miora-suppress-'));
const context = await chromium.launchPersistentContext(profile, {
  channel: 'chromium',
  headless: true,
  args: ['--no-first-run', `--disable-extensions-except=${resolve(extension)}`, `--load-extension=${resolve(extension)}`],
});
context.setDefaultTimeout(20000);
let failed = 0;
const check = (label, ok, extra = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra ? '  ' + extra : ''}`);
  if (!ok) failed++;
};

try {
  const cdp = await context.browser().newBrowserCDPSession();
  const id = (await cdp.send('Extensions.getExtensions')).extensions.find((item) => item.enabled)?.id;
  const site = await context.newPage();
  await site.goto('https://miora.design/', { waitUntil: 'domcontentloaded' });
  await site.evaluate((token) => {
    localStorage.setItem('authToken', token);
    localStorage.setItem('refreshToken', 'refresh-token-from-an-old-normal-login');
    document.cookie = `authToken=${token}; path=/; secure; samesite=lax; max-age=86400`;
  }, prior.credential.access_token);
  await site.reload({ waitUntil: 'domcontentloaded' });
  await site.waitForTimeout(8000);

  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${id}/popup.html`);
  await popup.getByRole('button', { name: /批量导入/ }).click();
  await popup.getByLabel('邮箱或 JSON').fill(JSON.stringify(next));
  await popup.getByRole('button', { name: '保存到本地' }).click();
  await popup.getByText(next.nickname, { exact: true }).waitFor();
  await popup.locator(`[data-email="${next.nickname}"].row-switch`).click();
  await site.waitForTimeout(12000);

  const state = await site.evaluate(async (token) => {
    const bannerVisible = (() => {
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        if (!walker.currentNode.textContent.includes('登录已过期')) continue;
        const box = walker.currentNode.parentElement.getBoundingClientRect();
        return box.width > 0 && box.height > 0;
      }
      return false;
    })();
    const response = await fetch('/api/ai/user/profile', { headers: { Authorization: `Bearer ${token}`, 'x-Source': 'web', 'X-Requested-With': 'XMLHttpRequest' }, credentials: 'include' });
    return {
      bannerVisible,
      tokenMatches: localStorage.getItem('authToken') === token,
      refreshToken: localStorage.getItem('refreshToken'),
      profileStatus: response.status,
    };
  }, next.credential.access_token);

  check('false "登录已过期" toast is not visible', state.bannerVisible === false);
  check('imported token is the active one', state.tokenMatches === true);
  check('stale refresh token was cleared', state.refreshToken === null, String(state.refreshToken));
  check('profile API still authorised', state.profileStatus === 200, `status=${state.profileStatus}`);
} catch (error) {
  failed++;
  console.log('ERROR', error.message);
} finally {
  console.log(failed ? `\n${failed} check(s) failed` : '\nALL CHECKS PASSED');
  await context.close().catch(() => {});
  await rm(profile, { recursive: true, force: true }).catch(() => {});
  process.exitCode = failed ? 1 : 0;
}
