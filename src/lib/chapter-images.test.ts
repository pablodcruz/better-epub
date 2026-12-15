import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { repairChapterImages } from "./chapter-images";
import { virtualResourceUrl } from "./paths";
import type { ResourceRecord } from "./types";

const get = vi.hoisted(() => vi.fn<() => Promise<ResourceRecord | undefined>>());
vi.mock("./db", () => ({ db: { resources: { get } } }));

const lake = {
  bookId: "alice", path: "OPS/images/Morning lake.webp", mediaType: "image/webp",
  blob: new Blob(["lake"], { type: "image/webp" }),
};
const illustration = '<img alt="Morning lake" src="images/Morning%20lake.webp">';
const create = vi.fn(() => "blob:illustration");
const revoke = vi.fn();

beforeEach(() => {
  vi.stubGlobal("URL", class extends URL {
    static createObjectURL = create;
    static revokeObjectURL = revoke;
  });
  get.mockResolvedValue(lake);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function frame(html: string, state: "failed" | "pending" | "loaded" = "failed", first = true) {
  const page = document.implementation.createHTMLDocument();
  const chapter = first ? "OPS/one.xhtml" : "OPS/text/two.xhtml";
  page.head.innerHTML = `<base href="${virtualResourceUrl("alice", chapter)}">`;
  page.body.innerHTML = html;
  for (const image of page.images) {
    Object.defineProperties(image, {
      complete: { value: state !== "pending" },
      naturalWidth: { value: state === "loaded" ? 500 : 0 },
    });
  }
  const current = vi.fn(() => true);
  repairChapterImages(page, "alice", chapter, first, current);
  return { page, image: page.images[0], current };
}

describe("chapter illustrations", () => {
  it("repairs an already failed image in place alongside first-chapter prose", async () => {
    const { page, image } = frame(`<p>The sun rose.</p>${illustration}`);
    await Promise.resolve();
    expect(get).toHaveBeenCalledWith(["alice", lake.path]);
    expect(create).toHaveBeenCalledWith(lake.blob);
    expect(page.images[0]).toBe(image);
    expect(image.src).toBe("blob:illustration");
    expect(image.alt).toBe("Morning lake");
    expect(page.body.textContent).toBe("The sun rose.");
    expect(revoke).not.toHaveBeenCalled();
    image.dispatchEvent(new Event("load"));
    expect(revoke).toHaveBeenCalledWith("blob:illustration");
  });

  it("handles a late SVG error in a later chapter once, even if decoding fails", async () => {
    const path = "OPS/images/sky.svg";
    const type = "image/svg+xml";
    get.mockResolvedValue({ bookId: "alice", path, mediaType: type, blob: new Blob(["<svg/>"], { type }) });
    const { image } = frame('<p>Look up.</p><img src="../images/sky.svg" alt="Sky">', "pending", false);
    expect(get).not.toHaveBeenCalled();
    image.dispatchEvent(new Event("error"));
    await Promise.resolve();
    expect(get).toHaveBeenCalledWith(["alice", path]);
    expect(image.src).toBe("blob:illustration");
    image.dispatchEvent(new Event("error"));
    expect(revoke).toHaveBeenCalledWith("blob:illustration");
    expect(get).toHaveBeenCalledTimes(1);
    expect(image.alt).toBe("Sky");
  });

  it("leaves healthy images, standalone covers and responsive sources alone", () => {
    frame(`<p>Text</p>${illustration}`, "loaded");
    frame(`<div role="doc-cover"><style>img { margin: auto }</style>${illustration}</div>`);
    frame(`<p>Text</p><picture>${illustration}</picture><img src="a.jpg" srcset="b.jpg 2x">`);
    expect(get).not.toHaveBeenCalled();
  });

  it("does not probe remote, cross-book, malformed or ambiguous paths", () => {
    const sources = ["", "//other.test/a", "https://other.test/a", "data:image/png,1", "blob:other",
      "/other.jpg", "../../other/a.jpg", "images%2Fsky.svg", "images%5Csky.svg", "bad%ff.jpg",
      virtualResourceUrl("bob", lake.path)];
    const { page } = frame(sources.map(src => `<img src="${src}">`).join(""));
    for (const image of page.images) image.dispatchEvent(new Event("error"));
    expect(get).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it("keeps missing, unreadable, mismatched and non-image resources unchanged", async () => {
    get.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("unavailable"))
      .mockResolvedValueOnce({ ...lake, bookId: "bob" }).mockResolvedValueOnce({ ...lake, path: "elsewhere" })
      .mockResolvedValueOnce({ ...lake, mediaType: "text/html" })
      .mockResolvedValueOnce({ ...lake, blob: new Blob(["text"], { type: "text/plain" }) });
    const html = illustration.repeat(6);
    const { page } = frame(html);
    await Promise.resolve();
    expect(get).toHaveBeenCalledTimes(6);
    expect(create).not.toHaveBeenCalled();
    expect(page.body.innerHTML).toBe(html);
  });

  it("discards pending reads when a frame, image or source changes", async () => {
    const html = `<p>Text</p>${illustration}`;
    frame(html).current.mockReturnValue(false);
    frame(html).image.remove();
    frame(html).image.src = "changed.png";
    frame(html).image.srcset = "changed.png 2x";
    await Promise.resolve();
    expect(get).toHaveBeenCalledTimes(4);
    expect(create).not.toHaveBeenCalled();
  });
});
