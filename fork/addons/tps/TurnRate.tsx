import type { RunId, ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";

import { useFormattingLocale } from "../../i18n/I18nProvider";
import { useQuietThreadProjection } from "../../state/entities";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { finalTurnRate, type ModelTiming } from "./turnRate";

function formatNumber(value: number, locale: string | undefined): string {
  return new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(value);
}

/**
 * The final provider turn's TPS in a completed turn fold. Pinned normalized
 * turns carry no model timing, so this shows `— TPS` with the reason until a
 * provider stream supplies a main-agent measurement. It never falls back to the
 * fold's wall-clock duration.
 */
export function TurnRate({
  threadRef,
  runId,
  timing = null,
}: {
  readonly threadRef: ScopedThreadRef | null;
  readonly runId: RunId;
  /** Optional future measurement for this exact final turn. */
  readonly timing?: ModelTiming | null;
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const environmentThread = useQuietThreadProjection(threadRef);
  if (threadRef === null || environmentThread === null) return null;

  const result = finalTurnRate({
    runs: environmentThread.projection.runs,
    attempts: environmentThread.projection.attempts,
    providerTurns: environmentThread.projection.providerTurns,
    runId,
    timing,
  });

  if (result.status === "measured") {
    const tps = formatNumber(result.tokensPerSecond, locale);
    const seconds = formatNumber(result.modelMs / 1000, locale);
    const tokens = result.tokens.toLocaleString(locale);
    const basis =
      result.basis === "provider-model-time"
        ? gt`Provider-reported model time.`
        : gt`Sum of paired generation intervals.`;
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <span
              className="ms-1 cursor-default tabular-nums text-muted-foreground"
              aria-label={gt`${{ tps }} tokens per second`}
            />
          }
        >
          {gt`${{ tps }} TPS`}
        </TooltipTrigger>
        <TooltipPopup side="top">
          <div className="flex flex-col gap-0.5">
            <span className="text-foreground">{gt`${{ tps }} tokens per second`}</span>
            <span className="text-muted-foreground">
              {gt`${{ tokens }} output tokens / ${{ seconds }} s model time`}
            </span>
            <span className="text-muted-foreground">{basis}</span>
            <span className="text-muted-foreground">
              {gt`Tool wait, queue and prompt time are excluded.`}
            </span>
          </div>
        </TooltipPopup>
      </Tooltip>
    );
  }

  const reason = (() => {
    switch (result.reason) {
      case "no-final-turn":
        return gt`No finalized provider turn is available.`;
      case "turn-not-completed":
        return gt`This turn has not completed.`;
      case "usage-incomplete":
        return gt`The provider did not report a complete output-token count.`;
      case "missing-output-count":
        return gt`The provider did not report an output-token count.`;
      case "no-timing":
        return gt`No reliable model generation time was reported.`;
      case "incomplete-timing":
        return gt`The provider's generation timing is incomplete.`;
      case "invalid-timing":
        return gt`The provider's generation timing is contradictory.`;
    }
  })();

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            className="ms-1 cursor-default tabular-nums text-muted-foreground"
            aria-label={gt`TPS unavailable`}
          />
        }
      >
        {String.fromCodePoint(0x2014)} {gt`TPS`}
      </TooltipTrigger>
      <TooltipPopup side="top">
        <div className="flex flex-col gap-0.5">
          <span className="text-foreground">{gt`TPS unavailable`}</span>
          <span className="text-muted-foreground">{reason}</span>
          <span className="text-muted-foreground">
            {gt`Wall-clock turn time, tool wait and first/last token timestamps are not used.`}
          </span>
        </div>
      </TooltipPopup>
    </Tooltip>
  );
}
