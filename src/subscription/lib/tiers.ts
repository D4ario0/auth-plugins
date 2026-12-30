import { TaggedEnum, type TaggedEnumOf } from "../../_internal/tagged-enum.js";

/** One function per tier, returning whatever the app wants to read in `match`. */
export type TierDefinition = Record<
  string,
  () => object & { readonly _tag?: never; readonly match?: never }
> & { readonly from?: never; readonly is?: never; readonly variants?: never };

/** The union of an app's tiers. Each has `_tag`, its fields and an exhaustive `match`. */
export type TierOf<T> = TaggedEnum.Infer<TaggedEnumOf<T>>;

/** Makes a tier from its stored name. `undefined` when the configuration has no such tier. */
export function defineTiers<const T extends TierDefinition>(tiers: T) {
  const Tiers = TaggedEnum(tiers) as unknown as Record<string, () => TierOf<T>>;
  return (tag: string): TierOf<T> | undefined =>
    Object.hasOwn(tiers, tag) ? Tiers[tag]!() : undefined;
}
