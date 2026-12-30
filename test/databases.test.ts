import { execFileSync } from "node:child_process";
import { PGlite } from "@electric-sql/pglite";
import { betterAuth, type BetterAuthOptions } from "better-auth";
import { organization } from "better-auth/plugins/organization";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { prismaAdapter } from "better-auth/adapters/prisma";
import { getMigrations } from "better-auth/db/migration";
import {
  generateDrizzleJson,
  generateMigration,
  generateMySQLDrizzleJson,
  generateMySQLMigration,
} from "drizzle-kit/api";
import { drizzle as drizzleMysql } from "drizzle-orm/mysql2";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import { PGliteDialect } from "kysely";
import { createPool } from "mysql2/promise";
import { PrismaPGlite } from "pglite-prisma-adapter";
import { beforeAll, describe, expect, it, onTestFinished } from "vite-plus/test";
import { subscription } from "../src/subscription/index.js";
import * as mysqlSchema from "./databases/mysql.js";
import * as postgresSchema from "./databases/postgres.js";

type Database = NonNullable<BetterAuthOptions["database"]>;
/** `migrate` is where Better Auth makes the tables, when it can. */
type Open = () => Promise<{ database: Database; migrate?: Database }>;

/** Such as `mysql://root:test@127.0.0.1:3306`. Each test makes a database there, and drops it. */
const MYSQL_URL = process.env.MYSQL_URL;

const openMysql = async () => {
  const name = `test_${crypto.randomUUID().replaceAll("-", "")}`;
  // MySQL only takes a password over TLS, and the certificate of a test server is its own.
  const ssl = { rejectUnauthorized: false };
  const root = createPool({ uri: MYSQL_URL!, ssl });
  await root.query(`create database ${name}`);
  onTestFinished(async () => {
    await root.query(`drop database ${name}`);
    await root.end();
  });
  return { uri: `${MYSQL_URL!.replace(/\/$/, "")}/${name}`, timezone: "Z", ssl };
};

const kyselyPglite = (pglite: PGlite): Database => ({
  dialect: new PGliteDialect({ pglite }),
  type: "postgres",
});

const openPrisma = async (pglite: PGlite) => {
  // Not typed: the client does not exist until it is generated here.
  const client: string = "./databases/.prisma/client.js";
  const { PrismaClient } = await import(client);
  return new PrismaClient({ adapter: new PrismaPGlite(pglite) });
};

const databases: [string, Open, enabled: boolean][] = [
  [
    "Postgres",
    async () => {
      const database = kyselyPglite(new PGlite());
      return { database, migrate: database };
    },
    true,
  ],
  [
    "Postgres with Drizzle",
    async () => {
      const client = new PGlite();
      const tables = await generateMigration(
        generateDrizzleJson({}),
        generateDrizzleJson(postgresSchema),
      );
      await client.exec(tables.join("\n"));
      const db = drizzlePglite(client);
      return { database: drizzleAdapter(db, { provider: "pg", schema: postgresSchema }) };
    },
    true,
  ],
  [
    "Postgres with Prisma",
    async () => {
      const pglite = new PGlite();
      return {
        database: prismaAdapter(await openPrisma(pglite), { provider: "postgresql" }),
        migrate: kyselyPglite(pglite),
      };
    },
    true,
  ],
  [
    "MySQL",
    async () => {
      const pool = createPool(await openMysql());
      onTestFinished(() => pool.end());
      return { database: pool, migrate: pool };
    },
    !!MYSQL_URL,
  ],
  [
    "MySQL with Drizzle",
    async () => {
      const pool = createPool(await openMysql());
      onTestFinished(() => pool.end());
      const tables = await generateMySQLMigration(
        await generateMySQLDrizzleJson({}),
        await generateMySQLDrizzleJson(mysqlSchema),
      );
      for (const table of tables) await pool.query(table);
      const db = drizzleMysql(pool);
      return { database: drizzleAdapter(db, { provider: "mysql", schema: mysqlSchema }) };
    },
    !!MYSQL_URL,
  ],
];

