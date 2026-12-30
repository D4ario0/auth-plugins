import { DatabaseSync } from "node:sqlite";
import { PGlite } from "@electric-sql/pglite";
import { betterAuth, type BetterAuthOptions, type SecondaryStorage } from "better-auth";
import { createAuthClient } from "better-auth/client";
import { getMigrations } from "better-auth/db/migration";
import { organization } from "better-auth/plugins/organization";
import { PGliteDialect } from "kysely";
import { describe, expect, expectTypeOf, it, vi } from "vite-plus/test";
import { deviceGrantClient, deviceClient } from "../src/authorizedDevice/client.js";
import { deviceGrant, device, type DeviceSchema } from "../src/authorizedDevice/index.js";

const dashURL = "http://localhost:3000";
const scannerURL = "http://localhost:4000";

const schema = {
  device: {
    additionalFields: {
      eventId: { type: "string", required: true, index: true },
      localityIds: { type: "string[]", required: true },
      mode: { type: ["scan", "read"], defaultValue: "scan" },
      opensAt: { type: "date", required: false },
      flagged: { type: "boolean", defaultValue: false, input: false },
      note: { type: "string", required: false, returned: false },
    },
  },
} as const satisfies DeviceSchema<any>;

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
    increment: () => 1,
  };
};

const fetchWith = (handler: (request: Request) => Promise<Response>, origin: string) => {
  const jar = new Map<string, string>();
  return {
    jar,
    headers: () =>
      new Headers({ cookie: [...jar].map(([name, value]) => `${name}=${value}`).join("; ") }),
    customFetchImpl: async (input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      headers.set("origin", origin);
      headers.set("cookie", [...jar].map(([name, value]) => `${name}=${value}`).join("; "));
      const response = await handler(new Request(input, { ...init, headers }));
      for (const cookie of response.headers.getSetCookie()) {
        const [pair, ...attributes] = cookie.split("; ");
        const [name, value] = pair!.split("=") as [string, string];
        if (attributes.includes("Max-Age=0")) jar.delete(name);
        else jar.set(name, value);
      }
      return response;
    },
  };
};

/** Two apps on the same data, as a dashboard and a scanner. `ana` manages `event-1`. */
const setup = async (more: Partial<BetterAuthOptions> = {}) => {
  const shared = {
    secret: "test-secret-test-secret-test-secret",
    database: new DatabaseSync(":memory:"),
    logger: { disabled: true },
    rateLimit: { enabled: false },
    ...more,
  } satisfies BetterAuthOptions;
  const authorize = vi.fn(
    ({ user, device }: { user: { email: string }; device: { eventId?: string } }) =>
      user.email === "ana@example.com" && device.eventId === "event-1",
  );
  const dash = betterAuth({
    ...shared,
    baseURL: dashURL,
    emailAndPassword: { enabled: true },
    plugins: [deviceGrant({ schema, authorize })],
  });
  const scanner = betterAuth({
    ...shared,
    baseURL: scannerURL,
    advanced: { cookiePrefix: "scanner" },
    plugins: [device({ schema })],
  });
  await (await getMigrations(dash.options)).runMigrations();
  const { adapter } = await dash.$context;

  const manager = async (name: string) => {
    const browser = fetchWith(dash.handler, dashURL);
    const client = createAuthClient({
      baseURL: dashURL,
      plugins: [deviceGrantClient<typeof dash>()],
      fetchOptions: { customFetchImpl: browser.customFetchImpl },
    });
    await client.signUp.email({ name, email: `${name}@example.com`, password: "password-1234" });
    return client;
  };
  const phone = () => {
    const browser = fetchWith(scanner.handler, scannerURL);
    const client = createAuthClient({
      baseURL: scannerURL,
      plugins: [deviceClient<typeof scanner>()],
      fetchOptions: { customFetchImpl: browser.customFetchImpl },
    });
    return { ...browser, client };
  };
  return { dash, scanner, adapter, authorize, ana: await manager("ana"), manager, phone };
};

const door = { eventId: "event-1", localityIds: ["north", "south"], expiresIn: 3600 };

