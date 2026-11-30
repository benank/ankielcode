import type {
  ProviderConsumeResetCreditInput,
  ServerProviderResetCredits,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@ankielcode/contracts";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import {
  collectExternalUsageLinks as collectExternalUsageLinksWith,
  cursorUsageWindowDetails as cursorUsageWindowDetailsBase,
  type LimitPool,
  type LimitPresentations,
  providersWithLimits,
  type ResetCreditChoice,
  resetCountdown,
} from "./usageLimits.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const CURSOR_USAGE_WINDOW_COPY: Readonly<
  Record<string, { readonly label: string; readonly description: string }>
> = {
  totalPercentUsed: {
    label: msg("Overall", { $context: "usage limit covering the whole plan" }),
    description: msg("All usage on your plan this billing cycle."),
  },
  autoPercentUsed: {
    label: msg("Cursor Models"),
    description: msg("Grok, Composer, and Auto use this allowance."),
  },
  apiPercentUsed: {
    label: msg("Other Models"),
    description: msg("Usage allowance for third-party models such as Claude, GPT, and Gemini."),
  },
};

/** @public */
export function cursorUsageWindowDetails(
  id: string,
  pool: LimitPool,
  resolve: MFunctionType = mFallback,
) {
  const details = cursorUsageWindowDetailsBase(id, pool);
  const copy = CURSOR_USAGE_WINDOW_COPY[id];
  if (!details || !copy) return details;
  return {
    ...details,
    label: details.label === null ? null : resolve(copy.label),
    description: details.description === undefined ? undefined : resolve(copy.description),
  };
}

/** @public */
export function collectExternalUsageLinks(
  presentations: LimitPresentations,
  resolve: MFunctionType = mFallback,
) {
  return collectExternalUsageLinksWith(presentations, (provider, environment) =>
    resolve(msg("{provider} on {environment}", { provider, environment })),
  );
}

/** @public */
export function limitsNotice(
  limits: ServerProviderUsageLimits,
  resolve: MFunctionType = mFallback,
): string | null {
  if (limits.unavailable?.reason === "unsupported") {
    return limits.unavailable.message ?? resolve(msg("This account has no subscription limits."));
  }
  if (limits.unavailable?.reason === "probeFailed") {
    return limits.unavailable.message ?? resolve(msg("Could not read limits."));
  }
  return limits.windows.length === 0 ? resolve(msg("No limits reported.")) : null;
}

/** @public */
export function collectLimitNotices(
  presentations: LimitPresentations,
  resolve: MFunctionType = mFallback,
  showEnvironmentLabel = presentations.size > 1,
): readonly string[] {
  const label = (environmentLabel: string, subject: string) =>
    showEnvironmentLabel ? `${environmentLabel} · ${subject}` : subject;
  const notices = new Set<string>();
  for (const presentation of presentations.values()) {
    const environmentLabel = presentation.entry.target.label;
    for (const provider of providersWithLimits(presentation.serverConfig?.providers ?? [])) {
      const limits = provider.usageLimits;
      // A bare unsupported means the account has no limits; an external usage link shows its message.
      if (
        limits?.unavailable?.reason === "unsupported" &&
        (!limits.unavailable.message || limits.externalUsage)
      ) {
        continue;
      }
      const notice = limits ? limitsNotice(limits, resolve) : null;
      const name = provider.displayName?.trim() || String(provider.driver);
      if (notice) notices.add(`${label(environmentLabel, name)}: ${notice}`);
    }
  }
  return [...notices];
}

/** @public */
export function formatDuration(ms: number, resolve: MFunctionType = mFallback): string {
  const remaining = Math.max(0, ms);
  const days = Math.floor(remaining / DAY);
  const hours = Math.floor((remaining % DAY) / HOUR);
  const minutes = Math.floor((remaining % HOUR) / MINUTE);
  if (days > 0) return resolve(msg("{days}d {hours}h", { days, hours }));
  if (hours > 0) return resolve(msg("{hours}h {minutes}m", { hours, minutes }));
  return resolve(msg("{minutes}m", { minutes }));
}

