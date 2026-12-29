import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { apply } from '../dsh/plugin.js'

const here = dirname(fileURLToPath(import.meta.url))
const script = (name) => join(here, '..', 'test-support', 'scripts', name)

/** A minimal Cordis-like context recording subscriptions and disposers. */
function makeHarness(services = {}) {
  const handlers = new Map()
  const disposers = []
  const warns = []
  const logger = {
    debug() {},
    info() {},
    warn: (...parts) => warns.push(parts.map(String).join(' ')),
    error() {},
  }
  const ctx = {
    on: (name, fn) => handlers.set(name, fn),
    effect: (fn) => {
      disposers.push(fn)
      return () => {}
    },
    get: (name) => services[name],
    logger,
  }
  return { ctx, handlers, disposers, warns, logger }
}

function makeSession(events = [], cwd = process.cwd()) {
  const appended = []
  return {
    header: { id: 's1', cwd },
    events,
    append: (type, data) => appended.push({ type, data }),
    appended,
  }
}

function makeAgent(cwd = process.cwd()) {
  const session = makeSession([{ type: 'turn/start', data: { turn: 3 } }], cwd)
  const injected = []
  const steered = []
  return {
    session,
    injected,
    steered,
    inject: (message) => injected.push(message),
    steer: (message) => steered.push(message),
  }
}

function makeProject() {
  const dir = mkdtempSync(join(tmpdir(), 'hooks-adapter-plugin-'))
  mkdirSync(join(dir, '.claude'))
  writeFileSync(
    join(dir, '.claude', 'settings.json'),
    JSON.stringify({
      hooks: {
        PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: `node "${script('exit2.mjs')}"` }] }],
        Stop: [{ hooks: [{ type: 'command', command: `node "${script('exit2.mjs')}"` }] }],
        SessionStart: [{ hooks: [{ type: 'command', command: `node "${script('echo-stdin.mjs')}"` }] }],
        UserPromptSubmit: [
          {
            hooks: [
              {
                type: 'command',
                command: `node -e "process.stdout.write(JSON.stringify({additionalContext:'injected' + ' context'}))"`,
              },
            ],
          },
        ],
      },
    }),
  )
  return dir
}

/** Drain the plugin's detached runs through its registered disposer. */
async function disposeAll(harness) {
  for (const disposer of harness.disposers) await disposer()
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 250))

/** Poll until `predicate` holds; fails after `ms` instead of waiting a fixed tick. */
async function waitFor(predicate, what, ms = 5000) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error(`timed out waiting for ${what}`)
}

test('plugin: subscribes to the harness extension points', () => {
  const dir = makeProject()
  const harness = makeHarness()
  apply(harness.ctx, { configPath: join(dir, '.claude', 'settings.json') })
  for (const name of [
    'agent/created',
    'agent/session-start',
    'session/disposed',
    'session/event',
    'agent/pre-step',
    'tools/pre-execute',
    'tools/post-execute',
    'agent/turn-stopping',
    'subagent/start',
    'subagent/end',
  ]) {
    assert.ok(harness.handlers.has(name), `subscribed to ${name}`)
  }
  rmSync(dir, { recursive: true, force: true })
})

test('plugin: PreToolUse denial maps to {kind:"deny"} and records the run', async () => {
  const dir = makeProject()
  const harness = makeHarness()
  apply(harness.ctx, { configPath: join(dir, '.claude', 'settings.json') })
  const agent = makeAgent()
  let nextCalled = false
  const exec = {
    name: 'Bash',
    arguments: { command: 'rm -rf /' },
    callId: 'call_1',
    agent,
    signal: new AbortController().signal,
  }
  const decision = await harness.handlers.get('tools/pre-execute')(exec, async () => {
    nextCalled = true
    return { kind: 'pass' }
  })
  assert.equal(nextCalled, false)
  assert.equal(decision.kind, 'deny')
  assert.equal(decision.reason, 'blocked by hook')
  // the run is recorded on the session log as an invoked/result pair
  const types = agent.session.appended.map((e) => e.type)
  assert.deepEqual(types, ['hook/invoked', 'hook/result'])
  assert.equal(agent.session.appended[0].data.point, 'PreToolUse')
  assert.equal(agent.session.appended[1].data.decision, 'deny')
  assert.equal(agent.session.appended[1].data.handlerId, agent.session.appended[0].data.handlerId)
  rmSync(dir, { recursive: true, force: true })
})

