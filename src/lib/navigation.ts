import type { LocatorLocations } from "@readium/shared";
import type { BookRecord } from "./types";

export type PageTurn = "forward" | "backward";

export function readingStatus({ progress, manuallyFinished }: Pick<BookRecord, "progress" | "manuallyFinished">) {
  if (manuallyFinished || progress >= 0.98) return "finished";
  return progress > 0 ? "reading" : "unread";
}

export function pageTurnForKey(key: string, rightToLeft: boolean): PageTurn | undefined {
  if (key === "PageDown" || key === " ") return "forward";
  if (key === "PageUp") return "backward";
  if (key === "ArrowRight") return rightToLeft ? "backward" : "forward";
  if (key === "ArrowLeft") return rightToLeft ? "forward" : "backward";
  return undefined;
}

export function pageTurnForSwipe(dx: number, dy: number, rightToLeft: boolean): PageTurn | undefined {
  if (Math.abs(dx) <= 60 || Math.abs(dx) <= Math.abs(dy) * 1.4) return undefined;
  const swipedTowardNextPage = rightToLeft ? dx > 0 : dx < 0;
  return swipedTowardNextPage ? "forward" : "backward";
}

// createPositions supplies one locator per chapter. Readium updates progression
// on a page turn but can leave totalProgression at that chapter's start.
export function readingProgress(
  locations: Pick<LocatorLocations, "position" | "progression" | "totalProgression"> | undefined,
  chapterCount: number,
): number {
  if (!locations) return 0;
  const { position = 1, progression, totalProgression } = locations;
  const knownChapter = (locations.position !== undefined || chapterCount === 1)
    && Number.isInteger(position) && position >= 1 && position <= chapterCount;
  if (knownChapter && progression !== undefined && progression >= 0 && progression <= 1) {
    // Invert seekToProgress without rewriting the locator used for reopening.
    return (position - 1 + progression) / chapterCount;
  }
  if (totalProgression !== undefined && Number.isFinite(totalProgression)) {
    return Math.min(1, Math.max(0, totalProgression));
  }
  return knownChapter ? (position - 1) / chapterCount : 0;
}

export function legacyPageProgress(book: BookRecord): number | undefined {
  // A restore already reviewed the percentage. Its rebuilt manifest may
  // contain information that was missing from the original backup.
  if (book.restoreRevision) return undefined;
  const order = book.manifest?.readingOrder;
  const locator = book.lastLocator;
  const { position, progression, totalProgression } = locator?.locations ?? {};

  // Older versions used the start of the chapter for both totals. Only
  // reconstruct a percentage when the locator matches that exact pattern.
  if (!Array.isArray(order) || !Number.isInteger(position) || position < 1 || position > order.length
    || !Number.isFinite(progression) || progression <= 0 || progression > 1
    || totalProgression !== (position - 1) / order.length || book.progress !== totalProgression) return undefined;
  const chapter = order[position - 1];
  if (order.some(link => typeof link?.href !== "string" || !link.href.trim()
    || typeof link.type !== "string" || !link.type.trim())) return undefined;
  if (chapter.href !== locator.href || chapter.type !== locator.type
    || (chapter.type !== "application/xhtml+xml" && chapter.type !== "text/html")) return undefined;

  return readingProgress({ position, progression }, order.length);
}
