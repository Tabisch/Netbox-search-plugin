import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeAddresses, encodeQuery, resolveHost } from "../src/dns.js";

test("encodeQuery builds a DNS question", () => {
  const bytes = [...encodeQuery("sw1.example.com.", 1)];
  assert.deepEqual(bytes.slice(0, 12), [0, 0, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0]);
  const name = [3, ..."sw1", 7, ..."example", 3, ..."com", 0].map((c) => (typeof c === "string" ? c.charCodeAt(0) : c));
  assert.deepEqual(bytes.slice(12), [...name, 0, 1, 0, 1]);
  assert.throws(() => encodeQuery("a..b", 1));
});

// A response to `question` with the given [type, rdata] answers, using a
// compression pointer to the question name as real servers do.
function response(question, answers, rcode = 0) {
  const bytes = [...question];
  bytes[2] = 0x81;
  bytes[3] = 0x80 | rcode;
  bytes[7] = answers.length;
  for (const [type, data] of answers) {
    bytes.push(0xc0, 12, 0, type, 0, 1, 0, 0, 0x0e, 0x10, 0, data.length, ...data);
  }
  return new Uint8Array(bytes).buffer;
}

test("decodeAddresses reads A and AAAA records and skips others", () => {
  const q = encodeQuery("www.example.com", 1);
  const cname = [3, 119, 101, 98, 0xc0, 12];
  const v6 = [0x20, 0x01, 0x0d, 0xb8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1];
  assert.deepEqual(decodeAddresses(response(q, [[5, cname], [1, [10, 1, 2, 5]], [28, v6]])), ["10.1.2.5", "2001:db8::1"]);
  // NXDOMAIN
  assert.deepEqual(decodeAddresses(response(q, [], 3)), []);
});

test("resolveHost queries A and AAAA over DoH", async (t) => {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: new URL(url), init });
    const dns = new URL(url).searchParams.get("dns");
    const question = Uint8Array.from(atob(dns.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
    const type = question[question.length - 3];
    const answers = type === 1 ? [[1, [192, 0, 2, 7]]] : [];
    return new Response(response(question, answers), { headers: { "content-type": "application/dns-message" } });
  };
  t.after(() => (globalThis.fetch = original));
  assert.deepEqual(await resolveHost("https://dns.example.com/dns-query", "sw1.example.com"), ["192.0.2.7"]);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].init.headers.Accept, "application/dns-message");
  assert.equal(calls[0].init.credentials, "omit");
});
