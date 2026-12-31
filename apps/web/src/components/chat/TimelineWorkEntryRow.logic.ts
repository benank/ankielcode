import { msg } from "gt-react";
import * as DateTime from "effect/DateTime";
import type { OrchestrationV2ToolApproval } from "@ankielcode/contracts";
import type { MarkdownExtensions } from "~/markdown/wordsHast";
import {
  resolveWorkEntryToolPresentation,
  toolGroupAction,
} from "@ankielcode/client-runtime/work-log/presentation";
import { isJavaScriptReplTool } from "@ankielcode/shared/toolActivity";
import { formatWorkspaceRelativePath } from "../../filePathDisplay";
import { m, type MessageResolver } from "../../i18n/messages";
import { type TimelineWorkEntry, type TimelineRow } from "./timelineRowContext";
import { type WorkEntryIconName } from "./TimelineToolActivityIcon";

export function toolGroupSummaryIconName(
  kind: Extract<TimelineRow, { kind: "work-toggle" }>["summaryKind"],
): WorkEntryIconName {
  switch (kind) {
    case "read":
      return "eye";
    case "edit":
      return "square-pen";
    case "command":
      return "terminal";
    case "thread-create":
      return "ankiel-code";
    case "browser":
      return "browser";
    case "device":
      return "device";
    case "search":
      return "globe";
    case "code-search":
      return "search";
    case "other":
      return "wrench";
    case "dynamic-tool":
      return "hammer";
    case "reasoning":
      return "brain";
    case "agent-tool":
      return "bot";
    case "tone-tool":
      return "zap";
    case "update":
    case "mixed":
      return "hammer";
  }
}

export function workToneIcon(tone: TimelineWorkEntry["tone"]): {
  iconName: WorkEntryIconName;
  className: string;
} {
  if (tone === "error") {
    return {
      iconName: "circle-alert",
      className: "text-foreground/92",
    };
  }
  if (tone === "thinking") {
    return {
      iconName: "brain",
      className: "text-icon-muted",
    };
  }
  if (tone === "info") {
    return {
      iconName: "check",
      className: "text-muted-foreground",
    };
  }
  return {
    iconName: "zap",
    className: "text-foreground/92",
  };
}

export function workEntryRawCommand(
  workEntry: Pick<TimelineWorkEntry, "command" | "rawCommand">,
): string | null {
  const rawCommand = workEntry.rawCommand?.trim();
  if (!rawCommand || !workEntry.command) {
    return null;
  }
  return rawCommand === workEntry.command.trim() ? null : rawCommand;
}

export function buildToolCallExpandedBody(
  workEntry: TimelineWorkEntry,
  workspaceRoot: string | undefined,
  visibleLabel: string,
  viewedImagePath: string | null,
  resolve: MessageResolver = m,
): string | null {
  const blocks: string[] = [];
  const seen = new Set<string>([visibleLabel.trim()]);
  const addBlock = (value: string | null | undefined) => {
    const text = value?.trim();
    if (!text || seen.has(text)) return;
    seen.add(text);
    blocks.push(text);
  };
  if (workEntry.itemType === "dynamic_tool" && workEntry.toolData !== undefined) {
    const input =
      workEntry.structuredPayload?.type === "dynamic_tool"
        ? workEntry.structuredPayload.input
        : workEntry.toolData !== null &&
            typeof workEntry.toolData === "object" &&
            "input" in workEntry.toolData
          ? workEntry.toolData.input
          : undefined;
    if (input !== undefined) {
      addBlock(resolve(msg("Tool input\n{input}", { input: JSON.stringify(input, null, 2) })));
    }
  }
  const command = workEntry.command?.trim();
  const raw = workEntryRawCommand(workEntry);
  if (command === visibleLabel.trim()) {
    seen.add(command);
  } else {
    addBlock(raw ?? command);
  }
  const detail = workEntry.detail?.trim();
  if (detail !== viewedImagePath?.trim()) {
    addBlock(detail);
  }
  const viewedImagePaths = new Set(
    viewedImagePath
      ? [viewedImagePath.trim(), formatWorkspaceRelativePath(viewedImagePath, workspaceRoot)]
      : [],
  );
  const changedFiles = (workEntry.changedFiles ?? []).flatMap((filePath) => {
    const formattedPath = formatWorkspaceRelativePath(filePath, workspaceRoot);
    return viewedImagePaths.has(filePath) ||
      viewedImagePaths.has(formattedPath) ||
      filePath.trim() === detail ||
      formattedPath === detail
      ? []
      : [formattedPath];
  });
  if (changedFiles.length > 0) {
    addBlock([...new Set(changedFiles)].join("\n"));
  }
  return blocks.length > 0 ? blocks.join("\n\n") : null;
}

