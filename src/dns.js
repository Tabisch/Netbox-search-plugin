// DNS-over-HTTPS (RFC 8484) lookups. Chrome extensions have no DNS API, so a
// host name is resolved by asking a DoH server. The binary "dns-message"
// format is used because every DoH server supports it (Cloudflare, Google,
// Quad9, AdGuard Home, Pi-hole with a DoH frontend, Windows Server, …).
// No chrome.* APIs here, so this module can be unit tested in Node.

const TYPE_A = 1;
const TYPE_AAAA = 28;

function base64url(bytes) {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// A DNS query message for `name` (already ASCII/punycode) and `type`.
export function encodeQuery(name, type) {
  const labels = name.replace(/\.$/, "").split(".");
  const bytes = [
    0, 0, // ID 0, as RFC 8484 recommends for HTTP caching
    0x01, 0x00, // flags: recursion desired
    0, 1, // one question
    0, 0, 0, 0, 0, 0, // no answer, authority or additional records
  ];
  for (const label of labels) {
    if (!label || label.length > 63 || /[^\x21-\x7e]/.test(label)) {
      throw new Error(`Invalid host name: ${name}`);
    }
    bytes.push(label.length, ...[...label].map((c) => c.charCodeAt(0)));
  }
  bytes.push(0, type >> 8, type & 0xff, 0, 1); // root label, QTYPE, QCLASS IN
  return new Uint8Array(bytes);
}

// Skips a (possibly compressed) domain name, returns the offset after it.
function skipName(view, offset) {
  for (;;) {
    const length = view.getUint8(offset);
    if (length === 0) {
      return offset + 1;
    }
    if ((length & 0xc0) === 0xc0) {
      return offset + 2;
    }
    offset += length + 1;
  }
}

function formatIPv6(view, offset) {
  const groups = [];
  for (let i = 0; i < 8; i++) {
    groups.push(view.getUint16(offset + i * 2).toString(16));
  }
  // The URL parser gives the canonical (compressed) form.
  return new URL(`http://[${groups.join(":")}]/`).hostname.slice(1, -1);
}

// The A and AAAA addresses in a DNS response message. CNAMEs are followed by
// the resolver, so their targets' addresses are in the answer section too.
export function decodeAddresses(buffer) {
  const view = new DataView(buffer instanceof ArrayBuffer ? buffer : buffer.buffer);
  const rcode = view.getUint8(3) & 0x0f;
  if (rcode !== 0) {
    return [];
  }
  const questions = view.getUint16(4);
  const answers = view.getUint16(6);
  let offset = 12;
  for (let i = 0; i < questions; i++) {
    offset = skipName(view, offset) + 4;
  }
  const addresses = [];
  for (let i = 0; i < answers; i++) {
    offset = skipName(view, offset);
    const type = view.getUint16(offset);
    const length = view.getUint16(offset + 8);
    const data = offset + 10;
    if (type === TYPE_A && length === 4) {
      addresses.push([0, 1, 2, 3].map((n) => view.getUint8(data + n)).join("."));
    } else if (type === TYPE_AAAA && length === 16) {
      addresses.push(formatIPv6(view, data));
    }
    offset = data + length;
  }
  return addresses;
}

async function query(serverUrl, name, type, signal) {
  const url = new URL(serverUrl);
  url.searchParams.set("dns", base64url(encodeQuery(name, type)));
  const response = await fetch(url, {
    headers: { Accept: "application/dns-message" },
    credentials: "omit",
    signal,
  });
  if (!response.ok) {
    throw new Error(`DNS server returned HTTP ${response.status}.`);
  }
  return decodeAddresses(await response.arrayBuffer());
}

// IPv4 and IPv6 addresses of `name`, resolved through the DoH server at
// `serverUrl` (e.g. https://cloudflare-dns.com/dns-query). Lookups that fail
// are left out; an unknown name gives [].
export async function resolveHost(serverUrl, name, { signal } = {}) {
  const settled = await Promise.allSettled([
    query(serverUrl, name, TYPE_A, signal),
    query(serverUrl, name, TYPE_AAAA, signal),
  ]);
  const addresses = settled.flatMap((outcome) => (outcome.status === "fulfilled" ? outcome.value : []));
  return [...new Set(addresses)];
}
