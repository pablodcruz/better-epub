import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { repairChapterImages } from "./chapter-images";
import { repairMissingCover } from "./cover-fallback";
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

function frame(
  html: string, state: "failed" | "pending" | "loaded" = "failed", first = true,
  chapter = first ? "OPS/one.xhtml" : "OPS/text/two.xhtml", currentSrc = "",
) {
  const page = document.implementation.createHTMLDocument();
  page.head.innerHTML = `<base href="${virtualResourceUrl("alice", chapter)}">`;
  page.body.innerHTML = html;
  for (const image of page.images) {
    Object.defineProperties(image, {
      complete: { value: state !== "pending" },
      currentSrc: { value: currentSrc, writable: true },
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

  it("leaves healthy images, standalone covers, pictures and unselected sources alone", () => {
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

const title = '<section epub:type="titlepage"><img alt="Dracula, by Bram Stoker" src="../images/titlepage.png" '
  + 'srcset="../images/titlepage-2x.png 2x, ../images/titlepage.png 1x"></section>';
const titleChapter = "epub/text/titlepage.xhtml";
function artwork(name: string) {
  const path = `epub/images/${name}.png`;
  const mediaType = "image/png";
  return { bookId: "alice", path, mediaType, blob: new Blob([name], { type: mediaType }) };
}
const high = artwork("titlepage-2x");
const low = artwork("titlepage");
const highUrl = virtualResourceUrl("alice", high.path);

describe("standalone opening artwork without srcset", () => {
  const plainTitle = title.replace(/ srcset="[^"]*"/, "");
  const book = { id: "alice", title: "Dracula", author: "Bram Stoker" };

  it.each(["failed", "pending"] as const)("recovers a %s title image once in place", async state => {
    get.mockResolvedValue(low);
    const { page, image } = frame(plainTitle, state, true, titleChapter);
    repairMissingCover(page, book);
    if (state === "pending") {
      expect(get).not.toHaveBeenCalled();
      image.dispatchEvent(new Event("error"));
    }
    await Promise.resolve();
    expect(get.mock.calls).toEqual([[["alice", low.path]]]);
    expect(create).toHaveBeenCalledWith(low.blob);
    expect(page.images[0]).toBe(image);
    expect(image.src).toBe("blob:illustration");
    expect(image.alt).toBe("Dracula, by Bram Stoker");
    image.dispatchEvent(new Event("load"));
    expect(revoke.mock.calls).toEqual([["blob:illustration"]]);
  });

  it("leaves an actual cover exclusively to the cover fallback", async () => {
    get.mockResolvedValue(low);
    const { page, image } = frame(plainTitle.replace('type="titlepage"', 'type="cover"'), "failed", true, titleChapter);
    expect(get).not.toHaveBeenCalled();
    repairMissingCover(page, book);
    await vi.waitFor(() => expect(image.src).toBe("blob:illustration"));
    expect(get.mock.calls).toEqual([[["alice", low.path]]]);
    image.dispatchEvent(new Event("load"));
  });

  it("preserves healthy artwork, unsupported markup and missing title art", async () => {
    frame(plainTitle, "loaded", true, titleChapter);
    frame(`<picture>${illustration}</picture>`);
    frame(plainTitle.replace("../images/titlepage.png", "https://example.org/art"), "failed", true, titleChapter);
    expect(get).not.toHaveBeenCalled();
    get.mockResolvedValue(undefined);
    const { page } = frame(plainTitle, "failed", true, titleChapter);
    repairMissingCover(page, book);
    await Promise.resolve();
    expect(get.mock.calls).toEqual([[["alice", low.path]]]);
    expect(create).not.toHaveBeenCalled();
    expect(page.body.innerHTML).toBe(plainTitle);
  });
});

describe("responsive chapter artwork", () => {
  it.each([low, high])("restores the browser-selected $path in the first spine item", async row => {
    get.mockResolvedValue(row);
    const { image, page } = frame(title, "failed", true, titleChapter, virtualResourceUrl("alice", row.path));
    await Promise.resolve();
    expect(get.mock.calls).toEqual([[["alice", row.path]]]);
    expect(create).toHaveBeenCalledWith(row.blob);
    expect(page.images[0]).toBe(image);
    expect(image.alt).toBe("Dracula, by Bram Stoker");
    expect(image.src).toBe("blob:illustration");
    expect(image.hasAttribute("srcset")).toBe(false);
    image.dispatchEvent(new Event("load"));
    expect(revoke.mock.calls).toEqual([["blob:illustration"]]);
    expect(await row.blob.text()).toBe(row === low ? "titlepage" : "titlepage-2x");
  });

  it("reads currentSrc at the time of a late imprint error", async () => {
    const row = artwork("logo-2x");
    get.mockResolvedValue(row);
    const html = '<p>Imprint</p><img src="../images/logo.png" srcset="../images/logo-2x.png 2x, ../images/logo.png 1x">';
    const { image } = frame(html, "pending", false, "epub/text/imprint.xhtml");
    expect(get).not.toHaveBeenCalled();
    Object.defineProperty(image, "currentSrc", { value: virtualResourceUrl("alice", row.path) });
    image.dispatchEvent(new Event("error"));
    await Promise.resolve();
    expect(get.mock.calls).toEqual([[["alice", row.path]]]);
    expect(image.src).toBe("blob:illustration");
    image.dispatchEvent(new Event("load"));
  });

  it("falls back to src once if the selected row is missing", async () => {
    get.mockResolvedValueOnce(undefined).mockResolvedValueOnce(low);
    const { image } = frame(title, "failed", true, titleChapter, highUrl);
    await vi.waitFor(() => expect(create).toHaveBeenCalledWith(low.blob));
    image.dispatchEvent(new Event("error"));
    await Promise.resolve();
    expect(get.mock.calls).toEqual([[["alice", high.path]], [["alice", low.path]]]);
    expect(image.alt).toBe("Dracula, by Bram Stoker");
    expect(revoke.mock.calls).toEqual([["blob:illustration"]]);
  });

  it("revokes undecodable selected artwork before trying the local fallback", async () => {
    get.mockResolvedValueOnce(high).mockResolvedValueOnce(low);
    create.mockReturnValueOnce("blob:2x").mockReturnValueOnce("blob:1x");
    const { image } = frame(title, "failed", true, titleChapter, highUrl);
    await Promise.resolve();
    expect(image.src).toBe("blob:2x");
    image.dispatchEvent(new Event("error"));
    expect(revoke.mock.calls).toEqual([["blob:2x"]]);
    await vi.waitFor(() => expect(image.src).toBe("blob:1x"));
    image.dispatchEvent(new Event("load"));
    expect(revoke.mock.calls).toEqual([["blob:2x"], ["blob:1x"]]);
  });

  it("leaves a responsive cover solely to the existing cover fallback", async () => {
    get.mockResolvedValue(high);
    const { page, image } = frame(title.replace('type="titlepage"', 'type="cover"'), "failed", true, titleChapter, highUrl);
    repairMissingCover(page, { id: "alice", title: "Dracula", author: "Bram Stoker" });
    await vi.waitFor(() => expect(image.src).toBe("blob:illustration"));
    expect(get.mock.calls).toEqual([[["alice", high.path]]]);
    image.dispatchEvent(new Event("load"));
  });

  it("does not probe healthy, mixed-origin, ambiguous, mismatched or unsupported sources", () => {
    frame(title, "loaded", true, titleChapter, highUrl);
    frame(`<picture>${title}</picture>`, "failed", true, titleChapter, highUrl);
    for (const url of ["https://example.org/art", virtualResourceUrl("bob", high.path),
      virtualResourceUrl("alice", "epub/images/not-listed.png"), "blob:old", "data:image/png,1"]) {
      frame(title, "failed", true, titleChapter, url);
    }
    for (const item of ["//example.org/a 1x", "../images%2Fa.png 1x", "../../bad%ff.png 1x",
      "other.png 2x", "other.png 3x", "other.png 300w", "other.png", "data:image/png,1 1x"]) {
      frame(title.replace("../images/titlepage.png 1x", item), "failed", true, titleChapter, highUrl);
    }
    frame(title.replace('src="../images/titlepage.png"', 'src="https://example.org/art"'), "failed", true, titleChapter, highUrl);
    expect(get).not.toHaveBeenCalled();
  });

  it("abandons recovery if selection, source list or frame changes during the read", async () => {
    get.mockResolvedValue(high);
    const start = () => frame(title, "failed", true, titleChapter, highUrl);
    Object.defineProperty(start().image, "currentSrc", { value: virtualResourceUrl("alice", low.path) });
    start().image.srcset = "changed.png 1x";
    start().current.mockReturnValue(false);
    start().page.querySelector("base")!.href = virtualResourceUrl("alice", "epub/text/imprint.xhtml");
    await Promise.resolve();
    expect(get).toHaveBeenCalledTimes(4);
    expect(create).not.toHaveBeenCalled();
  });
});
