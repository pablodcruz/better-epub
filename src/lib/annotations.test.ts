import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { createAnnotationArchive, createAnnotationDownloads, createAnnotationExport, importAnnotations } from "./annotations";
import { db, saveImportedAnnotations } from "./db";
import type { AnnotationRecord, BookRecord } from "./types";

const annotations: AnnotationRecord[] = [{
  id: "highlight-1",
  bookId: "book-1",
  type: "note",
  locator: {
    href: "chapter.xhtml",
    type: "application/xhtml+xml",
    locations: { progression: 0.5, totalProgression: 0.25 },
  },
  quote: "A useful passage",
  note: "Remember this idea.",
  color: "yellow",
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
  tags: ["research", "chapter-one"],
}];

const book = {
  id: "book-1",
  title: "A Better Book",
  author: "Ada Reader",
  manifest: {
    metadata: { identifier: "urn:isbn:123" },
    readingOrder: [{ href: "chapter.xhtml", type: "application/xhtml+xml" }],
  },
} as BookRecord;

describe("annotation exports", () => {
  it("creates a parseable JSON backup with the full locator", () => {
    const exported = createAnnotationExport({ title: "A Better Book", author: "Ada Reader" }, annotations, "json");
    const parsed = JSON.parse(exported.content);
    expect(exported).toMatchObject({ name: "a-better-book-annotations.json", type: "application/json" });
    expect(parsed.book).toEqual({ title: book.title, author: book.author });
    expect(parsed.annotations[0]).toMatchObject({
      quote: "A useful passage",
      note: "Remember this idea.",
      locator: { locations: { progression: 0.5, totalProgression: 0.25 } },
    });
  });

  it("creates a readable Markdown notebook", () => {
    const exported = createAnnotationExport({ title: "A Better Book", author: "Ada Reader" }, annotations, "markdown");
    expect(exported).toMatchObject({ name: "a-better-book-annotations.md", type: "text/markdown" });
    expect(exported.content).toContain("# A Better Book\n\nAda Reader");
    expect(exported.content).toContain("> A useful passage");
    expect(exported.content).toContain("Remember this idea.");
    expect(exported.content).toContain("Tags: `research`, `chapter-one`");
  });

  it("keeps imported tags separate and literal on a single Markdown line", async () => {
    const tags = [
      "Washington, D.C.", "café  中文 🌿", "[read](https://example.org) **bold** <img> &amp;",
      "`edge`", "two``inside", "before\r\n\n## Heading", "```",
    ];
    const file = new File([JSON.stringify({ annotations: [{ ...annotations[0], tags }] })], "annotations.json");
    const imported = await importAnnotations(file, book);
    const { content } = createAnnotationExport(book, imported, "markdown");
    expect(content.split("\n\n")).toContain(
      "Tags: `Washington, D.C.`, `café  中文 🌿`, `[read](https://example.org) **bold** <img> &amp;`, "
      + "`` `edge` ``, ```two``inside```, `before  ## Heading`, ```` ``` ````",
    );
    expect(imported[0].tags).toEqual(tags);
  });

  it("omits the Markdown tag paragraph when there are no visible tags", () => {
    const [entry] = annotations;
    const markdown = (tags?: string[]) => createAnnotationExport(book, [{ ...entry, tags }], "markdown").content;
    expect(markdown([])).toBe(markdown());
    expect(markdown(["", "  "])).toBe(markdown());
  });

  it("round-trips interoperable EPUB annotation archives", async () => {
    const exported = createAnnotationArchive(book, annotations);
    expect(exported.name).toBe("a-better-book.annotations");
    const imported = await importAnnotations(new File([exported.content], exported.name, { type: exported.type }), book);
    expect(imported).toHaveLength(1);
    expect(imported[0]).toMatchObject({
      bookId: "book-1",
      type: "note",
      quote: "A useful passage",
      note: "Remember this idea.",
      color: "yellow",
      tags: ["research", "chapter-one"],
    });
    expect(imported[0].locator).toMatchObject({ href: "chapter.xhtml", text: { highlight: "A useful passage" } });
  });

  it("keeps unchanged bookmarks quiet across native JSON and archive defaults", async ({ onTestFinished }) => {
    onTestFinished(() => db.delete({ disableAutoOpen: false }));
    await db.books.put(book);
    const bookmark: AnnotationRecord = {
      id: crypto.randomUUID(), bookId: book.id, type: "bookmark", createdAt: 1, updatedAt: 2,
      locator: { ...annotations[0].locator, title: "Opening", text: { highlight: "A line" } },
    };
    const json = createAnnotationExport(book, [bookmark], "json");
    const archive = createAnnotationArchive(book, [bookmark]);
    const load = async (data: typeof json | typeof archive) =>
      saveImportedAnnotations(book, await importAnnotations(new File([data.content], data.name), book));
    await db.annotations.add(bookmark);
    await expect(load(archive)).resolves.toMatchObject({ skipped: 1, differences: [] });
    for (const [first, next] of [[json, archive], [archive, json]]) {
      await db.annotations.clear();
      await expect(load(first)).resolves.toMatchObject({ added: 1, differences: [] });
      await expect(load(next)).resolves.toMatchObject({ skipped: 1, differences: [] });
    }
  });

  it("rejects annotation sets for another publication", async () => {
    const otherBook = { ...book, manifest: { ...book.manifest, metadata: { identifier: "different-book" } } } as BookRecord;
    const exported = createAnnotationArchive(book, annotations);
    await expect(importAnnotations(new File([exported.content], exported.name, { type: exported.type }), otherBook))
      .rejects.toThrow("different EPUB");
  });
});

