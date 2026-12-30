import { DatabaseSync } from "node:sqlite";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { createAuthClient } from "better-auth/client";
import { getMigrations } from "better-auth/db/migration";
import { organization } from "better-auth/plugins/organization";
import { expect, expectTypeOf, it, vi } from "vite-plus/test";
import { subscriptionClient } from "../src/subscription/client.js";
import { subscription, type TimezoneName } from "../src/subscription/index.js";

const URL_ = "http://localhost:3000";
const tiers = { Free: () => ({ limit: 15 }), Pro: () => ({ limit: 900, seats: 5 }) };
const providers = {
  stripe: { cancel: () => {} },
  paddle: { cancel: () => {} },
};
const past = new Date("2020-01-01");

const setup = (references: "user" | "organization" = "user") => {
  const db: Record<string, Record<string, unknown>[]> = Object.fromEntries(
    [
      "user",
      "session",
      "account",
      "verification",
      "organization",
      "member",
      "invitation",
      "subscription",
    ].map((model) => [model, []]),
  );
  const auth = betterAuth({
    baseURL: URL_,
    secret: "test-secret-test-secret-test-secret",
    database: memoryAdapter(db),
    emailAndPassword: { enabled: true },
    logger: { disabled: true },
    rateLimit: { enabled: false },
    plugins: [
      organization(),
      subscription({
        references,
        providers,
        timeZone: "America/Guayaquil",
        default: "Free",
        tiers,
      }),
    ],
  });
  const signUp = async (name: string) => {
    const { headers, response } = await auth.api.signUpEmail({
      body: { name, email: `${name}@example.com`, password: "password-1234" },
      returnHeaders: true,
    });
    const cookie = headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
    return { id: response.user.id, headers: new Headers({ cookie, origin: URL_ }) };
  };
  return { auth, db, signUp };
};

type Auth = ReturnType<typeof setup>["auth"];
type Tier = Auth["$Infer"]["Tier"];
const seats = (tier: Tier) => tier.match({ Free: () => 1, Pro: (pro) => pro.seats });

it("infers the tier, and match needs every case", () => {
  expectTypeOf<Tier["_tag"]>().toEqualTypeOf<"Free" | "Pro">();
  // @ts-expect-error Pro is missing
  void ((tier: Tier) => tier.match({ Free: () => 1 }));
  // @ts-expect-error not a tier
  void (() => subscription({ timeZone: "UTC", default: "Gold", tiers }));
  // @ts-expect-error a typo
  void (() => subscription({ timeZone: "Europe/Madird", default: "Free", tiers }));
  // @ts-expect-error an offset, which ignores daylight saving time
  void (() => subscription({ timeZone: "+02:00", default: "Free", tiers }));
  const timeZone = "Mars/Base" as TimezoneName;
  expect(() => subscription({ timeZone, default: "Free", tiers })).toThrow(RangeError);
});

it("counts the days in UTC without a `timeZone`, wherever the server is", async () => {
  vi.stubEnv("TZ", "Asia/Tokyo");
  try {
    const auth = betterAuth({
      baseURL: "http://localhost:3000",
      secret: "test-secret-test-secret-test-secret",
      database: new DatabaseSync(":memory:"),
      emailAndPassword: { enabled: true },
      plugins: [subscription({ default: "Free", tiers })],
    });
    await (await getMigrations(auth.options)).runMigrations();
    const { user } = await auth.api.signUpEmail({
      body: { name: "Ana", email: "ana@example.com", password: "password-1234" },
    });
    await auth.api.createSubscription({
      body: {
        referenceId: user.id,
        tier: "Pro",
        modality: "monthly",
        startsAt: new Date("2999-01-10T20:00:00Z"),
      },
    });
    const [row] = await auth.api.listSubscriptions({ query: { referenceId: user.id } });
    expect(row!.endsAt).toEqual(new Date("2999-02-10T00:00:00Z"));
  } finally {
    vi.unstubAllEnvs();
  }
});

it("gives the default without a row, and the stored tier with one", async () => {
  const { auth, signUp } = setup();
  const { id, headers } = await signUp("ana");
  const free = await auth.api.getSubscription({ headers });
  expect(free).toMatchObject({ referenceId: id, status: null, endsAt: null });
  expect(seats(free.tier)).toBe(1);

  await auth.api.createSubscription({
    body: { referenceId: id, tier: "Pro", modality: "monthly" },
  });
  const pro = await auth.api.getSubscription({ headers });
  expect(seats(pro.tier)).toBe(5);
  expect(pro.endsAt!.getTime()).toBeGreaterThan(Date.now());
  expect(pro.nextBillingDate).toEqual(pro.endsAt);
  await expect(
    auth.api.createSubscription({ body: { referenceId: id, tier: "Pro", modality: "monthly" } }),
  ).rejects.toMatchObject({ body: { code: "SUBSCRIPTION_EXISTS" } });
});

