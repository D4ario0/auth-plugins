import { DatabaseSync } from "node:sqlite";
import { betterAuth } from "better-auth";
import { APIError } from "better-auth/api";
import { createAuthClient } from "better-auth/client";
import { getMigrations } from "better-auth/db/migration";
import { expect, expectTypeOf, it, vi } from "vite-plus/test";
import * as z from "zod";
import { subscriptionClient } from "../src/subscription/client.js";
import { subscription, type SubscriptionSchema } from "../src/subscription/index.js";

const baseURL = "http://localhost:3000";
const tiers = { Free: () => ({ limit: 15 }), Pro: () => ({ limit: 900 }) };
const schema = {
  subscription: {
    modelName: "plans",
    fields: { referenceId: "owner_id" },
    additionalFields: {
      seats: { type: "number", validator: { input: z.number().min(1) } },
      customerId: { type: "string", required: false },
      channel: { type: ["web", "sales"], defaultValue: "web" },
      note: { type: "string", required: false, returned: false, input: false },
      signedAt: { type: "date", required: false },
    },
  },
} as const satisfies SubscriptionSchema<any>;

const calls: string[] = [];
const refuse = { create: false, cancel: false };

const setup = async () => {
  calls.length = 0;
  const db = new DatabaseSync(":memory:");
  const auth = betterAuth({
    baseURL,
    secret: "test-secret-test-secret-test-secret",
    database: db,
    emailAndPassword: { enabled: true },
    logger: { disabled: true },
    plugins: [
      subscription({
        timeZone: "UTC",
        default: "Free",
        tiers,
        schema,
        providers: {
          stripe: { cancel: ({ externalId }) => void calls.push(`provider ${externalId}`) },
        },
        hooks: {
          beforeCreate: ({ subscription }) => {
            calls.push("beforeCreate");
            if (refuse.create) throw new APIError("FORBIDDEN", { message: "no" });
            return { data: { note: `for ${subscription.seats}` } };
          },
          afterCreate: async ({ subscription }) =>
            void calls.push(`afterCreate ${subscription.note}`),
          beforeUpdate: ({ subscription, changes }) => {
            calls.push(`beforeUpdate ${subscription.seats} ${changes.seats}`);
            if (changes.seats === 7) return { data: { seats: 8 } };
          },
          afterUpdate: ({ subscription, previous }) =>
            void calls.push(`afterUpdate ${previous.seats} ${subscription.seats}`),
          beforeCancel: ({ subscription, user }) => {
            calls.push(`beforeCancel ${subscription.externalId} ${user.email}`);
            if (refuse.cancel) throw new Error("provider down");
          },
          afterCancel: ({ subscription }) =>
            void calls.push(`afterCancel ${subscription.autorenew}`),
        },
      }),
    ],
  });
  await (await getMigrations(auth.options)).runMigrations();
  const { headers: sent, response } = await auth.api.signUpEmail({
    body: { name: "Ana", email: "ana@example.com", password: "password-1234" },
    returnHeaders: true,
  });
  const cookie = sent
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  const headers = new Headers({ cookie, origin: baseURL });
  return { auth, db, headers, referenceId: response.user.id };
};

type Auth = Awaited<ReturnType<typeof setup>>["auth"];

it("types the columns of the app", () => {
  type Sub = Auth["$Infer"]["Subscription"];
  expectTypeOf<Sub["seats"]>().toEqualTypeOf<number | null>();
  expectTypeOf<Sub["channel"]>().toEqualTypeOf<"web" | "sales" | null>();
  expectTypeOf<Sub>().not.toHaveProperty("note");
  type Row = Auth["$Infer"]["SubscriptionRow"];
  expectTypeOf<Row["seats"]>().toEqualTypeOf<number>();
  expectTypeOf<Row["note"]>().toEqualTypeOf<string | null>();
  expectTypeOf<Auth["$Infer"]["Tier"]["_tag"]>().toEqualTypeOf<"Free" | "Pro">();

  const base = { referenceId: "a", tier: "Pro", modality: "monthly" } as const;
  void ((auth: Auth) => [
    auth.api.createSubscription({ body: { ...base, seats: 1 } }),
    // @ts-expect-error seats is required
    auth.api.createSubscription({ body: base }),
    // @ts-expect-error not a channel
    auth.api.createSubscription({ body: { ...base, seats: 1, channel: "tv" } }),
    auth.api.updateSubscription({ body: { referenceId: "a", customerId: null } }),
    // @ts-expect-error seats is never null
    auth.api.updateSubscription({ body: { referenceId: "a", seats: null } }),
    subscription({
      timeZone: "UTC",
      default: "Free",
      tiers,
      // @ts-expect-error the name of one of ours
      schema: { subscription: { additionalFields: { tier: { type: "number" } } } },
    }),
  ]);
});

