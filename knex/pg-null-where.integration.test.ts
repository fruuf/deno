import { expect } from "jsr:@std/expect";
import { before, describe, it } from "jsr:@std/testing/bdd";
import { getKnex, setupKnex } from "./knex.ts";
import {
  applySchema,
  pgDate,
  pgNullable,
  pgQuery,
  pgSchema,
  pgString,
  pgTable,
  pgUnique,
  StaticPg,
} from "./pg.ts";

// A condition that is "is null" alone has no binding. It has to reach the
// query and the index all the same.
const schema = pgSchema("null-where-test");

const tableMember = pgTable(schema, "null_where_member", () => ({
  name: pgString(),
  ended_at: pgNullable(pgDate()),
}));
type TableMember = StaticPg<typeof tableMember>;

// one open row per name; ended rows of that name may pile up
pgUnique(tableMember, ["name"], { ended_at: null });
const openMember = pgQuery(tableMember, ["name"], { ended_at: null });

const day = (n: number) => new Date(Date.UTC(2026, 0, n));

describe("a condition that is null alone", () => {
  before(async () => {
    await setupKnex("null-where-test");
    await applySchema("null-where-test", null, schema);
    await getKnex("null-where-test")<TableMember>("null_where_member").insert([
      { name: "ada", ended_at: day(1) },
      { name: "ada", ended_at: day(2) },
      { name: "ada", ended_at: null },
      { name: "bob", ended_at: day(3) },
    ]);
  });

  it("is part of the query", async () => {
    const ada = await openMember(getKnex("null-where-test"), { name: "ada" });
    expect(ada.map((row) => row.ended_at)).toEqual([null]);
    const bob = await openMember(getKnex("null-where-test"), { name: "bob" });
    expect(bob).toEqual([]);
  });

  it("is part of the unique index", async () => {
    const indexes = await getKnex("null-where-test")("pg_indexes")
      .select<{ indexdef: string }[]>("indexdef")
      .where("tablename", "null_where_member")
      .whereLike("indexname", "null_where_member_%");
    // the index of the query is the same one: equal indexes are merged
    const onName = indexes.map(({ indexdef }) => indexdef).filter((indexdef) =>
      indexdef.includes("(name)")
    );
    expect(onName.length).toBe(1);
    expect(onName[0]).toMatch(
      /^create unique index .* where \(ended_at is null\)$/i,
    );
  });

  it("lets ended rows repeat and refuses a second open row", async () => {
    const knex = getKnex("null-where-test");
    await knex<TableMember>("null_where_member").insert(
      { name: "bob", ended_at: day(4) },
    );
    await knex<TableMember>("null_where_member").insert(
      { name: "bob", ended_at: null },
    );
    await expect(
      knex<TableMember>("null_where_member").insert(
        { name: "bob", ended_at: null },
      ),
    ).rejects.toThrow(/unique/i);
  });
});
