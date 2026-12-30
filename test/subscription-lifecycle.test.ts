import { DatabaseSync } from "node:sqlite";
import { betterAuth } from "better-auth";
import { createAuthClient } from "better-auth/client";
import { getMigrations } from "better-auth/db/migration";
import { organization as vanilla } from "better-auth/plugins/organization";
import { describe, expect, it } from "vite-plus/test";
import { organization } from "../src/organization/index.js";
import { subscriptionClient } from "../src/subscription/client.js";
import {
  subscription,
  type PaymentProvider,
  type SubscriptionHooks,
} from "../src/subscription/index.js";

const ours = organization as unknown as typeof vanilla;
const baseURL = "http://localhost:3000";
const tiers = { Free: () => ({}), Pro: () => ({}) };
const soon = new Date(Date.now() + 864e5);

const setup = async (
  references: "user" | "organization",
  hooks: SubscriptionHooks = {},
  organizations: typeof vanilla = ours,
  providers: Record<string, PaymentProvider<typeof tiers>> = {},
) => {
  const db = new DatabaseSync(":memory:");
  const auth = betterAuth({
    baseURL,
    secret: "test-secret-test-secret-test-secret",
    database: db,
    emailAndPassword: { enabled: true },
    user: { deleteUser: { enabled: true } },
    logger: { disabled: true },
    rateLimit: { enabled: false },
    plugins: [
      organizations(),
      subscription({ references, timeZone: "UTC", default: "Free", tiers, hooks, providers }),
    ],
  });
  await (await getMigrations(auth.options)).runMigrations();
  const signUp = async (name: string) => {
    const { headers, response } = await auth.api.signUpEmail({
      body: { name, email: `${name}@example.com`, password: "password-1234" },
      returnHeaders: true,
    });
    const cookie = headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
    return { id: response.user.id, headers: new Headers({ cookie, origin: baseURL }) };
  };
  const count = (table: string) =>
    (db.prepare(`select count(*) as n from "${table}"`).get() as { n: number }).n;
  const pro = (referenceId: string, more: object = {}) =>
    auth.api.createSubscription({
      body: { referenceId, tier: "Pro", modality: "monthly", endsAt: soon, ...more },
    });
  return { auth, signUp, count, pro };
};
const code = (value: string) => ({ body: { code: value } });

describe("deleting the owner", () => {
  it("refuses a user whose subscription renews, and leaves everything in place", async () => {
    const { auth, signUp, count, pro } = await setup("user");
    const ana = await signUp("ana");
    await pro(ana.id);
    const remove = () =>
      auth.api.deleteUser({ headers: ana.headers, body: { password: "password-1234" } });
    await expect(remove()).rejects.toMatchObject(code("SUBSCRIPTION_RENEWS"));
    expect(["user", "account", "session", "subscription"].map(count)).toEqual([1, 1, 1, 1]);

    await auth.api.cancelSubscription({ headers: ana.headers });
    await remove();
    expect(["user", "account", "subscription"].map(count)).toEqual([0, 0, 0]);
  });

  it("lets go of a user without one, or on the default tier", async () => {
    const { auth, signUp, count, pro } = await setup("user");
    const [ana, luis] = [await signUp("ana"), await signUp("luis")];
    await pro(luis.id, { tier: "Free" });
    for (const { headers } of [ana, luis])
      await auth.api.deleteUser({ headers, body: { password: "password-1234" } });
    expect(count("user")).toBe(0);
  });

  it.each([
    ["ours", ours],
    ["the vanilla one", vanilla],
  ])("refuses an organization whose subscription renews, with %s", async (_, plugin) => {
    const { auth, signUp, count, pro } = await setup("organization", {}, plugin);
    const [ana, eva] = [await signUp("ana"), await signUp("eva")];
    const { id: organizationId } = await auth.api.createOrganization({
      headers: ana.headers,
      body: { name: "Uno", slug: "uno" },
    });
    await pro(organizationId);
    const remove = ({ headers }: typeof ana) =>
      auth.api.deleteOrganization({ headers, body: { organizationId } });
    await expect(remove(ana)).rejects.toMatchObject(code("SUBSCRIPTION_RENEWS"));
    // A stranger does not learn that there is a subscription.
    await expect(remove(eva)).rejects.not.toMatchObject(code("SUBSCRIPTION_RENEWS"));
    const response = await auth.handler(
      new Request(`${baseURL}/api/auth/organization/delete`, {
        method: "POST",
        headers: { ...Object.fromEntries(ana.headers), "content-type": "application/json" },
        body: JSON.stringify({ organizationId }),
      }),
    );
    expect(response.status).toBe(400);
    expect(count("organization")).toBe(1);

    await auth.api.cancelSubscription({ headers: ana.headers });
    await remove(ana);
    expect([count("organization"), count("subscription")]).toEqual([0, 0]);
  });
});

