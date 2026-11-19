// Upstream's `programmatic_order` view (schema/views.ts, fb75af6): each
// generator with its creation timestamp and the count of its known parts.
// cow-sdk's getTwapOrders / getTwapOrder query it.

import { createResolver, defineType, S } from "envio";
import {
  addressTypeEnum,
  type Column,
  defineFilter,
  defineItem,
  listArgs,
  listPage,
  orderStatusEnum,
  orderTypeEnum,
  type View,
  ViewPageInfo,
} from "./ponderView.js";

const columns: Column[] = [
  { name: "eventId", kind: "text", nullable: false },
  { name: "chainId", kind: "int", nullable: false },
  { name: "owner", kind: "hex", nullable: false },
  { name: "resolvedOwner", kind: "hex", nullable: true },
  { name: "ownerAddressType", kind: "enum", nullable: true, enumSchema: addressTypeEnum },
  { name: "handler", kind: "hex", nullable: false },
  { name: "salt", kind: "hex", nullable: false },
  { name: "staticInput", kind: "hex", nullable: false },
  { name: "hash", kind: "hex", nullable: false },
  { name: "orderType", kind: "enum", nullable: false, enumSchema: orderTypeEnum },
  { name: "status", kind: "enum", nullable: false, enumSchema: orderStatusEnum },
  { name: "decodedParams", kind: "json", nullable: true },
  { name: "decodeError", kind: "text", nullable: true },
  { name: "txHash", kind: "hex", nullable: false },
  { name: "allCandidatesKnown", kind: "bool", nullable: false },
  { name: "nextCheckBlock", kind: "bigint", nullable: true },
  { name: "lastCheckBlock", kind: "bigint", nullable: true },
  { name: "lastPollResult", kind: "text", nullable: true },
  { name: "nextCheckTimestamp", kind: "bigint", nullable: true },
  { name: "consecutiveTryNextBlock", kind: "int", nullable: false },
  { name: "historyBackfilled", kind: "bool", nullable: false },
  { name: "updatedAtBlock", kind: "bigint", nullable: false },
  { name: "additionalData", kind: "json", nullable: true },
  { name: "creationDate", kind: "bigint", nullable: false },
  { name: "partOrdersCount", kind: "int", nullable: false },
];

/** Generator columns that are plain copies; the rest are computed below. */
const COPIED = columns
  .map((c) => c.name)
  .filter((name) => !["creationDate", "partOrdersCount"].includes(name));

const view: View = {
  name: "programmaticOrder",
  columns,
  defaultOrderBy: "eventId",
  tieBreak: ["eventId"],
  // partOrdersCount counts the generator's partOrders rows: its discrete
  // orders, plus its candidates no discrete order has replaced.
  sql: (s) => `
    SELECT ${COPIED.map((c) => `g."${c}"`).join(", ")},
      tx."blockTimestamp" AS "creationDate",
      ((SELECT count(*) FROM "${s}"."DiscreteOrder" d
          WHERE d."chainId" = g."chainId" AND d."conditionalOrderGenerator_id" = g.id)
       + (SELECT count(*) FROM "${s}"."CandidateDiscreteOrder" c
          WHERE c."chainId" = g."chainId" AND c."conditionalOrderGenerator_id" = g.id
            AND NOT EXISTS (SELECT 1 FROM "${s}"."DiscreteOrder" d
                            WHERE d."chainId" = c."chainId" AND d."orderUid" = c."orderUid"))
      )::int AS "partOrdersCount"
    FROM "${s}"."ConditionalOrderGenerator" g
    JOIN "${s}"."Transaction" tx ON tx."chainId" = g."chainId" AND tx.id = g."txHash"`,
};

const programmaticOrderFilter = defineFilter("programmaticOrder", columns);
const programmaticOrder = defineItem(view);

export const programmaticOrders = createResolver({
  name: "programmaticOrders",
  description: "Generators with their creation time and part count (upstream's programmatic_order view)",
  args: listArgs(programmaticOrderFilter),
  output: defineType("programmaticOrderPage", {
    items: S.array(programmaticOrder),
    pageInfo: ViewPageInfo,
    totalCount: S.int32,
  }),
  timeoutMs: 15_000,
  handler: async ({ args, db, selection }) => (await listPage(view, args, db, selection)) as never,
});
