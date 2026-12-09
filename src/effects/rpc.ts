/**
 * On-chain RPC effects. All external RPC goes through the Effect API so envio
 * can dedupe (preload), cache, and rate-limit calls.
 *
 * Requires ENVIO_RPC_URL_<chainId> env vars (HyperSync covers event indexing;
 * these are for view calls / receipts only).
 */

import { createEffect, S } from "envio";
import { createPublicClient, defineChain, http, keccak256, toBytes, type Chain, type Hex, type PublicClient } from "viem";
import {
  arbitrum, avalanche, base, bsc, gnosis, ink, linea, mainnet, polygon, sepolia,
} from "viem/chains";
import {
  AAVE_V3_ADAPTER_FACTORY_ADDRESSES,
  COMPOSABLE_COW_ADDRESS_BY_CHAIN_ID,
  GPV2_SETTLEMENT_DEPLOYMENTS,
} from "../data.js";
import {
  BLOCK_HANDLER_RPC_TIMEOUT_MS,
  SETTLEMENT_INNER_RPC_TIMEOUT_MS,
} from "../constants.js";
import { withTimeout, TimeoutError } from "../helpers/withTimeout.js";
import { log } from "../helpers/logger.js";
import { GET_TRADEABLE_ORDER_WITH_ERRORS_ABI, parsePollError, type PollResult } from "../helpers/pollResultErrors.js";
import { AaveV3AdapterHelperAbi } from "../abis/AaveV3AdapterHelperAbi.js";
import { CirclesBackingOrderAbi } from "../abis/CirclesBackingOrderAbi.js";
import {
  decodeTradeData,
  decodeValidToFromOrderUid,
  detectFlashLoanOrderType,
} from "../decoders/flash-loan-order.js";
import { hypersyncBlockLogs, hypersyncBlockTimestamp, hypersyncHeight } from "../helpers/hypersync.js";

// ─── Per-chain viem clients (lazy-initialized) ─────────────────────────────

// Plasma has no viem export at our pinned version — minimal definition; the
// canonical CREATE2 multicall3 deployment exists there like everywhere else.
const plasma = defineChain({
  id: 9745,
  name: "Plasma",
  nativeCurrency: { name: "XPL", symbol: "XPL", decimals: 18 },
  rpcUrls: { default: { http: ["https://rpc.plasma.to"] } },
  contracts: { multicall3: { address: "0xcA11bde05977b3631167028862bE2a173976CA11" } },
});

// Robinhood Chain (Arbitrum Orbit) — viem only exports it from 2.55.0.
// multicall3 verified on-chain at the canonical address (2026-12-09).
const robinhood = defineChain({
  id: 4663,
  name: "Robinhood Chain",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [] } },
  contracts: { multicall3: { address: "0xcA11bde05977b3631167028862bE2a173976CA11" } },
});

const CHAINS: Record<number, Chain> = {
  1: mainnet,
  56: bsc,
  100: gnosis,
  137: polygon,
  4663: robinhood,
  8453: base,
  9745: plasma,
  42161: arbitrum,
  43114: avalanche,
  57073: ink,
  59144: linea,
  11155111: sepolia,
};

const clients = new Map<number, PublicClient>();

/** True when ENVIO_RPC_URL_<chainId> is configured, i.e. RPC-backed effects can run. */
export function hasRpc(chainId: number): boolean {
  return !!process.env[`ENVIO_RPC_URL_${chainId}`];
}

function getClient(chainId: number): PublicClient | null {
  let client = clients.get(chainId);
  if (!client) {
    const rpcUrl = process.env[`ENVIO_RPC_URL_${chainId}`];
    if (!rpcUrl) return null; // No RPC configured — skip gracefully
    const chain = CHAINS[chainId];
    if (!chain) return null;
    client = createPublicClient({
      chain,
      // Merge concurrent JSON-RPC calls into single HTTP requests — cuts
      // round-trips for every effect sharing this client.
      transport: http(rpcUrl, { batch: { batchSize: 20, wait: 16 } }),
    });
    clients.set(chainId, client);
  }
  return client;
}

// ─── Batch Order Active Check (multicall) ───────────────────────────────────
// Calls ComposableCoW.singleOrders(owner, hash) for a batch of generators.
// Used by CancellationWatcher: `false` means the owner called remove().