describe("resuming", () => {
  it("tells the provider, and stays as it was when that fails", async () => {
    const calls: string[] = [];
    let down = true;
    const call = (name: string) => (event: { externalId: string }) => {
      calls.push(`${name} ${event.externalId}`);
      if (down) throw new Error("provider down");
    };
    const { auth, signUp, pro } = await setup(
      "user",
      {
        beforeCancel: ({ user }) => void calls.push(`before ${user.name}`),
        afterResume: ({ subscription }) => void calls.push(`after ${subscription.autorenew}`),
      },
      ours,
      {
        Stripe: { cancel: call("cancel"), resume: call("resume") },
        paddle: { cancel: call("wrong one") },
      },
    );
    const { id, headers } = await signUp("ana");
    await expect(auth.api.resumeSubscription({ headers })).rejects.toMatchObject(
      code("SUBSCRIPTION_NOT_FOUND"),
    );
    await pro(id, { externalId: "sub_1", paymentProvider: "stripe" });
    const renews = async () => (await auth.api.getSubscription({ headers })).autorenew;

    await expect(auth.api.cancelSubscription({ headers })).rejects.toThrow("provider down");
    expect(await renews()).toBe(true);
    down = false;
    await auth.api.cancelSubscription({ headers });
    expect(await renews()).toBe(false);
    down = true;
    await expect(auth.api.resumeSubscription({ headers })).rejects.toThrow("provider down");
    expect(await renews()).toBe(false);
    down = false;

    const client = createAuthClient({
      baseURL,
      plugins: [subscriptionClient({ tiers })],
      fetchOptions: {
        headers,
        customFetchImpl: (url, init) => auth.handler(new Request(url, init)),
      },
    });
    expect((await client.subscription.resume()).data).toEqual({ success: true });
    expect(await renews()).toBe(true);
    await auth.api.resumeSubscription({ headers }); // on already: nobody is called again
    expect(calls).toEqual([
      "before ana",
      "cancel sub_1",
      "before ana",
      "cancel sub_1",
      "resume sub_1",
      "resume sub_1",
      "after true",
    ]);
  });

  it("refuses when nobody would charge them, or it has ended", async () => {
    const { auth, signUp, pro } = await setup("user", {}, ours, {
      paddle: { cancel: () => {} },
      pagoplux: { cancel: false },
    });
    const { id: referenceId, headers } = await signUp("ana");
    const resume = () => auth.api.resumeSubscription({ headers });
    const update = (body: object) =>
      auth.api.updateSubscription({ body: { referenceId, autorenew: false, ...body } });
    await pro(referenceId, { autorenew: false });
    await expect(resume()).rejects.toMatchObject(code("RESUME_NOT_SUPPORTED"));
    // The app charges this one, so it will charge them again.
    await update({ paymentProvider: "pagoplux" });
    await resume();
    await update({ paymentProvider: "paddle", externalId: "1" });
    await expect(resume()).rejects.toMatchObject(code("RESUME_NOT_SUPPORTED"));
    await update({ paymentProvider: null, externalId: null, status: "Cancelled" });
    await expect(resume()).rejects.toMatchObject(code("SUBSCRIPTION_ENDED"));
    await update({ status: "Active", endsAt: new Date(0) });
    await expect(resume()).rejects.toMatchObject(code("SUBSCRIPTION_ENDED"));
  });

  it("gives the provider the tier, to do nothing on the free one", async () => {
    const calls: string[] = [];
    const { auth, signUp, pro } = await setup("user", {}, ours, {
      stripe: {
        cancel: ({ externalId, tier }) =>
          tier.match({
            Free: () => undefined,
            Pro: () => calls.push(`cancel ${externalId}`),
          }),
        resume: ({ tier }) => void calls.push(`resume ${tier._tag}`),
      },
    });
    const at = { externalId: "sub_1", paymentProvider: "stripe" };
    const [ana, luis] = [await signUp("ana"), await signUp("luis")];
    await pro(ana.id, { ...at, tier: "Free" });
    await pro(luis.id, at);
    await auth.api.cancelSubscription({ headers: ana.headers });
    expect(calls).toEqual([]);
    expect((await auth.api.getSubscription({ headers: ana.headers })).autorenew).toBe(false);
    await auth.api.cancelSubscription({ headers: luis.headers });
    await auth.api.resumeSubscription({ headers: luis.headers });
    expect(calls).toEqual(["cancel sub_1", "resume Pro"]);

    void (() =>
      subscription({
        timeZone: "UTC",
        default: "Free",
        tiers,
        providers: {
          // @ts-expect-error Pro is missing
          stripe: { cancel: ({ tier }) => tier.match({ Free: () => 1 }) },
        },
      }));
  });

  it("does not store what it could not cancel", async () => {
    const { auth, signUp, count, pro } = await setup("user", {}, ours, {
      stripe: { cancel: () => {} },
    });
    const { id: referenceId, headers } = await signUp("ana");
    const invalid = code("INVALID_PROVIDER");
    for (const more of [
      { externalId: "1" },
      { paymentProvider: "stripe" },
      { externalId: "1", paymentProvider: "paddle" },
    ])
      await expect(pro(referenceId, more)).rejects.toMatchObject(invalid);
    expect(count("subscription")).toBe(0);

    await pro(referenceId, { externalId: "1", paymentProvider: "stripe" });
    const update = (body: object) =>
      auth.api.updateSubscription({ body: { referenceId, ...body } });
    await expect(update({ paymentProvider: "paddle" })).rejects.toMatchObject(invalid);
    await expect(update({ externalId: null })).rejects.toMatchObject(invalid);
    await update({ externalId: "2" });
    expect(await auth.api.getSubscription({ headers })).toMatchObject({ externalId: "2" });
  });

  it("types the names of the providers", () => {
    const auth = () =>
      betterAuth({
        plugins: [
          subscription({
            timeZone: "UTC",
            default: "Free",
            tiers,
            providers: { stripe: { cancel: ({ externalId }) => externalId.length } },
          }),
        ],
      });
    const body = { referenceId: "a", tier: "Pro", modality: "monthly", externalId: "1" } as const;
    void ((api: ReturnType<typeof auth>["api"]) => [
      api.createSubscription({ body: { ...body, paymentProvider: "stripe" } }),
      // @ts-expect-error not one of the providers
      api.createSubscription({ body: { ...body, paymentProvider: "paddle" } }),
    ]);
    const options = { timeZone: "UTC", default: "Free", tiers } as const;
    // @ts-expect-error `cancel` is required
    void (() => subscription({ ...options, providers: { stripe: {} } }));
  });

  it("is only for the roles that may cancel", async () => {
    const { auth, signUp, pro } = await setup("organization", {}, ours, {
      pagoplux: { cancel: false },
    });
    const [ana, luis] = [await signUp("ana"), await signUp("luis")];
    const { id: organizationId } = await auth.api.createOrganization({
      headers: ana.headers,
      body: { name: "Uno", slug: "uno" },
    });
    await pro(organizationId, { autorenew: false, paymentProvider: "pagoplux" });
    await auth.api.addMember({ body: { userId: luis.id, organizationId, role: "member" } });
    await auth.api.setActiveOrganization({ headers: luis.headers, body: { organizationId } });
    await expect(auth.api.resumeSubscription({ headers: luis.headers })).rejects.toMatchObject(
      code("SUBSCRIPTION_FORBIDDEN"),
    );
    await auth.api.resumeSubscription({ headers: ana.headers });
  });
});

