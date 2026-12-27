import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { TRAVEL_AGENT_TOOLS, buildHotelQuoteId } from "../examples/openai-tools.mjs";
import {
  buildExpediaAuthHeader,
  callMcpTool,
  searchMockFlights,
  searchMockHotels,
} from "../src/client.mjs";
import { runTravelAgentDemo } from "../src/demo.mjs";
import { loadEnvFile, parseEnvContent } from "../src/env.mjs";
import {
  BookingSafetyError,
  QuoteRegistry,
  assertBookingConfirmation,
  computeComponentTotals,
  recordHumanApproval,
  registerSupplierQuote,
} from "../src/safety-gate.mjs";

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

test("buildExpediaAuthHeader generates a valid 128-hex EAN SHA-512 Authorization header", async () => {
  const header = await buildExpediaAuthHeader("tk_demo_key", "tk_demo_secret", 1_790_000_000);
  assert.match(header, /^EAN apikey=tk_demo_key,signature=[a-f0-9]{128},timestamp=1790000000$/);
});

test("QuoteRegistry safety gate blocks unconfirmed bookings and enforces single-use bound approval", () => {
  const registry = new QuoteRegistry();
  const quote = registerSupplierQuote(registry, {
    quoteId: "off_123",
    provider: "duffel",
    amount: "240.00",
    currency: "EUR",
  });

  // Frozen immutable snapshot
  assert.equal(Object.isFrozen(quote), true);
  assert.equal(quote.priceChanged, false);

  // Unconfirmed rejected
  assert.throws(
    () =>
      assertBookingConfirmation({
        action: "confirm_booking",
        quoteId: "off_123",
        quoteRegistry: registry,
      }),
    (err) => err instanceof BookingSafetyError && err.code === "CONFIRMATION_REQUIRED",
  );

  // Valid bound approval succeeds once
  const approval = recordHumanApproval(registry, {
    quoteId: "off_123",
    expectedSnapshotDigest: quote.snapshotDigest,
  });
  const ok = assertBookingConfirmation({
    action: "confirm_booking",
    quoteId: "off_123",
    quoteRegistry: registry,
    approvalNonce: approval.nonce,
  });
  assert.equal(ok.approved, true);
  assert.equal(ok.quotedAmount, "240.00");
  assert.equal(ok.currency, "EUR");
  assert.equal(ok.provider, "duffel");

  // Replaying the same approval nonce is rejected
  assert.throws(
    () =>
      assertBookingConfirmation({
        action: "confirm_booking",
        quoteId: "off_123",
        quoteRegistry: registry,
        approvalNonce: approval.nonce,
      }),
    (err) => err instanceof BookingSafetyError && err.code === "APPROVAL_ALREADY_USED",
  );
});

test("model passing priceChanged: false cannot bypass reconfirmation after host re-quote price drift", async () => {
  const registry = new QuoteRegistry();
  const initialQuote = registerSupplierQuote(registry, {
    quoteId: "hotel:99001",
    provider: "expedia-rapid",
    amount: "240.00",
    currency: "EUR",
  });

  // Human approves initial EUR 240.00 quote
  const initialApproval = recordHumanApproval(registry, {
    quoteId: "hotel:99001",
    expectedSnapshotDigest: initialQuote.snapshotDigest,
  });

  // Host receives supplier +12% re-quote from API -> deterministically marks priceChanged: true
  const updated = registerSupplierQuote(registry, {
    quoteId: "hotel:99001",
    provider: "expedia-rapid",
    amount: "268.80",
    currency: "EUR",
  });
  assert.equal(updated.priceChanged, true);
  assert.equal(updated.previousAmount, "240.00");

  // Verify confirm_booking tool schema does NOT expose priceChanged / quotedAmount / currency / provider
  const confirmTool = TRAVEL_AGENT_TOOLS.find((t) => t.name === "confirm_booking");
  assert.ok(confirmTool, "confirm_booking tool must exist");
  assert.deepEqual(Object.keys(confirmTool.parameters.properties).sort(), ["quoteId", "summary"]);
  assert.equal(confirmTool.parameters.additionalProperties, false);

  // Even if the LLM attempts to inject `priceChanged: false` and old amount/provider in args,
  // host-side QuoteRegistry rejects the stale approval with PRICE_CHANGE_RECONFIRM_REQUIRED.
  await assert.rejects(
    () =>
      confirmTool.execute(
        {
          quoteId: "hotel:99001",
          priceChanged: false,
          quotedAmount: 240,
          currency: "EUR",
          confirmedByHuman: true,
        },
        { quoteRegistry: registry, approvalNonce: initialApproval.nonce },
      ),
    (err) => err instanceof BookingSafetyError && err.code === "PRICE_CHANGE_RECONFIRM_REQUIRED",
  );

  // Fresh human approval on the updated EUR 268.80 quote succeeds once
  const reconfirmed = recordHumanApproval(registry, {
    quoteId: "hotel:99001",
    expectedSnapshotDigest: updated.snapshotDigest,
  });
  const receipt = await confirmTool.execute(
    { quoteId: "hotel:99001", summary: "Reconfirmed hotel stay" },
    { quoteRegistry: registry, approvalNonce: reconfirmed.nonce },
  );
  assert.equal(receipt.approved, true);
  assert.equal(receipt.quotedAmount, "268.80");
  assert.equal(receipt.priceChanged, true);
});

test("safety gate rejects tampered amount, currency, or provider and forged approvals", () => {
  const registry = new QuoteRegistry();
  const quote = registerSupplierQuote(registry, {
    quoteId: "off_tamper",
    provider: "duffel",
    amount: "310.00",
    currency: "EUR",
  });
  const approval = recordHumanApproval(registry, {
    quoteId: "off_tamper",
    expectedSnapshotDigest: quote.snapshotDigest,
  });

  // Forged approval nonce not issued by registry
  assert.throws(
    () =>
      assertBookingConfirmation({
        quoteId: "off_tamper",
        quoteRegistry: registry,
        approval: {
          nonce: "forged-nonce",
          quoteId: "off_tamper",
          provider: "duffel",
          amount: "310.00",
          currency: "EUR",
        },
      }),
    (err) => err instanceof BookingSafetyError && err.code === "CONFIRMATION_REQUIRED",
  );

  // Tampered amount inside passed approval object
  assert.throws(
    () =>
      assertBookingConfirmation({
        quoteId: "off_tamper",
        quoteRegistry: registry,
        approval: { ...approval, amount: "100.00" },
      }),
    (err) => err instanceof BookingSafetyError && err.code === "APPROVAL_TAMPERED",
  );

  // Tampered currency inside passed approval object
  assert.throws(
    () =>
      assertBookingConfirmation({
        quoteId: "off_tamper",
        quoteRegistry: registry,
        approval: { ...approval, currency: "USD" },
      }),
    (err) => err instanceof BookingSafetyError && err.code === "APPROVAL_TAMPERED",
  );

  // Tampered provider inside passed approval object
  assert.throws(
    () =>
      assertBookingConfirmation({
        quoteId: "off_tamper",
        quoteRegistry: registry,
        approval: { ...approval, provider: "evil-ota" },
      }),
    (err) => err instanceof BookingSafetyError && err.code === "APPROVAL_TAMPERED",
  );

  // Mismatched expected provider/currency/amount
  assert.throws(
    () =>
      assertBookingConfirmation({
        quoteId: "off_tamper",
        quoteRegistry: registry,
        approvalNonce: approval.nonce,
        expectedProvider: "other-provider",
      }),
    (err) => err instanceof BookingSafetyError && err.code === "APPROVAL_MISMATCH",
  );
});

test("safety gate rejects expired approvals and expired quotes", () => {
  let clock = 1_800_000_000_000;
  const registry = new QuoteRegistry({
    now: () => clock,
    defaultQuoteTtlMs: 60_000,
    defaultApprovalTtlMs: 10_000,
  });

  const ttlQuote = registerSupplierQuote(registry, {
    quoteId: "off_ttl",
    provider: "duffel",
    amount: "199.00",
    currency: "EUR",
  });
  const approval = recordHumanApproval(registry, {
    quoteId: "off_ttl",
    expectedSnapshotDigest: ttlQuote.snapshotDigest,
  });

  // Advance past approval TTL (10s) while quote is still valid (60s)
  clock += 15_000;
  assert.throws(
    () =>
      assertBookingConfirmation({
        quoteId: "off_ttl",
        quoteRegistry: registry,
        approvalNonce: approval.nonce,
      }),
    (err) => err instanceof BookingSafetyError && err.code === "APPROVAL_EXPIRED",
  );

  // Advance past quote TTL (60s)
  clock += 60_000;
  assert.throws(
    () =>
      recordHumanApproval(registry, {
        quoteId: "off_ttl",
        expectedSnapshotDigest: ttlQuote.snapshotDigest,
      }),
    (err) => err instanceof BookingSafetyError && err.code === "QUOTE_EXPIRED",
  );
});

