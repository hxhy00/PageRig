# PageRig

[![CI](https://github.com/hxhy00/PageRig/actions/workflows/ci.yml/badge.svg)](https://github.com/hxhy00/PageRig/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/pagerig.svg)](https://www.npmjs.com/package/pagerig)
[![license](https://img.shields.io/github/license/hxhy00/pagerig.svg)](LICENSE)

让 agent 直接读取和操作你已经登录的 Chrome。

PageRig 由一个 Chrome 扩展和一个本地 MCP server 组成。MCP server 在
`127.0.0.1:17321` 提供回环 WebSocket，扩展连上后，agent 就能通过 MCP 工具
读取页面、执行 JavaScript、抓取网络请求、读取 console、点击、输入和截图。

## 快速开始

1. 从 [GitHub Releases](https://github.com/hxhy00/PageRig/releases) 下载
   `pagerig-extension-vX.Y.Z.zip`，解压后在 `chrome://extensions` 里用
   **加载已解压的扩展程序** 加载。
2. 在 MCP 客户端里配置 `npx -y pagerig`，或使用预编译二进制。
3. 对 agent 说：**“打开 example.com，读取页面标题。”**

## 为什么需要 Chrome 扩展

Chrome 扩展的 MV3 service worker 不能监听 TCP 端口，只能主动向外连接。
所以必须有一个常驻进程提供回环地址：

```text
Agent --MCP stdio--> pagerig（MCP server + bridge）
                              |
                              +-- WebSocket /ext --> Chrome 扩展
                              |
                              +-- DOM / JS / console / network / tabs / input
```

MCP server 本身就是长期进程，因此它直接兼任 bridge：没有独立 daemon，没有
HTTP 命令接口，也没有 CLI。浏览器操作全部在扩展里执行，MCP server 只负责
转发命令、等待扩展重连和维护单实例端口。

## 功能

- 读取页面快照、可见文本、DOM 和 iframe 信息
- 在页面 MAIN world 执行 JavaScript，CSP 拦截时回退到隔离世界
- 捕获网络请求头、请求体和响应体
- 捕获 console 输出、未捕获异常和资源加载错误
- CDP 真实鼠标点击、悬停、输入、按键、选择框和复选框操作
- 上传本地文件到 `<input type="file">`
- 视口或整页 PNG 截图
- 读取 cookie，包括 HttpOnly cookie
- 多标签页列出、打开、切换、关闭和绑定
- 对已知会检测 CDP 的站点自动回退到合成事件

## 环境要求

- Chrome 116 或更高版本
- Node.js 22+（使用 `npx` 或源码运行时）
- 或直接下载预编译二进制，不需要 Node.js

## 安装扩展

### 从 Release 安装（推荐）

1. 打开 [Releases](https://github.com/hxhy00/PageRig/releases)；
2. 下载最新的 `pagerig-extension-vX.Y.Z.zip`；
3. 解压到一个固定目录；
4. 打开 `chrome://extensions`，开启右上角 **开发者模式**；
5. 点击 **加载已解压的扩展程序**，选择解压后的目录；
6. 建议把 PageRig 固定到工具栏，方便查看连接状态。

### 从源码安装

```bash
git clone https://github.com/hxhy00/PageRig.git
cd pagerig
npm install
```

然后在 `chrome://extensions` 里加载本仓库的 `extension/` 目录。

修改 `extension/` 下的文件后，需要在 `chrome://extensions` 里重新加载扩展。

## 配置 MCP 客户端

### 方式一：npx（推荐）

```json
{
  "mcpServers": {
    "pagerig": {
      "command": "npx",
      "args": ["-y", "pagerig"]
    }
  }
}
```

Windows 上如果 `npx` 不能直接启动，使用：

```json
{
  "mcpServers": {
    "pagerig": {
      "command": "cmd",
      "args": ["/c", "npx", "-y", "pagerig"]
    }
  }
}
```

### 方式二：预编译二进制

从 Releases 下载对应平台的二进制，例如 `pagerig-darwin-arm64`，然后：

```json
{
  "mcpServers": {
    "pagerig": {
      "command": "/absolute/path/to/pagerig-darwin-arm64"
    }
  }
}
```

macOS 如果提示无法验证开发者，可以右键打开一次，或执行：

```bash
xattr -dr com.apple.quarantine /path/to/pagerig-darwin-arm64
```

### 方式三：从源码运行

```json
{
  "mcpServers": {
    "pagerig": {
      "command": "node",
      "args": ["/absolute/path/to/pagerig/mcp-server.mjs"]
    }
  }
}
```

### Claude Desktop

配置文件位置：

- macOS：`~/Library/Application Support/Claude/claude_desktop_config.json`
- Windows：`%APPDATA%\Claude\claude_desktop_config.json`
- Linux：`~/.config/Claude/claude_desktop_config.json`

写入上面的 `mcpServers` 配置，完全退出并重启 Claude Desktop。

### Cursor

在项目里创建 `.cursor/mcp.json`：

```json
{
  "mcpServers": {
    "pagerig": {
      "command": "npx",
      "args": ["-y", "pagerig"]
    }
  }
}
```

### VS Code

在项目里创建 `.vscode/mcp.json`：

```json
{
  "servers": {
    "pagerig": {
      "command": "npx",
      "args": ["-y", "pagerig"]
    }
  }
}
```

### OpenCode

在 `opencode.json` 或 `opencode.jsonc` 中：

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "pagerig": {
      "type": "local",
      "command": ["npx", "-y", "pagerig"],
      "enabled": true
    }
  }
}
```

### Codex

在 `~/.codex/config.toml` 中：

```toml
[mcp_servers.pagerig]
command = "npx"
args = ["-y", "pagerig"]
```

## 使用示例

配置好之后，可以直接用自然语言让 agent 操作浏览器：

```text
打开 https://example.com，读取页面标题和正文。
```

```text
在当前页面找到“登录”按钮并点击，然后等待页面出现“欢迎”。
```

```text
抓取最近 30 秒内所有包含 /api/ 的请求，列出 URL、状态码和响应体。
```

```text
读取当前页面的 console，找出所有报错。
```

```text
对当前页面截图，保存为 /tmp/page.png。
```

## 工具列表

| 工具 | 作用 |
| --- | --- |
| `browser_snapshot` | 读取 URL、标题、文本、可交互元素和 frame 信息 |
| `browser_eval` | 在 MAIN world 执行 JavaScript，CSP 拦截时回退隔离世界 |
| `browser_network` | 读取或清空捕获的请求，可按 URL/方法过滤 |
| `browser_console` | 读取或清空 console 输出 |
| `browser_click` | CDP 鼠标点击，支持左右键和双击 |
| `browser_status` | 查看 bridge 端口、绑定标签页、捕获计数和连接状态 |
| `browser_hover` | CDP 鼠标悬停 |
| `browser_scroll` | 滚动到元素、顶部、底部或指定偏移 |
| `browser_select` | 按 value 或可见 label 选择 `<select>` |
| `browser_check` | 勾选或取消 checkbox / radio |
| `browser_text` | 读取页面或元素的可见文本 |
| `browser_dom` | 读取 outerHTML 或 innerHTML |
| `browser_history` | 后退、前进或刷新 |
| `browser_cookies` | 读取 cookie，包括 HttpOnly |
| `browser_upload` | 通过 CDP 给文件输入框附加本地文件 |
| `browser_screenshot` | 截取视口或整页 PNG |
| `browser_navigate` | 打开 HTTP(S) URL 并等待加载完成 |
| `browser_wait` | 等待选择器、文本、请求、DOM 空闲或网络空闲 |
| `browser_tabs` | 列出、打开、切换或关闭标签页 |
| `browser_bind` | 把后续命令绑定到指定标签页 |
| `browser_type` | 聚焦并输入文本，长文本使用 CDP 批量插入 |
| `browser_key` | 按下 Enter、Tab、Escape、方向键或单个字符 |

## 配置项

| 变量 | 含义 | 默认值 |
| --- | --- | --- |
| `BB_HOST` | bridge 绑定地址 | `127.0.0.1` |
| `BB_PORT` | bridge HTTP/WebSocket 端口 | `17321` |
| `BB_TIMEOUT` | 单条命令超时（毫秒） | `120000` |
| `BB_WAIT_EXT` | 等待已连接扩展唤醒的最长时间（毫秒） | `35000` |
| 扩展 popup 的“服务地址” | 扩展连接的 WebSocket 地址 | `ws://127.0.0.1:17321/ext` |

bridge 只绑定回环地址。扩展 popup 支持填写 `host:port` 或
`ws://host:port/ext`，保存后会立即重连。

## 多进程与共享 bridge

OpenCode 2 会为每个已加载目录启动一个 MCP 进程，所以同一个客户端可能同时有多个
PageRig MCP 进程。PageRig 用一个共享 bridge 处理这种情况：

- 第一个进程成为 **leader**，绑定 `BB_PORT`，扩展连到它；
- 后续进程自动成为 **follower**，通过本地 `/proxy` 把工具调用转发给 leader；
- `browser_status` 返回 `role: "leader"` 或 `"follower"`；
- leader 退出时，follower 会自动尝试接管端口，扩展随后重连；
- 只有在端口被占用且无法连接已有 bridge 时，才返回 `PORT_IN_USE`。

如果确实遇到无法加入的端口冲突，可以关闭占用端口的进程，或给新实例设置不同的
`BB_PORT` 并同步修改扩展 popup 地址。

## 资源上限

为了避免长时间运行时占满内存，PageRig 对捕获数据做了硬限制：

| 项目 | 上限 |
| --- | --- |
| 网络条目 | 200 条 |
| 网络响应体总量 | 4 MB |
| 单个响应体 | 256 KB |
| console 条目 | 300 条 |
| 页面启动阶段待发送 hook 缓冲 | 50 条 / 4 MB |
| 整页截图 | 25 MP（超出会拒绝，建议视口截图） |

超过上限的数据会被截断或丢弃，避免扩展和页面进程因内存压力崩溃。需要完整响应体时，
建议缩小捕获范围（按 URL 或 method 过滤）后重新请求。

## 安全与权限

扩展申请了以下权限：

- `debugger`：通过 CDP 发送真实鼠标/键盘事件、整页截图、文件上传
- `webRequest`：读取请求和响应头
- `cookies`：读取 HttpOnly cookie
- `tabs`、`scripting`：切换标签页、在页面执行脚本
- `storage`、`alarms`：保存服务地址、维持 MV3 service worker 连接
- `<all_urls>`：在任意页面工作

这是一个本地个人工具，不是 Chrome Web Store 包。bridge 只监听
`127.0.0.1`，并且 WebSocket upgrade 只接受 `chrome-extension://` 来源。
但扩展权限本身很大，请只在你信任的机器和页面上使用。

漏洞报告方式见 [SECURITY.md](SECURITY.md)。

在会检测 CDP 的站点（如 zhipin、weizhipin、kanzhun）上，PageRig 不会附加
debugger，输入会回退到合成事件；整页截图和文件上传在该类站点不可用。

## 故障排查

### 扩展显示“未连接”

1. 确认 MCP server 正在运行（agent 会话已启动）；
2. 检查 popup 里的服务地址是否和 `BB_PORT` 一致；
3. 在 `chrome://extensions` 里重新加载扩展；
4. 确认没有另一个 PageRig MCP server 占用了同一端口。

### `PORT_IN_USE`

说明另一个 PageRig MCP server 已经绑定 `17321`。关闭那个会话，或修改
`BB_PORT` 并同步修改扩展 popup 地址。

### 命令一直等待扩展

MV3 service worker 空闲会被 Chrome 终止。扩展的 alarm 和页面事件会自动唤醒
它，通常等待几十秒即可恢复。如果一直不恢复，重新加载扩展。

### `element_not_found`

snapshot 生成的 `rN` ref 会在下一次 snapshot 后失效。重新执行
`browser_snapshot`，或改用 CSS selector。

### npm 缓存权限

如果 `npm ci` 失败，检查：

```bash
npm config get cache
```

修复缓存目录权限，或把 `npm_config_cache` 指向可写目录。

## 开发

```bash
npm install
npm test
```

端到端测试会启动一个 fixture 页面、一个 MCP server 和 Chrome for Testing，
并加载未打包扩展。`CHROME_PATH` 可以指定 Chrome 路径。

对编译二进制跑同一套测试：

```bash
npm run build
BB_BINARY=dist/pagerig npm test
```

常用命令：

```bash
node --check mcp-server.mjs
node --check lib/bridge.mjs
node --check test/e2e.mjs
node scripts/version.mjs check
npm run build
```

## 目录结构

```text
extension/           Manifest V3 扩展、页面钩子和 popup
lib/bridge.mjs       回环 WebSocket bridge 和命令分发
mcp-server.mjs       stdio MCP server，唯一入口
test/e2e.mjs         MCP + 扩展 + Chrome 集成测试
scripts/version.mjs  package / manifest / server.json 版本同步
server.json          MCP Registry 元数据
```

## 构建与发布

构建单文件二进制（需要 Bun 1.3.14+）：

```bash
npm run build
```

产物是 `dist/pagerig`，平台相关。GitHub Actions 会为以下目标分别构建：

- `pagerig-darwin-arm64`
- `pagerig-darwin-x64`
- `pagerig-linux-x64`
- `pagerig-linux-arm64`
- `pagerig-windows-x64.exe`

发布新版本：

```bash
npm run version:set -- 0.2.0
git add package.json package-lock.json extension/manifest.json server.json
git commit -m "chore: release v0.2.0"
git tag v0.2.0
git push origin main --tags
```

推送 `v*` tag 后，`.github/workflows/release.yml` 会：

1. 校验 tag、`package.json`、`extension/manifest.json` 和 `server.json` 版本一致；
2. 打包扩展 zip；
3. 构建 5 个平台的二进制；
4. 发布 npm 包；
5. 创建 GitHub Release 并上传全部资产；
6. 发布到 MCP Registry。

npm 发布使用仓库 secret `NPM_TOKEN`。MCP Registry 使用 GitHub OIDC，不需要额外
secret。

## License

[MIT](LICENSE)
