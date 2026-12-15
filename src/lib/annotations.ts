import type { AnnotationRecord, BookRecord } from "./types";
import { Locator } from "@readium/shared";
import { zipSync } from "fflate";
import { isAnnotationType, isReadableLocator, readAnnotationLocator } from "./annotation-validation";
import { bookTitleOrFallback } from "./epub";
import { decodeUtf8 } from "./import-text";
import { bookmarkLocation } from "./readium";
import { unzipChecked } from "./zip-integrity";

const GENERATOR = "https://better-epub.rweb.site/";
const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const MAX_ANNOTATION_BYTES = 10 * 1024 * 1024;

export type AnnotationExportFormat = "markdown" | "json";

// Carry Better ePub IDs across devices, without copying a third-party
// identifier (which may be a private URL) into a shared notebook.
function exportId(id: string, sourceId?: string) {
  return sourceId && UUID.test(sourceId) ? sourceId : id;
}

function markdownBookmarkLocation(manifest: BookRecord["manifest"] | undefined, annotation: AnnotationRecord) {
  const { title, percentage } = bookmarkLocation(manifest, readAnnotationLocator(annotation.locator));
  // A publication or imported notebook can supply Markdown, HTML or even
  // multiple lines in a title. Keep it a single line of literal text.
  const label = title.replace(/\s+/g, " ")
    .replace(/[\\`*_[\]<>#|~&@$]|:(?=\/\/)|(?<=\bwww)\./gi, "\\$&")
    .replace(/^(\d*)([-+.)])/, "$1\\$2");
  return percentage ? `${label} · ${percentage}` : label;
}

function markdownTag(tag: string) {
  // Imported tags can contain commas and Markdown. Give each one a literal
  // code span, padding its edges so backticks never merge with the delimiter.
  const text = tag.replace(/\r\n|[\r\n\u2028\u2029]/g, " ");
  let width = 1;
  for (const [run] of text.matchAll(/`+/g)) width = Math.max(width, run.length + 1);
  const delimiter = "`".repeat(width);
  const pad = /^[ `]|[ `]$/.test(text) ? " " : "";
  return `${delimiter}${pad}${text}${pad}${delimiter}`;
}

export function createAnnotationExport(
  book: Pick<BookRecord, "title" | "author"> & { manifest?: BookRecord["manifest"] },
  annotations: AnnotationRecord[],
  format: AnnotationExportFormat,
) {
  const title = bookTitleOrFallback(book.title);
  const safeName = safeBookName(title);
  if (format === "json") {
    const metadata = { title, author: book.author, identifier: book.manifest?.metadata.identifier };
    // Older libraries can still use a generated UUID until a backup is restored.
    const generator = metadata.identifier && UUID.test(metadata.identifier) ? GENERATOR : undefined;
    const entries = annotations.map(({ sourceId, ...entry }) => ({ ...entry, id: exportId(entry.id, sourceId) }));
    return {
      name: `${safeName}-annotations.json`,
      content: JSON.stringify({ book: metadata, generator, annotations: entries }, null, 2),
      type: "application/json",
    };
  }
  const body = annotations.map((annotation) => {
    const heading = `## ${annotation.type[0].toUpperCase()}${annotation.type.slice(1)}`;
    const location = annotation.type === "bookmark" ? `\n\n${markdownBookmarkLocation(book.manifest, annotation)}` : "";
    const quote = annotation.quote ? `\n\n> ${annotation.quote.replaceAll("\n", "\n> ")}` : "";
    const note = annotation.note ? `\n\n${annotation.note}` : "";
    const labels = annotation.tags?.filter(tag => tag.trim()).map(markdownTag).join(", ");
    const tags = labels ? `\n\nTags: ${labels}` : "";
    return `${heading}${location}${quote}${note}${tags}\n\n_${new Date(annotation.createdAt).toLocaleString()}_`;
  }).join("\n\n---\n\n");
  return {
    name: `${safeName}-annotations.md`,
    content: `# ${title}\n\n${book.author}\n\n${body}`,
    type: "text/markdown",
  };
}