describe.each<[string, () => Partial<BetterAuthOptions>]>([
  ["SQLite", () => ({})],
  ["secondary storage", () => ({ secondaryStorage: createSecondaryStorage() })],
  [
    "Postgres",
    () => ({
      database: { dialect: new PGliteDialect({ pglite: new PGlite() }), type: "postgres" },
    }),
  ],
])("on %s", { timeout: 30_000 }, (_, options) => {
  it("grants, pairs, lists and revokes, without a user for the device", async () => {
    const { ana, phone, scanner, adapter } = await setup(options());
    const opensAt = new Date("2027-01-01T10:00:00.000Z");
    const granted = (await ana.device.grant({ ...door, label: "door-1", opensAt })).data!;
    expect(granted.code).toMatch(/^[A-Z0-9]{8}$/);
    expect(granted.device).toMatchObject({
      label: "door-1",
      status: "pending",
      pairedAt: null,
      eventId: "event-1",
      localityIds: ["north", "south"],
      mode: "scan",
      flagged: false,
      opensAt,
    });

    const { client, jar, headers } = phone();
    const paired = await client.device.redeem({ code: ` ${granted.code.toLowerCase()} ` });
    const device = {
      id: granted.device.id,
      label: "door-1",
      eventId: "event-1",
      localityIds: ["north", "south"],
    };
    expect(paired.data).toMatchObject(device);
    expect([...jar.keys()]).toEqual(["scanner.device"]);
    expect((await client.device.get()).data).toMatchObject(device);
    const onServer = await scanner.api.getDevice({ headers: headers() });
    expect(onServer).toMatchObject(device);
    expect(onServer!.expiresAt).toBeInstanceOf(Date);
    expect((await client.getSession()).data).toBeNull();
    expect(await adapter.count({ model: "user" })).toBe(1);

    const list = async () => (await ana.device.list({ query: { eventId: "event-1" } })).data!;
    expect(await list()).toMatchObject([{ id: device.id, status: "active" }]);
    const { grantedBy } = granted.device;
    expect(grantedBy).toBe((await ana.getSession()).data!.user.id);
    expect((await ana.device.revoke({ id: device.id })).data).toMatchObject({
      status: "revoked",
      revokedBy: grantedBy,
    });
    expect((await client.device.get()).data).toBeNull();
    expect([...jar]).toEqual([]);
    expect(await list()).toMatchObject([
      { id: device.id, status: "revoked", grantedBy, revokedBy: grantedBy },
    ]);
  });

  it("gives a code to one device only", async () => {
    const { ana, phone } = await setup(options());
    const { code } = (await ana.device.grant(door)).data!;
    const phones = [phone(), phone(), phone()];
    const paired = await Promise.all(phones.map(({ client }) => client.device.redeem({ code })));
    expect(paired.filter(({ data }) => data)).toHaveLength(1);
    const devices = await Promise.all(phones.map(({ client }) => client.device.get()));
    expect(devices.filter(({ data }) => data)).toHaveLength(1);
    expect((await phone().client.device.redeem({ code })).error?.code).toBe("INVALID_DEVICE_CODE");
  });
});

it("asks `authorize` for everything", async () => {
  const { ana, manager, phone, authorize, adapter } = await setup();
  const luis = await manager("luis");
  const { code, device } = (await ana.device.grant(door)).data!;

  expect((await luis.device.grant(door)).error?.status).toBe(403);
  expect((await ana.device.grant({ ...door, eventId: "event-2" })).error?.status).toBe(403);
  expect((await luis.device.list({ query: { eventId: "event-1" } })).error?.status).toBe(403);
  expect((await ana.device.list({ query: {} })).error?.status).toBe(403);
  const refused = await luis.device.revoke({ id: device.id });
  const missing = await luis.device.revoke({ id: "missing" });
  expect(refused.error).toEqual(missing.error);
  expect(await adapter.count({ model: "device" })).toBe(1);
  expect((await phone().client.device.redeem({ code })).error).toBeNull();

  authorize.mockReturnValueOnce(undefined as never);
  expect((await ana.device.grant(door)).error?.status).toBe(403);
  const other = (await setup()).dash;
  const stranger = createAuthClient({
    baseURL: dashURL,
    plugins: [deviceGrantClient<typeof other>()],
    fetchOptions: {
      customFetchImpl: fetchWith(other.handler, dashURL).customFetchImpl,
    },
  });
  expect((await stranger.device.grant(door)).error?.status).toBe(401);
});

it("does not let `authorize` see the secret, nor the answers a column that is not returned", async () => {
  const { ana, phone, authorize, adapter } = await setup();
  const { code, device } = (await ana.device.grant({ ...door, note: "private" })).data!;
  const { client, jar } = phone();
  await client.device.redeem({ code });
  await ana.device.revoke({ id: device.id });
  expect(authorize.mock.lastCall![0].device).toMatchObject({ note: "private" });
  expect(authorize.mock.lastCall![0].device).not.toHaveProperty("secretHash");
  expect(device).not.toHaveProperty("note");
  expect(device).not.toHaveProperty("secretHash");
  const stored = JSON.stringify(await adapter.findMany({ model: "device" }));
  expect(stored).toContain("private");
  expect(stored).not.toContain(jar.get("scanner.device") ?? "missing");
});

