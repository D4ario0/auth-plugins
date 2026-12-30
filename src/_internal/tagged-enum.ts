// Vendored from cerojs (https://github.com/D4ario0/cerojs), without Result: `from` gives `undefined` for an unknown tag.
import { TaggedClass, type TaggedValue } from "./tagged-class.js";

type Definition = Record<
  string,
  (...args: any[]) => object & { readonly _tag?: never; readonly match?: never }
> & { readonly from?: never; readonly is?: never; readonly variants?: never };

type Fields<Make> = Make extends (...args: any[]) => infer Fields ? Fields : never;

/** The generated `TaggedClass` per variant: typed, not what runs (that's `Record<string, unknown>`). */
type VariantClasses<Variants> = {
  readonly [Tag in keyof Variants & string]: {
    readonly _tag: Tag;
    new (fields: Fields<Variants[Tag]>): TaggedEnum.Variant<Variants, Tag>;
    make(fields: Fields<Variants[Tag]>): TaggedEnum.Variant<Variants, Tag>;
    is(value: unknown): value is TaggedEnum.Variant<Variants, Tag>;
  };
};

/** What {@link TaggedEnum} returns: a function for each variant, plus `variants`, `is` and `from`. */
export type TaggedEnumOf<Variants> = {
  readonly [Tag in keyof Variants & string]: Variants[Tag] extends (...args: infer Args) => object
    ? (...args: Args) => TaggedEnum.Variant<Variants, Tag>
    : never;
} & {
  /** The generated `TaggedClass` per variant, such as for `value instanceof Payment.variants.Card`. */
  readonly variants: VariantClasses<Variants>;
  /** Whether a value was made by one of this enum's variants. Plain data with the same `_tag` was not. */
  readonly is: (value: unknown) => value is TaggedEnum.Variant<Variants, keyof Variants & string>;
  /**
   * The variant named by `_tag`, from its plain data (storage, JSON, RPC). Does not check the other
   * fields: read data you don't trust with a schema first. `undefined` when `_tag` isn't one of the
   * variants.
   */
  readonly from: (
    data: { readonly _tag: string } & Record<string, unknown>,
  ) => TaggedEnum.Variant<Variants, keyof Variants & string> | undefined;
};

/**
 * A value that is one of several, without writing a class for each. Every variant is a function that returns its
 * fields, and you call it to make one. The values are those of a `TaggedClass`: read-only, with a `match` that does
 * not compile when a case is missing.
 *
 * It also fits inside a library, whose users write a configuration and get back typed variants. When a variant needs
 * a method or a getter, write the classes yourself with `TaggedClass`. What you stored stays valid.
 *
 * @example
 * ```ts
 * import { TaggedEnum } from "./tagged-enum.js";
 *
 * const Payment = TaggedEnum({
 *   Cash: () => ({}),
 *   Card: (last4: string) => ({ last4 }),
 *   Transfer: (fields: { bank: string; reference?: string }) => fields,
 * });
 * type Payment = TaggedEnum.Infer<typeof Payment>;
 *
 * const label = (payment: Payment) => payment.match({
 *   Cash: () => "Cash",
 *   Card: card => `Card ${card.last4}`,
 *   Transfer: transfer => transfer.bank,
 * });
 * label(Payment.Card("4417")); // "Card 4417"
 *
 * Payment.from({ _tag: "Card", last4: "4417" }); // from storage or JSON, or undefined
 * ```
 *
 * @remarks
 * `from` takes the fields as they are in the data, and does not call your function.
 *
 * No variant can be called `from`, `is` or `variants`, and no field `_tag` or `match`.
 */
export function TaggedEnum<const Variants extends Definition>(
  variants: Variants,
): TaggedEnumOf<Variants> {
  const entries = Object.entries<(...args: unknown[]) => object>(variants).map(([tag, fields]) => {
    const Class = class extends TaggedClass(tag)<Record<string, unknown>> {};
    Object.defineProperty(Class, "name", { value: tag });
    return { tag, Class, make: (...args: unknown[]) => Class.make({ ...fields(...args) }) };
  });
  const classes = Object.fromEntries(entries.map(({ tag, Class }) => [tag, Class]));

  const is = (value: unknown): value is TaggedValue =>
    entries.some(({ Class }) => value instanceof Class);

  const from = (data: { readonly _tag: string } & Record<string, unknown>) =>
    entries.find(({ tag }) => tag === data._tag)?.Class.make(data);

  return {
    ...Object.fromEntries(entries.map(({ tag, make }) => [tag, make])),
    variants: classes,
    is,
    from,
  } as unknown as TaggedEnumOf<Variants>;
}

export namespace TaggedEnum {
  /** The type of its values: `type Payment = TaggedEnum.Infer<typeof Payment>`. */
  export type Infer<
    Enum extends { readonly variants: Record<string, abstract new (...args: any[]) => unknown> },
  > = InstanceType<Enum["variants"][keyof Enum["variants"]]>;

  /** One of the variants, with the fields its function returns. */
  export type Variant<Variants, Tag extends keyof Variants & string> = Variants[Tag] extends (
    ...args: any[]
  ) => infer Fields
    ? TaggedValue<Tag> & Readonly<Fields>
    : never;
}