function annotationSetBytes(book: BookRecord, annotations: AnnotationRecord[]) {
  const items = annotations.map((annotation) => {
    const id = exportId(annotation.id, annotation.sourceId);
    const locator = Locator.deserialize(annotation.locator);
    const selectors: Array<Record<string, unknown>> = [];
    for (const fragment of locator?.locations.fragments ?? []) {
      selectors.push({ type: "FragmentSelector", value: fragment.startsWith("#") ? fragment : `#${fragment}` });
    }
    const exactQuote = locator?.text?.highlight ?? annotation.quote;
    if (exactQuote) {
      selectors.push({
        type: "TextQuoteSelector",
        exact: exactQuote,
        prefix: locator?.text?.before,
        suffix: locator?.text?.after,
      });
    }
    return {
      id: id.startsWith("urn:") ? id : `urn:uuid:${id}`,
      type: "Annotation",
      motivation: annotation.type === "bookmark" ? "bookmarking" : annotation.type === "note" ? "commenting" : "highlighting",
      created: new Date(annotation.createdAt).toISOString(),
      modified: new Date(annotation.updatedAt).toISOString(),
      target: {
        source: locator?.href ?? annotation.locator.href,
        selector: selectors,
        meta: locator?.locations.serialize(),
      },
      body: {
        type: "TextualBody",
        value: annotation.note ?? "",
        color: annotation.color ?? "yellow",
        highlight: "solid",
        tags: annotation.tags ?? [],
      },
    };
  });
  const set = {
    "@context": "https://www.w3.org/ns/epub-anno.jsonld",
    id: `urn:uuid:${crypto.randomUUID()}`,
    type: "AnnotationSet",
    generator: GENERATOR,
    generated: new Date().toISOString(),
    about: {
      "dc:identifier": book.manifest.metadata.identifier ? [book.manifest.metadata.identifier] : [],
      "dc:format": "application/epub+zip",
      "dc:title": bookTitleOrFallback(book.title),
      "dc:creator": [book.author],
    },
    items,
  };
  return new TextEncoder().encode(JSON.stringify(set, null, 2));
}

function zipAnnotationSet(book: BookRecord, json: Uint8Array) {
  const zipBytes = compatibleBytes(json);
  const archive = zipSync({ "annotations.json": zipBytes }, { level: 6 });
  return {
    name: `${safeBookName(bookTitleOrFallback(book.title))}.annotations`,
    content: copyArrayBuffer(archive),
    type: "application/zip;profile=https://www.w3.org/TR/epub-anno-10/",
  };
}

export function createAnnotationArchive(book: BookRecord, annotations: AnnotationRecord[]) {
  return zipAnnotationSet(book, annotationSetBytes(book, annotations));
}

export function createAnnotationDownloads(
  book: BookRecord,
  annotations: AnnotationRecord[],
  format: AnnotationExportFormat | "archive",
): File[] {
  function prepare(entries: AnnotationRecord[]) {
    if (format !== "archive") return createAnnotationExport(book, entries, format);
    const bytes = annotationSetBytes(book, entries);
    if (bytes.byteLength <= MAX_ANNOTATION_BYTES) return zipAnnotationSet(book, bytes);
  }

  // Bisect only oversized sets, never compress a growing prefix for every entry.
  // Don't expose any files until every part fits both import checks.
  const files: File[] = [];
  function collect(entries: AnnotationRecord[]): boolean {
    const exported = prepare(entries);
    if (exported) {
      const file = new File([exported.content], exported.name, { type: exported.type });
      if (format === "markdown" || file.size <= MAX_ANNOTATION_BYTES) {
        files.push(file);
        return true;
      }
    }
    const middle = Math.floor(entries.length / 2);
    return middle > 0 && collect(entries.slice(0, middle)) && collect(entries.slice(middle));
  }
  if (!collect(annotations)) return [];
  if (files.length === 1) return files;
  return files.map((file, index) => {
    const name = file.name.replace(/\.[^.]+$/, `-part-${index + 1}-of-${files.length}$&`);
    return new File([file], name, { type: file.type });
  });
}

