import { DatabaseSync } from "node:sqlite";
import { betterAuth } from "better-auth";
import { getMigrations } from "better-auth/db/migration";
import { expect, it } from "vite-plus/test";
import { organization } from "../src/organization/index.js";

// One connection, held by the transaction of the sign-up: a query outside of it never returns.
it("signs up and resumes on a real database", async () => {
  const auth = betterAuth({
    baseURL: "http://localhost:3000",
    secret: "test-secret-test-secret-test-secret",
    database: new DatabaseSync(":memory:"),
    emailAndPassword: { enabled: true },
    logger: { disabled: true },
    plugins: [organization()],
  });
  await (await getMigrations(auth.options)).runMigrations();
  const body = { name: "Ana", email: "ana@example.com", password: "password-1234" };
  const cookies = (headers: Headers) =>
    new Headers({
      cookie: headers
        .getSetCookie()
        .map((c) => c.split(";")[0])
        .join("; "),
    });

  const up = await auth.api.signUpEmail({ body, returnHeaders: true });
  const org = await auth.api.createOrganization({
    headers: cookies(up.headers),
    body: { name: "Uno", slug: "uno" },
  });
  const again = await auth.api.signInEmail({ body, returnHeaders: true });
  const session = await auth.api.getSession({ headers: cookies(again.headers) });
  expect(session?.session.activeOrganizationId).toBe(org.id);
});