const SINGLE_ORDERS_ABI = [
  {
    inputs: [
      { name: "", type: "address" },
      { name: "", type: "bytes32" },
    ],
    name: "singleOrders",
    outputs: [{ name: "", type: "bool" }],
    stateMutability: "view",
    type: "function",
  },
] as const;

export const checkOrdersActive = createEffect(
  {
    name: "checkOrdersActive",
    input: S.schema({
      // JSON-serialized array of { owner, hash } objects
      ordersJson: S.string,
    }),
    output: S.string, // JSON-serialized results
    cache: false, // On-chain state changes between blocks
    rateLimit: { calls: 2, per: "second" as const },
  },
  async ({ input, context }): Promise<string> => {
    const chainId = context.chain.id;
    const client = getClient(chainId);
    if (!client) return "[]"; // No RPC configured for this chain
    const composableCowAddress = COMPOSABLE_COW_ADDRESS_BY_CHAIN_ID[chainId];
    if (!composableCowAddress) return "[]";
    const orders = JSON.parse(input.ordersJson) as Array<{
      owner: string;
      hash: string;
    }>;

    if (orders.length === 0) return "[]";

    let results;
    try {
      results = await withTimeout(
        client.multicall({
          contracts: orders.map((order) => ({
            address: composableCowAddress,
            abi: SINGLE_ORDERS_ABI,
            functionName: "singleOrders" as const,
            args: [order.owner as `0x${string}`, order.hash as `0x${string}`],
          })),
        }),
        BLOCK_HANDLER_RPC_TIMEOUT_MS,
        "checkOrdersActive:multicall",
      );
    } catch (err) {
      if (err instanceof TimeoutError) {
        log("warn", "checkOrdersActive:multicall_timeout", { due: orders.length });
        return "[]";
      }
      throw err;
    }

    const output = orders.map((order, i) => {
      const result = results[i];
      return {
        hash: order.hash,
        owner: order.owner,
        active:
          result !== undefined &&
          result.status === "success" &&
          result.result === true,
        error: result?.status === "failure" ? String(result.error) : undefined,
      };
    });

    return JSON.stringify(output);
  },
);

// ─── Authorised at end (archive singleOrders) ───────────────────────────────
// Decides how a deterministic generator ended: was it still authorised in
// ComposableCoW when its last part expired? Removed before then means the
// owner cancelled it; removed after means it ran its course and the removal
// was cleanup. Upstream decides by which of two pollers sees it first, which
// labels some cancelled TWAPs Completed (and the reverse on a fresh sync).
//
// Cost: one latest read; only a removed order needs the archive read at its
// end block, found from HyperSync headers. The answer is final, so it is
// cached. Failures throw (not cached, not memoized).

/** Last block whose timestamp is <= ts. Interpolation search on HyperSync
 *  headers, falling back to bisection when a guess doesn't halve the range. */
async function blockAtOrBefore(chainId: number, ts: number, head: number, headTs: number): Promise<number> {
  const tsOf = async (n: number): Promise<number> => {
    const t = await hypersyncBlockTimestamp(chainId, n);
    if (t == null) throw new Error(`blockAtOrBefore: no header for block ${n} on chain ${chainId}`);
    return t;
  };
  if (ts >= headTs) return head;
  let lo = 0;
  let loTs = await tsOf(0);
  if (ts < loTs) throw new Error(`blockAtOrBefore: ${ts} predates chain ${chainId}`);
  let hi = head;
  let hiTs = headTs; // invariant: loTs <= ts < hiTs
  let bisect = false;
  for (let i = 0; i < 64 && hi - lo > 1; i++) {
    const width = hi - lo;
    let mid = bisect || hiTs === loTs
      ? lo + Math.floor(width / 2)
      : lo + Math.floor(((ts - loTs) * width) / (hiTs - loTs));
    mid = Math.min(hi - 1, Math.max(lo + 1, mid));
    const midTs = await tsOf(mid);
    if (midTs <= ts) { lo = mid; loTs = midTs; } else { hi = mid; hiTs = midTs; }
    bisect = hi - lo > width / 2;
  }
  return lo;
}

/** Was (owner, hash) authorised in ComposableCoW at the last block at or
 *  before endTs? Throws when it can't tell. */
