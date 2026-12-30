import { getCurrentAdapter } from "better-auth";
import type { AuthContext, BetterAuthPlugin, GenericEndpointContext, Where } from "better-auth";
import {
  APIError,
  createAuthEndpoint,
  createAuthMiddleware,
  getSessionFromCtx,
  sessionMiddleware,
} from "better-auth/api";
import { mergeSchema, type DBFieldAttribute } from "better-auth/db";
import type { TimezoneName } from "countries-and-timezones";
import * as z from "zod";
import { cycleEnd, toDate, toZoned, type Modality } from "../_internal/billing-cycle.js";
import { defined } from "../_internal/defined.js";
import {
  defineFields,
  returnedFields,
  type AdditionalFields,
  type FieldsInput,
  type FieldsOutput,
  type FieldsRow,
} from "../_internal/additional-fields.js";
import { defineTiers, type TierDefinition, type TierOf } from "./lib/tiers.js";

export { cycleEnd, toDate, toZoned, type Modality } from "../_internal/billing-cycle.js";
export type { AdditionalFields } from "../_internal/additional-fields.js";
// A dev dependency: the build copies the type, and none of its code.
export type { TimezoneName } from "countries-and-timezones";
export { defineTiers, type TierDefinition, type TierOf } from "./lib/tiers.js";

const MODALITIES = ["weekly", "monthly", "yearly"] as const satisfies readonly Modality[];
const STATUSES = ["Active", "ActionRequired", "Cancelled"] as const;
export type Status = (typeof STATUSES)[number];

/** A row of the `subscription` table, as `listSubscriptions` gives it. */
export type SubscriptionRow<F extends AdditionalFields = {}> = CoreRow & FieldsRow<F>;

type CoreRow = {
  id: string;
  referenceId: string;
  externalId: string | null;
  paymentProvider: string | null;
  tier: string;
  startsAt: Date;
  endsAt: Date | null;
  nextBillingDate: Date | null;
  modality: Modality;
  status: Status;
  autorenew: boolean;
};

type Awaitable<T> = T | Promise<T>;
type User = { id: string; email: string; name: string } & Record<string, unknown>;
/** What a `before` hook can change. */
type Changes<F extends AdditionalFields> = Partial<Omit<SubscriptionRow<F>, "id" | "referenceId">>;

/**
 * Run your code around each write. Throw in a `before` to stop it, or return `data` to change what
 * is written. An `after` runs once it is stored.
 *
 * `ctx` is the one of Better Auth's own hooks: `ctx.context.adapter` reads its tables, and
 * `ctx.headers` are those of the call, if it had any.
 */
export type SubscriptionHooks<F extends AdditionalFields = {}> = {
  beforeCreate?: (
    event: {
      subscription: Omit<SubscriptionRow<F>, "id">;
    },
    ctx: GenericEndpointContext,
  ) => Awaitable<{ data: Changes<F> } | void>;
  afterCreate?: (
    event: { subscription: SubscriptionRow<F> },
    ctx: GenericEndpointContext,
  ) => Awaitable<void>;
  beforeUpdate?: (
    event: {
      /** As it is now. */
      subscription: SubscriptionRow<F>;
      changes: Changes<F>;
    },
    ctx: GenericEndpointContext,
  ) => Awaitable<{ data: Changes<F> } | void>;
  afterUpdate?: (
    event: {
      subscription: SubscriptionRow<F>;
      /** As it was. */
      previous: SubscriptionRow<F>;
    },
    ctx: GenericEndpointContext,
  ) => Awaitable<void>;
  /** `cancelSubscription`, once we know that `user` may, and before we tell the provider. */
  beforeCancel?: (
    event: { subscription: SubscriptionRow<F>; user: User },
    ctx: GenericEndpointContext,
  ) => Awaitable<void>;
  afterCancel?: (
    event: { subscription: SubscriptionRow<F>; user: User },
    ctx: GenericEndpointContext,
  ) => Awaitable<void>;
  /** `resumeSubscription`, for who cancelled and changed their mind. */
  beforeResume?: (
    event: { subscription: SubscriptionRow<F>; user: User },
    ctx: GenericEndpointContext,
  ) => Awaitable<void>;
  afterResume?: (
    event: { subscription: SubscriptionRow<F>; user: User },
    ctx: GenericEndpointContext,
  ) => Awaitable<void>;
};

/** What changed, for `onSubscriptionNotice`. */
export type NoticeType = "tier-changed" | "payment-failed" | "resumed" | "ended";
type News = NoticeType | "confirmed" | "cancelled";

/** What the handlers for the customer get. */
export type SubscriptionEvent<T extends TierDefinition, F extends AdditionalFields = {}> = {
  /** Who to tell: the user, or each member of the organization who may cancel. */
  user: User;
  email: string;
  /** The one that it is about, with `match`. When it ended, the one they had. */
  tier: TierOf<T>;
  subscription: SubscriptionRow<F>;
};
export type SubscriptionNotice<
  T extends TierDefinition,
  F extends AdditionalFields = {},