it("falls back once it ended with autorenew off, without writing", async () => {
  const { auth, db, signUp } = setup();
  const { id: referenceId, headers } = await signUp("ana");
  const tag = async () => (await auth.api.getSubscription({ headers })).tier._tag;
  await auth.api.createSubscription({
    body: { referenceId, tier: "Pro", modality: "yearly", endsAt: null, autorenew: false },
  });
  expect(db.subscription![0]!.endsAt).toBeNull();
  expect(await tag()).toBe("Pro");

  await auth.api.updateSubscription({ body: { referenceId, endsAt: past, autorenew: true } });
  expect(await tag()).toBe("Pro");
  await auth.api.cancelSubscription({ headers });
  expect(await tag()).toBe("Free");
  expect(db.subscription![0]).toMatchObject({ tier: "Pro", status: "Active", endsAt: past });
});

it("fails on a stored tier that is not configured", async () => {
  const { auth, db, signUp } = setup();
  const { id: referenceId, headers } = await signUp("ana");
  await auth.api.createSubscription({ body: { referenceId, tier: "Pro", modality: "monthly" } });
  for (const tier of ["Gold", "from"]) {
    db.subscription![0]!.tier = tier;
    await expect(auth.api.getSubscription({ headers })).rejects.toMatchObject({
      body: { code: "UNKNOWN_TIER" },
    });
  }
});

it("does not expose the writes over HTTP, nor reads without a session", async () => {
  const { auth, signUp } = setup();
  const { headers } = await signUp("ana");
  for (const path of ["list", "create", "update", "create-subscription", "update-subscription"]) {
    const request = new Request(`${URL_}/api/auth/subscription/${path}`, {
      method: "POST",
      headers,
    });
    expect((await auth.handler(request)).status).toBe(404);
  }
  expect((await auth.handler(new Request(`${URL_}/api/auth/subscription/get`))).status).toBe(401);
  await expect(
    auth.api.updateSubscription({ body: { referenceId: "nobody", tier: "Pro" } }),
  ).rejects.toMatchObject({ body: { code: "SUBSCRIPTION_NOT_FOUND" } });
});

it("belongs to the active organization, and only its owner cancels", async () => {
  const { auth, signUp } = setup("organization");
  const ana = await signUp("ana");
  const luis = await signUp("luis");
  await expect(auth.api.getSubscription({ headers: ana.headers })).rejects.toMatchObject({
    body: { code: "NO_ACTIVE_ORGANIZATION" },
  });
  const org = await auth.api.createOrganization({
    headers: ana.headers,
    body: { name: "Uno", slug: "uno" },
  });
  await auth.api.createSubscription({
    body: { referenceId: org.id, tier: "Pro", modality: "yearly" },
  });
  await auth.api.addMember({ body: { userId: luis.id, organizationId: org.id, role: "member" } });
  await auth.api.setActiveOrganization({ headers: luis.headers, body: { organizationId: org.id } });

  expect((await auth.api.getSubscription({ headers: luis.headers })).tier._tag).toBe("Pro");
  await expect(auth.api.cancelSubscription({ headers: luis.headers })).rejects.toMatchObject({
    body: { code: "SUBSCRIPTION_FORBIDDEN" },
  });
  await auth.api.cancelSubscription({ headers: ana.headers });
  expect((await auth.api.getSubscription({ headers: ana.headers })).autorenew).toBe(false);
});

it("rebuilds the tier and the dates in the client", async () => {
  const { auth, signUp } = setup();
  const { id: referenceId, headers } = await signUp("ana");
  await auth.api.createSubscription({ body: { referenceId, tier: "Pro", modality: "monthly" } });
  const client = createAuthClient({
    baseURL: URL_,
    plugins: [subscriptionClient({ tiers })],
    fetchOptions: { headers, customFetchImpl: (url, init) => auth.handler(new Request(url, init)) },
  });
  const { data } = await client.subscription.get();
  expect(seats(data!.tier)).toBe(5);
  expect(data!.endsAt).toBeInstanceOf(Date);
  expect((await client.subscription.cancel()).data).toEqual({ success: true });
  expect((await client.subscription.get()).data!.autorenew).toBe(false);
});

