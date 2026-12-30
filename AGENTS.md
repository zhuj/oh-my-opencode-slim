# Agent Coding Guidelines

This document provides guidelines for AI agents operating in this repository.

## Project Overview

**oh-my-opencode-slim** - A lightweight agent orchestration plugin for OpenCode, a slimmed-down fork of oh-my-opencode. Built with TypeScript, Bun, and Biome.

## Design Constraints

oh-my-opencode-slim is a **lightweight harness**. Every change is reviewed against:

- **Lightweight first** — adopt the smallest implementation that meets the requirement; no speculative abstraction, redundant configuration, or unnecessary indirection.
- **No duplicate design** — when OpenCode v2 already owns a mechanism, reuse or observe it instead of building a parallel plugin-side state machine. Check the verified host revision before relying on dependency source.
- **One source of truth for tool instructions** — tool usage lives in tool descriptions; never restate it in agent prompts. When prompt prose and a tool description overlap, deleting the prose is the preferred change.
- **Model-facing bytes are a budget** — prompts and tool descriptions are paid on every request, in every preset. Removal is the preferred change; an addition must state the behavior it buys, verified by rendering and counting, and must serve the cheapest supported preset, not just the dev default.

## Commands

| Command | Description |
|---------|-------------|
| `bun run build` | Build TypeScript to `dist/` (both index.ts and cli/index.ts) |
| `bun run typecheck` | Run TypeScript type checking without emitting |
| `bun test` | Run all tests with Bun |
| `bun run lint` | Run Biome linter on entire codebase |
| `bun run format` | Format entire codebase with Biome |
| `bun run check` | Run Biome check with auto-fix (lint + format + organize imports) |
| `bun run check:ci` | Run Biome check without auto-fix (CI mode) |
| `bun run mutation` | Run the scoped Stryker sweep (see `docs/mutation-testing.md`) |
| `bun run dev` | Build and run with OpenCode |

**Running a single test:** Use Bun's test filtering with the `-t` flag:
```bash
bun test -t "test-name-pattern"
```

## Code Style

### General Rules
- **Formatter/Linter:** Biome (configured in `biome.json`)
- **Line width:** 80 characters
- **Indentation:** 2 spaces
- **Line endings:** LF (Unix)
- **Quotes:** Single quotes in JavaScript/TypeScript
- **Trailing commas:** Always enabled

### TypeScript Guidelines
- **Strict mode:** Enabled in `tsconfig.json`
- **No explicit `any`:** Generates a linter warning (disabled for test files)
- **Module resolution:** `bundler` strategy
- **Declarations:** Generate `.d.ts` files in `dist/`

### Imports
- Biome auto-organizes imports on save (`organizeImports: "on"`)
- Let the formatter handle import sorting
- Use path aliases defined in TypeScript configuration if present

### Naming Conventions
- **Variables/functions:** camelCase
- **Classes/interfaces:** PascalCase
- **Constants:** SCREAMING_SNAKE_CASE
- **Files:** kebab-case for most, PascalCase for React components

### Error Handling
- Use typed errors with descriptive messages
- Let errors propagate appropriately rather than catching silently
- Use Zod for runtime validation (already a dependency)

### Test Time
- Tests never bind to real time (`ts-no-test-timers`): no `Bun.sleep()`,
  guessed `setTimeout` waits, or duration-based settling.
- Drive timer code deterministically with `src/utils/test-timers.ts`
  (`createTimerHarness`, `tick`). Scheduling components accept injected
  `setTimeout`/`clearTimeout` seams (see `src/hooks/question-timeout/core.ts`).
  Wire the harness to those seams.
- Keep observation-time (`now`) seams separate from scheduling when event
  timestamps are the subject of the test.
- Integration tests that exercise real platform timing may keep a real
  delay: keep rare and comment why deterministic control will not work.

### Git Integration
- Biome integrates with git (VCS enabled)
- Commits should pass `bun run check:ci` before pushing

## Project Structure