test("callMcpTool parses SSE responses, uses UUID JSON-RPC id, enforces timeout & max response size", async () => {
  let capturedSignal;
  let capturedRpcId;
  const sseFetch = async (_url, init) => {
    capturedSignal = init.signal;
    capturedRpcId = JSON.parse(init.body).id;
    return new Response(
      'event: message\ndata: {"jsonrpc":"2.0","id":"1","result":{"content":[{"type":"text","text":"{\\"greatCircleKm\\":2488.3}"}]}}\n\n',
      { status: 200, headers: { "Content-Type": "text/event-stream" } },
    );
  };

  const result = await callMcpTool({
    toolName: "airport_distance",
    args: { from: "LHR", to: "IST" },
    fetchImpl: sseFetch,
  });
  assert.equal(result.greatCircleKm, 2488.3);
  assert.ok(capturedSignal instanceof AbortSignal, "callMcpTool must pass AbortSignal.timeout");
  assert.match(capturedRpcId, UUID_V4_RE);

  // Timeout aborts hanging request (keepAlive simulates an open socket holding the event loop)
  const hangingFetch = (_url, init) =>
    new Promise((_resolve, reject) => {
      const keepAlive = setTimeout(() => {}, 5000);
      init.signal.addEventListener("abort", () => {
        clearTimeout(keepAlive);
        reject(init.signal.reason);
      });
    });
  await assert.rejects(
    () =>
      callMcpTool({
        toolName: "airport_distance",
        args: { from: "LHR", to: "IST" },
        timeoutMs: 25,
        fetchImpl: hangingFetch,
      }),
    (err) => err.name === "TimeoutError" || /timeout|aborted/i.test(String(err)),
  );

  // Oversized response rejected
  const oversizedFetch = async () =>
    new Response("x".repeat(2048), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  await assert.rejects(
    () =>
      callMcpTool({
        toolName: "airport_distance",
        args: {},
        maxResponseBytes: 512,
        fetchImpl: oversizedFetch,
      }),
    /exceeded max size/,
  );
});

test("searchMockFlights and searchMockHotels generate unique UUID session IDs and enforce timeouts/bounds", async () => {
  const flightSessions = [];
  const hotelSessions = [];
  let sawFlightSignal = false;
  let sawHotelSignal = false;

  const mockFetch = async (url, init) => {
    const target = String(url);
    if (target.includes("/duffel/")) {
      sawFlightSignal = init.signal instanceof AbortSignal;
      flightSessions.push(init.headers["X-TravelKit-Session"]);
      return Response.json({ data: { offers: [] } }, { status: 201 });
    }
    if (target.includes("/expedia-rapid/")) {
      sawHotelSignal = init.signal instanceof AbortSignal;
      hotelSessions.push(init.headers["X-TravelKit-Session"]);
      return Response.json([], { status: 200 });
    }
    throw new Error(`Unexpected URL: ${target}`);
  };

  await Promise.all([
    searchMockFlights({ fetchImpl: mockFetch }),
    searchMockFlights({ fetchImpl: mockFetch }),
    searchMockHotels({ fetchImpl: mockFetch }),
    searchMockHotels({ fetchImpl: mockFetch }),
  ]);

  assert.equal(sawFlightSignal, true);
  assert.equal(sawHotelSignal, true);
  assert.match(flightSessions[0], UUID_V4_RE);
  assert.match(flightSessions[1], UUID_V4_RE);
  assert.notEqual(flightSessions[0], flightSessions[1]);
  assert.match(hotelSessions[0], UUID_V4_RE);
  assert.match(hotelSessions[1], UUID_V4_RE);
  assert.notEqual(hotelSessions[0], hotelSessions[1]);

  // Explicit sessionId override propagated via openai-tools
  const capturedOverride = [];
  const searchFlightsTool = TRAVEL_AGENT_TOOLS.find((t) => t.name === "search_flights_mock");
  const registry = new QuoteRegistry();
  await searchFlightsTool.execute(
    { origin: "LHR", destination: "IST", departureDate: "2027-06-15" },
    {
      sessionId: "custom-session-override",
      quoteRegistry: registry,
      fetchImpl: async (_url, init) => {
        capturedOverride.push(init.headers["X-TravelKit-Session"]);
        return Response.json(
          { data: { offers: [{ id: "off_tool_1", total_amount: "190.00", total_currency: "EUR" }] } },
          { status: 201 },
        );
      },
    },
  );
  assert.equal(capturedOverride[0], "custom-session-override");
  assert.equal(registry.getQuote("off_tool_1")?.amount, "190.00");

  // Timeout check on searchMockFlights & searchMockHotels
  const hangingFetch = (_url, init) =>
    new Promise((_resolve, reject) => {
      const keepAlive = setTimeout(() => {}, 5000);
      init.signal.addEventListener("abort", () => {
        clearTimeout(keepAlive);
        reject(init.signal.reason);
      });
    });
  await assert.rejects(
    () => searchMockFlights({ timeoutMs: 25, fetchImpl: hangingFetch }),
    (err) => err.name === "TimeoutError" || /timeout|aborted/i.test(String(err)),
  );
  await assert.rejects(
    () => searchMockHotels({ timeoutMs: 25, fetchImpl: hangingFetch }),
    (err) => err.name === "TimeoutError" || /timeout|aborted/i.test(String(err)),
  );
});

test("runTravelAgentDemo runs end-to-end offline with flight + hotel totals, UUID sessions, and price-change reconfirmation", async () => {
  const seenSessions = new Set();
  const fakeFetch = async (url, init) => {
    const target = String(url);
    if (target.includes("mcp.travelkit.dev")) {
      const body = JSON.parse(init.body);
      const name = body.params.name;
      if (name === "airport_distance") {
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: { structuredContent: { from: "LHR", to: "IST", greatCircleKm: 2488.3 } },
        });
      }
      if (name === "decode_acriss") {
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: { structuredContent: { code: "CDAR", category: "Compact", transmission: "Automatic" } },
        });
      }
      assert.equal(name, "itinerary_to_ics");
      return Response.json({
        jsonrpc: "2.0",
        id: body.id,
        result: { structuredContent: { ics: "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR" } },
      });
    }
    if (target.includes("/duffel/air/offer_requests")) {
      seenSessions.add(init.headers["X-TravelKit-Session"]);
      const reqBody = JSON.parse(init.body);
      const todayIso = new Date().toISOString().slice(0, 10);
      assert.ok(reqBody.data.slices[0].departure_date > todayIso, "departure_date must be in the future");
      return Response.json(
        { data: { id: "orq_1", offers: [{ id: "off_1", total_amount: "215.00", total_currency: "EUR" }] } },
        { status: 201 },
      );
    }
    if (target.includes("/expedia-rapid/v3/properties/availability")) {
      const u = new URL(target);
      const propId = u.searchParams.get("property_id");
      assert.match(init.headers.Authorization, /^EAN apikey=tk_demo_key,signature=[a-f0-9]{128}/);
      return Response.json(
        [
          {
            property_id: propId,
            rooms: [
              {
                rates: [
                  {
                    occupancy_pricing: {
                      "2": {
                        totals: {
                          inclusive: { request_currency: { value: "300.00", currency: "EUR" } },
                        },
                      },
                    },
                    bed_groups: {
                      bg1: {
                        links: {
                          price_check: { href: `/v3/properties/${propId}/price-check` },
                        },
                      },
                    },
                  },
                ],
              },
            ],
          },
        ],
        { status: 200 },
      );
    }
    if (target.includes("/expedia-rapid/v3/properties/")) {
      const isPriceChanged = target.includes("/99001/");
      return Response.json(
        isPriceChanged
          ? {
              status: "price_changed",
              occupancy_pricing: {
                "2": { totals: { inclusive: { request_currency: { value: "336.00", currency: "EUR" } } } },
              },
            }
          : { status: "matched" },
        { status: 200 },
      );
    }
    throw new Error(`Unexpected URL: ${target}`);
  };

  const blocked = await runTravelAgentDemo({ fetchImpl: fakeFetch, confirmedByHuman: false });
  assert.match(blocked.sessionId, UUID_V4_RE);
  assert.equal(blocked.distance.greatCircleKm, 2488.3);
  assert.equal(blocked.flightCount, 1);
  assert.equal(blocked.quote.amount, "515.00"); // 215.00 flight + 300.00 hotel
  assert.equal(blocked.gateOutcome.approved, false);
  assert.equal(blocked.gateOutcome.code, "CONFIRMATION_REQUIRED");
  assert.match(blocked.icsPreview, /BEGIN:VCALENDAR/);

  const approved = await runTravelAgentDemo({ fetchImpl: fakeFetch, confirmedByHuman: true });
  assert.equal(approved.gateOutcome.approved, true);
  assert.equal(approved.gateOutcome.quotedAmount, "515.00");
  assert.notEqual(blocked.sessionId, approved.sessionId);

  // Price-change scenario: initial --confirm is automatically invalidated on +12% hotel re-quote
  const priceChangedBlocked = await runTravelAgentDemo({
    fetchImpl: fakeFetch,
    scenario: "price-changed",
    confirmedByHuman: true,
    reconfirmedAfterPriceChange: false,
  });
  assert.equal(priceChangedBlocked.quote.priceChanged, true);
  assert.equal(priceChangedBlocked.quote.previousAmount, "515.00");
  assert.equal(priceChangedBlocked.quote.amount, "551.00"); // 215.00 + 336.00
  assert.equal(priceChangedBlocked.gateOutcome.approved, false);
  assert.equal(priceChangedBlocked.gateOutcome.code, "PRICE_CHANGE_RECONFIRM_REQUIRED");

  // Reconfirmed price-change succeeds with updated total
  const priceChangedApproved = await runTravelAgentDemo({
    fetchImpl: fakeFetch,
    scenario: "price-changed",
    confirmedByHuman: true,
    reconfirmedAfterPriceChange: true,
  });
  assert.equal(priceChangedApproved.gateOutcome.approved, true);
  assert.equal(priceChangedApproved.gateOutcome.quotedAmount, "551.00");
  assert.equal(seenSessions.size, 4);
});

