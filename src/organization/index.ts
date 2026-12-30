import {
  getCurrentAdapter,
  type AuthContext,
  type BetterAuthPlugin,
  type EndpointOptions,
  type StrictEndpoint,
} from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import {
  organization as official,
  type OrganizationOptions,
  type OrganizationPlugin,
} from "better-auth/plugins/organization";
import { firstFreeSlug, slugify } from "../_internal/slug.js";
import { createJoinToken, joinEndpoint, type SendJoinEmail } from "./join.js";

export type { SendJoinEmail } from "./join.js";

type Adapter = AuthContext["adapter"];
type SendInvitationEmail = NonNullable<OrganizationOptions["sendInvitationEmail"]>;

type ActiveOrganization = { activeOrganizationId?: string | null; activeTeamId?: string | null };
type LastActiveOrganization = { lastActiveOrganizationId?: string | null };

type OfficialEndpoint =
  | "createOrganization"
  | "updateOrganization"
  | "createInvitation"
  | "acceptInvitation"
  | "deleteOrganization";

type LastActiveOrganizationField = {
  user: { fields: { lastActiveOrganizationId: { type: "string"; required: false; input: false } } };
};

/**
 * - `"manual"` (default): the official behaviour. Whatever slug the client sends is used.
 * - `"from-name"`: the slug always comes from the name. A client cannot send one, and renaming
 *   keeps it, so links don't break.
 * - `"from-name-unique"`: same as `"from-name"`, plus a `-2`, `-3`, ... suffix when the derived
 *   slug is already taken. Not atomic: a concurrent create for the same name can still race past
 *   the check, in which case upstream's own uniqueness validation rejects it as usual.
 */
export type SlugMode = "manual" | "from-name" | "from-name-unique";

export type GeneratedSlugMode = Exclude<SlugMode, "manual">;

/** What our `organization()` takes on top of the official options. */
export type OrganizationExtras = {
  slug?: SlugMode;
  /**
   * Sends the invitation instead of `sendInvitationEmail`, with a `token` for `/organization/join`.
   * Whoever has the token can sign in as the invited email, so it must go nowhere else.
   */
  sendJoinEmail?: SendJoinEmail;
};

type BodyOf<Options> = Options extends { metadata: { $Infer: { body: infer Body } } }
  ? Body
  : never;

type WithoutSlug<Body> = Body extends { data: infer Data }
  ? Omit<Body, "data"> & { data: Omit<Data, "slug"> }
  : Omit<Body, "slug">;

type WithoutSlugOptions<Options extends EndpointOptions> = Omit<Options, "metadata"> & {
  metadata: Omit<Options["metadata"], "$Infer"> & {
    $Infer: { body: WithoutSlug<BodyOf<Options>> };
  };
};

type WithoutSlugInput<E> =
  E extends StrictEndpoint<infer Path, infer Options extends EndpointOptions, infer Output>
    ? WithoutSlugOptions<Options> extends infer Rest extends EndpointOptions
      ? StrictEndpoint<Path, Rest, Output>
      : never
    : never;

/** The official endpoints, without a slug to send: it comes from the name. */
export type WithGeneratedSlug<
  Endpoints extends { createOrganization: unknown; updateOrganization: unknown },
> = Omit<Endpoints, "createOrganization" | "updateOrganization"> & {
  createOrganization: WithoutSlugInput<Endpoints["createOrganization"]>;
  updateOrganization: WithoutSlugInput<Endpoints["updateOrganization"]>;
};

/** The official endpoints and ours, for the `slug` in the options. */
export type EndpointsWithExtras<
  Endpoints extends { createOrganization: unknown; updateOrganization: unknown },
  Options,
> = (Options extends { slug: GeneratedSlugMode } ? WithGeneratedSlug<Endpoints> : Endpoints) &
  JoinEndpoints;

export type OrganizationPluginWithExtras<O extends OrganizationOptions> = Omit<
  OrganizationPlugin<O>,
  "endpoints" | "schema"
> & {
  endpoints: EndpointsWithExtras<OrganizationPlugin<O>["endpoints"], O>;
  schema: OrganizationPlugin<O>["schema"] & LastActiveOrganizationField;
} & Required<Pick<BetterAuthPlugin, "init" | "hooks">>;

export type JoinEndpoints = { joinOrganization: ReturnType<typeof joinEndpoint> };

