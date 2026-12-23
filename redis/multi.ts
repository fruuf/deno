import { ChainableCommander, Cluster, Redis } from "npm:ioredis";

import { timeoutHandler } from "../error.ts";
import { getRedis, getRedisClient } from "./redis.ts";

/**
 * Normalizes key parts into a consistent format for Redis operations.
 */
export const normalizeKey = (...parts: (string[] | string)[]) =>
  parts
    .flat()
    .filter(Boolean)
    .map((part) => String(part).trim().toLowerCase())
    .join("/");

type Operation<
  Instance extends ChainableCommander | Redis | Cluster =
    | ChainableCommander
    | Redis
    | Cluster,
> = (
  instance: Instance,
  key: string,
) => ChainableCommander | Promise<unknown>;

/**
 * Executes a Redis operation as part of a batched multi/transaction.
 */
export async function multiOperation<Value>(
  clientName: string,
  key: string,
  operation: Operation,
  // deno-lint-ignore no-explicit-any
  parseValue: (rawValue: any) => Value = (value) => value as Value,
) {
  const redis = getRedisClient(clientName);
  const redisKey = redis.prefix ? `${redis.prefix}/${key}` : key;

  const result = await timeoutHandler(operation, 5000)(
    getRedis(clientName),
    redisKey,
  );

  return parseValue(result);
}

/**
 * Resets the database.
 */
export function rflushdb(clientName: string) {
  return multiOperation(clientName, "", (redis) => redis.flushdb(), Number);
}

/**
 * Decrements a key by 1 and returns the new value.
 */
export function rdecr(clientName: string, key: string) {
  return multiOperation(
    clientName,
    key,
    (redis, nextKey) => redis.decr(nextKey),
    Number,
  );
}

/**
 * Decrements a key by an integer and returns the new value.
 */
export function rdecrby(clientName: string, key: string, value: number) {
  return multiOperation(
    clientName,
    key,
    (redis, nextKey) => redis.decrby(nextKey, value),
    Number,
  );
}

/**
 * Deletes a key and returns if the key existed before deletion.
 */
export function rdel(clientName: string, key: string) {
  return multiOperation(
    clientName,
    key,
    (redis, nextKey) => redis.del(nextKey),
    Boolean,
  );
}

/**
 * Checks if a key exists.
 */
export function rexists(clientName: string, key: string) {
  return multiOperation(
    clientName,
    key,
    (redis, nextKey) => redis.exists(nextKey),
    Boolean,
  );
}

/**
 * Expires a key (milliseconds) and returns if the key exists.
 */
export function rexpire(
  clientName: string,
  key: string,
  duration: number,
) {
  return multiOperation(
    clientName,
    key,
    (redis, nextKey) => redis.pexpire(nextKey, duration),
    Boolean,
  );
}

/**
 * Gets the value of a key and returns null if the key does not exist.
 */
export function rget(
  clientName: string,
  key: string,
): Promise<string | null> {
  return multiOperation(
    clientName,
    key,
    (redis, nextKey) => redis.get(nextKey),
  );
}

/**
 * Increments a key by 1 and returns the new value.
 */
export function rincr(clientName: string, key: string) {
  return multiOperation(
    clientName,
    key,
    (redis, nextKey) => redis.incr(nextKey),
    Number,
  );
}

/**
 * Increments a key by an integer and returns the new value.
 */
export function rincrby(clientName: string, key: string, value: number) {
  return multiOperation(
    clientName,
    key,
    (redis, nextKey) => redis.incrby(nextKey, value),
    Number,
  );
}

/**
 * Increments a key by a float and returns the new value.
 */
export function rincrbyfloat(
  clientName: string,
  key: string,
  value: number,
) {
  return multiOperation(
    clientName,
    key,
    (redis, nextKey) => redis.incrbyfloat(nextKey, value),
    Number,
  );
}

/**
 * Searches for keys by pattern.
 */
export function rkeys(clientName: string, key: string) {
  return multiOperation(
    clientName,
    key,
    (redis, nextKey) => redis.keys(nextKey),
    (keys: string[]) => {
      const client = getRedisClient(clientName);
      return keys.map((key) => key.substring(client.prefix.length + 1));
    },
  );
}

/**
 * Sets a value to a key and returns if the value was written.
 */
export function rset(
  clientName: string,
  key: string,
  value: string | number,
) {
  return multiOperation(
    clientName,
    key,
    (redis, nextKey) => redis.set(nextKey, value),
    (result: string) => result === "OK",
  );
}

/**
 * Sets a value to a key that does not exist yet, expiring after the duration (milliseconds), and returns if the value was written.
 */
export function rsetnx(
  clientName: string,
  key: string,
  value: string | number,
  duration: number,
) {
  return multiOperation(
    clientName,
    key,
    (redis, nextKey) => redis.set(nextKey, value, "PX", duration, "NX"),
    (result: string | null) => result === "OK",
  );
}

// one script, so the check and the write cannot interleave with another client's claim
const COMPARE_SET = `
if redis.call("GET", KEYS[1]) ~= ARGV[1] then return 0 end
if ARGV[2] == nil then redis.call("DEL", KEYS[1]) else redis.call("SET", KEYS[1], ARGV[2]) end
return 1
`;

/**
 * Replaces the value of a key, or deletes the key when no value is given, only if it holds the expected value, and returns if it did.
 */
export function rcompareset(
  clientName: string,
  key: string,
  expected: string | number,
  value?: string | number,
) {
  return multiOperation(
    clientName,
    key,
    (redis, nextKey) =>
      value === undefined
        ? redis.eval(COMPARE_SET, 1, nextKey, expected)
        : redis.eval(COMPARE_SET, 1, nextKey, expected, value),
    (result: number) => result === 1,
  );
}

/**
 * Returns the expire time of a key (milliseconds, -1: no expire, -2: key does not exist).
 */
export function rttl(clientName: string, key: string) {
  return multiOperation(
    clientName,
    key,
    (redis, nextKey) => redis.pttl(nextKey),
    Number,
  );
}