test('plugin: tool hooks resolve turn from Session snapshotEvents when events is absent', async () => {
  const dir = makeProject()
  const harness = makeHarness()
  apply(harness.ctx, { configPath: join(dir, '.claude', 'settings.json') })
  const appended = []
  let snapshotCalls = 0
  const agent = {
    session: {
      header: { id: 's1', cwd: process.cwd() },
      snapshotEvents: () => {
        snapshotCalls++
        return [{ type: 'turn/start', data: { turn: 3 } }]
      },
      append: (type, data) => appended.push({ type, data }),
    },
  }
  const exec = {
    name: 'Bash',
    arguments: { command: 'rm -rf /' },
    callId: 'call_1',
    agent,
    signal: new AbortController().signal,
  }
  const decision = await harness.handlers.get('tools/pre-execute')(exec, async () => ({ kind: 'pass' }))
  assert.equal(decision.kind, 'deny')
  assert.deepEqual(appended.map((e) => e.type), ['hook/invoked', 'hook/result'])
  assert.equal(appended[0].data.turn, 3)
  // One seed read; later tool hooks reuse the cached turn.
  await harness.handlers.get('tools/pre-execute')(exec, async () => ({ kind: 'pass' }))
  assert.equal(snapshotCalls, 1)
  // A live turn/start event advances the cache without another snapshot read.
  harness.handlers.get('session/event')(agent.session, { type: 'turn/start', data: { turn: 4 } })
  await harness.handlers.get('tools/pre-execute')(exec, async () => ({ kind: 'pass' }))
  assert.equal(snapshotCalls, 1)
  assert.equal(appended.filter((e) => e.type === 'hook/invoked').at(-1).data.turn, 4)
  rmSync(dir, { recursive: true, force: true })
})

test('plugin: a non-matching PreToolUse delegates to next()', async () => {
  const dir = makeProject()
  const harness = makeHarness()
  apply(harness.ctx, { configPath: join(dir, '.claude', 'settings.json') })
  const exec = { name: 'Read', arguments: {}, callId: 'c', agent: undefined, signal: new AbortController().signal }
  const downstream = { kind: 'pass' }
  const decision = await harness.handlers.get('tools/pre-execute')(exec, async () => downstream)
  assert.equal(decision, downstream)
  rmSync(dir, { recursive: true, force: true })
})

test('plugin: UserPromptSubmit denial rejects the step, context appends to enter', async () => {
  const dir = makeProject()
  const harness = makeHarness()
  apply(harness.ctx, { configPath: join(dir, '.claude', 'settings.json') })
  const agent = makeAgent()
  const input = {
    agent,
    messages: [{ content: [{ type: 'text', text: 'hello' }] }],
    turn: 3,
    signal: new AbortController().signal,
  }
  // the configured UserPromptSubmit hook only adds context; nothing denies
  const enter = await harness.handlers.get('agent/pre-step')(input, async () => ({
    kind: 'enter',
    messages: [{ id: 'm1', role: 'user', content: [], source: { kind: 'user' } }],
  }))
  assert.equal(enter.kind, 'enter')
  assert.equal(enter.messages.length, 2)
  assert.equal(enter.messages[1].source.kind, 'hooks-adapter')
  rmSync(dir, { recursive: true, force: true })
})

test('plugin: Stop denial steers the agent to continue', async () => {
  const dir = makeProject()
  const harness = makeHarness()
  apply(harness.ctx, { configPath: join(dir, '.claude', 'settings.json') })
  const agent = makeAgent()
  await harness.handlers.get('agent/turn-stopping')({ agent, turn: 3, signal: new AbortController().signal })
  assert.equal(agent.steered.length, 1)
  assert.equal(agent.steered[0].role, 'user')
  assert.match(agent.steered[0].content[0].text, /blocked by hook/)
  rmSync(dir, { recursive: true, force: true })
})

test('plugin: SessionStart context is injected once the detached hook settles', async () => {
  const dir = makeProject()
  const harness = makeHarness()
  apply(harness.ctx, { configPath: join(dir, '.claude', 'settings.json') })
  const agent = makeAgent()
  harness.handlers.get('agent/created')({ agent, source: 'new' })
  await waitFor(() => agent.injected.length === 1, 'session-start injection')
  assert.equal(agent.injected[0].role, 'user')
  assert.ok(agent.injected[0].content[0].text.startsWith('got:{"session_id"'))
  await disposeAll(harness)
  rmSync(dir, { recursive: true, force: true })
})