```
oh-my-opencode-slim/
├── src/
│   ├── agents/                # Agent factories (orchestrator, explorer, oracle, etc.)
│   ├── cli/                   # CLI entry point and install commands
│   ├── companion/             # Companion state, installer and release integration
│   ├── config/                # Constants, schemas, MCP defaults
│   ├── evals/                 # Routing and reliability eval suites
│   ├── generated/             # Generated build metadata
│   ├── hooks/                 # OpenCode lifecycle hooks
│   ├── interview/             # Interview spec workflow and dashboard
│   ├── marketplace/           # Marketplace catalog, activation and capabilities
│   ├── marketplace-contract/  # Shared marketplace contract schemas and helpers
│   ├── mcp/                   # MCP server definitions
│   ├── multiplexer/           # Tmux/Zellij pane integration for child sessions
│   ├── scripts/               # Build-info generator tests
│   ├── skills/                # Skill definitions (included in package publish)
│   ├── tools/                 # Tool definitions (webfetch, AST-grep, etc.)
│   ├── utils/                 # Shared utilities (session, task, logger, env, etc.)
│   └── v2/                    # OpenCode v2 adapter, entry points and host contracts
├── dist/                      # Built JavaScript and declarations
├── docs/                      # User-facing documentation
├── biome.json                 # Biome configuration
├── tsconfig.json              # TypeScript configuration
└── package.json               # Project manifest and scripts
```

## Key Dependencies

- `@opencode-ai/plugin` - OpenCode server and TUI plugin contracts
- `@opencode-ai/sdk` - OpenCode AI SDK
- `@opentui/core` / `@opentui/solid` - Optional TUI rendering stack
- `zod` - Runtime validation

## Development Workflow

1. Make code changes
2. Update docs when behavior, commands, configuration, workflows, or user-facing output changes
   - Check `README.md` plus relevant files in `docs/`
   - Keep examples, command snippets, and feature lists in sync with the code
   - If no doc update is needed, explicitly confirm that in your final summary
3. Run `bun run check:ci` to verify linting and formatting
4. Run `bun run typecheck` to verify types, and `bun run knip --max-issues=0` for the dead-code gate
5. Run `bun test` to verify tests pass
6. Commit changes. Eval outputs are ignored run artifacts; do not commit edits made by eval sessions.

## Test Safety

Do not start or exercise a real OpenCode process without explicit user
authorization. Use mock host tests, fixtures and static checks by default.

Use the shared helpers in `src/test-utils.ts` for temporary test fixtures.
New asynchronous tests use `withTmpDir(prefix, callback)` inside the test body.
The helper creates a unique lease under the checkout’s real `.tmp/` directory;
close resources and await fixture work inside the callback. Do not allocate
scratch directly or use the home directory, OS temp, or the working directory
as the scratch root. See [Test scratch directories](docs/test-scratch.md).

## Release Workflow

For plugin or Companion releases, follow `docs/release.md`. It documents the
required diff inspection, companion asset workflow, GitHub release creation,
tagging, verification, and npm publish order.

## Prompt Cache Safety

Provider prompt caches are exact byte-prefix matches over the rendered
request (tools → system → messages). Any byte that changes earlier in the
payload invalidates the cache for everything after it, so every request in
the session re-pays full input cost and latency. Past regressions in this
repo all came from hooks rewriting or repositioning earlier conversation
content.

Rules when touching anything that feeds the outgoing payload (hooks,
agent prompts, config constants):

- Inject content only through `src/hooks/cache-safe-injection.ts`:
  deterministic content via `appendTaggedSyntheticPart` (tail of an existing
  message), per-turn volatile content via `stripTaggedContent` +
  `appendTrailingVolatileMessage` (trailing message, end of payload).
- Never mutate or reorder earlier messages, and never let timestamps,
  randomness, or per-request IDs reach content before the payload tail.
- Keep system prompts and tool sets frozen for the lifetime of a session.

Enforcement (all run in `bun test` / CI):

