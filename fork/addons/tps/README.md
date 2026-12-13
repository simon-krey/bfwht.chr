# M2 honest turn TPS

`turnRate.ts` is the pure selector; `TurnRate.tsx` renders it in a completed turn fold. The display is `— TPS` with a tooltip until the pinned provider data can prove main-agent model generation time. No estimate is made from wall-clock time, queue time, tool wait or first/last token timestamps.

## What the pin actually provides

- `packages/contracts/src/providerRuntime.ts:57` defines `TurnTokenUsage`'s common fields and `:72` its union; they carry counters only. It has no duration field.
- `apps/server/src/provider/ClaudeTurnTokenUsage.ts:150` normalizes Claude's final result usage. `apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts:11429` passes only that result's `usage`; the SDK's `duration_ms`, `duration_api_ms` and `ttft_ms` are discarded. `duration_api_ms` is API time, not proven active generation time, and can cover calls beyond the main-agent output count, so it is not a valid denominator here.
- `apps/server/src/provider/CodexTurnTokenUsage.ts:137` completes Codex's turn counters. The pinned Codex `turn/completed` payload's `durationMs` is documented as the duration between turn start and completion (`packages/effect-codex-app-server/src/_generated/schema.gen.ts:43658`), which includes tool wait and is wall-clock, not model time.
- `packages/contracts/src/orchestrationV2.ts:1462` defines a provider turn and `:1479` its `startedAt`/`completedAt`. Those are turn bounds, not active model generation.
- The other pinned adapters (ACP, OpenCode, Muse, Cursor, Pi) also normalize counters only; their item durations describe tools or subagent steps, not the final turn's main-agent generation.
- `packages/shared/src/usageMerge.ts` is untouched.

Generation spans are not persisted either: streamed text block starts are timestamped inside the Claude adapter, but there is no paired token delta per block and no normalized start/end pair for the final turn. Using them would require summing unrelated counters.

## Typed future measurements

`turnRate(count, timing)` accepts only:

- `{ kind: "provider-model-time", scope: "main-agent", modelMs }` — provider-reported generation time for the same main-agent output count.
- `{ kind: "generation-intervals", scope: "main-agent", complete, spans }` — every start paired with its end on one monotonic clock. Overlap counts once and gaps contribute no time.

Anything else is `unavailable`: missing/incomplete/partial usage, a non-final or unfinished turn, a missing count, a missing timing, an incomplete span set or a contradictory duration. Zero output with positive duration is `0` TPS. Reasoning tokens are not added to an output count that already includes them.

`finalTurnRate` selects the newest attempt's newest provider turn for the requested run. The UI mounts per turn fold, so a Codex goal with several native turns uses the last one.

## Mount

The registry copies `turnRate.ts` and `TurnRate.tsx` under `apps/web/src/components/bfwhtTps/` and adds two marked one-line hooks to `MessagesTimeline.tsx`:

1. import `TurnRate`;
2. render it inside `TurnFoldTimelineRow`, using the row's `runId` and the timeline context's `threadRef`.

The component reads the quiet thread projection and never the fold's elapsed time. The display is client-only and does not change the wire contract. A numeric measurement is unavailable until a provider supplies a scoped measurement.

Run the selector tests with `node --test fork/addons/tps/turnRate.test.mjs` (Node 26, which strips TypeScript types by default). The tests cover 120 output tokens / 2 s model time = 60 TPS, a 24 s tool gap that changes nothing, overlapping spans, zero output, absent timing with wall-clock bounds present, partial usage, and contradictory timing.