test("regression: May 1-3 approval fails when applied to Aug 10-12 even with identical price (QuoteRegistry)", () => {
  const registry = new QuoteRegistry();
  const mayItinerary = {
    kind: "hotel",
    propertyId: "10001",
    checkin: "2027-05-01",
    checkout: "2027-05-03",
    occupancy: "2",
    guests: 2,
  };
  const augItinerary = {
    kind: "hotel",
    propertyId: "10001",
    checkin: "2027-08-10",
    checkout: "2027-08-12",
    occupancy: "2",
    guests: 2,
  };

  const mayQuote = registerSupplierQuote(registry, {
    quoteId: "hotel:10001",
    provider: "expedia-rapid",
    amount: "300.00",
    currency: "EUR",
    itinerary: mayItinerary,
  });
  const mayApproval = recordHumanApproval(registry, {
    quoteId: "hotel:10001",
    expectedSnapshotDigest: mayQuote.snapshotDigest,
    expectedItinerary: {
      guests: 2,
      occupancy: "2",
      checkout: "2027-05-03",
      checkin: "2027-05-01",
      propertyId: "10001",
      kind: "hotel",
    },
  });

  // Attempting to confirm May 1-3 approval against Aug 10-12 expectedItinerary fails immediately
  assert.throws(
    () =>
      assertBookingConfirmation({
        action: "confirm_booking",
        quoteId: "hotel:10001",
        quoteRegistry: registry,
        approvalNonce: mayApproval.nonce,
        expectedItinerary: augItinerary,
      }),
    (err) => err instanceof BookingSafetyError && err.code === "ITINERARY_MISMATCH",
  );

  // Tampering with itinerary or snapshotDigest on passed approval object fails
  assert.throws(
    () =>
      assertBookingConfirmation({
        action: "confirm_booking",
        quoteId: "hotel:10001",
        quoteRegistry: registry,
        approval: { ...mayApproval, itinerary: augItinerary },
      }),
    (err) => err instanceof BookingSafetyError && err.code === "APPROVAL_TAMPERED",
  );
  assert.throws(
    () =>
      assertBookingConfirmation({
        action: "confirm_booking",
        quoteId: "hotel:10001",
        quoteRegistry: registry,
        approval: { ...mayApproval, snapshotDigest: "0".repeat(64) },
      }),
    (err) => err instanceof BookingSafetyError && err.code === "APPROVAL_TAMPERED",
  );

  // Re-registering the SAME quoteId for Aug 10-12 at the EXACT SAME price (300.00 EUR)
  // changes snapshotDigest and immediately invalidates the May 1-3 approval.
  const augQuote = registerSupplierQuote(registry, {
    quoteId: "hotel:10001",
    provider: "expedia-rapid",
    amount: "300.00",
    currency: "EUR",
    itinerary: augItinerary,
  });
  assert.equal(augQuote.priceChanged, false);
  assert.equal(augQuote.itineraryChanged, true);
  assert.notEqual(augQuote.snapshotDigest, mayQuote.snapshotDigest);

  assert.throws(
    () =>
      assertBookingConfirmation({
        action: "confirm_booking",
        quoteId: "hotel:10001",
        quoteRegistry: registry,
        approvalNonce: mayApproval.nonce,
      }),
    (err) => err instanceof BookingSafetyError && err.code === "ITINERARY_MISMATCH",
  );

  // Fresh explicit approval for Aug 10-12 succeeds once
  const augApproval = recordHumanApproval(registry, {
    quoteId: "hotel:10001",
    expectedSnapshotDigest: augQuote.snapshotDigest,
    expectedItinerary: augItinerary,
  });
  const receipt = assertBookingConfirmation({
    action: "confirm_booking",
    quoteId: "hotel:10001",
    quoteRegistry: registry,
    approval: augApproval,
    expectedItinerary: augItinerary,
  });
  assert.equal(receipt.approved, true);
  assert.equal(receipt.snapshotDigest, augQuote.snapshotDigest);
  assert.equal(receipt.itinerary.checkin, "2027-08-10");
  assert.equal(receipt.itinerary.checkout, "2027-08-12");
});

test("regression: TRAVEL_AGENT_TOOLS bind hotel/flight approvals strictly to dates, routes, and guest/passenger counts", async () => {
  const registry = new QuoteRegistry();
  const searchHotelsTool = TRAVEL_AGENT_TOOLS.find((t) => t.name === "search_hotels_mock");
  const searchFlightsTool = TRAVEL_AGENT_TOOLS.find((t) => t.name === "search_flights_mock");
  const confirmTool = TRAVEL_AGENT_TOOLS.find((t) => t.name === "confirm_booking");

  const hotelFetch = async (url) => {
    const u = new URL(String(url));
    const propId = u.searchParams.get("property_id") || "10001";
    const occ = u.searchParams.get("occupancy") || "2";
    return Response.json(
      [
        {
          property_id: propId,
          rooms: [
            {
              id: "room_std",
              rates: [
                {
                  id: "rate_flex",
                  occupancy_pricing: {
                    [occ]: {
                      totals: {
                        inclusive: { request_currency: { value: "300.00", currency: "EUR" } },
                      },
                    },
                  },
                },
              ],
            },
          ],
        },
      ],
      { status: 200 },
    );
  };

  // Search hotel 10001 for May 1-3 and Aug 10-12 with identical EUR 300.00 price
  await searchHotelsTool.execute(
    { propertyId: "10001", checkin: "2027-05-01", checkout: "2027-05-03", occupancy: "2" },
    { quoteRegistry: registry, fetchImpl: hotelFetch },
  );
  await searchHotelsTool.execute(
    { propertyId: "10001", checkin: "2027-08-10", checkout: "2027-08-12", occupancy: "2" },
    { quoteRegistry: registry, fetchImpl: hotelFetch },
  );
  await searchHotelsTool.execute(
    { propertyId: "10001", checkin: "2027-05-01", checkout: "2027-05-03", occupancy: "3" },
    { quoteRegistry: registry, fetchImpl: hotelFetch },
  );

  const mayHotelQuoteId = buildHotelQuoteId({
    propertyId: "10001",
    checkin: "2027-05-01",
    checkout: "2027-05-03",
    occupancy: "2",
  });
  const augHotelQuoteId = buildHotelQuoteId({
    propertyId: "10001",
    checkin: "2027-08-10",
    checkout: "2027-08-12",
    occupancy: "2",
  });
  const threeGuestsQuoteId = buildHotelQuoteId({
    propertyId: "10001",
    checkin: "2027-05-01",
    checkout: "2027-05-03",
    occupancy: "3",
  });

  const mayQuote = registry.getQuote(mayHotelQuoteId);
  const augQuote = registry.getQuote(augHotelQuoteId);
  const threeGuestsQuote = registry.getQuote(threeGuestsQuoteId);
  assert.ok(mayQuote && augQuote && threeGuestsQuote);
  assert.notEqual(mayQuote.snapshotDigest, augQuote.snapshotDigest);
  assert.notEqual(mayQuote.snapshotDigest, threeGuestsQuote.snapshotDigest);

  // Human approves May 1-3 (2 guests)
  const mayApproval = recordHumanApproval(registry, {
    quoteId: mayHotelQuoteId,
    expectedSnapshotDigest: mayQuote.snapshotDigest,
  });

  // Reusing May 1-3 approval for Aug 10-12 fails
  await assert.rejects(
    () =>
      confirmTool.execute(
        { quoteId: augHotelQuoteId },
        { quoteRegistry: registry, approvalNonce: mayApproval.nonce },
      ),
    (err) => err instanceof BookingSafetyError && err.code === "APPROVAL_MISMATCH",
  );

  // Reusing May 1-3 (2 guests) approval for May 1-3 (3 guests) fails
  await assert.rejects(
    () =>
      confirmTool.execute(
        { quoteId: threeGuestsQuoteId },
        { quoteRegistry: registry, approvalNonce: mayApproval.nonce },
      ),
    (err) => err instanceof BookingSafetyError && err.code === "APPROVAL_MISMATCH",
  );

  // Reusing May 1-3 quoteId with Aug 10-12 expectedItinerary fails
  await assert.rejects(
    () =>
      confirmTool.execute(
        { quoteId: mayHotelQuoteId },
        {
          quoteRegistry: registry,
          approvalNonce: mayApproval.nonce,
          expectedItinerary: augQuote.itinerary,
        },
      ),
    (err) => err instanceof BookingSafetyError && err.code === "ITINERARY_MISMATCH",
  );

  // Flight search returning the exact same offer ID for May 1 vs Aug 10 (or different route/passengers)
  // at identical price invalidates the prior approval via snapshot digest change.
  const sameOfferIdFetch = async (_url, init) => {
    const req = JSON.parse(init.body).data;
    return Response.json(
      {
        data: {
          offers: [
            {
              id: "off_reused_1",
              total_amount: "215.00",
              total_currency: "EUR",
              passengers: req.passengers,
              cabin_class: req.cabin_class,
              slices: req.slices,
            },
          ],
        },
      },
      { status: 201 },
    );
  };

  await searchFlightsTool.execute(
    { origin: "LHR", destination: "IST", departureDate: "2027-05-01", passengers: 1 },
    { quoteRegistry: registry, fetchImpl: sameOfferIdFetch },
  );
  const flightMayApproval = recordHumanApproval(registry, {
    quoteId: "off_reused_1",
    expectedSnapshotDigest: registry.getQuote("off_reused_1").snapshotDigest,
  });

  // Same offer ID re-quoted for Aug 10 at identical price 215.00 EUR -> prior approval invalidated!
  await searchFlightsTool.execute(
    { origin: "LHR", destination: "IST", departureDate: "2027-08-10", passengers: 1 },
    { quoteRegistry: registry, fetchImpl: sameOfferIdFetch },
  );
  await assert.rejects(
    () =>
      confirmTool.execute(
        { quoteId: "off_reused_1" },
        { quoteRegistry: registry, approvalNonce: flightMayApproval.nonce },
      ),
    (err) => err instanceof BookingSafetyError && err.code === "ITINERARY_MISMATCH",
  );

  // Approve Aug 10, then change route (LHR -> AYT) at same price -> invalidated!
  const flightAugApproval = recordHumanApproval(registry, {
    quoteId: "off_reused_1",
    expectedSnapshotDigest: registry.getQuote("off_reused_1").snapshotDigest,
  });
  await searchFlightsTool.execute(
    { origin: "LHR", destination: "AYT", departureDate: "2027-08-10", passengers: 1 },
    { quoteRegistry: registry, fetchImpl: sameOfferIdFetch },
  );
  await assert.rejects(
    () =>
      confirmTool.execute(
        { quoteId: "off_reused_1" },
        { quoteRegistry: registry, approvalNonce: flightAugApproval.nonce },
      ),
    (err) => err instanceof BookingSafetyError && err.code === "ITINERARY_MISMATCH",
  );

  // Approve LHR -> AYT (1 pax), then change passenger count (2 pax) at same price -> invalidated!
  const flightOnePaxApproval = recordHumanApproval(registry, {
    quoteId: "off_reused_1",
    expectedSnapshotDigest: registry.getQuote("off_reused_1").snapshotDigest,
  });
  await searchFlightsTool.execute(
    { origin: "LHR", destination: "AYT", departureDate: "2027-08-10", passengers: 2 },
    { quoteRegistry: registry, fetchImpl: sameOfferIdFetch },
  );
  await assert.rejects(
    () =>
      confirmTool.execute(
        { quoteId: "off_reused_1" },
        { quoteRegistry: registry, approvalNonce: flightOnePaxApproval.nonce },
      ),
    (err) => err instanceof BookingSafetyError && err.code === "ITINERARY_MISMATCH",
  );
});

