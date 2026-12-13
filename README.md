# Miora 账号助手

用于管理 Miora 账号的 Chrome Manifest V3 扩展：批量导入账号（邮箱 + 登录令牌）、搜索、一键切换。切换时会**先清空 `miora.design` 的全部 Cookie 和本地登录状态，再写入所选账号的令牌并刷新页面**，因此可以在同一个窗口里连续切换不同账号；普通窗口和无痕窗口都支持。

## 安装

1. 打开 `chrome://extensions/`，开启右上角「开发者模式」。
2. 点击「加载已解压的扩展程序」，选择项目下的 `extension` 文件夹（里面直接有 `manifest.json`）。如果使用 `dist` 里的 ZIP，先解压再加载解压后的文件夹。
3. 要在无痕窗口使用：回到 `chrome://extensions/` → 找到「Miora 账号助手」→「详细信息」→ 打开「允许在无痕模式下运行」。然后打开无痕窗口，从工具栏的扩展菜单打开它。

> 注意：请用「加载已解压的扩展程序」的方式安装。新版 Chrome 通过 `--load-extension` 命令行参数加载的扩展在打开「允许在无痕模式下运行」时会被自动停用。

## 批量导入

支持这几种写法，可混合导入：

```text
first@example.com                 ← 纯邮箱（只能复制邮箱 / 打开官网，无法自动切换）
```

```json
{
  "provider": "miora",
  "nickname": "user@example.com",
  "tags": ["SE注册", "2026-12-12"],
  "credential": {
    "access_token": "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NSIsImV4cCI6MTc5ODM2MjAxN30.signature",
    "refresh_token": "opaque_refresh_token_here",
    "uid": "752959194138040",
    "expires_at": 1798362017
  }
}
```

- 同时兼容**旧格式**（无 `refresh_token`）与**新格式**（含 `refresh_token`），支持 JSON 数组 `[{...}, {...}]`、`{"accounts":[...]}`、多行 JSON（有无尾逗号均可）、连续多行格式化 JSON、浏览器导出的 Cookie 数组（如 Cookie-Editor，仅读取 `miora.design` 域）、原始 Cookie 字符串（`authToken=...; refreshToken=...`）、裸 JWT，以及与纯邮箱混排。
- `credential.access_token` 必须是 `header.payload.signature` 形式的 JWT（可自动剥离 `Bearer ` 前缀），否则该条按「纯邮箱」导入；`credential.refresh_token` 可选，存在时会一并写入并在站点续期后自动同步回扩展本地存储。
- `uid` 缺省时从令牌 `sub` 读取，`expires_at` 缺省时从令牌 `exp` 读取（支持秒/毫秒），邮箱缺省时依次尝试从 `nickname` / `account` / `mail` / `username` / 令牌 `email` 读取；若均缺省但令牌含 `uid`，将以 `uid:<id>` 形式导入（后续导入同 `uid` 邮箱记录会自动合并升级）。
- 每批最多 1000 条、2,097,152 个 UTF-16 代码单元；按邮箱去重（不区分大小写），重复导入同一令牌不会丢失已有的 `refresh_token`，已过期的旧令牌也不会覆盖当前有效令牌。

完整的安装、导入格式与切换说明见 [docs/使用说明.md](docs/使用说明.md)。

## 切换账号到底做了什么

Miora 前端把登录态放在这些位置（扩展按同样的方式写入，效果等同于一次正常登录）：

| 位置 | 键 | 说明 |
| --- | --- | --- |
| `localStorage` | `authToken` | JWT，请求时作为 `Authorization: Bearer` 发送 |
| `localStorage` | `refreshToken` | 有则写入；站点续期轮换后会自动同步最新令牌回扩展存储 |
| `Cookie` | `authToken` | `secure; SameSite=Lax; path=/` |
| `localStorage` | `user` / `team` / `org` / `__user_id` / `__user_traits` | 账号缓存，切换前清空 |
| `sessionStorage` | `miora_active_subject` | 团队上下文，切换前清空 |
| `IndexedDB` | `miora-session-cache` | 会话缓存，切换/退出前清空 |

一次「切换账号」的顺序（在后台 service worker 里执行，弹窗被关掉也会做完）：

1. 找到当前窗口对应的 Cookie 存储（普通窗口 / 无痕窗口各自独立）；
2. 在该窗口找一个 `miora.design` 标签页（没有就在后台新建），清空上表里的旧登录缓存并写入新令牌 —— 这一步先做，失败即中止，旧会话不受影响；
3. 删除 `miora.design` 及其子域在该存储里的**全部 Cookie**；
4. 写回新账号的 `authToken` Cookie；
5. 刷新到 `https://miora.design/` 完成登录态接管。

「仅清理本站 Cookie（退出登录）」只清 Cookie 与本地登录缓存，用于把当前窗口恢复成未登录状态。

## 说明与风险

- 令牌以明文保存在 `chrome.storage.local`（仅本机当前 Chrome 个人资料），不会同步到任何服务器。请勿把导出的账号文件或令牌提交到代码仓库。
- 站点前端每天首次加载时会用 JWT 的 `iat` 判断「是否今天签发」，不是今天就想静默刷新；导入的 key 没有 `refresh_token`，刷新必然失败并弹出不可关闭的「登录已过期」提示。扩展在 `authToken` 仍未过期时用 `content.mjs` 隐藏这条误报，令牌真过期时照常提示。**不会刷新或轮换你的 key。**
- 令牌有有效期，列表里会显示「令牌剩余 N 天」；过期后需重新获取令牌再导入。
- 同一个窗口里的多个标签页共享登录态：切换后其他 Miora 标签页会跟着变成新账号，这是预期行为。
- 需要真正隔离两套会话时，仍建议用不同的 Chrome 个人资料。

## 开发与测试

扩展无运行时依赖，直接加载 `extension` 文件夹即可。开发环境可在项目根目录运行：

```powershell
npm.cmd ci
npm.cmd test                 # 单元测试：导入解析 / 合并 / 切换逻辑（模拟 chrome API）
npx.cmd playwright install chromium
npm.cmd run test:browser     # 真实 Chromium 里加载扩展，跑一遍 popup 交互
npm.cmd run build            # 打包 extension 到 dist/miora-account-companion-<version>.zip
```

对真实站点做一次端到端验证（会真的登录并清理 Cookie，请用测试账号）：

```powershell
node scripts/verify-switch.mjs .\11.txt
```

浏览器测试使用临时 Chromium 个人资料，`MIORA_SCREENSHOTS=1` 时会把截图写到 `artifacts/`。`scripts/verify-switch.mjs` 需要能访问 `https://miora.design`，并会在结束时把所有改动留在临时资料里、随后删除该资料。
