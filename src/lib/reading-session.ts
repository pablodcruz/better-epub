import { Locator } from "@readium/shared";
import { db, saveReaderChange, saveReadingPosition } from "./db";
import { legacyPageProgress, readingProgress } from "./navigation";
import type { BookRecord } from "./types";

// A guarded no-op (unchanged, restored or removed) is safe. Only a rejected
// transaction should show a storage warning when returning to the library.
function completed(write: Promise<boolean>) {
  return write.then(() => true, () => false);
}

export function startReadingSession(book: BookRecord, onStale?: () => void) {
  const id = crypto.randomUUID();
  const startedAt = Date.now();
  let visibleSince = document.visibilityState === "hidden" ? undefined : startedAt;
  let activeMs = 0;
  const activeSpans: [number, number][] = [];
  const startProgress = legacyPageProgress(book) ?? book.progress;
  let progress = startProgress;
  let savedProgress = startProgress;
  let history: Promise<boolean> | undefined;
  let navigated = false;
  const saved = book.lastLocator && Locator.deserialize(book.lastLocator);
  let observed = saved;
  let pending: Locator | undefined;
  let timer: number | undefined;
  let saving: Promise<boolean> | undefined;
  let closing: Promise<boolean> | undefined;

  function flushPosition() {
    if (!pending) return;
    window.clearTimeout(timer);
    saving = completed(saveReadingPosition(book, pending, progress, onStale, navigated ? "navigation" : "layout"));
    pending = undefined;
  }

  function positionChanged(locator: Locator, source: "navigation" | "layout" = "navigation") {
    if (closing) return false;
    // Readium can report the same page when a turn hits the end of the book.
    // Compare against this window's last frame, even after a passive reflow.
    // A repeated report must not replace another window's page or delay a save.
    const previous = observed;
    observed = locator;
    if (source === "navigation" && previous?.href === locator.href
      && previous.locations.position === locator.locations.position
      && previous.locations.progression !== undefined
      && previous.locations.progression === locator.locations.progression) return false;
    // A layout report must never displace a deliberate turn, even one still
    // waiting for the debounce on a new book with no initial locator.
    if (source === "navigation") navigated = true;
    else if (navigated) return false;
    // A remount can report several new page boundaries before any input.
    // Only an exact echo can repair an older chapter-start percentage.
    if (source === "layout" && (book.lastLocator || book.restoreRevision)) {
      if (!saved || book.progress !== saved.locations.totalProgression || !saved.locations.progression
        || JSON.stringify(saved.serialize()) !== JSON.stringify(locator.serialize())) return false;
    }
    // Debounce storage only. The session must already know the displayed page.
    pending = locator;
    progress = readingProgress(locator.locations, book.manifest.readingOrder.length);
    window.clearTimeout(timer);
    timer = window.setTimeout(flushPosition, 250);
    return true;
  }

  async function persist(pausing = false): Promise<boolean> {
    if (closing) return closing;
    flushPosition();
    // A visibilitychange and pagehide can describe the same transition.
    // Close each span synchronously, even if its save is still in flight.
    if (visibleSince !== undefined) {
      const endedAt = Math.max(visibleSince, Date.now());
      const elapsed = endedAt - visibleSince;
      if (elapsed > 0) activeSpans.push([visibleSince, endedAt]);
      activeMs += elapsed;
      visibleSince = pausing ? undefined : endedAt;
      if (activeMs >= 5_000 && (elapsed > 0 || progress !== savedProgress)) {
        const snapshot = {
          id, bookId: book.id, startedAt, endedAt, activeMs, activeSpans: activeSpans.slice(),
          startProgress, endProgress: progress,
        };
        history = completed(saveReaderChange(book, "sessions", () => db.sessions.put(snapshot), onStale));
        savedProgress = progress;
      }
    }
    // Include writes started by the debounce timer or an earlier hide.
    const results = await Promise.all([saving, history]);
    return !results.includes(false);
  }

  function pause() {
    return persist(true);
  }

  function resume() {
    // A clock correction must not make a new span overlap a saved one.
    if (!closing) visibleSince ??= Math.max(Date.now(), activeSpans.at(-1)?.[1] ?? startedAt);
  }

  function finish() {
    return closing ??= pause();
  }

  return { positionChanged, persist, pause, resume, finish };
}
