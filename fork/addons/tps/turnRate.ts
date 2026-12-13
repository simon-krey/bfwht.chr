import type {
  OrchestrationV2ProviderTurn,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
  RunId,
} from "@t3tools/contracts";

export type TurnRateBasis = "provider-model-time" | "generation-intervals";

/** Both measurements must describe the same main-agent counter as the turn. */
export type ModelTimingScope = "main-agent";

export type ProviderModelTime = {
  readonly kind: "provider-model-time";
  readonly scope: ModelTimingScope;
  /** Provider-reported milliseconds spent generating this turn's model output. */
  readonly modelMs: number;
};

export type GenerationIntervals = {
  readonly kind: "generation-intervals";
  readonly scope: ModelTimingScope;
  /** True only when every generation start has its matching end. */
  readonly complete: boolean;
  /** Half-open [startMs, endMs] spans on one monotonic clock. */
  readonly spans: ReadonlyArray<readonly [startMs: number, endMs: number]>;
};

export type ModelTiming = ProviderModelTime | GenerationIntervals;

export type FinalOutputCount = {
  readonly kind: "final-output";
  readonly tokens: number;
};

export type TurnRateUnavailableReason =
  | "no-final-turn"
  | "turn-not-completed"
  | "usage-incomplete"
  | "missing-output-count"
  | "no-timing"
  | "incomplete-timing"
  | "invalid-timing";

export type TurnRateResult =
  | {
      readonly status: "measured";
      readonly tokens: number;
      readonly modelMs: number;
      readonly tokensPerSecond: number;
      readonly basis: TurnRateBasis;
    }
  | {
      readonly status: "unavailable";
      readonly reason: TurnRateUnavailableReason;
    };

type RunSummary = Pick<OrchestrationV2Run, "id" | "ordinal" | "status">;
type AttemptSummary = Pick<OrchestrationV2RunAttempt, "id" | "runId" | "attemptOrdinal" | "status">;
type ProviderTurnSummary = Pick<
  OrchestrationV2ProviderTurn,
  "id" | "runAttemptId" | "ordinal" | "status" | "turnTokenUsage"
>;

export interface FinalTurnRateInput {
  readonly runs: ReadonlyArray<RunSummary>;
  readonly attempts: ReadonlyArray<AttemptSummary>;
  readonly providerTurns: ReadonlyArray<ProviderTurnSummary>;
  /** Select one turn fold's run. Omit to read the newest run in the projection. */
  readonly runId?: RunId | null;
  /**
   * Optional future measurement for this exact final turn. Pinned normalized
   * turns carry none, so omitting it produces `no-timing`, never an estimate.
   */
  readonly timing?: ModelTiming | null;
}

export interface FinalProviderTurn {
  readonly run: RunSummary;
  readonly attempt: AttemptSummary;
  readonly turn: ProviderTurnSummary;
}

function unavailable(reason: TurnRateUnavailableReason): TurnRateResult {
  return { status: "unavailable", reason };
}

function latestBy<T>(items: ReadonlyArray<T>, key: (item: T) => number): T | null {
  let latest: T | null = null;
  for (const item of items) {
    if (latest === null || key(item) > key(latest)) latest = item;
  }
  return latest;
}

/**
 * The final provider turn of a run is the newest attempt's newest provider turn.
 * Codex goals can span several native turns in one attempt; Claude steers create
 * another attempt. Both are represented by their ordinals.
 */
export function selectFinalProviderTurn(
  input: Pick<FinalTurnRateInput, "runs" | "attempts" | "providerTurns" | "runId">,
): FinalProviderTurn | null {
  const run =
    input.runId == null
      ? latestBy(input.runs, (candidate) => candidate.ordinal)
      : (input.runs.find((candidate) => candidate.id === input.runId) ?? null);
  if (run === null) return null;

  const attempt = latestBy(
    input.attempts.filter((candidate) => candidate.runId === run.id),
    (candidate) => candidate.attemptOrdinal,
  );
  if (attempt === null) return null;

  const turn = latestBy(
    input.providerTurns.filter((candidate) => candidate.runAttemptId === attempt.id),
    (candidate) => candidate.ordinal,
  );
  return turn === null ? null : { run, attempt, turn };
}

/**
 * Merge half-open generation spans. Overlap counts once; a gap between spans,
 * such as a tool call, contributes no model time. An invalid span makes the
 * whole measurement unknown rather than dropping the bad part.
 */
function unionDuration(
  spans: ReadonlyArray<readonly [startMs: number, endMs: number]>,
): number | null {
  if (!Array.isArray(spans)) return null;
  for (const span of spans) {
    if (!Array.isArray(span) || span.length !== 2) return null;
    const [start, end] = span;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) {
      return null;
    }
  }

  const sorted = [...spans].sort(([left], [right]) => left - right);
  let endOfCoverage = 0;
  let total = 0;
  for (const [start, end] of sorted) {
    total += Math.max(0, end - Math.max(start, endOfCoverage));
    endOfCoverage = Math.max(end, endOfCoverage);
  }
  return total;
}

function measured(tokens: number, modelMs: number, basis: TurnRateBasis): TurnRateResult {
  const tokensPerSecond = tokens / (modelMs / 1000);
  return Number.isFinite(tokensPerSecond)
    ? { status: "measured", tokens, modelMs, tokensPerSecond, basis }
    : unavailable("invalid-timing");
}

/**
 * Pure TPS selector. It accepts only a finalized output count and an explicitly
 * scoped model timing measurement. Everything else is `unavailable`; in
 * particular, a missing timing is not replaced by a turn's wall-clock bounds.
 */
export function turnRate(
  count: FinalOutputCount | null | undefined,
  timing: ModelTiming | null | undefined,
): TurnRateResult {
  if (
    count?.kind !== "final-output" ||
    typeof count.tokens !== "number" ||
    !Number.isSafeInteger(count.tokens) ||
    count.tokens < 0
  ) {
    return unavailable("missing-output-count");
  }
  if (timing == null) return unavailable("no-timing");
  if (timing.scope !== "main-agent") return unavailable("invalid-timing");

  if (timing.kind === "generation-intervals") {
    if (!timing.complete) return unavailable("incomplete-timing");
    const modelMs = unionDuration(timing.spans);
    return modelMs === null || modelMs <= 0
      ? unavailable("invalid-timing")
      : measured(count.tokens, modelMs, "generation-intervals");
  }
  if (timing.kind === "provider-model-time") {
    return !Number.isFinite(timing.modelMs) || timing.modelMs <= 0
      ? unavailable("invalid-timing")
      : measured(count.tokens, timing.modelMs, "provider-model-time");
  }
  return unavailable("invalid-timing");
}

/**
 * Read the final turn of one run and apply the pure selector. The pinned
 * normalized turn has no timing field, so callers pass `timing` only when a
 * provider stream can prove main-agent model time.
 */
export function finalTurnRate(input: FinalTurnRateInput): TurnRateResult {
  const final = selectFinalProviderTurn(input);
  if (final === null) return unavailable("no-final-turn");
  if (final.run.status !== "completed" || final.turn.status !== "completed") {
    return unavailable("turn-not-completed");
  }

  const usage = final.turn.turnTokenUsage;
  if (usage?.usageStatus !== "complete") return unavailable("usage-incomplete");

  const tokens = usage.outputTokens;
  if (typeof tokens !== "number" || !Number.isSafeInteger(tokens) || tokens < 0) {
    return unavailable("missing-output-count");
  }
  return turnRate({ kind: "final-output", tokens }, input.timing ?? null);
}
