import { findIpAddresses, ipCreateSuggestion, searchApi } from "./api.js";
import { resolveHost } from "./dns.js";
import { ALL, OBJECT_TYPES, buildSearchUrl, detectQuery } from "./netbox.js";
import {
  ALL_SITES,
  findInstance,
  getSettings,
  getTokens,
  hasApiAccess,
  hostOf,
  searchNetBox,
} from "./settings.js";

const CONFIGURE_ID = "configure";
const SEP = "|";
// What the menu item searches for: the selected text or a link.
const SELECTION = "sel";
const LINK = "link";

function instanceLabel(instance) {
  return instance.name || hostOf(instance.url);
}

function addTypeItems(parentId, prefix, types, settings, contexts) {
  chrome.contextMenus.create({
    id: `${prefix}${SEP}${ALL}`,
    parentId,
    title: settings.smartDetect ? "All objects (auto-detect)" : "All objects",
    contexts,
  });
  if (!types.length) {
    return;
  }
  chrome.contextMenus.create({ id: `${prefix}${SEP}separator`, parentId, type: "separator", contexts });
  for (const type of types) {
    chrome.contextMenus.create({ id: `${prefix}${SEP}${type.key}`, parentId, title: type.label, contexts });
  }
}

// Menu item ids are "<source>|<instanceId>|<type>" so the click handler
// needs no state.
async function buildContextMenu() {
  const settings = await getSettings();
  await chrome.contextMenus.removeAll();

  if (!settings.instances.length) {
    chrome.contextMenus.create({
      id: CONFIGURE_ID,
      title: "Search NetBox: set up an instance…",
      contexts: ["selection", "link"],
    });
    return;
  }

  const types = OBJECT_TYPES.filter((t) => settings.menuTypes.includes(t.key));
  // With more than one top-level item Chrome nests them under the extension
  // name, so each instance gets its own submenus.
  for (const instance of settings.instances) {
    const label = instanceLabel(instance);

    const selPrefix = `${SELECTION}${SEP}${instance.id}`;
    chrome.contextMenus.create({
      id: `${selPrefix}${SEP}parent`,
      title: `Search ${label} for "%s"`,
      contexts: ["selection"],
    });
    addTypeItems(`${selPrefix}${SEP}parent`, selPrefix, types, settings, ["selection"]);

    const linkPrefix = `${LINK}${SEP}${instance.id}`;
    chrome.contextMenus.create({
      id: `${linkPrefix}${SEP}parent`,
      title: `Search ${label} for link text`,
      contexts: ["link"],
    });
    addTypeItems(`${linkPrefix}${SEP}parent`, linkPrefix, types, settings, ["link"]);
  }
}

// Serialize rebuilds so overlapping storage events can't create duplicate ids.
let rebuilding = Promise.resolve();
function rebuildContextMenu() {
  rebuilding = rebuilding.then(buildContextMenu).catch((error) => console.error(error));
  return rebuilding;
}

// The text of the link that was right-clicked, read from the page (clicking
// our menu item grants activeTab). Falls back to the link's host name.
async function linkQuery(info, tab) {
  let text = "";
  try {
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id, frameIds: [info.frameId ?? 0] },
      args: [info.linkUrl],
      func: (href) => {
        const link = [...document.links].find((a) => a.href === href);
        return link ? link.innerText.trim() : "";
      },
    });
    text = result || "";
  } catch {
    // Pages like the Chrome Web Store can't be scripted.
  }
  // Long texts ("Click here to view the device dashboard") make poor queries.
  if (text && text.length <= 100 && !text.includes("\n")) {
    return text;
  }
  try {
    return new URL(info.linkUrl).hostname;
  } catch {
    return "";
  }
}

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId === CONFIGURE_ID) {
    chrome.runtime.openOptionsPage();
    return;
  }
  const [source, instanceId, type] = String(info.menuItemId).split(SEP);
  const query = source === LINK ? await linkQuery(info, tab) : info.selectionText;
  if (query?.trim()) {
    searchNetBox(query, { instanceId, type });
  }
});