describe("what changes while we wait", () => {
  const at = { externalId: "sub_1", paymentProvider: "stripe" };
  /** Runs `during` inside the call to the provider, as a webhook would. */
  const withWebhook = async (more: object, during: object) => {
    let webhook = async () => {};
    const app = await setup("user", {}, ours, {
      stripe: { cancel: () => webhook(), resume: () => webhook() },
    });
    const { id: referenceId, headers } = await app.signUp("ana");
    await app.pro(referenceId, { ...at, ...more });
    webhook = async () => {
      await app.auth.api.updateSubscription({ body: { referenceId, ...during } });
    };
    return { ...app, headers, get: () => app.auth.api.getSubscription({ headers }) };
  };

  it.each([
    ["cancelled", { status: "Cancelled", endsAt: new Date(0) }],
    ["unpaid", { status: "ActionRequired", endsAt: new Date(0) }],
  ])("does not resume one that ended as %s", async (_, during) => {
    const { auth, headers, get } = await withWebhook({ autorenew: false }, during);
    await expect(auth.api.resumeSubscription({ headers })).rejects.toMatchObject(
      code("SUBSCRIPTION_ENDED"),
    );
    expect(await get()).toMatchObject({ autorenew: false, tier: { _tag: "Free" } });
  });

  it("resumes when the webhook of the resume came first, or it never ends", async () => {
    for (const endsAt of [soon, null]) {
      const { auth, headers, get } = await withWebhook(
        { autorenew: false, endsAt },
        { autorenew: true, endsAt: soon },
      );
      await auth.api.resumeSubscription({ headers });
      expect((await get()).autorenew).toBe(true);
    }
  });

  it("does not cancel the subscription that replaced it", async () => {
    const { auth, headers, get } = await withWebhook({}, { externalId: "sub_2" });
    await expect(auth.api.cancelSubscription({ headers })).rejects.toMatchObject(
      code("SUBSCRIPTION_CHANGED"),
    );
    expect(await get()).toMatchObject({ externalId: "sub_2", autorenew: true });
  });

  it("gives SUBSCRIPTION_EXISTS to the second of two creates", async () => {
    const { signUp, count, pro } = await setup("user");
    const { id } = await signUp("ana");
    const results = await Promise.allSettled([pro(id), pro(id)]);
    expect(results.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
    expect(results.find(({ status }) => status === "rejected")).toMatchObject({
      reason: code("SUBSCRIPTION_EXISTS"),
    });
    expect(count("subscription")).toBe(1);
  });
});

it("cancels one that the provider stopped charging, before the account can go", async () => {
  const calls: string[] = [];
  const { auth, signUp, count, pro } = await setup("user", {}, ours, {
    stripe: { cancel: ({ externalId }) => void calls.push(externalId) },
  });
  const { id, headers } = await signUp("ana");
  await pro(id, {
    externalId: "sub_1",
    paymentProvider: "stripe",
    status: "ActionRequired",
    autorenew: false,
    endsAt: new Date(0),
  });
  const remove = () => auth.api.deleteUser({ headers, body: { password: "password-1234" } });
  await expect(remove()).rejects.toMatchObject(code("SUBSCRIPTION_RENEWS"));
  await auth.api.cancelSubscription({ headers });
  await auth.api.cancelSubscription({ headers }); // over already: nobody is called again
  expect(calls).toEqual(["sub_1"]);
  expect((await auth.api.getSubscription({ headers })).status).toBe("Cancelled");
  await remove();
  expect(count("user")).toBe(0);
});

it("ends the first cycle after a start in the future", async () => {
  const { auth, signUp, pro } = await setup("user");
  const { id, headers } = await signUp("ana");
  const startsAt = new Date(Date.UTC(new Date().getUTCFullYear() + 1, 2, 10, 15));
  await pro(id, { startsAt, endsAt: undefined });
  const { endsAt } = await auth.api.getSubscription({ headers });
  expect(endsAt).toEqual(new Date(Date.UTC(startsAt.getUTCFullYear(), 3, 10)));
});

it("ignores what is undefined in an update, and an empty one", async () => {
  const { auth, signUp, pro } = await setup("user", {}, ours, {
    stripe: { cancel: () => {} },
  });
  const { id: referenceId, headers } = await signUp("ana");
  await pro(referenceId, { externalId: "1", paymentProvider: "stripe" });
  await auth.api.updateSubscription({
    body: { referenceId, externalId: "2", paymentProvider: undefined },
  });
  await auth.api.updateSubscription({ body: { referenceId } });
  expect(await auth.api.getSubscription({ headers })).toMatchObject({
    externalId: "2",
    paymentProvider: "stripe",
  });
});
