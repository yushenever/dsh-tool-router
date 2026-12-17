/**
 * dsh-tool-router — pick the tools a task needs before it starts.
 *
 * A typical DSH profile registers hundreds of tools (MCP servers, browsers,
 * plugin tools). Every model step then ships all of their schemas, and the
 * harness pays for them in input tokens. This Host plugin looks at the first
 * user message of a session, decides which tool groups the task actually
 * needs, and restricts the agent's own scope to that subset via
 * `agent.ctx.tools.restrict({ allow })` — before the first model step
 * captures its tool declarations.
 *
 * Order of the decision:
 *   1. rules  — keyword → groups (synchronous, free, applies to step 1)
 *   2. LLM    — a small model reads the message + the group catalog and picks
 *               groups (async; applies from the next step when the answer lands)
 *   3. fallback — when neither decides, every tool stays visible
 *
 * The restriction is session-long (it lives as long as the agent scope).
 *
 * @module dsh-tool-router
 */
export const name = 'tool-router'
export const inject = ['tools', 'llm']

let scopeOf = undefined
let scopeImportError = undefined
try {
  const mod = await import('@deepseek-ai/dsh-scope')
  scopeOf = mod.scopeOf
} catch (error) {
  scopeOf = undefined
  scopeImportError = String(error)
}

/** All tool names visible to an agent's scope. The agent object is its scope key. */
function visibleNamesOf(agent) {
  const tools = agent?.ctx?.tools
  if (!tools) return []
  let defs = []
  try {
    defs = tools.getAll(agent)
  } catch {
    const scope = scopeOf ? scopeOf(agent.ctx) : undefined
    defs = scope === undefined ? tools.getAll() : tools.getAll(scope)
  }
  return defs.map((t) => t.name)
}

/** Tool groups: each group is a matcher over tool names. */
const DEFAULT_GROUPS = {
  files: { match: ['read', 'write', 'edit', 'apply_patch', 'read_image', 'glob', 'grep'] },
  shell: { match: ['pwsh', 'bash', 'job_list', 'job_output', 'job_kill'] },
  web: { match: ['web_search', 'web_fetch', 'browser_*', 'ego_*'] },
  cad: { match: ['mcp__solidworks__*', 'mcp__autocad__*'] },
  office: { match: ['ppt_*', 'present', 'skill'] },
  memory: { match: ['memory_*', 'set_scope_state'] },
  agents: { match: ['subagent', 'subagent_fork', 'subagent_local', 'send_message', 'list_agents', 'wait_agent', 'list_subagent_models', 'agent_teams_*', 'team_task_*', 'workflow', 'remote_*'] },
  planning: { match: ['todo_write', 'ask_user_question', 'create_goal', 'get_goal', 'update_goal', 'schedule_*', 'sentinel_*'] },
  cordis: { match: ['cordis_inspect', 'plugin_manager'] },
  ssh: { match: ['ssh_*'] },
  mcp: { match: ['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource', 'load_workspace_dependencies'] },
}

/**
 * Default keyword rules: a hit grants its group. Patterns are matched
 * case-insensitively against the user's text.
 */
const DEFAULT_RULES = [
  { groups: ['files', 'shell', 'planning'], keywords: ['代码', '编程', '脚本', '文件', '目录', '仓库', '项目', '函数', 'bug', '修复', '实现', '检查', '搜索', '读取', 'write', 'code', 'script', 'file', 'repo', 'function', 'fix', 'implement'] },
  { groups: ['web'], keywords: ['搜索', '查一下', '查资料', '上网', '网页', '网址', '浏览器', 'web', 'search', 'http', 'url', 'browse'] },
  { groups: ['cad'], keywords: ['cad', 'autocad', 'solidworks', '建模', '图纸', '零件', '装配', '工程图', '特征', '草图'] },
  { groups: ['office', 'files'], keywords: ['ppt', '幻灯片', '演示文稿', 'word', 'excel', '报告', '文档', '表格', '排版'] },
  { groups: ['agents'], keywords: ['子代理', '委派', 'subagent', '团队', '多个代理', '并行任务'] },
  { groups: ['memory'], keywords: ['记住', '记忆', 'remember', 'memory'] },
  { groups: ['cordis'], keywords: ['插件', 'plugin', 'dsh', 'harness', '配置'] },
  { groups: ['ssh'], keywords: ['ssh', '远程', '服务器', '远端'] },
]

/** Groups always allowed, whatever the task. */
const DEFAULT_ALWAYS = ['planning']

