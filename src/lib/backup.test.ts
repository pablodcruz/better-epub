import { beforeEach, describe, expect, it, vi } from "vitest";
import { Blob as NodeBlob } from "node:buffer";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { checkExportSize, createLibraryBackup, restoreLibraryBackup, reviewLibraryBackup } from "./backup";
import Dexie from "dexie";
import { Locator } from "@readium/shared";
import * as storage from "./db";
import { db, saveImportedBook, saveReaderChange, saveReadingPosition, updateBook } from "./db";
import { importEpub } from "./epub";
import { getWeeklyReadingMinutes } from "./reading-session";
import { createAnnotationDownloads, importAnnotations } from "./annotations";
import type { BookRecord } from "./types";

function makeEpub(identifier = "backup-book", title = "Backup Book", preface = false, chapter = "chapter.xhtml") {
  const ByteArray = zipSync({}).constructor as Uint8ArrayConstructor;
  const toBytes = (value: string) => new ByteArray(Buffer.from(value));
  const firstItem = preface ? '<item id="first" href="first.xhtml" media-type="application/xhtml+xml" />' : "";
  const firstRef = preface ? '<itemref idref="first" />' : "";
  const files = {
    mimetype: toBytes("application/epub+zip"),
    "META-INF/container.xml": toBytes(`<?xml version="1.0"?><container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OPS/package.opf" media-type="application/oebps-package+xml" /></rootfiles></container>`),
    "OPS/package.opf": toBytes(`<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier>${identifier}</dc:identifier><dc:title>${title}</dc:title><dc:creator>Reader</dc:creator></metadata><manifest>${firstItem}<item id="chapter" href="${encodeURIComponent(chapter)}" media-type="application/xhtml+xml" /></manifest><spine>${firstRef}<itemref idref="chapter" /></spine></package>`),
    ...(preface && { "OPS/first.xhtml": toBytes('<html xmlns="http://www.w3.org/1999/xhtml"><body>Preface</body></html>') }),
    [`OPS/${chapter}`]: toBytes(`<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><body><p>Keep every word.</p></body></html>`),
  };
  const archive = zipSync(files);
  const bytes = archive.buffer.slice(archive.byteOffset, archive.byteOffset + archive.byteLength) as ArrayBuffer;
  return new File([bytes], "backup-book.epub", { type: "application/epub+zip" });
}

