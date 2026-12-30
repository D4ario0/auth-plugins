# @d4ario0/auth-plugins

Plugins for [Better Auth](https://better-auth.com). Use one or all of them, they do not depend on each other. [Read the documentation](https://d4ario0.github.io/auth-plugins/).

| | What it does | Database |
| --- | --- | --- |
| [Organization](#organization) | Better Auth's organization plugin, with the last active organization restored on sign-in | A column in `user` |
| [Subscription](#subscription) | Stores who is on which tier and until when, with any payment provider | A `subscription` table |
| [Authorized devices](#authorized-devices) | Gives a kiosk or a scanner access with a short code, without a user for it | A `device` table |
| [Durable Objects](#durable-objects) | Better Auth's `secondaryStorage` in a Cloudflare Durable Object | None |

## Installation

```sh
pnpm add @d4ario0/auth-plugins
```

It requires `better-auth` 1.7.28 or a later 1.7. Subscription and Durable Objects also need the global `Temporal`: Node.js 26, Bun 1.5, Cloudflare Workers with a compatibility date after 2026-12-01, or [a polyfill](https://d4ario0.github.io/auth-plugins/docs/subscription/#runtime-support).

After you add a plugin that changes the database, run `npx auth migrate`. With Drizzle or Prisma, run `npx auth generate` and then their own migration.

## Organization

Replaces Better Auth's `organization()`. The options, endpoints and tables are the same, so you only change the import:

```ts
import { betterAuth } from "better-auth";
import { organization } from "@d4ario0/auth-plugins/organization";

export const auth = betterAuth({
  plugins: [organization({ slug: "from-name-unique" })],
});
```

What changes:

| | Better Auth's plugin | This one |
| --- | --- | --- |
| A new session | Has no active organization, unless you write a hook | Starts in the last one the user was in, if they are still a member |
| A member is removed or leaves, or the organization is deleted | Only the session that made the request is updated | It is cleared from every session of the user |
| The invitation email fails | It is logged, and the request succeeds | The request fails, and you can invite the person again |
| The slug | You send it | You send it, or `slug` generates it from the name |
| Accepting an invitation | Sign up, verify the email, then accept | The same, or one request with `sendJoinEmail` |

The last two are optional, and off by default. If you use them, replace the client plugin too. [Read more](https://d4ario0.github.io/auth-plugins/docs/organization/)

## Subscription

Stores the tier of each user or organization in your database. Your app asks the plugin what a customer can do, and never the payment provider.

```ts
import { betterAuth } from "better-auth";
import { subscription } from "@d4ario0/auth-plugins/subscription";

export const auth = betterAuth({
  plugins: [
    subscription({
      default: "Free",
      tiers: {
        Free: () => ({ limit: 15 }),
        Pro: () => ({ limit: 900 }),
      },
    }),
  ],
});

// In your payment webhook
export const onPaid = (userId: string) =>
  auth.api.createSubscription({
    body: { referenceId: userId, tier: "Pro", modality: "monthly" },
  });

// Where you check access
export async function canCreate(headers: Headers, created: number) {
  const { tier } = await auth.api.getSubscription({ headers });
  return tier.match({
    Free: (free) => created < free.limit,
    Pro: (pro) => created < pro.limit,
  });
}
```

- **`match` needs a case for each tier.** Add a `Team` tier, and `canCreate` does not compile until you decide what it allows.
- **Customers can cancel and resume** from the client. The plugin tells the payment provider through functions that you write.
- **Only your server can create, update and list subscriptions.** Those methods have no endpoint.
- **You can tell customers what happened,** with a callback for a new subscription, a change and a cancellation.

It does not charge customers, receive webhooks or enforce limits. The documentation has complete webhooks for [Stripe and Polar](https://d4ario0.github.io/auth-plugins/docs/subscription/webhooks/), and shows how to [renew from a cron job](https://d4ario0.github.io/auth-plugins/docs/subscription/cron/) if your provider only charges cards. [Read more](https://d4ario0.github.io/auth-plugins/docs/subscription/)

## Authorized devices

For devices that belong to nobody, such as a ticket scanner or a kiosk. A signed-in user grants a device and gets a code. Someone types the code on the device, and the device has access until it expires or a user revokes it.

There are two plugins, because these are often two apps that share a database. `deviceGrant` goes in the app where people manage the devices, and `device` in the one that runs on them. If one app does both, add both:

```ts
import { betterAuth } from "better-auth";
import { device, deviceGrant } from "@d4ario0/auth-plugins/authorized-device";

export const auth = betterAuth({
  plugins: [
    deviceGrant({ authorize: ({ user }) => user.email === "manager@example.com" }),
    device(),
  ],
});
```

```ts
import { createAuthClient } from "better-auth/client";
import { deviceClient, deviceGrantClient } from "@d4ario0/auth-plugins/authorized-device/client";

const authClient = createAuthClient({ plugins: [deviceGrantClient(), deviceClient()] });

// The manager, signed in
const { data } = await authClient.device.grant({ label: "door-1", expiresIn: 60 * 60 * 8 });
console.log(data?.code); // "K3T9QX2M"

// The device, with nobody signed in
await authClient.device.redeem({ code: "K3T9QX2M" });
```

- **The code works once,** and expires after 3 minutes by default.
- **The device gets its own cookie, not a session.** `getSession` returns `null` there, and your server reads the device with `getDevice`.
- **Revoking takes effect on the next request.**

This is not RFC 8628. In that flow the device gets the session of the user who approves it, which is right for a CLI or a TV app. For those, use Better Auth's [device authorization plugin](https://better-auth.com/docs/plugins/device-authorization). [Read more](https://d4ario0.github.io/auth-plugins/docs/authorized-device/)

## Durable Objects

Keeps sessions, verification codes and rate limits in the storage of a Durable Object with SQLite. A read always returns the last write, and counters are atomic. Workers KV guarantees neither.

```ts
import { DurableObject } from "cloudflare:workers";
import { betterAuth } from "better-auth";
import { asSecondaryStorage } from "@d4ario0/auth-plugins/durable-object";

export class Auth extends DurableObject {
  #auth = betterAuth({
    secondaryStorage: asSecondaryStorage(this.ctx.storage),
  });

  override fetch(request: Request) {
    return this.#auth.handler(request);
  }
}
```

It is an adapter, not a plugin, so it goes in `secondaryStorage`. Better Auth can also run in the Worker and use the object only for storage. Expired data that nobody reads again stays there until you call `expiredSessionCleanup`, from an alarm for example. [Read more](https://d4ario0.github.io/auth-plugins/docs/durable-objects/)

## Imports

Each plugin has its own entry, as above. You can also import all the plugins from `@d4ario0/auth-plugins`, and their clients from `@d4ario0/auth-plugins/client`. The Durable Object adapter is only in `@d4ario0/auth-plugins/durable-object`.

## Development

```sh
pnpm install
pnpm typecheck
pnpm test
pnpm build
```

Run `pnpm changeset` with each change that users will notice.
