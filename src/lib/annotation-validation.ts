import { Locator } from "@readium/shared";
import type { AnnotationRecord } from "./types";

// A native notebook entry must still be readable when its library backup is restored.
export function isReadableLocator(locator: AnnotationRecord["locator"]) {
  if (typeof locator?.href !== "string" || !locator.href.trim()) return false;
  if (typeof locator.type !== "string" || !locator.type.trim()) return false;
  try {
    return Boolean(Locator.deserialize(locator));
  } catch {
    return false;
  }
}

export function isAnnotationType(value: unknown): value is AnnotationRecord["type"] {
  return value === "highlight" || value === "note" || value === "bookmark";
}
