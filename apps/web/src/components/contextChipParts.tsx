import type { EnvironmentId } from "@ankielcode/contracts";
import { useGT } from "gt-react";
import { CircleDashedIcon, FilmIcon, ImageIcon } from "lucide-react";
import {
  useEffect,
  useState,
  type ComponentProps,
  type CSSProperties,
  type ReactNode,
} from "react";
import { useAssetUrlState } from "~/assets/assetUrls";
import { documentChipKindForFileName } from "~/pierre-icons";

import { PixelStatus } from "./PixelStatus";
import { PierreEntryIcon } from "./chat/PierreEntryIcon";
import { middleTruncateAttachmentName } from "./composerInlineChip";
import { ContextChip, ContextChipLabel, type ContextChipKind } from "./ContextChip";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "./ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";

export function ContextChipShell({
  icon,
  label,
  tooltip,
  ...props
}: Omit<ComponentProps<typeof ContextChip>, "className" | "render"> & {
  icon: ReactNode;
  label: string;
  tooltip?: ReactNode;
}) {
  const chip = (
    <ContextChip
      data-context-unresolved={props.state === "unresolved" ? "true" : undefined}
      tabIndex={tooltip ? 0 : undefined}
      {...props}
    >
      {icon}
      <ContextChipLabel>{label}</ContextChipLabel>
    </ContextChip>
  );
  if (!tooltip) return chip;
  return (
    <Tooltip>
      <TooltipTrigger render={chip} />
      <TooltipPopup side="top" className="whitespace-pre-wrap">
        {tooltip}
      </TooltipPopup>
    </Tooltip>
  );
}

export function ContextChipPopover(props: {
  kind: ContextChipKind;
  icon: ReactNode;
  label: string;
  copyMarkdown?: string | undefined;
  accessibleLabel: string;
  /** Overrides the kind's accent color. */
  accent?: string | undefined;
  children: ReactNode;
}) {
  const gt = useGT();
  return (
    <Popover>
      <PopoverTrigger
        render={
          <ContextChip
            kind={props.kind}
            style={
              props.accent
                ? ({ "--context-chip-accent": props.accent } as CSSProperties)
                : undefined
            }
            render={<button type="button" />}
            aria-label={gt("{label}. Show details", { label: props.accessibleLabel })}
            data-markdown-copy={props.copyMarkdown}
          />
        }
      >
        {props.icon}
        <ContextChipLabel>{props.label}</ContextChipLabel>
      </PopoverTrigger>
      <PopoverPopup side="top" width="lg" padding="compact">
        <PopoverTitle className="sr-only">{props.accessibleLabel}</PopoverTitle>
        {props.children}
      </PopoverPopup>
    </Popover>
  );
}

export function ImageChipButton({
  name,
  previewUrl,
  size,
  suffix,
  uploadProgress,
  disabled,
  onPreviewError,
  ...props
}: Omit<ComponentProps<typeof ContextChip>, "kind" | "render"> & {
  name: string;
  previewUrl: string | undefined;
  size: string;
  suffix?: string | null | undefined;
  uploadProgress?: number | undefined;
  disabled?: boolean | undefined;
  onPreviewError?: (() => void) | undefined;
}) {
  const gt = useGT();
  return (
    <ContextChip
      kind="image"
      render={<button type="button" disabled={disabled} />}
      aria-label={gt("Image attachment, {name}, {size}", { name, size })}
      {...props}
    >
      {uploadProgress !== undefined ? (
        <PixelStatus kind="uploading" progress={uploadProgress} />
      ) : previewUrl ? (
        <img
          key={previewUrl}
          src={previewUrl}
          alt=""
          className="size-[1em] shrink-0 self-center rounded-sm object-cover"
          onError={onPreviewError}
        />
      ) : (
        <ImageIcon />
      )}
      <ContextChipLabel className="flex items-baseline gap-[0.33em]">
        <span className="min-w-0 max-w-72 overflow-x-clip text-ellipsis whitespace-nowrap">
          {middleTruncateAttachmentName(name)}
        </span>
        <span className="shrink-0 text-3xs text-current">{size}</span>
        {suffix ? <span className="text-3xs text-current">{suffix}</span> : null}
      </ContextChipLabel>
    </ContextChip>
  );
}