// Content scripts for all sites, each only registered while its option is
// on and access to all sites is granted:
// - the selection preview, in all frames so selections inside framesets and
//   iframes (e.g. switch web interfaces) get a preview too;
// - the page check, in top frames only.
const PREVIEW_SCRIPT_ID = "preview";
const PAGE_CHECK_SCRIPT_ID = "pagecheck";

const CONTENT_SCRIPTS = [
  {
    script: { id: PREVIEW_SCRIPT_ID, matches: ["<all_urls>"], js: ["src/preview.js"], runAt: "document_idle", allFrames: true },
    enabled: (settings) => settings.hoverPreview,
  },
  {
    script: { id: PAGE_CHECK_SCRIPT_ID, matches: ["http://*/*", "https://*/*"], js: ["src/pagecheck.js"], runAt: "document_idle", allFrames: false },
    enabled: (settings) => settings.pageCheck,
  },
];

async function syncContentScripts() {
  const settings = await getSettings();
  const allowed =
    settings.apiEnabled && settings.instances.length > 0 && (await chrome.permissions.contains({ origins: ALL_SITES }));
  const registered = await chrome.scripting.getRegisteredContentScripts({
    ids: CONTENT_SCRIPTS.map((c) => c.script.id),
  });
  for (const { script, enabled } of CONTENT_SCRIPTS) {
    const wanted = allowed && enabled(settings);
    const current = registered.find((r) => r.id === script.id);
    if (wanted && !current) {
      await chrome.scripting.registerContentScripts([script]);
    } else if (wanted && current.allFrames !== script.allFrames) {
      // Registered by an older version with other frame settings.
      await chrome.scripting.updateContentScripts([script]);
    } else if (!wanted && current) {
      await chrome.scripting.unregisterContentScripts({ ids: [script.id] });
    }
  }
}

let syncing = Promise.resolve();
function queueSync() {
  syncing = syncing.then(syncContentScripts).catch((error) => console.error(error));
  return syncing;
}

// Short-lived cache so selecting the same text again doesn't hit the API.
const previewCache = new Map();
const PREVIEW_TTL_MS = 60_000;

async function previewLookup(query, senderUrl) {
  const settings = await getSettings();
  if (!settings.hoverPreview) {
    return null;
  }
  const instance = findInstance(settings);
  if (!(await hasApiAccess(settings, instance))) {
    return null;
  }
  // No previews on NetBox itself.
  const onNetBox = (i) => senderUrl === i.url || senderUrl.startsWith(`${i.url}/`);
  if (senderUrl && settings.instances.some(onNetBox)) {
    return null;
  }

  const key = `${instance.id}${SEP}${query}`;
  const cached = previewCache.get(key);
  if (cached && Date.now() - cached.time < PREVIEW_TTL_MS) {
    return cached.value;
  }

  const tokens = await getTokens();
  let value;
  try {
    // An IP address that isn't in NetBox yet gets a "create" link, prefilled
    // from its prefix. A failed lookup just leaves the link out.
    const [{ total, results, fallback }, create] = await Promise.all([
      searchApi(instance.url, tokens[instance.id], query, { smart: settings.smartDetect, limit: 3 }),
      ipCreateSuggestion(instance.url, tokens[instance.id], query).catch(() => null),
    ]);
    if (total || create) {
      value = {
        instanceName: instanceLabel(instance),
        total,
        results: results.slice(0, 5),
        searchUrl: buildSearchUrl(instance.url, query, { smart: settings.smartDetect && !fallback }),
        create,
      };
    } else {
      value = null;
    }
  } catch {
    value = null;
  }
  previewCache.set(key, { time: Date.now(), value });
  return value;
}