describe("library backup", () => {
  beforeEach(async () => {
    await db.delete();
    await db.open();
  });

  it.each([
    [".epub", "Untitled book"],
    ["   .EPUB", "Untitled book"],
    ["  My book  .epub", "  My book  "],
  ])("uses a readable title for %j without trimming a usable filename", async (name, title) => {
    const { book } = await importEpub(new File([makeEpub("no-title", "   ")], name));
    expect(book.title).toBe(title);
    expect(book.manifest.metadata.title).toBe(title);
  });

  it("exports a legacy untitled book alone or with a healthy book without changing the shelf", async () => {
    const books = [];
    for (const file of [makeEpub(), new File([makeEpub("untitled", "")], ".epub")]) {
      const { book, resources } = await importEpub(file);
      if (file.name === ".epub") {
        book.title = book.manifest.metadata.title = "";
        book.progress = 0.41;
        book.manuallyFinished = true;
      }
      const bytes = await file.arrayBuffer();
      resources.find(row => row.path === "__source__.epub")!.blob = new NodeBlob([bytes]) as unknown as Blob;
      await saveImportedBook(book, resources);
      books.push({ book, bytes });
    }
    const [healthy, untitled] = books;
    const single = await createLibraryBackup(untitled.book);
    const library = await createLibraryBackup();
    expect(await db.books.get(untitled.book.id)).toEqual(untitled.book);
    for (const backup of [single, library]) {
      const files = unzipSync(new Uint8Array(backup.bytes));
      const source = `books/${untitled.book.id}.epub`;
      expect(files[source]).toEqual(new Uint8Array(untitled.bytes));
      const states = JSON.parse(strFromU8(files["backup.json"])).books;
      expect(states).toContainEqual(expect.objectContaining({
        book: expect.objectContaining({ id: untitled.book.id, title: "Untitled book" }),
      }));
      await db.delete();
      await db.open();
      const review = await reviewLibraryBackup(new File([backup.bytes], backup.name));
      expect(await review.confirm()).toBe(backup === single ? 1 : 2);
      expect(await db.books.get(untitled.book.id)).toMatchObject({
        title: "Untitled book", progress: 0.41, manuallyFinished: true,
      });
    }
    expect(await db.books.get(healthy.book.id)).toMatchObject({ title: "Backup Book" });
  });

  it.each(["file", "idref"])("keeps all data when warning about a missing chapter %s in an older import", async missing => {
    const { states, archive, expectLocalIntact, note } = await pair();
    const files = unzipSync(new Uint8Array(await archive().arrayBuffer()));
    const chapters = unzipSync(files[states[0].source]);
    // Legacy readers only recorded the opening chapter in the saved reading order.
    const packagePath = "OPS/package.opf";
    const manifest = missing === "file" ? '<item id="last" href="absent.xhtml"/>' : "";
    const xml = strFromU8(chapters[packagePath])
      .replace("</manifest>", manifest + "</manifest>")
      .replace("</spine>", '<itemref idref="last"/></spine>');
    chapters[packagePath] = new Uint8Array(strToU8(xml));
    const original = zipSync(chapters);
    await db.resources.update(["first", "__source__.epub"], {
      blob: new NodeBlob([original]) as unknown as Blob,
    });
    using changed = vi.spyOn(storage, "notifyLibraryChange");
    const backup = await createLibraryBackup();
    expect(backup.missingChapterTitles).toEqual(["Backup Book"]);
    const exported = unzipSync(new Uint8Array(backup.bytes));
    expect(exported[states[0].source]).toEqual(original);
    expect(JSON.parse(strFromU8(exported["backup.json"])).books).toMatchObject([{
      book: { id: "first", progress: 0.73 }, annotations: [note], preferences: { theme: "night" },
      sessions: [{ id: "local-session", endProgress: 0.73 }],
    }]);
    await expect(restoreLibraryBackup(new File([backup.bytes], backup.name))).rejects.toThrow(/missing required chapter 2/);
    await expectLocalIntact();
    expect(changed).not.toHaveBeenCalled();
  });

  it.each(["META-INF/container.xml", "OPS/package.opf"])("reports an unchecked book when %s exceeds 4 MiB", async path => {
    const { states, archive, expectLocalIntact, note } = await pair();
    const files = unzipSync(new Uint8Array(await archive().arrayBuffer()));
    const chapters = unzipSync(files[states[0].source]);
    const xml = strFromU8(chapters[path]);
    chapters[path] = new Uint8Array(strToU8(xml.padEnd(4 * 1024 * 1024 + 1)));
    const original = zipSync(chapters);
    await db.resources.update(["first", "__source__.epub"], {
      blob: new NodeBlob([original]) as unknown as Blob,
    });
    const backup = await createLibraryBackup();
    expect(backup.uncheckedChapterTitles).toEqual(["Backup Book"]);
    expect(backup.missingChapterTitles).toEqual([]);
    const exported = unzipSync(new Uint8Array(backup.bytes));
    expect(exported[states[0].source]).toEqual(original);
    expect(JSON.parse(strFromU8(exported["backup.json"])).books).toMatchObject([{
      book: { progress: 0.73 }, annotations: [note], preferences: { theme: "night" },
      sessions: [{ id: "local-session" }],
    }]);
    await expectLocalIntact();
  });

  it("round-trips source books, reading state, notes, and preferences", async () => {
    const sourceFile = makeEpub();
    const sourceBytes = await sourceFile.arrayBuffer();
    const imported = await importEpub(sourceFile);
    await saveImportedBook(imported.book, imported.resources);
    await db.resources.put({
      bookId: imported.book.id,
      path: "__source__.epub",
      mediaType: "application/epub+zip",
      blob: new NodeBlob([sourceBytes], { type: "application/epub+zip" }) as unknown as Blob,
    });
    const lastLocator = { href: "OPS/chapter.xhtml", type: "application/xhtml+xml", locations: { progression: 0.42 } };
    await updateBook(imported.book, { progress: 0.42, lastLocator });
    expect(await storage.toggleManualFinish(imported.book)).toBe(true);
    await db.annotations.put({
      id: "note-1", sourceId: "from-notebook",
      bookId: imported.book.id,
      type: "note",
      locator: { href: "OPS/chapter.xhtml", type: "application/xhtml+xml", locations: { progression: 0.5 } },
      quote: "Keep every word.",
      note: "Important",
      createdAt: 10,
      updatedAt: 10,
    });
    await db.preferences.update(imported.book.id, { theme: "night", fontSize: 130 });
    const activeSpans: [number, number][] = [[100, 60_100], [1_860_100, 1_920_100]];
    await db.sessions.put({
      id: "session-1", bookId: imported.book.id, startedAt: 100, endedAt: 1_920_100,
      activeMs: 120_000, activeSpans, startProgress: 0.1, endProgress: 0.42,
    });
    const otherWindow = {
      id: "session-2", bookId: imported.book.id, startedAt: 10_100, endedAt: 50_100,
      activeMs: 40_000, activeSpans: [[10_100, 50_100]] as [number, number][], startProgress: 0, endProgress: 0.1,
    };
    await db.sessions.put(otherWindow);
    expect(await getWeeklyReadingMinutes(1_920_100)).toBe(2);

    const backup = await createLibraryBackup();
    expect(backup.bookCount).toBe(1);
    expect(Object.keys(unzipSync(new Uint8Array(backup.bytes))).slice(0, 5)).toEqual([
      `books/${imported.book.id}.epub`,
      "backup.json",
    ]);
    await db.delete();
    await db.open();

    const restored = await restoreLibraryBackup(new File([backup.bytes], backup.name, { type: backup.blob.type }));
    expect(restored).toBe(1);
    expect(await db.books.get(imported.book.id)).toMatchObject({ title: "Backup Book", progress: 0.42, lastLocator, manuallyFinished: true });
    const note = (await db.annotations.get("note-1"))!;
    expect(note).toMatchObject({ note: "Important", bookId: imported.book.id, sourceId: "from-notebook" });
    const current = (await db.books.get(imported.book.id))!;
    expect(await storage.saveImportedAnnotations(current, [{ ...note, id: "fresh-local-id" }]))
      .toMatchObject({ added: 0, skipped: 1 });
    expect(await db.annotations.count()).toBe(1);
    expect(await db.preferences.get(imported.book.id)).toMatchObject({ theme: "night", fontSize: 130 });
    expect(await db.sessions.get("session-1")).toMatchObject({ bookId: imported.book.id, activeMs: 120_000, activeSpans, endProgress: 0.42 });
    expect(await db.sessions.get("session-2")).toEqual(otherWindow);
    expect(await getWeeklyReadingMinutes(1_920_100)).toBe(2);
    expect(await db.resources.get([imported.book.id, "__source__.epub"])).toBeDefined();
  });

  it("moves either book with its saved state when the combined notes exceed the manifest limit", async () => {
    const copies = [];
    for (const [id, title] of [["a", "海: A/B"], ["b", "Second Book"]]) {
      const file = makeEpub(id, title);
      const { book, resources } = await importEpub(file);
      const bytes = await file.arrayBuffer();
      const card = { ...book, restoreRevision: "local" };
      await saveImportedBook(card, resources);
      await db.resources.update([book.id, "__source__.epub"], { blob: new NodeBlob([bytes]) as unknown as Blob });
      const locator = { href: "OPS/chapter.xhtml", type: "application/xhtml+xml", locations: { progression: 0.4 } };
      const note = id + "书".repeat(1_790_000);
      await db.annotations.add({ id, bookId: book.id, type: "note", note, locator, createdAt: 1, updatedAt: 2 });
      await db.preferences.update(book.id, { theme: "sepia" });
      await db.sessions.add({ id, bookId: book.id, startedAt: 1, endedAt: 10, activeMs: 5, startProgress: 0, endProgress: 0.4 });
      // The shelf can lag behind ordinary updates to the same copy.
      await updateBook(card, { progress: 0.4, lastLocator: locator });
      await storage.toggleManualFinish(card);
      copies.push({ card, bytes, id, note, locator });
    }
    await expect(createLibraryBackup()).rejects.toThrow(/10 MiB backup.json/);
    using allBooks = vi.spyOn(db.books, "toArray");
    for (const { card, bytes, id, note, locator } of copies) {
      const backup = await createLibraryBackup(card);
      expect(backup.bookCount).toBe(1);
      expect(backup.name).toMatch(/^better-epub-book-(海-A-B|Second-Book)-\d{4}-\d\d-\d\d\.betterepub-backup$/);
      const files = unzipSync(new Uint8Array(backup.bytes));
      const source = `books/${card.id}.epub`;
      expect(Object.keys(files)).toEqual([source, "backup.json"]);
      expect(files[source]).toEqual(new Uint8Array(bytes));
      const manifest = JSON.parse(strFromU8(files["backup.json"]));
      expect(manifest.books).toHaveLength(1);
      expect(manifest.books[0].book).not.toHaveProperty("importRevision");
      expect(manifest.books[0].book).not.toHaveProperty("restoreRevision");
      expect(await db.books.get(card.id)).toEqual({ ...card, progress: 0.4, lastLocator: locator, manuallyFinished: true });

      await storage.removeBook(card);
      const review = await reviewLibraryBackup(new File([backup.bytes], backup.name));
      expect(review.books).toMatchObject([{ id: card.id, local: undefined, incoming: { notes: 1, sessions: 1 } }]);
      expect(await review.confirm()).toBe(1);
      expect(await db.books.get(card.id)).toMatchObject({ progress: 0.4, lastLocator: locator, manuallyFinished: true });
      expect((await db.annotations.get(id))?.note).toBe(note);
      expect(await db.preferences.get(card.id)).toMatchObject({ theme: "sepia" });
      expect(await db.sessions.get(id)).toMatchObject({ bookId: card.id, activeMs: 5 });
    }
    expect(allBooks).not.toHaveBeenCalled();
  }, 15_000);

  it("refuses a removed, reimported or restored shelf copy before reading its source", async () => {
    const { book } = await importEpub(makeEpub());
    using source = vi.spyOn(db.resources, "get");
    await expect(createLibraryBackup(book)).rejects.toThrow(/removed or replaced/);
    for (const change of [{ importRevision: "fresh" }, { restoreRevision: "restored" }]) {
      await db.books.put({ ...book, ...change });
      await expect(createLibraryBackup(book)).rejects.toThrow(/removed or replaced/);
    }
    expect(source).not.toHaveBeenCalled();
  });

  function notebook(book: BookRecord, format: "archive" | "json" = "archive") {
    const [file] = createAnnotationDownloads(book, [{
      id: "later", bookId: book.id, type: "bookmark", createdAt: 1, updatedAt: 1,
      locator: { href: "OPS/chapter.xhtml", type: "application/xhtml+xml" },
    }], format);
    return file;
  }

  async function roundTrip(book: BookRecord, source: File) {
    // The fake database only retains source bytes for Node blobs.
    await db.resources.put({ bookId: book.id, path: "__source__.epub", mediaType: source.type,
      blob: new NodeBlob([await source.arrayBuffer()]) as unknown as Blob });
    const backup = await createLibraryBackup();
    await db.delete();
    await db.open();
    const review = await reviewLibraryBackup(new File([backup.bytes], backup.name));
    await review.confirm();
    return (await db.books.get(book.id))!;
  }

  it("saves no part of a damaged JSON notebook and restores a corrected retry without duplicates", async () => {
    const file = makeEpub();
    const { book, resources } = await importEpub(file);
    await saveImportedBook(book, resources);
    const locator = { href: "OPS/chapter.xhtml", type: "application/xhtml+xml" };
    const first = { type: "note", locator, note: "Legacy note" };
    const second = { id: "second", type: "bookmark", locator };
    const load = async (current: BookRecord, href: string) => {
      const annotations = [first, { ...second, locator: { ...locator, href } }];
      const json = new File([JSON.stringify({ annotations })], "notes.json");
      return storage.saveImportedAnnotations(current, await importAnnotations(json, current));
    };

    await expect(load(book, "  ")).rejects.toThrow(/entry 2.*location.*nothing was imported/i);
    expect(await db.annotations.count()).toBe(0);
    await expect(load(book, locator.href)).resolves.toMatchObject({ added: 2, skipped: 0 });
    const restored = await roundTrip(book, file);
    expect(await db.annotations.toArray()).toEqual(expect.arrayContaining([
      expect.objectContaining(first), expect.objectContaining({ ...second, id: expect.any(String), sourceId: second.id }),
    ]));
    await expect(load(restored, locator.href)).resolves.toMatchObject({ added: 0, skipped: 2 });
  });

  it("accepts an old generated notebook ID through two restores and exports a portable ID", async () => {
    const file = makeEpub("");
    const { book, resources } = await importEpub(file);
    const canonical = book.manifest.metadata.identifier;
    book.manifest.metadata.identifier = crypto.randomUUID();
    await saveImportedBook(book, resources);
    const old = notebook(book);
    const oldJson = notebook(book, "json");
    const first = await roundTrip(book, file);
    expect(first.manifest.metadata.identifier).toBe(canonical);
    await expect(importAnnotations(old, first)).resolves.toHaveLength(1);
    await expect(importAnnotations(oldJson, first)).resolves.toHaveLength(1);
    const again = await roundTrip(first, file);
    await expect(importAnnotations(old, again)).resolves.toHaveLength(1);
    await expect(importAnnotations(oldJson, again)).resolves.toHaveLength(1);
    const unmarked = JSON.parse(await oldJson.text());
    delete unmarked.generator;
    await expect(importAnnotations(new File([JSON.stringify(unmarked)], "unmarked.json"), again))
      .rejects.toThrow(/different EPUB/);
    const json = notebook(first, "json");
    await expect(importAnnotations(json, again)).resolves.toHaveLength(1);
    const copy = await importEpub(new File([file], "copy.epub"));
    await expect(importAnnotations(json, copy.book)).resolves.toHaveLength(1);
    await expect(importAnnotations(oldJson, copy.book)).rejects.toThrow(/different EPUB/);
    await expect(importAnnotations(notebook(again), copy.book)).resolves.toHaveLength(1);
    await expect(importAnnotations(old, copy.book)).rejects.toThrow(/different EPUB/);
  });

  it("never overrides an embedded publication ID with a saved UUID or alias", async () => {
    const file = makeEpub("real-identifier");
    const { book, resources } = await importEpub(file);
    book.manifest.metadata.identifier = crypto.randomUUID();
    await saveImportedBook({ ...book, legacyAnnotationIdentifier: book.manifest.metadata.identifier }, resources);
    const restored = await roundTrip(book, file);
    expect(restored.manifest.metadata.identifier).toBe("real-identifier");
    expect(restored.legacyAnnotationIdentifier).toBeUndefined();
    await expect(importAnnotations(notebook(book), restored)).rejects.toThrow(/different EPUB/);
    await expect(importAnnotations(notebook(book, "json"), restored)).rejects.toThrow(/different EPUB/);
  });

  it("ignores arbitrary identifiers in backups of books without a publication ID", async () => {
    const file = makeEpub("");
    const { book, resources } = await importEpub(file);
    book.manifest.metadata.identifier = "other-publication";
    await saveImportedBook(book, resources);
    const restored = await roundTrip(book, file);
    await expect(importAnnotations(notebook(book), restored)).rejects.toThrow(/different EPUB/);
  });

  it("rebuilds a missing backup identifier from the original EPUB", async () => {
    const file = makeEpub("");
    const { book, resources } = await importEpub(file);
    const canonical = book.manifest.metadata.identifier;
    delete book.manifest.metadata.identifier;
    await saveImportedBook(book, resources);
    const restored = await roundTrip(book, file);
    expect(restored.manifest.metadata.identifier).toBe(canonical);
    expect(restored.legacyAnnotationIdentifier).toBeUndefined();
  });

  it("rejects an oversized UTF-8 manifest before reading any EPUB or changing the library", async () => {
    const file = makeEpub();
    const { book, resources } = await importEpub(file);
    await saveImportedBook(book, resources);
    await db.resources.update([book.id, "__source__.epub"], {
      blob: new NodeBlob([await file.arrayBuffer()]) as unknown as Blob,
    });
    const note = "书".repeat(3_500_000);
    await db.annotations.put({
      id: "large-note", bookId: book.id, type: "note", note, createdAt: 10, updatedAt: 10,
      locator: { href: "OPS/chapter.xhtml", type: "application/xhtml+xml", locations: { progression: 0.35 } },
    });
    using read = vi.spyOn(NodeBlob.prototype, "arrayBuffer");
    await expect(createLibraryBackup()).rejects.toThrow(/10 MiB backup.json/);
    await expect(createLibraryBackup(book)).rejects.toThrow(/10 MiB backup.json/);
    expect(read).not.toHaveBeenCalled();
    expect(await db.books.get(book.id)).toEqual(book);
    expect((await db.annotations.get("large-note"))?.note).toBe(note);
  });

  it("allows the exact manifest and EPUB byte limits and rejects one extra byte", () => {
    const mib = 1024 * 1024;
    const book = { name: "books/a.epub", title: "A", size: 250 * mib };
    expect(() => checkExportSize(10 * mib, [book])).not.toThrow();
    expect(() => checkExportSize(10 * mib + 1, [book])).toThrow(/10 MiB/);
    expect(() => checkExportSize(1, [{ ...book, size: book.size + 1 }])).toThrow(/250 MiB/);
  });

  it("counts the manifest, source bytes and ZIP overhead without allocating a large archive", () => {
    const mib = 1024 * 1024;
    const books = ["a", "b", "c", "d", "e"].map(id => ({
      name: `books/${id}.epub`, title: id, size: 250 * mib,
    }));
    // Level 0 ZIP has a 22-byte footer, two headers per file and two copies of each ASCII name.
    const overhead = ["backup.json", ...books.map(b => b.name)].reduce((n, name) => n + 30 + 46 + 2 * name.length, 22);
    books[4].size = 24 * mib - overhead - 1;
    expect(() => checkExportSize(1, books)).not.toThrow();
    expect(() => checkExportSize(2, books)).toThrow(/ZIP exceeds/);
    books[4].size = 24 * mib;
    expect(() => checkExportSize(1, books)).toThrow(/expanded backup exceeds/);
  });

  // Two books in a fixed manifest order; writes to the first must not survive a
  // failure on the second. The local copy deliberately differs from the backup.
  async function pair(preface = false, second = makeEpub("second-book", "Second Book")) {
    const epub = makeEpub("backup-book", "Backup Book", preface);
    const ByteArray = zipSync({}).constructor as Uint8ArrayConstructor;
    const source = new ByteArray(await epub.arrayBuffer());
    const otherSource = new ByteArray(await second.arrayBuffer());
    const { book, resources } = await importEpub(epub);
    const { book: otherBook } = await importEpub(second);
    const local = { ...book, id: "first", progress: 0.73 };
    await saveImportedBook(local, resources.map(row => ({ ...row, bookId: local.id })));
    const note = {
      id: "local-note", bookId: local.id, type: "note" as const,
      locator: { href: "OPS/chapter.xhtml", type: "application/xhtml+xml", locations: { progression: 0.73 } },
      note: "Keep my newer notes", createdAt: 1, updatedAt: 2,
    };
    await db.annotations.put(note);
    await db.preferences.update(local.id, { theme: "night" });
    await db.sessions.put({ id: "local-session", bookId: local.id, startedAt: 1, endedAt: 2, startProgress: 0, endProgress: 0.73 });
    const extra = { bookId: local.id, path: "local-only", mediaType: "text/plain", blob: new NodeBlob(["local"]) as unknown as Blob };
    await db.resources.put(extra);
    const states = ["first", "second"].map(id => ({
      source: `books/${id}.epub`, book: { ...(id === "first" ? book : otherBook), id, progress: 0.11 },
      annotations: [], preferences: { theme: "paper" }, sessions: [],
    }));
    const archive = (badSecond = false, books: unknown[] = states) => {
      const files = {
        "backup.json": new ByteArray(Buffer.from(JSON.stringify({ format: "better-epub-backup", version: 1, books }))),
        "books/first.epub": source, "books/second.epub": badSecond ? zipSync({}) : otherSource,
      };
      return new File([zipSync(files).slice().buffer as ArrayBuffer], "pair.zip");
    };
    const expectLocalIntact = async () => {
      expect(await db.books.get(local.id)).toEqual(local);
      expect(await db.annotations.get(note.id)).toEqual(note);
      expect(await db.preferences.get(local.id)).toMatchObject({ theme: "night" });
      expect(await db.sessions.get("local-session")).toMatchObject({ bookId: local.id, endProgress: 0.73 });
      const saved = await db.resources.get([local.id, extra.path]);
      expect(await saved?.blob.text()).toBe("local");
      expect(await db.books.get("second")).toBeUndefined();
    };
    return { archive, expectLocalIntact, states, note };
  }

  it("reviews reading settings that an older backup would reset only for matching books", async () => {
    const { archive, states } = await pair();
    const settings = { screenReaderMode: true, reduceMotion: true, readingRuler: true, fontSize: 175, theme: "contrast" as const };
    await db.preferences.update("first", settings);
    const file = archive(false, [
      { ...states[0], preferences: undefined }, { ...states[1], preferences: settings },
    ]);
    const review = await reviewLibraryBackup(file);
    expect(review.books[0].settingChanges).toEqual([
      { setting: "Screen reader mode", from: "on", to: "off" },
      { setting: "Reduce motion", from: "on", to: "off" },
      { setting: "Reading ruler", from: "on", to: "off" },
      { setting: "Theme", from: "high contrast", to: "paper" },
      { setting: "Text size", from: "175%", to: "100%" },
      { setting: "Reading flow", from: "continuous", to: "paginated" },
    ]);
    expect(review.books[1].settingChanges).toBeUndefined();
    await review.confirm("missing");
    expect(await db.preferences.get("first")).toMatchObject(settings);
    await (await reviewLibraryBackup(file)).confirm();
    expect(await db.preferences.get("first")).toEqual({ bookId: "first", ...storage.DEFAULT_PREFERENCES });
  });

  it("compares effective reading settings and keeps arbitrary typeface names out of the review", async () => {
    const { archive, states } = await pair();
    const preview = async (preferences: unknown) => (await reviewLibraryBackup(archive(false, [
      { ...states[0], preferences },
    ]))).books[0];
    await db.preferences.delete("first");
    expect((await preview({ theme: "invalid", bookId: "elsewhere" })).settingChanges).toBeUndefined();
    await db.preferences.put({ ...storage.DEFAULT_PREFERENCES, bookId: "first", screenReaderMode: true, fontSize: 200 });
    const same = { columnCount: 2, flow: "paginated", screenReaderMode: true, fontSize: 300 };
    expect((await preview(same)).settingChanges).toBeUndefined();
    const changed = await preview({ ...same, fontFamily: "private file text" });
    expect(changed.settingChanges).toEqual([{ setting: "Typeface", from: "Book serif", to: "custom" }]);
    expect(JSON.stringify(changed)).not.toContain("private file text");
  });

  it("restores the screen reader layout from an older conflicting backup", async () => {
    const { archive, states } = await pair();
    const settings = { screenReaderMode: true, theme: "night", reduceMotion: true, flow: "paginated", columnCount: 2 };
    await restoreLibraryBackup(archive(false, [
      { ...states[0], preferences: settings },
      { ...states[1], preferences: { ...settings, screenReaderMode: false } },
    ]));
    expect(await db.preferences.get("first")).toMatchObject({ ...settings, flow: "scrolled", columnCount: 1 });
    expect(await db.preferences.get("second")).toMatchObject({ ...settings, screenReaderMode: false });
  });

  it("exports the screen reader layout without changing an older local copy", async () => {
    const { book, resources } = await importEpub(makeEpub());
    await saveImportedBook(book, resources);
    await db.resources.update([book.id, "__source__.epub"], {
      blob: new NodeBlob([await makeEpub().arrayBuffer()]) as unknown as Blob,
    });
    await db.preferences.update(book.id, { screenReaderMode: true, columnCount: 2, theme: "night" });
    const before = await db.preferences.get(book.id);
    const backup = await createLibraryBackup(book);
    const manifest = JSON.parse(strFromU8(unzipSync(new Uint8Array(backup.bytes))["backup.json"]));
    expect(manifest.books[0].preferences).toEqual({ ...before, flow: "scrolled", columnCount: 1 });
    expect(await db.preferences.get(book.id)).toEqual(before);
  });

  it("rejects invalid UTF-8 in backup.json before review or replacement even with a valid CRC", async () => {
    const { archive, states, note, expectLocalIntact } = await pair();
    const incoming = { ...note, id: "saved", bookId: "second", note: "Private Café 📚 \ufffd" };
    const file = archive(false, [states[0], { ...states[1], annotations: [incoming] }]);
    const files = unzipSync(new Uint8Array(await file.arrayBuffer()));
    const clean = new Uint8Array(strToU8("\ufeff" + strFromU8(files["backup.json"])));
    const pack = (bytes: Uint8Array) => new File([new Uint8Array(zipSync({ ...files, "backup.json": bytes }))], "pair.zip");
    // Leave a stray continuation byte in the second book and recompute the CRC.
    const broken = pack(clean.filter(byte => byte !== 0xc3));
    using writes = vi.spyOn(db.books, "put");
    using changed = vi.spyOn(storage, "notifyLibraryChange");
    for (const read of [reviewLibraryBackup, restoreLibraryBackup]) {
      const result = read(broken);
      await expect(result).rejects.toThrow(/UTF-8.*nothing was restored.*try/i);
      await expect(result).rejects.not.toThrow(/Private|Second Book/);
    }
    expect(writes).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
    await expectLocalIntact();

    const review = await reviewLibraryBackup(pack(clean));
    expect(await review.confirm()).toBe(2);
    expect(await db.annotations.get(incoming.id)).toMatchObject(incoming);
  });

  it("rejects one-bit changes to readable notes and chapters before writing, then accepts a clean retry", async () => {
    const { archive, states, note, expectLocalIntact } = await pair();
    const incoming = { ...note, id: "saved", bookId: "second", note: "River citation" };
    const file = archive(false, [states[0], { ...states[1], annotations: [incoming] }]);
    const files = unzipSync(new Uint8Array(await file.arrayBuffer()));
    // Store the second chapter and the outer entries so a bit flip still leaves readable JSON or XHTML.
    const source = states[1].source;
    files[source] = zipSync(unzipSync(files[source]), { level: 0 });
    const clean = zipSync(files, { level: 0 });
    function damaged(text: string) {
      const bytes = Buffer.from(clean);
      const offset = bytes.indexOf(text);
      expect(offset).toBeGreaterThan(0);
      bytes[offset + 3] ^= 1;
      return new File([new Uint8Array(bytes)], "damaged.zip");
    }

    using writes = vi.spyOn(db.books, "put");
    using changed = vi.spyOn(storage, "notifyLibraryChange");
    const damage = /damaged.*nothing was restored.*try/i;
    const notes = damaged(incoming.note);
    for (const read of [reviewLibraryBackup, restoreLibraryBackup]) {
      const result = read(notes);
      await expect(result).rejects.toThrow(damage);
      await expect(result).rejects.not.toThrow("citation");
    }
    const chapter = damaged("Keep every word.");
    const review = await reviewLibraryBackup(chapter);
    await expect(review.confirm()).rejects.toThrow(damage);
    await expect(restoreLibraryBackup(chapter)).rejects.toThrow(damage);
    expect(writes).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
    await expectLocalIntact();

    const retry = await reviewLibraryBackup(new File([clean.slice().buffer], "clean.zip"));
    expect(await retry.confirm()).toBe(2);
    expect(await db.annotations.get(incoming.id)).toMatchObject(incoming);
    expect(changed).toHaveBeenCalledOnce();
  });

  it("uses the central CRC for deflated entries with per-file and archive comments", async () => {
    const { archive, expectLocalIntact } = await pair();
    const files = unzipSync(new Uint8Array(await archive().arrayBuffer()));
    const zip = Buffer.from(zipSync(files, { comment: "entry comment", extra: { 42: strToU8("extra") } }));
    const comment = Buffer.from("PK\x05\x06 inside an archive comment");
    zip.writeUInt16LE(comment.length, zip.length - 2);
    const file = () => new File([new Uint8Array(Buffer.concat([zip, comment]))], "commented.zip");
    const valid = file();
    const directory = zip.readUInt32LE(zip.length - 6);
    zip[directory + 16] ^= 1; // Only the manifest's central CRC changes. Its local header still matches.
    await expect(reviewLibraryBackup(file())).rejects.toThrow(/damaged/i);
    await expectLocalIntact();
    expect(await (await reviewLibraryBackup(valid)).confirm()).toBe(2);
  });

  it("stops before writes on a truncated footer, short central header or invalid DEFLATE block", async () => {
    const { archive, expectLocalIntact } = await pair();
    const zip = Buffer.from(await archive().arrayBuffer());
    const directory = zip.readUInt32LE(zip.length - 6);
    const shortHeader = Buffer.concat([zip.subarray(0, directory + 45), zip.subarray(-22)]);
    shortHeader.writeUInt32LE(45, shortHeader.length - 10);
    const brokenBlock = Buffer.from(zip);
    const start = 30 + zip.readUInt16LE(26) + zip.readUInt16LE(28);
    brokenBlock[start] |= 6; // Reserved block type in the compressed manifest.
    using writes = vi.spyOn(db.books, "put");
    for (const bytes of [zip.subarray(0, -1), shortHeader, brokenBlock]) {
      const file = new File([new Uint8Array(bytes)], "broken.zip");
      await expect(reviewLibraryBackup(file)).rejects.toThrow(/damaged.*nothing was restored.*try/i);
      await expect(restoreLibraryBackup(file)).rejects.toThrow(/damaged.*nothing was restored.*try/i);
    }
    expect(writes).not.toHaveBeenCalled();
    await expectLocalIntact();
  });

  it.each([
    ["review", reviewLibraryBackup],
    ["direct restore", restoreLibraryBackup],
  ] as const)("stops %s before replacing any book if a later record is unreadable", async (_, read) => {
    const { archive, states, note, expectLocalIntact } = await pair();
    const validNote = { ...note, id: "saved", bookId: "second" };
    const badNote = { ...validNote, id: "damaged", note: "Private notebook text" };
    const validSession = { id: "saved", bookId: "second", startedAt: 10, endedAt: 20 };
    const badSession = { ...validSession, id: "damaged" };
    const invalidLocation = /annotation 2.*Second Book.*location/i;
    const invalidTime = /reading session 2.*Second Book.*time/i;
    using changed = vi.spyOn(storage, "notifyLibraryChange");
    using writes = vi.spyOn(db.books, "put");
    for (const [entries, message] of [
      [{ annotations: [validNote, { ...badNote, locator: undefined }] }, invalidLocation],
      [{ annotations: [validNote, { ...badNote, locator: { href: 42, type: "text/html" } }] }, invalidLocation],
      [{ annotations: [validNote, { ...badNote, locator: { href: "chapter.xhtml" } }] }, invalidLocation],
      [{ annotations: [validNote, { ...badNote, type: "unknown" }] }, /annotation 2.*Second Book.*type/i],
      [{ sessions: [validSession, { ...badSession, startedAt: 0 }] }, invalidTime],
      [{ sessions: [validSession, { ...badSession, endedAt: undefined }] }, invalidTime],
      [{ sessions: [validSession, { ...badSession, endedAt: 9 }] }, invalidTime],
      [{ annotations: undefined }, /annotation list.*Second Book/i],
      [{ sessions: null }, /reading session list.*Second Book/i],
      [{ book: { ...states[1].book, manuallyFinished: "true" } }, /finish status.*Second Book/i],
      [{ book: { ...states[1].book, manuallyFinished: null } }, /finish status.*Second Book/i],
    ] as const) {
      const file = archive(false, [states[0], { ...states[1], ...entries }]);
      const result = read(file);
      await expect(result).rejects.toThrow(message);
      await expect(result).rejects.not.toThrow(badNote.note);
    }
    expect(writes).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
    await expectLocalIntact();
  });

  it("restores annotations from legacy backups that predate reading history", async () => {
    const { archive, states, note } = await pair();
    const legacy = { ...states[1], annotations: [{ ...note, id: "saved", bookId: undefined }], sessions: undefined };
    const review = await reviewLibraryBackup(archive(false, [legacy]));
    expect(review.books[0].incoming).toMatchObject({ annotations: 1, sessions: 0 });
    expect(await review.confirm()).toBe(1);
    expect(await db.annotations.get("saved")).toMatchObject({ bookId: "second", note: note.note });
  });

  it("rejects invalid weekly reading spans before replacing local history", async () => {
    const { archive, states, expectLocalIntact } = await pair();
    const session = { id: "saved", bookId: "first", startedAt: 10, endedAt: 30, activeMs: 10 };
    for (const activeSpans of [
      null, [], [null], [[10]], [["10", 20]], [[9, 19]], [[21, 31]], [[20, 10]],
      [[10, 16], [14, 18]], [[20, 25], [10, 15]], [[10, 19]],
    ]) {
      const file = archive(false, [{ ...states[0], sessions: [{ ...session, activeSpans }] }]);
      await expect(reviewLibraryBackup(file)).rejects.toThrow(/reading session 1.*invalid.*span/i);
      await expect(restoreLibraryBackup(file)).rejects.toThrow(/reading session 1.*invalid.*span/i);
    }
    await expectLocalIntact();
  });

  it("bounds restored active time and keeps zero distinct from legacy elapsed time", async () => {
    const { archive, states } = await pair();
    const sessions = [undefined, 0, -1, "bad", 90_000].map((activeMs, i) => ({
      id: String(i), bookId: "first", startedAt: 1, endedAt: 60_001, startProgress: 0, endProgress: 0.5, activeMs,
    }));
    const review = await reviewLibraryBackup(archive(false, [{ ...states[0], sessions }]));
    await review.confirm();
    const rows = await db.sessions.bulkGet(sessions.map(row => row.id));
    expect(rows.map(row => row?.activeMs)).toEqual([undefined, 0, 0, 0, 60_000]);
  });

  it("reviews each finish mark, detects a concurrent change and clears the mark with a legacy restore", async () => {
    const { archive, states, note } = await pair();
    const [first] = states;
    const marked = { ...first, book: { ...first.book, manuallyFinished: true } };
    const review = await reviewLibraryBackup(archive(false, [marked]));
    expect(review.books[0].local?.manuallyFinished).toBeUndefined();
    expect(review.books[0].incoming).toMatchObject({ manuallyFinished: true, progress: 0.11 });
    expect(await storage.toggleManualFinish(first.book)).toBe(true);
    await expect(review.confirm()).rejects.toThrow(/library changed/i);
    expect(await db.annotations.get(note.id)).toEqual(note);
    expect(await db.sessions.get("local-session")).toMatchObject({ endProgress: 0.73 });

    const legacy = await reviewLibraryBackup(archive(false, [first]));
    expect(legacy.books[0].local).toMatchObject({ manuallyFinished: true, progress: 0.73 });
    expect(legacy.books[0].incoming.manuallyFinished).toBeUndefined();
    expect(await legacy.confirm()).toBe(1);
    expect((await db.books.get("first"))?.manuallyFinished).toBeUndefined();
  });

  it("reviews both copies and restores within-chapter progress without changing the saved session", async () => {
    const { archive, states } = await pair(true);
    const chapter = states[0].book.manifest.readingOrder[1];
    const at = (progression: number) => ({
      href: chapter.href, type: chapter.type, locations: { position: 2, progression, totalProgression: 0.5 },
    });
    const local = { progress: 0.5, lastLocator: at(0.75) };
    await updateBook(states[0].book, local);
    const incoming = { progress: 0.5, lastLocator: at(5 / 36), lastOpenedAt: 1234567890000 };
    const session = { id: "saved", bookId: "first", startedAt: 1, endedAt: 2, startProgress: 0, endProgress: 0.5 };
    const review = await reviewLibraryBackup(archive(false, [
      { ...states[0], book: { ...states[0].book, ...incoming }, sessions: [session] },
    ]));
    const progress = (1 + 5 / 36) / 2;
    expect(review.books[0].local?.progress).toBe(0.875);
    expect(review.books[0].incoming.progress).toBe(progress);
    expect(await db.books.get("first")).toMatchObject(local);
    expect(await review.confirm()).toBe(1);
    expect(await db.books.get("first")).toMatchObject({ ...incoming, progress });
    expect(await db.sessions.get("saved")).toEqual(session);
  });

  it.each([
    { position: 1, saved: 0, expected: 0.25 },
    { position: 2, saved: 0.75, expected: 0.75 },
  ])("restores a legacy percent filename and keeps chapter $position and notes across transfers", async ({ position, saved, expected }) => {
    const source = makeEpub("second-book", "Second Book", true, "100%_complete.xhtml");
    const { archive, states, note } = await pair(false, source);
    const { book } = states[1];
    const order = book.manifest.readingOrder;
    const href = "OPS/100%25_complete.xhtml";
    expect(order[1].href).toBe(href);
    // Older imports saved the literal ZIP path in the manifest and locators.
    order[1].href = "OPS/100%_complete.xhtml";
    book.progress = saved;
    book.lastLocator = {
      href: order[position - 1].href, type: order[position - 1].type,
      locations: { position, progression: 0.5, totalProgression: (position - 1) / 2, fragments: ["place"] },
    };
    const locator = {
      href: order[1].href, type: order[1].type, title: "Ending",
      locations: { progression: 0.6, fragments: ["passage"] },
      text: { before: "Keep ", highlight: "every", after: " word." },
    };
    const entry = { ...note, id: "saved-note", bookId: book.id, locator, quote: "every" };
    const legacy = archive(false, [{ ...states[1], annotations: [entry] }]);
    const restore = async (file: File) => {
      using writes = vi.spyOn(db.resources, "bulkPut");
      const review = await reviewLibraryBackup(file);
      expect(review.books[0].incoming.progress).toBe(expected);
      expect(await review.confirm()).toBe(1);
      const restored = (await db.books.get(book.id))!;
      expect(restored.manifest.readingOrder[1].href).toBe(href);
      expect(restored.progress).toBe(expected);
      expect(restored.lastLocator).toEqual({ ...book.lastLocator, href: position === 1 ? "OPS/first.xhtml" : href });
      expect(await db.annotations.get(entry.id)).toMatchObject({ ...entry, locator: { ...locator, href } });
      // Fake IndexedDB loses jsdom Blob contents. Check the actual write and
      // supply those same bytes as a cloneable Node blob for the next export.
      const original = writes.mock.calls[0][0].find(row => row.path === "__source__.epub")!;
      const bytes = await original.blob.arrayBuffer();
      expect(new Uint8Array(bytes)).toEqual(new Uint8Array(await source.arrayBuffer()));
      await db.resources.update([book.id, original.path], { blob: new NodeBlob([bytes]) as unknown as Blob });
      return restored;
    };
    const backup = await createLibraryBackup(await restore(legacy));
    await db.delete();
    await db.open();
    await restore(new File([backup.bytes], backup.name));
  });

  it.each(["reordered", "wrong type", "different path"])("rolls back a legacy percent restore with a %s chapter", async mismatch => {
    const { archive, states, expectLocalIntact } = await pair(false, makeEpub("second-book", "Second Book", true, "100%_complete.xhtml"));
    const book = states[1].book;
    const order = book.manifest.readingOrder;
    order[1].href = "OPS/100%_complete.xhtml";
    if (mismatch === "reordered") order.reverse();
    if (mismatch === "wrong type") order[0].type = "text/html";
    if (mismatch === "different path") order[0].href = "OPS/%66irst.xhtml";
    book.progress = 0.75;
    book.lastLocator = { href: "OPS/100%_complete.xhtml", type: "application/xhtml+xml", locations: { progression: 0.5 } };
    const review = await reviewLibraryBackup(archive());
    await expect(review.confirm()).rejects.toThrow(/reading order/);
    await expectLocalIntact();
  });

  it("rejects a legacy percent path that is also another chapter's exact link", async () => {
    const source = makeEpub("second-book", "Second Book", true, "100%2525_complete.xhtml");
    const files = unzipSync(new Uint8Array(await source.arrayBuffer()));
    const opf = "OPS/package.opf";
    files[opf] = new Uint8Array(strToU8(strFromU8(files[opf]).replace("first.xhtml", "100%25_complete.xhtml")));
    files["OPS/100%_complete.xhtml"] = files["OPS/first.xhtml"];
    delete files["OPS/first.xhtml"];
    const { archive, states, expectLocalIntact } = await pair(false, new File([new Uint8Array(zipSync(files))], source.name));
    const order = states[1].book.manifest.readingOrder;
    expect(order.map(link => link.href)).toEqual(["OPS/100%25_complete.xhtml", "OPS/100%2525_complete.xhtml"]);
    const exact = archive();
    order[1].href = order[0].href;
    order[0].href = "OPS/100%_complete.xhtml";
    const review = await reviewLibraryBackup(archive());
    await expect(review.confirm()).rejects.toThrow(/reading order/);
    await expectLocalIntact();
    expect(await restoreLibraryBackup(exact)).toBe(2);
  });

  it("warns before losing or changing a saved page even when both copies show 50%", async () => {
    const { archive, states } = await pair(true);
    const lastLocator = { href: "OPS/chapter.xhtml", type: "application/xhtml+xml",
      locations: { position: 2, progression: 0.98, totalProgression: 0.5 } };
    const book = { ...states[0].book, manifest: undefined, progress: 0.5 };
    const file = (locator?: unknown) => archive(false, [{ ...states[0], book: { ...book, lastLocator: locator } }, states[1]]);
    const first = await reviewLibraryBackup(file(lastLocator));
    expect(first.books[0].positionWarning).toBeUndefined();
    await restoreLibraryBackup(archive(false, [{ ...states[0], book: { ...book, lastLocator } }]));

    const missing = await reviewLibraryBackup(file());
    expect(missing.books[0].local?.progress).toBe(0.5);
    expect(missing.books[0].incoming.progress).toBe(0.5);
    expect(missing.books[0].positionWarning).toBe("removed");
    expect(missing.books[1].positionWarning).toBeUndefined();
    expect((await reviewLibraryBackup(file({ href: 42, type: lastLocator.type }))).books[0].positionWarning).toBe("removed");
    const earlier = { ...lastLocator, locations: { ...lastLocator.locations, progression: 0.25 } };
    const changed = await reviewLibraryBackup(file(earlier));
    expect(changed.books[0].positionWarning).toBe("changed");
    expect(JSON.stringify(changed.books)).not.toContain(lastLocator.href);
    await missing.confirm("missing");
    expect(await db.books.get("first")).toMatchObject({ lastLocator, progress: 0.5 });
    const replacement = await reviewLibraryBackup(file(earlier));
    await replacement.confirm();
    expect(await db.books.get("first")).toMatchObject({ lastLocator: earlier, progress: 0.5 });
    await (await reviewLibraryBackup(file())).confirm();
    expect((await db.books.get("first"))?.lastLocator).toBeUndefined();
  });

  it("compares the saved page independently of labels, property order and chapter totals", async () => {
    const { archive, states } = await pair(true);
    const { href, type } = states[0].book.manifest.readingOrder[1];
    const lastLocator = { href, type, locations: { position: 2, progression: 0.5, totalProgression: 0.5 } };
    await updateBook(states[0].book, { lastLocator });
    const warning = async (locator: unknown) => (await reviewLibraryBackup(archive(false, [
      { ...states[0], book: { ...states[0].book, lastLocator: locator } },
    ]))).books[0].positionWarning;
    expect(await warning(lastLocator)).toBeUndefined();
    expect(await warning({ type, href, title: "Renamed", locations: { fragments: [], progression: 0.5, position: 2 } }))
      .toBeUndefined();
    expect(await warning({ ...lastLocator, href: "OPS/other.xhtml" })).toBe("changed");
    expect(await warning({ ...lastLocator, href: href + "#passage" })).toBe("changed");
  });

  it("detects a different text anchor at the same saved page without exposing the passage", async () => {
    const { archive, states } = await pair();
    const locator = { href: "OPS/chapter.xhtml", type: "application/xhtml+xml", locations: { progression: 0.5 } };
    const text = { highlight: "Private passage", before: "First occurrence" };
    await updateBook(states[0].book, { lastLocator: { ...locator, text } });
    const review = async (anchor: typeof text) => (await reviewLibraryBackup(archive(false, [
      { ...states[0], book: { ...states[0].book, lastLocator: { ...locator, text: anchor } } },
    ]))).books[0];
    expect((await review({ before: text.before, highlight: text.highlight })).positionWarning).toBeUndefined();
    const changed = await review({ ...text, highlight: "Previous passage" });
    expect(changed.positionWarning).toBe("changed");
    expect(JSON.stringify(changed)).not.toMatch(/passage|occurrence/);
    expect((await review({ ...text, before: "Second occurrence" })).positionWarning).toBe("changed");
  });

  it("corrects a single chapter even when its saved total is zero", async () => {
    const { archive, states } = await pair();
    const lastLocator = {
      href: "OPS/chapter.xhtml", type: "application/xhtml+xml",
      locations: { position: 1, progression: 0.42, totalProgression: 0 },
    };
    await restoreLibraryBackup(archive(false, [
      { ...states[0], book: { ...states[0].book, progress: 0, lastLocator } },
    ]));
    expect(await db.books.get("first")).toMatchObject({ progress: 0.42, lastLocator });
  });

  it("preserves the saved percentage for incomplete, disagreeing or already precise positions", async () => {
    const { archive, states } = await pair(true);
    const locations = { position: 2, progression: 0.25, totalProgression: 0.5 };
    const lastLocator = { href: "OPS/chapter.xhtml", type: "application/xhtml+xml", locations };
    const book = { ...states[0].book, progress: 0.5, lastLocator };
    for (const variant of [
      { progress: 0.72 }, { progress: 0.625 }, { manifest: undefined }, { manifest: { readingOrder: [null, null] } },
      { lastLocator: undefined }, { lastLocator: { ...lastLocator, href: "OPS/first.xhtml" } },
      { lastLocator: { ...lastLocator, href: 123 } }, { lastLocator: { ...lastLocator, type: "text/plain" } },
      ...[
        { position: undefined }, { position: "2" }, { position: 1.5 }, { position: 3 },
        { totalProgression: 0.4 }, { totalProgression: undefined },
        { progression: "0.25" }, { progression: 1.1 }, { progression: undefined },
      ].map(change => ({ lastLocator: { ...lastLocator, locations: { ...locations, ...change } } })),
    ]) {
      const incoming = { ...book, ...variant };
      const review = await reviewLibraryBackup(archive(false, [{ ...states[0], book: incoming }]));
      expect(review.books[0].incoming.progress).toBe(incoming.progress);
      await review.confirm();
      expect((await db.books.get("first"))?.progress).toBe(incoming.progress);
    }
  });

  it("keeps a reviewed fallback after rebuilding the manifest and ignores foreign restore revisions", async () => {
    const { archive, states } = await pair(true);
    const lastLocator = { href: "OPS/chapter.xhtml", type: "application/xhtml+xml",
      locations: { position: 2, progression: 0.25, totalProgression: 0.5 } };
    const book = { ...states[0].book, progress: 0.5, lastLocator };
    await restoreLibraryBackup(archive(false, [{ ...states[0], book: { ...book, manifest: undefined } }]));
    const review = await reviewLibraryBackup(archive(false, [{ ...states[0], book: { ...book, restoreRevision: "foreign" } }]));
    expect(review.books[0].local?.progress).toBe(0.5);
    expect(review.books[0].incoming.progress).toBe(0.625);
  });

  it.each(["library", "single book"])("keeps reviewed progress across transfers with a %s backup", async scope => {
    const { archive, states } = await pair(true);
    const lastLocator = { href: "OPS/chapter.xhtml", type: "application/xhtml+xml",
      locations: { position: 2, progression: 0.98, totalProgression: 0.5 } };
    const book = { ...states[0].book, manifest: undefined, progress: 0.5, lastLocator };
    const first = await reviewLibraryBackup(archive(false, [{ ...states[0], book }]));
    expect(first.books[0].incoming.progress).toBe(0.5);
    await first.confirm();
    const local = (await db.books.get("first"))!;
    expect(local).toMatchObject({ progress: 0.5, lastLocator });
    const bytes = await makeEpub("backup-book", "Backup Book", true).arrayBuffer();
    await db.resources.update([local.id, "__source__.epub"], { blob: new NodeBlob([bytes]) as unknown as Blob });
    const backup = await createLibraryBackup(scope === "library" ? undefined : local);
    const [entry] = JSON.parse(strFromU8(unzipSync(new Uint8Array(backup.bytes))["backup.json"])).books;
    expect(entry.book).toMatchObject({ progress: 0.5, lastLocator });
    expect(entry.book.manifest).toEqual(local.manifest);
    expect(entry.book).not.toHaveProperty("importRevision");
    expect(entry.book).not.toHaveProperty("restoreRevision");
    expect(JSON.stringify(entry)).not.toContain(local.restoreRevision!);

    const review = await reviewLibraryBackup(new File([backup.bytes], backup.name));
    expect(review.books[0].local?.progress).toBe(0.5);
    expect(review.books[0].incoming.progress).toBe(0.5);
    expect(await db.books.get("first")).toEqual(local);

    // The prior review is no reason to trust an order that differs from the EPUB.
    entry.book.manifest.readingOrder[0].href = "other.xhtml";
    await expect(restoreLibraryBackup(archive(false, [states[1], entry]))).rejects.toThrow(/reading order/);
    expect(await db.books.get("second")).toBeUndefined();
    expect(await db.books.get("first")).toEqual(local);

    await review.confirm();
    const restored = (await db.books.get("first"))!;
    expect(restored).toMatchObject({ progress: 0.5, lastLocator });
    const next = Locator.deserialize(lastLocator)!.copyWithLocations({ progression: 0.4, totalProgression: 0.7 });
    expect(await saveReadingPosition(restored, next, 0.7)).toBe(true);
    expect(await db.books.get("first")).toMatchObject({ progress: 0.7, lastLocator: next.serialize() });
  });

  it("rejects malformed flags for reviewed progress across transfers before changing any book", async () => {
    const { archive, states, expectLocalIntact } = await pair();
    const file = archive(false, [states[0], { ...states[1], reviewedProgress: "true" }]);
    await expect(reviewLibraryBackup(file)).rejects.toThrow(/reviewed progress/i);
    await expect(restoreLibraryBackup(file)).rejects.toThrow(/reviewed progress/i);
    await expectLocalIntact();
  });

  it("rolls back when the reviewed correction depends on a different EPUB reading order", async () => {
    const { archive, states, expectLocalIntact } = await pair();
    const book = states[1].book;
    book.manifest = { ...book.manifest, readingOrder: [{ href: "other.xhtml", type: "application/xhtml+xml" }] };
    book.progress = 0;
    book.lastLocator = { ...book.manifest.readingOrder[0], locations: { position: 1, progression: 0.4, totalProgression: 0 } };
    const review = await reviewLibraryBackup(archive());
    expect(review.books[1].incoming.progress).toBe(0.4);
    await expect(review.confirm()).rejects.toThrow(/reading order/);
    await expectLocalIntact();
  });

  it("warns about edits made before review despite identical totals, without disclosing either note", async () => {
    const { archive, states, note, expectLocalIntact } = await pair();
    const saved = { ...note, note: "Private earlier text" };
    const review = await reviewLibraryBackup(archive(false, [{ ...states[0], annotations: [saved] }]));
    const [copy] = review.books;
    expect(copy.local?.notes).toBe(copy.incoming.notes);
    expect(copy.notebookChanges).toEqual({ changed: 1, removed: 0 });
    expect(JSON.stringify(copy)).not.toContain(note.note);
    expect(JSON.stringify(copy)).not.toContain(saved.note);
    await expectLocalIntact();
    await db.annotations.update(note.id, { note: "Edit during review" });
    await expect(review.confirm()).rejects.toThrow(/library changed/i);
    expect((await db.annotations.get(note.id))?.note).toBe("Edit during review");
  });

  it("counts changed highlights and removed bookmarks separately from incoming additions", async () => {
    const { archive, states, note } = await pair();
    const highlight = { ...note, id: "highlight", type: "highlight" as const, color: "green" as const };
    const bookmark = { ...note, id: "bookmark", type: "bookmark" as const, note: undefined };
    await db.annotations.bulkAdd([highlight, bookmark]);
    const annotations = [{ ...bookmark, id: "other" }, { ...highlight, color: "pink" }, { ...note, tags: ["study"] }];
    const review = await reviewLibraryBackup(archive(false, [{ ...states[0], annotations }]));
    expect(review.books[0].notebookChanges).toEqual({ changed: 2, removed: 1 });
    expect(await review.confirm()).toBe(1);
    expect(await db.annotations.get(bookmark.id)).toBeUndefined();
    expect(await db.annotations.get(highlight.id)).toMatchObject({ color: "pink" });
    expect(await db.annotations.get(note.id)).toMatchObject({ tags: ["study"] });
  });

  it("recognizes portable entries after reimport, but detects a different position", async () => {
    const { archive, states, note } = await pair();
    await db.annotations.update(note.id, { sourceId: "origin" });
    const { href, type, locations } = note.locator;
    const incoming = {
      ...note, sourceId: "origin", id: "other-device", tags: [], createdAt: 30, updatedAt: 50,
      locator: { locations, type, href },
    };
    const preview = () => reviewLibraryBackup(archive(false, [{ ...states[0], annotations: [incoming] }]));
    expect((await preview()).books[0].notebookChanges).toBeUndefined();
    incoming.locator.locations = { progression: 0.5 };
    expect((await preview()).books[0].notebookChanges).toEqual({ changed: 1, removed: 0 });
  });

  it("warns when a backup rolls the same reading session back from 42 minutes to two", async () => {
    const { archive, states } = await pair();
    const minute = 60_000;
    const snapshot = (minutes: number) => ({
      id: "local-session", bookId: "first", startedAt: 1, endedAt: 1 + minutes * minute,
      activeMs: minutes * minute, activeSpans: [[1, 1 + minutes * minute]] as [number, number][],
      startProgress: 0.5, endProgress: 0.5,
    });
    await db.sessions.put(snapshot(42));
    const review = await reviewLibraryBackup(archive(false, [{ ...states[0], sessions: [snapshot(2)] }]));
    const [copy] = review.books;
    expect(copy.local?.sessions).toBe(copy.incoming.sessions);
    expect(copy.sessionChanges).toEqual({ changed: 1, removed: 0 });
    expect(JSON.stringify(copy)).not.toContain("local-session");
    expect(await db.sessions.get("local-session")).toEqual(snapshot(42));
    await db.sessions.put(snapshot(43));
    await expect(review.confirm()).rejects.toThrow(/library changed/i);
    expect(await db.sessions.get("local-session")).toEqual(snapshot(43));
  });

  it("compares session spans and progress by ID, ignoring row order and additions", async () => {
    const { archive, states } = await pair();
    const legacy = (await db.sessions.get("local-session"))!;
    const visible = { ...legacy, id: "visible", endedAt: 100, activeMs: 10, activeSpans: [[1, 11]] as [number, number][] };
    const extra = { ...legacy, id: "new" };
    await db.sessions.add(visible);
    const preview = async (sessions: typeof legacy[]) =>
      (await reviewLibraryBackup(archive(false, [{ ...states[0], sessions }]))).books[0].sessionChanges;
    expect(await preview([visible, extra, legacy])).toBeUndefined();
    expect(await preview([{ ...visible, activeSpans: [[2, 12]] }, extra])).toEqual({ changed: 1, removed: 1 });
    expect(await preview([{ ...legacy, startProgress: 0.1 }, { ...visible, endProgress: 1 }]))
      .toEqual({ changed: 2, removed: 0 });
    expect(await preview([visible, { ...legacy, activeMs: 0 }])).toEqual({ changed: 1, removed: 0 });
  });

  it("reviews additions and replacements without writing, then restores only those books", async () => {
    const { archive, states, note, expectLocalIntact } = await pair();
    const unrelated = { ...states[0].book, id: "another", title: "Unrelated Book" };
    await db.books.put(unrelated);
    using changed = vi.spyOn(storage, "notifyLibraryChange");
    const review = await reviewLibraryBackup(archive(false, [
      states[0], { ...states[1], annotations: [{ ...note, id: "incoming", bookId: "second" }] },
    ]));
    expect(review.books).toEqual([
      {
        id: "first",
        local: { title: "Backup Book", progress: 0.73, annotations: 1, notes: 1, sessions: 1 },
        sourceWarning: "unknown",
        settingChanges: [{ setting: "Theme", from: "night", to: "paper" }],
        notebookChanges: { changed: 0, removed: 1 },
        sessionChanges: { changed: 0, removed: 1 },
        incoming: { title: "Backup Book", progress: 0.11, annotations: 0, notes: 0, sessions: 0 },
      },
      {
        id: "second", local: undefined,
        incoming: { title: "Second Book", progress: 0.11, annotations: 1, notes: 1, sessions: 0 },
      },
    ]);
    await expectLocalIntact();
    expect(changed).not.toHaveBeenCalled();
    await updateBook(unrelated, { progress: 0.65 });
    expect(await review.confirm()).toBe(2);
    expect(changed).toHaveBeenCalledOnce();
    expect(await db.books.get(unrelated.id)).toEqual({ ...unrelated, progress: 0.65 });
    expect(await db.annotations.get("incoming")).toMatchObject({ bookId: "second", note: note.note });
    await expect(review.confirm()).rejects.toThrow(/library changed/i);
    expect(changed).toHaveBeenCalledOnce();
  });

  it("warns about compressed EPUB files without comparing them and keeps a different local EPUB on request", async () => {
    const { archive, expectLocalIntact } = await pair();
    const key: [string, string] = ["first", "__source__.epub"];
    const file = archive();
    const files = unzipSync(new Uint8Array(await file.arrayBuffer()));
    const original = await makeEpub("backup-book", "Backup Book", true).arrayBuffer();
    await db.resources.update(key, { blob: new NodeBlob([original]) as unknown as Blob });
    const compressed = await reviewLibraryBackup(file);
    expect(compressed.books[0].sourceWarning).toBe("unknown");
    expect(compressed.books[1].sourceWarning).toBeUndefined();
    const stored = zipSync(files, { level: 0, extra: { 42: strToU8("extra") } });
    const review = await reviewLibraryBackup(new File([new Uint8Array(stored)], "pair.zip"));
    expect(review.books[0].sourceWarning).toBe("different");
    expect(review.books[1].sourceWarning).toBeUndefined();
    await expectLocalIntact();
    expect(await review.confirm("missing")).toBe(1);
    expect(await (await db.resources.get(key))?.blob.arrayBuffer()).toEqual(original);
    expect(await db.books.get("second")).toBeDefined();
  });

  it("adds the missing book and its reading data without changing a matching copy edited after review", async () => {
    const { archive, states, note } = await pair();
    const incoming = { ...note, id: "saved-note", bookId: "second", note: "Recover this note" };
    const session = { id: "saved-session", bookId: "second", startedAt: 1, endedAt: 2, startProgress: 0, endProgress: 0.11 };
    const review = await reviewLibraryBackup(archive(false, [
      states[0], { ...states[1], book: { ...states[1].book, manuallyFinished: true }, annotations: [incoming], sessions: [session] },
    ]));
    await db.books.put({ ...(await db.books.get("first"))!, progress: 0.81, manuallyFinished: true });
    await db.annotations.update(note.id, { note: "Still editing" });
    const localCopy = () => Promise.all([
      db.books.get("first"), db.preferences.get("first"),
      db.annotations.where("bookId").equals("first").toArray(),
      db.sessions.where("bookId").equals("first").toArray(),
      db.resources.where("bookId").equals("first").toArray(),
    ]);
    const before = await localCopy();
    using changed = vi.spyOn(storage, "notifyLibraryChange");
    expect(await review.confirm("missing")).toBe(1);
    expect(changed).toHaveBeenCalledOnce();
    expect(await localCopy()).toEqual(before);
    expect(await db.books.get("second")).toMatchObject({
      title: "Second Book", progress: 0.11, manuallyFinished: true, restoreRevision: expect.any(String),
    });
    expect(await db.annotations.get(incoming.id)).toMatchObject(incoming);
    expect(await db.sessions.get(session.id)).toEqual(session);
    expect(await db.preferences.get("second")).toMatchObject({ theme: "paper" });
    expect(await db.resources.get(["second", "__source__.epub"])).toBeDefined();
  });

  it("never adds a book that was present during review, even if removed before confirming", async () => {
    const { archive } = await pair();
    const review = await reviewLibraryBackup(archive());
    await storage.removeBook((await db.books.get("first"))!);
    expect(await review.confirm("missing")).toBe(1);
    expect(await db.books.toCollection().primaryKeys()).toEqual(["second"]);
    expect(await db.resources.where("bookId").equals("first").count()).toBe(0);
    expect(await db.preferences.get("first")).toBeUndefined();
  });

  it("aborts if a missing book was added by another tab", async () => {
    const { archive, states } = await pair();
    const review = await reviewLibraryBackup(archive());
    const concurrent = { ...states[1].book, progress: 0.95 };
    await db.books.add(concurrent);
    using changed = vi.spyOn(storage, "notifyLibraryChange");
    await expect(review.confirm("missing")).rejects.toThrow(/library changed/i);
    expect(changed).not.toHaveBeenCalled();
    expect(await db.books.get("second")).toEqual(concurrent);
    expect(await db.preferences.get("second")).toBeUndefined();
  });

  it("rechecks global note ownership and protects orphaned resources before adding books", async () => {
    const { archive, states, note, expectLocalIntact } = await pair();
    const incoming = { ...note, id: "taken", bookId: "second" };
    const review = await reviewLibraryBackup(archive(false, [states[0], { ...states[1], annotations: [incoming] }]));
    await db.annotations.put({ ...note, id: incoming.id });
    await expect(review.confirm("missing")).rejects.toThrow(/another local book/);
    expect(await db.annotations.get(incoming.id)).toMatchObject({ bookId: "first" });
    await db.annotations.delete(incoming.id);
    const orphan = { ...(await db.resources.get(["first", "local-only"]))!, bookId: "second" };
    await db.resources.add(orphan);
    await expect(review.confirm("missing")).rejects.toThrow(/resources have no matching book/);
    expect(await db.resources.get(["second", orphan.path])).toEqual(orphan);
    await expectLocalIntact();
  });

  it("validates the whole backup and rolls back an addition if a later, kept EPUB is invalid", async () => {
    const { archive, states, expectLocalIntact } = await pair();
    states[0].book.title = "Wrong title";
    const review = await reviewLibraryBackup(archive(false, [states[1], states[0]]));
    using changed = vi.spyOn(storage, "notifyLibraryChange");
    await expect(review.confirm("missing")).rejects.toThrow(/title does not match/);
    expect(changed).not.toHaveBeenCalled();
    await expectLocalIntact();
    expect(await db.resources.where("bookId").equals("second").count()).toBe(0);
    expect(await db.preferences.get("second")).toBeUndefined();
  });

  it("rejects ambiguous book, ZIP, annotation and session identities", async () => {
    const { archive, states, note, expectLocalIntact } = await pair();
    await expect(reviewLibraryBackup(archive(false, [states[0], states[0]]))).rejects.toThrow(/duplicate book/);
    const session = await db.sessions.get("local-session");
    for (const entries of [{ annotations: [note, note] }, { sessions: [session, session] }]) {
      await expect(reviewLibraryBackup(archive(false, [{ ...states[0], ...entries }]))).rejects.toThrow(/duplicate/);
    }
    const mismatch = { ...states[1], annotations: [note] };
    await expect(reviewLibraryBackup(archive(false, [mismatch]))).rejects.toThrow(/invalid identity/);
    // Change the second central-directory name to a duplicate of the first.
    const zip = Buffer.from(zipSync({ "backup.json": strToU8("{}"), "backup.jso2": strToU8("{}") }));
    zip.write("backup.json", zip.lastIndexOf("backup.jso2"));
    await expect(reviewLibraryBackup(new File([new Uint8Array(zip)], "duplicate.zip"))).rejects.toThrow(/duplicate ZIP/);
    await expectLocalIntact();
  });

  it("rejects ownership conflicts before review and under the confirmation lock", async () => {
    const { archive, states, note, expectLocalIntact } = await pair();
    const session = await db.sessions.get("local-session");
    for (const entries of [
      { annotations: [{ ...note, bookId: "second" }] },
      { sessions: [{ ...session, bookId: "second" }] },
    ]) {
      const file = archive(false, [states[0], { ...states[1], ...entries }]);
      await expect(reviewLibraryBackup(file)).rejects.toThrow(/another local book/);
    }
    const incoming = { ...note, id: "taken-later", bookId: "second" };
    const review = await reviewLibraryBackup(archive(false, [{ ...states[1], annotations: [incoming] }]));
    await db.annotations.put({ ...incoming, bookId: "other" });
    await expect(review.confirm()).rejects.toThrow(/another local book/);
    expect(await db.annotations.get(incoming.id)).toMatchObject({ bookId: "other" });
    await expectLocalIntact();
  });

  it.each(["note", "session", "preferences", "progress", "addition", "deletion"] as const)(
    "preserves a concurrent %s change and rejects the stale review",
    async (change) => {
      const { archive, states } = await pair();
      const second = { ...states[1].book, title: "Another local copy" };
      if (change === "deletion") await db.books.put(second);
      const review = await reviewLibraryBackup(archive());
      // In-place edits deliberately keep the same counts and timestamps.
      await ({
        note: () => db.annotations.update("local-note", { note: "Edited in another tab" }),
        session: () => db.sessions.update("local-session", { endProgress: 0.75 }),
        preferences: () => db.preferences.update("first", { theme: "sepia" }),
        progress: () => updateBook(states[0].book, { progress: 0.4 }),
        addition: () => db.books.put(second),
        deletion: () => db.books.delete("second"),
      })[change]();

      using changed = vi.spyOn(storage, "notifyLibraryChange");
      await expect(review.confirm()).rejects.toThrow(/library changed/i);
      expect(changed).not.toHaveBeenCalled();
      expect(await db.annotations.get("local-note")).toMatchObject({
        note: change === "note" ? "Edited in another tab" : "Keep my newer notes",
      });
      expect(await db.sessions.get("local-session")).toMatchObject({ endProgress: change === "session" ? 0.75 : 0.73 });
      expect(await db.preferences.get("first")).toMatchObject({ theme: change === "preferences" ? "sepia" : "night" });
      expect(await db.books.get("first")).toMatchObject({ progress: change === "progress" ? 0.4 : 0.73 });
      expect(await db.books.get("second")).toEqual(change === "addition" ? second : undefined);
    },
  );

  it("reviews and restores an old archive containing a blank title", async () => {
    const { archive, states } = await pair(false, makeEpub("second-book", ""));
    states[1].book.title = "  ";
    const review = await reviewLibraryBackup(archive());
    expect(review.books[1].incoming.title).toBe("Untitled book");
    expect(await review.confirm()).toBe(2);
    expect(await db.books.get("second")).toMatchObject({ title: "Untitled book", progress: 0.11 });
  });

  it("rejects missing and non-string titles and rolls back a blank title with conflicting EPUB metadata", async () => {
    const { archive, states, expectLocalIntact } = await pair();
    for (const title of [undefined, null, 7]) {
      const invalid = { ...states[1], book: { ...states[1].book, title } };
      await expect(reviewLibraryBackup(archive(false, [states[0], invalid]))).rejects.toThrow(/no title/);
    }
    states[1].book.title = "";
    const review = await reviewLibraryBackup(archive());
    await expect(review.confirm()).rejects.toThrow(/title does not match/);
    await expectLocalIntact();
  });

  it("rolls back if an EPUB does not match the title that was reviewed", async () => {
    const { archive, states, expectLocalIntact } = await pair();
    states[1].book.title = "False title";
    const review = await reviewLibraryBackup(archive());
    await expect(review.confirm()).rejects.toThrow(/title does not match/);
    await expectLocalIntact();
  });

  it("rolls back all books when a same-title EPUB has different bytes from its saved digest", async () => {
    const { archive, states, expectLocalIntact } = await pair(false, makeEpub("", "Second Book", true));
    const original = await importEpub(makeEpub("", "Second Book"));
    states[1].book.manifest = original.book.manifest;
    const review = await reviewLibraryBackup(archive());
    await expect(review.confirm()).rejects.toThrow(/content does not match/);
    await expectLocalIntact();
  });

  it("rejects swapped same-title EPUBs even with valid ZIP checksums", async () => {
    const { archive, states, expectLocalIntact } = await pair(false, makeEpub("second-edition"));
    const files = unzipSync(new Uint8Array(await archive().arrayBuffer()));
    const [a, b] = states.map(state => state.source);
    [files[a], files[b]] = [files[b], files[a]];
    const swapped = new File([new Uint8Array(zipSync(files))], "swapped.zip");
    await expect(restoreLibraryBackup(swapped)).rejects.toThrow(/^The EPUB identifier does not match its backup entry\. Nothing was restored\.$/);
    await expectLocalIntact();
  });

  it.each(["all", "missing"] as const)("rolls back %s restore on a later edition mismatch and accepts a clean retry", async mode => {
    const identifier = crypto.randomUUID();
    const { archive, states, note, expectLocalIntact } = await pair(false, makeEpub(identifier));
    const incoming = { ...note, id: "edition-note", bookId: "second", note: "Second edition only" };
    const second = { ...states[1], annotations: [incoming] };
    // In missing-only mode the mismatched entry is the book we would keep.
    const books = mode === "all" ? [states[0], second] : [second, states[0]];
    const clean = archive(false, books);
    const files = unzipSync(new Uint8Array(await clean.arrayBuffer()));
    files[books[1].source] = files[books[0].source];
    const review = await reviewLibraryBackup(new File([new Uint8Array(zipSync(files))], "mismatch.zip"));
    using changed = vi.spyOn(storage, "notifyLibraryChange");
    await expect(review.confirm(mode)).rejects.toThrow(/identifier does not match/);
    expect(changed).not.toHaveBeenCalled();
    await expectLocalIntact();
    expect(await db.annotations.get(incoming.id)).toBeUndefined();
    expect(await db.resources.where("bookId").equals("second").count()).toBe(0);
    expect(await db.preferences.get("second")).toBeUndefined();

    const retry = await reviewLibraryBackup(clean);
    expect(await retry.confirm(mode)).toBe(mode === "all" ? 2 : 1);
    expect(changed).toHaveBeenCalledOnce();
    expect(await db.books.get("first")).toMatchObject({ progress: mode === "all" ? 0.11 : 0.73 });
    expect(await db.books.get("second")).toMatchObject({ progress: 0.11, manifest: { metadata: { identifier } } });
    expect(await db.annotations.get(incoming.id)).toMatchObject(incoming);
  });

  it("rejects conflicting publication UUIDs", async () => {
    const { archive, states, expectLocalIntact } = await pair(false, makeEpub(crypto.randomUUID()));
    states[1].book.manifest.metadata.identifier = crypto.randomUUID();
    await expect(restoreLibraryBackup(archive())).rejects.toThrow(/identifier does not match/);
    await expectLocalIntact();
  });

  it("keeps the current library when the second EPUB cannot be imported", async () => {
    const { archive, expectLocalIntact } = await pair();
    using changed = vi.spyOn(storage, "notifyLibraryChange");
    await expect(restoreLibraryBackup(archive(true))).rejects.toThrow(/missing.*container.xml/i);
    expect(changed).not.toHaveBeenCalled();
    await expectLocalIntact();
  });

  it("rolls back the first book when the second lacks a required chapter despite valid checksums", async () => {
    const { archive, states, expectLocalIntact } = await pair(false, makeEpub("second-book", "Second Book", true));
    const healthy = archive();
    const files = unzipSync(new Uint8Array(await healthy.arrayBuffer()));
    const source = states[1].source;
    const second = unzipSync(files[source]);
    // Keep the opening chapter and recompute both ZIPs' checksums.
    delete second["OPS/chapter.xhtml"];
    files[source] = zipSync(second);
    const broken = new File([new Uint8Array(zipSync(files))], "pair.zip");
    const message = /Second Book.*missing.*chapter 2.*OPS\/chapter\.xhtml.*try/i;
    using changed = vi.spyOn(storage, "notifyLibraryChange");
    const review = await reviewLibraryBackup(broken);
    await expect(review.confirm()).rejects.toThrow(message);
    await expectLocalIntact();
    await expect(restoreLibraryBackup(broken)).rejects.toThrow(message);
    await expectLocalIntact();
    expect(changed).not.toHaveBeenCalled();

    const retry = await reviewLibraryBackup(healthy);
    expect(await retry.confirm()).toBe(2);
    expect(await db.books.get("first")).toMatchObject({ progress: 0.11 });
    expect(await db.resources.get(["second", "OPS/chapter.xhtml"])).toBeDefined();
    expect(changed).toHaveBeenCalledOnce();
  });

  it("rolls back earlier books if an IndexedDB write fails on the second", async () => {
    const { archive, expectLocalIntact } = await pair();
    using changed = vi.spyOn(storage, "notifyLibraryChange");
    const failSecond = (key: unknown) => { if (key === "second") throw new Error("simulated write failure"); };
    db.books.hook("creating", failSecond);
    try {
      const review = await reviewLibraryBackup(archive());
      await expect(review.confirm()).rejects.toThrow("simulated write failure");
    } finally {
      db.books.hook("creating").unsubscribe(failSecond);
    }
    expect(changed).not.toHaveBeenCalled();
    await expectLocalIntact();
  });

  it("restores both books on success and replaces the backed-up book's local state", async () => {
    const { archive } = await pair();
    using changed = vi.spyOn(storage, "notifyLibraryChange").mockImplementation(() => {
      expect(Dexie.currentTransaction).toBeNull();
    });
    expect(await restoreLibraryBackup(archive())).toBe(2);
    expect(changed.mock.calls).toEqual([[]]);
    expect(await db.books.get("first")).toMatchObject({ progress: 0.11 });
    expect(await db.books.get("second")).toMatchObject({ title: "Second Book", progress: 0.11 });
    expect(await db.annotations.count()).toBe(0);
    expect(await db.preferences.get("first")).toMatchObject({ theme: "paper" });
    expect(await db.sessions.count()).toBe(0);
    expect(await db.resources.get(["first", "local-only"])).toBeUndefined();
    expect(await db.resources.get(["second", "__source__.epub"])).toBeDefined();
  });

  it("regenerates local revisions on restore and keeps both out of the exported manifest", async () => {
    const { archive, states } = await pair();
    await restoreLibraryBackup(archive());
    const restored = await db.books.get("first");
    expect(restored?.restoreRevision).toEqual(expect.any(String));
    expect(restored?.restoreRevision).not.toBe("");
    expect(restored?.importRevision).toEqual(expect.any(String));
    expect(restored?.importRevision).not.toBe(states[0].book.importRevision);

    // Match the existing round-trip fixture: Fake IndexedDB clones a Node Blob.
    for (const [id, epub] of [["first", makeEpub()], ["second", makeEpub("second-book", "Second Book")]] as const) {
      await db.resources.update([id, "__source__.epub"], {
        blob: new NodeBlob([await epub.arrayBuffer()]) as unknown as Blob,
      });
    }
    const backup = await createLibraryBackup();
    const manifest = JSON.parse(strFromU8(unzipSync(new Uint8Array(backup.bytes))["backup.json"]));
    const exported = manifest.books.find((state: { book: { id: string } }) => state.book.id === "first");
    expect(exported?.book).toMatchObject({ id: "first", progress: 0.11 });
    expect(exported.book).not.toHaveProperty("restoreRevision");
    expect(exported.book).not.toHaveProperty("importRevision");
  });

  it("ignores local turn ordering during review and discards foreign timestamps on restore", async () => {
    const { archive, states } = await pair();
    const book = { ...states[0].book, lastTurnAt: Number.MAX_SAFE_INTEGER };
    const review = await reviewLibraryBackup(archive(false, [{ ...states[0], book }]));
    await db.books.put({ ...(await db.books.get(book.id))!, lastTurnAt: Date.now() });
    expect(await review.confirm()).toBe(1);
    expect(await db.books.get(book.id)).not.toHaveProperty("lastTurnAt");
  });

  it("discards queued reader writes for a replaced book", async () => {
    const { archive } = await pair();
    const oldBook = (await db.books.get("first"))!;
    const oldNote = (await db.annotations.get("local-note"))!;
    const oldSettings = (await db.preferences.get("first"))!;
    const oldSession = (await db.sessions.get("local-session"))!;
    await restoreLibraryBackup(archive());

    await saveReaderChange(oldBook, "sessions", () => db.sessions.put(oldSession));
    await saveReaderChange(oldBook, "books", (book) => db.books.put({ ...book, progress: 0.73 }));
    expect(await db.sessions.get(oldSession.id)).toBeUndefined();
    const restored = (await db.books.get("first"))!;
    expect(restored.progress).toBe(0.11);
    const newNote = { ...oldNote, note: "Restored reader's note" };
    await saveReaderChange(restored, "annotations", () => db.annotations.put(newNote));
    await saveReaderChange(oldBook, "preferences", () => db.preferences.put(oldSettings));
    await saveReaderChange(oldBook, "annotations", () => db.annotations.bulkPut([oldNote]));
    await saveReaderChange(oldBook, "annotations", () => db.annotations.delete(oldNote.id));
    expect(await db.preferences.get("first")).toMatchObject({ theme: "paper" });
    expect(await db.annotations.get(oldNote.id)).toEqual(newNote);

    await saveReaderChange(restored, "books", (book) => db.books.put({ ...book, progress: 0.15 }));
    expect((await db.books.get("first"))?.progress).toBe(0.15);
  });

  it("does not mark a restored book as newly opened when Readium reports its existing position", async () => {
    const { archive } = await pair();
    await restoreLibraryBackup(archive());
    const locator = Locator.deserialize({
      href: "OPS/chapter.xhtml",
      type: "application/xhtml+xml",
      locations: { position: 1, progression: 0.25, totalProgression: 0.11 },
    })!;
    const lastOpenedAt = 1234567890000;
    const book = { ...(await db.books.get("first"))!, lastOpenedAt, lastLocator: locator.serialize() };
    await db.books.put(book);
    const changed = vi.fn();
    vi.stubGlobal("BroadcastChannel", class {
      postMessage = changed;
      close() {}
    });
    const puts = vi.spyOn(db.books, "put");

    try {
      expect(await saveReadingPosition(book, locator, 0.11)).toBe(false);
      expect(puts).not.toHaveBeenCalled();
      expect(changed).not.toHaveBeenCalled();
      expect(await db.books.get("first")).toEqual(book);

      const next = locator.copyWithLocations({ progression: 0.5 });
      expect(await saveReadingPosition(book, next, 0.11)).toBe(true);
      expect(await db.books.get("first")).toMatchObject({ lastLocator: next.serialize() });
      expect((await db.books.get("first"))?.lastOpenedAt).toBeGreaterThan(lastOpenedAt);
      expect(puts).toHaveBeenCalledOnce();
      expect(changed).toHaveBeenCalledExactlyOnceWith({ bookId: "first", at: expect.any(Number) });
    } finally {
      puts.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("corrects legacy chapter-start progress without changing the restored opening time", async () => {
    const { archive } = await pair();
    await restoreLibraryBackup(archive());
    const locator = Locator.deserialize({
      href: "OPS/two.xhtml",
      type: "application/xhtml+xml",
      locations: { position: 2, progression: 0.25, totalProgression: 0.5 },
    })!;
    const book = {
      ...(await db.books.get("first"))!,
      lastOpenedAt: 1234567890000,
      lastLocator: locator.serialize(),
      progress: 0.5,
    };
    await db.books.put(book);

    expect(await saveReadingPosition(book, locator, 0.625)).toBe(true);
    expect(await db.books.get("first")).toEqual({ ...book, progress: 0.625 });
    expect(await saveReadingPosition(book, locator, 0.625)).toBe(false);
  });

  it("stays silent if the enclosing transaction rolls back after restore", async () => {
    const { archive, expectLocalIntact } = await pair();
    using changed = vi.spyOn(storage, "notifyLibraryChange");
    await expect(db.transaction("rw", db.tables, async () => {
      await restoreLibraryBackup(archive());
      throw new Error("cancel outer transaction");
    })).rejects.toThrow("cancel outer transaction");
    expect(changed).not.toHaveBeenCalled();
    await expectLocalIntact();
  });

  it("returns zero without sending a change for an empty archive", async () => {
    const manifest = JSON.stringify({ format: "better-epub-backup", version: 1, books: [] });
    const ByteArray = zipSync({}).constructor as Uint8ArrayConstructor;
    const bytes = zipSync({ "backup.json": new ByteArray(Buffer.from(manifest)) });
    using changed = vi.spyOn(storage, "notifyLibraryChange");
    expect(await restoreLibraryBackup(new File([bytes.slice().buffer as ArrayBuffer], "empty.zip"))).toBe(0);
    expect(changed).not.toHaveBeenCalled();
  });

  it("rejects files that are not Better ePub backups", async () => {
    const invalid = zipSync({ "other.json": strToU8("{}") });
    const file = new File([invalid.slice().buffer as ArrayBuffer], "invalid.zip");
    await expect(restoreLibraryBackup(file)).rejects.toThrow("not a Better ePub library backup");
  });
});
