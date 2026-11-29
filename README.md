# Prompt Enhancer (MCP App)

An Antigravity side-pane (`aux_pane`) MCP App for project-aware prompt enhancement:

- Click **增强提示词** to enrich your draft using the current workspace's tech stack, `AGENTS.md`/`GEMINI.md` rules, matched files, and verification commands (plus optional LLM rewriting if you configure an API key in panel settings).
- If you haven't edited the enhanced prompt, click the button again (**还原原提示词**) to switch back to your original draft.
- Click **发送到对话** (`app.sendMessage`) or **设为下条上下文** (`app.updateModelContext`) to send it straight into Antigravity.

There are two front-ends on top of the same backend:

| 入口 | 形态 | 适用 |
| --- | --- | --- |
| 侧边栏面板 | MCP App (`aux_pane`) | 想要完整上下文预览、发消息、改设置 |
| 输入框内联按钮 | CDP 注入的 `✦ 增强` chip | 边写边增强，不切换面板 |

## Quick Start

> **前置环境要求**：**Node.js >= 22.0.0**（`package.json` 中已声明 `engines.node`）。

### 方式一（推荐）：克隆到自动发现目录

直接克隆到 Antigravity 全局插件自动发现目录（无需手动修改 `plugins.json`）：

```bash
git clone https://github.com/zYanzy/PromptEnhancer.git ~/.gemini/config/plugins/PromptEnhancer
cd ~/.gemini/config/plugins/PromptEnhancer
npm install
npm run build
```

Windows PowerShell 示例：

```powershell
git clone https://github.com/zYanzy/PromptEnhancer.git "$env:USERPROFILE\.gemini\config\plugins\PromptEnhancer"
cd "$env:USERPROFILE\.gemini\config\plugins\PromptEnhancer"
npm.cmd install
npm.cmd run build
```

`npm run build` 会打包生成单文件 UI `dist/app.html` 与注入脚本 `dist/inject.js`。构建完成后，在 Antigravity 的 **MCP Servers** 设置中刷新即可加载插件。

### 方式二（备选）：挂载自定义目录

如果仓库已克隆到其他路径，执行 `npm install` 与 `npm run build` 后，在 `~/.gemini/config/plugins.json` 中登记父目录与 `include_only`（**若该文件已存在，请将下列 entry 合并进已有 `entries` 数组，切勿直接覆盖原文件**）：

```json
{
  "entries": [
    {
      "path": "<parent-dir-containing-PromptEnhancer>",
      "include_only": ["PromptEnhancer"]
    }
  ]
}
```

### 首次使用

- 安装并加载完成后，直接在右侧辅助栏打开 **提示词增强**（`aux_pane`）即可在全平台（Windows / macOS / Linux）使用。
- 零配置默认使用本地项目上下文模板（零额度）；如需 AI 改写，可在面板 **⚙ 设置** 中填写 Gemini / OpenAI 兼容 API Key，或在终端运行 `codebuddy` 并执行 `/login` 完成登录。

## 在原生输入框里使用（CDP 注入）

> **可选扩展说明**：此能力为可选扩展，当前仅适配 Windows，且需完全退出 Antigravity（含系统托盘）后带 `--remote-debugging-port=0` 参数重启方能生效；如只需标准插件功能，直接使用右侧栏「提示词增强」面板即可。

Antigravity 的输入框不开放插件 API，无法直接注册按钮。因此采用「远程调试注入」：
守护进程连上渲染进程的 CDP，用 `Runtime.evaluate` 把一段普通 JS 塞进页面，自己在输入框
工具栏里长出一个按钮。等效于用户脚本，但不需要改安装包、不依赖浏览器插件。

```
Antigravity (--remote-debugging-port=0)      daemon.mjs                    Antigravity 渲染页面
   DevToolsActivePort  ──► 发现端口 ──►  /json/list  ──►  WS + Runtime.evaluate  ──►  ✦ 增强 chip
                                              │                                        │
                                              └────────  POST /enhance  ◄──────────────┘
                                                      （127.0.0.1 + token）
```

