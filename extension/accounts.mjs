export const MAX_INPUT = 512 * 1024;
export const MAX_ACCOUNTS = 1000;
export const STORAGE_KEY = 'miora.accounts.v1';
export const LOGIN_URL = 'https://miora.design/login';

const LOCAL = /^[a-z0-9!#$%&'*+/=?^_`{|}~.-]+$/i;
const HOST = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
// Keep tags as short labels; never accept nested or arbitrary metadata fields.
const TAG = /^[\p{L}\p{N}\p{M} _./:+-]{1,32}$/u;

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
  const email = normalizeEmail(emailMissing ? record.nickname : address);
  return email ? { email, tags: sanitizeTags(record.tags) } : null;
}

export function parseImport(raw) {
  if (typeof raw !== 'string' || raw.length > MAX_INPUT) throw new Error('导入内容过大，请分批处理。');
  const text = raw.trim();
  if (!text) throw new Error('请输入邮箱或 JSON。');

  let records;
  if (/^[\[{]/.test(text) && !/^\[[^\[\]"\r\n]+\]\(mailto:/i.test(text)) {
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new Error('JSON 格式无效。请检查括号、双引号和逗号。');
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
  if (!accounts.length) throw new Error('没有可导入的 Miora 邮箱。');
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

export function mergeAccounts(existing, incoming) {
  const accounts = new Map(storedAccounts(existing).map((account) => [account.email, account]));
  let added = 0;
  let updated = 0;
  let unchanged = 0;
  for (const account of incoming) {
    const before = accounts.get(account.email);
    if (!before) {
      accounts.set(account.email, account);
      added++;
      continue;
    }
    const tags = sanitizeTags([...before.tags, ...account.tags]);
    if (tags.length === before.tags.length) {
      unchanged++;
    } else {
      accounts.set(account.email, { email: account.email, tags });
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
