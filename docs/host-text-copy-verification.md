# Magpie 宿主 `text.copy` 运行验证记录

本文记录 GPT号池 GUI 的剪贴板迁移（`navigator.clipboard` / `document.execCommand` →
Magpie 宿主消息 `text.copy`）的验证状态，区分**协议源码核对**、**模拟宿主单元测试**与
**真实 Magpie 运行验证**三类证据。三者不是同一件事。

## 环境

| 项 | 值 |
|---|---|
| 操作系统 | Windows 11 x64（build 26300） |
| Magpie | 0.1.7906（`magpie --version` 实测） |
| WebView 运行时 | WebView2 159.0.4402.78（注册表实测） |
| 宿主源码审计版本 | `yetone/magpie@c85ca343213bdd6cbc5d7fb8dbd69368a08084c6` |
| 插件代码 | `gui/app.js`（本文档所述 Diff 之后） |

## 一、协议源码核对（已完成）

对 `internal/gui/pluginpages.js`、`internal/gui/pageshare.js`、`internal/gui/pagebridge.js`、
`internal/gui/assets/i18n.js` 核对，以下结论有源码依据：

1. **帧识别**：宿主 `pluginpages.js` 的 message 监听用
   `ev.source === x.frame.contentWindow` 认定发送方是本窗口的插件帧；GPTFree 裸
   `window.parent.postMessage` 落在同一条路径上，无需 `bridge.js`。
2. **入站校验**：消息必须是 `{magpie:1, method:<string>}`；回执按 `id` 匹配回帧。
   GPTFree 的 `requestHost` 只接受 `ev.source === window.parent` 且同 ID 的回执，
   与宿主行为一致。
3. **`text.copy` 服务端校验**（`pageshare.js`）：
   - `TEXT_MAX = 64 << 10 = 65536` 字符；空串或超限直接
     `magpie.copy: text of 1 to 65536 characters`。GPTFree 客户端先行同值拒绝，
     不截断、不发送，行为对齐。
   - 可见性：仅「读者正看着的页面」可复制（`p.shown !== false` 且 `!document.hidden`），
     否则 `magpie.copy: only a page the reader is looking at copies`。
   - 用户激活：`document.hasFocus() && document.activeElement === p.frame &&
     (!navigator.userActivation || navigator.userActivation.isActive)`，
     否则 `magpie.copy: only on the reader's click or key in the page`。
     GPTFree 在 click 处理器同步链内发起，与该要求一致。
   - 成功回执 `{ ok: true }`；失败以 `Error(message)` 经
     `{magpie:1, id, error}` 回传。
4. **不支持时的文案**：`pluginpages.js` 对未知方法抛
   `t("No such call: {what}")`，并按窗口界面语言本地化（简体「没有这个调用：」、
   繁体、日、德、韩——逐字取自 `i18n.js`）。
5. **页面架构事实**：`gui/entry.js` 在 bootstrap 帧里 `await magpie.ready` 后用
   `location.replace()` 把**同一个** sandboxed iframe 导航到本地 service 的
   `/ui`（`gui/dashboard.html`）。导航后的文档不加载 `_magpie/bridge.js`，
   `window.parent` 仍是 Magpie 主窗口，因此裸消息协议仍然可达；宿主帧身份在
   同一 iframe 内导航后不变。

## 二、模拟宿主单元测试（已完成，本轮全部重跑）

`test/gui-host.test.mjs`（15 用例）与 `test/gui-visibility.test.mjs`、
`test/gui-busy.test.mjs` 通过 vm 模拟宿主消息通道。断言**实际调用次数**
（`posted.length` / `fetchCalls`），不只是提示文字。覆盖：

- 正常复制成功（仅一次回执、无 native clipboard 触碰：`navigator.__copied === null`）
- 宿主拒绝（含 `magpie.copy: only on the reader's click or key in the page`）
- 无此方法（`No such call: text.copy`）——按失败提示处理，**不做旧 API 回退**
- 超时（不误报成功）
- 迟到/重复/他人 ID 的回执被忽略；成功后不再被迟到错误改口
- 空文本与空日志的明确错误
- 65536 字符边界：恰好 65536 发送；65537 拒绝且不发送、不截断
- 超长日志的明确错误文案
- 静态断言：`gui/app.js` 不含 `navigator.clipboard`、不含 `execCommand`
- 防并发：待决期间重复点击不重复发送

命令与结果（Diff 2 之后）：

```
npm run check                      # 通过
node --test test/gui-host.test.mjs # 15/15 通过
npm test                           # 140/140 通过（基线 135 + Diff1 新增 4 + Diff2 新增 1）
```

## 三、真实 Magpie 运行验证

| 项 | 状态 | 说明 |
|---|---|---|
| Windows 桌面端「复制链接」写入系统剪贴板 | ✅ 用户真机确认（2026-12-29，Magpie 0.1.7906 + WebView2 159.0.4402.78） | 正常复制路径成功，内容与链接一致 |
| Windows 桌面端「复制全部」日志写入剪贴板 | ✅ 用户真机确认（同上） | 正常复制路径成功 |
| 空文本 / 超 65536 字符的拒绝提示 | ⬜ 未单独真机复测 | 由单元测试覆盖；未逐条在真机验证 |
| 宿主拒绝（失焦/非点击）显示错误且不假装成功 | ⬜ 未单独真机复测 | 由单元测试覆盖 |
| `activeElement === p.frame` 与 `navigator.userActivation.isActive` 在点击链内为真 | ⚠️ 间接确认 | 正常复制成功即说明宿主两项校验通过，但未在页面内直接读取断言 |
| 超时分支的真实观感（>1500ms 无回执） | ❌ 未真实验证 | 仅模拟宿主测试覆盖 |
| 旧版/无此方法 Magpie 的真实提示 | ❌ 未真实验证 | 本轮决定不做向下兼容，仅保留失败提示 |
| macOS（WKWebView）/ Linux（WebKitGTK） | ❌ 未验证 | 本轮只在 Windows 实测 |
| `magpie web`（浏览器） | ❌ 未验证 | 需浏览器侧用户激活与焦点条件，未在真实会话中复测 |

> 诚实声明：用户真机确认的范围是**正常剪贴板复制路径**（复制链接、复制日志）在 Windows
> 真实 Magpie 下可用。上表标 ⬜ 的边界项（空文本、超 65536、失焦拒绝）与 ⚠️/❌ 项均由
> 模拟宿主单元测试覆盖或完全未测，**不得**当作真实运行结果宣称通过。
> Diff 2 之后的本轮改动（去掉 unsupported 文案分支、copyLogs 防并发）未重跑真机，
> 行为差异仅限 unsupported 的提示措辞与并发点击防护，均有对应单元测试。

## 已知限制与未解决问题

1. **无向下兼容**（本轮明确决定）：宿主不支持 `text.copy` 时只显示失败提示并引导手动复制，
   不降级 `navigator.clipboard` / `execCommand`。旧版 Magpie 用户将无法用按钮复制。
2. 剪贴板写入本身是宿主的 `copyQuietly`/`copyByCommand` 行为，GPTFree 只信 `{ ok: true }`；
   若宿主两条路径都失败会回 `magpie.copy: the clipboard refused it`，页面按失败提示处理。
3. 65536 上限按 UTF-16 长度（与宿主 `text.length` 同口径），非字节数；代理字符对计为 2，
   与宿主一致，不会一边算 65535、一边算 65536。
4. 复制入口目前只在点击处理器中调用；非用户手势调用会被宿主以激活校验拒绝，
   属预期行为，不是 bug。
