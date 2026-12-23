# Mutation testing

The foreground fallback mutation gate checks whether tests detect changes to
retry deduplication. It uses [Stryker](https://stryker-mutator.io/).

## Toolchain

- `tools/mutation/` pins the toolchain beside the runner:
  `@stryker-mutator/core` 10.2.0,
  [`@hughescr/stryker-bun-runner`](https://github.com/hughescr/stryker-bun-runner) 1.9.0,
  and `typescript` 7.1. The runner installs from its own lockfile.
  `coverageAnalysis: 'perTest'` attributes each mutant to the tests that reach it.
- Stryker 10.2 reads `tsconfig.json` with `jsonc-parser`. It no longer needs
  the removed TypeScript compiler API to rewrite sandbox paths.
- Use a private temporary directory with trusted ancestors. The runner
  rejects unsafe group-writable paths before testing any mutants.
- Use Bun 1.5.0 or newer locally and Node 22 or newer. The mutation and
  regular test jobs both use the Bun version pinned in `package.json`.
- `bunfig.toml` `[test].preload` lists the literal
  `./node_modules/@opentui/solid/scripts/preload.js` path because the bun
  test runner's bunfig sanitizer resolves every preload entry against the
  project root, turning the `@opentui/solid/preload` export into a
  nonexistent path inside the Stryker sandbox. Keep it literal; it is the
  same file the export's `bun` condition loads today.

## Run a sweep

```sh
bun run mutation
```

CI runs the same sweep via `bun run mutation:foreground-fallback`. It targets
`dedup.ts` and requires mutants in that file. The score must reach 80%.

The JSON report lands at `reports/mutation/mutation.json` (`reports/` is
gitignored). Keep sweep output out of commits.

## Reading results

| Status | Meaning |
|---|---|
| `Killed` | A test failed under the mutant. `testFiles` maps `killedBy` ids to test names. |
| `Survived` | Every covering test passed: no test discriminates this mutation. |
| `NoCoverage` | No test reached the mutated code. This is a coverage gap, not a kill — never report it as survived. |
| `Timeout` | The mutant made a covering test hang; counts as detected, but name it. |

Tests that pin a mutant carry a `contract:` title prefix, so
`bun test -t contract` selects the mutation-pin subset.

## Evidence bar for a mutation-cleanup PR

1. Green baseline: the target test file passes and
   `bun tools/mutation/node_modules/@stryker-mutator/core/bin/stryker.js run
   --dryRunOnly` succeeds before any change. Never `bunx stryker`: the bare
   `stryker` package is an unrelated, dead v0 project.
2. At least one known mutant killed, attributed to named tests via the
   `killedBy` ids.
3. Uncovered mutants reported as `NoCoverage`, never folded into `Survived`.
4. Repeatability: two baseline sweeps produce identical per-mutant statuses
   for the same stable identity (include the mutant's full start-end range;
   several mutants can share a start position).

Report transitions as per-mutant kill lists (line, operator, replacement, and
the assertion that kills it), not only totals. Expected survivors get an
equivalence claim with a call-site proof; a Stryker status alone is not a
disposition.

## Survivor ledger: foreground-fallback (#1850)

Outcomes for the retained target:

| File:range | Mutant | Outcome | Killed by / proof |
| --- | --- | --- | --- |
| `dedup.ts:2:7-2:32` | `typeof value === 'number'` → `true` | Equivalent (not killed) | Under the mutant the branch has the same result for every input: `Number.isInteger` already rejects every non-number, so the disjunct can never decide it. The guard is still not deletable — `value` is `unknown` and it narrows the type — which is why no test can observe the difference. |
| `dedup.ts:5:7-5:32` | string-type guard → `true` | Killed | `contract: non-string values that stringify to a status are rejected` (`index.property.test.ts`). |

Ranges are sweep-time snapshots. The mutation gate's target check verifies
every row against that run's report.