test("regression: runTravelAgentDemo rejects reusing a May 1-3 approval for Aug 10-12 at identical price", async () => {
  const sharedRegistry = new QuoteRegistry();
  const samePriceFetch = async (url, init) => {
    const target = String(url);
    if (target.includes("mcp.travelkit.dev")) {
      const body = JSON.parse(init.body);
      if (body.params.name === "airport_distance") {
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: { structuredContent: { from: "LHR", to: "IST", greatCircleKm: 2488.3 } },
        });
      }
      if (body.params.name === "decode_acriss") {
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: { structuredContent: { code: "CDAR" } },
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id: body.id,
        result: { structuredContent: { ics: "BEGIN:VCALENDAR\r\nEND:VCALENDAR" } },
      });
    }
    if (target.includes("/duffel/air/offer_requests")) {
      return Response.json(
        { data: { id: "orq_1", offers: [{ id: "off_1", total_amount: "215.00", total_currency: "EUR" }] } },
        { status: 201 },
      );
    }
    if (target.includes("/expedia-rapid/v3/properties/availability")) {
      return Response.json(
        [
          {
            property_id: "10001",
            rooms: [
              {
                rates: [
                  {
                    occupancy_pricing: {
                      "2": {
                        totals: {
                          inclusive: { request_currency: { value: "300.00", currency: "EUR" } },
                        },
                      },
                    },
                  },
                ],
              },
            ],
          },
        ],
        { status: 200 },
      );
    }
    throw new Error(`Unexpected URL: ${target}`);
  };

  // Quote May 1-3 trip (EUR 515.00) and record explicit human approval for May 1-3
  const mayQuoted = await runTravelAgentDemo({
    fetchImpl: samePriceFetch,
    quoteRegistry: sharedRegistry,
    departureDate: "2027-05-01",
    checkoutDate: "2027-05-03",
    confirmedByHuman: false,
  });
  assert.equal(mayQuoted.quote.amount, "515.00");
  assert.equal(mayQuoted.quote.itinerary.departureDate, "2027-05-01");
  assert.equal(mayQuoted.quote.itinerary.checkoutDate, "2027-05-03");

  const mayApproval = recordHumanApproval(sharedRegistry, {
    quoteId: mayQuoted.quote.quoteId,
    expectedSnapshotDigest: mayQuoted.quote.snapshotDigest,
  });

  // Attempt to apply May 1-3 approval to Aug 10-12 trip with the exact same price (EUR 515.00)
  const augReused = await runTravelAgentDemo({
    fetchImpl: samePriceFetch,
    quoteRegistry: sharedRegistry,
    departureDate: "2027-08-10",
    checkoutDate: "2027-08-12",
    approvalNonce: mayApproval.nonce,
  });
  assert.equal(augReused.quote.amount, "515.00");
  assert.notEqual(augReused.quote.quoteId, mayQuoted.quote.quoteId);
  assert.notEqual(augReused.quote.snapshotDigest, mayQuoted.quote.snapshotDigest);
  assert.equal(augReused.gateOutcome.approved, false);
  assert.equal(augReused.gateOutcome.code, "APPROVAL_MISMATCH");

  // Confirming the original May 1-3 quote with a mismatched expectedItinerary (Aug 10-12) also fails
  assert.throws(
    () =>
      assertBookingConfirmation({
        action: "create_order",
        quoteId: mayQuoted.quote.quoteId,
        quoteRegistry: sharedRegistry,
        approvalNonce: mayApproval.nonce,
        expectedItinerary: augReused.quote.itinerary,
      }),
    (err) => err instanceof BookingSafetyError && err.code === "ITINERARY_MISMATCH",
  );

  // Confirming the original May 1-3 quote with matching May 1-3 itinerary still succeeds once
  const validMay = assertBookingConfirmation({
    action: "create_order",
    quoteId: mayQuoted.quote.quoteId,
    quoteRegistry: sharedRegistry,
    approvalNonce: mayApproval.nonce,
    expectedItinerary: mayQuoted.quote.itinerary,
  });
  assert.equal(validMay.approved, true);
  assert.equal(validMay.quotedAmount, "515.00");
});

