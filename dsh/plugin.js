/**
 * The dsh (DeepSeek Harness) plugin entry.
 *
 * This module is what the harness loads: a Cordis plugin with `name`,
 * optional `inject`, and `apply(ctx, config)`. It subscribes to the harness
 * extension points, maps them onto the hooks events, runs the configured
 * hooks, and maps the folded decisions back onto the harness extension
 * points (reject / deny / ask / block / steer / inject).
 *
 * Mapping (harness event -> hooks event):
 *   agent/created              -> SessionStart   (inject context; older
 *                                harnesses spell this agent/session-start)
 *   session/event              -> SessionStart   (source `compact`: re-inject
 *                                the context a committed compaction shadowed)
 *   session/disposed           -> SessionEnd     (observe)
 *   agent/pre-step (waterfall) -> UserPromptSubmit (reject or add context)
 *   tools/pre-execute          -> PreToolUse     (deny / ask)
 *   tools/post-execute         -> PostToolUse / PostToolUseFailure (block, add context)
 *   agent/turn-stopping        -> Stop           (steer to continue)
 *   subagent/start|end         -> SubagentStart / SubagentStop
 *
 * Configuration (the plugin row's `config`):
 *   configPath   explicit single config file (default: discovery)
 *   discover     scan the standard locations (default true)
 *   dialects     optional host allowlist; default auto-selects one per project
 *   cwd, homeDir discovery roots
 *   projectDir, pluginRoot    ${CLAUDE_PROJECT_DIR} / ${CLAUDE_PLUGIN_ROOT}
 *   llm          { baseUrl, model, apiKey? } for oracle hooks
 *   proxy        { command } default runner for proxy hooks
 *   timeoutSec, onError, stderrCap   runtime defaults
 */

import { appendFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { loadRuntime } from '../lib/config.js'
import { dispatchEvent } from '../lib/dispatch.js'
import { buildPayload } from '../lib/contract.js'
import { DIALECTS, matches, namesFor } from '../lib/events.js'

export const name = 'hooks-adapter'
// No hard service dependencies: optional services are looked up lazily via
// ctx.get so the plugin also loads on a minimal deployment.
export const inject = []

/** The agent_type reported for subagent hooks (harness subagents carry no kind label). */
const SUBAGENT_TYPE = 'general-purpose'

/**
 * Producer-owned source stamped on injected context.
 *
 * The session format's v4 admission refuses the retired generic
 * `{kind:'plugin'}` wrapper ("format v4 message requires a producer-owned
 * source kind"), so the plugin declares its own kind — the same shape the
 * official bridges use (`{kind:'hooks-claude-code'}`). Unknown attribution is
 * preserved, so this stays valid on older formats too.
 */
const PLUGIN_SOURCE = { kind: name }

const DIAGNOSTIC_LOG = new URL('../hooks-adapter-debug.log', import.meta.url)

function diagnostic(ctx, event, data) {
  const record = { timestamp: new Date().toISOString(), pid: process.pid, event, ...data }
  const line = `hooks-adapter: [diagnostic] ${JSON.stringify(record)}`
  try {
    appendFileSync(DIAGNOSTIC_LOG, `${line}\n`, 'utf8')
  } catch (error) {
    ctx?.logger?.warn?.(`hooks-adapter: failed to write diagnostic log: ${String(error)}`)
  }
  ctx?.logger?.warn?.(line)
}

diagnostic(undefined, 'module-loaded', { module: import.meta.url, cwd: process.cwd() })

export function apply(ctx, config = {}) {
  const options = {
    cwd: process.cwd(),
    ...config,
    logger: loggerOf(ctx),
  }
  const fixedDiscoveryCwd = config.configPath !== undefined
  const runtime = loadRuntime({ ...options, projectDir: config.projectDir ?? options.cwd })
  const runtimeCache = new Map([[runtimeKey(options.cwd), runtime]])

  const reportRuntime = (loaded, event, extra = {}) => {
    for (const d of loaded.diagnostics) {
      ctx.logger.warn(`hooks-adapter: [${d.severity}] ${d.file ? `${d.file}: ` : ''}${d.message}`)
    }
    diagnostic(ctx, event, {
      cwd: loaded.options.cwd,
      dialects: loaded.options.dialects ?? null,
      selectedDialect: loaded.options.selectedDialect ?? null,
      dialectSelection: loaded.options.dialectSelection ?? null,
      sources: loaded.sources.map((entry) => ({
        file: entry.file,
        dialect: entry.dialect,
        scope: entry.scope,
        groups: entry.groups,
      })),
      sessionStartGroups: loaded.groups.get('session:start')?.length ?? 0,
      ...extra,
    })
  }

  const runtimeForCwd = (cwd) => {
    if (fixedDiscoveryCwd) return runtime
    const key = runtimeKey(cwd)
    const cached = runtimeCache.get(key)
    if (cached) return cached
    const loaded = loadRuntime({ ...options, cwd, projectDir: config.projectDir ?? cwd })
    runtimeCache.set(key, loaded)
    reportRuntime(loaded, 'runtime-loaded', { reason: 'session-cwd' })
    return loaded
  }

  /** Discovery cwd for an agent's session — the directory its hooks run in. */
  const cwdFor = (agent, payload) => agent?.session?.header?.cwd ?? payload?.cwd ?? options.cwd

  /** The dialect selected for a discovery cwd. */
  const dialectForCwd = (cwd) => runtimeForCwd(cwd).options.selectedDialect ?? 'claude'

  /**
   * The dialect in effect for an agent's session. Payloads must be shaped by
   * the dialect whose runtime dispatches them, or a hook is handed a stdin
   * contract spelled for a different harness than the one that selected it.
   */
  const dialectFor = (agent, payload) => dialectForCwd(cwdFor(agent, payload))

  reportRuntime(runtime, 'activated', {
    hostCwd: options.cwd,
    discover: options.discover !== false,
    configPath: options.configPath ?? null,
    fixedDiscoveryCwd,
  })

  // Track detached runs so disposal aborts them and drains continuations.
  const controller = new AbortController()
  const inflight = new Set()
  const track = (promise) => {
    inflight.add(promise)
    const settled = () => inflight.delete(promise)
    void promise.then(settled, settled)
  }
  ctx.effect(() => async () => {
    controller.abort(new Error('hooks-adapter disposed'))
    while (inflight.size > 0) await Promise.allSettled([...inflight])
  }, 'hooks-adapter: drain detached hook runs')

  // Subagent children are retained through their paired end so stop hooks
  // keep the child's session workspace after it unregisters.
  const subagentChildren = new Map()

  /** Make a user-role message for inject/steer; falls back to a plain shape. */
  let messageFactory
  const userMessage = async (content) => {
    if (!messageFactory) {
      try {
        const llm = await import('@deepseek-ai/dsh-llm')
        messageFactory = llm.createUserMessage
      } catch {
        messageFactory = ({ content: blocks, source }) => ({
          id: `msg_${randomUUID()}`,
          role: 'user',
          content: blocks,
          source,
        })
      }
    }
    return messageFactory({ content, source: PLUGIN_SOURCE })
  }

  const blocks = (texts) => texts.map((text) => ({ type: 'text', text }))

  /** Seeded once per Session; kept current from `turn/start` session events. */
  const sessionTurns = new WeakMap()

  /** The last open turn number in the agent's log, or 0. */
  const lastTurn = (agent) => {
    const session = agent?.session
    if (!session) return 0
    // DSH 0.4 removed the live events array from Session. Seed from the immutable
    // snapshot once, then follow `turn/start` events instead of copying the whole
    // log on every tool hook. Keep the legacy `events` read for older hosts.
    if (typeof session.snapshotEvents !== 'function') {
      if (!session.events) return 0
      let legacyTurn = 0
      for (const event of session.events) {
        if (event.type === 'turn/start') legacyTurn = event.data.turn
      }
      return legacyTurn
    }
    let turn = sessionTurns.get(session)
    if (turn === undefined) {
      turn = 0
      for (const event of session.snapshotEvents()) {
        if (event.type === 'turn/start') turn = event.data.turn
      }
      sessionTurns.set(session, turn)
    }
    return turn
  }

  /** Transcript path when session persistence exposes one. */
  const transcriptPath = (session) => {
    try {
      return ctx.get('sessionPersistence')?.locate?.(session.header)?.path ?? ''
    } catch {
      return ''
    }
  }

  const baseData = (agent) => {
    const header = agent?.session?.header ?? {}
    return {
      sessionId: header.id ?? '',
      cwd: header.cwd ?? process.cwd(),
      transcriptPath: agent?.session ? transcriptPath(agent.session) : '',
    }
  }

  /** Record a hook invocation/result pair on the session log when possible. */
  const recordInvoke = (agent, turn, info) => {
    const session = agent?.session
    if (!session?.append || typeof turn !== 'number' || turn <= 0) return
    try {
      session.append('hook/invoked', {
        turn,
        point: info.event,
        dialect: 'adapter',
        handlerId: info.hook.id,
        ...(info.hook.matcher !== undefined ? { matcher: info.hook.matcher } : {}),
      })
    } catch {
      // log-only record; never break the session for it
    }
  }
  const recordResult = (agent, turn, info) => {
    const session = agent?.session
    if (!session?.append || typeof turn !== 'number' || turn <= 0) return
    const cap = options.stderrCap ?? 500
    const summary = info.outcome.stderr.trim()
    try {
      session.append('hook/result', {
        turn,
        point: info.event,
        handlerId: info.hook.id,
        decision: info.outcome.decision ?? (info.outcome.stop ? 'stop' : 'pass'),
        ...(info.outcome.exitCode !== undefined ? { exitCode: info.outcome.exitCode } : {}),
        ...(summary.length > 0 ? { stderrSummary: summary.length > cap ? `${summary.slice(0, cap)}…` : summary } : {}),
        durationMs: info.durationMs,
      })
    } catch {
      // log-only record; never break the session for it
    }
  }

  /** Run every hook configured for a point; fold; optionally record the runs. */
  async function runPoint(point, subject, payload, { agent, turn, signal }) {
    const cwd = cwdFor(agent, payload)
    const pointRuntime = runtimeForCwd(cwd)
    const result = await dispatchEvent(pointRuntime, point, payload, {
      subject,
      cwd,
      expectedEvent: point,
      signal: signal ?? controller.signal,
      onInvoke: (info) => recordInvoke(agent, turn, info),
      onResult: (info) => recordResult(agent, turn, info),
    })
    return result
  }

  const contextMessage = async (result) => {
    if (result.outcome.contexts.length === 0) return undefined
    return userMessage(blocks(result.outcome.contexts))
  }

  // --- SessionStart: inject context when the hook resolves ---
  // `agent/created` is the current extension point — the official bridges bind
  // it too — while `agent/session-start` is the older spelling that no longer
  // fires on a 0.2 host. Both are subscribed so the bridge works on either
  // generation, and the per-session guard keeps the context from landing twice
  // should a harness ever emit both.
  const startedSessions = new Set()
  /**
   * The contexts each session's SessionStart hooks produced, keyed by session id.
   *
   * Kept so a compaction that shadowed the injected message can restore the
   * exact text even when the hooks themselves exclude the `compact` source.
   */
  const sessionStartContexts = new Map()

  /**
   * Run the SessionStart hooks for one agent and inject the folded context.
   * @param agent the agent whose session starts (or re-starts after a compaction).
   * @param source the SessionStart source: `startup`, `resume`, `compact`, ...
   * @param via the harness extension point that raised the run.
   * @returns the detached run promise.
   */
  const runSessionStart = (agent, source, via) => {
    const sessionId = agent.session?.header?.id ?? ''
    const sessionCwd = agent.session?.header?.cwd ?? process.cwd()
    const sessionRuntime = runtimeForCwd(sessionCwd)
    const sessionDialect = sessionRuntime.options.selectedDialect ?? 'claude'
    const startGroups = sessionRuntime.groups.get('session:start') ?? []
    const matchingGroups = startGroups.filter((group) => matchesStartupGroup(group, source ?? ''))
    diagnostic(ctx, 'session-start-received', {
      via,
      sessionId,
      source: source ?? '',
      sessionCwd,
      configuredCwd: sessionRuntime.options.cwd,
      hostCwd: options.cwd,
      cwdMatches: sessionCwd === sessionRuntime.options.cwd,
      configuredGroups: startGroups.length,
      matchingGroups: matchingGroups.length,
      matchingHandlers: matchingGroups.reduce((count, group) => count + group.hooks.length, 0),
    })
    const startEvent = eventNameFor(sessionDialect, 'session:start')
    const payload = buildPayload(sessionDialect, startEvent, { ...baseData(agent), source: source ?? '' })
    return runPoint(startEvent, source ?? '', payload, { agent, signal: controller.signal })
      .then(async (result) => {
        diagnostic(ctx, 'session-start-completed', {
          via,
          source: source ?? '',
          sessionId,
          runs: result.runs.map((run) => ({
            handlerId: run.hook.id,
            exitCode: run.outcome.exitCode ?? null,
            error: run.error ?? null,
            contexts: run.outcome.contexts.length,
            stdoutBytes: run.outcome.stdout.length,
            stderr: run.outcome.stderr.slice(0, 300),
          })),
          foldedContexts: result.outcome.contexts.length,
        })
        let contexts = result.outcome.contexts
        if (contexts.length > 0) {
          sessionStartContexts.set(sessionId, contexts)
        } else if (source === 'compact') {
          // A matcher that excludes the `compact` source contributes nothing
          // here, but the context configured for the session must not vanish:
          // re-inject exactly what session start produced.
          contexts = sessionStartContexts.get(sessionId) ?? []
        }
        const message = contexts.length === 0 ? undefined : await userMessage(blocks(contexts))
        if (message) agent.inject(message)
        diagnostic(ctx, 'session-start-injection', {
          via,
          source: source ?? '',
          sessionId,
          injected: message !== undefined,
          contextBlocks: message?.content?.length ?? 0,
          reused: result.outcome.contexts.length === 0 && contexts.length > 0,
        })
      })
      .catch((err) => ctx.logger.warn(`hooks-adapter: SessionStart hook failed: ${String(err)}`))
  }

  const onSessionStart = (via) => ({ agent, source }) => {
    if (!agent) return
    const sessionId = agent.session?.header?.id ?? ''
    if (sessionId !== '' && startedSessions.has(sessionId)) return
    if (sessionId !== '') startedSessions.add(sessionId)
    const startRun = runSessionStart(agent, source ?? '', via)
    track(startRun)
    // `agent/created` is a serial event: returning the run makes the agent loop
    // wait for the hook before it starts queued work, so the injected context is
    // already in place for the session's first request. The legacy spelling
    // stays detached — nothing awaits an emit.
    return via === 'agent/created' ? startRun : undefined
  }
  ctx.on('agent/created', onSessionStart('agent/created'))
  ctx.on('agent/session-start', onSessionStart('agent/session-start'))

  // --- SessionStart after compaction: re-inject the shadowed context ---
  // Compaction replaces the oldest surface span with one summary node, so the
  // user message SessionStart injected at the head of the history is shadowed
  // by the first compaction and its text leaves the model's context. Claude
  // Code re-runs SessionStart hooks with source `compact` for exactly this
  // reason, so the adapter mirrors it: once a committed compaction has shadowed
  // one of this plugin's injected messages, run the SessionStart hooks again
  // with source `compact` and inject what they fold (or the context captured at
  // session start when the hooks exclude that source).
  const shadowedSessions = new Set()
  const reinjecting = new Set()

  /** Whether a compaction replaced any message this plugin injected. */
  const shadowedOwnMessage = (session, shadowedSeqs) => {
    if (!Array.isArray(shadowedSeqs) || typeof session?.eventAt !== 'function') return false
    for (const seq of shadowedSeqs) {
      const event = session.eventAt(seq)
      if (event?.type === 'user/message' && event.data?.source?.kind === PLUGIN_SOURCE.kind) return true
    }
    return false
  }

  ctx.on('session/event', (session, event) => {
    if (event?.type === 'turn/start') {
      sessionTurns.set(session, event.data?.turn ?? 0)
      return
    }
    if (event?.type === 'compaction/summary') {
      const sessionId = session?.header?.id ?? ''
      if (sessionId !== '' && shadowedOwnMessage(session, event.data?.shadowedSeqs)) {
        shadowedSessions.add(sessionId)
      }
      return
    }
    if (event?.type !== 'compaction/end') return
    const sessionId = session?.header?.id ?? ''
    if (sessionId === '' || !shadowedSessions.delete(sessionId)) return
    // A failed transaction keeps the previous surface, so there is nothing to
    // restore; the context is still in the history.
    if (event.data?.error !== undefined) return
    const agent = ctx.get('agents')?.get(sessionId)
    if (!agent || reinjecting.has(sessionId)) return
    reinjecting.add(sessionId)
    const run = runSessionStart(agent, 'compact', 'compaction/end')
    track(run.finally(() => reinjecting.delete(sessionId)))
  })

  // --- SessionEnd: observe only ---
  ctx.on('session/disposed', (session) => {
    if (!session?.header) return
    // A resumed session may reuse its id, so let its next start inject again.
    startedSessions.delete(session.header.id ?? '')
    sessionStartContexts.delete(session.header.id ?? '')
    shadowedSessions.delete(session.header.id ?? '')
    const cwd = session.header.cwd ?? options.cwd
    const dialect = dialectForCwd(cwd)
    const eventName = eventNameFor(dialect, 'session:end')
    const payload = buildPayload(dialect, eventName, {
      sessionId: session.header.id ?? '',
      cwd,
      transcriptPath: transcriptPath(session),
      // The harness does not expose the end reason on this event; a matcher
      // on reason can only be satisfied by match-all groups here.
      reason: '',
    })
    track(
      runPoint(eventName, '', payload, { signal: controller.signal }).catch((err) =>
        ctx.logger.warn(`hooks-adapter: SessionEnd hook failed: ${String(err)}`),
      ),
    )
  })

  // --- UserPromptSubmit: reject or add context ---
  // A hook must never be able to wedge prompt submission: any failure below is
  // logged and delegates, so the turn runs without hook input rather than
  // closing with no step.
  ctx.on('agent/pre-step', async ({ agent, messages, turn, signal }, next) => {
    if (!messages || messages.length === 0) return next()
    const text = blocksToText(messages.flatMap((m) => m.content ?? []))
    let result
    try {
      const dialect = dialectFor(agent)
      const eventName = eventNameFor(dialect, 'prompt:submit')
      const payload = buildPayload(dialect, eventName, { ...baseData(agent), prompt: text })
      result = await runPoint(eventName, '', payload, { agent, turn, signal })
    } catch (error) {
      ctx.logger.warn(`hooks-adapter: UserPromptSubmit hook failed: ${String(error)}`)
      return next()
    }
    if (result.outcome.decision === 'deny') return { kind: 'reject' }
    const downstream = await next()
    try {
      const message = await contextMessage(result)
      if (!message || downstream.kind !== 'enter') return downstream
      return { kind: 'enter', messages: [...downstream.messages, message] }
    } catch (error) {
      ctx.logger.warn(`hooks-adapter: UserPromptSubmit context failed: ${String(error)}`)
      return downstream
    }
  })

  // --- PreToolUse: deny / ask ---
  ctx.on('tools/pre-execute', async (exec, next) => {
    if (!exec) return next()
    let result
    try {
      const dialect = dialectFor(exec.agent)
      const eventName = eventNameFor(dialect, 'tool:before')
      const payload = buildPayload(dialect, eventName, {
        ...baseData(exec.agent),
        toolName: exec.name,
        toolInput: exec.arguments,
        toolUseId: exec.callId,
      })
      result = await runPoint(eventName, exec.name ?? '', payload, {
        agent: exec.agent,
        turn: lastTurn(exec.agent),
        signal: exec.signal,
      })
    } catch (error) {
      ctx.logger.warn(`hooks-adapter: PreToolUse hook failed: ${String(error)}`)
      return next()
    }
    if (result.outcome.decision === 'deny') {
      return { kind: 'deny', reason: result.outcome.reason ?? 'blocked by PreToolUse hook' }
    }
    if (result.outcome.decision === 'ask') {
      return { kind: 'ask', ...(result.outcome.reason !== undefined ? { reason: result.outcome.reason } : {}) }
    }
    return next()
  })

  // --- PostToolUse / PostToolUseFailure: block or add context ---
  ctx.on('tools/post-execute', async (exec, result, next) => {
    if (!exec) return next()
    const failed = result?.isError === true
    let point = failed ? 'PostToolUseFailure' : 'PostToolUse'
    let outcome
    let message
    try {
      const dialect = dialectFor(exec.agent)
      point = eventNameFor(dialect, 'tool:after', failed ? 'PostToolUseFailure' : undefined)
      const payload = buildPayload(dialect, point, {
        ...baseData(exec.agent),
        toolName: exec.name,
        toolInput: exec.arguments,
        toolUseId: exec.callId,
        toolResponse: blocksToText(result?.content ?? []),
      })
      outcome = await runPoint(point, exec.name ?? '', payload, {
        agent: exec.agent,
        turn: lastTurn(exec.agent),
        signal: exec.signal,
      })
      message = await contextMessage(outcome)
    } catch (error) {
      ctx.logger.warn(`hooks-adapter: ${point} hook failed: ${String(error)}`)
      return next()
    }
    // tool:after cannot stop the tool (it already ran), so dispatch downgrades
    // a denial to `none` and keeps the raw decision; on this extension point
    // the denial maps to replacing the recorded result with feedback.
    const denied = outcome.outcome.decision === 'deny' || outcome.outcome.rawDecision === 'deny'
    if (denied) {
      const reason = outcome.outcome.reason ?? outcome.outcome.rawReason ?? `blocked by ${point} hook`
      return {
        kind: 'block',
        feedback: [{ type: 'text', text: reason }],
        ...(message ? { additionalContexts: [message] } : {}),
      }
    }
    const downstream = await next()
    if (!message) return downstream
    return { ...downstream, additionalContexts: [message, ...(downstream.additionalContexts ?? [])] }
  })

  // --- Stop: steer to continue when denied ---
  ctx.on('agent/turn-stopping', async ({ agent, turn, signal }) => {
    if (!agent) return
    // Serial listener with no `next()`: a failure here must only be logged.
    try {
      const dialect = dialectFor(agent)
      const eventName = eventNameFor(dialect, 'turn:stop')
      const payload = buildPayload(dialect, eventName, { ...baseData(agent), stopHookActive: false })
      const result = await runPoint(eventName, '', payload, { agent, turn, signal })
      if (result.outcome.decision === 'deny') {
        const text = result.outcome.reason ?? 'continue: blocked by Stop hook'
        agent.steer(await userMessage(blocks([text])))
      }
    } catch (error) {
      ctx.logger.warn(`hooks-adapter: Stop hook failed: ${String(error)}`)
    }
  })

  // --- SubagentStart / SubagentStop ---
  ctx.on('subagent/start', (info) => {
    const child = ctx.get('agents')?.get(info?.id)
    if (child !== undefined) subagentChildren.set(info?.runId, child)
    let eventName
    let payload
    try {
      const dialect = dialectFor(child)
      eventName = eventNameFor(dialect, 'subagent:start')
      payload = buildPayload(dialect, eventName, {
        ...baseData(child),
        agentId: info?.id,
        agentType: SUBAGENT_TYPE,
      })
    } catch (error) {
      ctx.logger.warn(`hooks-adapter: SubagentStart hook failed: ${String(error)}`)
      return
    }
    track(
      runPoint(eventName, SUBAGENT_TYPE, payload, { agent: child, signal: controller.signal })
        .then(async (result) => {
          const message = await contextMessage(result)
          if (message && child) child.inject(message)
        })
        .catch((err) => ctx.logger.warn(`hooks-adapter: SubagentStart hook failed: ${String(err)}`)),
    )
  })
  ctx.on('subagent/end', (info) => {
    const child = subagentChildren.get(info?.runId) ?? ctx.get('agents')?.get(info?.id)
    subagentChildren.delete(info?.runId)
    let eventName
    let payload
    try {
      const dialect = dialectFor(child)
      eventName = eventNameFor(dialect, 'subagent:end')
      payload = buildPayload(dialect, eventName, {
        ...baseData(child),
        agentId: info?.id,
        agentType: SUBAGENT_TYPE,
        stopHookActive: false,
      })
    } catch (error) {
      ctx.logger.warn(`hooks-adapter: SubagentStop hook failed: ${String(error)}`)
      return
    }
    track(
      runPoint(eventName, SUBAGENT_TYPE, payload, { agent: child, signal: controller.signal }).catch((err) =>
        ctx.logger.warn(`hooks-adapter: SubagentStop hook failed: ${String(err)}`),
      ),
    )
  })
}

/** Stable cache key for a discovery cwd. */
function runtimeKey(cwd) {
  const value = String(cwd ?? process.cwd())
  return process.platform === 'win32' ? value.toLowerCase() : value
}

/** Whether a SessionStart matcher group selects the reported source. */
function matchesStartupGroup(group, source) {
  const mode = DIALECTS[group.dialect]?.matcherMode
  return mode !== undefined && matches(group.matcher, source, mode)
}

/**
 * The spelling a dialect uses for a canonical event.
 *
 * The same string is used for the payload's `hook_event_name` and for the
 * dispatch call, so `expectedEvent` always matches what the hook sees.
 * `preferred` wins when that dialect declares it — Claude Code distinguishes
 * `PostToolUseFailure`, Codex and opencode do not.
 */
function eventNameFor(dialect, canonical, preferred) {
  const table = DIALECTS[dialect]
  if (!table) return canonical
  if (preferred !== undefined && table.events[preferred] !== undefined) return preferred
  return namesFor(dialect, canonical)[0] ?? canonical
}

/** Flatten content blocks to the text a hook payload carries. */
function blocksToText(content) {
  return (content ?? [])
    .filter((block) => block?.type === 'text')
    .map((block) => block.text)
    .join('')
}

/** A logger adapting to the harness context when present. */
function loggerOf(ctx) {
  return {
    debug: (...args) => ctx.logger?.debug?.(...args),
    info: (...args) => ctx.logger?.info?.(...args),
    warn: (...args) => ctx.logger?.warn?.(...args),
    error: (...args) => ctx.logger?.error?.(...args),
  }
}