const tiers = { Free: () => ({}), Pro: () => ({}) };
const past = new Date("2020-01-01T00:00:00.123Z");
const soon = new Date(Date.now() + 864e5);
const stripe = { externalId: "sub_1", paymentProvider: "stripe" } as const;
const code = (value: string) => ({ body: { code: value } });

const setup = async (open: Open) => {
  /** What a webhook does while we wait for the provider. */
  const provider = { webhook: async () => {} };
  const call = () => provider.webhook();
  const { database, migrate } = await open();
  const options = (database: Database) =>
    ({
      baseURL: "http://localhost:3000",
      secret: "test-secret-test-secret-test-secret",
      database,
      emailAndPassword: { enabled: true },
      user: { deleteUser: { enabled: true } },
      logger: { disabled: true },
      plugins: [
        subscription({
          timeZone: "UTC",
          default: "Free",
          tiers,
          providers: { stripe: { cancel: call, resume: call }, acme: { cancel: false } },
        }),
      ],
    }) satisfies BetterAuthOptions;
  const auth = betterAuth(options(database));
  if (migrate) await (await getMigrations(options(migrate))).runMigrations();
  const signUp = async (name: string) => {
    const { headers, response } = await auth.api.signUpEmail({
      body: { name, email: `${name}@example.com`, password: "password-1234" },
      returnHeaders: true,
    });
    const cookie = headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
    const { id } = response.user;
    return {
      id,
      headers: new Headers({ cookie }),
      pro: (more: object = {}) =>
        auth.api.createSubscription({
          body: { referenceId: id, tier: "Pro", modality: "monthly", endsAt: soon, ...more },
        }),
      update: async (more: object) =>
        void (await auth.api.updateSubscription({ body: { referenceId: id, ...more } })),
      row: async () => (await auth.api.listSubscriptions({ query: { referenceId: id } }))[0],
    };
  };
  return { auth, provider, signUp };
};

beforeAll(() => {
  execFileSync("pnpm", ["prisma", "generate", "--schema", "test/databases/schema.prisma"]);
}, 60_000);

