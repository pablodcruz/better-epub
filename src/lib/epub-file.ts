// A share provider can supply the EPUB media type without a filename extension.
// Every candidate still goes through the full archive checks in importEpub.
export function isEpubCandidate(file: File) {
  return file.type === "application/epub+zip" || file.name.toLowerCase().endsWith(".epub");
}
