import { betterAuth, type BetterAuthPlugin, type SecondaryStorage } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { createAuthClient } from "better-auth/client";
import { emailOTP } from "better-auth/plugins";
import { createAccessControl } from "better-auth/plugins/access";
import { organization as official } from "better-auth/plugins/organization";
import { defaultStatements, ownerAc } from "better-auth/plugins/organization/access";
import { describe, expect, expectTypeOf, it, vi } from "vite-plus/test";
import { inferOrgAdditionalFields } from "better-auth/client/plugins";
import { inferOrganization, organizationClient } from "../src/organization/client.js";
import { organization } from "../src/organization/index.js";

const BASE_URL = "http://localhost:3000";

const ac = createAccessControl({ ...defaultStatements, scanner: ["scan"] } as const);
const roles = {
  owner: ac.newRole({ ...ownerAc.statements, scanner: ["scan"] }),
  door: ac.newRole({ scanner: ["scan"] }),
};

const createTables = () => ({
  user: [] as Record<string, unknown>[],
  session: [] as Record<string, unknown>[],
  account: [],
  verification: [],
  organization: [] as Record<string, unknown>[],
  member: [] as Record<string, unknown>[],
  invitation: [] as Record<string, unknown>[],
});

const createSecondaryStorage = (): SecondaryStorage => {
  const values = new Map<string, string>();
  return {
    get: (key) => values.get(key) ?? null,
    set: (key, value) => void values.set(key, value),
    delete: (key) => void values.delete(key),
    getAndDelete: (key) => {
      const value = values.get(key) ?? null;
      values.delete(key);
      return value;
    },
    increment: (key) => {
      const next = Number(values.get(key) ?? 0) + 1;
      values.set(key, String(next));
      return next;
    },
  };
};

const setup = <P extends BetterAuthPlugin>(plugin: P, secondaryStorage?: SecondaryStorage) => {
  const db = createTables();
  const codes = new Map<string, string>();
  const auth = betterAuth({
    baseURL: BASE_URL,
    secret: "test-secret-test-secret-test-secret",
    database: memoryAdapter(db),
    ...(secondaryStorage && { secondaryStorage }),
    logger: { disabled: true },
    rateLimit: { enabled: false },
    plugins: [
      plugin,
      emailOTP({ sendVerificationOTP: async ({ email, otp }) => void codes.set(email, otp) }),
    ],
  });
  const post = (path: string, body: object, headers = new Headers()) => {
    const all = new Headers(headers);
    all.set("content-type", "application/json");
    all.set("origin", BASE_URL);
    return auth.handler(
      new Request(`${BASE_URL}/api/auth${path}`, {
        method: "POST",
        headers: all,
        body: JSON.stringify(body),
      }),
    );
  };
  const signIn = async (email: string) => {
    await post("/email-otp/send-verification-otp", { email, type: "sign-in" });
    const response = await post("/sign-in/email-otp", { email, otp: codes.get(email) });
    const cookie = response.headers.getSetCookie().map((c) => c.split(";")[0]);
    return new Headers({ cookie: cookie.join("; ") });
  };
  return { auth, db, post, signIn };
};

// Most tests reuse `create("uno")`-style helpers as a slug, which needs a generated one.
const options = { ac, roles, creatorRole: "owner" } as const;
const extras = { slug: "from-name" } as const;

