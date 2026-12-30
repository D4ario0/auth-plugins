// Exhaustive `_tag` dispatch, shared by `TaggedClass`'s `match`.

/**
 * A value discriminated by a string tag.
 *
 * @category types
 */
export type Tagged = { readonly _tag: string };
/**
 * Exhaustive handlers with a narrowed argument per tag.
 *
 * @category types
 */
export type Handlers<E extends Tagged> = {
  [K in E["_tag"]]: (error: Extract<E, { _tag: K }>) => unknown;
};
/**
 * Union of all handler return types.
 *
 * @category types
 */
export type Output<H> = H[keyof H] extends (...args: never[]) => infer R ? R : never;

/** Run the case named `key`. The public signatures correlate each key with its case's argument. */
export function dispatch(key: string, payload: unknown, cases: object): unknown {
  if (!Object.hasOwn(cases, key))
    throw new TypeError(`match has no case for ${key}`, { cause: payload });
  return (cases as Record<string, (payload: unknown) => unknown>)[key]!(payload);
}
