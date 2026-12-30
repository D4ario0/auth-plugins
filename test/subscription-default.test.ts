import { DatabaseSync } from "node:sqlite";
import { betterAuth } from "better-auth";
import { getMigrations } from "better-auth/db/migration";
import { organization as vanilla } from "better-auth/plugins/organization";
import { describe, expect, it } from "vite-plus/test";
import { organization } from "../src/organization/index.js";
import { subscription } from "../src/subscription/index.js";

const ours = organization as unknown as typeof vanilla;
const tiers = { Free: () => ({}), Pro: () => ({}) };
const base = { timeZone: "UTC", default: "Free", tiers } as const;
const seats = {
  subscription: { additionalFields: { seats: { type: "number" } } },
} as const;
const code = (value: string) => ({ body: { code: value } });

type Plugin = ReturnType<typeof subscription<typeof tiers>>;

const setup = async (plugin: Plugin, organizations: typeof vanilla = vanilla) => {
  const errors: string[] = [];
  const auth = betterAuth({
    baseURL: "http://localhost:3000",
    secret: "test-secret-test-secret-test-secret",
    database: new DatabaseSync(":memory:"),
    emailAndPassword: { enabled: true },
    user: { deleteUser: { enabled: true } },
    logger: { log: (level, message) => void (level === "error" && errors.push(message)) },
    plugins: [organizations(), plugin],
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
  const createOrganization = (headers: Headers, slug = "uno") =>
    auth.api.createOrganization({ headers, body: { name: "Uno", slug } });
  return { auth, errors, signUp, createOrganization, rows: () => auth.api.listSubscriptions() };
};

describe("createDefault", () => {
  it("stores nothing unless you ask", async () => {
    const { signUp, rows } = await setup(subscription(base));
    await signUp("ana");
    expect(await rows()).toEqual([]);
  });

  it("puts each new user on the default tier, for ever, and nobody charges them", async () => {
    const { auth, signUp, createOrganization, rows } = await setup(
      subscription({ ...base, createDefault: true }),
    );
    const { id, headers } = await signUp("ana");
    await createOrganization(headers);
    expect(await rows()).toMatchObject([
      {
        referenceId: id,
        tier: "Free",
        status: "Active",
        autorenew: false,
        endsAt: null,
        nextBillingDate: null,
        externalId: null,
        paymentProvider: null,
      },
    ]);
    expect((await auth.api.getSubscription({ headers })).tier._tag).toBe("Free");
    expect(
      await auth.api.listSubscriptions({ query: { nextBillingDate: { before: new Date() } } }),
    ).toEqual([]);
  });

  it("gives way to the one they pay for, with its dates", async () => {
    const { auth, signUp, rows } = await setup(subscription({ ...base, createDefault: true }));
    const { id, headers } = await signUp("ana");
    const paid = { referenceId: id, tier: "Pro", modality: "monthly" } as const;
    // Two events at once.
    const results = await Promise.allSettled(
      [1, 2].map(() => auth.api.createSubscription({ body: paid })),
    );
    expect(results.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
    expect(results.find(({ status }) => status === "rejected")).toMatchObject({
      reason: code("SUBSCRIPTION_EXISTS"),
    });
    expect(await rows()).toHaveLength(1);
    const { tier, endsAt, autorenew } = await auth.api.getSubscription({ headers });
    expect([tier._tag, autorenew]).toEqual(["Pro", true]);
    expect(endsAt!.getTime()).toBeGreaterThan(Date.now());
    // This one is not a default any more.
    await expect(auth.api.createSubscription({ body: paid })).rejects.toMatchObject(
      code("SUBSCRIPTION_EXISTS"),
    );
  });

  it("does not become a paid one for ever by accident", async () => {
    const { auth, signUp, rows } = await setup(subscription({ ...base, createDefault: true }));
    const { id: referenceId } = await signUp("ana");
    const update = (body: object) =>
      auth.api.updateSubscription({ body: { referenceId, ...body } });
    for (const body of [{ tier: "Pro" }, { tier: "Pro", autorenew: true }])
      await expect(update(body)).rejects.toMatchObject(code("MISSING_ENDS_AT"));
    expect(await rows()).toMatchObject([{ tier: "Free", autorenew: false }]);
    await update({ status: "Active" });
    await update({ tier: "Pro", endsAt: null }); // on purpose
    expect(await rows()).toMatchObject([{ tier: "Pro", endsAt: null }]);
  });

  it("keeps the columns of the app when they pay", async () => {
    const plugin = subscription({
      ...base,
      schema: {
        subscription: {
          additionalFields: {
            seats: { type: "number", defaultValue: 1 },
            note: { type: "string", required: false },
          },
        },
      },
      createDefault: () => ({ seats: 4, note: "from a friend" }),
    });
    const { auth, signUp, rows } = await setup(plugin as unknown as Plugin);
    const { id: referenceId } = await signUp("ana");
    const body = { referenceId, tier: "Pro", modality: "monthly", note: "paid" } as const;
    await auth.api.createSubscription({ body });
    expect(await rows()).toMatchObject([{ tier: "Pro", seats: 4, note: "paid" }]);
  });

  it("does not stop them from deleting the account", async () => {
    const { auth, signUp, rows } = await setup(subscription({ ...base, createDefault: true }));
    const { headers } = await signUp("ana");
    await auth.api.deleteUser({ headers, body: { password: "password-1234" } });
    expect(await rows()).toEqual([]);
  });

  it.each([
    ["ours", ours],
    ["the vanilla one", vanilla],
  ])("puts each new organization on it, with %s", async (_, organizations) => {
    const { auth, errors, signUp, createOrganization, rows } = await setup(
      subscription({ ...base, references: "organization", createDefault: true }),
      organizations,
    );
    const { headers } = await signUp("ana");
    expect(await rows()).toEqual([]);
    const { id } = await createOrganization(headers);
    expect(await rows()).toMatchObject([{ referenceId: id, tier: "Free" }]);
    // One that is refused stores nothing.
    await expect(createOrganization(headers)).rejects.toThrow();
    expect(await rows()).toHaveLength(1);
    expect(errors).toEqual([]);
    await auth.api.deleteOrganization({ headers, body: { organizationId: id } });
    expect(await rows()).toEqual([]);
  });

  it("leaves the one that a hook of the app stored first", async () => {
    const plugin = subscription({ ...base, createDefault: true });
    const { auth, errors, signUp, rows } = await setup({
      ...plugin,
      init: (context) => {
        const { options } = plugin.init(context);
        const { create } = options.databaseHooks.user;
        const after: typeof create.after = async (user, ctx) => {
          await auth.api.createSubscription({
            body: { referenceId: user.id, tier: "Pro", modality: "yearly" },
          });
          await create.after(user, ctx);
        };
        const user = { ...options.databaseHooks.user, create: { after } };
        return { options: { databaseHooks: { user } } };
      },
    });
    await signUp("ana");
    expect(await rows()).toMatchObject([{ tier: "Pro", modality: "yearly" }]);
    expect(errors).toEqual([]);
  });

  it("asks for the columns that need a value, and runs the hooks", async () => {
    const seen: string[] = [];
    const { signUp, rows } = await setup(
      subscription({
        ...base,
        schema: seats,
        createDefault: ({ email }) => ({ seats: String(email).length }),
        hooks: {
          beforeCreate: ({ subscription }) => void seen.push(`before ${subscription.seats}`),
          afterCreate: async ({ subscription }, ctx) =>
            void seen.push(
              `after ${subscription.tier} ${await ctx.context.adapter.count({ model: "user" })}`,
            ),
        },
      }) as unknown as Plugin,
    );
    await signUp("ana");
    expect(await rows()).toMatchObject([{ seats: 15 }]);
    expect(seen).toEqual(["before 15", "after Free 1"]);

    const options = { ...base, schema: seats };
    // @ts-expect-error seats needs a value
    expect(() => subscription({ ...options, createDefault: true })).toThrow();
    // @ts-expect-error seats is a number
    void (() => subscription({ ...options, createDefault: () => ({ seats: "1" }) }));
  });

  it("does not fail the sign-up, and leaves them on the default tier", async () => {
    const { auth, errors, signUp, rows } = await setup(
      subscription({
        ...base,
        createDefault: () => {
          throw new Error("down");
        },
      }),
    );
    const { id, headers } = await signUp("ana");
    expect(await rows()).toEqual([]);
    expect(errors).toEqual([`No default subscription was stored for ${id}`]);
    expect((await auth.api.getSubscription({ headers })).tier._tag).toBe("Free");
  });
});