export async function wasAuthorisedAt(chainId: number, owner: string, hash: string, endTs: number): Promise<boolean> {
  const client = getClient(chainId);
  if (!client) throw new Error(`authorisedAtEnd: no RPC client for chain ${chainId}`);
  const address = COMPOSABLE_COW_ADDRESS_BY_CHAIN_ID[chainId];
  if (!address) throw new Error(`authorisedAtEnd: no ComposableCoW on chain ${chainId}`);
  const read = (blockNumber?: bigint) =>
    withTimeout(
      client.readContract({
        address,
        abi: SINGLE_ORDERS_ABI,
        functionName: "singleOrders",
        args: [owner as Hex, hash as Hex],
        ...(blockNumber === undefined ? {} : { blockNumber }),
      }),
      BLOCK_HANDLER_RPC_TIMEOUT_MS,
      "authorisedAtEnd:singleOrders",
    );

  // remove() cannot be undone short of re-creating the same order, so
  // authorised now means authorised at the end.
  if (await read()) return true;

  // HyperSync's height can name a block whose header isn't served yet.
  const head = (await hypersyncHeight(chainId)) - 1;
  const headTs = await hypersyncBlockTimestamp(chainId, head);
  if (headTs == null) throw new Error(`authorisedAtEnd: no header for head ${head}`);
  // Not ended yet and already removed: cancelled.
  if (endTs >= headTs) return false;

  const endBlock = await blockAtOrBefore(chainId, endTs, head, headTs);
  return await read(BigInt(endBlock));
}

export const authorisedAtEnd = createEffect(
  {
    name: "authorisedAtEnd",
    input: S.schema({
      owner: S.string,
      hash: S.string,
      // Unix seconds the order's last part stops being valid.
      endTs: S.number,
    }),
    output: S.boolean,
    cache: true,
    rateLimit: { calls: 10, per: "second" as const },
  },
  ({ input, context }) => wasAuthorisedAt(context.chain.id, input.owner, input.hash, input.endTs),
);

// ─── getTradeableOrderWithSignature poll (multicall) ────────────────────────
// Used by OrderDiscoveryPoller. Returns per-order typed results: on success the
// GPv2 order struct (bigints stringified), on revert the parsed PollResult.

export interface PollOrderInput {
  owner: string;
  handler: string;
  salt: string;
  staticInput: string;
}

export type PollOrderResult =
  | {
      status: "success";
      order: {
        sellToken: string; buyToken: string; receiver: string;
        sellAmount: string; buyAmount: string; validTo: number;
        appData: string; feeAmount: string; kind: string;
        partiallyFillable: boolean; sellTokenBalance: string; buyTokenBalance: string;
      };
    }
  | { status: "error"; pollResult: PollResultJson }
  | { status: "unavailable" }; // multicall timeout / no RPC — leave state untouched

// PollResult with bigints stringified for JSON transport.
export type PollResultJson =
  | { type: "tryNextBlock" }
  | { type: "tryAtBlock"; blockNumber: string }
  | { type: "tryAtEpoch"; timestamp: string }
  | { type: "never"; reason: string }
  | { type: "cancelled" }
  | { type: "success" };

function pollResultToJson(r: PollResult): PollResultJson {
  switch (r.type) {
    case "tryAtBlock": return { type: "tryAtBlock", blockNumber: r.blockNumber.toString() };
    case "tryAtEpoch": return { type: "tryAtEpoch", timestamp: r.timestamp.toString() };
    default: return r as PollResultJson;
  }
}

