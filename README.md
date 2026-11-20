# CoW Programmatic Orders Indexer (Envio)

Envio HyperIndex port of the [CoW programmatic orders ponder indexer](../cow-programmatic-orders-api)
(now maintained as [cowprotocol/cow-programmatic-orders-api](https://github.com/cowprotocol/cow-programmatic-orders-api)),
kept 1:1 with upstream's indexing behaviour. Mapped through upstream commit
`b81c994` (behavioral content through `d9d313e`), on envio `3.14.1-resolvers.2`, envio's resolvers build, for the [ponder-compatible API](#ponder-compatible-api)
(move to a newer resolvers build when one ships). Indexes Composable CoW conditional-order
generators, the discrete-order lifecycle (UID precompute → candidate → orderbook-confirmed),
COWShed proxy ownership, and Aave V3 flash-loan orders on **all 11 supported chains**
(mainnet, gnosis, arbitrum, avalanche, base, bnb, ink, linea, plasma, polygon, sepolia —
upstream e3f3d63). HyperSync streams every chain without per-chain RPC contracts; the
on-chain poll effects use `ENVIO_RPC_URL_<chainId>` where configured and degrade
gracefully where not.

## What it indexes

- **ComposableCoW `ConditionalOrderCreated`** → `ConditionalOrderGenerator` with decoded
  staticInput for 11 order types. Deterministic types (TWAP, StopLoss, CirclesBackingOrder)
  get their discrete-order UIDs precomputed at creation and checked against the orderbook.
- **CoWShedFactory `COWShedBuilt`** → `OwnerMapping` (proxy → EOA).
- **GPv2Settlement `Settlement`** (filtered to the Aave V3 FlashLoanRouter solver) →
  receipt scan detects per-order Aave adapters → `FlashLoanOrder` + `OwnerMapping`.
- **Block handlers** (realtime): OrderDiscoveryPoller (getTradeableOrderWithSignature
  multicall), CandidateConfirmer, OrderStatusTracker, OwnerBackfill(+Live),
  CancellationWatcher (singleOrders sweep), FlashLoanOrderBackfiller/Enricher.

Chain registry lives in `src/chains/` (mirrors upstream `src/chains/`); addresses and
start blocks in `config.yaml` must match it.

## Run

```bash
pnpm install
pnpm codegen          # after any config.yaml / schema.graphql change
TUI_OFF=true pnpm dev # start indexing (GraphQL at http://localhost:8080, password `testing`)
pnpm tsc --noEmit     # type-check
pnpm test             # unit + integration tests (integration needs network)
```

## Ponder-compatible API

Upstream's clients don't need to change. cow-sdk's `ProgrammaticOrderApi`, which
CoW Swap uses, works against this indexer's GraphQL endpoint unchanged:

```ts
new ProgrammaticOrderApi({ apiUrl: "https://<this indexer>/v1/graphql" })
```

Three [custom resolvers](src/resolvers) serve ponder's list fields beside envio's
generated ones, with ponder's names and argument shapes:

- `programmaticOrders`: upstream's `programmatic_order` view. Generators with
  `creationDate` and `partOrdersCount`.
- `partOrders`: upstream's `part_order` view. Discrete orders plus unconfirmed
  candidates, with lowercase statuses and `sortKey`.
- `ownerMappings`: upstream's `owner_mapping` table.

Each takes `where` (`<name>Filter`, ponder's `_in`, `_gt`, `_starts_with`, …,
`AND`/`OR`), `orderBy`, `orderDirection`, `limit` (default 50, max 1000) and
`offset`, and returns `{ items, totalCount, pageInfo }`. Generators carry
upstream's `eventId` (ponder's event id), so IDs match across both APIs.

Not mirrored: `before`/`after` cursors, ponder's other tables, relation fields
inside items, `/sql`, and the REST routes (`/api/*`, `/readyz`). A `validTo`
past 2^31 (13 Sepolia candidates with uint32 max) reads as null, because ponder's
`Int` can't hold it.

Resolvers need envio's resolvers build (`envio@3.14.1-resolvers.2`, as
used for GMX). `envio dev` starts them alongside the indexer and registers them
with Hasura as actions; set `ENVIO_RESOLVERS_PORT` if 9900 is taken. In
production they run as a separate process, `envio resolvers`.

