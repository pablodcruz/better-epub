import { downloadCatalogEpub } from "./lib/catalog-download";
import { repairChapterImages } from "./lib/chapter-images";
import { repairMissingCover } from "./lib/cover-fallback";
import { useCallback, useEffect, useEffectEvent, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  EpubNavigator,
  EpubPreferences,
  TextAlignment as ReadiumTextAlignment,
  type EpubNavigatorListeners,
} from "@readium/navigator";
import { DecorationStyleType, type BasicTextSelection } from "@readium/navigator-html-injectables";
import { Link, Locator, type Publication } from "@readium/shared";
import {
  bookCopyKey,
  changeAnnotation,
  db,
  getAnnotationExportSnapshot,
  getPreferences,
  getStorageStatus,
  type NotebookDifference,
  removeBook,
  requestPersistentStorage,
  saveImportedAnnotations,
  saveImportedBook,
  savePreferences,
  subscribeLibraryChanges,
  saveReaderChange,
  toggleManualFinish,
  TYPEFACES,
  updateBook,
  withScreenReaderLayout,
} from "./lib/db";
import { bookTitleOrFallback, importEpub } from "./lib/epub";
import { isEpubCandidate } from "./lib/epub-file";
import { getWeeklyReadingMinutes, startReadingSession } from "./lib/reading-session";
import { bookmarkLocation, createPositions, createPublication, flattenToc, selectionWithContext } from "./lib/readium";
import { archiveHref, archivePathFromHref, virtualBookBase } from "./lib/paths";
import {
  createAnnotationDownloads,
  importAnnotations,
  type AnnotationExportFormat,
} from "./lib/annotations";
import { createLibraryBackup, reviewLibraryBackup, type RestoreMode, type RestoreReview } from "./lib/backup";
import { documentFootnote, extractFootnote, footnoteTarget, type FootnoteTarget } from "./lib/footnotes";
import { legacyPageProgress, pageTurnForKey, pageTurnForSwipe, readingProgress, readingStatus, type PageTurn } from "./lib/navigation";
import { adjacentResourceLocator, loadSpeechSegments, SPEECH_BATCH_SIZE, speechInView, SpeechPositionError, type SpeechSegment } from "./lib/read-aloud";
import { createBookSearch, SEARCH_PAGE_SIZE, searchBreaks, type SearchPage } from "./lib/search";
import type {
  AnnotationRecord,
  BookRecord,
  ManifestLinkJson,
  ReaderPreferencesRecord,
} from "./lib/types";

type LibraryMessage = string | { bookKey: string; text: string };
const messageText = (message: LibraryMessage) => typeof message === "string" ? message : message.text;

interface LibraryState {
  books: BookRecord[];
  selection?: { bookId: string; opening: boolean };
  message: LibraryMessage;
}

const REMOVED_BOOK = "This book was removed from your library in another tab.";
const STALE_BOOK = "This book was removed from your library, restored or replaced in another tab.";
interface StorageStatus {
  usage?: number;
  persisted?: boolean;
  notice?: string;
}
type FileLaunchConsumer = (launch: { files: FileSystemFileHandle[] }) => void;
interface FileLaunchQueue {
  setConsumer(consume: FileLaunchConsumer): void;
}

type InstallPromptEvent = Event & {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
};
const VOICE_ERROR = "Read aloud stopped because the system voice could not continue.";
type ReadAloudStatus = "idle" | "loading" | "playing" | "paused";
interface SpeechQueue {
  batches: ReturnType<typeof loadSpeechSegments>;
  segments: SpeechSegment[];
  index: number;
}
interface SpeechSettings {
  rate: number;
  voices: SpeechSynthesisVoice[];
  voice: SpeechSynthesisVoice | null;
}
type LibraryFilter = "all" | "unread" | "reading" | "finished";
const LIBRARY_HEADINGS = { all: "All books", unread: "Unread books", reading: "Continue reading", finished: "Finished books" };
type LibrarySort = "recent" | "title" | "author" | "progress";
interface CatalogBook {
  id: string;
  title: string;
  author: string;
  description: string;
  category: string;
  fileName: string;
  downloadUrl: string;
  pageUrl: string;
}

const FREE_BOOKS: CatalogBook[] = [
  { id: "dracula", title: "Dracula", author: "Bram Stoker", category: "Gothic horror", description: "Letters, journals, and newspaper clippings assemble a foundational vampire story.", fileName: "bram-stoker_dracula.epub", downloadUrl: "https://standardebooks.org/ebooks/bram-stoker/dracula/downloads/bram-stoker_dracula.epub?source=download", pageUrl: "https://standardebooks.org/ebooks/bram-stoker/dracula" },
  { id: "pride", title: "Pride and Prejudice", author: "Jane Austen", category: "Classic fiction", description: "A sharp comedy of manners about family, judgment, and unexpected affection.", fileName: "jane-austen_pride-and-prejudice.epub", downloadUrl: "https://standardebooks.org/ebooks/jane-austen/pride-and-prejudice/downloads/jane-austen_pride-and-prejudice.epub?source=download", pageUrl: "https://standardebooks.org/ebooks/jane-austen/pride-and-prejudice" },
  { id: "dorian", title: "The Picture of Dorian Gray", author: "Oscar Wilde", category: "Gothic fiction", description: "A beautiful portrait bears the cost of its subject’s pursuit of eternal youth.", fileName: "oscar-wilde_the-picture-of-dorian-gray.epub", downloadUrl: "https://standardebooks.org/ebooks/oscar-wilde/the-picture-of-dorian-gray/downloads/oscar-wilde_the-picture-of-dorian-gray.epub?source=download", pageUrl: "https://standardebooks.org/ebooks/oscar-wilde/the-picture-of-dorian-gray" },
  { id: "sherlock", title: "The Adventures of Sherlock Holmes", author: "Arthur Conan Doyle", category: "Mystery", description: "Twelve cases showcase Holmes and Watson at their most observant and inventive.", fileName: "arthur-conan-doyle_the-adventures-of-sherlock-holmes.epub", downloadUrl: "https://standardebooks.org/ebooks/arthur-conan-doyle/the-adventures-of-sherlock-holmes/downloads/arthur-conan-doyle_the-adventures-of-sherlock-holmes.epub?source=download", pageUrl: "https://standardebooks.org/ebooks/arthur-conan-doyle/the-adventures-of-sherlock-holmes" },
  { id: "frankenstein", title: "Frankenstein", author: "Mary Shelley", category: "Science fiction", description: "An ambitious experiment gives life to a being its creator immediately rejects.", fileName: "mary-shelley_frankenstein.epub", downloadUrl: "https://standardebooks.org/ebooks/mary-shelley/frankenstein/downloads/mary-shelley_frankenstein.epub?source=download", pageUrl: "https://standardebooks.org/ebooks/mary-shelley/frankenstein" },
];

const layoutHint = "Turn off Screen reader mode in Appearance to change columns or switch to pages.";

export default function App() {
  const [{ books, selection, message }, setLibrary] = useState<LibraryState>({ books: [], message: "" });
  const [interrupted, setInterrupted] = useState<InterruptedDraft[]>([]);
  const refreshId = useRef(0);
  const setMessage = useCallback((message: LibraryMessage) => setLibrary((state) => ({ ...state, message })), []);
  const [readingMinutes, setReadingMinutes] = useState(0);
  const [importing, setImporting] = useState(false);
  const [managingLibrary, setManagingLibrary] = useState(false);
  const [restoreReview, setRestoreReview] = useState<RestoreReview | null>(null);
  const [storageStatus, setStorageStatus] = useState<StorageStatus>({});
  const protectionRequest = useRef(0);
  const [installPrompt, setInstallPrompt] = useState<InstallPromptEvent | null>(null);

  const loadLibrary = useCallback(async (id: number, reader?: BookRecord) => {
    const nextBooks = await db.books.orderBy("lastOpenedAt").reverse().toArray();
    if (id !== refreshId.current) return;
    // Page turns also notify the library. Defer the history scan until we
    // return to the shelf, unless the open copy was removed or replaced.
    const stillReading = reader && nextBooks.some(book => book.id === reader.id && bookCopyKey(book) === bookCopyKey(reader));
    const nextMinutes = stillReading ? undefined : await getWeeklyReadingMinutes();
    // A slower, older snapshot must not undo a newer removal or restore.
    if (id !== refreshId.current) return;
    setLibrary((state) => {
      const selected = state.selection;
      if (selected) {
        const next = nextBooks.find(book => book.id === selected.bookId);
        if (!next) return { books: nextBooks, message: REMOVED_BOOK };
        const previous = state.books.find(book => book.id === selected.bookId);
        // A restore remounts the reader at the reviewed position. If the
        // removal notification was missed, never auto-open a fresh import.
        if (previous && bookCopyKey(next) !== bookCopyKey(previous)
          && (!next.restoreRevision || next.restoreRevision === previous.restoreRevision)) {
          return { books: nextBooks, message: `“${bookTitleOrFallback(previous.title)}” was replaced in another tab. Choose a book to open.` };
        }
      }
      return { ...state, books: nextBooks };
    });
    if (nextMinutes !== undefined) setReadingMinutes(nextMinutes);
  }, []);

  // A restore broadcasts a change even to this tab. Keep the dialog open
  // until the latest shelf read settles, whichever request started it.
  const restoreDisplay = useRef<((success: boolean) => void) | null>(null);
  const refresh = useCallback(async (reader?: BookRecord) => {
    const id = ++refreshId.current;
    const finish = restoreDisplay.current;
    const result = loadLibrary(id, reader);
    if (!finish) return result;
    const success = await result.then(() => true, () => false);
    if (id !== refreshId.current) return;
    restoreDisplay.current = null;
    finish(success);
  }, [loadLibrary]);

  useEffect(() => {
    void refresh();
    // A pending book read must not start a history scan after unmount.
    return () => { ++refreshId.current; };
  }, [refresh]);

  const book = books.find(candidate => candidate.id === selection?.bookId);
  // A notification can supersede the return refresh before React renders
  // the shelf. Only that exact selection has closed, even on a quick reopen.
  const closedSelection = useRef<LibraryState["selection"]>(undefined);
  const refreshOnChange = useEffectEvent(() => refresh(selection === closedSelection.current ? undefined : book));
  useEffect(() => subscribeLibraryChanges(refreshOnChange), []);

  useEffect(() => {
    if (selection) return;
    const onVisibility = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [refresh, selection]);

  // Neither optional browser query should delay the library or the other query.
  useEffect(() => {
    let current = true;
    const request = protectionRequest.current;
    const { estimate, persisted } = getStorageStatus();
    void estimate.then(value => {
      if (current) setStorageStatus(status => ({ ...status, usage: value?.usage }));
    });
    void persisted.then(value => {
      if (current && request === protectionRequest.current) {
        setStorageStatus(status => ({ ...status, persisted: value }));
      }
    });
    return () => { current = false; };
  }, [books]);

  const protectLibrary = useCallback(async (manual = false) => {
    const request = ++protectionRequest.current;
    const persisted = await requestPersistentStorage();
    if (request !== protectionRequest.current || (!manual && !persisted)) return;
    // Ignore an older status query even if it started during this request.
    ++protectionRequest.current;
    const notice = manual && !persisted
      ? persisted === false ? "Protection declined. Keep a backup." : "Protection unavailable. Keep a backup."
      : undefined;
    setStorageStatus(status => ({ ...status, persisted, notice }));
  }, []);

  useEffect(() => {
    const handleInstallPrompt = (event: Event) => {
      event.preventDefault();
      setInstallPrompt(event as InstallPromptEvent);
    };
    const handleInstalled = () => setInstallPrompt(null);
    window.addEventListener("beforeinstallprompt", handleInstallPrompt);
    window.addEventListener("appinstalled", handleInstalled);
    return () => {
      window.removeEventListener("beforeinstallprompt", handleInstallPrompt);
      window.removeEventListener("appinstalled", handleInstalled);
    };
  }, []);

  const handleImport = useCallback(async (files: FileList | File[], unreadable = 0) => {
    const warning = unreadable
      ? `${unreadable} ${unreadable === 1 ? "file" : "files"} could not be read. Choose ${unreadable === 1 ? "it" : "them"} again to retry.`
      : "";
    const candidates = [...files].filter(isEpubCandidate);
    if (candidates.length === 0) {
      const message = warning || "Choose an EPUB file to import.";
      setMessage(message);
      return { message, invalidArchive: false };
    }
    setImporting(true);
    setMessage("");
    try {
      let invalidArchive = false;
      const added: string[] = [];
      const existing: string[] = [];
      const failures: string[] = warning ? [warning] : [];
      for (const file of candidates) {
        try {
          const { book, resources } = await importEpub(file);
          if (await saveImportedBook(book, resources)) added.push(book.title);
          else existing.push(book.title);
        } catch (error) {
          const reason = error instanceof Error && !(error instanceof DOMException)
            ? error.message : "The EPUB could not be imported.";
          const damaged = /invalid zip data/i.test(reason);
          invalidArchive ||= damaged;
          failures.push(`${file.name} — ${damaged ? "The EPUB is incomplete or damaged. Try downloading it again." : reason}`);
        }
      }
      if (added.length) void protectLibrary();
      await refresh().catch(() => failures.push("Reload to see the latest library."));
      const summary = [];
      if (added.length) {
        summary.push(added.length === 1 ? `“${added[0]}” imported locally.` : `${added.length} books imported locally.`);
      }
      if (existing.length) {
        summary.push(existing.length === 1 ? `“${existing[0]}” is already in your library.` : `${existing.length} books already in your library.`);
      }
      const message = [...summary, ...failures].join(" ");
      setMessage(message);
      return { message, invalidArchive };
    } finally {
      setImporting(false);
    }
  }, [refresh, protectLibrary]);

  // The window has one consumer, including across Strict Mode effect replays.
  // A later launch must wait for earlier file reads and database writes.
  const launchRegistered = useRef(false);
  useEffect(() => {
    const queue = (window as Window & { launchQueue?: FileLaunchQueue }).launchQueue;
    if (launchRegistered.current || typeof queue?.setConsumer !== "function") return;
    let pending = Promise.resolve();
    const consume: FileLaunchConsumer = ({ files }) => {
      if (!files.length) return;
      pending = pending.then(async () => {
        const opened: File[] = [];
        for (const handle of files) {
          try {
            opened.push(await handle.getFile());
          } catch {
            // Permission may have been revoked for just one file.
          }
        }
        await handleImport(opened, files.length - opened.length);
      }).catch(() => setMessage("The files could not be imported. Choose them again to retry."));
      return pending;
    };
    launchRegistered.current = true;
    try {
      queue.setConsumer(consume);
    } catch {
      // The optional API can be unavailable even if exposed by the browser.
      if (location.search === "?import=epub") setMessage("Choose your EPUB file in the library to import it.");
    }
  }, [handleImport, setMessage]);

  useEffect(() => {
    const url = new URL(window.location.href);
    if (url.searchParams.get("shared") !== "1") return;
    window.history.replaceState({}, "", `${url.pathname}${url.hash}`);
    void consumeSharedEpubs().then((files) => {
      if (files.length) return handleImport(files);
      setMessage("No shared EPUB was found. Choose the file again to import it.");
    }).catch((error) => setMessage(error instanceof Error ? error.message : "The shared EPUB could not be opened."));
  }, [handleImport]);

  const handleBackup = useCallback(async (book?: BookRecord) => {
    const title = book && bookTitleOrFallback(book.title);
    const report = (text: string) => setMessage(book ? { bookKey: bookCopyKey(book), text } : text);
    setManagingLibrary(true);
    setMessage("");
    try {
      const backup = await createLibraryBackup(book);
      downloadBlob(backup.blob, backup.name);
      const { missingChapterTitles: missing, uncheckedChapterTitles: unchecked, bookCount } = backup;
      if (missing.length || unchecked.length) {
        const notice = ["Backup download requested."];
        if (missing.length) {
          notice.push(`Better ePub cannot restore this backup because ${backupTitles(missing)} ${missing.length === 1 ? "is" : "are"} missing a required chapter.`);
        }
        if (unchecked.length) {
          notice.push(`Better ePub could not check required chapters in ${backupTitles(unchecked)}.`);
          if (!missing.length) notice.push("This backup may not restore.");
        }
        notice.push("Keep your originals and the reading data on this device.");
        if (missing.length + unchecked.length < bookCount) {
          notice.push("Choose “Back up book” on each unaffected title to save it separately.");
        }
        report(notice.join(" "));
        return;
      }
      const subject = book ? `“${title}”` : `${backup.bookCount} ${backup.bookCount === 1 ? "book" : "books"}`;
      report(`Backup download requested for ${subject} with reading progress, history, preferences, and notes. Check that the file was saved before removing any original copies.`);
    } catch (error) {
      const reason = error instanceof Error ? error.message : "The backup could not be created.";
      if (book && !reason.includes(`“${title}”`)) report(`Could not back up “${title}”. ${reason}`);
      else if (!book && books.length > 1) report(`${reason} To save individual titles with their reading data, choose “Back up book” on each card.`);
      else report(reason);
    } finally {
      setManagingLibrary(false);
    }
  }, [books.length, setMessage]);

  const handleRestore = useCallback(async (file: File) => {
    setManagingLibrary(true);
    setMessage("");
    try {
      const review = await reviewLibraryBackup(file);
      if (review.books.length) setRestoreReview(review);
      else setMessage("This backup contains no books.");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "The backup could not be reviewed.");
    } finally {
      setManagingLibrary(false);
    }
  }, []);

  const confirmRestore = async (mode: RestoreMode) => {
    if (!restoreReview || managingLibrary) return;
    setManagingLibrary(true);
    try {
      const count = await restoreReview.confirm(mode);
      // The restore has committed. Report later display problems separately.
      void protectLibrary();
      const displayed = await new Promise<boolean>(resolve => {
        restoreDisplay.current = resolve;
        void refresh();
      });
      const warning = displayed ? "" : " Reload to see the latest library.";
      const action = mode === "missing" ? "added" : "restored";
      const kept = mode === "missing" ? " Existing books were left unchanged." : "";
      setMessage(`${count} ${count === 1 ? "book" : "books"} ${action} with reading progress, history, preferences, and notes.${kept}${warning}`);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "The library backup could not be restored.");
    } finally {
      setRestoreReview(null);
      setManagingLibrary(false);
    }
  };

  const openBook = useCallback(async (book: BookRecord) => {
    const bookId = book.id;
    const request = { bookId, opening: true };
    // A shelf read started before opening can still be waiting on history.
    ++refreshId.current;
    setLibrary((state) => ({ ...state, selection: request, message: "" }));
    try {
      const opened = await updateBook(book, { lastOpenedAt: Date.now() });
      setLibrary((state) => {
        // A refresh may already have cancelled this open.
        if (state.selection !== request) return state;
        if (!opened) return { books: state.books, message: STALE_BOOK };
        // Resume from the copy checked under the write lock, even if the shelf
        // missed a page turn. A restore that already replaced it still wins.
        const books = state.books.map(row => row.id === bookId && bookCopyKey(row) === bookCopyKey(opened) ? opened : row);
        return { ...state, books, selection: { bookId, opening: false } };
      });
      // The stale shelf may not have received a change notification yet.
      if (!opened) await refresh();
    } catch {
      setLibrary((state) => state.selection === request
        ? { books: state.books, message: "This book could not be opened. Try again." }
        : state);
    }
  }, [refresh]);

  const handleToggleFinish = async (book: BookRecord) => {
    const title = bookTitleOrFallback(book.title);
    let message: string;
    try {
      const saved = await toggleManualFinish(book);
      if (!saved) message = `“${title}” changed or was removed in another tab. Finish status was not updated.`;
      else if (book.manuallyFinished) message = `Removed the finish mark from “${title}”.`;
      else message = `“${title}” marked as finished.`;
    } catch {
      setMessage(`Could not save the finish status for “${title}”. Try again.`);
      return;
    }
    await refresh().catch(() => { message += " Reload to see the latest library."; });
    setMessage(message);
  };

  const handleDelete = useCallback(async (book: BookRecord) => {
    const title = bookTitleOrFallback(book.title);
    if (!window.confirm(`Remove “${title}” and its local notes?`)) return;
    const result = await removeBook(book);
    if (result === "missing") setMessage(REMOVED_BOOK);
    else if (result === "replaced") setMessage(`“${title}” was replaced in another tab. Nothing was deleted.`);
    else setMessage("");
    await refresh();
  }, [refresh, setMessage]);

  if (selection?.opening) return <LoadingScreen label="Opening book…" />;

  // A restore keeps this selection. A fresh open (even of the same ID) gets
  // a new one. The library can always review drafts from previous readers.
  const drafts = book ? interrupted.filter(entry => entry.selection === selection) : interrupted;
  const draftReview = drafts.length > 0 && (
    <DraftReview drafts={drafts} onDismiss={entry => setInterrupted(rows => rows.filter(row => row !== entry))} />
  );
  if (book) {
    return (
      <ReaderView
        book={book}
        draftReview={draftReview}
        onInterrupted={changes => {
          const copies = changes.map(draft => ({ id: crypto.randomUUID(), title: bookTitleOrFallback(book.title), selection, draft }));
          setInterrupted(rows => [...copies, ...rows]);
        }}
        onBack={(message) => {
          closedSelection.current = selection;
          // File launches can finish while the reader is open.
          setLibrary((state) => ({ ...state, selection: undefined, message: [message, messageText(state.message)].filter(Boolean).join(" ") }));
          void refresh();
        }}
      />
    );
  }

  return (
    <LibraryView
      books={books}
      draftReview={draftReview}
      readingMinutes={readingMinutes}
      importing={importing}
      message={message}
      storageStatus={storageStatus}
      onImport={handleImport}
      onOpen={openBook}
      onToggleFinish={handleToggleFinish}
      onDelete={handleDelete}
      canInstall={installPrompt !== null}
      onInstall={async () => {
        if (!installPrompt) return;
        await installPrompt.prompt();
        await installPrompt.userChoice;
        setInstallPrompt(null);
      }}
      onPersist={() => void protectLibrary(true)}
      managingLibrary={managingLibrary}
      onBackup={handleBackup}
      onRestore={handleRestore}
      restoreReview={restoreReview}
      onCancelRestore={() => setRestoreReview(null)}
      onConfirmRestore={confirmRestore}
    />
  );
}

