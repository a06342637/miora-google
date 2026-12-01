import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  credentialExpiry,
  decodeJwt,
  filterAccounts,
  MAX_ACCOUNTS,
  MAX_INPUT,
  mergeAccounts,
  normalizeEmail,
  parseImport,
  sanitizeCredential,
  storedAccounts,
} from '../extension/accounts.mjs';

const b64url = (value) => Buffer.from(JSON.stringify(value)).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fakeJwt = (payload = {}) => `${b64url({ alg: 'RS256', typ: 'JWT' })}.${b64url(payload)}.c2lnbmF0dXJlc2lnbmF0dXJl`;

test('normalizes plain, mailto, and matching Markdown links', () => {
  assert.equal(normalizeEmail(' First@EXAMPLE.COM '), 'first@example.com');
  assert.equal(normalizeEmail('mailto:One@example.com'), 'one@example.com');
  assert.equal(normalizeEmail('[One@example.com](mailto:one@example.com)'), 'one@example.com');
  assert.equal(normalizeEmail('[one@example.com](mailto:two@example.com)'), null);
  assert.equal(normalizeEmail('bad..dots@example.com'), null);
});

test('decodes a JWT payload without touching the signature', () => {
  const token = fakeJwt({ sub: '752959194138040', exp: 1797319128 });
  assert.equal(decodeJwt(token).sub, '752959194138040');
  assert.equal(decodeJwt('not-a-jwt'), null);
});

test('keeps the miora credential from a token record (the 11.txt shape)', () => {
  const token = fakeJwt({ sub: '752959194138040', exp: 1797319128, email: 'richard.martin@mexta.top' });
  const data = { provider: 'miora', nickname: 'richard.martin@mexta.top', tags: ['DE注册', '2026-11-29'], credential: { access_token: token, uid: '752959194138040', expires_at: 1797319128 } };
  const { accounts, skipped } = parseImport(JSON.stringify(data));
  assert.equal(skipped, 0);
  assert.deepEqual(accounts, [{
    email: 'richard.martin@mexta.top',
    tags: ['DE注册', '2026-11-29'],
    credential: { accessToken: token, uid: '752959194138040', expiresAt: 1797319128 },
  }]);
  assert.deepEqual(storedAccounts([data]), accounts);
});

test('derives the mailbox and expiry from the token when only a credential is given', () => {
  const token = fakeJwt({ sub: '42', exp: 1797319128, email: 'only@example.com' });
  const [account] = parseImport(JSON.stringify({ credential: { access_token: token } })).accounts;
  assert.equal(account.email, 'only@example.com');
  assert.equal(account.credential.uid, '42');
  assert.equal(account.credential.expiresAt, 1797319128);
});

test('drops a malformed token but keeps the mailbox entry', () => {
  const [account] = parseImport(JSON.stringify({ email: 'plain@example.com', credential: { access_token: 'synthetic-not-a-real-token' } })).accounts;
  assert.deepEqual(account, { email: 'plain@example.com', tags: [] });
  assert.equal(sanitizeCredential({ access_token: 'x.y.z' }), null);
  assert.equal(sanitizeCredential(null), null);
});

test('accepts arrays, accounts wrappers, JSON lines, and delimited text; skips invalid providers', () => {
  const records = ['[first@example.com](mailto:first@example.com)', { email: 'second@example.com' }, { provider: 'different', email: 'three@example.com' }, 'invalid'];
  for (const payload of [records, { accounts: records }]) {
    const result = parseImport(JSON.stringify(payload));
    assert.equal(result.skipped, 2);
    assert.deepEqual(result.accounts.map((account) => account.email), ['first@example.com', 'second@example.com']);
  }
  assert.deepEqual(parseImport('[first@example.com](mailto:first@example.com)\r\nsecond@example.com，third@example.com').accounts.map(({ email }) => email), ['first@example.com', 'second@example.com', 'third@example.com']);
  const lines = [JSON.stringify({ email: 'line1@example.com' }), JSON.stringify({ email: 'line2@example.com' })].join('\n');
  assert.deepEqual(parseImport(lines).accounts.map(({ email }) => email), ['line1@example.com', 'line2@example.com']);
});

test('uses nickname for a missing, null, or blank email, but not a malformed explicit email', () => {
  const nickname = '[First@example.com](mailto:first@example.com)';
  const records = [{ nickname }, { email: null, nickname }, { email: '  ', nickname }, { email: 'invalid', nickname }, { email: 'second@example.com', nickname }];
  const result = parseImport(JSON.stringify(records));
  assert.deepEqual(result.accounts.map(({ email }) => email), ['first@example.com', 'first@example.com', 'first@example.com', 'second@example.com']);
  assert.equal(result.skipped, 1);
});

test('does not import accounts from a batch marked as a different provider', () => {
  const accounts = ['first@example.com', { provider: 'miora', email: 'second@example.com' }];
  assert.throws(() => parseImport(JSON.stringify({ provider: 'other', accounts })), /没有可导入的 Miora 账号/);
  assert.throws(() => parseImport(JSON.stringify({ provider: null, accounts })), /没有可导入的 Miora 账号/);
  assert.equal(parseImport(JSON.stringify({ provider: ' MIORA ', accounts })).accounts.length, 2);
});

