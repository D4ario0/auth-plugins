import { DatabaseSync } from "node:sqlite";
import { betterAuth } from "better-auth";
import { createAuthClient } from "better-auth/client";
import { getMigrations } from "better-auth/db/migration";
import { admin } from "better-auth/plugins/admin";
import { organization } from "better-auth/plugins/organization";
import { describe, expect, it } from "vite-plus/test";
import { subscriptionClient } from "../src/subscription/client.js";
import {
  cycleEnd,
  subscription,
  toDate,
  toZoned,
  type PaymentProvider,
  type SubscriptionHooks,
} from "../src/subscription/index.js";

const baseURL = "http://localhost:3000";
const tiers = { Free: () => ({}), Pro: () => ({}) };
const past = new Date("2020-01-01");
const soon = new Date(Date.now() + 864e5);
const stripe = { externalId: "sub_1", paymentProvider: "stripe" };
const code = (value: string) => ({ body: { code: value } });

const setup = async (
  options: {
    references?: "user" | "organization";
    cancelRoles?: string[];
    providers?: Record<string, PaymentProvider<typeof tiers>>;
    hooks?: SubscriptionHooks;
  } = {},
) => {
  const calls: string[] = [];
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
      organization(),
      admin(),
      subscription({
        timeZone: "UTC",
        default: "Free",
        tiers,
        providers: {
          stripe: { cancel: ({ externalId }) => void calls.push(`cancel ${externalId}`) },
          acme: { cancel: false },
        },
        ...options,
      }),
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
  const pro = (referenceId: string, more: object = {}) =>
    auth.api.createSubscription({
      body: { referenceId, tier: "Pro", modality: "monthly", endsAt: soon, ...more },
    });
  const update = (referenceId: string, more: object) =>
    auth.api.updateSubscription({ body: { referenceId, ...more } });
  const row = async (referenceId: string) =>
    (await auth.api.listSubscriptions({ query: { referenceId } }))[0];
  const remove = (headers: Headers) =>
    auth.api.deleteUser({ headers, body: { password: "password-1234" } });
  return { auth, db, calls, signUp, pro, update, row, remove };
};

describe("cancelling", () => {
  it("cancels one that is past due once, and then the account can go", async () => {
    const { auth, calls, signUp, pro, row, remove } = await setup();
    const { id, headers } = await signUp("ana");
    await pro(id, { ...stripe, status: "ActionRequired", endsAt: past });
    await auth.api.cancelSubscription({ headers });
    expect(await row(id)).toMatchObject({ autorenew: false, status: "Cancelled" });
    await remove(headers);
    expect(calls).toEqual(["cancel sub_1"]);
  });

  it("keeps the status while the period they paid for goes on", async () => {
    const { auth, signUp, pro, row } = await setup();
    const { id, headers } = await signUp("ana");
    await pro(id, { ...stripe, status: "ActionRequired" });
    await auth.api.cancelSubscription({ headers });
    expect(await row(id)).toMatchObject({ autorenew: false, status: "ActionRequired" });
    expect((await auth.api.getSubscription({ headers })).tier._tag).toBe("Pro");
  });

  it("accepts that its own webhook ended it first", async () => {
    let webhook = async () => {};
    const { auth, signUp, pro, update, row } = await setup({
      providers: { stripe: { cancel: () => webhook() } },
    });
    const { id, headers } = await signUp("ana");
    await pro(id, stripe);
    webhook = async () =>
      void (await update(id, { status: "Cancelled", autorenew: false, endsAt: past }));
    expect(await auth.api.cancelSubscription({ headers })).toEqual({ success: true });
    expect(await row(id)).toMatchObject({ status: "Cancelled", autorenew: false, endsAt: past });
  });

  it("does not pretend to cancel at a provider that was taken out, but can end it", async () => {
    const { auth, db, signUp, pro, update, row, remove } = await setup();
    const { id, headers } = await signUp("ana");
    await pro(id, stripe);
    db.exec(`update subscription set paymentProvider = 'gone'`);
    await expect(auth.api.cancelSubscription({ headers })).rejects.toMatchObject(
      code("INVALID_PROVIDER"),
    );
    expect((await row(id))!.autorenew).toBe(true);
    await update(id, { status: "Cancelled", autorenew: false });
    await remove(headers);
  });
});