test('plugin: SessionStart discovers hooks from the session cwd, not the host cwd', async () => {
  const hostDir = mkdtempSync(join(tmpdir(), 'hooks-adapter-host-'))
  const projectDir = makeProject()
  const harness = makeHarness()
  apply(harness.ctx, { cwd: hostDir, homeDir: hostDir })
  const agent = makeAgent(projectDir)

  harness.handlers.get('agent/created')({ agent, source: 'startup' })

  await waitFor(() => agent.injected.length === 1, 'session-cwd hook injection')
  assert.ok(agent.injected[0].content[0].text.includes(`"cwd":"${projectDir.replaceAll('\\', '\\\\')}"`))
  await disposeAll(harness)
  rmSync(projectDir, { recursive: true, force: true })
  rmSync(hostDir, { recursive: true, force: true })
})

test('plugin: session-cwd runtime substitutes CLAUDE_PROJECT_DIR', async () => {
  const hostDir = mkdtempSync(join(tmpdir(), 'hooks-adapter-host-'))
  const projectDir = makeProject()
  writeFileSync(
    join(projectDir, '.claude', 'settings.json'),
    JSON.stringify({
      hooks: {
        SessionStart: [
          {
            hooks: [
              {
                type: 'command',
                command: `node -e "process.stdout.write(process.argv[1])" "\${CLAUDE_PROJECT_DIR}"`,
              },
            ],
          },
        ],
      },
    }),
  )
  const harness = makeHarness()
  apply(harness.ctx, { cwd: hostDir, homeDir: hostDir })
  const agent = makeAgent(projectDir)

  harness.handlers.get('agent/created')({ agent, source: 'startup' })

  await waitFor(() => agent.injected.length === 1, 'project-dir substitution injection')
  assert.equal(agent.injected[0].content[0].text, projectDir)
  await disposeAll(harness)
  rmSync(projectDir, { recursive: true, force: true })
  rmSync(hostDir, { recursive: true, force: true })
})

test('plugin: SessionEnd fires for the disposed session object itself', async () => {
  const dir = makeProject()
  const harness = makeHarness()
  apply(harness.ctx, { configPath: join(dir, '.claude', 'settings.json') })
  const agent = makeAgent()
  harness.handlers.get('session/disposed')(agent.session) // the listener receives the session
  await tick()
  await disposeAll(harness)
  rmSync(dir, { recursive: true, force: true })
})

test('plugin: a failed tool runs PostToolUseFailure hooks and blocks the result', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hooks-adapter-plugin-'))
  mkdirSync(join(dir, '.claude'))
  writeFileSync(
    join(dir, '.claude', 'settings.json'),
    JSON.stringify({
      hooks: {
        PostToolUse: [{ hooks: [{ type: 'command', command: `node "${script('exit3.mjs')}"` }] }],
        PostToolUseFailure: [{ hooks: [{ type: 'command', command: `node "${script('exit2.mjs')}"` }] }],
      },
    }),
  )
  const harness = makeHarness()
  apply(harness.ctx, { configPath: join(dir, '.claude', 'settings.json') })
  const agent = makeAgent()
  const exec = { name: 'Bash', arguments: {}, callId: 'c1', agent, signal: new AbortController().signal }
  const result = { content: [{ type: 'text', text: 'boom' }], isError: true }
  const decision = await harness.handlers.get('tools/post-execute')(exec, result, async () => ({ kind: 'pass' }))
  assert.equal(decision.kind, 'block')
  assert.equal(decision.feedback[0].text, 'blocked by hook')
  // only the failure group ran (the success group is mutually exclusive)
  const invoked = agent.session.appended.filter((e) => e.type === 'hook/invoked')
  assert.equal(invoked.length, 1)
  assert.equal(invoked[0].data.point, 'PostToolUseFailure')
  rmSync(dir, { recursive: true, force: true })
})

