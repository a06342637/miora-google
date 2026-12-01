# Changelog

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