function CopyDetails({ copy }: { copy: RestoreReview["books"][number]["incoming"] }) {
  const labels = { unread: "Unread", reading: "In progress", finished: "Finished automatically" };
  return (
    <span>
      {Math.round(copy.progress * 100)}% read · {copy.annotations} {copy.annotations === 1 ? "annotation" : "annotations"}
      {" "}({copy.notes} {copy.notes === 1 ? "note" : "notes"}) · {copy.sessions} {copy.sessions === 1 ? "session" : "sessions"}
      {" · "}{copy.manuallyFinished ? "Marked as finished" : labels[readingStatus(copy)]}
    </span>
  );
}

function RestoreWarning({ kind, changed, removed }: { kind: "notebook" | "history"; changed: number; removed: number }) {
  const entries = (count: number) => kind === "notebook"
    ? `${count} local notebook ${count === 1 ? "entry" : "entries"}`
    : `${count} local reading ${count === 1 ? "session" : "sessions"}`;
  const action = changed ? `change ${entries(changed)}` : `remove ${entries(removed)}`;
  const extra = changed && removed ? ` and remove ${removed} ${removed === 1 ? "other" : "others"}` : "";
  return <strong className="restore-warning">Restoring will {action}{extra}.</strong>;
}

function RestoreDialog({ review, busy, onConfirm, onCancel }: {
  review: RestoreReview;
  busy: boolean;
  onConfirm: (mode: RestoreMode) => void;
  onCancel: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const [keepExisting, setKeepExisting] = useState(false);
  const matches = review.books.filter(book => book.local).length;
  const additions = review.books.length - matches;
  const warnings = new Intl.ListFormat("en").format([
    review.books.some(book => book.local && book.sourceWarning) && "EPUB",
    review.books.some(book => book.positionWarning) && "reading position",
    review.books.some(book => book.settingChanges) && "reading settings",
    review.books.some(book => book.notebookChanges) && "notebook",
    review.books.some(book => book.sessionChanges) && "reading history",
  ].filter(label => label !== false));
  useLayoutEffect(() => {
    const node = dialog.current!;
    node.showModal();
    cancel.current?.focus({ preventScroll: true });
    return () => node.close();
  }, []);

  return (
    <dialog ref={dialog} className="restore-dialog" aria-labelledby="restore-title" aria-describedby="restore-effects"
      onCancel={event => {
        event.preventDefault();
        if (!busy) onCancel();
      }}>
      <div className="restore-details" tabIndex={0} role="region" aria-label="Books in this backup">
        <p className="eyebrow">LIBRARY BACKUP</p>
        <h2 id="restore-title">Review restore</h2>
        <strong aria-live="polite" aria-atomic="true">
          {additions} to add · {matches} to {keepExisting ? "keep" : "replace"}
        </strong>
        {additions > 0 && matches > 0 && (
          <label className="toggle-control">
            <strong>Keep existing books</strong>
            <input type="checkbox" checked={keepExisting} disabled={busy} aria-describedby="restore-effects"
              onChange={event => setKeepExisting(event.target.checked)} />
          </label>
        )}
        <p id="restore-effects">
          {keepExisting
            ? "Only missing books will be added with their saved reading data. Existing books and their notes, progress and finish status stay unchanged."
            : matches
            ? "For matching books, the backup will replace your local progress, finish status, reading history, preferences, notes, highlights and bookmarks."
            : "New books will include their saved progress, reading history, preferences and annotations."}
          {!keepExisting && " Other books stay unchanged."}
          {!keepExisting && warnings && <strong> Check the {warnings} warnings below before restoring.</strong>}
        </p>
        <ul>
          {review.books.map(({ id, local, incoming, sourceWarning, positionWarning, settingChanges, notebookChanges, sessionChanges }) => (
            <li key={id}>
              <strong>{local ? keepExisting ? "Keep" : "Replace" : "Add"} “<bdi>{local?.title ?? incoming.title}</bdi>”</strong>
              {local && !keepExisting && sourceWarning && (
                <strong className="restore-warning">
                  {sourceWarning === "different"
                    ? "Restoring will replace your local EPUB with a different file."
                    : "The EPUB files could not be compared. Restoring will replace your local EPUB."}
                </strong>
              )}
              {!keepExisting && positionWarning && (
                <strong className="restore-warning">
                  Restoring will {positionWarning === "removed" ? "remove" : "change"} your saved reading position.
                </strong>
              )}
              {!keepExisting && settingChanges && (
                <strong className="restore-warning">
                  {settingChanges.map(({ setting, from, to }) => to === "on" || to === "off"
                    ? `${setting} will turn ${to}.`
                    : `${setting} will change from ${from} to ${to}.`).join(" ")}
                </strong>
              )}
              {!keepExisting && notebookChanges && <RestoreWarning kind="notebook" {...notebookChanges} />}
              {!keepExisting && sessionChanges && <RestoreWarning kind="history" {...sessionChanges} />}
              {local && <div>On this device · <CopyDetails copy={local} /></div>}
              <div>Backup{local && local.title !== incoming.title && <> “<bdi>{incoming.title}</bdi>”</>} · <CopyDetails copy={incoming} /></div>
            </li>
          ))}
        </ul>
      </div>
      <footer>
        <button ref={cancel} type="button" className="secondary-button" disabled={busy} onClick={onCancel}>Cancel</button>
        <button type="button" className="primary-button" disabled={busy} onClick={() => onConfirm(keepExisting ? "missing" : "all")}>
          {busy ? "Restoring…" : keepExisting ? "Add missing books" : "Restore library"}
        </button>
      </footer>
    </dialog>
  );
}

function LibraryView({
  books: storedBooks,
  draftReview,
  readingMinutes,
  importing,
  message,
  storageStatus,
  onImport,
  onOpen,
  onToggleFinish,
  onDelete,
  canInstall,
  onInstall,
  onPersist,
  managingLibrary,
  onBackup,
  onRestore,
  restoreReview,
  onCancelRestore,
  onConfirmRestore,
}: {
  books: BookRecord[];
  draftReview: React.ReactNode;
  readingMinutes: number;
  importing: boolean;
  message: LibraryMessage;
  storageStatus: StorageStatus;
  onImport: (files: FileList | File[]) => Promise<{ message: string; invalidArchive: boolean }>;
  onOpen: (book: BookRecord) => void;
  onToggleFinish: (book: BookRecord) => Promise<void>;
  onDelete: (book: BookRecord) => void;
  canInstall: boolean;
  onInstall: () => void;
  onPersist: () => void;
  managingLibrary: boolean;
  onBackup: (book?: BookRecord) => void;
  onRestore: (file: File) => void;
  restoreReview: RestoreReview | null;
  onCancelRestore: () => void;
  onConfirmRestore: (mode: RestoreMode) => void;
}) {
  const restoreButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (restoreReview) return () => restoreButton.current?.focus();
  }, [restoreReview]);
  const inputRef = useRef<HTMLInputElement>(null);
  const restoreInputRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [libraryQuery, setLibraryQuery] = useState("");
  const [libraryFilter, setLibraryFilter] = useState<LibraryFilter>("all");
  const [librarySort, setLibrarySort] = useState<LibrarySort>("recent");
  const discovery = useRef<HTMLDialogElement>(null);
  const discoverButton = useRef<HTMLButtonElement>(null);
  const discoveryOpener = useRef<HTMLButtonElement>(null);
  const closeDiscoveryButton = useRef<HTMLButtonElement>(null);
  const [failedDownload, setFailedDownload] = useState<CatalogBook>();
  const [catalogImporting, setCatalogImporting] = useState("");
  const [catalogMessage, setCatalogMessage] = useState("");
  // Derive the whole shelf from the same positions without migrating stored books.
  const books = useMemo(() => storedBooks.map(book => {
    const progress = legacyPageProgress(book);
    return progress === undefined ? book : { ...book, progress };
  }), [storedBooks]);
  // The stored title is part of bookCopyKey. Use a label for legacy blanks
  // without changing the records passed back to storage.
  const visibleBooks = useMemo(() => {
    const needle = libraryQuery.trim().toLocaleLowerCase();
    const filtered = books.filter((book) => {
      if (needle && !`${bookTitleOrFallback(book.title)} ${book.author}`.toLocaleLowerCase().includes(needle)) return false;
      return libraryFilter === "all" || readingStatus(book) === libraryFilter;
    });
    return [...filtered].sort((left, right) => {
      if (librarySort === "title") return bookTitleOrFallback(left.title).localeCompare(bookTitleOrFallback(right.title));
      if (librarySort === "author") return left.author.localeCompare(right.author);
      if (librarySort === "progress") return right.progress - left.progress;
      return right.lastOpenedAt - left.lastOpenedAt;
    });
  }, [books, libraryFilter, libraryQuery, librarySort]);
  // If a filter or replacement hides the original card, keep its result on the shelf.
  const noticeBook = typeof message === "string" ? undefined : visibleBooks.find(book => bookCopyKey(book) === message.bookKey);
  const noticeRef = useRef<HTMLParagraphElement>(null);
  const notice = message && <p ref={noticeRef} className="status-message">{messageText(message)}</p>;
  useLayoutEffect(() => {
    if (typeof message !== "string") noticeRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [message]);
  const inProgress = books.filter((book) => readingStatus(book) === "reading").length;
  const finished = books.filter((book) => readingStatus(book) === "finished").length;

  // Filtering or sorting the shelf must not move the reader's place.
  const latest = (status: ReturnType<typeof readingStatus>) => books.reduce<BookRecord | undefined>(
    (recent, book) => readingStatus(book) === status && (!recent || book.lastOpenedAt > recent.lastOpenedAt) ? book : recent,
    undefined,
  );
  const featured = latest("reading") ?? latest("unread") ?? latest("finished");
  const featuredTitle = featured && bookTitleOrFallback(featured.title);
  const readingAction = inProgress ? "Resume reading" : finished === books.length ? "Reopen book" : "Start reading";

  useLayoutEffect(() => {
    const dialog = discovery.current;
    if (!dialog?.open || catalogImporting || !catalogMessage) return;
    // Disabling the import button can drop focus. Leave a reader who moved to Details there.
    if (document.activeElement === document.body || document.activeElement === dialog) {
      closeDiscoveryButton.current?.focus();
    }
  }, [catalogImporting, catalogMessage]);

  const showDiscover = (opener: HTMLButtonElement, id?: string) => {
    discoveryOpener.current = opener;
    setCatalogMessage("");
    setFailedDownload(undefined);
    const dialog = discovery.current!;
    dialog.showModal();
    dialog.scrollTop = 0;
    if (id) dialog.querySelector<HTMLButtonElement>(`#discover-${id}`)?.focus();
  };

  const importCatalogBook = async (catalogBook: CatalogBook) => {
    setCatalogImporting(catalogBook.id);
    setFailedDownload(undefined);
    setCatalogMessage(`Downloading “${catalogBook.title}”…`);
    try {
      const blob = await downloadCatalogEpub(catalogBook.downloadUrl);
      if (blob.size > 250 * 1024 * 1024) {
        setCatalogMessage("This EPUB exceeds the 250 MB import limit.");
        return;
      }
      const file = new File([blob], catalogBook.fileName, { type: "application/epub+zip" });
      const result = await onImport([file]);
      if (result.invalidArchive) throw new Error();
      setCatalogMessage(result.message);
    } catch {
      setFailedDownload(catalogBook);
      setCatalogMessage(`Couldn’t download a readable copy of “${catalogBook.title}”. Download the EPUB from Standard Ebooks, then use Import EPUB.`);
    } finally {
      setCatalogImporting("");
    }
  };

  return (
    <div className="app-shell library-shell">
      {restoreReview && (
        <RestoreDialog review={restoreReview} busy={managingLibrary} onConfirm={onConfirmRestore}
          onCancel={onCancelRestore} />
      )}
      <header className="library-header">
        <Brand />
        <div className="library-actions">
          <button ref={discoverButton} className="secondary-button" type="button" onClick={event => showDiscover(event.currentTarget)}>
            <Icon name="compass" /> Discover
          </button>
          {canInstall && (
            <button className="secondary-button" type="button" onClick={onInstall}>
              <Icon name="download" /> Install app
            </button>
          )}
          {books.length > 0 && (
            <button className="secondary-button" type="button" onClick={() => onBackup()} disabled={managingLibrary || importing}>
              <Icon name="download" /> Backup
            </button>
          )}
          <button ref={restoreButton} aria-haspopup="dialog" className="secondary-button" type="button" onClick={() => restoreInputRef.current?.click()} disabled={managingLibrary || importing}>
            <Icon name="upload" /> {managingLibrary ? "Working…" : "Restore"}
          </button>
          <button className="primary-button" type="button" onClick={() => inputRef.current?.click()} disabled={importing || managingLibrary}>
            <Icon name="plus" /> {importing ? "Importing…" : "Import EPUB"}
          </button>
        </div>
        <input
          ref={inputRef}
          className="visually-hidden"
          type="file"
          aria-label="Choose EPUB files"
          accept=".epub,application/epub+zip"
          multiple
          onChange={(event) => {
            const files = Array.from(event.target.files ?? []);
            event.target.value = "";
            if (files.length) void onImport(files);
          }}
        />
        <input
          ref={restoreInputRef}
          className="visually-hidden"
          type="file"
          aria-label="Restore Better ePub library backup"
          accept=".betterepub-backup,application/zip"
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = "";
            if (file) onRestore(file);
          }}
        />
      </header>

      <main className="library-main">
        {featured ? (
          <section className="reading-banner" aria-label="Featured book">
            <div className="banner-copy">
              <p className="eyebrow"><Icon name="open" />{inProgress ? "Currently reading" : finished === books.length ? "Read again" : "Up next"}</p>
              <h1 title={featuredTitle}>{featuredTitle}</h1>
              <p className="byline">{featured.author}</p>
              {inProgress > 0 && <div className="banner-progress">
                <div className="progress-track"><span style={{ width: `${featured.progress * 100}%` }} /></div>
                <span>{Math.round(featured.progress * 100)}% read</span>
              </div>}
              <button className="primary-button" type="button" aria-label={`${readingAction} — ${featuredTitle}`} onClick={() => onOpen(featured)}>
                {readingAction} <Icon name="arrow" />
              </button>
            </div>
          </section>
        ) : (
          <section className={`reading-banner drop-zone ${dragging ? "is-dragging" : ""}`} aria-label="Import an EPUB"
            onDragEnter={(event) => { event.preventDefault(); setDragging(true); }}
            onDragOver={(event) => event.preventDefault()}
            onDragLeave={(event) => { if (event.currentTarget === event.target) setDragging(false); }}
            onDrop={(event) => {
              event.preventDefault();
              setDragging(false);
              if (!managingLibrary && !importing) void onImport(event.dataTransfer.files);
            }}>
            <div className="banner-copy">
              <p className="eyebrow"><Icon name="open" />Your private library</p>
              <h1>Bring your own books</h1>
              <p className="byline">Drop a DRM-free EPUB here to start reading.<br />Your books stay in this browser.</p>
              <button className="primary-button" type="button" onClick={() => inputRef.current?.click()} disabled={importing || managingLibrary}>
                <Icon name="upload" /> Choose files
              </button>
            </div>
          </section>
        )}
        <div role="status">
          {noticeBook ? <span className="visually-hidden">{messageText(message)}</span> : notice}
        </div>
        {draftReview}

        {!books.length ? (
          <section aria-label="Starter shelf">
            <div className="shelf-heading">
              <h2>Discover a classic</h2>
              <button className="text-button" type="button" onClick={event => showDiscover(event.currentTarget)}>Browse all <Icon name="arrow" /></button>
            </div>
            <div className="classic-shelf">
              {FREE_BOOKS.map((item, index) => (
                <button type="button" key={item.id} onClick={event => showDiscover(event.currentTarget, item.id)} aria-label={`Discover ${item.title}`}>
                  <ClassicArt index={index} />
                  <strong title={item.title}>{item.title}</strong><span>{item.author}</span>
                </button>
              ))}
            </div>
          </section>
        ) : (
          <section aria-label="Imported books">
            <div className="shelf-heading">
              <div className="section-heading">
                <h2>{LIBRARY_HEADINGS[libraryFilter]}</h2>
                <span>{visibleBooks.length} {visibleBooks.length === 1 ? "book" : "books"}</span>
              </div>
              <section className="reading-overview" aria-label="Reading overview">
                <div><Icon name="open" /><span>{inProgress}</span><small>In progress</small></div>
                <div><Icon name="clock" /><span>{readingMinutes}</span><small>Minutes this week</small></div>
                <div><Icon name="check" /><span>{finished}</span><small>Finished</small></div>
              </section>
            </div>
            <div className="library-controls">
              <label className="library-search"><Icon name="search" /><span className="visually-hidden">Search your library</span><input value={libraryQuery} onChange={(event) => setLibraryQuery(event.target.value)} placeholder="Search title or author" /></label>
              <div className="library-filter" role="group" aria-label="Filter library">{(["all", "unread", "reading", "finished"] as const).map((filter) => <button key={filter} type="button" aria-pressed={libraryFilter === filter} onClick={() => setLibraryFilter(filter)}>{filter}</button>)}</div>
              <label className="library-sort"><span className="visually-hidden">Sort library</span><select value={librarySort} onChange={(event) => setLibrarySort(event.target.value as LibrarySort)}><option value="recent">Recently opened</option><option value="title">Title</option><option value="author">Author</option><option value="progress">Progress</option></select></label>
            </div>
            {visibleBooks.length === 0 ? <div className="empty-library-filter"><h3>No books found</h3><p>Try a different search or reading status.</p><button className="secondary-button" type="button" onClick={() => { setLibraryQuery(""); setLibraryFilter("all"); }}>Clear filters</button></div> :
            <div className="book-grid">
              {visibleBooks.map((book) => (
                <BookCard key={bookCopyKey(book)} book={book} onOpen={() => onOpen(book)}
                  onBackup={() => onBackup(book)} backupDisabled={managingLibrary || importing}
                  backupNotice={noticeBook === book && notice}
                  onToggleFinish={onToggleFinish} onDelete={() => onDelete(book)} />
              ))}
              <button className="add-book-card" disabled={importing || managingLibrary} type="button" onClick={() => inputRef.current?.click()}>
                <Icon name="plus" />
                <span>Add another book</span>
              </button>
            </div>}
          </section>
        )}
        <footer className="library-footer">
          <StorageBadge status={storageStatus} onPersist={onPersist} />
          <span>Books stay in this browser. Nothing is uploaded.</span>
        </footer>
      </main>
      <dialog className="discovery-dialog" ref={discovery} aria-labelledby="discovery-title"
        onCancel={event => { if (catalogImporting) event.preventDefault(); }}
        onClose={event => {
          // Native focus restoration runs before this queued event. The first import removes the starter shelf.
          const dialog = event.currentTarget;
          if (dialog.open || (document.activeElement !== document.body && !dialog.contains(document.activeElement))) return;
          const opener = discoveryOpener.current;
          (opener?.isConnected ? opener : discoverButton.current)?.focus();
        }}
        onClick={event => {
          if (event.target === event.currentTarget && !catalogImporting) discovery.current?.close();
        }}>
        <div className="discovery-content">
          <div className="discovery-heading">
            <div>
              <p className="eyebrow"><Icon name="compass" />Public domain</p>
              <h2 id="discovery-title">Discover a classic</h2>
            </div>
            <button ref={closeDiscoveryButton} className="icon-button" type="button" disabled={!!catalogImporting} onClick={() => discovery.current?.close()} aria-label="Close discovery"><Icon name="close" /></button>
          </div>
          <div className="discovery-grid">
            {FREE_BOOKS.map((item, index) => (
              <article key={item.id} className="discovery-card">
                <ClassicArt index={index} />
                <div className="discovery-copy">
                  <small>{item.category}</small>
                  <h3>{item.title}</h3>
                  <p className="discovery-author">{item.author}</p>
                  <p>{item.description}</p>
                  <div className="discovery-actions">
                    <button className="primary-button" id={`discover-${item.id}`} type="button" aria-label={`Import free EPUB — ${item.title}`}
                      disabled={!!catalogImporting || importing || managingLibrary} onClick={() => void importCatalogBook(item)}>
                      {catalogImporting === item.id ? "Importing…" : "Import free EPUB"}
                    </button>
                    <a href={item.pageUrl} aria-label={`Details for ${item.title}`} target="_blank" rel="noreferrer">Details</a>
                  </div>
                </div>
              </article>
            ))}
          </div>
          <p className="catalog-credit">Free editions from <a href="https://standardebooks.org/" target="_blank" rel="noreferrer">Standard Ebooks</a>. Check the copyright status in your country before downloading.</p>
          <div aria-live="polite" className="catalog-result">
            {catalogMessage && <p className={failedDownload ? "catalog-warning" : "status-message"}>
              {catalogMessage} {failedDownload && <a href={failedDownload.pageUrl} target="_blank" rel="noreferrer">Get {failedDownload.title} ↗</a>}
            </p>}
          </div>
        </div>
      </dialog>
    </div>
  );
}

