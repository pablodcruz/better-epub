// The public catalog may start an EPUB download with a zero-delay HTML or XHTML
// refresh. Fetch does not follow these. Never navigate or render that page.
function refreshTags(page: string, type: string) {
  if (type === "text/html") {
    // Template contents are inert. Never attach the markup or load its resources.
    const template = document.createElement("template");
    template.innerHTML = page;
    return template.content.querySelectorAll('meta[http-equiv="refresh" i]');
  }
  const doc = new DOMParser().parseFromString(page, "application/xhtml+xml");
  if (doc.querySelector("parsererror")) throw new Error("Invalid download page");
  return doc.querySelectorAll('html > head > meta[http-equiv="refresh" i]');
}

function publisherDownload(page: string, type: string, book: URL) {
  const refresh = refreshTags(page, type);
  if (refresh.length !== 1) throw new Error("Invalid download page");

  const content = refresh[0].getAttribute("content") ?? "";
  const target = /^0;\s*url=(\S+)$/i.exec(content)?.[1] ?? "";
  const prefix = book.pathname + "?download-token=";
  const token = target.slice(prefix.length);
  if (!target.startsWith(prefix) || !/^[A-Za-z0-9._~-]{1,512}$/.test(token)) {
    throw new Error("Unexpected download link");
  }
  // Only the token comes from the page. Keep the exact configured origin and path.
  book.search = "?download-token=" + token;
  return book.href;
}

export async function downloadCatalogEpub(downloadUrl: string) {
  const book = new URL(downloadUrl);
  if (book.origin !== "https://standardebooks.org") throw new Error("Unknown provider");
  const signal = AbortSignal.timeout(30000);
  async function request(url: string) {
    const response = await fetch(url, { signal, redirect: "error", credentials: "omit" });
    if (!response.ok) throw new Error("Download failed");
    return response.blob();
  }

  let blob = await request(book.href);
  const type = blob.type.split(";")[0].trim().toLowerCase();
  if (blob.size <= 64 * 1024 && (type === "application/xhtml+xml" || type === "text/html")) {
    blob = await request(publisherDownload(await blob.text(), type, book));
  }
  // Another page, a failed download or a truncated header must never reach the importer.
  const header = new Uint8Array(await blob.slice(0, 4).arrayBuffer());
  if (header[0] !== 0x50 || header[1] !== 0x4b || header[2] !== 3 || header[3] !== 4) {
    throw new Error("Missing EPUB header");
  }
  return blob;
}
