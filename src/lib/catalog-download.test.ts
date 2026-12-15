import { afterEach, expect, it, vi } from "vitest";
import { downloadCatalogEpub } from "./catalog-download";

const origin = "https://standardebooks.org";
const path = "/ebooks/bram-stoker/dracula/downloads/bram-stoker_dracula.epub";
const url = origin + path + "?source=download";
const next = path + "?download-token=1234.abc";
const book = () => new Response(new Uint8Array([80, 75, 3, 4, 1]), { headers: { "Content-Type": "application/epub+zip" } });
const page = (content = "0; url=" + next) => new Response(
  `<?xml version="1.0"?><!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml"><head>
    <meta http-equiv="refresh" content="${content}"/>
  </head><body><a href="/elsewhere">Other</a></body></html>`,
  { headers: { "Content-Type": "application/xhtml+xml; charset=utf-8" } },
);

afterEach(() => vi.unstubAllGlobals());

it("accepts a direct archive without a second request", async () => {
  const get = vi.fn().mockResolvedValueOnce(book());
  vi.stubGlobal("fetch", get);
  expect((await downloadCatalogEpub(url)).size).toBe(5);
  expect(get).toHaveBeenCalledTimes(1);
});

it("follows one immediate publisher handoff with the same deadline and book", async () => {
  const get = vi.fn().mockResolvedValueOnce(page()).mockResolvedValueOnce(book());
  vi.stubGlobal("fetch", get);
  expect((await downloadCatalogEpub(url)).size).toBe(5);
  expect(get.mock.calls.map(([href]) => href)).toEqual([url, origin + next]);
  for (const [, options] of get.mock.calls) {
    expect(options.redirect).toBe("error");
    expect(options.credentials).toBe("omit");
    expect(options.signal).toBe(get.mock.calls[0][1].signal);
  }
});

it.each([
  "0; url=https://elsewhere.example" + next,
  "0; url=//elsewhere.example" + next,
  "0; url=" + next.replace("dracula.epub", "other.epub"),
  "0; url=" + path + "?download-token=",
  "0; url=" + next + "&amp;another=value",
  "10; url=" + next,
])("refuses unexpected refresh %s", async content => {
  const get = vi.fn().mockResolvedValueOnce(page(content));
  vi.stubGlobal("fetch", get);
  await expect(downloadCatalogEpub(url)).rejects.toThrow();
  expect(get).toHaveBeenCalledTimes(1);
});

it("never follows a second handoff", async () => {
  const get = vi.fn().mockResolvedValueOnce(page()).mockResolvedValueOnce(page());
  vi.stubGlobal("fetch", get);
  await expect(downloadCatalogEpub(url)).rejects.toThrow("Missing EPUB header");
  expect(get).toHaveBeenCalledTimes(2);
});

it("rejects incomplete downloads", async () => {
  const get = vi.fn().mockResolvedValueOnce(new Response("PK"));
  vi.stubGlobal("fetch", get);
  await expect(downloadCatalogEpub(url)).rejects.toThrow("Missing EPUB header");
  expect(get).toHaveBeenCalledTimes(1);
});

const html = (head: string) => new Response(
  `<!doctype html><html><head>${head}</head><body><img src="/ignored"><a href="/other">More</a></body></html>`,
  { headers: { "Content-Type": "text/html; charset=UTF-8" } },
);
const refresh = `<meta http-equiv="refresh" content="0; url=${next}">`;

it("accepts the HTML handoff returned to browsers with non-XML void elements", async () => {
  const get = vi.fn().mockResolvedValueOnce(html(refresh)).mockResolvedValueOnce(book());
  vi.stubGlobal("fetch", get);
  expect((await downloadCatalogEpub(url)).size).toBe(5);
  expect(get.mock.calls.map(([href]) => href)).toEqual([url, origin + next]);
});

it.each([refresh + refresh, refresh.replace(next, "https://elsewhere.example" + next), ""])(
  "rejects ambiguous, foreign or absent HTML refresh instructions (%#)", async head => {
    const get = vi.fn().mockResolvedValueOnce(html(head));
    vi.stubGlobal("fetch", get);
    await expect(downloadCatalogEpub(url)).rejects.toThrow();
    expect(get).toHaveBeenCalledTimes(1);
  },
);
