import { assert } from "jsr:@std/assert";
import { distinctBy } from "jsr:@std/collections";
import { asyncQueue } from "../../queue.ts";
import { isValue } from "../../util.ts";
import { Transaction } from "../knex.ts";
import type { Table } from "./types.ts";
import { keepUpdatedAtSetting } from "./updated-at.ts";
import { hash, pgColumnsArray, resolveColumn } from "./utils.ts";

// pg_trigger.tgtype of a row trigger on insert or update
const TRIGGER_TYPE_BEFORE = 23;
const TRIGGER_TYPE_AFTER = 21;

type TriggerTable = {
  table_name: string;
  trigger_name: string;
  function_name: string;
  type: number;
};

/**
 * Applies database triggers for forward column references to maintain data consistency.
 *
 * What a trigger does is in its function, and replacing a function locks no
 * table. Creating the trigger does, also when it replaces the same one, and
 * the lock waits for every transaction that has written to the table. One of
 * those that waits for a table this transaction has altered is a deadlock.
 * So a trigger is only created where it is missing.
 */
export async function applyTriggers(
  trx: Transaction,
  tables: Table[],
) {
  const currentTriggers = await trx("pg_trigger")
    .join("pg_class", "pg_class.oid", "pg_trigger.tgrelid")
    .join("pg_namespace", "pg_namespace.oid", "pg_class.relnamespace")
    .join("pg_proc", "pg_proc.oid", "pg_trigger.tgfoid")
    .select<TriggerTable[]>(
      "pg_class.relname as table_name",
      "pg_trigger.tgname as trigger_name",
      "pg_proc.proname as function_name",
      "pg_trigger.tgtype as type",
    )
    .where("pg_namespace.nspname", "public")
    .where("pg_trigger.tgisinternal", false)
    .whereIn("pg_class.relname", tables.map((table) => table.name));

  function hasTrigger(table: string, name: string, type: number) {
    return currentTriggers.some((trigger) =>
      trigger.table_name === table &&
      trigger.trigger_name === name &&
      trigger.function_name === name &&
      trigger.type === type
    );
  }

  const forwardedColumns = tables
    .map((table) => {
      const columns = pgColumnsArray(table.columns);
      return columns.map(({ key, column }) => {
        if (column.type !== "forward") {
          return null;
        }
        const reference = columns.find((find) =>
          find.column === column.reference
        );
        assert(reference);
        let nextReference = resolveColumn(reference.column, tables);
        if (nextReference.type === "nullable") {
          nextReference = nextReference.column;
        }
        assert(nextReference.type === "reference");
        const forwardedColumn = {
          sourceTable: nextReference.table.name,
          sourceKey: column.key,
          targetTable: table.name,
          targetKey: key,
          referenceKey: reference.key,
        };
        const columnHash = hash(forwardedColumn);
        return {
          hash: columnHash,
          ...forwardedColumn,
        };
      });
    })
    .flat()
    .filter(isValue);

  await Promise.all(tables.map(asyncQueue(async (table) => {
    const sourceTables = forwardedColumns.filter((forwarded) =>
      forwarded.sourceTable === table.name
    );
    const targetTables = forwardedColumns.filter((forwarded) =>
      forwarded.targetTable === table.name
    );

    function targetDependencies(key: string): typeof forwardedColumns {
      const targetTable = targetTables.find((table) => table.targetKey === key);
      if (!targetTable) {
        return [];
      }
      return [...targetDependencies(targetTable.referenceKey), targetTable];
    }
    const nextDependencies = distinctBy(
      targetTables
        .map((table) => [...targetDependencies(table.referenceKey), table])
        .flat(),
      ({ targetKey }) => targetKey,
    );

    const targetUpdates = nextDependencies
      .map(
        (field) =>
          `new."${field.targetKey}" := (select "${field.sourceKey}" from "${field.sourceTable}" where "id" = new."${field.referenceKey}");`,
      )
      // keepUpdatedAt turns the table's setting on for one transaction. It
      // reads as null before its first use on a connection and as ''
      // afterwards
      .concat([
        `if coalesce(current_setting('${
          keepUpdatedAtSetting(table.name)
        }', true), '') <> 'on' then new."updated_at" = now(); end if;`,
      ]);

    const sourceUpdates = Object.values(
      Object.groupBy(
        sourceTables,
        (table) => `${table.targetTable}.${table.referenceKey}`,
      ),
    )
      .map((tables) => {
        if (!tables) {
          return null;
        }
        const [{ targetTable, referenceKey }] = tables;
        const fields = tables.map((table) => ({
          sourceKey: table.sourceKey,
          targetKey: table.targetKey,
        }));

        // updated_at is left to the target's before trigger, so keepUpdatedAt
        // on the target table covers the cascade as well
        const sourceHandlerColumn = fields
          .map((field) => `"${field.targetKey}" = new."${field.sourceKey}"`)
          .join(", ");

        const sourceHandlerWhere = fields
          .map(
            (field) =>
              `"${field.targetKey}" is distinct from new."${field.sourceKey}"`,
          )
          .join(" or ");

        return `update "${targetTable}" set ${sourceHandlerColumn} where "${referenceKey}" = new."id" and (${sourceHandlerWhere});`;
      })
      .filter(isValue);

    const query1 = `
      create or replace function "${table.name}_before"()
      returns trigger as $$
      begin
        ${targetUpdates.join("")}
        return new;
      end;
      $$ language plpgsql
    `;
    await trx.raw(query1);

    if (!hasTrigger(table.name, `${table.name}_before`, TRIGGER_TYPE_BEFORE)) {
      const query2 = `
        create or replace trigger "${table.name}_before"
        before insert or update on "${table.name}"
        for each row execute function ${table.name}_before();
      `;
      await trx.raw(query2);
    }

    const query3 = `
      create or replace function "${table.name}_after"()
      returns trigger as $$
      begin
        ${sourceUpdates.join("")}
        return new;
      end;
      $$ language plpgsql
    `;
    await trx.raw(query3);

    if (!hasTrigger(table.name, `${table.name}_after`, TRIGGER_TYPE_AFTER)) {
      const query4 = `
        create or replace trigger "${table.name}_after"
        after insert or update on "${table.name}"
        for each row execute function ${table.name}_after();
      `;
      await trx.raw(query4);
    }
  })));
}
