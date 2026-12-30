import { exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { expect, it } from "vite-plus/test";
import type { AuthStorage } from "./_worker.js";

const { AuthStorage: objects } = exports as unknown as {
  AuthStorage: DurableObjectNamespace<AuthStorage>;
};

it("serves a Better Auth in the Worker", async () => {
  const stub = objects.getByName(crypto.randomUUID());
  const db = { user: [], session: [], account: [], verification: [] };
  // One per request, as in a Worker: a stub belongs to the request that made it.
  const createAuth = async () =>
    betterAuth({
      baseURL: "http://localhost",
      secret: "test-secret-test-secret-test-secret",
      database: memoryAdapter(db),
      emailAndPassword: { enabled: true },
      logger: { disabled: true },
      rateLimit: {
        enabled: true,
        storage: "secondary-storage",
        customRules: { "/sign-in/email": { window: 60, max: 2 } },
      },
      advanced: { ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] } },
      // Without `await` it is a proxy, which breaks inside Better Auth.
      secondaryStorage: await stub.secondaryStorage,
    });
  const post = async (path: string, body: object, cookie = "") =>
    (await createAuth()).handler(
      new Request(`http://localhost/api/auth${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://localhost",
          "cf-connecting-ip": "1.1.1.1",
          cookie,
        },
        body: JSON.stringify(body),
      }),
    );
  const user = { name: "Ana", email: "ana@example.com", password: "password-1234" };
  const up = await post("/sign-up/email", user);
  expect(up.status).toBe(200);
  const cookie = up.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  const session = async () =>
    (await createAuth()).api.getSession({ headers: new Headers({ cookie }) });
  expect((await session())?.user.email).toBe(user.email);
  expect(db.session).toEqual([]);

  const keys = await runInDurableObject(stub, (_, { storage }) => [...storage.kv.list()].length);
  expect(keys).toBeGreaterThan(0);

  const statuses = [];
  for (let n = 0; n < 3; n++) statuses.push((await post("/sign-in/email", user)).status);
  expect(statuses).toEqual([200, 200, 429]);

  await post("/sign-out", {}, cookie);
  expect(await session()).toBeNull();
});