describe("Markdown bookmark destinations", () => {
  const [chapter] = book.manifest.readingOrder;
  const next = { ...chapter, href: "chapter.xhtml2" };
  const readingOrder = [chapter, next];
  const bookmark: AnnotationRecord = {
    id: "mark", bookId: book.id, type: "bookmark", locator: chapter, createdAt: 1, updatedAt: 1,
  };

  it("distinguishes same-chapter bookmarks with a stale total and keeps other notebook text intact", async () => {
    const manifest = { ...book.manifest, readingOrder, toc: [{ ...chapter, title: "Earlier title" }] };
    const locator = { ...chapter, title: "The crossing", locations: { position: 1, progression: 0, totalProgression: 0 } };
    const entries: AnnotationRecord[] = [
      { ...bookmark, locator },
      { ...bookmark, id: "later", locator: { ...locator, locations: { ...locator.locations, progression: 0.25 } },
        quote: "First line\nSecond line", note: "Come back", tags: ["river"] },
      { ...bookmark, id: "passage", type: "highlight", quote: "The view", tags: ["scenery", "chapter-one"] },
      annotations[0],
    ];
    const before = structuredClone(entries);
    const [download] = createAnnotationDownloads({ ...book, manifest, progress: 0.9 }, entries, "markdown");
    const date = new Date(bookmark.createdAt).toLocaleString();
    expect(await download.text()).toBe([
      `# A Better Book\n\nAda Reader\n\n## Bookmark\n\nThe crossing · 0%\n\n_${date}_`,
      `## Bookmark\n\nThe crossing · 12.5%\n\n> First line\n> Second line\n\nCome back\n\nTags: \`river\`\n\n_${date}_`,
      `## Highlight\n\n> The view\n\nTags: \`scenery\`, \`chapter-one\`\n\n_${date}_`,
      "## Note\n\n> A useful passage\n\nRemember this idea.\n\nTags: `research`, `chapter-one`"
        + `\n\n_${new Date(annotations[0].createdAt).toLocaleString()}_`,
    ].join("\n\n---\n\n"));
    expect(entries).toEqual(before);
  });

  it("uses exact nested sections, chapter numbers and only known percentages for imported bookmarks", async () => {
    const toc = [{ ...chapter, title: "Similar path", children: [
      { href: "chapter.xhtml2#first", title: "Section A" },
      { href: "chapter.xhtml2#later", title: "Section B" },
    ] }];
    const publication = { ...book, manifest: { ...book.manifest, readingOrder, toc } };
    const items = [
      { source: "chapter.xhtml2#later", meta: { totalProgression: 0.82 } },
      { source: "chapter.xhtml2" },
      { source: "chapter.xhtml2", selector: [{ type: "FragmentSelector", value: "#first" }], meta: { progression: 0.1 } },
      { source: "chapter.xhtml3", meta: { position: 1, progression: 0, totalProgression: null } },
    ].map(target => ({ motivation: "bookmarking", target }));
    const file = new File([JSON.stringify({ type: "AnnotationSet", items })], "notes.json");
    const imported = await importAnnotations(file, publication);
    const { content } = createAnnotationExport(publication, imported, "markdown");
    expect(content.split("## Bookmark\n\n").slice(1).map(entry => entry.split("\n")[0]))
      .toEqual(["Section B · 82%", "Chapter 2", "Section A · 55%", "Unknown chapter"]);
    expect(content).not.toMatch(/xhtml|Similar path/);
  });

  it("keeps imported or publication titles on one literal Markdown line", () => {
    const title = "1. [link](https://example.org)\r\n## **bold** `code` <tag> | ~~gone~~ &amp;";
    const manifest = { ...book.manifest, readingOrder: [{ ...chapter, title }] };
    const { content } = createAnnotationExport({ ...book, manifest }, [bookmark], "markdown");
    expect(content).toContain("1\\. \\[link\\](https\\://example.org) \\#\\# \\*\\*bold\\*\\* \\`code\\` \\<tag\\> \\| \\~\\~gone\\~\\~ \\&amp;");
  });

  it("keeps readable entries when the manifest or a saved locator is unavailable", () => {
    const broken = { ...chapter, locations: { progression: { toString: null } } };
    const titled = { ...chapter, title: "Opening", locations: { totalProgression: 0.12345 } };
    const entries = [{ ...bookmark, locator: broken, note: "Keep this" }, { ...bookmark, id: "next", locator: titled }];
    const { content } = createAnnotationExport({ title: book.title, author: book.author }, entries, "markdown");
    expect(content).toContain("## Bookmark\n\nUnknown chapter\n\nKeep this");
    expect(content).toContain("## Bookmark\n\nOpening · 12.3%");
    expect(content).not.toContain("xhtml");
  });
});

