import { STORAGE_KEY, credentialExpiry, filterAccounts, isEmailAddress, mergeAccounts, parseImport, storedAccounts, LOGIN_URL } from './accounts.mjs';
import { mutateAccounts, readAccounts } from './store.mjs';

const get = (id) => document.getElementById(id);
let accounts = [];
let selected = null;
let pendingRemoval = null;
let loaded = false;
let busy = false;

// Switching must survive the popup closing (activating a tab tears it down), so the
// work is handed to the background service worker and we only wait for the receipt.
function askBackground(message, timeout = 40000) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => finish({ ok: false, error: '后台执行超时，请确认页面是否已加载完成。' }), timeout);
    try {
      chrome.runtime.sendMessage(message, (reply) => {
        if (chrome.runtime.lastError) finish({ ok: false, error: chrome.runtime.lastError.message });
        else finish(reply ?? { ok: false, error: '后台没有响应，请重新打开扩展再试。' });
      });
    } catch (cause) {
      finish({ ok: false, error: cause instanceof Error ? cause.message : String(cause) });
    }
  });
}
// In spanning mode, the extension page runs in the regular profile even when its
// toolbar popup belongs to an incognito window. Capture the owning window once.
const ownerWindow = chrome.windows.getCurrent().then((window) => {
  if (!Number.isInteger(window.id) || typeof window.incognito !== 'boolean') return null;
  return { id: window.id, incognito: window.incognito };
}).catch(() => null);
void ownerWindow.then((window) => {
  get('context').textContent = !window ? '窗口未知' : window.incognito ? '无痕窗口' : '普通窗口';
});

function status(message = '', error = false) {
  get('status').textContent = message;
  get('status').classList.toggle('error', error);
}

function accountByEmail(email) {
  return accounts.find((account) => account.email === email) ?? null;
}

function tokenBadge(account) {
  if (!account.credential) return { text: '仅邮箱', tone: 'muted' };
  const info = credentialExpiry(account.credential);
  if (!info) return { text: '有令牌', tone: 'ok' };
  if (info.expired) {
    return account.credential.refreshToken
      ? { text: '可自动续期', tone: 'warn' }
      : { text: '令牌已过期', tone: 'bad' };
  }
  if (info.days >= 1) return { text: `令牌剩余 ${info.days} 天`, tone: 'ok' };
  return { text: `令牌剩余 ${Math.max(1, Math.floor(info.seconds / 3600))} 小时`, tone: 'warn' };
}

function credentialLine(account) {
  if (!account?.credential) return '无登录令牌：只能复制邮箱并在官网手动登录。';
  const info = credentialExpiry(account.credential);
  const bits = [];
  if (account.credential.uid) bits.push(`用户 ID ${account.credential.uid}`);
  if (account.credential.refreshToken) bits.push('含刷新令牌');
  if (info) {
    const when = new Date(info.expiresAt * 1000).toLocaleString('zh-CN', { hour12: false });
    if (info.expired) {
      bits.push(account.credential.refreshToken ? `访问令牌已于 ${when} 过期（切换时尝试自动续期）` : `令牌已于 ${when} 过期`);
    } else {
      bits.push(`令牌到期 ${when}（剩余 ${info.days} 天）`);
    }
  } else {
    bits.push('令牌有效期未知');
  }
  return bits.join(' · ');
}