function ClassicArt({ index }: { index: number }) {
  return <span aria-hidden="true" className="classic-art" style={{ backgroundPosition: `${index * 25}% center` }} />;
}

function ShelfCover({ book }: { book: BookRecord }) {
  const coverUrl = useCoverUrl(book);
  const [failedUrl, setFailedUrl] = useState<string>();
  if (coverUrl && coverUrl !== failedUrl) return <img src={coverUrl} alt="" onError={() => setFailedUrl(coverUrl)} />;
  const title = bookTitleOrFallback(book.title);
  const classic = FREE_BOOKS.findIndex(item => item.title === title && item.author === book.author);
  if (classic !== -1) return <ClassicArt index={classic} />;
  return (
    <div aria-hidden="true" className={`generated-cover cloth-${title.length % 4}`}>
      <Icon name="ornament" /><span>{title}</span><small>{book.author}</small>
    </div>
  );
}

function BookCard({ book, onOpen, onBackup, backupDisabled, backupNotice, onToggleFinish, onDelete }: {
  book: BookRecord;
  onOpen: () => void;
  onBackup: () => void;
  backupDisabled: boolean;
  backupNotice: React.ReactNode;
  onToggleFinish: (book: BookRecord) => Promise<void>;
  onDelete: () => void;
}) {
  const title = bookTitleOrFallback(book.title);
  const sourceUrl = useSourceUrl(book);
  const statusId = useId();
  const backupId = useId();
  const [saving, setSaving] = useState(false);
  const finished = readingStatus(book) === "finished";
  const action = book.manuallyFinished ? "Undo finish" : "Mark as finished";
  const percent = Math.round(book.progress * 100);
  const position = book.manuallyFinished ? `Saved at ${percent}%` : book.progress ? `${percent}% complete` : "Ready to read";
  return (
    <article className="book-card">
      <button className="book-open" type="button" onClick={onOpen} aria-label={`Open ${title}`} aria-describedby={statusId}>
        <div className="book-cover">
          <ShelfCover book={book} />
        </div>
        <div className="book-copy">
          <strong title={title}>{title}</strong>
          <span title={book.author}>{book.author}</span>
          <div className="progress-track" aria-hidden="true">
            <span style={{ width: `${percent}%` }} />
          </div>
          <small id={statusId}>{finished && "Finished · "}{position} · {relativeTime(book.lastOpenedAt)}</small>
        </div>
      </button>
      <div className="book-buttons">
        {(!finished || book.manuallyFinished) && (
          <button className="secondary-button book-finish" type="button" title={action} aria-label={`${action} — ${title}`}
            aria-disabled={saving} onClick={async () => {
              if (saving) return;
              setSaving(true);
              await onToggleFinish(book);
              setSaving(false);
            }}>
            <Icon name={book.manuallyFinished ? "return" : "check"} /><span>{action}</span>
          </button>
        )}
        <button className="secondary-button" type="button" title="Back up book" aria-label={`Back up book — ${title}`}
          aria-describedby={backupNotice ? backupId : undefined}
          aria-disabled={backupDisabled} onClick={() => { if (!backupDisabled) onBackup(); }}>
          <Icon name="backup" /><span className="visually-hidden">Back up book</span>
        </button>
      </div>
      {backupNotice && <div id={backupId}>{backupNotice}</div>}
      <div className="card-actions">
        {sourceUrl && (
          <a className="icon-button" href={sourceUrl} download={`${safeFileName(title)}.epub`} aria-label={`Download original ${title}`}>
            <Icon name="download" />
          </a>
        )}
        <button className="icon-button" type="button" onClick={onDelete} aria-label={`Remove ${title}`}><Icon name="trash" /></button>
      </div>
    </article>
  );
}

type ReaderPanel = "toc" | "notes" | "appearance" | "search" | null;
type AnnotationDraft = { note: string; color: AnnotationRecord["color"]; tags: string };
type UnsavedDraft = AnnotationDraft & { id: string; reason: string };
type InterruptedDraft = { id: string; title: string; selection: LibraryState["selection"]; draft: AnnotationDraft };
type AnnotationEdit = { expected: AnnotationRecord; draft: AnnotationDraft | null; pending: boolean };
type NotebookReview = { request: number; differences: NotebookDifference[] };
type ImportFailure = { request: number; part?: { name: string; label: string } };
type ImportFailures = { recent: ImportFailure[]; more?: boolean };
const MAX_IMPORT_FAILURES = 5;

// Only use the numeric suffix from createAnnotationDownloads in the UI.
// Different exports can have the same part number, so match the full name on retry.
function notebookPart(name: string) {
  const match = /-part-([1-9]\d{0,5})-of-([1-9]\d{0,5})\.(json|annotations)$/i.exec(name);
  if (!match || Number(match[2]) < 2 || Number(match[1]) > Number(match[2])) return;
  const format = match[3].toLowerCase() === "json" ? "JSON" : ".annotations";
  return { name, label: `${format} part ${match[1]} of ${match[2]}` };
}

type ChangeAnnotation = (expected: AnnotationRecord, draft: AnnotationDraft | null) => void;
type ReaderViewProps = {
  book: BookRecord;
  onBack: (message: string) => void;
  onInterrupted: (drafts: AnnotationDraft[]) => void;
  draftReview: React.ReactNode;
};

// Match the .reader-panel overlay breakpoint in styles.css.
const panelOverlaysPage = () => window.matchMedia?.("(max-width: 720px)").matches ?? false;

function ReaderView(props: ReaderViewProps) {
  const [panel, setPanel] = useState<ReaderPanel>(() => panelOverlaysPage() ? null : "toc");
  return <ReaderSession key={bookCopyKey(props.book)} {...props} panel={panel} setPanel={setPanel} />;
}

type SwipePointer = Pick<PointerEvent, "pointerId" | "isPrimary" | "clientX" | "clientY">;

// Invalidate callbacks before calling cancel. Some voices report an error synchronously.
function cancelSpeech() {
  try {
    window.speechSynthesis?.cancel();
    return true;
  } catch {
    return false;
  }
}

