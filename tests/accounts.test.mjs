import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { filterAccounts, MAX_ACCOUNTS, MAX_INPUT, mergeAccounts, normalizeEmail, parseImport, storedAccounts } from '../extension/accounts.mjs';

test('normalizes plain, mailto, and matching Markdown links', () => {
  assert.equal(normalizeEmail(' First@EXAMPLE.COM '), 'first@example.com');
  assert.equal(normalizeEmail('mailto:One@example.com'), 'one@example.com');
  assert.equal(normalizeEmail('[One@example.com](mailto:one@example.com)'), 'one@example.com');
  assert.equal(normalizeEmail('[one@example.com](mailto:two@example.com)'), null);
  assert.equal(normalizeEmail('bad..dots@example.com'), null);
});

test('reads nickname/tags from the sample shape without retaining arbitrary session data', () => {
  const data = { provider: 'miora', nickname: '[first@example.com](mailto:first@example.com)', tags: ['DE注册', ' 2026-11-29 ', 'DE注册', '<unsafe>', { token: 'synthetic' }], credential: { access_token: 'synthetic-not-a-real-token', uid: 'fake-uid', expires_at: 1 }, cookie: 'synthetic', other: 'discard-me' };
  assert.deepEqual(parseImport(JSON.stringify(data)), { accounts: [{ email: 'first@example.com', tags: ['DE注册', '2026-11-29'] }], skipped: 0 });
  assert.deepEqual(storedAccounts([data]), [{ email: 'first@example.com', tags: ['DE注册', '2026-11-29'] }]);
});

test('accepts arrays, accounts wrappers, and multiline or delimited text; skips invalid providers', () => {
  const records = ['[first@example.com](mailto:first@example.com)', { email: 'second@example.com' }, { provider: 'different', email: 'three@example.com' }, 'invalid'];
  for (const payload of [records, { accounts: records }]) {
    const result = parseImport(JSON.stringify(payload));
    assert.equal(result.skipped, 2);
    assert.deepEqual(result.accounts.map((account) => account.email), ['first@example.com', 'second@example.com']);
  }
  assert.deepEqual(parseImport('[first@example.com](mailto:first@example.com)\r\nsecond@example.com，third@example.com').accounts.map(({ email }) => email), ['first@example.com', 'second@example.com', 'third@example.com']);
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
  assert.throws(() => parseImport(JSON.stringify({ provider: 'other', accounts })), /没有可导入的 Miora 邮箱/);
  assert.throws(() => parseImport(JSON.stringify({ provider: null, accounts })), /没有可导入的 Miora 邮箱/);
  assert.equal(parseImport(JSON.stringify({ provider: ' MIORA ', accounts })).accounts.length, 2);
});

test('deduplicates emails case-insensitively, merges tags and searches', () => {
  const initial = parseImport('Z@example.com').accounts;
  const incoming = parseImport(JSON.stringify([{ email: 'z@EXAMPLE.com', tags: ['Work'] }, { email: 'a@example.com' }, 'Z@example.com'])).accounts;
  const result = mergeAccounts(initial, incoming);
  assert.deepEqual([result.added, result.updated, result.unchanged], [1, 1, 1]);
  assert.deepEqual(filterAccounts(result.accounts).map(({ email }) => email), ['a@example.com', 'z@example.com']);
  assert.deepEqual(filterAccounts(result.accounts, ' WOR '), [{ email: 'z@example.com', tags: ['Work'] }]);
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

test('declares shared extension context for incognito and only local storage permission, with no site access', () => {
  const manifest = JSON.parse(readFileSync(new URL('../extension/manifest.json', import.meta.url), 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.incognito, 'spanning');
  assert.deepEqual(manifest.permissions, ['storage']);
  for (const key of ['host_permissions', 'optional_host_permissions', 'optional_permissions', 'content_scripts', 'background']) assert.equal(manifest[key], undefined);
});
