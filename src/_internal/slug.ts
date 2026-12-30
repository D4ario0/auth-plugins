/** Lowercase `a-z0-9` words joined by `-`. Empty when nothing is left, or it is not a text. */
export const slugify = (text: unknown) =>
  (typeof text === "string" ? text : "")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

/** `base`, or the first of `base-2`, `base-3`, ... that is not taken. */
export async function firstFreeSlug(
  base: string,
  isTaken: (slug: string) => Promise<boolean>,
): Promise<string> {
  let candidate = base;
  for (let n = 2; await isTaken(candidate); n += 1) candidate = `${base}-${n}`;
  return candidate;
}
