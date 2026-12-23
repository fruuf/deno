// deno-lint-ignore-file no-explicit-any
import { Transaction } from "../knex.ts";
import type { PgTable } from "./types.ts";

/**
 * Name of the transaction setting a table's before trigger reads, see
 * applyTriggers. One per table, so keeping one table leaves the others alone.
 * Postgres only takes a custom setting with a prefix and a dot
 */
export function keepUpdatedAtSetting(table: string) {
  return `keep_updated_at.${table}`;
}

/**
 * Keeps updated_at unchanged on the rows of a table that the transaction
 * updates from here on. For backfills that must not look like a change to
 * readers that order or poll by updated_at. Rows of another table that a
 * forwarded column cascades to are still touched, unless that table is kept as
 * well. Ends with the transaction, so it can't leak to the next user of the
 * connection.
 *
 * Does nothing, without an error, on a database whose triggers are older than
 * this helper: applySchema only writes the triggers again when the schema's
 * hash changes. So ship the first use in a service together with a schema
 * change of that service
 * @param trx - Knex transaction
 * @param table - Table whose updated_at is kept
 */
export async function keepUpdatedAt(trx: Transaction, table: PgTable<any>) {
  await trx.raw(`select set_config(?, 'on', true);`, [
    keepUpdatedAtSetting(table.name),
  ]);
}
