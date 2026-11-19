// Ponder's generated GraphQL list fields, served over our tables.
//
// Upstream (cowprotocol/cow-programmatic-orders-api) runs ponder, whose API
// clients — cow-sdk's ProgrammaticOrderApi, and through it CoW Swap — query
// fields like
//
//   programmaticOrders(where: {chainId: 1, orderType: TWAP}, orderBy: "eventId",
//                      orderDirection: "desc", limit: 100, offset: 0)
//     { items { ... } totalCount pageInfo { ... } }
//
// Each resolver here declares one such field with ponder's names: the root
// field, the `<name>Filter` input with ponder's operator suffixes, the item,
// `<name>Page` and page-info types, and the enum types. A client pointed at
// this endpoint instead of ponder's sends the same query text.
//
// Not mirrored: before/after cursors (offset paging only), relation fields
// inside items, and the singular by-key lookups.

import { defineEnum, defineInput, defineScalar, defineType, ResolverError, S } from "envio";
// From rescript-schema, pinned to the version envio depends on: envio's
// typings declare S.unknown but its runtime S doesn't export it, and its
// S.nullable publishes as a union the resolver manifest can't express.
import * as RescriptSchema from "rescript-schema";

const RS = RescriptSchema as unknown as {
  unknown: S.Schema<unknown>;
  json: (validate: boolean) => S.Schema<unknown>;
  nullish: <T>(schema: S.Schema<T>) => S.Schema<T | undefined>;
};
const anyValue = RS.unknown;
/** An optional input that also accepts an explicit GraphQL null, read as absent. */
const nullish = <T>(schema: S.Schema<T>) => RS.nullish(schema) as S.Schema<unknown>;

export type Kind = "text" | "hex" | "int" | "bigint" | "bool" | "enum" | "json";

export interface Column {
  readonly name: string;
  readonly kind: Kind;
  readonly nullable: boolean;
  /** The GraphQL enum schema, for kind "enum". */
  readonly enumSchema?: S.Schema<string>;
}

// ── Scalars and enums, named as ponder names them ──────────────────────────

export const JSONScalar = defineScalar("JSON", RS.json(false)) as S.Schema<unknown>;

export const orderTypeEnum = defineEnum("orderTypeEnum", [
  "TWAP",
  "StopLoss",
  "PerpetualSwap",
  "GoodAfterTime",
  "TradeAboveThreshold",
  "CirclesBackingOrder",
  "SwapOrderHandler",
  "ERC4626CowSwapFeeBurner",
  "CurveCowSwapBurner",
  "BalancerCowSwapFeeBurner",
  "CowAmmConstantProduct",
  "Unknown",
]) as S.Schema<string>;

export const orderStatusEnum = defineEnum("orderStatusEnum", ["Active", "Cancelled", "Completed"]) as S.Schema<string>;

export const addressTypeEnum = defineEnum("addressTypeEnum", ["cowshed_proxy", "flash_loan_helper"]) as S.Schema<string>;

// A fresh object per type: defineType rewrites the field map it is given.
const pageInfoFields = () => ({
  hasNextPage: S.boolean,
  hasPreviousPage: S.boolean,
  startCursor: S.optional(S.string),
  endCursor: S.optional(S.string),
});
/** Ponder's page info for tables; views get ViewPageInfo, the same shape. */
export const PageInfo = defineType("PageInfo", pageInfoFields());
export const ViewPageInfo = defineType("ViewPageInfo", pageInfoFields());

// ── Filters ────────────────────────────────────────────────────────────────

const STRING_OPS = ["", "not", "in", "not_in", "contains", "not_contains", "starts_with", "ends_with", "not_starts_with", "not_ends_with"];
const NOCASE_OPS = ["contains_nocase", "not_contains_nocase", "starts_with_nocase", "ends_with_nocase", "not_starts_with_nocase", "not_ends_with_nocase"];
const ORDERED_OPS = ["", "not", "in", "not_in", "gt", "lt", "gte", "lte"];
const EQUALITY_OPS = ["", "not", "in", "not_in"];

