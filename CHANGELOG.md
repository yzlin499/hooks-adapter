# Changelog

## Unreleased

- fix: resolve tool-hook turn from `Session.snapshotEvents()` when the DSH 0.4
  Session has no live `events` array, so PreToolUse/PostToolUse runs are
  recorded again as `hook/invoked` and `hook/result` session events. Cache that
  turn per Session after one snapshot read and advance it from `turn/start`
  events instead of copying the whole log on every tool hook.
- fix: re-inject `SessionStart` context after a committed compaction. dsh
  compaction replaces the oldest surface span with one summary node, so the
  user message that `SessionStart` injected at the head of the history was
  shadowed and the configured context silently left the model's view. The
  plugin now watches `session/event` (`compaction/summary` → `shadowedSeqs`,
  then `compaction/end` without `error`) and re-runs `SessionStart` with
  `source: "compact"`, matching Claude Code. Hook matchers that exclude the
  `compact` source fall back to the context captured at session start, and a
  failed compaction re-injects nothing.

## 0.1.0 — 2026-08-17

Initial release: a universal hooks compatibility layer for DeepSeek Harness (dsh).

- Reads hooks configs from Claude Code (`.claude/settings.json`), Codex (`.codex/hooks.json`),
  opencode (`opencode.json`) and native configs; maps lifecycle events to dsh extension points.
- Four handler kinds: shell, webhook, oracle (LLM evaluation) and proxy (subagent delegation).
- Timeout control with whole-process-tree cleanup, `onError` degradation policy
  (ignore/warn/block), and strict-JSON contract decoding (incl. markdown-fenced oracle answers).
- Three integration modes: dsh Cordis plugin (`dsh/plugin.js`), stdio JSON-lines protocol
  (`listen`), and a one-shot CLI (`validate`/`run`/`dump`/`list`).
- Zero runtime dependencies, pure ESM + JSDoc types, `node --test` suite (111 items).
