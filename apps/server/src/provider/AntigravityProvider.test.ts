import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import { colabRenewal } from "./AntigravityProvider.ts";

const zone = DateTime.zoneMakeNamedUnsafe("America/Los_Angeles");
const at = (year: number, month: number, day: number, hour = 0) =>
  DateTime.makeZonedUnsafe({ year, month, day, hour }, { timeZone: zone, adjustForTimeZone: true });
const renewsOn = (subscribedOn: string, now: DateTime.DateTime) => {
  const renewal = colabRenewal(subscribedOn, now, zone);
  if (!renewal) return undefined;
  const parts = DateTime.toParts(DateTime.makeZonedUnsafe(renewal.resetsAt, { timeZone: zone }));
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
};

describe("colabRenewal", () => {
  it("renews on the subscription day of the next month once this month's has passed", () => {
    assert.strictEqual(renewsOn("2026-03-15", at(2026, 11, 20)), "2026-12-15 0:0");
    assert.strictEqual(renewsOn("2026-03-15", at(2026, 11, 10)), "2026-11-15 0:0");
  });

  it("renews strictly after now on the anniversary itself", () => {
    assert.strictEqual(renewsOn("2026-03-15", at(2026, 11, 15)), "2026-12-15 0:0");
    assert.strictEqual(renewsOn("2026-03-15", at(2026, 11, 14, 23)), "2026-11-15 0:0");
  });

  it("clamps to short months from the original day each month", () => {
    assert.strictEqual(renewsOn("2026-01-31", at(2026, 2, 1)), "2026-2-28 0:0");
    assert.strictEqual(renewsOn("2026-01-31", at(2026, 3, 1)), "2026-3-31 0:0");
    assert.strictEqual(renewsOn("2026-01-31", at(2028, 2, 1)), "2028-2-29 0:0");
  });

  it("rolls over the year", () => {
    assert.strictEqual(renewsOn("2025-06-10", at(2026, 12, 20)), "2027-1-10 0:0");
  });

  it("treats a future start date as the next renewal", () => {
    assert.strictEqual(renewsOn("2027-02-01", at(2026, 11, 28)), "2027-2-1 0:0");
  });

  it("spans the month that ends at the renewal", () => {
    assert.strictEqual(
      colabRenewal("2026-01-31", at(2026, 2, 1), zone)?.windowDurationMins,
      28 * 24 * 60,
    );
  });

  it("ignores empty and impossible dates", () => {
    assert.isUndefined(colabRenewal("", at(2026, 11, 28), zone));
    assert.isUndefined(colabRenewal("2026-02-31", at(2026, 11, 28), zone));
    assert.isUndefined(colabRenewal("2026-13-01", at(2026, 11, 28), zone));
  });
});