describe.each([
  { sessions: "database", storage: () => undefined },
  { sessions: "secondary storage", storage: createSecondaryStorage },
])("with sessions in $sessions", ({ storage }) => {
  it("resumes new sessions on the last active organization", async () => {
    const { auth, signIn } = setup(organization({ ...options, ...extras }), storage());
    const headers = await signIn("ana@example.com");
    const resumed = async () => {
      const session = await auth.api.getSession({ headers: await signIn("ana@example.com") });
      const active = session?.session.activeOrganizationId ?? null;
      expect(session?.user.lastActiveOrganizationId ?? null).toBe(active);
      return active;
    };
    const create = (slug: string, extra = {}) =>
      auth.api.createOrganization({ headers, body: { name: slug, ...extra } });

    expect(await resumed()).toBeNull();
    const one = await create("uno");
    expect(await resumed()).toBe(one.id);
    const two = await create("dos");
    expect(await resumed()).toBe(two.id);
    await auth.api.setActiveOrganization({ headers, body: { organizationId: one.id } });
    expect(await resumed()).toBe(one.id);

    // Neither is a switch to another organization.
    await create("tres", { keepCurrentActiveOrganization: true });
    await auth.api.setActiveOrganization({ headers, body: { organizationId: null } });
    expect(await resumed()).toBe(one.id);
  });

  it("resumes on an accepted invitation, unless the membership row is gone", async () => {
    const { auth, db, signIn } = setup(
      organization({ ...options, ...extras, sendInvitationEmail: async () => {} }),
      storage(),
    );
    const owner = await signIn("ana@example.com");
    const org = await auth.api.createOrganization({
      headers: owner,
      body: { name: "Uno" },
    });
    const invitation = await auth.api.createInvitation({
      headers: owner,
      body: { email: "luis@example.com", role: "door", organizationId: org.id },
    });
    await auth.api.acceptInvitation({
      headers: await signIn("luis@example.com"),
      body: { invitationId: invitation.id },
    });
    const active = async () =>
      (await auth.api.getSession({ headers: await signIn("luis@example.com") }))?.session
        .activeOrganizationId;
    expect(await active()).toBe(org.id);

    db.member = db.member.filter(({ role }) => role !== "door");
    expect(await active()).toBeFalsy();
  });

  const createTeam = async () => {
    const { auth, post, signIn } = setup(
      organization({ ...options, ...extras, sendInvitationEmail: async () => {} }),
      storage(),
    );
    const owner = await signIn("ana@example.com");
    const create = (slug: string) =>
      auth.api.createOrganization({ headers: owner, body: { name: slug } });
    const join = async (organizationId: string) => {
      const { id } = await auth.api.createInvitation({
        headers: owner,
        body: { email: "luis@example.com", role: "door", organizationId },
      });
      const headers = await signIn("luis@example.com");
      await auth.api.acceptInvitation({ headers, body: { invitationId: id } });
      return headers;
    };
    const state = async (headers: Headers) => {
      const session = await auth.api.getSession({ headers });
      return [
        session?.session.activeOrganizationId ?? null,
        session?.user.lastActiveOrganizationId ?? null,
      ];
    };
    const one = await create("uno");
    return { auth, post, signIn, owner, create, join, state, one };
  };

  it("clears a kicked user, on every open session", async () => {
    const { auth, post, signIn, owner, join, state, one } = await createTeam();
    const phone = await join(one.id);
    const laptop = await signIn("luis@example.com");
    expect(await state(laptop)).toEqual([one.id, one.id]);

    const refused = await post(
      "/organization/remove-member",
      { memberIdOrEmail: "ana@example.com", organizationId: one.id },
      phone,
    );
    expect(refused.ok).toBe(false);
    expect(await state(owner)).toEqual([one.id, one.id]);

    await auth.api.removeMember({
      headers: owner,
      body: { memberIdOrEmail: "luis@example.com", organizationId: one.id },
    });
    expect(await state(phone)).toEqual([null, null]);
    expect(await state(laptop)).toEqual([null, null]);
    expect(await state(await signIn("luis@example.com"))).toEqual([null, null]);
    expect(await state(owner)).toEqual([one.id, one.id]);
  });

  it("clears a user who leaves, but not their other organizations", async () => {
    const { auth, create, join, state, one } = await createTeam();
    const two = await create("dos");
    const phone = await join(one.id);
    const laptop = await join(two.id);
    expect(await state(phone)).toEqual([one.id, two.id]);

    await auth.api.leaveOrganization({ headers: laptop, body: { organizationId: one.id } });
    expect(await state(phone)).toEqual([null, two.id]);
    expect(await state(laptop)).toEqual([two.id, two.id]);

    await auth.api.leaveOrganization({ headers: laptop, body: { organizationId: two.id } });
    expect(await state(laptop)).toEqual([null, null]);
  });

  it("clears every member of a deleted organization", async () => {
    const { auth, post, owner, join, state, one } = await createTeam();
    const member = await join(one.id);

    const body = { organizationId: one.id };
    expect((await post("/organization/delete", body, member)).status).toBe(403);
    expect(await state(member)).toEqual([one.id, one.id]);

    await auth.api.deleteOrganization({ headers: owner, body });
    expect(await state(member)).toEqual([null, null]);
    expect(await state(owner)).toEqual([null, null]);
  });
});

