import { db } from "./db";
import { virtualBookBase, virtualResourceUrl } from "./paths";
import type { BookRecord } from "./types";

type CoverBook = Pick<BookRecord, "id" | "title" | "author" | "coverPath">;

function markedAsCover(element: Element) {
  for (let node: Element | null = element; node; node = node.parentElement) {
    const type = node.getAttribute("epub:type") || node.getAttributeNS("http://www.idpf.org/2007/ops", "type");
    if (type?.split(/\s+/).includes("cover") || node.getAttribute("role") === "doc-cover") return true;
  }
  return false;
}

export function isCoverImage(image: Element, imageUrl: string | null) {
  return markedAsCover(image)
    || /\bcover\b/i.test(image.getAttribute("alt") || "")
    || /(?:^|[/_.-])cover(?:[_.-]|$)/i.test(image.ownerDocument.baseURI)
    || /(?:^|[/_.-])cover(?:[_.-]|$)/i.test(imageUrl || "");
}

// Only called for the first spine item. Keep changes in the rendered frame,
// never in the publication or the copy used by backup, search and export.
export function repairMissingCover(page: Document, book: CoverBook) {
  if (page.readyState === "loading" && page.defaultView) {
    page.addEventListener("DOMContentLoaded", () => repairMissingCover(page, book), { once: true });
    return;
  }
  const body = page.body;
  if (!body || body.querySelector("audio, video, canvas, picture")) return;
  const images = body.querySelectorAll("img, svg image");
  if (images.length !== 1) return;
  const image = images[0];
  const svg = image.closest("svg");
  // A mixed illustration may still have meaningful vector art even if a
  // referenced image failed. Never replace it with the book title.
  if (svg && (image.parentNode !== svg || svg.querySelector(":scope > :not(image, title, desc)"))) return;
  const target = svg ?? image;
  const imageUrl = svg
    ? image.getAttribute("href") ?? image.getAttributeNS("http://www.w3.org/1999/xlink", "href")
    : image.getAttribute("src");
  if (!isCoverImage(image, imageUrl)) return;

  const showTitle = () => {
    if (!target.isConnected) return;
    const card = page.createElement("span");
    card.setAttribute("data-cover-fallback", "");
    card.style.cssText = `
      display:flex; flex-direction:column; align-items:center; justify-content:center;
      gap:1em; min-height:65vh; max-width:30rem; padding:6%; margin:4vh auto;
      box-sizing:border-box; border:3px double currentColor; text-align:center;
      color:inherit; font-family:Georgia,serif; overflow-wrap:anywhere;
    `;
    const title = page.createElement("span");
    title.style.cssText = "font: bold clamp(1.4rem, 6vw, 3.5rem)/1.14 Georgia, serif; text-wrap:balance";
    title.textContent = book.title;
    const author = page.createElement("span");
    author.style.cssText = "font: italic 1.1em/1.4 Georgia, serif";
    author.textContent = book.author;
    card.append(title, author);
    target.replaceWith(card);
  };

  // A Readium blob frame can miss the service worker even when the original
  // image is intact. Retry with the imported bytes, keeping the frame's markup.
  const loadStored = async (path: string, element: Element) => {
    const resource = await db.resources.get([book.id, path]).catch(() => undefined);
    if (!target.isConnected || !resource?.mediaType.startsWith("image/")) return false;
    // Bind the URL to this frame so closing it also releases pending loads.
    const urls = page.defaultView?.URL ?? URL;
    const url = urls.createObjectURL(resource.blob);
    return new Promise<boolean>(resolve => {
      const finish = (event: Event) => {
        element.removeEventListener("load", finish);
        element.removeEventListener("error", finish);
        urls.revokeObjectURL(url);
        resolve(event.type === "load");
      };
      element.addEventListener("load", finish);
      element.addEventListener("error", finish);
      element.removeAttribute("srcset");
      element.setAttribute(element.localName === "image" ? "href" : "src", url);
    });
  };

  const recover = async () => {
    if (!target.isConnected) return;
    // Ignore metadata inside the illustration, but preserve prose and captions.
    const copy = body.cloneNode(true) as HTMLElement;
    copy.querySelectorAll("svg, style").forEach(node => node.remove());
    if (copy.textContent.trim() || body.querySelectorAll("img, svg").length !== 1) return;
    const base = virtualBookBase(book.id);
    let originalPath: string | undefined;
    if (original?.startsWith(base)) {
      try {
        originalPath = decodeURIComponent(original.slice(base.length).split(/[?#]/, 1)[0]);
      } catch { /* Invalid escapes cannot identify an imported image. */ }
      if (originalPath && await loadStored(originalPath, image)) return;
    }
    const path = book.coverPath;
    if (path && path !== originalPath && virtualResourceUrl(book.id, path).startsWith(base)) {
      const cover = page.createElement("img");
      cover.alt = book.title;
      cover.style.cssText = "display:block; margin:auto; width:auto; height:auto; max-width:100%; max-height:90vh";
      if (await loadStored(path, cover)) {
        target.replaceWith(cover);
        return;
      }
    }
    showTitle();
  };

  // A frame can finish loading (including any errors) before Readium hands
  // it to us. SVG images lack complete/naturalWidth, so check only local
  // resources from this book with a detached image in the same frame.
  let original: string | undefined;
  if (svg) {
    if (!imageUrl || !URL.canParse(imageUrl, page.baseURI)) return;
    original = new URL(imageUrl, page.baseURI).href;
    if (!original.startsWith(virtualBookBase(book.id))) return;
    const probe = page.createElement("img");
    probe.addEventListener("error", recover, { once: true });
    probe.src = original;
  } else {
    const img = image as HTMLImageElement;
    original = img.currentSrc || img.src;
    if (img.complete) {
      if (!img.naturalWidth) recover();
    } else {
      img.addEventListener("error", recover, { once: true });
    }
  }
}