/** Ponder's operator suffixes per column type ("" is equality). Hex columns get no _nocase variants. */
const OPS: Record<Kind, readonly string[]> = {
  text: [...STRING_OPS, ...NOCASE_OPS],
  hex: STRING_OPS,
  int: ORDERED_OPS,
  bigint: ORDERED_OPS,
  bool: EQUALITY_OPS,
  enum: EQUALITY_OPS,
  json: [],
};

const scalarOf = (column: Column): S.Schema<unknown> => {
  switch (column.kind) {
    case "text":
    case "hex":
      return S.string as S.Schema<unknown>;
    case "int":
      return S.int32 as S.Schema<unknown>;
    case "bigint":
      return S.bigint as S.Schema<unknown>;
    case "bool":
      return S.boolean as S.Schema<unknown>;
    case "enum":
      return column.enumSchema as S.Schema<unknown>;
    case "json":
      return JSONScalar;
  }
};

const LIST_OPS = new Set(["in", "not_in"]);
const STRING_ARG_OPS = new Set([...STRING_OPS, ...NOCASE_OPS].filter((op) => !["", "not", "in", "not_in"].includes(op)));

/**
 * `<view>Filter`: every column's operators, plus AND / OR lists of the filter
 * itself. Fields are optional; a GraphQL null is treated like an absent field,
 * as ponder's clients send unset variables.
 */
export function defineFilter(viewName: string, columns: readonly Column[]): S.Schema<Record<string, unknown>> {
  const fields: Record<string, S.Schema<unknown>> = {};
  for (const column of columns) {
    for (const op of OPS[column.kind]) {
      const scalar = STRING_ARG_OPS.has(op) ? (S.string as S.Schema<unknown>) : scalarOf(column);
      const type = LIST_OPS.has(op) ? (S.array(scalar) as S.Schema<unknown>) : scalar;
      fields[op === "" ? column.name : `${column.name}_${op}`] = nullish(type);
    }
  }
  fields.AND = nullish(S.array(anyValue));
  fields.OR = nullish(S.array(anyValue));
  const filter = defineInput(`${viewName}Filter`, fields) as S.Schema<Record<string, unknown>>;

  // Publish AND / OR as lists of the filter itself, as ponder does. The
  // manifest reserves a type's name before walking its fields, so the
  // self-reference terminates. Hasura validates the nested filters; the
  // handler walks them as plain objects.
  const tag = (filter as unknown as Record<symbol, { fields: Record<string, unknown> } | undefined>)[
    Symbol.for("envio.resolvers.graphqlType")
  ];
  if (!tag) throw new Error(`${viewName}Filter: the resolver type tag moved; update the AND/OR patch`);
  tag.fields.AND = nullish(S.array(filter));
  tag.fields.OR = nullish(S.array(filter));
  return filter;
}

const CAST: Record<Kind, string> = {
  text: "text",
  hex: "text",
  int: "int8",
  bigint: "numeric",
  bool: "boolean",
  enum: "text",
  json: "jsonb",
};

/** Ponder lowercases hex inputs; our hex columns are stored lowercase. */
const normalize = (column: Column, value: unknown): unknown => {
  if (Array.isArray(value)) return value.map((v) => normalize(column, v));
  if (typeof value === "bigint") return value.toString();
  if (column.kind === "hex" && typeof value === "string") return value.toLowerCase();
  return value;
};