describe.each(["json", "annotations"])("AnnotationSet import from .%s", format => {
  function file(items: unknown) {
    const json = JSON.stringify({ type: "AnnotationSet", items });
    if (format === "json") return new File([json], "notes.json");
    const archive = zipSync({ "annotations.json": new Uint8Array(strToU8(json)) });
    return new File([new Uint8Array(archive)], "notes.annotations");
  }

  const first = { motivation: "commenting", target: { source: "chapter.xhtml" }, body: { value: "Private first note" } };

  it("keeps local notes intact and imports both ID-less notes once after fixing the second source", async ({ onTestFinished }) => {
    onTestFinished(() => db.delete({ disableAutoOpen: false }));
    await db.books.put(book);
    await db.annotations.bulkPut(annotations);
    const load = async (input: File) => saveImportedAnnotations(book, await importAnnotations(input, book));
    const second = { motivation: "commenting", target: {}, body: { value: "Private second note" } };
    const result = load(file([first, second]));
    await expect(result).rejects.toThrow(/entry 2.*location.*Nothing was imported\./i);
    await expect(result).rejects.not.toThrow("Private");
    expect(await db.annotations.toArray()).toEqual(annotations);

    const corrected = file([first, { ...second, target: { source: "chapter.xhtml#second" } }]);
    await expect(load(corrected)).resolves.toMatchObject({ added: 2, skipped: 0 });
    await expect(load(corrected)).resolves.toMatchObject({ added: 0, skipped: 2 });
    const saved = await db.annotations.toArray();
    expect(saved).toContainEqual(annotations[0]);
    expect(saved.map(row => row.note).sort()).toEqual([first.body.value, second.body.value, annotations[0].note].sort());
  });

  it("requires an items array but accepts an empty one", async () => {
    for (const items of [undefined, null, {}, "Private"]) {
      await expect(importAnnotations(file(items), book)).rejects.toThrow(/items.*Nothing was imported\./i);
    }
    await expect(importAnnotations(file([]), book)).resolves.toEqual([]);
  });

  it("reports the unreadable entry without disclosing its contents", async () => {
    for (const bad of [
      null, "Private", [], {}, { target: null }, { target: "Private" }, { target: [] },
      { target: { source: 42 } }, { target: { source: ["Private"] } }, { target: { source: " \t" } },
      { target: { source: "#Private" } },
      // Readium cannot convert this progression to a number.
      { target: { source: "Private.xhtml", meta: { progression: { toString: null } } } },
    ]) {
      const result = importAnnotations(file([first, first, bad]), book);
      await expect(result).rejects.toThrow(/entry 3.*invalid.*Nothing was imported\./i);
      await expect(result).rejects.not.toThrow("Private");
    }
  });

  it("retains a long source, selectors and metadata from another tool", async () => {
    const source = "part/".repeat(410) + "chapter.xhtml";
    const target = {
      source,
      selector: [
        { type: "FragmentSelector", value: "#section" },
        { type: "TextQuoteSelector", exact: "quote", prefix: "before", suffix: "after" },
      ],
      meta: { progression: 0.4, position: 2 },
    };
    const [entry] = await importAnnotations(file([{ ...first, target }]), book);
    expect(entry.locator).toMatchObject({
      href: source,
      locations: { fragments: ["section"], progression: 0.4, position: 2 },
      text: { highlight: "quote", before: "before", after: "after" },
    });
  });
});

