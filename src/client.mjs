/**
 * Zero-dependency TravelKit client for:
 * - Streamable HTTP MCP calls (`https://mcp.travelkit.dev/mcp`)
 * - Keyless Duffel Air v2 mock flight search (`https://mock.travelkit.dev/duffel`)
 * - Keyless Expedia Rapid v3 mock hotel availability & price check with strict EAN SHA-512 signing
 *
 * Runs natively on Node.js >= 22 using built-in `fetch`, `AbortSignal.timeout`, and `crypto`.
 */

import { loadEnvFile } from "./env.mjs";

loadEnvFile();

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const DEFAULT_TIMEOUT_MS = 15_000;
export const DEFAULT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024; // 2 MiB

/**
 * Creates a cryptographically random UUID v4 session identifier so concurrent runs
 * never collide on shared mock Durable Object sessions.
 */
export function createSessionId() {
  return crypto.randomUUID();
}

/**
 * Returns a future UTC calendar date (`YYYY-MM-DD`) N days from `baseDate` so demo
 * requests against mock.travelkit.dev never expire into the past.
 */
export function futureDateIso(daysAhead = 30, baseDate = new Date()) {
  return new Date(baseDate.getTime() + daysAhead * 86_400_000).toISOString().slice(0, 10);
}

/**
 * Computes a lowercase hex SHA-512 digest via Web Crypto.
 */
export async function sha512Hex(input) {
  const buf = await crypto.subtle.digest("SHA-512", encoder.encode(input));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Reads a Fetch `Response` body as UTF-8 text while enforcing a strict maximum byte ceiling
 * to protect callers against unbounded/malicious responses.
 */
export async function readBoundedText(res, maxBytes = DEFAULT_MAX_RESPONSE_BYTES, label = "upstream") {
  const contentLengthHeader = res.headers?.get?.("content-length");
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      try {
        await res.body?.cancel?.();
      } catch {
        // Ignore cancellation errors on already-closed streams.
      }
      throw new Error(`Response from ${label} exceeded max size (${declared} > ${maxBytes} bytes)`);
    }
  }

  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const chunks = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
        totalBytes += chunk.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error(`Response from ${label} exceeded max size (> ${maxBytes} bytes)`);
        }
        chunks.push(chunk);
      }
    } finally {
      reader.releaseLock();
    }
    const combined = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      combined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return decoder.decode(combined);
  }

  const text = await res.text();
  const byteLength = encoder.encode(text).byteLength;
  if (byteLength > maxBytes) {
    throw new Error(`Response from ${label} exceeded max size (${byteLength} > ${maxBytes} bytes)`);
  }
  return text;
}

async function readBoundedJson(res, maxBytes, label) {
  const text = await readBoundedText(res, maxBytes, label);
  return text ? JSON.parse(text) : null;
}

/**
 * Builds an exact Expedia Group Rapid v3 EAN Authorization header:
 * `EAN apikey=<KEY>,signature=SHA512(apiKey + secret + unixSec),timestamp=<UNIX_SEC>`
 */
export async function buildExpediaAuthHeader(
  apiKey = "tk_demo_key",
  sharedSecret = "tk_demo_secret",
  timestampSeconds = Math.floor(Date.now() / 1000),
) {
  const ts = String(Math.floor(timestampSeconds));
  const sig = await sha512Hex(`${apiKey}${sharedSecret}${ts}`);
  return `EAN apikey=${apiKey},signature=${sig},timestamp=${ts}`;
}

/**
 * Calls a tool on a Streamable HTTP MCP endpoint (supports both JSON and SSE responses).
 */
export async function callMcpTool({
  endpoint = process.env.TRAVELKIT_MCP_URL || "https://mcp.travelkit.dev/mcp",
  toolName,
  args = {},
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
  fetchImpl = fetch,
}) {
  const res = await fetchImpl(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-11-25",
    },
    signal: AbortSignal.timeout(timeoutMs),
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: crypto.randomUUID(),
      method: "tools/call",
      params: {
        name: toolName,
        arguments: args,
      },
    }),
  });

  if (!res.ok) {
    const errText = await readBoundedText(res, Math.min(maxResponseBytes, 64 * 1024), `MCP ${toolName}`).catch(() => "");
    throw new Error(`MCP call ${toolName} failed with HTTP ${res.status}${errText ? `: ${errText}` : ""}`);
  }

  const contentType = res.headers.get("content-type") || "";
  const raw = await readBoundedText(res, maxResponseBytes, `MCP ${toolName}`);
  let rpc;
  if (contentType.includes("text/event-stream")) {
    const dataLine = raw
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .filter(Boolean)
      .pop();
    if (!dataLine) throw new Error(`Empty SSE response for MCP tool ${toolName}`);
    rpc = JSON.parse(dataLine);
  } else {
    rpc = JSON.parse(raw);
  }

  if (rpc.error) {
    throw new Error(`MCP tool ${toolName} error: ${rpc.error.message || JSON.stringify(rpc.error)}`);
  }

  const textBlock = rpc.result?.content?.find((c) => c.type === "text")?.text;
  if (rpc.result?.structuredContent) return rpc.result.structuredContent;
  if (textBlock) {
    try {
      return JSON.parse(textBlock);
    } catch {
      return { text: textBlock };
    }
  }
  return rpc.result;
}

/**
 * Searches synthetic flights via `mock.travelkit.dev/duffel` (zero signup).
 */
