import { DatabaseSync } from "node:sqlite";
import { betterAuth, type BetterAuthOptions } from "better-auth";
import { createAuthClient } from "better-auth/client";
import { getMigrations } from "better-auth/db/migration";
import { organization } from "better-auth/plugins/organization";
import { describe, expect, it } from "vite-plus/test";
import { subscriptionClient } from "../src/subscription/client.js";
import { cycleEnd, subscription, type SubscriptionOptions } from "../src/subscription/index.js";

const baseURL = "http://localhost:3000";
const tiers = { Free: () => ({}), Pro: () => ({}) };
const base = { timeZone: "UTC", default: "Free", tiers } as const;
const soon = new Date(Date.now() + 864e5);
const code = (value: string) => ({ body: { code: value } });
type Options = Partial<SubscriptionOptions<typeof tiers, {}, string>>;

const setup = async (options: Options = {}, advanced: BetterAuthOptions["advanced"] = {}) => {
  const db = new DatabaseSync(":memory:");
  const auth = betterAuth({
    baseURL,
    secret: "test-secret-test-secret-test-secret",
    database: db,
    emailAndPassword: { enabled: true },
    user: { deleteUser: { enabled: true } },
    logger: { disabled: true },
    rateLimit: { enabled: false },
    advanced,
    plugins: [organization(), subscription({ ...base, ...options })],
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
  const remove = (headers: Headers) =>
    auth.api.deleteUser({ headers, body: { password: "password-1234" } });
  const post = (path: string, headers: Headers, body: object = {}) =>
    auth.handler(
      new Request(`${baseURL}/api/auth${path}`, {
        method: "POST",
        headers: { ...Object.fromEntries(headers), "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  return { auth, db, signUp, pro, remove, post };
};

describe("a customer who wants it for free", () => {
  it("cannot turn a trial that nobody charges into one for ever", async () => {
    const { auth, signUp, pro, post } = await setup();
    const { id, headers } = await signUp("eva");
    await pro(id, { autorenew: false });
    const response = await post("/subscription/resume", headers);
    expect(response.status).toBe(501);
    expect((await auth.api.getSubscription({ headers })).autorenew).toBe(false);
  });

  it("cannot choose what to change, or whose", async () => {
    const { auth, signUp, pro, post } = await setup();
    const [ana, eva] = [await signUp("ana"), await signUp("eva")];
    await pro(ana.id);
    const body = { referenceId: ana.id, tier: "Pro", autorenew: false, userId: ana.id };
    expect((await post("/subscription/cancel", eva.headers, body)).status).toBe(404);
    expect((await auth.api.getSubscription({ headers: ana.headers })).autorenew).toBe(true);
    // Nor by signing up with the columns of a subscription.
    await post("/sign-up/email", new Headers({ origin: baseURL }), {
      name: "x",
      email: "x@example.com",
      password: "password-1234",
      tier: "Pro",
      subscription: { tier: "Pro" },
    });
    expect(await auth.api.listSubscriptions()).toHaveLength(1);
  });
});

describe("a customer who cannot stop paying", () => {
  it("cannot leave an organization that renews with nobody to cancel it", async () => {
    const { auth, signUp, pro, remove } = await setup({ references: "organization" });
    const [ana, luis] = [await signUp("ana"), await signUp("luis")];
    const { id: organizationId } = await auth.api.createOrganization({
      headers: ana.headers,
      body: { name: "Uno", slug: "uno" },
    });
    await auth.api.addMember({ body: { userId: luis.id, organizationId, role: "member" } });
    await pro(organizationId);
    // Luis cannot cancel it, so he does not count.
    await expect(remove(ana.headers)).rejects.toMatchObject(code("SUBSCRIPTION_RENEWS"));
    await remove(luis.headers);

    const eva = await signUp("eva");
    await auth.api.addMember({ body: { userId: eva.id, organizationId, role: "owner" } });
    await remove(ana.headers);
    await auth.api.setActiveOrganization({ headers: eva.headers, body: { organizationId } });
    await auth.api.cancelSubscription({ headers: eva.headers });
    await remove(eva.headers);
  });
});

describe("a developer who makes mistakes", () => {
  it("cannot store a tier that does not exist from a hook", async () => {
    const data = { data: { tier: "Gold" } };
    const { auth, signUp, pro } = await setup({ hooks: { beforeCreate: () => data } });
    const { id } = await signUp("ana");
    await expect(pro(id)).rejects.toMatchObject(code("UNKNOWN_TIER"));
    expect(await auth.api.listSubscriptions()).toEqual([]);

    const other = await setup({ hooks: { beforeUpdate: () => data } });
    const luis = await other.signUp("luis");
    await other.pro(luis.id);
    await expect(
      other.auth.api.updateSubscription({ body: { referenceId: luis.id, autorenew: false } }),
    ).rejects.toMatchObject(code("UNKNOWN_TIER"));
    expect((await other.auth.api.getSubscription({ headers: luis.headers })).tier._tag).toBe("Pro");
  });

  it("cannot have a column that means something else in the list", () => {
    const schema = { subscription: { additionalFields: { limit: { type: "number" } } } } as const;
    // @ts-expect-error `limit` is how many rows to give
    expect(() => subscription({ ...base, schema })).toThrow("limit");
  });

  it("can use other names for everything", async () => {
    const calls: string[] = [];
    const { auth, db, signUp, pro, remove } = await setup({
      schema: {
        subscription: {
          modelName: "plans",
          fields: {
            referenceId: "owner_id",
            externalId: "external_id",
            endsAt: "ends_at",
            autorenew: "renews",
            status: "state",
          },
        },
      },
      providers: {
        stripe: {
          cancel: ({ externalId }) => void calls.push(`cancel ${externalId}`),
          resume: ({ externalId }) => void calls.push(`resume ${externalId}`),
        },
      },
    });
    const { id, headers } = await signUp("ana");
    await pro(id, { externalId: "sub_1", paymentProvider: "stripe" });
    await expect(remove(headers)).rejects.toMatchObject(code("SUBSCRIPTION_RENEWS"));
    await auth.api.cancelSubscription({ headers });
    await auth.api.resumeSubscription({ headers });
    await auth.api.cancelSubscription({ headers });
    expect(calls).toEqual(["cancel sub_1", "resume sub_1", "cancel sub_1"]);
    db.exec("pragma foreign_keys = off");
    await remove(headers);
    expect(db.prepare("select count(*) as n from plans").get()).toMatchObject({ n: 0 });
  });

  it.each(["serial", "uuid"] as const)("can use %s ids", async (generateId) => {
    const { auth, signUp, remove } = await setup(
      { createDefault: true },
      {
        database: { generateId },
      },
    );
    const { id, headers } = await signUp("ana");
    const row = async () => (await auth.api.listSubscriptions({ query: { referenceId: id } }))[0];
    expect(await row()).toMatchObject({ referenceId: id, tier: "Free" });
    await auth.api.updateSubscription({
      body: { referenceId: id, tier: "Pro", endsAt: soon, autorenew: true },
    });
    await auth.api.cancelSubscription({ headers });
    expect(await auth.api.getSubscription({ headers })).toMatchObject({
      referenceId: id,
      tier: { _tag: "Pro" },
      autorenew: false,
    });
    await remove(headers);
    expect(await row()).toBeUndefined();
  });

  it("gets a clear error for values that make no sense", async () => {
    const { auth, signUp, pro } = await setup();
    const { id } = await signUp("ana");
    for (const more of [
      { tier: "constructor" },
      { tier: "__proto__" },
      { modality: "daily" },
      { status: "active" },
      { startsAt: new Date(Number.NaN) },
      { endsAt: "2026-01-01" },
    ])
      await expect(pro(id, more), JSON.stringify(more)).rejects.toMatchObject({ statusCode: 400 });
    expect(await auth.api.listSubscriptions()).toEqual([]);
  });
});

describe("cancelling one without an end", () => {
  it("ends with the period they paid for, or when the webhook says", async () => {
    let webhook = async () => {};
    const { auth, signUp, pro } = await setup({
      providers: { stripe: { cancel: () => webhook() }, acme: { cancel: false } },
    });
    const stripe = { externalId: "1", paymentProvider: "stripe", endsAt: null };
    const cancel = async (name: string, more: object) => {
      const { id, headers } = await signUp(name);
      await pro(id, more);
      if (name === "eva")
        webhook = async () =>
          void (await auth.api.updateSubscription({ body: { referenceId: id, endsAt: soon } }));
      await auth.api.cancelSubscription({ headers });
      const { autorenew, endsAt } = await auth.api.getSubscription({ headers });
      expect(autorenew).toBe(false);
      return endsAt;
    };
    const startsAt = new Date(Date.now() - 45 * 864e5);
    const end = (await cancel("ana", { ...stripe, startsAt }))!.getTime();
    expect(end).toBeGreaterThan(Date.now());
    expect(end).toBeLessThan(Date.now() + 32 * 864e5);
    const next = new Date(Date.now() + 3 * 864e5);
    expect(await cancel("luis", { ...stripe, nextBillingDate: next })).toEqual(next);
    expect(await cancel("mia", { paymentProvider: "acme", endsAt: null })).toBeInstanceOf(Date);
    expect(await cancel("eva", stripe)).toEqual(soon);
    // Nobody charges for this one, such as one for life.
    expect(await cancel("leo", { endsAt: null })).toBeNull();
  });
});

describe("two things at once", () => {
  it("sends one request for a double click in the browser, and another later", async () => {
    const calls: string[] = [];
    const { auth, signUp, pro } = await setup({
      providers: { acme: { cancel: false } },
      hooks: {
        afterCancel: () => void calls.push("cancel"),
        afterResume: () => void calls.push("resume"),
      },
    });
    const { id, headers } = await signUp("ana");
    await pro(id, { paymentProvider: "acme" });
    let requests = 0;
    let down = false;
    const { subscription: client } = createAuthClient({
      baseURL,
      plugins: [subscriptionClient({ tiers })],
      fetchOptions: {
        headers,
        customFetchImpl: async (url, init) => {
          requests++;
          if (down) throw new Error("offline");
          return auth.handler(new Request(url, init));
        },
      },
    });
    const twice = (call: typeof client.cancel) => Promise.all([call(), call()]);
    for (const { data } of await twice(client.cancel)) expect(data).toEqual({ success: true });
    await twice(client.resume);
    await twice(client.cancel);
    expect(calls).toEqual(["cancel", "resume", "cancel"]);
    expect(requests).toBe(3);
    // One that fails does not block the next.
    down = true;
    await client.resume().catch(() => {});
    down = false;
    expect((await client.resume()).data).toEqual({ success: true });
  });

  it("stands a double click", async () => {
    const calls: string[] = [];
    const { auth, signUp, pro } = await setup({
      providers: {
        stripe: {
          cancel: async () => {
            calls.push("cancel");
            await new Promise((done) => setTimeout(done, 20));
          },
        },
      },
    });
    const { id, headers } = await signUp("ana");
    await pro(id, { externalId: "1", paymentProvider: "stripe" });
    const results = await Promise.all([1, 2].map(() => auth.api.cancelSubscription({ headers })));
    expect(results).toEqual([{ success: true }, { success: true }]);
    // Both were waiting, so the provider hears it twice, as after a retry.
    expect(calls).toEqual(["cancel", "cancel"]);
    expect((await auth.api.getSubscription({ headers })).autorenew).toBe(false);
  });

  it("does not bring back an account deleted while the provider answers", async () => {
    let meanwhile = async () => {};
    const { auth, db, signUp, pro } = await setup({
      providers: { stripe: { cancel: () => meanwhile() } },
    });
    const { id, headers } = await signUp("ana");
    await pro(id, { externalId: "1", paymentProvider: "stripe" });
    meanwhile = async () => void db.exec("delete from user");
    await expect(auth.api.cancelSubscription({ headers })).rejects.toMatchObject(
      code("SUBSCRIPTION_NOT_FOUND"),
    );
    expect(await auth.api.listSubscriptions()).toEqual([]);
  });
});

describe("time zones that skip midnight", () => {
  // The clocks go from 00:00 to 01:00 on these days.
  it.each([
    ["Africa/Cairo", "2024-04-26"],
    ["Asia/Beirut", "2024-03-31"],
    ["America/Santiago", "2024-09-08"],
  ])("ends each cycle when the day starts in %s", (zone, day) => {
    const date = Temporal.PlainDate.from(day);
    for (const start of [date, date.subtract({ months: 1 }), date.subtract({ weeks: 1 })])
      for (const modality of ["weekly", "monthly", "yearly"] as const) {
        let end = start.toZonedDateTime(zone);
        const startsAt = end;
        for (let i = 0; i < 6; i++) {
          const next = cycleEnd(startsAt, modality, end);
          expect(next.equals(next.startOfDay()), `${start} ${modality} ${next}`).toBe(true);
          expect(Temporal.ZonedDateTime.compare(next, end)).toBe(1);
          end = next;
        }
      }
  });
});
