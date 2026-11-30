import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { LOGIN_URL, MAX_INPUT, STORAGE_KEY } from '../extension/accounts.mjs';

const extension = fileURLToPath(new URL('../extension/', import.meta.url));
const art = fileURLToPath(new URL('../artifacts/', import.meta.url));
const name = 'Miora 账号助手';
const temp = resolve(tmpdir());

async function until(probe, description, timeout = 6000) {
  const stop = Date.now() + timeout;
  while (Date.now() < stop) {
    const result = await probe();
    if (result) return result;
    await delay(65);
  }
  assert.fail(`Timed out: ${description}`);
}

function targets(cdp) {
  return cdp.send('Target.getTargets', { filter: [{ type: 'tab' }, { type: 'page' }] }).then(({ targetInfos }) => targetInfos);
}

async function runnerFor(cdp, targetId) {
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: false });
  let nextId = 0;
  return async (expression) => {
    const id = ++nextId;
    let onMessage;
    let timer;
    const received = new Promise((resolve, reject) => {
      onMessage = ({ sessionId: from, message }) => {
        if (from !== sessionId) return;
        const data = JSON.parse(message);
        if (data.id !== id) return;
        if (data.error || data.result?.exceptionDetails) {
          reject(new Error(data.error?.message ?? data.result?.result?.description ?? 'Popup evaluation failed'));
        } else resolve(data.result.result.value);
      };
      timer = setTimeout(() => reject(new Error('No CDP response from popup')), 4500);
      cdp.on('Target.receivedMessageFromTarget', onMessage);
    });
    try {
      const [, value] = await Promise.all([cdp.send('Target.sendMessageToTarget', {
        sessionId,
        message: JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true, userGesture: true } }),
      }), received]);
      return value;
    } finally {
      clearTimeout(timer);
      cdp.off('Target.receivedMessageFromTarget', onMessage);
    }
  };
}

async function checkLogin(cdp, baseline, contextId, label) {
  return until(async () => {
    const added = (await targets(cdp)).find((target) => target.type === 'tab' && !baseline.has(target.targetId) && target.url === LOGIN_URL);
    if (!added) return false;
    assert.equal(added.browserContextId, contextId, `${label} opens in its own browser context`);
    return added;
  }, `${label} navigates to the URL with no account data`);
}

