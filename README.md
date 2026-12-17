# dsh-tool-router

**在任务开始前先决定需要哪些工具，把用不到的工具定义挡在上下文之外。**

DSH 的 profile 装得越多，注册的工具就越多：MCP、网页/浏览器、插件工具、CAD 工具……每一次模型请求都会带上**全部**工具 schema。在工具多的 profile 里，光工具定义就能占掉几万输入 token。

这个插件在会话收到**第一条用户消息**时，先判断这个任务需要哪几组工具，然后把当前会话（agent scope）限制到那一子集——第一个模型步骤起，只带需要的工具。

## 决策顺序

1. **规则优先**（同步、零成本、立即生效）
   关键词 → 工具分组。比如「写代码 / 修 bug / 文件」→ `files` + `shell` + `planning`；「搜索/网页」→ `web`；「CAD/SolidWorks/图纸」→ `cad`；「PPT/报告/文档」→ `office` + `files`……
2. **LLM 兜底**（无关键词命中时）
   一个小模型（默认本地 `ollama/qwen3:8b`）读用户消息 + 分组清单，返回 `{"groups": [...]}`。该模型调用花的是本地算力，不花云端 token。
3. **都不命中**
   保留全部工具（不做限制）。

限制是**会话级常驻**的：本次会话后续步骤都只带被选中的工具组（`agent.ctx.tools.restrict({ allow })`，随 agent scope 存活）。

## 默认分组

| 分组 | 匹配的工具 |
|---|---|
| `files` | read, write, edit, apply_patch, read_image, glob, grep |
| `shell` | pwsh, bash, job_list, job_output, job_kill |
| `web` | web_search, web_fetch, browser_*, ego_* |
| `cad` | mcp__solidworks__*, mcp__autocad__* |
| `office` | ppt_*, present, skill |
| `memory` | memory_*, set_scope_state |
| `agents` | subagent, subagent_fork, subagent_local, send_message, list_agents, wait_agent, agent_teams_*, team_task_*, workflow, remote_* |
| `planning` | todo_write, ask_user_question, create_goal, get_goal, update_goal, schedule_*, sentinel_* |
| `cordis` | cordis_inspect, plugin_manager |
| `ssh` | ssh_* |
| `mcp` | list_mcp_resources, list_mcp_resource_templates, read_mcp_resource, load_workspace_dependencies |

默认永远保留 `planning` 组（待办、提问、计划等）。

## 安装

**方式 A：本地目录** —— DSH 设置 → 插件 → 添加插件，选择本仓库目录。

**方式 B：GitHub** —— 插件管理里用仓库地址（`https://github.com/yushenever/dsh-tool-router`，发布后）。

> 依赖 DSH `^0.3.0-rc.2`。LLM 兜底需要至少一个可用模型路由；默认用 `ollama/qwen3:8b`（需要本地 Ollama 和该模型），可在配置里换。

## 配置

`cordis.patch.yml` 里 `tool-router` 行的 config 可覆盖：

```yaml
- id: tool-router
  name: dsh-tool-router
  config:
    enabled: true           # 总开关
    skipOrigins: [subagent] # 跳过子代理会话（默认）
    always: [planning]      # 永远保留的分组
    planner:
      enabled: true
      provider: ollama      # 兜底模型：provider / model
      model: qwen3:8b
      maxTokens: 256
      timeoutMs: 60000
    groups:                 # 自定义分组（合并到默认分组）
      files: { match: [read, write, edit, apply_patch, glob, grep] }
    rules:                  # 自定义关键词规则（替换默认规则）
      - groups: [files, shell]
        keywords: [代码, 脚本, code]
```

## 效果（2026-12-17 实测，DSH 0.3.0-rc.2 + Ollama 0.34.2）

同一句「用 read 工具读取 package.json 前 3 行」的任务，在一个 201 工具的 profile 里：

| | 未启用 / 未命中 | 启用后（命中 files+shell+planning+cordis） |
|---|---|---|
| 第 1 步请求的工具数 | **201** | **22** |
| 第 1 步输入 token | **83,647** | **10,660** |
| 摘要 | — | 输入 token 约 **-87%** |

- 规则判断是同步的，在 `ToolStep.capture` 之前完成 restrict，所以**第 1 步就生效**；
- LLM 兜底是异步的，结果回来时只能从下一步起生效（实测一个无关键词命中的任务由 qwen3:8b 兜底选中 `memory`+`shell` 组 → 12 个工具）;
- 被裁剪掉的工具（如 `send_message`）调用会返回 `unknown tool`，这是预期行为。

## 已知限制

- **只在会话的第一条用户消息时决策**：后续消息不会重新路由（常驻裁剪）；如果任务中途需要别的工具，它不会自动回来。
- 规则是关键词匹配，可能误判（比如用户说“帮我写个文档”会同时命中 `office` 与 `files`）；未命中时走 LLM 兜底；LLM 的回答要等一步（第二步起生效）。
- 裁剪后模型**无法再调用**被移除的工具。
- 依赖 DSH 内部 API（`agent/inbox/claimed`、`agent.ctx.tools.restrict`、`ctx.llm`），DSH 升级后若这些接口变化需要适配。
- 不改变 `system prompt`、记忆注入、工具 guidance 段落等其他上下文开销。

## License

MIT
