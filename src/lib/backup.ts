import { strFromU8, unzipSync, zipSync } from "fflate";
import Dexie from "dexie";
import { Locator } from "@readium/shared";
import { db, DEFAULT_PREFERENCES, notifyLibraryChange } from "./db";
import { importEpub } from "./epub";
import type { AnnotationRecord, BookRecord, ReaderPreferencesRecord, ReadingSessionRecord } from "./types";

const BACKUP_FORMAT = "better-epub-backup";
const BACKUP_VERSION = 1;
const MAX_BACKUP_BYTES = 1024 * 1024 * 1024;
const MAX_BOOKS = 1_000;
const MAX_MANIFEST_BYTES = 10 * 1024 * 1024;
const MAX_EPUB_BYTES = 250 * 1024 * 1024;

interface BackupBookState {
  source: string;
  book: BookRecord;
  annotations: AnnotationRecord[];
  preferences: ReaderPreferencesRecord;
  sessions?: ReadingSessionRecord[];
}

interface BackupManifest {
  format: typeof BACKUP_FORMAT;
  version: typeof BACKUP_VERSION;
  createdAt: string;
  books: BackupBookState[];
}

function checkArchiveSize(bytes: number) {
  if (bytes > MAX_BACKUP_BYTES) throw new Error("The backup ZIP exceeds the 1 GiB restore limit.");
}

function addEntry(total: number, name: string, bytes: number, title?: string) {
  if (name === "backup.json") {
    if (bytes > MAX_MANIFEST_BYTES) throw new Error("Library metadata, notes and history exceed the 10 MiB backup.json restore limit.");
  } else if (bytes > MAX_EPUB_BYTES) {
    throw new Error(`“${title ?? name}” exceeds the 250 MiB EPUB restore limit.`);
  }
  if (total + bytes > MAX_BACKUP_BYTES) throw new Error("The expanded backup exceeds the 1 GiB restore limit.");
  return total + bytes;
}

export function checkExportSize(manifestBytes: number, sources: { name: string; size: number; title: string }[]) {
  let expanded = addEntry(0, "backup.json", manifestBytes);
  const empty = new Uint8Array(0);
  const headers: Record<string, Uint8Array> = { "backup.json": empty };
  for (const { name, size, title } of sources) {
    expanded = addEntry(expanded, name, size, title);
    headers[name] = empty;
  }
  // Stored entries add exactly their byte length to a ZIP with the same empty entries.
  // Measure the actual headers before reading potentially gigabytes of source data.
  checkArchiveSize(expanded + zipSync(headers, { level: 0 }).byteLength);
}

export async function createLibraryBackup() {
  const snapshot = await db.transaction("r", [db.books, db.resources, db.annotations, db.preferences, db.sessions], async () => {
    const books = await db.books.toArray();
    if (books.length === 0) throw new Error("Import at least one book before creating a backup.");
    if (books.length > MAX_BOOKS) {
      throw new Error(`This library exceeds the ${MAX_BOOKS.toLocaleString("en-US")}-book restore limit. No backup was created.`);
    }
    const entries: { state: BackupBookState; blob: Blob }[] = [];

    for (const { restoreRevision: _revision, ...book } of books) {
      const [source, annotations, storedPreferences, sessions] = await Promise.all([
        db.resources.get([book.id, "__source__.epub"]),
        db.annotations.where("bookId").equals(book.id).toArray(),
        db.preferences.get(book.id),
        db.sessions.where("bookId").equals(book.id).toArray(),
      ]);
      if (!source) throw new Error(`The original EPUB for “${book.title}” is missing.`);
      entries.push({
        state: {
          source: `books/${book.id}.epub`,
          book,
          annotations,
          preferences: storedPreferences ?? { bookId: book.id, ...DEFAULT_PREFERENCES },
          sessions,
        },
        blob: source.blob,
      });
    }

    return entries;
  });

  const manifest: BackupManifest = {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    createdAt: new Date().toISOString(),
    books: snapshot.map(({ state }) => state),
  };
  const encodedManifest = new TextEncoder().encode(JSON.stringify(manifest));
  checkExportSize(encodedManifest.byteLength, snapshot.map(({ state, blob }) => ({
    name: state.source, size: blob.size, title: state.book.title,
  })));

  const files: Record<string, Uint8Array> = {};
  for (const { state, blob } of snapshot) {
    files[state.source] = new Uint8Array(await readBlob(blob));
  }
  files["backup.json"] = new Uint8Array(encodedManifest.buffer, encodedManifest.byteOffset, encodedManifest.byteLength);
  const archive = zipSync(files, { level: 0 });
  checkArchiveSize(archive.byteLength);
  const bytes = copyArrayBuffer(archive);
  const date = new Date().toISOString().slice(0, 10);
  return {
    blob: new Blob([bytes.slice(0)], { type: "application/zip" }),
    bytes,
    name: `better-epub-library-${date}.betterepub-backup`,
    bookCount: snapshot.length,
  };
}