## Environment (.env)

- `ENVIO_API_TOKEN` — HyperSync token (event indexing). https://envio.dev/app/api-tokens
- `ENVIO_RPC_URL_1`, `ENVIO_RPC_URL_100` — RPC URLs for view calls: order polling,
  cancellation sweeps, flash-loan adapter detection, block timestamps. Without them the
  pollers no-op gracefully (event indexing still works via HyperSync).
- Optional knobs. Each is read as `ENVIO_<NAME>` first (hosted envio-cloud only accepts
  ENVIO_-prefixed keys), then as the bare `<NAME>`:
  - Per-firing caps: `MAX_GENERATORS_PER_BLOCK_<chainId>`, `MAX_DISCRETE_ORDERS_PER_BLOCK_<chainId>`,
    `MAX_OWNERS_BACKFILL_PER_BLOCK_<chainId>`, `MAX_FLASH_LOAN_ORDERS_PER_BLOCK_<chainId>`,
    `MAX_PRECOMPUTES_PER_BLOCK_<chainId>`, `MAX_SCAN_RETRIES_PER_BLOCK_<chainId>`.
  - Orderbook: `ORDERBOOK_CONCURRENCY`; `ORDERBOOK_REQUESTS_PER_MINUTE` (default 90,
    shared by every endpoint); `ORDERBOOK_API_URL_TEMPLATE`, e.g.
    `http://{network}-api-prod.services.svc.cluster.local` (`{network}` is the chain's API
    path with dashes, default `https://api.cow.fi/<path>`).
  - Pollers: `POLLER_FLOOR_FROM_HEAD=0` (fire through all history; default anchors
    pollers near the head), `POLLER_ACTIVATION_BLOCK_<chainId>` (pin the floor).
  - Escape hatches: `DISABLE_SETTLEMENT_FACTORY_CHECK=true`, `DISABLE_OWNER_BACKFILL=1`.

## CoW Orderbook API budget

api.cow.fi documents ~100 requests/minute per IP per read endpoint and answers
bursts with 429 and a 30s Retry-After. Measured, the limit is shared across
endpoints: full 100-UID `by_uids` requests every 1s pass, every 600ms fail while
other traffic runs, and the old split (80 `by_uids` + 40 `account` per minute)
drew steady 429s. So one request pacer, shared by every endpoint and chain, sends
at most 90 requests/min, plus a concurrency semaphore. A request that would wait
more than 4s for a slot is refused instead of queued: block handlers await these
calls, and envio commits no chain's batch until they return. Refused UIDs are
retried on a later block. For elevated limits CoW suggests contacting bd@cow.fi.

The Retry-After is advisory: right after a 429, a request under the rate
succeeds, and honouring 30s froze the lane for most of each minute. A 429 holds
the lane for at most 5s and slows it by a quarter (at most 4x); each quiet 10s
after a minute without one speeds it back up by 5%. The pacer so settles just
under whatever limit the API enforces, also when a hosted deployment shares its
IP with other callers. `ob:paced` logs the current rate.

Backlog work books only the front half of the lane (2s of its 4s wait):
precompute, stale-candidate checks, owner drains and their reconciles. Live work
(open-order tracking, confirming parts inside their window) can always book the
rest, so a deep backlog after a deploy never starves live status updates.

Envio memoizes every effect result in memory, `cache: false` ones included, and
frees them only under memory pressure (100k objects). A repeated lookup would
replay its first answer, so the status effects take a 5-second freshness bucket
in their input, and the cached effects throw on an incomplete answer (a thrown
call is neither cached nor memoized) instead of returning it.

## Faster redeploys: save the effect cache

A fresh deployment looks up every historical TWAP part on the orderbook, about
2M UIDs across all chains, which takes hours at the API limit. Answers that can
no longer change are kept in envio's effect cache: precompute chunks whose parts
are all settled, expired or never posted (`precomputeChunkStatuses`), owner
history pages, block timestamps and settlement scans.