> = SubscriptionEvent<T, F> & { type: NoticeType };

type ProviderEvent<T extends TierDefinition, F extends AdditionalFields> = {
  /** Its id at the provider. */
  externalId: string;
  /** The one they have, with `match`, for what depends on it. */
  tier: TierOf<T>;
  subscription: SubscriptionRow<F>;
  user: User;
};

/** Someone who charges your customers, and has to know when one of them cancels. */
export type PaymentProvider<T extends TierDefinition, F extends AdditionalFields = {}> =
  | {
      /** Stop charging at the end of the period. Throw, and the subscription stays as it was. */
      cancel: (event: ProviderEvent<T, F>, ctx: GenericEndpointContext) => Awaitable<unknown>;
      /** Undo `cancel`, before the period ends. Without it, nobody can resume. */
      resume?: (event: ProviderEvent<T, F>, ctx: GenericEndpointContext) => Awaitable<unknown>;
    }
  /** You start each charge yourself, such as from a cron, so there is nothing to cancel there. */
  | { cancel: false };

/** The table, for the server and the client. */
export type SubscriptionSchema<F extends AdditionalFields = {}> = {
  subscription?: {
    /** The name of the table. */
    modelName?: string;
    /** Other names for our columns, such as `{ referenceId: "owner_id" }`. */
    fields?: { [Column in Exclude<keyof CoreRow, "id">]?: string };
    /** Columns of yours. Not with the name of one of ours, or of an option of `listSubscriptions`. */
    additionalFields?: F & { [Column in keyof CoreRow | "limit" | "offset"]?: never };
  };
};

export type SubscriptionOptions<
  T extends TierDefinition,
  F extends AdditionalFields = {},
  P extends string = never,
> = {
  /** Who owns a subscription. `"organization"` needs an organization plugin. Default `"user"`. */
  references?: "user" | "organization";
  /** Organization roles that may cancel its subscription, and resume it. Default `["owner"]`. */
  cancelRoles?: readonly string[];
  /** IANA time zone that billing days are counted in, such as `"Europe/Madrid"`. Default `"UTC"`. */
  timeZone?: TimezoneName;
  /** The tier without a subscription, or after one ended with `autorenew` off. */
  default: NoInfer<keyof T & string>;
  tiers: T;
  /**
   * Stores a row on the default tier for each new user, or organization with `references`. It never
   * ends or renews. Default `false`: without a row they have the default tier too, but are not in
   * `listSubscriptions`. With columns of yours that need a value, give a function that returns them.
   */
  createDefault?: CreateDefault<NoInfer<F>>;
  /**
   * Who charges for the subscriptions, by the name you store in `paymentProvider`. One that is not
   * here cannot be stored, since nobody would tell it when a customer cancels.
   */
  providers?: { [Name in P]: PaymentProvider<NoInfer<T>, NoInfer<F>> };
  schema?: SubscriptionSchema<F>;
  hooks?: SubscriptionHooks<NoInfer<F>>;
  /**
   * These three tell the customer, such as by email. Not on each write: a renewal, or the same
   * webhook again, is no news. When one throws, the change stays and the error is logged.
   *
   * This one is for when they get a paid tier: the first time, or again after it ended.
   */
  onSubscriptionConfirmation?: (
    event: SubscriptionEvent<NoInfer<T>, NoInfer<F>>,
    ctx: GenericEndpointContext,
  ) => Awaitable<void>;
  /** When something changes in the one they have. `type` says what. */
  onSubscriptionNotice?: (
    event: SubscriptionNotice<NoInfer<T>, NoInfer<F>>,
    ctx: GenericEndpointContext,
  ) => Awaitable<void>;
  /** When it will not renew. They keep the tier until `endsAt`. */
  onSubscriptionCancellation?: (
    event: SubscriptionEvent<NoInfer<T>, NoInfer<F>>,
    ctx: GenericEndpointContext,
  ) => Awaitable<void>;
};

/** `true` is only for when no column needs a value. */
type CreateDefault<F extends AdditionalFields> =
  | ({} extends FieldsInput<F> ? boolean : false)
  | ((owner: { id: string } & Record<string, unknown>) => Awaitable<FieldsInput<F>>);

/** The stored row is never changed by a read: after it lapses, only `tier` is the default one. */
export type Subscription<T extends TierDefinition, F extends AdditionalFields = {}> = {
  referenceId: string;
  /** Its id at the payment provider. */
  externalId: string | null;
  /** Who charges for it, such as `"stripe"`. Always in lowercase. */
  paymentProvider: string | null;
  tier: TierOf<T>;
  /** `null`, like the dates, when there is no subscription. */
  status: Status | null;
  startsAt: Date | null;
  /** Exclusive. `null` on a stored subscription means it never ends. */
  endsAt: Date | null;
  nextBillingDate: Date | null;
  modality: Modality | null;
  autorenew: boolean;
} & FieldsOutput<F>;