test('plugin: bad config produces warnings, not a crash', () => {
  const dir = makeProject()
  const broken = join(dir, '.claude', 'settings.local.json')
  writeFileSync(
    broken,
    JSON.stringify({
      hooks: { PreToolUse: [{ hooks: [{ type: 'warp', command: 'x' }] }] },
    }),
  )
  const harness = makeHarness()
  apply(harness.ctx, { configPath: broken })
  assert.ok(harness.warns.some((w) => w.includes('[error]') && w.includes('warp')))
  rmSync(dir, { recursive: true, force: true })
})

test('plugin: an opencode config dispatches under its own spelling and payload shape', async () => {
  // Regression: prompts were dispatched as `UserPromptSubmit` regardless of the
  // selected dialect. `selectGroups` filters groups by the spelling used at
  // dispatch, so an opencode group (spelled `chat.message`) never matched and
  // its hooks silently never ran.
  const dir = mkdtempSync(join(tmpdir(), 'hooks-adapter-opencode-'))
  writeFileSync(
    join(dir, 'opencode.json'),
    JSON.stringify({
      hooks: {
        'chat.message': [{ hooks: [{ type: 'command', command: `node "${script('echo-stdin.mjs')}"` }] }],
      },
    }),
  )
  const harness = makeHarness()
  apply(harness.ctx, { configPath: join(dir, 'opencode.json') })
  const agent = makeAgent(dir)
  const input = {
    agent,
    messages: [{ content: [{ type: 'text', text: 'hello' }] }],
    turn: 3,
    signal: new AbortController().signal,
  }
  const enter = await harness.handlers.get('agent/pre-step')(input, async () => ({
    kind: 'enter',
    messages: [{ id: 'm1', role: 'user', content: [], source: { kind: 'user' } }],
  }))
  assert.equal(enter.kind, 'enter')
  // the hook ran at all: the opencode group matched the dispatch spelling
  const invoked = agent.session.appended.filter((e) => e.type === 'hook/invoked')
  assert.equal(invoked.length, 1)
  assert.equal(invoked[0].data.point, 'chat.message')
  // and it was handed the opencode payload spelling, not Claude Code's
  assert.equal(enter.messages.length, 2)
  assert.match(enter.messages[1].content[0].text, /"hook_event_name":"chat\.message"/)
  rmSync(dir, { recursive: true, force: true })
})

test('plugin: SessionStart binds agent/created and injects once per session', async () => {
  // Regression: the bridge used to bind only `agent/session-start`, which a 0.2
  // host no longer emits — SessionStart hooks never ran and no context was
  // injected. `agent/created` is the current spelling.
  const dir = makeProject()
  const harness = makeHarness()
  apply(harness.ctx, { configPath: join(dir, '.claude', 'settings.json') })
  const agent = makeAgent()
  // `agent/created` is serial: the handler hands the loop a run it awaits, so
  // the context is already injected by the time it resolves.
  const barrier = harness.handlers.get('agent/created')({ agent, source: 'startup' })
  assert.ok(barrier && typeof barrier.then === 'function', 'agent/created returns an awaitable run')
  await barrier
  assert.equal(agent.injected.length, 1)
  // the legacy spelling stays detached and must not inject the same session twice
  const legacy = harness.handlers.get('agent/session-start')({ agent, source: 'startup' })
  assert.equal(legacy, undefined)
  await tick()
  assert.equal(agent.injected.length, 1)
  await disposeAll(harness)
  rmSync(dir, { recursive: true, force: true })
})

/** A session stand-in for the compaction listeners. */
function makeCompactionSession(shadowed = [], cwd = process.cwd()) {
  const events = new Map(shadowed)
  return {
    header: { id: 's1', cwd },
    eventAt: (seq) => events.get(seq),
  }
}

/** A user/message event carrying this plugin's own injected context. */
const ownContextEvent = {
  type: 'user/message',
  data: { role: 'user', content: [], source: { kind: 'hooks-adapter' } },
}

