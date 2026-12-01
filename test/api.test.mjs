import { test } from "node:test";
import assert from "node:assert/strict";
import {
  apiRequests,
  authHeader,
  checkConnection,
  describe,
  findIpAddresses,
  ipCreateSuggestion,
  ipCreateUrl,
  mostSpecificPrefix,
  nameFor,
  searchApi,
  webUrl,
} from "../src/api.js";

const base = "https://nb.example.com/netbox";

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

// Replaces global fetch for one test; `handler(url, init)` returns a Response.
function stubFetch(t, handler) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: new URL(url), init });
    return handler(new URL(url), init);
  };
  t.after(() => (globalThis.fetch = original));
  return calls;
}

test("auth header supports v1 and v2 tokens", () => {
  assert.equal(authHeader(""), null);
  assert.equal(authHeader(" 0123abcd "), "Token 0123abcd");
  assert.equal(authHeader("nbt_key.secret"), "Bearer nbt_key.secret");
});

test("api requests per search kind", () => {
  assert.deepEqual(apiRequests("sw01", { type: "devices" }), [{ label: "Devices", path: "/dcim/devices/", params: { q: "sw01" } }]);
  assert.deepEqual(apiRequests("10.0.0.0/8", { smart: true }), [
    { label: "Prefix", path: "/ipam/prefixes/", params: { prefix: "10.0.0.0/8" } },
  ]);
  const all = apiRequests("sw01");
  assert.ok(all.length > 5);
  assert.ok(all.every((r) => r.params.q === "sw01"));
});

test("web URL prefers display_url and falls back to the API url", () => {
  assert.equal(webUrl({ display_url: `${base}/dcim/devices/1/` }, base), `${base}/dcim/devices/1/`);
  assert.equal(webUrl({ url: `${base}/api/dcim/devices/1/` }, base), `${base}/dcim/devices/1/`);
});

test("name prefers the description, then the DNS name", () => {
  assert.equal(nameFor({ description: "Web server", dns_name: "web01.example.com" }, "10.0.0.1/24"), "Web server");
  assert.equal(nameFor({ description: "", dns_name: "web01.example.com" }, "10.0.0.1/24"), "web01.example.com");
  assert.equal(nameFor({ description: "", dns_name: "" }, "10.0.0.1/24"), null);
  assert.equal(nameFor({ description: "sw01" }, "sw01"), null);
});

test("describe summarizes common fields", () => {
  assert.equal(
    describe({ status: { value: "active", label: "Active" }, site: { display: "HQ" }, tenant: { display: "Ops" }, vid: 10 }),
    "Active · VID 10 · HQ · Ops",
  );
  assert.equal(
    describe({ assigned_object: { display: "eth0", device: { display: "sw01" } } }),
    "sw01 · eth0",
  );
});

test("searchApi sends auth, merges results and counts", async (t) => {
  const calls = stubFetch(t, (url) => {
    if (url.pathname.endsWith("/dcim/devices/")) {
      return json({ count: 7, results: [{ id: 1, display: "sw01", display_url: `${base}/dcim/devices/1/`, site: { display: "HQ" } }] });
    }
    return json({ count: 0, results: [] });
  });
  const { total, results, errors } = await searchApi(base, "abc", "sw01", { limit: 5 });
  assert.equal(total, 7);
  assert.deepEqual(results, [{ typeLabel: "Devices", display: "sw01", name: null, detail: "HQ", url: `${base}/dcim/devices/1/` }]);
  assert.deepEqual(errors, []);
  const deviceCall = calls.find((c) => c.url.pathname === "/netbox/api/dcim/devices/");
  assert.equal(deviceCall.url.searchParams.get("q"), "sw01");
  assert.equal(deviceCall.url.searchParams.get("limit"), "5");
  assert.equal(deviceCall.init.headers.Authorization, "Token abc");
});

