# 安全策略

## 报告漏洞

请不要在公开 issue 中披露安全问题。请通过 GitHub 的
[Security Advisories](https://github.com/hxhy00/PageRig/security/advisories/new)
私下报告，并附上：

- 受影响的版本；
- 复现步骤；
- 影响范围；
- 如果方便，附上最小修复建议。

## 支持版本

当前只维护最新的 `0.1.x` 版本。

## 威胁模型

PageRig 是一个本地个人工具，不是多租户服务：

- MCP server 只监听 `127.0.0.1`；
- 扩展通过回环 WebSocket 连接，upgrade 只接受 `chrome-extension://` 来源；
- 没有 HTTP 命令接口，也没有远程访问入口；
- 不要把 `BB_PORT` 通过反向代理、端口转发或容器映射暴露到公网。

## 扩展权限

扩展申请了 `debugger`、`webRequest`、`cookies`、`tabs`、`scripting`、
`storage`、`alarms` 和 `<all_urls>`。这些权限足以读取页面、cookie、网络请求
并模拟输入，因此：

- 只在你自己信任的机器上使用；
- 不要在不可信页面或共享浏览器配置里长期开启；
- 使用完毕后可以在 `chrome://extensions` 里关闭扩展；
- 不要把带有扩展权限的浏览器配置文件提交到仓库或分享给他人。

## 已知限制

- 在会检测 CDP 的站点上，PageRig 不会附加 debugger，部分功能会降级或不可用；
- MCP server 采用单实例端口模型，端口被占用时会返回 `PORT_IN_USE`；
- 扩展使用 MV3 service worker，空闲时可能被 Chrome 终止，需要等待自动重连。