describe("deleting the owner", () => {
  it("lets go when we charge them ourselves and gave up", async () => {
    const { signUp, pro, remove, db } = await setup();
    const { id, headers } = await signUp("ana");
    await pro(id, {
      paymentProvider: "acme",
      status: "ActionRequired",
      autorenew: false,
      endsAt: past,
    });
    await remove(headers);
    expect(db.prepare("select count(*) as n from subscription").get()).toMatchObject({ n: 0 });
  });

  it("deletes the row without a foreign key, and only when the owner is gone", async () => {
    for (const references of ["user", "organization"] as const) {
      const { auth, db, signUp, pro, remove } = await setup({ references });
      db.exec("pragma foreign_keys = off");
      const [ana, eva] = [await signUp("ana"), await signUp("eva")];
      const { id: organizationId } = await auth.api.createOrganization({
        headers: ana.headers,
        body: { name: "Uno", slug: "uno" },
      });
      const count = () => db.prepare("select count(*) as n from subscription").get();
      const removeOrganization = ({ headers }: typeof ana) =>
        auth.api.deleteOrganization({ headers, body: { organizationId } });
      await pro(references === "user" ? ana.id : organizationId, { autorenew: false });

      // A stranger cannot delete either of them.
      await expect(removeOrganization(eva)).rejects.toThrow();
      await remove(eva.headers);
      expect(count()).toMatchObject({ n: 1 });
      if (references === "user") await remove(ana.headers);
      else await removeOrganization(ana);
      expect(count()).toMatchObject({ n: 0 });
    }
  });

  it("refuses an admin too", async () => {
    const { auth, db, signUp, pro, update } = await setup();
    const [ana, boss] = [await signUp("ana"), await signUp("boss")];
    db.prepare(`update user set role = 'admin' where id = ?`).run(boss.id);
    await pro(ana.id);
    const remove = () => auth.api.removeUser({ headers: boss.headers, body: { userId: ana.id } });
    await expect(remove()).rejects.toMatchObject(code("SUBSCRIPTION_RENEWS"));
    await update(ana.id, { autorenew: false });
    await remove();
    expect(db.prepare("select count(*) as n from user").get()).toMatchObject({ n: 1 });
  });

  it("refuses an organization that the provider stopped charging, until it is cancelled", async () => {
    const { auth, calls, signUp, pro } = await setup({ references: "organization" });
    const { headers } = await signUp("ana");
    const { id: organizationId } = await auth.api.createOrganization({
      headers,
      body: { name: "Uno", slug: "uno" },
    });
    await pro(organizationId, {
      ...stripe,
      status: "ActionRequired",
      autorenew: false,
      endsAt: past,
    });
    const remove = () => auth.api.deleteOrganization({ headers, body: { organizationId } });
    await expect(remove()).rejects.toMatchObject(code("SUBSCRIPTION_RENEWS"));
    await auth.api.cancelSubscription({ headers });
    await remove();
    expect(calls).toEqual(["cancel sub_1"]);
  });
});

describe("organizations", () => {
  it("takes any of the roles of a member, and only while they are one", async () => {
    const { auth, db, signUp, pro } = await setup({
      references: "organization",
      cancelRoles: ["admin"],
    });
    const [ana, luis] = [await signUp("ana"), await signUp("luis")];
    const { id: organizationId } = await auth.api.createOrganization({
      headers: ana.headers,
      body: { name: "Uno", slug: "uno" },
    });
    await pro(organizationId, { paymentProvider: "acme" });
    await auth.api.addMember({
      body: { userId: luis.id, organizationId, role: ["member", "admin"] },
    });
    await auth.api.setActiveOrganization({ headers: luis.headers, body: { organizationId } });

    const forbidden = code("SUBSCRIPTION_FORBIDDEN");
    // The owner is not in `cancelRoles` here.
    await expect(auth.api.cancelSubscription({ headers: ana.headers })).rejects.toMatchObject(
      forbidden,
    );
    await auth.api.cancelSubscription({ headers: luis.headers });
    await auth.api.resumeSubscription({ headers: luis.headers });

    // The session still has it as the active one.
    db.prepare("delete from member where userId = ?").run(luis.id);
    const { headers } = luis;
    await expect(auth.api.getSubscription({ headers })).rejects.toMatchObject(forbidden);
    await expect(auth.api.cancelSubscription({ headers })).rejects.toMatchObject(forbidden);
  });
});

