# Better ePub

Better ePub is a private, local-first EPUB 2 and EPUB 3 reader. Imported books are parsed and stored inside the browser; the application does not upload them.

Public reader: **https://better-epub.rweb.site/**

## Current capabilities

- Local drag-and-drop, file-picker and share imports recognize both the `.epub` extension and the `application/epub+zip` file type. A shared book can have an extensionless filename.
- One-click imports from a curated public-domain starter shelf powered by Standard Ebooks
- EPUB package, metadata, spine, cover, and navigation parsing
- Readium TypeScript Toolkit and Readium CSS rendering
- Paginated and continuous reading modes
- One- and two-column layouts, typography, spacing, alignment, reading presets, and four themes
- Durable reading position, reading progress, and per-book preferences
- Search, reading-status filters, sorting, and a local seven-day reading overview for the library
- Local reading-session history and live library/progress refresh across open tabs
- Table of contents and exact-occurrence book search with highlighted results
- Highlights, editable notes, colors, tags, notebook filters, bookmarks, and one-step return after non-linear navigation
- Keyboard page navigation, bookmarking, and touch swipes
- Center-tap immersive reading, progress scrubbing, and estimated time remaining
- Markdown, JSON, and experimental W3C EPUB annotation-set export, plus JSON and `.annotations` import
- System-voice read aloud with sentence highlighting, voice/speed controls, and footnote skipping
- In-reader footnote popovers that keep the current reading position
- High-contrast, screen-reader, reduced-motion, and pointer reading-ruler modes
- Whole-library and single-book backup and restore, including source EPUBs, progress, finish status, reading history, preferences, and annotations
- Separate original EPUB download
- IndexedDB storage with persistent-storage status
- Installable PWA, offline app shell, file handling, and supported-platform share-target importing
- GitHub Pages deployment workflow

## Privacy and security model

EPUB files are untrusted archives. Imports preflight archive entries before decompression and enforce archive, resource-count, expanded-size, per-resource, normalized-path, and XML-entity limits. Remote and absolute publication paths are disabled. Reading copies of HTML, XHTML, and SVG resources are sanitized before storage to remove authored scripts, event handlers, active embeds, refresh directives, and scriptable URLs; the untouched archive is retained only for explicit backup. Direct publication responses also carry a restrictive CSP, sandbox, and permissions policy, while Readium's generated frames prevent publication network access and forms.

The source EPUB, extracted resources, preferences, annotations, and reading-session history are stored under the `better-epub` browser origin in IndexedDB. Browser storage is device- and origin-specific. Use **Backup** regularly to download a copy of the whole library.

**Minutes this week** counts visible reading over the last seven days. After five seconds of visible reading, each saved page turn includes the time read so far, even in backups made from a second window. Hiding or leaving the reader saves the remaining time. Each session contributes its first six visible hours within that window. Overlapping time counts once, even across different books. Older sessions without visibility timestamps still count separately by their end date.

Importing a JSON or `.annotations` notebook keeps saved entries with matching IDs. If any skipped notes, quotes, tags, colors or entry types differ, choose **Review skipped changes** in Notes. Select and copy any incoming text you want to keep before dismissing the review, importing another file or leaving the book. The comparison shows what was saved at import time. It never overwrites your notes.

If another tab restores, replaces or removes a book while you edit a note, choose **Review unsaved drafts** in the affected tab’s reader or library. Select and copy any notes or tags you want to keep. These drafts from the earlier copy stay in memory in that tab until you dismiss them, reload or close the tab. They never enter the saved notebook, backups or exports.

To move just one title with its saved reading data, choose **Back up book** on its shelf card. This also lets you save books separately when their combined metadata, notes, and history exceed the 10 MiB limit. The same limits apply to each backup. Use **Restore** to review either kind of `.betterepub-backup` file. The original EPUB download contains only the book itself.

When a restored book has a saved percentage but no exact page, the reader estimates where to open using the progress slider’s chapter scale. A saved page takes priority. Turning a page saves your new position. Before replacing a book, the restore review warns if the backup would change or remove your saved page, even when both copies show the same percentage.