it("checks what is sent", async () => {
  const { ana } = await setup();
  const grant = (more: object) => ana.device.grant({ ...door, ...more } as typeof door);
  for (const wrong of [
    { mode: "admin" },
    { localityIds: "north,south" },
    { eventId: undefined },
    { opensAt: "tomorrow" },
    { expiresIn: 0 },
    { expiresIn: 34_560_001 },
    { label: " " },
  ])
    expect((await grant(wrong)).error?.status, JSON.stringify(wrong)).toBe(400);
  expect((await grant({ flagged: true })).data?.device.flagged).toBe(false);
});

it("names those without a label, and allows the same one twice", async () => {
  const { ana } = await setup();
  const labels = [];
  for (const label of [undefined, undefined, "door", "door"])
    labels.push((await ana.device.grant(label ? { ...door, label } : door)).data!.device.label);
  expect(labels).toEqual(["device-1", "device-2", "door", "door"]);
  const page = await ana.device.list({ query: { eventId: "event-1", limit: 1, offset: 1 } });
  expect(page.data).toHaveLength(1);
});

it("refuses a revoked or late code, and a device that expired", async () => {
  const { ana, phone, adapter } = await setup();
  const redeem = (code: string) => phone().client.device.redeem({ code });
  const revoked = (await ana.device.grant(door)).data!;
  await ana.device.revoke({ id: revoked.device.id });
  expect((await redeem(revoked.code)).error?.code).toBe("INVALID_DEVICE_CODE");

  const late = (await ana.device.grant(door)).data!;
  expect(late.codeExpiresAt.getTime()).toBeLessThan(late.device.expiresAt.getTime());
  await adapter.updateMany({
    model: "verification",
    where: [{ field: "value", value: late.device.id }],
    update: { expiresAt: new Date(0) },
  });
  expect((await redeem(late.code)).error?.code).toBe("INVALID_DEVICE_CODE");

  const { code, device } = (await ana.device.grant(door)).data!;
  const { client } = phone();
  await client.device.redeem({ code });
  await adapter.update({
    model: "device",
    where: [{ field: "id", value: device.id }],
    update: { expiresAt: new Date(0) },
  });
  expect((await client.device.get()).data).toBeNull();
  const [first] = (await ana.device.list({ query: { eventId: "event-1", limit: 1 } })).data!;
  expect(first).toMatchObject({ id: device.id, status: "expired" });
});

it("limits how fast codes can be guessed", async () => {
  const { scanner } = await setup({ rateLimit: { enabled: true } });
  const guess = async () => {
    const response = await scanner.handler(
      new Request(`${scannerURL}/api/auth/device/redeem`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: scannerURL,
          "x-forwarded-for": "203.0.113.7",
        },
        body: JSON.stringify({ code: "AAAAAAAA" }),
      }),
    );
    return response.status;
  };
  for (let n = 0; n < 20; n += 1) expect(await guess()).toBe(400);
  expect(await guess()).toBe(429);
});

it("lets the device leave", async () => {
  const { ana, phone } = await setup();
  const { client, jar } = phone();
  await client.device.redeem({ code: (await ana.device.grant(door)).data!.code });
  await client.device.disconnect();
  expect([...jar]).toEqual([]);
  const [device] = (await ana.device.list({ query: { eventId: "event-1" } })).data!;
  expect(device).toMatchObject({ status: "revoked", revokedBy: null });
});

it("works in one app, and without columns of yours", async () => {
  const auth = betterAuth({
    baseURL: dashURL,
    secret: "test-secret-test-secret-test-secret",
    database: new DatabaseSync(":memory:"),
    emailAndPassword: { enabled: true },
    logger: { disabled: true },
    plugins: [deviceGrant({ authorize: () => true }), device()],
  });
  await (await getMigrations(auth.options)).runMigrations();
  const { headers } = await auth.api.signUpEmail({
    body: { name: "Ana", email: "ana@example.com", password: "password-1234" },
    returnHeaders: true,
  });
  const cookies = (sent: Headers) =>
    new Headers({
      cookie: sent
        .getSetCookie()
        .map((c) => c.split(";")[0])
        .join("; "),
    });
  const { code } = await auth.api.grantDevice({
    headers: cookies(headers),
    body: { expiresIn: 60 },
  });
  const paired = await auth.api.redeemDevice({ body: { code }, returnHeaders: true });
  const cookie = paired.headers.getSetCookie()[0]!;
  expect(cookie).toContain("HttpOnly");
  expect(await auth.api.getDevice({ headers: cookies(paired.headers) })).toMatchObject({
    label: "device-1",
  });
});

