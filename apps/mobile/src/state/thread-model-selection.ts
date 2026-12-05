import { runAtomCommand, squashAtomCommandFailure } from "@ankielcode/client-runtime/state/runtime";
import { errorDisplayMessage } from "@ankielcode/client-runtime/errors";
import {
  CommandId,
  type ThreadRoutingMode,
  type EnvironmentId,
  type ModelSelection,
  type ThreadId,
} from "@ankielcode/contracts";

import { uuidv4 } from "../lib/uuid";
import { withStoredThreadModelOptions } from "../lib/modelOptions";
import { withRememberedModelOptions } from "./use-model-option-memory";
import { scopedThreadKey } from "../lib/scopedEntities";
import * as Dialog from "../components/ui/Dialog";
import { msg } from "gt-react-native";
import { m } from "../i18n/messages";
import { appAtomRegistry } from "./atom-registry";
import { activeComposerDraftKey, getQueuedRunEdit, isQueuedRunEditSaving } from "./queued-run-edit";
import { environmentThreadShells, threadEnvironment } from "./threads";
import {
  getComposerDraftSnapshot,
  releaseComposerDraftModelSelection,
  updateComposerDraftSettings,
} from "./use-composer-drafts";

/** Sets an existing thread's pick on the thread, so any next turn runs on it. */
export function selectThreadModel(
  ref: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly draftKey?: string;
  },
  value: ModelSelection,
  routingMode?: ThreadRoutingMode,
): void {
  const threadKey = scopedThreadKey(ref.environmentId, ref.threadId);
  // Its own object, so an older reply for an equal pick cannot release this one.
  const modelSelection = { ...value };
  const draftKey = activeComposerDraftKey(
    threadKey,
    ref.draftKey ?? threadKey,
    getQueuedRunEdit(threadKey),
  );
  if (draftKey !== threadKey && isQueuedRunEditSaving(threadKey)) return;
  const draftRoutingMode = routingMode ?? getComposerDraftSnapshot(draftKey).routingMode;
  updateComposerDraftSettings(draftKey, {
    modelSelection,
    ...(routingMode === undefined ? {} : { routingMode }),
  });
  if (
    draftKey !== threadKey ||
    !appAtomRegistry.get(threadEnvironment.setRoutingMode.permissionAtom(ref.environmentId))
  )
    return;
  const thread = appAtomRegistry.get(environmentThreadShells.threadShellAtom(ref));
  // Another instance replaces the live session, which may hold an open question; that pick
  // still waits for a sent message.
  if (
    !thread ||
    (routingMode !== "auto" && thread.modelSelection.instanceId !== modelSelection.instanceId) ||
    (thread.routingMode === "auto" && draftRoutingMode === "manual")
  ) {
    return;
  }
  const commandOptions = { label: "change model", reportFailure: true, reportDefect: true };
  const request =
    routingMode === "auto"
      ? runAtomCommand(
          appAtomRegistry,
          threadEnvironment.setRoutingMode,
          {
            environmentId: ref.environmentId,
            input: {
              type: "thread.metadata.update",
              commandId: CommandId.make(uuidv4()),
              threadId: ref.threadId,
              routingMode,
            },
          },
          commandOptions,
        )
      : runAtomCommand(
          appAtomRegistry,
          threadEnvironment.setModelSelection,
          {
            environmentId: ref.environmentId,
            input: { threadId: ref.threadId, modelSelection },
          },
          commandOptions,
        );
  void request.then((result) => {
    // Released on the reply, so a later change from another client shows.
    if (result._tag === "Success") {
      releaseComposerDraftModelSelection(threadKey, modelSelection);
    } else {
      const error = squashAtomCommandFailure(result);
      Dialog.alert(
        m(msg("Could not apply model selection")),
        m(
          msg("This model pick was not saved. {detail}", {
            detail: errorDisplayMessage(error, m) ?? m(msg("Try again.")),
          }),
        ),
      );
    }
  });
}

export function selectThreadCatalogModel(
  ref: Parameters<typeof selectThreadModel>[0],
  selection: ModelSelection,
): void {
  const stored = appAtomRegistry.get(environmentThreadShells.threadShellAtom(ref))?.modelSelection;
  const remembered = withRememberedModelOptions(selection);
  selectThreadModel(
    ref,
    stored ? withStoredThreadModelOptions(remembered, stored) : remembered,
    "manual",
  );
}
