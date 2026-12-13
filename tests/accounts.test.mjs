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
  syncStoredCredential,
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

test('keeps refresh_token from the new miora record shape and normalizes expires_at', () => {
  const token = fakeJwt({ sub: '757218380000001', iat: 1797066017.025, exp: 1798362017.013 });
  const refresh = 'def50200' + 'a9B8c7D6e5F4_-'.repeat(58);
  const data = {
    provider: 'miora',
    nickname: 'demo.user@example.com',
    tags: ['SE注册', '2026-12-12'],
    credential: { access_token: token, refresh_token: refresh, uid: '757218380000001', expires_at: 1798362017 },
  };
  const { accounts, skipped } = parseImport(JSON.stringify(data));
  assert.equal(skipped, 0);
  assert.deepEqual(accounts, [{
    email: 'demo.user@example.com',
    tags: ['SE注册', '2026-12-12'],
    credential: { accessToken: token, refreshToken: refresh, uid: '757218380000001', expiresAt: 1798362017 },
  }]);
  // Re-importing same access token with a newly added refresh_token triggers an update.
  const withoutRefresh = [{ email: 'demo.user@example.com', tags: ['SE注册'], credential: { accessToken: token, uid: '757218380000001', expiresAt: 1798362017 } }];
  const merged = mergeAccounts(withoutRefresh, accounts);
  assert.equal(merged.updated, 1);
  assert.equal(merged.accounts[0].credential.refreshToken, refresh);
  // Millisecond and string expires_at normalize to UNIX seconds.
  assert.equal(sanitizeCredential({ access_token: token, expires_at: 1798362017000 }).expiresAt, 1798362017);
  assert.equal(sanitizeCredential({ access_token: token, expires_at: '1798362017' }).expiresAt, 1798362017);
  // filterAccounts also matches by uid.
  assert.equal(filterAccounts(accounts, '757218380000001').length, 1);
});

test('supports mixed email + JSON imports, trailing commas, and concatenated pretty JSON', () => {
  const token = fakeJwt({ sub: '757218380000001', exp: 1798362017 });
  const mixed = [
    'first@example.com',
    JSON.stringify({ provider: 'miora', nickname: 'second@example.com', credential: { access_token: token, refresh_token: 'opaque-refresh-123456' } }),
  ].join('\n');
  const mixedResult = parseImport(mixed);
  assert.equal(mixedResult.skipped, 0);
  assert.deepEqual(mixedResult.accounts.map((a) => a.email), ['first@example.com', 'second@example.com']);
  assert.equal(mixedResult.accounts[1].credential.refreshToken, 'opaque-refresh-123456');

  const trailingCommas = [
    JSON.stringify({ nickname: 'a@example.com' }) + ',',
    JSON.stringify({ nickname: 'b@example.com' }) + ',',
  ].join('\n');
  assert.deepEqual(parseImport(trailingCommas).accounts.map((a) => a.email), ['a@example.com', 'b@example.com']);

  const prettyConcat = `${JSON.stringify({ nickname: 'p1@example.com' }, null, 2)}\n${JSON.stringify({ nickname: 'p2@example.com' }, null, 2)}`;
  assert.deepEqual(parseImport(prettyConcat).accounts.map((a) => a.email), ['p1@example.com', 'p2@example.com']);

  // Plain email followed by a JSON array separated by space.
  const emailThenArray = `first@example.com ${JSON.stringify([{ nickname: 'second@example.com' }])}`;
  assert.deepEqual(parseImport(emailThenArray).accounts.map((a) => a.email), ['first@example.com', 'second@example.com']);

  // Stray closing braces are rejected as invalid JSON rather than silently skipped.
  assert.throws(() => parseImport('{"nickname":"a@example.com"}}'), /JSON 格式无效/);

  // Malformed explicit email is never bypassed by nickname even when a credential is present.
  assert.throws(
    () => parseImport(JSON.stringify({ email: 'not-an-email', nickname: 'fallback@example.com', credential: { access_token: token } })),
    /没有可导入的 Miora 账号/,
  );

  // Backfilling uid/expiresAt on an existing same-token credential counts as an update.
  const bareToken = fakeJwt({ iss: 'https://miora.design' });
  const before = [{ email: 'meta@example.com', tags: [], credential: { accessToken: bareToken } }];
  const filled = mergeAccounts(before, [{ email: 'meta@example.com', tags: [], credential: { accessToken: bareToken, uid: '555', expiresAt: 1798362017 } }]);
  assert.equal(filled.updated, 1);
  assert.equal(filled.accounts[0].credential.uid, '555');
});

