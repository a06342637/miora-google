import { LOGIN_URL, STORAGE_KEY, filterAccounts, mergeAccounts, parseImport, storedAccounts } from './accounts.mjs';
import { mutateAccounts, readAccounts } from './store.mjs';

const get = (id) => document.getElementById(id);
let accounts = [];
let selected = null;
let pendingRemoval = null;
let loaded = false;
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
  get('empty-detail').textContent = !loaded ? '请重新打开扩展。' : accounts.length ? '换一个邮箱或标签试试。' : '导入邮箱列表，开始管理常用账号。';
  for (const { email, tags } of filtered) {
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
    if (tags.length) {
      const tagList = document.createElement('span');
      tagList.className = 'tags';
      tagList.textContent = tags.join(' · ');
      select.append(tagList);
    }
    select.addEventListener('click', () => {
      selected = selected === email ? null : email;
      status();
      render();
    });
    const remove = document.createElement('button');
    remove.className = 'icon-button';
    remove.type = 'button';
    remove.dataset.email = email;
    remove.textContent = '×';
    remove.setAttribute('aria-label', `移除 ${email}`);
    remove.addEventListener('click', () => openRemove(email));
    row.append(select, remove);
    list.append(row);
    if (focusEmail === email) (currentFocus.classList.contains('select') ? select : remove).focus({ preventScroll: true });
  }
  get('selected').textContent = selected ? `所选邮箱：${selected}` : '选中邮箱后，可一键复制并打开官网。';
  get('copy').disabled = !selected;
  get('login').textContent = selected ? '复制邮箱并打开官网 ↗' : '打开官网登录 ↗';
  get('import-open').disabled = !loaded;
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
    const result = await mutateAccounts((existing) => mergeAccounts(existing, input));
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
    status('已从本地列表移除邮箱。');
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
  try {
    await navigator.clipboard.writeText(selected);
    status('已复制邮箱。请在 Miora 登录页粘贴。');
  } catch {
    status('无法访问剪贴板，请手动选择并复制所选邮箱。', true);
  }
});
get('login').addEventListener('click', async () => {
  const button = get('login');
  const email = selected;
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
        status('无法访问剪贴板。请手动复制邮箱，再点一次已选邮箱取消选择，即可单独打开官网。', true);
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
    button.disabled = false;
  }
});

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