test("regression: QuoteRegistry never silently drops mixed-currency or same-currency components", () => {
  const registry = new QuoteRegistry();
  const mixedComponents = [
    {
      kind: "flight",
      quoteId: "flight:off_1",
      amount: "215.00",
      currency: "EUR",
      itinerary: { origin: "LHR", destination: "IST", departureDate: "2027-05-01" },
    },
    {
      kind: "hotel",
      quoteId: "hotel:10001",
      amount: "300.00",
      currency: "USD",
      itinerary: { propertyId: "10001", checkin: "2027-05-01", checkout: "2027-05-03", guests: 2 },
    },
  ];

  assert.deepEqual(computeComponentTotals(mixedComponents), [
    { currency: "EUR", amount: "215.00" },
    { currency: "USD", amount: "300.00" },
  ]);

  // Refuses collapsing mixed-currency components into a single EUR scalar total (would drop USD hotel!)
  assert.throws(
    () =>
      registerSupplierQuote(registry, {
        quoteId: "trip:bad-collapse",
        provider: "duffel + expedia-rapid",
        amount: "215.00",
        currency: "EUR",
        components: mixedComponents,
      }),
    (err) => err instanceof BookingSafetyError && err.code === "MIXED_CURRENCY_TOTAL",
  );

  // Refuses undercounting same-currency components as well
  assert.throws(
    () =>
      registerSupplierQuote(registry, {
        quoteId: "trip:bad-sum",
        provider: "duffel + expedia-rapid",
        amount: "215.00",
        currency: "EUR",
        components: [
          { kind: "flight", quoteId: "f1", amount: "215.00", currency: "EUR" },
          { kind: "hotel", quoteId: "h1", amount: "300.00", currency: "EUR" },
        ],
      }),
    (err) => err instanceof BookingSafetyError && err.code === "COMPONENT_TOTAL_MISMATCH",
  );

  // Preserving per-currency totals binds BOTH EUR and USD across quote, approval, and confirmation
  const trip = registerSupplierQuote(registry, {
    quoteId: "trip:mixed-1",
    provider: "duffel + expedia-rapid",
    components: mixedComponents,
  });
  assert.equal(trip.mixedCurrency, true);
  assert.equal(trip.amount, null);
  assert.equal(trip.currency, null);
  assert.deepEqual(trip.totals, [
    { currency: "EUR", amount: "215.00" },
    { currency: "USD", amount: "300.00" },
  ]);
  assert.equal(trip.displayTotal, "215.00 EUR + 300.00 USD");

  const approval = recordHumanApproval(registry, {
    quoteId: "trip:mixed-1",
    expectedSnapshotDigest: trip.snapshotDigest,
  });
  assert.deepEqual(approval.totals, trip.totals);
  assert.equal(approval.displayTotal, "215.00 EUR + 300.00 USD");

  // Single-currency expectedAmount/expectedCurrency verification fails closed on mixed-currency quote
  assert.throws(
    () =>
      assertBookingConfirmation({
        quoteId: "trip:mixed-1",
        quoteRegistry: registry,
        approvalNonce: approval.nonce,
        expectedAmount: "215.00",
        expectedCurrency: "EUR",
      }),
    (err) => err instanceof BookingSafetyError && err.code === "MIXED_CURRENCY_TOTAL",
  );

  // Incomplete expectedTotals omitting the USD hotel fails closed
  assert.throws(
    () =>
      assertBookingConfirmation({
        quoteId: "trip:mixed-1",
        quoteRegistry: registry,
        approvalNonce: approval.nonce,
        expectedTotals: [{ currency: "EUR", amount: "215.00" }],
      }),
    (err) => err instanceof BookingSafetyError && err.code === "APPROVAL_MISMATCH",
  );

  // Tampering with totals or components inside approval object fails closed
  assert.throws(
    () =>
      assertBookingConfirmation({
        quoteId: "trip:mixed-1",
        quoteRegistry: registry,
        approval: { ...approval, totals: [{ currency: "EUR", amount: "215.00" }] },
      }),
    (err) => err instanceof BookingSafetyError && err.code === "APPROVAL_TAMPERED",
  );
  assert.throws(
    () =>
      assertBookingConfirmation({
        quoteId: "trip:mixed-1",
        quoteRegistry: registry,
        approval: { ...approval, components: [mixedComponents[0]] },
      }),
    (err) => err instanceof BookingSafetyError && err.code === "APPROVAL_TAMPERED",
  );

  // Price change on ONLY the USD hotel (300.00 -> 336.00 USD) invalidates prior approval!
  const repriced = registerSupplierQuote(registry, {
    quoteId: "trip:mixed-1",
    provider: "duffel + expedia-rapid",
    components: [
      mixedComponents[0],
      { ...mixedComponents[1], amount: "336.00" },
    ],
  });
  assert.equal(repriced.priceChanged, true);
  assert.deepEqual(repriced.previousTotals, [
    { currency: "EUR", amount: "215.00" },
    { currency: "USD", amount: "300.00" },
  ]);
  assert.deepEqual(repriced.totals, [
    { currency: "EUR", amount: "215.00" },
    { currency: "USD", amount: "336.00" },
  ]);

  assert.throws(
    () =>
      assertBookingConfirmation({
        quoteId: "trip:mixed-1",
        quoteRegistry: registry,
        approvalNonce: approval.nonce,
      }),
    (err) =>
      err instanceof BookingSafetyError &&
      err.code === "PRICE_CHANGE_RECONFIRM_REQUIRED" &&
      err.message.includes("215.00 EUR + 336.00 USD") &&
      err.message.includes("215.00 EUR + 300.00 USD"),
  );

  // Fresh approval covering both EUR and USD confirms cleanly once
  const reconfirmed = recordHumanApproval(registry, {
    quoteId: "trip:mixed-1",
    expectedSnapshotDigest: repriced.snapshotDigest,
  });
  const receipt = assertBookingConfirmation({
    quoteId: "trip:mixed-1",
    quoteRegistry: registry,
    approval: reconfirmed,
    expectedTotals: [
      { currency: "USD", amount: "336.00" },
      { currency: "EUR", amount: "215.00" },
    ],
  });
  assert.equal(receipt.approved, true);
  assert.equal(receipt.mixedCurrency, true);
  assert.equal(receipt.quotedAmount, null);
  assert.equal(receipt.currency, null);
  assert.equal(receipt.displayTotal, "215.00 EUR + 336.00 USD");
  assert.deepEqual(receipt.totals, [
    { currency: "EUR", amount: "215.00" },
    { currency: "USD", amount: "336.00" },
  ]);
});

test("regression: runTravelAgentDemo preserves mixed-currency hotel totals and detects USD hotel price changes", async () => {
  const createMixedCurrencyFetch = ({
    hotelCurrency = "USD",
    includePriceCheck = true,
    recheckedCurrency = hotelCurrency,
    recheckedAmount = "336.00",
    recheckedStatus = "price_changed",
  } = {}) => async (url, init) => {
    const target = String(url);
    if (target.includes("mcp.travelkit.dev")) {
      const body = JSON.parse(init.body);
      if (body.params.name === "airport_distance") {
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: { structuredContent: { from: "LHR", to: "IST", greatCircleKm: 2488.3 } },
        });
      }
      if (body.params.name === "decode_acriss") {
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: { structuredContent: { code: "CDAR" } },
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id: body.id,
        result: { structuredContent: { ics: "BEGIN:VCALENDAR\r\nEND:VCALENDAR" } },
      });
    }
    if (target.includes("/duffel/air/offer_requests")) {
      return Response.json(
        { data: { id: "orq_mix", offers: [{ id: "off_mix", total_amount: "215.00", total_currency: "EUR" }] } },
        { status: 201 },
      );
    }
    if (target.includes("/expedia-rapid/v3/properties/availability")) {
      const u = new URL(target);
      const propId = u.searchParams.get("property_id");
      return Response.json(
        [
          {
            property_id: propId,
            rooms: [
              {
                rates: [
                  {
                    occupancy_pricing: {
                      "2": {
                        totals: {
                          inclusive: { request_currency: { value: "300.00", currency: hotelCurrency } },
                        },
                      },
                    },
                    ...(includePriceCheck
                      ? {
                          bed_groups: {
                            bg1: {
                              links: {
                                price_check: { href: `/v3/properties/${propId}/price-check` },
                              },
                            },
                          },
                        }
                      : {}),
                  },
                ],
              },
            ],
          },
        ],
        { status: 200 },
      );
    }
    if (target.includes("/expedia-rapid/v3/properties/")) {
      const isPriceChanged = target.includes("/99001/");
      return Response.json(
        isPriceChanged
          ? {
              status: recheckedStatus,
              occupancy_pricing: {
                "2": {
                  totals: {
                    inclusive: { request_currency: { value: recheckedAmount, currency: recheckedCurrency } },
                  },
                },
              },
            }
          : { status: "matched" },
        { status: 200 },
      );
    }
    throw new Error(`Unexpected URL: ${target}`);
  };

  // 1. Happy path with EUR flight (215.00) + USD hotel (300.00): USD hotel is NEVER dropped!
  const unconfirmed = await runTravelAgentDemo({
    fetchImpl: createMixedCurrencyFetch(),
    confirmedByHuman: false,
  });
  assert.equal(unconfirmed.quote.mixedCurrency, true);
  assert.equal(unconfirmed.quote.amount, null);
  assert.equal(unconfirmed.quote.currency, null);
  assert.deepEqual(unconfirmed.quote.totals, [
    { currency: "EUR", amount: "215.00" },
    { currency: "USD", amount: "300.00" },
  ]);
  assert.equal(unconfirmed.quote.displayTotal, "215.00 EUR + 300.00 USD");
  assert.equal(unconfirmed.quote.flightAmount, "215.00");
  assert.equal(unconfirmed.quote.flightCurrency, "EUR");
  assert.equal(unconfirmed.quote.hotelAmount, "300.00");
  assert.equal(unconfirmed.quote.hotelCurrency, "USD");
  assert.equal(unconfirmed.gateOutcome.approved, false);
  assert.equal(unconfirmed.gateOutcome.code, "CONFIRMATION_REQUIRED");
  assert.match(unconfirmed.gateOutcome.reason, /215\.00 EUR \+ 300\.00 USD/);

  const confirmed = await runTravelAgentDemo({
    fetchImpl: createMixedCurrencyFetch(),
    confirmedByHuman: true,
  });
  assert.equal(confirmed.gateOutcome.approved, true);
  assert.equal(confirmed.gateOutcome.mixedCurrency, true);
  assert.equal(confirmed.gateOutcome.displayTotal, "215.00 EUR + 300.00 USD");
  assert.deepEqual(confirmed.gateOutcome.totals, [
    { currency: "EUR", amount: "215.00" },
    { currency: "USD", amount: "300.00" },
  ]);

  // 2. Price change on the USD hotel (300.00 -> 336.00 USD) invalidates initial approval
  const usdPriceChangedBlocked = await runTravelAgentDemo({
    fetchImpl: createMixedCurrencyFetch(),
    scenario: "price-changed",
    confirmedByHuman: true,
    reconfirmedAfterPriceChange: false,
  });
  assert.equal(usdPriceChangedBlocked.quote.priceChanged, true);
  assert.deepEqual(usdPriceChangedBlocked.quote.previousTotals, [
    { currency: "EUR", amount: "215.00" },
    { currency: "USD", amount: "300.00" },
  ]);
  assert.deepEqual(usdPriceChangedBlocked.quote.totals, [
    { currency: "EUR", amount: "215.00" },
    { currency: "USD", amount: "336.00" },
  ]);
  assert.equal(usdPriceChangedBlocked.gateOutcome.approved, false);
  assert.equal(usdPriceChangedBlocked.gateOutcome.code, "PRICE_CHANGE_RECONFIRM_REQUIRED");

  // 3. Offline price-changed fallback (without price_check HATEOAS link) updates USD hotel, not EUR flight
  const offlineFallbackBlocked = await runTravelAgentDemo({
    fetchImpl: createMixedCurrencyFetch({ includePriceCheck: false }),
    scenario: "price-changed",
    confirmedByHuman: true,
    reconfirmedAfterPriceChange: false,
  });
  assert.equal(offlineFallbackBlocked.quote.priceChanged, true);
  assert.deepEqual(offlineFallbackBlocked.quote.totals, [
    { currency: "EUR", amount: "215.00" },
    { currency: "USD", amount: "336.00" },
  ]);
  assert.equal(offlineFallbackBlocked.gateOutcome.approved, false);
  assert.equal(offlineFallbackBlocked.gateOutcome.code, "PRICE_CHANGE_RECONFIRM_REQUIRED");

  const offlineFallbackApproved = await runTravelAgentDemo({
    fetchImpl: createMixedCurrencyFetch({ includePriceCheck: false }),
    scenario: "price-changed",
    confirmedByHuman: true,
    reconfirmedAfterPriceChange: true,
  });
  assert.equal(offlineFallbackApproved.gateOutcome.approved, true);
  assert.deepEqual(offlineFallbackApproved.gateOutcome.totals, [
    { currency: "EUR", amount: "215.00" },
    { currency: "USD", amount: "336.00" },
  ]);

  // 4. Currency flip on price_check (300.00 EUR -> 300.00 USD even with status "matched") forces reconfirmation
  const currencyFlipBlocked = await runTravelAgentDemo({
    fetchImpl: createMixedCurrencyFetch({
      hotelCurrency: "EUR",
      recheckedCurrency: "USD",
      recheckedAmount: "300.00",
      recheckedStatus: "matched",
    }),
    scenario: "price-changed",
    confirmedByHuman: true,
    reconfirmedAfterPriceChange: false,
  });
  assert.equal(currencyFlipBlocked.quote.priceChanged, true);
  assert.equal(currencyFlipBlocked.quote.mixedCurrency, true);
  assert.deepEqual(currencyFlipBlocked.quote.totals, [
    { currency: "EUR", amount: "215.00" },
    { currency: "USD", amount: "300.00" },
  ]);
  assert.equal(currencyFlipBlocked.gateOutcome.approved, false);
  assert.equal(currencyFlipBlocked.gateOutcome.code, "PRICE_CHANGE_RECONFIRM_REQUIRED");
});

