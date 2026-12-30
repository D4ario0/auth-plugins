import type { AuthContext } from "better-auth";
import { APIError, createAuthEndpoint, formCsrfMiddleware } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { generateRandomString } from "better-auth/crypto";
import { parseUserOutput, revokeUnprovenAccountAccess } from "better-auth/db";
import type { Invitation, Member, OrganizationOptions } from "better-auth/plugins/organization";
import * as z from "zod";

type InvitationEmail = Parameters<NonNullable<OrganizationOptions["sendInvitationEmail"]>>[0];

export type SendJoinEmail = (
  data: InvitationEmail & { token: string },
  request?: Request,
) => Promise<void>;

/** Stored as it is, or hashed: `verification.storeIdentifier` of Better Auth decides. */
const identifierOf = (token: string) => `organization-join:${token}`;

/** Only for the email: the inviter sees the id of the invitation, and must not be able to use it. */
export async function createJoinToken(
  { internalAdapter }: Pick<AuthContext, "internalAdapter">,
  { id, expiresAt }: Pick<Invitation, "id" | "expiresAt">,
) {
  const token = generateRandomString(32, "a-z", "A-Z", "0-9");
  await internalAdapter.createVerificationValue({
    identifier: identifierOf(token),
    value: id,
    expiresAt,
  });
  return token;
}

const invalidToken = () =>
  new APIError("BAD_REQUEST", {
    code: "INVALID_JOIN_TOKEN",
    message: "The invitation link is invalid, expired or already used",
  });

/**
 * Signs the invited in, creating the user if needed, and accepts the invitation. A POST, because
 * email scanners open links. The invitation is what makes the token work once.
 */
export const joinEndpoint = (acceptInvitation: unknown) =>
  createAuthEndpoint(
    "/organization/join",
    {
      method: "POST",
      requireHeaders: true,
      use: [formCsrfMiddleware],
      body: z.object({
        token: z.string(),
        /** Only for a new user. */
        name: z.string().optional(),
      }),
    },
    async (ctx) => {
      const { adapter, internalAdapter, options } = ctx.context;
      const identifier = identifierOf(ctx.body.token);
      const verification = await internalAdapter.findVerificationValue(identifier);
      if (!verification || new Date(verification.expiresAt) < new Date()) throw invalidToken();

      const pending = await adapter.findOne<Invitation>({
        model: "invitation",
        where: [{ field: "id", value: verification.value }],
      });
      if (pending?.status !== "pending" || pending.expiresAt < new Date()) throw invalidToken();

      const email = pending.email.toLowerCase();
      let existing = (await internalAdapter.findUserByEmail(email))?.user ?? null;
      // Someone else may have signed up with this email: their password and sessions go away.
      if (existing && !existing.emailVerified) {
        existing = await revokeUnprovenAccountAccess(ctx, existing.id);
        if (!existing) throw invalidToken();
      }

      const user =
        existing ??
        (await internalAdapter.createUser(
          { email, name: ctx.body.name ?? "", emailVerified: true },
          { method: "organization-invitation" },
        ));
      const undo = async () => {
        // A hook can fail after the member was stored: then the user stays.
        const where = [{ field: "userId", value: user.id }];
        if (existing || (await adapter.findOne({ model: "member", where }))) return;
        await internalAdapter.deleteUserSessions(user.id);
        await internalAdapter.deleteUser(user.id);
      };

      let token: string | undefined;
      let accepted: { invitation: Invitation; member: Member };
      try {
        const session = await internalAdapter.createSession(user.id);
        token = session.token;
        accepted = await (acceptInvitation as (ctx: object) => Promise<typeof accepted>)({
          ...ctx,
          body: { invitationId: pending.id },
          context: { ...ctx.context, session: { session, user } },
          asResponse: false,
          returnHeaders: false,
          returnStatus: false,
        });
      } catch (cause) {
        // Not a transaction: Better Auth does not export it, and D1 has none.
        if (token) await internalAdapter.deleteSession(token);
        await undo();
        throw cause;
      }
      await internalAdapter.deleteVerificationByIdentifier(identifier);

      // Read again: accepting changed the active organization of both.
      const current = await internalAdapter.findSession(token);
      if (!current) throw new APIError("INTERNAL_SERVER_ERROR");
      await setSessionCookie(ctx, current);
      return ctx.json({
        ...accepted,
        token,
        user: parseUserOutput(options, current.user),
        isNewUser: !existing,
      });
    },
  );