type UpdateBody<Tag extends string, F extends AdditionalFields, P extends string> = {
  referenceId: string;
  externalId?: string | null | undefined;
  paymentProvider?: P | null | undefined;
  tier?: Tag | undefined;
  modality?: Modality | undefined;
  startsAt?: Date | undefined;
  endsAt?: Date | null | undefined;
  nextBillingDate?: Date | null | undefined;
  status?: Status | undefined;
  autorenew?: boolean | undefined;
} & Partial<FieldsInput<F>>;

type CreateBody<Tag extends string, F extends AdditionalFields, P extends string> = Omit<
  UpdateBody<Tag, {}, P>,
  "tier" | "modality"
> & { tier: Tag; modality: Modality } & FieldsInput<F>;

type Dates = { after?: Date | undefined; before?: Date | undefined };
type ListQuery<Tag extends string, F extends AdditionalFields, P extends string> = {
  referenceId?: string | undefined;
  externalId?: string | undefined;
  paymentProvider?: P | undefined;
  tier?: Tag | undefined;
  status?: Status | undefined;
  autorenew?: boolean | undefined;
  startsAt?: Dates | undefined;
  endsAt?: Dates | undefined;
  nextBillingDate?: Dates | undefined;
  limit?: number | undefined;
  offset?: number | undefined;
} & Partial<FieldsInput<F>>;

const hasEnded = ({ endsAt }: CoreRow) =>
  endsAt !== null && endsAt.getTime() <= Temporal.Now.instant().epochMilliseconds;

const isLapsed = (row: CoreRow) => !row.autorenew && hasEnded(row);

/** From `after`, up to but not including `before`, so that two ranges in a row never share a date. */
const zDates = z.object({ after: z.date().optional(), before: z.date().optional() }).optional();

const EXACT = ["referenceId", "externalId", "paymentProvider", "tier", "status", "autorenew"];
const DATES = ["startsAt", "endsAt", "nextBillingDate"] as const;
const RESERVED = new Set(["id", "modality", "limit", "offset", ...EXACT, ...DATES]);

/** Better Auth stores several roles separated by commas. */
const hasRole = (stored: string, roles: readonly string[]) =>
  stored.split(",").some((role) => roles.includes(role.trim()));

const invalidProvider = (message: string) =>
  new APIError("BAD_REQUEST", { code: "INVALID_PROVIDER", message });

const notFound = () =>
  new APIError("NOT_FOUND", {
    code: "SUBSCRIPTION_NOT_FOUND",
    message: "There is no subscription.",
  });

const exists = () =>
  new APIError("CONFLICT", {
    code: "SUBSCRIPTION_EXISTS",
    message: "There is a subscription already. Update it instead.",
  });

const ended = () =>
  new APIError("BAD_REQUEST", {
    code: "SUBSCRIPTION_ENDED",
    message: "It has ended. Subscribe again.",
  });

/**
 * Stores who is on which tier, and until when. What a tier allows is up to the app, with `match`.
 * Creating and updating are server-only: over HTTP, anyone could give themselves a paid tier.
 */
export function subscription<
  const T extends TierDefinition,
  const F extends AdditionalFields = {},
  const P extends string = never,