export function FileChip(props: {
  name: string;
  size: string;
  isVideo: boolean;
  theme: "light" | "dark";
  accessibleLabel: string;
  tooltip: string;
  suffix?: string | null;
  uploadProgress?: number | undefined;
  copyMarkdown?: string;
  disabled?: boolean;
  error?: boolean;
  unresolved?: boolean;
  onOpen?: (() => void) | undefined;
  svgPreview?:
    | {
        file?: Blob | null | undefined;
        environmentId?: EnvironmentId | undefined;
        attachmentId?: string | undefined;
      }
    | undefined;
}) {
  if (props.svgPreview && !props.unresolved) return <SvgFileChip {...props} />;
  const content = <FileChipContent {...props} />;
  const state = props.unresolved
    ? ("unresolved" as const)
    : props.error
      ? ("invalid" as const)
      : null;
  const attributes = {
    kind: props.isVideo ? "video" : (documentChipKindForFileName(props.name) ?? "file"),
    ...(state ? { state } : {}),
    "aria-label": [props.accessibleLabel, props.suffix].filter(Boolean).join(", "),
    "data-markdown-copy": props.copyMarkdown,
    "data-context-unresolved": props.unresolved ? "true" : undefined,
  } as const;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          props.onOpen ? (
            <ContextChip
              render={<button type="button" disabled={props.disabled} />}
              onClick={props.onOpen}
              {...attributes}
            >
              {content}
            </ContextChip>
          ) : (
            <ContextChip tabIndex={0} {...attributes}>
              {content}
            </ContextChip>
          )
        }
      />
      <TooltipPopup side="top" className="whitespace-pre-wrap">
        {props.tooltip}
      </TooltipPopup>
    </Tooltip>
  );
}

function SvgFileChip(props: ComponentProps<typeof FileChip>) {
  const preview = props.svgPreview;
  const [local, setLocal] = useState<{ file: Blob; url: string }>();
  const [failedPreviewUrl, setFailedPreviewUrl] = useState<string>();
  const asset = useAssetUrlState(
    preview?.file ? null : (preview?.environmentId ?? null),
    preview?.attachmentId
      ? {
          _tag: "attachment",
          attachmentId: preview.attachmentId,
          fileName: props.name,
          mimeType: "image/svg+xml",
          disposition: "inline",
        }
      : null,
  );
  // oxlint-disable-next-line ankielcode/no-unreasoned-state-sync -- creates an object URL for the local SVG file and revokes it on cleanup
  useEffect(() => {
    const file = preview?.file;
    if (!file) return;
    const url = URL.createObjectURL(file);
    // oxlint-disable-next-line react/set-state-in-effect -- Publish a Blob URL with its cleanup registered.
    setLocal({ file, url });
    return () => URL.revokeObjectURL(url);
  }, [preview?.file]);
  const url = preview?.file
    ? local?.file === preview.file
      ? local.url
      : undefined
    : asset._tag === "Success"
      ? asset.url
      : undefined;
  if (url !== undefined && failedPreviewUrl === url) {
    return <FileChip {...props} svgPreview={undefined} />;
  }
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <ImageChipButton
            name={props.name}
            size={props.size}
            previewUrl={url}
            suffix={props.suffix}
            uploadProgress={props.uploadProgress}
            disabled={props.disabled}
            onClick={props.onOpen}
            onPreviewError={() => setFailedPreviewUrl(url)}
            data-markdown-copy={props.copyMarkdown}
            aria-label={props.accessibleLabel}
            {...(props.error ? { state: "invalid" as const } : {})}
          />
        }
      />
      <TooltipPopup side="top" className="whitespace-pre-wrap">
        {props.tooltip}
      </TooltipPopup>
    </Tooltip>
  );
}

function FileChipContent(props: {
  name: string;
  size: string;
  isVideo: boolean;
  theme: "light" | "dark";
  suffix?: string | null;
  uploadProgress?: number | undefined;
  unresolved?: boolean;
}) {
  return (
    <>
      {props.unresolved ? (
        <CircleDashedIcon />
      ) : props.uploadProgress !== undefined ? (
        <PixelStatus kind="uploading" progress={props.uploadProgress} />
      ) : props.isVideo ? (
        <FilmIcon />
      ) : (
        <PierreEntryIcon pathValue={props.name} kind="file" theme={props.theme} />
      )}
      <ContextChipLabel className="flex items-baseline gap-[0.33em]">
        <span className="min-w-0 max-w-72 overflow-x-clip text-ellipsis whitespace-nowrap">
          {middleTruncateAttachmentName(props.name)}
        </span>
        <span className="shrink-0 text-3xs text-current">{props.size}</span>
        {props.suffix ? <span className="text-3xs text-current">{props.suffix}</span> : null}
      </ContextChipLabel>
    </>
  );
}

export function UnresolvedChip(props: { label: string; tooltip: string; copyMarkdown?: string }) {
  const gt = useGT();
  return (
    <ContextChipShell
      icon={<CircleDashedIcon />}
      label={props.label}
      state="unresolved"
      aria-label={gt("Unavailable context, {label}", { label: props.label })}
      data-markdown-copy={props.copyMarkdown}
      tooltip={props.tooltip}
    />
  );
}
