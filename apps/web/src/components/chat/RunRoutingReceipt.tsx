import { useGT } from "gt-react";

export function RunRoutingReceipt({
  routedBy,
}: {
  readonly routedBy: import("@ankielcode/contracts").OrchestrationV2RunRoutedBy | undefined;
}) {
  const gt = useGT();
  if (routedBy === undefined) return null;
  return (
    <div className="me-1 text-2xs text-muted-foreground">
      {routedBy === "auto"
        ? gt("Auto", { $context: "automatic model selection" })
        : gt("Switched after usage limit")}
    </div>
  );
}