// Page check: the IP address each tab's page was loaded from, as reported by
// the browser. This is the address Chrome actually connected to, resolved
// with the system's DNS, so internal host names work too. Kept in session
// storage because the service worker can stop between page load and check.
// Only sites the extension has access to are reported.
const tabKey = (tabId) => `tab-ip-${tabId}`;

chrome.webRequest.onResponseStarted.addListener(
  (details) => {
    if (details.tabId < 0 || !details.ip) {
      return;
    }
    let host;
    try {
      host = new URL(details.url).hostname;
    } catch {
      return;
    }
    chrome.storage.session.set({ [tabKey(details.tabId)]: { host, ip: details.ip } }).catch(() => {});
  },
  { urls: ["http://*/*", "https://*/*"], types: ["main_frame"] },
);

chrome.tabs.onRemoved.addListener((tabId) => {
  chrome.storage.session.remove(tabKey(tabId)).catch(() => {});
});

const DNS_TIMEOUT_MS = 3000;

// The IP addresses a page's host stands for: the host itself if it is an IP
// address, else the address Chrome connected to, else (if configured) the
// addresses from DNS-over-HTTPS.
async function pageAddresses(settings, host, tabId) {
  const literal = host.replace(/^\[|\]$/g, "");
  const detected = detectQuery(literal);
  if (detected?.kind === "IP address") {
    return { addresses: [detected.params.address], hostname: null };
  }
  const key = tabKey(tabId);
  const stored = tabId == null ? {} : await chrome.storage.session.get(key);
  const connected = stored[key];
  if (connected?.host === host) {
    return { addresses: [connected.ip.replace(/^\[|\]$/g, "")], hostname: host };
  }
  if (settings.dohUrl) {
    try {
      const addresses = await resolveHost(settings.dohUrl, host, { signal: AbortSignal.timeout(DNS_TIMEOUT_MS) });
      return { addresses, hostname: host };
    } catch {
      // Fall through to matching the DNS name only.
    }
  }
  return { addresses: [], hostname: host };
}

// Short-lived cache, so reloading or browsing within a site doesn't hit the
// API every time.
const pageCache = new Map();
const PAGE_TTL_MS = 60_000;
const DISMISSED_KEY = "page-check-dismissed";

async function dismissedHosts() {
  const { [DISMISSED_KEY]: hosts = [] } = await chrome.storage.session.get(DISMISSED_KEY);
  return hosts;
}

// "Not now" on the banner: no more offers for that host until the browser
// restarts.
async function dismissHost(host) {
  const hosts = await dismissedHosts();
  if (!hosts.includes(host)) {
    await chrome.storage.session.set({ [DISMISSED_KEY]: [...hosts, host] });
  }
}

