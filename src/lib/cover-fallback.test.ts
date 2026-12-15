import { describe, expect, it, vi } from "vitest";
import { repairMissingCover } from "./cover-fallback";
import { virtualResourceUrl } from "./paths";

const book = { id: "alice", title: "Alice <i>&</i> friends", author: "<b>Lewis</b>" };

function frame(html: string, state: "failed" | "loaded" | "pending" = "failed") {
  const page = document.implementation.createHTMLDocument();
  page.body.innerHTML = html;
  for (const img of page.images) {
    Object.defineProperties(img, {
      complete: { value: state !== "pending" },
      naturalWidth: { value: state === "loaded" ? 480 : 0 },
    });
  }
  return page;
}

describe("missing first-page cover", () => {
  it("shows literal metadata when the image has already failed", () => {
    const page = frame('<p><img alt="Cover" src="lost.jpg"></p>');
    repairMissingCover(page, book);
    const card = page.querySelector("[data-cover-fallback]")!;
    expect(card.textContent).toBe(book.title + book.author);
    expect(card.querySelector("i, b")).toBeNull();
    expect(page.querySelector("img")).toBeNull();
  });

  it("honors a late image error but leaves a loaded image alone", () => {
    const html = '<section epub:type="cover"><img src="a.jpg"></section>';
    const good = frame(html, "loaded");
    repairMissingCover(good, book);
    expect(good.body.innerHTML).toBe(html);
    const pending = frame(html, "pending");
    repairMissingCover(pending, book);
    expect(pending.body.innerHTML).toBe(html);
    pending.images[0].dispatchEvent(new Event("error"));
    expect(pending.querySelector("[data-cover-fallback]")).toBeTruthy();
  });

  it.each([
    '<img alt="Illustration" src="lost.jpg">',
    '<p>Chapter one</p><img alt="Cover" src="lost.jpg">',
    '<img alt="Cover" src="lost.jpg"><img src="a.jpg">',
    '<svg role="doc-cover"><path d="M0 1"/><image href="lost.jpg"/></svg>',
    '<svg role="doc-cover"><image href="https://example.org/cover.jpg"/></svg>',
  ])("preserves other content and avoids network probes for %s", html => {
    const page = frame(html);
    const before = page.body.innerHTML;
    const create = vi.spyOn(page, "createElement");
    repairMissingCover(page, book);
    expect(page.body.innerHTML).toBe(before);
    expect(create).not.toHaveBeenCalledWith("img");
  });

  it.each(["load", "error"])("tries the local manifest cover once before fallback on %s", event => {
    const page = frame('<img alt="Cover" src="lost.jpg">');
    const create = vi.spyOn(page, "createElement");
    repairMissingCover(page, { ...book, coverPath: "OPS/Cover picture.jpg" });
    const next = create.mock.results[0].value as HTMLImageElement;
    expect(next.src).toBe(virtualResourceUrl(book.id, "OPS/Cover picture.jpg"));
    next.dispatchEvent(new Event(event));
    if (event === "load") expect(page.images[0]).toBe(next);
    else expect(page.querySelector("[data-cover-fallback]")).toBeTruthy();
    expect(create.mock.calls.filter(([tag]) => tag === "img")).toHaveLength(1);
  });

  it("can detect an already missing local image wrapped in a plain SVG", () => {
    const src = virtualResourceUrl(book.id, "OPS/cover.jpg");
    const page = frame(`<svg role="doc-cover"><title>Cover</title><image href="${src}"/></svg>`);
    const create = vi.spyOn(page, "createElement");
    repairMissingCover(page, { ...book, coverPath: "OPS/cover.jpg" });
    const probe = create.mock.results[0].value as HTMLImageElement;
    expect(probe.src).toBe(src);
    probe.dispatchEvent(new Event("error"));
    expect(page.querySelector("[data-cover-fallback]")).toBeTruthy();
  });
});
