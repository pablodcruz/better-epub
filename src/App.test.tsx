import Dexie from "dexie";
import * as readium from "@readium/navigator";
import { Locator, type Resource } from "@readium/shared";
import { Blob as NodeBlob } from "node:buffer";
import { strFromU8, unzipSync, zipSync } from "fflate";
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import App from "./App";
import * as storage from "./lib/db";
import { virtualResourceUrl } from "./lib/paths";
import * as reading from "./lib/reading-session";
import * as speech from "./lib/read-aloud";
import * as notebooks from "./lib/annotations";
import * as epub from "./lib/epub";
import * as backup from "./lib/backup";
import type { BookRecord } from "./lib/types";

// Allow the selection test to supply a navigator without creating frames.
vi.mock(import("@readium/navigator"), async original => ({ ...await original() }));

const book: BookRecord = {
  id: "selected", title: "First", author: "Reader", importedAt: 1, lastOpenedAt: 1, progress: 0.5, size: 123,
  manifest: {
    metadata: { title: "First", conformsTo: [], layout: "reflowable", readingProgression: "ltr" },
    readingOrder: [], resources: [], toc: [],
  },
};
const other = { ...book, id: "other", title: "Other" };
const replacement = { ...book, title: "Replacement", restoreRevision: "new" };

// Deliver cross-tab notifications explicitly so the read and open races are deterministic.
let root: Root;
let refresh: () => Promise<void>;
const button = (name: string) => document.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`);
const shelf = () => document.querySelector(".library-shell");
const reader = () => document.querySelector(".reader-title strong");

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  await storage.db.delete();
  await storage.db.open();
  await storage.db.books.bulkPut([book, other]);
  vi.spyOn(storage, "subscribeLibraryChanges").mockImplementation((listener) => {
    refresh = async () => { await listener(); };
    return () => {};
  });
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(<App />));
  await act(async () => { await storage.db.books.count(); });
  await vi.waitFor(() => expect(button("Open First")).toBeVisible());
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// Let the reader's queued IndexedDB reads and writes finish inside act.
const settleReader = () => storage.db.transaction("rw", [storage.db.books, storage.db.preferences, storage.db.annotations], () => {});

async function openFirst() {
  await act(async () => {
    button("Open First")!.click();
    await settleReader();
  });
  await vi.waitFor(() => expect(reader()).toHaveTextContent("First"));
}

const storageBadge = () => document.querySelector<HTMLButtonElement>(".storage-badge")!;

it("keeps books and history visible when one storage check fails", async () => {
  const now = Date.now();
  await storage.db.sessions.put({
    id: "session", bookId: book.id, startedAt: now - 120_000, endedAt: now, startProgress: 0, endProgress: 0.5,
  });
  vi.stubGlobal("navigator", { storage: {
    estimate: () => Promise.reject(new Error("denied")), persisted: async () => true,
  } });
  await act(refresh);
  expect(storageBadge()).toHaveTextContent("Usage unavailable · protected from automatic cleanup");
  expect(document.querySelector(".reading-overview")).toHaveTextContent("2Minutes this week");

  vi.stubGlobal("navigator", { storage: {
    estimate: async () => ({ usage: 2048 }), persisted: () => { throw new Error("unavailable"); },
  } });
  await storage.db.books.put(replacement);
  await act(refresh);
  expect(storageBadge()).toHaveTextContent("2.0 KB used");
  expect(storageBadge()).not.toHaveClass("is-safe");
  expect(button("Open Replacement")).toBeVisible();
});

it("counts two visible minutes across a half-hour in the background", async () => {
  const startedAt = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(startedAt);
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const sessions = vi.spyOn(reading, "startReadingSession");
  await openFirst();
  await vi.waitFor(() => expect(sessions).toHaveBeenCalledOnce());
  clock.mockReturnValue(startedAt + 60_000);
  visibility.mockReturnValue("hidden");
  document.dispatchEvent(new Event("visibilitychange"));
  window.dispatchEvent(new Event("pagehide"));
  await vi.waitFor(async () => {
    expect(await storage.db.sessions.toArray()).toMatchObject([{ startedAt, endedAt: startedAt + 60_000 }]);
  });

  clock.mockReturnValue(startedAt + 31 * 60_000);
  visibility.mockReturnValue("visible");
  window.dispatchEvent(new Event("pageshow"));
  clock.mockReturnValue(startedAt + 31.5 * 60_000);
  document.dispatchEvent(new Event("visibilitychange"));
  clock.mockReturnValue(startedAt + 32 * 60_000);
  await act(async () => button("Back to library")!.click());
  await vi.waitFor(() => expect(document.querySelector(".reading-overview")).toHaveTextContent(/In progress2Minutes this week/));
  expect(await storage.db.sessions.toArray()).toMatchObject([{
    startedAt, endedAt: startedAt + 32 * 60_000, activeMs: 120_000,
  }]);
});

it("shows saved minutes when a notification overtakes the return to the library", async () => {
  const start = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(start);
  await openFirst();
  clock.mockReturnValue(start + 15 * 60_000);

  // Deliver the notification after the return query starts, while React
  // still has the reader mounted. The notification wins the refresh race.
  const books = storage.db.books;
  const query = books.orderBy("lastOpenedAt");
  const returning = new Promise<void>(resolve => {
    vi.spyOn(books, "orderBy").mockImplementationOnce(() => {
      resolve();
      return query;
    });
  });
  await act(async () => {
    button("Back to library")!.click();
    await returning;
    await refresh();
  });
  expect(await reading.getWeeklyReadingMinutes()).toBe(15);
  expect(document.querySelector(".reading-overview")).toHaveTextContent("In progress15Minutes this week");

  // Opening the same title again must still defer scans on page turns.
  await openFirst();
  const history = vi.spyOn(reading, "getWeeklyReadingMinutes");
  await act(refresh);
  expect(history).not.toHaveBeenCalled();
});

it.each([
  { first: 20, away: 8, last: 1, expected: 1 },
  { first: 12, away: 4, last: 3, expected: 15 },
])("recomputes weekly reading after $away days hidden as the cutoff moves", async ({ first, away, last, expected }) => {
  const minute = 60_000;
  const day = 24 * 60 * minute;
  const start = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(start);
  const session = reading.startReadingSession(book);
  clock.mockReturnValue(start + first * minute);
  await session.pause();
  const back = start + first * minute + away * day;
  clock.mockReturnValue(back);
  session.resume();
  clock.mockReturnValue(back + last * minute);
  await session.finish();
  expect(await storage.db.sessions.toArray()).toMatchObject([{ activeMs: (first + last) * minute }]);

  const check = async (now: number, minutes: number) => {
    clock.mockReturnValue(now);
    await act(refresh);
    expect(document.querySelector(".reading-overview")).toHaveTextContent(`In progress${minutes}Minutes this week`);
  };
  await check(Date.now(), expected);
  if (away === 4) {
    await check(start + 7 * day + 6 * minute, 9);
    await check(back + last * minute + 4 * day, 3);
  }
  await check(back + 7 * day + last * minute, 0);
});

it.each([book, other])("counts overlapping windows once when the second window reads $title", async secondBook => {
  const start = Date.now();
  const minute = 60_000;
  const clock = vi.spyOn(Date, "now").mockReturnValue(start);
  const first = reading.startReadingSession(book);
  clock.mockReturnValue(start + 5 * minute);
  const second = reading.startReadingSession(secondBook);
  clock.mockReturnValue(start + 10 * minute);
  await first.finish();
  clock.mockReturnValue(start + 15 * minute);
  await second.finish();
  const history = await storage.db.sessions.toArray();
  expect(history).toHaveLength(2);
  await act(refresh);
  expect(document.querySelector(".reading-overview")).toHaveTextContent("In progress15Minutes this week");
  expect(await storage.db.sessions.toArray()).toEqual(history);
});

it("rechecks the cutoff on returning to a hidden shelf without scanning on reader updates", async () => {
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  await storage.db.sessions.add({
    id: "visible", bookId: book.id, startedAt: now - 60_000, endedAt: now,
    activeMs: 60_000, activeSpans: [[now - 60_000, now]], startProgress: 0, endProgress: 0.1,
  });
  await act(refresh);
  const overview = document.querySelector(".reading-overview");
  expect(overview).toHaveTextContent("In progress1Minutes this week");
  visibility.mockReturnValue("hidden");
  document.dispatchEvent(new Event("visibilitychange"));
  clock.mockReturnValue(now + 7 * 24 * 60 * 60_000);
  visibility.mockReturnValue("visible");
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
    await storage.db.transaction("rw", storage.db.books, () => {});
    await storage.db.transaction("rw", storage.db.sessions, () => {});
  });
  expect(overview).toHaveTextContent("In progress0Minutes this week");

  await openFirst();
  const history = vi.spyOn(reading, "getWeeklyReadingMinutes");
  await act(refresh);
  expect(history).not.toHaveBeenCalled();
});

it("caps weekly reading per open and keeps older history without visible spans", async () => {
  const now = Date.now();
  vi.spyOn(Date, "now").mockReturnValue(now);
  const hour = 60 * 60_000;
  const common = { bookId: book.id, endedAt: now, startProgress: 0, endProgress: 0.5 };
  await storage.db.sessions.bulkPut([
    {
      ...common, id: "new", startedAt: now - 8 * hour, activeMs: 7 * hour,
      activeSpans: [[now - 8 * hour, now - 5 * hour], [now - 4 * hour, now]],
    },
    { ...common, id: "total", startedAt: now - 8 * 24 * hour, activeMs: 120_000 },
    { ...common, id: "zero", startedAt: now - hour, activeMs: 0 },
    { ...common, id: "legacy", startedAt: now - 60_000 },
  ]);
  await act(refresh);
  expect(document.querySelector(".reading-overview")).toHaveTextContent("In progress363Minutes this week");
});

it("never waits for an estimate or lets it replace a more recent one", async () => {
  let finish!: (value: StorageEstimate) => void;
  const held = new Promise<StorageEstimate>(resolve => { finish = resolve; });
  vi.stubGlobal("navigator", { storage: {
    estimate: vi.fn().mockReturnValueOnce(held).mockResolvedValue({ usage: 5120 }), persisted: async () => true,
  } });
  await storage.db.books.put(replacement);
  await act(refresh);
  expect(button("Open Replacement")).toBeVisible();
  expect(storageBadge()).toHaveClass("is-safe");
  await act(refresh);
  await act(async () => finish({ usage: 1024 }));
  expect(storageBadge()).toHaveTextContent("5.0 KB used");
});

it("reports a declined or unavailable manual request and ignores late status after a grant", async () => {
  let finish!: (persisted: boolean) => void;
  const held = new Promise<boolean>(resolve => { finish = resolve; });
  const persist = vi.fn().mockResolvedValueOnce(false).mockRejectedValueOnce(new Error("blocked")).mockResolvedValueOnce(true);
  vi.stubGlobal("navigator", { storage: { persist, persisted: () => held } });
  await act(refresh);
  await act(async () => storageBadge().click());
  expect(storageBadge()).toHaveTextContent("Protection declined");
  await act(async () => storageBadge().click());
  expect(storageBadge()).toHaveTextContent("Protection unavailable");
  await act(async () => storageBadge().click());
  await act(async () => finish(false));
  expect(storageBadge()).toHaveClass("is-safe");
});

const libraryBackup = () => Array.from(document.querySelectorAll<HTMLButtonElement>(".library-actions button"))
  .find(item => item.textContent?.trim() === "Backup")!;

function backupSource(title: string, linear = "no") {
  const ByteArray = zipSync({}).constructor as Uint8ArrayConstructor;
  const bytes = (text: string) => new ByteArray(Buffer.from(text));
  return zipSync({
    "OPS/book.xml": bytes(`<package><metadata><title>${title}</title></metadata>
      <manifest><item id="first" href="Opening%20%231.xhtml"/><item id="extra" href="missing.xhtml"/></manifest>
      <spine><itemref idref="first"/><itemref idref="extra" linear="${linear}"/></spine></package>`),
    "META-INF/container.xml": bytes('<container><rootfile full-path="OPS/book.xml"/></container>'),
    "OPS/Opening #1.xhtml": bytes("<html><body>Opening</body></html>"),
  });
}

async function addBackupSources(first = backupSource(book.title), second = backupSource(other.title)) {
  for (const [bookId, data] of [[book.id, first], [other.id, second]] as const) {
    await storage.db.resources.add({
      bookId, path: "__source__.epub", mediaType: "application/epub+zip",
      blob: new NodeBlob([data]) as unknown as Blob,
    });
  }
}

it("backs up a finished book from its card and keeps the full backup and original EPUB available", async () => {
  const downloads = captureDownloads();
  const original = backupSource(book.title);
  await addBackupSources(original);
  await storage.db.books.put({ ...book, importRevision: "new", progress: 1 });
  await act(refresh);
  await act(async () => { await storage.db.resources.count(); });
  expect(document.querySelector('a[aria-label="Download original First"]')).toHaveAttribute("download", "First.epub");
  const action = button("Back up book — First")!;
  expect(action).toBeVisible();
  expect(action).toHaveTextContent("Back up book");
  action.focus();
  await act(async () => {
    action.click();
    await vi.waitFor(() => expect(downloads).toHaveLength(1));
  });
  expect(action).toHaveFocus();
  expect(action).toHaveAccessibleDescription(/Backup download requested for “First”.*history.*notes/);
  expect(downloads[0].name).toMatch(/^better-epub-book-First-.*\.betterepub-backup$/);
  const single = unzipSync(new Uint8Array(await downloads[0].arrayBuffer()));
  expect(Object.keys(single)).toEqual(["books/selected.epub", "backup.json"]);
  expect(single["books/selected.epub"]).toEqual(original);

  await act(async () => {
    libraryBackup().click();
    await vi.waitFor(() => expect(downloads).toHaveLength(2));
  });
  expect(downloads[1].name).toMatch(/^better-epub-library-/);
  expect(shelf()).toHaveTextContent("Backup download requested for 2 books");
  expect(shelf()?.querySelectorAll(".status-message")).toHaveLength(1);
  expect(action.closest("article")).not.toHaveTextContent("Backup download requested");
  expect(action).not.toHaveAttribute("aria-describedby");
});

it.each(["missing", "unchecked"])("warns on the shelf and card without withholding a download for a %s chapter", async kind => {
  const downloads = captureDownloads();
  const original = kind === "missing" ? backupSource(book.title, "yes") : zipSync({});
  const healthy = backupSource(other.title);
  await addBackupSources(original, healthy);
  const download = async (trigger: HTMLButtonElement) => {
    const count = downloads.length;
    await act(async () => {
      trigger.click();
      await vi.waitFor(() => expect(downloads).toHaveLength(count + 1));
    });
    return unzipSync(new Uint8Array(await downloads[count].arrayBuffer()));
  };
  const status = shelf()?.querySelector("[role=status]");
  const warning = kind === "missing"
    ? /download requested.*cannot restore.*First.*missing a required chapter.*keep your originals/i
    : /download requested.*could not check required chapters.*First.*may not restore.*keep your originals/i;
  const all = await download(libraryBackup());
  expect(status).toHaveTextContent(warning);
  expect(status).toHaveTextContent(/Back up book.*separately/);
  expect(status).not.toHaveTextContent(/Other|before removing/);
  if (kind === "unchecked") expect(status).not.toHaveTextContent(/cannot restore|missing/);
  expect(all["books/selected.epub"]).toEqual(original);
  expect(all["books/other.epub"]).toEqual(healthy);

  const action = button("Back up book — First")!;
  const single = await download(action);
  expect(single["books/selected.epub"]).toEqual(original);
  expect(status).toHaveTextContent(warning);
  expect(status).not.toHaveTextContent(/Back up book|before removing/);
  expect(action).toHaveAccessibleDescription(warning);
  if (kind === "unchecked") expect(status).not.toHaveTextContent(/cannot restore|missing/);
  await download(button("Back up book — Other")!);
  expect(status).toHaveTextContent(/Backup download requested for “Other”.*Check that the file was saved/);
  expect(status).not.toHaveTextContent(/cannot restore|could not check/);
});

it("distinguishes missing chapters from unchecked titles in one backup", async () => {
  const downloads = captureDownloads();
  await storage.db.books.put({ ...other, title: "   " });
  await addBackupSources(backupSource(book.title, "yes"), zipSync({}));
  await act(async () => {
    libraryBackup().click();
    await vi.waitFor(() => expect(downloads).toHaveLength(1));
  });
  const status = shelf()?.querySelector("[role=status]");
  expect(status).toHaveTextContent(/cannot restore.*“First” is missing a required chapter.*could not check required chapters in “Untitled book”/);
  expect(status).not.toHaveTextContent(/may not restore|Back up book|before removing/);
  expect((await storage.db.books.get(other.id))?.title).toBe("   ");
});

it.each([
  { action: libraryBackup, subject: "2 books" },
  { action: () => button("Back up book — First")!, subject: "“First”" },
])("reports only a backup request for $subject when the browser ignores the click", async ({ action, subject }) => {
  const downloads = captureDownloads();
  const click = vi.mocked(HTMLAnchorElement.prototype.click).mockImplementation(() => {});
  await addBackupSources();
  const trigger = action();
  const status = shelf()?.querySelector("[role=status]");
  await act(async () => {
    trigger.click();
    await vi.waitFor(() => expect(click).toHaveBeenCalledOnce());
  });
  expect(downloads).toHaveLength(0);
  expect(shelf()?.querySelectorAll("[role=status]")).toHaveLength(1);
  const notice = (trigger.closest("article") ?? shelf())?.querySelector(".status-message");
  expect(notice).toBeVisible();
  expect(notice?.textContent).toBe(status?.textContent);
  expect(status).toHaveTextContent(`Backup download requested for ${subject}`);
  expect(status).toHaveTextContent(/Check.*file was saved before removing.*original/i);
  expect(status).not.toHaveTextContent(/backed up|downloaded|successfully/i);
  expect(await storage.db.books.bulkGet([book.id, other.id])).toEqual([book, other]);
});

it.each(["filtered", "replaced"])("keeps a pending backup error on the shelf when the card is %s", async change => {
  let fail!: (error: Error) => void;
  vi.spyOn(backup, "createLibraryBackup").mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
  await act(async () => button("Back up book — First")!.click());
  if (change === "filtered") {
    await act(async () => enterDraft(document.querySelector(".library-search input")!, "Other"));
  } else {
    await storage.db.books.put(replacement);
    await act(refresh);
  }
  expect(button("Back up book — First")).toBeNull();
  await act(async () => fail(new Error("10 MiB backup.json restore limit.")));
  expect(shelf()?.querySelector("[role=status]")).toHaveTextContent(/“First”.*10 MiB/);
  expect(shelf()?.querySelectorAll(".status-message")).toHaveLength(1);
  expect(document.querySelector(".book-grid .status-message")).toBeNull();
});

it("suggests individual backups after a library limit and never downloads a missing or replaced copy", async () => {
  const downloads = captureDownloads();
  vi.spyOn(backup, "createLibraryBackup").mockRejectedValueOnce(new Error("10 MiB backup.json restore limit."));
  await act(async () => libraryBackup().click());
  expect(shelf()?.querySelector("[role=status]")).toHaveTextContent(/10 MiB.*Back up book/);
  const action = button("Back up book — First")!;
  const status = shelf()?.querySelector("[role=status]");
  action.focus();
  const backUpFirst = async () => {
    await act(async () => {
      action.click();
      await settleReader();
    });
    expect(action).toHaveFocus();
    expect(shelf()?.querySelectorAll(".status-message")).toHaveLength(1);
    expect(action).toHaveAccessibleDescription(status!.textContent!);
  };
  await backUpFirst();
  expect(status).toHaveTextContent(/original EPUB.*First.*missing/);
  await storage.db.books.put(replacement);
  await backUpFirst();
  expect(status).toHaveTextContent(/First.*removed or replaced/);
  expect(downloads).toHaveLength(0);
  expect(await storage.db.books.get(book.id)).toEqual(replacement);
});

const incoming = { title: replacement.title, progress: 0.75, annotations: 1, notes: 1, sessions: 0 };
const missingBook = { id: "missing", incoming, local: undefined };
const matchingBook = { id: book.id, incoming, local: { ...incoming, title: book.title, progress: book.progress } };

function mockDialogs() {
  // jsdom does not provide native modal behavior.
  const prototype = HTMLDialogElement.prototype;
  const missing = (["showModal", "close"] as const).filter(method => !(method in prototype));
  for (const method of missing) prototype[method] = function () { this.open = method === "showModal"; };
  onTestFinished(() => {
    for (const method of missing) Reflect.deleteProperty(prototype, method);
  });
}

async function withBackup(review: backup.RestoreReview, decide: (dialog: HTMLDialogElement) => Promise<void>) {
  vi.spyOn(backup, "reviewLibraryBackup").mockResolvedValue(review);
  mockDialogs();
  const file = document.querySelector<HTMLInputElement>('input[accept^=".betterepub-backup"]')!;
  Object.defineProperty(file, "files", { value: [new File([], "copy.betterepub-backup")] });
  await act(async () => { file.dispatchEvent(new Event("change", { bubbles: true })); });
  const dialog = document.querySelector<HTMLDialogElement>(".restore-dialog")!;
  expect(dialog.querySelector(".secondary-button")).toHaveFocus();
  await decide(dialog);
  await vi.waitFor(() => expect(document.querySelector(".restore-dialog")).toBeNull());
}

async function clickConfirm(dialog: HTMLDialogElement) {
  await act(async () => {
    dialog.querySelector<HTMLButtonElement>(".primary-button")!.click();
    await storage.db.books.count();
  });
}

async function confirmBackup(confirm: () => Promise<number>) {
  await withBackup({ books: [missingBook], confirm }, clickConfirm);
}

it.each([
  { changed: 1, removed: 0, warning: "Restoring will change 1 local notebook entry." },
  { changed: 0, removed: 2, warning: "Restoring will remove 2 local notebook entries." },
  { changed: 2, removed: 1, warning: "Restoring will change 2 local notebook entries and remove 1 other." },
])("warns only on affected books and only during replacement ($warning)", async ({ changed, removed, warning }) => {
  const confirm = vi.fn(async () => 1);
  const affected = { ...matchingBook, notebookChanges: { changed, removed } };
  await withBackup({ books: [affected, missingBook], confirm }, async dialog => {
    const keep = dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    const [replace, add] = dialog.querySelectorAll("li");
    expect(dialog).toHaveAccessibleDescription(/notebook warnings/);
    expect(replace).toHaveTextContent(warning);
    expect(add).not.toHaveTextContent(/Restoring will/);
    await act(async () => keep.click());
    expect(dialog).not.toHaveTextContent(/notebook warnings|Restoring will/);
    await act(async () => keep.click());
    expect(replace).toHaveTextContent(warning);
    await act(async () => dialog.querySelector<HTMLButtonElement>(".secondary-button")!.click());
  });
  expect(confirm).not.toHaveBeenCalled();
});

it.each([
  ["different", "Restoring will replace your local EPUB with a different file."],
  ["unknown", "The EPUB files could not be compared. Restoring will replace your local EPUB."],
] as const)("warns about %s local EPUB files only while replacing that book", async (sourceWarning, message) => {
  const confirm = vi.fn(async () => 1);
  const affected = { ...matchingBook, sourceWarning };
  const identical = { ...matchingBook, id: "identical" };
  await withBackup({ books: [affected, identical, missingBook], confirm }, async dialog => {
    const [replace, same, add] = dialog.querySelectorAll("li");
    const keep = dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(dialog).toHaveAccessibleDescription(/Check the EPUB warnings/);
    expect(dialog).not.toHaveTextContent(/notebook warnings/);
    expect(replace).toHaveTextContent(message);
    expect(same).not.toHaveTextContent(/EPUB/);
    expect(add).not.toHaveTextContent(/EPUB/);
    await act(async () => keep.click());
    expect(dialog).not.toHaveTextContent(/EPUB/);
    expect(dialog).not.toHaveAccessibleDescription(/EPUB/);
    await act(async () => keep.click());
    expect(replace).toHaveTextContent(message);
    await act(async () => dialog.querySelector<HTMLButtonElement>(".secondary-button")!.click());
  });
  expect(confirm).not.toHaveBeenCalled();
});

it.each([
  ["removed", "Restoring will remove your saved reading position."],
  ["changed", "Restoring will change your saved reading position."],
] as const)("identifies a %s reading position only for replacements", async (positionWarning, message) => {
  const confirm = vi.fn(async () => 1);
  await withBackup({ books: [{ ...matchingBook, positionWarning }, missingBook], confirm }, async dialog => {
    const [replace, add] = dialog.querySelectorAll("li");
    expect(dialog).toHaveAccessibleDescription(/Check the reading position warnings/);
    expect(replace).toHaveTextContent(message);
    expect(add).not.toHaveTextContent(message);
    const keep = dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    await act(async () => keep.click());
    expect(dialog).not.toHaveAccessibleDescription(/warnings/);
    expect(dialog).not.toHaveTextContent(message);
    await act(async () => keep.click());
    expect(replace).toHaveTextContent(message);
    await act(async () => dialog.querySelector<HTMLButtonElement>(".secondary-button")!.click());
  });
  expect(confirm).not.toHaveBeenCalled();
});

it("announces reading settings and shows specific changes only for books being replaced", async () => {
  const settingChanges = [
    { setting: "Screen reader mode", from: "on", to: "off" },
    { setting: "Text size", from: "175%", to: "100%" },
  ];
  const confirm = vi.fn(async () => 1);
  await withBackup({ books: [{ ...matchingBook, settingChanges }, missingBook], confirm }, async dialog => {
    const [replace, add] = dialog.querySelectorAll("li");
    expect(dialog).toHaveAccessibleDescription(/Check the reading settings warnings/);
    expect(replace).toHaveTextContent("Screen reader mode will turn off.");
    expect(replace).toHaveTextContent("Text size will change from 175% to 100%.");
    expect(add).not.toHaveTextContent(/Screen reader mode/);
    const keep = dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    await act(async () => keep.click());
    expect(dialog).not.toHaveAccessibleDescription(/warnings/);
    expect(dialog).not.toHaveTextContent(/Screen reader mode/);
    await act(async () => keep.click());
    expect(replace).toHaveTextContent("Screen reader mode will turn off.");
    await act(async () => dialog.querySelector<HTMLButtonElement>(".secondary-button")!.click());
  });
  expect(confirm).not.toHaveBeenCalled();
});

it("describes local EPUB and notebook warnings together and shows them separately", async () => {
  const affected = { ...matchingBook, sourceWarning: "different" as const, notebookChanges: { changed: 1, removed: 0 } };
  const confirm = vi.fn(async () => 1);
  await withBackup({ books: [affected], confirm }, async dialog => {
    expect(dialog).toHaveAccessibleDescription(/Check the EPUB and notebook warnings/);
    const [source, notebook] = dialog.querySelectorAll(".restore-warning");
    expect(source).toHaveTextContent(/different file/);
    expect(notebook).toHaveTextContent(/change 1 local notebook entry/);
    await act(async () => dialog.querySelector<HTMLButtonElement>(".secondary-button")!.click());
  });
  expect(confirm).not.toHaveBeenCalled();
});

it("shows session losses alongside EPUB and notebook warnings only for books being replaced", async () => {
  const affected = {
    ...matchingBook, sourceWarning: "different" as const, notebookChanges: { changed: 1, removed: 0 },
    sessionChanges: { changed: 1, removed: 2 },
  };
  const confirm = vi.fn(async () => 1);
  await withBackup({ books: [affected, missingBook], confirm }, async dialog => {
    const [replace, add] = dialog.querySelectorAll("li");
    expect(dialog).toHaveAccessibleDescription(/Check the EPUB, notebook, and reading history warnings/);
    expect(replace).toHaveTextContent("Restoring will change 1 local reading session and remove 2 others.");
    expect(add).not.toHaveTextContent(/Restoring will/);
    await act(async () => dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
    expect(dialog).not.toHaveAccessibleDescription(/warnings/);
    expect(dialog.querySelectorAll(".restore-warning")).toHaveLength(0);
    await clickConfirm(dialog);
  });
  expect(confirm).toHaveBeenCalledExactlyOnceWith("missing");
});

it("offers a reversible keep choice on mixed backups and reports only the books added", async () => {
  const confirm = vi.fn(async () => 1);
  await withBackup({ books: [matchingBook, missingBook], confirm }, async dialog => {
    const keep = dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    const action = dialog.querySelector(".primary-button");
    expect(keep).toHaveAccessibleName("Keep existing books");
    expect(keep).not.toBeChecked();
    expect(dialog).toHaveTextContent("1 to add · 1 to replace");
    expect(dialog).toHaveTextContent("Replace “First”");
    expect(action).toHaveAccessibleName("Restore library");
    await act(async () => keep.click());
    expect(dialog).toHaveTextContent("1 to add · 1 to keep");
    expect(dialog).toHaveTextContent("Keep “First”");
    expect(dialog).toHaveTextContent("Add “Replacement”");
    expect(dialog).not.toHaveTextContent("will replace");
    expect(action).toHaveAccessibleName("Add missing books");
    await act(async () => keep.click());
    expect(dialog).toHaveTextContent("will replace");
    expect(action).toHaveAccessibleName("Restore library");
    await act(async () => keep.click());
    expect(confirm).not.toHaveBeenCalled();
    await clickConfirm(dialog);
  });
  expect(confirm).toHaveBeenCalledExactlyOnceWith("missing");
  expect(shelf()).toHaveTextContent(/1 book added.*Existing books were left unchanged/);
});

it.each([missingBook, matchingBook])("keeps the single restore action for an unmixed backup ($id)", async copy => {
  const confirm = vi.fn(async () => 1);
  await withBackup({ books: [copy], confirm }, async dialog => {
    expect(dialog.querySelector('input[type="checkbox"]')).toBeNull();
    expect(dialog).not.toHaveTextContent(/notebook warnings|Restoring will/);
    expect(dialog.querySelector(".primary-button")).toHaveAccessibleName("Restore library");
    await clickConfirm(dialog);
  });
  expect(confirm).toHaveBeenCalledExactlyOnceWith("all");
});

it("cancels a mixed review without adding any books and returns focus to Restore", async () => {
  const confirm = vi.fn(async () => 1);
  await withBackup({ books: [matchingBook, missingBook], confirm }, async dialog => {
    await act(async () => dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
    await act(async () => { dialog.dispatchEvent(new Event("cancel", { cancelable: true })); });
  });
  expect(confirm).not.toHaveBeenCalled();
  expect(document.querySelector('button[aria-haspopup="dialog"]')).toHaveFocus();
});

it("reports the committed restore without waiting for browser protection", async () => {
  let reject!: (error: Error) => void;
  const attempt = new Promise<boolean>((_, fail) => { reject = fail; });
  vi.stubGlobal("navigator", { storage: { persist: () => attempt, persisted: async () => true } });
  await confirmBackup(async () => {
    await storage.db.books.put({ ...replacement, progress: 0.75 });
    return 1;
  });
  expect(button("Open Replacement")).toHaveTextContent("75% complete");
  expect(shelf()?.querySelectorAll("[role=status]")).toHaveLength(1);
  expect(shelf()?.querySelector("[role=status]")).toHaveTextContent("1 book restored");
  await act(async () => reject(new Error("permission denied")));
  expect(storageBadge()).toHaveClass("is-safe");
  expect(shelf()).toHaveTextContent("1 book restored");
});

it("keeps the success message with a reload warning if the post-restore read fails", async () => {
  vi.stubGlobal("navigator", { storage: { persist: async () => { throw new Error("blocked"); } } });
  await confirmBackup(async () => {
    await storage.db.books.put(replacement);
    vi.spyOn(storage.db.books, "orderBy").mockImplementationOnce(() => { throw new Error("read failed"); });
    return 1;
  });
  expect(shelf()).toHaveTextContent(/1 book restored.*Reload/);
  expect(await storage.db.books.get(book.id)).toEqual(replacement);
});

it("confirms a restore only when the latest notification has refreshed the shelf", async () => {
  const confirm = vi.fn(async () => {
    await storage.db.books.put({ ...replacement, progress: 0.75 });
    return 1;
  });
  let release!: () => void;
  const history = vi.spyOn(reading, "getWeeklyReadingMinutes")
    .mockReturnValueOnce(new Promise<number>(resolve => { release = () => resolve(2); }))
    .mockResolvedValueOnce(42);
  await withBackup({ books: [matchingBook], confirm }, async dialog => {
    await clickConfirm(dialog);
    await vi.waitFor(() => expect(history).toHaveBeenCalledOnce());
    const unblock = delayNextBookRead();
    const notification = refresh();
    await act(async () => release());
    expect(dialog).toBeInTheDocument();
    expect(shelf()).not.toHaveTextContent("1 book restored");

    // A second notification wins while the first one is still pending.
    await storage.db.books.put({ ...replacement, progress: 0.9 });
    await act(refresh);
    expect(dialog).not.toBeInTheDocument();
    expect(shelf()).toHaveTextContent("1 book restored");
    unblock();
    await act(async () => notification);
  });
  expect(confirm).toHaveBeenCalledExactlyOnceWith("all");
  expect(button("Open Replacement")).toHaveTextContent("90% complete");
  expect(document.querySelector(".reading-overview")).toHaveTextContent("42Minutes this week");
  expect(shelf()).not.toHaveTextContent("Reload");
});

it("reports a committed restore with a reload warning if the winning notification fails", async () => {
  const confirm = vi.fn(async () => {
    await storage.db.books.put(replacement);
    return 1;
  });
  let release!: () => void;
  await withBackup({ books: [matchingBook], confirm }, async dialog => {
    release = delayNextBookRead();
    await clickConfirm(dialog);
    await vi.waitFor(() => expect(storage.db.books.orderBy).toHaveBeenCalledOnce());
    vi.spyOn(reading, "getWeeklyReadingMinutes").mockRejectedValueOnce(new Error("read failed"));
    await act(refresh);
    expect(dialog).not.toBeInTheDocument();
    expect(shelf()).toHaveTextContent(/1 book restored.*Reload/);
    await act(async () => release());
  });
  expect(confirm).toHaveBeenCalledExactlyOnceWith("all");
  expect(shelf()).toHaveTextContent(/1 book restored.*Reload/);
  expect(await storage.db.books.get(book.id)).toEqual(replacement);
});

it("reports a real restore failure and leaves the original book alone", async () => {
  await confirmBackup(async () => { throw new Error("The backup changed"); });
  expect(shelf()).toHaveTextContent("The backup changed");
  expect(shelf()).not.toHaveTextContent("1 book restored");
  expect(button("Open First")).toBeVisible();
});

type Launch = { files: { getFile(): Promise<File> }[] };
async function mountWithLaunchQueue(initial: Launch) {
  let send!: (launch: Launch) => Promise<void>;
  let pending!: Promise<void>;
  const setConsumer = vi.fn((consume: typeof send) => {
    send = consume;
    pending = send(initial);
  });
  vi.stubGlobal("launchQueue", { setConsumer });
  await act(async () => root.render(<StrictMode><App /></StrictMode>));
  expect(setConsumer).toHaveBeenCalledOnce();
  await act(async () => {
    await pending;
    await settleReader();
  });
  await vi.waitFor(() => expect(button("Open First")).toBeVisible());
  return send;
}

it("keeps the picker usable if file launch registration fails", async () => {
  const setConsumer = vi.fn(() => { throw new DOMException("private data", "NotAllowedError"); });
  vi.stubGlobal("launchQueue", { setConsumer });
  await act(async () => root.render(<StrictMode><App /></StrictMode>));
  expect(setConsumer).toHaveBeenCalledOnce();
  expect(document.querySelector('input[accept^=".epub"]')).toBeEnabled();
  expect(shelf()).not.toHaveTextContent("private data");
});

it("imports pending file launches once and keeps readable files alongside failures", async () => {
  const file = new File(["source"], "River.EPUB");
  const getFile = vi.fn(async () => file);
  const type = "application/epub+zip";
  const parse = vi.spyOn(epub, "importEpub").mockResolvedValue({
    book: { ...book, id: "river", title: "River" }, generatedIdentifier: false,
    resources: [{ bookId: "river", path: "__source__.epub", mediaType: type, blob: new NodeBlob(["source"]) as unknown as Blob }],
  });
  const denied = { getFile: async () => { throw new DOMException("private path", "NotAllowedError"); } };
  const send = await mountWithLaunchQueue({ files: [
    denied, { getFile: async () => new File([], "ignored.txt") }, { getFile },
  ] });
  expect(getFile).toHaveBeenCalledOnce();
  expect(parse).toHaveBeenCalledExactlyOnceWith(file);
  expect(button("Open River")).toBeVisible();
  expect(shelf()).toHaveTextContent(/River.*imported locally.*could not be read/i);
  expect(shelf()).not.toHaveTextContent(/private path/);

  await act(async () => send({ files: [] }));
  expect(shelf()).toHaveTextContent(/River.*imported locally/);
  await act(async () => send({ files: [{ getFile }] }));
  expect(shelf()).toHaveTextContent(/River.*already in your library/);
  expect(await storage.db.books.count()).toBe(3);
});

it("handles successive file launches in order without closing the active book", async () => {
  const send = await mountWithLaunchQueue({ files: [] });
  await openFirst();
  const activeReader = reader();
  const parse = vi.spyOn(epub, "importEpub").mockImplementation(async file => ({
    book: { ...book, id: file.name, title: file.name }, resources: [], generatedIdentifier: false,
  }));
  let release!: (file: File) => void;
  const slow = new Promise<File>(resolve => { release = resolve; });
  await act(async () => {
    const first = send({ files: [{ getFile: () => slow }] });
    const second = send({ files: [{ getFile: async () => new File([], "Ocean.epub") }] });
    await Promise.resolve();
    expect(parse).not.toHaveBeenCalled();
    release(new File([], "River.epub"));
    await Promise.all([first, second]);
  });
  expect(parse.mock.calls.map(([file]) => file.name)).toEqual(["River.epub", "Ocean.epub"]);
  expect(reader()).toBe(activeReader);
  await act(async () => button("Back to library")!.click());
  expect(shelf()).toHaveTextContent(/Ocean.epub.*imported locally/);
  expect(button("Open River.epub")).toBeVisible();
  expect(button("Open Ocean.epub")).toBeVisible();
});

it("imports EPUBs by name or media type and reports duplicates and invalid archives in a mixed batch", async () => {
  const type = "application/epub+zip";
  const river = new File([], "River.EPUB", { type: "application/octet-stream" });
  const ocean = new File(["source"], "Ocean", { type });
  const invalid = new File([new Uint8Array(zipSync({}))], "Incomplete", { type });
  const unrelated = new File([], "Other.zip", { type: "application/zip" });
  // Use a cloneable source for the duplicate check. Let the real parser check the empty ZIP.
  const imported = {
    book: { ...book, id: "ocean", title: "Ocean" }, generatedIdentifier: false,
    resources: [{ bookId: "ocean", path: "__source__.epub", mediaType: type, blob: new NodeBlob(["source"]) as unknown as Blob }],
  };
  const parse = vi.spyOn(epub, "importEpub")
    .mockResolvedValueOnce({ book: { ...book, id: "river", title: "River" }, resources: [], generatedIdentifier: false })
    .mockResolvedValueOnce(imported)
    .mockResolvedValueOnce(imported);
  const picker = document.querySelector<HTMLInputElement>('input[accept^=".epub"]')!;
  Object.defineProperty(picker, "files", { value: [river, unrelated, ocean, ocean, invalid] });
  await act(async () => {
    picker.dispatchEvent(new Event("change", { bubbles: true }));
    await vi.waitFor(() => expect(parse).toHaveBeenCalledTimes(4));
    await settleReader();
  });
  expect(parse.mock.calls.map(([file]) => file.name)).toEqual(["River.EPUB", "Ocean", "Ocean", "Incomplete"]);
  expect(button("Open Ocean")).toBeVisible();
  expect(button("Open River")).toBeVisible();
  expect(shelf()).toHaveTextContent(/2 books imported locally.*Ocean.*already in your library.*Incomplete.*META-INF\/container.xml/);
  expect(await storage.db.books.count()).toBe(4);
});

it("reports an import conflict and still shows other files in the same selection", async () => {
  const added = { ...book, id: "third", title: "Third" };
  vi.spyOn(epub, "importEpub")
    .mockResolvedValueOnce({ book: replacement, resources: [], generatedIdentifier: false })
    .mockResolvedValueOnce({ book: added, resources: [], generatedIdentifier: false });
  const picker = document.querySelector<HTMLInputElement>('input[accept^=".epub"]')!;
  const files = ["conflict.epub", "third.epub"].map(name => new File([], name));
  Object.defineProperty(picker, "files", { value: files });
  await act(async () => {
    picker.dispatchEvent(new Event("change", { bubbles: true }));
    await vi.waitFor(() => expect(storage.db.books.count()).resolves.toBe(3));
  });
  await vi.waitFor(() => expect(button("Open Third")).toBeVisible());
  expect(button("Open First")).toBeVisible();
  expect(shelf()).toHaveTextContent(/Third.*imported locally.*conflict.epub.*Rename/);
  expect(await storage.db.books.get(book.id)).toEqual(book);
});

it("uses legacy page positions for the whole shelf without rewriting the library", async () => {
  const readingOrder = ["one.xhtml", "two.xhtml"].map(href => ({ href, type: "application/xhtml+xml" }));
  const legacy = (position: number, progression: number) => ({
    ...book,
    manifest: { ...book.manifest, readingOrder },
    progress: (position - 1) / 2,
    lastLocator: { ...readingOrder[position - 1], locations: { position, progression, totalProgression: (position - 1) / 2 } },
  });
  const first = legacy(1, 1 / 18);
  const finished = { ...legacy(2, 0.98), id: "done", title: "Done" };
  // A different stored percentage is not a chapter-start value.
  const precise = { ...first, id: other.id, title: other.title, progress: 0.01 };
  const untouched = { ...first, id: "new", title: "New", restoreRevision: "reviewed" };
  const entries = [first, finished, precise, untouched];
  await storage.db.books.bulkPut(entries);
  await act(refresh);

  expect(button("Open First")).toHaveTextContent("3% complete");
  expect(button("Open Done")).toHaveTextContent("99% complete");
  expect(button("Mark as finished — Done")).toBeNull();
  expect(button("Open Other")).toHaveTextContent("1% complete");
  expect(document.querySelector(".reading-overview")).toHaveTextContent(/2In progress.*1Finished/);
  const sort = document.querySelector<HTMLSelectElement>(".library-sort select")!;
  await act(async () => {
    sort.value = "progress";
    sort.dispatchEvent(new Event("change", { bubbles: true }));
  });
  const titles = () => Array.from(document.querySelectorAll(".book-copy strong"), el => el.textContent);
  expect(titles()).toEqual(["Done", "First", "Other", "New"]);
  for (const [filter, expected] of Object.entries({ unread: ["New"], reading: ["First", "Other"], finished: ["Done"] })) {
    const filters = Array.from(document.querySelectorAll<HTMLButtonElement>(".library-filter button"));
    await act(async () => filters.find(el => el.textContent === filter)!.click());
    expect(titles()).toEqual(expected);
  }
  expect(await storage.db.books.bulkGet(entries.map(entry => entry.id))).toEqual(entries);
  expect(await storage.db.sessions.count()).toBe(0);
});

it("marks zero and half progress books, keeps their positions on reopen and undoes from Finished", async () => {
  await storage.db.books.put({ ...other, progress: 0 });
  await act(refresh);
  const filter = async (name: string) => {
    const filters = Array.from(document.querySelectorAll<HTMLButtonElement>(".library-filter button"));
    await act(async () => filters.find(el => el.textContent === name)!.click());
  };
  for (const [title, percent] of [["First", 50], ["Other", 0]] as const) {
    const mark = button(`Mark as finished — ${title}`)!;
    expect(mark).toHaveTextContent("Mark as finished");
    await act(async () => mark.click());
    await vi.waitFor(() => expect(button(`Undo finish — ${title}`)).toBeVisible());
    expect(button(`Open ${title}`)).toHaveAccessibleDescription(new RegExp(`Finished · Saved at ${percent}%`));
  }
  expect(document.querySelector(".reading-overview")).toHaveTextContent(/0In progress.*2Finished/);
  for (const name of ["unread", "reading"]) {
    await filter(name);
    expect(shelf()).toHaveTextContent("No books found");
  }
  await filter("finished");
  expect(document.querySelector(".section-heading")).toHaveTextContent("Finished books2 books");
  expect(button("Open Other")).toBeVisible();
  await openFirst();
  await act(async () => button("Back to library")!.click());
  await vi.waitFor(() => expect(button("Undo finish — First")).toBeVisible());
  expect(await storage.db.books.get(book.id)).toMatchObject({ manuallyFinished: true, progress: 0.5 });

  await filter("finished");
  for (const title of ["First", "Other"]) {
    await act(async () => button(`Undo finish — ${title}`)!.click());
    await vi.waitFor(() => expect(button(`Open ${title}`)).toBeNull());
  }
  expect(document.querySelector(".reading-overview")).toHaveTextContent(/1In progress.*0Finished/);
  await filter("unread");
  expect(document.querySelector(".section-heading")).toHaveTextContent("Unread books1 book");
  expect(button("Open Other")).toHaveTextContent("Ready to read");
  await filter("reading");
  expect(button("Open First")).toHaveTextContent("50% complete");
  expect(await storage.db.books.get(other.id)).toEqual({ ...other, progress: 0 });
});

it("returns to automatic completion when undoing a mark after further reading", async () => {
  await storage.db.books.put({ ...book, progress: 0.98, manuallyFinished: true });
  await act(refresh);
  await act(async () => button("Undo finish — First")!.click());
  await vi.waitFor(() => expect(button("Undo finish — First")).toBeNull());
  expect(button("Mark as finished — First")).toBeNull();
  expect(button("Open First")).toHaveTextContent("Finished · 98% complete");
  expect(document.querySelector(".reading-overview")).toHaveTextContent(/1In progress.*1Finished/);
});

it("explains failed finish writes and refreshes a stale card without marking a replacement", async () => {
  vi.spyOn(storage, "toggleManualFinish").mockRejectedValueOnce(new Error("write failed"));
  await act(async () => button("Mark as finished — First")!.click());
  expect(shelf()).toHaveTextContent(/could not save the finish status.*First/i);
  expect(button("Mark as finished — First")).toBeVisible();
  expect(await storage.db.books.get(book.id)).toEqual(book);

  await storage.db.books.put(replacement);
  await act(async () => button("Mark as finished — First")!.click());
  await vi.waitFor(() => expect(button("Open Replacement")).toBeVisible());
  expect(shelf()).toHaveTextContent(/changed or was removed.*finish status was not updated/i);
  expect(await storage.db.books.get(book.id)).toEqual(replacement);
});

it("refreshes a stale shelf and requires a new confirmation to remove a replacement", async () => {
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
  await storage.db.books.put(replacement);
  await act(async () => button("Remove First")!.click());
  expect(confirm).toHaveBeenCalledExactlyOnceWith("Remove “First” and its local notes?");
  await vi.waitFor(() => expect(button("Open Replacement")).toBeVisible());
  expect(shelf()).toHaveTextContent(/replaced.*Nothing was deleted/);
  expect(await storage.db.books.get(book.id)).toEqual(replacement);

  confirm.mockReturnValueOnce(false);
  await act(async () => button("Remove Replacement")!.click());
  expect(confirm).toHaveBeenLastCalledWith("Remove “Replacement” and its local notes?");
  expect(await storage.db.books.get(book.id)).toEqual(replacement);
  await act(async () => button("Remove Replacement")!.click());
  await vi.waitFor(() => expect(button("Open Replacement")).toBeNull());
  expect(button("Open Other")).toBeVisible();
  expect(shelf()).not.toHaveTextContent("Nothing was deleted");
  expect(await storage.db.books.toArray()).toEqual([other]);
});

it("reports a missing book and clears its stale card after confirmation", async () => {
  vi.spyOn(window, "confirm").mockReturnValue(true);
  await storage.removeBook(book);
  await act(async () => button("Remove First")!.click());
  await vi.waitFor(() => expect(button("Open First")).toBeNull());
  expect(shelf()).toHaveTextContent(/removed from your library/);
  expect(button("Open Other")).toBeVisible();
});

it("returns to the remaining books and never auto-opens a later replacement", async () => {
  await openFirst();
  await storage.removeBook(book);
  await act(refresh);
  expect(button("Open Other")).toBeVisible();
  expect(shelf()).toHaveTextContent(/removed from your library/);
  await storage.db.books.put(replacement);
  await act(refresh);
  expect(button("Open Replacement")).toBeVisible();
  await act(async () => button("Open Other")!.click());
  await vi.waitFor(() => expect(reader()).toHaveTextContent("Other"));
  await act(async () => button("Back to library")!.click());
  expect(shelf()).not.toHaveTextContent(/removed from your library/);
});

it("keeps reading across unrelated removal and same-ID restore", async () => {
  await openFirst();
  await storage.removeBook(other);
  await act(refresh);
  expect(reader()).toHaveTextContent("First");
  await storage.db.books.put(replacement);
  await act(refresh);
  expect(reader()).toHaveTextContent("Replacement");
});

it("returns to the shelf after a missed removal instead of attaching the reader to a reimport", async () => {
  await openFirst();
  const opened = (await storage.db.books.get(book.id))!;
  await storage.db.books.put({ ...opened, progress: 0.7 });
  await act(refresh);
  expect(reader()).toHaveTextContent("First");
  const reimport = { ...book, importRevision: "fresh" };
  await storage.db.books.put(reimport);
  await act(refresh);
  expect(shelf()).toHaveTextContent(/replaced in another tab/);
  expect(reader()).toBeNull();
  expect(await storage.db.books.get(book.id)).toEqual(reimport);
  await openFirst();
});

it("does not mark the replacement as opened from a stale card", async () => {
  const reimport = { ...book, title: "Another", importRevision: "fresh" };
  await storage.db.books.put(reimport);
  await act(async () => button("Open First")!.click());
  await vi.waitFor(() => expect(button("Open Another")).toBeVisible());
  expect(shelf()).toHaveTextContent(/replaced/);
  expect(await storage.db.books.get(book.id)).toEqual(reimport);
});

async function holdOpen() {
  let finish!: () => void;
  vi.spyOn(storage, "updateBook").mockReturnValueOnce(new Promise(resolve => {
    finish = () => resolve(book);
  }));
  await act(async () => button("Open First")!.click());
  return finish;
}

it("keeps a restore that arrives before the original open completes", async () => {
  const finish = await holdOpen();
  await storage.db.books.put(replacement);
  await act(refresh);
  await act(async () => finish());
  expect(reader()).toHaveTextContent("Replacement");
  expect(await storage.db.books.get(book.id)).toEqual(replacement);
});

it("cancels an in-flight open when the last book disappears", async () => {
  await storage.removeBook(other);
  const finish = await holdOpen();
  await storage.removeBook(book);
  await act(refresh);
  expect(shelf()).toHaveTextContent("Bring your own books");
  await storage.db.books.put(replacement);
  await act(refresh);
  await act(async () => finish());
  expect(button("Open Replacement")).toBeVisible();
});

it("handles a stale shelf before the removal notification arrives", async () => {
  await storage.removeBook(book);
  await act(async () => button("Open First")!.click());
  await vi.waitFor(() => expect(shelf()).toHaveTextContent(/removed from your library/));
  await vi.waitFor(() => expect(button("Open First")).toBeNull());
});

function delayNextBookRead() {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const query = storage.db.books.orderBy("lastOpenedAt");
  const delayed = query.toArray().then(rows => held.then(() => rows));
  vi.spyOn(query, "toArray").mockReturnValueOnce(delayed);
  vi.spyOn(storage.db.books, "orderBy").mockReturnValueOnce(query);
  return release;
}

it("does not start a history scan if the library unmounts during a book read", async () => {
  const release = delayNextBookRead();
  const history = vi.spyOn(reading, "getWeeklyReadingMinutes");
  const pending = refresh();
  await act(async () => root.render(null));
  release();
  await pending;
  expect(history).not.toHaveBeenCalled();
});

it("discards a delayed missing-book read after a newer restore was already loaded", async () => {
  await openFirst();
  await storage.removeBook(book);
  const release = delayNextBookRead();
  const oldRead = refresh();
  await storage.db.books.put(replacement);
  await act(refresh);
  expect(reader()).toHaveTextContent("Replacement");
  await act(async () => {
    release();
    await oldRead;
  });
  expect(reader()).toHaveTextContent("Replacement");
});

const note = {
  id: "note", bookId: book.id, type: "note" as const, note: "Original", tags: ["initial"],
  locator: { href: "one.xhtml", type: "application/xhtml+xml" }, createdAt: 1, updatedAt: 1,
};

function captureDownloads() {
  const urls = new Map<string, Blob>();
  const downloads: File[] = [];
  vi.stubGlobal("URL", class extends URL {
    static createObjectURL(blob: Blob) {
      const url = `blob:${crypto.randomUUID()}`;
      urls.set(url, blob);
      return url;
    }
    static revokeObjectURL(url: string) { urls.delete(url); }
  });
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    const blob = urls.get(this.href)!;
    downloads.push(new File([blob], this.download, { type: blob.type }));
  });
  return downloads;
}

async function openNotes(entry = note) {
  const downloads = captureDownloads();
  await storage.db.annotations.add(entry);
  await openFirst();
  await act(async () => {
    button("Notes")!.click();
    await settleReader();
  });
  await vi.waitFor(() => expect(button("Edit annotation")).toBeVisible());
  return downloads;
}

function enterDraft(target: string | Element, value: string) {
  const field = typeof target === "string" ? document.querySelector(`[aria-label="${target}"]`)! : target;
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
  field.dispatchEvent(new Event(field instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
}

const saveEdit = () => document.querySelector<HTMLButtonElement>(".annotation-edit-actions .primary-button")!;
const cancelEdit = () => document.querySelector<HTMLButtonElement>(".annotation-edit-actions .secondary-button")!;

it.each(["note", "color", "tags"])("preserves imported fields during unrelated annotation edits to %s", async field => {
  const tags = ["Washington, D.C.", ...Array.from({ length: 48 }, (_, i) => `label ${i}`), "last category"];
  const entry = { ...note, note: "  River citation\n  preserves spacing.  ", tags };
  await openNotes(entry);
  await act(async () => button("Edit annotation")!.click());
  await act(async () => {
    if (field === "note") enterDraft("Annotation note", "  Revised  ");
    if (field === "color") button("green highlight")!.click();
    if (field === "tags") enterDraft("Annotation tags", " travel, archives, travel ");
  });
  await act(async () => {
    saveEdit().click();
    await settleReader();
  });
  const saved = await storage.db.annotations.get(note.id);
  expect(saved?.tags).toEqual(field === "tags" ? ["travel", "archives"] : tags);
  expect(saved?.note).toBe(field === "note" ? "Revised" : entry.note);
  expect(saved?.color).toBe(field === "color" ? "green" : undefined);
  if (field !== "tags") {
    await act(async () => enterDraft("Filter notebook", tags[0]));
    expect(document.querySelector(".annotation-card")).toBeVisible();
  }
});

it("allows deliberate clears and an explicit yellow choice alongside unrelated annotation edits", async () => {
  await openNotes();
  await act(async () => button("Edit annotation")!.click());
  await act(async () => {
    enterDraft("Annotation note", "");
    enterDraft("Annotation tags", "");
    button("yellow highlight")!.click();
  });
  await act(async () => {
    saveEdit().click();
    await settleReader();
  });
  const saved = await storage.db.annotations.get(note.id);
  expect(saved?.note).toBeUndefined();
  expect(saved?.tags).toBeUndefined();
  expect(saved?.color).toBe("yellow");
});

it("keeps the exact edit through text and type filters and closing Notes until Save", async () => {
  await openNotes();
  await act(async () => button("Edit annotation")!.click());
  await act(async () => {
    enterDraft("Annotation note", "  Revised\n  ");
    enterDraft("Annotation tags", " one,  two, ");
    button("blue highlight")!.click();
  });
  for (const [label, hide, show] of [["Filter notebook", "missing", ""], ["Filter annotation type", "bookmark", "all"]]) {
    await act(async () => enterDraft(label, hide));
    expect(document.querySelector(".annotation-card")).toBeNull();
    await act(async () => enterDraft(label, show));
    expect(document.querySelector('[aria-label="Annotation note"]')).toHaveValue("  Revised\n  ");
  }
  await act(async () => button("Close panel")!.click());
  expect(document.querySelector(".annotation-card")).toBeNull();
  await act(async () => button("Notes")!.click());
  expect(document.querySelector('[aria-label="Annotation note"]')).toHaveValue("  Revised\n  ");
  expect(document.querySelector('[aria-label="Annotation tags"]')).toHaveValue(" one,  two, ");
  expect(button("blue highlight")).toHaveAttribute("aria-pressed", "true");
  expect(await storage.db.annotations.get(note.id)).toEqual(note);

  await act(async () => {
    saveEdit().click();
    await settleReader();
  });
  await vi.waitFor(() => expect(button("Edit annotation")).toBeVisible());
  expect(await storage.db.annotations.get(note.id)).toMatchObject({ note: "Revised", tags: ["one", "two"], color: "blue" });
});

it("keeps drafts independent across panels and cancels only the visible edit", async () => {
  const second = { ...note, id: "second", note: "Second", createdAt: 2 };
  await storage.db.annotations.add(second);
  await openNotes();
  for (const entry of [note, second]) {
    await act(async () => enterDraft("Filter notebook", entry.note));
    await act(async () => button("Edit annotation")!.click());
    await act(async () => enterDraft("Annotation note", `Draft for ${entry.id}`));
  }
  await act(async () => button("Contents")!.click());
  expect(document.querySelector(".annotation-card")).toBeNull();
  await act(async () => button("Notes")!.click());
  await act(async () => enterDraft("Filter notebook", second.note));
  expect(document.querySelector('[aria-label="Annotation note"]')).toHaveValue("Draft for second");
  await act(async () => cancelEdit().click());
  await act(async () => enterDraft("Filter notebook", ""));
  expect(document.querySelector(".annotation-open")).toHaveTextContent(second.note);
  expect(document.querySelector('[aria-label="Annotation note"]')).toHaveValue("Draft for note");
  expect(await storage.db.annotations.bulkGet([note.id, second.id])).toEqual([note, second]);

  await storage.db.books.put(replacement);
  await act(refresh);
  await act(settleReader);
  await vi.waitFor(() => expect(document.querySelectorAll(".annotation-open")).toHaveLength(2));
  expect(document.querySelector(".annotation-edit-actions")).toBeNull();
  expect(draftReviewButton()).toHaveTextContent("Review unsaved drafts (1)");
});

const draftReviewButton = () => document.querySelector<HTMLButtonElement>(".draft-review > button");
const draftFields = () => Array.from(document.querySelectorAll<HTMLTextAreaElement>(".draft-review textarea"));

it("keeps filtered edits for private review while loading and exporting the restored notebook", async () => {
  mockDialogs();
  await storage.db.annotations.add({ ...note, id: "second", note: "Second" });
  const downloads = await openNotes();
  for (const filter of ["Original", "Second"]) {
    await act(async () => enterDraft("Filter notebook", filter));
    await act(async () => button("Edit annotation")!.click());
    await act(async () => {
      if (filter === "Original") {
        enterDraft("Annotation note", "  Private draft\n  ");
        enterDraft("Annotation tags", " private,  private, ");
      } else button("pink highlight")!.click();
    });
  }
  await act(async () => enterDraft("Filter annotation type", "bookmark"));
  await storage.db.books.put({ ...book, progress: 0.6 });
  await act(refresh);
  expect(draftReviewButton()).toBeNull();

  const restored = { ...note, note: "From backup", tags: ["saved"] };
  await storage.db.books.put(replacement);
  await storage.db.annotations.clear();
  await storage.db.annotations.put(restored);
  await act(refresh);
  await act(settleReader);
  expect(reader()).toHaveTextContent(replacement.title);
  expect(document.querySelector(".annotation-open")).toHaveTextContent(restored.note);
  expect(document.querySelector(".annotation-edit-actions")).toBeNull();
  expect(draftReviewButton()).toHaveTextContent("Review unsaved drafts (2)");
  expect(document.body).not.toHaveTextContent(/Private draft|private,|Second/);
  expect(draftFields()).toHaveLength(0);
  await act(async () => draftReviewButton()!.click());
  expect(document.querySelector(".draft-review dialog")).toHaveTextContent(/Earlier copy of “First”.*pink highlight/);
  expect(draftFields().map(field => field.value)).toEqual(["  Private draft\n  ", " private,  private, ", "Second", "initial"]);
  expect(draftFields().every(field => field.readOnly)).toBe(true);
  await act(async () => document.querySelector<HTMLButtonElement>(".draft-review article button")!.click());
  expect(draftFields().map(field => field.value)).toEqual(["Second", "initial"]);
  await act(async () => document.querySelector<HTMLButtonElement>(".draft-review footer button")!.click());
  expect(draftFields()).toHaveLength(0);
  await clickExport("JSON");
  await vi.waitFor(() => expect(downloads).toHaveLength(1));
  expect(JSON.parse(await downloads[0].text()).annotations).toEqual([restored]);
  expect(await storage.db.annotations.toArray()).toEqual([restored]);
  expect(await storage.db.books.get(book.id)).toEqual(replacement);
  await act(refresh);
  await act(async () => draftReviewButton()!.click());
  expect(draftFields().map(field => field.value)).toEqual(["Second", "initial"]);
});

it.each(["removed", "replaced"])("keeps a conflicted draft in the library after the book is %s", async change => {
  mockDialogs();
  await openNotes();
  await act(async () => button("Edit annotation")!.click());
  await act(async () => enterDraft("Annotation tags", "  conflict, "));
  await storage.db.annotations.delete(note.id);
  await act(async () => {
    saveEdit().click();
    await settleReader();
  });
  expect(document.querySelector('[aria-label="Unsaved annotation tags"]')).toHaveValue("  conflict, ");
  await act(async () => button("Close panel")!.click());
  await storage.removeBook(book);
  if (change === "replaced") await storage.db.books.put({ ...book, importRevision: "different" });
  await act(refresh);
  expect(shelf()).toHaveTextContent(change);
  expect(draftReviewButton()).toBeVisible();
  expect(document.body).not.toHaveTextContent(/conflict/);
  await act(async () => button(change === "removed" ? "Open Other" : "Open First")!.click());
  await vi.waitFor(() => expect(reader()).toBeVisible());
  await act(async () => button("Notes")!.click());
  expect(draftReviewButton()).toBeNull();
  expect(document.querySelector(".annotation-card")).toBeNull();
  await act(async () => button("Back to library")!.click());
  await vi.waitFor(() => expect(draftReviewButton()).toBeVisible());
  await act(async () => draftReviewButton()!.click());
  expect(draftFields().map(field => field.value)).toEqual(["Original", "  conflict, "]);
  await act(async () => document.querySelector<HTMLButtonElement>(".draft-review article button")!.click());
  await act(refresh);
  expect(draftReviewButton()).toBeNull();
  expect(await storage.db.annotations.count()).toBe(0);
});

it.each(["untouched", "reverted", "saved", "voluntary exit"])("doesn't recover a draft after %s", async action => {
  await openNotes();
  await act(async () => button("Edit annotation")!.click());
  if (action !== "untouched") await act(async () => enterDraft("Annotation note", "A change"));
  if (action === "reverted") await act(async () => enterDraft("Annotation note", note.note));
  if (action === "saved") await act(async () => {
    saveEdit().click();
    await settleReader();
  });
  if (action === "voluntary exit") {
    await act(async () => button("Back to library")!.click());
    await vi.waitFor(() => expect(shelf()).toBeVisible());
  }
  await storage.db.books.put(replacement);
  await act(refresh);
  expect(draftReviewButton()).toBeNull();
});

function holdNextAnnotationChange() {
  let release!: () => void;
  const held = new Dexie.Promise<void>(resolve => { release = resolve; });
  const change = storage.changeAnnotation;
  const writes = vi.spyOn(storage, "changeAnnotation").mockImplementationOnce((...args) => held.then(() => change(...args)));
  return { writes, release };
}

it("keeps a pending save once when a restore wins the write lock", async () => {
  mockDialogs();
  await openNotes();
  const { writes, release } = holdNextAnnotationChange();
  await act(async () => button("Edit annotation")!.click());
  await act(async () => enterDraft("Annotation tags", "waiting"));
  await act(async () => saveEdit().click());
  await storage.db.books.put(replacement);
  await act(refresh);
  await act(async () => {
    release();
    await writes.mock.results[0].value;
  });
  await act(async () => draftReviewButton()!.click());
  expect(draftFields().map(field => field.value)).toEqual(["Original", "waiting"]);
  expect(await storage.db.annotations.toArray()).toEqual([note]);
});

function mockReaderNavigator() {
  vi.stubGlobal("navigator", { serviceWorker: { ready: Promise.resolve(), controller: {} } });
  return vi.spyOn(readium, "EpubNavigator").mockImplementation(function () {
    return { load: async () => {}, applyDecorations: () => {}, go: vi.fn(), goForward: vi.fn(), goBackward: vi.fn(), destroy: () => {} } as unknown as readium.EpubNavigator;
  });
}

it("opens an existing untitled book without replacing the stored title or losing its page", async () => {
  const navigator = mockReaderNavigator();
  const chapter = { href: "one.xhtml", type: "application/xhtml+xml" };
  const page = Locator.deserialize({ ...chapter, locations: { position: 1, progression: 0.5 } })!;
  const legacy = {
    ...book, title: "", lastOpenedAt: 10, lastLocator: page.serialize(),
    manifest: { ...book.manifest, metadata: { ...book.manifest.metadata, title: "" }, readingOrder: [chapter] },
  };
  await storage.db.books.put(legacy);
  await act(refresh);
  expect(button("Open Untitled book")).toHaveTextContent("Untitled book");
  expect(button("Resume reading — Untitled book")).toBeVisible();
  expect(await storage.db.books.get(legacy.id)).toEqual(legacy);

  await act(async () => {
    button("Open Untitled book")!.click();
    await settleReader();
  });
  await vi.waitFor(() => expect(navigator).toHaveBeenCalledOnce());
  const [, publication, , , initial] = navigator.mock.calls[0];
  expect(publication.metadata.title.getTranslation()).toBe("Untitled book");
  expect(initial).toEqual(page);
  expect(reader()).toHaveTextContent("Untitled book");
  const stored = await storage.db.books.get(legacy.id);
  expect(stored).toEqual({ ...legacy, lastOpenedAt: expect.any(Number) });
  expect(stored!.lastOpenedAt).toBeGreaterThan(legacy.lastOpenedAt);
});

it("opens a stale card at the page saved in another window and starts history there", async () => {
  const navigator = mockReaderNavigator();
  const readingOrder = ["one.xhtml", "two.xhtml"].map(href => ({ href, type: "application/xhtml+xml" }));
  const unread = { ...book, manifest: { ...book.manifest, readingOrder }, progress: 0 };
  await storage.db.books.put(unread);
  await act(refresh);

  // No notification reaches the shelf. The turn also predates a clock correction.
  const page = Locator.deserialize({ ...readingOrder[1], locations: { position: 2, progression: 0.18, totalProgression: 0.5 } })!;
  await storage.saveReadingPosition(unread, page, 0.59, undefined, "navigation", undefined, Number.MAX_SAFE_INTEGER);
  const saved = await storage.db.books.get(book.id);
  expect(button("Open First")).toHaveTextContent("Ready to read");

  const now = Date.now() + 1_000;
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  await openFirst();
  await act(settleReader);
  const [, , listeners, , initial] = navigator.mock.calls[0];
  expect(initial).toEqual(page);
  expect(document.querySelector(".footer-progress output")).toHaveTextContent("59%");
  expect(await storage.db.books.get(book.id)).toEqual({ ...saved, lastOpenedAt: now });

  clock.mockReturnValue(now + 6_000);
  window.dispatchEvent(new Event("pagehide"));
  await vi.waitFor(async () => {
    expect(await storage.db.sessions.toArray()).toMatchObject([{ startProgress: 0.59, endProgress: 0.59 }]);
  });
  window.dispatchEvent(new Event("pageshow"));
  const next = page.copyWithLocations({ progression: 0.4 });
  await act(async () => {
    button("Next page")!.click();
    listeners.positionChanged(next);
  });
  await act(async () => button("Back to library")!.click());
  await vi.waitFor(() => expect(shelf()).toBeVisible());
  expect(await storage.db.sessions.toArray()).toMatchObject([{ startProgress: 0.59, endProgress: 0.7 }]);
  expect(await storage.db.books.get(book.id)).toMatchObject({ lastLocator: next.serialize(), progress: 0.7 });
});

it("keeps the opening page through a delayed shelf read and another window's turn while Readium loads", async () => {
  const navigator = mockReaderNavigator();
  const chapter = { href: "one.xhtml", type: "application/xhtml+xml" };
  const copy = { ...book, manifest: { ...book.manifest, readingOrder: [chapter] } };
  await storage.db.books.put(copy);
  await act(refresh);
  const releaseRead = delayNextBookRead();
  const history = vi.spyOn(reading, "getWeeklyReadingMinutes");
  const pending = refresh();
  const page = Locator.deserialize({ ...chapter, locations: { position: 1, progression: 0.3 } })!;
  await storage.saveReadingPosition(copy, page, 0.3);

  const preferences = await storage.getPreferences(book.id);
  let releasePreferences!: () => void;
  vi.spyOn(storage, "getPreferences").mockReturnValueOnce(new Promise(resolve => {
    releasePreferences = () => resolve(preferences);
  }));
  await openFirst();
  await act(async () => {
    releaseRead();
    await pending;
    await storage.saveReadingPosition(copy, page.copyWithLocations({ progression: 0.8 }), 0.8);
    await refresh();
  });
  expect(history).not.toHaveBeenCalled();
  await act(async () => releasePreferences());
  expect(navigator.mock.calls[0][4]).toEqual(page);
  await act(refresh);
  expect(navigator).toHaveBeenCalledOnce();
  expect(document.querySelector(".footer-progress output")).toHaveTextContent("30%");
  expect(await storage.db.books.get(book.id)).toMatchObject({ progress: 0.8 });
});

async function openRestoredReader(progress: number, lastLocator?: BookRecord["lastLocator"], chapters = ["one.xhtml", "two.xhtml"]) {
  const navigator = mockReaderNavigator();
  const readingOrder = chapters.map(href => ({ href, type: "application/xhtml+xml" }));
  await storage.db.books.put({ ...book, manifest: { ...book.manifest, readingOrder }, progress, lastLocator, restoreRevision: "reviewed" });
  await act(refresh);
  await openFirst();
  await act(settleReader);
  const [, publication, listeners, , initial] = navigator.mock.calls[0];
  return { publication, listeners, initial, readingOrder, navigator: navigator.mock.results[0].value };
}

it("opens a narrow reader unobstructed and returns focus to Contents after choosing a chapter", async () => {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === "(max-width: 720px)" }));
  const { initial, navigator } = await openRestoredReader(0);
  const contents = button("Contents")!;
  expect(contents).toHaveAttribute("aria-pressed", "false");
  expect(document.querySelector(".reader-panel")).toBeNull();

  await act(async () => contents.click());
  expect(contents).toHaveAttribute("aria-pressed", "true");
  const chapter = document.querySelectorAll<HTMLButtonElement>(".toc-list button")[1];
  expect(chapter).toHaveAccessibleName("Chapter 2");
  chapter.focus();
  // jsdom leaves the browser's default Enter activation to the test.
  expect(keyDown(chapter, "Enter")).toBe(false);
  await act(async () => chapter.click());
  expect(navigator.go).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ href: "two.xhtml" }), expect.any(Boolean), expect.any(Function));
  expect(document.querySelector(".reader-panel")).toBeNull();
  expect(contents).toHaveAttribute("aria-pressed", "false");
  expect(contents).toHaveFocus();

  const back = document.querySelector<HTMLButtonElement>(".reader-footer-actions button")!;
  expect(back).toHaveAccessibleName("Return");
  await act(async () => back.click());
  expect(navigator.go).toHaveBeenLastCalledWith(initial, expect.any(Boolean), expect.any(Function));
});

it("keeps narrow Contents available for a missing chapter and dismisses it for a nested fragment", async () => {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === "(max-width: 720px)" }));
  const navigator = mockReaderNavigator();
  const readingOrder = ["one.xhtml", "two.xhtml"].map(href => ({ href, type: "application/xhtml+xml" }));
  const toc = [{ href: "missing.xhtml", title: "Part I", children: [{ href: "two.xhtml#river", title: "The river" }] }];
  const lastLocator = { ...readingOrder[1], locations: { position: 2, progression: 0, totalProgression: 0.5 } };
  await storage.db.books.put({ ...book, lastLocator, manifest: { ...book.manifest, readingOrder, toc } });
  await act(refresh);
  await openFirst();
  await act(settleReader);
  expect(document.querySelector(".footer-progress output")).toHaveTextContent("50%");
  expect(document.querySelector(".reader-panel")).toBeNull();
  await act(async () => button("Contents")!.click());
  const [missing, section] = document.querySelectorAll<HTMLButtonElement>(".toc-list button");
  await act(async () => missing.click());
  expect(section).toBeVisible();
  await act(async () => section.click());
  expect(navigator.mock.results[0].value.go).toHaveBeenLastCalledWith(
    expect.objectContaining({ href: "two.xhtml", locations: expect.objectContaining({ fragments: ["river"] }) }),
    expect.any(Boolean), expect.any(Function),
  );
  expect(document.querySelector(".reader-panel")).toBeNull();
  expect(button("Contents")).toHaveFocus();
});

it("keeps the wide Contents sidebar until a chapter is chosen in the overlay layout", async () => {
  let narrow = false;
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: narrow && query === "(max-width: 720px)" }));
  const { navigator } = await openRestoredReader(0.5);
  expect(button("Contents")).toHaveAttribute("aria-pressed", "true");
  const [first, second] = document.querySelectorAll<HTMLButtonElement>(".toc-list button");
  first.focus();
  await act(async () => first.click());
  expect(navigator.go).toHaveBeenCalledOnce();
  expect(first).toHaveFocus();
  expect(button("Contents")).toHaveAttribute("aria-pressed", "true");

  narrow = true;
  await act(async () => second.click());
  expect(navigator.go).toHaveBeenCalledTimes(2);
  expect(document.querySelector(".toc-list")).toBeNull();
  expect(button("Contents")).toHaveFocus();
});

it("distinguishes same-day bookmarks by destination and page progress and opens the saved locator", async () => {
  const bookmark = { ...note, type: "bookmark" as const, note: undefined, tags: undefined };
  const first = { ...note.locator, title: "The crossing", locations: { position: 1, progression: 0, totalProgression: 0 } };
  const later = { ...first, locations: { ...first.locations, progression: 0.25 } };
  const second = { ...note.locator, href: "two.xhtml", locations: { position: 2, progression: 0, totalProgression: 0.5 } };
  const entries = [
    { ...bookmark, id: "first", locator: first },
    { ...bookmark, id: "later", locator: later, createdAt: 2 },
    { ...bookmark, id: "second", locator: second, createdAt: 3, note: "Come back", tags: ["river"] },
  ];
  await storage.db.annotations.bulkAdd(entries);
  const { navigator } = await openRestoredReader(0.9);
  await act(async () => button("Notes")!.click());
  const cards = document.querySelectorAll<HTMLButtonElement>(".annotation-open");
  const labels = [/Chapter 2.*50%.*Come back.*river/, /The crossing.*12\.5%/, /The crossing.*\b0%/];
  expect(cards).toHaveLength(labels.length);
  for (const [index, label] of labels.entries()) {
    expect(cards[index]).toBeVisible();
    expect(cards[index]).toHaveTextContent(label);
    expect(cards[index]).toHaveAccessibleName(label);
    expect(cards[index]).toHaveTextContent(new Date(note.createdAt).toLocaleDateString());
  }
  await act(async () => cards[1].click());
  expect(navigator.go).toHaveBeenCalledWith(Locator.deserialize(later), expect.any(Boolean), expect.any(Function));
  expect(await storage.db.annotations.bulkGet(entries.map(entry => entry.id))).toEqual(entries);
});

it("uses exact chapter and section matches for imported bookmarks without fabricating a percentage", async () => {
  const readingOrder = ["one.xhtml", "one.xhtml2"].map(href => ({ ...note.locator, href }));
  const toc = [{ href: "one.xhtml", title: "Similar name", children: [
    { href: "one.xhtml2#first", title: "Section A" },
    { href: "one.xhtml2#later", title: "Section B" },
  ] }];
  await storage.db.books.put({ ...book, manifest: { ...book.manifest, readingOrder, toc } });
  await act(refresh);
  const locators = [
    { ...readingOrder[1], title: "  ", locations: { fragments: ["later"], totalProgression: 0.82 } },
    { ...readingOrder[1], title: { toString: "invalid" } },
    { ...readingOrder[1], href: "one.xhtml2#first", locations: { progression: 0.1 } },
    { ...readingOrder[1], href: "one.xhtml3", locations: { position: 1, progression: 0, totalProgression: null } },
  ];
  await storage.db.annotations.bulkAdd(locators.map((locator, i) => ({
    ...note, id: String(i), type: "bookmark" as const, locator, createdAt: i + 2,
  })));
  await openNotes();
  const [unknown, first, chapter, later, original] = document.querySelectorAll(".annotation-open");
  expect(unknown).toHaveAccessibleName(/Unknown chapter/);
  expect(unknown).not.toHaveTextContent(/%|Similar name/);
  expect(first).toHaveAccessibleName(/Section A.*55%/);
  expect(chapter).toHaveAccessibleName(/Chapter 2/);
  expect(chapter).not.toHaveTextContent(/%|Section|Similar name/);
  expect(later).toHaveAccessibleName(/Section B.*82%/);
  expect(original).not.toHaveTextContent(/%|Similar name/);
});

it("opens footnotes in the reading frame before Readium follows links and returns focus without navigating", async () => {
  const chapter = "OPS/text/one.xhtml";
  const notes = "OPS/other notes.xhtml";
  const { listeners, navigator, initial } = await openRestoredReader(0.25, undefined, [chapter, notes]);
  const saved = await storage.db.books.get(book.id);
  await storage.db.resources.put({
    bookId: book.id, path: notes, mediaType: "application/xhtml+xml",
    blob: new NodeBlob([`<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
      <body><aside id="n2">Other chapter.<a epub:type="backlink">Return</a></aside></body></html>`]) as unknown as Blob,
  });

  // Readium loads a blob into a frame without src and supplies a publication base.
  const frame = document.querySelector(".readium-container")!.appendChild(document.createElement("iframe"));
  const doc = frame.contentDocument!;
  doc.head.innerHTML = `<base href="${virtualResourceUrl(book.id, chapter)}">`;
  doc.body.innerHTML = `
    <a role="doc-noteref" href="#n1"><sup>1</sup></a>
    <aside id="n1">Local note.<a role="doc-backlink">Back</a></aside>
    <a epub:type="noteref" href="../other%20notes.xhtml#n%32">2</a>
    <a href="../other%20notes.xhtml#n2">Chapter</a>
    <a role="doc-noteref" href="#missing">Missing</a>`;
  const [local, remote, ordinary, missing] = doc.links;
  const follow = vi.fn((event: Event) => event.preventDefault());
  doc.addEventListener("pointerup", follow);
  doc.addEventListener("click", follow);
  listeners.frameLoaded(frame.contentWindow!);

  const mark = doc.querySelector("sup")!;
  await act(async () => {
    mark.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, isPrimary: true }));
    mark.click();
  });
  expect(document.querySelector(".footnote-dialog p")).toHaveTextContent(/^Local note\.$/);
  expect(button("Close footnote")).toHaveFocus();
  await act(async () => {
    button("Close footnote")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  expect(button("Close footnote")).toBeNull();
  expect(doc.activeElement).toBe(local);

  // Enter generates a click without a preceding pointerup.
  await act(async () => {
    remote.click();
    await storage.db.resources.count();
  });
  expect(document.querySelector(".footnote-dialog p")).toHaveTextContent(/^Other chapter\.$/);
  await act(async () => button("Close footnote")!.click());
  expect(doc.activeElement).toBe(remote);
  expect(follow).not.toHaveBeenCalled();
  expect(navigator.go).not.toHaveBeenCalled();
  // A passive reflow after opening a note must not count as navigation.
  await act(async () => listeners.positionChanged(initial!.copyWithLocations({ progression: 0.8 })));
  expect(document.querySelector(".footer-progress output")).toHaveTextContent("25%");

  ordinary.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true }));
  ordinary.click();
  missing.click();
  doc.querySelector("base")!.href = virtualResourceUrl(other.id, chapter);
  local.click();
  expect(follow).toHaveBeenCalledTimes(4);
  expect(button("Close footnote")).toBeNull();
  await act(async () => button("Back to library")!.click());
  await vi.waitFor(() => expect(shelf()).toBeVisible());
  expect(await storage.db.books.get(book.id)).toEqual(saved);
});

async function openReaderSurface(surface: string) {
  const { listeners, navigator, initial } = await openRestoredReader(0.75);
  let target: Element = document.querySelector(".reader-stage")!;
  if (surface === "frame") {
    const frame = document.querySelector(".readium-container")!.appendChild(document.createElement("iframe"));
    listeners.frameLoaded(frame.contentWindow!);
    target = frame.contentDocument!.body;
  }
  return { target, listeners, navigator, initial };
}

function keyDown(target: Element, key: string, options: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options });
  target.dispatchEvent(event);
  return event.defaultPrevented;
}

it.each(["frame", "stage"])("leaves browser shortcuts alone in the %s without changing the saved page", async surface => {
  const { target, listeners, navigator, initial } = await openReaderSurface(surface);
  const saved = await storage.db.books.get(book.id);
  await act(async () => {
    for (const modifier of [{ ctrlKey: true }, { altKey: true }, { metaKey: true }]) {
      for (const key of ["b", "l", "ArrowRight", "ArrowLeft", "PageDown", "PageUp", " ", "Home", "End", "ArrowDown", "ArrowUp"]) {
        expect(keyDown(target, key, modifier), key).toBe(false);
      }
    }
    expect(keyDown(target, "f", { ctrlKey: true, altKey: true })).toBe(false);
    expect(keyDown(target, "F", { metaKey: true, shiftKey: true })).toBe(false);
    expect(keyDown(target, "f", { ctrlKey: true, metaKey: true })).toBe(false);
    // A reflow following a modified scroll key is still a layout change.
    listeners.positionChanged(initial!.copyWithLocations({ progression: 0.8 }));
    await settleReader();
  });
  expect(navigator.goForward).not.toHaveBeenCalled();
  expect(navigator.goBackward).not.toHaveBeenCalled();
  expect(await storage.db.annotations.count()).toBe(0);
  expect(document.querySelector(".search-input")).toBeNull();
  await act(async () => button("Back to library")!.click());
  await vi.waitFor(() => expect(shelf()).toBeVisible());
  expect(await storage.db.books.get(book.id)).toEqual(saved);
});

it.each(["frame", "stage"])("keeps paging and book search available outside controls in the %s", async surface => {
  const { target, navigator } = await openReaderSurface(surface);
  const input = target.appendChild(target.ownerDocument.createElement("input"));
  expect(keyDown(input, "b")).toBe(false);
  expect(keyDown(input, "ArrowRight")).toBe(false);
  expect(keyDown(input, "f", { ctrlKey: true })).toBe(false);
  expect(keyDown(target, "b", { isComposing: true })).toBe(false);
  expect(keyDown(target, "ArrowRight")).toBe(true);
  expect(keyDown(target, "ArrowRight", { repeat: true })).toBe(true);
  expect(keyDown(target, "PageUp")).toBe(true);
  expect(navigator.goForward).toHaveBeenCalledTimes(2);
  expect(navigator.goBackward).toHaveBeenCalledOnce();

  for (const modifier of [{ ctrlKey: true }, { metaKey: true }]) {
    await act(async () => { expect(keyDown(target, "f", modifier)).toBe(true); });
    expect(document.querySelector(".search-input input")).toHaveFocus();
    await act(async () => button("Close panel")!.click());
  }
});

async function openBookSearch(first: string, second: string, chapters = ["one.xhtml", "two.xhtml"]) {
  const { navigator } = await openRestoredReader(0, undefined, chapters);
  const decorations = vi.spyOn(navigator, "applyDecorations");
  await storage.db.resources.bulkPut([first, second].map((text, i) => ({
    bookId: book.id, path: decodeURIComponent(chapters[i]), mediaType: "text/html",
    blob: new NodeBlob([`<body><nav>River</nav>${text}</body>`]) as unknown as Blob,
  })));
  await act(async () => button("Search")!.click());
  const input = document.querySelector<HTMLInputElement>(".search-input input")!;
  const submit = async (query: string) => {
    await act(async () => enterDraft(input, query));
    await act(async () => {
      input.form!.requestSubmit();
      await storage.db.resources.count();
      await storage.db.resources.count();
    });
  };
  const click = async (selector: string) => {
    await act(async () => {
      document.querySelector<HTMLButtonElement>(selector)!.click();
      await storage.db.resources.count();
      await storage.db.resources.count();
    });
  };
  const status = document.querySelector(".result-count");
  return { navigator, decorations, submit, click, status };
}

it("searches decoded chapter keys and navigates with escaped filenames", async () => {
  const chapters = ["Chapter%232.xhtml", "Chapter%3F2.xhtml"];
  const { navigator, submit, click, status } = await openBookSearch("River", "River", chapters);
  await submit("river");
  expect(status).toHaveTextContent("2 occurrences");
  await click(".search-results button:last-child");
  expect(navigator.go).toHaveBeenLastCalledWith(expect.objectContaining({ href: chapters[1] }), expect.any(Boolean), expect.any(Function));
});

it("finds phrases across line and paragraph breaks and navigates with the original chapter text", async () => {
  const { navigator, submit, click, status } = await openBookSearch(
    "<p>open sky</p><p>open<br>sky</p><p>open</p><p>sky</p><p>op<em>en</em> sky</p>",
    "<nav>open sky</nav><script>open sky</script><style>open sky</style>",
  );
  await submit("open sky");
  expect(status).toHaveTextContent("4 occurrences");
  await click(".search-results button:nth-child(3)");
  expect(navigator.go).toHaveBeenLastCalledWith(expect.objectContaining({
    href: "one.xhtml",
    text: expect.objectContaining({ before: "open skyopensky", highlight: "opensky", after: "open sky" }),
  }), expect.any(Boolean), expect.any(Function));
  await submit("opensky");
  expect(document.querySelectorAll(".search-results button")).toHaveLength(0);
  expect(status).toHaveTextContent("No matches");
});

it.each([50, 51])("wraps only after the true final search result in a book with %i matches", async count => {
  const { navigator, decorations, submit, click, status } = await openBookSearch("River ".repeat(50), count === 51 ? "The last RIVER." : "Sea.");
  await submit("river");
  const partial = count === 51;
  expect(status).toHaveTextContent(partial ? "50+ occurrences" : "50 occurrences");
  expect(document.querySelectorAll(".search-results button")).toHaveLength(50);
  expect(document.querySelectorAll(".search-pages button")).toHaveLength(partial ? 2 : 0);
  expect(document.querySelector<HTMLButtonElement>(".search-navigation button")!.disabled).toBe(partial);
  const at = () => document.querySelector(".search-navigation span")!.textContent;
  const next = () => click(".search-navigation button:last-child");
  const previous = () => click(".search-navigation button:first-child");
  await click(".search-results button:last-child");
  expect(at()).toBe(partial ? "50 of 50+" : "50 of 50");
  await next();
  if (partial) {
    expect(status).toHaveTextContent("51 occurrences");
    expect(at()).toBe("51 of 51");
    expect(document.querySelectorAll(".search-results button")).toHaveLength(1);
    expect(document.querySelector(".search-results [aria-current=true]")).toHaveTextContent("The last RIVER.");
    expect(navigator.go).toHaveBeenLastCalledWith(expect.objectContaining({
      href: "two.xhtml", text: expect.objectContaining({ highlight: "RIVER" }),
    }), expect.any(Boolean), expect.any(Function));
    expect(decorations).toHaveBeenLastCalledWith([expect.objectContaining({ id: "two.xhtml:9:14" })], "search-results");
    await previous();
    expect(at()).toBe("50 of 51");
    await click(".search-pages button:last-child");
    expect(at()).toBe("51 of 51");
    await next();
  }
  expect(at()).toBe(`1 of ${count}`);
  await previous();
  expect(at()).toBe(`${count} of ${count}`);
});

it("ignores duplicate page requests and a late page after editing the search", async () => {
  const { navigator, submit, status } = await openBookSearch("river ".repeat(51), "sea");
  await submit("river");
  expect(status).toHaveTextContent("50+ occurrences");
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const resources = storage.db.resources;
  const delayed = resources.get([book.id, "two.xhtml"]).then(row => gate.then(() => row));
  const reads = vi.spyOn(resources, "get").mockReturnValueOnce(delayed);
  const more = document.querySelector<HTMLButtonElement>(".search-pages button:last-child")!;
  await act(async () => { more.click(); more.click(); });
  expect(reads).toHaveBeenCalledOnce();
  expect(more).toBeDisabled();
  await submit("sea");
  expect(status).toHaveTextContent("1 occurrence");
  await act(async () => { release(); await delayed; });
  expect(status).toHaveTextContent("1 occurrence");
  expect(document.querySelector(".search-results button")).toHaveTextContent("sea");
  expect(navigator.go).not.toHaveBeenCalled();
});

it("still tracks native keyboard scrolling in the book frame", async () => {
  const { target, listeners, initial } = await openReaderSurface("frame");
  expect(keyDown(target, "ArrowDown")).toBe(false);
  const next = initial!.copyWithLocations({ progression: 0.8 });
  await act(async () => listeners.positionChanged(next));
  await act(async () => button("Back to library")!.click());
  await vi.waitFor(() => expect(shelf()).toBeVisible());
  expect(await storage.db.books.get(book.id)).toMatchObject({ progress: 0.9, lastLocator: next.serialize() });
});

function systemVoice(name: string, isDefault = false): SpeechSynthesisVoice {
  return { name, voiceURI: `voice:${name}`, default: isDefault, lang: "en", localService: true };
}

function mockSpeech(voices: SpeechSynthesisVoice[] = []) {
  const voice = Object.assign(new EventTarget(), {
    getVoices: () => voices, cancel: vi.fn(),
    speak: vi.fn<(utterance: SpeechSynthesisUtterance) => void>(), pause: vi.fn(), resume: vi.fn(),
  });
  vi.stubGlobal("speechSynthesis", voice);
  vi.stubGlobal("SpeechSynthesisUtterance", class { constructor(readonly text: string) {} });
  const utterance = (index: number) => voice.speak.mock.calls[index][0];
  return {
    ...voice,
    utterance,
    refresh(next: SpeechSynthesisVoice[]) {
      voices = next;
      voice.dispatchEvent(new Event("voiceschanged"));
    },
    start: (index = 0) => utterance(index).onstart!(new Event("start") as SpeechSynthesisEvent),
    end: (index = 0) => utterance(index).onend!(new Event("end") as SpeechSynthesisEvent),
    fail: (error: SpeechSynthesisErrorCode, index = 0) => utterance(index).onerror!({ error } as SpeechSynthesisErrorEvent),
  };
}

// Short test chapters fit in one batch. A chapter with no text yields none.
function mockSpeechSection() {
  const load = vi.fn<(...args: Parameters<typeof speech.loadSpeechSegments>) => Promise<speech.SpeechSegment[]>>();
  vi.spyOn(speech, "loadSpeechSegments").mockImplementation(async function* (...args) {
    const segments = await load(...args);
    if (segments.length) yield segments;
  });
  return load;
}

function chooseSpeechSettings(rate: string, voice: SpeechSynthesisVoice) {
  const [speed, picker] = document.querySelectorAll<HTMLSelectElement>(".read-aloud-bar select");
  speed.value = rate;
  speed.dispatchEvent(new Event("change", { bubbles: true }));
  picker.value = voice.voiceURI;
  picker.dispatchEvent(new Event("change", { bubbles: true }));
}

it.each(["playing", "paused"])("uses changes made while %s on the next sentence without restarting", async status => {
  const first = systemVoice("First", true);
  const second = systemVoice("Second");
  const voice = mockSpeech([first, second]);
  const { initial } = await openReaderSurface("stage");
  mockSpeechSection().mockResolvedValue([
    { id: "1", text: "Hello.", locator: initial! },
    { id: "2", text: "Goodbye.", locator: initial! },
  ]);
  await act(async () => button("Listen")!.click());
  await act(async () => voice.start());
  voice.cancel.mockClear();
  const play = document.querySelector<HTMLButtonElement>(".read-aloud-play")!;
  if (status === "paused") await act(async () => play.click());
  await act(async () => chooseSpeechSettings("1.5", second));
  if (status === "paused") {
    expect(play).toHaveTextContent("Resume");
    await act(async () => play.click());
    expect(voice.resume).toHaveBeenCalledOnce();
  }
  expect(voice.cancel).not.toHaveBeenCalled();
  expect(voice.speak).toHaveBeenCalledOnce();
  expect(voice.utterance(0)).toMatchObject({ text: "Hello.", rate: 1, voice: first });
  await act(async () => voice.end());
  expect(voice.utterance(1)).toMatchObject({ text: "Goodbye.", rate: 1.5, voice: second });
});

it("reads past sentence 5,000 before the next chapter and can step back across a refill", async () => {
  vi.stubGlobal("CSS", { escape: (value: string) => value });
  const selected = systemVoice("Selected");
  const voice = mockSpeech([systemVoice("First"), selected]);
  const { publication, navigator } = await openRestoredReader(0);
  const lines = Array.from({ length: 5_002 }, (_, i) => `Line ${i + 1}.`);
  const paragraphs: string[] = [];
  for (let i = 0; i < lines.length; i += 50) {
    paragraphs.push(`<p id="p${i}">${lines.slice(i, i + 50).join(" ")}</p>`);
  }
  const get = vi.spyOn(publication, "get").mockImplementation(link => ({
    readAsString: async () => `<html xmlns="http://www.w3.org/1999/xhtml"><body>
      ${link.href === "one.xhtml" ? paragraphs.join("") : "<p>Next chapter.</p>"}
      </body></html>`,
  } as Resource));
  await act(async () => button("Listen")!.click());
  for (let start = 0; start < 5_000; start += speech.SPEECH_BATCH_SIZE) {
    await act(async () => {
      for (let i = start; i < Math.min(start + speech.SPEECH_BATCH_SIZE, 5_000); i++) voice.end(i);
    });
  }
  expect(voice.speak.mock.calls.map(([utterance]) => utterance.text)).toEqual(lines.slice(0, 5_001));
  expect(get).toHaveBeenCalledOnce();
  await act(async () => voice.start(5_000));
  expect(navigator.go).toHaveBeenCalledWith(expect.objectContaining({
    href: "one.xhtml", text: expect.objectContaining({ highlight: "Line 5001." }),
  }), expect.any(Boolean), expect.any(Function));
  await act(async () => button("Previous sentence")!.click());
  expect(voice.utterance(5_001).text).toBe("Line 5000.");
  await act(async () => button("Listen")!.click());
  await act(async () => chooseSpeechSettings("1.5", selected));
  await act(async () => button("Listen")!.click());
  await act(async () => button("Next sentence")!.click());
  expect(voice.utterance(5_002)).toMatchObject({ text: "Line 5001.", rate: 1.5, voice: selected });
  await act(async () => {
    voice.end(5_000);
    voice.fail("synthesis-failed", 5_001);
    voice.end(5_002);
  });
  expect(voice.utterance(5_003).text).toBe("Line 5002.");
  expect(get).toHaveBeenCalledOnce();
  await act(async () => voice.end(5_003));
  expect(voice.utterance(5_004).text).toBe("Next chapter.");
  expect(get.mock.calls.map(([link]) => link.href)).toEqual(["one.xhtml", "two.xhtml"]);
  await act(async () => voice.end(5_004));
  expect(button("Stop read aloud")).toBeNull();
  expect(document.querySelector(".reader-header [role=alert]")).toBeNull();
});

it("uses settings changed while the next chapter is loading", async () => {
  const second = systemVoice("Second");
  const voice = mockSpeech([systemVoice("First"), second]);
  const { initial } = await openRestoredReader(0.25);
  let finish!: () => void;
  const held = new Promise<speech.SpeechSegment[]>(resolve => {
    finish = () => resolve([{ id: "2", text: "New chapter.", locator: initial! }]);
  });
  mockSpeechSection()
    .mockResolvedValueOnce([{ id: "1", text: "Hello.", locator: initial! }])
    .mockReturnValueOnce(held);
  await act(async () => button("Listen")!.click());
  await act(async () => voice.end());
  expect(document.querySelector(".read-aloud-play")).toBeDisabled();
  await act(async () => chooseSpeechSettings("0.75", second));
  await act(async () => finish());
  expect(voice.utterance(1)).toMatchObject({ text: "New chapter.", rate: 0.75, voice: second });
});

it("matches the voice picker after voices refresh or disappear during playback", async () => {
  const first = systemVoice("First");
  const selected = systemVoice("Selected");
  const fallback = systemVoice("Default", true);
  const voice = mockSpeech([first, selected]);
  const { initial } = await openReaderSurface("stage");
  mockSpeechSection().mockResolvedValue(
    ["One.", "Two.", "Three.", "Four."].map(text => ({ id: text, text, locator: initial! })),
  );
  await act(async () => button("Listen")!.click());
  await act(async () => chooseSpeechSettings("1.25", selected));
  const picker = document.querySelectorAll<HTMLSelectElement>(".read-aloud-bar select")[1];
  const refreshed = { ...selected };
  await act(async () => voice.refresh([first, fallback, refreshed]));
  expect(picker).toHaveValue(selected.voiceURI);
  await act(async () => voice.end());
  expect(voice.utterance(1).voice).toBe(refreshed);
  await act(async () => voice.refresh([first, fallback]));
  expect(picker).toHaveValue(fallback.voiceURI);
  await act(async () => voice.end(1));
  expect(voice.utterance(2).voice).toBe(fallback);
  await act(async () => voice.refresh([]));
  expect(picker.value).toBe("");
  await act(async () => voice.end(2));
  expect(voice.utterance(3)).toMatchObject({ rate: 1.25, voice: null });
});

it.each(["frame", "stage"])("bookmarks and toggles read aloud once per keypress in the %s", async surface => {
  const voice = mockSpeech();
  const { target, initial } = await openReaderSurface(surface);
  mockSpeechSection().mockResolvedValue([{ id: "1", text: "Hello.", locator: initial! }]);

  await act(async () => {
    keyDown(target, "b");
    keyDown(target, "b", { repeat: true });
    keyDown(target, "b", { repeat: true });
    await settleReader();
  });
  expect(await storage.db.annotations.toArray()).toMatchObject([{ type: "bookmark" }]);
  await act(async () => { keyDown(target, "B"); await settleReader(); });
  expect(await storage.db.annotations.count()).toBe(2);

  await act(async () => { keyDown(target, "l"); });
  expect(voice.speak).toHaveBeenCalledOnce();
  await act(async () => { keyDown(target, "l", { repeat: true }); });
  expect(voice.pause).not.toHaveBeenCalled();
  await act(async () => { keyDown(target, "l"); });
  expect(voice.pause).toHaveBeenCalledOnce();
  await act(async () => { keyDown(target, "l", { repeat: true }); });
  expect(voice.resume).not.toHaveBeenCalled();
  await act(async () => { keyDown(target, "l"); });
  expect(voice.resume).toHaveBeenCalledOnce();
});

it("reports unsupported Listen in the reader without opening Notes or moving focus", async () => {
  await openReaderSurface("stage");
  const listen = button("Listen")!;
  listen.focus();
  await act(async () => listen.click());
  expect(document.querySelector(".reader-header [role=alert]")).toHaveTextContent(/read aloud is not supported/i);
  expect(listen).toHaveFocus();
  expect(listen).toHaveAttribute("aria-pressed", "false");
  expect(button("Contents")).toHaveAttribute("aria-pressed", "true");
  expect(document.querySelector(".notes-panel")).toBeNull();
});

it("clears only the empty-section alert on retry, preserving Notes and bookmark failures", async () => {
  const voice = mockSpeech();
  const { target, initial } = await openReaderSurface("stage");
  await act(async () => button("Notes")!.click());
  await importFile(new File(["{"], "broken.json"));
  await vi.waitFor(() => expect(document.querySelector(".notes-panel [role=status]")).toHaveTextContent("not valid JSON"));
  vi.spyOn(storage, "saveReaderChange").mockRejectedValueOnce(new Error("Storage unavailable"));
  await act(async () => button("Bookmark")!.click());
  const load = mockSpeechSection().mockResolvedValueOnce([]);
  await act(async () => { expect(keyDown(target, "l")).toBe(true); });
  const alert = document.querySelector(".reader-header p[role=alert]");
  expect(alert).toHaveTextContent(/no readable text/i);
  expect(voice.speak).not.toHaveBeenCalled();
  expect(button("Stop read aloud")).toBeNull();
  expect(document.querySelector(".notes-panel [role=status]")).toHaveTextContent("not valid JSON");
  expect(document.querySelector(".bookmark-errors [role=alert]")).toBeVisible();

  load.mockResolvedValueOnce([{ id: "1", text: "Hello.", locator: initial! }]);
  await act(async () => button("Listen")!.click());
  expect(alert).not.toBeInTheDocument();
  expect(voice.speak).toHaveBeenCalledOnce();
  expect(document.querySelector(".notes-panel [role=status]")).toHaveTextContent("not valid JSON");
  expect(document.querySelector(".bookmark-errors [role=alert]")).toBeVisible();
});

it.each(["throw", "event"])("reveals an immersive frame shortcut voice failure (%s) and clears playback", async failure => {
  const voice = mockSpeech();
  const { target, listeners, initial, navigator } = await openReaderSurface("frame");
  const decorations = vi.spyOn(navigator, "applyDecorations");
  await act(async () => listeners.miscPointer(1));
  expect(document.querySelector(".reader-app")).toHaveClass("is-immersive");
  const earlier = initial!.copyWithLocations({ progression: 0 });
  mockSpeechSection().mockResolvedValue([{ id: "1", text: "Hello.", locator: earlier }]);
  if (failure === "throw") voice.speak.mockImplementationOnce(() => { throw new Error("Voice unavailable"); });
  await act(async () => { expect(keyDown(target, "L")).toBe(true); });
  if (failure === "event") await act(async () => voice.fail("synthesis-failed"));
  expect(document.querySelector(".reader-app")).not.toHaveClass("is-immersive");
  expect(document.querySelector(".reader-header [role=alert]")).toHaveTextContent(/system voice could not continue/i);
  expect(document.querySelector(".reader-panel")).toBeNull();
  expect(button("Listen")).toHaveAttribute("aria-pressed", "false");
  expect(button("Stop read aloud")).toBeNull();
  expect(navigator.go).not.toHaveBeenCalled();
  expect(decorations).toHaveBeenCalledExactlyOnceWith([], "read-aloud");
});

it.each(["Listen", "shortcut"])("starts %s on the current page and follows only off-page speech", async action => {
  const voice = mockSpeech();
  vi.stubGlobal("CSS", { escape: (value: string) => value });
  const saved = { href: "two.xhtml", type: "application/xhtml+xml", locations: { position: 2, progression: 0.12 } };
  const { publication, listeners, navigator, initial } = await openRestoredReader(0.56, saved);
  const decorations = vi.spyOn(navigator, "applyDecorations");
  const frame = document.querySelector(".readium-container")!.appendChild(document.createElement("iframe"));
  const page = frame.contentDocument!;
  const base = page.createElement("base");
  base.href = virtualResourceUrl(book.id, saved.href);
  page.head.appendChild(base);
  const content = `<h1>Chapter two</h1><p>On the previous page. Here is <em>visible</em> text. Still here.</p><p>Next page.</p>`;
  page.body.innerHTML = content;
  const xml = `<html xmlns="http://www.w3.org/1999/xhtml"><head></head><body>${content}</body></html>`;
  vi.spyOn(publication, "get").mockReturnValue({ readAsString: async () => xml } as Resource);
  navigator.pool = { currentFrames: [{ iframe: frame }] };
  navigator.currentLocator = initial;
  listeners.frameLoaded(frame.contentWindow!);
  expect(page.baseURI).toBe(virtualResourceUrl(book.id, saved.href));
  // A single paragraph crosses the page boundary. Only the two middle
  // sentences intersect the frame. The following paragraph is off to the right.
  const text = page.querySelector("p")!.firstChild!;
  const visible = new DOMRect(10, 10, 50, 15);
  const previous = new DOMRect(-400, 10, 50, 15);
  Object.defineProperty(Object.getPrototypeOf(page.createRange()), "getClientRects", { value(this: Range) {
    if (this.startContainer === text) {
      if (this.startOffset >= "On the previous page. ".length) return [visible];
      return this.endOffset < text.textContent!.length ? [previous] : [previous, visible];
    }
    if (this.toString() === "Still here.") return [visible];
    if (this.toString() === "Next page.") return [new DOMRect(5000, 10, 50, 15)];
    return [previous];
  } });
  await act(async () => {
    if (action === "Listen") button("Listen")!.click();
    else keyDown(page.body, "l");
  });
  expect(document.querySelector(".reader-header [role=alert]")).toBeNull();
  expect(voice.speak.mock.calls[0][0].text).toBe("Here is visible text.");
  await act(async () => voice.start());
  expect(decorations).toHaveBeenCalledWith([expect.objectContaining({
    locator: expect.objectContaining({ href: saved.href, text: expect.objectContaining({ highlight: "Here is visible text." }) }),
  })], "read-aloud");
  await act(async () => voice.end());
  expect(voice.speak.mock.calls[1][0].text).toBe("Still here.");
  await act(async () => voice.start(1));
  expect(navigator.go).not.toHaveBeenCalled();
  await act(async () => listeners.positionChanged(initial!.copyWithLocations({ progression: 0 })));
  if (action === "Listen") {
    await act(async () => button("Back to library")!.click());
    await vi.waitFor(() => expect(shelf()).toBeVisible());
    expect(await storage.db.books.get(book.id)).toMatchObject({ progress: 0.56, lastLocator: saved });
  } else {
    await act(async () => button("Next sentence")!.click());
    expect(voice.speak.mock.calls[2][0].text).toBe("Next page.");
    expect(navigator.go).not.toHaveBeenCalled();
    await act(async () => voice.start(2));
    expect(navigator.go).toHaveBeenCalledOnce();
    const next = initial!.copyWithLocations({ progression: 0.2 });
    await act(async () => listeners.positionChanged(next));
    expect(button("Stop read aloud")).toBeVisible();
    await act(async () => button("Back to library")!.click());
    await vi.waitFor(() => expect(shelf()).toBeVisible());
    expect(await storage.db.books.get(book.id)).toMatchObject({ progress: 0.6, lastLocator: next.serialize() });
  }
});

it.each(["Next page", "paused shortcut", "swipe"])("keeps the new page after %s interrupts Read aloud", async action => {
  const voice = mockSpeech();
  const { initial, listeners, navigator } = await openRestoredReader(0.59);
  const next = initial!.copyWithLocations({ progression: 0.22 });
  const decorations = vi.spyOn(navigator, "applyDecorations");
  const load = mockSpeechSection().mockResolvedValue([
    { id: "1", text: "Hello.", locator: initial! },
    { id: "2", text: "Still on the old page.", locator: initial! },
  ]);
  await act(async () => button("Listen")!.click());
  await act(async () => voice.start());
  if (action === "paused shortcut") await act(async () => button("Listen")!.click());
  voice.cancel.mockClear().mockImplementationOnce(() => voice.fail("synthesis-failed"));
  decorations.mockClear();
  const stage = document.querySelector(".reader-stage")!;
  await act(async () => {
    if (action === "Next page") button(action)!.click();
    else if (action === "paused shortcut") keyDown(stage, "PageDown");
    else {
      stage.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, isPrimary: true, clientX: 150 }));
      stage.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, isPrimary: true, clientX: 50 }));
    }
    voice.end();
    listeners.positionChanged(next);
    voice.start();
    voice.fail("synthesis-failed");
  });
  expect(navigator.goForward).toHaveBeenCalledOnce();
  expect(navigator.go).not.toHaveBeenCalled();
  expect(voice.cancel).toHaveBeenCalledOnce();
  expect(voice.speak).toHaveBeenCalledOnce();
  expect(decorations).toHaveBeenCalledExactlyOnceWith([], "read-aloud");
  expect(button("Stop read aloud")).toBeNull();
  expect(document.querySelector(".reader-header [role=alert]")).toBeNull();
  expect(document.querySelector(".footer-progress output")).toHaveTextContent("61%");
  await act(async () => button("Listen")!.click());
  expect(load.mock.calls[1][2]).toEqual(next);
  expect(voice.resume).not.toHaveBeenCalled();
  await act(async () => button("Back to library")!.click());
  await vi.waitFor(() => expect(shelf()).toBeVisible());
  expect(await storage.db.books.get(book.id)).toMatchObject({ progress: 0.61, lastLocator: next.serialize() });
});

it("invalidates pending speech loads on a committed seek and Return, leaving previews alone", async () => {
  const voice = mockSpeech();
  const { initial, navigator } = await openRestoredReader(0.25);
  const queue = [{ id: "1", text: "Hello.", locator: initial! }];
  let finish!: () => void;
  const held = new Promise<speech.SpeechSegment[]>(resolve => { finish = () => resolve(queue); });
  mockSpeechSection().mockReturnValueOnce(held).mockResolvedValueOnce(queue).mockReturnValueOnce(held);
  await act(async () => button("Listen")!.click());
  const slider = document.querySelector<HTMLInputElement>(".footer-progress input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(slider, "0.75");
    slider.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(document.querySelector(".read-aloud-play")).toBeDisabled();
  await act(async () => { slider.dispatchEvent(new PointerEvent("pointerup", { bubbles: true })); });
  expect(button("Stop read aloud")).toBeNull();
  expect(navigator.go).toHaveBeenCalledOnce();
  await act(async () => button("Listen")!.click());
  await act(async () => voice.end());
  expect(document.querySelector(".read-aloud-play")).toBeDisabled();
  await act(async () => document.querySelector<HTMLButtonElement>(".reader-footer-actions button")!.click());
  expect(navigator.go).toHaveBeenLastCalledWith(initial, expect.any(Boolean), expect.any(Function));
  await act(async () => finish());
  expect(button("Stop read aloud")).toBeNull();
  expect(voice.speak).toHaveBeenCalledOnce();
  expect(document.querySelector(".reader-header [role=alert]")).toBeNull();
});

it.each(["tap", "click"])("stops speech on an edge %s before Readium reports the new page", async action => {
  const voice = mockSpeech();
  const { initial, listeners } = await openReaderSurface("frame");
  mockSpeechSection().mockResolvedValue([
    { id: "1", text: "Hello.", locator: initial! },
    { id: "2", text: "Old page.", locator: initial! },
  ]);
  await act(async () => button("Listen")!.click());
  voice.cancel.mockClear();
  const tap = {} as Parameters<typeof listeners.tap>[0];
  await act(async () => {
    listeners.tap(tap);
    listeners.miscPointer(1);
  });
  expect(voice.cancel).not.toHaveBeenCalled();
  await act(async () => {
    if (action === "click") listeners.click(tap);
    else listeners.tap(tap);
  });
  await act(async () => voice.end());
  expect(voice.cancel).toHaveBeenCalledOnce();
  expect(voice.speak).toHaveBeenCalledOnce();
  expect(button("Stop read aloud")).toBeNull();
});

it.each(["wheel", "ArrowDown"])("interrupts speech when a frame %s moves the page", async action => {
  const voice = mockSpeech();
  const { initial, target, listeners } = await openReaderSurface("frame");
  mockSpeechSection().mockResolvedValue([{ id: "1", text: "Hello.", locator: initial! }]);
  await act(async () => button("Listen")!.click());
  voice.cancel.mockClear();
  await act(async () => {
    listeners.positionChanged(initial!);
    if (action === "wheel") target.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 10 }));
    else keyDown(target, action);
    listeners.positionChanged(initial!);
  });
  expect(voice.cancel).not.toHaveBeenCalled();
  await act(async () => listeners.positionChanged(initial!.copyWithLocations({ progression: 0.8 })));
  expect(voice.cancel).toHaveBeenCalledOnce();
  expect(button("Stop read aloud")).toBeNull();
});

it("does not restart the chapter if the matching page cannot be found", async () => {
  const voice = mockSpeech();
  const { navigator } = await openRestoredReader(0.56);
  const frame = document.querySelector(".readium-container")!.appendChild(document.createElement("iframe"));
  frame.contentDocument!.head.appendChild(document.createElement("base")).href = virtualResourceUrl(book.id, "one.xhtml");
  navigator.pool = { currentFrames: [{ iframe: frame }] };
  await act(async () => button("Listen")!.click());
  expect(voice.speak).not.toHaveBeenCalled();
  expect(navigator.go).not.toHaveBeenCalled();
  expect(document.querySelector(".reader-header [role=alert]")).toHaveTextContent(/could not find text on this page/i);
});

it("moves and highlights only when the current sentence actually starts", async () => {
  const voice = mockSpeech();
  const { initial, navigator } = await openReaderSurface("stage");
  const decorations = vi.spyOn(navigator, "applyDecorations");
  const next = initial!.copyWithLocations({ progression: 0.8 });
  mockSpeechSection().mockResolvedValue([
    { id: "1", text: "Hello.", locator: initial! },
    { id: "2", text: "Goodbye.", locator: next },
  ]);
  await act(async () => button("Listen")!.click());
  await act(async () => button("Next sentence")!.click());
  await act(async () => voice.start(0));
  expect(navigator.go).not.toHaveBeenCalled();
  expect(decorations).not.toHaveBeenCalled();
  await act(async () => voice.start(1));
  expect(navigator.go).toHaveBeenCalledExactlyOnceWith(next, expect.any(Boolean), expect.any(Function));
  expect(decorations).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ locator: next })], "read-aloud");
});

it.each(["startup", "advance"])("recovers from a rejected read-aloud load at %s", async phase => {
  const voice = mockSpeech();
  const { initial } = await openRestoredReader(0.25);
  const queue = [{ id: "1", text: "Hello.", locator: initial! }];
  const load = mockSpeechSection();
  if (phase === "advance") load.mockResolvedValueOnce(queue);
  load.mockRejectedValueOnce(new Error("Private filename")).mockResolvedValueOnce(queue);
  await act(async () => button("Listen")!.click());
  if (phase === "advance") await act(async () => voice.end());
  expect(document.querySelector(".reader-header [role=alert]")).toHaveTextContent(/read aloud could not load this section/i);
  expect(document.body).not.toHaveTextContent("Private filename");
  expect(button("Stop read aloud")).toBeNull();
  await act(async () => button("Listen")!.click());
  expect(document.querySelector(".reader-header [role=alert]")).toBeNull();
  expect(button("Stop read aloud")).toBeVisible();
});

it.each([
  ["chapter", "resolve"], ["chapter", "reject"], ["refill", "resolve"], ["refill", "reject"],
])("ignores stale voice callbacks and a pending %s on %s after a restart", async (phase, result) => {
  const voice = mockSpeech();
  const { initial } = await openRestoredReader(0.25);
  const queue = [{ id: "1", text: "Hello.", locator: initial! }];
  let finish!: () => void;
  const held = new Promise<speech.SpeechSegment[]>((resolve, reject) => {
    finish = () => result === "resolve" ? resolve(phase === "refill" ? queue : []) : reject(new Error("Old section"));
  });
  if (phase === "refill") {
    vi.spyOn(speech, "loadSpeechSegments")
      .mockImplementationOnce(async function* () { yield queue; yield await held; })
      .mockImplementationOnce(async function* () { yield queue; });
  } else {
    mockSpeechSection().mockResolvedValueOnce(queue).mockReturnValueOnce(held).mockResolvedValueOnce(queue);
  }
  await act(async () => button("Listen")!.click());
  await act(async () => voice.end());
  expect(document.querySelector(".read-aloud-play")).toBeDisabled();
  expect(button("Next sentence")).toBeDisabled();
  expect(button("Previous sentence")).toBeDisabled();
  await act(async () => button("Stop read aloud")!.click());
  await act(async () => button("Listen")!.click());
  voice.cancel.mockClear();
  await act(async () => {
    voice.fail("synthesis-failed");
    voice.end();
    finish();
  });
  expect(voice.cancel).not.toHaveBeenCalled();
  expect(voice.speak).toHaveBeenCalledTimes(2);
  expect(document.querySelector(".reader-header [role=alert]")).toBeNull();
  expect(document.querySelector(".read-aloud-play")).toHaveTextContent("Pause");
});

it.each(["stop", "canceled", "interrupted", "finish"] as const)("ends read aloud quietly on %s", async reason => {
  const voice = mockSpeech();
  const { initial } = await openReaderSurface("stage");
  mockSpeechSection().mockResolvedValue([{ id: "1", text: "Hello.", locator: initial! }]);
  await act(async () => button("Listen")!.click());
  await act(async () => {
    if (reason === "stop") {
      button("Stop read aloud")!.click();
      voice.fail("synthesis-failed");
    } else if (reason === "finish") voice.end();
    else voice.fail(reason);
  });
  expect(button("Stop read aloud")).toBeNull();
  expect(document.querySelector(".reader-header [role=alert]")).toBeNull();
});

it("reveals a failed immersive shortcut and retries the original bookmark after a page turn", async () => {
  const { target, listeners, navigator, initial } = await openReaderSurface("frame");
  await act(async () => listeners.miscPointer(1));
  expect(document.querySelector(".reader-app")).toHaveClass("is-immersive");
  const writes = vi.spyOn(storage, "saveReaderChange").mockRejectedValueOnce(new Error("Storage unavailable"));
  await act(async () => { expect(keyDown(target, "b")).toBe(true); });
  expect(document.querySelector(".reader-app")).not.toHaveClass("is-immersive");
  expect(document.querySelector(".reader-header [role=alert]")).toHaveTextContent(/bookmark could not be saved.*75%/i);
  expect(button("Back to library")).toBeEnabled();
  expect(await storage.db.annotations.count()).toBe(0);

  navigator.currentLocator = initial!.copyWithLocations({ progression: 0.8 });
  writes.mockRejectedValueOnce(new Error("Storage unavailable"));
  await act(async () => button("Bookmark")!.click());
  const [first, second] = document.querySelectorAll<HTMLButtonElement>(".bookmark-errors button");
  expect(first).toHaveAccessibleName(/retry bookmark/i);
  expect(first).toHaveAccessibleDescription(/75%/);
  expect(second).toHaveAccessibleDescription(/90%/);
  await act(async () => {
    first.click();
    first.click();
    await settleReader();
  });
  expect(first).not.toBeInTheDocument();
  expect(second).toHaveAccessibleDescription(/90%/);
  expect(await storage.db.annotations.toArray()).toMatchObject([{ type: "bookmark", locator: initial!.serialize() }]);
});

it("clears a toolbar bookmark error on a successful shortcut without clearing other notices", async () => {
  const { target } = await openReaderSurface("stage");
  await act(async () => button("Notes")!.click());
  await importFile(new File(["{"], "broken.json"));
  await vi.waitFor(() => expect(document.querySelector(".notes-panel [role=status]")).toHaveTextContent("not valid JSON"));
  vi.spyOn(storage, "saveReaderChange").mockRejectedValueOnce(new Error("Storage unavailable"));
  await act(async () => button("Bookmark")!.click());
  expect(document.querySelector(".reader-header [role=alert]")).toHaveTextContent(/bookmark could not be saved/i);
  expect(document.querySelector(".notes-panel [role=status]")).toHaveTextContent("not valid JSON");
  expect(document.querySelector(".annotation-card")).toBeNull();
  await act(async () => { keyDown(target, "B"); await settleReader(); });
  expect(document.querySelector(".reader-header [role=alert]")).toBeNull();
  expect(document.querySelector(".notes-panel [role=status]")).toHaveTextContent("not valid JSON");
  expect(document.querySelectorAll(".annotation-card")).toHaveLength(1);
  expect(await storage.db.annotations.count()).toBe(1);
});

it("locks only the pending bookmark across controls and guards Back until all writes settle", async () => {
  const { target, navigator, initial } = await openReaderSurface("frame");
  const back = button("Back to library")!;
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const write = storage.saveReaderChange;
  const writes = vi.spyOn(storage, "saveReaderChange").mockImplementationOnce((...args) => held.then(() => write(...args)));
  await act(async () => {
    button("Bookmark")!.click();
    keyDown(target, "b");
    back.click();
  });
  expect(writes).toHaveBeenCalledOnce();
  expect(back).toBeDisabled();
  expect(back).toHaveAccessibleDescription(/Saving notebook changes/);
  const next = initial!.copyWithLocations({ progression: 0.8 });
  await act(async () => {
    keyDown(target, "b");
    navigator.currentLocator = next;
    keyDown(target, "b");
    button("Bookmark")!.click();
    await settleReader();
  });
  expect(writes).toHaveBeenCalledTimes(2);
  expect(await storage.db.annotations.toArray()).toMatchObject([{ locator: next.serialize() }]);
  expect(back).toBeDisabled();
  await act(async () => {
    release();
    await writes.mock.results[0].value;
  });
  expect(back).toBeEnabled();
  expect(back).not.toHaveAccessibleDescription();
  expect((await storage.db.annotations.toArray()).map(row => row.locator)).toEqual(
    expect.arrayContaining([initial!.serialize(), next.serialize()]),
  );
});

it("reports a stale copy instead of a retryable bookmark failure", async () => {
  await openReaderSurface("stage");
  await storage.db.books.put(replacement);
  await act(async () => {
    button("Bookmark")!.click();
    await settleReader();
  });
  expect(document.querySelector(".reader-header [role=alert]")).toHaveTextContent(/replaced in another tab/);
  expect(document.querySelector(".bookmark-errors")).toBeNull();
  expect(button("Back to library")).toBeEnabled();
  expect(await storage.db.annotations.count()).toBe(0);
});

it("owns a backward frame swipe once and saves the start of the chapter", async () => {
  const { target, navigator, listeners, initial } = await openReaderSurface("frame");
  const frame = target.ownerDocument;
  expect(frame.documentElement.style.touchAction).toBe("pan-y pinch-zoom");
  // The window snapper would retain the starting offset even after returning to zero.
  const snap = vi.fn();
  frame.defaultView!.addEventListener("touchstart", snap);
  const pointer = { bubbles: true, pointerType: "touch", pointerId: 1, isPrimary: true };
  target.dispatchEvent(new PointerEvent("pointerdown", { ...pointer, clientX: 65 }));
  const touch = new Event("touchstart", { bubbles: true, cancelable: true });
  target.dispatchEvent(touch);
  expect(touch.defaultPrevented).toBe(false);
  expect(snap).not.toHaveBeenCalled();
  target.dispatchEvent(new PointerEvent("pointerup", { ...pointer, clientX: 320 }));
  expect(navigator.goBackward).toHaveBeenCalledOnce();
  expect(navigator.goForward).not.toHaveBeenCalled();

  const start = initial!.copyWithLocations({ progression: 0 });
  await act(async () => listeners.positionChanged(start));
  expect(document.querySelector(".footer-progress output")).toHaveTextContent("50%");
  await act(async () => button("Back to library")!.click());
  await vi.waitFor(() => expect(shelf()).toBeVisible());
  expect(await storage.db.books.get(book.id)).toMatchObject({ progress: 0.5, lastLocator: start.serialize() });
});

it("lets the same frame receive native scrolling after switching to Continuous", async () => {
  const { target, navigator, listeners, initial } = await openReaderSurface("frame");
  navigator.submitPreferences = vi.fn();
  const touchStart = vi.fn();
  target.ownerDocument.defaultView!.addEventListener("touchstart", touchStart);
  await act(async () => {
    document.querySelector<HTMLButtonElement>(".reader-footer .flow-toggle")!.click();
    await settleReader();
  });
  target.dispatchEvent(new Event("touchstart", { bubbles: true }));
  expect(touchStart).toHaveBeenCalledOnce();
  const move = Object.assign(new Event("touchmove", { bubbles: true, cancelable: true }), { touches: [{}] });
  target.dispatchEvent(move);
  expect(move.defaultPrevented).toBe(false);
  const next = initial!.copyWithLocations({ progression: 0.6 });
  await act(async () => listeners.positionChanged(next));
  await act(async () => button("Back to library")!.click());
  await vi.waitFor(() => expect(shelf()).toBeVisible());
  expect(await storage.db.books.get(book.id)).toMatchObject({ progress: 0.8, lastLocator: next.serialize() });
});

it.each(["frame", "stage"])("only turns pages for a single uninterrupted swipe in the %s", async surface => {
  const { target, navigator } = await openReaderSurface(surface);
  const send = (type: string, pointerId: number, clientX: number) => {
    target.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: "touch", pointerId, isPrimary: pointerId === 1, clientX }));
  };
  // Neither finger crossed the swipe threshold. Pairing the second start
  // with the first release would incorrectly measure a 109 px swipe.
  send("pointerdown", 1, 123);
  send("pointerdown", 2, 267);
  send("pointerup", 1, 158);
  send("pointerup", 2, 212);
  // Reverse the release order, even if one finger travelled a whole page.
  send("pointerdown", 1, 123);
  send("pointerdown", 2, 267);
  send("pointerup", 2, 190);
  send("pointerup", 1, 220);
  send("pointerdown", 1, 123);
  send("pointercancel", 1, 123);
  send("pointerup", 1, 267);
  send("pointerdown", 1, 123);
  send("pointerup", 2, 267);
  expect(navigator.goForward).not.toHaveBeenCalled();
  expect(navigator.goBackward).not.toHaveBeenCalled();

  send("pointerdown", 1, 267);
  send("pointerup", 1, 123);
  send("pointerdown", 1, 123);
  send("pointerup", 1, 267);
  expect(navigator.goForward).toHaveBeenCalledOnce();
  expect(navigator.goBackward).toHaveBeenCalledOnce();
});

it.each([
  { progress: 0, chapter: 1, part: 0 },
  { progress: 0.5, chapter: 2, part: 0 },
  { progress: 0.75, chapter: 2, part: 0.5 },
  { progress: 1, chapter: 2, part: 0.999998 },
  { progress: 0.75, chapter: 1, part: 0.25, exact: true },
])("opens a restored book at $progress with chapter $chapter and part $part", async ({ progress, chapter, part, exact }) => {
  const lastLocator = exact ? { href: "one.xhtml", type: "application/xhtml+xml", locations: { position: 1, progression: part } } : undefined;
  const { listeners, initial, readingOrder } = await openRestoredReader(progress, lastLocator);
  expect(initial?.href).toBe(readingOrder[chapter - 1].href);
  expect(initial?.locations.position).toBe(chapter);
  expect(initial?.locations.progression).toBeCloseTo(part, 7);
  expect(document.querySelector(".footer-progress output")).toHaveTextContent(exact ? "13%" : `${progress * 100}%`);

  // Layout changes must never promote an estimate into an exact page.
  const saved = await storage.db.books.get(book.id);
  await act(async () => listeners.positionChanged(initial!.copyWithLocations({ progression: 0.4 })));
  await act(async () => button("Back to library")!.click());
  await vi.waitFor(() => expect(shelf()).toBeVisible());
  expect(await storage.db.books.get(book.id)).toEqual(saved);
});

const missingChapter = { href: "OPS/gone.xhtml", type: "application/xhtml+xml", locations: { position: 1, progression: 0.25 } };

it.each([
  { progress: 0, href: "one.xhtml", part: 0 },
  { progress: 0.75, href: "two.xhtml", part: 0.5 },
])("uses restored progress $progress when the saved chapter is missing without overwriting it", async ({ progress, href, part }) => {
  const { listeners, initial } = await openRestoredReader(progress, missingChapter);
  expect(initial?.href).toBe(href);
  expect(initial?.locations.progression).toBe(part);
  expect(document.querySelector(".footer-progress output")).toHaveTextContent(`${progress * 100}%`);

  await act(async () => listeners.positionChanged(initial!.copyWithLocations({ progression: 0.4 })));
  await act(async () => button("Back to library")!.click());
  await vi.waitFor(() => expect(shelf()).toBeVisible());
  expect(await storage.db.books.get(book.id)).toMatchObject({ progress, lastLocator: missingChapter });
});

it("prefers a restored chapter with a fragment over conflicting progress", async () => {
  const { initial } = await openRestoredReader(0.75, { ...missingChapter, href: "one.xhtml#heading" });
  expect(initial?.href).toBe("one.xhtml");
  expect(initial?.locations.fragments).toEqual(["heading"]);
  expect(initial?.locations.progression).toBe(0.25);
});

const partialChapter = {
  href: "two.xhtml", type: "application/xhtml+xml", title: "The crossing",
  locations: { position: 2, totalProgression: 0.75 },
};

const unnumberedPage = { ...partialChapter, locations: { progression: 0.5 } };
const stalePage = { ...partialChapter, locations: { position: 1, progression: 0.5 } };

it.each([
  unnumberedPage,
  { ...partialChapter, locations: { progression: 0, totalProgression: 0.75 } },
  { ...partialChapter, href: "two.xhtml#river", locations: { totalProgression: 0.75 } },
  { ...partialChapter, text: { highlight: "The ferry arrived" }, locations: { totalProgression: 0.75 } },
])("supplies only the missing chapter number to Readium for a precise restored page %j", async locator => {
  const { initial, listeners } = await openRestoredReader(0.75, locator);
  expect(initial).toEqual(Locator.deserialize(locator)!.copyWithLocations({ position: 2 }));
  await act(async () => listeners.positionChanged(initial!.copyWithLocations({ progression: 0.48 })));
  await act(async () => button("Back to library")!.click());
  await vi.waitFor(() => expect(shelf()).toBeVisible());
  expect((await storage.db.books.get(book.id))?.lastLocator).toEqual(locator);
});

it.each([1, 42, 1.5])("repairs a stale restored chapter number %s only in memory", async position => {
  const locator = { ...stalePage, href: "OPS/two.xhtml", locations: { position, progression: 0.5 } };
  const { initial, listeners } = await openRestoredReader(0.75, locator, ["OPS/one.xhtml", "OPS/two.xhtml"]);
  expect(initial).toEqual(Locator.deserialize(locator)!.copyWithLocations({ position: 2 }));
  expect(document.querySelector(".footer-progress output")).toHaveTextContent("75%");
  await act(async () => listeners.positionChanged(initial!.copyWithLocations({ progression: 0.48 })));
  await act(async () => button("Back to library")!.click());
  await vi.waitFor(() => expect(shelf()).toBeVisible());
  expect(await storage.db.books.get(book.id)).toMatchObject({ progress: 0.75, lastLocator: locator });
});

it("keeps a precise restored destination when repairing a conflicting number", async () => {
  const locator = {
    ...partialChapter, href: "two.xhtml#river", text: { highlight: "The ferry arrived" },
    locations: { position: 1, progression: 0, totalProgression: 0.5, cssSelector: "#ferry" },
  };
  const { initial } = await openRestoredReader(0.25, locator);
  expect(initial).toEqual(Locator.deserialize(locator)!.copyWithLocations({ position: 2 }));
});

it("keeps a valid later occurrence of a repeated restored chapter", async () => {
  const locator = { ...partialChapter, locations: { position: 3, progression: 0.5 } };
  const { initial } = await openRestoredReader(0.25, locator, ["one.xhtml", "two.xhtml", "two.xhtml"]);
  expect(initial).toEqual(Locator.deserialize(locator));
});

it.each([unnumberedPage, stalePage])("uses the restored percentage for an ambiguous repeated chapter %j", async locator => {
  const { initial } = await openRestoredReader(0.25, locator, ["one.xhtml", "two.xhtml", "two.xhtml"]);
  expect(initial).toMatchObject({ href: "one.xhtml", locations: { position: 1, progression: 0.75 } });
  expect((await storage.db.books.get(book.id))?.lastLocator).toEqual(locator);
});

it("estimates the missing part of a restored chapter without saving the estimate on reflow or close", async () => {
  const { listeners, initial } = await openRestoredReader(0.75, partialChapter);
  expect(initial).toMatchObject({ ...partialChapter, locations: { ...partialChapter.locations, progression: 0.5 } });
  expect(document.querySelector(".footer-progress output")).toHaveTextContent("75%");

  await act(async () => listeners.positionChanged(initial!.copyWithLocations({ progression: 0.48 })));
  await act(async () => button("Back to library")!.click());
  await vi.waitFor(() => expect(shelf()).toBeVisible());
  const saved = await storage.db.books.get(book.id);
  expect(saved?.progress).toBe(0.75);
  expect(saved?.lastLocator).toEqual(partialChapter);
});

it.each([
  { ...partialChapter, locations: { ...partialChapter.locations, progression: 0 } },
  { ...partialChapter, locations: { ...partialChapter.locations, progression: 0.2 } },
  { ...partialChapter, href: "two.xhtml#heading" },
  { ...partialChapter, text: { highlight: "The ferry arrived" } },
  { ...partialChapter, locations: { ...partialChapter.locations, cssSelector: "#ferry" } },
  { ...partialChapter, href: "one.xhtml", locations: { position: 1, totalProgression: 0.75 } },
  { ...partialChapter, locations: { position: 2, totalProgression: 0.6 } },
])("keeps the restored locator when a precise destination or conflicting totals rule out an estimate %j", async locator => {
  const { initial } = await openRestoredReader(0.75, locator);
  expect(initial).toEqual(Locator.deserialize(locator));
});

it("repairs a conflicting restored number without estimating progress within the chapter", async () => {
  const locator = { ...partialChapter, locations: { position: 1, totalProgression: 0.75 } };
  const { initial } = await openRestoredReader(0.75, locator);
  expect(initial).toEqual(Locator.deserialize(partialChapter));
  expect(initial?.locations.progression).toBeUndefined();
});

it.each([undefined, missingChapter, partialChapter, unnumberedPage, stalePage])("saves the first deliberate turn after opening from a restored percentage with locator %j", async lastLocator => {
  const { listeners, initial } = await openRestoredReader(0.75, lastLocator);
  const next = initial!.copyWithLocations({ progression: 0.6 });
  await act(async () => {
    button("Next page")!.click();
    listeners.positionChanged(next);
  });
  await act(async () => button("Back to library")!.click());
  await vi.waitFor(() => expect(shelf()).toBeVisible());
  expect(await storage.db.books.get(book.id)).toMatchObject({ progress: 0.8, lastLocator: next.serialize() });
});

it("does not invent a location for a restored percentage with no chapters", async () => {
  const { initial } = await openRestoredReader(0.75, undefined, []);
  expect(initial).toBeUndefined();
});

function selectInFrame(href: string, content: string) {
  const frame = document.querySelector(".readium-container")!.appendChild(document.createElement("iframe"));
  const page = frame.contentDocument!;
  page.head.appendChild(page.createElement("base")).href = virtualResourceUrl(book.id, href);
  page.body.innerHTML = content;
  const range = page.createRange();
  range.setStart(page.querySelector("em")!.firstChild!, 0);
  range.setEnd(page.querySelector("strong")!.firstChild!, 4);
  page.getSelection()!.addRange(range);
  return frame;
}

it.each(["note", "highlight"])("anchors a %s to the selected repeat across inline markup before focus moves", async type => {
  const chapter = "OPS/river bank.xhtml";
  const { listeners, navigator, readingOrder } = await openRestoredReader(0, undefined, ["one.xhtml", chapter]);
  const decorations = vi.spyOn(navigator, "applyDecorations");
  const space = type === "note" ? "" : "\n  ";
  const quote = type === "note" ? "Riverside" : "River side";
  const highlight = `River${space}side`;
  // Each 64-unit window would cut an emoji in half.
  const before = "Passage 111: ".padStart(63, "a");
  const after = " by the bridge.".padEnd(63, "b");
  const other = selectInFrame("one.xhtml", `Elsewhere <em>River</em>${space}<strong>side</strong>`);
  const frame = selectInFrame(chapter, `<p>Passage 3: ${highlight}</p>
    <p>📖${before}<em>River</em>${space}<strong>side</strong>${after}📖</p>`);
  navigator.pool = { currentFrames: [{ iframe: other }, { iframe: frame }] };
  const page = frame.contentDocument!;
  const original = { ...readingOrder[1], title: "River", locations: { fragments: ["bank"] }, text: { highlight: quote } };
  await act(async () => listeners.textSelected({
    locator: Locator.deserialize(original), text: quote, targetFrameSrc: page.URL, x: 0, y: 0, width: 10, height: 10,
  }));
  page.getSelection()!.removeAllRanges();
  expect(document.querySelector(".selection-bar blockquote")!.textContent).toBe(quote);
  await act(async () => {
    if (type === "note") enterDraft("Annotation note", "A second crossing");
    const action = type === "note" ? ".primary-button" : ".secondary-button";
    document.querySelector<HTMLButtonElement>(`.selection-bar ${action}`)!.click();
    await settleReader();
  });
  const locator = { ...original, text: { before, highlight, after } };
  expect(await storage.db.annotations.toArray()).toMatchObject([{ type, quote, locator }]);
  const destination = Locator.deserialize(locator);
  expect(decorations).toHaveBeenCalledWith([expect.objectContaining({ locator: destination })], "annotations");
  await act(async () => document.querySelector<HTMLButtonElement>(".annotation-open")!.click());
  expect(navigator.go).toHaveBeenCalledWith(destination, expect.any(Boolean), expect.any(Function));
});

it.each(["wrong chapter", "stale frame", "changed selection", "no range"])("keeps the original locator with %s", async reason => {
  const { listeners, navigator } = await openRestoredReader(0);
  const href = reason === "wrong chapter" ? "two.xhtml" : "one.xhtml";
  const frame = selectInFrame(href, "First Riverside. Then <em>River</em><strong>side</strong> again.");
  navigator.pool = { currentFrames: [{ iframe: frame }] };
  const page = frame.contentDocument!;
  if (reason === "no range") page.getSelection()!.removeAllRanges();
  const text = reason === "changed selection" ? "First" : "Riverside";
  const locator = Locator.deserialize({ ...note.locator, text: { highlight: text } })!;
  await act(async () => listeners.textSelected({
    locator, text, targetFrameSrc: reason === "stale frame" ? "blob:previous" : page.URL, x: 0, y: 0, width: 10, height: 10,
  }));
  await act(async () => {
    document.querySelector<HTMLButtonElement>(".selection-bar .secondary-button")!.click();
    await settleReader();
  });
  expect((await storage.db.annotations.toArray())[0].locator).toEqual(locator.serialize());
});

async function selectPassage() {
  const { listeners } = await openRestoredReader(0);
  const selection = {
    locator: Locator.deserialize(note.locator), text: "Selected text", targetFrameSrc: "one.xhtml",
    x: 0, y: 0, width: 10, height: 10,
  };
  await act(async () => listeners.textSelected(selection));
  const dialog = document.querySelector(".selection-bar")!;
  const tags = dialog.querySelector("input")!;
  await act(async () => {
    enterDraft("Annotation note", "  A thought  ");
    enterDraft(tags, " one, two, one ");
    button("blue highlight")!.click();
  });
  const save = dialog.querySelector<HTMLButtonElement>(".primary-button")!;
  const highlight = dialog.querySelector<HTMLButtonElement>(".secondary-button")!;
  return { listeners, selection, dialog, save, highlight };
}

it.each(["note", "highlight"])("saves only the first %s action for a selection until the write settles", async type => {
  const { listeners, selection, dialog, save, highlight } = await selectPassage();
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const write = storage.saveReaderChange;
  const writes = vi.spyOn(storage, "saveReaderChange").mockImplementationOnce((...args) => held.then(() => write(...args)));
  const [first, second] = type === "note" ? [save, highlight] : [highlight, save];
  await act(async () => {
    first.click();
    first.click();
    second.click();
    button("Cancel annotation")!.click();
    button("green highlight")!.click();
    enterDraft(dialog.querySelector("textarea")!, "Other note");
    enterDraft(dialog.querySelector("input")!, "changed");
    listeners.textSelected({ ...selection, text: "Other text" });
    button("Back to library")!.click();
  });
  expect(writes).toHaveBeenCalledOnce();
  expect(button("Back to library")).toBeDisabled();
  expect(button("Back to library")).toHaveAccessibleDescription(/Saving notebook changes/);
  for (const control of dialog.querySelectorAll("button, input, textarea")) expect(control).toBeDisabled();
  await act(async () => {
    second.click();
    button("Cancel annotation")!.click();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    listeners.textSelected({ ...selection, text: "" });
  });
  expect(dialog).toBeVisible();
  expect(dialog.querySelector("blockquote")).toHaveTextContent(selection.text);
  expect(dialog.querySelector("textarea")).toHaveValue("  A thought  ");
  expect(dialog.querySelector("input")).toHaveValue(" one, two, one ");
  expect(button("blue highlight")).toHaveAttribute("aria-pressed", "true");
  await act(async () => {
    release();
    await writes.mock.results[0].value;
  });
  expect(writes).toHaveBeenCalledOnce();
  expect(dialog).not.toBeInTheDocument();
  expect(button("Back to library")).toBeEnabled();
  expect(document.querySelectorAll(".annotation-card")).toHaveLength(1);
  expect(await storage.db.annotations.toArray()).toMatchObject([{
    type, quote: selection.text, locator: selection.locator!.serialize(), note: "A thought", tags: ["one", "two"], color: "blue",
  }]);

  await act(async () => listeners.textSelected(selection));
  await act(async () => {
    document.querySelector<HTMLButtonElement>(".selection-bar .primary-button")!.click();
    await settleReader();
  });
  expect(await storage.db.annotations.count()).toBe(2);
  expect(document.querySelectorAll(".annotation-card")).toHaveLength(2);
});

it("keeps the selection draft editable for retry after a failed write", async () => {
  const { dialog, save } = await selectPassage();
  vi.spyOn(storage, "saveReaderChange").mockRejectedValueOnce(new Error("Storage unavailable"));
  await act(async () => save.click());
  expect(dialog.querySelector("[role=alert]")).toHaveTextContent(/try again/i);
  expect(dialog.querySelector("textarea")).toHaveValue("  A thought  ");
  expect(dialog.querySelector("input")).toHaveValue(" one, two, one ");
  expect(button("blue highlight")).toHaveAttribute("aria-pressed", "true");
  expect(button("Back to library")).toBeEnabled();
  for (const control of dialog.querySelectorAll("button, input, textarea")) expect(control).toBeEnabled();
  expect(await storage.db.annotations.count()).toBe(0);
  await act(async () => {
    save.click();
    await settleReader();
  });
  expect(dialog).not.toBeInTheDocument();
  expect(await storage.db.annotations.toArray()).toMatchObject([{ type: "note", note: "A thought", tags: ["one", "two"], color: "blue" }]);
});

it("keeps the selection for draft recovery if the book changed before saving", async () => {
  mockDialogs();
  const { dialog, highlight } = await selectPassage();
  await storage.db.books.put(replacement);
  await act(async () => {
    highlight.click();
    await settleReader();
  });
  expect(document.querySelector(".reader-header [role=alert]")).toHaveTextContent(/replaced in another tab/);
  expect(dialog).toBeVisible();
  expect(button("Back to library")).toBeEnabled();
  expect(await storage.db.annotations.count()).toBe(0);
  await act(refresh);
  await act(async () => draftReviewButton()!.click());
  expect(draftFields().map(field => field.value)).toEqual(["  A thought  ", " one, two, one "]);
});

it("keeps a changed optional note on selected text after removal", async () => {
  mockDialogs();
  const navigator = mockReaderNavigator();
  await storage.db.books.put({ ...book, manifest: { ...book.manifest, readingOrder: [note.locator] } });
  await act(refresh);
  await openFirst();
  await act(settleReader);
  const listeners = navigator.mock.calls[0][2];
  await act(async () => listeners.textSelected({
    locator: Locator.deserialize(note.locator), text: "Selected text", targetFrameSrc: "one.xhtml",
    x: 0, y: 0, width: 10, height: 10,
  }));
  await act(async () => {
    enterDraft("Annotation note", "Optional note");
    button("blue highlight")!.click();
  });
  await storage.removeBook(book);
  await act(refresh);
  expect(document.body).not.toHaveTextContent(/Optional note|Selected text/);
  await act(async () => draftReviewButton()!.click());
  expect(draftFields().map(field => field.value)).toEqual(["Optional note", ""]);
  expect(document.querySelector(".draft-review")).toHaveTextContent("blue highlight");
});

it.each(["Save", "Delete"])("keeps %s pending across panel changes and allows exit after success", async action => {
  await openNotes();
  const { writes, release } = holdNextAnnotationChange();
  if (action === "Save") {
    await act(async () => button("Edit annotation")!.click());
    await act(async () => enterDraft("Annotation note", "Revised"));
  }
  const submit = () => action === "Save" ? saveEdit() : button("Delete annotation")!;
  await act(async () => submit().click());
  await act(async () => button("Notes")!.click());
  const back = button("Back to library")!;
  expect(back).toBeDisabled();
  expect(back).toHaveAccessibleDescription(/Saving notebook changes/);
  await act(async () => back.click());
  expect(reader()).toBeVisible();
  await act(async () => button("Notes")!.click());
  expect(submit()).toBeDisabled();
  expect(action === "Save" ? cancelEdit() : button("Edit annotation")).toBeDisabled();
  await act(async () => {
    submit().click();
    release();
    await writes.mock.results[0].value;
  });
  expect(writes).toHaveBeenCalledOnce();
  expect(back).toBeEnabled();
  expect(back).not.toHaveAccessibleDescription();
  if (action === "Save") {
    expect(button("Edit annotation")).toBeEnabled();
    expect(await storage.db.annotations.get(note.id)).toMatchObject({ note: "Revised" });
  } else {
    expect(document.querySelector(".annotation-card")).toBeNull();
    expect(await storage.db.annotations.count()).toBe(0);
  }
  await act(async () => back.click());
  await vi.waitFor(() => expect(shelf()).toBeVisible());
  expect(draftReviewButton()).toBeNull();
});

it("keeps Back disabled until the last write settles and reports a conflict outside Notes", async () => {
  const latest = { ...note, note: "Newer note" };
  const second = { ...note, id: "second", note: "Second" };
  await storage.db.annotations.add(second);
  await openNotes();
  const { writes, release } = holdNextAnnotationChange();
  await act(async () => enterDraft("Filter notebook", note.note));
  await act(async () => button("Edit annotation")!.click());
  await act(async () => {
    enterDraft("Annotation note", "  My draft\n  ");
    enterDraft("Annotation tags", " one,  two, ");
    button("pink highlight")!.click();
  });
  await storage.db.annotations.put(latest);
  await act(async () => saveEdit().click());
  await act(async () => enterDraft("Filter notebook", second.note));
  await act(async () => {
    button("Delete annotation")!.click();
    await writes.mock.results[1].value;
  });
  await act(async () => button("Contents")!.click());
  expect(button("Back to library")).toBeDisabled();
  expect(document.querySelector(".reader-header [role=status]")).toHaveTextContent("Saving notebook changes");
  await act(async () => button("Back to library")!.click());
  await act(async () => {
    release();
    await writes.mock.results[0].value;
  });
  expect(button("Back to library")).toBeEnabled();
  expect(document.querySelector(".reader-header [role=alert]")).toHaveTextContent(/changed in another tab.*Notes/);
  expect(document.body).not.toHaveTextContent("My draft");
  await act(async () => button("Notes")!.click());
  expect(document.querySelector('[aria-label="Unsaved annotation note"]')).toHaveValue("  My draft\n  ");
  expect(document.querySelector('[aria-label="Unsaved annotation tags"]')).toHaveValue(" one,  two, ");
  expect(document.querySelector(".notes-panel")).toHaveTextContent("pink highlight");
  expect(await storage.db.annotations.toArray()).toEqual([latest]);
});

it.each(["Save", "Delete"])("reports a failed %s when Notes is closed and releases Back", async action => {
  await openNotes();
  if (action === "Save") {
    await act(async () => button("Edit annotation")!.click());
    await act(async () => enterDraft("Annotation note", "Keep me"));
  }
  vi.spyOn(storage, "changeAnnotation").mockRejectedValueOnce(new Error("Storage failed"));
  await act(async () => (action === "Save" ? saveEdit() : button("Delete annotation")!).click());
  await act(async () => button("Close panel")!.click());
  expect(button("Back to library")).toBeEnabled();
  expect(document.querySelector(".reader-header [role=alert]")).toHaveTextContent("could not be updated");
  await act(async () => button("Notes")!.click());
  if (action === "Save") expect(document.querySelector('[aria-label="Unsaved annotation note"]')).toHaveValue("Keep me");
  else expect(document.querySelector(".notes-panel [role=status]")).toHaveTextContent("Nothing was deleted");
  expect(await storage.db.annotations.toArray()).toEqual([note]);
});

it.each(["changed", "deleted"])("keeps a draft separate when the annotation was %s in another tab", async (change) => {
  await openNotes();
  await act(async () => button("Edit annotation")!.click());
  await act(async () => {
    enterDraft("Annotation note", "  My draft\n  ");
    enterDraft("Annotation tags", "one, two");
    button("pink highlight")!.click();
  });
  await act(async () => button("Contents")!.click());
  const latest = { ...note, note: "Current" };
  if (change === "changed") await storage.db.annotations.put(latest);
  else await storage.db.annotations.delete(note.id);
  await act(async () => button("Notes")!.click());
  await act(async () => {
    saveEdit().click();
    await settleReader();
  });
  await vi.waitFor(() => expect(document.querySelector(".notes-panel [role=alert]")).toHaveTextContent(change));
  expect(document.querySelector('[aria-label="Unsaved annotation note"]')).toHaveValue("  My draft\n  ");
  expect(document.querySelector('[aria-label="Unsaved annotation tags"]')).toHaveValue("one, two");
  expect(document.querySelector(".notes-panel")).toHaveTextContent("pink highlight");
  expect(document.querySelector(".annotation-edit-actions")).toBeNull();
  expect(await storage.db.annotations.toArray()).toEqual(change === "changed" ? [latest] : []);
  await act(async () => document.querySelector<HTMLButtonElement>(".notes-panel .secondary-button")!.click());
  expect(document.querySelector(".notes-panel [role=alert]")).toBeNull();
  if (change === "changed") {
    await act(async () => button("Edit annotation")!.click());
    expect(document.querySelector('[aria-label="Annotation note"]')).toHaveValue(latest.note);
  } else {
    expect(button("Edit annotation")).toBeNull();
  }
});

it("shows the current annotation instead of deleting a newer edit", async () => {
  await openNotes();
  const latest = { ...note, note: "Current" };
  await storage.db.annotations.put(latest);
  await act(async () => {
    button("Delete annotation")!.click();
    await storage.db.annotations.count();
  });
  await vi.waitFor(() => expect(document.querySelector(".notes-panel [role=status]")).toHaveTextContent("Nothing was deleted"));
  expect(document.querySelector(".annotation-open")).toHaveTextContent(latest.note);
  expect(await storage.db.annotations.toArray()).toEqual([latest]);
});

it.each(["JSON", ".annotations"])("reports added and skipped %s entries without duplicating cards", async format => {
  await openNotes();
  const entries = [{ ...note, note: "Older version" }, { ...note, id: "second", note: "Added" }];
  const exported = format === "JSON"
    ? notebooks.createAnnotationExport(book, entries, "json")
    : notebooks.createAnnotationArchive(book, entries);
  const picker = document.querySelector<HTMLInputElement>('input[accept^=".annotations"]')!;
  Object.defineProperty(picker, "files", { value: [new File([exported.content], exported.name)] });
  for (const summary of ["1 annotation imported. 1 skipped.", "0 annotations imported. 2 skipped."]) {
    await act(async () => {
      picker.dispatchEvent(new Event("change", { bubbles: true }));
      await storage.db.annotations.count();
    });
    await vi.waitFor(() => expect(document.querySelector(".notes-panel [role=status]"))
      .toHaveTextContent(`${summary} Existing entries kept. 1 skipped entry differs.`));
    expect(document.querySelector(".notes-panel")).not.toHaveTextContent("Older version");
    await act(async () => reviewButton("Review skipped changes")!.click());
    const incoming = document.querySelector('[aria-label="Incoming note"]');
    expect(incoming).toHaveValue("Older version");
    expect(incoming).toHaveAttribute("readonly");
    expect(document.querySelector('[aria-label="Saved note"]')).toHaveValue("Original");
    await act(async () => reviewButton("Dismiss review")!.click());
    expect(reviewButton("Review skipped changes")).toBeUndefined();
    expect(document.querySelector('[aria-label="Incoming note"]')).toBeNull();
    expect(document.querySelectorAll(".annotation-card")).toHaveLength(2);
    expect(document.querySelector(".notes-panel")).toHaveTextContent("Added");
    expect(document.querySelector(".notes-panel")).toHaveTextContent("Original");
    expect(await storage.db.annotations.count()).toBe(2);
  }
});

const reviewButton = (label: string) => Array.from(document.querySelectorAll<HTMLButtonElement>(".notes-panel button"))
  .find(action => action.textContent === label);

async function importFile(file: File) {
  const picker = document.querySelector<HTMLInputElement>('input[accept^=".annotations"]')!;
  Object.defineProperty(picker, "files", { configurable: true, value: [file] });
  await act(async () => {
    picker.dispatchEvent(new Event("change", { bubbles: true }));
    await settleReader();
  });
}

it("reviews one skipped change at a time against saved text without losing a draft", async () => {
  await openNotes();
  await act(async () => button("Edit annotation")!.click());
  await act(async () => enterDraft("Annotation note", "Local draft"));
  const saved = { ...note, note: "Saved elsewhere" };
  await storage.db.annotations.put(saved);
  const long = "  " + "語".repeat(10000) + "\nend  ";
  await importFile(new File([JSON.stringify({ annotations: [{ ...note, note: long }, { ...note, note: "Next change in file" }] })], "notes.json"));
  await vi.waitFor(() => expect(document.querySelector(".notes-panel [role=status]")).toHaveTextContent("2 skipped entries differ."));
  const field = () => document.querySelector('[aria-label="Incoming note"]');
  expect(field()).toBeNull();
  await act(async () => reviewButton("Review skipped changes")!.click());
  expect(field()).toHaveValue(long);
  expect(document.querySelector('[aria-label="Saved note"]')).toHaveValue("Saved elsewhere");
  await act(async () => reviewButton("Next change")!.click());
  expect(field()).toHaveValue("Next change in file");
  expect(document.querySelector(".notes-panel")).not.toHaveTextContent(long.trim());
  await act(async () => reviewButton("Previous change")!.click());
  expect(field()).toHaveValue(long);
  await importFile(new File(["{"], "broken.json"));
  await vi.waitFor(() => expect(document.querySelector(".notes-panel [role=status]")).toHaveTextContent("not valid JSON"));
  expect(field()).toBeNull();
  expect(reviewButton("Review skipped changes")).toBeUndefined();
  expect(document.querySelector('[aria-label="Annotation note"]')).toHaveValue("Local draft");
  expect(await storage.db.annotations.toArray()).toEqual([saved]);
});

it("keeps additions from overlapping imports but only shows the last selected file's review", async () => {
  await openNotes();
  const file = (label: string) => new File([JSON.stringify({ annotations: [
    { ...note, note: label }, { ...note, id: label, note: `Added ${label}` },
  ] })], "notes.json");
  const slow = file("first");
  const bytes = await slow.arrayBuffer();
  let release!: () => void;
  vi.spyOn(slow, "arrayBuffer").mockReturnValue(new Promise(resolve => { release = () => resolve(bytes); }));
  await importFile(slow);
  await importFile(file("second"));
  await vi.waitFor(() => expect(reviewButton("Review skipped changes")).toBeVisible());
  await act(async () => reviewButton("Review skipped changes")!.click());
  const field = () => document.querySelector('[aria-label="Incoming note"]');
  expect(field()).toHaveValue("second");
  await act(async () => {
    release();
    await vi.waitFor(async () => expect(await storage.db.annotations.count()).toBe(3));
  });
  await vi.waitFor(() => expect(document.querySelectorAll(".annotation-card")).toHaveLength(3));
  expect(field()).toHaveValue("second");
  expect(document.querySelector(".notes-panel [role=status]")).toHaveTextContent("1 annotation imported. 1 skipped.");
  await act(async () => button("Back to library")!.click());
  await vi.waitFor(() => expect(button("Open Other")).toBeVisible());
  await act(async () => button("Open Other")!.click());
  await vi.waitFor(() => expect(reader()).toHaveTextContent("Other"));
  await act(async () => button("Notes")!.click());
  expect(document.querySelector(".notes-panel")).toBeVisible();
  expect(field()).toBeNull();
  expect(reviewButton("Review skipped changes")).toBeUndefined();
});

function notebookFile(name: string, entries: typeof note[]) {
  const data = name.endsWith(".annotations")
    ? notebooks.createAnnotationArchive(book, entries)
    : notebooks.createAnnotationExport(book, entries, "json");
  return new File([data.content], name);
}

async function delayRead(file: File) {
  const bytes = await file.arrayBuffer();
  let release!: () => void;
  vi.spyOn(file, "arrayBuffer").mockReturnValueOnce(new Promise(resolve => { release = () => resolve(bytes); }));
  return () => act(async () => {
    release();
    await settleReader();
  });
}

const importWarning = () => document.querySelector(".notes-panel [role=alert]");
const importStatus = () => document.querySelector(".notes-panel [role=status]");

it.each([
  ["json", "JSON", "last"],
  ["annotations", ".annotations", "first"],
])("reports a damaged %s part that finishes %s without disturbing the latest review", async (extension, label, order) => {
  await openNotes();
  const first = notebookFile(`private-part-1-of-2.${extension}`, [{ ...note, id: "first", note: "Private first" }]);
  const broken = new File([first.slice(0, -1)], first.name);
  const second = notebookFile(`private-part-2-of-2.${extension}`, [
    { ...note, note: "Latest change" }, { ...note, id: "second", note: "Second part" },
  ]);
  const finishFailure = await delayRead(broken);
  const finishSuccess = order === "first" && await delayRead(second);
  await importFile(broken);
  await importFile(second);
  if (finishSuccess) {
    await finishFailure();
    expect(importWarning()).toHaveTextContent("selection 1");
    await finishSuccess();
  }
  await vi.waitFor(() => expect(reviewButton("Review skipped changes")).toBeVisible());
  await act(async () => reviewButton("Review skipped changes")!.click());
  if (!finishSuccess) await finishFailure();

  expect(importStatus()).toHaveTextContent("1 annotation imported. 1 skipped.");
  expect(document.querySelector('[aria-label="Incoming note"]')).toHaveValue("Latest change");
  expect(importWarning()).toHaveTextContent(`Import failed for selection 1 (${label} part 1 of 2)`);
  expect(importWarning()).toHaveTextContent("Use Import to try again");
  expect(document.querySelector(".notes-panel")).not.toHaveTextContent(/private|part 2 of 2/i);
  expect(await storage.db.annotations.count()).toBe(2);

  await importFile(first);
  await vi.waitFor(() => expect(importStatus()).toHaveTextContent("1 annotation imported."));
  expect(importWarning()).toBeNull();
  expect(reviewButton("Review skipped changes")).toBeUndefined();
  await importFile(first);
  await vi.waitFor(() => expect(importStatus()).toHaveTextContent("0 annotations imported. 1 skipped."));
  expect(document.querySelectorAll(".annotation-card")).toHaveLength(3);
  expect(await storage.db.annotations.count()).toBe(3);
});

it("resolves only matching part failures on a skipped retry, even before a slow failure arrives", async () => {
  await openNotes();
  const names = ["a-part-1-of-2.json", "b-part-1-of-2.json", "a-part-1-of-2.annotations"];
  const failures = names.map(name => new File(["{"], name));
  const finish = await Promise.all(failures.map(delayRead));
  for (const file of failures) await importFile(file);
  await importFile(notebookFile(names[0], [note]));
  await vi.waitFor(() => expect(importStatus()).toHaveTextContent("0 annotations imported. 1 skipped."));
  for (const release of finish) await release();
  expect(importWarning()).not.toHaveTextContent("selection 1");
  expect(importWarning()).toHaveTextContent("selection 2 (JSON part 1 of 2)");
  expect(importWarning()).toHaveTextContent("selection 3 (.annotations part 1 of 2)");

  await importFile(new File(["{"], names[1]));
  await vi.waitFor(() => expect(importStatus()).toHaveTextContent("not valid JSON"));
  expect(importWarning()).toHaveTextContent("selection 2");
  await importFile(notebookFile(names[1], [note]));
  await vi.waitFor(() => expect(importWarning()).not.toHaveTextContent("selection 2"));
  expect(importWarning()).toHaveTextContent("selection 3");
  expect(await storage.db.annotations.toArray()).toEqual([note]);

  await act(async () => button("Back to library")!.click());
  await vi.waitFor(() => expect(button("Open Other")).toBeVisible());
  await act(async () => button("Open Other")!.click());
  await vi.waitFor(() => expect(reader()).toHaveTextContent("Other"));
  await act(async () => button("Notes")!.click());
  expect(document.querySelector(".notes-panel")).toBeVisible();
  expect(importWarning()).toBeNull();
});

it("keeps ambiguous same-name failures private and dismissible", async () => {
  await openNotes();
  const slow = new File([], "notes.json");
  let fail!: () => void;
  vi.spyOn(slow, "arrayBuffer").mockReturnValueOnce(new Promise((_, reject) => {
    fail = () => reject(new Error("Private read error"));
  }));
  await importFile(slow);
  await importFile(notebookFile("notes.json", [note]));
  await vi.waitFor(() => expect(importStatus()).toHaveTextContent("0 annotations imported. 1 skipped."));
  await act(async () => fail());
  expect(importWarning()).toHaveTextContent("Import failed for selection 1.");
  expect(document.querySelector(".notes-panel")).not.toHaveTextContent(/private|notes.json/i);
  await act(async () => reviewButton("Dismiss import warnings")!.click());
  expect(importWarning()).toBeNull();
  expect(reviewButton("Import")).toHaveFocus();
  expect(importStatus()).toHaveTextContent("0 annotations imported. 1 skipped.");
});

it("keeps the latest error actionable when an earlier success arrives with private changes", async () => {
  await openNotes();
  const slow = notebookFile("notes.json", [
    { ...note, note: "Private difference" }, { ...note, id: "new", note: "Added" },
  ]);
  const finish = await delayRead(slow);
  await importFile(slow);
  await importFile(new File(["bad"], "part.annotations"));
  await vi.waitFor(() => expect(importStatus()).toHaveTextContent(/damaged.*Nothing was imported.*Try another copy/));
  await finish();
  await vi.waitFor(() => expect(document.querySelectorAll(".annotation-card")).toHaveLength(2));
  expect(importStatus()).toHaveTextContent(/damaged.*Try another copy/);
  expect(reviewButton("Review skipped changes")).toBeUndefined();
  expect(document.querySelector(".notes-panel")).not.toHaveTextContent("Private difference");
  expect(importWarning()).toBeNull();
});

async function clickExport(format: string) {
  const actions = document.querySelectorAll<HTMLElement>(".export-row > *");
  await act(async () => {
    Array.from(actions).find(action => action.textContent === `Export ${format}`)!.click();
    await storage.db.annotations.count();
  });
}

it("offers one download per part and checks for a missed replacement before each click", async () => {
  const downloads = await openNotes();
  const files = [1, 2].map(index => new File([`saved ${index}`], `first-annotations-part-${index}-of-2.json`));
  vi.spyOn(notebooks, "createAnnotationDownloads").mockReturnValueOnce(files);
  const parts = () => document.querySelectorAll<HTMLButtonElement>('[aria-label="Notebook parts"] button');
  await clickExport("JSON");
  await vi.waitFor(() => expect(parts()).toHaveLength(2));
  expect(document.querySelector(".notes-panel [role=status]")).toHaveTextContent("Download and import every part");
  expect(parts()[1]).toHaveAccessibleName("Download JSON part 2 of 2");
  expect(downloads).toHaveLength(0);
  await act(async () => parts()[1].click());
  await vi.waitFor(() => expect(downloads).toHaveLength(1));
  expect(downloads[0].name).toBe(files[1].name);
  expect(await downloads[0].text()).toBe("saved 2");

  await storage.db.books.put(replacement);
  await act(async () => parts()[0].click());
  await vi.waitFor(() => expect(document.querySelector(".notes-panel [role=alert]")).toHaveTextContent("replaced"));
  expect(parts()).toHaveLength(0);
  expect(downloads).toHaveLength(1);
});

it("clears old parts when an entry won't fit and still exports Markdown", async () => {
  const downloads = await openNotes();
  vi.spyOn(notebooks, "createAnnotationDownloads")
    .mockReturnValueOnce([new File([], "1.json"), new File([], "2.json")])
    .mockReturnValueOnce([]);
  await clickExport("JSON");
  await vi.waitFor(() => expect(document.querySelector(".notes-panel")).toHaveTextContent("Download JSON part"));
  await clickExport(".annotations");
  await vi.waitFor(() => expect(document.querySelector(".notes-panel [role=alert]")).toHaveTextContent(/10 MiB.*Markdown/));
  expect(document.querySelector(".notes-panel")).not.toHaveTextContent("Download JSON part");
  expect(downloads).toHaveLength(0);
  await clickExport("Markdown");
  await vi.waitFor(() => expect(downloads).toHaveLength(1));
  expect(downloads[0].name).toBe("first-annotations.md");
});

it.each([
  ["JSON", "first-annotations.json"],
  ["Markdown", "first-annotations.md"],
  [".annotations", "first.annotations"],
])("exports the latest saved notebook as %s without disturbing a filtered draft", async (format, filename) => {
  const removed = { ...note, id: "removed", note: "Deleted" };
  await storage.db.annotations.add(removed);
  const downloads = await openNotes();
  await act(async () => enterDraft("Filter notebook", "Original"));
  await act(async () => button("Edit annotation")!.click());
  await act(async () => enterDraft("Annotation note", "Draft"));

  // The other tab commits changes without notifying the open panel.
  const edited = { ...note, note: "Edited", tags: ["new"], color: "green" as const };
  const added = { ...note, id: "added", note: "Added", createdAt: 2, updatedAt: 2 };
  const unrelated = { ...note, id: "foreign", bookId: other.id, note: "Unrelated" };
  await storage.db.annotations.delete(removed.id);
  await storage.db.annotations.bulkPut([edited, added, unrelated]);

  await clickExport(format);
  await vi.waitFor(() => expect(downloads).toHaveLength(1));
  const [file] = downloads;
  expect(file.name).toBe(filename);
  if (format === "JSON") {
    expect(JSON.parse(await file.text()).annotations).toEqual([edited, added]);
  } else if (format === "Markdown") {
    const text = await file.text();
    expect(text).toMatch(/Edited.*Tags: `new`.*Added.*Tags: `initial`/s);
    expect(text).not.toMatch(/Original|Deleted|Draft|Unrelated/);
  } else {
    const archive = unzipSync(new Uint8Array(await file.arrayBuffer()));
    const set = JSON.parse(strFromU8(archive["annotations.json"]));
    expect(set.items).toMatchObject([
      { body: { value: edited.note, tags: edited.tags, color: edited.color } },
      { body: { value: added.note } },
    ]);
  }
  expect(document.querySelector('[aria-label="Filter notebook"]')).toHaveValue("Original");
  expect(document.querySelector('[aria-label="Annotation note"]')).toHaveValue("Draft");
  expect(await storage.db.annotations.bulkGet([edited.id, added.id, unrelated.id, removed.id]))
    .toEqual([edited, added, unrelated, undefined]);
});

const appearanceButton = (name: string) => Array.from(document.querySelectorAll<HTMLButtonElement>(".appearance-form button"))
  .find(control => control.textContent === name)!;
const appearanceToggle = (name: string) => Array.from(document.querySelectorAll(".appearance-form .toggle-control"))
  .find(label => label.querySelector("strong")?.textContent === name)!.querySelector("input")!;

async function openAppearance() {
  await openFirst();
  await act(async () => {
    button("Appearance")!.click();
    await settleReader();
  });
  await vi.waitFor(() => expect(document.querySelector(".appearance-form")).toBeVisible());
}

it("locks the screen reader layout until explicitly switched off", async () => {
  await openAppearance();
  const flow = document.querySelector<HTMLButtonElement>(".reader-footer .flow-toggle")!;
  const click = (control: HTMLElement) => act(async () => {
    control.click();
    await settleReader();
  });
  await click(appearanceButton("night"));
  await click(appearanceToggle("Screen reader mode"));
  await click(appearanceButton("Two"));
  await click(flow);
  expect(await storage.db.preferences.get(book.id)).toMatchObject({
    theme: "night", screenReaderMode: true, flow: "scrolled", columnCount: 1,
  });
  expect(appearanceButton("Two")).toBeDisabled();
  expect(flow).toBeDisabled();
  expect(flow).toHaveAccessibleDescription(/screen reader mode/i);
  await click(appearanceButton("BookBalanced defaults"));
  expect(appearanceToggle("Screen reader mode")).toBeChecked();
  await click(appearanceToggle("Screen reader mode"));
  await click(appearanceButton("Two"));
  await click(flow);
  expect(await storage.db.preferences.get(book.id)).toMatchObject({
    theme: "night", screenReaderMode: false, flow: "paginated", columnCount: 2,
  });
});

it("uses the screen reader layout for an inconsistent saved copy without rewriting it", async () => {
  const stored = { ...await storage.getPreferences(book.id), screenReaderMode: true, columnCount: 2 as const };
  await storage.db.preferences.put(stored);
  await openAppearance();
  expect(document.querySelector(".flow-toggle")).toHaveTextContent("Continuous");
  expect(appearanceButton("One")).toHaveAttribute("aria-pressed", "true");
  expect(await storage.db.preferences.get(book.id)).toEqual(stored);
});

it("keeps the screen reader layout when a stale tab requests two columns", async () => {
  await openAppearance();
  const latest = {
    ...await storage.getPreferences(book.id), screenReaderMode: true, flow: "scrolled" as const, reduceMotion: true,
  };
  await storage.db.preferences.put(latest);
  await act(async () => {
    appearanceButton("Two").click();
    await settleReader();
  });
  expect(await storage.db.preferences.get(book.id)).toEqual(latest);
  expect(appearanceToggle("Screen reader mode")).toBeChecked();
  expect(appearanceButton("One")).toHaveAttribute("aria-pressed", "true");
});

it("keeps another tab’s accessibility settings when changing only the theme", async () => {
  await openAppearance();
  const latest = {
    ...await storage.getPreferences(book.id),
    screenReaderMode: true, flow: "scrolled" as const, reduceMotion: true, fontSize: 130,
  };
  await storage.db.preferences.put(latest);
  await act(async () => {
    appearanceButton("night").click();
    await settleReader();
  });

  expect(await storage.db.preferences.get(book.id)).toEqual({ ...latest, theme: "night" });
  expect(appearanceToggle("Screen reader mode")).toBeChecked();
  expect(appearanceToggle("Reduce motion")).toBeChecked();
  expect(document.querySelector(".flow-toggle")).toHaveTextContent("Continuous");
});

it("keeps another tab’s theme while applying screen reader mode and rapid edits", async () => {
  await openAppearance();
  await storage.db.preferences.put({
    ...await storage.getPreferences(book.id), theme: "night", columnCount: 2,
  });
  await act(async () => {
    appearanceToggle("Screen reader mode").click();
    appearanceToggle("Reduce motion").click();
    await settleReader();
  });

  expect(await storage.db.preferences.get(book.id)).toMatchObject({
    theme: "night", screenReaderMode: true, flow: "scrolled", columnCount: 1, reduceMotion: true,
  });
  expect(appearanceButton("night")).toHaveAttribute("aria-pressed", "true");
  expect(appearanceToggle("Screen reader mode")).toBeChecked();
});

it("ignores an older preference result after newer controls have saved", async () => {
  await openAppearance();
  await storage.db.preferences.put({ ...await storage.getPreferences(book.id), readingRuler: true });
  let release!: () => void;
  const held = new Dexie.Promise<void>(resolve => { release = resolve; });
  const save = storage.savePreferences;
  const writes = vi.spyOn(storage, "savePreferences").mockImplementationOnce((...args) =>
    save(...args).then(saved => held.then(() => saved)));

  await act(async () => {
    appearanceButton("night").click();
    await settleReader();
    appearanceButton("sepia").click();
    await settleReader();
  });
  await act(async () => {
    release();
    await writes.mock.results[0].value;
  });
  expect(appearanceButton("sepia")).toHaveAttribute("aria-pressed", "true");
  expect(appearanceToggle("Reading ruler")).toBeChecked();
  expect(await storage.db.preferences.get(book.id)).toMatchObject({ theme: "sepia", readingRuler: true });
});

it("warns about an unsaved setting when the reader missed a reimport", async () => {
  await openNotes();
  await storage.db.books.put({ ...book, importRevision: "fresh" });
  const toggle = document.querySelector<HTMLButtonElement>(".reader-footer .flow-toggle")!;
  await act(async () => {
    toggle.click();
    await storage.db.preferences.count();
  });
  await vi.waitFor(() => expect(document.querySelector(".reader-header [role=alert]")).toHaveTextContent(/replaced.*won’t be saved/));
  expect(await storage.db.preferences.get(book.id)).toBeUndefined();
});

it.each(["removed", "restored", "replaced", "read error"])("stops a notebook export after %s", async (change) => {
  const downloads = await openNotes();
  if (change === "removed") await storage.removeBook(book);
  else if (change === "restored") await storage.db.books.put(replacement);
  else if (change === "replaced") await storage.db.books.put({ ...book, importRevision: "fresh" });
  else vi.spyOn(storage, "getAnnotationExportSnapshot").mockRejectedValueOnce(new Error("Read failed"));

  await clickExport("JSON");
  await vi.waitFor(() => expect(document.querySelector(".notes-panel [role=alert]"))
    .toHaveTextContent(change === "read error" ? "could not be exported" : change));
  expect(downloads).toHaveLength(0);
});

it("keeps the most recent unfinished read in the banner regardless of shelf filters", async () => {
  await storage.db.books.bulkPut([
    { ...book, lastOpenedAt: 3, progress: .42 },
    { ...other, lastOpenedAt: 5, progress: 0 },
    { ...book, id: "done", title: "Done", lastOpenedAt: 7, progress: 1 },
  ]);
  await act(refresh);
  expect(button("Resume reading — First")).toBeVisible();
  expect(document.querySelector(".banner-progress")).toHaveTextContent("42% read");
  await act(async () => document.querySelectorAll<HTMLButtonElement>(".library-filter button")[1].click());
  expect(button("Open First")).toBeNull();
  expect(button("Open Other")).toBeVisible();
  await act(async () => {
    button("Resume reading — First")!.click();
    await settleReader();
  });
  expect(reader()).toHaveTextContent("First");
});

async function startDiscoveryImport(from: string) {
  mockDialogs();
  await storage.db.books.clear();
  await act(refresh);
  const header = document.querySelector<HTMLButtonElement>(".library-actions button")!;
  const opener = from === "Discover" ? header : from === "Browse all"
    ? document.querySelector<HTMLButtonElement>('[aria-label="Starter shelf"] .text-button')!
    : button("Discover Dracula")!;
  opener.focus();
  await act(async () => opener.click());
  const dialog = document.querySelector<HTMLDialogElement>(".discovery-dialog")!;
  const action = button("Import free EPUB — Dracula")!;
  if (from === "Discover Dracula") expect(action).toHaveFocus();
  else action.focus();

  let finish!: (ok: boolean) => void;
  vi.stubGlobal("fetch", () => new Promise(resolve => {
    finish = ok => resolve({ ok, blob: async () => new NodeBlob(["PK\x03\x04"]) });
  }));
  await act(async () => {
    action.click();
    action.blur(); // jsdom does not blur a button when it becomes disabled.
  });
  expect(action).toBeDisabled();
  expect(document.body).toHaveFocus();
  return { dialog, opener, header, finish, close: button("Close discovery")! };
}

it.each(["Discover Dracula", "Browse all"])("recovers focus after importing from %s removes the starter shelf", async from => {
  const { dialog, opener, header, finish, close } = await startDiscoveryImport(from);
  vi.spyOn(epub, "importEpub").mockResolvedValue({
    book: { ...book, title: "Dracula" }, resources: [], generatedIdentifier: false,
  });
  const history = vi.spyOn(reading, "getWeeklyReadingMinutes");
  await act(async () => {
    finish(true);
    await vi.waitFor(() => expect(history).toHaveBeenCalled());
    await history.mock.results[0].value;
  });
  expect(dialog).toHaveTextContent("imported locally");
  expect(opener).not.toBeInTheDocument();
  expect(close).toHaveFocus();

  // Simulate Escape's default action or a backdrop click, then the browser's queued close event.
  if (from === "Discover Dracula") {
    expect(dialog.dispatchEvent(new Event("cancel", { cancelable: true }))).toBe(true);
    dialog.close();
  } else dialog.click();
  expect(dialog.open).toBe(false);
  close.blur();
  dialog.dispatchEvent(new Event("close"));
  expect(header).toHaveFocus();
});

it.each(["Discover Dracula", "Discover"])("keeps a usable focus target after a failed download from %s", async from => {
  const { dialog, opener, finish, close } = await startDiscoveryImport(from);
  const details = dialog.querySelector<HTMLAnchorElement>('a[aria-label="Details for Dracula"]')!;
  if (from === "Discover") details.focus();
  await act(async () => finish(false));
  expect(dialog.querySelector(".catalog-warning")).toBeVisible();
  expect(from === "Discover" ? details : close).toHaveFocus();
  close.click();
  expect(dialog.open).toBe(false);
  dialog.dispatchEvent(new Event("close"));
  expect(opener).toHaveFocus();
});

it("ignores a queued close event after reopening Discover", async () => {
  mockDialogs();
  await storage.db.books.clear();
  await act(refresh);
  const dialog = document.querySelector<HTMLDialogElement>(".discovery-dialog")!;
  await act(async () => button("Discover Dracula")!.click());
  button("Close discovery")!.click();
  await act(async () => button("Discover Frankenstein")!.click());
  dialog.dispatchEvent(new Event("close"));
  expect(button("Import free EPUB — Frankenstein")).toHaveFocus();
});

it("keeps a web response out of the EPUB importer and offers the correct book page", async () => {
  mockDialogs();
  const importer = vi.spyOn(epub, "importEpub");
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, blob: async () => new NodeBlob(["<!doctype html>"]) }));
  await act(async () => document.querySelector<HTMLButtonElement>(".library-actions button")!.click());
  await act(async () => document.querySelector<HTMLButtonElement>("#discover-dracula")!.click());
  const warning = document.querySelector(".catalog-warning");
  expect(warning).toHaveTextContent("Import EPUB");
  expect(warning?.querySelector("a")).toHaveAttribute("href", "https://standardebooks.org/ebooks/bram-stoker/dracula");
  expect(importer).not.toHaveBeenCalled();
  expect(await storage.db.books.count()).toBe(2);
});

it("shows a replacement cover when a saved cover image fails to decode", async () => {
  await storage.db.resources.put({ bookId: book.id, path: "bad.jpg", mediaType: "image/jpeg", blob: new NodeBlob(["bad"]) as unknown as Blob });
  await storage.db.books.put({ ...book, coverPath: "bad.jpg" });
  captureDownloads();
  await act(refresh);
  await vi.waitFor(() => expect(button("Open First")!.querySelector("img")).not.toBeNull());
  await act(async () => { button("Open First")!.querySelector("img")!.dispatchEvent(new Event("error")); });
  expect(button("Open First")!.querySelector(".generated-cover")).toHaveTextContent("First");
});