test("searchApi keeps partial results when some requests fail", async (t) => {
  stubFetch(t, (url) =>
    url.pathname.includes("/circuits/") ? json({ detail: "nope" }, 500) : json({ count: 0, results: [] }),
  );
  const { total, errors } = await searchApi(base, "", "x");
  assert.equal(total, 0);
  assert.equal(errors.length, 1);
});

test("searchApi reports authorization problems", async (t) => {
  stubFetch(t, () => json({ detail: "Authentication credentials were not provided." }, 403));
  await assert.rejects(searchApi(base, "", "x", { type: "devices" }), /log in to NetBox or add an API token/);
});

test("an HTML login page counts as not authorized", async (t) => {
  stubFetch(t, () => new Response("<html>login</html>", { headers: { "content-type": "text/html" } }));
  await assert.rejects(searchApi(base, "", "x", { type: "devices" }), /Not authorized/);
});

test("rejected token has its own message", async (t) => {
  stubFetch(t, () => json({ detail: "Invalid token" }, 403));
  await assert.rejects(checkConnection(base, "bad"), /token was rejected/);
});

test("checkConnection returns the version", async (t) => {
  stubFetch(t, (url) => json(url.pathname.endsWith("/status/") ? { "netbox-version": "4.3.1" } : { count: 0, results: [] }));
  assert.equal(await checkConnection(base, ""), "4.3.1");
});

test("searchApi falls back to global search when a detected value has no matches", async (t) => {
  const calls = stubFetch(t, (url) => {
    if (url.pathname.endsWith("/dcim/devices/") && url.searchParams.get("q") === "10.0.0.1") {
      return json({ count: 1, results: [{ id: 1, display: "sw01", display_url: `${base}/dcim/devices/1/` }] });
    }
    return json({ count: 0, results: [] });
  });
  const { total, results, fallback } = await searchApi(base, "", "10.0.0.1", { smart: true });
  assert.equal(fallback, true);
  assert.equal(total, 1);
  assert.equal(results[0].display, "sw01");
  assert.equal(calls[0].url.searchParams.get("address"), "10.0.0.1");
  assert.ok(calls.slice(1).every((c) => c.url.searchParams.get("q") === "10.0.0.1"));
});

test("searchApi keeps detected results without fallback", async (t) => {
  const calls = stubFetch(t, () => json({ count: 1, results: [{ id: 1, display: "10.0.0.1/24" }] }));
  const { total, fallback } = await searchApi(base, "", "10.0.0.1", { smart: true });
  assert.equal(fallback, false);
  assert.equal(total, 1);
  assert.equal(calls.length, 1);
});

const active = { value: "active", label: "Active" };
const container = { value: "container", label: "Container" };

test("mostSpecificPrefix picks the longest mask", () => {
  const prefixes = [{ prefix: "10.0.0.0/8" }, { prefix: "10.1.2.0/24" }, { prefix: "10.1.0.0/16" }];
  assert.equal(mostSpecificPrefix(prefixes).prefix, "10.1.2.0/24");
  assert.equal(mostSpecificPrefix([]), null);
});

test("ipCreateUrl prefills address, VRF, tenant and status", () => {
  const prefix = { prefix: "10.1.2.0/24", vrf: { id: 3 }, tenant: { id: 7 }, status: active };
  const url = new URL(ipCreateUrl(base, "10.1.2.5", prefix));
  assert.equal(url.pathname, "/netbox/ipam/ip-addresses/add/");
  assert.deepEqual(Object.fromEntries(url.searchParams), { address: "10.1.2.5/24", vrf: "3", tenant: "7", status: "active" });
  // A given mask wins; containers have no IP status; missing fields are left out.
  const other = new URL(ipCreateUrl(base, "10.1.2.5/25", { prefix: "10.0.0.0/8", vrf: null, tenant: null, status: container }));
  assert.deepEqual(Object.fromEntries(other.searchParams), { address: "10.1.2.5/25" });
});

