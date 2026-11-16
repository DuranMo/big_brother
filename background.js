import { normalizeDomain, normalizeAllowedPath, buildRules, createNavigationCheck, ADDITION_COOLDOWN } from "./domains.js";
import { createDailyPainting } from "./daily-painting.js";

const extension = globalThis.browser ?? globalThis.chrome;
const getDailyPainting = createDailyPainting({
  storage: extension.storage.local,
  async loadCatalog() {
    const response = await fetch(extension.runtime.getURL("paintings.json"));
    if (!response.ok) throw new Error("Could not load the artwork catalog.");
    return response.json();
  }
});
const DEADLINE_ALARM = "cooldown-deadline";
const RETRY_ALARM = "reconcile";
let queue = Promise.resolve();
let navigationCheck = () => false;
let navigationSignature;
const redirectingTabs = new Set();

// Every event uses the same queue, so simultaneous popup requests cannot lose writes.
function enqueue(task) {
  const result = queue.then(task);
  queue = result.catch(error => console.error("big_brother:", error));
  return result;
}

async function reconcile() {
  // A persistent safety check also retries transient storage/rule/alarm failures.
  if (!await extension.alarms.get(RETRY_ALARM)) {
    await extension.alarms.create(RETRY_ALARM, { periodInMinutes: 1 });
  }
  const { domains = [] } = await extension.storage.local.get("domains");
  const now = Date.now();
  // Older versions did not record addition times. Keep their pending deadline,
  // or start a one-time cooldown on upgrade if no deadline was recorded.
  const entries = domains.map(entry => Number.isFinite(entry.addedAt) ? entry : {
    domain: entry.domain,
    addedAt: Number.isFinite(entry.removeAt) ? entry.removeAt - ADDITION_COOLDOWN : now
  });
  if (entries.some((entry, index) => entry !== domains[index])) {
    await extension.storage.local.set({ domains: entries });
  }
  await extension.alarms.clear("removal-deadline");
  const deadlines = entries.map(entry => entry.addedAt + ADDITION_COOLDOWN).filter(deadline => deadline > now);
  if (deadlines.length) {
    const when = Math.min(...deadlines);
    const alarm = await extension.alarms.get(DEADLINE_ALARM);
    if (!alarm || alarm.scheduledTime !== when) {
      await extension.alarms.create(DEADLINE_ALARM, { when });
    }
  } else {
    await extension.alarms.clear(DEADLINE_ALARM);
  }

  const rules = buildRules(entries);
  const signature = canonical(rules);
  if (signature !== navigationSignature) {
    navigationCheck = createNavigationCheck(rules);
    navigationSignature = signature;
  }
  const current = await extension.declarativeNetRequest.getDynamicRules();
  // Chrome may return object keys in a different order. Compare by value.
  if (canonical(current) !== signature) {
    await extension.declarativeNetRequest.updateDynamicRules({
      removeRuleIds: current.map(rule => rule.id), addRules: rules
    });
  }
  await reconcileNavigationScripts(entries);
  return entries;
}

async function reconcileNavigationScripts(entries) {
  // Only sites with exceptions can load a page and then navigate out of it.
  const matches = [...new Set(entries.filter(entry => entry.allowedPaths?.length)
    .map(entry => `*://*.${entry.domain}/*`))].sort();
  const scripts = [
    { id: "navigation-bridge", js: ["navigation-bridge.js"], world: "ISOLATED" },
    { id: "navigation-watch", js: ["navigation-watch.js"], world: "MAIN" }
  ].map(script => ({ ...script, matches, runAt: "document_start", allFrames: false, persistAcrossSessions: true }));
  const registered = await extension.scripting.getRegisteredContentScripts({ ids: scripts.map(script => script.id) });
  for (const script of scripts) {
    const current = registered.find(value => value.id === script.id);
    if (!matches.length) {
      if (current) await extension.scripting.unregisterContentScripts({ ids: [script.id] });
    } else if (!current) {
      await extension.scripting.registerContentScripts([script]);
    } else if (Object.keys(script).some(key => canonical(current[key]) !== canonical(script[key]))) {
      await extension.scripting.updateContentScripts([script]);
    }
  }
}

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

