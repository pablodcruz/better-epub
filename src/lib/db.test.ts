import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Locator } from "@readium/shared";
import { Blob as NodeBlob } from "node:buffer";
import { strFromU8, unzipSync } from "fflate";
import { createLibraryBackup } from "./backup";
import { getWeeklyReadingMinutes, startReadingSession } from "./reading-session";
import { changeAnnotation, db, getAnnotationExportSnapshot, removeBook } from "./db";
import * as storage from "./db";
import type { AnnotationRecord, BookRecord } from "./types";

const book: BookRecord = {
  id: "continuity-book",
  title: "Continuity Book",
  author: "Reader",
  importedAt: 1,
  lastOpenedAt: 1,
  progress: 0.25,
  size: 100,
  manifest: {
    metadata: { title: "Continuity Book", conformsTo: [], layout: "reflowable", readingProgression: "ltr" },
    readingOrder: [],
    resources: [],
    toc: [],
  },
};

describe("confirmed book removal", () => {
  beforeEach(async () => {
    await db.delete();
    await db.open();
  });

  const snapshot = () => Promise.all(db.tables.map(table => table.toArray()));

  async function storeCopy(copy: BookRecord) {
    const bookId = copy.id;
    await storage.saveImportedBook(copy, [{
      bookId, path: "__source__.epub", mediaType: "application/epub+zip",
      blob: new NodeBlob([copy.title]) as unknown as Blob,
    }]);
    await db.annotations.put({
      id: `note-${bookId}`, bookId, type: "note", note: "Saved", createdAt: 1, updatedAt: 2,
      locator: { href: "one.xhtml", type: "application/xhtml+xml" },
    });
    await db.sessions.put({
      id: `session-${bookId}`, bookId, startedAt: 100, endedAt: 1_000, startProgress: 0.2, endProgress: 0.25,
    });
  }

  it("removes only the confirmed book and its data even after a reading update", async () => {
    await storeCopy({ ...book, id: "other" });
    const other = await snapshot();
    await storeCopy({ ...book, progress: 0.5, lastOpenedAt: 42 });
    expect(await removeBook(book)).toBe("removed");
    expect(await snapshot()).toEqual(other);
  });

  it.each([
    { restoreRevision: "new" },
    { importedAt: 2 },
    { title: "Another title" },
    { author: "Another author" },
  ])("preserves all stores after a same-ID replacement with %o", async (changes) => {
    await storeCopy({ ...book, ...changes });
    const before = await snapshot();
    expect(await removeBook(book)).toBe("replaced");
    expect(await snapshot()).toEqual(before);
  });

  it("leaves any remaining data alone if the book is already gone", async () => {
    await storeCopy(book);
    await db.books.delete(book.id);
    const before = await snapshot();
    expect(await removeBook(book)).toBe("missing");
    expect(await snapshot()).toEqual(before);
  });

  it("keeps a replacement queued during the identity check out of the deletion", async () => {
    await storeCopy(book);
    const restored = { ...book, restoreRevision: "new" };
    let writer: Promise<void> | undefined;
    const queueRestore = (current: BookRecord) => {
      writer = db.transaction("rw!", db.books, async () => {
        await db.books.put(restored);
      });
      return current;
    };
    db.books.hook("reading", queueRestore);
    try {
      expect(await removeBook(book)).toBe("removed");
    } finally {
      db.books.hook("reading").unsubscribe(queueRestore);
      await writer;
    }
    expect(await db.books.get(book.id)).toEqual(restored);
  });
});

describe("manual finish", () => {
  beforeEach(async () => {
    await db.delete();
    await db.open();
    await db.books.add(book);
  });

  it("changes only the mark on the latest copy, including when a reader keeps turning pages", async () => {
    const locator = Locator.deserialize({ href: "two.xhtml", type: "application/xhtml+xml" })!;
    await storage.saveReadingPosition(book, locator, 0.5);
    const before = (await db.books.get(book.id))!;
    expect(await storage.toggleManualFinish(book)).toBe(true);
    const marked = (await db.books.get(book.id))!;
    expect(marked).toEqual({ ...before, manuallyFinished: true });

    const page = Locator.deserialize({ href: "three.xhtml", type: "application/xhtml+xml" })!;
    await storage.saveReadingPosition(book, page, 0.75);
    const latest = (await db.books.get(book.id))!;
    expect(latest).toMatchObject({ manuallyFinished: true, lastLocator: page.serialize(), progress: 0.75 });
    expect(await storage.toggleManualFinish(marked)).toBe(true);
    expect(await db.books.get(book.id)).toEqual({ ...before, lastLocator: page.serialize(), progress: 0.75, lastOpenedAt: latest.lastOpenedAt });
  });

  it("accepts only one simultaneous mark or undo from the same snapshot", async () => {
    for (const snapshot of [book, { ...book, manuallyFinished: true }]) {
      const results = await Promise.all([storage.toggleManualFinish(snapshot), storage.toggleManualFinish(snapshot)]);
      expect(results.sort()).toEqual([false, true]);
      expect((await db.books.get(book.id))?.manuallyFinished).toBe(snapshot.manuallyFinished ? undefined : true);
    }
  });

  it("rejects missing, restored, reimported and newly automatic copies", async () => {
    await db.books.delete(book.id);
    expect(await storage.toggleManualFinish(book)).toBe(false);
    expect(await db.books.count()).toBe(0);
    const chapter = { href: "one.xhtml", type: "application/xhtml+xml" };
    const legacy = {
      ...book, progress: 0, manifest: { ...book.manifest, readingOrder: [chapter] },
      lastLocator: { ...chapter, locations: { progression: 0.99, position: 1, totalProgression: 0 } },
    };
    for (const current of [
      { ...book, restoreRevision: "restore" }, { ...book, importRevision: "fresh" }, { ...book, progress: 0.98 }, legacy,
    ]) {
      await db.books.put(current);
      expect(await storage.toggleManualFinish(book)).toBe(false);
      expect(await db.books.get(book.id)).toEqual(current);
    }
  });
});

