# Repository Guidelines

## Project Overview

`omp-thinking-translator` is an [Oh My Pi](https://github.com/oh-my-pi) (omp) plugin that draws a translated copy of each visible assistant thinking line under its thinking block. Translation is display-only and memory-only: nothing is written to the session file, model requests or compaction input, and the plugin writes no files. It is omp-only and depends on omp's package exports directly.

- **Settings** are omp plugin settings declared in `package.json` `omp.settings` (`enabled`, `targetLanguage`, `lateNotify`), read with `getPluginSettings`.
- **Translator models** are omp's model role `@omp-thinking-translator`, with ordered fallbacks in `retry.fallbackChains["omp-thinking-translator"]` and per-entry reasoning levels as `:level` selector suffixes. An unbound role means no translation.
- **Diagnostics** go to `pi.logger` at debug level as `thinking-translator: <event>` records in `~/.omp/logs/omp.<date>.<pid>.log`.

The package is `private` and installed from git (`#release`). `CLAUDE.md` holds the dependency and release policy; read it before touching dependencies, `version` or `CHANGELOG.md`.

## Architecture & Data Flow

One translator session exists per main interactive omp session (`ctx.mode === "tui"`, `ctx.agent.kind === "main"`); subagents, print and RPC modes get none. All state belongs to that session object, nothing lives in module scope.

```mermaid
flowchart LR
  E[message_update thinking_delta with newline / thinking_end / message_end] --> B[tracked block<br/>raw text, ended, view]
  R[omp thinking renderer call] -->|resolveBlock by display prefix| B
  R -->|first draw| D
  E --> D[dispatch: takeFinalLines → shouldTranslateLine → cell key]
  S[cfgModelRoles / cfgRetryFallbackChains / cfgProseOnlyThinking listeners,<br/>plugin settings at session and agent start] -->|prefix or display change| D
  D -->|new key| T[translateLine: resolveRoleChain each round,<br/>streamSimple per model, backoff 500/2000/6000 ms]
  T -->|done / error → requestRender of that block| C[cells]
  C --> X[box: pi-tui section node, drawn by terminal and Tern]
  C -->|lateNotify on, never painted| L[late notifier → ctx.ui.notify]
```

Dispatch is driven by omp events and by a block's first draw, never by rendering; the box only reads cells.

## Key Directories

| Path | Purpose |
| --- | --- |
| `index.ts` | Entry: session lifecycle (`session_start`/`session_switch`/`session_shutdown`), renderer and `/thinking-translator` registration, message event wiring |
| `src/session.ts` | Per-session state, event-driven dispatch, settings listeners, one-shot notices, `cellKeyPrefix` |
| `src/settings.ts` | Plugin settings schema from `package.json`, parsing with per-key defaults |
| `src/role.ts` | Role binding, chain resolution with one discovery retry, thinking level → `streamSimple` reasoning options |
| `src/translate.ts` | Per-line request loop over the chain, prompt, `SOURCE_TEXT_BEGIN` guard, output cleanup |
| `src/lines.ts` | Latin gate, line key normalization, line bound helpers |
| `src/blocks.ts` | Tracked blocks, display text via omp's `formatThinkingForDisplay`, incremental final lines, block resolution |
| `src/renderer.ts` | One renderer per block returning a pi-tui `section` node; folds only under Tern (`nativeRendering`) |
| `src/late-notify.ts` | Late-notification queue and payload building (`lateNotify`) |
| `src/status.ts` | `/thinking-translator` status report |
| `tests/thinking-translator.test.ts`, `tests/renderer.test.ts` | Unit tests of the helpers and the box, and contract tests that run omp's thinking display |
| `tests/translate.test.ts`, `tests/session.test.ts` | `translateLine` and the session against `tests/support/scripted-provider.ts`, a scripted Anthropic SSE provider on `127.0.0.1:0` |
| `tests/host-internals.test.ts` | Loads every omp export and host member the plugin reaches and probes them, with compile-time type contracts |
| `tests/context-boundary-contract.test.ts` | TypeScript-checker gate: `index.ts` and `src/` register none of the context-changing hooks |
| `tests/context-boundary-trace.test.ts`, `tests/fixtures/` | Real omp TUI in a pseudo-terminal: a drawn translation never reaches later requests, the session file or compaction |
| `omomp-shared/` | Byte-identical copies of `oh-my-omp/shared` files declared in `omomp-shared.json` (`i18n.ts`, `host-probe.ts`, `biome.base.json`); never edit them |
| `README.md`, `README.zh-CN.md` | User docs in English and Simplified Chinese, kept in step |
| `TODO.md` | Open work |

## Development Commands

```bash
bun install                 # bun is the package manager; bun.lock is the only lockfile
bun run format              # Biome formatting and safe fixes
bun run check               # bun run lint && bun run typecheck — required before every commit
bun run test                # tests/**/*.test.ts, including the omp pseudo-terminal trace
bun test -t "cell key"      # one test by name substring
bun ../shared/check.ts --root . --skip-install   # the CI pipeline, from an installed oh-my-omp/shared checkout

# Live omp without installing; --no-extensions keeps an installed copy of this plugin out
omp --no-extensions -e /absolute/path/to/omp-thinking-translator/index.ts
omp plugin install https://github.com/oh-my-omp/omp-thinking-translator#release
```

## Code Conventions & Common Patterns

- TypeScript ESM formatted by Biome (`biome.json` extends `omomp-shared/biome.base.json`: tabs, width 140, double quotes).
- Host capabilities come from omp's own exports: settings handles from `@oh-my-pi/pi-coding-agent/session/settings` and `config/model-settings`, `resolveRoleChain`/`roleCandidatePool`, `getPluginSettings`, `formatThinkingForDisplay` from `session/transcript/thinking-display`; UI is pi-tui nodes built with the package-root `jsx` factory of `@oh-my-pi/pi-tui`, never component classes. A new host subpath must be confirmed to load in a real omp process, since the omp binary maps only exported paths: `@oh-my-pi/pi-coding-agent/thinking/*` is not among them. `jsxImportSource` does not load either: omp rewrites only the import specifiers written in the source, not the `jsx-runtime` import the transpiler adds.
- Host settings are read through `pi.pi.settings`, omp's proxy to its current settings instance: the session keeps the proxy and reads values from it on every use, never copies them.
- Timers go through `ctx.setTimeout`/`ctx.clearTimer`; one `AbortController` per session cancels every request on dispose.
- Parse at the boundary: plugin settings arrive as `unknown` values and become `TranslatorSettings`; `TranslationProgress` is a discriminated union handled with exhaustive `switch`.
- Expected failures become state plus a one-shot `ctx.ui.notify`; nothing throws into the host.
- User-facing text goes through `tr()` from `omomp-shared/i18n.ts`; the translator prompt is not localized.

## Testing & QA

- Bun runs `node:test`/`node:assert/strict` tests: flat tests, inline literals, no module mocks. Host behavior comes from omp's own code, a scripted local provider (no API key, no outside network) and the installed omp binary.
- Unit: settings parsing, reasoning options, discovery providers, cell key prefix, the Latin gate, line keys, incremental final lines, block resolution, output cleanup, the split-marker guard, late-row payloads. Two contract tests run omp's own code: final lines taken while a block streams must equal the finished block's display lines under `formatThinkingForDisplay`, and every reveal frame `buildDisplayMessage` produces must resolve to its block. `translateLine` (fallback order, credential and empty-chain failures, back-off, cancellation) and the session (dispatch triggers, notices, settings re-activation, late rows, eviction, dispose) run against the scripted provider with a real `ModelRegistry`; the session gets a manual clock behind `ctx.setTimeout`/`ctx.clearTimer` and its host `now()`, so no test waits on wall time.
- Structural: `host-internals` fails by name when omp drops or changes an export or member the plugin reaches. `context-boundary-contract` fails when `index.ts` or `src/` registers `context`, `before_provider_request`, `before_agent_start`, `session_before_compact` or `session_stop`, including through aliases, loops, maps and computed or asserted event names; each form has an adversarial fixture.
- Trace: `context-boundary-trace` drives two real omp sessions in parallel through two turns and `/compact`. The clean one must draw the box while the sentinel translation and box titles stay out of the turn-2 request, the session JSONL, compaction input, the compaction request and the persisted summary, and the English thinking stays in all but the compaction request (which omp sends without thinking). The other loads `tests/fixtures/leak-probe.ts`, which puts the drawn translation into history, and the same oracle must flag all five surfaces.
- Not covered by tests: live model calls against real providers, discovery, terminal scrollback and Tern surfaces. Verify those in a real omp PTY session with `--no-extensions -e index.ts` and a `--config` overlay binding the role: send an English prompt with a visible multi-line thinking block, watch the box title reach `done/total`, and read the session's records in `~/.omp/logs/omp.<date>.<pid>.log` (`activate → dispatch → request → done → painted`, `modelFailed` before a fallback).
- The Tern surface: `tern serve --control <socket>` runs a headless Tern that `tern ctl --control <socket> --file <scenario>` drives (`run`, `type`, `key`, `click`, `plugins expect`, `shot`). Start omp in it with `PI_TUI_TSP_RECORD=<file>` and read the recorded ops of the box's ids; check a folded finished box (`expandThinkingBlocks: false`) still shows its title, and that a later turn leaves earlier boxes intact.
- A failing contract test after a dependency bump means omp changed its thinking display; adapt the plugin, never pin the dependency back.

## Releases

`.github/workflows/omomp-check.yml` runs `check.ts` from `oh-my-omp/shared` (`--scope repo`) on every push to `main`, every PR and on manual dispatch: dependency convention (`deps.ts check`), install, the `@oh-my-pi` upgrade (only with the dispatch input `upgrade_host`), `bun run typecheck`, the shared gate (`deps.ts gate`: `@oh-my-pi` exports of production code and its AST rules; `tests/` is reported, not gated), `bun run lint`, `bun run test` and the shared-copy comparison. It checks out `oh-my-omp/shared` at the branch named like the PR's base, or the pushed branch, when shared has one, else `main`. A dispatch with `report_issue` keeps one tracking issue in this repository open while the check fails and closes it once it passes; pushes and PRs never touch issues. `bun run check` does not run the gate; the local `check.ts` command above runs every stage.

A commit writes its user-visible entries under `## [Unreleased]` in `CHANGELOG.md` and changes no version: after `git add`, run `uvx --from lgit-cli lgit`. The daily release run (`.github/workflows/omomp-release.yml`, 02:00 GMT+9) publishes that section; see `CLAUDE.md`.