function createCustomDemoFetch({
  flightStatus = 201,
  flightOffers = [{ id: "off_ok_1", total_amount: "215.00", total_currency: "EUR" }],
  hotelsResponse = [
    {
      property_id: "10001",
      status: "available",
      rooms: [
        {
          id: "room_std",
          status: "available",
          rates: [
            {
              id: "rate_std",
              status: "available",
              available_rooms: 4,
              occupancy_pricing: {
                "2": {
                  totals: {
                    inclusive: { request_currency: { value: "300.00", currency: "EUR" } },
                  },
                },
              },
            },
          ],
        },
      ],
    },
  ],
  priceCheckResponse = { status: "matched" },
} = {}) {
  return async (url, init) => {
    const target = String(url);
    if (target.includes("mcp.travelkit.dev")) {
      const body = JSON.parse(init.body);
      if (body.params.name === "airport_distance") {
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: { structuredContent: { from: "LHR", to: "IST", greatCircleKm: 2488.3 } },
        });
      }
      if (body.params.name === "decode_acriss") {
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: { structuredContent: { code: "CDAR" } },
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id: body.id,
        result: { structuredContent: { ics: "BEGIN:VCALENDAR\r\nEND:VCALENDAR" } },
      });
    }
    if (target.includes("/duffel/air/offer_requests")) {
      return Response.json({ data: { id: "orq_custom", offers: flightOffers } }, { status: flightStatus });
    }
    if (target.includes("/expedia-rapid/v3/properties/availability")) {
      return Response.json(hotelsResponse, { status: 200 });
    }
    if (target.includes("/expedia-rapid/v3/properties/")) {
      return Response.json(priceCheckResponse, { status: 200 });
    }
    throw new Error(`Unexpected URL: ${target}`);
  };
}

test("regression: sold_out and unavailable hotel rooms are rejected across demo, openai-tools, and QuoteRegistry", async () => {
  const unavailableRoomVariants = [
    {
      label: "room status sold_out",
      hotelsResponse: [
        {
          property_id: "10001",
          rooms: [
            {
              id: "room_sold",
              status: "sold_out",
              rates: [
                {
                  id: "rate_1",
                  occupancy_pricing: {
                    "2": { totals: { inclusive: { request_currency: { value: "300.00", currency: "EUR" } } } },
                  },
                },
              ],
            },
          ],
        },
      ],
    },
    {
      label: "rate status sold_out",
      hotelsResponse: [
        {
          property_id: "10001",
          rooms: [
            {
              id: "room_1",
              rates: [
                {
                  id: "rate_sold",
                  status: "sold_out",
                  occupancy_pricing: {
                    "2": { totals: { inclusive: { request_currency: { value: "300.00", currency: "EUR" } } } },
                  },
                },
              ],
            },
          ],
        },
      ],
    },
    {
      label: "room available=false",
      hotelsResponse: [
        {
          property_id: "10001",
          rooms: [
            {
              id: "room_unavail",
              available: false,
              rates: [
                {
                  id: "rate_1",
                  occupancy_pricing: {
                    "2": { totals: { inclusive: { request_currency: { value: "300.00", currency: "EUR" } } } },
                  },
                },
              ],
            },
          ],
        },
      ],
    },
    {
      label: "rate rooms_available=0",
      hotelsResponse: [
        {
          property_id: "10001",
          rooms: [
            {
              id: "room_zero",
              rates: [
                {
                  id: "rate_zero",
                  status: "available",
                  rooms_available: 0,
                  occupancy_pricing: {
                    "2": { totals: { inclusive: { request_currency: { value: "300.00", currency: "EUR" } } } },
                  },
                },
              ],
            },
          ],
        },
      ],
    },
    {
      label: "rate inventory=0",
      hotelsResponse: [
        {
          property_id: "10001",
          rooms: [
            {
              id: "room_inv0",
              rates: [
                {
                  id: "rate_inv0",
                  inventory: 0,
                  occupancy_pricing: {
                    "2": { totals: { inclusive: { request_currency: { value: "300.00", currency: "EUR" } } } },
                  },
                },
              ],
            },
          ],
        },
      ],
    },
  ];

  // 1. Demo fails closed for every sold_out / unavailable room variant — never quoted, never approved
  for (const variant of unavailableRoomVariants) {
    const registry = new QuoteRegistry();
    await assert.rejects(
      () =>
        runTravelAgentDemo({
          fetchImpl: createCustomDemoFetch({ hotelsResponse: variant.hotelsResponse }),
          quoteRegistry: registry,
          confirmedByHuman: true,
        }),
      (err) => err instanceof BookingSafetyError && err.code === "OFFER_UNAVAILABLE",
      `Expected OFFER_UNAVAILABLE for ${variant.label}`,
    );
    assert.equal(registry.listQuotes().length, 0, `No quote should be registered for ${variant.label}`);
  }

  // 2. When room[0] is sold_out and room[1] is available, demo skips sold_out room and selects room[1]
  const mixedRoomsFetch = createCustomDemoFetch({
    hotelsResponse: [
      {
        property_id: "10001",
        status: "available",
        rooms: [
          {
            id: "room_sold_out",
            status: "sold_out",
            rates: [
              {
                id: "rate_cheap_sold",
                status: "sold_out",
                available_rooms: 0,
                occupancy_pricing: {
                  "2": { totals: { inclusive: { request_currency: { value: "100.00", currency: "EUR" } } } },
                },
              },
            ],
          },
          {
            id: "room_open",
            status: "available",
            rates: [
              {
                id: "rate_open",
                status: "available",
                available_rooms: 2,
                occupancy_pricing: {
                  "2": { totals: { inclusive: { request_currency: { value: "350.00", currency: "EUR" } } } },
                },
              },
            ],
          },
        ],
      },
    ],
  });
  const selectedAvailable = await runTravelAgentDemo({
    fetchImpl: mixedRoomsFetch,
    confirmedByHuman: true,
  });
  assert.equal(selectedAvailable.gateOutcome.approved, true);
  assert.equal(selectedAvailable.quote.hotelAmount, "350.00");
  assert.equal(selectedAvailable.quote.itinerary.hotel.roomId, "room_open");

  // 3. price_check returning status: "sold_out" fails closed and invalidates previously registered quotes
  const priceCheckSoldOutRegistry = new QuoteRegistry();
  const priceCheckSoldOutFetch = createCustomDemoFetch({
    hotelsResponse: [
      {
        property_id: "99002",
        status: "available",
        rooms: [
          {
            id: "room_std",
            status: "available",
            rates: [
              {
                id: "rate_std",
                status: "available",
                available_rooms: 2,
                occupancy_pricing: {
                  "2": { totals: { inclusive: { request_currency: { value: "300.00", currency: "EUR" } } } },
                },
                bed_groups: {
                  bg1: {
                    links: { price_check: { href: "/v3/properties/99002/price-check" } },
                  },
                },
              },
            ],
          },
        ],
      },
    ],
    priceCheckResponse: { status: "sold_out" },
  });
  await assert.rejects(
    () =>
      runTravelAgentDemo({
        fetchImpl: priceCheckSoldOutFetch,
        propertyId: "99002",
        quoteRegistry: priceCheckSoldOutRegistry,
        confirmedByHuman: true,
        reconfirmedAfterPriceChange: true,
      }),
    (err) => err instanceof BookingSafetyError && err.code === "OFFER_UNAVAILABLE",
  );
  // Hotel and composite trip quotes must be invalidated in QuoteRegistry
  assert.equal(
    priceCheckSoldOutRegistry.listQuotes().some((q) => q.quoteId.startsWith("hotel:") || q.quoteId.startsWith("trip:")),
    false,
  );

  // 4. TRAVEL_AGENT_TOOLS search_hotels_mock never registers a sold_out room and rejects confirmation
  const toolsRegistry = new QuoteRegistry();
  const searchHotelsTool = TRAVEL_AGENT_TOOLS.find((t) => t.name === "search_hotels_mock");
  const confirmTool = TRAVEL_AGENT_TOOLS.find((t) => t.name === "confirm_booking");
  await searchHotelsTool.execute(
    { propertyId: "10001", checkin: "2027-06-01", checkout: "2027-06-03", occupancy: "2" },
    {
      quoteRegistry: toolsRegistry,
      fetchImpl: async () =>
        Response.json(
          [
            {
              property_id: "10001",
              rooms: [
                {
                  id: "room_sold",
                  status: "sold_out",
                  rates: [
                    {
                      id: "rate_sold",
                      status: "sold_out",
                      available_rooms: 0,
                      occupancy_pricing: {
                        "2": { totals: { inclusive: { request_currency: { value: "300.00", currency: "EUR" } } } },
                      },
                    },
                  ],
                },
              ],
            },
          ],
          { status: 200 },
        ),
    },
  );
  const soldOutQuoteId = buildHotelQuoteId({
    propertyId: "10001",
    checkin: "2027-06-01",
    checkout: "2027-06-03",
    occupancy: "2",
  });
  assert.equal(toolsRegistry.getQuote(soldOutQuoteId), null);
  await assert.rejects(
    () => confirmTool.execute({ quoteId: soldOutQuoteId }, { quoteRegistry: toolsRegistry }),
    (err) => err instanceof BookingSafetyError && err.code === "UNKNOWN_QUOTE",
  );

  // 5. QuoteRegistry.registerSupplierQuote directly rejects sold_out / unavailable quotes
  const directRegistry = new QuoteRegistry();
  for (const badFields of [
    { status: "sold_out" },
    { available: false },
    { rooms_available: 0 },
    { available_rooms: 0 },
    { inventory: 0 },
  ]) {
    assert.throws(
      () =>
        registerSupplierQuote(directRegistry, {
          quoteId: "hotel:bad",
          provider: "expedia-rapid",
          amount: "300.00",
          currency: "EUR",
          ...badFields,
        }),
      (err) => err instanceof BookingSafetyError && err.code === "OFFER_UNAVAILABLE",
    );
  }
  assert.equal(directRegistry.listQuotes().length, 0);
});

