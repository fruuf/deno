import { whereSql } from "./query.ts";
import type { Index } from "./types.ts";
import { hash } from "./utils.ts";

function hashWhere(where: Record<string, unknown>) {
  return hash(
    Object.entries(where)
      .map(([key, value]) => ({ key, value }))
      .sort((a, b) => a.key.localeCompare(b.key)),
  );
}

/**
 * Generates a hash for an index definition.
 */
export function hashIndex(index: Index) {
  // A condition without a binding (`{ column: null }`) was once left out of
  // the index: it was created over every row under the name of this hash.
  // Such an index gets another hash, so the next apply creates it with its
  // condition and drops the one without. Every other index keeps its name.
  const where = whereSql(index.table, index.where);
  const unbound = where.sql.length > 0 && where.bindings.length === 0;
  return hash({
    type: index.type,
    table: index.table,
    columns: index.columns,
    where: hashWhere(index.where),
    orders: index.type === "sort" ? index.orders : [],
    ...(unbound ? { unbound: true } : {}),
  });
}
