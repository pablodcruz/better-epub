import Dexie, { type EntityTable, type Table } from "dexie";
import { Locator } from "@readium/shared";
import { legacyPageProgress, readingStatus } from "./navigation";
import type {
  AnnotationRecord,
  BookRecord,
  ReaderPreferencesRecord,
  ReadingSessionRecord,
  ResourceRecord,
} from "./types";

export const DEFAULT_PREFERENCES: Omit<ReaderPreferencesRecord, "bookId"> = {
  flow: "paginated",
  theme: "paper",
  fontFamily: "Charter, 'Iowan Old Style', Georgia, serif",
  fontSize: 100,
  lineHeight: 1.5,
  letterSpacing: 0,
  wordSpacing: 0,
  pageGutter: 24,
  columnCount: 1,
  textAlign: "start",
  reduceMotion: false,
  screenReaderMode: false,
  readingRuler: false,
};

export const TYPEFACES: ReadonlyMap<string, string> = new Map([
  [DEFAULT_PREFERENCES.fontFamily, "Book serif"],
  ["Inter, system-ui, sans-serif", "Clean sans"],
  ["Atkinson Hyperlegible, system-ui, sans-serif", "Accessible sans"],
  ["Georgia, serif", "Georgia"],
]);

class BetterEpubDatabase extends Dexie {
  books!: EntityTable<BookRecord, "id">;
  resources!: Table<ResourceRecord, [string, string]>;
  annotations!: EntityTable<AnnotationRecord, "id">;
  preferences!: EntityTable<ReaderPreferencesRecord, "bookId">;
  sessions!: EntityTable<ReadingSessionRecord, "id">;

  constructor() {
    super("better-epub");
    this.version(1).stores({
      books: "id, title, importedAt, lastOpenedAt",
      resources: "[bookId+path], bookId, path",
      annotations: "id, bookId, [bookId+createdAt]",
      preferences: "bookId",
    });
    this.version(2).stores({
      sessions: "id, bookId, [bookId+startedAt], startedAt",
    });
  }
}

export const db = new BetterEpubDatabase();

// Restore can compare against an existing view of the backup. Read only one
// chunk of each Blob at a time. A missing or short read is inconclusive.
export async function sameSource(original: Blob, incoming: Blob | Uint8Array) {
  const size = "size" in incoming ? incoming.size : incoming.byteLength;
  if (!original.size || !size) return undefined;
  if (original.size !== size) return false;
  const chunk = 1024 * 1024;
  for (let start = 0; start < original.size; start += chunk) {
    const end = Math.min(original.size, start + chunk);
    const a = new Uint8Array(await original.slice(start, end).arrayBuffer());
    const b = "size" in incoming
      ? new Uint8Array(await incoming.slice(start, end).arrayBuffer())
      : incoming.subarray(start, end);
    if (a.length !== end - start || b.length !== a.length) return undefined;
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return false;
    }
  }
  return true;
}

export async function saveImportedBook(book: BookRecord, resources: ResourceRecord[]) {
  const added = await db.transaction("rw", db.books, db.resources, db.preferences, async () => {
    const existing = await db.books.get(book.id);
    if (existing) {
      // The ID uses identifier, filename and size. Check the actual bytes
      // under the write lock so another tab cannot replace the original.
      const original = await db.resources.get([book.id, "__source__.epub"]);
      const incoming = resources.find(row => row.path === "__source__.epub" && row.bookId === book.id);
      if (original && incoming && await Dexie.waitFor(sameSource(original.blob, incoming.blob)).catch(() => false)) {
        return false;
      }
      throw new Error(`“${existing.title}” is already in your library. The files could not be verified as identical. Rename the incoming EPUB to import it separately.`);
    }
    await db.books.add(book);
    await db.resources.bulkPut(resources);
    if (!await db.preferences.get(book.id)) {
      await db.preferences.put({ bookId: book.id, ...DEFAULT_PREFERENCES });
    }
    return true;
  });
  if (added) notifyLibraryChange(book.id);
  return added;
}

// A fresh import can reuse the ID, timestamp and all metadata. Keep the
// immutable fields for older libraries, never progress or lastOpenedAt.
export function bookCopyKey(book: BookRecord) {
  return JSON.stringify([
    book.id, book.importRevision, book.restoreRevision, book.importedAt,
    book.title, book.author, book.size, book.manifest.metadata.identifier,
  ]);
}

export async function removeBook(book: BookRecord) {
  const bookId = book.id;
  const result = await db.transaction<"removed" | "missing" | "replaced">(
    "rw",
    [db.books, db.resources, db.annotations, db.preferences, db.sessions],
    async () => {
      // Restores and fresh imports can reuse an ID. Check the copy the user
      // confirmed under the delete lock, allowing ordinary reading updates.
      const current = await db.books.get(bookId);
      if (!current) return "missing";
      if (bookCopyKey(current) !== bookCopyKey(book)) return "replaced";

      await Promise.all([
        db.books.delete(bookId),
        db.resources.where("bookId").equals(bookId).delete(),
        db.annotations.where("bookId").equals(bookId).delete(),
        db.preferences.delete(bookId),
        db.sessions.where("bookId").equals(bookId).delete(),
      ]);
      return "removed";
    },
  );
  if (result === "removed") notifyLibraryChange(bookId);
  return result;
}

