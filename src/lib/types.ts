import type { Locator } from "@readium/shared";

export type ReaderFlow = "paginated" | "scrolled";
export type ReaderTheme = "paper" | "sepia" | "night" | "contrast";
export type TextAlignment = "start" | "left" | "right" | "justify";

export interface ManifestLinkJson {
  href: string;
  type?: string;
  title?: string;
  rel?: string | string[];
  properties?: Record<string, unknown>;
  children?: ManifestLinkJson[];
}

export interface StoredManifest {
  metadata: {
    title: string;
    author?: Array<{ name: string }>;
    identifier?: string;
    language?: string[];
    description?: string;
    conformsTo: string[];
    layout: "fixed" | "reflowable";
    readingProgression: "ltr" | "rtl" | "auto";
  };
  readingOrder: ManifestLinkJson[];
  resources: ManifestLinkJson[];
  toc: ManifestLinkJson[];
  coverPath?: string;
}

export interface BookRecord {
  id: string;
  // Local only. Existing books may predate import revisions. Restore also
  // marks a reviewed position, which a fresh import does not have.
  importRevision?: string;
  restoreRevision?: string;
  // Local ordering of deliberate turns across reader windows.
  lastTurnAt?: number;
  // Only for notebooks exported before identifier-less EPUBs used a content digest.
  legacyAnnotationIdentifier?: string;
  title: string;
  author: string;
  description?: string;
  language?: string;
  importedAt: number;
  lastOpenedAt: number;
  progress: number;
  // A shelf override only. The saved reading position remains independent.
  manuallyFinished?: boolean;
  size: number;
  coverPath?: string;
  manifest: StoredManifest;
  lastLocator?: ReturnType<Locator["serialize"]>;
}

export interface ResourceRecord {
  bookId: string;
  path: string;
  mediaType: string;
  blob: Blob;
}

export interface AnnotationRecord {
  id: string;
  // Notebook identity travels with the book. The database key stays local.
  sourceId?: string;
  bookId: string;
  type: "highlight" | "note" | "bookmark";
  locator: ReturnType<Locator["serialize"]>;
  quote?: string;
  note?: string;
  color?: "yellow" | "green" | "blue" | "pink";
  tags?: string[];
  createdAt: number;
  updatedAt: number;
}

export interface ReadingSessionRecord {
  id: string;
  bookId: string;
  startedAt: number;
  endedAt: number;
  // Older sessions only stored wall-clock timestamps.
  activeMs?: number;
  // Visible [start, end) timestamps let the weekly cutoff move through a session.
  activeSpans?: [number, number][];
  startProgress: number;
  endProgress: number;
}

export interface ReaderPreferencesRecord {
  bookId: string;
  flow: ReaderFlow;
  theme: ReaderTheme;
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
  letterSpacing: number;
  wordSpacing: number;
  pageGutter: number;
  columnCount: 1 | 2;
  textAlign: TextAlignment;
  reduceMotion: boolean;
  screenReaderMode: boolean;
  readingRuler: boolean;
}

export interface ImportedBook {
  generatedIdentifier: boolean;
  book: BookRecord;
  resources: ResourceRecord[];
}
