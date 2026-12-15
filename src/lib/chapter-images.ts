import { isCoverImage } from "./cover-fallback";
import { db } from "./db";
import { resolveArchivePath, virtualBookBase } from "./paths";

// Ignore non-prose text without cloning the document (and starting more requests).
function hasProse(body: HTMLElement) {
  const text = body.ownerDocument.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  for (let node = text.nextNode(); node; node = text.nextNode()) {
    if (node.textContent?.trim() && !node.parentElement?.closest("style, svg, script")) return true;
  }
  return false;
}

// Let the browser choose the density. Only recognize simple, entirely local
// 1x/2x lists and require the selected URL to match a declared source.
function imagePaths(
  base: string, bookBase: string, chapter: string, source: string, srcset: string | null, current: string,
) {
  const local = (raw: string) => {
    const url = new URL(raw, base).href;
    if (!url.startsWith(bookBase) || /\\|%2f|%5c/i.test(raw)) return;
    const path = resolveArchivePath(chapter, raw);
    // The archive and browser must agree on the exact decoded key.
    if (!path || decodeURIComponent(url.slice(bookBase.length).split(/[?#]/, 1)[0]) !== path) return;
    return { url, path };
  };
  const original = local(source);
  if (!original) return [];
  if (srcset === null) return [original.path];

  const densities = new Set<string>();
  let selected = current === original.url ? original.path : undefined;
  for (const item of srcset.split(",")) {
    const match = /^([^\s,]+)\s+([12]x)$/.exec(item.trim());
    if (!match || densities.has(match[2])) return [];
    densities.add(match[2]);
    const candidate = local(match[1]);
    if (!candidate) return [];
    if (current === candidate.url) selected = candidate.path;
  }
  if (!selected) return [];
  return selected === original.path ? [selected] : [selected, original.path];
}

// Readium's blob frames can miss the service worker even for images that
// exist in the library. Retry only failed images with imported artwork.
export function repairChapterImages(
  page: Document, bookId: string, chapter: string, first: boolean, isCurrent: () => boolean,
) {
  const base = page.baseURI;
  const bookBase = virtualBookBase(bookId);
  const inspect = () => {
    if (!isCurrent() || !page.body || page.baseURI !== base) return;
    const standalone = first && page.body.querySelectorAll("img, svg").length === 1 && !hasProse(page.body);

    for (const image of page.images) {
      const source = image.getAttribute("src");
      const srcset = image.getAttribute("srcset");
      if (!source?.trim() || image.closest("picture, svg")) continue;
      // A responsive title page can be the first spine item. Leave actual
      // covers to repairMissingCover, which also runs on this document.
      if (standalone && (!srcset || isCoverImage(image, source))) continue;
      const recover = async () => {
        const current = image.currentSrc;
        let expectedSrc = source;
        let expectedSet = srcset;
        const failed = () => isCurrent() && page.baseURI === base && page.body?.contains(image)
          && !image.naturalWidth && !image.closest("picture, svg")
          && image.getAttribute("src") === expectedSrc && image.getAttribute("srcset") === expectedSet
          && (expectedSet === null || image.currentSrc === current);
        if (!failed()) return;
        try {
          for (const path of imagePaths(base, bookBase, chapter, source, srcset, current)) {
            if (!failed()) return;
            const row = await db.resources.get([bookId, path]);
            if (!failed()) return;
            if (!row || row.bookId !== bookId || row.path !== path || !row.blob.size
              || !/^image\//i.test(row.mediaType) || !/^image\//i.test(row.blob.type)) continue;

            // Create in the child's realm so unloading a frame also releases
            // URLs for images removed before either event can fire.
            const urls = page.defaultView?.URL ?? URL;
            const url = urls.createObjectURL(row.blob);
            const loaded = await new Promise<boolean>(resolve => {
              const finish = (event: Event) => {
                image.removeEventListener("load", finish);
                image.removeEventListener("error", finish);
                urls.revokeObjectURL(url);
                resolve(event.type === "load");
              };
              image.addEventListener("load", finish);
              image.addEventListener("error", finish);
              expectedSrc = url;
              expectedSet = null;
              image.src = url;
              image.removeAttribute("srcset");
            });
            if (loaded) return;
          }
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
