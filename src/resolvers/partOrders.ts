// Upstream's `part_order` view (schema/views.ts, fb75af6): a generator's known
// parts. Discrete orders, plus candidates no discrete order has replaced
// (status "unconfirmed"). cow-sdk's getTwapPartOrders queries it.

import { createResolver, defineType, S } from "envio";
import { type Column, defineFilter, defineItem, listArgs, listPage, type View, ViewPageInfo } from "./ponderView.js";

const columns: Column[] = [
  { name: "orderUid", kind: "text", nullable: false },
  { name: "chainId", kind: "int", nullable: false },
  { name: "conditionalOrderGeneratorId", kind: "text", nullable: false },
  { name: "status", kind: "text", nullable: false },
  { name: "sellAmount", kind: "text", nullable: false },
  { name: "buyAmount", kind: "text", nullable: false },
  { name: "feeAmount", kind: "text", nullable: false },
  { name: "validTo", kind: "int", nullable: true },
  { name: "creationDate", kind: "bigint", nullable: false },
  { name: "executedSellAmount", kind: "bigint", nullable: true },
  { name: "executedBuyAmount", kind: "bigint", nullable: true },
  { name: "executedFee", kind: "bigint", nullable: true },
  { name: "sortKey", kind: "text", nullable: false },
];

// conditionalOrderGeneratorId is the parent's eventId (upstream's generator
// key), not our row id. Statuses are stored capitalized ("open" is reserved in
// envio enums); upstream's are lowercase.
const sortKey = (t: string) =>
  `lpad(coalesce(${t}."validTo", 0)::text, 10, '0') || ':' || ${t}."orderUid" || ':' || ${t}."chainId"`;

const view: View = {
  name: "partOrder",
  columns,
  defaultOrderBy: "sortKey",
  tieBreak: ["sortKey"],
  sql: (s) => `
    SELECT d."orderUid", d."chainId", g."eventId" AS "conditionalOrderGeneratorId",
      lower(d.status::text) AS status, d."sellAmount", d."buyAmount", d."feeAmount",
      d."validTo", d."creationDate", d."executedSellAmount", d."executedBuyAmount", d."executedFee",
      ${sortKey("d")} AS "sortKey"
    FROM "${s}"."DiscreteOrder" d
    JOIN "${s}"."ConditionalOrderGenerator" g
      ON g."chainId" = d."chainId" AND g.id = d."conditionalOrderGenerator_id"
    UNION ALL
    SELECT c."orderUid", c."chainId", g."eventId",
      'unconfirmed', c."sellAmount", c."buyAmount", c."feeAmount",
      c."validTo", c."creationDate", NULL::numeric, NULL::numeric, NULL::numeric,
      ${sortKey("c")}
    FROM "${s}"."CandidateDiscreteOrder" c
    JOIN "${s}"."ConditionalOrderGenerator" g
      ON g."chainId" = c."chainId" AND g.id = c."conditionalOrderGenerator_id"
    WHERE NOT EXISTS (SELECT 1 FROM "${s}"."DiscreteOrder" d
                      WHERE d."chainId" = c."chainId" AND d."orderUid" = c."orderUid")`,
};

const partOrderFilter = defineFilter("partOrder", columns);
const partOrder = defineItem(view);

export const partOrders = createResolver({
  name: "partOrders",
  description: "A generator's known parts: discrete orders and unconfirmed candidates (upstream's part_order view)",
  args: listArgs(partOrderFilter),
  output: defineType("partOrderPage", {
    items: S.array(partOrder),
    pageInfo: ViewPageInfo,
    totalCount: S.int32,
  }),
  timeoutMs: 15_000,
  handler: async ({ args, db, selection }) => (await listPage(view, args, db, selection)) as never,
});
