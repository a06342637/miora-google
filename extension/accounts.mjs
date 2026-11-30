export const MAX_INPUT = 2 * 1024 * 1024;
export const MAX_ACCOUNTS = 1000;
export const STORAGE_KEY = 'miora.accounts.v1';
export const LOGIN_URL = 'https://miora.design/login';
export const HOME_URL = 'https://miora.design/';
export const SITE_DOMAIN = 'miora.design';

// Storage keys the site itself uses for the logged-in session (see the app bundle:
// Vi() writes authToken/refreshToken, Bi() clears them on logout).
export const AUTH_KEYS = ['authToken', 'refreshToken', '__user_id', '__user_traits', 'user', 'team', 'org'];
export const SESSION_KEYS = ['miora_active_subject'];

const LOCAL = /^[a-z0-9!#$%&'*+/=?^_`{|}~.-]+$/i;
const HOST = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
// Keep tags as short labels; never accept nested or arbitrary metadata fields.
const TAG = /^[\p{L}\p{N}\p{M} _./:+-]{1,32}$/u;
// Access tokens on this site are RS256 JWTs: header.payload.signature, base64url.
const JWT = /^[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}$/;
// Refresh tokens may be opaque, so accept the wider base64url/urlsafe alphabet.
const OPAQUE = /^[A-Za-z0-9_\-.=+/]{8,8192}$/;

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

// Turns any accepted record shape into a strict credential object, or null.
export function sanitizeCredential(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value.access_token ?? value.accessToken ?? value.token ?? value.authToken;
  if (typeof raw !== 'string') return null;
  const accessToken = raw.trim();
  if (!JWT.test(accessToken)) return null;
  const payload = decodeJwt(accessToken);
  const credential = { accessToken };

  const refreshRaw = value.refresh_token ?? value.refreshToken ?? value.refresh;
  if (typeof refreshRaw === 'string' && OPAQUE.test(refreshRaw.trim())) credential.refreshToken = refreshRaw.trim();

  const uidRaw = value.uid ?? value.user_id ?? value.userId ?? payload?.sub;
  if (typeof uidRaw === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(uidRaw.trim())) credential.uid = uidRaw.trim();
  else if (typeof uidRaw === 'number' && Number.isSafeInteger(uidRaw)) credential.uid = String(uidRaw);

  const expRaw = value.expires_at ?? value.expiresAt ?? payload?.exp;
  if (typeof expRaw === 'number' && Number.isFinite(expRaw) && expRaw > 0) credential.expiresAt = Math.floor(expRaw);
  return credential;
}

function credentialOf(record) {
  return sanitizeCredential(record.credential) ?? sanitizeCredential(record.session) ?? sanitizeCredential(record);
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
    return email ? { email, tags: [] } : null;
  }
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
  if (!isMioraProvider(record)) return null;
  const address = record.email;
  const emailMissing = address == null || (typeof address === 'string' && !address.trim());
  const credential = credentialOf(record);
  let email = normalizeEmail(emailMissing ? record.nickname : address);
  // A token-only record can still be attached to the mailbox in its own JWT claims.
  if (!email && credential) email = normalizeEmail(record.nickname) ?? normalizeEmail(decodeJwt(credential.accessToken)?.email);
  if (!email) return null;
  const account = { email, tags: sanitizeTags(record.tags) };
  if (credential) account.credential = credential;
  return account;
}

function parseJsonLines(text) {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (!lines.length) return null;
  const out = [];
  for (const line of lines) {
    try {
      out.push(JSON.parse(line));
    } catch {
      return null;
    }
  }
  return out;
}

export function parseImport(raw) {
  if (typeof raw !== 'string' || raw.length > MAX_INPUT) throw new Error('导入内容过大，请分批处理。');
  const text = raw.trim();
  if (!text) throw new Error('请输入邮箱、令牌 JSON 或账号列表。');

  let records;
  if (/^[\[{]/.test(text) && !/^\[[^\[\]"\r\n]+\]\(mailto:/i.test(text)) {
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      payload = parseJsonLines(text);
      if (payload === null) throw new Error('JSON 格式无效。请检查括号、双引号和逗号。');
    }
    if (Array.isArray(payload)) records = payload;
    else if (Array.isArray(payload?.accounts)) records = isMioraProvider(payload) ? payload.accounts : [];
    else records = [payload];
  } else {
    records = text.split(/[\r\n,，;；]+/).map((entry) => entry.trim()).filter(Boolean);
  }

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

// Token identity defines the session; uid/expiry are derived from it, so a re-import
// of the same token without metadata stays a no-op.
function sameCredential(a, b) {
  if (!a || !b) return a === b;
  return a.accessToken === b.accessToken && a.refreshToken === b.refreshToken;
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
    const before = accounts.get(account.email);
    if (!before) {
      accounts.set(account.email, account);
      added++;
      continue;
    }
    const tags = sanitizeTags([...before.tags, ...account.tags]);
    // Same token re-imported: keep fields the record omits (uid, refreshToken).
    // A rotated token replaces the whole credential so no stale refresh token survives.
    let credential = before.credential;
    if (account.credential) {
      credential = before.credential && before.credential.accessToken === account.credential.accessToken
        ? { ...before.credential, ...account.credential }
        : account.credential;
    }
    const next = credential ? { email: account.email, tags, credential } : { email: account.email, tags };
    if (tags.length === before.tags.length && sameCredential(credential, before.credential)) {
      unchanged++;
    } else {
      accounts.set(account.email, next);
      updated++;
    }
  }
  if (accounts.size > MAX_ACCOUNTS) throw new Error(`账号列表最多保存 ${MAX_ACCOUNTS} 个邮箱。请先删除不需要的邮箱。`);
  return { accounts: [...accounts.values()], added, updated, unchanged };
}

export function filterAccounts(accounts, query = '') {
  const needle = query.trim().toLowerCase();
  return accounts.filter(({ email, tags }) => !needle || email.includes(needle) || tags.some((tag) => tag.toLowerCase().includes(needle)))
    .sort((a, b) => a.email.localeCompare(b.email, 'en'));
}
