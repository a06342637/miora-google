export const MAX_INPUT = 2 * 1024 * 1024;
export const MAX_ACCOUNTS = 1000;
export const STORAGE_KEY = 'miora.accounts.v1';
export const LOGIN_URL = 'https://miora.design/login';
export const HOME_URL = 'https://miora.design/';
export const SITE_DOMAIN = 'miora.design';

// Storage keys the site itself uses for the logged-in session (see the app bundle:
// Mi() writes authToken/refreshToken, qi() clears them and IndexedDB on logout).
export const AUTH_KEYS = ['authToken', 'refreshToken', '__user_id', '__user_traits', 'user', 'team', 'org'];
export const SESSION_KEYS = ['miora_active_subject'];
export const INDEXED_DB_NAMES = ['miora-session-cache'];

const LOCAL = /^[a-z0-9!#$%&'*+/=?^_`{|}~.-]+$/i;
const HOST = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
// Keep tags as short labels; never accept nested or arbitrary metadata fields.
const TAG = /^[\p{L}\p{N}\p{M} _./:+-]{1,32}$/u;
// Access tokens on this site are RS256 JWTs: header.payload.signature, base64url.
const JWT = /^[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}$/;
// Refresh tokens may be opaque (e.g. Laravel Passport encrypted tokens), so accept
// URL-safe / base64 / opaque printable characters without whitespace or quotes.
const OPAQUE = /^[A-Za-z0-9_\-.=+/:~%]{8,8192}$/;
const UID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const UID_KEY_PATTERN = /^uid:([A-Za-z0-9_-]{1,64})$/;

export function normalizeEmail(value) {
  if (typeof value !== 'string') return null;
  let candidate = value.trim();
  const link = candidate.match(/^\[([^\]\r\n]+)\]\(mailto:([^()\s]+)\)$/i);
  if (link) {
    if (link[1].trim().toLowerCase() !== link[2].toLowerCase()) return null;
    candidate = link[2];
  } else if (/^mailto:/i.test(candidate)) {
    candidate = candidate.slice(7);
  }
  if (candidate.length > 254) return null;
  const pieces = candidate.split('@');
  if (pieces.length !== 2) return null;
  const [local, host] = pieces;
  if (!LOCAL.test(local) || local.length > 64 || local.startsWith('.') || local.endsWith('.') || local.includes('..') || !HOST.test(host)) return null;
  return candidate.toLowerCase();
}

export function isEmailAddress(value) {
  return Boolean(normalizeEmail(value));
}

export function decodeJwt(token) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length < 2) return null;
  try {
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
    const bytes = Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
    const payload = JSON.parse(new TextDecoder().decode(bytes));
    return payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : null;
  } catch {
    return null;
  }
}

function stripBearer(value) {
  return value.trim().replace(/^Bearer\s+/i, '').trim();
}

function isCookieDomainAllowed(domain) {
  if (domain == null || domain === '') return true;
  if (typeof domain !== 'string') return false;
  const host = domain.trim().toLowerCase().replace(/^\./, '');
  return host === SITE_DOMAIN || host.endsWith(`.${SITE_DOMAIN}`);
}

function safeDecodeCookieValue(value) {
  const trimmed = value.trim().replace(/^"(.*)"$/, '$1');
  if (!trimmed.includes('%')) return trimmed;
  try {
    return decodeURIComponent(trimmed);
  } catch {
    return trimmed;
  }
}

function isCookieObjectArray(value) {
  return (
    Array.isArray(value)
    && value.length > 0
    && value.every((item) => item && typeof item === 'object' && !Array.isArray(item) && typeof item.name === 'string' && typeof item.value === 'string')
  );
}