async function handleMessage(message) {
  let entries = await reconcile();
  if (message.type === "list") return entries;
  const domain = normalizeDomain(message.domain);
  const existing = entries.find(entry => entry.domain === domain);
  if (message.type === "add") {
    if (existing) throw new Error("That domain is already blocked.");
    entries = [...entries, { domain, addedAt: Date.now() }];
  } else if (message.type === "remove") {
    if (!existing) throw new Error("That domain is no longer in the list.");
    if (Date.now() < existing.addedAt + ADDITION_COOLDOWN) {
      throw new Error("This domain cannot be removed until 24 hours after it was added.");
    }
    entries = entries.filter(entry => entry.domain !== domain);
  } else {
    if (!existing) throw new Error("Add the domain before editing its exceptions.");
    const path = normalizeAllowedPath(message.path, domain);
    let allowedPaths = existing.allowedPaths ?? [];
    if (message.type === "allowPath") {
      if (allowedPaths.includes(path)) throw new Error("That exception is already allowed.");
      allowedPaths = [...allowedPaths, path];
    } else {
      allowedPaths = allowedPaths.filter(value => value !== path);
    }
    entries = entries.map(entry => entry === existing ? { ...entry, allowedPaths } : entry);
  }
  await extension.storage.local.set({ domains: entries });
  try {
    return await reconcile();
  } catch (error) {
    console.error("big_brother:", error);
    throw new Error("Saved, but browser synchronization failed. Reopen the popup to retry.");
  }
}

async function redirectNavigation(tabId, url) {
  if (redirectingTabs.has(tabId) || !navigationCheck(url)) return false;
  const blockedURL = extension.runtime.getURL("blocked.html");
  let tab;
  try { tab = await extension.tabs.get(tabId); } catch { return false; }
  if (tab.url === blockedURL || (tab.pendingUrl && tab.pendingUrl !== url)) return false;
  // Safari's tab URL can lag behind History API changes. Read the actual frame
  // URL instead, and ignore stale events or a tab that has navigated elsewhere.
  const frames = await extension.scripting.executeScript({
    target: { tabId, frameIds: [0] },
    func: () => location.href
  });
  if (frames.find(frame => frame.frameId === 0)?.result !== url) return false;
  // Navigate from the extension, rather than assigning an extension URL from a
  // website's content script. Both navigation guards use this single path.
  redirectingTabs.add(tabId);
  try {
    await extension.tabs.update(tabId, { url: blockedURL });
  } catch (error) {
    redirectingTabs.delete(tabId);
    throw error;
  }
  return true;
}

extension.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === "checkNavigation" && sender.id === extension.runtime.id &&
      sender.frameId === 0 && Number.isInteger(sender.tab?.id)) {
    // Safari can report an old path in sender.url. Accept the content script's
    // current URL, but never a different origin or a message from an iframe.
    try {
      const url = new URL(message.url);
      if (!["http:", "https:"].includes(url.protocol) || url.origin !== new URL(sender.url).origin) return false;
    } catch { return false; }
    enqueue(() => redirectNavigation(sender.tab.id, message.url)).then(
      redirected => sendResponse({ ok: true, redirected }),
      () => sendResponse({ ok: false })
    );
    return true;
  }
  if (message?.type === "dailyPainting" && sender.id === extension.runtime.id &&
      sender.url === extension.runtime.getURL("blocked.html")) {
    getDailyPainting().then(
      selection => sendResponse({ ok: true, ...selection }),
      error => sendResponse({ ok: false, error: error.message })
    );
    return true;
  }
  // The web-accessible blocked page cannot mutate the list.
  if (sender.id !== extension.runtime.id || sender.url !== extension.runtime.getURL("popup.html") ||
      !["list", "add", "remove", "allowPath", "removeAllowedPath"].includes(message?.type)) return false;
  enqueue(() => handleMessage(message)).then(
    domains => sendResponse({ ok: true, domains }),
    error => sendResponse({ ok: false, error: error.message || "Browser operation failed. Please retry." })
  );
  return true;
});

extension.alarms.onAlarm.addListener(alarm => {
  if ([DEADLINE_ALARM, RETRY_ALARM].includes(alarm.name)) enqueue(reconcile);
});
extension.runtime.onStartup.addListener(() => { enqueue(reconcile); });
extension.runtime.onInstalled.addListener(() => { enqueue(reconcile); });
extension.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.domains) enqueue(reconcile);
});

// Fast path for browsers that report in-page URL changes through tab updates.
extension.tabs.onUpdated.addListener((tabId, changeInfo) => {
  // The tab event and content script can report the same change. Keep a single
  // navigation in flight until it finishes, even if Safari reports a stale URL.
  if (changeInfo.status === "complete") redirectingTabs.delete(tabId);
  const url = changeInfo.url;
  if (!url || !/^https?:\/\//i.test(url)) return;
  enqueue(() => redirectNavigation(tabId, url));
});
extension.tabs.onRemoved.addListener(tabId => { redirectingTabs.delete(tabId); });
// Runs on every worker wake, including wakes after missing alarms or a restart.
enqueue(reconcile);