export async function updateBook(book: BookRecord, patch: Partial<Pick<BookRecord, "lastOpenedAt" | "lastLocator" | "progress">>) {
  const updated = await withCurrentBook(book, "books", async current => {
    const next = { ...current, ...patch };
    await db.books.put(next);
    return next;
  });
  if (updated) notifyLibraryChange(book.id);
  return updated;
}

export function toggleManualFinish(book: BookRecord) {
  return saveReaderChange(book, "books", async current => {
    // Apply only the action shown on this card. Another tab may have marked
    // the same copy or reached the automatic threshold since it was rendered.
    if (current.manuallyFinished !== book.manuallyFinished) return false;
    if (book.manuallyFinished) {
      delete current.manuallyFinished;
    } else {
      if (readingStatus({ progress: legacyPageProgress(current) ?? current.progress }) === "finished") return false;
      current.manuallyFinished = true;
    }
    await db.books.put(current);
    return true;
  });
}

type ReaderStore = "books" | "sessions" | "annotations" | "preferences";

// A tab can miss the entire remove/import sequence. Check the copy under
// the same write lock as the mutation, even for an async annotation import.
function withCurrentBook<T>(book: BookRecord, store: ReaderStore, write: (current: BookRecord) => Promise<T>) {
  return db.transaction("rw", [db.books, db[store]], async () => {
    const current = await db.books.get(book.id);
    if (!current || bookCopyKey(current) !== bookCopyKey(book)) return false as const;
    return write(current);
  });
}

export async function saveReaderChange(
  book: BookRecord,
  store: ReaderStore,
  write: (current: BookRecord) => Promise<unknown>,
  onStale?: () => void,
) {
  // Distinguish a stale copy from a callback that found no change to save.
  const result = await withCurrentBook(book, store, async current => (await write(current)) === false ? "unchanged" : "saved");
  if (result === false) onStale?.();
  const saved = result === "saved";
  if (saved && (store === "books" || store === "sessions")) notifyLibraryChange(book.id);
  return saved;
}

export function getAnnotationExportSnapshot(book: BookRecord) {
  // Read the copy and its notes in a single snapshot.
  return db.transaction("r", db.books, db.annotations, async () => {
    const current = await db.books.get(book.id);
    if (!current || bookCopyKey(current) !== bookCopyKey(book)) return;
    const annotations = await db.annotations.where("bookId").equals(book.id).sortBy("createdAt");
    return { book: current, annotations };
  });
}

// Compare the fields shared by both exports. An archive recreates the locator
// and supplies an explicit highlight color even for an uncolored bookmark.
function notebookContent(row: AnnotationRecord) {
  const highlight = row.locator?.text?.highlight;
  return {
    type: row.type, color: row.color ?? "yellow", tags: row.tags ?? [],
    note: row.note ?? "",
    quote: row.quote?.trim() ? row.quote : typeof highlight === "string" && highlight.trim() ? highlight : "",
  };
}

type NotebookContent = ReturnType<typeof notebookContent>;
export type NotebookDifference = { saved: NotebookContent; incoming: NotebookContent };

function sameContent(a: NotebookContent, b: NotebookContent) {
  return a.type === b.type && a.note === b.note && a.quote === b.quote && a.color === b.color
    && a.tags.length === b.tags.length && a.tags.every((tag, i) => tag === b.tags[i]);
}

export function saveImportedAnnotations(book: BookRecord, incoming: AnnotationRecord[]) {
  return withCurrentBook(book, "annotations", async () => {
    // Read and insert under one lock. A second tab sees the first import,
    // and a matching ID never replaces a local edit or a different book.
    const saved = await db.annotations.where("bookId").equals(book.id).toArray();
    const seen = new Map(saved.map(row => [row.id, row]));
    for (const row of saved) if (row.sourceId && !seen.has(row.sourceId)) seen.set(row.sourceId, row);
    const differences: NotebookDifference[] = [];
    const added = incoming.filter(row => {
      if (row.bookId !== book.id) throw new Error("An annotation belongs to another book.");
      const key = row.sourceId ?? row.id;
      const kept = seen.get(key);
      if (kept) {
        const local = notebookContent(kept);
        const candidate = notebookContent(row);
        if (!sameContent(local, candidate)) differences.push({ saved: local, incoming: candidate });
        return false;
      }
      seen.set(key, row);
      return true;
    });
    if (added.length) await db.annotations.bulkAdd(added);
    return { annotations: [...saved, ...added], added: added.length, skipped: incoming.length - added.length, differences };
  });
}