function ReaderSession({ book: opened, onBack, onInterrupted, draftReview, panel, setPanel }: ReaderViewProps & {
  panel: ReaderPanel;
  setPanel: (panel: ReaderPanel) => void;
}) {
  // The session starts before Readium loads preferences. Use the same page for
  // both even if another window turns a page in between. Restores remount us.
  const [book] = useState(opened);
  const bookTitle = bookTitleOrFallback(book.title);
  const contentsButton = useRef<HTMLButtonElement>(null);
  const navigatorContainer = useRef<HTMLDivElement>(null);
  const navigatorRef = useRef<EpubNavigator | null>(null);
  const publicationRef = useRef<Publication | null>(null);
  // The run spans loading, pauses and sentence changes. Frame listeners can
  // outlive the render (and the individual sentence) that started playback.
  const speechRunRef = useRef<number | null>(null);
  // Readium emits the same position events for page turns and repagination.
  // Keep every event in a scroll or jump, but only in the layout it began in.
  const navigationIntent = useRef<{ width: number; height: number; speechRun: number | null } | null>(null);
  const markNavigation = (source: "reader" | "frame" | "speech") => {
    if (source === "reader" && speechRunRef.current !== null) stopReadAloud();
    const stage = navigatorContainer.current?.parentElement;
    if (stage) navigationIntent.current = {
      width: stage.clientWidth, height: stage.clientHeight,
      // A frame gesture may just toggle controls. Wait for a real page change.
      speechRun: source === "frame" ? speechRunRef.current : null,
    };
  };
  const pointerStart = useRef<{ id: number; x: number; y: number } | null>(null);
  const cancelSwipe = () => { pointerStart.current = null; };
  const readerInputHandlers = useRef<{
    paginated: boolean;
    keyDown: (event: KeyboardEvent) => void;
    pointerDown: (event: SwipePointer) => void;
    pointerUp: (event: SwipePointer) => void;
  }>({
    paginated: false,
    keyDown: () => undefined,
    pointerDown: () => undefined,
    pointerUp: () => undefined,
  });
  const speechSessionRef = useRef(0);
  const speechQueueRef = useRef<SpeechQueue | null>(null);
  const sessionRef = useRef<ReturnType<typeof startReadingSession> | null>(null);
  const [preferences, setPreferences] = useState<ReaderPreferencesRecord | null>(null);
  const [annotations, setAnnotations] = useState<AnnotationRecord[]>([]);
  // Cards can unmount while editing or writing. Keep their state with this book copy.
  const [edits, setEdits] = useState(() => new Map<string, AnnotationEdit>());
  const [unsavedDrafts, setUnsavedDrafts] = useState<UnsavedDraft[]>([]);
  const [deleteError, setDeleteError] = useState("");
  // The toolbar and shortcut can fire in the same turn. Lock only the
  // submitted location so a page turn can still be followed by another save.
  const pendingBookmarks = useRef(new Set<string>());
  const [savingBookmarks, setSavingBookmarks] = useState(false);
  const [failedBookmarks, setFailedBookmarks] = useState<{ key: string; locator: Locator }[]>([]);
  const bookmarkAlertId = useId();
  const [selection, setSelection] = useState<BasicTextSelection | null>(null);
  const [noteDraft, setNoteDraft] = useState("");
  const [selectionColor, setSelectionColor] = useState<NonNullable<AnnotationRecord["color"]>>("yellow");
  const [selectionTags, setSelectionTags] = useState("");
  // Both actions and Readium callbacks can arrive before the disabled controls render.
  const selectionLocked = useRef(false);
  const [selectionSave, setSelectionSave] = useState<"idle" | "saving" | "failed">("idle");
  const savingSelection = selectionSave === "saving";
  const dismissSelection = () => {
    if (!selectionLocked.current) setSelection(null);
  };
  const search = useBookSearch(book, panel === "search", (locator) => navigateToLocator(locator));
  const searchResults = search.page?.results;
  const [currentLocator, setCurrentLocator] = useState<Locator | null>(null);
  const [navigationHistory, setNavigationHistory] = useState<ReturnType<Locator["serialize"]>[]>([]);
  const [immersive, setImmersive] = useState(false);
  const [wordCount, setWordCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const importRequest = useRef(0);
  const pendingParts = useRef(new Map<string, number>());
  const [importFailures, setImportFailures] = useState<ImportFailures>({ recent: [] });
  const [notebookReview, setNotebookReview] = useState<NotebookReview>();
  const [stale, setStale] = useState(false);
  const reportStale = () => {
    setStale(true);
    setImmersive(false);
  };
  const [footnote, setFootnote] = useState<{ title: string; text: string; anchor: HTMLAnchorElement } | null>(null);
  const closeFootnote = () => {
    setFootnote(null);
    footnote?.anchor.focus({ preventScroll: true });
  };
  const [rulerY, setRulerY] = useState(0);
  const [readAloudStatus, setReadAloudStatus] = useState<ReadAloudStatus>("idle");
  const [speechError, setSpeechError] = useState("");
  const [speechSegment, setSpeechSegment] = useState<SpeechSegment | null>(null);
  const [speechSettings, setSpeechSettings] = useState<SpeechSettings>({ rate: 1, voices: [], voice: null });
  // Sentence callbacks and chapter loads can outlive the render that started them.
  const speechSettingsRef = useRef(speechSettings);
  const updateSpeechSettings = useCallback((patch: Partial<SpeechSettings>) => {
    speechSettingsRef.current = { ...speechSettingsRef.current, ...patch };
    setSpeechSettings(speechSettingsRef.current);
  }, []);

  // A copy change unmounts this session, even with Notes closed or filtered.
  // Read the last committed input once, without keeping a second live editor.
  const leaving = useRef(false);
  const preserveDrafts = useEffectEvent(() => {
    if (leaving.current && !stale) return;
    const changes: AnnotationDraft[] = [...unsavedDrafts];
    for (const { expected, draft } of edits.values()) {
      if (!draft) continue;
      const original = annotationDraft(expected);
      if (draft.note !== original.note || draft.tags !== original.tags || draft.color !== original.color) {
        changes.push(draft);
      }
    }
    if (selection?.locator && (noteDraft || selectionTags || selectionColor !== "yellow")) {
      changes.push({ note: noteDraft, tags: selectionTags, color: selectionColor });
    }
    if (changes.length) onInterrupted(changes);
  });
  useLayoutEffect(() => () => preserveDrafts(), []);

  useEffect(() => {
    const session = startReadingSession(book, reportStale);
    sessionRef.current = session;
    const handleVisibility = () => {
      if (document.visibilityState === "hidden") void session.pause();
      else session.resume();
    };
    document.addEventListener("visibilitychange", handleVisibility);
    window.addEventListener("pagehide", session.pause);
    window.addEventListener("pageshow", handleVisibility);
    return () => {
      document.removeEventListener("visibilitychange", handleVisibility);
      window.removeEventListener("pagehide", session.pause);
      window.removeEventListener("pageshow", handleVisibility);
      void session.finish();
      sessionRef.current = null;
    };
  }, [book.id]);

  const returnToLibrary = async () => {
    if (selectionLocked.current || pendingBookmarks.current.size) return;
    // A shelf read or an immediate backup must see the completed writes.
    const session = sessionRef.current;
    const saved = await session?.finish();
    // A restore or removal can replace this reader while storage is busy.
    if (sessionRef.current !== session) return;
    leaving.current = true;
    onBack(saved === false ? "Your latest reading progress or history could not be saved." : "");
  };

  // Both exits finish the session and discard voluntary edits. Keep them
  // unavailable until every submitted change can report its result.
  const writingNotebook = savingBookmarks || savingSelection || [...edits.values()].some(edit => edit.pending);
  const notebookStatus = useId();
  const libraryButton = {
    onClick: returnToLibrary,
    disabled: writingNotebook,
    "aria-describedby": writingNotebook ? notebookStatus : undefined,
  };

  useEffect(() => {
    void Promise.all([
      getPreferences(book.id),
      db.annotations.where("bookId").equals(book.id).sortBy("createdAt"),
    ]).then(([storedPreferences, storedAnnotations]) => {
      setPreferences(storedPreferences);
      setAnnotations(storedAnnotations);
    });
  }, [book.id]);

  useEffect(() => {
    const synthesis = window.speechSynthesis;
    if (!synthesis) return;
    const refreshVoices = () => {
      let voices: SpeechSynthesisVoice[];
      try {
        voices = synthesis.getVoices();
      } catch {
        // The default voice can still work when the voice list is unavailable.
        voices = [];
      }
      const selected = speechSettingsRef.current.voice?.voiceURI;
      const voice = voices.find(candidate => candidate.voiceURI === selected)
        ?? voices.find(candidate => candidate.default) ?? voices[0] ?? null;
      updateSpeechSettings({ voices, voice });
    };
    refreshVoices();
    synthesis.addEventListener("voiceschanged", refreshVoices);
    return () => synthesis.removeEventListener("voiceschanged", refreshVoices);
  }, [updateSpeechSettings]);

  useEffect(() => () => {
    speechRunRef.current = null;
    speechSessionRef.current += 1;
    speechQueueRef.current = null;
    cancelSpeech();
  }, [book.id]);

  useEffect(() => {
    let disposed = false;
    void countBookWords(book).then((count) => {
      if (!disposed) setWordCount(count);
    });
    return () => { disposed = true; };
  }, [book.id]);

  useEffect(() => {
    if (!preferences || !navigatorContainer.current) return;
    let disposed = false;

    const mount = async () => {
      try {
        await ensureServiceWorkerControl();
        if (disposed) return;
        const publication = createPublication(book);
        publicationRef.current = publication;
        const positions = createPositions(book);
        const initialPosition = openingLocator(book, publication) ?? positions[0];
        const wiredDocuments = new WeakSet<Document>();
        const bookBase = virtualBookBase(book.id);
        const chapterPaths = book.manifest.readingOrder.map(item => archivePathFromHref(item.href));
        const resources = new Set([...chapterPaths, ...book.manifest.resources.map(item => archivePathFromHref(item.href))]);
        const openFootnote = async (anchor: HTMLAnchorElement, target: FootnoteTarget) => {
          let note;
          try {
            const resource = await db.resources.get([book.id, target.path]);
            if (!resource) return;
            note = await extractFootnote(resource.blob, resource.mediaType, target.fragment);
          } catch {
            return;
          }
          if (disposed || !anchor.isConnected || !anchor.ownerDocument.defaultView?.frameElement) return;
          if (note) setFootnote({ ...note, anchor });
          else if (chapterPaths.includes(target.path)) {
            goToHref(`${archiveHref(target.path)}#${target.fragment}`);
          }
        };
        const labelFrames = () => {
          navigatorContainer.current?.querySelectorAll("iframe").forEach((frame, index) => {
            frame.title = `${bookTitle} — reading frame ${index + 1}`;
            const document = frame.contentDocument;
            if (!document || wiredDocuments.has(document)) return;
            wiredDocuments.add(document);
            const chapter = framePublicationPath(document.baseURI, bookBase);
            if (chapter && chapterPaths.includes(chapter)) {
              const first = chapter === chapterPaths[0];
              if (first) repairMissingCover(document, book);
              repairChapterImages(document, book.id, chapter, first,
                () => !disposed && frame.isConnected && frame.contentDocument === document);
            }
            // Touch action doesn't cross an iframe boundary. Let our pointer
            // handlers turn pages once, while keeping vertical scroll and zoom.
            document.documentElement.style.touchAction = "pan-y pinch-zoom";
            document.addEventListener("touchstart", (event) => {
              // Readium's window snapper saves the starting offset and reuses
              // it when scrollLeft reaches zero, reopening a page too far in.
              if (readerInputHandlers.current.paginated) event.stopPropagation();
            }, { passive: true });
            document.addEventListener("wheel", () => markNavigation("frame"), { passive: true });
            document.addEventListener("touchmove", (event) => {
              if (!readerInputHandlers.current.paginated && event.touches.length === 1) markNavigation("frame");
            }, { passive: true });
            document.addEventListener("keydown", (event) => readerInputHandlers.current.keyDown(event), true);
            document.addEventListener("pointerdown", (event) => readerInputHandlers.current.pointerDown(event), true);
            document.addEventListener("pointercancel", cancelSwipe, true);
            // Readium follows links on pointerup, before the browser's click.
            // Reserve both events, but open only on click so Enter works too.
            const handleLink = (event: MouseEvent) => {
              const anchor = (event.target as Element | null)?.closest?.<HTMLAnchorElement>("a[href]");
              if (!anchor) return;
              const currentPath = framePublicationPath(document.baseURI, bookBase);
              const target = currentPath ? footnoteTarget(anchor, currentPath) : undefined;
              const local = target && target.path === currentPath;
              const note = local ? documentFootnote(document, target.fragment) : undefined;
              if (!target || (local ? !note : !resources.has(target.path))) {
                if (event.type === "pointerup") markNavigation("frame");
                return;
              }
              event.preventDefault();
              event.stopImmediatePropagation();
              if (event.type !== "click") return;
              if (note) setFootnote({ ...note, anchor });
              else void openFootnote(anchor, target);
            };
            document.addEventListener("pointerup", (event) => {
              readerInputHandlers.current.pointerUp(event);
              handleLink(event);
            }, true);
            document.addEventListener("click", handleLink, true);
          });
        };
        // Readium calls miscPointer synchronously for a centre tap. Otherwise
        // the edge turn is underway, before the new position arrives.
        const frameTap = () => {
          markNavigation("frame");
          const tap = navigationIntent.current;
          if (tap?.speechRun != null) queueMicrotask(() => {
            if (!disposed && navigationIntent.current === tap && speechRunRef.current === tap.speechRun) stopReadAloud();
          });
          return false;
        };
        const listeners: EpubNavigatorListeners = {
          frameLoaded: labelFrames,
          positionChanged: (locator) => {
            if (disposed) return;
            const stage = navigatorContainer.current?.parentElement;
            const size = navigationIntent.current;
            if (size && (size.width !== stage?.clientWidth || size.height !== stage.clientHeight)) {
              navigationIntent.current = null;
            }
            if (!sessionRef.current?.positionChanged(locator, navigationIntent.current ? "navigation" : "layout")) return;
            const speechRun = navigationIntent.current?.speechRun;
            if (speechRun != null && speechRun === speechRunRef.current) stopReadAloud();
            setCurrentLocator(locator);
          },
          timelineItemChanged: () => undefined,
          tap: frameTap,
          click: frameTap,
          zoom: () => undefined,
          miscPointer: () => {
            navigationIntent.current = null;
            setImmersive((current) => {
              const next = !current;
              if (next) setPanel(null);
              return next;
            });
          },
          scroll: () => undefined,
          customEvent: () => undefined,
          handleLocator: () => false,
          textSelected: (nextSelection) => {
            if (disposed || selectionLocked.current) return;
            setSelectionSave("idle");
            const page = nextSelection.locator && readerPage(nextSelection.locator);
            setSelection(nextSelection.text.trim() ? selectionWithContext(nextSelection, page) : null);
            setNoteDraft("");
            setSelectionTags("");
            setSelectionColor("yellow");
          },
          contentProtection: () => undefined,
          contextMenu: () => undefined,
          peripheral: () => undefined,
        };
        const navigator = new EpubNavigator(
          navigatorContainer.current!,
          publication,
          listeners,
          positions,
          initialPosition,
          {
            preferences: toReadiumPreferences(preferences),
            defaults: {
              optimalLineLength: 68,
              minimalLineLength: 42,
              maximalLineLength: 82,
              selectionBackgroundColor: "#f1d76a",
              selectionTextColor: "#1f2923",
            },
            contentProtection: { monitorSelection: true },
          },
        );
        navigatorRef.current = navigator;
        await navigator.load();
        labelFrames();
        if (!disposed) {
          setCurrentLocator(navigationIntent.current ? navigator.currentLocator : initialPosition ?? navigator.currentLocator);
          setLoading(false);
        }
      } catch (reason) {
        if (!disposed) {
          setError(reason instanceof Error ? reason.message : "The book could not be opened.");
          setLoading(false);
        }
      }
    };

    void mount();
    return () => {
      disposed = true;
      const navigator = navigatorRef.current;
      navigatorRef.current = null;
      publicationRef.current = null;
      if (navigator) void navigator.destroy();
    };
  }, [book.id, preferences?.bookId]);

  useEffect(() => {
    const navigator = navigatorRef.current;
    if (!navigator || !preferences) return;
    // Font and flow changes can move page boundaries without resizing the stage.
    navigationIntent.current = null;
    void navigator.submitPreferences(new EpubPreferences(toReadiumPreferences(preferences)));
  }, [preferences]);

  useEffect(() => {
    const navigator = navigatorRef.current;
    if (!navigator) return;
    const decorations = annotations
      .filter((annotation) => annotation.type === "highlight" || annotation.type === "note")
      .map((annotation) => {
        const locator = Locator.deserialize(annotation.locator);
        return locator ? {
          id: annotation.id,
          locator,
          style: {
            type: DecorationStyleType.Highlight,
            tint: annotationColor(annotation.color),
            enforceContrast: true,
          },
        } : null;
      })
      .filter((decoration) => decoration !== null);
    navigator.applyDecorations(decorations, "annotations");
  }, [annotations, loading]);

  useEffect(() => {
    const navigator = navigatorRef.current;
    if (!navigator) return;
    const decorations = (searchResults ?? []).flatMap((result) => {
      const locator = Locator.deserialize(result.locator);
      return locator ? [{
        id: result.id,
        locator,
        style: {
          type: DecorationStyleType.HighlightUnderline,
          tint: "#7bbf96",
          enforceContrast: true,
        },
      }] : [];
    });
    navigator.applyDecorations(decorations, "search-results");
  }, [searchResults, loading]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.altKey) return;
      const key = event.key.toLowerCase();
      const search = key === "f" && !event.shiftKey && event.ctrlKey !== event.metaKey;
      if ((event.ctrlKey || event.metaKey) && !search) return;
      if (footnote) {
        if (event.key === "Escape") closeFootnote();
        return;
      }
      const target = event.target as HTMLElement | null;
      if (target?.closest?.("input, textarea, select, button, [contenteditable='true']")) return;
      // Native scrolling counts as navigation only inside the book frame.
      if (event.currentTarget !== window && ["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) markNavigation("frame");
      const pageTurn = pageTurnForKey(event.key, book.manifest.metadata.readingProgression === "rtl");
      if (pageTurn) {
        event.preventDefault();
        turnPage(pageTurn);
      } else if (key === "b" && !event.repeat) {
        event.preventDefault();
        void addBookmark();
      } else if (search) {
        event.preventDefault();
        setImmersive(false);
        setPanel("search");
      } else if (key === "l" && !event.repeat) {
        event.preventDefault();
        startReadAloud();
      } else if (event.key === "Escape") {
        setImmersive(false);
        dismissSelection();
      }
    };
    readerInputHandlers.current.keyDown = handleKeyDown;
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  });

  const updatePreferences = async (patch: Partial<ReaderPreferencesRecord>) => {
    if (!preferences) return;
    const next = withScreenReaderLayout({ ...preferences, ...patch });
    setPreferences(next);
    const saved = await savePreferences(book, patch);
    if (!saved) return reportStale();
    // Adopt other tabs’ settings without undoing newer input or reflowing twice.
    if (JSON.stringify(saved) !== JSON.stringify(next)) {
      setPreferences(current => current === next ? saved : current);
    }
  };

  const addSelectionAnnotation = async (type: "highlight" | "note") => {
    if (!selection?.locator || selectionLocked.current) return;
    selectionLocked.current = true;
    setSelectionSave("saving");
    try {
      const now = Date.now();
      const annotation: AnnotationRecord = {
        id: crypto.randomUUID(),
        bookId: book.id,
        type,
        locator: selection.locator.serialize(),
        quote: selection.text,
        note: noteDraft.trim() || undefined,
        color: selectionColor,
        tags: parseTags(selectionTags),
        createdAt: now,
        updatedAt: now,
      };
      const saved = await saveReaderChange(book, "annotations", () => db.annotations.put(annotation), reportStale);
      setSelectionSave("idle");
      if (!saved) return;
      setAnnotations((current) => [...current, annotation]);
      setSelection(null);
      setNoteDraft("");
      setSelectionTags("");
      setPanel("notes");
    } catch {
      setSelectionSave("failed");
    } finally {
      selectionLocked.current = false;
    }
  };

  const addBookmark = async (locator = navigatorRef.current?.currentLocator ?? currentLocator) => {
    if (!locator) return;
    const destination = locator.serialize();
    const key = JSON.stringify(destination);
    if (pendingBookmarks.current.has(key)) return;
    pendingBookmarks.current.add(key);
    setSavingBookmarks(true);
    setFailedBookmarks(current => current.filter(failure => failure.key !== key));
    try {
      const now = Date.now();
      const annotation: AnnotationRecord = {
        id: crypto.randomUUID(),
        bookId: book.id,
        type: "bookmark",
        locator: destination,
        createdAt: now,
        updatedAt: now,
      };
      if (!await saveReaderChange(book, "annotations", () => db.annotations.put(annotation), reportStale)) return;
      setAnnotations(current => [...current, annotation]);
    } catch {
      setFailedBookmarks(current => [...current, { key, locator }]);
      setImmersive(false);
    } finally {
      pendingBookmarks.current.delete(key);
      setSavingBookmarks(pendingBookmarks.current.size > 0);
    }
  };

  const setEdit = (id: string, edit: AnnotationEdit | null) => {
    setEdits(current => {
      const next = new Map(current);
      if (edit) next.set(id, edit);
      else next.delete(id);
      return next;
    });
  };

  const changeDraft: ChangeAnnotation = (expected, draft) => {
    setEdit(expected.id, draft && { expected, draft, pending: false });
  };

  const updateAnnotation: ChangeAnnotation = async (expected, draft) => {
    setEdit(expected.id, { expected, draft, pending: true });
    setDeleteError("");
    setNotice("");
    // Comma-separated text cannot represent every imported tag boundary.
    // Only parse fields the reader changed against the original snapshot.
    const original = annotationDraft(expected);
    const patch = draft && {
      note: draft.note === original.note ? expected.note : draft.note.trim() || undefined,
      color: draft.color,
      tags: draft.tags === original.tags ? expected.tags : parseTags(draft.tags),
    };
    let reason: string;
    try {
      const result = await changeAnnotation(book, expected, patch);
      if (result) {
        const { annotation } = result;
        setAnnotations((current) => annotation
          ? current.map((entry) => entry.id === expected.id ? annotation : entry)
          : current.filter((entry) => entry.id !== expected.id));
        if (result.saved) return;
        reason = annotation ? "This annotation changed in another tab." : "This annotation was deleted in another tab.";
      } else {
        reportStale();
        reason = STALE_BOOK;
      }
    } catch {
      reason = "The annotation could not be updated.";
    } finally {
      setEdit(expected.id, null);
    }
    if (draft) {
      // Keep the original input available even if the saved entry is gone or filtered out.
      const unsaved = { ...draft, color: draft.color ?? "yellow", id: crypto.randomUUID(), reason };
      setUnsavedDrafts((current) => [unsaved, ...current]);
    } else {
      setDeleteError(`${reason} Nothing was deleted.`);
    }
  };

  const handleAnnotationImport = async (file: File) => {
    const request = ++importRequest.current;
    const part = notebookPart(file.name);
    if (part) pendingParts.current.set(part.name, request);
    // Keep reminders separate from the latest result. Never retain earlier
    // errors, file contents or comparisons, even when an import fails to save.
    const finishImport = (failed: boolean) => {
      if (part) {
        // A newer attempt for this part owns its outcome, even if already finished.
        if (pendingParts.current.get(part.name) !== request) return;
        pendingParts.current.delete(part.name);
      }
      // The latest error has its own actionable notice. Only a successful
      // retry (including an all-skipped import) resolves an existing reminder.
      if (failed && request === importRequest.current) return;
      if (!failed && !part) return;
      setImportFailures(current => {
        const recent = current.recent.filter(entry => !part || entry.part?.name !== part.name);
        if (failed) recent.push({ request, part });
        return { recent: recent.slice(-MAX_IMPORT_FAILURES), more: current.more || recent.length > MAX_IMPORT_FAILURES };
      });
    };
    setNotebookReview(undefined);
    setNotice("");
    try {
      const imported = await importAnnotations(file, book);
      const result = await saveImportedAnnotations(book, imported);
      finishImport(false);
      if (!result) return reportStale();
      const { annotations, added, skipped, differences } = result;
      setAnnotations(current => {
        // Include entries saved by another tab, keeping open drafts in place.
        const visible = new Set(current.map(row => row.id));
        return [...current, ...annotations.filter(row => !visible.has(row.id))];
      });
      // Only the last selection can make private comparison text available.
      if (request !== importRequest.current) return;
      let summary = `${added} ${added === 1 ? "annotation" : "annotations"} imported.`;
      if (skipped) summary += ` ${skipped} skipped. Existing entries kept.`;
      if (differences.length) {
        summary += ` ${differences.length} skipped ${differences.length === 1 ? "entry differs" : "entries differ"}.`;
        setNotebookReview({ request, differences });
      }
      setNotice(summary);
    } catch (reason) {
      finishImport(true);
      if (request !== importRequest.current) return;
      setNotice(reason instanceof Error ? reason.message : "The annotations could not be imported.");
    }
  };

  const clearSpeechHighlight = () => navigatorRef.current?.applyDecorations([], "read-aloud");

  const stopReadAloud = (message = "") => {
    speechRunRef.current = null;
    speechSessionRef.current += 1;
    cancelSpeech();
    speechQueueRef.current = null;
    setReadAloudStatus("idle");
    setSpeechSegment(null);
    clearSpeechHighlight();
    if (message) {
      setSpeechError(message);
      setImmersive(false);
    }
  };

  const readerPage = (locator: Locator) => {
    const base = virtualBookBase(book.id);
    for (const frame of navigatorRef.current?.pool?.currentFrames ?? []) {
      const page = frame?.iframe.contentDocument;
      if (page?.body && framePublicationPath(page.baseURI, base) === archivePathFromHref(locator.href)) return page;
    }
  };

  const loadSpeechQueue = async (source: Locator | SpeechQueue, session: number, fromPage = false) => {
    const publication = publicationRef.current;
    if (!publication) return stopReadAloud();
    // Don't let skip controls request another batch while next() is pending.
    speechQueueRef.current = null;
    setReadAloudStatus("loading");
    let queue: SpeechQueue;
    let batch;
    try {
      queue = "batches" in source ? source : {
        batches: loadSpeechSegments(publication, book, source, true, fromPage ? readerPage(source) : undefined),
        segments: [],
        index: 0,
      };
      // Keep the preceding batch for Previous, even when resuming mid-block.
      queue.segments = queue.segments.slice(-SPEECH_BATCH_SIZE);
      batch = await queue.batches.next();
    } catch (reason) {
      if (session === speechSessionRef.current) stopReadAloud(reason instanceof SpeechPositionError
        ? "Read aloud could not find text on this page. Try another page."
        : "Read aloud could not load this section. Please try again.");
      return;
    }
    if (session !== speechSessionRef.current) return;
    if (batch.done) {
      const last = queue.segments.at(-1);
      if (!last) return stopReadAloud("No readable text was found in this section.");
      const nextLocator = adjacentResourceLocator(book, last.locator.href, 1);
      if (!nextLocator) return stopReadAloud();
      void loadSpeechQueue(nextLocator, session);
      return;
    }
    const firstNew = queue.segments.length;
    queue.segments.push(...batch.value);
    speechQueueRef.current = queue;
    speakAt(firstNew, session, fromPage);
  };

  const speakAt = (index: number, session: number, fromPage = false) => {
    const queue = speechQueueRef.current;
    if (!queue) return;
    const segment = queue.segments[index];
    if (!segment) {
      void loadSpeechQueue(queue, session);
      return;
    }
    queue.index = index;
    setSpeechSegment(segment);
    setReadAloudStatus("playing");
    try {
      const utterance = new SpeechSynthesisUtterance(segment.text);
      const { rate, voice } = speechSettingsRef.current;
      utterance.rate = rate;
      utterance.lang = segment.language || book.language || "";
      utterance.voice = voice;
      utterance.onstart = () => {
        // Queuing a sentence can fail before speech starts. Keep the saved page until then.
        if (session !== speechSessionRef.current) return;
        // A page start is already in view. For later sentences on this page
        // move only when the matching text is actually outside the viewport.
        const page = readerPage(segment.locator);
        if (!fromPage && (!page || speechInView(page, segment) === false)) navigateToLocator(segment.locator, "speech");
        navigatorRef.current?.applyDecorations([{
          id: segment.id,
          locator: segment.locator,
          style: { type: DecorationStyleType.HighlightUnderline, tint: "#e28c3a", enforceContrast: true },
        }], "read-aloud");
      };
      utterance.onend = () => {
        // A late event from this sentence must not affect its successor.
        if (session === speechSessionRef.current) speakAt(index + 1, ++speechSessionRef.current);
      };
      utterance.onerror = (event) => {
        if (session !== speechSessionRef.current) return;
        stopReadAloud(event.error === "canceled" || event.error === "interrupted" ? "" : VOICE_ERROR);
      };
      window.speechSynthesis.speak(utterance);
    } catch {
      if (session === speechSessionRef.current) stopReadAloud(VOICE_ERROR);
    }
  };

  const startReadAloud = () => {
    setSpeechError("");
    if (!window.speechSynthesis || typeof SpeechSynthesisUtterance !== "function") {
      return stopReadAloud("Read aloud is not supported by this browser.");
    }
    if (readAloudStatus === "playing" || readAloudStatus === "paused") {
      try {
        const pause = readAloudStatus === "playing";
        setReadAloudStatus(pause ? "paused" : "playing");
        if (pause) window.speechSynthesis.pause();
        else window.speechSynthesis.resume();
      } catch {
        stopReadAloud(VOICE_ERROR);
      }
      return;
    }
    const locator = navigatorRef.current?.currentLocator ?? currentLocator;
    if (!locator) return;
    const session = ++speechSessionRef.current;
    speechRunRef.current = session;
    if (!cancelSpeech()) return stopReadAloud(VOICE_ERROR);
    void loadSpeechQueue(locator, session, true);
  };

  const skipSpeech = (delta: -1 | 1) => {
    const queue = speechQueueRef.current;
    if (!queue) return;
    const session = ++speechSessionRef.current;
    if (!cancelSpeech()) return stopReadAloud(VOICE_ERROR);
    speakAt(Math.max(0, queue.index + delta), session);
  };

  const navigateToLocator = (locator: Locator, source: "jump" | "return" | "speech" = "jump") => {
    const navigator = navigatorRef.current;
    if (!navigator) return;
    if (source === "jump") {
      const previous = navigator.currentLocator ?? currentLocator;
      if (previous) setNavigationHistory((history) => [...history.slice(-18), previous.serialize()]);
    }
    markNavigation(source === "speech" ? "speech" : "reader");
    navigator.go(locator, !preferences?.reduceMotion, () => undefined);
  };

  const returnToPreviousLocation = () => {
    const previous = navigationHistory.at(-1);
    const locator = previous ? Locator.deserialize(previous) : undefined;
    if (!locator) return;
    setNavigationHistory((history) => history.slice(0, -1));
    navigateToLocator(locator, "return");
  };

  const goToHref = (href: string, title?: string) => {
    const publication = publicationRef.current;
    if (!publication) return;
    const source = flattenToc(book.manifest.toc).find((item) => item.href === href)
      ?? book.manifest.readingOrder.find((item) => item.href === href || href.startsWith(`${item.href}#`));
    const link = Link.deserialize({ href, type: source?.type || "application/xhtml+xml", title: title || source?.title });
    if (link) navigateToLocator(link.locator);
  };

  const selectChapter = (href: string, title?: string) => {
    goToHref(href, title);
    if (!panelOverlaysPage() || !navigatorRef.current) return;
    // Readium resolves fragments within a reading-order resource.
    if (!publicationRef.current?.readingOrder.findWithHref(href.split("#", 1)[0])) return;
    setPanel(null);
    contentsButton.current?.focus({ preventScroll: true });
  };

  const progress = readingProgress(currentLocator?.locations, book.manifest.readingOrder.length);
  const rightToLeft = book.manifest.metadata.readingProgression === "rtl";
  const remainingMinutes = wordCount > 0 ? Math.max(1, Math.ceil((wordCount * (1 - progress)) / 225)) : 0;
  const seekToProgress = (nextProgress: number) => {
    const locator = locatorAtProgress(book, nextProgress);
    if (locator) navigateToLocator(locator);
  };
  const turnPage = (direction: PageTurn) => {
    if (!navigatorRef.current) return;
    markNavigation("reader");
    if (direction === "forward") navigatorRef.current.goForward(!preferences?.reduceMotion, () => undefined);
    else navigatorRef.current.goBackward(!preferences?.reduceMotion, () => undefined);
  };
  const handlePointerDown = (event: SwipePointer) => {
    // A second contact cancels the swipe, regardless of which finger lifts first.
    const start = pointerStart.current;
    if (!event.isPrimary || (start && start.id !== event.pointerId)) return cancelSwipe();
    pointerStart.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
  };
  const handlePointerUp = (event: SwipePointer) => {
    const start = pointerStart.current;
    cancelSwipe();
    if (!start || start.id !== event.pointerId) return;
    const turn = pageTurnForSwipe(event.clientX - start.x, event.clientY - start.y, rightToLeft);
    if (turn) turnPage(turn);
  };
  readerInputHandlers.current.paginated = preferences?.flow === "paginated";
  readerInputHandlers.current.pointerDown = handlePointerDown;
  readerInputHandlers.current.pointerUp = handlePointerUp;

  return (
    <div className={`reader-app theme-${preferences?.theme ?? "paper"} ${immersive ? "is-immersive" : ""} ${preferences?.reduceMotion ? "reduce-motion" : ""} ${preferences?.screenReaderMode ? "screen-reader-mode" : ""}`}>
      <header className="reader-header">
        <button className="icon-button" type="button" {...libraryButton} aria-label="Back to library"><Icon name="back" /></button>
        <div className="reader-title">
          <strong>{bookTitle}</strong>
          <span hidden={writingNotebook}>{book.author}</span>
          <span id={notebookStatus} role="status">{writingNotebook && "Saving notebook changes…"}</span>
        </div>
        <div className="reader-tools" role="toolbar" aria-label="Reading tools">
          <ToolButton ref={contentsButton} icon="list" label="Contents" active={panel === "toc"} onClick={() => setPanel(panel === "toc" ? null : "toc")} />
          <ToolButton icon="search" label="Search" active={panel === "search"} onClick={() => setPanel(panel === "search" ? null : "search")} />
          <ToolButton icon="note" label="Notes" active={panel === "notes"} onClick={() => setPanel(panel === "notes" ? null : "notes")} />
          <ToolButton icon="speaker" label="Listen" active={readAloudStatus !== "idle"} onClick={startReadAloud} />
          <ToolButton icon="text" label="Appearance" active={panel === "appearance"} onClick={() => setPanel(panel === "appearance" ? null : "appearance")} />
          <ToolButton icon="bookmark" label="Bookmark" active={false} onClick={() => void addBookmark()} />
        </div>
        {speechError && <p className="panel-notice" role="alert">{speechError}</p>}
        {stale && <p className="panel-notice" role="alert">{STALE_BOOK} Changes here won’t be saved. You can review unsaved drafts in the library.</p>}
        {!stale && failedBookmarks.length > 0 && (
          <div className="panel-notice bookmark-errors">
            {failedBookmarks.map(({ key, locator }, index) => {
              const { title, percentage } = bookmarkLocation(book.manifest, locator);
              const alertId = `${bookmarkAlertId}-${index}`;
              return <div key={key}>
                <span role="alert" id={alertId}>The bookmark could not be saved. <bdi>{title}</bdi> {percentage}</span>
                <button type="button" className="secondary-button" aria-describedby={alertId} onClick={() => void addBookmark(locator)}>Retry bookmark</button>
              </div>;
            })}
          </div>
        )}
        {!stale && panel !== "notes" && unsavedDrafts.length > 0 && (
          <p className="panel-notice" role="alert">{unsavedDrafts[0].reason} Open Notes to copy your unsaved draft before leaving.</p>
        )}
        {!stale && panel !== "notes" && deleteError && <p className="panel-notice" role="alert">{deleteError}</p>}
        {draftReview}
      </header>

      <div className={`reader-layout ${panel ? "has-panel" : ""}`}>
        {panel && (
          <aside className="reader-panel" aria-label={panelLabel(panel)}>
            <div className="panel-heading"><h2>{panelLabel(panel)}</h2><button className="icon-button" type="button" onClick={() => setPanel(null)} aria-label="Close panel"><Icon name="close" /></button></div>
            {panel === "toc" && <TocPanel current={currentLocator?.href} items={book.manifest.toc} readingOrder={book.manifest.readingOrder} onNavigate={selectChapter} />}
            {panel === "notes" && <NotesPanel annotations={annotations} stale={stale} notice={[deleteError, notice].filter(Boolean).join(" ")} onNavigate={(annotation) => {
              const locator = Locator.deserialize(annotation.locator);
              if (locator) navigateToLocator(locator);
            }} edits={edits} onDraftChange={changeDraft} onChange={updateAnnotation} onImport={handleAnnotationImport} book={book}
              importFailures={importFailures} onDismissFailures={() => setImportFailures({ recent: [] })}
              review={notebookReview} onDismissReview={() => setNotebookReview(undefined)}
              unsavedDrafts={unsavedDrafts} onDismiss={(id) => setUnsavedDrafts((drafts) => drafts.filter((draft) => draft.id !== id))} />}
            {panel === "appearance" && preferences && <AppearancePanel preferences={preferences} onChange={updatePreferences} />}
            {panel === "search" && <SearchPanel {...search} />}
          </aside>
        )}

        <main
          className="reader-stage"
          onPointerDown={handlePointerDown}
          onPointerCancel={cancelSwipe}
          onPointerUp={handlePointerUp}
          onPointerMove={(event) => preferences?.readingRuler && setRulerY(event.clientY - event.currentTarget.getBoundingClientRect().top)}
        >
          {loading && <LoadingScreen label="Preparing your book…" compact />}
          {error && <div className="reader-error" role="alert"><h2>This book could not be opened</h2><p>{error}</p><button className="secondary-button" type="button" {...libraryButton}>Return to library</button></div>}
          <div ref={navigatorContainer} className="readium-container" role="region" aria-label={`Reading ${bookTitle}`} />
          {preferences?.readingRuler && rulerY > 0 && <div className="reading-ruler" style={{ top: rulerY }} aria-hidden="true" />}
          {!loading && !error && (
            <>
              <button className="page-control page-previous" type="button" onClick={() => turnPage(rightToLeft ? "forward" : "backward")} aria-label={rightToLeft ? "Next page" : "Previous page"}><Icon name="chevron-left" /></button>
              <button className="page-control page-next" type="button" onClick={() => turnPage(rightToLeft ? "backward" : "forward")} aria-label={rightToLeft ? "Previous page" : "Next page"}><Icon name="chevron-right" /></button>
            </>
          )}
        </main>
      </div>

      <footer className="reader-footer">
        <span>{currentLocator?.title || chapterTitle(book, currentLocator?.href)}</span>
        <ProgressScrubber progress={progress} onSeek={seekToProgress} />
        <div className="reader-footer-actions">
          {navigationHistory.length > 0 && <button type="button" className="flow-toggle" onClick={returnToPreviousLocation}><Icon name="return" /> Return</button>}
          {remainingMinutes > 0 && <span className="remaining-time">{remainingMinutes} min left</span>}
          <button type="button" className="flow-toggle" disabled={preferences?.screenReaderMode}
            title={preferences?.screenReaderMode ? layoutHint : undefined}
            onClick={() => preferences && void updatePreferences({ flow: preferences.flow === "paginated" ? "scrolled" : "paginated" })}>
            <Icon name={preferences?.flow === "scrolled" ? "scroll" : "pages"} /> {preferences?.flow === "scrolled" ? "Continuous" : "Pages"}
          </button>
        </div>
      </footer>

      {readAloudStatus !== "idle" && (
        <div className="read-aloud-bar" role="region" aria-label="Read aloud controls">
          <button className="icon-button" type="button" onClick={() => skipSpeech(-1)} disabled={readAloudStatus === "loading"} aria-label="Previous sentence"><Icon name="previous" /></button>
          <button className="read-aloud-play" type="button" onClick={startReadAloud} disabled={readAloudStatus === "loading"}>
            <Icon name={readAloudStatus === "playing" ? "pause" : "play"} /> {readAloudStatus === "loading" ? "Preparing…" : readAloudStatus === "playing" ? "Pause" : "Resume"}
          </button>
          <button className="icon-button" type="button" onClick={() => skipSpeech(1)} disabled={readAloudStatus === "loading"} aria-label="Next sentence"><Icon name="next" /></button>
          <span className="speech-preview">{speechSegment?.text}</span>
          <label>Speed<select value={speechSettings.rate} onChange={(event) => updateSpeechSettings({ rate: Number(event.target.value) })}><option value="0.75">0.75×</option><option value="1">1×</option><option value="1.25">1.25×</option><option value="1.5">1.5×</option><option value="2">2×</option></select></label>
          <label>Voice<select value={speechSettings.voice?.voiceURI ?? ""} onChange={(event) => {
            const voice = speechSettingsRef.current.voices.find(candidate => candidate.voiceURI === event.target.value);
            if (voice) updateSpeechSettings({ voice });
          }}>
            {speechSettings.voices.map((voice) => <option key={voice.voiceURI} value={voice.voiceURI}>{voice.name}</option>)}
          </select></label>
          <button className="icon-button" type="button" onClick={() => stopReadAloud()} aria-label="Stop read aloud"><Icon name="stop" /></button>
        </div>
      )}

      {selection?.locator && (
        <div className="selection-bar" role="dialog" aria-label="Save selected text">
          <blockquote>{selection.text}</blockquote>
          {selectionSave === "failed" && <p role="alert" className="panel-notice">The annotation could not be saved. Please try again.</p>}
          <textarea disabled={savingSelection} value={noteDraft} onChange={(event) => { if (!selectionLocked.current) setNoteDraft(event.target.value); }} placeholder="Add an optional note" aria-label="Annotation note" />
          <div className="selection-options">
            <ColorPicker disabled={savingSelection} value={selectionColor} onChange={color => { if (!selectionLocked.current) setSelectionColor(color); }} />
            <label><span className="visually-hidden">Tags, separated by commas</span><input disabled={savingSelection} value={selectionTags} onChange={(event) => { if (!selectionLocked.current) setSelectionTags(event.target.value); }} placeholder="Tags: research, quote" /></label>
          </div>
          <div className="selection-actions">
            <button className="secondary-button" type="button" disabled={savingSelection} onClick={() => void addSelectionAnnotation("highlight")}>Highlight</button>
            <button className="primary-button" type="button" disabled={savingSelection} onClick={() => void addSelectionAnnotation("note")}>Save note</button>
            <button className="icon-button" type="button" disabled={savingSelection} onClick={dismissSelection} aria-label="Cancel annotation"><Icon name="close" /></button>
          </div>
        </div>
      )}
      {footnote && (
        <div className="modal-backdrop" role="presentation" onMouseDown={(event) => {
          if (event.target !== event.currentTarget) return;
          event.preventDefault();
          closeFootnote();
        }}>
          <section className="footnote-dialog" role="dialog" aria-modal="true" aria-labelledby="footnote-title">
            <div className="panel-heading"><h2 id="footnote-title">{footnote.title}</h2><button autoFocus className="icon-button" type="button" onClick={closeFootnote} aria-label="Close footnote"><Icon name="close" /></button></div>
            <p>{footnote.text}</p>
          </section>
        </div>
      )}
    </div>
  );
}

