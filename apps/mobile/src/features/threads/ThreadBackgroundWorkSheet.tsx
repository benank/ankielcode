import { useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { scopeThreadRef } from "@ankielcode/client-runtime/environment";
import {
  presentPendingBackgroundWork,
  runningCommandDeadline,
  type PendingBackgroundWorkItem,
  type RunningCommand,
} from "@ankielcode/client-runtime/state/thread-execution";
import type { EnvironmentId, ThreadId } from "@ankielcode/contracts";
import { msg, T, useGT, useMessages } from "gt-react-native";
import { Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SheetHeader } from "../../components/ui/SheetHeader";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { useDeadlinePassed } from "../../lib/clock";
import { environmentThreadShells } from "../../state/threads";
import { useThreadRunningCommands } from "../../state/use-thread-detail";

const KIND_LABELS = {
  subagent: msg("Subagent"),
  command: msg("Command", { $context: "noun, a running shell command" }),
  monitor: msg("Monitor", { $context: "noun, a background watcher task" }),
  background_task: msg("Background task"),
} as const;

type BackgroundWorkTarget = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };

export function ThreadBackgroundWorkSheet({ route }: StaticScreenProps<BackgroundWorkTarget>) {
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const gt = useGT();
  const m = useMessages();
  const target = route.params;
  const ref = scopeThreadRef(target.environmentId, target.threadId);
  const thread = useAtomValue(environmentThreadShells.threadShellAtom(ref));
  const commands = useThreadRunningCommands(ref, thread?.pendingBackgroundTasks);
  const showCommands = useDeadlinePassed(runningCommandDeadline(target.environmentId, commands[0]));
  const presentation = presentPendingBackgroundWork(thread?.pendingBackgroundTasks ?? [], m);
  const openThread = (threadId: ThreadId) => {
    // A thread replaces the leaf sheet so workspace back navigation still works.
    navigation.dispatch(
      StackActions.replace("Thread", { environmentId: target.environmentId, threadId }),
    );
  };
  const content = (
    <ScrollView
      nestedScrollEnabled
      className="flex-1"
      contentInsetAdjustmentBehavior="automatic"
      contentContainerClassName="px-5 pb-6"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 8 }}
    >
      {showCommands
        ? commands.map((command) => (
            <RunningCommandRow
              key={command.id}
              environmentId={target.environmentId}
              command={command}
            />
          ))
        : null}
      {presentation === null && !showCommands ? (
        <Text className="pt-6 text-center text-sm text-foreground-muted">
          <T>Nothing running in the background.</T>
        </Text>
      ) : (
        presentation?.items.map((item) => (
          <BackgroundWorkRow key={item.taskId} item={item} onOpen={openThread} />
        ))
      )}
    </ScrollView>
  );
  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader
        title={showCommands ? gt("Running commands") : gt("Background work")}
        onClose={() => navigation.goBack()}
      />
      <ScreenContent>{content}</ScreenContent>
    </View>
  );
}

function RunningCommandRow(props: {
  readonly environmentId: EnvironmentId;
  readonly command: RunningCommand;
}) {
  if (!useDeadlinePassed(runningCommandDeadline(props.environmentId, props.command))) return null;
  return (
    <View className="flex-row items-center gap-3 border-b border-border py-3.5">
      <SymbolView name="terminal" size={15} tintColorClassName="accent-foreground-muted" />
      <Text className="min-w-0 flex-1 font-mono text-sm text-foreground" selectable>
        {props.command.command}
      </Text>
    </View>
  );
}

function BackgroundWorkRow(props: {
  readonly item: PendingBackgroundWorkItem;
  readonly onOpen: (threadId: ThreadId) => void;
}) {
  const { item } = props;
  const gt = useGT();
  const m = useMessages();
  const childThreadId = item.childThreadId;
  const row = (
    <View className="flex-row items-center gap-3 border-b border-border py-3.5">
      <SymbolView
        name={
          item.kind === "subagent" ? "person.2" : item.kind === "monitor" ? "clock" : "terminal"
        }
        size={15}
        tintColorClassName="accent-foreground-muted"
        type="monochrome"
      />
      <View className="min-w-0 flex-1">
        <Text className="font-ankiel-medium text-sm text-foreground">{item.label}</Text>
        <Text className="text-xs text-foreground-muted">{m(KIND_LABELS[item.kind])}</Text>
      </View>
      {childThreadId === undefined ? null : (
        <SymbolView name="chevron.right" size={12} tintColorClassName="accent-icon-subtle" />
      )}
    </View>
  );
  return childThreadId === undefined ? (
    <View accessible>{row}</View>
  ) : (
    <Pressable
      accessibilityRole="link"
      accessibilityLabel={gt("Open subagent {label}", { label: item.label })}
      onPress={() => props.onOpen(childThreadId)}
      className="active:opacity-70"
    >
      {row}
    </Pressable>
  );
}
