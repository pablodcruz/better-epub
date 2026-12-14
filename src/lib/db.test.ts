import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Locator } from "@readium/shared";
import { Blob as NodeBlob } from "node:buffer";
import { strFromU8, unzipSync } from "fflate";
import { createLibraryBackup } from "./backup";
import { startReadingSession } from "./reading-session";
import { db, removeBook } from "./db";
import * as storage from "./db";
import type { BookRecord } from "./types";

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
