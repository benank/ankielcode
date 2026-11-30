import { describe, expect, it } from "vite-plus/test";

import { formatResetPhrase, resetDateFormat, type ResetDateFormat } from "./usageLimitsCopy.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const format: ResetDateFormat = {
  time: () => "6 PM",
  weekday: () => "Wed",
  monthDay: () => "Dec 11",
};

describe("formatResetPhrase", () => {
  it("counts down under an hour", () => {
    expect(formatResetPhrase(30 * MINUTE, 0, undefined, format)).toBe("resets in 30m");
  });

  it("names the clock time from an hour up to 12 hours", () => {
    expect(formatResetPhrase(HOUR, 0, undefined, format)).toBe("resets at 6 PM");
    expect(formatResetPhrase(12 * HOUR - MINUTE, 0, undefined, format)).toBe("resets at 6 PM");
  });

  it("names the weekday from 12 hours up to a week", () => {
    expect(formatResetPhrase(12 * HOUR, 0, undefined, format)).toBe("resets on Wed at 6 PM");
    expect(formatResetPhrase(7 * DAY - MINUTE, 0, undefined, format)).toBe("resets on Wed at 6 PM");
  });

  it("names the date from a week out", () => {
    expect(formatResetPhrase(7 * DAY, 0, undefined, format)).toBe("resets on Dec 11");
  });

  it("formats the reset moment, not the remaining time", () => {
    const seen: number[] = [];
    const record = (date: Date) => (seen.push(date.getTime()), "x");
    formatResetPhrase(2 * HOUR, 1_000, undefined, { ...format, time: record });
    expect(seen).toEqual([1_000 + 2 * HOUR]);
  });
});

describe("resetDateFormat", () => {
  const onTheHour = new Date(2026, 11, 2, 18);

  it("drops the minutes on the hour for 12-hour clocks", () => {
    expect(resetDateFormat("en-US", true).time(onTheHour)).toBe("6 PM");
  });

  it("keeps the minutes for 24-hour clocks", () => {
    expect(resetDateFormat("en-US", false).time(onTheHour)).toBe("18:00");
  });
});