- `src/hooks/cache-safety.property.test.ts` — prefix-stability and
  determinism properties over the real transform pipeline, with a drift
  guard pinned to the composition in `src/index.ts`. New transform steps
  must be added to `src/hooks/cache-safety-harness.test.ts`.
- `src/hooks/cache-payload.snapshot.test.ts` — golden snapshots of injected
  prompt surfaces; failing means the change busts caches once fleet-wide and
  must be updated deliberately via `bun test --update-snapshots`.
- `src/cache-safety-tripwire.test.ts` — bans volatile-input patterns in
  prompt-assembly directories outside a justified allowlist.
- `src/hooks/cache-monitor/` — runtime watchdog that logs a warning when a
  session that was hitting the provider cache reports zero cached tokens.

See `docs/cache-verification.md` for the full verification story.

## Pre-Push Code Review

Before pushing changes to the repository, when makes sense run a code review to catch issues like:
- Duplicate code
- Redundant function calls
- Race conditions
- Logic errors
- Cache safety: prompt-prefix rewrites, volatile content outside the
  trailing zone, or injections bypassing `src/hooks/cache-safe-injection.ts`

### Maintainer merge bar

When a review blocks a change, all five criteria must hold before merge:

- **Proof**: the diff reproduces the real failure end to end; a test of the
  new mechanism alone does not count, and docs claim only what the
  reproduction shows.
- **Reuse**: extend the existing proof, predicate, or env source; a weaker
  parallel fence, a literal agent-name check, or a duplicate endpoint blocks.
- **Reversible**: validate before destructive steps (stash, worktree move),
  restore on every path, and cover it with a regression test.
- **Bounded**: repeated events cannot rescan unbounded history without a
  negative-result gate.
- **No paper-over**: a timeout or retry that restores availability without
  the claimed guarantee still does not merge.

## Repository Map

A full codemap is available at `codemap.md` in the project root.

Before working on any task, read `codemap.md` to understand:
- Project architecture and entry points
- Directory responsibilities and design patterns
- Data flow and integration points between modules

For deep work on a specific folder, also read that folder's `codemap.md`.

## Debugging Issues

### OpenCode
Log files are written to:
macOS/Linux: ~/.local/share/opencode/log/
Windows: Press WIN+R and paste %USERPROFILE%\.local\share\opencode\log
Log files are named with timestamps (e.g., 2025-01-09T123456.log) and the most recent 10 log files are kept.
You can set the log level with the --log-level command-line option to get more detailed debug information. For example, opencode --log-level DEBUG.

### Plugin
~/.local/share/opencode/log/oh-my-opencode-slim.<timestamp>-<pid>.log
One file per process (the pid suffix disambiguates processes that start in the
same second); TUI client processes use the `tui-` prefix.

## Cloned Dependency Source

Look for read-only clones and their recorded revisions under
`.local/.slim/clonedeps/repos/` and `.local/.slim/clonedeps.json`. Their presence
and revision vary by checkout. Do not edit them or assume an installed SDK
proves which host source was inspected.

The runtime baseline is [OpenCode v2.6.0](https://github.com/anomalyco/opencode/tree/9399e28ed575268f8fedd04d790b7c32c0352b54).
Check `packages/core` and `packages/server` for runtime behavior, `packages/plugin`
for hooks, and `packages/sdk` / `packages/client` for contracts. See the
[port record](docs/my-v2-v3.0.11-port.md) for the tested SDK pins and limits.

## Agent Operating Context

### Issue tracker

Issues and PRs are tracked on GitHub (`alvinunreal/oh-my-opencode-slim`); external PRs are a triage surface. See `docs/agents/issue-tracker.md`.

### Triage labels

Canonical triage roles map to repo labels via `docs/agents/triage-labels.md`
(e.g. `ready-for-agent` → `good-to-code`; `needs-triage` = unlabeled). Install
the `triage` skill (command in `docs/maintainers.md`). Community preset
submissions use the `community-preset` label (see `docs/maintainers.md`).

### Domain docs

Single glossary at the root: `GLOSSARY.md`, plus `docs/adr/` and `codemap.md`. See `docs/agents/domain.md`.