describe("annotation changes from open readers", () => {
  const original: AnnotationRecord = {
    id: "a", bookId: book.id, type: "note", note: "Original", tags: ["first"], color: "blue",
    locator: { href: "one.xhtml", type: "application/xhtml+xml" }, createdAt: 1, updatedAt: 2,
  };

  beforeEach(async () => {
    await db.delete();
    await db.open();
    await db.books.add(book);
    await db.annotations.add(original);
  });

  it("adds each new ID once across simultaneous imports and retains local edits", async () => {
    const incoming = () => ["a", "b", "b", "c"].map(sourceId => ({
      ...original, sourceId, id: crypto.randomUUID(), note: "Same text",
    }));
    const unrelated = { ...original, id: "other", bookId: "another-book", sourceId: "b" };
    await db.annotations.add(unrelated);
    const results = await Promise.all([1, 2].map(() => storage.saveImportedAnnotations(book, incoming())));
    expect(results).toEqual(expect.arrayContaining([
      expect.objectContaining({ added: 2, skipped: 2 }),
      expect.objectContaining({ added: 0, skipped: 4 }),
    ]));
    expect(await db.annotations.get("a")).toEqual(original);
    expect(await db.annotations.get(unrelated.id)).toEqual(unrelated);
    const added = await db.annotations.where("bookId").equals(book.id).toArray();
    expect(added).toHaveLength(3);
    const saved = added.find(row => row.sourceId === "b")!;
    await changeAnnotation(book, saved, { note: "Edited here", color: "green" });
    const revised = incoming().map(row => ({ ...row, note: "Edited elsewhere" }));
    await expect(storage.saveImportedAnnotations(book, [...revised, {
      ...original, id: "new", sourceId: "d",
    }])).resolves.toMatchObject({ added: 1, skipped: 4 });
    expect((await db.annotations.get(saved.id))?.note).toBe("Edited here");
    expect(await db.annotations.count()).toBe(5);
  });

  it("compares saved and just-added versions under the import lock, independent of local keys", async () => {
    const saved = { ...original, sourceId: "from-file", note: "Saved here" };
    await db.annotations.put(saved);
    const first = { ...original, sourceId: "new", id: "first" };
    const incoming = [
      { ...saved, id: "replay", updatedAt: 500 },
      { ...saved, id: "changed", note: "  Saved here" },
      first,
      { ...first, id: "second", tags: ["other"] },
      { ...first, id: "third", type: "bookmark" as const },
      { ...first, id: "fourth", color: "pink" as const },
      { ...first, id: "fifth", quote: "Incoming passage" },
    ];
    await expect(storage.saveImportedAnnotations(book, incoming)).resolves.toMatchObject({
      added: 1, skipped: 6, differences: [
        { saved: { note: "Saved here" }, incoming: { note: "  Saved here" } },
        { saved: { tags: ["first"] }, incoming: { tags: ["other"] } },
        { incoming: { type: "bookmark" } },
        { incoming: { color: "pink" } },
        { incoming: { quote: "Incoming passage" } },
      ],
    });
    expect(await db.annotations.toArray()).toEqual([saved, first]);
  });

  it("compares edited display quotes even when the locator still highlights the original text", async () => {
    const saved = { ...original, locator: { ...original.locator, text: { highlight: "Old quote" } }, quote: "Old quote" };
    await db.annotations.put(saved);
    const incoming = { ...saved, sourceId: saved.id, id: "incoming" };
    await expect(storage.saveImportedAnnotations(book, [
      { ...incoming, quote: undefined }, { ...incoming, quote: "  New quote  " },
    ])).resolves.toMatchObject({
      added: 0, skipped: 2, differences: [{ saved: { quote: "Old quote" }, incoming: { quote: "  New quote  " } }],
    });
    expect(await db.annotations.toArray()).toEqual([saved]);
  });

  it("rejects a stale notebook and rolls back all inserts on a local key collision", async () => {
    const rows = [{ ...original, id: "new" }, { ...original, sourceId: "external" }];
    await expect(storage.saveImportedAnnotations(book, rows)).rejects.toThrow();
    await db.books.put({ ...book, importRevision: "replacement" });
    expect(await storage.saveImportedAnnotations(book, rows)).toBe(false);
    expect(await db.annotations.toArray()).toEqual([original]);
  });

  it("accepts only one competing edit and protects it from a stale delete in the same millisecond", async () => {
    using clock = vi.spyOn(Date, "now").mockReturnValue(original.updatedAt);
    const [first, second] = await Promise.all(["First", "Second"].map(note =>
      changeAnnotation(book, original, { ...original, note })));
    const winner = { ...original, note: "First" };
    expect(first).toEqual({ saved: true, annotation: winner });
    expect(second).toEqual({ saved: false, annotation: winner });
    expect(await changeAnnotation(book, original, null)).toEqual({ saved: false, annotation: winner });
    expect(await db.annotations.toArray()).toEqual([winner]);
  });

  it.each([{ tags: ["new"] }, { color: "green" as const }, { locator: { ...original.locator, href: "two.xhtml" } }])(
    "detects a change outside the note body: %o", async (change) => {
      const current = { ...original, ...change };
      await db.annotations.put(current);
      expect(await changeAnnotation(book, original, { note: "Lost" })).toEqual({ saved: false, annotation: current });
      expect(await db.annotations.get(original.id)).toEqual(current);
    },
  );

  it("keeps a deletion through a stale save and backup, and accepts edits to a different annotation", async () => {
    const other = { ...original, id: "b" };
    await db.annotations.add(other);
    expect(await changeAnnotation(book, original, null)).toMatchObject({ saved: true });
    expect(await changeAnnotation(book, original, { note: "Lost" })).toEqual({ saved: false, annotation: undefined });
    expect(await changeAnnotation(book, other, { note: "Kept" })).toMatchObject({ saved: true });
    await db.resources.add({
      bookId: book.id, path: "__source__.epub", mediaType: "application/epub+zip",
      blob: new NodeBlob(["generated fixture"]) as unknown as Blob,
    });
    const backup = await createLibraryBackup();
    const [entry] = JSON.parse(strFromU8(unzipSync(new Uint8Array(backup.bytes))["backup.json"])).books;
    expect(entry.annotations).toMatchObject([{ id: other.id, note: "Kept" }]);
  });

  it("never changes or returns an annotation owned by a different book", async () => {
    const other = { ...original, bookId: "other" };
    await db.annotations.put(other);
    expect(await changeAnnotation(book, original, { note: "Lost" })).toEqual({ saved: false, annotation: undefined });
    expect(await changeAnnotation(book, other, null)).toEqual({ saved: false, annotation: undefined });
    expect(await db.annotations.get(original.id)).toEqual(other);
  });

  it("keeps a restore queued after the book read out of the export snapshot", async () => {
    const restored = { ...book, restoreRevision: "new" };
    const replacement = { ...original, note: "Restored" };
    let writer: Promise<void> | undefined;
    const queueRestore = (current: BookRecord) => {
      // Start an independent write before the export requests its annotations.
      writer = db.transaction("rw!", db.books, db.annotations, async () => {
        await db.books.put(restored);
        await db.annotations.put(replacement);
      });
      return current;
    };
    db.books.hook("reading", queueRestore);
    try {
      expect(await getAnnotationExportSnapshot(book)).toEqual({ book, annotations: [original] });
    } finally {
      db.books.hook("reading").unsubscribe(queueRestore);
      await writer;
    }
    expect(await getAnnotationExportSnapshot(book)).toBeUndefined();
    expect(await getAnnotationExportSnapshot(restored)).toEqual({ book: restored, annotations: [replacement] });
  });

  it.each([
    { restoreRevision: "new" }, { importRevision: "new" }, { importedAt: 2 }, { title: "New legacy copy" },
  ])("rejects an old reader even when a replacement kept the exact annotation %o", async changes => {
    await db.books.put({ ...book, ...changes });
    expect(await changeAnnotation(book, original, { note: "Lost" })).toBe(false);
    expect(await changeAnnotation(book, original, null)).toBe(false);
    expect(await getAnnotationExportSnapshot(book)).toBeUndefined();
    expect(await db.annotations.get(original.id)).toEqual(original);
  });
});

