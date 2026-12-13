import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { MAX_INPUT, STORAGE_KEY } from '../extension/accounts.mjs';

const extension = resolve(fileURLToPath(new URL('../extension/', import.meta.url)));
const art = fileURLToPath(new URL('../artifacts/', import.meta.url));
const temp = resolve(tmpdir());

const b64url = (value) => Buffer.from(JSON.stringify(value)).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const token = `${b64url({ alg: 'RS256', typ: 'JWT' })}.${b64url({ sub: '752959194138040', exp: Math.floor(Date.now() / 1000) + 2 * 86400 + 600 })}.c2lnbmF0dXJlc2lnbmF0dXJl`;

async function until(probe, description, timeout = 8000) {
  const stop = Date.now() + timeout;
  while (Date.now() < stop) {
    const result = await probe();
    if (result) return result;
    await delay(80);
  }
  assert.fail(`Timed out: ${description}`);
}

test('popup imports token accounts, shows badges, and keeps the list across reopen', { timeout: 60000 }, async () => {
  const profile = await mkdtemp(join(temp, 'miora-browser-test-'));
  let context;
  const options = {
    channel: 'chromium',
    headless: true,
    args: ['--no-first-run', '--no-default-browser-check', `--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
  };
  try {
    context = await chromium.launchPersistentContext(profile, options);
    context.setDefaultTimeout(10000);
    const cdp = await context.browser().newBrowserCDPSession();
    const registered = await until(async () => (await cdp.send('Extensions.getExtensions')).extensions.find((item) => item.enabled), 'unpacked extension registered');
    const url = `chrome-extension://${registered.id}/popup.html`;

    const popup = await context.newPage();
    await popup.setViewportSize({ width: 480, height: 560 });
    const errors = [];
    popup.on('pageerror', (error) => errors.push(error.message));
    await popup.goto(url);
    await popup.getByText('还没有添加账号').waitFor();
    assert.equal(await popup.locator('#context').textContent(), '普通窗口');

    await popup.getByRole('button', { name: '＋ 批量导入' }).click();
    const editor = popup.getByLabel('邮箱或 JSON');
    const oversized = 'prefix@example.com\n'.padEnd(MAX_INPUT, ' ') + '\nsuffix@example.com';
    await editor.focus();
    await popup.keyboard.insertText(oversized);
    assert.equal((await editor.inputValue()).length, oversized.length, 'browser keeps the full input');
    await popup.getByRole('button', { name: '保存到本地' }).click();
    await popup.getByRole('alert').getByText(/导入内容过大/).waitFor();
    assert.deepEqual(await popup.evaluate(() => chrome.storage.local.get(null)), {}, 'oversized text must not import');

    await editor.fill('{bad');
    await popup.getByRole('button', { name: '保存到本地' }).click();
    await popup.getByRole('alert').getByText(/JSON 格式无效/).waitFor();

    const refreshToken = 'opaque-refresh-token-abcdef1234567890';
    await popup.getByLabel('邮箱或 JSON').fill(JSON.stringify([
      { provider: 'miora', nickname: '[First@example.com](mailto:first@example.com)', tags: ['工作'], credential: { access_token: token, refresh_token: refreshToken, uid: '752959194138040' } },
      { email: 'second@example.com', tags: ['个人'] },
      { email: 'FIRST@example.com', tags: ['DE注册'] },
    ]));
    await popup.getByRole('button', { name: '保存到本地' }).click();
    await popup.getByRole('status').getByText('新增 2 · 更新 1 · 重复 0 · 跳过 0').waitFor();
    assert.equal(await popup.locator('#import-text').inputValue(), '');

    const expected = [
      { email: 'first@example.com', tags: ['工作', 'DE注册'], credential: { accessToken: token, refreshToken, uid: '752959194138040', expiresAt: JSON.parse(Buffer.from(token.split('.')[1], 'base64').toString()).exp } },
      { email: 'second@example.com', tags: ['个人'] },
    ];
    assert.deepEqual(await popup.evaluate(() => chrome.storage.local.get(null)), { [STORAGE_KEY]: expected });

    assert.match(await popup.locator('[data-email="first@example.com"].select .badge').textContent(), /令牌剩余 2 天/);
    assert.equal(await popup.locator('[data-email="second@example.com"].select .badge').textContent(), '仅邮箱');
    assert.equal(await popup.locator('[data-email="first@example.com"].row-switch').isEnabled(), true);
    assert.equal(await popup.locator('[data-email="second@example.com"].row-switch').isEnabled(), false);

    await popup.getByRole('button', { name: /first@example\.com.*工作/ }).click();
    assert.equal(await popup.locator('#selected').textContent(), 'first@example.com');
    assert.match(await popup.locator('#token').textContent(), /用户 ID 752959194138040/);
    assert.match(await popup.locator('#token').textContent(), /含刷新令牌/);
    assert.equal(await popup.locator('#switch').isEnabled(), true);

    if (process.env.MIORA_SCREENSHOTS === '1') {
      await mkdir(art, { recursive: true });
      await popup.screenshot({ path: join(art, 'accounts.png') });
    }

    await popup.getByPlaceholder('搜索邮箱或标签').fill('个人');
    assert.equal(await popup.locator('#account-count').textContent(), '1 / 2');
    assert.equal(await popup.locator('#switch').isEnabled(), false, 'filtering drops the selection');
    await popup.getByPlaceholder('搜索邮箱或标签').clear();
    assert.equal(await popup.locator('#copy').isDisabled(), true, 'clearing the filter does not reselect the account');
    await popup.getByRole('button', { name: /first@example\.com.*工作/ }).click();
    assert.equal(await popup.locator('#selected').textContent(), 'first@example.com');

    await popup.evaluate(() => {
      globalThis.testClipboardWrites = [];
      const write = navigator.clipboard.writeText.bind(navigator.clipboard);
      navigator.clipboard.writeText = async (value) => {
        await write(value);
        globalThis.testClipboardWrites.push(value);
      };
    });
    await popup.getByRole('button', { name: '复制邮箱' }).click();
    await popup.getByRole('status').getByText(/已复制邮箱/).waitFor();
    assert.deepEqual(await popup.evaluate(() => globalThis.testClipboardWrites), ['first@example.com']);

    // Remove dialog, including a failing write followed by a retry.
    await popup.getByRole('button', { name: '移除 second@example.com' }).click();
    await popup.evaluate(() => {
      const real = chrome.storage.local.set;
      chrome.storage.local.set = () => {
        chrome.storage.local.set = real;
        return new Promise((_, reject) => { globalThis.testFailRemoval = reject; });
      };
    });
    await popup.getByRole('button', { name: '移除', exact: true }).click();
    await popup.waitForFunction(() => typeof globalThis.testFailRemoval === 'function');
    const dialog = popup.getByRole('dialog', { name: '移除账号？' });
    await popup.keyboard.press('Escape');
    assert.equal(await dialog.isVisible(), true, 'Escape is blocked while removal is pending');
    await popup.evaluate(() => globalThis.testFailRemoval(new Error('Synthetic remove failure')));
    await dialog.getByRole('alert').getByText('移除失败，请重试。').waitFor();
    await popup.getByRole('button', { name: '移除', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    assert.deepEqual((await popup.evaluate((key) => chrome.storage.local.get(key), STORAGE_KEY))[STORAGE_KEY].map((item) => item.email), ['first@example.com']);

    assert.deepEqual(errors, []);
    await context.close();
    context = await chromium.launchPersistentContext(profile, options);
    const reopened = await context.newPage();
    await reopened.goto(url);
    await reopened.getByText('first@example.com', { exact: true }).waitFor();
    const persisted = (await reopened.evaluate((key) => chrome.storage.local.get(key), STORAGE_KEY))[STORAGE_KEY];
    assert.deepEqual(persisted.map((item) => item.email), ['first@example.com']);
    assert.equal(persisted[0].credential.accessToken, token);
  } finally {
    try {
      await context?.close();
    } finally {
      if (dirname(resolve(profile)) === temp) await rm(profile, { recursive: true, force: true });
    }
  }
});
