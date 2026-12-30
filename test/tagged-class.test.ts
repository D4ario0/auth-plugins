import { describe, expect, expectTypeOf, it } from "vite-plus/test";
import { TaggedClass } from "../src/_internal/tagged-class.js";

class Free extends TaggedClass("Free") {}
class Pro extends TaggedClass("Pro")<{ seats: number }> {
  get priceCents() {
    return this.seats * 1_200;
  }
}
type Tier = Free | Pro;

const price = (tier: Tier) => tier.match({ Free: () => 0, Pro: (pro) => pro.priceCents });

describe("TaggedClass", () => {
  it("makes a value with `make`, read-only", () => {
    const pro = Pro.make({ seats: 5 });
    expect(pro.seats).toBe(5);
    expect(price(pro)).toBe(6_000);
    expect(() => {
      // @ts-expect-error read-only
      pro.seats = 1;
    }).toThrow(TypeError);
  });

  it("knows its own instances", () => {
    expect(Pro.is(Pro.make({ seats: 1 }))).toBe(true);
    expect(Pro.is(Free.make())).toBe(false);
    expect(Pro.is({ _tag: "Pro", seats: 1 })).toBe(false);
  });

  it("does not compile with a missing case", () => {
    const pro = Pro.make({ seats: 5 }) as Tier;
    // @ts-expect-error Pro is missing
    expect(() => pro.match({ Free: () => 0 })).toThrow("no case for Pro");
  });

  it("narrows by _tag", () => {
    const tier = Pro.make({ seats: 5 }) as Tier;
    expectTypeOf(tier._tag).toEqualTypeOf<"Free" | "Pro">();
    if (tier._tag === "Pro") expectTypeOf(tier.seats).toEqualTypeOf<number>();
  });
});