// The example of the docs.
it("belongs to an organization, with a column of yours", async () => {
  const auth = betterAuth({
    baseURL: dashURL,
    secret: "test-secret-test-secret-test-secret",
    database: new DatabaseSync(":memory:"),
    emailAndPassword: { enabled: true },
    logger: { disabled: true },
    plugins: [
      organization(),
      deviceGrant({
        schema: {
          device: {
            additionalFields: {
              organizationId: {
                type: "string",
                required: true,
                index: true,
                references: { model: "organization", field: "id", onDelete: "cascade" },
              },
            },
          },
        },
        authorize: async ({ user, device }, ctx) => {
          if (!device.organizationId) return false;
          const member = await ctx.context.adapter.findOne<{ role: string }>({
            model: "member",
            where: [
              { field: "organizationId", value: device.organizationId },
              { field: "userId", value: user.id },
            ],
          });
          return !!member && member.role.split(",").includes("owner");
        },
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
  const { id: organizationId } = await auth.api.createOrganization({
    headers: ana.headers,
    body: { name: "Uno", slug: "uno" },
  });
  await auth.api.addMember({ body: { userId: luis.id, organizationId, role: "member" } });
  const grant = ({ headers }: { headers: Headers }, id = organizationId) =>
    auth.api.grantDevice({ headers, body: { expiresIn: 60, organizationId: id } });

  expect((await grant(ana)).device).toMatchObject({ organizationId, grantedBy: ana.id });
  await expect(grant(luis)).rejects.toMatchObject({ body: { code: "DEVICE_FORBIDDEN" } });
  await expect(grant(ana, "other")).rejects.toMatchObject({ body: { code: "DEVICE_FORBIDDEN" } });
  const query = { organizationId };
  expect(await auth.api.listDevices({ headers: ana.headers, query })).toHaveLength(1);

  await auth.api.deleteOrganization({ headers: ana.headers, body: { organizationId } });
  expect(await (await auth.$context).adapter.count({ model: "device" })).toBe(0);
});

it("types the columns of the app", () => {
  const scanner = () => betterAuth({ plugins: [device({ schema })] });
  type Device = ReturnType<typeof scanner>["$Infer"]["Device"];
  expectTypeOf<Device["localityIds"]>().toEqualTypeOf<string[]>();
  expectTypeOf<Device["mode"]>().toEqualTypeOf<"scan" | "read">();
  expectTypeOf<Device["opensAt"]>().toEqualTypeOf<Date | null>();
  expectTypeOf<Device>().not.toHaveProperty("note");

  const inline = () =>
    betterAuth({
      plugins: [
        deviceGrant({
          schema: {
            device: {
              additionalFields: {
                eventId: { type: "string", required: true },
                localityIds: { type: "string[]", required: true },
                mode: { type: ["scan", "read"], defaultValue: "scan" },
                flagged: { type: "boolean", defaultValue: false, input: false },
              },
            },
          },
          authorize: ({ device }) => device.eventId === "event-1",
        }),
      ],
    });
  const client = createAuthClient({
    plugins: [deviceGrantClient<ReturnType<typeof inline>>()],
  });
  void (() => [
    client.device.grant({ ...door, mode: "read" }),
    // @ts-expect-error not a mode
    client.device.grant({ ...door, mode: "admin" }),
    // @ts-expect-error `eventId` is required
    client.device.grant({ localityIds: [], expiresIn: 1 }),
    // @ts-expect-error only the server sets it
    client.device.grant({ ...door, flagged: true }),
    // @ts-expect-error a list cannot be a filter
    client.device.list({ query: { localityIds: "north" } }),
    // @ts-expect-error a forgotten `return`
    deviceGrant({ authorize: () => {} }),
    // @ts-expect-error the answer of `hasPermission`, instead of its `success`
    deviceGrant({ authorize: async () => ({ success: false }) }),
    deviceGrant({
      schema,
      authorize: ({ action, device }) => {
        if (action === "grant") expectTypeOf(device.localityIds).toEqualTypeOf<string[]>();
        return typeof device.eventId === "string";
      },
    }),
    // @ts-expect-error the name of one of ours
    device({ schema: { device: { additionalFields: { label: { type: "string" } } } } }),
    // @ts-expect-error someone has to decide
    deviceGrant({}),
  ]);
  const reserved = { device: { additionalFields: { secretHash: { type: "string" } } } };
  expect(() => device({ schema: reserved as never })).toThrow("secretHash");
});
