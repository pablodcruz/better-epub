import { Locator } from "@readium/shared";
import type { AnnotationRecord } from "./types";

// A native notebook entry must still be readable when its library backup is restored.
export function readAnnotationLocator(locator: AnnotationRecord["locator"]) {
  if (typeof locator?.href !== "string" || !locator.href.trim()) return;
  if (typeof locator.type !== "string" || !locator.type.trim()) return;
  try {
    return Locator.deserialize(locator);
  } catch {
    return;
  }
}

export function isReadableLocator(locator: AnnotationRecord["locator"]) {
  return Boolean(readAnnotationLocator(locator));
}

export function isAnnotationType(value: unknown): value is AnnotationRecord["type"] {
  return value === "highlight" || value === "note" || value === "bookmark";
}
