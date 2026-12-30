import { expect, it } from "vite-plus/test";
import { cycleEnd, type Modality } from "../src/_internal/billing-cycle.js";

const at = (day: string, zone = "America/Guayaquil") =>
  Temporal.PlainDate.from(day).toZonedDateTime(zone);

it.each<[string, Modality, string, string]>([
  ["2026-01-31", "monthly", "2026-02-15", "2026-02-28"],
  ["2026-01-31", "monthly", "2026-02-28", "2026-03-31"], // renewing on the end does not drift
  ["2026-01-31", "monthly", "2026-03-31", "2026-04-30"],
  ["2026-01-01", "weekly", "2026-01-08", "2026-01-15"],
  ["2024-02-29", "yearly", "2025-02-28", "2026-02-28"],
])("%s %s, on %s, ends %s", (start, modality, now, end) => {
  expect(cycleEnd(at(start), modality, at(now)).toPlainDate().toString()).toBe(end);
});

it("keeps midnight across a clock change", () => {
  const zone = "America/New_York";
  const end = cycleEnd(at("2026-02-15", zone), "monthly", at("2026-02-20", zone));
  expect(end.toString()).toBe("2026-03-15T00:00:00-04:00[America/New_York]");
});

it.each<Modality>(["weekly", "monthly", "yearly"])(
  "gives %s cycles that follow each other, from any day",
  (modality) => {
    for (let day = 0; day < 366; day++) {
      const start = at("2024-01-01", "America/New_York").add({ days: day });
      let end = cycleEnd(start, modality, start);
      expect(Temporal.ZonedDateTime.compare(end, start)).toBe(1);
      for (let cycle = 0; cycle < 14; cycle++) {
        const next = cycleEnd(start, modality, end);
        // The last moment before `end` is still in its cycle: none is skipped.
        const last = end.subtract({ milliseconds: 1 });
        expect(cycleEnd(start, modality, last).equals(end)).toBe(true);
        expect(Temporal.ZonedDateTime.compare(next, end)).toBe(1);
        expect(next.toPlainTime().toString()).toBe("00:00:00");
        end = next;
      }
    }
  },
);

it("counts the days in the zone of the start", () => {
  // Still Jan 31 in Guayaquil.
  const now = Temporal.ZonedDateTime.from("2026-02-01T03:00:00+00:00[UTC]");
  const end = cycleEnd(at("2026-01-01"), "monthly", now);
  expect(end.toPlainDate().toString()).toBe("2026-02-01");
});