test('syncStoredCredential updates rotated tokens by uid and rejects stale or unknown tokens', () => {
  const now = Math.floor(Date.now() / 1000);
  const oldToken = fakeJwt({ sub: '757218380000001', iat: now - 86400, exp: now + 5 * 86400 });
  const newToken = fakeJwt({ sub: '757218380000001', iat: now, exp: now + 15 * 86400 });
  const staleToken = fakeJwt({ sub: '757218380000001', iat: now - 2 * 86400, exp: now + 4 * 86400 });
  const expiredToken = fakeJwt({ sub: '757218380000001', iat: now - 20 * 86400, exp: now - 60 });
  const otherUidToken = fakeJwt({ sub: '999999999', iat: now, exp: now + 15 * 86400 });

  const initial = [{
    email: 'demo.user@example.com',
    tags: ['SE注册'],
    credential: { accessToken: oldToken, refreshToken: 'refresh-old-token-1', uid: '757218380000001', expiresAt: now + 5 * 86400 },
  }];

  // Rotated token pair updates the matching account.
  const rotated = syncStoredCredential(initial, { accessToken: newToken, refreshToken: 'refresh-new-token-2', uid: '757218380000001' });
  assert.equal(rotated.updated, true);
  assert.equal(rotated.email, 'demo.user@example.com');
  assert.equal(rotated.accounts[0].credential.accessToken, newToken);
  assert.equal(rotated.accounts[0].credential.refreshToken, 'refresh-new-token-2');

  // Re-syncing identical token is a no-op.
  assert.equal(syncStoredCredential(rotated.accounts, { accessToken: newToken, refreshToken: 'refresh-new-token-2', uid: '757218380000001' }).updated, false);
  // Stale token from an older tab must never overwrite a newer stored token.
  assert.equal(syncStoredCredential(rotated.accounts, { accessToken: staleToken, refreshToken: 'refresh-stale-000', uid: '757218380000001' }).updated, false);
  // Expired token is ignored.
  assert.equal(syncStoredCredential(rotated.accounts, { accessToken: expiredToken, refreshToken: 'refresh-expired-0', uid: '757218380000001' }).updated, false);
  // Unknown uid is ignored (never creates unimported accounts).
  const unknown = syncStoredCredential(rotated.accounts, { accessToken: otherUidToken, refreshToken: 'refresh-other-123', uid: '999999999' });
  assert.equal(unknown.updated, false);
  assert.equal(unknown.accounts.length, 1);
});

test('supports old and new records together, Bearer prefix, stringified credential, and null refresh_token', () => {
  const now = Math.floor(Date.now() / 1000);
  const oldJwt = fakeJwt({ sub: '1001', iat: now - 86400, exp: now + 10 * 86400 });
  const newJwt = fakeJwt({ sub: '1002', iat: now, exp: now + 15 * 86400 });
  const strJwt = fakeJwt({ sub: '1003', iat: now, exp: now + 15 * 86400 });
  const refresh = 'opaque_refresh_value_1234567890';
  const batch = [
    JSON.stringify({ provider: 'miora', nickname: 'old@example.com', tags: ['DE注册'], credential: { access_token: oldJwt, refresh_token: null, uid: '1001', expires_at: now + 10 * 86400 } }),
    JSON.stringify({ provider: 'miora', nickname: 'new@example.com', tags: ['SE注册'], credential: { access_token: `Bearer ${newJwt}`, refresh_token: refresh, uid: '1002', expires_at: now + 15 * 86400 } }),
    JSON.stringify({ provider: 'miora', nickname: 'str@example.com', credential: JSON.stringify({ access_token: strJwt, refresh_token: '' }) }),
  ].join('\n');

  const { accounts, skipped } = parseImport(batch);
  assert.equal(skipped, 0);
  assert.equal(accounts.length, 3);
  assert.equal(accounts[0].credential.refreshToken, undefined);
  assert.equal(accounts[1].credential.accessToken, newJwt);
  assert.equal(accounts[1].credential.refreshToken, refresh);
  assert.equal(accounts[2].credential.accessToken, strJwt);
  assert.equal(accounts[2].credential.refreshToken, undefined);

  // Re-importing old format (same access_token, no refresh_token) keeps existing refreshToken.
  const keepRefresh = mergeAccounts(accounts, [{ email: 'new@example.com', tags: [], credential: { accessToken: newJwt } }]);
  assert.equal(keepRefresh.unchanged, 1);
  assert.equal(keepRefresh.accounts.find((a) => a.email === 'new@example.com').credential.refreshToken, refresh);

  // An expired legacy token (without refresh_token) never overwrites a valid stored token.
  const expiredOld = fakeJwt({ sub: '1002', iat: now - 30 * 86400, exp: now - 3600 });
  const protectedMerge = mergeAccounts(accounts, [{ email: 'new@example.com', tags: [], credential: { accessToken: expiredOld } }]);
  assert.equal(protectedMerge.unchanged, 1);
  assert.equal(protectedMerge.accounts.find((a) => a.email === 'new@example.com').credential.accessToken, newJwt);
});

