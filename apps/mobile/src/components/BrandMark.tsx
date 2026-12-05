import Constants from "expo-constants";
import { Image } from "expo-image";
import { msg, T, useMessages } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "./ui/AppText";
import { ANKIEL_CODE_BRAND_MARK_SOURCE } from "./brandAssets";

const appVariant = Constants.expoConfig?.extra?.appVariant;
const DEFAULT_STAGE_LABEL =
  appVariant === "development"
    ? msg("Dev", { $context: "app release stage badge" })
    : appVariant === "preview"
      ? msg("Preview", { $context: "app release stage badge" })
      : null;

export function BrandMark(props: { readonly compact?: boolean; readonly iconSize?: number }) {
  const m = useMessages();
  const compact = props.compact ?? false;
  const iconSize = props.iconSize ?? (compact ? 32 : 44);
  const stageLabel = DEFAULT_STAGE_LABEL === null ? null : m(DEFAULT_STAGE_LABEL);

  const icon = (
    <Image
      source={ANKIEL_CODE_BRAND_MARK_SOURCE}
      accessibilityIgnoresInvertColors
      style={{
        width: iconSize,
        height: iconSize,
        borderRadius: props.iconSize === undefined ? (compact ? 10 : 14) : iconSize / 3,
      }}
    />
  );
  if (props.iconSize !== undefined) return icon;
  return (
    <View className="flex-row items-center gap-3">
      {icon}
      <View className="gap-1">
        <View className="flex-row items-center gap-2">
          <Text className="text-lg font-ankiel-bold tracking-[-0.4px] text-foreground">
            Ankiel Code
          </Text>
          {stageLabel !== null ? (
            <View className="rounded-full bg-subtle px-2 py-1">
              <Text className="text-3xs font-ankiel-bold tracking-[1.1px] uppercase text-foreground-muted">
                {stageLabel}
              </Text>
            </View>
          ) : null}
        </View>
        {!compact ? (
          <Text className="text-xs font-medium text-foreground-muted">
            <T>Mobile control surface for your live coding environments</T>
          </Text>
        ) : null}
      </View>
    </View>
  );
}
