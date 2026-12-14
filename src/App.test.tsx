import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import App from "./App";
import * as storage from "./lib/db";
import * as epub from "./lib/epub";
import type { BookRecord } from "./lib/types";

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
  await vi.waitFor(() => expect(button("Open First")).toBeVisible());
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function openFirst() {
  await act(async () => button("Open First")!.click());
  await vi.waitFor(() => expect(reader()).toHaveTextContent("First"));
}

it("reports an import conflict and still shows other files in the same selection", async () => {
  const added = { ...book, id: "third", title: "Third" };
  vi.spyOn(epub, "importEpub")
    .mockResolvedValueOnce({ book: replacement, resources: [] })
    .mockResolvedValueOnce({ book: added, resources: [] });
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

it("returns to the remaining books and never auto-opens a later replacement", async () => {
  await openFirst();
  await storage.removeBook(book.id);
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
  await storage.removeBook(other.id);
  await act(refresh);
  expect(reader()).toHaveTextContent("First");
  await storage.db.books.put(replacement);
  await act(refresh);
  expect(reader()).toHaveTextContent("Replacement");
});

it("cancels an in-flight open when the last book disappears", async () => {
  await storage.removeBook(other.id);
  let finish!: (found: boolean) => void;
  const opening = new Promise<boolean>((resolve) => { finish = resolve; });
  vi.spyOn(storage, "updateBook").mockReturnValueOnce(opening);
  await act(async () => button("Open First")!.click());
  await storage.removeBook(book.id);
  await act(refresh);
  expect(shelf()).toHaveTextContent("Bring your own books");
  await storage.db.books.put(replacement);
  await act(refresh);
  await act(async () => finish(true));
  expect(button("Open Replacement")).toBeVisible();
});

it("handles a stale shelf before the removal notification arrives", async () => {
  await storage.removeBook(book.id);
  await act(async () => button("Open First")!.click());
  await vi.waitFor(() => expect(shelf()).toHaveTextContent(/removed from your library/));
  await vi.waitFor(() => expect(button("Open First")).toBeNull());
});

it("discards a delayed missing-book read after a newer restore was already loaded", async () => {
  await openFirst();
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  vi.spyOn(storage, "getStorageStatus").mockImplementationOnce(async () => {
    await held;
    return { persisted: false, usage: 0, quota: 0 };
  });
  await storage.removeBook(book.id);
  // The next write runs after the outstanding books read in IndexedDB.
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

async function openNotes() {
  vi.stubGlobal("URL", class extends URL {
    static createObjectURL() { return "blob:test"; }
    static revokeObjectURL() {}
  });
  await storage.db.annotations.add(note);
  await openFirst();
  await act(async () => button("Notes")!.click());
  await vi.waitFor(() => expect(button("Edit annotation")).toBeVisible());
}

function enterDraft(label: string, value: string) {
  const field = document.querySelector(`[aria-label="${label}"]`)!;
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
  field.dispatchEvent(new Event("input", { bubbles: true }));
}

it.each(["changed", "deleted"])("keeps a draft separate when the annotation was %s in another tab", async (change) => {
  await openNotes();
  await act(async () => button("Edit annotation")!.click());
  await act(async () => {
    enterDraft("Annotation note", "  My draft\n  ");
    enterDraft("Annotation tags", "one, two");
    button("pink highlight")!.click();
  });
  const latest = { ...note, note: "Current" };
  if (change === "changed") await storage.db.annotations.put(latest);
  else await storage.db.annotations.delete(note.id);
  await act(async () => {
    document.querySelector<HTMLButtonElement>(".annotation-edit-actions .primary-button")!.click();
    await storage.db.annotations.count();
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