export function workEntryIconName(workEntry: TimelineWorkEntry): WorkEntryIconName {
  if (workEntry.structuredPayload?.type === "notification") {
    if (workEntry.structuredPayload.outcome === "failed") return "circle-alert";
    const source = workEntry.structuredPayload.source;
    switch (source.kind) {
      case "subagent":
      case "delegated_task":
        return "bot";
      case "command":
        return "terminal";
      case "monitor":
        return "eye";
      case "background_task":
        return "zap";
      case "system":
        return "ankiel-code";
      default:
        source satisfies never;
        return "zap";
    }
  }
  if (workEntry.itemType === "system_notice") {
    return workEntry.structuredPayload?.type === "system_notice" &&
      workEntry.structuredPayload.level === "info"
      ? "zap"
      : "circle-alert";
  }
  if (workEntry.itemType === "user_input_request" || workEntry.itemType === "approval_request") {
    return "message-circle";
  }
  if (workEntry.itemType === "todo_list") return "list-todo";
  if (workEntry.toolSurface) return workEntry.toolSurface;
  if (
    workEntry.structuredPayload?.type === "dynamic_tool" &&
    isJavaScriptReplTool(workEntry.structuredPayload.toolName)
  )
    return "code";
  const toolPresentation = resolveWorkEntryToolPresentation(workEntry, undefined, m);
  if (toolPresentation) return toolPresentation.icon;
  const action = toolGroupAction(workEntry);
  if (action !== "other") return toolGroupSummaryIconName(action);

  switch (workEntry.itemType) {
    case "dynamic_tool":
      return "wrench";
    case "subagent":
      return "bot";
  }

  return workToneIcon(workEntry.tone).iconName;
}

// Look past the visible label so long destinations and inline delimiters can close.
// This is bounded lookahead, not document-wide Markdown parity: a closing delimiter
// or reference definition beyond this prefix remains unresolved by the parser.
export const THOUGHT_PREVIEW_SOURCE_MAX_LENGTH = 8_192;
const THOUGHT_PREVIEW_MAX_LENGTH = 2_048;

const thoughtPreviews = new Map<string, MarkdownExtensions>();

/** Compact reasoning keeps formulas while flattening other Markdown into label text. */
export function thoughtPreviewMarkdown(fallback: string): MarkdownExtensions {
  let extensions = thoughtPreviews.get(fallback);
  if (!extensions) {
    extensions = { preview: { fallback, maxLength: THOUGHT_PREVIEW_MAX_LENGTH } };
    thoughtPreviews.set(fallback, extensions);
  }
  return extensions;
}

const REVIEW_MODEL_NAMES: Record<string, string> = {
  "clef-flash": "Clef-Flash",
  "claude-sonnet-5-5": "Claude Sonnet 5.5",
  "gpt-6-luna": "GPT-6 Luna",
  "gpt-6.1-terra": "GPT-6.1 Terra",
  "gpt-6.2-sol": "GPT-6.2 Sol",
  "gpt-6.3-sol": "GPT-6.3 Sol",
};

type ToolApprovalDecider = Pick<OrchestrationV2ToolApproval, "source" | "model" | "confidence">;

