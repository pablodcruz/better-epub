import { db } from "./db";
import { resolveArchivePath, virtualBookBase } from "./paths";

// A lone image on the first page belongs to the cover fallback. Ignore
// non-prose text without cloning the document (and starting more requests).
function hasProse(body: HTMLElement) {
  const text = body.ownerDocument.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  for (let node = text.nextNode(); node; node = text.nextNode()) {
    if (node.textContent?.trim() && !node.parentElement?.closest("style, svg, script")) return true;
  }
  return false;
}

// Readium's blob frames can miss the service worker even for images that
// exist in the library. Retry only failed, single-source chapter images.
export function repairChapterImages(
  page: Document, bookId: string, chapter: string, first: boolean, isCurrent: () => boolean,
) {
  const base = page.baseURI;
  const bookBase = virtualBookBase(bookId);
  const inspect = () => {
    if (!isCurrent() || !page.body || page.baseURI !== base) return;
    if (first && page.body.querySelectorAll("img, svg").length === 1 && !hasProse(page.body)) return;

    for (const image of page.images) {
      const source = image.getAttribute("src");
      if (!source?.trim() || image.closest("picture, svg") || image.hasAttribute("srcset")) continue;
      const failed = () => isCurrent() && page.baseURI === base && page.body.contains(image)
        && !image.naturalWidth && image.getAttribute("src") === source
        && !image.hasAttribute("srcset") && !image.closest("picture, svg");
      const recover = async () => {
        if (!failed() || !image.src.startsWith(bookBase) || /\\|%2f|%5c/i.test(source)) return;
        try {
          const path = resolveArchivePath(chapter, source);
          // The archive and browser must agree on the exact decoded key.
          if (decodeURIComponent(image.src.slice(bookBase.length).split(/[?#]/, 1)[0]) !== path) return;
          const row = await db.resources.get([bookId, path]);
          if (!row || row.bookId !== bookId || row.path !== path || !row.blob.size
            || !/^image\//i.test(row.mediaType) || !/^image\//i.test(row.blob.type) || !failed()) return;

          // Create in the child's realm so unloading a frame also releases
          // URLs for images removed before either event can fire.
          const urls = page.defaultView?.URL ?? URL;
          const url = urls.createObjectURL(row.blob);
          const release = () => {
            image.removeEventListener("load", release);
            image.removeEventListener("error", release);
            urls.revokeObjectURL(url);
          };
          image.addEventListener("load", release);
          image.addEventListener("error", release);
          image.src = url;
        } catch {
          // Invalid paths and unreadable resources keep the original alt text.
        }
      };
      if (image.complete) {
        if (!image.naturalWidth) void recover();
      } else {
        image.addEventListener("error", recover, { once: true });
      }
    }
  };
  if (page.readyState === "loading" && page.defaultView) {
    page.addEventListener("DOMContentLoaded", inspect, { once: true });
  } else {
    inspect();
  }
}
