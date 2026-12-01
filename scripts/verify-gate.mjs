// Unit-check the content script gate: hide the notice only while the token is valid.
// Usage: node scripts/verify-gate.mjs
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const extension = fileURLToPath(new URL('../extension/', import.meta.url));
const b64url = (value) => Buffer.from(JSON.stringify(value)).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const make = (expOffset) => `${b64url({ alg: 'RS256' })}.${b64url({ sub: '1', iat: Math.floor(Date.now() / 1000) + expOffset - 3600, exp: Math.floor(Date.now() / 1000) + expOffset })}.c2ln`;
let failed = 0;

async function run(label, token, expectHidden) {
  const profile = await mkdtemp(join(tmpdir(), 'miora-gate-'));
  const context = await chromium.launchPersistentContext(profile, {
    channel: 'chromium',
    headless: true,
    args: ['--no-first-run', `--disable-extensions-except=${resolve(extension)}`, `--load-extension=${resolve(extension)}`],
  });
  context.setDefaultTimeout(20000);
  try {
    const site = await context.newPage();
    await site.goto('https://miora.design/', { waitUntil: 'domcontentloaded' });
    await site.evaluate((value) => localStorage.setItem('authToken', value), token);
    await site.waitForTimeout(1500);
    const removed = await site.evaluate(async () => {
      const list = document.createElement('ol');
      const item = document.createElement('li');
      item.textContent = '登录已过期，请重新登录';
      list.append(item);
      document.body.append(list);
      await new Promise((r) => setTimeout(r, 1500));
      return !item.isConnected;
    });
    const ok = removed === expectHidden;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${label} (removed=${removed}, expected=${expectHidden})`);
    if (!ok) failed++;
  } catch (error) {
    failed++;
    console.log(`ERROR ${label} ${error.message}`);
  } finally {
    await context.close().catch(() => {});
    await rm(profile, { recursive: true, force: true }).catch(() => {});
  }
}

await run('valid token → notice hidden', make(15 * 86400), true);
await run('expired token → notice kept', make(-60), false);
process.exitCode = failed ? 1 : 0;