function render() {
  const filtered = filterAccounts(accounts, get('search').value);
  const list = get('accounts');
  const currentFocus = document.activeElement;
  const focusEmail = currentFocus?.dataset?.email;
  get('account-count').textContent = get('search').value.trim() ? `${filtered.length} / ${accounts.length}` : String(accounts.length);
  if (selected && !filtered.some(({ email }) => email === selected)) selected = null;
  list.replaceChildren();
  list.hidden = !filtered.length;
  get('empty').hidden = Boolean(filtered.length);
  get('empty-title').textContent = !loaded ? '无法读取账号' : accounts.length ? '没有匹配的账号' : '还没有添加账号';
  get('empty-detail').textContent = !loaded ? '请重新打开扩展。' : accounts.length ? '换一个邮箱或标签试试。' : '导入账号令牌，开始批量切换。';
  for (const account of filtered) {
    const { email, tags } = account;
    const badge = tokenBadge(account);
    const row = document.createElement('li');
    row.className = 'account';
    const select = document.createElement('button');
    select.className = 'select';
    select.type = 'button';
    select.dataset.email = email;
    select.title = email;
    select.setAttribute('aria-pressed', String(email === selected));
    const name = document.createElement('span');
    name.className = 'email';
    name.textContent = email;
    select.append(name);
    const sub = document.createElement('span');
    sub.className = 'tags';
    if (tags.length) sub.textContent = tags.join(' · ');
    const chip = document.createElement('span');
    chip.className = `badge ${badge.tone}`;
    chip.textContent = badge.text;
    if (tags.length) sub.append(' · ');
    sub.append(chip);
    select.append(sub);
    select.addEventListener('click', () => {
      selected = selected === email ? null : email;
      status();
      render();
    });
    const toggle = document.createElement('button');
    toggle.className = 'row-switch';
    toggle.type = 'button';
    toggle.dataset.email = email;
    toggle.textContent = '切换';
    toggle.title = account.credential ? `清理本站 Cookie 并切换到 ${email}` : '该账号没有登录令牌';
    toggle.setAttribute('aria-label', account.credential ? `切换到 ${email}` : `${email} 没有登录令牌`);
    toggle.disabled = !account.credential || busy;
    toggle.addEventListener('click', () => {
      selected = email;
      render();
      void runSwitch(account);
    });
    const remove = document.createElement('button');
    remove.className = 'icon-button';
    remove.type = 'button';
    remove.dataset.email = email;
    remove.textContent = '×';
    remove.disabled = busy;
    remove.setAttribute('aria-label', `移除 ${email}`);
    remove.addEventListener('click', () => openRemove(email));
    row.append(select, toggle, remove);
    list.append(row);
    if (focusEmail === email) {
      const target = currentFocus.classList.contains('row-switch') ? toggle : currentFocus.classList.contains('select') ? select : remove;
      target.focus({ preventScroll: true });
    }
  }
  const account = selected ? accountByEmail(selected) : null;
  get('selected').textContent = account ? account.email : '选中账号后，可一键清理本站 Cookie 并切换登录。';
  get('meta').hidden = !account || !account.tags.length;
  get('meta').textContent = account && account.tags.length ? `标签：${account.tags.join(' · ')}` : '';
  get('token').hidden = !account;
  get('token').textContent = account ? credentialLine(account) : '';
  get('switch').disabled = !account?.credential || busy;
  get('switch').textContent = account && !account.credential ? '无令牌可切换' : '切换账号';
  get('copy').disabled = !account || busy;
  get('copy').textContent = account && !isEmailAddress(account.email) ? '复制用户 ID' : '复制邮箱';
  get('login').disabled = busy;
  get('signout').disabled = busy;
  get('import-open').disabled = !loaded || busy;
}

async function runSwitch(account) {
  const latest = account ? (accountByEmail(account.email) ?? account) : null;
  if (busy || !latest?.credential) return;
  const info = credentialExpiry(latest.credential);
  busy = true;
  render();
  status(
    info?.expired
      ? (latest.credential.refreshToken
        ? '访问令牌已过期，将写入刷新令牌尝试自动续期，正在清理本站 Cookie…'
        : '注意：该令牌已过期，切换后可能仍需重新登录。正在清理本站 Cookie…')
      : `正在清理本站 Cookie 并切换到 ${latest.email}…`,
  );
  try {
    const owner = await ownerWindow;
    if (!owner) throw new Error('无法确定当前窗口');
    const result = await askBackground({ type: 'miora:switch', windowId: owner.id, account: latest });
    if (!result.ok) throw new Error(result.error);
    status(`已清理 ${result.removed} 个 Cookie，并切换到 ${latest.email}${result.loaded ? '' : '（页面加载较慢，请稍候）'}。`);
  } catch (cause) {
    status(`切换失败：${cause instanceof Error ? cause.message : '未知错误'}`, true);
  } finally {
    busy = false;
    render();
  }
}

async function runSignOut() {
  if (busy) return;
  busy = true;
  render();
  status('正在清理本站 Cookie 与本地登录状态…');
  try {
    const owner = await ownerWindow;
    if (!owner) throw new Error('无法确定当前窗口');
    const result = await askBackground({ type: 'miora:signout', windowId: owner.id });
    if (!result.ok) throw new Error(result.error);
    status(`已清理本站 ${result.removed} 个 Cookie${result.tabId ? ' 并刷新页面' : ''}。`);
  } catch (cause) {
    status(`清理失败：${cause instanceof Error ? cause.message : '未知错误'}`, true);
  } finally {
    busy = false;
    render();
  }
}

function openRemove(email) {
  pendingRemoval = email;
  get('remove-error').hidden = true;
  get('remove-error').textContent = '';
  get('remove-description').textContent = email;
  get('remove-dialog').showModal();
}

