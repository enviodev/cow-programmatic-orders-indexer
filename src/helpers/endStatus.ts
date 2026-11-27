/**
 * How a deterministic generator (TWAP, StopLoss, CirclesBackingOrder) ended,
 * once none of its parts can trade any more.
 *
 * Upstream lets two pollers race: precompute marks it Completed when every
 * part is terminal, CancellationWatcher marks it Cancelled when singleOrders
 * reads false. Whichever runs first wins, so a TWAP removed halfway can show
 * Completed, and one removed after it finished can show Cancelled. Here the
 * answer depends only on chain state: removed before its last part expired
 * and not fully filled means Cancelled; anything else is Completed.
 */

import { authorisedAtEnd, hasRpc } from "../effects/rpc.js";
import { log } from "./logger.js";
import { twapPlan } from "./uidPrecompute.js";

export type EndStatus = "Completed" | "Cancelled";

export interface GeneratorEnd {
  /** Unix seconds the last planned part stops being valid. */
  endTs: number;
  fullyFilled: boolean;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = any;

/**
 * When a generator ends and whether it filled in full. TWAPs use their
 * schedule, since parts never placed leave no row; other types use their
 * part rows. Null when there is nothing to go on yet.
 */
export async function generatorEnd(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  context: any,
  generator: Row,
  parts?: Row[],
): Promise<GeneratorEnd | null> {
  const discrete: Row[] = parts ?? await context.DiscreteOrder.getWhere({
    conditionalOrderGenerator_id: { _eq: generator.id },
  });
  const candidates: Row[] = parts ? [] : await context.CandidateDiscreteOrder.getWhere({
    conditionalOrderGenerator_id: { _eq: generator.id },
  });
  const filled = discrete.filter((p) => p.status === "Fulfilled").length;
  const plan = await twapPlan(context, generator);
  if (plan) return { endTs: plan.endTs, fullyFilled: filled >= plan.parts };
  const rows = [...discrete, ...candidates];
  if (rows.length === 0) return null;
  return {
    endTs: Math.max(...rows.map((p) => Number(p.validTo))),
    fullyFilled: candidates.length === 0 && filled === discrete.length,
  };
}

/** How the generator ended, or null when the on-chain check failed. */
export async function checkEndStatus(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  context: any,
  generator: { id: string; owner: string; hash: string },
  { endTs, fullyFilled }: GeneratorEnd,
): Promise<EndStatus | null> {
  // Fully filled: nothing was cut short, whenever it was removed.
  if (fullyFilled) return "Completed";
  // No RPC on this chain: keep upstream's answer.
  if (!hasRpc(context.chain.id)) return "Completed";
  try {
    const authorised = await context.effect(authorisedAtEnd, {
      owner: generator.owner,
      hash: generator.hash,
      endTs,
    });
    return authorised ? "Completed" : "Cancelled";
  } catch (err) {
    if (!context.isPreload) {
      log("warn", "endStatus:check_failed", { generatorId: generator.id, err: String(err) });
    }
    return null;
  }
}

/** How the generator ended; Completed (upstream's answer) if the check failed. */
export async function endStatus(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  context: any,
  generator: { id: string; owner: string; hash: string },
  end: GeneratorEnd,
): Promise<EndStatus> {
  return (await checkEndStatus(context, generator, end)) ?? "Completed";
}
