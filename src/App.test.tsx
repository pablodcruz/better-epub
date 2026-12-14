import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import App from "./App";
import * as storage from "./lib/db";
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