test('supports browser cookie exports, raw cookie strings, bare JWTs, and uid fallback upgrade', () => {
  const now = Math.floor(Date.now() / 1000);
  const jwt1 = fakeJwt({ sub: '888001', iat: now, exp: now + 14 * 86400 });
  const jwt2 = fakeJwt({ sub: '888002', iat: now, exp: now + 14 * 86400 });
  const refresh = 'cookie_refresh_token_abcdef123456';

  // 1. Cookie-Editor JSON array (ignores cookies for non-miora domains).
  const cookieArray = [
    { name: 'authToken', value: encodeURIComponent(jwt1), domain: '.miora.design', path: '/', secure: true },
    { name: 'refreshToken', value: refresh, domain: 'miora.design', path: '/' },
    { name: 'authToken', value: jwt2, domain: 'other-site.example', path: '/' },
  ];
  const fromArray = parseImport(JSON.stringify(cookieArray)).accounts;
  assert.equal(fromArray.length, 1);
  assert.equal(fromArray[0].email, 'uid:888001');
  assert.equal(fromArray[0].credential.accessToken, jwt1);
  assert.equal(fromArray[0].credential.refreshToken, refresh);
  // Idempotent through storedAccounts re-sanitization.
  assert.deepEqual(storedAccounts(fromArray), fromArray);

  // 2. Raw cookie header string + bare JWT.
  const rawCookie = `i18nextLng=zh-CN; authToken=${jwt2}; refreshToken=${refresh}`;
  const fromRaw = parseImport(rawCookie).accounts;
  assert.equal(fromRaw.length, 1);
  assert.equal(fromRaw[0].email, 'uid:888002');
  assert.equal(fromRaw[0].credential.refreshToken, refresh);

  const fromBareJwt = parseImport(jwt1).accounts;
  assert.equal(fromBareJwt[0].email, 'uid:888001');

  // 3. Account object carrying a `cookie` string field.
  const withCookieField = parseImport(JSON.stringify({ nickname: 'cookie.user@example.com', cookie: `authToken=${jwt1}` })).accounts;
  assert.equal(withCookieField[0].email, 'cookie.user@example.com');
  assert.equal(withCookieField[0].credential.accessToken, jwt1);

  // 4. Upgrading a uid:<id> entry when the same uid is later imported with a real email.
  const upgraded = mergeAccounts(fromArray, [{ email: 'real@example.com', tags: ['SE注册'], credential: { accessToken: jwt1 } }]);
  assert.equal(upgraded.accounts.length, 1);
  assert.equal(upgraded.updated, 1);
  assert.equal(upgraded.accounts[0].email, 'real@example.com');
  assert.equal(upgraded.accounts[0].credential.refreshToken, refresh);

  // 5. Importing a bare cookie for an already-known uid merges into the real email entry without duplicating.
  const jwt1New = fakeJwt({ sub: '888001', iat: now + 60, exp: now + 15 * 86400 });
  const mergedBack = mergeAccounts(upgraded.accounts, parseImport(`authToken=${jwt1New}; refreshToken=new_refresh_token_123456`).accounts);
  assert.equal(mergedBack.accounts.length, 1);
  assert.equal(mergedBack.accounts[0].email, 'real@example.com');
  assert.equal(mergedBack.accounts[0].credential.accessToken, jwt1New);
  assert.equal(mergedBack.accounts[0].credential.refreshToken, 'new_refresh_token_123456');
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
