import {
  Footnote,
  getCssSelector,
  HTMLResourceContentIterator,
  Link,
  Locator,
  LocatorText,
  TextElement,
  type Publication,
} from "@readium/shared";
import type { BookRecord } from "./types";

export interface SpeechSegment {
  id: string;
  text: string;
  language?: string;
  locator: Locator;
  // Offset within the rendered block, excluding spaces and discretionary breaks.
  offset?: number;
}

export class SpeechPositionError extends Error {}

function inView(page: Document, range: Range) {
  const view = page.defaultView;
  if (!view || !range.getClientRects) return false;
  return Array.from(range.getClientRects()).some(rect =>
    rect.width > 0 && rect.height > 0 && rect.right > 0 && rect.bottom > 0
    && rect.left < view.innerWidth && rect.top < view.innerHeight);
}

// Readium's iterator only seeks to a CSS selector, not a page progression.
// Start near the visible text before building the bounded sentence queue.
function firstVisibleBlock(page: Document) {
  const walker = page.createTreeWalker(page.body, NodeFilter.SHOW_TEXT);
  const range = page.createRange();
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.textContent?.trim()) continue;
    range.selectNodeContents(node);
    if (!inView(page, range)) continue;
    const parent = node.parentElement!;
    if (parent.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) === false) continue;
    let block = parent.closest("p,h1,h2,h3,h4,h5,h6,li,dt,dd,blockquote,pre,figcaption,td,th,div,section,body");
    let selector = "";
    while (block && block !== page.body) {
      const index = Array.prototype.indexOf.call(block.parentElement!.children, block) + 1;
      selector = ` > :nth-child(${index})${selector}`;
      block = block.parentElement;
    }
    return "body" + selector;
  }
}

const compact = (text: string) => text.replace(/[\s\u00ad\u200b]/gu, "");

// Match the iterator's normalized prose across inline markup without changing
// the selection. A block may span many columns, so measure just the sentence.
function renderedBlock(page: Document, selector: string) {
  const block = page.querySelector(selector);
  if (!block) return;
  const walker = page.createTreeWalker(block, NodeFilter.SHOW_TEXT);
  const runs: { node: Node; offset: number; end: number }[] = [];
  let content = "";
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    for (const match of node.textContent!.matchAll(/[^\s\u00ad\u200b]+/gu)) {
      // Adding this delta converts a compact character index to a DOM offset.
      const offset = match.index - content.length;
      content += match[0];
      runs.push({ node, offset, end: content.length });
    }
  }
  let index = 0;
  function point(position: number) {
    while (runs[index].end <= position) index++;
    return { node: runs[index].node, offset: runs[index].offset + position };
  }
  return (sentence: string, offset: number) => {
    const quote = compact(sentence);
    if (!quote || !content.startsWith(quote, offset)) return;
    const start = point(offset);
    const end = point(offset + quote.length - 1);
    const range = page.createRange();
    range.setStart(start.node, start.offset);
    range.setEnd(end.node, end.offset + 1);
    return inView(page, range);
  };
}

export function speechInView(page: Document, segment: SpeechSegment) {
  const selector = getCssSelector(segment.locator.locations);
  if (selector) return renderedBlock(page, selector)?.(segment.text, segment.offset ?? 0);
}

// The reader retains the previous batch for Back, so both fit in 5,000 slots.
export const SPEECH_BATCH_SIZE = 2_500;

export async function* loadSpeechSegments(
  publication: Publication,
  book: BookRecord,
  start: Locator,
  skipFootnotes = true,
  page?: Document,
): AsyncGenerator<SpeechSegment[], void> {
  const href = start.href.split("#", 1)[0];
  const manifestLink = book.manifest.readingOrder.find((item) => item.href.split("#", 1)[0] === href);
  const link = Link.deserialize({ href, type: manifestLink?.type || start.type, title: start.title });
  if (!link) return;
  const selector = page && firstVisibleBlock(page);
  const insideChapter = start.locations.progression || start.locations.fragments.length
    || getCssSelector(start.locations) || start.text?.highlight;
  if (insideChapter && !selector) throw new SpeechPositionError();
  const from = selector ? start.copyWithLocations({
    progression: 0,
    otherLocations: new Map([["cssSelector", selector]]),
  }) : start;
  const iterator = new HTMLResourceContentIterator(publication.get(link), from);
  let segments: SpeechSegment[] = [];
  let seeking = !!selector;
  const offsets = new Map<string, number>();
  let elementIndex = 0;

  while (await iterator.hasNext()) {
    const element = iterator.next();
    if (!(element instanceof TextElement) || (skipFootnotes && element.role === Footnote)) continue;
    const text = element.text?.replace(/\s+/gu, " ").trim();
    if (!text) continue;
    const block = getCssSelector(element.locator.locations);
    let visible = page && seeking && block ? renderedBlock(page, block) : undefined;
    // A line break can produce several iterator elements with one selector.
    let offset = block ? offsets.get(block) ?? 0 : 0;
    for (const sentence of splitSentences(text, book.language)) {
      const startOffset = offset;
      offset += compact(sentence.text).length;
      if (seeking) {
        if (!visible?.(sentence.text, startOffset)) continue;
        // Only the initial sentence must be on the page where Listen started.
        seeking = false;
        visible = undefined;
        page = undefined;
      }
      const before = text.slice(Math.max(0, sentence.index - 64), sentence.index);
      const after = text.slice(sentence.index + sentence.text.length, sentence.index + sentence.text.length + 64);
      const locator = new Locator({
        href: element.locator.href,
        type: element.locator.type,
        title: element.locator.title,
        locations: element.locator.locations,
        text: new LocatorText({ before, highlight: sentence.text, after }),
      });
      segments.push({
        id: `${href}:${elementIndex}:${sentence.index}`,
        text: sentence.text,
        offset: startOffset,
        language: book.language,
        locator,
      });
      // Suspend even mid-paragraph, keeping the exact iterator and DOM offset.
      if (segments.length === SPEECH_BATCH_SIZE) {
        yield segments;
        segments = [];
      }
    }
    if (block) offsets.set(block, offset);
    elementIndex += 1;
  }
  if (seeking && elementIndex) throw new SpeechPositionError();
  if (segments.length) yield segments;
}

export function adjacentResourceLocator(book: BookRecord, href: string, delta: -1 | 1) {
  const current = book.manifest.readingOrder.findIndex((item) => item.href.split("#", 1)[0] === href.split("#", 1)[0]);
  const item = book.manifest.readingOrder[current + delta];
  if (!item) return undefined;
  return Locator.deserialize({
    href: item.href.split("#", 1)[0],
    type: item.type || "application/xhtml+xml",
    title: item.title,
    locations: { progression: delta === 1 ? 0 : 1, position: current + delta + 1 },
  });
}

export function* splitSentences(text: string, language?: string) {
  const Segmenter = Intl.Segmenter;
  if (Segmenter) {
    for (const { segment, index } of new Segmenter(language, { granularity: "sentence" }).segment(text)) {
      const value = segment.trim();
      if (value) yield { text: value, index: index + segment.search(/\S/u) };
    }
    return;
  }
  const pattern = /[^.!?]+(?:[.!?]+(?:[”’"']+)?|$)/gu;
  for (const match of text.matchAll(pattern)) {
    const value = match[0].trim();
    if (value) yield { text: value, index: match.index + match[0].search(/\S/u) };
  }
}