export async function importAnnotations(file: File, book: BookRecord): Promise<AnnotationRecord[]> {
  if (file.size > MAX_ANNOTATION_BYTES) throw new Error("Annotation imports are limited to 10 MB.");
  const bytes = await file.arrayBuffer();
  let json: ArrayBuffer | Uint8Array = bytes;
  if (file.name.toLowerCase().endsWith(".annotations") || file.type.includes("zip")) {
    let found = false;
    const archiveError = (reason: string) => new Error(`${reason} Nothing was imported. Try another copy of the archive.`);
    const archive = unzipChecked(bytes, {
      damaged: () => archiveError("This annotation archive is damaged."),
      filter: (entry) => {
        if (entry.originalSize > MAX_ANNOTATION_BYTES) throw new Error("The annotation set is too large.");
        if (entry.name !== "annotations.json") return false;
        if (found) throw archiveError("This archive contains duplicate annotations.json entries.");
        found = true;
        return true;
      },
    });
    json = archive["annotations.json"];
    if (!json) throw archiveError("The annotation archive is missing annotations.json.");
  }
  const text = decodeUtf8(json, "The annotation file is not valid UTF-8. Nothing was imported. Try another copy of the file.");
  const parsed = parseJson(text);
  if (!parsed || typeof parsed !== "object") throw new Error("The annotation file is invalid.");
  const value = parsed as Record<string, unknown>;
  let entries: AnnotationRecord[];
  if (value.type === "AnnotationSet") {
    entries = importW3cSet(value, book);
  } else if (Array.isArray(value.annotations)) {
    const source = value.book as Record<string, unknown> | undefined;
    if (source?.identifier !== undefined) checkIdentifiers(book, [source.identifier], value.generator);
    checkPublication(book, source?.title, source?.author);
    entries = importBetterEpubJson(value.annotations, book.id);
  } else {
    throw new Error("This annotation format is not supported.");
  }

  // Without IDs we can only recognize an exact file replay. Include the
  // ordinal so separate identical entries in that file remain separate.
  if (entries.some(entry => !entry.sourceId)) {
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    const hash = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
    entries.forEach((entry, index) => { entry.sourceId ??= `file-${hash}-${index}`; });
  }
  return entries;
}

function sourceId(id: unknown) {
  // Better ePub wraps the same JSON ID in a UUID URN in .annotations.
  return typeof id === "string" ? id.trim().replace(/^urn:uuid:/, "") || undefined : undefined;
}

function normalized(value: unknown) {
  return typeof value === "string" ? value.normalize().trim().replace(/\s+/g, " ").toLowerCase() : "";
}

function checkIdentifiers(book: BookRecord, identifiers: unknown[], generator: unknown) {
  const identifier = book.manifest.metadata.identifier;
  if (!identifier || !identifiers.length || identifiers.includes(identifier)) return;
  // Restore retains a single former UUID only for books with a generated digest.
  if (generator === GENERATOR && identifiers.length === 1 && book.legacyAnnotationIdentifier
    && identifiers[0] === book.legacyAnnotationIdentifier) return;
  throw new Error("These annotations belong to a different EPUB. Open the matching EPUB and try again.");
}

// Check the whole file before assigning any notes to this copy. Local book
// IDs include the filename, and older exports can lack publication metadata.
function checkPublication(book: BookRecord, title: unknown, author: unknown) {
  const sourceTitle = normalized(title);
  const sourceAuthor = normalized(author);
  const localAuthor = normalized(book.author);
  if (sourceTitle && sourceTitle !== normalized(bookTitleOrFallback(book.title))) {
    throw new Error("These annotations belong to a different EPUB. Open the book with the matching title and try again.");
  }
  if (sourceAuthor && localAuthor && sourceAuthor !== "unknown author" && localAuthor !== "unknown author"
    && sourceAuthor !== localAuthor) {
    throw new Error("These annotations belong to a different EPUB. Check the author and try again.");
  }
}

