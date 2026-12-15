import { Locator, type Publication } from "@readium/shared";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { adjacentResourceLocator, loadSpeechSegments, SPEECH_BATCH_SIZE, splitSentences } from "./read-aloud";
import type { BookRecord } from "./types";

describe("read aloud helpers", () => {
  it("splits prose into sentence-sized speech segments", () => {
    expect(Array.from(splitSentences("First sentence. Second question? Last one!", "en"), segment => segment.text))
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
    const opening = await loadSpeechSegments(publication, book, chapter).next();
    expect(opening.value).toMatchObject([{ text: "Chapter two" }, { text: "First sentence." }]);

    page.body.innerHTML += `<p>${"Earlier. ".repeat(5_001)}</p><p id="last">Last sentence.</p>`;
    Object.defineProperty(Object.getPrototypeOf(page.createRange()), "getClientRects", { value(this: Range) {
      return this.startContainer.parentElement?.id === "last" ? [new DOMRect(10, 5, 40, 20)] : [];
    } });
    const last = await loadSpeechSegments(publication, book, chapter.copyWithLocations({ progression: 1 }), true, page).next();
    expect(last.value).toMatchObject([{ text: "Last sentence." }]);
  });

  it.each(["Intl", "fallback"])("resumes inside one long paragraph with exact offsets and filtered notes (%s)", async mode => {
    vi.stubGlobal("CSS", { escape: (value: string) => value });
    if (mode === "fallback") vi.stubGlobal("Intl", Object.create(Intl, { Segmenter: { value: undefined } }));
    onTestFinished(() => { vi.unstubAllGlobals(); });
    const link = { href: "long.xhtml", type: "application/xhtml+xml" };
    const book = { manifest: { readingOrder: [link] } } as BookRecord;
    const line = (index: number) => `Line ${String(index).padStart(4, "0")}.`;
    const prose = Array.from({ length: 5_001 }, (_, i) => line(i + 1)).join(" ");
    const readAsString = vi.fn(async () => `<html xmlns="http://www.w3.org/1999/xhtml"
      xmlns:epub="http://www.idpf.org/2007/ops"><body>
      <p id="prose">${prose}<br/>Last line.</p>
      <p epub:type="footnote">Skipped footnote.</p><p>End.</p></body></html>`);
    const publication = { get: () => ({ readAsString }) } as unknown as Publication;
    const batches = loadSpeechSegments(publication, book, new Locator(link));
    let count = 0;
    for await (const batch of batches) {
      expect(batch.length).toBeGreaterThan(0);
      expect(batch.length).toBeLessThanOrEqual(SPEECH_BATCH_SIZE);
      expect(batch.map(item => item.text)).toEqual(batch.map((_, i) => {
        const number = count + i + 1;
        return number <= 5_001 ? line(number) : number === 5_002 ? "Last line." : "End.";
      }));
      if (count) {
        expect(batch[0]).toMatchObject({
          id: `long.xhtml:0:${count * "Line 0000. ".length}`,
          offset: count * "Line0000.".length,
          locator: { text: { highlight: line(count + 1), before: expect.stringContaining(line(count)) } },
        });
      }
      count += batch.length;
    }
    expect(count).toBe(5_003);
    expect(readAsString).toHaveBeenCalledOnce();
  });
});
