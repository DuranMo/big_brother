// Runs in the page's world: an isolated script cannot wrap a site's History API.
(() => {
  const marker = Symbol.for("big_brother.navigation");
  if (window[marker]) return;
  window[marker] = true;
  let previous = location.href;
  function changed() {
    if (previous === location.href) return;
    previous = location.href;
    window.dispatchEvent(new Event("big_brother:navigation"));
  }
  for (const method of ["pushState", "replaceState"]) {
    const original = history[method];
    history[method] = function (...args) {
      const result = Reflect.apply(original, this, args);
      changed();
      return result;
    };
  }
})();