describe("annotation archive integrity", () => {
  const json = JSON.stringify({
    type: "AnnotationSet",
    items: [{ id: "entry", motivation: "commenting", target: { source: "chapter.xhtml" }, body: { value: "Private gold" } }],
  });
  const files = { "annotations.json": new Uint8Array(strToU8(json)) };
  const file = (bytes: Uint8Array) => new File([new Uint8Array(bytes)], "notes.annotations");
  const damage = /damaged.*nothing was imported.*try/i;

  it("keeps local notes and lets a clean retry add the original text after a one-bit DEFLATE error", async ({ onTestFinished }) => {
    onTestFinished(() => db.delete());
    await db.books.put(book);
    await db.annotations.bulkPut(annotations);
    const load = async (bytes: Uint8Array) => saveImportedAnnotations(book, await importAnnotations(file(bytes), book));
    const clean = zipSync(files, { level: 6 });
    const broken = Buffer.from(clean);
    const directory = broken.readUInt32LE(broken.length - 6);
    // This bit in the compressed fixture changes one letter but leaves valid JSON and the same entry ID.
    broken[directory - 7] ^= 64;
    expect(strFromU8(unzipSync(broken)["annotations.json"])).toBe(json.replace("gold", "geld"));
    const result = load(broken);
    await expect(result).rejects.toThrow(damage);
    await expect(result).rejects.not.toThrow("Private");
    expect(await db.annotations.toArray()).toEqual(annotations);
    await expect(load(clean)).resolves.toMatchObject({ added: 1, skipped: 0 });
    await expect(load(clean)).resolves.toMatchObject({ added: 0, skipped: 1 });
    expect(await db.annotations.toArray()).toContainEqual(expect.objectContaining({ sourceId: "entry", note: "Private gold" }));
  });

  it.each([0, 6] as const)("checks the target's central CRC and size in a level %i archive with other files and comments", async level => {
    const zip = Buffer.from(zipSync({ "cover.txt": new Uint8Array(strToU8("cover")), ...files }, {
      level, comment: "entry comment", extra: { 42: strToU8("extra") },
    }));
    const target = zip.lastIndexOf("annotations.json") - 46;
    const comment = Buffer.from("PK\x05\x06 inside an archive comment");
    zip.writeUInt16LE(comment.length, zip.length - 2);
    const archive = () => file(Buffer.concat([zip, comment]));
    await expect(importAnnotations(archive(), book)).resolves.toMatchObject([{ note: "Private gold" }]);
    for (const field of [16, 20, 24]) { // CRC, compressed size, expanded size
      const value = zip.readUInt32LE(target + field);
      zip.writeUInt32LE(value + 1, target + field);
      await expect(importAnnotations(archive(), book)).rejects.toThrow(damage);
      zip.writeUInt32LE(value, target + field);
    }
  });

  it("rejects duplicate targets, truncated archives and invalid compressed data before reading notes", async () => {
    const duplicate = Buffer.from(zipSync({ ...files, "annotations.jso2": files["annotations.json"] }));
    duplicate.write("annotations.json", duplicate.lastIndexOf("annotations.jso2"));
    await expect(importAnnotations(file(duplicate), book)).rejects.toThrow(/duplicate.*nothing was imported.*try/i);
    const zip = zipSync(files);
    await expect(importAnnotations(file(zip.subarray(0, -1)), book)).rejects.toThrow(damage);
    zip[30 + "annotations.json".length] |= 6; // Reserved DEFLATE block type.
    await expect(importAnnotations(file(zip), book)).rejects.toThrow(damage);
  });
});

