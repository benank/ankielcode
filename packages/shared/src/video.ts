import { GENERIC_MIME_TYPES } from "./image.ts";

const VIDEO_MIME_TYPE_BY_EXTENSION = new Map([
  ["avi", "video/x-msvideo"],
  ["m4v", "video/mp4"],
  ["mkv", "video/x-matroska"],
  ["mov", "video/quicktime"],
  ["mp4", "video/mp4"],
  ["ogv", "video/ogg"],
  ["webm", "video/webm"],
]);

export const VIDEO_FILE_EXTENSIONS = Object.freeze([...VIDEO_MIME_TYPE_BY_EXTENSION.keys()]);

// File pickers can supply misleading MIME types. Block known video extensions even
// when we would not offer inline playback, but preserve mislabelled TypeScript sources.
export function isVideoFile(file: { readonly name: string; readonly mimeType: string }): boolean {
  const type = file.mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  const extension = file.name
    .slice(file.name.lastIndexOf(".") + 1)
    .trim()
    .toLowerCase();
  if (type.startsWith("video/")) {
    return !(extension === "ts" && GENERIC_MIME_TYPES.has(type));
  }
  return (
    file.name.includes(".") &&
    (VIDEO_MIME_TYPE_BY_EXTENSION.has(extension) ||
      /^(?:3g2|3gp|asf|braw|flv|m2ts|m2v|mpeg|mpg|mts|mxf|r3d|vob|wmv)$/.test(extension))
  );
}

export function videoMimeType(attachment: {
  readonly name: string;
  readonly mimeType: string;
}): string | null {
  const mimeType = attachment.mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (mimeType.startsWith("video/") && !GENERIC_MIME_TYPES.has(mimeType)) return mimeType;
  if (mimeType !== "" && !GENERIC_MIME_TYPES.has(mimeType)) return null;
  const dotIndex = attachment.name.lastIndexOf(".");
  return dotIndex < 0
    ? null
    : (VIDEO_MIME_TYPE_BY_EXTENSION.get(attachment.name.slice(dotIndex + 1).toLowerCase()) ?? null);
}