/**
 * Replaces Better Auth's `organization()`: same options, endpoints and tables. What it adds:
 *
 * - `user.lastActiveOrganizationId` follows every switch, and new sessions resume there.
 * - Losing a membership clears that field and every open session of the user on the organization.
 *   The official one only clears the session that made the request.
 * - `createInvitation` fails when the email does. The official one logs it and answers success.
 * - `slug` (default `"manual"`): see {@link SlugMode}.
 * - `sendJoinEmail`: the invited sign up, or in, and join with one request.
 */
export const organization = <O extends OrganizationOptions & OrganizationExtras>(
  options?: O,
): OrganizationPluginWithExtras<O> => {
  const { slug: slugMode = "manual", sendJoinEmail }: OrganizationExtras = options ?? {};
  // The wrappers below only pass the endpoints along, so their exact types do not matter here.
  const base = official(options) as unknown as Omit<BetterAuthPlugin, "init" | "hooks"> & {
    endpoints: Record<OfficialEndpoint, NonNullable<BetterAuthPlugin["endpoints"]>[string]>;
  };

  const slugEndpoints =
    slugMode === "manual"
      ? base.endpoints
      : {
          ...base.endpoints,
          createOrganization: mapBody(base.endpoints.createOrganization, async (body, ctx) => ({
            ...body,
            slug: await deriveSlug(slugMode, ctx.context.adapter, body.name),
          })),
          updateOrganization: mapBody(base.endpoints.updateOrganization, ({ data, ...body }) => ({
            ...body,
            data: data && { ...data, slug: undefined },
          })),
        };

  const plugin = {
    ...base,
    schema: {
      ...base.schema,
      user: {
        fields: {
          // Not an input: a user could point it at any organization.
          lastActiveOrganizationId: { type: "string", required: false, input: false },
        },
      },
    },
    endpoints: {
      ...slugEndpoints,
      createInvitation: reportFailedEmail(
        base.endpoints.createInvitation,
        options ?? {},
        sendJoinEmail,
      ),
      deleteOrganization: forgetMembers(base.endpoints.deleteOrganization),
      joinOrganization: joinEndpoint(base.endpoints.acceptInvitation),
    },
    init: (auth) => ({
      options: {
        databaseHooks: {
          session: {
            create: {
              before: async (session, ctx) => {
                if (session.activeOrganizationId) return;
                // Sign-up creates the session in a transaction. Another adapter would wait for its connection.
                const adapter = await getCurrentAdapter(ctx?.context.adapter ?? auth.adapter);
                const activeOrganizationId = await findOrganizationToResume(
                  adapter,
                  session.userId,
                );
                return { data: { ...session, activeOrganizationId } };
              },
            },
            update: {
              // Every switch ends here: set-active, create and accept. Null is not a switch:
              // `forgetOrganization` handles a lost membership.
              before: async ({ activeOrganizationId }, ctx) => {
                const user = ctx?.context.session?.user;
                if (!user || typeof activeOrganizationId !== "string") return;
                // `internalAdapter` also refreshes the user in cached sessions.
                await ctx.context.internalAdapter.updateUser(user.id, {
                  lastActiveOrganizationId: activeOrganizationId,
                });
              },
            },
          },
        },
      },
    }),
    hooks: {
      after: [
        {
          matcher: ({ path }) =>
            path === "/organization/remove-member" || path === "/organization/leave",
          handler: createAuthMiddleware(async ({ context }) => {
            const { returned } = context;
            if (!returned || returned instanceof Error) return;
            // Remove answers `{ member }`, leave answers the member.
            const { member } = returned as { member?: Membership };
            await forgetOrganization(context, member ?? (returned as Membership));
          }),
        },
      ],
    },
  } satisfies BetterAuthPlugin;

  return plugin as unknown as OrganizationPluginWithExtras<O>;
};

/** Checks the membership too: rows can be deleted without going through the endpoints. */
async function findOrganizationToResume(
  adapter: Pick<Adapter, "findOne">,
  userId: string,
): Promise<string | null> {
  const user = await adapter.findOne<LastActiveOrganization>({
    model: "user",
    where: [{ field: "id", value: userId }],
  });
  const organizationId = user?.lastActiveOrganizationId;
  if (!organizationId) return null;

  const member = await adapter.findOne({
    model: "member",
    where: [
      { field: "userId", value: userId },
      { field: "organizationId", value: organizationId },
    ],
  });
  return member ? organizationId : null;
}

type Membership = { userId: string; organizationId: string };

