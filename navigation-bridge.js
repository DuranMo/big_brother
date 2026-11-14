// Keep extension messaging isolated from the website's scripts.
(() => {
  const marker = Symbol.for("big_brother.navigationBridge");
  if (globalThis[marker]) return;
  globalThis[marker] = true;
  const extension = globalThis.browser ?? globalThis.chrome;
  let previous;
  async function check() {
    const url = location.href;
    if (url === previous) return;
    previous = url;
    try {
      const result = await extension.runtime.sendMessage({ type: "checkNavigation", url });
      // A late response must not redirect a newer, allowed navigation.
      if (result?.ok && result.blocked && location.href === url) location.replace(result.url);
      if (!result?.ok && previous === url) previous = undefined;
    } catch {
      if (previous === url) previous = undefined;
    }
  }
  for (const event of ["big_brother:navigation", "popstate", "hashchange"]) {
    window.addEventListener(event, check);
  }
  // BFCache can restore an old page after the policy has changed.
  window.addEventListener("pageshow", () => { previous = undefined; check(); });
  check();
})();