it("does not let a user write the last active organization", async () => {
  const { db, post, signIn } = setup(organization({ ...options, ...extras }));
  const headers = await signIn("ana@example.com");
  await post("/update-user", { name: "Ana", lastActiveOrganizationId: "other" }, headers);
  expect(db.user[0]?.lastActiveOrganizationId).toBeFalsy();
});

describe("slug", () => {
  it('"manual" (the default) behaves exactly like the official plugin', async () => {
    const { auth, post, signIn } = setup(organization(options));
    const headers = await signIn("ana@example.com");

    expect((await post("/organization/create", { name: "Uno" }, headers)).status).toBe(400);
    const org = await auth.api.createOrganization({ headers, body: { name: "Uno", slug: "uno" } });
    expect(org.slug).toBe("uno");

    expect(
      (
        await post(
          "/organization/update",
          { organizationId: org.id, data: { slug: "dos" } },
          headers,
        )
      ).status,
    ).toBe(200);
    const full = await auth.api.getFullOrganization({ headers, query: { organizationId: org.id } });
    expect(full).toMatchObject({ slug: "dos" });
  });

  it('"from-name" derives the slug, and renaming keeps it', async () => {
    const { auth, post, signIn } = setup(organization({ ...options, slug: "from-name" }));
    const headers = await signIn("ana@example.com");
    const create = (body: object) => post("/organization/create", body, headers);

    const org = await auth.api.createOrganization({ headers, body: { name: " Peña & Música! " } });
    expect(org.slug).toBe("pena-musica");

    // Sent by hand, past the types.
    expect(await (await create({ name: "Otra", slug: "mine" })).json()).toMatchObject({
      slug: "otra",
    });
    expect((await create({ name: "PEÑA música" })).status).toBe(400);
    expect((await create({ name: "¡!" })).status).toBe(400);
    expect((await create({ name: 5 })).status).toBe(400);
    expect((await create({})).status).toBe(400);

    const update = (data: unknown) =>
      post("/organization/update", { organizationId: org.id, data }, headers);
    expect((await update({ name: "Nuevo nombre", slug: "mine" })).status).toBe(200);
    expect((await update(undefined)).status).toBe(400);
    const full = await auth.api.getFullOrganization({
      headers,
      query: { organizationId: org.id },
    });
    expect(full).toMatchObject({ name: "Nuevo nombre", slug: "pena-musica" });
  });

  it('"from-name-unique" appends -2, -3, ... when the derived slug is taken', async () => {
    const { auth, signIn } = setup(organization({ ...options, slug: "from-name-unique" }));
    const headers = await signIn("ana@example.com");
    const create = (name: string) => auth.api.createOrganization({ headers, body: { name } });

    expect((await create("Uno")).slug).toBe("uno");
    expect((await create("Uno")).slug).toBe("uno-2");
    expect((await create("Uno")).slug).toBe("uno-3");
    expect((await create("Dos")).slug).toBe("dos");
  });
});

