export async function registerReaderWorker(reload = () => window.location.reload()) {
  try {
    const workers = navigator.serviceWorker;
    if (!workers) return;

    // Another tab can activate an update before register() resolves.
    // The first claim on an uncontrolled page establishes its initial worker.
    let controller = workers.controller;
    workers.addEventListener("controllerchange", function onChange() {
      const next = workers.controller;
      if (!next || next === controller) return;
      if (!controller) {
        controller = next;
        return;
      }
      workers.removeEventListener("controllerchange", onChange);
      reload();
    });

    const scope = import.meta.env.BASE_URL;
    if (import.meta.env.DEV) {
      await workers.register(`${scope}dev-sw.js?dev-sw`, { scope, type: "module" });
    } else {
      await workers.register(`${scope}service-worker.js`, { scope });
    }
  } catch (error) {
    console.warn("Could not register the offline reader.", error);
  }
}
