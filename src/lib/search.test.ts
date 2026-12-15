import { describe, expect, it } from "vitest";
import { findResourceMatches } from "./search";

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
