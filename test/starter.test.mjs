import assert from "node:assert/strict";
import test from "node:test";

import { buildExpediaAuthHeader, callMcpTool } from "../src/client.mjs";
import { runTravelAgentDemo } from "../src/demo.mjs";
import { BookingSafetyError, assertBookingConfirmation } from "../src/safety-gate.mjs";

test("buildExpediaAuthHeader generates a valid 128-hex EAN SHA-512 Authorization header", async () => {
  const header = await buildExpediaAuthHeader("tk_demo_key", "tk_demo_secret", 1_790_000_000);
  assert.match(header, /^EAN apikey=tk_demo_key,signature=[a-f0-9]{128},timestamp=1790000000$/);
});

test("assertBookingConfirmation refuses unconfirmed and un-reconfirmed price-changed bookings", () => {
  assert.throws(
    () =>
      assertBookingConfirmation({
        action: "create_order",
        provider: "duffel",
        quotedAmount: 240,
        currency: "EUR",
        confirmedByHuman: false,
      }),
    (err) => err instanceof BookingSafetyError && err.code === "CONFIRMATION_REQUIRED",
  );

  assert.throws(
    () =>
      assertBookingConfirmation({
        action: "create_order",
        provider: "expedia-rapid",
        quotedAmount: 268.8,
        currency: "EUR",
        confirmedByHuman: true,
        priceChanged: true,
        reconfirmedAfterPriceChange: false,
      }),
    (err) => err instanceof BookingSafetyError && err.code === "PRICE_CHANGE_RECONFIRM_REQUIRED",
  );

  const ok = assertBookingConfirmation({
    action: "create_order",
    provider: "expedia-rapid",
    quotedAmount: 268.8,
    currency: "EUR",
    confirmedByHuman: true,
    priceChanged: true,
    reconfirmedAfterPriceChange: true,
  });
  assert.equal(ok.approved, true);
});

test("callMcpTool parses both JSON and text/event-stream SSE MCP responses", async () => {
  const sseFetch = async () =>
    new Response(
      'event: message\ndata: {"jsonrpc":"2.0","id":"1","result":{"content":[{"type":"text","text":"{\\"greatCircleKm\\":2488.3}"}]}}\n\n',
      { status: 200, headers: { "Content-Type": "text/event-stream" } },
    );

  const result = await callMcpTool({
    toolName: "airport_distance",
    args: { from: "LHR", to: "IST" },
    fetchImpl: sseFetch,
  });
  assert.equal(result.greatCircleKm, 2488.3);
});

test("runTravelAgentDemo runs end-to-end offline against mocked MCP and mock APIs", async () => {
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
      assert.equal(typeof body.params.arguments.calendarName, "string");
      assert.ok(Array.isArray(body.params.arguments.events) && body.params.arguments.events.length === 1);
      assert.match(body.params.arguments.events[0].startTime, /^\d{4}-\d{2}-\d{2}T09:15:00Z$/);
      assert.match(body.params.arguments.events[0].endTime, /^\d{4}-\d{2}-\d{2}T13:15:00Z$/);
      return Response.json({
        jsonrpc: "2.0",
        id: body.id,
        result: { structuredContent: { ics: "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR" } },
      });
    }
    if (target.includes("/duffel/air/offer_requests")) {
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
      const todayIso = new Date().toISOString().slice(0, 10);
      assert.ok((u.searchParams.get("checkin") ?? "") > todayIso, "checkin must be in the future");
      assert.match(init.headers.Authorization, /^EAN apikey=tk_demo_key,signature=[a-f0-9]{128}/);
      return Response.json([{ property_id: "10001", rooms: [] }], { status: 200 });
    }
    throw new Error(`Unexpected URL: ${target}`);
  };

  const blocked = await runTravelAgentDemo({ fetchImpl: fakeFetch, confirmedByHuman: false });
  assert.equal(blocked.distance.greatCircleKm, 2488.3);
  assert.equal(blocked.flightCount, 1);
  assert.equal(blocked.gateOutcome.approved, false);
  assert.equal(blocked.gateOutcome.code, "CONFIRMATION_REQUIRED");
  assert.match(blocked.icsPreview, /BEGIN:VCALENDAR/);

  const approved = await runTravelAgentDemo({ fetchImpl: fakeFetch, confirmedByHuman: true });
  assert.equal(approved.gateOutcome.approved, true);
});
