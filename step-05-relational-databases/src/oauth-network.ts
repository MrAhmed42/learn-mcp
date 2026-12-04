import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";

const MAX_METADATA_BYTES = 64 * 1024;
const FETCH_TIMEOUT_MS = 5_000;

const PRIVATE_HOSTNAMES = new Set(["localhost", "metadata.google.internal"]);

function isPrivateIpv4(hostname: string): boolean {
  const parts = hostname.split(".");
  if (parts.length !== 4) return false;
  const octets = parts.map((part) => Number(part));
  if (octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return false;
  }
  const [a, b] = octets;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) ||
    a >= 224
  );
}

function isPrivateIpv6(hostname: string): boolean {
  const value = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return (
    value === "::" ||
    value === "::1" ||
    value.startsWith("fc") ||
    value.startsWith("fd") ||
    value.startsWith("fe8") ||
    value.startsWith("fe9") ||
    value.startsWith("fea") ||
    value.startsWith("feb")
  );
}

function assertSafeMetadataUrl(rawUrl: string): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error("Client metadata URL must be absolute");
  }
  if (url.username || url.password) {
    throw new Error("Client metadata URL must not contain credentials");
  }
  if (url.hash) {
    throw new Error("Client metadata URL must not contain a fragment");
  }
  if (url.protocol !== "https:") {
    throw new Error("Client metadata URL must use HTTPS");
  }
  const hostname = url.hostname.toLowerCase();
  if (
    PRIVATE_HOSTNAMES.has(hostname) ||
    isPrivateIpv4(hostname) ||
    isPrivateIpv6(hostname)
  ) {
    throw new Error("Client metadata URL must be a public host");
  }
  return url;
}

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

// Cloudflare Workers resolve public hostnames at the edge and cannot reach
// private networks, so this transport does not need Node's resolve-once DNS
// pinning. It still refuses non-HTTPS URLs, credentials, fragments and
// obviously private special-use hosts before any request leaves the Worker.
export const fetchClientMetadataResource: ClientMetadataResourceFetch = async (
  input,
  init,
) => {
  const url = assertSafeMetadataUrl(requestUrl(input));
  const signal = init?.signal
    ? AbortSignal.any([init.signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)])
    : AbortSignal.timeout(FETCH_TIMEOUT_MS);

  const response = await fetch(url, {
    ...init,
    method: init?.method ?? "GET",
    redirect: "manual",
    signal,
  });

  if (response.status >= 300 && response.status < 400) {
    throw new Error("Client metadata redirects are not allowed");
  }
  if (response.status !== 200) {
    return response;
  }

  const body = await response.arrayBuffer();
  if (body.byteLength > MAX_METADATA_BYTES) {
    throw new Error("Client metadata document is too large");
  }

  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
};