describe("notebook import fidelity and size limits", () => {
  const limit = 10 * 1024 * 1024;

  it.for(["native JSON", "AnnotationSet JSON", ".annotations"])(
    "rejects invalid UTF-8 in %s without saving earlier notes or blocking an intact retry", async (format, { onTestFinished }) => {
      onTestFinished(() => db.delete({ disableAutoOpen: false }));
      await db.open();
      await db.books.put(book);
      await db.annotations.bulkPut(annotations);
      const rows = ["First 📚 \ufffd", "Private Café"].map((note, i) => ({ ...annotations[0], id: "entry-" + i, note }));
      const data = format === "native JSON" ? { annotations: rows } : {
        type: "AnnotationSet",
        items: rows.map(({ id, locator, note }) => ({
          id, motivation: "commenting", target: { source: locator.href }, body: { value: note },
        })),
      };
      const clean = new Uint8Array(strToU8("\ufeff" + JSON.stringify(data)));
      const load = async (bytes: Uint8Array) => {
        const file = format === ".annotations"
          ? new File([new Uint8Array(zipSync({ "annotations.json": bytes }, { level: 6 }))], "notes.annotations")
          : new File([new Uint8Array(bytes)], "notes.json");
        return saveImportedAnnotations(book, await importAnnotations(file, book));
      };

      // Drop the lead byte of é before compression so the ZIP's CRC still matches.
      const result = load(clean.filter(byte => byte !== 0xc3));
      await expect(result).rejects.toThrow(/UTF-8.*nothing was imported.*try/i);
      await expect(result).rejects.not.toThrow("Private");
      expect(await db.annotations.toArray()).toEqual(annotations);
      await expect(load(clean)).resolves.toMatchObject({ added: 2, skipped: 0 });
      await expect(load(clean)).resolves.toMatchObject({ added: 0, skipped: 2 });
      const saved = await db.annotations.toArray();
      for (const { id, note } of rows) expect(saved).toContainEqual(expect.objectContaining({ sourceId: id, note }));
    },
  );

  async function expandedSize(file: File) {
    if (file.name.endsWith(".json")) return file.size;
    return unzipSync(new Uint8Array(await file.arrayBuffer()))["annotations.json"].byteLength;
  }

  it.each(["json", "archive"] as const)("splits %s on complete entries and keeps each part independently portable", async format => {
    // This fits in 10 MiB if counted as JS characters or compressed bytes.
    const note = "📚".repeat(limit / 8);
    const entries = [
      { ...annotations[0], id: crypto.randomUUID(), sourceId: crypto.randomUUID(), note: `  first\n${note}` },
      { ...annotations[0], id: crypto.randomUUID(), sourceId: "private-url", note: `${note}\r\nsecond  ` },
    ];
    const parts = createAnnotationDownloads(book, entries, format);
    expect(parts.map(file => file.name)).toEqual([1, 2].map(index => format === "json"
      ? `a-better-book-annotations-part-${index}-of-2.json`
      : `a-better-book-part-${index}-of-2.annotations`));
    const copy = { ...book, id: "renamed-copy" };
    const otherEdition = {
      ...copy, manifest: { ...copy.manifest, metadata: { ...copy.manifest.metadata, identifier: "urn:isbn:456" } },
    };
    for (const index of [1, 0]) {
      const file = parts[index];
      expect(file.size).toBeLessThanOrEqual(limit);
      const rows = await importAnnotations(file, copy);
      expect(rows).toHaveLength(1);
      expect(rows[0].note).toBe(entries[index].note);
      expect(rows[0].sourceId).toBe(index === 0 ? entries[0].sourceId : entries[1].id);
      expect(rows[0]).toMatchObject({ bookId: copy.id, tags: entries[index].tags, locator: entries[index].locator });
      await expect(importAnnotations(file, { ...copy, title: "Other" })).rejects.toThrow(/different EPUB/);
      await expect(importAnnotations(file, otherEdition)).rejects.toThrow(/different EPUB/);
    }
  });

  it.each(["json", "archive"] as const)("accepts the exact %s limit but offers no partial set if one entry is a byte over", async format => {
    const entry = { ...annotations[0], note: "" };
    const [probe] = createAnnotationDownloads(book, [entry], format);
    const note = "x".repeat(limit - await expandedSize(probe));
    const exact = createAnnotationDownloads(book, [{ ...entry, note }], format);
    expect(exact).toHaveLength(1);
    expect(exact[0].name).toBe(probe.name);
    expect(await expandedSize(exact[0])).toBe(limit);
    expect(createAnnotationDownloads(book, [...annotations, { ...entry, id: "highlight-2", note: note + "x" }], format)).toEqual([]);
  });

  it("rejects an entire JSON notebook and identifies the bad entry without exposing its text", async () => {
    const entry = { ...annotations[0], id: "second", note: "Private notebook text" };
    const { locator } = entry;
    for (const [row, message] of [
      [null, /entry 2.*invalid/i],
      ["not an entry", /entry 2.*invalid/i],
      [[], /entry 2.*invalid/i],
      [{ ...entry, locator: undefined }, /entry 2.*location/i],
      [{ ...entry, locator: { ...locator, href: 42 } }, /entry 2.*location/i],
      [{ ...entry, locator: { ...locator, href: "  " } }, /entry 2.*location/i],
      [{ ...entry, locator: { ...locator, type: "\t" } }, /entry 2.*location/i],
      [{ ...entry, locator: { ...locator, type: false } }, /entry 2.*location/i],
      [{ ...entry, type: undefined }, /entry 2.*type/i],
      [{ ...entry, type: "unknown" }, /entry 2.*type/i],
    ] as const) {
      const file = new File([JSON.stringify({ annotations: [...annotations, row] })], "notes.json");
      const result = importAnnotations(file, book);
      await expect(result).rejects.toThrow(message);
      await expect(result).rejects.not.toThrow(entry.note);
    }
  });

  it("accepts an empty JSON notebook", async () => {
    await expect(importAnnotations(new File(['{"annotations":[]}'], "notes.json"), book)).resolves.toEqual([]);
  });

  it.each(["json", "annotations"])("preserves the entire note in a .%s round trip", async (format) => {
    const note = "  " + "x".repeat(19_999) + "📚\r\n\tCafe\u0301\n  ";
    const records = [{ ...annotations[0], note }];
    const exported = format === "json"
      ? createAnnotationExport(book, records, "json")
      : createAnnotationArchive(book, records);
    const file = new File([exported.content], exported.name, { type: exported.type });
    const [restored] = await importAnnotations(file, book);
    expect(restored.note).toHaveLength(note.length);
    expect(restored.note).toBe(note);
  });

  it.each(["json", "archive"] as const)("keeps the complete quotation and its text anchor through %s", async format => {
    const quote = "x".repeat(19_999) + "📚 last phrase.";
    const text = { before: "a".repeat(1_999) + "📖 ", highlight: quote, after: " next paragraph." };
    const entry = { ...annotations[0], quote, locator: { ...annotations[0].locator, text } };
    const [file] = createAnnotationDownloads(book, [entry], format);
    const [restored] = await importAnnotations(file, book);
    expect(restored.quote).toHaveLength(quote.length);
    expect(restored.quote).toBe(quote);
    expect(restored.locator.text).toEqual(text);
  });

  it.each(["json", "archive"] as const)("keeps the first 50 distinct trimmed tags through %s without shortening them", async format => {
    const prefix = "x".repeat(79) + "📚";
    const first = prefix + "-one";
    const second = prefix + "-two";
    const others = Array.from({ length: 49 }, (_, i) => `tag-${i}`);
    const tags = [`  ${first}  `, "", first, second, ...others];
    const [file] = createAnnotationDownloads(book, [{ ...annotations[0], tags }], format);
    const [restored] = await importAnnotations(file, book);
    expect(restored.tags).toEqual([first, second, ...others.slice(0, 48)]);
  });

  it("rejects files larger than 10 MiB", async () => {
    const file = new File([new Uint8Array(limit + 1)], "oversized.json");
    await expect(importAnnotations(file, book)).rejects.toThrow("limited to 10 MB");
  });

  it("rejects compressed notebooks that expand beyond 10 MiB", async () => {
    const exported = createAnnotationArchive(book, [{ ...annotations[0], note: "x".repeat(limit) }]);
    const file = new File([exported.content], exported.name, { type: exported.type });
    expect(file.size).toBeLessThan(limit);
    await expect(importAnnotations(file, book)).rejects.toThrow("annotation set is too large");
  });
});