function importBetterEpubJson(items: unknown[], bookId: string) {
  return items.map((item, index): AnnotationRecord => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`Notebook entry ${index + 1} is invalid. Nothing was imported.`);
    }
    const annotation = item as Partial<AnnotationRecord>;
    if (!isReadableLocator(annotation.locator)) {
      throw new Error(`Notebook entry ${index + 1} has an invalid location. Nothing was imported.`);
    }
    if (!isAnnotationType(annotation.type)) {
      throw new Error(`Notebook entry ${index + 1} has an invalid type. Nothing was imported.`);
    }
    const now = Date.now();
    return {
      id: crypto.randomUUID(),
      sourceId: sourceId(annotation.id),
      bookId,
      type: annotation.type,
      locator: annotation.locator,
      quote: nonBlankText(annotation.quote),
      note: nonBlankText(annotation.note),
      color: annotationColor(annotation.color),
      tags: cleanTags(annotation.tags),
      createdAt: finiteTimestamp(annotation.createdAt, now),
      updatedAt: finiteTimestamp(annotation.updatedAt, now),
    };
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function importW3cSet(value: Record<string, unknown>, book: BookRecord) {
  const about = value.about && typeof value.about === "object" ? value.about as Record<string, unknown> : {};
  const identifier = about["dc:identifier"];
  const identifiers = Array.isArray(identifier) ? identifier : typeof identifier === "string" && identifier.trim() ? [identifier] : [];
  checkIdentifiers(book, identifiers, value.generator);
  // Other generators may reverse names or list several contributors.
  const creators = about["dc:creator"];
  const author = value.generator === GENERATOR && Array.isArray(creators) && creators.length === 1
    ? creators[0] : undefined;
  checkPublication(book, about["dc:title"], author);
  if (!Array.isArray(value.items)) {
    throw new Error("The annotation set must contain an items array. Nothing was imported.");
  }
  return value.items.map((record: unknown, index): AnnotationRecord => {
    if (!isRecord(record)) {
      throw new Error(`Notebook entry ${index + 1} is invalid. Nothing was imported.`);
    }
    const invalidLocation = () => new Error(`Notebook entry ${index + 1} has an invalid location. Nothing was imported.`);
    const target = record.target;
    if (!isRecord(target) || typeof target.source !== "string") throw invalidLocation();
    const source = target.source.trim();
    if (!source) throw invalidLocation();
    const selectors = Array.isArray(target.selector) ? target.selector : [];
    const quoteSelector = selectors.find((selector) => selector && typeof selector === "object" && (selector as Record<string, unknown>).type === "TextQuoteSelector") as Record<string, unknown> | undefined;
    const fragmentSelector = selectors.find((selector) => selector && typeof selector === "object" && (selector as Record<string, unknown>).type === "FragmentSelector") as Record<string, unknown> | undefined;
    const exact = nonBlankText(quoteSelector?.exact);
    const fragment = cleanString(fragmentSelector?.value, 1_000)?.replace(/^#/, "");
    const meta = target.meta && typeof target.meta === "object" ? target.meta as Record<string, unknown> : {};
    const resource = source.split("#", 1)[0];
    let locator: AnnotationRecord["locator"];
    try {
      locator = Locator.deserialize({
        href: source,
        type: book.manifest.readingOrder.find((link) => link.href.split("#", 1)[0] === resource)?.type || "application/xhtml+xml",
        locations: { ...meta, fragments: fragment ? [fragment] : undefined },
        text: exact ? {
          highlight: exact,
          before: nonBlankText(quoteSelector?.prefix),
          after: nonBlankText(quoteSelector?.suffix),
        } : undefined,
      })?.serialize();
    } catch {
      throw invalidLocation();
    }
    // Readium moves a source's fragment into locations, which can leave an empty href.
    if (!isReadableLocator(locator)) throw invalidLocation();
    const body = record.body && typeof record.body === "object" ? record.body as Record<string, unknown> : {};
    const motivation = record.motivation;
    const type: AnnotationRecord["type"] = motivation === "bookmarking" ? "bookmark" : motivation === "commenting" ? "note" : "highlight";
    const now = Date.now();
    return {
      id: crypto.randomUUID(),
      sourceId: sourceId(record.id),
      bookId: book.id,
      type,
      locator,
      quote: exact,
      note: nonBlankText(body.value),
      color: annotationColor(body.color),
      tags: cleanTags(body.tags),
      createdAt: parseDate(record.created, now),
      updatedAt: parseDate(record.modified, now),
    };
  });
}

function parseJson(source: string) {
  try {
    return JSON.parse(source) as unknown;
  } catch {
    throw new Error("The annotation file is not valid JSON.");
  }
}

function nonBlankText(value: unknown) {
  // File and expanded archive limits already bound the text. Spaces matter in quote selectors.
  return typeof value === "string" && value.trim() ? value : undefined;
}

function cleanString(value: unknown, maxLength: number) {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, maxLength) : undefined;
}

function cleanTags(value: unknown) {
  if (!Array.isArray(value)) return undefined;
  const tags = new Set<string>();
  for (const tag of value) {
    if (typeof tag !== "string") continue;
    const trimmed = tag.trim();
    if (trimmed) tags.add(trimmed);
    if (tags.size === 50) break;
  }
  return tags.size ? [...tags] : undefined;
}

function annotationColor(value: unknown): AnnotationRecord["color"] {
  return ["yellow", "green", "blue", "pink"].includes(String(value)) ? value as AnnotationRecord["color"] : "yellow";
}

function finiteTimestamp(value: unknown, fallback: number) {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function parseDate(value: unknown, fallback: number) {
  if (typeof value !== "string") return fallback;
  const date = Date.parse(value);
  return Number.isFinite(date) ? date : fallback;
}

function safeBookName(value: string) {
  return value.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "").toLowerCase() || "book";
}

function compatibleBytes(bytes: Uint8Array) {
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function copyArrayBuffer(bytes: Uint8Array) {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}
