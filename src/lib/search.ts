import { Locator, LocatorLocations, LocatorText } from "@readium/shared";

export interface BookSearchResult {
  id: string;
  title: string;
  snippet: string;
  locator: ReturnType<Locator["serialize"]>;
}

interface SearchableResource {
  href: string;
  type: string;
  title: string;
  text: string;
  breaks?: ReadonlySet<number>;
  spineIndex: number;
  spineLength: number;
}

const wordBreaks = new Set([
  "br", "hr", "p", "h1", "h2", "h3", "h4", "h5", "h6", "div", "section", "article", "aside", "main",
  "header", "footer", "address", "blockquote", "pre", "figure", "figcaption", "ol", "ul", "li", "dl", "dt", "dd",
  "table", "caption", "tr", "td", "th", "details", "summary",
]);

// Readium anchors quotes against body.textContent. Record where layout adds
// separation without inserting characters into that text or its locators.
export function searchBreaks(body: HTMLElement) {
  const breaks = new Set<number>();
  let offset = 0;
  const mark = (node: Node) => {
    if (node.nodeType === Node.ELEMENT_NODE && wordBreaks.has((node as Element).localName)) breaks.add(offset);
  };
  // Walk both edges of each block iteratively, including deeply nested XHTML.
  let node: Node | null = body.firstChild;
  while (node) {
    if (node.nodeType === Node.TEXT_NODE || node.nodeType === Node.CDATA_SECTION_NODE) offset += node.nodeValue!.length;
    else mark(node);
    if (node.firstChild) {
      node = node.firstChild;
      continue;
    }
    while (node !== body && !node.nextSibling) {
      node = node.parentNode!;
      mark(node);
    }
    node = node === body ? null : node.nextSibling;
  }
  return breaks;
}

// Pass the locale explicitly so engines use the same casing rules for a
// Latin-1 query or single letter as for a chapter containing wider characters.
const searchLocale = Intl.DateTimeFormat().resolvedOptions().locale;

export const SEARCH_PAGE_SIZE = 50;

export interface SearchPage {
  results: BookSearchResult[];
  offset: number;
  count: number;
  complete: boolean;
}

// Keep a small resume point per page, plus the most recently read chapter.
// Offsets are in the folded text used by indexOf, not in the original EPUB.
export function createBookSearch(query: string, length: number, read: (index: number) => Promise<SearchableResource | undefined>) {
  const starts = [{ chapter: 0, from: 0 }];
  let cached: ReturnType<typeof prepareResource> | undefined;
  let total: number | undefined;
  return async (page: number, signal: AbortSignal): Promise<SearchPage> => {
    signal.throwIfAborted();
    const start = starts[page];
    const offset = page * SEARCH_PAGE_SIZE;
    const results: BookSearchResult[] = [];
    for (let index = start.chapter; index < length; index++) {
      if (cached?.resource.spineIndex !== index) {
        const resource = await read(index);
        signal.throwIfAborted();
        if (!resource) continue;
        cached = prepareResource(resource, query, searchLocale);
      }
      // Even when the page is full, check for another hit before deciding
      // whether to wrap. It may be several chapters away.
      const from = index === start.chapter ? start.from : 0;
      const { matches, next } = scanResource(cached, SEARCH_PAGE_SIZE - results.length, from);
      results.push(...matches);
      if (next !== undefined) {
        starts[page + 1] = { chapter: index, from: next };
        return { results, offset, count: total ?? (starts.length - 1) * SEARCH_PAGE_SIZE, complete: total !== undefined };
      }
    }
    total = offset + results.length;
    return { results, offset, count: total, complete: true };
  };
}

export function findResourceMatches(resource: SearchableResource, query: string, limit = 100, locale = searchLocale): BookSearchResult[] {
  if (limit <= 0) return [];
  return scanResource(prepareResource(resource, query, locale), limit, 0).matches;
}