describe("weekly reading time", () => {
  const week = 7 * 24 * 60;
  const at = (minute: number) => Date.UTC(2026, 0, 1) + minute * 60_000;
  const now = at(week);
  function session(id: string, ...spans: [number, number][]) {
    return {
      id, bookId: book.id, startProgress: 0, endProgress: 0.5,
      startedAt: at(spans[0][0]), endedAt: at(spans.at(-1)![1]),
      activeMs: spans.reduce((ms, [start, end]) => ms + (at(end) - at(start)), 0),
      activeSpans: spans.map(([start, end]): [number, number] => [at(start), at(end)]),
    };
  }

  beforeEach(async () => {
    await db.delete();
    await db.open();
  });

  it("merges nested and bridging spans, leaving gaps and clipping both week boundaries", async () => {
    await db.sessions.bulkPut([
      session("long", [-20, 4], [10, 15], [25, 30], [week - 2, week + 10]),
      session("bridge", [1, 3], [3, 12], [14, 16], [28, 29]),
      session("nested", [1, 3]),
      session("tail", [15, 18]),
    ]);
    // [0, 18), [25, 30), and the last two minutes.
    expect(await getWeeklyReadingMinutes(now)).toBe(25);
  });

  it("caps each session after clipping and before removing overlaps", async () => {
    await db.sessions.bulkPut([
      session("long", [-480, 120], [180, 480]),
      session("other", [60, 90], [370, 460], [480, 600]),
    ]);
    // The first session runs out at minute 420. The second adds 40 + 120.
    expect(await getWeeklyReadingMinutes(now)).toBe(520);
  });

  it("rounds once after combining sub-minute intervals", async () => {
    await db.sessions.bulkPut([session("a", [0, 0.2], [0.8, 0.9]), session("b", [0.1, 0.4])]);
    expect(await getWeeklyReadingMinutes(now)).toBe(1);
  });

  it("keeps the end-date rule for older rows without guessing their overlap", async () => {
    const legacy = { bookId: book.id, startedAt: at(-20), startProgress: 0, endProgress: 0.5 };
    await db.sessions.bulkPut([
      session("visible", [0, 10]),
      { ...legacy, id: "expired", endedAt: at(-1) },
      { ...legacy, id: "boundary", endedAt: at(0), activeMs: 120_000 },
      { ...legacy, id: "elapsed", endedAt: at(10) },
    ]);
    expect(await getWeeklyReadingMinutes(now)).toBe(42);
  });

  it("includes an earlier resumed session beyond 500 recent starts", async () => {
    await db.sessions.bulkPut([
      session("earlier", [-100, -90], [0, 600]),
      ...Array.from({ length: 500 }, (_, i) => session(String(i), [600 + i, 601 + i])),
    ]);
    expect(await getWeeklyReadingMinutes(now)).toBe(860);
  });
});