it("stores, checks, filters and returns them", async () => {
  const { auth, db, headers, referenceId } = await setup();
  expect(await auth.api.getSubscription({ headers })).toMatchObject({ seats: null, channel: null });

  const base = { referenceId, tier: "Pro", modality: "monthly" } as const;
  const create = (body: object) =>
    auth.api.createSubscription({ body: { ...base, ...body } as never });
  await expect(create({})).rejects.toMatchObject({ statusCode: 400 });
  await expect(create({ seats: "3" })).rejects.toMatchObject({ statusCode: 400 });
  await expect(create({ seats: 0 })).rejects.toMatchObject({ statusCode: 400 });

  const signedAt = new Date("2026-01-02");
  await auth.api.createSubscription({ body: { ...base, seats: 3, customerId: "cus_1", signedAt } });
  const sub = await auth.api.getSubscription({ headers });
  expect(sub).toMatchObject({ seats: 3, customerId: "cus_1", channel: "web", signedAt });
  expect(sub).not.toHaveProperty("note");
  expect(db.prepare("select owner_id, note from plans").get()).toMatchObject({
    owner_id: referenceId,
    note: "for 3",
  });

  const list = (query: object) => auth.api.listSubscriptions({ query });
  expect(await list({ customerId: "cus_1" })).toMatchObject([{ seats: 3, note: "for 3" }]);
  expect(await list({ seats: 4 })).toEqual([]);
  await auth.api.updateSubscription({ body: { referenceId, customerId: null } });
  expect(await auth.api.getSubscription({ headers })).toMatchObject({
    customerId: null,
    seats: 3,
    channel: "web",
  });
  await expect(
    auth.api.updateSubscription({ body: { referenceId, seats: 0 } }),
  ).rejects.toMatchObject({ statusCode: 400 });
});

it("runs the hooks around each write", async () => {
  const { auth, headers, referenceId } = await setup();
  const body = {
    referenceId,
    externalId: "sub_1",
    paymentProvider: "stripe",
    tier: "Pro",
    modality: "monthly",
    seats: 3,
  } as const;
  refuse.create = true;
  await expect(auth.api.createSubscription({ body })).rejects.toMatchObject({ statusCode: 403 });
  refuse.create = false;
  expect(await auth.api.listSubscriptions()).toEqual([]);

  calls.length = 0;
  await auth.api.createSubscription({ body });
  await auth.api.updateSubscription({ body: { referenceId, seats: 7 } });
  expect(calls).toEqual([
    "beforeCreate",
    "afterCreate for 3",
    "beforeUpdate 3 7",
    "afterUpdate 3 8",
  ]);

  calls.length = 0;
  refuse.cancel = true;
  await expect(auth.api.cancelSubscription({ headers })).rejects.toThrow("provider down");
  expect((await auth.api.getSubscription({ headers })).autorenew).toBe(true);
  refuse.cancel = false;
  await auth.api.cancelSubscription({ headers });
  await auth.api.cancelSubscription({ headers }); // off already: the hooks do not run again
  const before = "beforeCancel sub_1 ana@example.com";
  expect(calls).toEqual([before, before, "provider sub_1", "afterCancel false"]);
});

it("gives them to the client", async () => {
  const { auth, headers, referenceId } = await setup();
  const signedAt = new Date("2026-01-02");
  await auth.api.createSubscription({
    body: { referenceId, tier: "Pro", modality: "monthly", seats: 3, signedAt },
  });
  const client = createAuthClient({
    baseURL,
    plugins: [subscriptionClient({ tiers, schema })],
    fetchOptions: {
      headers,
      customFetchImpl: vi.fn((url, init) => auth.handler(new Request(url, init))),
    },
  });
  const { data } = await client.subscription.get();
  expectTypeOf(data!.seats).toEqualTypeOf<number | null>();
  expect(data).toMatchObject({ seats: 3, signedAt });
  expect(data).not.toHaveProperty("note");
});

it("gives the hooks the context of the call", async () => {
  const seen: unknown[] = [];
  const auth = betterAuth({
    baseURL,
    secret: "test-secret-test-secret-test-secret",
    database: new DatabaseSync(":memory:"),
    emailAndPassword: { enabled: true },
    logger: { disabled: true },
    plugins: [
      subscription({
        timeZone: "UTC",
        default: "Free",
        tiers,
        hooks: {
          beforeCreate: async (_, ctx) => {
            seen.push(
              await ctx.context.adapter.count({ model: "user" }),
              ctx.headers?.get("x-from"),
            );
          },
          afterCreate: async (_, ctx) => {
            seen.push(await ctx.context.adapter.count({ model: "subscription" }));
          },
          beforeUpdate: (_, ctx) => void seen.push(ctx.headers?.get("x-from")),
          afterUpdate: (_, ctx) => void seen.push(typeof ctx.context.adapter.findOne),
          beforeCancel: ({ user }, ctx) => void seen.push(ctx.context.session?.user.id === user.id),
          afterCancel: (_, ctx) => void seen.push(ctx.headers?.has("cookie")),
        },
      }),
    ],
  });
  await (await getMigrations(auth.options)).runMigrations();
  const { headers: sent, response } = await auth.api.signUpEmail({
    body: { name: "Ana", email: "ana@example.com", password: "password-1234" },
    returnHeaders: true,
  });
  const referenceId = response.user.id;
  await auth.api.createSubscription({
    body: { referenceId, tier: "Pro", modality: "monthly" },
    headers: new Headers({ "x-from": "admin" }),
  });
  await auth.api.updateSubscription({ body: { referenceId, status: "Active" } });
  const cookie = sent
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  await auth.api.cancelSubscription({ headers: new Headers({ cookie }) });
  expect(seen).toEqual([1, "admin", 1, undefined, "function", true, true]);
});
