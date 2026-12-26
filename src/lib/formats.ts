import { BINARY_EXTENSIONS, COMPOUND_EXTENSIONS, FORMAT_CONTENT_TYPES, HAZARD_EXTENSIONS } from "./formats.generated.js";

export const FORMAT_COUNT = Object.keys(FORMAT_CONTENT_TYPES).length;

function baseName(fileName: string): string {
  const trimmed = fileName.trim();
  return trimmed.slice(Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\")) + 1);
}

/** The lowercase extension with its dot, compound ones (.ome.tif) first; empty when there is none. */
export function extractExtension(fileName: string): string {
  const name = baseName(fileName).toLowerCase();
  if (name === "..") return "";
  const compound = COMPOUND_EXTENSIONS.find((ext) => name.endsWith(ext));
  if (compound) return compound;
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot) : "";
}

/** True when the platform refuses this file name. Like the platform, it ignores dots and spaces at the end. */
export function isHazardFilename(fileName: string): boolean {
  const name = baseName(fileName);
  if (!name || name === "." || name === "..") return true;
  return HAZARD_EXTENSIONS.has(extractExtension(name.replace(/[. \t]+$/g, "") || name));
}

/** The catalogued MIME type of a file name, or application/octet-stream. */
export function guessMimeType(fileName: string): string {
  return FORMAT_CONTENT_TYPES[extractExtension(fileName)] ?? "application/octet-stream";
}

export function isBinaryFilename(fileName: string): boolean {
  return BINARY_EXTENSIONS.has(extractExtension(fileName));
}
