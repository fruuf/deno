import { expect } from "jsr:@std/expect/expect";
import { before, describe, it } from "jsr:@std/testing/bdd";
import { randomString, wait } from "../util.ts";
import { getKnex, Knex, setupKnex } from "./knex.ts";
import {
  applySchema,
  pgForward,
  pgNullable,
  pgReference,
  pgSchema,
  pgString,
  pgTable,
  StaticPg,
} from "./pg.ts";

// the request and the schema change each hold a connection
Deno.env.set("TEST_POSTGRES_POOL_MAX", "10");

// every release gets a schema name of its own, so each one is applied
function pollRelease(withNote: boolean) {
  const schema = pgSchema(`locks_poll_${randomString()}`);
  const poll = pgTable(schema, "locks_poll", () => ({
    cursor: pgString(),
  }));
  const deposit = pgTable(schema, "locks_deposit", () => ({
    hash: pgString(),
    ...(withNote ? { note: pgNullable(pgString()) } : {}),
  }));
  return { schema, poll, deposit };
}
type TablePoll = StaticPg<ReturnType<typeof pollRelease>["poll"]>;
type TableDeposit = StaticPg<ReturnType<typeof pollRelease>["deposit"]>;

function forwardRelease(withForward: boolean) {
  const schema = pgSchema(`locks_forward_${randomString()}`);
  const block = pgTable(schema, "locks_block", () => ({
    hash: pgString(),
  }));
  const blockReference = pgReference(block);
  const transaction = pgTable(schema, "locks_transaction", () => ({
    block_id: blockReference,
    ...(withForward
      ? { block_hash: pgForward(block, "hash", blockReference) }
      : {}),
  }));
  return { schema, block, transaction };
}
type TableBlock = StaticPg<ReturnType<typeof forwardRelease>["block"]>;
type TableTransaction =
  & StaticPg<ReturnType<typeof forwardRelease>["transaction"]>
  & { block_hash?: string };

async function isAltering(trx: Knex.Transaction, table: string) {
  const locks = await trx("pg_locks")
    .join("pg_class", "pg_class.oid", "pg_locks.relation")
    .join("pg_database", "pg_database.oid", "pg_locks.database")
    .select("pg_locks.pid")
    .whereRaw("pg_database.datname = current_database()")
    .where("pg_class.relname", table)
    .where("pg_locks.mode", "AccessExclusiveLock")
    .where("pg_locks.granted", true);
  return locks.length > 0;
}

function triggers(knex: Knex, table: string) {
  return knex("information_schema.triggers")
    .distinct("trigger_name")
    .where("event_object_table", table)
    .orderBy("trigger_name")
    .pluck("trigger_name");
}

describe("pg schema locks", () => {
  before(async () => {
    await setupKnex("test");
  });

  it("changes a table while a request that wrote to another one reads it", async () => {
    const knex = getKnex("test");
    await applySchema("test", null, pollRelease(false).schema);
    const [poll] = await knex<TablePoll>("locks_poll")
      .insert({ cursor: "first" })
      .returning("*");
    await knex<TableDeposit>("locks_deposit").insert({ hash: "0x01" });

    let applied = false;
    let apply: Promise<unknown> = Promise.resolve();

    const deposits = await knex.transaction(async (trx) => {
      // the request has moved its cursor and is about to read the deposits
      await trx<TablePoll>("locks_poll")
        .update({ cursor: "second" })
        .where("id", poll.id);

      // the next release adds a column to the deposits. From here on the
      // request waits for the schema change, which must not wait for it
      apply = applySchema("test", null, pollRelease(true).schema);
      apply.then(() => applied = true, () => applied = true);
      while (!applied && !(await isAltering(trx, "locks_deposit"))) {
        await wait(10);
      }

      return await trx<TableDeposit>("locks_deposit").select("*");
    });

    await apply;
    expect(deposits.map((deposit) => deposit.hash)).toEqual(["0x01"]);
    expect(
      await knex("information_schema.columns")
        .where({ table_name: "locks_deposit", column_name: "note" })
        .pluck("column_name"),
    ).toEqual(["note"]);
  });

  it("keeps a trigger and replaces what it does", async () => {
    const knex = getKnex("test");
    await applySchema("test", null, forwardRelease(false).schema);
    expect(await triggers(knex, "locks_transaction")).toEqual([
      "locks_transaction_after",
      "locks_transaction_before",
    ]);

    const created: string[] = [];
    const onQuery = ({ sql }: { sql: string }) => {
      if (/create or replace trigger/.test(sql)) {
        created.push(sql);
      }
    };
    knex.on("query", onQuery);
    await applySchema("test", null, forwardRelease(true).schema);
    knex.off("query", onQuery);
    expect(created).toEqual([]);

    // the before trigger of the transaction copies the hash of its block
    const [block] = await knex<TableBlock>("locks_block")
      .insert({ hash: "0x0a" })
      .returning("*");
    const [transaction] = await knex<TableTransaction>("locks_transaction")
      .insert({ block_id: block.id })
      .returning("*");
    expect(transaction.block_hash).toBe("0x0a");

    // the after trigger of the block passes a new hash on
    await knex<TableBlock>("locks_block")
      .update({ hash: "0x0b" })
      .where("id", block.id);
    const [updated] = await knex<TableTransaction>("locks_transaction")
      .where("id", transaction.id);
    expect(updated.block_hash).toBe("0x0b");
  });

  it("creates a trigger that is missing or not the expected one", async () => {
    const knex = getKnex("test");
    await applySchema("test", null, pollRelease(false).schema);

    await knex.raw(`drop trigger "locks_poll_before" on "locks_poll"`);
    // same name, but it only runs on insert
    await knex.raw(`
      create or replace trigger "locks_deposit_before"
      before insert on "locks_deposit"
      for each row execute function locks_deposit_before()
    `);

    await applySchema("test", null, pollRelease(false).schema);

    for (const table of ["locks_poll", "locks_deposit"]) {
      expect(
        await knex("information_schema.triggers")
          .where({ event_object_table: table, trigger_name: `${table}_before` })
          .orderBy("event_manipulation")
          .pluck("event_manipulation"),
      ).toEqual(["INSERT", "UPDATE"]);
    }
  });
});
