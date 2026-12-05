import { AsyncResult } from "effect/reactivity";
import type { EnvironmentId } from "@ankielcode/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useGT } from "gt-react";
import { useState } from "react";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { SettingsRow } from "./settingsLayout";

export function ModelRouterStatusRow({
  environmentId,
  label,
}: {
  readonly environmentId: EnvironmentId;
  readonly label?: string | undefined;
}) {
  const gt = useGT();
  const statusResult = useAtomValue(serverEnvironment.modelRouterStatusAtom(environmentId));
  const status = AsyncResult.getOrElse(statusResult, () => null);
  const canRead = useAtomValue(
    serverEnvironment.getModelRouterStatus.permissionAtom(environmentId),
  );
  const canReset = useAtomValue(
    serverEnvironment.resetModelRouterAdaptation.permissionAtom(environmentId),
  );
  const reset = useAtomCommand(serverEnvironment.resetModelRouterAdaptation, {
    reportFailure: true,
  });
  const [resetting, setResetting] = useState(false);
  if (!canRead) return null;
  return (
    <SettingsRow
      title={
        label
          ? gt("Local model router · {environment}", { environment: label })
          : gt("Local model router")
      }
      description={
        status === null ? (
          gt("Router status unavailable")
        ) : (
          <span className="flex flex-col">
            <span>
              {status.bundleAvailable
                ? gt("Router bundle loaded")
                : gt("Router bundle unavailable")}
            </span>
            <span>
              {gt(
                "{count, plural, one {{count} learned preference update} other {{count} learned preference updates}}",
                {
                  count: status.adaptationUpdates,
                },
              )}
            </span>
          </span>
        )
      }
      control={
        <Button
          variant="outline"
          size="sm"
          disabled={!canReset || resetting || statusResult.waiting || !status?.adaptationUpdates}
          onClick={async () => {
            setResetting(true);
            await reset({ environmentId, input: {} });
            setResetting(false);
          }}
        >
          {gt("Reset learned preferences")}
        </Button>
      }
    />
  );
}