export async function searchMockFlights({
  mockBaseUrl = process.env.TRAVELKIT_MOCK_URL || "https://mock.travelkit.dev",
  token = process.env.DUFFEL_DEMO_TOKEN || "duffel_test_tk_demo",
  origin = "LHR",
  destination = "IST",
  departureDate = futureDateIso(30),
  passengers = [{ type: "adult" }],
  cabinClass = "economy",
  sessionId = createSessionId(),
  scenario,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
  fetchImpl = fetch,
}) {
  const headers = {
    Authorization: `Bearer ${token}`,
    "Duffel-Version": "v2",
    "Content-Type": "application/json",
    "X-TravelKit-Session": sessionId,
  };
  if (scenario) headers["X-TravelKit-Scenario"] = scenario;

  const res = await fetchImpl(`${mockBaseUrl.replace(/\/$/, "")}/duffel/air/offer_requests`, {
    method: "POST",
    headers,
    signal: AbortSignal.timeout(timeoutMs),
    body: JSON.stringify({
      data: {
        slices: [{ origin, destination, departure_date: departureDate }],
        passengers,
        cabin_class: cabinClass,
      },
    }),
  });

  if (!res.ok) {
    const errText = await readBoundedText(res, Math.min(maxResponseBytes, 64 * 1024), "Duffel mock").catch(() => "");
    throw new Error(`Duffel mock search failed (HTTP ${res.status}): ${errText}`);
  }
  return readBoundedJson(res, maxResponseBytes, "Duffel mock");
}

/**
 * Searches synthetic hotel availability via `mock.travelkit.dev/expedia-rapid` with strict EAN SHA-512 auth.
 * Pass `propertyId = "99001"` to trigger Expedia's deterministic +12% `price-changed` fixture.
 */
export async function searchMockHotels({
  mockBaseUrl = process.env.TRAVELKIT_MOCK_URL || "https://mock.travelkit.dev",
  apiKey = process.env.EXPEDIA_DEMO_KEY || "tk_demo_key",
  sharedSecret = process.env.EXPEDIA_DEMO_SECRET || "tk_demo_secret",
  propertyId = "10001",
  checkin = futureDateIso(30),
  checkout = futureDateIso(32),
  occupancy = "2",
  currency = "EUR",
  sessionId = createSessionId(),
  scenario,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
  fetchImpl = fetch,
}) {
  const auth = await buildExpediaAuthHeader(apiKey, sharedSecret);
  const url = new URL(`${mockBaseUrl.replace(/\/$/, "")}/expedia-rapid/v3/properties/availability`);
  url.searchParams.set("checkin", checkin);
  url.searchParams.set("checkout", checkout);
  url.searchParams.set("currency", currency);
  url.searchParams.set("country_code", "TR");
  url.searchParams.set("language", "en-US");
  url.searchParams.set("occupancy", String(occupancy));
  url.searchParams.set("property_id", propertyId);
  url.searchParams.set("sales_channel", "website");
  url.searchParams.set("sales_environment", "hotel_only");
  url.searchParams.set("rate_plan_count", "1");

  const headers = {
    Accept: "application/json",
    Authorization: auth,
    "Customer-Ip": "203.0.113.10",
    "X-TravelKit-Session": sessionId,
  };
  if (scenario) headers["X-TravelKit-Scenario"] = scenario;

  const res = await fetchImpl(url.toString(), {
    headers,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const errText = await readBoundedText(res, Math.min(maxResponseBytes, 64 * 1024), "Expedia Rapid mock").catch(() => "");
    throw new Error(`Expedia Rapid mock search failed (HTTP ${res.status}): ${errText}`);
  }
  return readBoundedJson(res, maxResponseBytes, "Expedia Rapid mock");
}

/**
 * Follows a same-origin Expedia Rapid v3 `price_check` HATEOAS href to verify live pricing
 * before booking.
 */
export async function checkMockHotelPrice({
  mockBaseUrl = process.env.TRAVELKIT_MOCK_URL || "https://mock.travelkit.dev",
  apiKey = process.env.EXPEDIA_DEMO_KEY || "tk_demo_key",
  sharedSecret = process.env.EXPEDIA_DEMO_SECRET || "tk_demo_secret",
  priceCheckHref,
  sessionId = createSessionId(),
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
  fetchImpl = fetch,
}) {
  if (typeof priceCheckHref !== "string" || !priceCheckHref.startsWith("/") || priceCheckHref.startsWith("//")) {
    throw new Error(`Refusing non-relative Expedia price_check href: ${String(priceCheckHref)}`);
  }
  const base = `${mockBaseUrl.replace(/\/$/, "")}/expedia-rapid`;
  const baseOrigin = new URL(base).origin;
  const resolved = new URL(`${base}${priceCheckHref}`);
  if (resolved.origin !== baseOrigin) {
    throw new Error(`Refusing cross-origin Expedia price_check href: ${priceCheckHref}`);
  }

  const auth = await buildExpediaAuthHeader(apiKey, sharedSecret);
  const res = await fetchImpl(resolved.href, {
    headers: {
      Accept: "application/json",
      Authorization: auth,
      "Customer-Ip": "203.0.113.10",
      "X-TravelKit-Session": sessionId,
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const errText = await readBoundedText(res, Math.min(maxResponseBytes, 64 * 1024), "Expedia Rapid price_check").catch(() => "");
    throw new Error(`Expedia Rapid price_check failed (HTTP ${res.status}): ${errText}`);
  }
  return readBoundedJson(res, maxResponseBytes, "Expedia Rapid price_check");
}