function condition(column: Column, op: string, raw: unknown, params: unknown[]): string {
  const col = `v."${column.name}"`;
  const value = normalize(column, raw);
  const bind = (v: unknown, cast = CAST[column.kind]) => {
    params.push(v);
    return `$${params.length}::${cast}`;
  };
  // String operators compare as text whatever the column's type.
  const text = column.kind === "enum" ? `${col}::text` : col;
  switch (op) {
    case "":
      return column.kind === "enum" ? `${text} = ${bind(value)}` : `${col} = ${bind(value)}`;
    case "not":
      return `${text} IS DISTINCT FROM ${bind(value)}`;
    case "in":
      return (value as unknown[]).length === 0 ? "false" : `${text} = ANY(${bind(value, `${CAST[column.kind]}[]`)})`;
    case "not_in":
      return (value as unknown[]).length === 0 ? "true" : `NOT (${text} = ANY(${bind(value, `${CAST[column.kind]}[]`)}))`;
    case "gt":
      return `${col} > ${bind(value)}`;
    case "lt":
      return `${col} < ${bind(value)}`;
    case "gte":
      return `${col} >= ${bind(value)}`;
    case "lte":
      return `${col} <= ${bind(value)}`;
    case "contains":
      return `strpos(${col}, ${bind(value, "text")}) > 0`;
    case "not_contains":
      return `strpos(${col}, ${bind(value, "text")}) = 0`;
    case "starts_with":
      return `starts_with(${col}, ${bind(value, "text")})`;
    case "not_starts_with":
      return `NOT starts_with(${col}, ${bind(value, "text")})`;
    case "ends_with":
      return `right(${col}, length(${bind(value, "text")})) = $${params.length}::text`;
    case "not_ends_with":
      return `right(${col}, length(${bind(value, "text")})) <> $${params.length}::text`;
    case "contains_nocase":
      return `strpos(lower(${col}), lower(${bind(value, "text")})) > 0`;
    case "not_contains_nocase":
      return `strpos(lower(${col}), lower(${bind(value, "text")})) = 0`;
    case "starts_with_nocase":
      return `starts_with(lower(${col}), lower(${bind(value, "text")}))`;
    case "not_starts_with_nocase":
      return `NOT starts_with(lower(${col}), lower(${bind(value, "text")}))`;
    case "ends_with_nocase":
      return `right(lower(${col}), length(${bind(value, "text")})) = lower($${params.length}::text)`;
    case "not_ends_with_nocase":
      return `right(lower(${col}), length(${bind(value, "text")})) <> lower($${params.length}::text)`;
    default:
      throw new ResolverError(`Unknown filter operator '${op}'`, { code: "BAD_REQUEST", httpStatus: 400 });
  }
}

/** The SQL predicate for a filter, or null when it matches everything. Conditions, AND and OR are all ANDed. */
export function whereSql(filter: unknown, columns: readonly Column[], params: unknown[]): string | null {
  if (filter == null) return null;
  const { AND, OR, ...fields } = filter as Record<string, unknown>;
  const parts: string[] = [];
  for (const [key, value] of Object.entries(fields)) {
    if (value == null) continue;
    const match = resolveKey(key, columns);
    if (!match) throw new ResolverError(`Unknown filter field '${key}'`, { code: "BAD_REQUEST", httpStatus: 400 });
    parts.push(condition(match.column, match.op, value, params));
  }
  if (Array.isArray(AND)) {
    for (const member of AND) {
      const sql = whereSql(member, columns, params);
      if (sql) parts.push(sql);
    }
  }
  if (Array.isArray(OR) && OR.length > 0) {
    const members = OR.map((member) => whereSql(member, columns, params) ?? "true");
    parts.push(`(${members.join(" OR ")})`);
  }
  return parts.length === 0 ? null : parts.map((p) => `(${p})`).join(" AND ");
}

function resolveKey(key: string, columns: readonly Column[]): { column: Column; op: string } | null {
  // Longest column-name match first: "status" must not swallow "status_not".
  for (const column of [...columns].sort((a, b) => b.name.length - a.name.length)) {
    if (key === column.name) return { column, op: "" };
    if (key.startsWith(`${column.name}_`)) {
      const op = key.slice(column.name.length + 1);
      if (OPS[column.kind].includes(op)) return { column, op };
    }
  }
  return null;
}

// ── Paging ─────────────────────────────────────────────────────────────────

export const DEFAULT_LIMIT = 50;
export const MAX_LIMIT = 1000;

export const listArgs = (filter: S.Schema<Record<string, unknown>>) => ({
  where: nullish(filter),
  orderBy: nullish(S.string),
  orderDirection: nullish(S.string),
  limit: nullish(S.int32),
  offset: nullish(S.int32),
});

export interface ListArgs {
  where?: Record<string, unknown> | null;
  orderBy?: string | null;
  orderDirection?: string | null;
  limit?: number | null;
  offset?: number | null;
}

