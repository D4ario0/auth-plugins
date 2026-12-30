import { expect, it } from "vite-plus/test";
import { defined } from "../src/_internal/defined.js";
import { once } from "../src/_internal/once.js";
import { firstFreeSlug, slugify } from "../src/_internal/slug.js";

it("slugify", () => {
  expect(slugify(" Peña & Música! ")).toBe("pena-musica");
  expect(slugify("¡!")).toBe("");
  expect(slugify(5)).toBe("");
});

it("firstFreeSlug", async () => {
  const taken = new Set(["uno", "uno-2"]);
  const isTaken = async (slug: string) => taken.has(slug);
  expect(await firstFreeSlug("uno", isTaken)).toBe("uno-3");
  expect(await firstFreeSlug("dos", isTaken)).toBe("dos");
});

it("defined keeps null, and drops undefined", () => {
  expect(Object.keys(defined({ a: null, b: undefined, c: 0 }))).toEqual(["a", "c"]);
});

it("once shares a pending call, and runs again after it, also when it failed", async () => {
  let runs = 0;
  const run = once(async () => {
    runs += 1;
    if (runs === 1) throw new Error("no");
    return runs;
  });
  expect((await Promise.allSettled([run(), run()])).map(({ status }) => status)).toEqual([
    "rejected",
    "rejected",
  ]);
  expect(await run()).toBe(2);
});