function TocPanel({ items, readingOrder, current, onNavigate }: { current?: string; items: ManifestLinkJson[]; readingOrder: ManifestLinkJson[]; onNavigate: (href: string, title?: string) => void }) {
  const available = items.length ? items : readingOrder.map((item, index) => ({ ...item, title: item.title || `Chapter ${index + 1}` }));
  return <nav className="toc-list" aria-label="Book contents"><TocItems current={current} items={available} onNavigate={onNavigate} /></nav>;
}

function TocItems({ items, current, onNavigate }: { current?: string; items: ManifestLinkJson[]; onNavigate: (href: string, title?: string) => void }) {
  return (
    <ol>
      {items.map((item, index) => (
        <li key={`${item.href}-${index}`}>
          <button type="button" aria-current={item.href === current ? "location" : undefined} onClick={() => onNavigate(item.href, item.title)}>{item.title || `Section ${index + 1}`}</button>
          {item.children?.length ? <TocItems current={current} items={item.children} onNavigate={onNavigate} /> : null}
        </li>
      ))}
    </ol>
  );
}

function NotesPanel({ book, annotations, stale, notice, onNavigate, edits, onDraftChange, onChange, onImport, importFailures, onDismissFailures, review, onDismissReview, unsavedDrafts, onDismiss }: {
  book: BookRecord;
  annotations: AnnotationRecord[];
  stale: boolean;
  notice: string;
  onNavigate: (annotation: AnnotationRecord) => void;
  edits: Map<string, AnnotationEdit>;
  onDraftChange: ChangeAnnotation;
  onChange: ChangeAnnotation;
  onImport: (file: File) => void;
  importFailures: ImportFailures;
  onDismissFailures: () => void;
  review?: NotebookReview;
  onDismissReview: () => void;
  unsavedDrafts: UnsavedDraft[];
  onDismiss: (id: string) => void;
}) {
  const importRef = useRef<HTMLInputElement>(null);
  const importButton = useRef<HTMLButtonElement>(null);
  const [exportError, setExportError] = useState("");
  const [parts, setParts] = useState<File[]>([]);
  const exportRequest = useRef(0);
  useEffect(() => {
    setParts([]);
    setExportError("");
    return () => { exportRequest.current++; };
  }, [annotations, stale]);

  const exportFailed = (request: number, message = "The saved annotations could not be exported. Please try again.") => {
    if (request !== exportRequest.current) return;
    setParts([]);
    setExportError(message);
  };
  const staleExport = `${STALE_BOOK} Nothing was exported. Reopen the book from your library.`;
  const exportAnnotations = async (format: AnnotationExportFormat | "archive") => {
    const request = ++exportRequest.current;
    setParts([]);
    setExportError("");
    try {
      const snapshot = await getAnnotationExportSnapshot(book);
      if (request !== exportRequest.current) return;
      if (!snapshot) return exportFailed(request, staleExport);
      const files = createAnnotationDownloads(snapshot.book, snapshot.annotations, format);
      if (!files.length) {
        return exportFailed(request, "A notebook entry exceeds the 10 MiB import limit on its own. Nothing was downloaded. Export Markdown to keep a readable copy.");
      }
      if (files.length === 1) downloadBlob(files[0], files[0].name);
      else setParts(files);
    } catch {
      exportFailed(request);
    }
  };
  const downloadPart = async (file: File) => {
    const request = exportRequest.current;
    try {
      // Keep every part from the same snapshot, but check for a missed replacement.
      const current = await db.books.get(book.id);
      if (request !== exportRequest.current) return;
      if (!current || bookCopyKey(current) !== bookCopyKey(book)) return exportFailed(request, staleExport);
      downloadBlob(file, file.name);
    } catch {
      exportFailed(request);
    }
  };
  const [filter, setFilter] = useState("");
  const [kind, setKind] = useState<"all" | AnnotationRecord["type"]>("all");
  const needle = filter.trim().toLocaleLowerCase();
  const filtered = annotations.filter((annotation) => {
    if (kind !== "all" && annotation.type !== kind) return false;
    if (!needle) return true;
    return [annotation.quote, annotation.note, ...(annotation.tags ?? [])].some((value) => value?.toLocaleLowerCase().includes(needle));
  });
  return (
    <div className="notes-panel">
      <div className="export-row">
        <button type="button" onClick={() => void exportAnnotations("markdown")}>Export Markdown</button>
        <button type="button" onClick={() => void exportAnnotations("json")}>Export JSON</button>
        <button type="button" onClick={() => void exportAnnotations("archive")} title="Experimental W3C EPUB annotation set">Export .annotations</button>
        <button ref={importButton} type="button" onClick={() => importRef.current?.click()}>Import</button>
      </div>
      {exportError && <p className="panel-notice" role="alert">{exportError}</p>}
      {parts.length > 0 && <>
        <p className="panel-notice" role="status">This saved notebook exceeds the 10 MiB import limit. Download and import every part to transfer all entries.</p>
        <div className="export-row" role="group" aria-label="Notebook parts">
          {parts.map((part, index) => (
            <button key={part.name} type="button" onClick={() => void downloadPart(part)}>
              Download {part.name.endsWith(".json") ? "JSON" : ".annotations"} part {index + 1} of {parts.length}
            </button>
          ))}
        </div>
      </>}
      <input ref={importRef} className="visually-hidden" type="file" accept=".annotations,.json,application/json,application/zip" onChange={(event) => {
        const file = event.target.files?.[0];
        event.target.value = "";
        if (file) onImport(file);
      }} />
      {notice && <p className="panel-notice" role="status">{notice}</p>}
      {!stale && (importFailures.recent.length > 0 || importFailures.more) && <div className="panel-notice">
        <div role="alert">
          {importFailures.recent.map(({ request, part }) => (
            <div key={request}>Import failed for selection {request}{part && ` (${part.label})`}.</div>
          ))}
          {importFailures.more && <div>Other imports also failed. Check your earlier files.</div>}
          Keep the originals. Use Import to try again with a complete copy.
        </div>
        <button type="button" className="text-button" onClick={() => {
          onDismissFailures();
          importButton.current?.focus();
        }}>Dismiss import warnings</button>
      </div>}
      {!stale && review && <SkippedChanges key={review.request} differences={review.differences} onDismiss={() => {
        onDismissReview();
        importButton.current?.focus();
      }} />}
      {unsavedDrafts.map((draft) => (
        <article key={draft.id} className={`annotation-card is-editing color-${draft.color}`}>
          <p className="panel-notice" role="alert">{draft.reason} Your draft was not saved. Copy it before dismissing it or leaving the reader.</p>
          <span className="annotation-type">Unsaved draft · {draft.color} highlight</span>
          <textarea autoFocus readOnly value={draft.note} aria-label="Unsaved annotation note" />
          <input readOnly value={draft.tags} aria-label="Unsaved annotation tags" />
          <button className="secondary-button" type="button" onClick={() => onDismiss(draft.id)}>Dismiss draft</button>
        </article>
      ))}
      {annotations.length > 0 && <div className="annotation-filters">
        <input value={filter} onChange={(event) => setFilter(event.target.value)} placeholder="Filter notes or tags" aria-label="Filter notebook" />
        <select value={kind} onChange={(event) => setKind(event.target.value as typeof kind)} aria-label="Filter annotation type"><option value="all">All types</option><option value="highlight">Highlights</option><option value="note">Notes</option><option value="bookmark">Bookmarks</option></select>
      </div>}
      {annotations.length === 0 ? <p className="empty-panel">Select text to highlight it, or press B to bookmark your location.</p> : filtered.length === 0 ? <p className="empty-panel">No notebook entries match this filter.</p> : (
        <div className="annotation-list">
          {[...filtered].reverse().map((annotation) => (
            <AnnotationCard key={annotation.id} book={book} annotation={annotation} onNavigate={onNavigate}
              edit={edits.get(annotation.id)} onDraftChange={onDraftChange} onChange={onChange} />
          ))}
        </div>
      )}
    </div>
  );
}

