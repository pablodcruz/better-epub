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
  spineIndex: number;
  spineLength: number;
}

// Pass the locale explicitly so engines use the same casing rules for a
// Latin-1 query or single letter as for a chapter containing wider characters.
const searchLocale = Intl.DateTimeFormat().resolvedOptions().locale;

export function findResourceMatches(resource: SearchableResource, query: string, limit = 100, locale = searchLocale): BookSearchResult[] {
  const normalizedQuery = normalizeWhitespace(query).trim();
  if (normalizedQuery.length < 2 || limit <= 0) return [];

  const searchable = normalizeWithSourceMap(resource.text);
  const haystack = searchable.text.toLocaleLowerCase(locale);
  const needle = normalizedQuery.toLocaleLowerCase(locale);
  const originalOffset = caseOffsetMapper(searchable.text, haystack, locale);
  const results: BookSearchResult[] = [];
  let from = 0;

  while (from <= haystack.length - needle.length && results.length < limit) {
    const match = haystack.indexOf(needle, from);
    if (match < 0) break;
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

  return results;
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

function normalizeWithSourceMap(source: string) {
  let text = "";
  const sourceIndexes: number[] = [];
  let inWhitespace = false;
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    if (/\s/u.test(character)) {
      if (inWhitespace || text.length === 0) continue;
      text += " ";
      sourceIndexes.push(index);
      inWhitespace = true;
    } else {
      text += character;
      sourceIndexes.push(index);
      inWhitespace = false;
    }
  }
  if (text.endsWith(" ")) {
    text = text.slice(0, -1);
    sourceIndexes.pop();
  }
  return { text, sourceIndexes };
}