/** @public */
export function resetCreditChoice(
  credits: ServerProviderResetCredits,
  input: ProviderConsumeResetCreditInput,
  now: number,
  compact = false,
  resolve: MFunctionType = mFallback,
): ResetCreditChoice {
  const count = credits.availableCount;
  const expires = credits.nextExpiresAt
    ? formatDuration(Date.parse(credits.nextExpiresAt) - now, resolve)
    : null;
  return {
    summary:
      count === 0
        ? resolve(msg("No reset credits banked"))
        : compact
          ? expires
            ? resolve(msg("{count} banked · expires in {expires}", { count, expires }))
            : resolve(msg("{count} banked", { count }))
          : expires
            ? resolve(
                msg(
                  "{count, plural, one {{count} reset credit banked · next expires in {expires}} other {{count} reset credits banked · next expires in {expires}}}",
                  { count, expires },
                ),
              )
            : resolve(
                msg(
                  "{count, plural, one {{count} reset credit banked} other {{count} reset credits banked}}",
                  { count },
                ),
              ),
    actionLabel: resolve(msg("Use reset")),
    confirmDescription: resolve(
      msg(
        "This redeems one credit on your account and clears the current rate-limit windows. It cannot be undone.",
      ),
    ),
    availableCount: count,
    input,
  };
}

/** Formats the parts of a reset time; clients supply their locale and 12/24-hour setting. */
export interface ResetDateFormat {
  /** Clock time, e.g. "6 PM" or "6:30 PM". */
  readonly time: (date: Date) => string;
  /** Short weekday, e.g. "Wed". */
  readonly weekday: (date: Date) => string;
  /** Short month and day, e.g. "Dec 11". */
  readonly monthDay: (date: Date) => string;
}

/** @public */
export function resetDateFormat(locale?: string, hour12?: boolean): ResetDateFormat {
  const clock = hour12 === undefined ? {} : { hour12 };
  const hour = new Intl.DateTimeFormat(locale, { hour: "numeric", ...clock });
  const hourMinute = new Intl.DateTimeFormat(locale, {
    hour: "numeric",
    minute: "2-digit",
    ...clock,
  });
  // "6 PM" reads fine, a bare "18" does not, so only 12-hour clocks drop ":00".
  const twelveHour = hour.resolvedOptions().hourCycle?.startsWith("h1") === true;
  const weekday = new Intl.DateTimeFormat(locale, { weekday: "short" });
  const monthDay = new Intl.DateTimeFormat(locale, { month: "short", day: "numeric" });
  return {
    time: (date) => (twelveHour && date.getMinutes() === 0 ? hour : hourMinute).format(date),
    weekday: (date) => weekday.format(date),
    monthDay: (date) => monthDay.format(date),
  };
}

let defaultResetDateFormat: ResetDateFormat | undefined;

/**
 * "resets in 30m" under an hour, "resets at 6 PM" under 12 hours,
 * "resets on Wed at 6 PM" under a week, then "resets on Dec 11".
 * @public
 */
export function formatResetPhrase(
  ms: number,
  now: number,
  resolve: MFunctionType = mFallback,
  format: ResetDateFormat = (defaultResetDateFormat ??= resetDateFormat()),
): string {
  if (ms < HOUR) {
    return resolve(msg("resets in {duration}", { duration: formatDuration(ms, resolve) }));
  }
  // @effect-diagnostics-next-line globalDate:off -- Intl formats the reset in the viewer's wall clock.
  const date = new Date(now + ms);
  const time = format.time(date);
  if (ms < 12 * HOUR) {
    return resolve(msg("resets at {time}", { time, $context: "usage limit, a clock time today" }));
  }
  if (ms < 7 * DAY) {
    return resolve(
      msg("resets on {day} at {time}", {
        day: format.weekday(date),
        time,
        $context: "usage limit, a weekday and clock time",
      }),
    );
  }
  return resolve(
    msg("resets on {date}", {
      date: format.monthDay(date),
      $context: "usage limit, a month and day",
    }),
  );
}

/**
 * `full` reads "resets at 6 PM" (see `formatResetPhrase`), `in` reads "in 2h 5m",
 * `refill` reads "↻ 2h 5m".
 * @public
 */
export function formatResetsIn(
  window: ServerProviderUsageWindow,
  now: number,
  resolve: MFunctionType = mFallback,
  style: "full" | "in" | "refill" = "full",
  format?: ResetDateFormat,
): string | null {
  const countdown = resetCountdown(window, now);
  if (countdown === null) return null;
  if (countdown.kind === "now") return resolve(msg("resets now"));
  if (countdown.kind === "momentarily") return resolve(msg("Resets momentarily"));
  if (style === "full") return formatResetPhrase(countdown.ms, now, resolve, format);
  const duration = formatDuration(countdown.ms, resolve);
  if (style === "in") {
    return resolve(
      msg("in {duration}", { duration, $context: "time until a usage window resets" }),
    );
  }
  return resolve(msg("↻ {duration}", { duration }));
}