get('search').addEventListener('input', render);
get('import-open').disabled = true;
get('import-open').addEventListener('click', () => {
  get('import-error').hidden = true;
  get('import-dialog').showModal();
  get('import-text').focus();
});
const importControls = ['import-close', 'import-cancel', 'import-submit', 'import-text'];
for (const key of ['import-close', 'import-cancel']) get(key).addEventListener('click', () => get('import-dialog').close());
get('import-dialog').addEventListener('cancel', (event) => {
  if (get('import-submit').disabled) event.preventDefault();
});
get('import-dialog').addEventListener('close', () => {
  if (get('import-dialog').open) return;
  get('import-text').value = '';
  get('import-error').textContent = '';
  get('import-error').hidden = true;
});
get('import-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const submit = get('import-submit');
  if (submit.disabled) return;
  const editor = get('import-text');
  const error = get('import-error');
  error.hidden = true;
  for (const key of importControls) get(key).disabled = true;
  let retryInput = null;
  try {
    const { accounts: input, skipped } = parseImport(editor.value);
    // Only projected account metadata can be restored after a failed write.
    retryInput = JSON.stringify(input);
    editor.value = '';
    const result = await mutateAccounts((existing) => {
      const merged = mergeAccounts(existing, input);
      return merged.added === 0 && merged.updated === 0 ? { ...merged, skipWrite: true } : merged;
    });
    accounts = result.accounts;
    get('search').value = '';
    get('import-dialog').close();
    render();
    status(`新增 ${result.added} · 更新 ${result.updated} · 重复 ${result.unchanged} · 跳过 ${skipped}`);
  } catch (cause) {
    const reason = cause instanceof Error && /^(导入内容|请输入|JSON 格式|单次最多|没有可导入|账号列表最多)/.test(cause.message)
      ? cause.message : '无法保存账号，请重试。';
    if (get('import-dialog').open) {
      if (retryInput !== null) editor.value = retryInput;
      error.textContent = reason;
      error.hidden = false;
    } else status(reason, true);
  } finally {
    for (const key of importControls) get(key).disabled = false;
    if (!error.hidden && get('import-dialog').open) editor.focus();
    else if (!get('import-dialog').open) get('import-open').focus();
  }
});
get('remove-cancel').addEventListener('click', () => get('remove-dialog').close());
get('remove-dialog').addEventListener('cancel', (event) => {
  if (get('remove-submit').disabled) event.preventDefault();
});
get('remove-dialog').addEventListener('close', () => {
  if (!get('remove-dialog').open) pendingRemoval = null;
});
get('remove-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const submit = get('remove-submit');
  const email = pendingRemoval;
  if (!email || submit.disabled) return;
  const cancel = get('remove-cancel');
  const error = get('remove-error');
  error.hidden = true;
  submit.disabled = cancel.disabled = true;
  try {
    const result = await mutateAccounts((existing) => ({ accounts: existing.filter((account) => account.email !== email) }));
    accounts = result.accounts;
    get('remove-dialog').close();
    render();
    get('search').focus();
    status('已从本地列表移除账号。');
  } catch {
    error.textContent = '移除失败，请重试。';
    error.hidden = false;
  } finally {
    submit.disabled = cancel.disabled = false;
    if (!error.hidden && get('remove-dialog').open) submit.focus();
  }
});
get('copy').addEventListener('click', async () => {
  if (!selected) return;
  const isMail = isEmailAddress(selected);
  const value = isMail ? selected : selected.replace(/^uid:/, '');
  try {
    await navigator.clipboard.writeText(value);
    status(isMail ? '已复制邮箱。请在 Miora 登录页粘贴。' : '已复制用户 ID。');
  } catch {
    status(isMail ? '无法访问剪贴板，请手动选择并复制所选邮箱。' : '无法访问剪贴板，请手动复制。', true);
  }
});
get('login').addEventListener('click', async () => {
  if (busy) return;
  const button = get('login');
  const email = selected && isEmailAddress(selected) ? selected : null;
  let copied = false;
  button.disabled = true;
  status();
  try {
    if (email) {
      try {
        // Copy while the popup is still focused; opening a new tab can close it.
        await navigator.clipboard.writeText(email);
        copied = true;
      } catch {
        status('无法访问剪贴板。请手动复制邮箱，再点一次已选账号取消选择，即可单独打开官网。', true);
        return;
      }
    }
    const owner = await ownerWindow;
    if (!owner) throw new Error('Unknown window');
    const current = await chrome.windows.get(owner.id);
    // Never fall back to a window from a different browsing session.
    if (current.incognito !== owner.incognito) throw new Error('Window context mismatch');
    await chrome.tabs.create({ windowId: owner.id, url: LOGIN_URL, active: true });
  } catch {
    status(copied ? '已复制邮箱，但未能打开登录页。请在此窗口手动访问 Miora。' : '无法在当前窗口打开登录页，请在此窗口手动访问 Miora。', true);
  } finally {
    button.disabled = busy;
  }
});
get('switch').addEventListener('click', () => {
  const account = selected ? accountByEmail(selected) : null;
  if (account) void runSwitch(account);
});
get('signout').addEventListener('click', () => void runSignOut());

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !Object.hasOwn(changes, STORAGE_KEY)) return;
  accounts = storedAccounts(changes[STORAGE_KEY].newValue);
  loaded = true;
  render();
});

try {
  const initial = await readAccounts();
  if (!loaded) accounts = initial;
  loaded = true;
  render();
} catch {
  if (!loaded) {
    render();
    status('无法访问扩展的本地存储。', true);
  }
}