const DEFAULT_CONFIG = {
  /** master switch */
  enabled: true,
  /** skip sessions whose origin is one of these (default: subagent children) */
  skipOrigins: ['subagent'],
  /** message source kinds that count as a user task (default: the human user) */
  userSources: ['user'],
  /** tool groups: name → { match: string[] } (glob * suffix supported) */
  groups: DEFAULT_GROUPS,
  /** keyword rules: [{ groups: string[], keywords: string[] }] */
  rules: DEFAULT_RULES,
  /** groups granted even without a rule hit */
  always: DEFAULT_ALWAYS,
  /** LLM planner used when no rule matches */
  planner: {
    enabled: true,
    provider: 'ollama',
    model: 'qwen3:8b',
    maxTokens: 256,
    timeoutMs: 60000,
  },
}

/** glob with only a trailing `*` supported (enough for tool name prefixes). */
function matchName(name, pattern) {
  if (pattern.endsWith('*')) return name.startsWith(pattern.slice(0, -1))
  if (pattern.endsWith('_*')) return name.startsWith(pattern.slice(0, -1))
  return name === pattern
}

function groupMatches(toolName, group) {
  return (group.match || []).some((p) => matchName(toolName, p))
}

/** Text of a UserMessage's text blocks. */
function messageText(message) {
  const blocks = message?.content
  if (!Array.isArray(blocks)) return ''
  return blocks
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
}

/** Rule pass: returns a Set of group names matched (possibly empty). */
function classifyByRules(text, rules) {
  const lower = text.toLowerCase()
  const groups = new Set()
  for (const rule of rules) {
    const hit = (rule.keywords || []).some((k) => lower.includes(String(k).toLowerCase()))
    if (hit) for (const g of rule.groups || []) groups.add(g)
  }
  return groups
}

/** Build the allow-list from the allowed group names over the visible tool names. */
function allowListFor(groupNames, visibleNames, groups, always) {
  const allow = new Set()
  for (const g of groupNames) {
    const group = groups[g]
    if (!group) continue
    for (const n of visibleNames) if (groupMatches(n, group)) allow.add(n)
  }
  for (const g of always || []) {
    const group = groups[g]
    if (!group) continue
    for (const n of visibleNames) if (groupMatches(n, group)) allow.add(n)
  }
  // Only names that exist are allowed (restrict rejects unknown inherited names).
  return [...allow].filter((n) => visibleNames.includes(n))
}

let debugLog
function debug(line) {
  try {
    if (!debugLog) {
      const fs = process.getBuiltinModule?.('node:fs')
      const os = process.getBuiltinModule?.('node:os')
      const path = process.getBuiltinModule?.('node:path')
      if (!fs || !os || !path) return
      debugLog = path.join(os.tmpdir(), 'dsh-tool-router.log')
    }
    const fs = process.getBuiltinModule('node:fs')
    fs.appendFileSync(debugLog, new Date().toISOString() + ' ' + line + '\n')
  } catch { /* best effort */ }
}