it("reports a failed invitation email, and lets the organizer try again", async () => {
  const send = vi.fn(async () => {});
  send.mockRejectedValueOnce(new Error("email provider down"));
  const { auth, db, post, signIn } = setup(
    organization({ ...options, ...extras, sendInvitationEmail: send }),
  );
  const headers = await signIn("ana@example.com");
  const org = await auth.api.createOrganization({ headers, body: { name: "Uno" } });
  const invite = (extra = {}) =>
    post(
      "/organization/invite-member",
      { email: "luis@example.com", role: "door", organizationId: org.id, ...extra },
      headers,
    );

  const failed = await invite();
  expect(failed.status).toBe(500);
  expect(await failed.json()).toMatchObject({ code: "INVITATION_EMAIL_FAILED" });
  expect(db.invitation.map(({ status }) => status)).toEqual(["canceled"]);

  expect((await invite()).status).toBe(200);
  expect(db.invitation.map(({ status }) => status)).toEqual(["canceled", "pending"]);

  // A failed resend keeps the invitation that was already sent.
  send.mockRejectedValueOnce(new Error("email provider down"));
  expect((await invite({ resend: true })).status).toBe(500);
  expect(db.invitation.map(({ status }) => status)).toEqual(["canceled", "pending"]);
});

it("keeps the official checks on invitations", async () => {
  const send = vi.fn(async () => {});
  const { auth, post, signIn } = setup(
    organization({ ...options, ...extras, sendInvitationEmail: send }),
  );
  const owner = await signIn("ana@example.com");
  const org = await auth.api.createOrganization({
    headers: owner,
    body: { name: "Uno" },
  });
  const invite = async (email: string) =>
    post(
      "/organization/invite-member",
      { email: "x@example.com", role: "door", organizationId: org.id },
      email ? await signIn(email) : undefined,
    );

  expect((await invite("")).status).toBe(401);
  expect((await invite("stranger@example.com")).status).toBe(400);

  const { id } = await auth.api.createInvitation({
    headers: owner,
    body: { email: "luis@example.com", role: "door", organizationId: org.id },
  });
  await auth.api.acceptInvitation({
    headers: await signIn("luis@example.com"),
    body: { invitationId: id },
  });
  expect((await invite("luis@example.com")).status).toBe(403);
  expect(send).toHaveBeenCalledTimes(1);
});

// Why `createInvitation` is replaced. If this fails, upstream reports it now: drop the override.
it("the official plugin answers success when the email fails", async () => {
  const { post, signIn } = setup(
    official({
      ...options,
      sendInvitationEmail: async () => {
        throw new Error("email provider down");
      },
    }),
  );
  const headers = await signIn("ana@example.com");
  const created = await post("/organization/create", { name: "Uno", slug: "uno" }, headers);
  const { id: organizationId } = (await created.json()) as { id: string };
  const body = { email: "luis@example.com", role: "door", organizationId };
  expect((await post("/organization/invite-member", body, headers)).status).toBe(200);
});

