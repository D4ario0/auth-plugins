import { DatabaseSync } from "node:sqlite";
import { PGlite } from "@electric-sql/pglite";
import { betterAuth, type BetterAuthOptions, type SecondaryStorage } from "better-auth";
import { createAuthClient } from "better-auth/client";
import { getMigrations } from "better-auth/db/migration";
import type { OrganizationOptions } from "better-auth/plugins/organization";
import { PGliteDialect } from "kysely";
import { describe, expect, it, vi } from "vite-plus/test";
import { organizationClient } from "../src/organization/client.js";
import { organization } from "../src/organization/index.js";

const baseURL = "http://localhost:3000";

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

const setup = async (
  more: Partial<BetterAuthOptions> = {},
  organizationOptions: OrganizationOptions = {},
) => {
  const tokens: string[] = [];
  const database = new DatabaseSync(":memory:");
  const createAuth = (changes: Partial<BetterAuthOptions> = {}) =>
    betterAuth({
      baseURL,
      secret: "test-secret-test-secret-test-secret",
      database,
      emailAndPassword: { enabled: true },
      logger: { disabled: true },
      rateLimit: { enabled: false },
      ...more,
      ...changes,
      plugins: [
        organization({
          requireEmailVerificationOnInvitation: true,
          ...organizationOptions,
          sendJoinEmail: async ({ token }) => void tokens.push(token),
        }),
      ],
    });
  const auth = createAuth();
  await (await getMigrations(auth.options)).runMigrations();
  const { adapter } = await auth.$context;
  const cookies = (headers: Headers) =>
    new Headers({
      cookie: headers
        .getSetCookie()
        .map((c) => c.split(";")[0])
        .join("; "),
    });
  const signUp = async (name: string) => {
    const body = { name, email: `${name}@example.com`, password: "password-1234" };
    return cookies((await auth.api.signUpEmail({ body, returnHeaders: true })).headers);
  };
  const owner = await signUp("ana");
  const org = await auth.api.createOrganization({
    headers: owner,
    body: { name: "Uno", slug: "uno" },
  });
  const invite = async (extra = {}) => {
    const invitation = await auth.api.createInvitation({
      headers: owner,
      body: { email: "Luis@example.com", role: "member", organizationId: org.id, ...extra },
    });
    return { invitation, token: tokens.at(-1)! };
  };
  const join = async (body: object, server = auth) => {
    const response = await server.handler(
      new Request(`${baseURL}/api/auth/organization/join`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: baseURL },
        body: JSON.stringify(body),
      }),
    );
    const session = await server.api.getSession({ headers: cookies(response.headers) });
    return { status: response.status, body: (await response.json()) as any, session };
  };
  const users = () => adapter.count({ model: "user" });
  return { auth, createAuth, tokens, adapter, owner, org, signUp, invite, join, users };
};

const invalid = { status: 400, body: { code: "INVALID_JOIN_TOKEN" }, session: null };

describe.each<[string, () => Partial<BetterAuthOptions>]>([
  ["SQLite", () => ({})],
  ["secondary storage", () => ({ secondaryStorage: createSecondaryStorage() })],
  [
    "Postgres",
    () => ({
      database: {
        dialect: new PGliteDialect({ pglite: new PGlite() }),
        type: "postgres",
        transaction: true,
      },
    }),
  ],
])("joining with %s", { timeout: 30_000 }, (_, database) => {
  it("creates the user, signs in and accepts, once", async () => {
    const { invite, join, org, users } = await setup(database());
    const { token } = await invite();
    const joined = await join({ token, name: "Luis" });
    expect(joined).toMatchObject({
      status: 200,
      body: { isNewUser: true, member: { role: "member" }, invitation: { status: "accepted" } },
      session: {
        user: {
          name: "Luis",
          email: "luis@example.com",
          emailVerified: true,
          lastActiveOrganizationId: org.id,
        },
        session: { activeOrganizationId: org.id },
      },
    });
    expect(await join({ token })).toMatchObject(invalid);
    expect(await users()).toBe(2);
  });

  it("leaves no user behind when the organization is full, and the token still works", async () => {
    let membershipLimit = 1;
    const { adapter, invite, join, users } = await setup(database(), {
      membershipLimit: async () => membershipLimit,
    });
    const { token } = await invite();
    expect(await join({ token })).toMatchObject({ status: 403, session: null });
    expect(await users()).toBe(1);
    expect(await adapter.count({ model: "member" })).toBe(1);
    membershipLimit = 2;
    expect((await join({ token })).status).toBe(200);
  });
});

it("signs in who already has an account, and keeps their name and password", async () => {
  const { auth, adapter, invite, join, signUp } = await setup();
  await signUp("luis");
  await adapter.update({
    model: "user",
    where: [{ field: "email", value: "luis@example.com" }],
    update: { emailVerified: true },
  });
  const joined = await join({ token: (await invite()).token, name: "Other" });
  expect(joined).toMatchObject({ body: { isNewUser: false }, session: { user: { name: "luis" } } });
  const body = { email: "luis@example.com", password: "password-1234" };
  expect((await auth.api.signInEmail({ body })).user.email).toBe("luis@example.com");
});

it("throws out who signed up with the email without proving it", async () => {
  const { auth, invite, join, signUp } = await setup();
  const squatter = await signUp("luis");
  const joined = await join({ token: (await invite()).token });
  expect(joined.session?.user.emailVerified).toBe(true);
  expect(await auth.api.getSession({ headers: squatter })).toBeNull();
  const body = { email: "luis@example.com", password: "password-1234" };
  await expect(auth.api.signInEmail({ body })).rejects.toThrow();
});

