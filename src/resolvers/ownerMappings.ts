// Upstream's `owner_mapping` table as ponder lists it: proxy and helper
// contracts (CoWShed, Aave adapters) and the EOA behind each. cow-sdk's
// getDeployedCowSheds queries it.

import { createResolver, defineType, S } from "envio";
import { addressTypeEnum, type Column, defineFilter, defineItem, listArgs, listPage, PageInfo, type View } from "./ponderView.js";

const columns: Column[] = [
  { name: "address", kind: "hex", nullable: false },
  { name: "chainId", kind: "int", nullable: false },
  { name: "owner", kind: "hex", nullable: false },
  { name: "addressType", kind: "enum", nullable: false, enumSchema: addressTypeEnum },
  { name: "txHash", kind: "hex", nullable: false },
  { name: "blockNumber", kind: "bigint", nullable: false },
  { name: "resolutionDepth", kind: "int", nullable: false },
];

const view: View = {
  name: "ownerMapping",
  columns,
  // Upstream's primary key is (chainId, address).
  defaultOrderBy: "chainId",
  tieBreak: ["chainId", "address"],
  sql: (s) => `
    SELECT o.address, o."chainId", o.owner, o."addressType"::text AS "addressType",
      o."txHash", o."blockNumber", o."resolutionDepth"
    FROM "${s}"."OwnerMapping" o`,
};

const ownerMappingFilter = defineFilter("ownerMapping", columns);
const ownerMapping = defineItem(view);

export const ownerMappings = createResolver({
  name: "ownerMappings",
  description: "Proxy and helper contracts and the EOA behind each (upstream's owner_mapping table)",
  args: listArgs(ownerMappingFilter),
  output: defineType("ownerMappingPage", {
    items: S.array(ownerMapping),
    pageInfo: PageInfo,
    totalCount: S.int32,
  }),
  timeoutMs: 15_000,
  handler: async ({ args, db, selection }) => (await listPage(view, args, db, selection)) as never,
});
