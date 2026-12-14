import { strFromU8, unzipSync, ZipPassThrough, zipSync } from "fflate";
import Dexie from "dexie";
import { Locator } from "@readium/shared";
import { isAnnotationType, isReadableLocator } from "./annotation-validation";
import { db, DEFAULT_PREFERENCES, notifyLibraryChange } from "./db";
import { importEpub } from "./epub";
import { legacyPageProgress } from "./navigation";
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

    for (const { importRevision: _import, restoreRevision: _restore, ...book } of books) {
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

function damagedBackup() {
  return new Error("This backup is damaged. Nothing was restored. Try another copy of the backup.");
}

// unzipSync visits the central directory in order, but its filter omits the CRC.
// Read that field alongside the filter. Local headers can omit it for streamed ZIPs.
function backupDirectory(buffer: ArrayBuffer) {
  const view = new DataView(buffer);
  // A 22-byte end record can be followed by up to 65,535 bytes of ZIP comment.
  const last = buffer.byteLength - 22;
  const first = Math.max(0, last - 0xffff);
  let end = last;
  while (end >= first) {
    if (view.getUint32(end, true) === 0x06054b50 && view.getUint16(end + 20, true) === last - end) break;
    end--;
  }
  if (end < first) throw damagedBackup();
  let offset = view.getUint32(end + 16, true);
  const limit = offset + view.getUint32(end + 12, true);
  if (limit > end) throw damagedBackup();
  return {
    // Keep signature-like bytes in the comment out of fflate's footer search.
    bytes: new Uint8Array(buffer, 0, end + 22),
    nextCrc() {
      if (offset + 46 > limit || view.getUint32(offset, true) !== 0x02014b50) throw damagedBackup();
      const crc = view.getUint32(offset + 16, true);
      const name = view.getUint16(offset + 28, true);
      const extra = view.getUint16(offset + 30, true);
      const comment = view.getUint16(offset + 32, true);
      offset += 46 + name + extra + comment;
      if (offset > limit) throw damagedBackup();
      return crc;
    },
  };
}

async function readBackup(file: File, metadataOnly: boolean) {
  checkArchiveSize(file.size);
  const directory = backupDirectory(await file.arrayBuffer());
  let expandedBytes = 0;
  const entries = new Map<string, { crc: number; size: number }>();
  let archive;
  try {
    archive = unzipSync(directory.bytes, {
      filter: (entry) => {
        if (entries.has(entry.name)) throw new Error("The backup contains a duplicate ZIP entry.");
        if (entries.size >= MAX_BOOKS + 1) throw new Error("This backup contains too many files.");
        expandedBytes = addEntry(expandedBytes, entry.name, entry.originalSize);
        if (entry.compression === 0 && entry.size !== entry.originalSize) throw damagedBackup();
        entries.set(entry.name, { crc: directory.nextCrc(), size: entry.originalSize });
        return !metadataOnly || entry.name === "backup.json";
      },
    });
  } catch (error) {
    if (error instanceof Error && "code" in error) throw damagedBackup();
    throw error;
  }
  for (const [name, data] of Object.entries(archive)) {
    // ZipPassThrough computes CRC-32 without copying or recompressing the entry.
    const check = new ZipPassThrough(name);
    check.ondata = () => {};
    check.push(data, true);
    const expected = entries.get(name);
    if (data.length !== expected?.size || (check.crc >>> 0) !== expected.crc) throw damagedBackup();
  }
  const manifestBytes = archive["backup.json"];
  if (!manifestBytes) throw new Error("This is not a Better ePub library backup.");
  const text = strFromU8(manifestBytes);
  const manifest = parseManifest(text);
  for (const state of manifest.books) {
    if (!entries.has(state.source)) throw new Error("An EPUB is missing from the backup.");
  }
  return { archive, manifest, text };
}

function copyProgress(book: BookRecord, imported?: BookRecord) {
  const corrected = legacyPageProgress(book);
  if (corrected === undefined) return clamp(finiteNumber(book.progress, 0), 0, 1);

  // Review reads metadata only. Confirm the reviewed reading order against
  // the embedded EPUB before replacing any local progress.
  const order = book.manifest.readingOrder;
  const actual = imported?.manifest.readingOrder;
  if (actual && (actual.length !== order.length || order.some((link, i) =>
    link.href !== actual[i].href || link.type !== actual[i].type))) {
    throw new Error("The EPUB reading order does not match the backup, so the saved position is uncertain. Nothing was restored.");
  }
  return corrected;
}

function describeCopy(book: BookRecord, annotations: AnnotationRecord[], sessions: ReadingSessionRecord[]) {
  return {
    title: book.title,
    progress: copyProgress(book),
    annotations: annotations.length,
    notes: annotations.filter(row => row.type === "note" || row.note).length,
    sessions: sessions.length,
  };
}

async function inspectBook(state: BackupBookState) {
  const id = state.book.id;
  // Annotation and session IDs are global primary keys. A restore may only
  // replace them on the same book, even if another affected book owns them.
  const [book, annotations, sessions, preferences, noteOwners, sessionOwners] = await Promise.all([
    db.books.get(id),
    db.annotations.where("bookId").equals(id).toArray(),
    db.sessions.where("bookId").equals(id).toArray(),
    db.preferences.get(id),
    db.annotations.bulkGet(state.annotations.map(row => row.id)),
    db.sessions.bulkGet((state.sessions ?? []).map(row => row.id)),
  ]);
  if (noteOwners.some(row => row && row.bookId !== id) || sessionOwners.some(row => row && row.bookId !== id)) {
    throw new Error("A backup annotation or reading session belongs to another local book.");
  }
  if (!book && (annotations.length || sessions.length || preferences)) {
    throw new Error("Local reading data has no matching book. Restore stopped to protect it.");
  }
  // A same-count note edit is still a conflict. Keep only a digest of each
  // local copy, not an extra library of note bodies and reading history.
  const bytes = new TextEncoder().encode(JSON.stringify([book, annotations, sessions, preferences]));
  const digest = await Dexie.waitFor(crypto.subtle.digest("SHA-256", bytes));
  return {
    fingerprint: new Uint8Array(digest).join(","),
    summary: {
      id,
      local: book ? describeCopy(book, annotations, sessions) : undefined,
      incoming: describeCopy(state.book, state.annotations, state.sessions ?? []),
    },
  };
}

export type RestoreReview = Awaited<ReturnType<typeof reviewLibraryBackup>>;

export async function reviewLibraryBackup(file: File) {
  // Only inflate the bounded manifest while waiting for a decision. The File
  // is an immutable snapshot. Reopen it and check the manifest on confirmation.
  const { manifest, text } = await readBackup(file, true);
  const copies = await db.transaction("r", [db.books, db.annotations, db.preferences, db.sessions], async () => {
    const result = [];
    for (const state of manifest.books) result.push(await inspectBook(state));
    return result;
  });
  const fingerprints = copies.map(copy => copy.fingerprint);
  return {
    books: copies.map(copy => copy.summary),
    confirm: () => restoreLibraryBackup(file, { text, fingerprints }),
  };
}

export async function restoreLibraryBackup(file: File, review?: { text: string; fingerprints: string[] }) {
  const { manifest, archive, text } = await readBackup(file, false);
  if (review && review.text !== text) throw new Error("The backup changed. Select it again to review.");
  if (!manifest.books.length) return 0;

  // One transaction across all books and stores. Prepare each book in turn
  // rather than keeping an entire library of expanded EPUBs in memory.
  const restoreRevision = crypto.randomUUID();
  await db.transaction("rw", [db.books, db.resources, db.annotations, db.preferences, db.sessions], async (tx) => {
    // Check *all* ownership and freshness under the write lock, before
    // deleting any rows. Other tabs cannot slip edits between check and write.
    for (const [index, state] of manifest.books.entries()) {
      const { fingerprint } = await inspectBook(state);
      if (review && fingerprint !== review.fingerprints[index]) {
        throw new Error("Your library changed during review. Nothing was restored. Select the backup again to review.");
      }
    }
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
    [copyArrayBuffer(source)], `${state.book.title}.epub`, { type: "application/epub+zip" },
  )));
  if (imported.book.title !== state.book.title) {
    throw new Error("An EPUB title does not match its backup entry. Nothing was restored.");
  }
  const saved = state.book.manifest?.metadata?.identifier;
  const identifier = imported.book.manifest.metadata.identifier;
  if (typeof saved === "string" && /^urn:sha256:[a-f0-9]{64}$/.test(saved) && saved !== identifier) {
    throw new Error("The EPUB content does not match its backup entry. Nothing was restored.");
  }
  const bookId = state.book.id;
  const locator = state.book.lastLocator;
  const lastLocator = typeof locator?.href === "string" && typeof locator.type === "string" && Locator.deserialize(locator)
    ? locator
    : undefined;
  const restoredBook: BookRecord = {
    ...imported.book,
    id: bookId,
    restoreRevision,
    importedAt: finiteNumber(state.book.importedAt, imported.book.importedAt),
    lastOpenedAt: finiteNumber(state.book.lastOpenedAt, imported.book.lastOpenedAt),
    progress: copyProgress(state.book, imported.book),
    lastLocator,
  };
  if (imported.generatedIdentifier) {
    // Old exports used randomUUID() when the EPUB lacked an identifier.
    // Preserve only that notebook alias. Later backups carry it alongside
    // the digest, which must still match the embedded EPUB.
    const alias = saved === identifier ? state.book.legacyAnnotationIdentifier : saved;
    if (typeof alias === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(alias)) {
      restoredBook.legacyAnnotationIdentifier = alias;
    }
  }
  const resources = imported.resources.map((resource) => ({ ...resource, bookId }));
  const annotations = state.annotations;
  const preferences = normalizePreferences(state.preferences, bookId);
  const sessions = state.sessions ?? [];

  await Promise.all([
    db.resources.where("bookId").equals(bookId).delete(),
    db.annotations.where("bookId").equals(bookId).delete(),
    db.sessions.where("bookId").equals(bookId).delete(),
  ]);
  await db.books.put(restoredBook);
  await db.resources.bulkPut(resources);
  if (annotations.length) await db.annotations.bulkAdd(annotations);
  await db.preferences.put(preferences);
  if (sessions.length) await db.sessions.bulkAdd(sessions);
}

