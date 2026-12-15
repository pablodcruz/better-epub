import { describe, expect, it } from "vitest";
import { createBookSearch, findResourceMatches, searchBreaks } from "./search";

describe("book search", () => {
  it("returns every occurrence with a precise text locator", () => {
    const results = findResourceMatches({
      href: "chapter.xhtml",
      type: "application/xhtml+xml",
      title: "Opening",
      text: "Before useful phrase after. Another USEFUL\n phrase appears.",
      spineIndex: 1,
      spineLength: 4,
    }, "useful phrase");

    expect(results).toHaveLength(2);
    expect(results[0].locator).toMatchObject({
      href: "chapter.xhtml",
      title: "Opening",
      text: { highlight: "useful phrase" },
    });
    expect(results[1].locator.text.highlight).toBe("USEFUL\n phrase");
    expect(results[0].locator.locations.totalProgression).toBeGreaterThanOrEqual(0.25);
  });

  const chapter = { href: "chapter.xhtml", type: "application/xhtml+xml", title: "Opening", spineIndex: 1, spineLength: 4 };

  function fromMarkup(html: string) {
    const { body } = new DOMParser().parseFromString(
      `<html xmlns="http://www.w3.org/1999/xhtml"><body>${html}</body></html>`, "application/xhtml+xml",
    );
    return { ...chapter, text: body.textContent, breaks: searchBreaks(body) };
  }

  it("separates blocks on both sides without splitting inline words or altering raw locator text", () => {
    const resource = fromMarkup("İ📖<h2>Blue</h2>sky<div>op<em>en</em><br/><br/>s<span>ky</span></div>now");
    const [result] = findResourceMatches(resource, "open sky", 100, "en-US");
    expect(result.snippet).toBe("İ📖 Blue sky open sky now");
    expect(result.id).toBe("chapter.xhtml:10:17");
    expect(result.locator.text).toEqual({ before: "İ📖Bluesky", highlight: "opensky", after: "now" });
    expect(result.locator.locations.progression).toBeCloseTo(10 / 20);
    expect(findResourceMatches(resource, "opensky")).toHaveLength(0);
    expect(findResourceMatches(resource, "blue sky")).toHaveLength(1);
    expect(findResourceMatches(resource, "sky now")).toHaveLength(1);
    expect(findResourceMatches(resource, "op en")).toHaveLength(0);
  });

  it("collapses block boundaries with existing whitespace, including across lists and table cells", () => {
    const resource = fromMarkup("<ul><li>one </li><li>\n two</li></ul><table><tr><td>three</td><td>four</td></tr></table>");
    const [result] = findResourceMatches(resource, "one two three four");
    expect(result.snippet).toBe("one two three four");
    expect(result.locator.text.highlight).toBe("one \n twothreefour");
  });

  it("keeps the source offsets of a phrase across a paragraph break on the next page of results", async () => {
    const resource = fromMarkup("<p>open sky.</p>".repeat(50) + "<p>open</p><p>sky.</p>");
    const read = createBookSearch("open sky", 1, async () => resource);
    const { signal } = new AbortController();
    expect(await read(0, signal)).toMatchObject({ complete: false, count: 50 });
    const page = await read(1, signal);
    expect(page).toMatchObject({ complete: true, count: 51, offset: 50 });
    expect(page.results[0].id).toBe("chapter.xhtml:450:457");
    expect(page.results[0].locator.text.highlight).toBe("opensky");
  });

  it("keeps the exact locators and final hit after a capital dotted I", () => {
    const text = "İstanbul. River bends. River";
    const results = findResourceMatches({ ...chapter, text }, "river");
    expect(results.map(result => result.id)).toEqual(["chapter.xhtml:10:15", "chapter.xhtml:23:28"]);
    expect(results[0].locator.text).toEqual({ before: "İstanbul. ", highlight: "River", after: " bends. River" });
    expect(results[1].locator.text.highlight).toBe("River");
    expect(results[1].locator.locations.progression).toBeCloseTo(23 / text.length);
    expect(results[1].locator.locations.totalProgression).toBeCloseTo((1 + 23 / text.length) / 4);
    expect(findResourceMatches({ ...chapter, text }, "river", 1)).toEqual(results.slice(0, 1));
  });

  it("uses the original offsets for snippets and whitespace inside a case-expanded query", () => {
    const text = "İ".repeat(80) + "  İstanbul\n  River " + "x".repeat(120);
    const [result] = findResourceMatches({ ...chapter, text }, "İstanbul River");
    expect(result.locator.text.highlight).toBe("İstanbul\n  River");
    expect(result.snippet).toBe("…" + "İ".repeat(71) + " İstanbul River " + "x".repeat(111) + "…");
    expect(findResourceMatches({ ...chapter, text }, "İ")).toEqual([]);
  });

  it("keeps a final hit after a mix of Latin-1 and wider accented letters", () => {
    const text = "Ì. Í. Ĩ. River";
    const results = findResourceMatches({ ...chapter, text }, "River");
    expect(results.map(result => result.id)).toEqual(["chapter.xhtml:9:14"]);
  });

  it.each([
    ["en-US", "i\u0307z", "İz"],
    ["en-US", "bi", "Bİ"],
    ["en-US", "\u0307z", "İz"],
    ["en-US", "İz", "i\u0307z"],
    ["tr-TR", "ki", "KI\u0307"],
    ["tr-TR", "ılık", "ILIK"],
    ["lt-LT", "Ì.", "Ì."],
    ["lt-LT", "i\u0307\u0301z", "I\u0301z"],
  ])("maps %s search results for %s to the original spelling %s", (locale, query, spelling) => {
    const text = "📖 " + spelling + " ΟΣ";
    const [result] = findResourceMatches({ ...chapter, text }, query, 100, locale);
    expect(result.locator.text.highlight).toBe(spelling);
    expect(findResourceMatches({ ...chapter, text }, "ος", 100, locale)[0].locator.text.highlight).toBe("ΟΣ");
  });

  it("resumes at the folded match offset without skipping words or remapping highlights", async () => {
    const text = "İ River\nbank. ".repeat(101);
    const resource = { ...chapter, text, spineIndex: 0, spineLength: 1 };
    const read = createBookSearch("river bank", 1, async () => resource);
    const { signal } = new AbortController();
    const first = await read(0, signal);
    const second = await read(1, signal);
    const last = await read(2, signal);
    expect(first).toMatchObject({ offset: 0, count: 50, complete: false });
    expect(second).toMatchObject({ offset: 50, count: 100, complete: false });
    expect(last).toMatchObject({ offset: 100, count: 101, complete: true });
    expect([first, second, last].map(page => page.results.length)).toEqual([50, 50, 1]);
    expect([first, second, last].flatMap(page => page.results)).toEqual(findResourceMatches(resource, "river bank", 101));
    expect(last.results[0].locator.text.highlight).toBe("River\nbank");
    expect(await read(0, signal)).toEqual({ ...first, count: 101, complete: true });
  });

  it("looks past empty resources, stops after the first extra hit and retries a failed page", async () => {
    const chapters = ["river ".repeat(50), undefined, "desert", "river", "river"];
    const reads: number[] = [];
    let fail = true;
    const read = createBookSearch("river", chapters.length, async index => {
      reads.push(index);
      if (index === 4 && fail) throw Error("unavailable");
      const text = chapters[index];
      return text ? { ...chapter, text, spineIndex: index, href: String(index) } : undefined;
    });
    const { signal } = new AbortController();
    expect(await read(0, signal)).toMatchObject({ count: 50, complete: false });
    expect(reads).toEqual([0, 1, 2, 3]);
    await expect(read(1, signal)).rejects.toThrow("unavailable");
    fail = false;
    const second = await read(1, signal);
    expect(second).toMatchObject({ count: 52, complete: true });
    expect(second.results.map(result => result.id)).toEqual(["3:0:5", "4:0:5"]);
  });

  it("enforces the result limit and ignores short queries", () => {
    const resource = {
      href: "chapter.xhtml",
      type: "application/xhtml+xml",
      title: "Chapter",
      text: "word word word",
      spineIndex: 0,
      spineLength: 1,
    };
    expect(findResourceMatches(resource, "w")).toEqual([]);
    expect(findResourceMatches(resource, "word", 2)).toHaveLength(2);
  });
});
