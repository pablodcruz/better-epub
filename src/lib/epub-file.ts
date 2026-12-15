// A share provider can supply the EPUB media type without a filename extension.
// Every candidate still goes through the full archive checks in importEpub.
export function isEpubCandidate(file: File) {
  return file.type === "application/epub+zip" || file.name.toLowerCase().endsWith(".epub");
}

// The manifest file action is a separate navigation from the share target.
export function isEpubFileLaunch(request: Pick<Request, "method" | "mode" | "url">, scope: string) {
  return request.method === "GET" && request.mode === "navigate"
    && request.url === new URL("./?import=epub", scope).href;
}
