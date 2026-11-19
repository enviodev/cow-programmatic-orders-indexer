import { describe, expect, it } from "vitest";
import { type Column, listPage, type View, whereSql } from "./ponderView.js";

const columns: Column[] = [
  { name: "eventId", kind: "text", nullable: false },
  { name: "chainId", kind: "int", nullable: false },
  { name: "owner", kind: "hex", nullable: false },
  { name: "status", kind: "enum", nullable: false },
  { name: "statusNote", kind: "text", nullable: true },
  { name: "updatedAtBlock", kind: "bigint", nullable: false },
];

const sql = (filter: unknown) => {
  const params: unknown[] = [];
  return { sql: whereSql(filter, columns, params), params };
};

describe("whereSql", () => {
  it("matches everything for an empty or absent filter, and ignores nulls", () => {
    expect(sql(undefined).sql).toBeNull();
    expect(sql({}).sql).toBeNull();
    expect(sql({ eventId: null, owner: undefined }).sql).toBeNull();
  });

  it("translates ponder's operators", () => {
    const { sql: where, params } = sql({
      chainId: 1,
      updatedAtBlock_gte: 26448140n,
      status_in: ["Active", "Completed"],
      eventId_starts_with: "1795",
    });
    expect(where).toBe(
      '(v."chainId" = $1::int8) AND (v."updatedAtBlock" >= $2::numeric) AND ' +
        '(v."status"::text = ANY($3::text[])) AND (starts_with(v."eventId", $4::text))'
    );
    expect(params).toEqual([1, "26448140", ["Active", "Completed"], "1795"]);
  });

  it("lowercases hex inputs, as ponder does", () => {
    expect(sql({ owner: "0xABC" }).params).toEqual(["0xabc"]);
  });

  it("tells a column from a longer column sharing its prefix", () => {
    expect(sql({ statusNote_not: "x" }).sql).toBe('(v."statusNote" IS DISTINCT FROM $1::text)');
    expect(sql({ status_not: "Active" }).sql).toBe('(v."status"::text IS DISTINCT FROM $1::text)');
  });

  it("ANDs the AND list and ORs the OR list", () => {
    const { sql: where } = sql({ chainId: 1, OR: [{ owner: "0xa" }, { owner: "0xb" }], AND: [{ status: "Active" }] });
    expect(where).toBe(
      '(v."chainId" = $1::int8) AND ((v."status"::text = $2::text)) AND (((v."owner" = $3::text) OR (v."owner" = $4::text)))'
    );
  });

  it("matches nothing for an empty _in list", () => {
    expect(sql({ chainId_in: [] }).sql).toBe("(false)");
  });

  it("rejects an unknown field or operator", () => {
    expect(() => sql({ nope: 1 })).toThrow(/Unknown filter field 'nope'/);
    expect(() => sql({ chainId_contains: "1" })).toThrow(/Unknown filter field/);
  });
});

describe("listPage", () => {
  const view: View = {
    name: "thing",
    columns: [
      { name: "id", kind: "text", nullable: false },
      { name: "validTo", kind: "int", nullable: true },
      { name: "amount", kind: "bigint", nullable: true },
    ],
    defaultOrderBy: "id",
    tieBreak: ["id"],
    sql: () => "SELECT 1",
  };

  const fakeDb = (rows: Record<string, unknown>[], total = rows.length) => {
    const queries: string[] = [];
    return {
      queries,
      db: {
        pgSchema: "public",
        sql: {
          unsafe: async (text: string) => {
            queries.push(text);
            return (text.includes("count(*)") ? [{ n: String(total) }] : rows) as never;
          },
        },
      },
    };
  };

  it("pages with limit + 1 to tell whether a next page exists", async () => {
    const { db, queries } = fakeDb([{ id: "a" }, { id: "b" }, { id: "c" }], 7);
    const page = await listPage(view, { limit: 2, offset: 2, orderDirection: "desc" }, db, {
      items: {},
      totalCount: {},
      pageInfo: {},
    });
    expect(page.items.map((i) => i.id)).toEqual(["a", "b"]);
    expect(page.totalCount).toBe(7);
    expect(page.pageInfo).toMatchObject({ hasNextPage: true, hasPreviousPage: true });
    expect(queries[0]).toContain('ORDER BY v."id" DESC LIMIT 3 OFFSET 2');
  });

  it("skips the count when totalCount isn't selected", async () => {
    const { db, queries } = fakeDb([]);
    await listPage(view, {}, db, { items: {} });
    expect(queries.some((q) => q.includes("count(*)"))).toBe(false);
  });

  it("returns BigInt columns as bigint and a uint32 past Int's range as null", async () => {
    const { db } = fakeDb([{ id: "a", validTo: "4294967295", amount: "123" }]);
    const page = await listPage(view, {}, db, { items: {} });
    expect(page.items[0]).toEqual({ id: "a", validTo: undefined, amount: 123n });
  });

  it("rejects a limit over 1000 and an unknown orderBy column", async () => {
    const { db } = fakeDb([]);
    await expect(listPage(view, { limit: 1001 }, db, { items: {} })).rejects.toThrow(/Invalid limit/);
    await expect(listPage(view, { orderBy: "nope" }, db, { items: {} })).rejects.toThrow(/Unknown column "nope"/);
  });
});
