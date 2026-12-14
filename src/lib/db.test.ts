import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Locator } from "@readium/shared";
import { Blob as NodeBlob } from "node:buffer";
import { strFromU8, unzipSync } from "fflate";
import { createLibraryBackup } from "./backup";
import { startReadingSession } from "./reading-session";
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

describe("reading continuity storage", () => {
  beforeEach(async () => {
    await db.delete();
    await db.open();
  });

  it("stores reading sessions and removes them with their book", async () => {
    await db.books.put(book);
    await db.sessions.put({
      id: "session-1",
      bookId: book.id,
      startedAt: 100,
      endedAt: 1_000,
      startProgress: 0.2,
      endProgress: 0.25,
    });

    expect(await db.sessions.where("bookId").equals(book.id).count()).toBe(1);
    await removeBook(book.id);
    expect(await db.sessions.where("bookId").equals(book.id).count()).toBe(0);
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

  it("rejects an old reader even when a restore kept the exact annotation", async () => {
    await db.books.put({ ...book, restoreRevision: "new" });
    expect(await changeAnnotation(book, original, { note: "Lost" })).toBe(false);
    expect(await changeAnnotation(book, original, null)).toBe(false);
    expect(await db.annotations.get(original.id)).toEqual(original);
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
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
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
      ...restored, lastLocator: next.serialize(), progress, lastOpenedAt: Date.now(),
    });
    expect(await db.sessions.toArray()).toMatchObject([{ startProgress: restored.progress, endProgress: progress }]);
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
    const session = startReadingSession(opened);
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
    else await removeBook(opened.id);
    await session.finish();
    vi.advanceTimersByTime(500);
    expect(await db.books.get(opened.id)).toEqual(change === "restore" ? replacement : undefined);
    expect(await db.sessions.count()).toBe(0);
  });
});