On Envio Cloud, once a deployment has caught up, use **Save Cache** on it and
select that cache under **Settings → Cache**. The next deployment starts with
those answers and only asks the orderbook about parts still in play. Locally,
`Sync Cache` in the development console writes the same data to `.envio/cache`.

## Deviations from upstream (by necessity)

- No API layer (Hono `/orders-by-owner`, `/readyz`) — envio serves Hasura GraphQL over the
  same tables instead.
- `DiscreteOrderStatus` enum values are capitalized (`open` is reserved in envio schemas);
  `validTo` fields are BigInt (uint32 max overflows Int32).
- Upstream's durable `cow_cache` Postgres schema is modelled as `OrderUidCache` /
  `ComposableOrderCache` entities (rebuilt on a full re-sync).
- `FlashLoanOrder.enriched` boolean mirrors `enrichedAt IS NULL` for queryability.
- Block handlers derive "startBlock: latest" semantics from `chain.isRealtime`.
- Upstream's `cow_cache.owner_drain` is the `OwnerDrainProgress` entity; the owner drain
  runs as bounded, resumable page windows (an envio handler cannot leave orphaned writes
  running past its own resolution, so progress is checkpointed per firing instead of
  relying on an AbortController-terminated fetch).
- `disable_default_cross_chain: true` (envio ≥3.6): rows are keyed `(id, chainId)`, so
  entity ids are the bare upstream keys (orderUid, owner, txHash) without a chain prefix,
  and effects are chain-scoped via `context.chain.id`.
- OrderStatusTracker's soft-terminal re-poll skips rows with a null `validTo`
  (`getWhere` has no IS NULL); such rows are rare — every write path stores `validTo`
  when the API provides one.
- Upstream's SQL views (`part_order` union of discrete+candidate rows, and
  `programmatic_order` with part counts — fb75af6/9057fff) are API-layer reads; the
  GraphQL API serves both tables with relationship queries instead.
- Upstream's isolated per-chain sync (682d0ac — one ponder instance per chain, plus a
  patched ponder build) is unnecessary here: envio fetches each chain independently.
- One envio process serves every chain, and a batch's block handlers run one after
  another before any chain commits. A slow poller would hold back every chain, so:
  - Pollers are paced on wall-clock time (`paced` in `blockHandlerShared.ts`): one waits
    until 3× its last run's duration has passed, skipping firings meanwhile. Pollers
    read current state, so a skipped firing loses nothing. They also skip envio's
    preload pass.
  - FlashLoanOrderBackfiller drains the historical backlog one 500-order slice per
    firing instead of all at once.
  - PrecomputeBackfiller looks up statuses in chunks of 100 parts (one request
    each) through a cached effect. A generator is written only when every chunk
    was answered; a refused chunk leaves it pending, instead of recording its
    parts as unconfirmed candidates that the confirmer would look up again.
    Parts whose window hasn't started are not looked up (they can't be on the
    API yet) and become candidates, as upstream's lookup would leave them.
  - CandidateConfirmer reads live candidates (validTo ahead) and stale ones
    (validTo passed) separately. Stale reads use buckets that narrow to 1/256
    while a backlog drains, standing in for upstream's `LIMIT 500` query
    (`getWhere` has no LIMIT). Stale candidates are processed even when a
    bucket holds no live ones; upstream returns early when no live candidate
    exists chain-wide, which per bucket would skip most stale reads. Candidates
    always carry a validTo, so none fall outside both reads.
- A by-UID lookup reports the UIDs it could not ask about (refused, failed or timed out).
  CandidateConfirmer's cancelled-parent cascade and expiry sweep leave those for a
  later block instead of recording them as cancelled or expired, and flash-loan
  enrichment doesn't count them as a failed attempt. Upstream finalizes them.

## Pre-requisites

- [Node.js v22.15+](https://nodejs.org/en/download/current), [pnpm](https://pnpm.io/installation),
  [Docker](https://www.docker.com/products/docker-desktop/) (for the local Postgres/Hasura).