- 按钮**默认钉在 composer 卡片右侧的空白处**（与工具栏同一行、卡片外 8px），完全不占原生布局的宽度——
  因为 footer 在这个宽度下已经被塞满，任何内联按钮都会从模型选择器身上抢宽度、把它的胶囊形按钮截断。
  窗口太窄没有空隙时，退化为 footer 里的独立 flex 项（不塞进模型选择器所在的可收缩分组），再不行才贴合卡片浮层。
- 样式是 28×24 图标按钮：`✦` 增强 / `◌ 12s` 计时 / `↩` 还原，`Ctrl+Alt+E` 是等价快捷键。
- 悬停（或键盘聚焦）显示自建气泡，内容随窗口与状态变化：
  - 项目窗口：`提示词增强` / `当前工作区：<名称>（<路径>）` / `点击将结合当前工作区上下文增强输入内容，再次点击可还原原文。`
  - 纯对话窗口：`提示词增强` / `当前工作区：无工作区` / `当前为纯对话窗口，点击将直接基于输入内容进行提示词增强，再次点击可还原原文。`
  - 工作区取自页面本身：面包屑 `aria-label="Project: …"` 给名称，路径由已打开文件的 `title`
    按同名目录截断得出（不猜未确认的父目录）。多窗口各自独立，不再依赖插件设置里的单一 `workspacePath`；
    增强请求也会带上本窗口检测到的路径。
  - 「无工作区」按 URL 判定：Antigravity 用 sentinel id `?project=outside-of-project` 表示纯对话，
    此时不会把标题里的 "Outside of Project" 误当成项目名。
- 顺带修好模型名被截断：Antigravity 把模型标签的 `<span>` 限死在 164px，所以长名字永远显示成
  `Orchestrator Gemini 4 N…`（把右侧 234px 统计块整块隐藏也不会变宽，说明不是空间问题）。注入器检测到该标签溢出时
  内联放开 `max-width`/`width`，让名字按内容完整显示；窗口窄到整行放不下时自动回滚成原生截断。
  不想要这个行为：设 `PE_FIT_MODEL=off`。
- 点击后读取输入框原文 → 调本地 sidecar → 回写增强结果；按钮变成 **↩ 还原**，再点一次还原。
  期间手动改过文字，按钮自动回到 **✦ 增强**（避免覆盖你的编辑）。
- 文本框是 Lexical 编辑器：清空走 `editor.update(root.clear())`，写入走合成 `paste`
  事件（多行、列表都能保留），失败再退回 `execCommand('insertText')`。
- 渲染进程重载或脚本丢失时，守护进程每 2.5s 心跳一次并自动补注入。

![注入后的输入框工具栏](docs/preview-composer.png)

| 项目窗口 | 纯对话窗口 |
| --- | --- |
| ![项目窗口悬停文案](docs/preview-tooltip-project.png) | ![纯对话窗口悬停文案](docs/preview-tooltip-chat.png) |

### 启动

**正常情况下不用手动启动**：Antigravity 只要用到这个插件就会拉起 MCP server（`server.mjs`），
入口里已经挂了自动启动逻辑——探测 `/health`，没有就 `detached` 静默拉起 `daemon.mjs`
（无控制台窗口，等价于 `start-enhancer.cmd` 的第 2 步）。失败会写进 `daemon.log`，
30s 内不重复尝试。

| 场景 | 做法 |
| --- | --- |
| 想让守护进程跑在独立窗口里看日志 | `start-enhancer.cmd` |
| 不想自动启动 | 设环境变量 `PE_AUTOSTART=off`（或 `PE_NO_AUTOSTART=1`） |
| 想要"自动打开 cmd 窗口"而不是静默启动 | 设 `PE_AUTOSTART=window` |
| 只探测状态 | `node daemon.mjs --status` |

