import type { ReactNode } from "react";
import { Pressable, View, type ColorValue } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { PixelStatus, type PixelStatusKind } from "../../components/PixelStatus";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { ShimmeringWorkContent } from "./thread-work-log";

export function ThreadContextDivider(props: {
  label: string;
  icon?: AppSymbolName;
  iconColor: ColorValue;
  active?: boolean;
  failed?: boolean;
  children?: ReactNode;
}) {
  return (
    <View className="mb-3 flex-row items-center gap-3 px-1 py-1">
      <View className="h-px min-w-4 flex-1 bg-separator" />
      <View className="shrink flex-row flex-wrap items-center justify-center gap-1.5">
        {/* One row, so a long label wraps beside its icon instead of under it. */}
        <View className="shrink flex-row items-center gap-1.5">
          {props.active ? (
            <PixelStatus kind="compacting" />
          ) : props.icon ? (
            <SymbolView
              name={props.icon}
              size={12}
              {...(props.failed
                ? { tintColorClassName: "accent-danger-foreground" }
                : { tintColor: props.iconColor })}
              type="monochrome"
            />
          ) : null}
          {props.active ? (
            <ShimmeringWorkContent
              className="flex-none"
              textClassName="font-ankiel-medium"
              compact
              icon="brain"
              iconSubtleColor={props.iconColor}
              label={props.label}
              showIcon={false}
            />
          ) : (
            <Text className="shrink font-ankiel-medium text-xs text-foreground-muted">
              {props.label}
            </Text>
          )}
        </View>
        {props.children}
      </View>
      <View className="h-px min-w-4 flex-1 bg-separator" />
    </View>
  );
}

export interface ThreadStatusLineModel {
  readonly key: string;
  readonly icon: AppSymbolName;
  /** Shown in place of the icon. */
  readonly pixel?: PixelStatusKind;
  readonly label: string;
  readonly accessibilityLabel?: string;
  /** Tapping the label opens the state's detail. */
  readonly onOpen?: () => void;
  readonly action: {
    readonly label: string;
    readonly accessibilityLabel: string;
    readonly disabled: boolean;
    readonly onPress: () => void;
  };
}

/** A thread state that closes the feed with its one action, left-aligned as on web. */
export function ThreadStatusLine(props: {
  readonly line: ThreadStatusLineModel;
  readonly iconColor: ColorValue;
}) {
  const { line } = props;
  const { action } = line;
  const body = (
    <>
      {line.pixel ? (
        <PixelStatus kind={line.pixel} />
      ) : (
        <SymbolView name={line.icon} size={13} tintColor={props.iconColor} type="monochrome" />
      )}
      <Text className="shrink font-ankiel-medium text-xs text-foreground-muted" numberOfLines={1}>
        {line.label}
      </Text>
    </>
  );
  return (
    <View className="mb-3 flex-row items-center gap-1.5 px-1 py-1">
      {line.onOpen ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={line.accessibilityLabel ?? line.label}
          onPress={line.onOpen}
          hitSlop={8}
          className="shrink flex-row items-center gap-1.5 active:opacity-70"
        >
          {body}
        </Pressable>
      ) : (
        <View
          accessible
          accessibilityLabel={line.accessibilityLabel ?? line.label}
          className="shrink flex-row items-center gap-1.5"
        >
          {body}
        </View>
      )}
      <Text className="text-xs text-foreground-muted">·</Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={action.accessibilityLabel}
        accessibilityState={{ disabled: action.disabled }}
        disabled={action.disabled}
        onPress={action.onPress}
        hitSlop={8}
        className={`active:opacity-70 ${action.disabled ? "opacity-50" : ""}`}
      >
        <Text className="font-ankiel-medium text-xs text-foreground">{action.label}</Text>
      </Pressable>
    </View>
  );
}
