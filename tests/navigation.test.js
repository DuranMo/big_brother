import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

const watch = await readFile(new URL("../navigation-watch.js", import.meta.url), "utf8");
const bridge = await readFile(new URL("../navigation-bridge.js", import.meta.url), "utf8");

function fixture(namespace = "browser") {
  const window = new EventTarget();
  const redirects = [];
  const requests = [];
  const location = { href: "https://example.com/section/1", replace(url) { redirects.push(url); } };
  const history = {};
  for (const method of ["pushState", "replaceState"]) {
    history[method] = function (state, title, value) {
      assert.equal(this, history, "preserve native History receiver");
      const url = new URL(value, location.href);
      if (url.origin !== new URL(location.href).origin) throw new Error("SecurityError");
      location.href = url.href;
      return "native return value";
    };
  }
  const api = { runtime: { sendMessage(message) {
    return new Promise((resolve, reject) => requests.push({ message, resolve, reject }));
  } } };
  // Separate JS globals model MAIN and ISOLATED worlds with a shared DOM.
  const main = vm.createContext({ window, history, location, Event, URL });
  const isolated = vm.createContext({ window, location, [namespace]: api });
  vm.runInContext(bridge, isolated);
  vm.runInContext(watch, main);
  return { window, location, history, requests, redirects, main, isolated };
}

const tick = () => new Promise(resolve => setImmediate(resolve));
const blocked = { ok: true, redirected: true };

for (const namespace of ["browser", "chrome"]) {
test(`${namespace}: page-world History changes reach the isolated bridge without polling`, async () => {
  const page = fixture(namespace);
  assert.equal(page.requests.length, 1, "check the initial URL");
  page.requests.shift().resolve({ ok: true, redirected: false });
  await tick();
  assert.equal(page.history.pushState({}, "", "/section/2"), "native return value");
  assert.equal(page.requests[0].message.url, "https://example.com/section/2");
  page.requests.shift().resolve({ ok: true, redirected: false });
  await tick();
  assert.deepEqual(page.redirects, []);
  page.history.replaceState({}, "", "/feed");
  assert.equal(page.requests[0].message.type, "checkNavigation");
  assert.equal(page.requests[0].message.url, "https://example.com/feed");
  page.requests.shift().resolve(blocked);
  await tick();
  assert.deepEqual(page.redirects, [], "the page never assigns an extension URL; background owns navigation");
  assert.throws(() => page.history.pushState({}, "", "https://other.org/"), /SecurityError/);
  assert.equal(page.requests.length, 0, "a failed History call sends no event");
  const original = page.history.pushState;
  vm.runInContext(watch, page.main);
  vm.runInContext(bridge, page.isolated);
  assert.equal(page.history.pushState, original, "reinjection cannot wrap History twice");
  assert.equal(page.requests.length, 0);
});
}

test("bridge reports history traversal and restored pages, survives failures, and never redirects locally", async () => {
  const page = fixture();
  page.requests.shift().resolve({ ok: true, redirected: false });
  page.history.pushState({}, "", "/feed");
  const oldRequest = page.requests.shift();
  page.history.replaceState({}, "", "/section/2");
  page.requests.shift().resolve({ ok: true, redirected: false });
  oldRequest.resolve(blocked);
  await tick();
  assert.deepEqual(page.redirects, [], "a late blocked response cannot redirect a newly allowed URL");

  // Event data is ignored: the isolated script reads the actual location.
  page.window.dispatchEvent(new Event("big_brother:navigation"));
  assert.equal(page.requests.length, 0, "duplicate events are free of messaging work");
  page.location.href = "https://example.com/";
  page.window.dispatchEvent(new Event("popstate"));
  assert.equal(page.requests[0].message.url, page.location.href);
  page.requests.shift().resolve(blocked);
  await tick();
  assert.deepEqual(page.redirects, []);

  page.window.dispatchEvent(new Event("pageshow"));
  assert.equal(page.requests.length, 1, "BFCache restoration always checks the latest policy");
  page.requests.shift().reject(new Error("Extension updated"));
  await tick();
  page.window.dispatchEvent(new Event("big_brother:navigation"));
  assert.equal(page.requests.length, 1, "a failed message does not suppress retries");
  page.requests.shift().resolve({ ok: false });
  await tick();
  page.window.dispatchEvent(new Event("hashchange"));
  page.requests.shift().resolve({ ok: true, redirected: false });
  await tick();
  assert.equal(page.redirects.length, 0);
});