```bash
node daemon.mjs --launch    # 手动：起守护进程，必要时以调试端口拉起 Antigravity
```

前提：Antigravity 必须带调试参数启动（`--remote-debugging-port=0 --remote-debugging-address=127.0.0.1`）。如果它已经在没有该参数的情况下运行，单实例机制会让新参数失效——请完全退出（含托盘）后重来。
`--remote-debugging-port=0` 表示随机端口，守护进程从 `%APPDATA%\Antigravity\DevToolsActivePort` 读取真实端口。

> 注意：自动启动只能拉起守护进程，**不能**给已经在运行的 Antigravity 补上调试参数。
> 所以「关掉 Antigravity → 用 `start-enhancer.cmd` 重开」这一步仍然需要手动做一次，之后每次开机都走 auto。

### 快捷键与排障

- `Ctrl+Alt+E`：等价于点按钮。
- 按钮没出现？看 `%USERPROFILE%\.gemini\antigravity\plugin_data\prompt-enhancer\daemon.log`，
  常见原因：没有调试端口 / 页面还没加载完 / 输入框选择器变了（`node daemon.mjs --status` 先确认端口）。
- 点按钮报「本地守护进程未运行」：`start-enhancer.cmd` 没启动或端口被占（默认 43117，会顺延）。
- 想调选择器：`src/inject/injector.js` 顶部的 `COMPOSER_SELECTORS` / `FOOTER_SELECTOR`，改完 `node build.mjs`，
  守护进程会在下一轮心跳自动重新注入新构建。

### sidecar 接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/health` | 进程、CDP 端口、已注入页面数 |
| GET | `/state` | 当前模式、工作区、是否有 API Key |
| POST | `/enhance` | `{prompt, workspacePath?}` → 增强结果；需 `x-pe-token`（`daemon.json` 里生成） |

## Enhancement backends

`设置 → 增强模式` 控制调用链。`自动` 按下列顺序尝试：

| 顺序 | 后端 | 说明 |
| --- | --- | --- |
| 1 | **WorkBuddy CLI** | 调用本机 WorkBuddy CLI（`codebuddy -p`），消耗 WorkBuddy 额度，上下文最完整 |
| 2 | **Gemini / OpenAI 兼容** | 需要填写 API Key |
| 3 | **本地模板** | 零额度兜底，仅用扫描结果拼装结构 |

也可强制单一后端：`workbuddy` / `llm` / `local`。

### 启用 WorkBuddy CLI

1. CLI 自动探测：`<盘符>:\WorkBuddy\resources\app.asar.unpacked\cli\bin\codebuddy`、`Program Files`、`LOCALAPPDATA`、npm 全局 `codebuddy.cmd`、`PATH`。也可在面板手动填写路径。
2. CLI 必须已登录：终端运行 `codebuddy`（或 `cbc`）后输入 `/login` 完成一次登录；或在面板填入 `CODEBUDDY_AUTH_TOKEN`。
3. 面板设置里点 **检测**：会发一次极短的真实改写请求，并把结果或错误回显到面板。

调用约束：prompt 走 stdin（规避 Windows 中文参数乱码与命令注入）、`--tools ""`（纯文本改写，不触发工具）、`--no-session-persistence`（不写会话文件）、`stdio: ['ignore','pipe','pipe']` + 45s 超时；任何 CLI 输出都不会进入 MCP 的 `stdout`。

## Build

```bash
node build.mjs            # -> dist/app.html（面板，单文件满足 CSP）+ dist/inject.js（注入脚本）
node build.mjs --out=...  # 可选：app.html 输出到其他位置
```

修改 `src/app.js` / `src/app.html` 后必须重新构建，Antigravity 只读取 `dist/app.html`。
修改 `src/inject/injector.js` 后同样要构建，守护进程心跳时发现 build 变化会自动重新注入。
