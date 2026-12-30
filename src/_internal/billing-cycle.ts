/**
 * Billing dates on the global `Temporal`. Runtimes without it need a polyfill imported first,
 * such as `import "temporal-polyfill/global"`.
 */
export type Modality = "weekly" | "monthly" | "yearly";

const UNIT = { weekly: "weeks", monthly: "months", yearly: "years" } as const;

/**
 * The end, exclusive, of the cycle that contains `now`. Always pass the original start: adding a
 * month to the previous end turns Jan 31 into Feb 28 and then Mar 28.
 *
 * To renew, pass the current end as `now`: it belongs to the next cycle.
 */
export function cycleEnd(
  startsAt: Temporal.ZonedDateTime,
  modality: Modality,
  now: Temporal.ZonedDateTime = Temporal.Now.zonedDateTimeISO(startsAt.timeZoneId),
): Temporal.ZonedDateTime {
  const unit = UNIT[modality];
  const zone = startsAt.timeZoneId;
  // In days, not hours: where the clocks skip midnight, a day starts at 01:00.
  const start = startsAt.toPlainDate();
  const today = now.withTimeZone(zone).toPlainDate();
  const elapsed = start.until(today, { largestUnit: unit })[unit];
  const end = start.add({ [unit]: elapsed + 1 });
  // Jan 31 to Feb 28 is 0 full months, so `end` may have passed already.
  return (
    Temporal.PlainDate.compare(end, today) > 0 ? end : start.add({ [unit]: elapsed + 2 })
  ).toZonedDateTime(zone);
}

export const toZoned = (date: Date, timeZone: string): Temporal.ZonedDateTime =>
  Temporal.Instant.fromEpochMilliseconds(date.getTime()).toZonedDateTimeISO(timeZone);

export const toDate = (zoned: Temporal.ZonedDateTime): Date => new Date(zoned.epochMilliseconds);