function prepareResource(resource: SearchableResource, query: string, locale: string) {
  const normalizedQuery = normalizeWhitespace(query).trim();
  const searchable = normalizeWithSourceMap(resource.text, resource.breaks);
  const haystack = searchable.text.toLocaleLowerCase(locale);
  const needle = normalizedQuery.length < 2 ? "" : normalizedQuery.toLocaleLowerCase(locale);
  return { resource, searchable, haystack, needle, locale };
}

function scanResource({ resource, searchable, haystack, needle, locale }: ReturnType<typeof prepareResource>, limit: number, from: number) {
  const originalOffset = caseOffsetMapper(searchable.text, haystack, locale);
  const results: BookSearchResult[] = [];

  while (needle && from <= haystack.length - needle.length) {
    const match = haystack.indexOf(needle, from);
    if (match < 0) break;
    if (results.length >= limit) return { matches: results, next: match };
    const normalizedStart = originalOffset(match);
    const normalizedEnd = originalOffset(match + needle.length, true);
    const sourceStart = searchable.sourceIndexes[normalizedStart];
    const finalSourceIndex = searchable.sourceIndexes[normalizedEnd - 1];
    if (sourceStart === undefined || finalSourceIndex === undefined) break;
    const sourceEnd = finalSourceIndex + 1;
    const highlight = resource.text.slice(sourceStart, sourceEnd);
    const before = resource.text.slice(Math.max(0, sourceStart - 64), sourceStart);
    const after = resource.text.slice(sourceEnd, Math.min(resource.text.length, sourceEnd + 64));
    const localProgression = resource.text.length ? sourceStart / resource.text.length : 0;
    const totalProgression = Math.min(1, (resource.spineIndex + localProgression) / Math.max(resource.spineLength, 1));
    const locator = new Locator({
      href: resource.href,
      type: resource.type,
      title: resource.title,
      locations: new LocatorLocations({ progression: localProgression, totalProgression }),
      text: new LocatorText({ before, highlight, after }),
    });
    const snippetStart = Math.max(0, normalizedStart - 72);
    const snippetEnd = Math.min(searchable.text.length, normalizedEnd + 112);

    results.push({
      id: `${resource.href}:${sourceStart}:${sourceEnd}`,
      title: resource.title,
      snippet: `${snippetStart > 0 ? "…" : ""}${searchable.text.slice(snippetStart, snippetEnd)}${snippetEnd < searchable.text.length ? "…" : ""}`,
      locator: locator.serialize(),
    });
    from = match + Math.max(needle.length, 1);
  }

  return { matches: results, next: undefined };
}

// Lowercase the whole chapter for contextual casing (e.g. Greek final sigma).
// Only if its length changes, walk the affected letters and their combining
// marks once, in match order. String offsets here and in indexOf are UTF-16.
function caseOffsetMapper(text: string, lowercase: string, locale: string) {
  if (text.length === lowercase.length) return (offset: number) => offset;

  const letters = /\p{Changes_When_Lowercased}\p{M}*/gu;
  let letter = letters.exec(text);
  let extra = 0;
  return (offset: number, end = false) => {
    while (letter && letter.index + extra < offset) {
      const original = letter[0];
      const length = original.toLocaleLowerCase(locale).length;
      if (length !== original.length && offset < letter.index + extra + length) {
        // A match boundary inside an expansion must include the original letter.
        return end ? letter.index + original.length : letter.index;
      }
      extra += length - original.length;
      letter = letters.exec(text);
    }
    return offset - extra;
  };
}

function normalizeWhitespace(value: string) {
  return value.replace(/\s+/g, " ");
}

function normalizeWithSourceMap(source: string, breaks?: ReadonlySet<number>) {
  let text = "";
  const sourceIndexes: number[] = [];
  let inWhitespace = false;
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    if (/\s/u.test(character)) {
      inWhitespace = true;
      continue;
    }
    if (text.length && (inWhitespace || breaks?.has(index))) {
      text += " ";
      sourceIndexes.push(index - 1);
    }
    text += character;
    sourceIndexes.push(index);
    inWhitespace = false;
  }
  return { text, sourceIndexes };
}