function DraftReview({ drafts, onDismiss }: {
  drafts: InterruptedDraft[];
  onDismiss: (entry: InterruptedDraft) => void;
}) {
  const [open, setOpen] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    if (!open) return;
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, [open]);

  return (
    <section className="panel-notice draft-review" aria-label="Interrupted edits">
      <span role="status">A book changed in another tab. Unsaved drafts are available here.</span>
      <button type="button" className="text-button" aria-haspopup="dialog" onClick={() => setOpen(true)}>
        Review unsaved drafts ({drafts.length})
      </button>
      {open && (
        <dialog className="restore-dialog" ref={dialog} aria-labelledby="draft-title"
          onKeyDown={event => event.stopPropagation()} onCancel={() => setOpen(false)}>
          <div className="restore-details" tabIndex={0} role="region" aria-label="Drafts from earlier copies">
            <h2 id="draft-title">Unsaved drafts</h2>
            <p>These drafts are only in this tab. Select and copy what you want to keep before dismissing a draft, reloading or closing the tab.</p>
            {drafts.map(entry => (
              <article className="comparison-copy" key={entry.id}>
                <strong>Earlier copy of “<bdi>{entry.title}</bdi>” · {entry.draft.color ?? "yellow"} highlight</strong>
                <label>Draft note<textarea readOnly value={entry.draft.note} placeholder="No note" /></label>
                <label>Draft tags<textarea readOnly value={entry.draft.tags} placeholder="No tags" /></label>
                <button className="secondary-button" type="button" onClick={() => onDismiss(entry)}>Dismiss draft</button>
              </article>
            ))}
          </div>
          <footer>
            <button className="secondary-button" type="button" onClick={() => setOpen(false)}>Close review</button>
          </footer>
        </dialog>
      )}
    </section>
  );
}