function normalizeSessions(sessions: ReadingSessionRecord[], book: BookRecord): ReadingSessionRecord[] {
  return sessions.map((session, index) => {
    const startedAt = finiteNumber(session.startedAt, 0);
    const endedAt = finiteNumber(session.endedAt, 0);
    if (startedAt <= 0 || endedAt < startedAt) {
      throw new Error(`Reading session ${index + 1} for “${book.title}” has invalid start or end times. Nothing was restored.`);
    }
    return {
      id: session.id,
      bookId: book.id,
      startedAt,
      endedAt,
      ...(session.activeMs !== undefined && {
        activeMs: clamp(finiteNumber(session.activeMs, 0), 0, endedAt - startedAt),
      }),
      startProgress: clamp(finiteNumber(session.startProgress, 0), 0, 1),
      endProgress: clamp(finiteNumber(session.endProgress, 0), 0, 1),
    };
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
  const bookIds = new Set<string>();
  const annotationIds = new Set<string>();
  const sessionIds = new Set<string>();
  for (const state of candidate.books) {
    if (!state || typeof state !== "object" || !isSafeBookId(state.book?.id) || state.source !== `books/${state.book.id}.epub`) {
      throw new Error("The backup contains an invalid book entry.");
    }
    const id = state.book.id;
    if (bookIds.has(id)) throw new Error("The backup contains a duplicate book.");
    bookIds.add(id);
    if (typeof state.book.title !== "string" || !state.book.title.trim()) throw new Error("A backup book has no title.");
    // Only the local database can identify an imported or restored copy.
    delete state.book.importRevision;
    delete state.book.restoreRevision;
    // Early backups always included annotations but predate reading history.
    // Reject unreadable entries here so neither review nor restore can silently drop them.
    const { book, annotations, sessions = [] } = state;
    checkIdentities(annotations, book, "annotation", annotationIds);
    checkIdentities(sessions, book, "reading session", sessionIds);
    state.annotations = normalizeAnnotations(annotations, book);
    state.sessions = normalizeSessions(sessions, book);
  }
  return candidate as BackupManifest;
}

function checkIdentities(rows: unknown, book: BookRecord, kind: "annotation" | "reading session", seen: Set<string>) {
  if (!Array.isArray(rows)) throw new Error(`The ${kind} list for “${book.title}” is missing or invalid. Nothing was restored.`);
  for (const [index, row] of rows.entries()) {
    if (typeof row?.id !== "string" || !row.id.trim() || (row.bookId !== undefined && row.bookId !== book.id)) {
      throw new Error(`The ${kind} at entry ${index + 1} for “${book.title}” has an invalid identity. Nothing was restored.`);
    }
    if (seen.has(row.id)) throw new Error(`The backup contains a duplicate ${kind} ID for “${book.title}”. Nothing was restored.`);
    seen.add(row.id);
  }
}

function normalizeAnnotations(annotations: AnnotationRecord[], book: BookRecord): AnnotationRecord[] {
  return annotations.map((annotation, index) => {
    if (!isReadableLocator(annotation.locator)) {
      throw new Error(`Annotation ${index + 1} for “${book.title}” has an invalid location. Nothing was restored.`);
    }
    if (!isAnnotationType(annotation.type)) {
      throw new Error(`Annotation ${index + 1} for “${book.title}” has an invalid type. Nothing was restored.`);
    }
    return {
      id: annotation.id,
      sourceId: typeof annotation.sourceId === "string" && annotation.sourceId.trim() ? annotation.sourceId : undefined,
      bookId: book.id,
      type: annotation.type,
      locator: annotation.locator,
      quote: typeof annotation.quote === "string" ? annotation.quote : undefined,
      note: typeof annotation.note === "string" ? annotation.note : undefined,
      color: ["yellow", "green", "blue", "pink"].includes(annotation.color ?? "") ? annotation.color : undefined,
      tags: Array.isArray(annotation.tags) ? annotation.tags.filter((tag): tag is string => typeof tag === "string").slice(0, 50) : undefined,
      createdAt: finiteNumber(annotation.createdAt, Date.now()),
      updatedAt: finiteNumber(annotation.updatedAt, Date.now()),
    };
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