export const pollTradeableOrders = createEffect(
  {
    name: "pollTradeableOrders",
    input: S.schema({
      // JSON-serialized PollOrderInput[]
      ordersJson: S.string,
    }),
    output: S.string, // JSON-serialized PollOrderResult[]
    cache: false, // on-chain state changes between blocks
    rateLimit: { calls: 5, per: "second" as const },
  },
  async ({ input, context }): Promise<string> => {
    const orders = JSON.parse(input.ordersJson) as PollOrderInput[];
    if (orders.length === 0) return "[]";

    const chainId = context.chain.id;
    const client = getClient(chainId);
    const composableCowAddress = COMPOSABLE_COW_ADDRESS_BY_CHAIN_ID[chainId];
    if (!client || !composableCowAddress) {
      return JSON.stringify(orders.map(() => ({ status: "unavailable" })));
    }

    let results;
    try {
      results = await withTimeout(
        client.multicall({
          contracts: orders.map((order) => ({
            address: composableCowAddress,
            abi: GET_TRADEABLE_ORDER_WITH_ERRORS_ABI,
            functionName: "getTradeableOrderWithSignature" as const,
            args: [
              order.owner as Hex,
              { handler: order.handler as Hex, salt: order.salt as Hex, staticInput: order.staticInput as Hex },
              "0x" as Hex,
              [] as Hex[],
            ] as const,
          })),
          allowFailure: true,
        }),
        BLOCK_HANDLER_RPC_TIMEOUT_MS,
        "pollTradeableOrders:multicall",
      );
    } catch (err) {
      if (err instanceof TimeoutError) {
        log("warn", "pollTradeableOrders:multicall_timeout", { due: orders.length });
        return JSON.stringify(orders.map(() => ({ status: "unavailable" })));
      }
      throw err;
    }

    const output: PollOrderResult[] = results.map((result) => {
      if (result === undefined) return { status: "unavailable" };
      if (result.status === "success") {
        const [orderData] = result.result as unknown as [
          {
            sellToken: Hex; buyToken: Hex; receiver: Hex;
            sellAmount: bigint; buyAmount: bigint; validTo: number;
            appData: Hex; feeAmount: bigint; kind: Hex;
            partiallyFillable: boolean; sellTokenBalance: Hex; buyTokenBalance: Hex;
          },
          Hex,
        ];
        return {
          status: "success",
          order: {
            sellToken: orderData.sellToken,
            buyToken: orderData.buyToken,
            receiver: orderData.receiver,
            sellAmount: orderData.sellAmount.toString(),
            buyAmount: orderData.buyAmount.toString(),
            validTo: Number(orderData.validTo),
            appData: orderData.appData,
            feeAmount: orderData.feeAmount.toString(),
            kind: orderData.kind,
            partiallyFillable: orderData.partiallyFillable,
            sellTokenBalance: orderData.sellTokenBalance,
            buyTokenBalance: orderData.buyTokenBalance,
          },
        };
      }
      return { status: "error", pollResult: pollResultToJson(parsePollError(result.error)) };
    });

    return JSON.stringify(output);
  },
);

// ─── Aave settlement receipt scan ────────────────────────────────────────────
// Ports the inner RPC logic of upstream settlement.ts: fetch the settlement tx
// receipt, and for every GPv2 Trade log check whether the trade owner is an
// Aave V3 flash-loan adapter (getCode + FACTORY() + owner()). Returns the
// confirmed flash-loan order candidates. Cached: the analysis of a mined tx is
// immutable (adapter owner() is set once per per-order CREATE2 clone).

// Trade(address,address,address,uint256,uint256,uint256,bytes) — topic0 hash
const TRADE_TOPIC = keccak256(
  toBytes("Trade(address,address,address,uint256,uint256,uint256,bytes)"),
);

export interface AaveSettlementCandidate {
  adapter: string;
  orderUid: string;
  sellToken: string;
  buyToken: string;
  sellAmount: string;
  buyAmount: string;
  feeAmount: string;
  validTo: number;
  owner: string | null; // resolved EOA, null when owner() failed
  type: "RepayWithCollateral" | "CollateralSwap" | "DebtSwap" | null;
}

/** Scan failed on a transport-level error (RPC timeout / rate limit / network).
 *  Thrown (never returned) so the failure is NOT persisted in the effect cache —
 *  the handler records a PendingSettlementScan and FlashLoanScanRetrier retries.
 *  Upstream silently drops these settlements. */