describe("notebook publication checks", () => {
  const exports = [
    createAnnotationExport(book, annotations, "json"),
    createAnnotationArchive(book, annotations),
  ];

  for (const exported of exports) {
    const file = new File([exported.content], exported.name, { type: exported.type });

    it(`rejects a different title in ${file.name} even with the same identifier`, async () => {
      await expect(importAnnotations(file, { ...book, title: "A Different Book" }))
        .rejects.toThrow(/different EPUB/);
    });

    it(`rejects a different known author in ${file.name}`, async () => {
      await expect(importAnnotations(file, { ...book, author: "Someone Else" }))
        .rejects.toThrow(/different EPUB/);
    });

    it(`accepts ${file.name} for a renamed copy with minor metadata formatting changes`, async () => {
      const renamed = { ...book, id: "other-file", title: "  A   better\nBook ", author: "ADA  reader" };
      const rows = await importAnnotations(file, renamed);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ bookId: renamed.id, note: annotations[0].note });
      expect(rows[0].id).not.toBe(annotations[0].id);
    });
  }

  it.each(["json", "archive"] as const)("matches %s notebooks across a blank title and its restored copy", async format => {
    const legacy = { ...book, title: "  " };
    const restored = { ...book, title: "Untitled book" };
    const [before] = createAnnotationDownloads(legacy, annotations, format);
    const [after] = createAnnotationDownloads(restored, annotations, format);

    // The unrelated book has the same author and publication identifier.
    await expect(importAnnotations(before, book)).rejects.toThrow(/different EPUB/);
    await expect(importAnnotations(before, restored)).resolves.toMatchObject([{ note: annotations[0].note }]);
    await expect(importAnnotations(after, legacy)).resolves.toMatchObject([{ note: annotations[0].note }]);
    await expect(importAnnotations(after, { ...legacy, author: "Other" })).rejects.toThrow(/different EPUB/);
    expect(legacy.title).toBe("  ");
  });

  it("keeps title and author checks for older JSON without an identifier", async () => {
    for (const metadata of [undefined, { title: book.title, author: "Unknown author" }]) {
      const file = new File([JSON.stringify({ book: metadata, annotations })], "old.json");
      await expect(importAnnotations(file, book)).resolves.toHaveLength(1);
    }
    const legacy = new File([JSON.stringify({ book: { title: book.title, author: book.author }, annotations })], "old.json");
    await expect(importAnnotations(legacy, book)).resolves.toHaveLength(1);
    await expect(importAnnotations(legacy, { ...book, title: "Other" })).rejects.toThrow(/different EPUB/);
    await expect(importAnnotations(legacy, { ...book, author: "Other" })).rejects.toThrow(/different EPUB/);
  });

  it("accepts other tools' creator conventions, but rejects a contradictory publication identifier", async () => {
    const set = (identifier: string) => new File([JSON.stringify({
      type: "AnnotationSet",
      about: { "dc:title": book.title, "dc:creator": ["Reader, Ada"], "dc:identifier": identifier },
      items: [{ target: { source: "chapter.xhtml" } }],
    })], "other.json");
    await expect(importAnnotations(set("urn:isbn:123"), book)).resolves.toHaveLength(1);
    await expect(importAnnotations(set("urn:isbn:456"), book)).rejects.toThrow(/different EPUB/);
  });
});