describe("reader save timing", () => {
  const location = (progression: number) => Locator.deserialize({
    href: "two.xhtml", type: "application/xhtml+xml",
    locations: { position: 2, progression, totalProgression: 0.5 },
  })!;
  const opened = {
    ...book, progress: 0.51, lastLocator: location(0.02).serialize(),
    manifest: { ...book.manifest, readingOrder: [{ href: "one.xhtml" }, { href: "two.xhtml" }] },
  };
  const latest = location(0.06);

  beforeEach(async () => {
    await db.delete();
    await db.open();
    await db.books.put(opened);
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "performance"] });
  });

  afterEach(() => { vi.useRealTimers(); });

  it("starts a session at the saved page of an upgraded book without inventing a page turn", async () => {
    const readingOrder = opened.manifest.readingOrder.map(link => ({ ...link, type: "application/xhtml+xml" }));
    const legacy = { ...opened, progress: 0.5, manifest: { ...opened.manifest, readingOrder } };
    await db.books.put(legacy);
    const session = startReadingSession(legacy);
    vi.advanceTimersByTime(5_000);
    await session.finish();
    expect(await db.sessions.toArray()).toMatchObject([{ startProgress: 0.51, endProgress: 0.51 }]);
    expect(await db.books.get(legacy.id)).toEqual(legacy);
  });

  it("keeps a restored location across passive reflow, then flushes the first real turn on exit", async () => {
    const original = location(3 / 36);
    const restored = { ...opened, restoreRevision: "restored", progress: (1 + 3 / 36) / 2, lastLocator: original.serialize() };
    await db.books.put(restored);
    const session = startReadingSession(restored);
    using writes = vi.spyOn(storage, "saveReadingPosition");
    session.positionChanged(original, "layout");
    session.positionChanged(location(3 / 43), "layout");
    vi.advanceTimersByTime(6_000);
    session.positionChanged(location(3 / 47), "layout");
    await session.persist();
    expect(writes).not.toHaveBeenCalled();
    expect(await db.books.get(restored.id)).toEqual(restored);
    expect(await db.sessions.toArray()).toMatchObject([{ startProgress: restored.progress, endProgress: restored.progress }]);

    const next = location(4 / 47);
    session.positionChanged(next, "navigation");
    await session.finish();
    const progress = (1 + 4 / 47) / 2;
    expect(writes).toHaveBeenCalledOnce();
    expect(await db.books.get(restored.id)).toEqual({
      ...restored, lastLocator: next.serialize(), progress, lastOpenedAt: Date.now(), lastTurnAt: expect.any(Number),
    });
    expect(await db.sessions.toArray()).toMatchObject([{ startProgress: restored.progress, endProgress: progress }]);
  });

  it("ignores passive reports after a turn from a fresh import, then allows going backwards", async () => {
    const fresh = { ...opened, lastLocator: undefined, progress: 0 };
    await db.books.put(fresh);
    const first = startReadingSession(fresh);
    first.positionChanged(location(3 / 36));
    expect(first.positionChanged(location(3 / 43), "layout")).toBe(false);
    await first.persist();
    const saved = (await db.books.get(opened.id))!;
    expect(saved.lastLocator).toEqual(location(3 / 36).serialize());

    const second = startReadingSession(saved);
    second.positionChanged(location(7 / 36));
    await second.finish();
    const newer = await db.books.get(opened.id);
    vi.advanceTimersByTime(6_000);
    expect(first.positionChanged(location(3 / 43), "layout")).toBe(false);
    await first.persist();
    expect(await db.books.get(opened.id)).toEqual(newer);
    expect(await db.sessions.toArray()).toMatchObject([{ endProgress: saved.progress }]);

    first.positionChanged(location(2 / 43));
    await first.finish();
    expect(await db.books.get(opened.id)).toMatchObject({ lastLocator: location(2 / 43).serialize() });
  });

  it("does not let a delayed initial layout repair replace another reader's new position", async () => {
    const legacy = { ...opened, progress: 0.5 };
    await db.books.put(legacy);
    const first = startReadingSession(legacy);
    expect(first.positionChanged(location(0.02), "layout")).toBe(true);
    const second = startReadingSession(legacy);
    second.positionChanged(latest);
    await second.finish();
    const saved = await db.books.get(opened.id);
    vi.advanceTimersByTime(100);
    await first.finish();
    expect(await db.books.get(opened.id)).toEqual(saved);
  });

  it.each([
    { earlier: 0, later: 0.14 },
    { earlier: 0.14, later: 0 },
  ])("keeps the later turn to $later and both histories when the earlier debounce fires last", async ({ earlier, later }) => {
    await db.resources.put({
      bookId: opened.id, path: "__source__.epub", mediaType: "application/epub+zip",
      blob: new NodeBlob(["generated fixture"]) as unknown as Blob,
    });
    const onStale = vi.fn();
    const first = startReadingSession(opened, onStale);
    const second = startReadingSession(opened, onStale);
    vi.advanceTimersByTime(6_000);
    first.positionChanged(location(earlier));
    vi.advanceTimersByTime(50);
    second.positionChanged(location(later));
    expect(await second.finish()).toBe(true);
    const saved = await db.books.get(opened.id);
    expect(saved).toMatchObject({ lastLocator: location(later).serialize(), progress: (1 + later) / 2 });
    vi.advanceTimersByTime(200);
    expect(await first.persist()).toBe(true);
    expect(await db.books.get(opened.id)).toEqual(saved);
    expect(onStale).not.toHaveBeenCalled();

    const backup = await createLibraryBackup();
    const [entry] = JSON.parse(strFromU8(unzipSync(new Uint8Array(backup.bytes))["backup.json"])).books;
    expect(entry.book).toMatchObject({ lastLocator: location(later).serialize(), progress: (1 + later) / 2 });
    expect(entry.book).not.toHaveProperty("lastTurnAt");
    expect(entry.sessions).toHaveLength(2);
    expect(entry.sessions).toEqual(expect.arrayContaining([
      expect.objectContaining({ activeMs: 6_250, endProgress: (1 + earlier) / 2 }),
      expect.objectContaining({ activeMs: 6_050, endProgress: (1 + later) / 2 }),
    ]));

    // The first window is still current and can turn again.
    vi.advanceTimersByTime(50);
    first.positionChanged(latest);
    await first.finish();
    expect(await db.books.get(opened.id)).toMatchObject({ lastLocator: latest.serialize() });
  });

  it("protects a quick turn back to the saved page even when neither reader qualifies for history", async () => {
    const first = startReadingSession(opened);
    const second = startReadingSession(opened);
    second.positionChanged(location(0.1));
    vi.advanceTimersByTime(50);
    first.positionChanged(latest);
    vi.advanceTimersByTime(50);
    expect(second.positionChanged(location(0.02))).toBe(true);
    await second.pause();
    await first.finish();
    expect(await db.books.get(opened.id)).toMatchObject(opened);
    expect(await db.sessions.count()).toBe(0);
  });

  it("accepts a later backward turn when the first debounce commits while it is pending", async () => {
    const first = startReadingSession(opened);
    const second = startReadingSession(opened);
    first.positionChanged(latest);
    vi.advanceTimersByTime(50);
    second.positionChanged(location(0));
    vi.advanceTimersByTime(200);
    await first.finish();
    expect(await db.books.get(opened.id)).toMatchObject({ lastLocator: latest.serialize() });
    await second.finish();
    expect(await db.books.get(opened.id)).toMatchObject({ lastLocator: location(0).serialize() });
  });

  it("accepts a new turn after reopening with a clock earlier than the previous turn", async () => {
    const reopened = { ...opened, lastTurnAt: Number.MAX_SAFE_INTEGER };
    await db.books.put(reopened);
    const session = startReadingSession(reopened);
    session.positionChanged(latest);
    await session.finish();
    expect(await db.books.get(opened.id)).toMatchObject({ lastLocator: latest.serialize() });
  });

  it("keeps the other window's page on a failed turn, then saves a real chapter change on exit", async () => {
    const first = Locator.deserialize({
      href: "one.xhtml", type: "application/xhtml+xml",
      locations: { position: 1, progression: 0, totalProgression: 0 },
    })!;
    const restored = { ...opened, restoreRevision: "restored", lastLocator: undefined, progress: 0 };
    await db.books.put(restored);
    const older = startReadingSession(restored);
    expect(older.positionChanged(first, "layout")).toBe(false);
    const newer = startReadingSession(restored);
    newer.positionChanged(latest);
    await newer.finish();
    const saved = await db.books.get(opened.id);
    vi.advanceTimersByTime(1_000);
    expect(older.positionChanged(Locator.deserialize(first.serialize())!)).toBe(false);
    await older.persist();
    expect(await db.books.get(opened.id)).toEqual(saved);

    // Both chapters start at progression zero.
    expect(older.positionChanged(location(0))).toBe(true);
    await older.finish();
    expect(await db.books.get(opened.id)).toMatchObject({ progress: 0.5, lastLocator: location(0).serialize() });
  });

  it("tracks ignored reflow positions without promoting a pending layout write to navigation", async () => {
    const fresh = { ...opened, lastLocator: undefined, progress: 0 };
    await db.books.put(fresh);
    const first = startReadingSession(fresh);
    first.positionChanged(location(0.02), "layout");
    await storage.saveReadingPosition(fresh, latest, 0.53);
    const saved = await db.books.get(opened.id);
    expect(first.positionChanged(location(0.02))).toBe(false);
    await first.persist();
    expect(await db.books.get(opened.id)).toEqual(saved);
    expect(first.positionChanged(location(0.01))).toBe(true);
    expect(first.positionChanged(location(0.012), "layout")).toBe(false);
    expect(first.positionChanged(location(0.012))).toBe(false);
    await first.finish();
    expect(await db.books.get(opened.id)).toMatchObject({ lastLocator: location(0.01).serialize() });
  });

  it("does not restart the debounce for a repeated page or discard a nearby backward turn", async () => {
    const session = startReadingSession(opened);
    using writes = vi.spyOn(storage, "saveReadingPosition");
    session.positionChanged(latest);
    vi.advanceTimersByTime(200);
    expect(session.positionChanged(location(0.06))).toBe(false);
    vi.advanceTimersByTime(50);
    expect(writes).toHaveBeenCalledOnce();
    expect(session.positionChanged(location(0.059))).toBe(true);
    await session.finish();
    expect(await db.books.get(opened.id)).toMatchObject({ lastLocator: location(0.059).serialize() });
  });

  it.each([
    { href: "two.xhtml#p24", progress: 0.75 },
    { href: "two.xhtml", progress: 0.75 },
    { href: "one.xhtml", progress: 0.5 }, // Position 2 does not identify this chapter.
  ])("keeps the restored total for $href on an exact layout echo until a real turn", async ({ href, progress }) => {
    const lastLocator = {
      href, type: "application/xhtml+xml",
      locations: { position: 2, progression: 0.25, totalProgression: progress },
    };
    const restored = { ...opened, restoreRevision: "restored", progress, lastLocator };
    await db.books.put(restored);
    const session = startReadingSession(restored);
    session.positionChanged(Locator.deserialize(lastLocator)!, "layout");
    await session.persist();
    expect(await db.books.get(restored.id)).toEqual(restored);

    const next = location(0.6);
    session.positionChanged(next, "navigation");
    await session.finish();
    expect(await db.books.get(restored.id)).toMatchObject({ progress: 0.8, lastLocator: next.serialize() });
  });

  it("repairs a legacy chapter-start total on an exact layout echo only", async () => {
    const restored = { ...opened, restoreRevision: "legacy", progress: 0.5 };
    await db.books.put(restored);
    const session = startReadingSession(restored);
    session.positionChanged(location(0.01), "layout");
    await session.persist();
    expect(await db.books.get(restored.id)).toEqual(restored);
    session.positionChanged(location(0.02), "layout");
    await session.finish();
    expect(await db.books.get(restored.id)).toEqual({ ...restored, progress: 0.51 });
  });

  it("backs up a visible reader's history with each saved turn before leaving the book", async () => {
    await db.resources.put({
      bookId: opened.id, path: "__source__.epub", mediaType: "application/epub+zip",
      blob: new NodeBlob(["generated fixture"]) as unknown as Blob,
    });
    const start = Date.now();
    const session = startReadingSession(opened);
    using writes = vi.spyOn(storage, "saveReadingPosition");
    const turn = async (page: Locator, selected?: BookRecord) => {
      vi.advanceTimersByTime(120_000 - 250);
      session.positionChanged(page);
      vi.advanceTimersByTime(250);
      await writes.mock.results.at(-1)!.value;
      const backup = await createLibraryBackup(selected);
      const [entry] = JSON.parse(strFromU8(unzipSync(new Uint8Array(backup.bytes))["backup.json"])).books;
      expect(entry.book.lastLocator).toEqual(page.serialize());
      return entry.sessions;
    };
    const first = await turn(latest);
    expect(first).toMatchObject([{
      activeMs: 120_000, activeSpans: [[start, start + 120_000]], startProgress: 0.51, endProgress: 0.53,
    }]);
    expect(await turn(location(0.1), opened)).toMatchObject([{
      id: first[0].id, activeMs: 240_000, activeSpans: [[start, start + 240_000]], endProgress: 0.55,
    }]);
    vi.advanceTimersByTime(60_000);
    await session.finish();
    expect(await db.sessions.toArray()).toMatchObject([{
      id: first[0].id, activeMs: 300_000, activeSpans: [[start, start + 300_000]], endProgress: 0.55,
    }]);
  });

  it("excludes a hidden gap when a saved turn crosses the five-second minimum", async () => {
    const start = Date.now();
    const session = startReadingSession(opened);
    vi.advanceTimersByTime(2_000);
    await session.pause();
    vi.advanceTimersByTime(60_000);
    session.resume();
    using writes = vi.spyOn(storage, "saveReadingPosition");
    vi.advanceTimersByTime(2_750);
    session.positionChanged(latest);
    vi.advanceTimersByTime(250);
    await writes.mock.results[0].value;
    expect(await db.sessions.toArray()).toMatchObject([{
      activeMs: 5_000, activeSpans: [[start, start + 2_000], [start + 62_000, start + 65_000]],
    }]);
    await session.finish();
  });

  it.each([0, 1_000])("keeps both records unchanged on failure and exit %i ms later", async delay => {
    using write = vi.spyOn(db.sessions, "put").mockRejectedValueOnce(new Error("Storage full"));
    const session = startReadingSession(opened);
    vi.advanceTimersByTime(6_000);
    session.positionChanged(latest);
    vi.advanceTimersByTime(250 + delay);
    expect(await session.finish()).toBe(false);
    expect(write).toHaveBeenCalledOnce();
    expect(await db.books.get(opened.id)).toEqual(opened);
    expect(await db.sessions.count()).toBe(0);
  });

  it("recovers the entire visible interval on a later turn after an aborted checkpoint", async () => {
    using write = vi.spyOn(db.sessions, "put").mockRejectedValueOnce(new Error("Storage full"));
    const session = startReadingSession(opened);
    vi.advanceTimersByTime(6_000);
    session.positionChanged(latest);
    vi.advanceTimersByTime(250);
    expect(await session.persist()).toBe(false);
    vi.advanceTimersByTime(1_000);
    expect(await session.persist()).toBe(false);
    expect(await db.sessions.count()).toBe(0);
    session.positionChanged(location(0.1));
    vi.advanceTimersByTime(250);
    expect(await session.finish()).toBe(true);
    expect(write).toHaveBeenCalledTimes(2);
    expect(await db.books.get(opened.id)).toMatchObject({ progress: 0.55 });
    expect(await db.sessions.toArray()).toMatchObject([{ activeMs: 7_500, endProgress: 0.55 }]);
  });

  it("includes the last turn and session end in a backup started immediately on return", async () => {
    await db.resources.put({
      bookId: opened.id, path: "__source__.epub", mediaType: "application/epub+zip",
      blob: new NodeBlob(["generated fixture"]) as unknown as Blob,
    });
    const session = startReadingSession(opened);
    vi.advanceTimersByTime(5_000);
    session.positionChanged(latest);
    vi.advanceTimersByTime(42);
    await session.finish();
    const backup = await createLibraryBackup();
    const [entry] = JSON.parse(strFromU8(unzipSync(new Uint8Array(backup.bytes))["backup.json"])).books;
    expect(entry.book).toMatchObject({ progress: 0.53, lastLocator: latest.serialize() });
    expect(entry.sessions).toMatchObject([{ startProgress: 0.51, endProgress: 0.53 }]);
    session.positionChanged(location(0.1));
    await session.finish();
    vi.advanceTimersByTime(500);
    expect(await db.books.get(opened.id)).toMatchObject({ progress: 0.53, lastLocator: latest.serialize() });
    expect(await db.sessions.count()).toBe(1);
  });

  it("keeps the debounce and records only the newest locator", async () => {
    const session = startReadingSession(opened);
    using writes = vi.spyOn(storage, "saveReadingPosition");
    session.positionChanged(location(0.04));
    vi.advanceTimersByTime(200);
    session.positionChanged(latest);
    vi.advanceTimersByTime(249);
    expect(await db.books.get(opened.id)).toEqual(opened);
    expect(writes).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(writes).toHaveBeenCalledOnce();
    await session.finish();
    expect(writes).toHaveBeenCalledOnce();
    expect(await db.books.get(opened.id)).toMatchObject({ progress: 0.53, lastLocator: latest.serialize() });
    expect(await db.sessions.count()).toBe(0);
  });

  it("flushes short sessions on hide, keeps passive timestamps and allows later turns", async () => {
    const onStale = vi.fn();
    const session = startReadingSession(opened, onStale);
    session.positionChanged(location(0.02));
    await session.persist();
    expect(await db.books.get(opened.id)).toEqual(opened);
    session.positionChanged(latest);
    await session.persist();
    expect(await db.books.get(opened.id)).toMatchObject({ progress: 0.53 });
    session.positionChanged(location(0.04));
    await session.finish();
    expect(await db.books.get(opened.id)).toMatchObject({ progress: 0.52 });
    expect(await db.sessions.count()).toBe(0);
    expect(onStale).not.toHaveBeenCalled();
  });

  it.each([2_999, 3_000])("applies the five-second minimum to 2s plus %i ms of visible reading", async tail => {
    using visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    const session = startReadingSession(opened);
    vi.advanceTimersByTime(60_000);
    await session.pause();
    visibility.mockReturnValue("visible");
    session.resume();
    vi.advanceTimersByTime(2_000);
    session.positionChanged(latest);
    await session.pause();
    expect(await db.books.get(opened.id)).toMatchObject({ progress: 0.53 });
    expect(await db.sessions.count()).toBe(0);
    vi.advanceTimersByTime(30 * 60_000);
    session.resume();
    vi.advanceTimersByTime(tail);
    session.positionChanged(location(0.04));
    await session.finish();
    expect(await db.books.get(opened.id)).toMatchObject({ progress: 0.52 });
    expect(await db.sessions.toArray()).toMatchObject(tail === 3_000
      ? [{ activeMs: 5_000, startProgress: 0.51, endProgress: 0.52 }]
      : []);
  });

  it("reuses a hide write on a quick return and keeps the last visible end time", async () => {
    using writes = vi.spyOn(db.sessions, "put");
    const session = startReadingSession(opened);
    vi.advanceTimersByTime(60_000);
    session.positionChanged(latest);
    const endedAt = Date.now();
    const hide = session.pause();
    const pagehide = session.pause();
    vi.advanceTimersByTime(30 * 60_000);
    session.resume();
    const finish = session.finish();
    expect(await Promise.all([hide, pagehide, finish])).toEqual([true, true, true]);
    expect(writes).toHaveBeenCalledOnce();
    expect(await db.sessions.toArray()).toMatchObject([{ activeMs: 60_000, endedAt, endProgress: 0.53 }]);
    expect(await db.books.get(opened.id)).toMatchObject({ progress: 0.53 });
  });

  it("reports a failed hide write on exit while hidden without writing a second time", async () => {
    using writes = vi.spyOn(storage, "saveReaderChange").mockRejectedValueOnce(new Error("Storage full"));
    const session = startReadingSession(opened);
    vi.advanceTimersByTime(6_000);
    void session.pause();
    vi.advanceTimersByTime(60_000);
    expect(await session.finish()).toBe(false);
    expect(writes).toHaveBeenCalledOnce();
  });

  it("reports a failed write and leaves the previous position intact", async () => {
    using write = vi.spyOn(storage, "saveReadingPosition").mockRejectedValueOnce(new Error("Storage full"));
    const session = startReadingSession(opened);
    session.positionChanged(latest);
    expect(await session.finish()).toBe(false);
    expect(write).toHaveBeenCalledOnce();
    expect(await db.books.get(opened.id)).toEqual(opened);
  });

  it.each(["restore", "removal"])("rejects pending changes and session history after %s", async (change) => {
    const session = startReadingSession(opened);
    vi.advanceTimersByTime(6_000);
    session.positionChanged(latest);
    const replacement = { ...opened, restoreRevision: "newer" };
    if (change === "restore") await db.books.put(replacement);
    else await removeBook(opened);
    await session.finish();
    vi.advanceTimersByTime(500);
    expect(await db.books.get(opened.id)).toEqual(change === "restore" ? replacement : undefined);
    expect(await db.sessions.count()).toBe(0);
  });
});
