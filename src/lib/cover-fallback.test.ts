import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "./db";
import { repairMissingCover } from "./cover-fallback";
import { virtualResourceUrl } from "./paths";

vi.mock("./db", () => ({ db: { resources: { get: vi.fn() } } }));

const book = { id: "alice", title: "Alice <i>&</i> friends", author: "<b>Lewis</b>" };

function stored(path: string) {
  return { bookId: book.id, path, mediaType: "image/jpeg", blob: new Blob([path], { type: "image/jpeg" }) };
}

const get = vi.mocked(db.resources.get);
const revoke = vi.fn();

beforeEach(() => {
  get.mockReset().mockResolvedValue(undefined);
  revoke.mockClear();
  let id = 0;
  vi.stubGlobal("URL", class extends URL {
    static createObjectURL() { return `blob:cover-${++id}`; }
    static revokeObjectURL = revoke;
  });
});

afterEach(() => { vi.unstubAllGlobals(); });

function frame(html: string, state: "failed" | "loaded" | "pending" = "failed") {
  const page = document.implementation.createHTMLDocument();
  page.head.innerHTML = `<base href="${virtualResourceUrl(book.id, "OPS/start.xhtml")}">`;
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
  it("shows literal metadata when the image has already failed", async () => {
    const page = frame('<p><img alt="Cover" src="lost.jpg"></p>');
    repairMissingCover(page, book);
    await vi.waitFor(() => expect(page.querySelector("[data-cover-fallback]")).toBeTruthy());
    const card = page.querySelector("[data-cover-fallback]")!;
    expect(card.textContent).toBe(book.title + book.author);
    expect(card.querySelector("i, b")).toBeNull();
    expect(page.querySelector("img")).toBeNull();
  });

  it("honors a late image error but leaves a loaded image alone", async () => {
    const html = '<section epub:type="cover"><img src="a.jpg"></section>';
    const good = frame(html, "loaded");
    repairMissingCover(good, book);
    expect(good.body.innerHTML).toBe(html);
    const pending = frame(html, "pending");
    repairMissingCover(pending, book);
    expect(pending.body.innerHTML).toBe(html);
    pending.images[0].dispatchEvent(new Event("error"));
    await vi.waitFor(() => expect(pending.querySelector("[data-cover-fallback]")).toBeTruthy());
  });

  it.each([
    '<img alt="Illustration" src="lost.jpg">',
    '<p>Chapter one</p><img alt="Cover" src="lost.jpg">',
    '<img alt="Cover" src="lost.jpg"><img src="a.jpg">',
    '<svg role="doc-cover"><path d="M0 1"/><image href="lost.jpg"/></svg>',
    '<svg role="doc-cover"><image href="https://example.org/cover.jpg"/></svg>',
    '<svg><image href="images/discover.jpg" xlink:href="images/cover.jpg"/></svg>',
    '<svg><image href="" xlink:href="images/cover.jpg"/></svg>',
    `<svg><image xlink:href="${virtualResourceUrl("other", "OPS/cover.jpg")}"/></svg>`,
  ])("preserves other content and avoids network probes for %s", html => {
    const page = frame(html);
    const before = page.body.innerHTML;
    const create = vi.spyOn(page, "createElement");
    repairMissingCover(page, book);
    expect(page.body.innerHTML).toBe(before);
    expect(create).not.toHaveBeenCalledWith("img");
    expect(get).not.toHaveBeenCalled();
  });

  it.each(["load", "error"])("tries the local manifest cover once before fallback on %s", async event => {
    const page = frame('<img alt="Cover" src="lost.jpg">');
    const create = vi.spyOn(page, "createElement");
    get.mockResolvedValueOnce(undefined).mockResolvedValueOnce(stored("OPS/Cover picture.jpg"));
    repairMissingCover(page, { ...book, coverPath: "OPS/Cover picture.jpg" });
    await vi.waitFor(() => expect(create).toHaveBeenCalledWith("img"));
    const next = create.mock.results[0].value as HTMLImageElement;
    await vi.waitFor(() => expect(next.src).toBe("blob:cover-1"));
    next.dispatchEvent(new Event(event));
    if (event === "load") await vi.waitFor(() => expect(page.images[0]).toBe(next));
    else await vi.waitFor(() => expect(page.querySelector("[data-cover-fallback]")).toBeTruthy());
    expect(revoke).toHaveBeenCalledWith("blob:cover-1");
    expect(create.mock.calls.filter(([tag]) => tag === "img")).toHaveLength(1);
  });

  it.each(["href", "xlink:href"])("uses alternate art for a cover identified only by SVG %s", async attr => {
    const page = frame(`<svg><image ${attr}="images/cover.jpg"/></svg>`);
    const create = vi.spyOn(page, "createElement");
    get.mockResolvedValueOnce(stored("OPS/images/cover.jpg")).mockResolvedValueOnce(stored("OPS/art.jpg"));
    repairMissingCover(page, { ...book, coverPath: "OPS/art.jpg" });
    expect(create).toHaveBeenCalledWith("img");
    const probe = create.mock.results[0].value as HTMLImageElement;
    expect(probe.src).toBe(virtualResourceUrl(book.id, "OPS/images/cover.jpg"));
    probe.dispatchEvent(new Event("error"));
    const original = page.querySelector("image")!;
    await vi.waitFor(() => expect(original.getAttribute("href")).toBe("blob:cover-1"));
    original.dispatchEvent(new Event("error"));
    await vi.waitFor(() => expect(create.mock.results[1]?.value.src).toBe("blob:cover-2"));
    expect(get.mock.calls).toEqual([[[book.id, "OPS/images/cover.jpg"]], [[book.id, "OPS/art.jpg"]]]);
    const next = create.mock.results[1].value as HTMLImageElement;
    next.dispatchEvent(new Event("load"));
    await vi.waitFor(() => expect(page.images[0]).toBe(next));
    expect(page.querySelector("svg")).toBeNull();
    expect(revoke.mock.calls).toEqual([["blob:cover-1"], ["blob:cover-2"]]);
  });

  it.each([
    ['<svg><image href="images%20art/cover.jpg#page"/></svg>', "image", "href"],
    ['<img alt="Cover" src="images%20art/cover.jpg">', "img", "src"],
  ])("restores the original in place when only the virtual URL failed for %s", async (html, tag, attribute) => {
    const page = frame(html);
    const original = page.querySelector(tag)!;
    const create = vi.spyOn(page, "createElement");
    get.mockResolvedValueOnce(stored("OPS/images art/cover.jpg"));
    repairMissingCover(page, { ...book, coverPath: "OPS/art.jpg" });
    if (tag === "image") create.mock.results[0].value.dispatchEvent(new Event("error"));
    await vi.waitFor(() => expect(original.getAttribute(attribute)).toBe("blob:cover-1"));
    original.dispatchEvent(new Event("load"));
    await vi.waitFor(() => expect(revoke).toHaveBeenCalledWith("blob:cover-1"));
    expect(get.mock.calls).toEqual([[[book.id, "OPS/images art/cover.jpg"]]]);
    expect(page.querySelector(tag)).toBe(original);
  });

  it("prefers href and leaves healthy SVG art in place", () => {
    const page = frame('<svg><image href="images/cover.jpg" xlink:href="old.jpg"/></svg>');
    const before = page.body.innerHTML;
    const create = vi.spyOn(page, "createElement");
    repairMissingCover(page, book);
    expect(create).toHaveBeenCalledWith("img");
    const probe = create.mock.results[0].value as HTMLImageElement;
    expect(probe.src).toBe(virtualResourceUrl(book.id, "OPS/images/cover.jpg"));
    probe.dispatchEvent(new Event("load"));
    expect(page.body.innerHTML).toBe(before);
    expect(get).not.toHaveBeenCalled();
  });

  it.each([
    '<svg role="doc-cover"><title>Cover</title><image href="images/cover.jpg"/></svg>',
    '<svg><image xlink:href="images/cover.jpg"/></svg>',
  ])("shows the title without retrying the same missing image in %s", async html => {
    const page = frame(html);
    const create = vi.spyOn(page, "createElement");
    repairMissingCover(page, { ...book, coverPath: "OPS/images/cover.jpg" });
    expect(create).toHaveBeenCalledWith("img");
    const probe = create.mock.results[0].value as HTMLImageElement;
    expect(probe.src).toBe(virtualResourceUrl(book.id, "OPS/images/cover.jpg"));
    probe.dispatchEvent(new Event("error"));
    await vi.waitFor(() => expect(page.querySelector("[data-cover-fallback]")?.textContent).toBe(book.title + book.author));
    expect(get).toHaveBeenCalledTimes(1);
    expect(create.mock.calls.filter(([tag]) => tag === "img")).toHaveLength(1);
  });
});