export async function restoreLibraryBackup(file: File) {
  checkArchiveSize(file.size);
  let expandedBytes = 0;
  let entryCount = 0;
  const archive = unzipSync(new Uint8Array(await file.arrayBuffer()), {
    filter: (entry) => {
      entryCount += 1;
      if (entryCount > MAX_BOOKS + 1) throw new Error("This backup contains too many files.");
      expandedBytes = addEntry(expandedBytes, entry.name, entry.originalSize);
      return true;
    },
  });
  const manifestBytes = archive["backup.json"];
  if (!manifestBytes) throw new Error("This is not a Better ePub library backup.");
  const manifest = parseManifest(strFromU8(manifestBytes));
  if (!manifest.books.length) return 0;

  // One transaction across all books and stores. Prepare each book in turn
  // rather than keeping an entire library of expanded EPUBs in memory.
  const restoreRevision = crypto.randomUUID();
  await db.transaction("rw", [db.books, db.resources, db.annotations, db.preferences, db.sessions], async (tx) => {
    for (const state of manifest.books) await restoreBook(state, archive[state.source], restoreRevision);
    // The native transaction also covers an enclosing Dexie transaction, if any.
    tx.idbtrans.addEventListener("complete", () => notifyLibraryChange(), { once: true });
  });
  return manifest.books.length;
}

async function restoreBook(state: BackupBookState, source: Uint8Array | undefined, restoreRevision: string) {
  if (!source) throw new Error(`The EPUB for “${state.book.title}” is missing from the backup.`);
  // EPUB import reads a File and uses Web Crypto. Both await non-IDB work;
  // keep this transaction active so a later parse or write failure aborts it.
  const imported = await Dexie.waitFor(importEpub(new File(
    [copyArrayBuffer(source)], `${state.book.id}.epub`, { type: "application/epub+zip" },
  )));
  const bookId = state.book.id;
  const lastLocator = state.book.lastLocator && Locator.deserialize(state.book.lastLocator)
    ? state.book.lastLocator
    : undefined;
  const restoredBook: BookRecord = {
    ...imported.book,
    id: bookId,
    restoreRevision,
    importedAt: finiteNumber(state.book.importedAt, imported.book.importedAt),
    lastOpenedAt: finiteNumber(state.book.lastOpenedAt, imported.book.lastOpenedAt),
    progress: clamp(finiteNumber(state.book.progress, 0), 0, 1),
    lastLocator,
  };
  const resources = imported.resources.map((resource) => ({ ...resource, bookId }));
  const annotations = normalizeAnnotations(state.annotations, bookId);
  const preferences = normalizePreferences(state.preferences, bookId);
  const sessions = normalizeSessions(state.sessions, bookId);

  await Promise.all([
    db.resources.where("bookId").equals(bookId).delete(),
    db.annotations.where("bookId").equals(bookId).delete(),
    db.sessions.where("bookId").equals(bookId).delete(),
  ]);
  await db.books.put(restoredBook);
  await db.resources.bulkPut(resources);
  if (annotations.length) await db.annotations.bulkPut(annotations);
  await db.preferences.put(preferences);
  if (sessions.length) await db.sessions.bulkPut(sessions);
}

function normalizeSessions(value: unknown, bookId: string): ReadingSessionRecord[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item): ReadingSessionRecord[] => {
    if (!item || typeof item !== "object") return [];
    const session = item as Partial<ReadingSessionRecord>;
    const startedAt = finiteNumber(session.startedAt, 0);
    const endedAt = finiteNumber(session.endedAt, 0);
    if (!session.id || startedAt <= 0 || endedAt < startedAt) return [];
    return [{
      id: String(session.id),
      bookId,
      startedAt,
      endedAt,
      startProgress: clamp(finiteNumber(session.startProgress, 0), 0, 1),
      endProgress: clamp(finiteNumber(session.endProgress, 0), 0, 1),
    }];
  });
}