// What the page check shows for a page: { status: "found", results } if its
// IP address or host name is in NetBox, { status: "missing", create } if its
// address isn't but lies inside a known prefix, otherwise null.
async function pageLookup(pageUrl, tabId) {
  const settings = await getSettings();
  if (!settings.pageCheck) {
    return null;
  }
  const instance = findInstance(settings);
  if (!(await hasApiAccess(settings, instance))) {
    return null;
  }
  let url;
  try {
    url = new URL(pageUrl);
  } catch {
    return null;
  }
  if (!["http:", "https:"].includes(url.protocol)) {
    return null;
  }
  const onNetBox = (i) => pageUrl === i.url || pageUrl.startsWith(`${i.url}/`);
  if (settings.instances.some(onNetBox)) {
    return null;
  }

  const { addresses, hostname } = await pageAddresses(settings, url.hostname, tabId);
  const key = `${instance.id}${SEP}${hostname ?? ""}${SEP}${addresses.join(",")}`;
  const cached = pageCache.get(key);
  if (cached && Date.now() - cached.time < PAGE_TTL_MS) {
    return cached.value;
  }

  const token = (await getTokens())[instance.id];
  const dismissed = (await dismissedHosts()).includes(url.hostname);
  let value = null;
  try {
    const results = await findIpAddresses(instance.url, token, { addresses, hostname });
    if (results.length) {
      value = { status: "found", instanceName: instanceLabel(instance), host: url.hostname, results: results.slice(0, 5) };
    } else if (!dismissed) {
      // The first address inside a known prefix gets the "document" offer.
      for (const address of addresses) {
        const create = await ipCreateSuggestion(instance.url, token, address, { dnsName: hostname ?? undefined });
        if (create) {
          value = { status: "missing", instanceName: instanceLabel(instance), host: url.hostname, create };
          break;
        }
      }
    }
  } catch {
    value = null;
  }
  // A missing address isn't cached, so the offer disappears as soon as the
  // address is documented.
  if (value?.status !== "missing") {
    pageCache.set(key, { time: Date.now(), value });
  }
  return value;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) {
    return false;
  }
  if (message?.action === "search") {
    // From the popup, which closes right away; the search (and any API
    // lookup for a single match) continues here.
    searchNetBox(message.query, { instanceId: message.instanceId, type: message.type });
    return false;
  }
  if (message?.action === "preview" && typeof message.query === "string") {
    previewLookup(message.query.trim(), sender.url).then(sendResponse, () => sendResponse(null));
    return true;
  }
  if (message?.action === "pageCheck" && sender.tab && sender.frameId === 0) {
    pageLookup(sender.url, sender.tab.id).then(sendResponse, () => sendResponse(null));
    return true;
  }
  if (message?.action === "pageCheckDismiss" && typeof message.host === "string") {
    dismissHost(message.host).catch((error) => console.error(error));
    return false;
  }
  return false;
});

chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  await rebuildContextMenu();
  await queueSync();
  if (reason === "install") {
    const { instances } = await getSettings();
    if (!instances.length) {
      chrome.runtime.openOptionsPage();
    }
  }
});

chrome.runtime.onStartup.addListener(() => {
  rebuildContextMenu();
  queueSync();
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "sync") {
    previewCache.clear();
    pageCache.clear();
    rebuildContextMenu();
    queueSync();
  }
  if (area === "local" && changes.tokens) {
    previewCache.clear();
    pageCache.clear();
  }
});

chrome.permissions.onAdded.addListener(queueSync);
chrome.permissions.onRemoved.addListener(queueSync);

// Address bar: type "nb", press Tab/Space, then the search term. The default
// instance is used; other instances are offered as suggestions.
function escapeXml(text) {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

chrome.omnibox.onInputChanged.addListener(async (text, suggest) => {
  const settings = await getSettings();
  const defaultInstance = settings.instances.find((i) => i.id === settings.defaultInstanceId);
  chrome.omnibox.setDefaultSuggestion({
    description: defaultInstance
      ? `Search ${escapeXml(instanceLabel(defaultInstance))} for: %s`
      : "No NetBox instance configured – press Enter to open the options",
  });
  if (!text.trim()) {
    return suggest([]);
  }
  suggest(
    settings.instances
      .filter((i) => i.id !== settings.defaultInstanceId)
      .map((i) => ({
        content: `${text}${SEP}${i.id}`,
        description: `Search <match>${escapeXml(instanceLabel(i))}</match> for: ${escapeXml(text)}`,
      })),
  );
});

chrome.omnibox.onInputEntered.addListener((input, disposition) => {
  // Suggestions carry the instance id after the last separator.
  const index = input.lastIndexOf(SEP);
  const candidateId = index >= 0 ? input.slice(index + 1) : "";
  const isSuggestion = /^[0-9a-f-]{36}$/.test(candidateId);
  const query = isSuggestion ? input.slice(0, index) : input;
  const instanceId = isSuggestion ? candidateId : undefined;
  if (query.trim()) {
    searchNetBox(query, { instanceId, disposition });
  } else {
    chrome.runtime.openOptionsPage();
  }
});