export interface View {
  readonly name: string;
  readonly columns: readonly Column[];
  /** SELECT producing one row per item, every column aliased to its name. */
  readonly sql: (pgSchema: string) => string;
  /** Appended to ORDER BY after the requested column, so offset pages are stable. */
  readonly tieBreak: readonly string[];
  readonly defaultOrderBy: string;
}

type Selection = { readonly [field: string]: Selection };

interface Db {
  readonly pgSchema: string;
  readonly sql: { unsafe<Row = Record<string, unknown>>(text: string, params?: readonly unknown[]): Promise<Row[]> };
}

const MAX_INT32 = 2 ** 31 - 1;

/** A row as GraphQL returns it: BigInt as strings, absent nulls, ints as numbers. */
function rowOut(view: View, row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const column of view.columns) {
    const value = row[column.name];
    if (value === null || value === undefined) {
      out[column.name] = undefined;
    } else if (column.kind === "bigint") {
      out[column.name] = BigInt(String(value));
    } else if (column.kind === "int") {
      const n = Number(value);
      // GraphQL Int is 32-bit. Upstream stores these columns as int4, so it
      // never holds a larger value; a uint32 validTo past 2^31 reads as unknown.
      out[column.name] = n > MAX_INT32 ? undefined : n;
    } else {
      out[column.name] = value;
    }
  }
  return out;
}

/** Ponder's list query: filter, order, offset page, total count. */
export async function listPage(view: View, rawArgs: unknown, db: Db, selection: Selection) {
  const args = rawArgs as ListArgs;
  const limit = args.limit ?? DEFAULT_LIMIT;
  if (limit < 0 || limit > MAX_LIMIT) {
    throw new ResolverError(`Invalid limit. Got ${limit}, expected <=${MAX_LIMIT}.`, { code: "BAD_REQUEST", httpStatus: 400 });
  }
  const offset = args.offset ?? 0;
  if (offset < 0) throw new ResolverError(`Invalid offset. Got ${offset}.`, { code: "BAD_REQUEST", httpStatus: 400 });

  const orderBy = args.orderBy ?? view.defaultOrderBy;
  const orderColumn = view.columns.find((c) => c.name === orderBy && c.kind !== "json");
  if (!orderColumn) throw new ResolverError(`Unknown column "${orderBy}" used in orderBy argument`, { code: "BAD_REQUEST", httpStatus: 400 });
  const direction = (args.orderDirection ?? "asc").toLowerCase();
  if (direction !== "asc" && direction !== "desc") {
    throw new ResolverError(`Invalid orderDirection "${args.orderDirection}"`, { code: "BAD_REQUEST", httpStatus: 400 });
  }

  const params: unknown[] = [];
  const filter = whereSql(args.where, view.columns, params);
  const from = `FROM (${view.sql(db.pgSchema)}) v${filter ? ` WHERE ${filter}` : ""}`;
  const order = [orderBy, ...view.tieBreak.filter((c) => c !== orderBy)]
    .map((c) => `v."${c}" ${direction.toUpperCase()}`)
    .join(", ");

  const wantItems = selection.items !== undefined || selection.pageInfo !== undefined;
  const wantTotal = selection.totalCount !== undefined;

  const [rows, total] = await Promise.all([
    wantItems
      ? db.sql.unsafe(`SELECT v.* ${from} ORDER BY ${order} LIMIT ${limit + 1} OFFSET ${offset}`, params)
      : Promise.resolve([]),
    wantTotal
      ? db.sql.unsafe<{ n: string }>(`SELECT count(*)::text AS n ${from}`, params).then((r) => Number(r[0]?.n ?? 0))
      : Promise.resolve(0),
  ]);

  return {
    items: rows.slice(0, limit).map((row) => rowOut(view, row)),
    totalCount: total,
    pageInfo: {
      hasNextPage: rows.length > limit,
      hasPreviousPage: offset > 0,
      startCursor: undefined,
      endCursor: undefined,
    },
  };
}

/** The `<view>` item type: every column, nullable ones optional. */
export function defineItem(view: Pick<View, "name" | "columns">) {
  return defineType(
    view.name,
    Object.fromEntries(
      view.columns.map((column) => {
        const scalar = scalarOf(column);
        return [column.name, column.nullable ? S.optional(scalar) : scalar];
      })
    )
  );
}