describe("notebook entry identities", () => {
  it("preserves a UUID across formats and local ID changes", async () => {
    const id = crypto.randomUUID();
    const json = createAnnotationExport(book, [{ ...annotations[0], id }], "json");
    const [first] = await importAnnotations(new File([json.content], json.name), book);
    expect(first.sourceId).toBe(id);
    expect(first.id).not.toBe(id);
    const archive = createAnnotationArchive(book, [first]);
    const [second] = await importAnnotations(new File([archive.content], archive.name), book);
    expect(second.sourceId).toBe(id);
    expect(second.id).not.toBe(first.id);
    const exported = JSON.parse(createAnnotationExport(book, [second], "json").content);
    expect(exported.annotations[0].id).toBe(id);
    expect(exported.annotations[0]).not.toHaveProperty("sourceId");
  });

  it("recognizes an exact legacy replay without combining identical rows or sharing private IDs", async () => {
    const entries = [undefined, undefined, "private-key", "https://example.org/private"].map(id => ({ ...annotations[0], id }));
    const file = new File([JSON.stringify({ annotations: entries })], "legacy.json");
    const imported = await importAnnotations(file, book);
    const keys = imported.map(row => row.sourceId);
    expect(new Set(keys).size).toBe(4);
    expect((await importAnnotations(file, book)).map(row => row.sourceId)).toEqual(keys);
    const json = createAnnotationExport(book, imported, "json");
    const archive = createAnnotationArchive(book, imported);
    for (const exported of [json, archive]) {
      const rows = await importAnnotations(new File([exported.content], exported.name), book);
      expect(rows.map(row => row.sourceId)).toEqual(imported.map(row => row.id));
    }
    expect(json.content).not.toContain("sourceId");
  });
});