>(options: SubscriptionOptions<T, F, P>) {
  type Row = SubscriptionRow<F>;
  type Tag = keyof T & string;
  const references = options.references ?? "user";
  const cancelRoles = options.cancelRoles ?? ["owner"];
  const makeTier = defineTiers(options.tiers);
  const additionalFields = (options.schema?.subscription?.additionalFields ?? {}) as Record<
    string,
    DBFieldAttribute
  >;
  for (const name of Object.keys(additionalFields))
    if (RESERVED.has(name)) throw new TypeError(`A column of yours cannot be called ${name}`);
  const fields = defineFields(additionalFields);
  const hooks: SubscriptionHooks<F> = options.hooks ?? {};
  const tags = Object.keys(options.tiers) as [Tag, ...Tag[]];
  // Not the zone of the server: moving to another host would move the billing days.
  const { createDefault, timeZone = "UTC" } = options;
  // Both fail when the server starts, not on the first payment or sign-up.
  if (createDefault === true) fields.parse({}, "create");
  Temporal.Now.zonedDateTimeISO(timeZone);

  const find = (adapter: Pick<AuthContext["adapter"], "findOne">, referenceId: string) =>
    adapter.findOne<Row>({
      model: "subscription",
      where: [{ field: "referenceId", value: referenceId }],
    });

  const providers = new Map<string, PaymentProvider<T, F>>(
    Object.entries<PaymentProvider<T, F>>(options.providers ?? {}).map(([name, provider]) => [
      name.toLowerCase(),
      provider,
    ]),
  );

  /** Refuses a row that we could not cancel later. */
  const checkProvider = ({ externalId, paymentProvider }: Partial<CoreRow>) => {
    if (!paymentProvider) {
      if (externalId) throw invalidProvider("An `externalId` needs its `paymentProvider`.");
      return undefined;
    }
    const provider = providers.get(paymentProvider.toLowerCase());
    if (!provider)
      throw invalidProvider(`There is no provider ${paymentProvider}. Add it to \`providers\`.`);
    if (provider.cancel && !externalId)
      throw invalidProvider(`${paymentProvider} needs an \`externalId\`, to cancel it.`);
    return provider;
  };

  /** The provider gave up charging, but still has it open, and could charge again. */
  const isStopped = (row: CoreRow) =>
    !row.autorenew &&
    row.status === "ActionRequired" &&
    hasEnded(row) &&
    !!row.paymentProvider &&
    !!providers.get(row.paymentProvider)?.cancel;

  /** Deleting the owner deletes the row, and whoever charges them would not know. */
  const refuseIfRenews = async (adapter: Pick<AuthContext["adapter"], "findOne">, id: string) => {
    const row = await find(adapter, id);
    if (!row || row.tier === options.default) return;
    if (row.autorenew || isStopped(row))
      throw new APIError("BAD_REQUEST", {
        code: "SUBSCRIPTION_RENEWS",
        message: "Cancel the subscription first.",
      });
  };

  /** The members who may cancel. `contains` also finds roles that only include the name. */
  const findCancellers = async (
    adapter: Pick<AuthContext["adapter"], "findMany">,
    where: Where[],
  ) => {
    const members = await Promise.all(
      cancelRoles.map((name) =>
        adapter.findMany<{ userId: string; role: string }>({
          model: "member",
          where: [...where, { field: "role", operator: "contains", value: name }],
        }),
      ),
    );
    return members.flat().filter(({ role }) => hasRole(role, cancelRoles));
  };

  /** Without them, nobody could cancel the subscription of the organization. */
  const refuseIfNobodyElseCancels = async (
    adapter: Pick<AuthContext["adapter"], "findOne" | "findMany">,
    userId: string,
  ) => {
    const memberships = await adapter.findMany<{ organizationId: string; role: string }>({
      model: "member",
      where: [{ field: "userId", value: userId }],
    });
    for (const { organizationId, role } of memberships) {
      if (!hasRole(role, cancelRoles)) continue;
      const others = await findCancellers(adapter, [
        { field: "organizationId", value: organizationId },
        { field: "userId", operator: "ne", value: userId },
      ]);
      if (others.length === 0) await refuseIfRenews(adapter, organizationId);
    }
  };

  /** For a database without the foreign key, such as MySQL with the migration of Better Auth. */
  const forget = (adapter: Pick<AuthContext["adapter"], "deleteMany">, id: string) =>
    adapter.deleteMany({ model: "subscription", where: [{ field: "referenceId", value: id }] });

  /** What is news to the customer between two rows, or nothing. */
  const noticeFor = (previous: CoreRow | null, row: CoreRow): News | undefined => {
    const had = previous && !isLapsed(previous) ? previous : null;
    const paidBefore = !!had && had.tier !== options.default;
    if (isLapsed(row)) {
      // It may have run out before the webhook came. One that was stopped has been told already.
      const ranOut = previous?.status === "Active" && row.status === "Cancelled";
      return previous && previous.tier !== options.default && (had || ranOut) ? "ended" : undefined;
    }
    if (row.tier === options.default) return paidBefore ? "tier-changed" : undefined;
    if (row.status === "ActionRequired" && previous?.status !== "ActionRequired")
      return "payment-failed";
    if (!paidBefore) return "confirmed";
    if (had.tier !== row.tier) return "tier-changed";
    if (row.externalId && had.externalId !== row.externalId) return "confirmed";
    if (had.autorenew !== row.autorenew) return row.autorenew ? "resumed" : "cancelled";
    return undefined;
  };

  const recipients = async ({ adapter }: AuthContext, referenceId: string) => {
    let ids = [referenceId];
    if (references === "organization") {
      const members = await findCancellers(adapter, [
        { field: "organizationId", value: referenceId },
      ]);
      ids = [...new Set(members.map(({ userId }) => userId))];
    }
    const users = await Promise.all(
      ids.map((id) =>
        adapter.findOne<User>({ model: "user", where: [{ field: "id", value: id }] }),
      ),
    );
    return users.filter((user) => user !== null);
  };

  const handlerFor = (news: News): SubscriptionOptions<T, F>["onSubscriptionConfirmation"] => {
    const { onSubscriptionConfirmation, onSubscriptionNotice, onSubscriptionCancellation } =
      options;
    if (news === "confirmed") return onSubscriptionConfirmation;
    if (news === "cancelled") return onSubscriptionCancellation;
    return (
      onSubscriptionNotice && ((event, ctx) => onSubscriptionNotice({ ...event, type: news }, ctx))
    );
  };

  const notify = async (ctx: GenericEndpointContext, news: News | undefined, row: Row) => {
    const send = news && handlerFor(news);
    if (!send) return;
    const sendAll = async () => {
      const tier = tierNamed(row.tier);
      const users = await recipients(ctx.context, row.referenceId);
      const sent = await Promise.allSettled(
        users.map(async (user) => send({ user, email: user.email, tier, subscription: row }, ctx)),
      );
      for (const result of sent)
        if (result.status === "rejected")
          ctx.context.logger.error(`The customer was not told: ${news}`, result.reason);
    };
    // It logs what fails, and does not wait when the app has `backgroundTasks`.
    await ctx.context.runInBackgroundOrAwait(sendAll());
  };

  /** The end of the cycle we are in, or of the first one when it starts later than now. */
  const periodEnd = (startsAt: Date, modality: Modality) => {
    const start = toZoned(startsAt, timeZone);
    return toDate(cycleEnd(start, modality, startsAt > new Date() ? start : undefined));
  };

  /** On the default tier, for ever, and nobody charges: as `createDefault` leaves it. */
  const isDefault = (row: CoreRow) =>
    row.tier === options.default &&
    row.endsAt === null &&
    !row.autorenew &&
    !row.externalId &&
    !row.paymentProvider;

  /** `replaces` is a row of `createDefault`, which gives way to the one they pay for. */
  const insert = async (
    ctx: GenericEndpointContext,
    row: Omit<Row, "id">,
    replaces: Row | null,
  ) => {
    const { adapter } = ctx.context;
    const changed = await hooks.beforeCreate?.({ subscription: row }, ctx);
    const data = { ...row, ...defined(changed?.data) };
    tierNamed(data.tier); // a hook can return any text
    checkProvider(data);
    // Of two at once, only one can insert after this: the column is unique.
    if (replaces)
      await adapter.deleteMany({
        model: "subscription",
        where: [
          { field: "id", value: replaces.id },
          { field: "tier", value: options.default },
          { field: "autorenew", value: false },
          { field: "endsAt", value: null },
          { field: "externalId", value: null },
        ],
      });
    const created = await adapter
      .create<Record<string, unknown>, Row>({ model: "subscription", data })
      .catch(async (error: unknown) => {
        // Another call created it after we looked.
        const other = await find(ctx.context.adapter, row.referenceId).catch(() => null);
        throw other ? exists() : error;
      });
    await notify(ctx, noticeFor(null, created), created);
    await hooks.afterCreate?.({ subscription: created }, ctx);
  };

  /** For `createDefault`. It never throws: without the row, they have the default tier anyway. */
  const insertDefault = async (
    ctx: GenericEndpointContext,
    owner: { id: string } & Record<string, unknown>,
  ) => {
    if (!createDefault) return;
    try {
      // A hook of the app may have given them another one already.
      if (await find(ctx.context.adapter, owner.id)) return;
      const values = createDefault === true ? {} : await createDefault(owner);
      await insert(
        ctx,
        {
          ...fields.parse(fields.zCreate.parse(values), "create"),
          referenceId: owner.id,
          externalId: null,
          paymentProvider: null,
          tier: options.default,
          modality: "monthly",
          startsAt: new Date(),
          endsAt: null,
          nextBillingDate: null,
          status: "Active",
          autorenew: false,
        } as unknown as Omit<Row, "id">,
        null,
      );
    } catch (error) {
      ctx.context.logger.error(`No default subscription was stored for ${owner.id}`, error);
    }
  };

  /**
   * For after a call to the provider, as a webhook can change the row meanwhile. It writes only if
   * the row is still about the same subscription and matches `where`.
   */
  const patchSame = async (
    context: AuthContext,
    { referenceId, externalId }: CoreRow,
    update: Partial<CoreRow>,
    where: Where[] = [],
  ) => {
    // Not `update`, whose answer is not the same in every database when nothing matches.
    await context.adapter.updateMany({
      model: "subscription",
      where: [
        { field: "referenceId", value: referenceId },
        { field: "externalId", value: externalId },
        ...where,
      ],
      update,
    });
    const row = await find(context.adapter, referenceId);
    if (!row) throw notFound();
    if (row.externalId !== externalId)
      throw new APIError("CONFLICT", {
        code: "SUBSCRIPTION_CHANGED",
        message: "The subscription was replaced by another. Try again.",
      });
    return row;
  };

  /** Whose subscription the session means, checking the membership when it is an organization's. */
  const owner = async (
    context: AuthContext,
    { user, session }: { user: { id: string }; session: Record<string, unknown> },
    roles?: readonly string[],
  ) => {
    if (references === "user") return user.id;
    const organizationId = session.activeOrganizationId;
    if (typeof organizationId !== "string")
      throw new APIError("BAD_REQUEST", {
        code: "NO_ACTIVE_ORGANIZATION",
        message: "There is no active organization.",
      });
    const member = await context.adapter.findOne<{ role: string }>({
      model: "member",
      where: [
        { field: "organizationId", value: organizationId },
        { field: "userId", value: user.id },
      ],
    });
    if (!member || (roles && !hasRole(member.role, roles)))
      throw new APIError("FORBIDDEN", {
        code: "SUBSCRIPTION_FORBIDDEN",
        message: "You cannot do this for the organization.",
      });
    return organizationId;
  };

  const tierNamed = (name: string) => {
    const tier = makeTier(name);
    // Never the default: that would hide a renamed tier from someone who is paying.
    if (!tier)
      throw new APIError("INTERNAL_SERVER_ERROR", {
        code: "UNKNOWN_TIER",
        message: `There is no tier ${name}`,
      });
    return tier;
  };

  const read = (referenceId: string, row: Row | null): Subscription<T, F> => {
    return {
      ...returnedFields(additionalFields, row),
      referenceId,
      externalId: row?.externalId ?? null,
      paymentProvider: row?.paymentProvider ?? null,
      tier: tierNamed(!row || isLapsed(row) ? options.default : row.tier),
      status: row?.status ?? null,
      startsAt: row?.startsAt ?? null,
      endsAt: row?.endsAt ?? null,
      nextBillingDate: row?.nextBillingDate ?? null,
      modality: row?.modality ?? null,
      autorenew: row?.autorenew ?? false,
    } as Subscription<T, F>;
  };

  return {
    id: "subscription",
    schema: mergeSchema(
      {
        subscription: {
          fields: {
            ...additionalFields,
            referenceId: {
              type: "string",
              required: true,
              unique: true,
              references: { model: references, field: "id", onDelete: "cascade" },
            },
            // The id at the payment provider, and which one it is. The plugin only stores them.
            externalId: { type: "string", required: false, index: true },
            paymentProvider: {
              type: "string",
              required: false,
              // For what a hook returns too, which our schemas do not see.
              transform: {
                input: (value) => (typeof value === "string" ? value.toLowerCase() : value),
              },
            },
            tier: { type: "string", required: true },
            startsAt: { type: "date", required: true },
            endsAt: { type: "date", required: false },
            nextBillingDate: { type: "date", required: false },
            modality: { type: "string", required: true },
            status: { type: "string", required: true },
            autorenew: { type: "boolean", required: true },
          },
        },
      },
      options.schema as Parameters<typeof mergeSchema>[1],
    ),
    init: (auth) => ({
      options: {
        databaseHooks: {
          user: {
            create: {
              after: async (user, ctx) => {
                if (references !== "user") return;
                await insertDefault(ctx ?? ({ context: auth } as GenericEndpointContext), user);
              },
            },
            delete: {
              before: async ({ id }, ctx) => {
                // In the transaction of the deletion, as another adapter would wait for it.
                const adapter = await getCurrentAdapter(ctx?.context.adapter ?? auth.adapter);
                if (references === "user") await refuseIfRenews(adapter, id);
                else await refuseIfNobodyElseCancels(adapter, id);
              },
              after: async ({ id }, ctx) => {
                if (references !== "user") return;
                await forget(await getCurrentAdapter(ctx?.context.adapter ?? auth.adapter), id);
              },
            },
          },
        },
      },
    }),
    hooks: {
      before: [
        {
          matcher: ({ path }) => references === "organization" && path === "/organization/delete",
          handler: createAuthMiddleware(async (ctx) => {
            const organizationId = ctx.body?.organizationId;
            const session = await getSessionFromCtx(ctx);
            if (typeof organizationId !== "string" || !session) return;
            const member = await ctx.context.adapter.findOne({
              model: "member",
              where: [
                { field: "organizationId", value: organizationId },
                { field: "userId", value: session.user.id },
              ],
            });
            // Better Auth refuses the others, without telling them about the subscription.
            if (member) await refuseIfRenews(ctx.context.adapter, organizationId);
          }),
        },
      ],
      after: [
        {
          matcher: ({ path }) => references === "organization" && path === "/organization/create",
          handler: createAuthMiddleware(async (ctx) => {
            // The error, when it was refused.
            const created = ctx.context.returned as { id?: unknown } | undefined;
            if (typeof created?.id === "string")
              await insertDefault(ctx, created as { id: string });
          }),
        },
        {
          matcher: ({ path }) => references === "organization" && path === "/organization/delete",
          handler: createAuthMiddleware(async (ctx) => {
            const organizationId = ctx.body?.organizationId;
            if (typeof organizationId !== "string") return;
            // It also runs when the deletion was refused.
            const kept = await ctx.context.adapter.findOne({
              model: "organization",
              where: [{ field: "id", value: organizationId }],
            });
            if (!kept) await forget(ctx.context.adapter, organizationId);
          }),
        },
      ],
    },
    $Infer: {} as { Tier: TierOf<T>; Subscription: Subscription<T, F>; SubscriptionRow: Row },
    endpoints: {
      getSubscription: createAuthEndpoint(
        "/subscription/get",
        { method: "GET", use: [sessionMiddleware] },
        async (ctx): Promise<Subscription<T, F>> => {
          const referenceId = await owner(ctx.context, ctx.context.session);
          return read(referenceId, await find(ctx.context.adapter, referenceId));
        },
      ),
      /**
       * The rows that match every filter, the next to bill first. For a cron: those to charge are
       * `{ autorenew: true, nextBillingDate: { before: new Date() } }`.
       */
      listSubscriptions: createAuthEndpoint.serverOnly(
        {
          method: "GET",
          metadata: { $Infer: { query: {} as ListQuery<Tag, F, P> } },
          query: fields.zUpdate
            .extend({
              referenceId: z.string().optional(),
              externalId: z.string().optional(),
              paymentProvider: z.string().toLowerCase().optional(),
              tier: z.enum(tags).optional(),
              status: z.enum(STATUSES).optional(),
              autorenew: z.boolean().optional(),
              startsAt: zDates,
              endsAt: zDates,
              nextBillingDate: zDates,
              limit: z.number().int().positive().default(100),
              offset: z.number().int().nonnegative().default(0),
            })
            .optional(),
        },
        async (ctx): Promise<Row[]> => {
          const query = { limit: 100, offset: 0, ...ctx.query } as ListQuery<Tag, {}, P> &
            Record<string, unknown>;
          const where: Where[] = [];
          for (const field of [...EXACT, ...Object.keys(additionalFields)]) {
            const value = query[field] as Where["value"] | undefined;
            if (value !== undefined) where.push({ field, value });
          }
          for (const field of DATES) {
            const { after, before } = query[field] ?? {};
            if (after) where.push({ field, operator: "gte", value: after });
            if (before) where.push({ field, operator: "lt", value: before });
          }
          return ctx.context.adapter.findMany<Row>({
            model: "subscription",
            where,
            sortBy: { field: "nextBillingDate", direction: "asc" },
            limit: query.limit!,
            offset: query.offset!,
          });
        },
      ),
      /**
       * Turns `autorenew` off. The tier stays until `endsAt`. One that the provider stopped charging
       * is cancelled there too, and stored as `Cancelled`.
       */
      cancelSubscription: createAuthEndpoint(
        "/subscription/cancel",
        { method: "POST", use: [sessionMiddleware] },
        async (ctx) => {
          const referenceId = await owner(ctx.context, ctx.context.session, cancelRoles);
          const row = await find(ctx.context.adapter, referenceId);
          if (!row) throw notFound();
          // Off already, so there is nothing to cancel, here or at the provider.
          if (!row.autorenew && !isStopped(row)) return { success: true };
          const user = ctx.context.session.user as User;
          const provider = checkProvider(row);
          await hooks.beforeCancel?.({ subscription: row, user }, ctx);
          if (provider?.cancel)
            await provider.cancel(
              { externalId: row.externalId!, tier: tierNamed(row.tier), subscription: row, user },
              ctx,
            );
          // The webhook of this cancellation may have come first, and told them.
          const news = isStopped(row) || (await find(ctx.context.adapter, referenceId))?.autorenew;
          // Without an end they would keep the tier for ever. Only if a webhook did not set it.
          if (provider && row.endsAt === null) {
            const { startsAt, modality, nextBillingDate: next } = row;
            await ctx.context.adapter.updateMany({
              model: "subscription",
              where: [
                { field: "referenceId", value: referenceId },
                { field: "externalId", value: row.externalId },
                { field: "endsAt", value: null },
              ],
              update: { endsAt: next && next > new Date() ? next : periodEnd(startsAt, modality) },
            });
          }
          const cancelled = await patchSame(ctx.context, row, {
            autorenew: false,
            // Past due and out of time: else it would count as stopped, and need cancelling again.
            ...(isStopped({ ...row, autorenew: false }) && { status: "Cancelled" }),
          });
          if (news && row.tier !== options.default) await notify(ctx, "cancelled", cancelled);
          await hooks.afterCancel?.({ subscription: cancelled, user }, ctx);
          return { success: true };
        },
      ),
      /** Turns `autorenew` on again, before it ends. After that, they have to subscribe again. */
      resumeSubscription: createAuthEndpoint(
        "/subscription/resume",
        { method: "POST", use: [sessionMiddleware] },
        async (ctx) => {
          const referenceId = await owner(ctx.context, ctx.context.session, cancelRoles);
          const row = await find(ctx.context.adapter, referenceId);
          if (!row) throw notFound();
          if (row.autorenew) return { success: true };
          if (hasEnded(row) || row.status === "Cancelled") throw ended();
          const provider = checkProvider(row);
          const resume = provider?.cancel ? provider.resume : undefined;
          // Nobody would charge them, and they would keep the tier for ever. Such as after a trial.
          if (!provider || (provider.cancel && !resume))
            throw new APIError("NOT_IMPLEMENTED", {
              code: "RESUME_NOT_SUPPORTED",
              message: provider
                ? `${row.paymentProvider} has no \`resume\`.`
                : "No payment provider charges for this subscription.",
            });
          const user = ctx.context.session.user as User;
          await hooks.beforeResume?.({ subscription: row, user }, ctx);
          await resume?.(
            { externalId: row.externalId!, tier: tierNamed(row.tier), subscription: row, user },
            ctx,
          );
          const news = !(await find(ctx.context.adapter, referenceId))?.autorenew;
          // If it ended meanwhile, `autorenew` would give them the tier for ever.
          const resumed = await patchSame(ctx.context, row, { autorenew: true }, [
            { field: "status", operator: "ne", value: "Cancelled" },
            row.endsAt
              ? { field: "endsAt", operator: "gt", value: new Date() }
              : { field: "endsAt", value: null },
          ]);
          if (!resumed.autorenew) throw ended();
          if (news && row.tier !== options.default) await notify(ctx, "resumed", resumed);
          await hooks.afterResume?.({ subscription: resumed, user }, ctx);
          return { success: true };
        },
      ),
      /** `endsAt` defaults to the end of the current cycle, and `nextBillingDate` to `endsAt`. */
      createSubscription: createAuthEndpoint.serverOnly(
        {
          method: "POST",
          metadata: { $Infer: { body: {} as CreateBody<Tag, F, P> } },
          body: fields.zCreate.extend({
            referenceId: z.string(),
            externalId: z.string().nullable().optional(),
            paymentProvider: z.string().toLowerCase().nullable().optional(),
            tier: z.enum(tags),
            modality: z.enum(MODALITIES),
            startsAt: z.date().optional(),
            endsAt: z.date().nullable().optional(),
            nextBillingDate: z.date().nullable().optional(),
            status: z.enum(STATUSES).default("Active"),
            autorenew: z.boolean().default(true),
          }),
        },
        async (ctx) => {
          // The generic body hides the defaults that the schema filled in.
          const body = ctx.body as unknown as CreateBody<Tag, {}, P> & {
            autorenew: boolean;
            status: Status;
          };
          const { referenceId, tier, modality, status, autorenew, startsAt = new Date() } = body;
          const previous = await find(ctx.context.adapter, referenceId);
          if (previous && !isDefault(previous)) throw exists();
          // What they had in columns of yours stays, unless you send another value.
          const sent = defined(body);
          const kept =
            previous &&
            Object.fromEntries(
              Object.entries(previous).filter(
                ([name]) => name in additionalFields && !(name in sent),
              ),
            );
          // `null` is an answer (never ends), so only a missing one is computed.
          const endsAt = body.endsAt === undefined ? periodEnd(startsAt, modality) : body.endsAt;
          const row = {
            ...fields.parse(body, "create"),
            ...kept,
            referenceId,
            externalId: body.externalId ?? null,
            paymentProvider: body.paymentProvider ?? null,
            tier,
            modality,
            startsAt,
            endsAt,
            nextBillingDate: body.nextBillingDate === undefined ? endsAt : body.nextBillingDate,
            status,
            autorenew,
          } as unknown as Omit<Row, "id">;
          await insert(ctx, row, previous);
          return { success: true };
        },
      ),
      /** Writes the fields it gets, and computes none. */
      updateSubscription: createAuthEndpoint.serverOnly(
        {
          method: "POST",
          metadata: { $Infer: { body: {} as UpdateBody<Tag, F, P> } },
          body: fields.zUpdate.extend({
            referenceId: z.string(),
            externalId: z.string().nullable().optional(),
            paymentProvider: z.string().toLowerCase().nullable().optional(),
            tier: z.enum(tags).optional(),
            modality: z.enum(MODALITIES).optional(),
            startsAt: z.date().optional(),
            endsAt: z.date().nullable().optional(),
            nextBillingDate: z.date().nullable().optional(),
            status: z.enum(STATUSES).optional(),
            autorenew: z.boolean().optional(),
          }),
        },
        async (ctx) => {
          const { referenceId, ...body } = ctx.body as UpdateBody<Tag, {}, P>;
          const previous = await find(ctx.context.adapter, referenceId);
          if (!previous) throw notFound();
          const changes = defined({ ...body, ...fields.parse(body, "update") }) as Changes<F>;
          const changed = await hooks.beforeUpdate?.({ subscription: previous, changes }, ctx);
          const update: Partial<CoreRow> = { ...changes, ...defined(changed?.data) };
          if (Object.keys(update).length === 0) return { success: true };
          if (update.tier !== undefined) tierNamed(update.tier);
          // It has no end, so they would keep the paid tier for ever.
          if (
            isDefault(previous) &&
            update.tier !== undefined &&
            update.tier !== options.default &&
            update.endsAt === undefined
          )
            throw new APIError("BAD_REQUEST", {
              code: "MISSING_ENDS_AT",
              message: "Send `endsAt`, or `null` if it never ends.",
            });
          // Not on every update: one of a provider that you took out can still be ended.
          if (update.externalId !== undefined || update.paymentProvider !== undefined)
            checkProvider({ ...previous, ...update });
          const updated = await ctx.context.adapter.update<Row>({
            model: "subscription",
            where: [{ field: "referenceId", value: referenceId }],
            update,
          });
          if (!updated) throw notFound();
          await notify(ctx, noticeFor(previous, updated), updated);
          await hooks.afterUpdate?.({ subscription: updated, previous }, ctx);
          return { success: true };
        },
      ),
    },
  } satisfies BetterAuthPlugin;
}
