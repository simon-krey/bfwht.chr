import assert from "node:assert/strict";
import test from "node:test";

import { finalTurnRate, selectFinalProviderTurn, turnRate } from "./turnRate.ts";

const output = (tokens) => ({ kind: "final-output", tokens });
const providerTime = (modelMs) => ({ kind: "provider-model-time", scope: "main-agent", modelMs });
const intervals = (spans, complete = true) => ({
  kind: "generation-intervals",
  scope: "main-agent",
  complete,
  spans,
});

function run(id, ordinal, status = "completed") {
  return { id, ordinal, status };
}

function attempt(id, runId, attemptOrdinal = 1, status = "completed") {
  return { id, runId, attemptOrdinal, status };
}

function providerTurn(input) {
  const {
    id,
    runAttemptId,
    ordinal = 1,
    status = "completed",
    usageStatus = "complete",
    startedAt = null,
    completedAt = null,
  } = input;
  const outputTokens = Object.hasOwn(input, "outputTokens") ? input.outputTokens : 120;
  return {
    id,
    runAttemptId,
    ordinal,
    status,
    startedAt,
    completedAt,
    turnTokenUsage:
      usageStatus === "unavailable"
        ? { usageScope: "main_agent", usageStatus, hasSubagents: false }
        : {
            usageScope: "main_agent",
            usageStatus,
            hasSubagents: false,
            ...(outputTokens === undefined ? {} : { outputTokens }),
          },
  };
}

test("uses only a finalized output count and a scoped model-time measurement", () => {
  assert.deepEqual(turnRate(output(120), providerTime(2000)), {
    status: "measured",
    tokens: 120,
    modelMs: 2000,
    tokensPerSecond: 60,
    basis: "provider-model-time",
  });
  assert.deepEqual(turnRate(output(0), providerTime(2000)), {
    status: "measured",
    tokens: 0,
    modelMs: 2000,
    tokensPerSecond: 0,
    basis: "provider-model-time",
  });
});

test("a completed turn with zero output and positive model time is 0 TPS", () => {
  assert.deepEqual(
    finalTurnRate({
      runs: [run("run-1", 1)],
      attempts: [attempt("attempt-1", "run-1")],
      providerTurns: [providerTurn({ id: "turn-1", runAttemptId: "attempt-1", outputTokens: 0 })],
      timing: providerTime(2000),
    }),
    {
      status: "measured",
      tokens: 0,
      modelMs: 2000,
      tokensPerSecond: 0,
      basis: "provider-model-time",
    },
  );
});

test("excludes tool wait and counts overlapping generation spans once", () => {
  // 0.75s + 0.25s before a 24s tool wait, then a 1s reply: 2s of generation.
  assert.deepEqual(
    turnRate(
      output(120),
      intervals([
        [25_000, 26_000],
        [0, 750],
        [500, 1000],
      ]),
    ),
    {
      status: "measured",
      tokens: 120,
      modelMs: 2000,
      tokensPerSecond: 60,
      basis: "generation-intervals",
    },
  );
});

test("does not derive timing from wall-clock turn bounds or first/last token fields", () => {
  const final = finalTurnRate({
    runs: [run("run-1", 1)],
    attempts: [attempt("attempt-1", "run-1")],
    providerTurns: [
      providerTurn({
        id: "turn-1",
        runAttemptId: "attempt-1",
        startedAt: "2026-12-12T10:00:00.000Z",
        completedAt: "2026-12-12T10:00:30.000Z",
      }),
    ],
  });
  assert.deepEqual(final, { status: "unavailable", reason: "no-timing" });
});

test("rejects missing, cumulative, fractional or negative counters", () => {
  assert.deepEqual(turnRate(null, providerTime(2000)), {
    status: "unavailable",
    reason: "missing-output-count",
  });
  assert.deepEqual(turnRate({ kind: "cumulative", tokens: 120 }, providerTime(2000)), {
    status: "unavailable",
    reason: "missing-output-count",
  });
  assert.deepEqual(turnRate(output(1.5), providerTime(2000)), {
    status: "unavailable",
    reason: "missing-output-count",
  });
  assert.deepEqual(turnRate(output(-1), providerTime(2000)), {
    status: "unavailable",
    reason: "missing-output-count",
  });
});

test("rejects absent, incomplete or contradictory timing", () => {
  assert.deepEqual(turnRate(output(120), null), {
    status: "unavailable",
    reason: "no-timing",
  });
  assert.deepEqual(turnRate(output(120), providerTime(0)), {
    status: "unavailable",
    reason: "invalid-timing",
  });
  assert.deepEqual(turnRate(output(120), providerTime(-1)), {
    status: "unavailable",
    reason: "invalid-timing",
  });
  assert.deepEqual(turnRate(output(120), providerTime(Number.NaN)), {
    status: "unavailable",
    reason: "invalid-timing",
  });
  assert.deepEqual(turnRate(output(120), intervals([[0, 1000]], false)), {
    status: "unavailable",
    reason: "incomplete-timing",
  });
  assert.deepEqual(turnRate(output(120), intervals([[1000, 0]])), {
    status: "unavailable",
    reason: "invalid-timing",
  });
  assert.deepEqual(
    turnRate(
      output(120),
      intervals([
        [0, 1000],
        [500, 500],
      ]),
    ),
    {
      status: "unavailable",
      reason: "invalid-timing",
    },
  );
  assert.deepEqual(turnRate(output(120), intervals([])), {
    status: "unavailable",
    reason: "invalid-timing",
  });
  assert.deepEqual(turnRate(output(120), { ...providerTime(2000), scope: "all-agents" }), {
    status: "unavailable",
    reason: "invalid-timing",
  });
  assert.deepEqual(turnRate(output(120), { kind: "unknown", scope: "main-agent" }), {
    status: "unavailable",
    reason: "invalid-timing",
  });
});

