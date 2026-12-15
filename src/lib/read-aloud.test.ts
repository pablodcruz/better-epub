import { Locator, type Publication } from "@readium/shared";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { adjacentResourceLocator, loadSpeechSegments, splitSentences } from "./read-aloud";
import type { BookRecord } from "./types";

describe("read aloud helpers", () => {
  it("splits prose into sentence-sized speech segments", () => {
    expect(splitSentences("First sentence. Second question? Last one!", "en").map((segment) => segment.text))
      .toEqual(["First sentence.", "Second question?", "Last one!"]);
  });

  it("moves between publication resources", () => {
    const book = { manifest: { readingOrder: [
      { href: "one.xhtml", type: "application/xhtml+xml" },
      { href: "two.xhtml", type: "application/xhtml+xml" },
    ] } } as BookRecord;
    expect(adjacentResourceLocator(book, "one.xhtml", 1)?.href).toBe("two.xhtml");
    expect(adjacentResourceLocator(book, "two.xhtml", 1)).toBeUndefined();
  });

  it("starts a new chapter normally and can start on the last page beyond the queue limit", async () => {
    vi.stubGlobal("CSS", { escape: (value: string) => value });
    const frame = document.body.appendChild(document.createElement("iframe"));
    onTestFinished(() => { frame.remove(); vi.unstubAllGlobals(); });
    const page = frame.contentDocument!;
    const link = { href: "two.xhtml", type: "text/html" };
    const chapter = new Locator(link);
    const book = { manifest: { readingOrder: [link] } } as BookRecord;
    const read = () => Promise.resolve(page.documentElement.outerHTML);
    const publication = { get: () => ({ readAsString: read }) } as unknown as Publication;
    page.body.innerHTML = "<h1>Chapter two</h1><p>First sentence.</p>";
    const opening = await loadSpeechSegments(publication, book, chapter);
    expect(opening.map(item => item.text)).toEqual(["Chapter two", "First sentence."]);

    page.body.innerHTML += `<p>${"Earlier. ".repeat(5_001)}</p><p id="last">Last sentence.</p>`;
    Object.defineProperty(Object.getPrototypeOf(page.createRange()), "getClientRects", { value(this: Range) {
      return this.startContainer.parentElement?.id === "last" ? [new DOMRect(10, 5, 40, 20)] : [];
    } });
    const last = await loadSpeechSegments(publication, book, chapter.copyWithLocations({ progression: 1 }), true, page);
    expect(last.map(item => item.text)).toEqual(["Last sentence."]);
  });
});
