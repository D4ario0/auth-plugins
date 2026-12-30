import type { DurableObjectStorage } from "@cloudflare/workers-types";
import type { SecondaryStorage } from "better-auth";

export type DurableObjectSecondaryStorageOptions = {
  /** Goes before every key, to keep them apart from yours. Default `"auth:"`. */
  prefix?: string;
};

const PREFIX = "auth:";

/** `expiresAt` in epoch milliseconds. `null` or `Infinity` never expires. */
type StoredValue = { value: string; expiresAt: number | null };

const isLive = (record: StoredValue | undefined): record is StoredValue =>
  record !== undefined && (record.expiresAt ?? Infinity) > Temporal.Now.instant().epochMilliseconds;

/** `ttl` in seconds. Missing or 0 never expires. */
const expiry = (ttl?: number) =>
  ttl ? Temporal.Now.instant().add({ seconds: ttl }).epochMilliseconds : Infinity;

/** Better Auth's `secondaryStorage` on the object's own key-value store. */
export const asSecondaryStorage = (
  storage: DurableObjectStorage,
  { prefix = PREFIX }: DurableObjectSecondaryStorageOptions = {},
) => {
  const { kv } = storage;
  return {
    get(key: string): string | null {
      const record = kv.get<StoredValue>(prefix + key);
      if (isLive(record)) return record.value;
      if (record) kv.delete(prefix + key);
      return null;
    },
    set(key: string, value: string, ttl?: number): void {
      kv.put(prefix + key, { value, expiresAt: expiry(ttl) } satisfies StoredValue);
    },
    delete(key: string): void {
      kv.delete(prefix + key);
    },
    getAndDelete(key: string): string | null {
      return storage.transactionSync(() => {
        const record = kv.get<StoredValue>(prefix + key);
        kv.delete(prefix + key);
        return isLive(record) ? record.value : null;
      });
    },
    /**
     * A fixed window: only the first increment sets the `ttl`. A value that is not a counter is
     * replaced by a new one, so the limit still applies.
     */
    increment(key: string, ttl: number): number {
      return storage.transactionSync(() => {
        const record = kv.get<StoredValue>(prefix + key);
        const current =
          isLive(record) && /^\d+$/.test(record.value)
            ? { count: Number(record.value), expiresAt: record.expiresAt }
            : { count: 0, expiresAt: expiry(ttl) };
        const next = current.count + 1;
        kv.put(prefix + key, {
          value: String(next),
          expiresAt: current.expiresAt,
        } satisfies StoredValue);
        return next;
      });
    },
  } satisfies SecondaryStorage;
};

/**
 * Deletes the expired sessions, codes and counters nobody read again. Call it from the object's
 * alarm, with the same `prefix`.
 */
export const expiredSessionCleanup = (
  { kv }: DurableObjectStorage,
  { prefix = PREFIX }: DurableObjectSecondaryStorageOptions = {},
) => {
  let deleted = 0;
  for (const [key, record] of kv.list<StoredValue>({ prefix })) {
    if (isLive(record)) continue;
    kv.delete(key);
    deleted++;
  }
  return { deleted };
};