function SkippedChanges({ differences, onDismiss }: { differences: NotebookDifference[]; onDismiss: () => void }) {
  const [expanded, setExpanded] = useState(false);
  const [index, setIndex] = useState(0);
  const { saved, incoming } = differences[index];
  return (
    <section className="skipped-changes" aria-label="Skipped notebook changes">
      <div className="export-row">
        <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? "Hide skipped changes" : "Review skipped changes"}
        </button>
        <button type="button" onClick={onDismiss}>Dismiss review</button>
      </div>
      {expanded && <>
        <p>Select and copy any text you want to keep. Saved entries are shown as they were at import.</p>
        <strong aria-live="polite">Change {index + 1} of {differences.length}</strong>
        {differences.length > 1 && <div className="export-row">
          <button type="button" disabled={index === 0} onClick={() => setIndex(index - 1)}>Previous change</button>
          <button type="button" disabled={index === differences.length - 1} onClick={() => setIndex(index + 1)}>Next change</button>
        </div>}
        {(["Incoming", "Saved"] as const).map(label => {
          const row = label === "Incoming" ? incoming : saved;
          return <div className="comparison-copy" key={label + index}>
            <strong>{label} · {row.type} · {row.color}</strong>
            {(saved.note || incoming.note) && <label>{label} note
              <textarea readOnly aria-label={`${label} note`} value={row.note} placeholder="No note" />
            </label>}
            {(saved.quote || incoming.quote) && <label>{label} quote
              <textarea readOnly aria-label={`${label} quote`} value={row.quote} placeholder="No quote" />
            </label>}
            {(saved.tags.length > 0 || incoming.tags.length > 0) && <div className="tag-list">
              {row.tags.length ? row.tags.map((tag, i) => <span key={i}>{tag}</span>) : "No tags"}
            </div>}
          </div>;
        })}
      </>}
    </section>
  );
}

function annotationDraft(annotation: AnnotationRecord): AnnotationDraft {
  return { note: annotation.note ?? "", color: annotation.color, tags: (annotation.tags ?? []).join(", ") };
}

function AnnotationCard({ book, annotation, onNavigate, edit, onDraftChange, onChange }: {
  book: BookRecord;
  annotation: AnnotationRecord;
  onNavigate: (annotation: AnnotationRecord) => void;
  edit?: AnnotationEdit;
  onDraftChange: ChangeAnnotation;
  onChange: ChangeAnnotation;
}) {
  const { expected = annotation, draft = null, pending = false } = edit ?? {};
  const submit = () => onChange(expected, draft);
  const setDraft = (value: AnnotationDraft | null) => onDraftChange(expected, value);
  const startEdit = () => setDraft(annotationDraft(annotation));
  const locator = Locator.deserialize(annotation.locator);
  const location = annotation.type === "bookmark" && locator && bookmarkLocation(book.manifest, locator);
  const citation = [annotation.quote ? `“${annotation.quote}”` : annotation.type === "bookmark" ? "Bookmark" : "Annotation", `— ${bookTitleOrFallback(book.title)}`, book.author, typeof locator?.title === "string" && locator.title].filter(Boolean).join(", ");
  if (draft) return <article className="annotation-card is-editing">
    <span className="annotation-type">Edit {annotation.type}</span>
    <textarea disabled={pending} value={draft.note} onChange={(event) => setDraft({ ...draft, note: event.target.value })} placeholder="Add a note" aria-label="Annotation note" />
    <ColorPicker disabled={pending} value={draft.color ?? "yellow"} onChange={(color) => setDraft({ ...draft, color })} />
    <input disabled={pending} value={draft.tags} onChange={(event) => setDraft({ ...draft, tags: event.target.value })} placeholder="Tags, separated by commas" aria-label="Annotation tags" />
    <div className="annotation-edit-actions">
      <button className="primary-button" type="button" disabled={pending} onClick={submit}>Save</button>
      <button className="secondary-button" type="button" disabled={pending} onClick={() => setDraft(null)}>Cancel</button>
    </div>
  </article>;
  return (
    <article className={`annotation-card color-${annotation.color ?? "yellow"}`}>
      <button className="annotation-open" type="button" onClick={() => onNavigate(annotation)}>
        <span className="annotation-type">{annotation.type}</span>
        {location && <span className="bookmark-location">
          <bdi>{location.title}</bdi> {location.percentage && <span>{location.percentage}</span>}
        </span>}
        {annotation.quote && <blockquote>{annotation.quote}</blockquote>}
        {annotation.note && <p>{annotation.note}</p>}
        {!!annotation.tags?.length && <span className="tag-list">{annotation.tags.map((tag) => <span key={tag}>{tag}</span>)}</span>}
        <small>{new Date(annotation.createdAt).toLocaleDateString()}</small>
      </button>
      <div className="annotation-actions">
        <button className="icon-button" type="button" disabled={pending} onClick={startEdit} aria-label="Edit annotation"><Icon name="edit" /></button>
        <button className="icon-button" type="button" onClick={() => void navigator.clipboard?.writeText(citation)} aria-label="Copy citation"><Icon name="copy" /></button>
        <button className="icon-button" type="button" disabled={pending} onClick={submit} aria-label="Delete annotation"><Icon name="trash" /></button>
      </div>
    </article>
  );
}

function ColorPicker({ value, onChange, disabled }: { disabled?: boolean; value: NonNullable<AnnotationRecord["color"]>; onChange: (color: NonNullable<AnnotationRecord["color"]>) => void }) {
  return <div className="color-picker" role="group" aria-label="Highlight color">{(["yellow", "green", "blue", "pink"] as const).map((color) => <button key={color} disabled={disabled} className={`color-swatch color-${color}`} type="button" aria-label={`${color} highlight`} aria-pressed={value === color} onClick={() => onChange(color)} />)}</div>;
}

function AppearancePanel({ preferences, onChange }: { preferences: ReaderPreferencesRecord; onChange: (patch: Partial<ReaderPreferencesRecord>) => void }) {
  return (
    <form className="appearance-form" onSubmit={(event) => event.preventDefault()}>
      <fieldset><legend>Reading preset</legend><div className="preset-grid">
        <button type="button" onClick={() => void onChange({ fontFamily: "Charter, 'Iowan Old Style', Georgia, serif", fontSize: 100, lineHeight: 1.5, letterSpacing: 0, wordSpacing: 0, pageGutter: 24, textAlign: "start" })}><strong>Book</strong><span>Balanced defaults</span></button>
        <button type="button" onClick={() => void onChange({ fontFamily: "Atkinson Hyperlegible, system-ui, sans-serif", fontSize: 125, lineHeight: 1.75, letterSpacing: 0.04, wordSpacing: 0.12, pageGutter: 32, textAlign: "left", columnCount: 1 })}><strong>Focus</strong><span>Roomier, clearer text</span></button>
      </div></fieldset>
      <fieldset><legend>Theme</legend><div className="segmented-control">
        {(["paper", "sepia", "night", "contrast"] as const).map((theme) => <button key={theme} type="button" aria-pressed={preferences.theme === theme} onClick={() => void onChange({ theme })}>{theme}</button>)}
      </div></fieldset>
      <label>Typeface<select value={preferences.fontFamily} onChange={(event) => void onChange({ fontFamily: event.target.value })}>
        {Array.from(TYPEFACES, ([family, label]) => <option key={family} value={family}>{label}</option>)}
      </select></label>
      <RangeControl label="Text size" value={preferences.fontSize} min={75} max={200} step={5} suffix="%" onChange={(fontSize) => void onChange({ fontSize })} />
      <RangeControl label="Line height" value={preferences.lineHeight} min={1.1} max={2.2} step={0.1} onChange={(lineHeight) => void onChange({ lineHeight })} />
      <RangeControl label="Margins" value={preferences.pageGutter} min={0} max={64} step={4} suffix=" px" onChange={(pageGutter) => void onChange({ pageGutter })} />
      <RangeControl label="Letter spacing" value={preferences.letterSpacing} min={0} max={0.2} step={0.01} suffix=" em" onChange={(letterSpacing) => void onChange({ letterSpacing })} />
      <RangeControl label="Word spacing" value={preferences.wordSpacing} min={0} max={0.5} step={0.05} suffix=" em" onChange={(wordSpacing) => void onChange({ wordSpacing })} />
      <fieldset><legend>Columns</legend>
        <div className="segmented-control">
          <button type="button" aria-pressed={preferences.columnCount === 1} onClick={() => void onChange({ columnCount: 1 })}>One</button>
          <button type="button" aria-pressed={preferences.columnCount === 2} disabled={preferences.screenReaderMode}
            title={preferences.screenReaderMode ? layoutHint : undefined} onClick={() => void onChange({ columnCount: 2 })}>Two</button>
        </div>
      </fieldset>
      <label>Alignment<select value={preferences.textAlign} onChange={(event) => void onChange({ textAlign: event.target.value as ReaderPreferencesRecord["textAlign"] })}><option value="start">Book default</option><option value="left">Left</option><option value="justify">Justified</option><option value="right">Right</option></select></label>
      <fieldset className="accessibility-options"><legend>Accessibility</legend>
        <ToggleControl label="Screen reader mode" detail={preferences.screenReaderMode ? layoutHint : "One continuous column with predictable navigation"} checked={preferences.screenReaderMode} onChange={(screenReaderMode) => void onChange({ screenReaderMode })} />
        <ToggleControl label="Reading ruler" detail="Track the current line with the pointer" checked={preferences.readingRuler} onChange={(readingRuler) => void onChange({ readingRuler })} />
        <ToggleControl label="Reduce motion" detail="Turn pages without animated transitions" checked={preferences.reduceMotion} onChange={(reduceMotion) => void onChange({ reduceMotion })} />
      </fieldset>
    </form>
  );
}

function ToggleControl({ label, detail, checked, onChange }: { label: string; detail: string; checked: boolean; onChange: (checked: boolean) => void }) {
  return <label className="toggle-control"><span><strong>{label}</strong><small>{detail}</small></span><input type="checkbox" checked={checked} onChange={(event) => onChange(event.target.checked)} /></label>;
}

function useBookSearch(book: BookRecord, open: boolean, navigate: (locator: Locator) => void) {
  const [query, setQuery] = useState("");
  const [page, setPage] = useState<SearchPage>();
  const [activeIndex, setActiveIndex] = useState(0);
  const [searching, setSearching] = useState(false);
  const [failed, setFailed] = useState(false);
  const readPage = useRef<ReturnType<typeof createBookSearch> | null>(null);
  const pending = useRef<AbortController | null>(null);

  // Keep completed results when the panel closes, but never let a late read
  // move the reader after they leave search or switch to another book.
  useLayoutEffect(() => {
    if (!open) setSearching(false);
    return () => {
      pending.current?.abort();
      pending.current = null;
    };
  }, [open]);

  const onQuery = (value: string) => {
    pending.current?.abort();
    pending.current = null;
    readPage.current = null;
    setQuery(value);
    setPage(undefined);
    setFailed(false);
    setSearching(false);
  };

  const select = (target: SearchPage, index: number) => {
    const locator = Locator.deserialize(target.results[index - target.offset].locator);
    if (!locator) return;
    setActiveIndex(index);
    navigate(locator);
  };

  const load = async (index: number, jump: boolean) => {
    if (!readPage.current || pending.current) return;
    const request = new AbortController();
    pending.current = request;
    setSearching(true);
    setFailed(false);
    try {
      const next = await readPage.current(Math.floor(index / SEARCH_PAGE_SIZE), request.signal);
      if (request.signal.aborted) return;
      setPage(next);
      if (jump) select(next, index);
      else setActiveIndex(0);
    } catch {
      if (!request.signal.aborted) setFailed(true);
    } finally {
      if (pending.current === request) {
        pending.current = null;
        setSearching(false);
      }
    }
  };

  const onSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    if (pending.current || query.trim().length < 2) return;
    const order = book.manifest.readingOrder;
    readPage.current = createBookSearch(query, order.length, async (index) => {
      const item = order[index];
      const href = item.href.split("#", 1)[0];
      const body = await chapterBody(book.id, href);
      const text = body?.textContent;
      if (!body || !text) return;
      return {
        href, text, breaks: searchBreaks(body), type: item.type || "application/xhtml+xml",
        title: item.title || chapterTitle(book, item.href, index),
        spineIndex: index, spineLength: order.length,
      };
    });
    setPage(undefined);
    void load(0, false);
  };

  const onNavigate = (index: number) => {
    if (!page?.results.length || pending.current) return;
    if (page.complete) index = (index + page.count) % page.count;
    if (index < 0) return;
    if (index < page.offset || index >= page.offset + page.results.length) {
      void load(index, true);
    } else {
      setFailed(false);
      select(page, index);
    }
  };

  return { query, page, activeIndex, searching, failed, onQuery, onSubmit, onNavigate };
}