export class SettlementScanUnavailableError extends Error {
  constructor(stage: string, cause: unknown) {
    super(`[COW:scan-unavailable] ${stage}: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = "SettlementScanUnavailableError";
  }
}

export const scanAaveSettlement = createEffect(
  {
    name: "scanAaveSettlement",
    input: S.schema({ txHash: S.string, blockNumber: S.number }),
    output: S.string, // JSON-serialized AaveSettlementCandidate[]
    cache: true, // mined-tx analysis is immutable; failures THROW so only successes cache
    // Admission shaped to the HyperSync-side concurrency cap (10 slots at
    // ~150ms/query); failures defer to FlashLoanScanRetrier rather than
    // being lost.
    rateLimit: { calls: 20, per: "second" as const },
  },
  async ({ input, context }): Promise<string> => {
    const { txHash, blockNumber } = input;
    const chainId = context.chain.id;
    const client = getClient(chainId);
    if (!client) throw new SettlementScanUnavailableError("no-rpc", `ENVIO_RPC_URL_${chainId} unset`);

    const settlementDeployment = GPV2_SETTLEMENT_DEPLOYMENTS[chainId];
    if (!settlementDeployment) return "[]";
    const settlementAddress = settlementDeployment.address.toLowerCase();

    const adapterFactoryAddress = AAVE_V3_ADAPTER_FACTORY_ADDRESSES[chainId]?.toLowerCase();
    if (!adapterFactoryAddress) return "[]";

    // Trade-log lookup goes to HyperSync (the block is already indexed there —
    // that's where the Settlement event came from), keeping RPC for the state
    // reads only. One HTTP query replaces the receipt fetch.
    let blockTradeLogs;
    try {
      blockTradeLogs = await hypersyncBlockLogs(chainId, blockNumber, settlementAddress, TRADE_TOPIC);
    } catch (err) {
      log("warn", "scanAaveSettlement:hypersync_failed", { chainId, txHash, err: err instanceof Error ? err.message : String(err) });
      throw new SettlementScanUnavailableError("hypersync-logs", err);
    }

    // Settlement events are sparse (~1 per batch), so envio's preload
    // parallelism can't overlap scans — per-call latency is everything.
    // Batch the per-owner checks: ONE multicall for FACTORY() across all
    // trade owners (an EOA or non-adapter simply fails to decode), then one
    // parallel round of owner() + getCode for the confirmed adapters only.
    const txHashLower = txHash.toLowerCase();
    const tradeLogs = blockTradeLogs
      .filter((l) => l.transaction_hash?.toLowerCase() === txHashLower && l.topic1)
      .map((l) => ({ topics: [l.topic0!, l.topic1!] as const, data: l.data as `0x${string}` }));
    if (tradeLogs.length === 0) return "[]";

    const owners = [...new Set(
      tradeLogs.map((txLog) => `0x${txLog.topics[1]!.slice(26)}` as `0x${string}`),
    )];

    let factoryResults;
    try {
      factoryResults = await withTimeout(
        client.multicall({
          contracts: owners.map((owner) => ({
            address: owner,
            abi: AaveV3AdapterHelperAbi,
            functionName: "FACTORY" as const,
          })),
          allowFailure: true,
        }),
        BLOCK_HANDLER_RPC_TIMEOUT_MS,
        "scanAaveSettlement:multicall:FACTORY",
      );
    } catch (err) {
      throw new SettlementScanUnavailableError("FACTORY", err); // transport — retry the whole scan
    }

    const adapterSet = new Set<string>();
    for (let i = 0; i < owners.length; i++) {
      const r = factoryResults[i];
      // Failure = EOA / non-adapter (empty returndata or revert) — a real answer.
      if (r?.status !== "success") continue;
      if ((r.result as string).toLowerCase() !== adapterFactoryAddress) continue;
      adapterSet.add(owners[i]!.toLowerCase());
    }
    if (adapterSet.size === 0) return "[]";

    // owner() + getCode for confirmed adapters, in parallel (transport-batched).
    const adapters = [...adapterSet] as `0x${string}`[];
    let ownerResults;
    let codes: (`0x${string}` | undefined)[];
    try {
      [ownerResults, codes] = await withTimeout(
        Promise.all([
          client.multicall({
            contracts: adapters.map((adapter) => ({
              address: adapter,
              abi: AaveV3AdapterHelperAbi,
              functionName: "owner" as const,
            })),
            allowFailure: true,
          }),
          Promise.all(adapters.map((adapter) => client.getCode({ address: adapter }))),
        ]),
        BLOCK_HANDLER_RPC_TIMEOUT_MS,
        "scanAaveSettlement:adapterDetails",
      );
    } catch (err) {
      throw new SettlementScanUnavailableError("adapterDetails", err); // retryable
    }

    const eoaByAdapter = new Map<string, string | null>();
    const typeByAdapter = new Map<string, ReturnType<typeof detectFlashLoanOrderType>>();
    for (let i = 0; i < adapters.length; i++) {
      const adapter = adapters[i]!;
      const r = ownerResults[i];
      if (r?.status === "success") {
        eoaByAdapter.set(adapter, (r.result as string).toLowerCase());
      } else {
        // Revert — keep the order with owner null (upstream behaviour).
        log("warn", "scanAaveSettlement:readOwner_failed", { chainId, owner: adapter });
        eoaByAdapter.set(adapter, null);
      }
      typeByAdapter.set(adapter, codes[i] ? detectFlashLoanOrderType(codes[i]!) : null);
    }

    const candidates: AaveSettlementCandidate[] = [];
    for (const txLog of tradeLogs) {
      const ownerAddress = `0x${txLog.topics[1]!.slice(26)}`.toLowerCase() as `0x${string}`;
      if (!adapterSet.has(ownerAddress)) continue;

      // Confirmed Aave adapter. Decode the Trade log data the topic-only read discarded.
      let trade;
      try {
        trade = decodeTradeData(txLog.data);
      } catch (err) {
        log("warn", "scanAaveSettlement:decodeTrade_failed", { chainId, owner: ownerAddress, err: err instanceof Error ? err.message : String(err) });
        continue;
      }

      candidates.push({
        adapter: ownerAddress,
        orderUid: trade.orderUid,
        sellToken: trade.sellToken,
        buyToken: trade.buyToken,
        sellAmount: trade.sellAmount.toString(),
        buyAmount: trade.buyAmount.toString(),
        feeAmount: trade.feeAmount.toString(),
        validTo: decodeValidToFromOrderUid(trade.orderUid),
        owner: eoaByAdapter.get(ownerAddress) ?? null,
        type: typeByAdapter.get(ownerAddress) ?? null,
      });
    }

    return JSON.stringify(candidates);
  },
);

// ─── Block timestamp lookup ─────────────────────────────────────────────────
// envio onBlock handlers only receive the block number; upstream block handlers
// use event.block.timestamp. Cached forever (mined-block header is immutable).

export const getBlockTimestamp = createEffect(
  {
    name: "getBlockTimestamp",
    input: S.schema({ blockNumber: S.number }),
    output: S.union([S.number, null]),
    cache: true,
    rateLimit: { calls: 10, per: "second" as const },
  },
  async ({ input, context }): Promise<number | null> => {
    // Header reads come from HyperSync (no RPC quota); RPC is the fallback.
    try {
      const ts = await hypersyncBlockTimestamp(context.chain.id, input.blockNumber);
      if (ts != null) return ts;
    } catch {
      // fall through to RPC
    }
    // A miss is never cached: a header is permanent, so a cached null would
    // turn one HyperSync blip into a wrong timestamp for good.
    const client = getClient(context.chain.id);
    if (!client) {
      context.cache = false;
      return null;
    }
    try {
      const block = await withTimeout(
        client.getBlock({ blockNumber: BigInt(input.blockNumber) }),
        SETTLEMENT_INNER_RPC_TIMEOUT_MS,
        "getBlockTimestamp",
      );
      return Number(block.timestamp);
    } catch {
      context.cache = false;
      return null;
    }
  },
);

// ─── CirclesBackingOrder handler immutables ─────────────────────────────────
// Handler-instance constants (set in the constructor) — identical for every
// generator that references the same handler address. Cached indefinitely.

export const circlesImmutables = createEffect(
  {
    name: "circlesImmutables",
    input: S.schema({ handler: S.string }),
    // JSON { sellToken, sellAmount }. Failures THROW rather than return null:
    // thrown effects are not cached, so a transient RPC error is retried on the
    // next generator instead of being cached forever (upstream throws too).
    output: S.union([S.string, null]), // null only from caches written before the throw change
    cache: true, // contract immutables never change
    rateLimit: { calls: 5, per: "second" as const },
  },
  async ({ input, context }): Promise<string | null> => {
    const client = getClient(context.chain.id);
    if (!client) throw new Error(`circlesImmutables: no RPC client for chain ${context.chain.id}`);
    const handler = input.handler as `0x${string}`;

    try {
      const [sellToken, sellAmount] = await Promise.all([
        client.readContract({
          address: handler,
          abi: CirclesBackingOrderAbi,
          functionName: "SELL_TOKEN",
        }) as Promise<Hex>,
        client.readContract({
          address: handler,
          abi: CirclesBackingOrderAbi,
          functionName: "SELL_AMOUNT",
        }) as Promise<bigint>,
      ]);
      return JSON.stringify({
        sellToken: sellToken.toLowerCase(),
        sellAmount: sellAmount.toString(),
      });
    } catch (err) {
      log("warn", "circlesImmutables:read_failed", { handler, err: String(err) });
      throw err;
    }
  },
);
