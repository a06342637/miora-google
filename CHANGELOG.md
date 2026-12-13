# Changelog

## 2.0.3

- **全面兼容新旧 Cookie / 令牌格式导入与共存切换**：
  - 同时支持**旧格式**（仅 `access_token`/`uid`/`expires_at` 或 `refresh_token: null/""`、纯邮箱）、**新格式**（含 `credential.refresh_token`）、`Bearer ` 前缀、字符串化 `credential`、浏览器 Cookie 导出数组（如 Cookie-Editor，自动限定 `miora.design` 域）、原始 Cookie 字符串（`authToken=...; refreshToken=...`）、裸 JWT，以及以上格式的混合批量导入。
  - 无邮箱但含有效 `uid` 的纯 Cookie/令牌记录自动以 `uid:<id>` 形式导入并可正常一键切换；后续导入同 `uid` 的带邮箱记录会自动合并升级为邮箱条目而不重复；支持按 `uid` 搜索。
  - 新增**站点静默续期自动回写**：当导入账号包含 `refresh_token` 时，Miora 前端静默刷新轮换出新的 `access_token` + `refresh_token` 后，`content.mjs` 会安全上报给 `background.mjs`，按 `uid` 且仅在令牌更新时自动写回扩展本地存储，避免下次切回该账号时误用已作废的旧刷新令牌。
  - 批量重新导入时保护已有有效凭证：同令牌旧格式导入不会抹掉已保存的 `refresh_token`，已过期的旧令牌也不会覆盖当前仍有效的令牌。
  - 界面详情展示「含刷新令牌」；若访问令牌过期但有刷新令牌，显示「可自动续期」并提示切换时尝试自动续期；无邮箱的 `uid:` 条目自动切换为「复制用户 ID」。
- **Bug 修复与稳定性优化**：
  - 修复多窗口并发竞态：`background.mjs` 并发锁与续期同步互斥由 `windowId` 升级为 `storeId`（浏览会话级），`switch.mjs` 改为先写入/清理 `refreshToken` 与 `__user_id` 最后写 `authToken`，`content.mjs` 对 `storage` 事件增加 300ms 防抖并在切换后重置同步状态，杜绝同 Profile 多窗口/多标签页串号。
  - 修复 `content.mjs` 定时二次清理 `setTimeout(sweep, 3000/8000)` 漏传 `document` 导致的 `TypeError`；JWT 解码改用 `TextDecoder` 正确处理 UTF-8；误报红条拦截仅在无 `refresh_token` 时启用，避免掩盖带刷新令牌账号的真实失效；补充 `pagehide`/`visibilitychange` 离开前同步与上报超时防死锁。
  - 修复切换/退出登录未清理 IndexedDB `miora-session-cache`（与 Miora 官方登出逻辑一致）的问题，清理 Cookie 时保留 `partitionKey` 兼容分区 Cookie。
  - 修复 `switch.mjs` 选标签页时可能命中子域（如 `docs.miora.design`）或已休眠标签页导致 `localStorage` 写入错误 origin 或注入失败的问题，并在已有标签页注入失败时自动新建主站标签页重试；`loadSite` 改用 `chrome.tabs.onUpdated` 精确等待重载完成；退出登录时同步清理同窗口全部主站标签页。
  - 修复 `accounts.mjs` 混合导入解析（支持纯邮箱与 JSON 对象/数组混排、带尾逗号多行 JSON、连续多行格式化 JSON、拒绝多余闭合括号）、显式非法邮箱绕过检查、以及同令牌补充 `uid`/`expires_at` 时未计为更新的问题。
  - 修复 `popup.html` 导入字数上限提示文案（更新为 200 万字符）；修复无标签账号详情空白占位行；切换/退出忙碌时同步禁用列表删除与登录跳转按钮，切换始终读取最新存储凭证，无变化导入跳过冗余磁盘写入。

## 2.0.2

- 修复「导入 key 后页面出现红色『登录已过期，请重新登录』」的误报（token 本身有效）。
  站点前端每天首次加载会用 JWT 的 `iat` 判断「是否今天签发」，不是今天就走静默刷新；导入的 key 没有 refresh token，于是这条刷新立刻失败并弹出不可关闭的过期提示。
  新增 `extension/content.mjs`：仅当 `localStorage.authToken` 的 `exp` 仍未过期时隐藏这条误报；令牌真过期时照常提示并跳登录。**不刷新、不轮换用户的 key。**
- 顺带说明：若导入记录里带 `refresh_token`，站点会正常走自己的刷新流程（会更换 access token，属于站点行为）。
- 验证脚本：`scripts/verify-suppress.mjs`（误报消失 + profile 200）、`scripts/verify-gate.mjs`（只有有效令牌才隐藏提示）。

## 2.0.1

修复与加固（不影响已有账号数据）：

- 切换改由后台 service worker 执行，弹窗被标签页激活销毁时切换不再中途中断。
- 切换顺序调整：先写入新令牌，再清 Cookie；注入失败即中止，旧会话不受影响。
- 写入 `authToken` 不再先删除，避免同窗口其它 Miora 标签页收到"令牌被删"事件跳转登录页。
- 同一令牌重复导入时保留 `uid` / `refreshToken`；令牌轮换时整体替换，不残留旧 refreshToken。
- 有效期显示改为以 JWT 的 `exp` 为准，续期后不再显示错误时间。
- 单次导入上限 52 万 → 200 万字符；`mergeAccounts` 对入参再做一次严格清洗。
- 无痕 Cookie 存储缺失时给出明确提示；后台无响应 40 秒超时；切换/退出按钮忙碌时统一置灰并补充无障碍名称。
- 文档：新增 `docs/使用说明.md`。

## 2.0.0

- 支持导入登录令牌（`credential.access_token` / `refresh_token` / `uid` / `expires_at`），不再只管理邮箱。
- 新增「切换账号」：清空 `miora.design` 及其子域的全部 Cookie 与本地登录缓存 → 写入新令牌 → 刷新进入登录态。
- 新增「仅清理本站 Cookie（退出登录）」。
- 列表显示令牌状态：剩余天数 / 剩余小时 / 已过期 / 仅邮箱。
- 权限从 `storage` 扩展到 `cookies`、`tabs`、`scripting`，host 权限限定 `https://miora.design/*`、`https://*.miora.design/*`。
- 支持无痕窗口（独立 Cookie 存储）；导入支持 JSON 数组、`{"accounts":[...]}`、多行 JSON 与纯邮箱混排。

## 1.1.5

- 仅管理邮箱列表：批量导入、搜索、复制邮箱并在当前窗口打开官网登录页。