it("refuses anything but the emailed token of a pending invitation", async () => {
  const { auth, adapter, invite, join, owner, users } = await setup();
  const { invitation, token } = await invite();
  expect(JSON.stringify(invitation)).not.toContain(token);
  for (const guess of [invitation.id, "", "x"])
    expect(await join({ token: guess })).toMatchObject(invalid);

  await auth.api.cancelInvitation({ headers: owner, body: { invitationId: invitation.id } });
  expect(await join({ token })).toMatchObject(invalid);

  const next = await invite();
  await adapter.update({
    model: "invitation",
    where: [{ field: "id", value: next.invitation.id }],
    update: { expiresAt: new Date(0) },
  });
  expect(await join({ token: next.token })).toMatchObject(invalid);
  expect(await users()).toBe(1);
});

it("sends a token that works on a resend, and joins the team", async () => {
  const { auth, adapter, invite, join, org, owner } = await setup({}, { teams: { enabled: true } });
  const team = await (auth.api as any).createTeam({
    headers: owner,
    body: { name: "Door", organizationId: org.id },
  });
  const first = await invite({ teamId: team.id });
  const { token } = await invite({ teamId: team.id, resend: true });
  expect(token).not.toBe(first.token);
  expect(await join({ token })).toMatchObject({
    status: 200,
    session: { session: { activeOrganizationId: org.id, activeTeamId: team.id } },
  });
  expect(await join({ token: first.token })).toMatchObject(invalid);
  expect(
    await adapter.count({ model: "teamMember", where: [{ field: "teamId", value: team.id }] }),
  ).toBeGreaterThan(0);
});

it("clears the team too, when the membership is lost", async () => {
  const { auth, adapter, invite, join, org, owner } = await setup({}, { teams: { enabled: true } });
  const team = await (auth.api as any).createTeam({
    headers: owner,
    body: { name: "Door", organizationId: org.id },
  });
  const { session } = await join({ token: (await invite({ teamId: team.id })).token });
  await auth.api.removeMember({
    headers: owner,
    body: { memberIdOrEmail: "luis@example.com", organizationId: org.id },
  });
  const [row] = await adapter.findMany<Record<string, unknown>>({
    model: "session",
    where: [{ field: "userId", value: session!.user.id }],
  });
  expect(row).toMatchObject({ activeOrganizationId: null, activeTeamId: null });
});

it("refreshes the session of the client after joining", async () => {
  const { auth, invite, org } = await setup();
  let cookie = "";
  const client = createAuthClient({
    baseURL,
    plugins: [organizationClient()],
    fetchOptions: {
      customFetchImpl: async (input, init) => {
        const headers = new Headers(init?.headers);
        headers.set("origin", baseURL);
        if (cookie) headers.set("cookie", cookie);
        const response = await auth.handler(new Request(input, { ...init, headers }));
        const set = response.headers.getSetCookie().map((c) => c.split(";")[0]);
        if (set.length) cookie = set.join("; ");
        return response;
      },
    },
  });
  let signals = 0;
  client.$store.listen("$sessionSignal", () => void (signals += 1));
  const before = signals;
  const { data } = await client.organization.join({ token: (await invite()).token });
  expect(data?.isNewUser).toBe(true);
  await vi.waitFor(() => expect(signals).toBeGreaterThan(before));
  expect((await client.getSession()).data?.session.activeOrganizationId).toBe(org.id);
});

it.each([
  ["plain", undefined, true],
  ["hashed", "hashed", false],
  ["hashed by prefix", { default: "plain", overrides: { "organization-join:": "hashed" } }, false],
] as const)(
  "stores the token as Better Auth is told to: %s",
  async (_, storeIdentifier, readable) => {
    const { adapter, invite, join } = await setup(
      storeIdentifier ? { verification: { storeIdentifier } } : {},
    );
    const { token } = await invite();
    const stored = JSON.stringify(await adapter.findMany({ model: "verification" }));
    expect(stored.includes(token)).toBe(readable);
    expect((await join({ token })).status).toBe(200);
    expect(await adapter.count({ model: "verification" })).toBe(0);
  },
);

it.each<[string, () => Partial<BetterAuthOptions>]>([
  ["the database", () => ({})],
  ["secondary storage", () => ({ secondaryStorage: createSecondaryStorage() })],
])("keeps pending links working when hashing is turned on, in %s", async (_, storage) => {
  const { createAuth, invite, join, org } = await setup(storage());
  const { token } = await invite();
  const hashing = createAuth({ verification: { storeIdentifier: "hashed" } });
  expect(await join({ token }, hashing)).toMatchObject({
    status: 200,
    session: { session: { activeOrganizationId: org.id } },
  });
  expect(await join({ token }, hashing)).toMatchObject(invalid);
});

// The plain token is looked up, and only its hash is stored.
it.each<[string, () => Partial<BetterAuthOptions>]>([
  ["the database", () => ({})],
  ["secondary storage", () => ({ secondaryStorage: createSecondaryStorage() })],
])("needs a resend when hashing is turned off, in %s", async (_, storage) => {
  const { createAuth, invite, join, org, owner, tokens, users } = await setup({
    ...storage(),
    verification: { storeIdentifier: "hashed" },
  });
  const { token } = await invite();
  const plain = createAuth({ verification: { storeIdentifier: "plain" } });
  expect(await join({ token }, plain)).toMatchObject(invalid);
  expect(await users()).toBe(1);

  await plain.api.createInvitation({
    headers: owner,
    body: { email: "luis@example.com", role: "member", organizationId: org.id, resend: true },
  });
  expect((await join({ token: tokens.at(-1)! }, plain)).status).toBe(200);
});
