import { zipSync } from "fflate";
import Dexie from "dexie";
import { Locator } from "@readium/shared";
import { isAnnotationType, isReadableLocator } from "./annotation-validation";
import { bookCopyKey, db, DEFAULT_PREFERENCES, notifyLibraryChange, sameSource, TYPEFACES, withScreenReaderLayout } from "./db";
import { bookTitleOrFallback, checkBackupChapters, importEpub } from "./epub";
import { decodeUtf8 } from "./import-text";
import { legacyPageProgress } from "./navigation";
import { archiveHref } from "./paths";
import type { AnnotationRecord, BookRecord, ManifestLinkJson, ReaderPreferencesRecord, ReadingSessionRecord } from "./types";
import { unzipChecked } from "./zip-integrity";

const BACKUP_FORMAT = "better-epub-backup";
const BACKUP_VERSION = 1;
const MAX_BACKUP_BYTES = 1024 * 1024 * 1024;
const MAX_BOOKS = 1_000;
const MAX_MANIFEST_BYTES = 10 * 1024 * 1024;
const MAX_EPUB_BYTES = 250 * 1024 * 1024;
const LEGACY_UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

interface BackupBookState {
  source: string;
  book: BookRecord;
  reviewedProgress?: boolean;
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

async function booksForBackup(selected?: BookRecord) {
  if (!selected) return db.books.toArray();
  // A shelf card can miss a removal or a restore that reused the same ID.
  const current = await db.books.get(selected.id);
  if (!current || bookCopyKey(current) !== bookCopyKey(selected)) {
    throw new Error(`“${selected.title}” was removed or replaced. Reload the library and choose a book to back up.`);
  }
  return [current];
}

export async function createLibraryBackup(selected?: BookRecord) {
  const snapshot = await db.transaction("r", [db.books, db.resources, db.annotations, db.preferences, db.sessions], async () => {
    const books = await booksForBackup(selected);
    if (books.length === 0) throw new Error("Import at least one book before creating a backup.");
    if (books.length > MAX_BOOKS) {
      throw new Error(`This library exceeds the ${MAX_BOOKS.toLocaleString("en-US")}-book restore limit. No backup was created.`);
    }
    const entries: { state: BackupBookState; blob: Blob }[] = [];

    for (const { importRevision: _import, restoreRevision, lastTurnAt: _turn, ...book } of books) {
      // Fix pre-existing blank titles only in the portable copy.
      book.title = bookTitleOrFallback(book.title);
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
          // A rebuilt reading order can make previously uncertain progress look
          // correctable. Preserve the prior decision without exporting local IDs.
          reviewedProgress: restoreRevision && legacyPageProgress(book) !== undefined ? true : undefined,
          annotations,
          preferences: withScreenReaderLayout(storedPreferences ?? { bookId: book.id, ...DEFAULT_PREFERENCES }),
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
  const missingChapterTitles: string[] = [];
  const uncheckedChapterTitles: string[] = [];
  for (const { state, blob } of snapshot) {
    const source = new Uint8Array(await readBlob(blob));
    files[state.source] = source;
    const chapters = checkBackupChapters(source);
    if (chapters === "missing") missingChapterTitles.push(state.book.title);
    if (chapters === "unchecked") uncheckedChapterTitles.push(state.book.title);
  }
  files["backup.json"] = new Uint8Array(encodedManifest.buffer, encodedManifest.byteOffset, encodedManifest.byteLength);
  const archive = zipSync(files, { level: 0 });
  checkArchiveSize(archive.byteLength);
  const bytes = copyArrayBuffer(archive);
  const date = manifest.createdAt.slice(0, 10);
  const title = selected?.title.slice(0, 60).replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "");
  const scope = selected ? `book-${title || selected.id}` : "library";
  return {
    blob: new Blob([bytes.slice(0)], { type: "application/zip" }),
    bytes,
    name: `better-epub-${scope}-${date}.betterepub-backup`,
    bookCount: snapshot.length,
    missingChapterTitles,
    uncheckedChapterTitles,
  };
}

function damagedBackup() {
  return new Error("This backup is damaged. Nothing was restored. Try another copy of the backup.");
}

async function readBackup(file: File, metadataOnly: boolean) {
  checkArchiveSize(file.size);
  let expandedBytes = 0;
  const entries = new Set<string>();
  const stored = new Map<string, Uint8Array>();
  const archive = unzipChecked(await file.arrayBuffer(), {
    damaged: damagedBackup,
    onSkippedStored: (name, bytes) => stored.set(name, bytes),
    filter: (entry) => {
      if (entries.has(entry.name)) throw new Error("The backup contains a duplicate ZIP entry.");
      if (entries.size >= MAX_BOOKS + 1) throw new Error("This backup contains too many files.");
      expandedBytes = addEntry(expandedBytes, entry.name, entry.originalSize);
      entries.add(entry.name);
      return !metadataOnly || entry.name === "backup.json";
    },
  });
  const manifestBytes = archive["backup.json"];
  if (!manifestBytes) throw new Error("This is not a Better ePub library backup.");
  const text = decodeUtf8(manifestBytes, "The backup.json file is not valid UTF-8. Nothing was restored. Try another copy of the backup.");
  const manifest = parseManifest(text);
  for (const state of manifest.books) {
    if (!entries.has(state.source)) throw new Error("An EPUB is missing from the backup.");
  }
  return { archive, manifest, text, stored };
}

function copyProgress({ book, reviewedProgress }: Pick<BackupBookState, "book" | "reviewedProgress">) {
  const corrected = legacyPageProgress(book);
  if (corrected === undefined) return clamp(finiteNumber(book.progress, 0), 0, 1);
  return reviewedProgress === true ? book.progress : corrected;
}

function readingOrderMismatch() {
  return new Error("The EPUB reading order does not match the backup, so the saved position is uncertain. Nothing was restored.");
}

function chapterAliases(book: BookRecord, imported: BookRecord) {
  const aliases = new Map<string, ManifestLinkJson>();
  const order = book.manifest?.readingOrder;
  const actual = imported.manifest.readingOrder;
  // Review does not parse EPUBs. Verify the entire order before accepting
  // a progress correction or translating any old ZIP paths to reader links.
  if (!Array.isArray(order)) return aliases;
  const needsTranslation = order.some((link, i) =>
    typeof link?.href === "string" && link.href.includes("%") && link.href !== actual[i]?.href);
  if (!needsTranslation && legacyPageProgress(book) === undefined) return aliases;
  if (order.length !== actual.length) throw readingOrderMismatch();
  const currentHrefs = new Set([...actual, ...imported.manifest.resources].map(link => link.href));
  const savedHrefs = new Set(order.map(link => link?.href));
  for (const [i, link] of order.entries()) {
    const chapter = actual[i];
    if (typeof link?.href !== "string" || link.type !== chapter.type) throw readingOrderMismatch();
    if (link.href === chapter.href) continue;
    // Escape the literal percent once. Never decode an arbitrary URL, treat
    // a query/fragment as a filename or redirect an existing exact match.
    if (/[?#]/.test(link.href) || archiveHref(link.href) !== chapter.href
      || currentHrefs.has(link.href) || savedHrefs.has(chapter.href) || aliases.has(link.href)) {
      throw readingOrderMismatch();
    }
    aliases.set(link.href, chapter);
  }
  return aliases;
}

function describeCopy(state: Pick<BackupBookState, "book" | "reviewedProgress" | "annotations" | "sessions">) {
  const { book, annotations, sessions = [] } = state;
  return {
    title: bookTitleOrFallback(book.title),
    progress: copyProgress(state),
    ...(book.manuallyFinished && { manuallyFinished: true }),
    annotations: annotations.length,
    notes: annotations.filter(row => row.type === "note" || row.note).length,
    sessions: sessions.length,
  };
}

function locatorKey(locator: AnnotationRecord["locator"]) {
  // A JSON round trip can reorder properties at any depth in a locator.
  return JSON.stringify(locator, (_, value) => !value || typeof value !== "object" || Array.isArray(value)
    ? value
    : Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])));
}

function savedLocator(value: BookRecord["lastLocator"]) {
  return typeof value?.href === "string" && typeof value.type === "string" ? Locator.deserialize(value) : undefined;
}

function positionKey(locator: Locator) {
  const locations = locator.locations.serialize();
  // Old readers can report the chapter start as the total even when
  // the chapter and the position within it identify the same page.
  if (locations.position !== undefined && locations.progression !== undefined) delete locations.totalProgression;
  const text = locator.text?.highlight ? locator.text.serialize() : undefined;
  return locatorKey({ href: locator.href, locations, text });
}

function positionWarning(local: BookRecord, incoming: BookRecord): "removed" | "changed" | undefined {
  const current = savedLocator(local.lastLocator);
  if (!current) return;
  const next = savedLocator(incoming.lastLocator);
  if (!next) return "removed";
  if (positionKey(current) !== positionKey(next)) return "changed";
}

function sameEntry(a: AnnotationRecord, b: AnnotationRecord) {
  return a.type === b.type && (a.note ?? "") === (b.note ?? "") && (a.quote ?? "") === (b.quote ?? "")
    && a.color === b.color && JSON.stringify(a.tags ?? []) === JSON.stringify(b.tags ?? [])
    && locatorKey(a.locator) === locatorKey(b.locator);
}

function notebookChanges(local: AnnotationRecord[], incoming: AnnotationRecord[]) {
  let changed = 0;
  let removed = 0;
  // Match exact database IDs first. The same notebook imported on another
  // device can have different local keys but retain the original source ID.
  const byId = new Map(incoming.map(row => [row.id, row]));
  const unmatched = [];
  for (const row of local) {
    const match = byId.get(row.id);
    if (!match) unmatched.push(row);
    else {
      byId.delete(row.id);
      if (!sameEntry(row, match)) changed++;
    }
  }
  const bySource = new Map<string, AnnotationRecord[]>();
  for (const row of byId.values()) {
    const key = row.sourceId ?? row.id;
    const entries = bySource.get(key);
    if (entries) entries.push(row);
    else bySource.set(key, [row]);
  }
  for (const row of unmatched) {
    const match = bySource.get(row.sourceId ?? row.id)?.pop();
    if (!match) removed++;
    else if (!sameEntry(row, match)) changed++;
  }
  return changed || removed ? { changed, removed } : undefined;
}

function sessionChanges(localCount: number, incoming: ReadingSessionRecord[], owners: (ReadingSessionRecord | undefined)[]) {
  let changed = 0;
  let removed = localCount;
  // bulkGet follows the incoming ID order. IDs are unique and ownership
  // has been checked, so each match preserves one local session ID.
  for (const [index, saved] of incoming.entries()) {
    const local = owners[index];
    if (!local) continue;
    removed--;
    if (local.startedAt !== saved.startedAt || local.endedAt !== saved.endedAt
      || local.startProgress !== saved.startProgress || local.endProgress !== saved.endProgress
      || local.activeMs !== saved.activeMs || JSON.stringify(local.activeSpans) !== JSON.stringify(saved.activeSpans)) {
      changed++;
    }
  }
  return changed || removed ? { changed, removed } : undefined;
}

function settingChanges(local: ReaderPreferencesRecord | undefined, state: BackupBookState) {
  const before = normalizePreferences(local, state.book.id);
  const after = normalizePreferences(state.preferences, state.book.id);
  const changes: { setting: string; from: string; to: string }[] = [];
  function compare<K extends keyof Omit<ReaderPreferencesRecord, "bookId">>(
    key: K, setting: string, label: (value: ReaderPreferencesRecord[K]) => string,
  ) {
    if (before[key] === after[key]) return;
    const from = label(before[key]);
    const to = label(after[key]);
    // Custom typeface strings may contain arbitrary text from the file.
    changes.push({ setting, from, to: key === "fontFamily" && from === to ? "another custom typeface" : to });
  }
  const toggle = (value: boolean) => value ? "on" : "off";
  compare("screenReaderMode", "Screen reader mode", toggle);
  compare("reduceMotion", "Reduce motion", toggle);
  compare("readingRuler", "Reading ruler", toggle);
  compare("theme", "Theme", value => value === "contrast" ? "high contrast" : value);
  compare("fontSize", "Text size", value => `${value}%`);
  compare("fontFamily", "Typeface", value => TYPEFACES.get(value) ?? "custom");
  compare("flow", "Reading flow", value => value === "scrolled" ? "continuous" : "paginated");
  compare("columnCount", "Columns", String);
  compare("textAlign", "Alignment", value => value === "start" ? "book default" : value);
  compare("lineHeight", "Line height", String);
  compare("pageGutter", "Margins", value => `${value} px`);
  compare("letterSpacing", "Letter spacing", value => `${value} em`);
  compare("wordSpacing", "Word spacing", value => `${value} em`);
  return changes;
}

async function inspectBook(state: BackupBookState, phase: "review" | "confirm") {
  const id = state.book.id;
  const incomingSessions = state.sessions ?? [];
  // Annotation and session IDs are global primary keys. A restore may only
  // replace them on the same book, even if another affected book owns them.
  const [book, annotations, sessions, preferences, noteOwners, sessionOwners] = await Promise.all([
    db.books.get(id),
    db.annotations.where("bookId").equals(id).toArray(),
    db.sessions.where("bookId").equals(id).toArray(),
    db.preferences.get(id),
    db.annotations.bulkGet(state.annotations.map(row => row.id)),
    db.sessions.bulkGet(incomingSessions.map(row => row.id)),
  ]);
  if (noteOwners.some(row => row && row.bookId !== id) || sessionOwners.some(row => row && row.bookId !== id)) {
    throw new Error("A backup annotation or reading session belongs to another local book.");
  }
  if (!book && (annotations.length || sessions.length || preferences)) {
    throw new Error("Local reading data has no matching book. Restore stopped to protect it.");
  }
  // A same-count note edit is still a conflict. Keep only a digest of each
  // local copy, not an extra library of note bodies and reading history.
  // A deliberate return to the same page only changes local turn ordering.
  const local = book && { ...book, lastTurnAt: undefined };
  const bytes = new TextEncoder().encode(JSON.stringify([local, annotations, sessions, preferences]));
  const digest = await Dexie.waitFor(crypto.subtle.digest("SHA-256", bytes));
  const changes = phase === "review" && annotations.length > 0 && notebookChanges(annotations, state.annotations);
  const position = phase === "review" && book && positionWarning(book, state.book);
  const settings = phase === "review" && book ? settingChanges(preferences, state) : [];
  const history = phase === "review" && sessions.length > 0 && sessionChanges(sessions.length, incomingSessions, sessionOwners);
  return {
    fingerprint: new Uint8Array(digest).join(","),
    summary: {
      id,
      local: book ? describeCopy({ book, annotations, sessions }) : undefined,
      incoming: describeCopy(state),
      ...(position && { positionWarning: position }),
      ...(settings.length && { settingChanges: settings }),
      ...(changes && { notebookChanges: changes }),
      ...(history && { sessionChanges: history }),
    },
  };
}

export type RestoreReview = Awaited<ReturnType<typeof reviewLibraryBackup>>;
export type RestoreMode = "all" | "missing";

interface ReviewedBackup {
  text: string;
  fingerprints: string[];
  identicalIds: ReadonlySet<string>;
  missingIds?: ReadonlySet<string>;
}

async function sourceWarning(local?: Blob, incoming?: Uint8Array): Promise<"unknown" | "different" | undefined> {
  if (!local || !incoming) return "unknown";
  const same = await sameSource(local, incoming).catch(() => undefined);
  if (same === undefined) return "unknown";
  return same ? undefined : "different";
}

async function inspectBackup(file: File) {
  // Only inflate the bounded manifest. App exports store EPUBs uncompressed,
  // so we can compare directly against views of the ZIP during inspection.
  const { manifest, text, stored } = await readBackup(file, true);
  const copies = await db.transaction("r", [db.books, db.resources, db.annotations, db.preferences, db.sessions], async () => {
    const result = [];
    for (const state of manifest.books) {
      const copy = await inspectBook(state, "review");
      const incoming = copy.summary.local && stored.get(state.source);
      const local = incoming && await db.resources.get([state.book.id, "__source__.epub"]);
      result.push({ ...copy, incoming, local: local?.blob });
    }
    return result;
  });
  // Read the immutable Blob snapshots outside the transaction. Keep the
  // ZIP views and local files out of the dialog and its confirmation closure.
  const books = [];
  for (const { summary, local, incoming } of copies) {
    const warning = summary.local && await sourceWarning(local, incoming);
    books.push({ ...summary, ...(warning && { sourceWarning: warning }) });
  }
  return { text, books, fingerprints: copies.map(copy => copy.fingerprint) };
}

export async function reviewLibraryBackup(file: File) {
  const { text, books, fingerprints } = await inspectBackup(file);
  // Freeze the selection at review. Removing a local book while the dialog
  // is open must never turn a Keep into an Add.
  const missingIds = new Set(books.filter(book => !book.local).map(book => book.id));
  const identicalIds = new Set(books.filter(book => book.local && !book.sourceWarning).map(book => book.id));
  return {
    books,
    confirm: (mode: RestoreMode = "all") => restoreLibraryBackup(file, {
      text, fingerprints, identicalIds, missingIds: mode === "missing" ? missingIds : undefined,
    }),
  };
}

export async function restoreLibraryBackup(file: File, review?: ReviewedBackup) {
  const { manifest, archive, text } = await readBackup(file, false);
  if (review && review.text !== text) throw new Error("The backup changed. Select it again to review.");
  const missingIds = review?.missingIds;
  const count = missingIds?.size ?? manifest.books.length;
  if (!count) return 0;
  const plan = manifest.books.map(state => ({
    state,
    action: !missingIds ? "restore" : missingIds.has(state.book.id) ? "add" : "keep",
  } as const));

  // One transaction across all books and stores. Prepare each book in turn
  // rather than keeping an entire library of expanded EPUBs in memory.
  const restoreRevision = crypto.randomUUID();
  await db.transaction("rw", [db.books, db.resources, db.annotations, db.preferences, db.sessions], async (tx) => {
    // Recheck every target under the write lock before writing any rows.
    // Edits to books we are keeping do not invalidate the selection.
    for (const [index, { state, action }] of plan.entries()) {
      if (action === "keep") continue;
      const { fingerprint } = await inspectBook(state, "confirm");
      // Never overwrite a different or unreadable source without a warning,
      // even if only the resource changed while the dialog was open.
      const verify = review?.identicalIds.has(state.book.id);
      const original = verify ? await db.resources.get([state.book.id, "__source__.epub"]) : undefined;
      const changed = verify && await Dexie.waitFor(sourceWarning(original?.blob, archive[state.source]));
      if (review && (changed || fingerprint !== review.fingerprints[index])) {
        throw new Error("Your library changed during review. Nothing was restored. Select the backup again to review.");
      }
      if (action === "add" && await db.resources.where("bookId").equals(state.book.id).count()) {
        throw new Error("Local resources have no matching book. Restore stopped to protect them.");
      }
    }
    for (const { state, action } of plan) {
      await restoreBook(state, archive[state.source], restoreRevision, action);
    }
    // The native transaction also covers an enclosing Dexie transaction, if any.
    tx.idbtrans.addEventListener("complete", () => notifyLibraryChange(), { once: true });
  });
  return count;
}

async function restoreBook(
  state: BackupBookState, source: Uint8Array | undefined, restoreRevision: string, action: "restore" | "add" | "keep",
) {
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
  if (!imported.generatedIdentifier && typeof saved === "string" && saved.trim() && saved !== identifier) {
    // A UUID can be a publication ID. Discard it only when explicitly marked as a legacy notebook alias.
    if (saved !== state.book.legacyAnnotationIdentifier || !LEGACY_UUID.test(saved)) {
      throw new Error("The EPUB identifier does not match its backup entry. Nothing was restored.");
    }
  }
  const bookId = state.book.id;
  const aliases = chapterAliases(state.book, imported.book);
  function restoreLocator(locator: AnnotationRecord["locator"]) {
    const path = locator.href.split(/[?#]/, 1)[0];
    const chapter = aliases.get(path);
    if (!chapter) return locator;
    if (chapter.type !== locator.type) throw readingOrderMismatch();
    return { ...locator, href: chapter.href + locator.href.slice(path.length) };
  }
  const locator = state.book.lastLocator;
  const lastLocator = savedLocator(locator) ? restoreLocator(locator) : undefined;
  const restoredBook: BookRecord = {
    ...imported.book,
    id: bookId,
    restoreRevision,
    importedAt: finiteNumber(state.book.importedAt, imported.book.importedAt),
    lastOpenedAt: finiteNumber(state.book.lastOpenedAt, imported.book.lastOpenedAt),
    progress: copyProgress(state),
    ...(state.book.manuallyFinished && { manuallyFinished: true }),
    lastLocator,
  };
  // Validate even the EPUBs we are skipping, without touching their local copies.
  if (action === "keep") return;
  if (imported.generatedIdentifier) {
    // Old exports used randomUUID() when the EPUB lacked an identifier.
    // Preserve only that notebook alias. Later backups carry it alongside
    // the digest, which must still match the embedded EPUB.
    const alias = saved === identifier ? state.book.legacyAnnotationIdentifier : saved;
    if (typeof alias === "string" && LEGACY_UUID.test(alias)) {
      restoredBook.legacyAnnotationIdentifier = alias;
    }
  }
  const resources = imported.resources.map((resource) => ({ ...resource, bookId }));
  const annotations = aliases.size
    ? state.annotations.map(row => ({ ...row, locator: restoreLocator(row.locator) }))
    : state.annotations;
  const preferences = normalizePreferences(state.preferences, bookId);
  const sessions = state.sessions ?? [];

  if (action === "add") {
    await db.books.add(restoredBook);
    await db.resources.bulkAdd(resources);
    await db.preferences.add(preferences);
  } else {
    await Promise.all([
      db.resources.where("bookId").equals(bookId).delete(),
      db.annotations.where("bookId").equals(bookId).delete(),
      db.sessions.where("bookId").equals(bookId).delete(),
    ]);
    await db.books.put(restoredBook);
    await db.resources.bulkPut(resources);
    await db.preferences.put(preferences);
  }
  if (annotations.length) await db.annotations.bulkAdd(annotations);
  if (sessions.length) await db.sessions.bulkAdd(sessions);
}

function validActiveSpans({ activeSpans, startedAt, endedAt, activeMs }: ReadingSessionRecord) {
  if (!Array.isArray(activeSpans) || !activeSpans.length) return false;
  let previousEnd = startedAt;
  let duration = 0;
  for (const span of activeSpans) {
    if (!Array.isArray(span) || span.length !== 2) return false;
    const [start, end] = span;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)
      || start < previousEnd || end <= start || end > endedAt) return false;
    duration += end - start;
    previousEnd = end;
  }
  return duration === activeMs;
}

function normalizeSessions(sessions: ReadingSessionRecord[], book: BookRecord): ReadingSessionRecord[] {
  return sessions.map((session, index) => {
    const startedAt = finiteNumber(session.startedAt, 0);
    const endedAt = finiteNumber(session.endedAt, 0);
    if (startedAt <= 0 || endedAt < startedAt) {
      throw new Error(`Reading session ${index + 1} for “${book.title}” has invalid start or end times. Nothing was restored.`);
    }
    if (session.activeSpans !== undefined && !validActiveSpans(session)) {
      throw new Error(`Reading session ${index + 1} for “${book.title}” has invalid visible spans. Nothing was restored.`);
    }
    return {
      id: session.id,
      bookId: book.id,
      startedAt,
      endedAt,
      ...(session.activeSpans !== undefined && { activeSpans: session.activeSpans }),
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
    if (typeof state.book.title !== "string") throw new Error("A backup book has no title.");
    // Older imports could save an empty filename stem. Review and confirmation
    // must agree on the fallback, including the title check against the EPUB.
    state.book.title = bookTitleOrFallback(state.book.title);
    if (state.book.manuallyFinished !== undefined && typeof state.book.manuallyFinished !== "boolean") {
      throw new Error(`The finish status for “${state.book.title}” is invalid. Nothing was restored.`);
    }
    if (state.reviewedProgress !== undefined && typeof state.reviewedProgress !== "boolean") {
      throw new Error(`The reviewed progress flag for “${state.book.title}” is invalid. Nothing was restored.`);
    }
    // Only the local database can identify an imported or restored copy.
    delete state.book.importRevision;
    delete state.book.restoreRevision;
    delete state.book.lastTurnAt;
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
  return withScreenReaderLayout({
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
  });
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
