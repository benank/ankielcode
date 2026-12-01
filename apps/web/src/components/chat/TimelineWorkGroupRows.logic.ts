import { toServerClock } from "@ankielcode/client-runtime/clock";
import type { EnvironmentId } from "@ankielcode/contracts";
import { formatDuration } from "@ankielcode/shared/orchestrationTimingCopy";
import { msg } from "gt-react";
import { m } from "~/i18n/messages";

export function formatWorkingTimerNow(startIso: string, environmentId: EnvironmentId): string {
  const startedAtMs = Date.parse(startIso);
  if (!Number.isFinite(startedAtMs)) {
    return m(msg("{seconds}s", { seconds: 0 }));
  }

  const elapsedSeconds = Math.max(
    0,
    Math.floor((toServerClock(environmentId, Date.now()) - startedAtMs) / 1000),
  );
  if (elapsedSeconds < 60) {
    return m(msg("{seconds}s", { seconds: elapsedSeconds }));
  }

  return formatDuration(elapsedSeconds * 1_000, m);
}

/** Empty for the first second, so quick tools finish without flashing "0s". */
export function formatLiveElapsedNow(startIso: string, environmentId: EnvironmentId): string {
  const elapsedMs = toServerClock(environmentId, Date.now()) - Date.parse(startIso);
  return elapsedMs >= 1_000 ? formatWorkingTimerNow(startIso, environmentId) : "";
}
