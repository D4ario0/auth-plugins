import type { BetterAuthPlugin, GenericEndpointContext, Session, User } from "better-auth";
import {
  APIError,
  createAuthEndpoint,
  formCsrfMiddleware,
  sessionMiddleware,
} from "better-auth/api";
import * as z from "zod";
import type { AdditionalFields, FieldsRow } from "../_internal/additional-fields.js";
import { defined } from "../_internal/defined.js";
import { createPairingCode, findLiveDevice, redeemCode } from "./lib/store.js";
import {
  defineDevice,
  type Device,
  type DeviceFilter,
  type DeviceSchema,
  type GrantedDevice,
  type GrantFields,
  type StoredDevice,
} from "./lib/schema.js";

type Awaitable<T> = T | Promise<T>;

/** What someone wants to do, for `authorize`. */
export type DeviceAction<F extends AdditionalFields = {}> =
  | {
      action: "grant";
      /** As it will be stored. */
      device: { label: string; expiresAt: Date } & FieldsRow<F>;
    }
  | {
      action: "list";
      /** What they filter by. They get every device that matches, so refuse one that is too wide. */
      device: DeviceFilter<F>;
    }
  | { action: "revoke"; device: Omit<StoredDevice<F>, "secretHash"> };

export type DeviceGrantOptions<F extends AdditionalFields = {}> = {
  schema?: DeviceSchema<F>;
  /**
   * Whether this user may do this. Throw an `APIError` for a message of yours.
   */
  authorize: (
    event: DeviceAction<NoInfer<F>> & {
      user: User & Record<string, unknown>;
      session: Session & Record<string, unknown>;
    },
    ctx: GenericEndpointContext,
  ) => Awaitable<boolean>;
  /** Seconds to type the code. Default 180. */
  codeExpiresIn?: number;
};

export type DeviceOptions<F extends AdditionalFields = {}> = {
  schema?: DeviceSchema<F>;
};

type GrantBody<F extends AdditionalFields> = {
  /** For people, such as `"door-1"`. Default `"device-1"`, `"device-2"`, ... */
  label?: string | undefined;
  /** Seconds until the device stops working, from now. */
  expiresIn: number;
} & GrantFields<F>;
type ListQuery<F extends AdditionalFields> = DeviceFilter<F> & {
  limit?: number | undefined;
  offset?: number | undefined;
};

/** The longest that a browser keeps a cookie: 400 days. */
const MAX_AGE = 34_560_000;

const forbidden = () =>
  new APIError("FORBIDDEN", {
    code: "DEVICE_FORBIDDEN",
    message: "You cannot do this with these devices.",
  });

const notFound = () =>
  new APIError("NOT_FOUND", { code: "DEVICE_NOT_FOUND", message: "There is no such device." });

/**
 * Lets a signed-in user grant access to a device, without an account for it. For the app that
 * manages them. The app where they are used has {@link device}.
 */
export const deviceGrant = <const F extends AdditionalFields = {}>({
  schema,
  authorize,
  codeExpiresIn = 180,
}: DeviceGrantOptions<F>) => {
  const definition = defineDevice<F>(schema);

  const isAllowed = (ctx: GenericEndpointContext, event: DeviceAction<F>) => {
    const { user, session } = ctx.context.session!;
    return authorize({ ...event, user, session }, ctx);
  };

  return {
    id: "device-grant",
    schema: definition.tables,
    endpoints: {
      /** Stores the device, and answers with the code to type on it. */
      grantDevice: createAuthEndpoint(
        "/device/grant",
        {
          method: "POST",
          use: [sessionMiddleware],
          body: definition.zGrant.extend({
            label: z.string().trim().min(1).max(100).optional(),
            expiresIn: z.number().int().positive().max(MAX_AGE),
          }),
          metadata: { $Infer: { body: {} as GrantBody<F> } },
        },
        async (ctx): Promise<{ code: string; codeExpiresAt: Date; device: GrantedDevice<F> }> => {
          const { label, expiresIn, ...values } = ctx.body as GrantBody<{}> &
            Record<string, unknown>;
          const { adapter, session } = ctx.context;
          const now = Date.now();
          const grantedBy = session.user.id;
          const where = [{ field: "grantedBy", value: grantedBy }];
          const granted = {
            ...definition.parse(values),
            label: label ?? `device-${(await adapter.count({ model: "device", where })) + 1}`,
            expiresAt: new Date(now + expiresIn * 1000),
          };
          if (!(await isAllowed(ctx, { action: "grant", device: granted }))) throw forbidden();

          const device = await adapter.create<Record<string, unknown>, StoredDevice<F>>({
            model: "device",
            data: {
              ...granted,
              grantedBy,
              secretHash: null,
              createdAt: new Date(now),
              pairedAt: null,
              revokedAt: null,
              revokedBy: null,
            },
          });
          const codeExpiresAt = new Date(now + Math.min(codeExpiresIn, expiresIn) * 1000);
          const code = await createPairingCode(ctx.context, device.id, codeExpiresAt);
          ctx.setHeader("Cache-Control", "no-store");
          return ctx.json({ code, codeExpiresAt, device: definition.toGranted(device) });
        },
      ),
      /** The newest first. */
      listDevices: createAuthEndpoint(
        "/device/list",
        {
          method: "GET",
          use: [sessionMiddleware],
          query: definition.zFilter
            .extend({
              // Texts, over HTTP.
              limit: z.coerce.number().int().positive().max(1000).default(100),
              offset: z.coerce.number().int().nonnegative().default(0),
            })
            .optional(),
          metadata: { $Infer: { query: {} as ListQuery<F> } },
        },
        async (ctx): Promise<GrantedDevice<F>[]> => {
          const { limit = 100, offset = 0, ...rest } = (ctx.query ?? {}) as ListQuery<{}>;
          const filter = defined(rest as Record<string, string>);
          if (!(await isAllowed(ctx, { action: "list", device: filter as DeviceFilter<F> })))
            throw forbidden();
          const rows = await ctx.context.adapter.findMany<StoredDevice<F>>({
            model: "device",
            where: Object.entries(filter).map(([field, value]) => ({ field, value })),
            sortBy: { field: "createdAt", direction: "desc" },
            limit,
            offset,
          });
          return ctx.json(rows.map(definition.toGranted));
        },
      ),
      /** The device stops working on its next request. The row stays, for the list. */
      revokeDevice: createAuthEndpoint(
        "/device/revoke",
        { method: "POST", use: [sessionMiddleware], body: z.object({ id: z.string() }) },
        async (ctx): Promise<GrantedDevice<F>> => {
          const { adapter } = ctx.context;
          const where = [{ field: "id", value: ctx.body.id }];
          const stored = await adapter.findOne<StoredDevice<F>>({ model: "device", where });
          if (!stored) throw notFound();
          const { secretHash: _, ...device } = stored;
          // As if it were missing, so that nobody learns which ids exist.
          if (!(await isAllowed(ctx, { action: "revoke", device }))) throw notFound();
          if (stored.revokedAt) return ctx.json(definition.toGranted(stored));

          const update = { revokedAt: new Date(), revokedBy: ctx.context.session.user.id };
          await adapter.updateMany({ model: "device", where, update });
          return ctx.json(definition.toGranted({ ...stored, ...update }));
        },
      ),
    },
    $Infer: {} as { GrantedDevice: GrantedDevice<F> },
  } satisfies BetterAuthPlugin;
};

