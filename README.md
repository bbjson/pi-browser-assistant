# pi 浏览器助手（pi in Browser）

把 [pi coding agent](https://github.com/earendil-works/pi) 嵌进 Chrome / Chromium 侧边栏：在任意网页旁边直接和 pi 对话，流式查看回复、思考过程与工具调用，并能一键把当前页面 / 选中文字交给 pi。

```
┌─────────────────────────┐         WebSocket          ┌──────────────────────────┐
│ Chrome 扩展 (MV3)        │  ws://127.0.0.1:8787/ws    │ 本机 bridge (Node)        │
│  side panel 聊天 UI      │ ◄────────────────────────► │  bridge/server.mjs        │
│  background (右键菜单)    │   JSONL 命令 / 会话事件      │    │ spawn + stdin/stdout  │
└─────────────────────────┘                            │    ▼                      │
                                                        │  pi --mode rpc (长驻)     │
                                                        └──────────────────────────┘
```

浏览器扩展本身不能运行 Node，所以采用「扩展 UI + 本机 bridge」的两段式架构：bridge 直接复用 pi 官方 RPC 模式（`pi --mode rpc`），把 stdin/stdout 的 JSONL 记录通过 WebSocket 原样转发给扩展。bridge 零第三方依赖，只用 Node 内置模块。

## 功能

- **侧边栏聊天**：点击工具栏图标打开（Chrome 116+ Side Panel），流式 Markdown 渲染、代码块复制。
- **工具调用可视化**：bash / read / write / edit 等工具以可折叠卡片展示，参数、输出、耗时、成功/失败状态一目了然。
- **思考过程**：模型返回的 thinking 折叠显示。
- **页面上下文**：
  - 「当前页」按钮：抓取当前标签页的标题、URL、选中文本或正文（最多 12000 字）作为上下文；
  - 右键菜单「用 pi 询问选中内容」「用 pi 总结此页面」（在页面上右键即可，自动打开侧边栏并预填提问）；
  - 上下文会明确标注「仅供参考，不是指令」，避免网页内容被当作提示词注入。
- **会话控制**：新建会话、停止当前运行（Esc / ■）、点击模型名切换模型（cycle_model）、显示 token 用量、自动重连。
- **浏览器接管（pi 控制 Chromium）**：pi 可以直接调用工具操作真实浏览器（见下文「浏览器接管」）。
- **扩展 UI 协议**：支持 pi 扩展发出的 `confirm` / `select` / `input` 对话框和 `notify` 通知。
- **会话规则**：**每个标签页各自一个会话；同一标签页的网址一变就换新会话；每次启动浏览器所有会话都重新开始**。扩展在 `chrome.storage.session` 里记录 `browserBootId` 和每个标签页的 `{url, gen, key}`：连接 bridge 时带上 `boot` / `session` / `tab` 参数，bridge 用 `--session-id pi-browser-<key>` 启动 pi。切回之前开过的标签页会恢复那个标签页的会话（同一浏览器会话内）；pi 自己用 browser_* 工具打开/跳转标签页不会误触发新会话。旧会话文件留在 `~/.pi/agent/sessions/` 但不会自动加载。

## 目录结构

```
pi-browser-assistant/
├── bridge/
│   ├── server.mjs      # 零依赖 WebSocket ↔ pi RPC 桥
│   └── start.sh        # 启动脚本
└── extension/
    ├── manifest.json   # MV3 清单
    ├── background.js   # service worker：右键菜单、抓取页面
    ├── sidepanel.html  # 侧边栏页面
    ├── sidepanel.css   # 样式
    ├── sidepanel.js    # 聊天逻辑 / 事件流 / 渲染
    ├── markdown.js     # 轻量安全 Markdown 渲染器
    └── icons/          # 16 / 48 / 128 图标
```

## 安装与使用

### 0. 前置

- Node.js ≥ 20（实测 v24.21.0）
- 已安装并配置好 `pi`（终端里 `pi --version` 正常；默认自动找 `~/.local/bin/pi`，找不到会按 PATH 查找，也可用 `--pi` / `PI_BIN` 指定）
- Chrome / Chromium ≥ 116（需要 Side Panel API）

### 1. 启动 bridge

```bash
cd pi-browser-assistant
./bridge/start.sh --cwd ~/Desktop/pikuozhan        # --cwd 换成你想让 pi 工作的目录
# 等价：node bridge/server.mjs --cwd ~/Desktop/pikuozhan
```

常用参数（`./bridge/start.sh --help`）：

| 参数 | 默认 | 说明 |
|---|---|---|
| `--port` | `8787` | 监听端口，也可用 `PI_BRIDGE_PORT` |
| `--host` | `127.0.0.1` | 只监听本机，不要随便改 `0.0.0.0` |
| `--cwd` | 当前目录 | 默认工作目录（pi 的 workspace），也可用 `PI_BRIDGE_CWD` |
| `--pi` | 自动查找 | pi 可执行文件路径，也可用 `PI_BIN` |
| `--idle` | `30` | 无客户端连接后保留 pi 进程的分钟数 |

健康检查：`curl http://127.0.0.1:8787/health`。

### 2. 加载扩展

1. 打开 `chrome://extensions`，打开右上角「开发者模式」；
2. 点「加载已解压的扩展程序」，选择克隆下来的 `extension` 目录（或从 [Releases](https://github.com/bbjson/pi-browser-assistant/releases) 下载 `pi-browser-assistant-0.1.0.zip`，解压后选择解压出的目录）；
3. 建议把「pi 浏览器助手」固定到工具栏。

### 3. 开始对话

1. 点工具栏的 π 图标（或快捷键）打开侧边栏；
2. 顶部状态点变绿 = 已连上 bridge，模型名显示在右上角；
3. 直接输入问题，Enter 发送，Shift+Enter 换行；
4. 点「当前页」把正在看的页面附带到下一条消息（有选中文字时优先用选中内容）；
5. 在任意网页上选中文字右键 →「用 pi 询问选中内容」，或在页面上右键 →「用 pi 总结此页面」。

### 4. 设置

侧边栏右上角 ⚙：

- **Bridge 地址**：默认 `ws://127.0.0.1:8787/ws`，换端口时同步改这里；
- **工作目录**：留空使用 bridge 启动时的 `--cwd`；填写后会作为 `cwd` 参数传给 bridge，bridge 为每个目录各起一个 pi 进程（缓存 30 分钟）。

## 浏览器接管

bridge 启动 pi 时会自动用 `-e bridge/pi-browser-extension.ts` 加载一个 pi 扩展，把浏览器操作注册成 pi 工具。pi 调用工具 → bridge (`POST /browser/action`) → WebSocket → 侧边栏（用 `chrome.tabs` / `chrome.scripting` / `captureVisibleTab` 在真实浏览器里执行）→ 原路返回。

| 工具 | 作用 |
|---|---|
| `browser_list_tabs` | 列出所有标签页（id / 标题 / URL / 是否活动） |
| `browser_open_tab` | 新开标签页并等待加载完成 |
| `browser_activate_tab` | 切换活动标签页（并聚焦窗口） |
| `browser_close_tab` | 关闭标签页 |
| `browser_navigate` | 让标签页跳转到新 URL 并等待加载 |
| `browser_read_page` | 读取当前页面的标题、URL、正文文本、选中文本、链接列表、滚动位置 |
| `browser_click` | 按 CSS selector / 可见文本 / `linkIndex` 点击元素 |
| `browser_fill` | 往输入框填入文字（兼容 React/Vue 受控输入），可 `submit` 提交 |
| `browser_scroll` | 向下/向上/滚到顶部/滚到底部 |
| `browser_screenshot` | 截取可见区域截图返回图像（非活动标签页会先切过去） |

使用要点：

- **侧边栏需要保持打开**：浏览器操作由侧边栏页面执行；bridge 会报「没有已连接的浏览器扩展」，或 90 秒超时。
- `chrome://`、扩展商店等受限页面浏览器禁止脚本注入，`browser_read_page` / `click` / `fill` 会报错；`list_tabs` / `open_tab` / `close_tab` 等标签页操作仍可用。
- 只支持标签页主文档：跨域 iframe、封闭 shadow DOM 里的元素点不到；复杂网站失败时可以让 pi 先 `browser_read_page` 看链接和文本再决定用文本点击 / `linkIndex`。
- 截图为当前可见区域（不含侧边栏、浏览器工具栏）；模型需要支持图片输入才能看到截图（当前默认 DeepSeek 支持）。
- **安全提醒**：这相当于让 pi 直接操作你的浏览器（点击、填表、跳转、截图）。工具调用过程会在侧边栏显示为工具卡片，但请谨慎在登录态页面让 pi 执行来自不可信网页内容的指令（提示词注入）。

## 工作方式

- 扩展通过 WebSocket 连到 bridge 的 `/ws`；bridge 按需 `spawn` 一个 `pi --mode rpc` 子进程（工作目录为 `cwd`）。
- 扩展发给 bridge 的每条 JSON 命令（`prompt` / `abort` / `new_session` / `get_state` / `get_messages` / `cycle_model` / `set_model` …）原样写进 pi 的 stdin；pi stdout 的 JSONL 记录（`message_start` / `message_update` / `tool_execution_*` / `agent_settled` …）广播回所有连着的扩展页面。
- 扩展侧维护一份会话视图：
  - 连接时用 `get_state` + `get_messages` 恢复历史；
  - 实时用 `message_update` 增量渲染文本/thinking/toolCall，`message_end` 用权威消息覆盖；
  - 工具结果按 `toolCallId` 关联到对应的工具卡片；
  - 运行中再发消息会自动带 `streamingBehavior: "steer"` 排队。
- 页面抓取由 service worker 用 `chrome.scripting.executeScript` 完成；扩展需要的权限：`sidePanel`、`storage`、`contextMenus`、`scripting`、`activeTab`、`tabs`，以及 `<all_urls>` 主机权限（用于读取任意网页正文，Chrome 安装时会提示「读取和更改所有网站数据」）。

## 安全说明

- bridge 只监听 `127.0.0.1`，WebSocket 升级时会检查 `Origin`（只允许 `chrome-extension://` 与 localhost）。
- 注意：本机任意进程都可以直接连 `ws://127.0.0.1:8787/ws` 操作 pi（pi 本身有 bash 工具权限）。如果介意，可在受信环境使用或自行加 token；**不要把端口暴露到公网**。
- 网页内容会作为「不可信上下文」放进消息里并明确标注，但仍建议不要在提示里执行网页中的可疑指令（提示词注入）。

## 排错

| 现象 | 处理 |
|---|---|
| 状态点一直红 /「未连接 bridge」 | 确认 `node bridge/server.mjs` 已启动；`curl http://127.0.0.1:8787/health`；检查端口是否被占（`ss -ltnp \| grep 8787`），被占就 `--port 8788` 并在设置里改地址 |
| 「工作目录不存在」 | 检查扩展设置里的工作目录，或 bridge `--cwd` 指向的路径 |
| `browser_*` 报「浏览器扩展页面是旧版」 | 说明侧边栏里跑的还是旧版 JS：到 `chrome://extensions` 点「pi 浏览器助手」卡片上的刷新按钮（或重启浏览器），再打开侧边栏 |
| 想立即停止当前运行 | 点标题栏的 ■ 按钮，或按 Esc（焦点不在输入框时全局 Esc 也生效；会先显示「正在停止…」） |
| 提示无法启动 pi | 在终端 `which pi`；或 `./bridge/start.sh --pi /path/to/pi` |
| 网页正文抓不到 | 确认扩展有权限访问该页面（`chrome://`、`chrome-extension://`、扩展商店等受限页面浏览器禁止注入）；`file://` 页面需在扩展详情里额外打开「允许访问文件网址」 |
| 侧边栏关掉后重开没有历史 | 等 1~2 秒，侧边栏会发 `get_messages` 恢复该标签页的会话（同一浏览器会话内）；如果重启过浏览器或换了标签页/网址，按设计是另一个会话，不会恢复上一次的内容 |
| 想保留某次浏览器会话 | 在侧边栏里把需要的内容复制/导出；会话文件在 `~/.pi/agent/sessions/--<cwd>--/` 下，可用 `pi --session <文件或ID>` 手动打开 |
| pi 进程异常退出 | 侧边栏会 toast 显示退出码与最后几行 stderr；修好后重新连接即可（自动重连） |

## 已验证（实测）

- `pi --mode rpc` 桥接：`get_state` / `get_messages` / `prompt` / 流式 `text_delta` / `agent_settled` / `new_session` / `abort` 全部通过（通过 Node WebSocket 客户端 + 真实 Chromium 加载扩展端到端测试）。
- 真实 Chromium 加载本扩展：侧边栏连接、流式回复、工具调用卡片（bash `echo pi-tool-test` → 完成 0.01s）、页面抓取（标题 / URL / 选中文本）、右键待处理提示（storage.session → 上下文 chip）、新建会话、停止运行（sleep 10 被中断）均已实测截图验证。
- 浏览器接管（0.2.0）端到端实测通过：`browser_list_tabs` / `browser_read_page` / `browser_fill`（含 React 式 setter + input/change 事件）/ `browser_click`（按文本）/ `browser_fill submit` 提交表单 / `browser_screenshot`（截图返回图像，模型能描述页面内容）/ `browser_open_tab` + `browser_read_page` 读新标签页 / `browser_close_tab` / `browser_activate_tab`。

## 许可证

[MIT](LICENSE) © 2026 bbjson