test('deduplicates emails case-insensitively, merges tags and credentials, and searches', () => {
  const initial = parseImport('Z@example.com').accounts;
  const token = fakeJwt({ sub: '9', exp: 1797319128 });
  const incoming = parseImport(JSON.stringify([{ email: 'z@EXAMPLE.com', tags: ['Work'], credential: { access_token: token } }, { email: 'a@example.com' }, 'Z@example.com'])).accounts;
  const result = mergeAccounts(initial, incoming);
  assert.deepEqual([result.added, result.updated, result.unchanged], [1, 1, 1]);
  const zed = result.accounts.find((account) => account.email === 'z@example.com');
  assert.deepEqual(zed.tags, ['Work']);
  assert.equal(zed.credential.accessToken, token);
  assert.deepEqual(filterAccounts(result.accounts).map(({ email }) => email), ['a@example.com', 'z@example.com']);
  assert.deepEqual(filterAccounts(result.accounts, ' WOR '), [{ email: 'z@example.com', tags: ['Work'], credential: { accessToken: token, uid: '9', expiresAt: 1797319128 } }]);
  // Re-importing the same token is a no-op; a different token is an update.
  assert.equal(mergeAccounts(result.accounts, [{ email: 'z@example.com', tags: [], credential: { accessToken: token } }]).unchanged, 1);
  const rotated = fakeJwt({ sub: '9', exp: 1797399999 });
  assert.equal(mergeAccounts(result.accounts, [{ email: 'z@example.com', tags: [], credential: { accessToken: rotated } }]).updated, 1);
});

test('keeps uid when the same token is re-imported without metadata, drops it on rotation', () => {
  const token = fakeJwt({ sub: '11', exp: 1797319128 });
  const first = mergeAccounts([], [{ email: 'a@example.com', tags: [], credential: { accessToken: token, uid: '11', expiresAt: 1797319128 } }]);
  const again = mergeAccounts(first.accounts, [{ email: 'a@example.com', tags: [], credential: { accessToken: token } }]);
  assert.deepEqual(again.accounts[0].credential, { accessToken: token, uid: '11', expiresAt: 1797319128 });
  assert.equal(again.unchanged, 1);
  const rotated = fakeJwt({ sub: '12', exp: 1797399999 });
  const rotatedResult = mergeAccounts(again.accounts, [{ email: 'a@example.com', tags: [], credential: { accessToken: rotated } }]);
  assert.deepEqual(rotatedResult.accounts[0].credential, { accessToken: rotated, uid: '12', expiresAt: 1797399999 });
});

test('reports expiry for stored credentials', () => {
  const now = Math.floor(Date.now() / 1000);
  assert.equal(credentialExpiry({ accessToken: fakeJwt({ exp: now + 3600 }) }).expired, false);
  assert.equal(credentialExpiry({ accessToken: fakeJwt({ exp: now - 3600 }) }).expired, true);
  assert.equal(credentialExpiry({ accessToken: fakeJwt({ exp: now + 8 * 86400 }) }).days, 8);
  assert.equal(credentialExpiry({}), null);
});

test('accepts input at the text limit without dropping the final record', () => {
  const suffix = '\nlast@example.com';
  const text = 'first@example.com\n'.padEnd(MAX_INPUT - suffix.length, ' ') + suffix;
  assert.equal(text.length, MAX_INPUT);
  assert.deepEqual(parseImport(text), {
    accounts: [{ email: 'first@example.com', tags: [] }, { email: 'last@example.com', tags: [] }],
    skipped: 0,
  });
});

test('rejects invalid input and oversized batches or lists', () => {
  assert.throws(() => parseImport('w'.repeat(MAX_INPUT + 1)), /内容过大/);
  assert.throws(() => parseImport('{broken'), /JSON 格式无效/);
  assert.throws(() => parseImport('bad'), /没有可导入/);
  assert.throws(() => parseImport(Array(MAX_ACCOUNTS + 1).fill('a@example.com').join('\n')), /单次最多导入/);
  const batch = parseImport(Array.from({ length: MAX_ACCOUNTS }, (_, i) => `a${i}@example.com`).join('\n')).accounts;
  assert.throws(() => mergeAccounts(batch, [{ email: 'b@example.com', tags: [] }]), /账号列表最多/);
});

test('manifest: spanning incognito, cookie + scripting access limited to the miora origin', () => {
  const manifest = JSON.parse(readFileSync(new URL('../extension/manifest.json', import.meta.url), 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.incognito, 'spanning');
  assert.deepEqual(manifest.permissions.slice().sort(), ['cookies', 'scripting', 'storage', 'tabs']);
  assert.deepEqual(manifest.host_permissions, ['https://miora.design/*', 'https://*.miora.design/*']);
  assert.deepEqual(manifest.background, { service_worker: 'background.mjs', type: 'module' });
  assert.deepEqual(manifest.content_scripts, [{
    matches: ['https://miora.design/*', 'https://*.miora.design/*'],
    js: ['content.mjs'],
    run_at: 'document_start',
  }]);
  for (const key of ['optional_host_permissions', 'optional_permissions']) assert.equal(manifest[key], undefined);
});