Before replacing books, check the restore review for differences in the EPUB files and for local notebook entries or reading sessions that would change or disappear. Even when both copies show the same session count, an older backup can replace a longer session with a shorter one. The review compares the files on this device, even when titles and file sizes match. It warns you if a comparison is unavailable, for example when the ZIP compresses the EPUB or the original is missing. Cancel to back up the current copy first. If the backup also contains missing titles, **Keep existing books** adds only those titles.

The optional discovery shelf is the only feature that fetches from another origin. A selected public-domain EPUB is downloaded directly from Standard Ebooks into the browser and then follows the same local import path as a file selected from disk. Better ePub does not send the local library or reading activity to that provider.

## Development

Requirements: Node.js 22 and npm 10 or later.

```bash
npm ci
npm run dev
```

Validation:

```bash
npm run check
npm run build
```

Pull requests also run Chromium regressions for backup export and restore using generated EPUBs and a temporary local library. To run it locally with Python 3.12, in a Python virtual environment:

```bash
python -m pip install playwright==1.62.0
python -m playwright install --only-shell chromium
python scripts/check_restore_locator.py dist
python scripts/replay-backup-browser.py export-snapshot
python scripts/replay-backup-browser.py backup-limits
```

If Playwright reports missing system libraries on Linux, use `python -m playwright install --with-deps --only-shell chromium`. To reuse a local Chromium executable, add `--chromium /path/to/chromium` to the test command. Use the `CHROMIUM_PATH` environment variable to select a local executable for the export replays. The checks do not use the deployed site or a real library.

The release-cycle checks take a second production build from the exact previous revision (the PR base in CI). Build it with the same locked Node dependencies in a separate local checkout; pass its `dist/` below as `/path/to/baseline/dist`. Both builds are served on the same loopback origin with synthetic data:

```bash
python scripts/check_release_cycle.py dist /path/to/baseline/dist
python -m playwright install --no-shell chromium
python scripts/check_frozen_reader.py dist /path/to/baseline/dist
```

The standard release-cycle command covers ordinary two-tab upgrade and rollback. The frozen-reader command is an opt-in local diagnostic, not a required PR check. It uses the full Chromium build and its DevTools Protocol to suspend a previous-version Readium reader while a second tab upgrades and restores. It logs old document lifecycle events, IndexedDB write attempts/commits and the resulting locator/revision. No observed old write only bounds this run; it does not prove stale code cannot write in other conditions.

The development build enables the PWA service worker because the Readium resource bridge uses same-origin virtual book URLs. After the first load, reload once if the browser has not yet taken control of the page.

## Deploying to GitHub Pages

1. Create a GitHub repository and push this project to its `main` branch.
2. In **Settings → Pages**, select **GitHub Actions** as the source.
3. The `Test and deploy Better ePub` workflow validates and publishes `dist/`.
4. The production custom domain is `better-epub.rweb.site`; keep it configured in the Pages settings before inviting users to create local libraries.
5. Enable **Enforce HTTPS**.

The Vite build uses relative production asset paths, so it works at either `https://user.github.io/repository/` or a custom-domain root. A custom domain should be adopted early: changing origins later creates a new, separate browser-storage area.

The selected domain is recorded in `public/CNAME` so it is included in every build artifact. Because this project deploys with GitHub Actions, the same domain must also remain configured in **Settings → Pages**.

## Keyboard shortcuts

| Shortcut | Action |
| --- | --- |
| Right arrow, Page Down, Space | Next page |
| Left arrow, Page Up | Previous page |
| B | Bookmark current location |
| Ctrl/Command + F | Search this book |
| L | Start, pause, or resume read aloud |
| Escape | Close an open reading overlay or restore immersive controls |

## Known MVP boundaries

- DRM-protected books are not supported.
- KFX is not supported; DRM-free MOBI/AZW3 conversion is not yet bundled.
- File-handler installation is a Chromium enhancement; drag-and-drop works across the supported web experience.
- Share-target importing depends on PWA and operating-system support; the file picker remains available everywhere else.
- Browser storage can still be removed explicitly by the user, even when persistent storage is granted.
- Read aloud uses voices installed by the operating system and therefore sounds different across devices.
- EPUB annotation-set interoperability follows the experimental W3C Working Draft and may evolve.
- Curated discovery titles are believed to be public domain in the United States; copyright status may differ in other countries.