function toolApprovalReviewer(decider: ToolApprovalDecider, resolve: MessageResolver) {
  const model = decider.model?.replace(/^ankiel-[^/]*\//u, "");
  const name =
    (model && (REVIEW_MODEL_NAMES[model] ?? model)) ||
    (decider.source === "clef"
      ? "Clef"
      : decider.source === "local_model"
        ? resolve(msg("Local model"))
        : resolve(msg("Reviewer model")));
  return decider.confidence === undefined
    ? name
    : { name, percent: Math.round(decider.confidence * 100) };
}

function reviewerLabel(decider: ToolApprovalDecider, resolve: MessageResolver) {
  const reviewer = toolApprovalReviewer(decider, resolve);
  return typeof reviewer === "string" ? reviewer : resolve(msg("{name} · {percent}%", reviewer));
}

/** The shield tooltip: what let a tool call through or stopped it, then why. */
export function toolApprovalSummary(
  approval: OrchestrationV2ToolApproval,
  resolve: MessageResolver = m,
): { readonly title: string; readonly details: ReadonlyArray<string> } {
  const { escalatedBy } = approval;
  const escalator = escalatedBy && toolApprovalReviewer(escalatedBy, resolve);
  const escalation =
    escalatedBy === undefined || escalator === undefined
      ? []
      : [
          typeof escalator === "string"
            ? resolve(msg("Escalated by {name}", { name: escalator }))
            : resolve(msg("Escalated by {name} ({percent}%)", escalator)),
          ...(escalatedBy.reason ? [escalatedBy.reason] : []),
        ];
  const reason = approval.reason ? [approval.reason] : [];
  if (approval.outcome === "asked" || approval.outcome === "cancelled") {
    return {
      title:
        approval.outcome === "asked"
          ? resolve(msg("Sent for approval"))
          : resolve(msg("Approval request cancelled")),
      details: escalation.length > 0 ? escalation : reason,
    };
  }
  const allowed = approval.outcome === "allowed";
  switch (approval.source) {
    case "user":
      return {
        title: allowed ? resolve(msg("Approved by you")) : resolve(msg("Declined by you")),
        details: escalation,
      };
    case "ast":
      return {
        title: resolve(msg("Allowed · Fast path")),
        details: [resolve(msg("Read-only command"))],
      };
    case "session":
      return { title: resolve(msg("Allowed · Session rule")), details: reason };
    case "workspace":
      return { title: resolve(msg("Allowed · Workspace edit")), details: reason };
    case "auto_accept_edits":
      return { title: resolve(msg("Allowed · Auto-accept edits")), details: reason };
    case "read_only":
      return { title: resolve(msg("Allowed · Read-only tool")), details: reason };
    default: {
      const reviewer = reviewerLabel(approval, resolve);
      return {
        title: allowed
          ? resolve(msg("Allowed · {reviewer}", { reviewer }))
          : resolve(msg("Blocked · {reviewer}", { reviewer })),
        details: reason,
      };
    }
  }
}

/** When the entry's work started, and how long it took once done (null while running), rounded to whole seconds. */
export function workEntryTiming(
  entry: TimelineWorkEntry,
): { readonly startedAt: string; readonly durationMs: number | null } | null {
  const item = entry.projectedItem?.item;
  if (!item?.startedAt) return null;
  const startedAt = DateTime.formatIso(item.startedAt);
  if (!item.completedAt) return { startedAt, durationMs: null };
  const durationMs =
    DateTime.toEpochMillis(item.completedAt) - DateTime.toEpochMillis(item.startedAt);
  // Instant items (notices, checkpoints) have nothing worth timing.
  if (durationMs <= 0) return null;
  // Whole seconds only: "2s", never "2.4s". Sub-second work keeps its milliseconds.
  return {
    startedAt,
    durationMs: durationMs < 1_000 ? durationMs : Math.round(durationMs / 1_000) * 1_000,
  };
}