// Extracts a Miora credential from a browser cookie array (e.g. Cookie-Editor export)
// or a semicolon-delimited cookie header string (e.g. "authToken=eyJ...; refreshToken=...").
export function extractCredentialFromCookies(raw) {
  if (isCookieObjectArray(raw)) {
    const extracted = {};
    for (const item of raw) {
      if (!isCookieDomainAllowed(item.domain)) continue;
      const name = item.name.trim();
      const val = safeDecodeCookieValue(item.value);
      if (name === 'authToken' || name === 'access_token' || name === 'accessToken') {
        extracted.access_token = val;
        if (typeof item.expirationDate === 'number' && Number.isFinite(item.expirationDate) && item.expirationDate > 0) {
          extracted.expires_at = item.expirationDate;
        }
      } else if (name === 'refreshToken' || name === 'refresh_token') {
        extracted.refresh_token = val;
      } else if (name === '__user_id' || name === 'uid') {
        extracted.uid = val;
      }
    }
    return sanitizeCredential(extracted);
  }
  if (typeof raw === 'string' && /(?:^|[;\s])(?:authToken|access_token|accessToken)=/i.test(raw)) {
    const extracted = {};
    for (const part of raw.split(';')) {
      const eq = part.indexOf('=');
      if (eq <= 0) continue;
      const name = part.slice(0, eq).trim();
      const val = safeDecodeCookieValue(part.slice(eq + 1));
      if (name === 'authToken' || name === 'access_token' || name === 'accessToken') extracted.access_token = val;
      else if (name === 'refreshToken' || name === 'refresh_token') extracted.refresh_token = val;
      else if (name === '__user_id' || name === 'uid') extracted.uid = val;
    }
    return sanitizeCredential(extracted);
  }
  return null;
}

function parseMaybeJsonObject(value) {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return value;
  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
}

