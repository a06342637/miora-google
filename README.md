# Miora 账号助手

用于管理 Miora 邮箱列表的 Chrome Manifest V3 扩展。可以批量导入、按邮箱或标签搜索，选中邮箱后可一键复制并在当前普通或无痕窗口打开 Miora 官方登录页；再次点击已选邮箱可取消选择、单独打开官网。**选中邮箱不会退出或替换网站当前登录账号。**

## 安装

1. 打开 `chrome://extensions/`，开启右上角「开发者模式」。
2. 点击「加载已解压的扩展程序」，选择项目下的 `extension` 文件夹（里面直接有 `manifest.json`）。如果使用 `dist` 里的 ZIP，先解压再加载解压后的文件夹。
3. 要在无痕窗口使用：回到 `chrome://extensions/` → 找到「Miora 账号助手」→「详细信息」→ 打开「允许在无痕模式下运行」。然后打开无痕窗口，从工具栏的扩展菜单打开它。

## 批量导入

可以每行输入一个邮箱，例如 `first@example.com`、`second@example.com`。也支持单条 JSON、JSON 数组，或 `{ "accounts": [...] }`。每批最多 1000 条、524,288 个 UTF-16 代码单元；超过上限时不会保存该批次，请分批导入。若 `email` 缺失或为空，可使用邮箱格式的 `nickname`；带有非 Miora `provider` 的记录或批次不会导入。

```json
[
  { "provider": "miora", "nickname": "[first@example.com](mailto:first@example.com)", "tags": ["工作"] },
  { "email": "second@example.com", "tags": ["个人"] }
]
```

仅保存邮箱和标签；邮箱按大小写不敏感规则去重，重复记录合并标签。请不要粘贴密码、Cookie 或登录令牌。扩展不读取或修改 Miora 网站数据，不将邮箱添加到跳转 URL，不同步到服务器。Chrome 的同一个人资料中，普通窗口和无痕窗口共享扩展保存的邮箱列表；无痕窗口关闭后列表仍保留，可在扩展中逐条移除。

## 如何完全分开两个账号

为每个邮箱创建独立的 Chrome 个人资料，在各资料里分别到 Miora 官方页面登录。此后用 Chrome 右上角的个人资料菜单切换，即可回到各自的会话。要在另一个资料使用本扩展，也需在该资料安装。不要把同一资料下的两个无痕窗口当作两套独立会话：在关闭所有无痕窗口之前，它们共享同一次无痕会话。

如果页面默认显示「注册」，请先点「登录」，再粘贴邮箱。如果账号已在当前 Chrome 资料登录并打算换账号，请在 Miora 页面使用官方退出和登录流程。扩展不会访问、生成、保存或重放网页登录凭证。

## 开发与测试

扩展无运行时依赖，直接加载 `extension` 文件夹即可。开发环境可在项目根目录运行：

```powershell
npm.cmd ci
npm.cmd test
npx.cmd playwright install chromium
npm.cmd run test:browser
npm.cmd run build
```

浏览器测试使用临时 Chromium 个人资料和示例邮箱，可通过 `MIORA_CHROME_EXECUTABLE` 指定本地 Chrome 路径。测试覆盖普通及无痕窗口中的账号管理、筛选后清除不可见的选择、并发保存、导入和移除失败后的重试，以及登录页跳转，不使用真实 Miora 登录。构建只打包 `extension` 下用于安装的文件，输出到 `dist`。