// Only where Better Auth makes the tables, as the other schemas have no organizations.
for (const [name, open, enabled] of databases.filter(([name]) => !name.includes("with")))
  it.skipIf(!enabled)(
    `organizations and \`createDefault\` on ${name}`,
    { timeout: 30_000 },
    async () => {
      const { database } = await open();
      const auth = betterAuth({
        secret: "test-secret-test-secret-test-secret",
        database,
        emailAndPassword: { enabled: true },
        user: { deleteUser: { enabled: true } },
        logger: { disabled: true },
        plugins: [
          organization(),
          subscription({
            references: "organization",
            timeZone: "UTC",
            default: "Free",
            tiers,
            createDefault: true,
            providers: { acme: { cancel: false } },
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
      const [ana, luis] = [await signUp("ana"), await signUp("luis")];
      const { id } = await auth.api.createOrganization({
        headers: ana.headers,
        body: { name: "Uno", slug: "uno" },
      });
      await auth.api.addMember({ body: { userId: luis.id, organizationId: id, role: "member" } });
      const rows = () => auth.api.listSubscriptions({ query: { referenceId: id } });
      expect(await rows()).toMatchObject([{ tier: "Free", endsAt: null }]);

      const body = {
        referenceId: id,
        tier: "Pro",
        modality: "monthly",
        paymentProvider: "acme",
      } as const;
      const results = await Promise.allSettled(
        [1, 2, 3].map(() => auth.api.createSubscription({ body })),
      );
      expect(results.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
      expect(await rows()).toMatchObject([{ tier: "Pro", autorenew: true }]);

      const remove = () =>
        auth.api.deleteUser({ headers: ana.headers, body: { password: "password-1234" } });
      await expect(remove()).rejects.toMatchObject(code("SUBSCRIPTION_RENEWS"));
      await auth.api.updateSubscription({ body: { referenceId: id, endsAt: null } });
      await auth.api.cancelSubscription({ headers: ana.headers });
      expect((await rows())[0]!.endsAt).toBeInstanceOf(Date);
      await remove();
    },
  );

for (const [name, open, enabled] of databases)
  describe.skipIf(!enabled)(name, { timeout: 30_000 }, () => {
    it("stores every column, and lists by date", async () => {
      const { auth, signUp } = await setup(open);
      const [ana, luis, eva] = [await signUp("ana"), await signUp("luis"), await signUp("eva")];
      await ana.pro({ ...stripe, startsAt: past, endsAt: past });
      await luis.pro({ autorenew: false });
      await eva.pro({ endsAt: null });
      expect(await ana.row()).toMatchObject({
        ...stripe,
        referenceId: ana.id,
        tier: "Pro",
        modality: "monthly",
        status: "Active",
        autorenew: true,
        startsAt: past,
        endsAt: past,
        nextBillingDate: past,
      });
      expect(await eva.row()).toMatchObject({
        externalId: null,
        paymentProvider: null,
        endsAt: null,
        nextBillingDate: null,
      });
      const list = async (query: object) =>
        (await auth.api.listSubscriptions({ query })).map(({ referenceId }) => referenceId);
      const after = new Date(soon.getTime() + 1);
      expect(await list({ nextBillingDate: { before: after } })).toEqual([ana.id, luis.id]);
      expect(await list({ nextBillingDate: { after: past, before: soon } })).toEqual([ana.id]);
      expect(await list({ autorenew: false })).toEqual([luis.id]);
      expect(await list({ externalId: "sub_1", paymentProvider: "stripe" })).toEqual([ana.id]);
    });

    it("keeps one of several creates at once", async () => {
      const { auth, signUp } = await setup(open);
      const ana = await signUp("ana");
      const results = await Promise.allSettled([1, 2, 3, 4].map(() => ana.pro()));
      const failed = results.filter((result) => result.status === "rejected");
      expect(failed).toHaveLength(3);
      for (const { reason } of failed) expect(reason).toMatchObject(code("SUBSCRIPTION_EXISTS"));
      expect(await auth.api.listSubscriptions()).toHaveLength(1);
    });

    it("cancels and resumes, at the provider and not, with an end and without", async () => {
      const { auth, signUp } = await setup(open);
      for (const [name, more] of Object.entries({
        ana: stripe,
        luis: { paymentProvider: "acme" },
        eva: { ...stripe, endsAt: null },
      })) {
        const { headers, pro, row } = await signUp(name);
        await pro(more);
        await auth.api.cancelSubscription({ headers });
        expect((await row())!.autorenew).toBe(false);
        await auth.api.resumeSubscription({ headers });
        expect(await row()).toMatchObject({ autorenew: true, status: "Active" });
      }
    });

    it("does not write over a webhook that came while we waited", async () => {
      const { auth, provider, signUp } = await setup(open);
      const { headers, pro, update, row } = await signUp("ana");
      await pro({ ...stripe, autorenew: false });

      for (const status of ["Cancelled", "ActionRequired"]) {
        await update({ status: "Active", endsAt: soon });
        provider.webhook = () => update({ status, endsAt: past });
        await expect(auth.api.resumeSubscription({ headers })).rejects.toMatchObject(
          code("SUBSCRIPTION_ENDED"),
        );
        expect(await row()).toMatchObject({ status, autorenew: false, endsAt: past });
      }

      await update({ status: "Active", endsAt: soon });
      provider.webhook = () => update({ autorenew: true });
      await auth.api.resumeSubscription({ headers });
      expect((await row())!.autorenew).toBe(true);

      provider.webhook = () => update({ externalId: "sub_2" });
      await expect(auth.api.cancelSubscription({ headers })).rejects.toMatchObject(
        code("SUBSCRIPTION_CHANGED"),
      );
      expect(await row()).toMatchObject({ externalId: "sub_2", autorenew: true });
    });

    it("refuses to delete who renews, and then deletes both", async () => {
      const { auth, signUp } = await setup(open);
      const { headers, pro } = await signUp("ana");
      await pro();
      const remove = () => auth.api.deleteUser({ headers, body: { password: "password-1234" } });
      await expect(remove()).rejects.toMatchObject(code("SUBSCRIPTION_RENEWS"));
      await auth.api.cancelSubscription({ headers });
      await remove();
      expect(await auth.api.listSubscriptions()).toEqual([]);
    });
  });
