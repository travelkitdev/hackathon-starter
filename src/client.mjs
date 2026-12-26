/**
 * Zero-dependency TravelKit client for:
 * - Streamable HTTP MCP calls (`https://mcp.travelkit.dev/mcp`)
 * - Keyless Duffel Air v2 mock flight search (`https://mock.travelkit.dev/duffel`)
 * - Keyless Expedia Rapid v3 mock hotel availability with strict EAN SHA-512 signing
 *
 * Runs natively on Node.js >= 22 using built-in `fetch` and `crypto.subtle`.
 */

const encoder = new TextEncoder();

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
  fetchImpl = fetch,
}) {
  const res = await fetchImpl(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-11-25",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: `tk_${Date.now()}`,
      method: "tools/call",
      params: {
        name: toolName,
        arguments: args,
      },
    }),
  });

  if (!res.ok) {
    throw new Error(`MCP call ${toolName} failed with HTTP ${res.status}`);
  }

  const contentType = res.headers.get("content-type") || "";
  let rpc;
  if (contentType.includes("text/event-stream")) {
    const raw = await res.text();
    const dataLine = raw
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .filter(Boolean)
      .pop();
    if (!dataLine) throw new Error(`Empty SSE response for MCP tool ${toolName}`);
    rpc = JSON.parse(dataLine);
  } else {
    rpc = await res.json();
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
  sessionId = "hackathon-starter",
  scenario,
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
    body: JSON.stringify({
      data: {
        slices: [{ origin, destination, departure_date: departureDate }],
        passengers: [{ type: "adult" }],
        cabin_class: "economy",
      },
    }),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Duffel mock search failed (HTTP ${res.status}): ${errText}`);
  }
  return res.json();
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
  sessionId = "hackathon-starter",
  scenario,
  fetchImpl = fetch,
}) {
  const auth = await buildExpediaAuthHeader(apiKey, sharedSecret);
  const url = new URL(`${mockBaseUrl.replace(/\/$/, "")}/expedia-rapid/v3/properties/availability`);
  url.searchParams.set("checkin", checkin);
  url.searchParams.set("checkout", checkout);
  url.searchParams.set("currency", "EUR");
  url.searchParams.set("country_code", "TR");
  url.searchParams.set("language", "en-US");
  url.searchParams.set("occupancy", "2");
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

  const res = await fetchImpl(url.toString(), { headers });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Expedia Rapid mock search failed (HTTP ${res.status}): ${errText}`);
  }
  return res.json();
}