test("regression: expired supplier offers (2020-01-01T00:00:00Z) are rejected everywhere and quote TTL is clamped", async () => {
  // 1. Demo rejects flight expired in 2020 — never quoted, never approved
  const demoRegistry = new QuoteRegistry();
  await assert.rejects(
    () =>
      runTravelAgentDemo({
        fetchImpl: createCustomDemoFetch({
          flightOffers: [
            {
              id: "off_expired_2020",
              total_amount: "215.00",
              total_currency: "EUR",
              expires_at: "2020-01-01T00:00:00Z",
            },
          ],
        }),
        quoteRegistry: demoRegistry,
        confirmedByHuman: true,
      }),
    (err) => err instanceof BookingSafetyError && err.code === "QUOTE_EXPIRED",
  );
  assert.equal(demoRegistry.listQuotes().length, 0);

  // 2. Demo rejects hotel rate expired in 2020 — never quoted, never approved
  const hotelExpiredRegistry = new QuoteRegistry();
  await assert.rejects(
    () =>
      runTravelAgentDemo({
        fetchImpl: createCustomDemoFetch({
          hotelsResponse: [
            {
              property_id: "10001",
              rooms: [
                {
                  id: "room_std",
                  rates: [
                    {
                      id: "rate_expired",
                      status: "available",
                      available_rooms: 3,
                      expires_at: "2020-01-01T00:00:00Z",
                      occupancy_pricing: {
                        "2": { totals: { inclusive: { request_currency: { value: "300.00", currency: "EUR" } } } },
                      },
                    },
                  ],
                },
              ],
            },
          ],
        }),
        quoteRegistry: hotelExpiredRegistry,
        confirmedByHuman: true,
      }),
    (err) => err instanceof BookingSafetyError && err.code === "QUOTE_EXPIRED",
  );
  assert.equal(hotelExpiredRegistry.listQuotes().length, 0);

  // 3. TRAVEL_AGENT_TOOLS search_flights_mock never registers a flight expired in 2020
  const toolsRegistry = new QuoteRegistry();
  const searchFlightsTool = TRAVEL_AGENT_TOOLS.find((t) => t.name === "search_flights_mock");
  await searchFlightsTool.execute(
    { origin: "LHR", destination: "IST", departureDate: "2027-06-15" },
    {
      quoteRegistry: toolsRegistry,
      fetchImpl: async () =>
        Response.json(
          {
            data: {
              offers: [
                {
                  id: "off_2020_stale",
                  total_amount: "199.00",
                  total_currency: "EUR",
                  expires_at: "2020-01-01T00:00:00Z",
                },
              ],
            },
          },
          { status: 201 },
        ),
    },
  );
  assert.equal(toolsRegistry.getQuote("off_2020_stale"), null);

  // 4. QuoteRegistry rejects expired quotes on registerSupplierQuote and clamps quote TTL to supplier expires_at
  let clock = Date.parse("2027-06-01T10:00:00.000Z");
  const clampedRegistry = new QuoteRegistry({
    now: () => clock,
    defaultQuoteTtlMs: 15 * 60_000,
    defaultApprovalTtlMs: 5 * 60_000,
  });

  for (const field of ["expiresAt", "expires_at", "quoteExpiresAt"]) {
    assert.throws(
      () =>
        registerSupplierQuote(clampedRegistry, {
          quoteId: `off_past_${field}`,
          provider: "duffel",
          amount: "215.00",
          currency: "EUR",
          [field]: "2020-01-01T00:00:00Z",
        }),
      (err) => err instanceof BookingSafetyError && err.code === "QUOTE_EXPIRED",
    );
  }
  assert.equal(clampedRegistry.listQuotes().length, 0);

  // Supplier expires in 30s (< 15m defaultQuoteTtlMs) -> clamped on BOTH component and composite trip quote
  const supplierDeadline = clock + 30_000;
  const flightQ = registerSupplierQuote(clampedRegistry, {
    quoteId: "flight:short_ttl",
    provider: "duffel",
    amount: "215.00",
    currency: "EUR",
    expires_at: new Date(supplierDeadline).toISOString(),
  });
  const hotelQ = registerSupplierQuote(clampedRegistry, {
    quoteId: "hotel:normal_ttl",
    provider: "expedia-rapid",
    amount: "300.00",
    currency: "EUR",
  });
  const tripQ = registerSupplierQuote(clampedRegistry, {
    quoteId: "trip:clamped",
    provider: "duffel + expedia-rapid",
    components: [
      { kind: "flight", quoteId: flightQ.quoteId, amount: "215.00", currency: "EUR" },
      { kind: "hotel", quoteId: hotelQ.quoteId, amount: "300.00", currency: "EUR" },
    ],
  });
  assert.equal(flightQ.expiresAt, supplierDeadline);
  assert.equal(tripQ.expiresAt, supplierDeadline);

  const approval = recordHumanApproval(clampedRegistry, {
    quoteId: "trip:clamped",
    expectedSnapshotDigest: tripQ.snapshotDigest,
  });
  assert.equal(approval.expiresAt, supplierDeadline);

  // Advance clock past supplier 30s expiry (still well within default 5m approval / 15m quote TTL)
  clock += 31_000;
  assert.throws(
    () =>
      recordHumanApproval(clampedRegistry, {
        quoteId: "trip:clamped",
        expectedSnapshotDigest: tripQ.snapshotDigest,
      }),
    (err) => err instanceof BookingSafetyError && err.code === "QUOTE_EXPIRED",
  );
  assert.throws(
    () =>
      assertBookingConfirmation({
        quoteId: "trip:clamped",
        quoteRegistry: clampedRegistry,
        approvalNonce: approval.nonce,
      }),
    (err) => err instanceof BookingSafetyError && err.code === "QUOTE_EXPIRED",
  );
});