/**
 * For the app that runs on the device. The device gets a cookie of its own, and not a session: to
 * Better Auth nobody is signed in, and only `getDevice` knows about it.
 */
export const device = <const F extends AdditionalFields = {}>({
  schema,
}: DeviceOptions<F> = {}) => {
  const definition = defineDevice<F>(schema);

  const secretOf = (ctx: GenericEndpointContext) =>
    ctx.getCookie(ctx.context.createAuthCookie("device").name);
  const clearCookie = (ctx: GenericEndpointContext) => {
    const { name, attributes } = ctx.context.createAuthCookie("device");
    ctx.setCookie(name, "", { ...attributes, maxAge: 0 });
  };

  return {
    id: "device",
    schema: definition.tables,
    endpoints: {
      /** Trades the code for the cookie of the device. */
      redeemDevice: createAuthEndpoint(
        "/device/redeem",
        {
          method: "POST",
          use: [formCsrfMiddleware],
          body: z.object({ code: z.string().trim().toUpperCase() }),
        },
        async (ctx): Promise<Device<F>> => {
          const redeemed = await redeemCode<F>(ctx.body.code, ctx.context);
          if (!redeemed)
            throw new APIError("BAD_REQUEST", {
              code: "INVALID_DEVICE_CODE",
              message: "The code is invalid, expired or already used.",
            });
          const { device, secret } = redeemed;
          const { name, attributes } = ctx.context.createAuthCookie("device");
          const maxAge = Math.floor((device.expiresAt.getTime() - Date.now()) / 1000);
          ctx.setCookie(name, secret, { ...attributes, maxAge: Math.max(maxAge, 0) });
          ctx.setHeader("Cache-Control", "no-store");
          return ctx.json(definition.toDevice(device));
        },
      ),
      /** The device that sends the request, or `null`. It looks it up each time. */
      getDevice: createAuthEndpoint(
        "/device/get",
        { method: "GET", requireHeaders: true },
        async (ctx): Promise<Device<F> | null> => {
          const secret = secretOf(ctx);
          if (!secret) return ctx.json(null);
          const device = await findLiveDevice<F>(secret, ctx.context);
          if (device) return ctx.json(definition.toDevice(device));
          clearCookie(ctx);
          return ctx.json(null);
        },
      ),
      /** The device leaves by itself. To come back it needs another code. */
      disconnectDevice: createAuthEndpoint(
        "/device/disconnect",
        { method: "POST", requireHeaders: true, use: [formCsrfMiddleware] },
        async (ctx) => {
          const secret = secretOf(ctx);
          const device = secret && (await findLiveDevice<F>(secret, ctx.context));
          if (device)
            await ctx.context.adapter.update({
              model: "device",
              where: [{ field: "id", value: device.id }],
              update: { revokedAt: new Date() },
            });
          clearCookie(ctx);
          return ctx.json({ success: true });
        },
      ),
    },
    // Devices at one place often share an IP.
    rateLimit: [{ pathMatcher: (path) => path === "/device/redeem", window: 60, max: 20 }],
    $Infer: {} as { Device: Device<F> },
  } satisfies BetterAuthPlugin;
};