function SearchPanel({ query, page, activeIndex, searching, failed, onQuery, onSubmit, onNavigate }: ReturnType<typeof useBookSearch>) {
  const count = page && (page.complete ? String(page.count) : `${page.count}+`);
  return (
    <div className="search-panel">
      <form onSubmit={onSubmit}><label className="search-input"><span className="visually-hidden">Search this book</span><Icon name="search" /><input autoFocus value={query} onChange={(event) => onQuery(event.target.value)} placeholder="Search this book" /><button type="submit" disabled={searching}>Search</button></label></form>
      <p className="result-count" role="status">{searching ? "Searching…" : failed ? "Couldn’t load search results. Try again." : page?.count ? `${count} ${page.count === 1 ? "occurrence" : "occurrences"}` : query.trim().length < 2 ? "Enter two or more characters." : "No matches yet"}</p>
      {page && page.results.length > 0 && <>
        <div className="search-navigation" aria-label="Search result navigation">
          <button type="button" disabled={searching || (!page.complete && activeIndex === 0)} onClick={() => onNavigate(activeIndex - 1)}><Icon name="chevron-left" /> Previous</button>
          <span>{activeIndex + 1} of {count}</span>
          <button type="button" disabled={searching} onClick={() => onNavigate(activeIndex + 1)}>Next <Icon name="chevron-right" /></button>
        </div>
        {(!page.complete || page.count > SEARCH_PAGE_SIZE) && <div className="search-pages">
          <button type="button" disabled={searching || !page.offset} onClick={() => onNavigate(page.offset - SEARCH_PAGE_SIZE)}>Previous results</button>
          <button type="button" disabled={searching || (page.complete && page.offset + page.results.length === page.count)} onClick={() => onNavigate(page.offset + SEARCH_PAGE_SIZE)}>Next results</button>
        </div>}
        <div className="search-results">{page.results.map((result, index) => <button key={result.id} type="button" disabled={searching} aria-current={index + page.offset === activeIndex ? "true" : undefined} onClick={() => onNavigate(index + page.offset)}><strong>{result.title}</strong><span>{result.snippet}</span></button>)}</div>
      </>}
    </div>
  );
}

export function ProgressScrubber({ progress, onSeek }: { progress: number; onSeek: (progress: number) => void }) {
  const [preview, setPreview] = useState<number>();
  const value = preview ?? progress;
  // A range step can be smaller than a page. Let successive presses build on
  // the last target, but show the actual position between presses.
  const lastStep = useRef<{ key: string; target: number } | null>(null);
  useEffect(() => { lastStep.current = null; }, [progress]);
  const commit = () => {
    if (preview === undefined) return;
    setPreview(undefined);
    onSeek(preview);
  };
  return (
    <label className="footer-progress">
      <span className="visually-hidden">Reading progress</span>
      <input
        type="range"
        min="0"
        max="1"
        step="0.001"
        value={value}
        aria-valuetext={`${Math.round(value * 100)}% complete`}
        onChange={(event) => setPreview(event.currentTarget.valueAsNumber)}
        onPointerDown={() => { lastStep.current = null; }}
        onPointerUp={commit}
        onPointerCancel={() => setPreview(undefined)}
        onBlur={() => {
          lastStep.current = null;
          commit();
        }}
        onKeyDown={({ key }) => {
          if (preview === undefined && lastStep.current?.key === key) setPreview(lastStep.current.target);
        }}
        onKeyUp={({ key }) => {
          if (preview !== undefined && ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown"].includes(key)) {
            lastStep.current = { key, target: preview };
            commit();
          }
        }}
      />
      <output>{Math.round(value * 100)}%</output>
    </label>
  );
}

function RangeControl({ label, value, min, max, step, suffix = "", onChange }: { label: string; value: number; min: number; max: number; step: number; suffix?: string; onChange: (value: number) => void }) {
  return <label className="range-control"><span><span>{label}</span><output>{value}{suffix}</output></span><input type="range" value={value} min={min} max={max} step={step} onChange={(event) => onChange(Number(event.target.value))} /></label>;
}

function StorageBadge({ status, onPersist }: { status: StorageStatus; onPersist: () => void }) {
  const usage = status.usage === undefined ? "Usage unavailable" : `${formatBytes(status.usage)} used`;
  if (status.persisted) return <div className="storage-badge is-safe"><Icon name="shield" /><span><strong>Stored locally</strong><small>{usage} · protected from automatic cleanup</small></span></div>;
  return <button className="storage-badge" type="button" onClick={onPersist}><Icon name="shield" /><span><strong>Protect local library</strong><small aria-live="polite">{usage} · {status.notice ?? "request persistent storage"}</small></span></button>;
}

function ToolButton({ ref, icon, label, active, onClick }: { ref?: React.Ref<HTMLButtonElement>; icon: string; label: string; active: boolean; onClick: () => void }) {
  return <button ref={ref} className="tool-button" type="button" aria-label={label} aria-pressed={active} onClick={onClick}><Icon name={icon} /><span>{label}</span></button>;
}

function Brand() {
  return <div className="brand"><span className="brand-mark"><Icon name="sunbook" /></span><strong>Better ePub</strong></div>;
}

function LoadingScreen({ label, compact = false }: { label: string; compact?: boolean }) {
  return <div className={`loading-screen ${compact ? "is-compact" : ""}`} role="status"><span className="spinner" />{label}</div>;
}

function Icon({ name }: { name: string }) {
  const paths: Record<string, React.ReactNode> = {
    sunbook: <><path d="M2 9q5-.4 10 3 5-3.4 10-3v10q-5-.4-10 2-5-2.4-10-2zM12 12v9M12 2v3M5 4l2 2M19 4l-2 2" /></>,
    open: <path d="M2 5q5-1 10 2 5-3 10-2v14q-5-1-10 2-5-3-10-2zM12 7v14" />,
    clock: <><circle cx="12" cy="12" r="9" /><path d="M12 6v6l4 2" /></>,
    check: <><circle cx="12" cy="12" r="9" /><path d="m8 12 3 3 5-6" /></>,
    backup: <path d="M3 5h18v4H3zM5 9v11h14V9M10 13h4" />,
    arrow: <path d="M3 12h17m-6-6 6 6-6 6" />,
    ornament: <><circle cx="12" cy="12" r="8" /><path d="m12 1 2 9 9 2-9 2-2 9-2-9-9-2 9-2z" /></>,
    plus: <><path d="M12 5v14M5 12h14" /></>,
    book: <><path d="M5 4h9a3 3 0 0 1 3 3v13H8a3 3 0 0 1-3-3V4Z" /><path d="M8 7h9a3 3 0 0 1 3 3v10h-3" /></>,
    trash: <><path d="M4 7h16M9 7V4h6v3M7 7l1 13h8l1-13M10 11v5M14 11v5" /></>,
    back: <><path d="m15 18-6-6 6-6" /></>,
    list: <><path d="M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01" /></>,
    search: <><circle cx="11" cy="11" r="6" /><path d="m16 16 4 4" /></>,
    note: <><path d="M5 4h14v16H5zM8 8h8M8 12h8M8 16h5" /></>,
    text: <><path d="M5 18 10.5 6h3L19 18M7.5 14h9" /></>,
    bookmark: <><path d="M7 4h10v16l-5-3-5 3z" /></>,
    close: <><path d="m6 6 12 12M18 6 6 18" /></>,
    "chevron-left": <><path d="m15 18-6-6 6-6" /></>,
    "chevron-right": <><path d="m9 18 6-6-6-6" /></>,
    scroll: <><path d="M7 4h10v16H7zM10 8h4M10 12h4M10 16h4" /></>,
    pages: <><path d="M4 5h7v14H4zM13 5h7v14h-7z" /></>,
    shield: <><path d="M12 3 5 6v5c0 4.5 2.8 8 7 10 4.2-2 7-5.5 7-10V6z" /><path d="m9 12 2 2 4-5" /></>,
    download: <><path d="M12 4v11M8 11l4 4 4-4M5 20h14" /></>,
    upload: <><path d="M12 20V9M8 13l4-4 4 4M5 4h14" /></>,
    return: <><path d="m9 7-5 5 5 5" /><path d="M4 12h10a5 5 0 0 1 5 5v2" /></>,
    speaker: <><path d="M5 10v4h4l5 4V6l-5 4z" /><path d="M17 9a4 4 0 0 1 0 6M19 6a8 8 0 0 1 0 12" /></>,
    play: <><path d="m9 6 9 6-9 6z" /></>,
    pause: <><path d="M9 6v12M15 6v12" /></>,
    stop: <><path d="M7 7h10v10H7z" /></>,
    previous: <><path d="M6 6v12M18 7l-8 5 8 5z" /></>,
    next: <><path d="M18 6v12M6 7l8 5-8 5z" /></>,
    edit: <><path d="m4 20 4-1 11-11-3-3L5 16zM14 7l3 3" /></>,
    copy: <><path d="M8 8h11v11H8zM5 16H4V5h11v1" /></>,
    compass: <><circle cx="12" cy="12" r="9" /><path d="m15.5 8.5-2 5-5 2 2-5z" /></>,
  };
  return <svg viewBox="0 0 24 24" aria-hidden="true">{paths[name] ?? paths.book}</svg>;
}

function useCoverUrl(book: BookRecord) {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    setUrl(undefined);
    if (!book.coverPath) return;
    let disposed = false;
    let objectUrl: string | undefined;
    void db.resources.get([book.id, book.coverPath]).then((resource) => {
      if (disposed || !resource) return;
      objectUrl = URL.createObjectURL(resource.blob);
      setUrl(objectUrl);
    }).catch(() => { /* Leave the generated cover visible. */ });
    return () => {
      disposed = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [book.id, book.coverPath]);
  return url;
}

function useSourceUrl(book: BookRecord) {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    let disposed = false;
    let objectUrl: string | undefined;
    void db.resources.get([book.id, "__source__.epub"]).then((resource) => {
      if (!resource || disposed) return;
      objectUrl = URL.createObjectURL(resource.blob);
      setUrl(objectUrl);
    });
    return () => {
      disposed = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [book.id]);
  return url;
}

function toReadiumPreferences(preferences: ReaderPreferencesRecord) {
  const colors = themeColors(preferences.theme);
  const alignments = {
    start: ReadiumTextAlignment.start,
    left: ReadiumTextAlignment.left,
    right: ReadiumTextAlignment.right,
    justify: ReadiumTextAlignment.justify,
  };
  return {
    scroll: preferences.flow === "scrolled",
    columnCount: preferences.columnCount,
    fontFamily: preferences.fontFamily,
    fontSize: preferences.fontSize / 100,
    lineHeight: preferences.lineHeight,
    letterSpacing: preferences.letterSpacing,
    wordSpacing: preferences.wordSpacing,
    pageGutter: preferences.pageGutter,
    textAlign: alignments[preferences.textAlign],
    backgroundColor: colors.background,
    textColor: colors.text,
    linkColor: colors.link,
    visitedColor: colors.visited,
    selectionBackgroundColor: colors.selection,
    selectionTextColor: colors.text,
  };
}

function themeColors(theme: ReaderPreferencesRecord["theme"]) {
  if (theme === "contrast") return { background: "#000000", text: "#ffffff", link: "#7dd3fc", visited: "#f0abfc", selection: "#ffe600" };
  if (theme === "night") return { background: "#1b1c1a", text: "#ecebe5", link: "#b9d7c4", visited: "#c7b7dd", selection: "#685b25" };
  if (theme === "sepia") return { background: "#eee4cf", text: "#3c3328", link: "#315c4a", visited: "#704c71", selection: "#e2c966" };
  return { background: "#fbfaf6", text: "#222722", link: "#2f6148", visited: "#6b4b74", selection: "#f1d76a" };
}

function parseTags(value: string) {
  const tags = [...new Set(value.split(",").map((tag) => tag.trim()).filter(Boolean))].slice(0, 50);
  return tags.length ? tags : undefined;
}

function framePublicationPath(source: string, bookBase: string) {
  if (!source.startsWith(bookBase)) return undefined;
  try {
    return decodeURIComponent(source.slice(bookBase.length).split(/[?#]/, 1)[0]);
  } catch {
    return undefined;
  }
}

function annotationColor(color: AnnotationRecord["color"]) {
  return { yellow: "#f1d76a", green: "#a8d8b0", blue: "#a9cde8", pink: "#e8b2c2" }[color || "yellow"];
}

async function ensureServiceWorkerControl() {
  if (!("serviceWorker" in navigator)) throw new Error("This browser does not support offline book storage.");
  await navigator.serviceWorker.ready;
  if (navigator.serviceWorker.controller) return;
  await new Promise<void>((resolve, reject) => {
    const timeout = window.setTimeout(() => reject(new Error("The offline reader is still starting. Reload the page and try again.")), 5000);
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      window.clearTimeout(timeout);
      resolve();
    }, { once: true });
  });
}

function openingLocator(book: BookRecord, publication: Publication) {
  const saved = Locator.deserialize(book.lastLocator);
  if (!book.restoreRevision) return saved;

  const fallback = () => book.progress > 0 ? locatorAtProgress(book, book.progress) : undefined;
  if (!saved) return fallback();

  // Readium loads frames by position. A valid number can identify a later
  // occurrence of a repeated href, but a stale or missing one cannot.
  const order = publication.readingOrder;
  const index = order.findIndexWithHref(saved.href);
  if (index < 0) return fallback();
  const { position } = saved.locations;
  const matches = position !== undefined && Number.isInteger(position) && order.items[position - 1]?.href === saved.href;
  if (!matches && order.items.some((link, i) => i > index && link.href === saved.href)) return fallback();
  const chapter = matches ? saved : saved.copyWithLocations({ position: index + 1 });

  // A chapter number alone cannot position Readium within a chapter.
  // Check the original number before estimating, even after a repair.
  const { progression, totalProgression, fragments, otherLocations } = chapter.locations;
  if (progression !== undefined || chapter.text?.highlight || fragments.length || otherLocations?.size
    || totalProgression !== book.progress || (position !== undefined && position !== index + 1)) return chapter;

  const estimate = locatorAtProgress(book, book.progress);
  if (estimate?.locations.position !== index + 1) return chapter;
  // Keep the estimate out of storage until a deliberate page turn.
  return chapter.copyWithLocations({ progression: estimate.locations.progression });
}

function locatorAtProgress(book: BookRecord, progress: number) {
  const items = book.manifest.readingOrder;
  if (!items.length || !Number.isFinite(progress)) return;
  const bounded = Math.min(0.999999, Math.max(0, progress));
  const exactIndex = bounded * items.length;
  const index = Math.min(items.length - 1, Math.floor(exactIndex));
  const item = items[index];
  return Locator.deserialize({
    href: item.href.split("#", 1)[0],
    type: item.type || "application/xhtml+xml",
    title: item.title || chapterTitle(book, item.href, index),
    locations: { progression: exactIndex - index, totalProgression: bounded, position: index + 1 },
  });
}

function chapterTitle(book: BookRecord, href?: string, index?: number) {
  const item = href ? flattenToc(book.manifest.toc).find((candidate) => href.startsWith(candidate.href.split("#", 1)[0])) : undefined;
  return item?.title || (index !== undefined ? `Chapter ${index + 1}` : "Reading");
}

function panelLabel(panel: Exclude<ReaderPanel, null>) {
  return { toc: "Contents", notes: "Notebook", appearance: "Appearance", search: "Search" }[panel];
}

function safeFileName(value: string) {
  return value.replace(/[\\/:*?"<>|]+/g, "-").replace(/\s+/g, " ").trim() || "book";
}

function formatBytes(bytes: number) {
  if (bytes < 1024 * 1024) return `${Math.max(0, bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`;
}

function relativeTime(timestamp: number) {
  const elapsed = Math.max(0, Date.now() - timestamp);
  const days = Math.floor(elapsed / 86_400_000);
  if (days === 0) return "today";
  if (days === 1) return "yesterday";
  if (days < 30) return `${days} days ago`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months} ${months === 1 ? "month" : "months"} ago`;
  const years = Math.floor(months / 12);
  return `${years} ${years === 1 ? "year" : "years"} ago`;
}

async function chapterBody(bookId: string, href: string) {
  const record = await db.resources.get([bookId, archivePathFromHref(href)]);
  if (!record || !record.mediaType.includes("html")) return;
  const document = new DOMParser().parseFromString(await record.blob.text(), record.mediaType as DOMParserSupportedType);
  document.querySelectorAll("script, style, nav").forEach((element) => element.remove());
  return document.body;
}

async function countBookWords(book: BookRecord) {
  let count = 0;
  for (const item of book.manifest.readingOrder) {
    const body = await chapterBody(book.id, item.href.split("#", 1)[0]);
    count += body?.textContent.trim().split(/\s+/u).filter(Boolean).length ?? 0;
  }
  return count;
}

async function consumeSharedEpubs() {
  if (!("caches" in window)) return [];
  const cache = await caches.open("better-epub-share-target");
  const requests = (await cache.keys()).filter((request) => new URL(request.url).pathname.includes("/__shared_epub__/"));
  const files: File[] = [];
  for (const request of requests) {
    const response = await cache.match(request);
    if (response) {
      const encodedName = response.headers.get("X-Better-Epub-Filename") || "shared.epub";
      const name = decodeURIComponent(encodedName);
      files.push(new File([await response.blob()], name, { type: "application/epub+zip" }));
    }
    await cache.delete(request);
  }
  return files;
}

function backupTitles(names: string[]) {
  const titles = names.slice(0, 3).map(name => `“${name.length > 100 ? name.slice(0, 100) + "…" : name}”`);
  const more = names.length > titles.length ? ` and ${names.length - titles.length} more` : "";
  return titles.join(", ") + more;
}

function downloadBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 0);
}