test("selects the newest attempt and provider turn of the requested run", () => {
  const input = {
    runs: [run("run-1", 1), run("run-2", 2)],
    attempts: [
      attempt("attempt-1", "run-1", 1),
      attempt("attempt-2", "run-2", 1),
      attempt("attempt-3", "run-2", 2),
    ],
    providerTurns: [
      providerTurn({ id: "turn-1", runAttemptId: "attempt-1", ordinal: 1, outputTokens: 120 }),
      providerTurn({ id: "turn-2", runAttemptId: "attempt-2", ordinal: 1, outputTokens: 50 }),
      providerTurn({ id: "turn-3", runAttemptId: "attempt-3", ordinal: 1, outputTokens: 80 }),
    ],
  };

  assert.deepEqual(selectFinalProviderTurn({ ...input, runId: "run-2" })?.turn.id, "turn-3");
  assert.deepEqual(selectFinalProviderTurn({ ...input, runId: "run-1" })?.turn.id, "turn-1");
  assert.deepEqual(selectFinalProviderTurn(input)?.run.id, "run-2");

  assert.deepEqual(finalTurnRate({ ...input, runId: "run-1", timing: providerTime(2000) }), {
    status: "measured",
    tokens: 120,
    modelMs: 2000,
    tokensPerSecond: 60,
    basis: "provider-model-time",
  });
  assert.deepEqual(finalTurnRate({ ...input, runId: "run-2", timing: providerTime(2000) }), {
    status: "measured",
    tokens: 80,
    modelMs: 2000,
    tokensPerSecond: 40,
    basis: "provider-model-time",
  });
});

test("a newer running run is not a finalized turn", () => {
  const input = {
    runs: [run("run-1", 1), run("run-2", 2), run("run-3", 3, "running")],
    attempts: [
      attempt("attempt-1", "run-1", 1),
      attempt("attempt-2", "run-2", 1),
      attempt("attempt-3", "run-3", 1, "running"),
    ],
    providerTurns: [
      providerTurn({ id: "turn-1", runAttemptId: "attempt-1" }),
      providerTurn({ id: "turn-2", runAttemptId: "attempt-2" }),
      providerTurn({ id: "turn-3", runAttemptId: "attempt-3", status: "running" }),
    ],
  };

  assert.deepEqual(finalTurnRate({ ...input, timing: providerTime(2000) }), {
    status: "unavailable",
    reason: "turn-not-completed",
  });
  assert.equal(
    finalTurnRate({ ...input, runId: "run-2", timing: providerTime(2000) }).status,
    "measured",
  );
});

test("partial usage, failed turns and missing rows are unavailable", () => {
  const base = {
    runs: [run("run-1", 1)],
    attempts: [attempt("attempt-1", "run-1")],
  };

  assert.deepEqual(
    finalTurnRate({
      ...base,
      providerTurns: [
        providerTurn({ id: "turn-1", runAttemptId: "attempt-1", usageStatus: "partial" }),
      ],
      timing: providerTime(2000),
    }),
    { status: "unavailable", reason: "usage-incomplete" },
  );
  assert.deepEqual(
    finalTurnRate({
      ...base,
      providerTurns: [
        providerTurn({ id: "turn-1", runAttemptId: "attempt-1", usageStatus: "unavailable" }),
      ],
      timing: providerTime(2000),
    }),
    { status: "unavailable", reason: "usage-incomplete" },
  );
  assert.deepEqual(
    finalTurnRate({
      ...base,
      providerTurns: [providerTurn({ id: "turn-1", runAttemptId: "attempt-1", status: "failed" })],
      timing: providerTime(2000),
    }),
    { status: "unavailable", reason: "turn-not-completed" },
  );
  assert.deepEqual(
    finalTurnRate({
      runs: [run("run-1", 1, "interrupted")],
      attempts: [attempt("attempt-1", "run-1")],
      providerTurns: [providerTurn({ id: "turn-1", runAttemptId: "attempt-1" })],
      timing: providerTime(2000),
    }),
    { status: "unavailable", reason: "turn-not-completed" },
  );
  assert.deepEqual(
    finalTurnRate({
      ...base,
      providerTurns: [
        providerTurn({ id: "turn-1", runAttemptId: "attempt-1", outputTokens: undefined }),
      ],
      timing: providerTime(2000),
    }),
    { status: "unavailable", reason: "missing-output-count" },
  );
  assert.deepEqual(
    finalTurnRate({ runs: [], attempts: [], providerTurns: [], timing: providerTime(2000) }),
    { status: "unavailable", reason: "no-final-turn" },
  );
  assert.deepEqual(finalTurnRate({ runs: [run("run-1", 1)], attempts: [], providerTurns: [] }), {
    status: "unavailable",
    reason: "no-final-turn",
  });
  assert.deepEqual(
    finalTurnRate({
      runs: [run("run-1", 1)],
      attempts: [attempt("attempt-1", "run-1")],
      providerTurns: [],
    }),
    { status: "unavailable", reason: "no-final-turn" },
  );
});
