/** Without the keys that are `undefined`, which would hide what they are spread over. */
export const defined = <O extends object | undefined>(values: O) =>
  Object.fromEntries(Object.entries(values ?? {}).filter(([, value]) => value !== undefined)) as O;