function parseManifest(source: string): BackupManifest {
  let value: unknown;
  try {
    value = JSON.parse(source);
  } catch {
    throw new Error("The backup manifest is not valid JSON.");
  }
  if (!value || typeof value !== "object") throw new Error("The backup manifest is invalid.");
  const candidate = value as Partial<BackupManifest>;
  if (candidate.format !== BACKUP_FORMAT || candidate.version !== BACKUP_VERSION || !Array.isArray(candidate.books)) {
    throw new Error("This backup format is not supported.");
  }
  if (candidate.books.length > MAX_BOOKS) throw new Error("This backup contains too many books.");
  for (const state of candidate.books) {
    if (!state || typeof state !== "object" || !isSafeBookId(state.book?.id) || state.source !== `books/${state.book.id}.epub`) {
      throw new Error("The backup contains an invalid book entry.");
    }
  }
  return candidate as BackupManifest;
}

function normalizeAnnotations(value: unknown, bookId: string): AnnotationRecord[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item): AnnotationRecord[] => {
    if (!item || typeof item !== "object") return [];
    const annotation = item as Partial<AnnotationRecord>;
    if (!annotation.locator || !Locator.deserialize(annotation.locator)) return [];
    if (!annotation.id || !["highlight", "note", "bookmark"].includes(annotation.type ?? "")) return [];
    return [{
      id: String(annotation.id),
      bookId,
      type: annotation.type as AnnotationRecord["type"],
      locator: annotation.locator,
      quote: typeof annotation.quote === "string" ? annotation.quote : undefined,
      note: typeof annotation.note === "string" ? annotation.note : undefined,
      color: ["yellow", "green", "blue", "pink"].includes(annotation.color ?? "") ? annotation.color : undefined,
      tags: Array.isArray(annotation.tags) ? annotation.tags.filter((tag): tag is string => typeof tag === "string").slice(0, 50) : undefined,
      createdAt: finiteNumber(annotation.createdAt, Date.now()),
      updatedAt: finiteNumber(annotation.updatedAt, Date.now()),
    }];
  });
}

function normalizePreferences(value: Partial<ReaderPreferencesRecord> | undefined, bookId: string): ReaderPreferencesRecord {
  const preferences = value ?? {};
  return {
    bookId,
    flow: preferences.flow === "scrolled" ? "scrolled" : "paginated",
    theme: ["paper", "sepia", "night", "contrast"].includes(preferences.theme ?? "") ? preferences.theme! : DEFAULT_PREFERENCES.theme,
    fontFamily: typeof preferences.fontFamily === "string" ? preferences.fontFamily.slice(0, 200) : DEFAULT_PREFERENCES.fontFamily,
    fontSize: clamp(finiteNumber(preferences.fontSize, DEFAULT_PREFERENCES.fontSize), 75, 200),
    lineHeight: clamp(finiteNumber(preferences.lineHeight, DEFAULT_PREFERENCES.lineHeight), 1.1, 2.2),
    letterSpacing: clamp(finiteNumber(preferences.letterSpacing, DEFAULT_PREFERENCES.letterSpacing), 0, 0.2),
    wordSpacing: clamp(finiteNumber(preferences.wordSpacing, DEFAULT_PREFERENCES.wordSpacing), 0, 0.5),
    pageGutter: clamp(finiteNumber(preferences.pageGutter, DEFAULT_PREFERENCES.pageGutter), 0, 64),
    columnCount: preferences.columnCount === 2 ? 2 : 1,
    textAlign: ["start", "left", "right", "justify"].includes(preferences.textAlign ?? "") ? preferences.textAlign! : DEFAULT_PREFERENCES.textAlign,
    reduceMotion: preferences.reduceMotion === true,
    screenReaderMode: preferences.screenReaderMode === true,
    readingRuler: preferences.readingRuler === true,
  };
}

function isSafeBookId(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
}

function finiteNumber(value: unknown, fallback: number) {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function clamp(value: number, minimum: number, maximum: number) {
  return Math.min(maximum, Math.max(minimum, value));
}

function copyArrayBuffer(bytes: Uint8Array) {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function readBlob(blob: Blob) {
  if (typeof blob.arrayBuffer === "function") return blob.arrayBuffer();
  return new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error ?? new Error("The stored EPUB could not be read."));
    reader.readAsArrayBuffer(blob);
  });
}
