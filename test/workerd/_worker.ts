import { DurableObject } from "cloudflare:workers";
import { betterAuth } from "better-auth";
import { getMigrations } from "better-auth/db/migration";
import { DOSqliteDialect } from "@oselvar/kysely-cloudflare/do";
import { Kysely } from "kysely";
import {
  asSecondaryStorage,
  expiredSessionCleanup,
} from "../../src/adapter/secondaryStorage/DurableObject.js";
import { organization, subscription } from "../../src/index.js";

export const tiers = { Free: () => ({ limit: 15 }), Pro: () => ({ limit: 900, seats: 5 }) };

const createAuth = (storage: DurableObjectStorage) =>
  betterAuth({
    baseURL: "http://localhost",
    secret: "test-secret-test-secret-test-secret",
    database: {
      db: new Kysely({ dialect: new DOSqliteDialect({ sql: storage.sql }) }),
      type: "sqlite",
    },
    secondaryStorage: asSecondaryStorage(storage),
    emailAndPassword: { enabled: true },
    plugins: [
      organization({ slug: "from-name" }),
      subscription({
        references: "organization",
        timeZone: "America/Guayaquil",
        default: "Free",
        tiers,
      }),
    ],
  });

export class Auth extends DurableObject {
  readonly #auth = createAuth(this.ctx.storage);

  constructor(ctx: DurableObjectState, env: object) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      await (await getMigrations(this.#auth.options)).runMigrations();
      if ((await ctx.storage.getAlarm()) === null) await this.#scheduleCleanup();
    });
  }

  override fetch(request: Request) {
    return this.#auth.handler(request);
  }

  auth() {
    return this.#auth.api;
  }

  async subscription(headers: Headers) {
    const { tier, ...rest } = await this.#auth.api.getSubscription({ headers });
    return { ...rest, tier: tier._tag };
  }

  override async alarm() {
    expiredSessionCleanup(this.ctx.storage);
    await this.#scheduleCleanup();
  }

  #scheduleCleanup() {
    return this.ctx.storage.setAlarm(Temporal.Now.instant().add({ hours: 24 }).epochMilliseconds);
  }
}

/** Only the storage, for a Better Auth that runs in the Worker. */
export class AuthStorage extends DurableObject {
  readonly #secondaryStorage = asSecondaryStorage(this.ctx.storage);

  get secondaryStorage() {
    return this.#secondaryStorage;
  }
}

export default { fetch: () => new Response(null, { status: 404 }) };
