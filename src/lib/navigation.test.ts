import { describe, expect, it } from "vitest";
import { pageTurnForKey, pageTurnForSwipe, readingProgress } from "./navigation";

describe("reader navigation direction", () => {
  it("maps directional keys for left-to-right and right-to-left books", () => {
    expect(pageTurnForKey("ArrowRight", false)).toBe("forward");
    expect(pageTurnForKey("ArrowLeft", false)).toBe("backward");
    expect(pageTurnForKey("ArrowRight", true)).toBe("backward");
    expect(pageTurnForKey("ArrowLeft", true)).toBe("forward");
    expect(pageTurnForKey("PageDown", true)).toBe("forward");
    expect(pageTurnForKey("PageUp", false)).toBe("backward");
  });

  it("maps deliberate horizontal swipes and ignores short or vertical gestures", () => {
    expect(pageTurnForSwipe(-90, 10, false)).toBe("forward");
    expect(pageTurnForSwipe(90, 10, false)).toBe("backward");
    expect(pageTurnForSwipe(90, 10, true)).toBe("forward");
    expect(pageTurnForSwipe(-90, 10, true)).toBe("backward");
    expect(pageTurnForSwipe(40, 0, false)).toBeUndefined();
    expect(pageTurnForSwipe(80, 70, false)).toBeUndefined();
  });
});

describe("reading progress", () => {
  it("tracks page turns in both directions despite a chapter-start total", () => {
    const at = (progression: number) => readingProgress({ position: 2, progression, totalProgression: 0.5 }, 2);
    expect(at(3 / 36)).toBeCloseTo(0.541667);
    expect(at(4 / 36)).toBeCloseTo(0.555556);
    expect(at(2 / 36)).toBeLessThan(at(3 / 36));
  });

  it("tracks a single chapter and preserves the exact locator across a reopen", () => {
    const locations = { position: 1, progression: 0.693, totalProgression: 0 };
    expect(readingProgress(locations, 1)).toBe(0.693);
    const reopened = JSON.parse(JSON.stringify(locations));
    expect(reopened).toEqual({ position: 1, progression: 0.693, totalProgression: 0 });
    expect(readingProgress(reopened, 1)).toBe(0.693);
    expect(readingProgress({ progression: 0.75 }, 1)).toBe(0.75);
  });

  it("matches the scrubber at chapter boundaries and inside a chapter", () => {
    expect(readingProgress({ position: 1, progression: 1 }, 4)).toBe(0.25);
    expect(readingProgress({ position: 2, progression: 0 }, 4)).toBe(0.25);
    expect(readingProgress({ position: 3, progression: 0.5 }, 4)).toBe(0.625);
    expect(readingProgress({ position: 4, progression: 1 }, 4)).toBe(1);
  });

  it("falls back to a bounded total or chapter start for incomplete locations", () => {
    expect(readingProgress(undefined, 2)).toBe(0);
    expect(readingProgress({ position: 2 }, 3)).toBeCloseTo(1 / 3);
    expect(readingProgress({ progression: 0.1, totalProgression: 0.7 }, 2)).toBe(0.7);
    for (const position of [0, -1, 1.5, 3, NaN]) {
      expect(readingProgress({ position, progression: 0.5, totalProgression: 0.3 }, 2)).toBe(0.3);
    }
    for (const progression of [-1, 1.1, Infinity, NaN]) {
      expect(readingProgress({ position: 2, progression, totalProgression: NaN }, 2)).toBe(0.5);
    }
    expect(readingProgress({ position: 1, progression: 0.2 }, 0)).toBe(0);
    expect(readingProgress({ totalProgression: 1.5 }, 2)).toBe(1);
    expect(readingProgress({ totalProgression: -1 }, 2)).toBe(0);
  });
});
