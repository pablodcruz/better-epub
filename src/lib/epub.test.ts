import { Blob as NodeBlob } from "node:buffer";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Link, Locator } from "@readium/shared";
import { strFromU8, unzipSync, zipSync } from "fflate";
import { createLibraryBackup, reviewLibraryBackup } from "./backup";
import { createAnnotationArchive, createAnnotationDownloads, importAnnotations } from "./annotations";
import { db, getAnnotationExportSnapshot, removeBook, saveImportedAnnotations, saveImportedBook, saveReaderChange, updateBook } from "./db";
import { assertSecureImportSupport, importEpub } from "./epub";
import { resolveArchivePath, virtualBookBase, virtualResourceUrl } from "./paths";
import { startReadingSession } from "./reading-session";

function makeEpub(overrides: Record<string, string> = {}, identifier = "book-123") {
  const ByteArray = zipSync({}).constructor as Uint8ArrayConstructor;
  const toBytes = (value: string) => new ByteArray(Buffer.from(value));
  const files: Record<string, Uint8Array> = {
    mimetype: toBytes("application/epub+zip"),
    "META-INF/container.xml": toBytes(`<?xml version="1.0"?>
      <container xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
        <rootfiles><rootfile full-path="OPS/package.opf" media-type="application/oebps-package+xml" /></rootfiles>
      </container>`),
    "OPS/package.opf": toBytes(`<?xml version="1.0"?>
      <package xmlns="http://www.idpf.org/2007/opf" version="3.0">
        <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
          ${identifier && `<dc:identifier>${identifier}</dc:identifier>`}<dc:title>A Small Book</dc:title>
          <dc:creator>Example Author</dc:creator><dc:language>en</dc:language>
        </metadata>
        <manifest>
          <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav" />
          <item id="chapter" href="text/chapter.xhtml" media-type="application/xhtml+xml" />
          <item id="cover" href="images/cover.svg" media-type="image/svg+xml" properties="cover-image" />
        </manifest>
        <spine><itemref idref="chapter" /></spine>
      </package>`),
    "OPS/nav.xhtml": toBytes(`<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol><li><a href="text/chapter.xhtml#start">Opening</a></li></ol></nav></body></html>`),
    "OPS/text/chapter.xhtml": toBytes(`<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>Opening</title></head><body><h1 id="start">Opening</h1><p>Hello reader.</p></body></html>`),
    "OPS/images/cover.svg": toBytes(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 150"><rect width="100" height="150" fill="green" /></svg>`),
  };
  for (const [path, content] of Object.entries(overrides)) files[path] = toBytes(content);
  const zipped = zipSync(files, { level: 0, mtime: new Date(2024, 0, 1) });
  const bytes = zipped.buffer.slice(zipped.byteOffset, zipped.byteOffset + zipped.byteLength) as ArrayBuffer;
  return new File([bytes], "small-book.epub", { type: "application/epub+zip" });
}

// Fake IndexedDB can clone Node blobs, but loses the jsdom Blob contents.
async function importForStorage(file: File) {
  const imported = await importEpub(file);
  const source = imported.resources.find(row => row.path === "__source__.epub")!;
  source.blob = new NodeBlob([await file.arrayBuffer()]) as unknown as Blob;
  return imported;
}

describe("EPUB import", () => {
  beforeEach(async () => {
    await db.delete();
    await db.open();
  });

  it("explains that EPUB import needs HTTPS when Web Crypto is unavailable", () => {
    expect(() => assertSecureImportSupport(undefined)).toThrow(
      "A secure HTTPS connection is required to import EPUB files",
    );
  });

  it("extracts package metadata, reading order, navigation, and cover", async () => {
    const file = makeEpub();
    expect(Object.keys(unzipSync(new Uint8Array(await file.arrayBuffer())))).toContain("META-INF/container.xml");
    const imported = await importEpub(file);
    expect(imported.book.title).toBe("A Small Book");
    expect(imported.book.author).toBe("Example Author");
    expect(imported.book.coverPath).toBe("OPS/images/cover.svg");
    expect(imported.book.manifest.readingOrder[0]?.href).toBe("OPS/text/chapter.xhtml");
    expect(imported.book.manifest.toc[0]).toMatchObject({
      href: "OPS/text/chapter.xhtml#start",
      title: "Opening",
    });
  });

  it.each([
    ['<itemref idref="second" />', /A Small Book.*missing.*chapter 2.*OPS\/text\/Chapter 2\.xhtml.*try/i],
    ['<itemref idref="unknown" linear="yes" />', /A Small Book.*missing.*chapter 2.*unknown.*try/i],
    ["<itemref />", /A Small Book.*missing.*chapter 2.*try/i],
  ] as const)("rejects a missing required chapter after a valid opening (%s)", async (ref, message) => {
    const file = makeEpub({
      "OPS/package.opf": `<package>
        <metadata><title>A Small Book</title></metadata>
        <manifest>
          <item id="opening" href="text/chapter.xhtml" />
          <item id="second" href="text/Chapter%202.xhtml" />
        </manifest>
        <spine><itemref idref="opening" />${ref}</spine>
      </package>`,
    });
    await expect(importEpub(file)).rejects.toThrow(message);
  });

  it("resolves escaped chapter paths and ignores missing optional resources and non-linear chapters", async () => {
    const file = makeEpub({
      "OPS/package.opf": `<package>
        <manifest>
          <item id="chapter" href="text/Chapter%201.xhtml" />
          <item id="extra" href="extra.xhtml" />
          <item id="image" href="image.png" />
        </manifest>
        <spine>
          <itemref idref="chapter" />
          <itemref idref="extra" linear="no" />
          <itemref idref="unknown" linear="no" />
        </spine>
      </package>`,
      "OPS/text/Chapter 1.xhtml": "<html><body>Opening</body></html>",
    });
    const { book } = await importEpub(file);
    expect(book.manifest.readingOrder.map(item => item.href)).toEqual(["OPS/text/Chapter 1.xhtml"]);
  });

  it("keeps escaped filename delimiters distinct from real queries and fragments through restore", async () => {
    const file = makeEpub({
      "OPS/package.opf": `<package>
        <metadata><title>Special Chapters</title></metadata>
        <manifest>
          <item id="nav" href="nav.xhtml" properties="nav" />
          <item id="one" href="Chapter%232.xhtml?edition=1" media-type="application/xhtml+xml" />
          <item id="two" href="Chapter%3F2.xhtml" media-type="application/xhtml+xml" />
        </manifest>
        <spine><itemref idref="one" /><itemref idref="two" /></spine>
      </package>`,
      "OPS/nav.xhtml": `<nav><ol>
        <li><a href="Chapter%232.xhtml#start">First</a></li>
        <li><a href="Chapter%3f2.xhtml?edition=1#start">Second</a></li>
      </ol></nav>`,
      "OPS/Chapter#2.xhtml": "<html><body>First</body></html>",
      "OPS/Chapter?2.xhtml": "<html><body>Second</body></html>",
    });
    const { book, resources } = await importForStorage(file);
    const hrefs = ["OPS/Chapter%232.xhtml", "OPS/Chapter%3F2.xhtml"];
    expect(book.manifest.readingOrder.map(link => link.href)).toEqual(hrefs);
    expect(book.manifest.toc.map(link => link.href)).toEqual(hrefs.map(href => `${href}#start`));
    expect(book.manifest.resources.map(link => link.href)).toEqual(["OPS/nav.xhtml"]);
    await saveImportedBook(book, resources);
    const backup = await createLibraryBackup();
    await removeBook(book);
    const review = await reviewLibraryBackup(new File([backup.bytes], backup.name));
    expect(await review.confirm()).toBe(1);
    const restored = (await db.books.get(book.id))!;
    expect(restored.manifest.readingOrder).toEqual(book.manifest.readingOrder);
    for (const [index, path] of ["OPS/Chapter#2.xhtml", "OPS/Chapter?2.xhtml"].entries()) {
      const link = Link.deserialize(restored.manifest.readingOrder[index])!;
      expect(link.toURL(virtualBookBase(book.id))).toBe(virtualResourceUrl(book.id, path));
      expect(await db.resources.get([book.id, path])).toBeDefined();
    }
  });

  it("keeps a readable backup source when a launched file is replaced on disk", async () => {
    const file = makeEpub();
    const original = await file.arrayBuffer();
    const read = vi.spyOn(file, "arrayBuffer");
    const diskSlice = file.slice(0, file.size, file.type);
    vi.spyOn(file, "slice").mockReturnValue(diskSlice);

    const imported = await importEpub(file);
    const replaced = new DOMException("File changed", "NotReadableError");
    read.mockRejectedValue(replaced);
    vi.spyOn(diskSlice, "arrayBuffer").mockRejectedValue(replaced);

    const source = imported.resources.find(row => row.path === "__source__.epub")!;
    expect(source.blob).toMatchObject({ type: "application/epub+zip", size: file.size });
    expect(await source.blob.arrayBuffer()).toEqual(original);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("stores the complete book in the local database", async () => {
    const imported = await importEpub(makeEpub());
    await saveImportedBook(imported.book, imported.resources);
    expect(await db.books.get(imported.book.id)).toMatchObject({ title: "A Small Book" });
    expect(await db.resources.get([imported.book.id, "OPS/text/chapter.xhtml"])).toBeDefined();
  });

  it.each(["", "   "])("recognizes the same EPUB with a missing or blank ID (%j) by its bytes", async identifier => {
    const chapter = "OPS/text/chapter.xhtml";
    const file = makeEpub({ [chapter]: "<html><body>River</body></html>" }, identifier);
    const other = makeEpub({ [chapter]: "<html><body>Ocean</body></html>" }, identifier);
    expect(other.size).toBe(file.size);
    const original = await importForStorage(file);
    const repeat = await importForStorage(file);
    const { book } = original;
    expect(repeat.book.id).toBe(book.id);
    expect(repeat.book.importRevision).not.toBe(book.importRevision);
    await saveImportedBook(book, original.resources);
    await updateBook(book, { progress: 0.65 });
    expect(await saveImportedBook(repeat.book, repeat.resources)).toBe(false);
    expect(await db.books.count()).toBe(1);
    expect((await db.books.get(book.id))?.progress).toBe(0.65);

    const exported = createAnnotationArchive(book, [{
      id: "mark", type: "bookmark", bookId: book.id, createdAt: 1, updatedAt: 1,
      locator: { href: chapter, type: "application/xhtml+xml" },
    }]);
    const notes = new File([exported.content], exported.name);
    const renamed = await importEpub(new File([file], "renamed.epub"));
    await expect(importAnnotations(notes, renamed.book)).resolves.toMatchObject([{ type: "bookmark" }]);
    const different = await importEpub(other);
    expect(different.book.id).not.toBe(book.id);
    await expect(importAnnotations(notes, different.book)).rejects.toThrow(/different EPUB/);
  });

  it.each([
    ["embedded", "edition-A", "edition-a"],
    ["generated", "", ""],
  ])("keeps JSON notes with their edition using the %s publication ID", async (_, firstId, otherId) => {
    const chapter = "OPS/text/chapter.xhtml";
    const file = makeEpub({ [chapter]: "<html><body>River</body></html>" }, firstId);
    const other = makeEpub({ [chapter]: "<html><body>Ocean</body></html>" }, otherId);
    expect(other.size).toBe(file.size);
    const { book } = await importEpub(file);
    const [notes] = createAnnotationDownloads(book, [{
      id: "note", type: "note", note: "Private note", bookId: book.id, createdAt: 1, updatedAt: 1,
      locator: { href: chapter, type: "application/xhtml+xml" },
    }], "json");
    const different = await importEpub(other);
    await saveImportedBook(different.book, different.resources);
    const load = async () => saveImportedAnnotations(different.book, await importAnnotations(notes, different.book));
    await expect(load()).rejects.toThrow(/different EPUB.*open the matching EPUB/i);
    expect(await db.annotations.count()).toBe(0);

    const renamed = await importEpub(new File([file], "renamed.epub"));
    await expect(importAnnotations(notes, renamed.book)).resolves.toMatchObject([
      { bookId: renamed.book.id, note: "Private note" },
    ]);
    expect(JSON.parse(await notes.text()).book).toEqual({
      title: book.title, author: book.author, identifier: book.manifest.metadata.identifier,
    });
  });

  it("restores the exact locator, highlight, and preferences after closing the database", async () => {
    const imported = await importEpub(makeEpub());
    await saveImportedBook(imported.book, imported.resources);
    const locator = Locator.deserialize({
      href: "OPS/text/chapter.xhtml",
      type: "application/xhtml+xml",
      locations: {
        fragments: ["start"],
        progression: 0.673421,
        totalProgression: 0.314159,
        position: 42,
      },
      text: {
        before: "A few words before",
        highlight: "Hello reader.",
        after: "A few words after",
      },
    });
    expect(locator).toBeDefined();
    const serialized = locator!.serialize();
    await updateBook(imported.book, { lastLocator: serialized, progress: 0.314159 });
    await db.annotations.put({
      id: "highlight-1",
      bookId: imported.book.id,
      type: "highlight",
      locator: serialized,
      quote: "Hello reader.",
      color: "yellow",
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
    });
    await db.preferences.put({
      bookId: imported.book.id,
      flow: "scrolled",
      theme: "night",
      fontFamily: "Inter, system-ui, sans-serif",
      fontSize: 125,
      lineHeight: 1.8,
      letterSpacing: 0.04,
      wordSpacing: 0.1,
      pageGutter: 32,
      columnCount: 2,
      textAlign: "justify",
      reduceMotion: false,
      screenReaderMode: false,
      readingRuler: false,
    });

    db.close();
    await db.open();

    const restoredBook = await db.books.get(imported.book.id);
    const restoredHighlight = await db.annotations.get("highlight-1");
    const restoredPreferences = await db.preferences.get(imported.book.id);
    expect(restoredBook?.lastLocator).toEqual(serialized);
    expect(restoredBook?.progress).toBe(0.314159);
    expect(restoredHighlight).toMatchObject({ quote: "Hello reader.", locator: serialized });
    expect(restoredPreferences).toMatchObject({ flow: "scrolled", theme: "night", columnCount: 2 });
  });

  it("keeps reading state, annotations, and preferences when the same EPUB is refreshed", async () => {
    const firstImport = await importForStorage(makeEpub());
    await saveImportedBook(firstImport.book, firstImport.resources);
    const locator = Locator.deserialize({
      href: "OPS/text/chapter.xhtml",
      type: "application/xhtml+xml",
      locations: { progression: 0.75, totalProgression: 0.6, position: 7 },
    })!;
    await updateBook(firstImport.book, { lastLocator: locator.serialize(), progress: 0.6, lastOpenedAt: 321 });
    await db.annotations.put({
      id: "note-1",
      bookId: firstImport.book.id,
      type: "note",
      locator: locator.serialize(),
      quote: "Hello reader.",
      note: "Keep this thought.",
      createdAt: 1,
      updatedAt: 1,
    });
    const preferences = await db.preferences.get(firstImport.book.id);
    await db.preferences.put({ ...preferences!, theme: "sepia", fontSize: 135 });

    const refreshedImport = await importForStorage(makeEpub());
    await saveImportedBook(refreshedImport.book, refreshedImport.resources);

    expect(await db.books.get(firstImport.book.id)).toMatchObject({
      importRevision: firstImport.book.importRevision,
      progress: 0.6,
      lastOpenedAt: 321,
      lastLocator: locator.serialize(),
    });
    expect(await db.annotations.get("note-1")).toMatchObject({ note: "Keep this thought." });
    expect(await db.preferences.get(firstImport.book.id)).toMatchObject({ theme: "sepia", fontSize: 135 });
  });

  it("protects notes and original bytes when even the title, identifier, filename and size match", async () => {
    const a = makeEpub({ "OPS/text/chapter.xhtml": "<html><body>River</body></html>" });
    const b = makeEpub({ "OPS/text/chapter.xhtml": "<html><body>Ocean</body></html>" });
    const first = await importForStorage(a);
    const next = await importForStorage(b);
    const id = first.book.id;
    expect(next.book).toMatchObject({ id, title: first.book.title, size: first.book.size });
    await saveImportedBook(first.book, first.resources);
    await db.annotations.put({ id: "citation", bookId: id, type: "note", note: "River",
      locator: { href: "OPS/text/chapter.xhtml", type: "application/xhtml+xml" }, createdAt: 1, updatedAt: 1 });
    await expect(saveImportedBook(next.book, next.resources)).rejects.toThrow(/rename/i);
    expect(await db.books.get(id)).toEqual(first.book);
    expect((await db.annotations.get("citation"))?.note).toBe("River");
    const stored = await db.resources.get([id, "__source__.epub"]);
    expect(await stored!.blob.arrayBuffer()).toEqual(await a.arrayBuffer());
  });

  it("compares same-size EPUB files beyond the first chunk without exposing either chapter", async () => {
    const chunk = 1024 * 1024;
    const chapter = "OPS/text/chapter.xhtml";
    const edition = (text: string) => importForStorage(makeEpub({
      "OPS/nav.xhtml": `<html xmlns="http://www.w3.org/1999/xhtml"><body><!--${"x".repeat(chunk)}--></body></html>`,
      [chapter]: `<html><body>${text}</body></html>`,
    }));
    const river = await edition("River");
    const ocean = await edition("Ocean");
    const { id, title, size } = river.book;
    expect(ocean.book).toMatchObject({ id, title, size });
    expect(size).toBeGreaterThan(chunk);
    const prefix = async (copy: typeof river) => Buffer.from(await copy.resources.find(
      row => row.path === "__source__.epub",
    )!.blob.slice(0, chunk).arrayBuffer());
    expect((await prefix(river)).equals(await prefix(ocean))).toBe(true);
    await saveImportedBook(river.book, river.resources);
    const backup = await createLibraryBackup(river.book);
    const file = new File([backup.bytes], backup.name);
    const identical = await reviewLibraryBackup(file);
    expect(identical.books[0].sourceWarning).toBeUndefined();

    await removeBook(river.book);
    await saveImportedBook(ocean.book, ocean.resources);
    const review = await reviewLibraryBackup(file);
    expect(review.books[0]).toEqual({ ...identical.books[0], sourceWarning: "different" });
    expect(JSON.stringify(review.books)).not.toMatch(/River|Ocean|chapter.xhtml/);
    expect(await db.books.get(id)).toEqual(ocean.book);
    expect(await review.confirm()).toBe(1);
    expect(await db.books.get(id)).toMatchObject({ id, title, size, restoreRevision: expect.any(String) });
  });

  it("rejects a stale comparison if only the local EPUB changed", async () => {
    const { book, resources } = await importForStorage(makeEpub());
    await saveImportedBook(book, resources);
    const backup = await createLibraryBackup();
    const review = await reviewLibraryBackup(new File([backup.bytes], backup.name));
    expect(review.books[0].sourceWarning).toBeUndefined();
    const key: [string, string] = [book.id, "__source__.epub"];
    await db.resources.update(key, { blob: new NodeBlob(["A later copy"]) as unknown as Blob });
    await expect(review.confirm()).rejects.toThrow(/library changed/i);
    expect(await (await db.resources.get(key))?.blob.text()).toBe("A later copy");
  });

  it("warns when the local EPUB cannot be read and still allows recovery", async () => {
    const { book, resources } = await importForStorage(makeEpub());
    await saveImportedBook(book, resources);
    const backup = await createLibraryBackup();
    const file = new File([backup.bytes], backup.name);
    {
      using read = vi.spyOn(NodeBlob.prototype, "slice").mockImplementation(() => { throw new Error("private error"); });
      const review = await reviewLibraryBackup(file);
      expect(read).toHaveBeenCalled();
      expect(review.books[0].sourceWarning).toBe("unknown");
      expect(JSON.stringify(review.books)).not.toContain("private error");
    }
    await db.resources.delete([book.id, "__source__.epub"]);
    const review = await reviewLibraryBackup(file);
    expect(review.books[0].sourceWarning).toBe("unknown");
    expect(await review.confirm()).toBe(1);
    expect(await db.resources.get([book.id, "__source__.epub"])).toBeDefined();
  });

  it.each(["Ocean", "River"])("protects a same-millisecond reimport of %s from an old River reader", async text => {
    using clock = vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
    const chapter = "OPS/text/chapter.xhtml";
    const load = (body: string) => importForStorage(makeEpub({ [chapter]: `<html><body>${body}</body></html>` }));
    const first = await load("River");
    const old = first.book;
    await saveImportedBook(old, first.resources);
    const onStale = vi.fn();
    const session = startReadingSession(old, onStale);
    const locator = Locator.deserialize({ href: chapter, type: "application/xhtml+xml", locations: { progression: 0.5 } })!;
    expect(await removeBook(old)).toBe("removed");
    const { book, resources } = await load(text);
    expect(book).toEqual({ ...old, importRevision: expect.any(String) });
    expect(book.importRevision).not.toBe(old.importRevision);
    await saveImportedBook(book, resources);

    // No notifications reached the old tab. Its queued turn and history,
    // bookmark, appearance change, export and removal all target the old copy.
    clock.mockReturnValue(Date.now() + 6_000);
    session.positionChanged(locator);
    await session.finish();
    expect(onStale).toHaveBeenCalled();
    const mark = { id: "mark", bookId: old.id, type: "bookmark" as const, locator: locator.serialize(), createdAt: 1, updatedAt: 1 };
    expect(await saveReaderChange(old, "annotations", () => db.annotations.put(mark))).toBe(false);
    expect(await saveReaderChange(old, "preferences", () => db.preferences.update(old.id, { theme: "night" }))).toBe(false);
    expect(await getAnnotationExportSnapshot(old)).toBeUndefined();
    expect(await removeBook(old)).toBe("replaced");
    expect(await db.books.get(book.id)).toEqual(book);
    const backup = await createLibraryBackup();
    const [state] = JSON.parse(strFromU8(unzipSync(new Uint8Array(backup.bytes))["backup.json"])).books;
    expect(state).toMatchObject({ book: { progress: 0 }, preferences: { theme: "paper" }, annotations: [], sessions: [] });
    expect(state.book).not.toHaveProperty("importRevision");

    // This is a genuinely fresh import. Its initial layout is writable.
    const fresh = startReadingSession(book);
    expect(fresh.positionChanged(locator, "layout")).toBe(true);
    await fresh.finish();
    expect(await saveReaderChange(book, "annotations", () => db.annotations.put(mark))).toBe(true);
    expect(await getAnnotationExportSnapshot(book)).toMatchObject({ book: { progress: 0.5 }, annotations: [mark] });
  });

  it("keeps the local record when the original cannot be read or is missing", async () => {
    const { book, resources } = await importForStorage(makeEpub());
    await saveImportedBook(book, resources);
    const incoming = { ...book, title: "Changed" };
    {
      using read = vi.spyOn(NodeBlob.prototype, "slice").mockImplementation(() => { throw new Error("unreadable"); });
      await expect(saveImportedBook(incoming, resources)).rejects.toThrow(/rename/i);
      expect(read).toHaveBeenCalled();
    }
    await db.resources.delete([book.id, "__source__.epub"]);
    await expect(saveImportedBook(incoming, resources)).rejects.toThrow(/rename/i);
    expect(await db.books.get(book.id)).toEqual(book);
    expect(await db.resources.get([book.id, "__source__.epub"])).toBeUndefined();
  });

  it("accepts only one of two concurrent imports with the same ID and different sources", async () => {
    const files = ["A", "B"].map(text => makeEpub({ "OPS/tail.txt": text }));
    const imports = await Promise.all(files.map(importForStorage));
    const outcomes = await Promise.allSettled(imports.map(({ book, resources }) => saveImportedBook(book, resources)));
    expect(outcomes.map(result => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    const winner = outcomes.findIndex(result => result.status === "fulfilled");
    const source = await db.resources.get([imports[winner].book.id, "__source__.epub"]);
    expect(await source!.blob.arrayBuffer()).toEqual(await files[winner].arrayBuffer());
    expect(await db.books.count()).toBe(1);
  });

  it.each(["chapter.xhtml", "Chapter%232.xhtml"])("parses an EPUB 2 NCX table of contents for %s", async name => {
    const epub2 = makeEpub({
      "OPS/package.opf": `<?xml version="1.0"?>
        <package xmlns="http://www.idpf.org/2007/opf" version="2.0">
          <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
            <dc:identifier>legacy-123</dc:identifier><dc:title>A Legacy Book</dc:title>
          </metadata>
          <manifest>
            <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml" />
            <item id="chapter" href="text/${name}" media-type="application/xhtml+xml" />
          </manifest>
          <spine toc="ncx"><itemref idref="chapter" /></spine>
        </package>`,
      "OPS/toc.ncx": `<?xml version="1.0"?>
        <ncx xmlns="http://www.daisy.org/z3986/2005/ncx/">
          <navMap><navPoint id="one"><navLabel><text>Legacy opening</text></navLabel>
          <content src="text/${name}#start" /></navPoint></navMap>
        </ncx>`,
      "OPS/text/Chapter#2.xhtml": "<html><body>Opening</body></html>",
    });
    const imported = await importEpub(epub2);
    expect(imported.book.manifest.toc[0]).toMatchObject({
      href: `OPS/text/${name}#start`,
      title: "Legacy opening",
    });
  });

  it("rejects XML entities", async () => {
    const unsafe = makeEpub({
      "META-INF/container.xml": `<?xml version="1.0"?><!DOCTYPE x [<!ENTITY example "unsafe">]><container><rootfiles><rootfile full-path="OPS/package.opf" /></rootfiles></container>`,
    });
    await expect(importEpub(unsafe)).rejects.toThrow("Unsafe XML entities");
  });

  it("rejects remote publication resources", async () => {
    const unsafe = makeEpub({
      "OPS/package.opf": `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Remote Book</dc:title></metadata><manifest><item id="chapter" href="https://example.com/chapter.xhtml" media-type="application/xhtml+xml" /></manifest><spine><itemref idref="chapter" /></spine></package>`,
    });
    await expect(importEpub(unsafe)).rejects.toThrow("Remote EPUB resources are disabled");
  });

  it("rejects protocol-relative and absolute publication paths", () => {
    expect(() => resolveArchivePath("OPS/package.opf", "//example.com/chapter.xhtml"))
      .toThrow("Remote EPUB resources are disabled");
    expect(() => resolveArchivePath("OPS/package.opf", "/chapter.xhtml"))
      .toThrow("Absolute EPUB resource paths are disabled");
    expect(() => resolveArchivePath("OPS/package.opf", "https%3A//example.com/one.xhtml?x#y"))
      .toThrow("Remote EPUB resources are disabled");
    expect(() => resolveArchivePath("OPS/package.opf", "%2Fchapter.xhtml"))
      .toThrow("Absolute EPUB resource paths are disabled");
    expect(() => resolveArchivePath("OPS/package.opf", "%2E%2E/%2E%2E/chapter.xhtml"))
      .toThrow("unsafe path");
  });

  it("rejects colliding normalized archive paths before parsing", async () => {
    const unsafe = makeEpub({
      "OPS/chapters/../duplicate.xhtml": "<html />",
      "OPS/duplicate.xhtml": "<html />",
    });
    await expect(importEpub(unsafe)).rejects.toThrow("duplicate resource path");
  });

  it("stores sanitized reading markup while preserving the original EPUB backup", async () => {
    const activeMarkup = `<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>Unsafe</title><script>parent.document.body.textContent = "owned"</script></head><body onload="steal()"><p>Readable text.</p><iframe srcdoc="&lt;script&gt;steal()&lt;/script&gt;"></iframe></body></html>`;
    const imported = await importEpub(makeEpub({ "OPS/text/chapter.xhtml": activeMarkup }));
    const chapter = imported.resources.find((resource) => resource.path === "OPS/text/chapter.xhtml");
    const source = imported.resources.find((resource) => resource.path === "__source__.epub");

    expect(await chapter?.blob.text()).toContain("Readable text.");
    expect(await chapter?.blob.text()).not.toMatch(/<script|<iframe|\sonload=/i);
    const original = unzipSync(new Uint8Array(await source!.blob.arrayBuffer()));
    expect(new TextDecoder().decode(original["OPS/text/chapter.xhtml"])).toContain("parent.document");
  });
});
