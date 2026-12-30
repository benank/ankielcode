import { createContext, use, useState, type ComponentProps } from "react";
import { isProviderInstancePickerReady } from "~/providerInstances";
import { Input } from "../ui/input";
import type { ProviderModelPicker } from "./ProviderModelPicker";
import {
  ProviderInstanceId,
  parseSwarmCommand,
  formatSwarmCommand,
  swarmReasoning,
  SWARM_MIN,
  SWARM_MAX,
} from "@ankielcode/contracts";
import { useGT } from "gt-react";
import { PixelStatus } from "../PixelStatus";
import { ChevronDownIcon, CheckIcon } from "lucide-react";
import { ContextChipPopover } from "../contextChipParts";
import { Button } from "../ui/button";
import { ComposerSlider } from "./ComposerSlider";

export type SwarmCatalog = Pick<
  ComponentProps<typeof ProviderModelPicker>,
  "environmentId" | "workspaceCwd" | "instanceEntries" | "modelOptionsByInstance"
>;
export const SwarmCatalogContext = createContext<SwarmCatalog | undefined>(undefined);
export function SwarmChip({
  source,
  onChange,
  onRemove,
}: {
  source: string;
  onChange: (source: string) => void;
  onRemove: () => void;
}) {
  const catalog = use(SwarmCatalogContext);
  const gt = useGT();
  const [query, setQuery] = useState<string | null>(null);
  const swarm = parseSwarmCommand(source);
  if (!swarm) return source;
  const { size, model, effort } = swarm;
  const instanceId =
    swarm.instanceId ??
    catalog?.instanceEntries.find(
      (entry) => entry.driverKind === "opencode" && entry.models.some((m) => m.slug === model),
    )?.instanceId ??
    ProviderInstanceId.make("opencode");
  const entry = catalog?.instanceEntries.find((candidate) => candidate.instanceId === instanceId);
  const reasoning = swarmReasoning(
    entry?.models.find((m) => m.slug === model)?.capabilities?.optionDescriptors,
    effort,
  );
  const label = gt("Swarm {count}", { count: size });
  return (
    <ContextChipPopover
      kind="swarm"
      icon={<PixelStatus kind="swarm" className="text-current" />}
      label={label}
      accessibleLabel={label}
    >
      <div className="space-y-2 p-2">
        <div className="flex items-center justify-between text-sm font-medium">
          <span>{gt("Subagents")}</span>
          <span className="tabular-nums">{size}</span>
        </div>
        <ComposerSlider
          min={SWARM_MIN}
          max={SWARM_MAX}
          value={size}
          label={gt("Subagents")}
          onChange={(count) => onChange(formatSwarmCommand(count, swarm.instanceId, model, effort))}
        />
        <div className="flex justify-between text-xs text-muted-foreground">
          <span>{SWARM_MIN}</span>
          <span>{SWARM_MAX}</span>
        </div>
        {catalog && (
          <div className="border-t pt-2">
            <div className="flex items-center justify-between gap-1 text-xs text-muted-foreground">
              <span>{gt("Model")}</span>
              <Button
                variant="ghost"
                type="button"
                size="sm"
                aria-label={gt("Swarm model")}
                aria-expanded={query !== null}
                onClick={() => setQuery(query === null ? "" : null)}
              >
                <span className="max-w-48 truncate">
                  {catalog.modelOptionsByInstance.get(instanceId)?.find((m) => m.slug === model)
                    ?.name ?? model}
                </span>
                <ChevronDownIcon />
              </Button>
            </div>
            {query !== null && (
              <div className="mt-1 space-y-1">
                <Input
                  size="sm"
                  placeholder={gt("Search models")}
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") event.preventDefault();
                  }}
                />
                <div className="max-h-48 overflow-auto">
                  {catalog.instanceEntries.filter(isProviderInstancePickerReady).map((provider) => {
                    const options = catalog.modelOptionsByInstance
                      .get(provider.instanceId)
                      ?.filter(
                        (option) =>
                          !option.isUnavailable &&
                          [option.name, option.slug, provider.displayName]
                            .join(" ")
                            .toLowerCase()
                            .includes(query.toLowerCase()),
                      );
                    return options?.length ? (
                      <div key={provider.instanceId} className="grid">
                        <div className="px-2 py-1 text-xs text-muted-foreground">
                          {provider.displayName}
                        </div>
                        {options.map((option) => (
                          <Button
                            key={option.slug}
                            type="button"
                            size="sm"
                            variant="ghost"
                            onClick={() => {
                              setQuery(null);
                              onChange(formatSwarmCommand(size, provider.instanceId, option.slug));
                            }}
                          >
                            <span className="flex-1 truncate text-start">{option.name}</span>
                            {instanceId === provider.instanceId && option.slug === model && (
                              <CheckIcon />
                            )}
                          </Button>
                        ))}
                      </div>
                    ) : null;
                  })}
                </div>
              </div>
            )}
          </div>
        )}
        {reasoning && reasoning.choices.length > 1 && (
          <>
            <div className="flex justify-between text-xs">
              <span>{gt("Reasoning")}</span>
              <span>{reasoning.choice.label}</span>
            </div>
            <ComposerSlider
              min={0}
              max={reasoning.choices.length - 1}
              label={gt("Reasoning")}
              valueText={reasoning.choice.label}
              value={reasoning.choices.indexOf(reasoning.choice)}
              onChange={(index) =>
                onChange(formatSwarmCommand(size, instanceId, model, reasoning.choices[index]?.id))
              }
            />
          </>
        )}
        <Button type="button" variant="ghost" size="sm" onClick={onRemove}>
          {gt("Remove swarm")}
        </Button>
      </div>
    </ContextChipPopover>
  );
}
