import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  asSecondaryStorage,
  expiredSessionCleanup,
} from "../../src/adapter/secondaryStorage/DurableObject.js";
import { defineTiers } from "../../src/subscription/index.js";
import { tiers, type Auth } from "./_worker.js";

const { AUTH } = env as unknown as { AUTH: DurableObjectNamespace<Auth> };
const freshObject = () => AUTH.getByName(crypto.randomUUID());

type Storage = ReturnType<typeof asSecondaryStorage>;
const withStorage = (use: (storage: Storage, state: DurableObjectState) => void) =>
  runInDurableObject(freshObject(), (_, state) => use(asSecondaryStorage(state.storage), state));

// Far ahead: an alarm set in the past of the real clock runs right away.
const start = Temporal.Instant.from("2100-01-01T12:00:00Z");
let now = start;
const later = (seconds: number) => {
  now = now.add({ seconds });
};
const stored = (state: DurableObjectState) => [...state.storage.kv.list()].length;

describe("secondary storage", () => {
  beforeEach(() => {
    now = start;
    vi.spyOn(Temporal.Now, "instant").mockImplementation(() => now);
  });
  afterEach(() => void vi.restoreAllMocks());

  it("returns null for a missing key and keeps a value without ttl", () =>
    withStorage((s) => {
      expect(s.get("a")).toBeNull();
      s.set("a", "1");
      later(10 * 365 * 24 * 60 * 60);
      expect(s.get("a")).toBe("1");
      s.delete("a");
      expect(s.get("a")).toBeNull();
    }));

  it("expires a value exactly at its ttl and frees it on read", () =>
    withStorage((s, state) => {
      s.set("session", "x", 60);
      later(59);
      expect(s.get("session")).toBe("x");
      later(1);
      expect(s.get("session")).toBeNull();
      expect(stored(state)).toBe(0);
    }));

  it("replaces the ttl when a key is set again", () =>
    withStorage((s) => {
      s.set("session", "old", 60);
      later(30);
      s.set("session", "new", 60);
      later(45);
      expect(s.get("session")).toBe("new");
    }));

  it("keeps a value forever with a ttl of 0, and never returns one with a negative ttl", () =>
    withStorage((s) => {
      s.set("a", "1", 0);
      later(10 * 365 * 24 * 60 * 60);
      expect(s.get("a")).toBe("1");
      s.set("a", "2", -1);
      expect(s.get("a")).toBeNull();
    }));

  it("consumes a value once, and never an expired one", () =>
    withStorage((s) => {
      s.set("otp", "123456", 60);
      expect(s.getAndDelete("otp")).toBe("123456");
      expect(s.getAndDelete("otp")).toBeNull();
      s.set("otp", "654321", 60);
      later(60);
      expect(s.getAndDelete("otp")).toBeNull();
    }));

  it("counts in a fixed window that later increments do not extend", () =>
    withStorage((s) => {
      expect(s.increment("ip", 60)).toBe(1);
      later(40);
      expect(s.increment("ip", 60)).toBe(2);
      expect(s.get("ip")).toBe("2");
      later(20);
      expect(s.increment("ip", 60)).toBe(1);
    }));

  it("starts a new window on a value that is not a counter", () =>
    withStorage((s) => {
      s.set("ip", "{}");
      expect(s.increment("ip", 60)).toBe(1);
      expect(s.increment("ip", 60)).toBe(2);
      later(60);
      expect(s.increment("ip", 60)).toBe(1);
    }));

  it("cleans up only expired records in the daily alarm, across batches, and reschedules", async () => {
    const stub = freshObject();
    await runInDurableObject(stub, (_, { storage }) => {
      const s = asSecondaryStorage(storage);
      storage.kv.put("other", "untouched");
      for (let n = 0; n < 1100; n++) s.set(`k${n}`, "x", n % 2 ? 60 : 600);
    });

    later(60);
    expect(await runDurableObjectAlarm(stub)).toBe(true);

    await runInDurableObject(stub, async (_, state) => {
      expect(stored(state)).toBe(551);
      expect(state.storage.kv.get("other")).toBe("untouched");
      expect(await state.storage.getAlarm()).toBe(now.add({ hours: 24 }).epochMilliseconds);
    });
  });
});

it("reads old records without an expiry, and keeps prefixes apart", () =>
  runInDurableObject(freshObject(), (_, { storage }) => {
    const prefix = "data:";
    storage.kv.put("data:old", { value: "x", expiresAt: null });
    storage.kv.put("data:gone", { value: "x", expiresAt: 0 });
    expect(expiredSessionCleanup(storage)).toEqual({ deleted: 0 });
    expect(expiredSessionCleanup(storage, { prefix })).toEqual({ deleted: 1 });
    expect(asSecondaryStorage(storage, { prefix }).get("old")).toBe("x");
    expect(asSecondaryStorage(storage).get("old")).toBeNull();
  }));

it("runs organizations and subscriptions over RPC", { timeout: 30_000 }, async () => {
  const stub = freshObject();
  using auth = await stub.auth();
  const response = await stub.fetch("http://localhost/api/auth/sign-up/email", {
    method: "POST",
    headers: { "content-type": "application/json", origin: "http://localhost" },
    body: JSON.stringify({ name: "Ana", email: "ana@example.com", password: "password-1234" }),
  });
  expect(response.status).toBe(200);
  const cookie = response.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  const headers = new Headers({ cookie });

  const org = await auth.createOrganization({ headers, body: { name: "Productora Ñandú" } });
  expect(org.slug).toBe("productora-nandu");
  await auth.createSubscription({
    body: { referenceId: org.id, tier: "Pro", modality: "monthly" },
  });

  // A tier has methods, so it cannot cross RPC. If this fails, it can now: simplify the docs.
  await expect((async () => await auth.getSubscription({ headers }))()).rejects.toThrow();

  const plain = await stub.subscription(headers);
  expect(plain.endsAt).toBeInstanceOf(Date);
  const tier = defineTiers(tiers)(plain.tier)!;
  expect(tier.match({ Free: () => 1, Pro: (pro) => pro.seats })).toBe(5);
});
