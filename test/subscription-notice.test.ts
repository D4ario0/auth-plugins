import { DatabaseSync } from "node:sqlite";
import { betterAuth, type BetterAuthOptions } from "better-auth";
import { getMigrations } from "better-auth/db/migration";
import { organization } from "better-auth/plugins/organization";
import { describe, expect, expectTypeOf, it } from "vite-plus/test";
import {
  subscription,
  type NoticeType,
  type SubscriptionEvent,
  type SubscriptionOptions,
} from "../src/subscription/index.js";

const tiers = { Free: () => ({}), Pro: () => ({ price: 75 }), Team: () => ({ price: 150 }) };
const past = new Date("2020-01-01");
const soon = new Date(Date.now() + 864e5);
const later = new Date(Date.now() + 40 * 864e5);
const stripe = { externalId: "sub_1", paymentProvider: "stripe" };

const setup = async (
  options: Partial<SubscriptionOptions<typeof tiers, {}, string>> = {},
  advanced: BetterAuthOptions["advanced"] = {},
) => {
  const sent: string[] = [];
  const errors: string[] = [];
  const provider = { webhook: async () => {} };
  const call = () => provider.webhook();
  const say = (what: string, { email, tier }: SubscriptionEvent<typeof tiers>) => {
    const price = tier.match({ Free: () => 0, Pro: (p) => p.price, Team: (t) => t.price });
    sent.push(`${what} ${email.split("@")[0]} ${price}`);
  };
  const auth = betterAuth({
    baseURL: "http://localhost:3000",
    secret: "test-secret-test-secret-test-secret",
    database: new DatabaseSync(":memory:"),
    emailAndPassword: { enabled: true },
    logger: { log: (level, message) => void (level === "error" && errors.push(message)) },
    advanced,
    plugins: [
      organization(),
      subscription({
        timeZone: "UTC",
        default: "Free",
        tiers,
        providers: { stripe: { cancel: call, resume: call } },
        onSubscriptionConfirmation: (event) => say("confirmed", event),
        onSubscriptionNotice: (event) => say(event.type, event),
        onSubscriptionCancellation: (event) => say("cancelled", event),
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
    return { id: response.user.id, headers: new Headers({ cookie }) };
  };
  const create = (referenceId: string, more: object = {}) =>
    auth.api.createSubscription({
      body: { referenceId, tier: "Pro", modality: "monthly", endsAt: soon, ...stripe, ...more },
    });
  const update = async (referenceId: string, more: object) =>
    void (await auth.api.updateSubscription({ body: { referenceId, ...more } }));
  /** What was sent since the last time. */
  const news = () => sent.splice(0);
  return { auth, errors, provider, signUp, create, update, news };
};

describe("telling the customer", () => {
  it("tells each change once, and not the renewals or repeated webhooks", async () => {
    const { signUp, create, update, news } = await setup();
    const { id } = await signUp("ana");
    await create(id);
    expect(news()).toEqual(["confirmed ana 75"]);
    const steps: [object, string[]][] = [
      [{ status: "Active", autorenew: true, endsAt: later, nextBillingDate: later }, []],
      [{ tier: "Team" }, ["tier-changed ana 150"]],
      [{ status: "ActionRequired" }, ["payment-failed ana 150"]],
      [{ status: "Active" }, []],
      [{ autorenew: false }, ["cancelled ana 150"]],
      [{ autorenew: true }, ["resumed ana 150"]],
      [{ status: "Cancelled", autorenew: false, endsAt: past }, ["ended ana 150"]],
      [
        { tier: "Pro", status: "Active", autorenew: true, endsAt: soon, externalId: "sub_2" },
        ["confirmed ana 75"],
      ],
      [{ externalId: "sub_3" }, ["confirmed ana 75"]],
      [{ tier: "Free" }, ["tier-changed ana 0"]],
      [{ autorenew: false }, []],
    ];
    for (const [change, expected] of steps) {
      await update(id, change);
      expect(news(), JSON.stringify(change)).toEqual(expected);
      await update(id, change);
      expect(news(), `again ${JSON.stringify(change)}`).toEqual([]);
    }
  });

  it("tells that it ended when the webhook comes after `endsAt`", async () => {
    const { signUp, create, update, news } = await setup();
    const { id } = await signUp("ana");
    await create(id, { autorenew: false, endsAt: past });
    expect(news()).toEqual([]);
    await update(id, { status: "Cancelled" });
    expect(news()).toEqual(["ended ana 75"]);
  });

  it("tells once that it ended when the provider stops charging and then closes it", async () => {
    const { signUp, create, update, news } = await setup();
    const { id } = await signUp("ana");
    await create(id);
    await update(id, { status: "ActionRequired" });
    await update(id, { autorenew: false, endsAt: past });
    await update(id, { status: "Cancelled" });
    expect(news()).toEqual(["confirmed ana 75", "payment-failed ana 75", "ended ana 75"]);
  });

  it("tells once about a cancellation in the app, whenever its webhook comes", async () => {
    const { auth, provider, signUp, create, update, news } = await setup();
    const { id, headers } = await signUp("ana");
    await create(id);
    news();
    for (const first of [true, false]) {
      const during = (autorenew: boolean) => async () => {
        if (first) await update(id, { autorenew });
      };
      provider.webhook = during(false);
      await auth.api.cancelSubscription({ headers });
      await update(id, { autorenew: false });
      expect(news()).toEqual(["cancelled ana 75"]);
      provider.webhook = during(true);
      await auth.api.resumeSubscription({ headers });
      await update(id, { autorenew: true });
      expect(news()).toEqual(["resumed ana 75"]);
    }
    // One that the provider had stopped.
    await update(id, { status: "ActionRequired", autorenew: false, endsAt: past });
    news();
    provider.webhook = () => update(id, { status: "Cancelled" });
    await auth.api.cancelSubscription({ headers });
    expect(news()).toEqual(["cancelled ana 75"]);
  });

  it("says nothing about the default tier", async () => {
    const { auth, signUp, create, news } = await setup({ createDefault: true });
    const [ana, luis] = [await signUp("ana"), await signUp("luis")];
    expect(news()).toEqual([]);
    await create(luis.id, { tier: "Free" });
    await auth.api.cancelSubscription({ headers: luis.headers });
    expect(news()).toEqual([]);
    await create(ana.id);
    expect(news()).toEqual(["confirmed ana 75"]);
  });

  it("tells each member of the organization who may cancel, once", async () => {
    const { auth, signUp, create, news } = await setup({
      references: "organization",
      cancelRoles: ["owner", "admin"],
    });
    const [ana, luis, eva] = [await signUp("ana"), await signUp("luis"), await signUp("eva")];
    const { id: organizationId } = await auth.api.createOrganization({
      headers: ana.headers,
      body: { name: "Uno", slug: "uno" },
    });
    const add = (userId: string, role: "member" | ("owner" | "admin")[]) =>
      auth.api.addMember({ body: { userId, organizationId, role } });
    await add(luis.id, ["owner", "admin"]);
    await add(eva.id, "member");
    await create(organizationId);
    expect(news().sort()).toEqual(["confirmed ana 75", "confirmed luis 75"]);
  });

  it("keeps the change when it fails", async () => {
    const { auth, errors, signUp, create } = await setup({
      onSubscriptionConfirmation: () => {
        throw new Error("smtp down");
      },
    });
    const { id, headers } = await signUp("ana");
    await create(id);
    expect((await auth.api.getSubscription({ headers })).tier._tag).toBe("Pro");
    expect(errors).toEqual(["The customer was not told: confirmed"]);
  });

  it("does not wait for it with `backgroundTasks`", async () => {
    const tasks: Promise<unknown>[] = [];
    let send = () => {};
    const { signUp, create } = await setup(
      { onSubscriptionConfirmation: () => new Promise<void>((done) => (send = done)) },
      { backgroundTasks: { handler: (task) => void tasks.push(task) } },
    );
    const { id } = await signUp("ana");
    tasks.length = 0;
    await create(id); // would hang
    expect(tasks).toHaveLength(1);
    await new Promise((done) => setTimeout(done, 20));
    send();
    await tasks[0];
  });

  it("needs none of them, and each works alone", async () => {
    const seen: string[] = [];
    const { signUp, create, update } = await setup({
      onSubscriptionConfirmation: undefined!,
      onSubscriptionNotice: undefined!,
      onSubscriptionCancellation: ({ subscription }) =>
        void seen.push(`until ${subscription.endsAt!.toISOString()}`),
    });
    const { id } = await signUp("ana");
    await create(id);
    await update(id, { status: "ActionRequired" });
    await update(id, { autorenew: false });
    expect(seen).toEqual([`until ${soon.toISOString()}`]);
  });

  it("is typed", () => {
    void (() =>
      subscription({
        timeZone: "UTC",
        default: "Free",
        tiers,
        schema: { subscription: { additionalFields: { seats: { type: "number" } } } },
        onSubscriptionNotice: ({ type, email, tier, subscription }) => {
          expectTypeOf(type).toEqualTypeOf<NoticeType>();
          expectTypeOf(email).toEqualTypeOf<string>();
          expectTypeOf(tier._tag).toEqualTypeOf<"Free" | "Pro" | "Team">();
          expectTypeOf(subscription.seats).toEqualTypeOf<number>();
        },
        // @ts-expect-error only a notice has a `type`
        onSubscriptionCancellation: ({ type }) => void type,
      }));
  });
});