it("keeps the inferred types of the official plugin", () => {
  const config = {
    ...options,
    schema: { organization: { additionalFields: { ruc: { type: "string", required: true } } } },
  } as const;
  const ours = () => betterAuth({ plugins: [organization({ ...config, ...extras })] });
  const upstream = () => betterAuth({ plugins: [official(config)] });
  type Ours = ReturnType<typeof ours>;
  type Official = ReturnType<typeof upstream>;

  expectTypeOf<Ours["$Infer"]["Organization"]>().toEqualTypeOf<
    Official["$Infer"]["Organization"]
  >();
  expectTypeOf<Ours["$Infer"]["Member"]>().toEqualTypeOf<Official["$Infer"]["Member"]>();
  type Created<A extends Ours | Official> = Awaited<ReturnType<A["api"]["createOrganization"]>>;
  expectTypeOf<Created<Ours>>().toEqualTypeOf<Created<Official>>();
  type Create = NonNullable<Parameters<Ours["api"]["createOrganization"]>[0]>["body"];
  type Update = NonNullable<Parameters<Ours["api"]["updateOrganization"]>[0]>["body"];
  const server = {
    create: { name: "a", ruc: "1" } satisfies Create,
    // @ts-expect-error `ruc` is required
    missing: { name: "a" } satisfies Create,
    // @ts-expect-error the slug comes from the name
    slug: { name: "a", ruc: "1", slug: "a" } satisfies Create,
    rename: { data: { name: "b" } } satisfies Update,
    // @ts-expect-error the slug never changes
    move: { data: { slug: "b" } } satisfies Update,
  };
  expectTypeOf(server).toBeObject();
  expectTypeOf<Parameters<Ours["api"]["createInvitation"]>>().toEqualTypeOf<
    Parameters<Official["api"]["createInvitation"]>
  >();

  const bare = () => betterAuth({ plugins: [organization()] });
  expectTypeOf<ReturnType<typeof bare>["api"]>().toHaveProperty("createOrganization");

  const teams = () => betterAuth({ plugins: [organization({ teams: { enabled: true } })] });
  expectTypeOf<ReturnType<typeof teams>["api"]>().toHaveProperty("createTeam");

  const client = createAuthClient({
    plugins: [
      organizationClient({ ac, roles, schema: inferOrgAdditionalFields<Ours>(), ...extras }),
    ],
  });
  const browser = {
    create: async () => {
      const { data } = await client.organization.create({ name: "a", ruc: "1" });
      expectTypeOf(data!.slug).toBeString();
    },
    // @ts-expect-error `ruc` is required
    missing: () => client.organization.create({ name: "a" }),
    // @ts-expect-error the slug comes from the name
    slug: () => client.organization.create({ name: "a", ruc: "1", slug: "a" }),
    rename: () => client.organization.update({ data: { name: "b" } }),
    // @ts-expect-error the slug never changes
    move: () => client.organization.update({ data: { slug: "b" } }),
    join: async () => {
      const { data } = await client.organization.join({ token: "t", name: "Luis" });
      expectTypeOf(data!.isNewUser).toBeBoolean();
    },
    // @ts-expect-error the token is required
    tokenless: () => client.organization.join({ name: "Luis" }),
    invite: () => client.organization.inviteMember({ email: "a@b.co", role: "door" }),
  };
  expectTypeOf(browser).toBeObject();
});

it("works without options, as the official one", async () => {
  const { auth, signIn } = setup(organization());
  const headers = await signIn("ana@example.com");
  const org = await auth.api.createOrganization({ headers, body: { name: "Uno", slug: "uno" } });
  expect(org.slug).toBe("uno");
});

it("infers the options of the client from the server", () => {
  const otp = emailOTP({ sendVerificationOTP: async () => {} });
  const full = () =>
    betterAuth({
      plugins: [
        otp,
        organization({
          ac,
          roles,
          slug: "from-name",
          teams: { enabled: true },
          dynamicAccessControl: { enabled: true },
          schema: {
            organization: { additionalFields: { ruc: { type: "string", required: true } } },
          },
        }),
      ],
    });
  const bare = () => betterAuth({ plugins: [otp, organization()] });
  expect(inferOrganization<ReturnType<typeof full>>()).toEqual({});

  const client = createAuthClient({
    plugins: [organizationClient({ ...inferOrganization<ReturnType<typeof full>>(), ac, roles })],
  });
  const plain = createAuthClient({
    plugins: [organizationClient({ ...inferOrganization<ReturnType<typeof bare>>() })],
  });
  const browser = {
    create: () => client.organization.create({ name: "a", ruc: "1" }),
    // @ts-expect-error `ruc` is required
    missing: () => client.organization.create({ name: "a" }),
    // @ts-expect-error the slug comes from the name
    slug: () => client.organization.create({ name: "a", ruc: "1", slug: "a" }),
    team: () => client.organization.createTeam({ name: "t" }),
    role: () => client.organization.createRole({ role: "r", permission: { scanner: ["scan"] } }),
    invite: () => client.organization.inviteMember({ email: "a@b.co", role: "door" }),
    plain: () => plain.organization.create({ name: "a", slug: "a" }),
    // @ts-expect-error the slug is manual
    slugless: () => plain.organization.create({ name: "a" }),
    // @ts-expect-error there are no teams
    teamless: () => plain.organization.createTeam({ name: "t" }),
  };
  expectTypeOf(browser).toBeObject();
});
