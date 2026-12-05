import type { ModelSelection, ProviderDriverKind } from "@ankielcode/contracts";
import { useGT, useMessages } from "gt-react-native";
import {
  buildTraitsTriggerDisplay,
  getPromptControlledTraits,
} from "@ankielcode/client-runtime/model-traits";
import type { ModelOption } from "../lib/modelOptions";
import { resolveProviderOptionDescriptors } from "../lib/providerOptions";
import { AppText as Text } from "./ui/AppText";
import { AnkielWordmark } from "./AnkielWordmark";
import { ComposerInlineControl } from "./ComposerToolbar";
import { ProviderIcon, ProviderInstanceIcon, providerInstanceNameLabel } from "./ProviderIcon";

type ComposerModelControlState = {
  readonly modelOption: ModelOption | null;
  readonly selection: ModelSelection | null;
  readonly provider: ProviderDriverKind | undefined;
  readonly reportedSelection?: ModelSelection | null | undefined;
  readonly prompt: string;
  readonly autoModelSelected?: boolean | undefined;
  readonly showResolvedModel?: boolean | undefined;
};

function useComposerModelControlLabels(props: ComposerModelControlState) {
  const gt = useGT();
  const m = useMessages();
  const descriptors = resolveProviderOptionDescriptors({
    capabilities: props.modelOption?.capabilities,
    selections: props.selection?.options,
  });
  const promptTraits = getPromptControlledTraits(descriptors, props.prompt);
  const summary = props.provider
    ? buildTraitsTriggerDisplay(
        {
          descriptors: descriptors.filter((descriptor) => descriptor.id !== "cyberAccessProgram"),
          primarySelectDescriptorId: promptTraits.primarySelectDescriptor?.id ?? null,
          ultrathinkPromptControlled: promptTraits.ultrathinkPromptControlled,
          modelSelection: props.selection,
          reportedModelSelection: props.reportedSelection,
        },
        m,
      ).label
    : "";
  const badge = props.autoModelSelected ? undefined : props.modelOption?.providerBadge;
  const label = props.modelOption?.label ?? props.selection?.model ?? gt("Choose model");
  const autoLabel = props.autoModelSelected
    ? gt("Auto", { $context: "automatic model selection" })
    : null;
  const providerNameLabel = badge
    ? providerInstanceNameLabel({
        provider: props.modelOption?.providerDriver,
        iconUrl: props.modelOption?.providerIconUrl,
        displayName: badge.displayName,
        showBadge: badge.showBadge,
      })
    : null;
  const accessibilityLabel = [
    gt("Model and reasoning settings"),
    autoLabel,
    !autoLabel || props.showResolvedModel ? label : null,
    badge?.showBadge ? badge.displayName : null,
    autoLabel ? null : summary,
  ]
    .filter(Boolean)
    .join(", ");
  return { summary, badge, label, autoLabel, providerNameLabel, accessibilityLabel };
}

/** The control's spoken label, for a native menu that wraps it and takes its touches. */
export function useComposerModelControlAccessibilityLabel(props: ComposerModelControlState) {
  return useComposerModelControlLabels(props).accessibilityLabel;
}

export function ComposerModelControl(
  props: ComposerModelControlState & {
    readonly surfaceColor: string;
    readonly disabled?: boolean;
    readonly size?: "regular" | "large";
    readonly iconOnly?: boolean;
    /** Omitted when a native menu wraps the control and takes its touches. */
    readonly onPress?: () => void;
  },
) {
  const { summary, badge, label, autoLabel, providerNameLabel, accessibilityLabel } =
    useComposerModelControlLabels(props);
  const shortLabel = props.modelOption?.shortName ?? label;
  return (
    <ComposerInlineControl
      accessibilityLabel={accessibilityLabel}
      size={props.size}
      disabled={props.disabled}
      emphasized
      renderIcon={(size) =>
        autoLabel ? (
          <AnkielWordmark decorative colorClassName="accent-icon" height={size - 2} />
        ) : badge?.showBadge ? (
          <ProviderInstanceIcon
            iconUrl={props.modelOption?.providerIconUrl}
            provider={props.modelOption?.providerDriver}
            modelSlug={props.modelOption?.selection.model}
            displayName={badge.displayName}
            accentColor={badge.accentColor}
            showBadge
            surfaceColor={props.surfaceColor}
            size={size}
          />
        ) : (
          <ProviderIcon
            iconUrl={props.modelOption?.providerIconUrl}
            provider={props.modelOption?.providerDriver}
            modelSlug={props.modelOption?.selection.model}
            size={size}
          />
        )
      }
      label={autoLabel ?? providerNameLabel ?? shortLabel}
      labelEllipsizeMode={providerNameLabel ? "middle" : undefined}
      iconOnly={props.iconOnly}
      suffixWidth={providerNameLabel || (autoLabel && props.showResolvedModel) ? 96 : undefined}
      suffix={
        autoLabel ? (
          props.showResolvedModel ? (
            <Text
              chrome
              textRole="caption"
              className="text-xs text-foreground-muted"
              numberOfLines={1}
            >
              {shortLabel}
            </Text>
          ) : undefined
        ) : providerNameLabel ? (
          <Text
            className={
              props.size === "large"
                ? "text-sm text-foreground-muted"
                : "text-xs text-foreground-muted"
            }
            numberOfLines={1}
          >
            {shortLabel}
            {summary ? ` · ${summary}` : ""}
          </Text>
        ) : summary ? (
          <Text
            className={
              props.size === "large"
                ? "text-sm text-foreground-muted"
                : "text-xs text-foreground-muted"
            }
            numberOfLines={1}
          >
            {summary}
          </Text>
        ) : undefined
      }
      maxWidth="100%"
      onPress={props.onPress}
    />
  );
}
