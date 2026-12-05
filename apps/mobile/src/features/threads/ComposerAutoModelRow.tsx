import { useGT } from "gt-react-native";
import { Pressable, View } from "react-native";

import { AnkielWordmark } from "../../components/AnkielWordmark";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";

export function ComposerAutoModelRow({
  selected,
  disabled,
  onPress,
}: {
  readonly selected: boolean;
  readonly disabled?: boolean;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected, disabled }}
      disabled={disabled}
      onPress={onPress}
      className={cn(
        "min-h-11 flex-row items-center gap-3 rounded-xl px-3 py-1.5 active:bg-subtle",
        selected && "bg-subtle",
      )}
    >
      <View className="size-5 shrink-0 items-center justify-center">
        <AnkielWordmark decorative colorClassName="accent-icon" height={16} />
      </View>
      <View className="min-w-0 flex-1">
        <Text>{gt("Auto", { $context: "automatic model selection" })}</Text>
        <Text className="text-xs text-foreground-muted">
          {gt("Choose the best model for each prompt")}
        </Text>
      </View>
    </Pressable>
  );
}