export function changeAnnotation(
  book: BookRecord,
  expected: AnnotationRecord,
  patch: Pick<AnnotationRecord, "note" | "color" | "tags"> | null,
) {
  return withCurrentBook(book, "annotations", async () => {
    const current = await db.annotations.get(expected.id);
    if (!current || current.bookId !== book.id) return { saved: false, annotation: undefined };
    // Edits can share a millisecond. Compare the entire snapshot the reader saw.
    if (JSON.stringify(current) !== JSON.stringify(expected)) return { saved: false, annotation: current };

    if (!patch) {
      await db.annotations.delete(current.id);
      return { saved: true, annotation: undefined };
    }
    const { note, color, tags } = patch;
    const annotation = { ...current, note, color, tags, updatedAt: Date.now() };
    await db.annotations.put(annotation);
    return { saved: true, annotation };
  });
}

export function saveReadingPosition(
  book: BookRecord, locator: Locator, progress: number, onStale?: () => void,
  source: "navigation" | "layout" = "navigation",
  checkpoint?: ReadingSessionRecord,
  turnedAt?: number,
) {
  const next = locator.serialize();
  // The copy guard always locks books. Include sessions so backups can only
  // observe a page turn and its reading time together.
  return saveReaderChange(book, checkpoint ? "sessions" : "books", async (current) => {
    // Readium can report the existing locator as soon as its frame is ready.
    // That is not a page turn, and should not make a restored book look newly opened.
    const previous = current.lastLocator && Locator.deserialize(current.lastLocator)?.serialize();
    const samePosition = previous && JSON.stringify(previous) === JSON.stringify(next);
    // A delayed initial report may seed a new book or repair the exact page.
    // Another window can have turned the page before we acquired the lock.
    if (source === "layout" && current.lastLocator && !samePosition) return false;
    // Even an older turn belongs in its own window's reading history.
    if (checkpoint) await db.sessions.put(checkpoint);
    if (turnedAt !== undefined) {
      // A quicker exit in another window can commit a later turn first.
      // Ignore timestamps already seen at open in case the clock went
      // backwards between browser launches.
      if (current.lastTurnAt !== undefined && current.lastTurnAt !== book.lastTurnAt
        && current.lastTurnAt > turnedAt) return !!checkpoint;
      // A deliberate return to the stored page also outranks pending turns.
      current.lastTurnAt = turnedAt;
    }
    const moved = !samePosition || current.progress !== progress;
    if (moved) {
      // Older backups saved the chapter start even when the locator was farther in.
      if (!samePosition) current.lastOpenedAt = Date.now();
      current.lastLocator = next;
      current.progress = progress;
    }
    if (moved || turnedAt !== undefined) await db.books.put(current);
    return moved || !!checkpoint;
  }, onStale);
}

export function subscribeLibraryChanges(listener: (bookId?: string) => void) {
  if (!("BroadcastChannel" in globalThis)) return () => undefined;
  const channel = new BroadcastChannel("better-epub-library");
  channel.addEventListener("message", (event) => listener(typeof event.data?.bookId === "string" ? event.data.bookId : undefined));
  return () => channel.close();
}

export function notifyLibraryChange(bookId?: string) {
  if (!("BroadcastChannel" in globalThis)) return;
  const channel = new BroadcastChannel("better-epub-library");
  channel.postMessage({ bookId, at: Date.now() });
  channel.close();
}

// Older settings can contain a layout that conflicts with screen reader mode.
// Apply the same rule to snapshots and edits without writing on read.
export function withScreenReaderLayout(preferences: ReaderPreferencesRecord): ReaderPreferencesRecord {
  return preferences.screenReaderMode
    ? { ...preferences, flow: "scrolled", columnCount: 1 }
    : preferences;
}

export async function getPreferences(bookId: string) {
  const stored = await db.preferences.get(bookId);
  return withScreenReaderLayout({ bookId, ...DEFAULT_PREFERENCES, ...stored });
}

export function savePreferences(book: BookRecord, changes: Partial<Omit<ReaderPreferencesRecord, "bookId">>) {
  return withCurrentBook(book, "preferences", async () => {
    // Another tab may have changed unrelated controls since this reader opened.
    const next = withScreenReaderLayout({ ...await getPreferences(book.id), ...changes, bookId: book.id });
    await db.preferences.put(next);
    return next;
  });
}

// Browser storage reporting and protection are independent of IndexedDB.
// Some browsers throw on access, others reject the returned promise.
async function optionalStorage<T>(read: () => Promise<T> | undefined) {
  try {
    return await read();
  } catch {
    return undefined;
  }
}

export function requestPersistentStorage() {
  return optionalStorage(() => navigator.storage?.persist?.());
}

export function getStorageStatus() {
  return {
    estimate: optionalStorage(() => navigator.storage?.estimate?.()),
    persisted: optionalStorage(() => navigator.storage?.persisted?.()),
  };
}
