import type { BetterAuthClientPlugin } from "better-auth/client";
import { parseDate } from "../_internal/date.js";
import { once } from "../_internal/once.js";
import type { Subscription, SubscriptionSchema } from "./index.js";
import type { AdditionalFields } from "../_internal/additional-fields.js";
import { defineTiers, type TierDefinition } from "./lib/tiers.js";

type Json<T extends TierDefinition> = Omit<
  Subscription<T>,
  "tier" | "startsAt" | "endsAt" | "nextBillingDate"
> & {
  tier: { _tag: string };
  startsAt: string | Date | null;
  endsAt: string | Date | null;
  nextBillingDate: string | Date | null;
};

/**
 * Takes the same `tiers` as the server, since JSON drops `match`. They end up in the browser
 * bundle, so keep secrets out of them. With columns of yours, give it the same `schema` too: it
 * only changes the types.
 */
export const subscriptionClient = <
  const T extends TierDefinition,
  const F extends AdditionalFields = {},
>(options: {
  tiers: T;
  schema?: SubscriptionSchema<F>;
}) => {
  const makeTier = defineTiers(options.tiers);
  return {
    id: "subscription",
    getActions: ($fetch) => ({
      subscription: {
        get: async () => {
          const { data, error } = await $fetch<Json<T>>("/subscription/get", { method: "GET" });
          if (error) return { data: null, error };
          const tier = makeTier(data.tier._tag);
          // An open tab can be older than the server.
          if (!tier) {
            const message = `There is no tier ${data.tier._tag}`;
            return { data: null, error: { message, status: 500, statusText: "UNKNOWN_TIER" } };
          }
          const value = {
            ...data,
            tier,
            startsAt: parseDate(data.startsAt),
            endsAt: parseDate(data.endsAt),
            nextBillingDate: parseDate(data.nextBillingDate),
          } as Subscription<T, F>;
          return { data: value, error: null };
        },
        // A double click is one request, and not two emails from `afterCancel`.
        cancel: once(() =>
          $fetch<{ success: boolean }>("/subscription/cancel", { method: "POST", body: {} }),
        ),
        resume: once(() =>
          $fetch<{ success: boolean }>("/subscription/resume", { method: "POST", body: {} }),
        ),
      },
    }),
  } satisfies BetterAuthClientPlugin;
};
