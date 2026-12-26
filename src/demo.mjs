/**
 * 5-Minute Zero-Key Agentic Travel Demo
 *
 * Run:
 *   npm start                     # Happy-path flight + hotel + MCP utility + safety gate
 *   npm run start:price-change    # Triggers +12% price-changed fixture (property_id=99001)
 *   node src/demo.mjs --confirm   # Explicitly approves booking confirmation gate
 */
import { callMcpTool, futureDateIso, searchMockFlights, searchMockHotels } from "./client.mjs";
import { BookingSafetyError, assertBookingConfirmation } from "./safety-gate.mjs";

export async function runTravelAgentDemo(opts = {}) {
  const fetchImpl = opts.fetchImpl || fetch;
  const scenario = opts.scenario || "happy-path";
  const confirmedByHuman = Boolean(opts.confirmedByHuman);
  const reconfirmedAfterPriceChange = Boolean(opts.reconfirmedAfterPriceChange);
  const sessionId = opts.sessionId || `starter-${Date.now()}`;
  const departureDate = opts.departureDate || futureDateIso(30);
  const checkoutDate = opts.checkoutDate || futureDateIso(32);

  // 1. Deterministic MCP utility calls (zero API key, read-only)
  const distance = await callMcpTool({
    toolName: "airport_distance",
    args: { from: "LHR", to: "IST" },
    fetchImpl,
  });

  const acriss = await callMcpTool({
    toolName: "decode_acriss",
    args: { code: "CDAR" },
    fetchImpl,
  });

  // 2. Keyless Duffel Air v2 flight search (synthetic sandbox)
  const flightRes = await searchMockFlights({
    origin: "LHR",
    destination: "IST",
    departureDate,
    sessionId,
    fetchImpl,
  });
  const offers = flightRes?.data?.offers || [];
  const cheapestOffer = offers[0] || null;

  // 3. Keyless Expedia Rapid v3 hotel search (strict EAN SHA-512 signing)
  const propertyId = scenario === "price-changed" ? "99001" : "10001";
  const hotels = await searchMockHotels({
    propertyId,
    checkin: departureDate,
    checkout: checkoutDate,
    sessionId,
    fetchImpl,
  });
  const firstProperty = Array.isArray(hotels) ? hotels[0] : null;
  const priceChanged = scenario === "price-changed";

  // 4. Mandatory Human-in-the-Loop (HITL) booking confirmation gate
  let gateOutcome;
  try {
    gateOutcome = assertBookingConfirmation({
      action: "create_order",
      provider: "duffel + expedia-rapid (mock.travelkit.dev)",
      quotedAmount: cheapestOffer?.total_amount ?? "249.00",
      currency: cheapestOffer?.total_currency ?? "EUR",
      confirmedByHuman,
      priceChanged,
      reconfirmedAfterPriceChange,
    });
  } catch (err) {
    if (err instanceof BookingSafetyError) {
      gateOutcome = { approved: false, code: err.code, reason: err.message };
    } else {
      throw err;
    }
  }

  // 5. Export RFC 5545 .ics calendar artifact via TravelKit Itinerary MCP
  const ics = await callMcpTool({
    toolName: "itinerary_to_ics",
    args: {
      calendarName: "London to Istanbul Demo Trip (Synthetic)",
      events: [
        {
          type: "flight",
          summary: "LHR -> IST (Demo Flight)",
          startTime: `${departureDate}T09:15:00Z`,
          endTime: `${departureDate}T13:15:00Z`,
          location: "LHR -> IST",
        },
      ],
    },
    fetchImpl,
  });

  return {
    scenario,
    distance,
    acriss,
    flightCount: offers.length,
    cheapestOfferId: cheapestOffer?.id ?? null,
    hotelPropertyId: firstProperty?.property_id ?? propertyId,
    gateOutcome,
    icsPreview: typeof ics?.ics === "string" ? ics.ics.slice(0, 140) : JSON.stringify(ics).slice(0, 140),
  };
}

// Run when invoked directly via CLI (`node src/demo.mjs`)
const isDirectRun =
  process.argv[1] && new URL(`file://${process.argv[1]}`).href === import.meta.url;

if (isDirectRun) {
  const args = process.argv.slice(2);
  const scenarioArg = args.find((a) => a.startsWith("--scenario="));
  const scenario = scenarioArg ? scenarioArg.split("=")[1] : "happy-path";
  const confirmedByHuman = args.includes("--confirm");
  const reconfirmedAfterPriceChange = args.includes("--reconfirm-price-change");

  console.log("TravelKit.dev Hackathon Starter — Zero-Key Travel Agent Demo");
  console.log(`Scenario: ${scenario} | Human confirmed: ${confirmedByHuman}\n`);

  runTravelAgentDemo({ scenario, confirmedByHuman, reconfirmedAfterPriceChange })
    .then((result) => {
      console.log(JSON.stringify(result, null, 2));
      if (!result.gateOutcome.approved) {
        console.log(
          "\nSafety gate blocked autonomous booking as expected. Re-run with `--confirm` (or `--confirm --reconfirm-price-change` on price change) to approve.",
        );
      }
    })
    .catch((err) => {
      console.error("Demo failed:", err.message);
      process.exit(1);
    });
}
