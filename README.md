# @d4ario0/auth-plugins

Plugins for [Better Auth](https://better-auth.com), 1.7.28 or a later 1.7. [Documentation](https://d4ario0.github.io/auth-plugins/).

```sh
pnpm add @d4ario0/auth-plugins
```

```ts
import { organization, subscription } from "@d4ario0/auth-plugins";
import { organizationClient, subscriptionClient } from "@d4ario0/auth-plugins/client";

// or one at a time
import { organization } from "@d4ario0/auth-plugins/organization";
import { organizationClient } from "@d4ario0/auth-plugins/organization/client";
import { subscription } from "@d4ario0/auth-plugins/subscription";
import { subscriptionClient } from "@d4ario0/auth-plugins/subscription/client";
```

- [organization](./site/auth-plugins/content/docs/organization.mdx): `organization()` replaces Better Auth's organization plugin, with the same options. New sessions resume on the last organization, losing a membership clears every open session, a failed invitation email is an error, slugs can come from the name, and the invited can sign up and join with one click. It adds a column to `user`.
- [subscription](./site/auth-plugins/content/docs/subscription/index.mdx): who is on which tier, and until when, for users or organizations. It works with any payment provider, or with your own cron. Tiers are typed, with an exhaustive `match`. It adds a table and needs `Temporal`.
- [Authorized devices](./site/auth-plugins/content/docs/authorized-device/index.mdx): pair a phone or a kiosk with a short code, without a user for it. `deviceGrant` goes in the app that manages them, and `device` in the one they run. It adds a table.
- [Secondary storage](./site/auth-plugins/content/docs/durable-objects.mdx): Better Auth's `secondaryStorage` on a Durable Object, from `@d4ario0/auth-plugins/durable-object`. It needs `Temporal`.

The first three change the database schema, so generate a migration after you add them.

## Development

```sh
pnpm install
pnpm typecheck
pnpm test
pnpm build
```

Run `pnpm changeset` with each change users will notice.
