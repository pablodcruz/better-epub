import { Locator } from "@readium/shared";
import { db, saveReaderChange, saveReadingPosition } from "./db";
import { legacyPageProgress, readingProgress } from "./navigation";
import type { BookRecord, ReadingSessionRecord } from "./types";

export async function getWeeklyReadingMinutes(now = Date.now()) {
  const weekStart = now - 7 * 24 * 60 * 60_000;
  const sessionLimit = 6 * 60 * 60_000;
  let total = 0;
  const pending: [number, number][] = [];

  // No later session can overlap intervals that ended before its start.
  function countThrough(time: number) {
    let count = 0;
    for (const [start, end] of pending) {
      if (end > time) break;
      total += end - start;
      count++;
    }
    if (count) pending.splice(0, count);
  }

  // Even a much older window can resume this week. Walk the start index
  // without loading the entire history or dropping sessions after a row limit.
  await db.sessions.orderBy("startedAt").each(({ startedAt, endedAt, activeMs, activeSpans }) => {
    if (endedAt < weekStart) return;
    if (!activeSpans) {
      // Older rows have no visible intervals. Preserve their end-date rule.
      total += Math.min(sessionLimit, Math.max(0, activeMs ?? (endedAt - startedAt)));
      return;
    }

    countThrough(startedAt);
    let remaining = sessionLimit;
    let index = 0;
    for (const [start, end] of activeSpans) {
      let from = Math.max(start, weekStart);
      let to = Math.min(end, now, from + remaining);
      if (to <= from) continue;
      // Spend this session's allowance before merging with other windows.
      remaining -= to - from;

      // Spans are chronological within a session, but can interleave across books.
      while (index < pending.length && pending[index][1] < from) index++;
      let next = index;
      while (next < pending.length && pending[next][0] <= to) {
        from = Math.min(from, pending[next][0]);
        to = Math.max(to, pending[next][1]);
        next++;
      }
      pending.splice(index, next - index, [from, to]);
      if (!remaining) break;
    }
  });
  countThrough(now);
  return Math.round(total / 60_000);
}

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
  let lastTurnAt: number | undefined;
  const saved = book.lastLocator && Locator.deserialize(book.lastLocator);
  let observed = saved;
  let pending: Locator | undefined;
  let timer: number | undefined;
  let saving: Promise<boolean> | undefined;
  let closing: Promise<boolean> | undefined;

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
    if (source === "navigation") {
      // Capture the displayed turn before the debounce. Adding each window's
      // time origin puts its monotonic clock on the same timeline.
      lastTurnAt = performance.timeOrigin + performance.now();
    } else if (lastTurnAt !== undefined) return false;
    // A remount can report several new page boundaries before any input.
    // Only an exact echo can repair an older chapter-start percentage.
    if (source === "layout" && (book.lastLocator || book.restoreRevision)) {
      if (!saved) return false;
      const order = book.manifest.readingOrder;
      const { position, progression, totalProgression } = saved.locations;
      if (!position || !Number.isInteger(position) || order[position - 1]?.href !== saved.href
        || !progression || progression < 0 || progression > 1
        || totalProgression !== (position - 1) / order.length || book.progress !== totalProgression
        || JSON.stringify(saved.serialize()) !== JSON.stringify(locator.serialize())) return false;
    }
    // Debounce storage only. The session must already know the displayed page.
    pending = locator;
    progress = readingProgress(locator.locations, book.manifest.readingOrder.length);
    window.clearTimeout(timer);
    timer = window.setTimeout(() => flush("debounce"), 250);
    return true;
  }

  function captureHistory(pausing: boolean): ReadingSessionRecord | undefined {
    // A visibilitychange and pagehide can describe the same transition.
    // Close each span synchronously, even if its save is still in flight.
    if (visibleSince !== undefined) {
      const endedAt = Math.max(visibleSince, Date.now());
      const elapsed = endedAt - visibleSince;
      if (elapsed > 0) {
        // A page turn extends the current visible interval. Replace the tuple
        // so an earlier snapshot still waiting for its transaction stays intact.
        const last = activeSpans.at(-1);
        if (last?.[1] === visibleSince) activeSpans[activeSpans.length - 1] = [last[0], endedAt];
        else activeSpans.push([visibleSince, endedAt]);
      }
      activeMs += elapsed;
      visibleSince = pausing ? undefined : endedAt;
      if (activeMs >= 5_000 && (elapsed > 0 || progress !== savedProgress)) {
        savedProgress = progress;
        return {
          id, bookId: book.id, startedAt, endedAt, activeMs, activeSpans: activeSpans.slice(),
          startProgress, endProgress: progress,
        };
      }
    }
  }

  function flush(reason: "debounce" | "pause" | "persist") {
    const navigated = lastTurnAt !== undefined;
    const snapshot = reason === "debounce" && !navigated ? undefined : captureHistory(reason === "pause");
    if (pending) {
      window.clearTimeout(timer);
      const checkpoint = navigated ? snapshot : undefined;
      saving = completed(saveReadingPosition(
        book, pending, progress, onStale, navigated ? "navigation" : "layout", checkpoint, lastTurnAt,
      ));
      pending = undefined;
      if (checkpoint) {
        history = saving;
        return;
      }
    }
    if (snapshot) history = saveHistory(snapshot);
  }

  async function saveHistory(snapshot: ReadingSessionRecord) {
    // Hiding or leaving can add time without a turn. Never save an end
    // position that failed to commit or overwrite a newer checkpoint.
    if (saving && !(await saving)) return false;
    if (snapshot.activeMs !== activeMs || snapshot.endProgress !== savedProgress) return true;
    return completed(saveReaderChange(book, "sessions", () => db.sessions.put(snapshot), onStale));
  }

  async function persist(pausing = false): Promise<boolean> {
    if (closing) return closing;
    flush(pausing ? "pause" : "persist");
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