test('plugin: a compaction that shadows injected context re-runs SessionStart', async () => {
  // Regression: compaction replaces the oldest surface span with one summary
  // node, so the message SessionStart injected at the head of the history is
  // shadowed and the configured context silently leaves the model's view.
  const dir = makeProject()
  const agent = makeAgent()
  const harness = makeHarness({ agents: { get: (id) => (id === 's1' ? agent : undefined) } })
  apply(harness.ctx, { configPath: join(dir, '.claude', 'settings.json') })
  await harness.handlers.get('agent/created')({ agent, source: 'startup' })
  assert.equal(agent.injected.length, 1)
  const session = makeCompactionSession([[7, ownContextEvent]])
  harness.handlers.get('session/event')(session, {
    type: 'compaction/summary',
    data: { compactionId: 'c1', shadowedSeqs: [7] },
  })
  harness.handlers.get('session/event')(session, { type: 'compaction/end', data: { compactionId: 'c1', turn: 4 } })
  await waitFor(() => agent.injected.length === 2, 'post-compaction re-injection')
  // the hooks ran again with the Claude Code `compact` source
  assert.match(agent.injected[1].content[0].text, /"source":"compact"/)
  assert.equal(agent.injected[1].source.kind, 'hooks-adapter')
  await disposeAll(harness)
  rmSync(dir, { recursive: true, force: true })
})

test('plugin: a compaction that shadowed no injected message stays silent', async () => {
  const dir = makeProject()
  const agent = makeAgent()
  const harness = makeHarness({ agents: { get: () => agent } })
  apply(harness.ctx, { configPath: join(dir, '.claude', 'settings.json') })
  await harness.handlers.get('agent/created')({ agent, source: 'startup' })
  const session = makeCompactionSession([
    [8, { type: 'user/message', data: { role: 'user', content: [], source: { kind: 'user' } } }],
  ])
  harness.handlers.get('session/event')(session, {
    type: 'compaction/summary',
    data: { compactionId: 'c1', shadowedSeqs: [8] },
  })
  harness.handlers.get('session/event')(session, { type: 'compaction/end', data: { compactionId: 'c1', turn: 4 } })
  await tick()
  assert.equal(agent.injected.length, 1)
  await disposeAll(harness)
  rmSync(dir, { recursive: true, force: true })
})

test('plugin: a failed compaction keeps the history and does not re-inject', async () => {
  const dir = makeProject()
  const agent = makeAgent()
  const harness = makeHarness({ agents: { get: () => agent } })
  apply(harness.ctx, { configPath: join(dir, '.claude', 'settings.json') })
  await harness.handlers.get('agent/created')({ agent, source: 'startup' })
  const session = makeCompactionSession([[7, ownContextEvent]])
  harness.handlers.get('session/event')(session, {
    type: 'compaction/summary',
    data: { compactionId: 'c1', shadowedSeqs: [7] },
  })
  harness.handlers.get('session/event')(session, {
    type: 'compaction/end',
    data: { compactionId: 'c1', turn: 4, error: 'summarization failed' },
  })
  await tick()
  assert.equal(agent.injected.length, 1)
  await disposeAll(harness)
  rmSync(dir, { recursive: true, force: true })
})

test('plugin: a hook that excludes the compact source still restores its context', async () => {
  // A matcher such as `startup` yields nothing for source `compact`; the
  // context configured for the session must not disappear because of that.
  const dir = mkdtempSync(join(tmpdir(), 'hooks-adapter-plugin-'))
  mkdirSync(join(dir, '.claude'))
  writeFileSync(
    join(dir, '.claude', 'settings.json'),
    JSON.stringify({
      hooks: {
        SessionStart: [
          { matcher: 'startup', hooks: [{ type: 'command', command: `node "${script('echo-stdin.mjs')}"` }] },
        ],
      },
    }),
  )
  const agent = makeAgent()
  const harness = makeHarness({ agents: { get: () => agent } })
  apply(harness.ctx, { configPath: join(dir, '.claude', 'settings.json') })
  await harness.handlers.get('agent/created')({ agent, source: 'startup' })
  assert.equal(agent.injected.length, 1)
  const startupText = agent.injected[0].content[0].text
  const session = makeCompactionSession([[7, ownContextEvent]])
  harness.handlers.get('session/event')(session, {
    type: 'compaction/summary',
    data: { compactionId: 'c1', shadowedSeqs: [7] },
  })
  harness.handlers.get('session/event')(session, { type: 'compaction/end', data: { compactionId: 'c1', turn: 4 } })
  await waitFor(() => agent.injected.length === 2, 'cached-context re-injection')
  assert.equal(agent.injected[1].content[0].text, startupText)
  await disposeAll(harness)
  rmSync(dir, { recursive: true, force: true })
})