export function apply(ctx, rawConfig = {}) {
  const config = { ...DEFAULT_CONFIG, ...rawConfig }
  config.groups = { ...DEFAULT_GROUPS, ...(rawConfig.groups || {}) }
  config.rules = rawConfig.rules || DEFAULT_RULES
  config.always = rawConfig.always || DEFAULT_ALWAYS
  config.planner = { ...DEFAULT_CONFIG.planner, ...(rawConfig.planner || {}) }
  const debugEnabled = rawConfig.debug === true
  const dbg = (line) => { if (debugEnabled) debug(line) }
  if (debugEnabled) dbg('apply: ' + JSON.stringify({ enabled: config.enabled, userSources: config.userSources, skipOrigins: config.skipOrigins, planner: config.planner, scopeOf: typeof scopeOf, scopeImportError }))

  /** agent id → { disposer, decidedBy } */
  const states = new Map()

  const log = (...args) => ctx.logger?.info?.('tool-router: ' + args.join(' '))

  /** Restrict one agent to the given group names. Returns true when applied. */
  const restrictAgent = (agent, groupNames, decidedBy) => {
    try {
      if (!agent.ctx?.tools) return false
      const visibleNames = visibleNamesOf(agent)
      const allow = allowListFor(groupNames, visibleNames, config.groups, config.always)
      dbg(`restrict: groups=[${groupNames.join(',')}] visible=${visibleNames.length} allow=${allow.length} scopeOf=${typeof scopeOf}`)
      if (allow.length === 0) return false
      const prev = states.get(agent.session?.id ?? agent.id)
      if (prev?.disposer) try { prev.disposer() } catch { /* ignore */ }
      const disposer = agent.ctx.tools.restrict({ allow })
      states.set(agent.session?.id ?? agent.id, { disposer, decidedBy, allow })
      log(`session ${agent.session?.id ?? agent.id}: ${decidedBy} → ${allow.length}/${visibleNames.length} tools (${decidedBy === 'llm' ? groupNames.join(',') : groupNames.join(',')})`)
      return true
    } catch (error) {
      ctx.logger?.warn?.('tool-router: restrict failed: %s', String(error))
      return false
    }
  }

  /** Ask the small model which groups the task needs. Returns group names or null. */
  const planWithLlm = async (text, visibleNames) => {
    const { provider, model, maxTokens, timeoutMs } = config.planner
    const groupLines = Object.entries(config.groups).map(([g, def]) => {
      const tools = visibleNames.filter((n) => groupMatches(n, def)).slice(0, 12)
      return `- ${g}: ${tools.join(', ')}${visibleNames.filter((n) => groupMatches(n, def)).length > 12 ? ', ...' : ''}`
    })
    const system = [
      'You choose which tool groups are needed for a user task in a coding harness.',
      'Available groups (name: some tool names):',
      ...groupLines,
      'Reply with one line of JSON: {"groups": ["group1", "group2"]}.',
      'Only choose what the task needs. Use [] when the task needs no tools.',
    ].join('\n')
    const options = {
      provider,
      model,
      system,
      messages: [{ role: 'user', content: [{ type: 'text', text: `User task:\n${text.slice(0, 2000)}` }] }],
      maxTokens,
      purpose: 'tool-router',
    }
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), timeoutMs)
    try {
      let out = ''
      for await (const chunk of ctx.llm.stream({ ...options, signal: ac.signal })) {
        if (chunk.type === 'text-delta') out += chunk.text
        if (chunk.type === 'finish' && chunk.reason?.kind === 'error') return null
      }
      const m = out.match(/\{[\s\S]*\}/)
      if (!m) return null
      const parsed = JSON.parse(m[0])
      const groups = Array.isArray(parsed.groups) ? parsed.groups.filter((g) => typeof g === 'string' && config.groups[g]) : null
      return groups
    } catch (error) {
      ctx.logger?.warn?.('tool-router: llm planner failed: %s', String(error))
      return null
    } finally {
      clearTimeout(timer)
    }
  }

  const onClaimed = (payload) => {
    try {
      if (!config.enabled) return
      const { agent, message } = payload || {}
      if (!agent || !message) return
      dbg(`claimed: session=${agent.session?.id} src=${message.source?.kind} origin=${agent.session?.header?.origin} text=${JSON.stringify(messageText(message).slice(0,40))}`)
      // Real user messages only (skip injected reminders).
      if (!config.userSources.includes(message.source?.kind)) return
      const sessionId = agent.session?.id ?? agent.id
      if (states.has(sessionId)) return
      const header = agent.session?.header
      if (header?.origin && config.skipOrigins.includes(header.origin)) return
      if (header?.parentSession && config.skipOrigins.includes('subagent')) return

      const text = messageText(message)
      if (!text.trim()) return

      // Synchronous rule pass.
      const ruleGroups = classifyByRules(text, config.rules)
      if (ruleGroups.size > 0) {
        const applied = restrictAgent(agent, [...ruleGroups], 'rules')
        if (applied) return
      }

      // LLM fallback (async; applies from the next step).
      if (!config.planner.enabled) { states.set(sessionId, { decidedBy: 'none' }); return }
      const visibleNames = visibleNamesOf(agent)
      dbg(`llm fallback start: visible=${visibleNames.length}`)
      void planWithLlm(text, visibleNames).then((groups) => {
        dbg(`llm fallback result: ${JSON.stringify(groups)}`)
        if (!groups || groups.length === 0) {
          states.set(sessionId, { decidedBy: 'llm-none' })
          log(`session ${sessionId}: llm planner found no groups`)
          return
        }
        restrictAgent(agent, groups, 'llm')
      }).catch((error) => {
        ctx.logger?.warn?.('tool-router: planner error: %s', String(error))
      })
      states.set(sessionId, { decidedBy: 'pending-llm' })
    } catch (error) {
      ctx.logger?.warn?.('tool-router: claimed handler failed: %s', String(error))
    }
  }

  ctx.on('agent/inbox/claimed', onClaimed)
}