describe("hooks", () => {
  it("does not let an undefined one erase what was sent", async () => {
    const undefineds = { data: { tier: undefined, endsAt: undefined } } as never;
    const { signUp, pro, update, row } = await setup({
      hooks: { beforeCreate: () => undefineds, beforeUpdate: () => undefineds },
    });
    const { id } = await signUp("ana");
    await pro(id);
    expect(await row(id)).toMatchObject({ tier: "Pro", endsAt: soon });
    await update(id, { tier: "Free" });
    expect(await row(id)).toMatchObject({ tier: "Free", endsAt: soon });
  });

  it("skips `afterUpdate` when nothing is written, and writes what only the hook adds", async () => {
    let after = 0;
    let data: { status?: "ActionRequired" } = {};
    const { signUp, pro, update, row } = await setup({
      hooks: { beforeUpdate: () => ({ data }), afterUpdate: () => void after++ },
    });
    const { id } = await signUp("ana");
    await pro(id);
    await update(id, {});
    expect(after).toBe(0);
    data = { status: "ActionRequired" };
    await update(id, {});
    expect(after).toBe(1);
    expect((await row(id))!.status).toBe("ActionRequired");
  });

  it("checks the provider that a hook returns", async () => {
    const { signUp, pro, row } = await setup({
      hooks: { beforeCreate: () => ({ data: { paymentProvider: "paddle" } }) },
    });
    const { id } = await signUp("ana");
    await expect(pro(id)).rejects.toMatchObject(code("INVALID_PROVIDER"));
    expect(await row(id)).toBeUndefined();
  });
});

describe("the client", () => {
  const connect = (auth: { handler: (r: Request) => Promise<Response> }, headers: Headers) =>
    createAuthClient({
      baseURL,
      plugins: [subscriptionClient({ tiers: { Free: tiers.Free } })],
      fetchOptions: {
        headers,
        customFetchImpl: (url, init) => auth.handler(new Request(url, init)),
      },
    });

  it("gives an error for a tier newer than its bundle", async () => {
    const { auth, signUp, pro } = await setup();
    const { id, headers } = await signUp("ana");
    const client = connect(auth, headers);
    expect((await client.subscription.get()).data!.tier._tag).toBe("Free");
    await pro(id);
    expect(await client.subscription.get()).toMatchObject({
      data: null,
      error: { statusText: "UNKNOWN_TIER" },
    });
  });

  it("gives the errors of the server", async () => {
    const { auth, signUp } = await setup();
    const { headers } = await signUp("ana");
    const { subscription: anyone } = connect(auth, new Headers({ origin: baseURL }));
    for (const call of [anyone.get, anyone.cancel, anyone.resume])
      expect(await call()).toMatchObject({ data: null, error: { status: 401 } });
    expect(await connect(auth, headers).subscription.cancel()).toMatchObject({
      error: { status: 404, code: "SUBSCRIPTION_NOT_FOUND" },
    });
  });
});

describe("renewing", () => {
  it("takes each one that is due once, and leaves the billing day where it was", async () => {
    const { auth, signUp, pro, update, row } = await setup();
    const [ana, luis] = [await signUp("ana"), await signUp("luis")];
    const startsAt = new Date("2025-01-31");
    await pro(ana.id, { startsAt, endsAt: new Date("2025-02-28") });
    await pro(luis.id, { startsAt, endsAt: new Date("2025-02-28"), autorenew: false });

    const ends: string[] = [];
    for (const day of ["2025-03-01", "2025-04-01", "2025-05-01"]) {
      const due = () =>
        auth.api.listSubscriptions({
          query: { autorenew: true, nextBillingDate: { before: new Date(day) } },
        });
      const rows = await due();
      expect(rows.map(({ referenceId }) => referenceId)).toEqual([ana.id]);
      const { modality, endsAt } = rows[0]!;
      const next = toDate(cycleEnd(toZoned(startsAt, "UTC"), modality, toZoned(endsAt!, "UTC")));
      await update(ana.id, { endsAt: next, nextBillingDate: next });
      ends.push(next.toISOString().slice(0, 10));
      expect(await due()).toEqual([]);
    }
    expect(ends).toEqual(["2025-03-31", "2025-04-30", "2025-05-31"]);
    expect((await row(luis.id))!.endsAt).toEqual(new Date("2025-02-28"));
  });
});
