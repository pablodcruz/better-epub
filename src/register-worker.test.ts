import { afterEach, expect, it, vi } from "vitest";
import { isEpubFileLaunch } from "./lib/epub-file";
import { registerReaderWorker } from "./register-worker";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function setup(controller: object | null = {}) {
  const register = vi.fn(async () => {});
  const workers = Object.assign(new EventTarget(), { controller, register });
  vi.stubGlobal("navigator", { serviceWorker: workers });
  function change(next: object | null) {
    workers.controller = next;
    workers.dispatchEvent(new Event("controllerchange"));
  }
  return { register, change, reload: vi.fn() };
}

it("reloads once when another tab replaces the controller during registration", async () => {
  vi.stubEnv("DEV", false);
  vi.stubEnv("BASE_URL", "./");
  const { register, change, reload } = setup();
  let finish!: () => void;
  register.mockReturnValue(new Promise<void>((resolve) => { finish = resolve; }));
  const pending = registerReaderWorker(reload);
  expect(register).toHaveBeenCalledWith("./service-worker.js", { scope: "./" });
  change({});
  expect(reload).toHaveBeenCalledOnce();
  finish();
  await pending;
  change({});
  expect(reload).toHaveBeenCalledOnce();
});

it("ignores the first claim and unchanged or missing controllers, then reloads on update", async () => {
  vi.stubEnv("DEV", true);
  vi.stubEnv("BASE_URL", "/");
  const { register, change, reload } = setup(null);
  await registerReaderWorker(reload);
  expect(register).toHaveBeenCalledWith("/dev-sw.js?dev-sw", { scope: "/", type: "module" });
  const first = {};
  change(first);
  change(first);
  change(null);
  expect(reload).not.toHaveBeenCalled();
  change({});
  expect(reload).toHaveBeenCalledOnce();
});

it("keeps listening for updates when registration fails", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const { register, change, reload } = setup();
  register.mockRejectedValue(new Error("offline"));
  await registerReaderWorker(reload);
  expect(reload).not.toHaveBeenCalled();
  change({});
  expect(reload).toHaveBeenCalledOnce();
});

it("leaves unsupported browsers alone", async () => {
  vi.stubGlobal("navigator", {});
  const reload = vi.fn();
  await registerReaderWorker(reload);
  expect(reload).not.toHaveBeenCalled();
});

it("serves the offline shell only for the declared file launch navigation", () => {
  const scope = "https://example.org/books/";
  const request = { method: "GET", mode: "navigate" as const, url: scope + "?import=epub" };
  expect(isEpubFileLaunch(request, scope)).toBe(true);
  for (const override of [
    { method: "POST" }, { mode: "cors" as const }, { url: scope + "?shared=1" },
    { url: scope + "?import=epub&extra=1" }, { url: scope + "resource?import=epub" },
    { url: "https://other.example/books/?import=epub" },
  ]) expect(isEpubFileLaunch({ ...request, ...override }, scope)).toBe(false);
});