test('loads the extension and exercises regular and real incognito UI in separate sessions', { timeout: 50000 }, async () => {
  const profile = await mkdtemp(join(temp, 'miora-extension-test-'));
  let context;
  const options = {
    ...(process.env.MIORA_CHROME_EXECUTABLE ? { executablePath: process.env.MIORA_CHROME_EXECUTABLE } : { channel: 'chromium' }),
    headless: true,
    args: ['--enable-unsafe-extension-debugging', '--host-resolver-rules=MAP miora.design ~NOTFOUND', '--no-proxy-server'],
    ignoreDefaultArgs: ['--disable-extensions'],
  };
  try {
    context = await chromium.launchPersistentContext(profile, options);
    context.setDefaultTimeout(6500);
    const cdp = await context.browser().newBrowserCDPSession();
    const config = context.pages()[0];
    await config.goto('chrome://extensions/');
    await config.locator('#devMode[aria-checked="false"]').click();
    await config.locator('#devMode[aria-checked="true"]').waitFor();
    const { id } = await cdp.send('Extensions.loadUnpacked', { path: extension });
    const url = `chrome-extension://${id}/popup.html`;
    await config.getByRole('heading', { name, exact: true }).waitFor();
    await config.goto(`chrome://extensions/?id=${id}`);
    await config.locator('#allow-incognito cr-toggle[aria-checked="false"]').click();
    await config.locator('#allow-incognito cr-toggle[aria-checked="true"]').waitFor();
    await until(async () => (await cdp.send('Extensions.getExtensions')).extensions.some((item) => item.id === id && item.enabled), 'unpacked extension enabled');

    const regular = await context.newPage();
    await regular.setViewportSize({ width: 390, height: 475 });
    const errors = [];
    regular.on('pageerror', (error) => errors.push(error.message));
    await regular.goto(url);
    await regular.getByText('还没有添加账号').waitFor();
    assert.equal(await regular.locator('#context').textContent(), '普通窗口');
    assert.equal(await regular.evaluate(() => chrome.extension.isAllowedIncognitoAccess()), true);
    if (process.env.MIORA_SCREENSHOTS === '1') {
      await mkdir(art, { recursive: true });
      await regular.screenshot({ path: join(art, 'empty.png') });
    }
    await regular.getByRole('button', { name: '＋ 批量导入' }).click();
    const importEditor = regular.getByLabel('邮箱或 JSON');
    const oversized = 'prefix@example.com\n'.padEnd(MAX_INPUT, ' ') + '\nsuffix@example.com';
    // Use browser text insertion rather than setting .value, which bypasses maxlength.
    await importEditor.focus();
    await regular.keyboard.insertText(oversized);
    assert.equal((await importEditor.inputValue()).length, oversized.length, 'browser keeps the full input');
    await regular.getByRole('button', { name: '保存到本地' }).click();
    await regular.getByRole('alert').getByText(/导入内容过大/).waitFor();
    assert.deepEqual(await regular.evaluate(() => chrome.storage.local.get(null)), {}, 'oversized text must not import just its prefix');
    assert.equal((await importEditor.inputValue()).endsWith('suffix@example.com'), true, 'rejected input remains editable');
    await importEditor.fill('{bad');
    await regular.getByRole('button', { name: '保存到本地' }).click();
    await regular.getByRole('alert').getByText(/JSON 格式无效/).waitFor();
    await regular.getByLabel('邮箱或 JSON').fill(JSON.stringify([
      { provider: 'miora', nickname: '[First@example.com](mailto:first@example.com)', tags: ['工作'], credential: { access_token: 'synthetic-fixture' } },
      { email: 'second@example.com', tags: ['个人'] },
      { email: 'FIRST@example.com', tags: ['DE注册'] },
    ]));
    // Simulate a storage failure on the first attempt; retry retains only safe metadata.
    await regular.evaluate(() => {
      const real = chrome.storage.local.set;
      chrome.storage.local.set = async () => {
        chrome.storage.local.set = real;
        throw new Error('Synthetic storage failure');
      };
    });
    await regular.getByRole('button', { name: '保存到本地' }).click();
    await regular.getByRole('alert').getByText('无法保存账号，请重试。').waitFor();
    const retry = JSON.parse(await regular.getByLabel('邮箱或 JSON').inputValue());
    assert.deepEqual(retry, [
      { email: 'first@example.com', tags: ['工作'] },
      { email: 'second@example.com', tags: ['个人'] },
      { email: 'first@example.com', tags: ['DE注册'] },
    ]);
    assert.deepEqual(await regular.evaluate(() => chrome.storage.local.get(null)), {});
    await regular.getByRole('button', { name: '保存到本地' }).click();
    await regular.getByRole('status').getByText('新增 2 · 更新 1 · 重复 0 · 跳过 0').waitFor();
    assert.equal(await regular.locator('#import-text').inputValue(), '');
    const expected = [{ email: 'first@example.com', tags: ['工作', 'DE注册'] }, { email: 'second@example.com', tags: ['个人'] }];
    assert.deepEqual(await regular.evaluate(() => chrome.storage.local.get(null)), { [STORAGE_KEY]: expected });
    await regular.getByRole('button', { name: /first@example\.com.*工作/ }).click();
    assert.equal(await regular.locator('#selected').textContent(), '所选邮箱：first@example.com');
    await regular.getByRole('button', { name: '复制邮箱', exact: true }).click();
    await regular.getByRole('status').getByText(/已复制邮箱/).waitFor();
    if (process.env.MIORA_SCREENSHOTS === '1') {
      await regular.screenshot({ path: join(art, 'accounts.png') });
    }
    await regular.getByPlaceholder('搜索邮箱或标签').fill('个人');
    assert.equal(await regular.locator('#account-count').textContent(), '1 / 2');
    assert.equal(await regular.locator('#copy').isDisabled(), true, 'a filtered-out email cannot be copied');
    assert.match(await regular.locator('#login').textContent(), /打开官网登录/);
    await regular.getByPlaceholder('搜索邮箱或标签').clear();
    assert.equal(await regular.locator('#copy').isDisabled(), true, 'clearing the filter does not reselect the email');
    await regular.getByRole('button', { name: /first@example\.com.*工作/ }).click();
    const initialTargets = await targets(cdp);
    const regularId = initialTargets.find((target) => target.url === url && target.type === 'tab').browserContextId;
    await regular.evaluate(() => {
      globalThis.testClipboardWrites = [];
      const write = navigator.clipboard.writeText.bind(navigator.clipboard);
      navigator.clipboard.writeText = async (email) => {
        await write(email);
        globalThis.testClipboardWrites.push(email);
      };
    });
    await regular.getByRole('button', { name: /复制邮箱并打开官网/ }).click();
    await checkLogin(cdp, new Set(initialTargets.map((target) => target.targetId)), regularId, 'regular');
    assert.deepEqual(await regular.evaluate(() => globalThis.testClipboardWrites), ['first@example.com']);

    await regular.evaluate(() => {
      navigator.clipboard.writeText = async () => { throw new Error('Clipboard denied by browser'); };
    });
    const beforeCopyFailure = await targets(cdp);
    await regular.getByRole('button', { name: /复制邮箱并打开官网/ }).click();
    await regular.getByRole('status').getByText(/无法访问剪贴板/).waitFor();
    const countLoginTabs = (items) => items.filter((target) => target.type === 'tab' && target.url === LOGIN_URL).length;
    assert.equal(countLoginTabs(await targets(cdp)), countLoginTabs(beforeCopyFailure));
    await regular.getByRole('button', { name: /first@example\.com.*工作/ }).click();
    await regular.getByRole('button', { name: /打开官网登录/ }).click();
    await checkLogin(cdp, new Set(beforeCopyFailure.map((target) => target.targetId)), regularId, 'regular without selection');

    // Exercise the real remove dialog with a pending write that fails once.
    await regular.getByRole('button', { name: '移除 second@example.com' }).click();
    await regular.evaluate(() => {
      const real = chrome.storage.local.set;
      chrome.storage.local.set = () => {
        chrome.storage.local.set = real;
        return new Promise((_, reject) => { globalThis.testFailRemoval = reject; });
      };
    });
    await regular.getByRole('button', { name: '移除', exact: true }).click();
    await regular.waitForFunction(() => typeof globalThis.testFailRemoval === 'function');
    assert.equal(await regular.locator('#remove-cancel').isDisabled(), true);
    const removedDialog = regular.getByRole('dialog', { name: '移除邮箱？' });
    await regular.keyboard.press('Escape');
    assert.equal(await removedDialog.isVisible(), true, 'Escape is blocked while removal is pending');
    await regular.evaluate(() => globalThis.testFailRemoval(new Error('Synthetic remove failure')));
    await removedDialog.getByRole('alert').getByText('移除失败，请重试。').waitFor();
    assert.equal(await regular.locator('#remove-submit').isEnabled(), true);
    assert.deepEqual(await regular.evaluate(() => chrome.storage.local.get(null)), { [STORAGE_KEY]: expected });
    await regular.getByRole('button', { name: '移除', exact: true }).click();
    await removedDialog.waitFor({ state: 'hidden' });
    await regular.locator('#accounts').getByText('second@example.com', { exact: true }).waitFor({ state: 'hidden' });
    assert.deepEqual(await regular.evaluate(() => chrome.storage.local.get(null)), { [STORAGE_KEY]: [expected[0]] });
    // Restore the fixture for the private-window checks below.
    await regular.getByRole('button', { name: '＋ 批量导入' }).click();
    await regular.getByLabel('邮箱或 JSON').fill(JSON.stringify(expected[1]));
    await regular.getByRole('button', { name: '保存到本地' }).click();
    await regular.locator('#accounts').getByText('second@example.com', { exact: true }).waitFor();

    // Select the actual private tab via CDP and open its toolbar popup.
    await regular.evaluate(async () => { await chrome.windows.create({ incognito: true, url: 'about:blank' }); });
    const incognitoTab = await until(async () => (await targets(cdp)).find((target) =>
      target.type === 'tab' && target.url === 'about:blank' && target.browserContextId !== regularId), 'incognito tab created');
    const beforePrivatePopup = new Set((await targets(cdp)).map((target) => target.targetId));
    await cdp.send('Extensions.triggerAction', { id, targetId: incognitoTab.targetId });
    const incognitoPopup = await until(async () => (await targets(cdp)).find((target) => target.type === 'page' && target.url === url && !beforePrivatePopup.has(target.targetId)), 'real toolbar action popup');
    const privateEval = await runnerFor(cdp, incognitoPopup.targetId);
    await until(() => privateEval(`document.querySelector('#context')?.textContent === '无痕窗口' && document.querySelector('#account-count')?.textContent === '2'`), 'incognito popup hydrated');
    assert.deepEqual(await privateEval('chrome.storage.local.get(null)'), { [STORAGE_KEY]: expected });
    assert.equal(await privateEval(`chrome.windows.getCurrent().then((owner) => owner.incognito)`), true);
    // Hold the account lock from the normal context; the incognito import must wait.
    await regular.evaluate((key) => new Promise((held) => {
      void navigator.locks.request(key, () => new Promise((release) => {
        globalThis.testReleaseAccountLock = release;
        held();
      }));
    }), STORAGE_KEY);
    try {
      assert.equal(await privateEval(`navigator.locks.request(${JSON.stringify(STORAGE_KEY)}, { ifAvailable: true }, (lock) => Boolean(lock))`), false);
      await privateEval(`(() => {
        document.querySelector('#import-open').click();
        document.querySelector('#import-text').value = 'third@example.com';
        document.querySelector('#import-submit').click();
      })()`);
      await until(() => privateEval(`navigator.locks.query().then(({pending}) => pending.some(({name}) => name === ${JSON.stringify(STORAGE_KEY)}))`), 'private import queued');
      assert.equal(await privateEval(`(() => {
        const dialog = document.querySelector('#import-dialog');
        const cancel = new Event('cancel', { cancelable: true });
        dialog.dispatchEvent(cancel);
        return dialog.open && cancel.defaultPrevented && document.querySelector('#import-text').disabled;
      })()`), true);
      assert.deepEqual(await regular.evaluate(() => chrome.storage.local.get(null)), { [STORAGE_KEY]: expected });
      await regular.evaluate(async () => {
        const { mutateAccounts } = await import(chrome.runtime.getURL('store.mjs'));
        const { mergeAccounts } = await import(chrome.runtime.getURL('accounts.mjs'));
        globalThis.testConcurrentImport = mutateAccounts((accounts) => mergeAccounts(accounts, [{ email: 'fourth@example.com', tags: [] }]));
      });
      await until(() => privateEval(`navigator.locks.query().then(({pending}) => pending.filter(({name}) => name === ${JSON.stringify(STORAGE_KEY)}).length === 2)`), 'both imports queued behind the same lock');
    } finally {
      await regular.evaluate(() => globalThis.testReleaseAccountLock());
    }
    await regular.evaluate(() => globalThis.testConcurrentImport);
    await regular.getByText('third@example.com', { exact: true }).waitFor();
    await regular.getByText('fourth@example.com', { exact: true }).waitFor();
    await until(() => privateEval(`!document.querySelector('#import-dialog').open`), 'private import complete');
    assert.equal(await privateEval(`(() => {
      document.querySelector('[data-email="second@example.com"].select').click();
      return document.querySelector('#selected').textContent;
    })()`), '所选邮箱：second@example.com');
    await privateEval(`(() => {
      document.querySelector('[data-email="first@example.com"].icon-button').click();
      document.querySelector('#remove-submit').click();
    })()`);
    await regular.getByText('first@example.com', { exact: true }).waitFor({ state: 'hidden' });
    assert.deepEqual(await privateEval('chrome.storage.local.get(null)'), { [STORAGE_KEY]: [expected[1], { email: 'third@example.com', tags: [] }, { email: 'fourth@example.com', tags: [] }] });
    const beforePrivateLogin = new Set((await targets(cdp)).map((target) => target.targetId));
    // A wrong email causes the clipboard step to fail, preventing navigation.
    await privateEval(`(() => {
      const write = navigator.clipboard.writeText.bind(navigator.clipboard);
      navigator.clipboard.writeText = async (email) => {
        if (email !== 'second@example.com') throw new Error('Wrong email');
        await write(email);
      };
    })()`);
    assert.match(await privateEval(`document.querySelector('#login').textContent`), /复制邮箱并打开官网/);
    await privateEval(`document.querySelector('#login').click()`).catch(async (error) => {
      // A real toolbar popup can close synchronously as its new tab receives focus.
      if ((await targets(cdp)).some(({ targetId }) => targetId === incognitoPopup.targetId)) throw error;
    });
    await checkLogin(cdp, beforePrivateLogin, incognitoTab.browserContextId, 'incognito');
    assert.deepEqual(errors, []);

    await context.close();
    context = await chromium.launchPersistentContext(profile, options);
    const reopened = await context.newPage();
    await reopened.goto(url);
    await reopened.getByText('second@example.com', { exact: true }).waitFor({ timeout: 6000 });
    assert.deepEqual(await reopened.evaluate(() => chrome.storage.local.get(null)), { [STORAGE_KEY]: [expected[1], { email: 'third@example.com', tags: [] }, { email: 'fourth@example.com', tags: [] }] });
  } finally {
    try {
      await context?.close();
    } finally {
      if (dirname(resolve(profile)) === temp) await rm(profile, { recursive: true, force: true });
    }
  }
});
