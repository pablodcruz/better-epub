import {
  HttpFetcher,
  Locator,
  Manifest,
  Publication,
} from "@readium/shared";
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