it("lists by date and by field, on a real database", async () => {
  const auth = betterAuth({
    baseURL: URL_,
    secret: "test-secret-test-secret-test-secret",
    database: new DatabaseSync(":memory:"),
    emailAndPassword: { enabled: true },
    logger: { disabled: true },
    plugins: [subscription({ timeZone: "UTC", default: "Free", tiers })],
  });
  await (await getMigrations(auth.options)).runMigrations();
  const add = async (name: string, end: string | null, autorenew = true) => {
    const { user } = await auth.api.signUpEmail({
      body: { name, email: `${name}@example.com`, password: "password-1234" },
    });
    const endsAt = end === null ? null : new Date(end);
    await auth.api.createSubscription({
      body: { referenceId: user.id, tier: "Pro", modality: "monthly", endsAt, autorenew },
    });
    return user.id;
  };
  const feb = await add("feb", "2026-02-01");
  const jan = await add("jan", "2026-01-01");
  const off = await add("off", "2026-01-15", false);
  const never = await add("never", null);

  type Query = NonNullable<Parameters<typeof auth.api.listSubscriptions>[0]>["query"];
  const list = async (query: Query = {}) =>
    (await auth.api.listSubscriptions({ query })).map((row) => row.referenceId);
  const before = new Date("2026-02-01");
  const after = new Date("2026-01-15");

  expect((await list()).sort()).toEqual([feb, jan, off, never].sort());
  // `before` leaves its date out and `after` includes it. One that never ends is in no range.
  expect(await list({ nextBillingDate: { before } })).toEqual([jan, off]);
  expect(await list({ endsAt: { after } })).toEqual([off, feb]);
  expect(await list({ endsAt: { after, before } })).toEqual([off]);
  expect(await list({ autorenew: true, nextBillingDate: { before } })).toEqual([jan]);
  expect(await list({ endsAt: { after: new Date(0) }, limit: 1, offset: 1 })).toEqual([off]);
  expect(await list({ referenceId: feb, tier: "Pro", status: "Active" })).toEqual([feb]);
  expect(await list({ tier: "Free" })).toEqual([]);
  const [row] = await auth.api.listSubscriptions({ query: { referenceId: jan } });
  expect(row).toMatchObject({ tier: "Pro", autorenew: true, endsAt: new Date("2026-01-01") });
  // @ts-expect-error not a tier
  await expect(list({ tier: "Gold" })).rejects.toMatchObject({ statusCode: 400 });
});

it("keeps the id at the provider, and finds the owner by it", async () => {
  const { auth, signUp } = setup();
  const { id: referenceId, headers } = await signUp("ana");
  const externalId = async () => (await auth.api.getSubscription({ headers })).externalId;
  expect(await externalId()).toBeNull();

  await auth.api.createSubscription({
    body: {
      referenceId,
      externalId: "sub_1",
      paymentProvider: "stripe",
      tier: "Pro",
      modality: "monthly",
    },
  });
  expect(await externalId()).toBe("sub_1");
  await auth.api.updateSubscription({ body: { referenceId, status: "ActionRequired" } });
  expect(await externalId()).toBe("sub_1");

  const find = (id: string) => auth.api.listSubscriptions({ query: { externalId: id } });
  expect(await find("sub_1")).toMatchObject([{ referenceId }]);
  await auth.api.updateSubscription({ body: { referenceId, externalId: "sub_2" } });
  expect(await find("sub_1")).toEqual([]);
  await auth.api.updateSubscription({
    body: { referenceId, externalId: null, paymentProvider: null },
  });
  expect(await externalId()).toBeNull();
});

it("records the payment provider", async () => {
  const { auth, signUp } = setup();
  const { id: referenceId, headers } = await signUp("ana");
  const provider = async () => (await auth.api.getSubscription({ headers })).paymentProvider;
  expect(await provider()).toBeNull();

  await auth.api.createSubscription({
    body: {
      referenceId,
      externalId: "1",
      paymentProvider: "Stripe" as "stripe",
      tier: "Pro",
      modality: "monthly",
    },
  });
  expect(await provider()).toBe("stripe");
  const find = (paymentProvider: "stripe" | "paddle") =>
    auth.api.listSubscriptions({ query: { paymentProvider, externalId: "1" } });
  expect(await find("stripe")).toMatchObject([{ referenceId, paymentProvider: "stripe" }]);
  expect(await find("paddle")).toEqual([]);
  expect(await find("Stripe" as "stripe")).toHaveLength(1);
  await auth.api.updateSubscription({
    body: { referenceId, paymentProvider: "PADDLE" as "paddle" },
  });
  expect(await provider()).toBe("paddle");
  await auth.api.updateSubscription({ body: { referenceId, status: "Active" } });
  expect(await provider()).toBe("paddle");
  await auth.api.updateSubscription({
    body: { referenceId, externalId: null, paymentProvider: null },
  });
  expect(await provider()).toBeNull();
});

it("keeps the provider in lowercase in the hooks, and in what they return", async () => {
  const seen: unknown[] = [];
  const auth = betterAuth({
    baseURL: URL_,
    secret: "test-secret-test-secret-test-secret",
    database: new DatabaseSync(":memory:"),
    emailAndPassword: { enabled: true },
    logger: { disabled: true },
    plugins: [
      subscription({
        timeZone: "UTC",
        default: "Free",
        tiers,
        providers: { stripe: { cancel: false }, PagoPlux: { cancel: false } },
        hooks: {
          beforeCreate: ({ subscription }) => {
            seen.push(subscription.paymentProvider);
            return { data: { paymentProvider: "PagoPlux" } };
          },
          afterCreate: ({ subscription }) => void seen.push(subscription.paymentProvider),
        },
      }),
    ],
  });
  await (await getMigrations(auth.options)).runMigrations();
  const { user } = await auth.api.signUpEmail({
    body: { name: "Ana", email: "ana@example.com", password: "password-1234" },
  });
  await auth.api.createSubscription({
    body: {
      referenceId: user.id,
      paymentProvider: "Stripe" as "stripe",
      tier: "Pro",
      modality: "monthly",
    },
  });
  expect(seen).toEqual(["stripe", "pagoplux"]);
});