test("regression: live mock returning offers: [] fails closed instead of fabricating a 249 EUR flight", async () => {
  for (const status of [200, 201]) {
    const registry = new QuoteRegistry();
    await assert.rejects(
      () =>
        runTravelAgentDemo({
          fetchImpl: createCustomDemoFetch({ flightStatus: status, flightOffers: [] }),
          quoteRegistry: registry,
          confirmedByHuman: true,
        }),
      (err) => err instanceof BookingSafetyError && err.code === "NO_BOOKABLE_OFFERS",
    );
    assert.equal(registry.listQuotes().length, 0);
  }

  // Missing total_amount/total_currency also fails closed (never defaults to 249.00 EUR)
  const missingPriceRegistry = new QuoteRegistry();
  await assert.rejects(
    () =>
      runTravelAgentDemo({
        fetchImpl: createCustomDemoFetch({ flightOffers: [{ id: "off_no_price" }] }),
        quoteRegistry: missingPriceRegistry,
        confirmedByHuman: true,
      }),
    (err) => err instanceof BookingSafetyError && err.code === "INVALID_QUOTE",
  );
  assert.equal(missingPriceRegistry.listQuotes().length, 0);

  // Even if OFFLINE=1 is set in env, an explicit live/mock fetchImpl returning offers: [] still fails closed
  const prevOffline = process.env.OFFLINE;
  try {
    process.env.OFFLINE = "1";
    await assert.rejects(
      () =>
        runTravelAgentDemo({
          fetchImpl: createCustomDemoFetch({ flightStatus: 200, flightOffers: [] }),
          confirmedByHuman: true,
        }),
      (err) => err instanceof BookingSafetyError && err.code === "NO_BOOKABLE_OFFERS",
    );
  } finally {
    if (prevOffline === undefined) delete process.env.OFFLINE;
    else process.env.OFFLINE = prevOffline;
  }

  // Explicit offline fixture mode works end-to-end without network and still enforces HITL gate
  const offlineBlocked = await runTravelAgentDemo({ offline: true, confirmedByHuman: false });
  assert.equal(offlineBlocked.offlineMode, true);
  assert.equal(offlineBlocked.gateOutcome.approved, false);
  assert.equal(offlineBlocked.gateOutcome.code, "CONFIRMATION_REQUIRED");

  const offlineApproved = await runTravelAgentDemo({ offline: true, confirmedByHuman: true });
  assert.equal(offlineApproved.offlineMode, true);
  assert.equal(offlineApproved.gateOutcome.approved, true);
  assert.equal(offlineApproved.gateOutcome.quotedAmount, "515.00");
});

test("regression: loadEnvFile loads .env values cleanly and preserves existing process.env precedence", () => {
  const parsed = parseEnvContent(
    [
      "\uFEFF# Full-line comment",
      "TRAVELKIT_MCP_URL=http://127.0.0.1:8787/mcp # inline comment",
      "export TRAVELKIT_MOCK_URL='http://127.0.0.1:4010' # quoted inline",
      'DUFFEL_DEMO_TOKEN="duffel_test_#keep\\nline2" # double quoted',
      "EXPEDIA_DEMO_KEY=`tk_backtick_key`",
      "URL_WITH_HASH=https://example.com/path#anchor",
      "WITH_EQUALS=a=b=c",
      "EMPTY_VAL=",
      "   # indented comment",
    ].join("\r\n"),
  );

  assert.deepEqual(parsed, {
    TRAVELKIT_MCP_URL: "http://127.0.0.1:8787/mcp",
    TRAVELKIT_MOCK_URL: "http://127.0.0.1:4010",
    DUFFEL_DEMO_TOKEN: "duffel_test_#keep\nline2",
    EXPEDIA_DEMO_KEY: "tk_backtick_key",
    URL_WITH_HASH: "https://example.com/path#anchor",
    WITH_EQUALS: "a=b=c",
    EMPTY_VAL: "",
  });

  const tempDir = mkdtempSync(join(tmpdir(), "travelkit-env-test-"));
  try {
    const envPath = join(tempDir, ".env");
    writeFileSync(
      envPath,
      [
        "# Local sandbox overrides",
        "TRAVELKIT_MOCK_URL=http://127.0.0.1:4010",
        'export DUFFEL_DEMO_TOKEN="duffel_from_dotenv"',
        "EXPEDIA_DEMO_KEY='expedia_from_dotenv'",
        "EXPEDIA_DEMO_SECRET=secret_from_dotenv # trailing comment",
        "PRESERVED_EMPTY=should_not_overwrite",
      ].join("\n"),
      "utf8",
    );

    // Direct loadEnvFile test: existing target env vars take precedence
    const targetEnv = {
      EXPEDIA_DEMO_KEY: "expedia_from_shell",
      PRESERVED_EMPTY: "",
    };
    const res = loadEnvFile({ path: envPath, env: targetEnv });
    assert.equal(res.loaded, true);
    assert.equal(targetEnv.TRAVELKIT_MOCK_URL, "http://127.0.0.1:4010");
    assert.equal(targetEnv.DUFFEL_DEMO_TOKEN, "duffel_from_dotenv");
    assert.equal(targetEnv.EXPEDIA_DEMO_SECRET, "secret_from_dotenv");
    assert.equal(targetEnv.EXPEDIA_DEMO_KEY, "expedia_from_shell");
    assert.equal(targetEnv.PRESERVED_EMPTY, "");

    // Missing file returns loaded: false without throwing
    const missing = loadEnvFile({ path: join(tempDir, ".env.missing"), env: {} });
    assert.equal(missing.loaded, false);

    // Subprocess integration test: importing src/demo.mjs and examples/openai-tools.mjs
    // automatically loads cwd/.env without overwriting variables already set in process.env.
    const repoRoot = fileURLToPath(new URL("..", import.meta.url));
    const demoUrl = pathToFileURL(join(repoRoot, "src/demo.mjs")).href;
    const toolsUrl = pathToFileURL(join(repoRoot, "examples/openai-tools.mjs")).href;

    for (const moduleUrl of [demoUrl, toolsUrl]) {
      const childEnv = { ...process.env };
      delete childEnv.TRAVELKIT_MOCK_URL;
      delete childEnv.DUFFEL_DEMO_TOKEN;
      delete childEnv.EXPEDIA_DEMO_SECRET;
      childEnv.EXPEDIA_DEMO_KEY = "expedia_from_shell";

      const out = execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `await import(${JSON.stringify(moduleUrl)}); console.log(JSON.stringify({ mock: process.env.TRAVELKIT_MOCK_URL, duffel: process.env.DUFFEL_DEMO_TOKEN, expediaKey: process.env.EXPEDIA_DEMO_KEY, expediaSecret: process.env.EXPEDIA_DEMO_SECRET }));`,
        ],
        { cwd: tempDir, env: childEnv, encoding: "utf8" },
      );
      assert.deepEqual(JSON.parse(out.trim()), {
        mock: "http://127.0.0.1:4010",
        duffel: "duffel_from_dotenv",
        expediaKey: "expedia_from_shell",
        expediaSecret: "secret_from_dotenv",
      });
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("regression: recordHumanApproval requires expectedSnapshotDigest and rejects €200 -> €900 pre-approval price jump", () => {
  const registry = new QuoteRegistry();
  const reviewedQuote = registerSupplierQuote(registry, {
    quoteId: "hotel:price-jump",
    provider: "expedia-rapid",
    amount: "200.00",
    currency: "EUR",
    itinerary: {
      kind: "hotel",
      propertyId: "10001",
      checkin: "2027-06-10",
      checkout: "2027-06-12",
      occupancy: "2",
    },
  });

  // Omitted, empty, or non-string expectedSnapshotDigest is always rejected (fail closed)
  for (const badDigest of [undefined, null, "", "   ", 12345, {}]) {
    assert.throws(
      () =>
        recordHumanApproval(registry, {
          quoteId: "hotel:price-jump",
          expectedSnapshotDigest: badDigest,
        }),
      (err) => err instanceof BookingSafetyError && err.code === "SNAPSHOT_DIGEST_REQUIRED",
    );
  }

  // Non-price digest mismatch throws SNAPSHOT_DIGEST_MISMATCH
  assert.throws(
    () =>
      recordHumanApproval(registry, {
        quoteId: "hotel:price-jump",
        expectedSnapshotDigest: "0".repeat(64),
      }),
    (err) => err instanceof BookingSafetyError && err.code === "SNAPSHOT_DIGEST_MISMATCH",
  );

  // Pre-approval supplier price jump: human saw 200.00 EUR, supplier jumps to 900.00 EUR
  // BEFORE recordHumanApproval runs.
  const jumpedQuote = registerSupplierQuote(registry, {
    quoteId: "hotel:price-jump",
    provider: "expedia-rapid",
    amount: "900.00",
    currency: "EUR",
    itinerary: {
      kind: "hotel",
      propertyId: "10001",
      checkin: "2027-06-10",
      checkout: "2027-06-12",
      occupancy: "2",
    },
  });
  assert.equal(jumpedQuote.priceChanged, true);
  assert.notEqual(jumpedQuote.snapshotDigest, reviewedQuote.snapshotDigest);

  // Attempting to record approval using the €200 snapshot digest the human saw is REJECTED
  // instead of silently binding to €900.
  assert.throws(
    () =>
      recordHumanApproval(registry, {
        quoteId: "hotel:price-jump",
        expectedSnapshotDigest: reviewedQuote.snapshotDigest,
      }),
    (err) =>
      err instanceof BookingSafetyError &&
      err.code === "PRICE_CHANGE_RECONFIRM_REQUIRED" &&
      err.message.includes("900.00 EUR") &&
      err.message.includes("200.00 EUR"),
  );

  // Omitting expectedSnapshotDigest after the jump is also rejected (never silently binds €900)
  assert.throws(
    () => recordHumanApproval(registry, { quoteId: "hotel:price-jump" }),
    (err) => err instanceof BookingSafetyError && err.code === "SNAPSHOT_DIGEST_REQUIRED",
  );

  // Explicit human review and approval of the updated €900 snapshot succeeds once
  const reconfirmed = recordHumanApproval(registry, {
    quoteId: "hotel:price-jump",
    expectedSnapshotDigest: jumpedQuote.snapshotDigest,
  });
  const receipt = assertBookingConfirmation({
    action: "confirm_booking",
    quoteId: "hotel:price-jump",
    quoteRegistry: registry,
    approvalNonce: reconfirmed.nonce,
  });
  assert.equal(receipt.approved, true);
  assert.equal(receipt.quotedAmount, "900.00");
  assert.equal(receipt.snapshotDigest, jumpedQuote.snapshotDigest);
});