// Turns any accepted record shape into a strict credential object, or null.
export function sanitizeCredential(value) {
  if (typeof value === 'string') {
    const candidate = stripBearer(value);
    if (JWT.test(candidate)) return sanitizeCredential({ access_token: candidate });
    return extractCredentialFromCookies(value);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value.access_token ?? value.accessToken ?? value.token ?? value.authToken;
  if (typeof raw !== 'string') return null;
  const accessToken = stripBearer(raw);
  if (!JWT.test(accessToken)) return null;
  const payload = decodeJwt(accessToken);
  const credential = { accessToken };

  const refreshRaw = value.refresh_token ?? value.refreshToken ?? value.refresh;
  if (typeof refreshRaw === 'string' && OPAQUE.test(refreshRaw.trim())) credential.refreshToken = refreshRaw.trim();

  const uidRaw = value.uid ?? value.user_id ?? value.userId ?? payload?.sub;
  if (typeof uidRaw === 'string' && UID_PATTERN.test(uidRaw.trim())) credential.uid = uidRaw.trim();
  else if (typeof uidRaw === 'number' && Number.isSafeInteger(uidRaw)) credential.uid = String(uidRaw);

  const expRaw = value.expires_at ?? value.expiresAt ?? payload?.exp;
  const expNum = typeof expRaw === 'string' && /^\d+(?:\.\d+)?$/.test(expRaw.trim()) ? Number(expRaw.trim()) : expRaw;
  if (typeof expNum === 'number' && Number.isFinite(expNum) && expNum > 0) {
    // Normalize millisecond timestamps (13+ digits) to UNIX seconds.
    credential.expiresAt = expNum > 1e12 ? Math.floor(expNum / 1000) : Math.floor(expNum);
  }
  return credential;
}

function credentialOf(record) {
  for (const field of ['credential', 'session', 'auth', 'tokens']) {
    if (!Object.hasOwn(record, field) || record[field] == null) continue;
    const candidate = parseMaybeJsonObject(record[field]);
    const cred = Array.isArray(candidate) ? extractCredentialFromCookies(candidate) : sanitizeCredential(candidate);
    if (cred) return cred;
  }
  for (const field of ['cookies', 'cookie']) {
    if (!Object.hasOwn(record, field) || record[field] == null) continue;
    const cred = extractCredentialFromCookies(parseMaybeJsonObject(record[field]));
    if (cred) return cred;
  }
  return sanitizeCredential(record);
}

export function credentialExpiry(credential) {
  if (!credential || typeof credential.accessToken !== 'string') return null;
  const payload = decodeJwt(credential.accessToken);
  // The token's own exp wins; a stored expires_at can go stale after a re-issue.
  const tokenExp = typeof payload?.exp === 'number' && Number.isFinite(payload.exp) ? Math.floor(payload.exp) : null;
  const expiresAt = tokenExp ?? (Number.isFinite(credential.expiresAt) ? credential.expiresAt : null);
  if (!expiresAt) return null;
  const seconds = expiresAt - Math.floor(Date.now() / 1000);
  return { expiresAt, expired: seconds <= 0, seconds, days: Math.max(0, Math.floor(seconds / 86400)) };
}

function sanitizeTags(values) {
  if (!Array.isArray(values)) return [];
  const tags = new Map();
  for (const value of values) {
    if (typeof value !== 'string') continue;
    const tag = value.trim();
    if (TAG.test(tag) && !tags.has(tag.toLowerCase())) tags.set(tag.toLowerCase(), tag);
    if (tags.size >= 8) break;
  }
  return [...tags.values()];
}

function isMioraProvider(record) {
  return !Object.hasOwn(record, 'provider') || (typeof record.provider === 'string' && record.provider.trim().toLowerCase() === 'miora');
}

function sanitizeAccount(record) {
  if (typeof record === 'string') {
    const email = normalizeEmail(record);
    if (email) return { email, tags: [] };
    // Support bare JWT or raw cookie strings (e.g. "authToken=eyJ...; refreshToken=...").
    const credential = sanitizeCredential(record);
    if (credential) {
      const claimEmail = normalizeEmail(decodeJwt(credential.accessToken)?.email);
      const id = claimEmail ?? (credential.uid ? `uid:${credential.uid}` : null);
      if (id) return { email: id, tags: [], credential };
    }
    return null;
  }
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
  if (!isMioraProvider(record)) return null;
  const address = record.email;
  const credential = credentialOf(record);
  const uidKeyMatch = typeof address === 'string' ? address.trim().match(UID_KEY_PATTERN) : null;
  const isValidStoredUidKey = Boolean(uidKeyMatch && credential?.uid && uidKeyMatch[1] === credential.uid);
  const emailMissing = address == null || (typeof address === 'string' && !address.trim()) || isValidStoredUidKey;

  let email = emailMissing
    ? (normalizeEmail(record.nickname)
      ?? normalizeEmail(record.account)
      ?? normalizeEmail(record.mail)
      ?? normalizeEmail(record.username))
    : normalizeEmail(address);

  // A token-only record (with missing email and non-email nickname) falls back to JWT email or uid:<uid>.
  if (!email && emailMissing && credential) {
    email = normalizeEmail(decodeJwt(credential.accessToken)?.email)
      ?? (credential.uid ? `uid:${credential.uid}` : null);
  }
  if (!email) return null;
  const account = { email, tags: sanitizeTags(record.tags) };
  if (credential) account.credential = credential;
  return account;
}

const MARKDOWN_MAILTO = /^\[[^\[\]"\r\n]+\]\(mailto:[^()\s]+\)/i;
const SEPARATOR = /[\s,，;；]/;

function expandJsonPayload(payload) {
  if (Array.isArray(payload)) {
    if (isCookieObjectArray(payload)) {
      const credential = extractCredentialFromCookies(payload);
      return credential ? [{ credential }] : [];
    }
    return payload;
  }
  if (payload && typeof payload === 'object') {
    for (const key of ['accounts', 'items', 'records', 'data']) {
      if (Array.isArray(payload[key])) {
        if (!isMioraProvider(payload)) return [];
        return expandJsonPayload(payload[key]);
      }
    }
  }
  return [payload];
}

// Finds the matching closing brace/bracket for a JSON value starting at `start`,
// ignoring braces inside string literals. Returns the end index (exclusive) or -1.
function findJsonEnd(text, start) {
  const stack = [text[start] === '{' ? '}' : ']'];
  let inString = false;
  let escaped = false;
  for (let i = start + 1; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      stack.push('}');
    } else if (ch === '[') {
      stack.push(']');
    } else if (ch === '}' || ch === ']') {
      if (stack[stack.length - 1] !== ch) return -1;
      stack.pop();
      if (!stack.length) return i + 1;
    }
  }
  return -1;
}

// Parses mixed inputs: JSON arrays, {"accounts":[...]}, browser cookie arrays,
// JSONL (with or without trailing commas), pretty-printed multi-line JSON objects,
// raw cookie lines ("authToken=...; refreshToken=..."), bare JWTs, and plain emails.
function parseRecords(text) {
  if (/^[\[{]/.test(text) && !MARKDOWN_MAILTO.test(text.slice(0, 600))) {
    try {
      return expandJsonPayload(JSON.parse(text));
    } catch {
      // Fall through to stream/mixed parsing.
    }
  }

  const records = [];
  let i = 0;
  const len = text.length;
  while (i < len) {
    while (i < len && SEPARATOR.test(text[i])) i++;
    if (i >= len) break;

    if (text[i] === '}' || text[i] === ']') {
      throw new Error('JSON 格式无效。请检查括号、双引号和逗号。');
    }

    if (text[i] === '{' || (text[i] === '[' && !MARKDOWN_MAILTO.test(text.slice(i, i + 600)))) {
      const end = findJsonEnd(text, i);
      if (end === -1) throw new Error('JSON 格式无效。请检查括号、双引号和逗号。');
      let parsed;
      try {
        parsed = JSON.parse(text.slice(i, end));
      } catch {
        throw new Error('JSON 格式无效。请检查括号、双引号和逗号。');
      }
      records.push(...expandJsonPayload(parsed));
      i = end;
      continue;
    }

    // Raw cookie header line (e.g. "authToken=eyJ...; refreshToken=..."): keep the whole line together.
    const eqPos = text.indexOf('=', i);
    if (eqPos !== -1) {
      const lineEnd = text.indexOf('\n', i);
      const sliceEnd = lineEnd === -1 ? len : lineEnd;
      if (eqPos < sliceEnd) {
        const rawLine = text.slice(i, sliceEnd).trim();
        if (/(?:^|[;\s])(?:authToken|access_token|accessToken)=/i.test(rawLine) && !rawLine.includes('{')) {
          records.push(rawLine);
          i = sliceEnd;
          continue;
        }
      }
    }

    // Plain text entry (email, mailto:, Markdown mailto link, or bare JWT).
    let end = i;
    while (end < len && !/[\r\n,，;；]/.test(text[end])) {
      if (text[end] === '{') break;
      if (end > i && text[end] === '[' && /\s/.test(text[end - 1]) && !MARKDOWN_MAILTO.test(text.slice(end, end + 600))) break;
      end++;
    }
    const token = text.slice(i, end).trim();
    if (token) records.push(token);
    i = end;
  }
  return records;
}

export function parseImport(raw) {
  if (typeof raw !== 'string' || raw.length > MAX_INPUT) throw new Error('导入内容过大，请分批处理。');
  const text = raw.trim();
  if (!text) throw new Error('请输入邮箱、令牌 JSON 或账号列表。');

  const records = parseRecords(text);
  if (records.length > MAX_ACCOUNTS) throw new Error(`单次最多导入 ${MAX_ACCOUNTS} 条，请分批处理。`);
  const accounts = [];
  let skipped = 0;
  for (const record of records) {
    const account = sanitizeAccount(record);
    if (account) accounts.push(account);
    else skipped++;
  }
  if (!accounts.length) throw new Error('没有可导入的 Miora 账号。');
  return { accounts, skipped };
}

export function storedAccounts(value) {
  if (!Array.isArray(value)) return [];
  const accounts = new Map();
  for (const record of value.slice(0, MAX_ACCOUNTS)) {
    const account = sanitizeAccount(record);
    if (account) accounts.set(account.email, account);
  }
  return [...accounts.values()];
}

function sameCredential(a, b) {
  if (!a || !b) return a === b;
  return (
    a.accessToken === b.accessToken
    && a.refreshToken === b.refreshToken
    && a.uid === b.uid
    && a.expiresAt === b.expiresAt
  );
}

function chooseMergedCredential(existingCred, incomingCred) {
  if (!incomingCred) return existingCred;
  if (!existingCred) return incomingCred;
  // Same token re-imported: keep fields the record omits (uid, refreshToken, expiresAt).
  if (existingCred.accessToken === incomingCred.accessToken) {
    return { ...existingCred, ...incomingCred };
  }
  // Never let an expired legacy token (without refresh_token) clobber a still-valid stored token.
  const existingExp = credentialExpiry(existingCred);
  const incomingExp = credentialExpiry(incomingCred);
  if (existingExp && !existingExp.expired && incomingExp?.expired && !incomingCred.refreshToken) {
    return existingCred;
  }
  // A rotated valid token replaces the whole credential so no stale refresh token survives.
  return incomingCred;
}

export function mergeAccounts(existing, incoming) {
  const accounts = new Map(storedAccounts(existing).map((account) => [account.email, account]));
  let added = 0;
  let updated = 0;
  let unchanged = 0;
  for (const raw of incoming) {
    // Callers may hand in already-projected accounts; re-sanitizing keeps the
    // stored shape strict and backfills uid/expiry from the token claims.
    const account = sanitizeAccount(raw);
    if (!account) continue;

    // Upgrade a placeholder "uid:<id>" entry when the same uid is imported with a real email.
    let before = accounts.get(account.email);
    let upgradedFromUidKey = false;
    if (!before && account.credential?.uid) {
      const uidKey = `uid:${account.credential.uid}`;
      if (isEmailAddress(account.email) && accounts.has(uidKey)) {
        before = accounts.get(uidKey);
        accounts.delete(uidKey);
        upgradedFromUidKey = true;
      } else if (!isEmailAddress(account.email)) {
        const byUid = [...accounts.values()].find((item) => item.credential?.uid === account.credential.uid);
        if (byUid) {
          before = byUid;
          account.email = byUid.email;
        }
      }
    }

    if (!before) {
      accounts.set(account.email, account);
      added++;
      continue;
    }
    const tags = sanitizeTags([...before.tags, ...account.tags]);
    const credential = chooseMergedCredential(before.credential, account.credential);
    const next = credential ? { email: account.email, tags, credential } : { email: account.email, tags };
    if (!upgradedFromUidKey && tags.length === before.tags.length && sameCredential(credential, before.credential)) {
      unchanged++;
    } else {
      accounts.set(account.email, next);
      updated++;
    }
  }
  if (accounts.size > MAX_ACCOUNTS) throw new Error(`账号列表最多保存 ${MAX_ACCOUNTS} 个邮箱。请先删除不需要的邮箱。`);
  return { accounts: [...accounts.values()], added, updated, unchanged };
}

// Syncs a refreshed credential from a live miora.design tab back into the matching
// stored account (by uid) so rotated access/refresh tokens survive subsequent switches.
export function syncStoredCredential(existing, incomingCredential) {
  const accounts = storedAccounts(existing);
  const incoming = sanitizeCredential(incomingCredential);
  if (!incoming || !incoming.uid) return { accounts, updated: false };
  const expiry = credentialExpiry(incoming);
  if (expiry?.expired) return { accounts, updated: false };

  const matches = accounts.filter((account) => account.credential?.uid === incoming.uid);
  let target = matches.length === 1 ? matches[0] : null;
  if (!target && matches.length > 1) {
    const claimEmail = normalizeEmail(decodeJwt(incoming.accessToken)?.email);
    if (claimEmail) target = matches.find((account) => account.email === claimEmail) ?? null;
  }
  if (!target) return { accounts, updated: false };

  const before = target.credential;
  if (sameCredential(before, incoming)) return { accounts, updated: false };

  // Never allow an older tab's stale token to overwrite a newer stored token.
  const oldPayload = decodeJwt(before.accessToken);
  const newPayload = decodeJwt(incoming.accessToken);
  const oldExp = typeof oldPayload?.exp === 'number' ? oldPayload.exp : before.expiresAt;
  const newExp = typeof newPayload?.exp === 'number' ? newPayload.exp : incoming.expiresAt;
  if (typeof oldExp === 'number' && typeof newExp === 'number' && newExp < oldExp) {
    return { accounts, updated: false };
  }
  if (typeof oldPayload?.iat === 'number' && typeof newPayload?.iat === 'number' && newPayload.iat < oldPayload.iat) {
    return { accounts, updated: false };
  }

  const nextCredential = before.accessToken === incoming.accessToken
    ? { ...before, ...incoming }
    : incoming;
  if (sameCredential(before, nextCredential)) return { accounts, updated: false };

  const nextAccounts = accounts.map((account) => (
    account.email === target.email ? { ...account, credential: nextCredential } : account
  ));
  return { accounts: nextAccounts, updated: true, email: target.email };
}

export function filterAccounts(accounts, query = '') {
  const needle = query.trim().toLowerCase();
  return accounts.filter(({ email, tags, credential }) => (
    !needle
    || email.includes(needle)
    || tags.some((tag) => tag.toLowerCase().includes(needle))
    || (typeof credential?.uid === 'string' && credential.uid.toLowerCase().includes(needle))
  )).sort((a, b) => a.email.localeCompare(b.email, 'en'));
}