test("ipCreateSuggestion uses the most specific prefix for a new IP", async (t) => {
  const calls = stubFetch(t, (url) => {
    if (url.pathname.endsWith("/ipam/prefixes/")) {
      return json({
        count: 2,
        results: [
          { id: 1, display: "10.0.0.0/8", prefix: "10.0.0.0/8", status: container, tenant: { id: 1, display: "Corp" } },
          { id: 2, display: "10.1.2.0/24", prefix: "10.1.2.0/24", status: active, vrf: { id: 3, display: "Blue" }, tenant: { id: 7, display: "Ops" } },
        ],
      });
    }
    // The same address exists, but in the global table, not in VRF Blue.
    return json({ count: 1, results: [{ id: 9, address: "10.1.2.5/24", vrf: null }] });
  });
  const suggestion = await ipCreateSuggestion(base, "", "10.1.2.5");
  assert.equal(suggestion.address, "10.1.2.5");
  assert.equal(suggestion.prefix, "10.1.2.0/24");
  assert.equal(suggestion.detail, "Active · Blue · Ops");
  assert.equal(suggestion.url, `${base}/ipam/ip-addresses/add/?address=10.1.2.5%2F24&vrf=3&tenant=7&status=active`);
  assert.equal(calls.find((c) => c.url.pathname.endsWith("/prefixes/")).url.searchParams.get("contains"), "10.1.2.5");
});

test("ipCreateSuggestion skips existing IPs, IPs outside prefixes and other queries", async (t) => {
  let ips = [{ id: 9, address: "10.1.2.5/24", vrf: null }];
  let prefixes = [{ id: 2, prefix: "10.1.2.0/24", vrf: null }];
  const calls = stubFetch(t, (url) => json({ results: url.pathname.endsWith("/prefixes/") ? prefixes : ips }));
  assert.equal(await ipCreateSuggestion(base, "", "10.1.2.5"), null);
  ips = [];
  prefixes = [];
  assert.equal(await ipCreateSuggestion(base, "", "10.1.2.5"), null);
  const before = calls.length;
  assert.equal(await ipCreateSuggestion(base, "", "10.1.2.0/24"), null);
  assert.equal(await ipCreateSuggestion(base, "", "sw01"), null);
  assert.equal(calls.length, before);
});

test("ipCreateUrl prefills the DNS name", () => {
  const url = new URL(ipCreateUrl(base, "10.1.2.5", { prefix: "10.1.2.0/24" }, { dnsName: "sw1.example.com" }));
  assert.equal(url.searchParams.get("dns_name"), "sw1.example.com");
});

test("findIpAddresses matches by address and DNS name without duplicates", async (t) => {
  const ip = (id, address, dns) => ({ id, display: address, address, dns_name: dns, display_url: `${base}/ipam/ip-addresses/${id}/` });
  const calls = stubFetch(t, (url) => {
    if (url.searchParams.get("address") === "10.1.2.5") {
      return json({ count: 1, results: [ip(1, "10.1.2.5/24", "sw1.example.com")] });
    }
    // An older NetBox that ignores the filter returns unrelated IPs.
    return json({ count: 3, results: [ip(1, "10.1.2.5/24", "SW1.example.com."), ip(2, "10.9.9.9/24", "sw1.example.com"), ip(3, "10.0.0.1/24", "other")] });
  });
  const results = await findIpAddresses(base, "", { addresses: ["10.1.2.5"], hostname: "sw1.example.com" });
  assert.deepEqual(results.map((r) => [r.display, r.via]), [["10.1.2.5/24", "address"], ["10.9.9.9/24", "DNS name"]]);
  assert.equal(results[0].url, `${base}/ipam/ip-addresses/1/`);
  assert.equal(calls[1].url.searchParams.get("dns_name__ie"), "sw1.example.com");
});

test("findIpAddresses without a host name only looks up addresses", async (t) => {
  const calls = stubFetch(t, () => json({ count: 0, results: [] }));
  assert.deepEqual(await findIpAddresses(base, "", { addresses: ["10.1.2.5"] }), []);
  assert.equal(calls.length, 1);
});
