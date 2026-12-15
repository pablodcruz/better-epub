import { resolveArchivePath } from "./paths";

export interface FootnoteTarget {
  path: string;
  fragment: string;
}

export function footnoteTarget(anchor: HTMLAnchorElement, currentPath: string): FootnoteTarget | undefined {
  const href = anchor.getAttribute("href")?.trim();
  if (!href || href.includes("\\")) return undefined;
  const hash = href.indexOf("#");
  if (hash < 0 || hash === href.length - 1) return undefined;
  let path: string;
  let fragment: string;
  try {
    path = hash ? resolveArchivePath(currentPath, href.slice(0, hash)) : currentPath;
    fragment = decodeURIComponent(href.slice(hash + 1));
  } catch {
    return undefined;
  }
  const epubType = anchor.getAttribute("epub:type") || anchor.getAttributeNS("http://www.idpf.org/2007/ops", "type") || "";
  const role = anchor.getAttribute("role") || "";
  const explicit = epubType.split(/\s+/u).includes("noteref") || role.split(/\s+/u).includes("doc-noteref");
  const localTarget = path === currentPath ? anchor.ownerDocument.getElementById(fragment) : null;
  const targetType = localTarget?.getAttribute("epub:type") || localTarget?.getAttributeNS("http://www.idpf.org/2007/ops", "type") || "";
  const targetRole = localTarget?.getAttribute("role") || "";
  const implicit = localTarget?.localName === "aside"
    || /(?:^|\s)(?:footnote|endnote)(?:\s|$)/u.test(targetType)
    || /(?:^|\s)doc-(?:footnote|endnote)(?:\s|$)/u.test(targetRole);
  if (!explicit && !implicit) return undefined;

  return { path, fragment };
}

export async function extractFootnote(blob: Blob, mediaType: string, fragment: string) {
  const type = mediaType.toLowerCase().split(";", 1)[0].trim();
  if (type !== "application/xhtml+xml" && type !== "text/html") return undefined;
  const document = new DOMParser().parseFromString(await blob.text(), type);
  return documentFootnote(document, fragment);
}

export function documentFootnote(document: Document, fragment: string) {
  const element = document.getElementById(fragment);
  if (!element) return undefined;
  const copy = element.cloneNode(true) as Element;
  copy.querySelectorAll("script, style, nav, [role~='doc-backlink'], [epub\\:type~='backlink'], [*|type~='backlink']").forEach((node) => node.remove());
  const text = copy.textContent?.replace(/\s+/gu, " ").trim();
  if (!text) return undefined;
  const heading = copy.querySelector("h1, h2, h3, h4, h5, h6")?.textContent?.replace(/\s+/gu, " ").trim();
  return { title: heading || "Footnote", text: text.slice(0, 12_000) };
}