/** The user no longer belongs there, so neither new nor open sessions may point at it. */
async function forgetOrganization(
  { internalAdapter }: Pick<AuthContext, "internalAdapter">,
  { userId, organizationId }: Membership,
) {
  const sessions = await internalAdapter.listSessions(userId, { onlyActiveSessions: true });
  for (const session of sessions as ((typeof sessions)[number] & ActiveOrganization)[]) {
    if (session.activeOrganizationId !== organizationId) continue;
    await internalAdapter.updateSession(session.token, {
      activeOrganizationId: null,
      // The column only exists with teams.
      ...(session.activeTeamId && { activeTeamId: null }),
    });
  }

  const user = (await internalAdapter.findUserById(userId)) as LastActiveOrganization | null;
  if (user?.lastActiveOrganizationId === organizationId)
    await internalAdapter.updateUser(userId, { lastActiveOrganizationId: null });
}

/** Deleting an organization deletes its members, so they are read before and forgotten after. */
function forgetMembers<E>(endpoint: E): E {
  const official = endpoint as (ctx: any) => Promise<unknown>;
  const forgetting = async (ctx: { body?: { organizationId?: unknown }; context: AuthContext }) => {
    const organizationId = ctx.body?.organizationId;
    if (typeof organizationId !== "string") return official(ctx);

    const query = { model: "member", where: [{ field: "organizationId", value: organizationId }] };
    // Without a limit, `findMany` stops at 100.
    const limit = Math.max(1, await ctx.context.adapter.count(query));
    const members = await ctx.context.adapter.findMany<Membership>({ ...query, limit });

    const deleted = await official(ctx);
    for (const member of members) await forgetOrganization(ctx.context, member);
    return deleted;
  };
  return Object.assign(forgetting, endpoint) as E;
}

/** The derived slug, with a `-2`, `-3`, ... suffix in `"from-name-unique"` mode when taken. */
async function deriveSlug(
  mode: GeneratedSlugMode,
  adapter: Adapter,
  name: unknown,
): Promise<string> {
  const base = slugify(name);
  if (mode === "from-name") return base;

  return firstFreeSlug(base, async (slug) => {
    const where = [{ field: "slug", value: slug }];
    return !!(await adapter.findOne({ model: "organization", where }));
  });
}

/** Not a `before` hook: Better Auth merges what those return, so they cannot remove a field. */
function mapBody<E>(
  endpoint: E,
  map: (body: Record<string, any>, ctx: { context: AuthContext }) => object | Promise<object>,
): E {
  const official = endpoint as (ctx: any) => Promise<unknown>;
  const mapped = async (ctx: { body?: Record<string, any>; context: AuthContext }) =>
    official({ ...ctx, body: ctx.body && (await map(ctx.body, ctx)) });
  return Object.assign(mapped, endpoint) as E;
}

/**
 * The official endpoint, given a context where a failed email is not swallowed. Its permission
 * checks, limits and hooks stay upstream's.
 */
function reportFailedEmail<E>(
  endpoint: E,
  options: OrganizationOptions,
  sendJoinEmail: SendJoinEmail | undefined,
): E {
  const sendOfficial = options.sendInvitationEmail;
  if (!sendJoinEmail && !sendOfficial) return endpoint;

  const official = endpoint as (ctx: any) => Promise<unknown>;
  const reporting = (ctx: { body?: { resend?: boolean }; context: AuthContext }) => {
    const sendOrFail: SendInvitationEmail = async (data, request) => {
      try {
        if (sendJoinEmail)
          await sendJoinEmail(
            { ...data, token: await createJoinToken(ctx.context, data.invitation) },
            request,
          );
        else await sendOfficial?.(data, request);
      } catch (cause) {
        ctx.context.logger.error("Failed to send the invitation email", cause);
        // Left pending, a second try would answer "already invited". A resend can just be repeated.
        if (!ctx.body?.resend)
          await ctx.context.adapter.update({
            model: "invitation",
            where: [{ field: "id", value: data.id }],
            update: { status: "canceled" },
          });
        if (cause instanceof APIError) throw cause;
        throw new APIError("INTERNAL_SERVER_ERROR", {
          code: "INVITATION_EMAIL_FAILED",
          message: "The invitation email could not be sent",
        });
      }
    };

    return official({
      ...ctx,
      context: {
        ...ctx.context,
        orgOptions: { ...options, sendInvitationEmail: sendOrFail },
        runInBackgroundOrAwait: (task: unknown) => task,
      },
    });
  };
  // Better Auth routes by the `path` and `options` on the function.
  return Object.assign(reporting, endpoint) as E;
}
