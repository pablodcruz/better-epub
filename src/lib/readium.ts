import type { BasicTextSelection } from "@readium/navigator-html-injectables";
import {
  HttpFetcher,
  Locator,
  LocatorText,
  Manifest,
  Publication,
} from "@readium/shared";
import { bookTitleOrFallback } from "./epub";
import { readingProgress } from "./navigation";
import type { BookRecord, ManifestLinkJson, StoredManifest } from "./types";
import { virtualBookBase } from "./paths";

export function createPublication(book: BookRecord) {
  const base = virtualBookBase(book.id);
  const metadata = {
    ...book.manifest.metadata,
    readingProgression: book.manifest.metadata.readingProgression === "auto"
      ? undefined
      : book.manifest.metadata.readingProgression,
  };
  // Early imports could store a blank filename stem as the manifest title.
  // Repair only that case in this copy and let Readium validate the rest.
  if (typeof metadata.title === "string" && !metadata.title.trim()) {
    metadata.title = bookTitleOrFallback(book.title);
  }
  const manifest = Manifest.deserialize({
    "@context": ["https://readium.org/webpub-manifest/context.jsonld"],
    metadata,
    links: [
      {
        href: `${base}manifest.json`,
        type: "application/webpub+json",
        rel: "self",
      },
    ],
    readingOrder: book.manifest.readingOrder,
    resources: book.manifest.resources,
    toc: book.manifest.toc,
  });
  if (!manifest) throw new Error("The stored publication manifest is invalid.");
  return new Publication({ manifest, fetcher: new HttpFetcher(undefined, base) });
}

export function createPositions(book: BookRecord) {
  const items = book.manifest.readingOrder;
  return items
    .map((item, index) => Locator.deserialize({
      href: withoutFragment(item.href),
      type: item.type || "application/xhtml+xml",
      title: item.title,
      locations: {
        position: index + 1,
        progression: 0,
        totalProgression: index / Math.max(items.length, 1),
      },
    }))
    .filter((locator): locator is Locator => Boolean(locator));
}

// Snapshot the range while the frame still has focus. Readium's selection
// locator alone contains only the rendered quote, which can occur many times.
export function selectionWithContext(selection: BasicTextSelection, page?: Document): BasicTextSelection {
  const { locator, targetFrameSrc, text } = selection;
  if (!locator || !page?.body || page.URL !== targetFrameSrc) return selection;
  const live = page.getSelection();
  if (!live || live.rangeCount !== 1 || live.isCollapsed) return selection;
  const range = live.getRangeAt(0);
  if (!page.body.contains(range.commonAncestorContainer)) return selection;

  // Selection.toString() can collapse spaces and add layout breaks. Navigation
  // and decoration both match the original text nodes, including whitespace.
  const highlight = range.toString();
  const normalized = (value: string) => value.replace(/\s+/gu, " ").trim();
  if (normalized(live.toString()) !== normalized(text)
    || highlight.replace(/\s/gu, "") !== text.replace(/\s/gu, "")) return selection;

  const prefix = page.createRange();
  prefix.selectNodeContents(page.body);
  prefix.setEnd(range.startContainer, range.startOffset);
  const start = prefix.toString().length;
  const end = start + highlight.length;
  const source = page.body.textContent;
  if (!source.startsWith(highlight, start)) return selection;

  // Keep at most 64 UTF-16 units per side, dropping any split surrogate.
  const before = source.slice(Math.max(0, start - 64), start).replace(/^[\uDC00-\uDFFF]/u, "");
  const after = source.slice(end, end + 64).replace(/[\uD800-\uDBFF]$/u, "");
  return { ...selection, locator: new Locator({ ...locator, text: new LocatorText({ before, highlight, after }) }) };
}

export function flattenToc(items: ManifestLinkJson[]): ManifestLinkJson[] {
  return items.flatMap((item) => [item, ...flattenToc(item.children ?? [])]);
}

export function bookmarkLocation(manifest: StoredManifest | undefined, locator: Locator | undefined) {
  if (!locator) return { title: "Unknown chapter" };
  const readingOrder = manifest?.readingOrder ?? [];
  const { href, locations: { fragments, position, progression, totalProgression } } = locator;
  const sameResource = (item: ManifestLinkJson) => withoutFragment(item.href) === href;
  const index = position !== undefined && readingOrder[position - 1] && sameResource(readingOrder[position - 1])
    ? position - 1 : readingOrder.findIndex(sameResource);
  let title = typeof locator.title === "string" && locator.title.trim();
  if (!title) {
    // Readium separates fragments from href. A file with several sections
    // needs an exact fragment or a title for the whole file.
    const sections = flattenToc(manifest?.toc ?? []).filter(sameResource);
    const section = sections.find(item => fragments.some(fragment =>
      typeof fragment === "string" && item.href === `${href}#${fragment.replace(/^#/, "")}`))
      ?? sections.find(item => item.href === href)
      ?? (!fragments.length && sections.length === 1 ? sections[0] : undefined);
    title = section?.title?.trim() || readingOrder[index]?.title?.trim()
      || (index >= 0 ? `Chapter ${index + 1}` : "Unknown chapter");
  }

  // A chapter alone doesn't tell us how far into it the bookmark was.
  // Don't let readingProgress's default for missing data turn into a false 0%.
  const progress = index >= 0 && (position === undefined || position === index + 1) && Number.isFinite(progression)
    ? readingProgress({ position: index + 1, progression }, readingOrder.length)
    : Number.isFinite(totalProgression) ? totalProgression : undefined;
  const percentage = progress === undefined ? undefined : `${Math.round(progress * 1000) / 10}%`;
  return { title, percentage };
}

function withoutFragment(href: string) {
  return href.split("#", 1)[0] || href;
}
