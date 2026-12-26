/**
 * 5-Minute Zero-Key Agentic Travel Demo
 *
 * Run:
 *   npm start                                       # Happy-path flight + hotel + MCP utility + safety gate
 *   npm run start:price-change                      # Triggers +12% price-changed fixture (property_id=99001)
 *   node src/demo.mjs --confirm                     # Explicitly approves booking confirmation gate
 *   node src/demo.mjs --scenario=price-changed --confirm --reconfirm-price-change
 */
import { pathToFileURL } from "node:url";
import {
  callMcpTool,
  checkMockHotelPrice,
  createSessionId,
  futureDateIso,
  searchMockFlights,
  searchMockHotels,
} from "./client.mjs";
import {
  BookingSafetyError,
  QuoteRegistry,
  assertBookingConfirmation,
  recordHumanApproval,
  registerSupplierQuote,
} from "./safety-gate.mjs";

function addDecimals(aStr, bStr) {
  const [aInt, aFrac = ""] = String(aStr).trim().split(".");
  const [bInt, bFrac = ""] = String(bStr).trim().split(".");
  const scale = Math.max(aFrac.length, bFrac.length, 2);
  const aScaled = BigInt(aInt + aFrac.padEnd(scale, "0"));
  const bScaled = BigInt(bInt + bFrac.padEnd(scale, "0"));
  const sum = aScaled + bScaled;
  const digits = sum.toString().padStart(scale + 1, "0");
  return `${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
}

function increaseDecimalByPercent(amountStr, pct) {
  const [intPart, fracPart = ""] = String(amountStr).trim().split(".");
  const scale = Math.max(fracPart.length, 2);
  const scaled = BigInt(intPart + fracPart.padEnd(scale, "0"));
  // Half-up rounding for exact percentage adjustment (e.g., +12% => * 112 / 100)
  const adjusted = (scaled * BigInt(100 + pct) + 50n) / 100n;
  const digits = adjusted.toString().padStart(scale + 1, "0");
  return `${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
}

function extractExpediaTotal(propertyOrPriceCheck) {
  const pricing =
    propertyOrPriceCheck?.occupancy_pricing ??
    propertyOrPriceCheck?.rooms?.[0]?.rates?.[0]?.occupancy_pricing ??
    null;
  if (!pricing || typeof pricing !== "object") return null;
  const occ = pricing["2"] ?? Object.values(pricing)[0];
  const reqCur = occ?.totals?.inclusive?.request_currency;
  if (reqCur && typeof reqCur.value === "string" && typeof reqCur.currency === "string") {
    return { amount: reqCur.value, currency: reqCur.currency };
  }
  return null;
}

function extractExpediaPriceCheckHref(property) {
  const rate = property?.rooms?.[0]?.rates?.[0];
  if (!rate?.bed_groups || typeof rate.bed_groups !== "object") return null;
  const firstBedGroup = Object.values(rate.bed_groups)[0];
  return firstBedGroup?.links?.price_check?.href ?? null;
}

export async function runTravelAgentDemo(opts = {}) {
  const fetchImpl = opts.fetchImpl || fetch;
  const scenario = opts.scenario || "happy-path";
  const confirmedByHuman = Boolean(opts.confirmedByHuman);
  const reconfirmedAfterPriceChange = Boolean(opts.reconfirmedAfterPriceChange);
  const sessionId = opts.sessionId || createSessionId();
  const departureDate = opts.departureDate || futureDateIso(30);
  const checkoutDate = opts.checkoutDate || futureDateIso(32);
  const quoteRegistry = opts.quoteRegistry || new QuoteRegistry();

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
  const flightAmount = cheapestOffer?.total_amount ?? "249.00";
  const flightCurrency = cheapestOffer?.total_currency ?? "EUR";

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
  const hotelInitialTotal = extractExpediaTotal(firstProperty);
  const priceCheckHref = extractExpediaPriceCheckHref(firstProperty);

  // Register host-verified quotes directly from supplier API responses (never from LLM args)
  const flightQuoteId = cheapestOffer?.id ? `flight:${cheapestOffer.id}` : `flight:${sessionId}`;
  const flightQuote = registerSupplierQuote(quoteRegistry, {
    quoteId: flightQuoteId,
    provider: "duffel (mock.travelkit.dev)",
    amount: flightAmount,
    currency: flightCurrency,
    expiresAt: cheapestOffer?.expires_at,
  });

  const hotelQuoteId = `hotel:${firstProperty?.property_id ?? propertyId}`;
  let hotelQuote = null;
  if (hotelInitialTotal) {
    hotelQuote = registerSupplierQuote(quoteRegistry, {
      quoteId: hotelQuoteId,
      provider: "expedia-rapid (mock.travelkit.dev)",
      amount: hotelInitialTotal.amount,
      currency: hotelInitialTotal.currency,
    });
  }

  const tripQuoteId = `trip:${flightQuote.quoteId}+${hotelQuoteId}`;
  const canCombineCurrencies = hotelQuote && hotelQuote.currency === flightQuote.currency;
  const initialTripAmount = canCombineCurrencies
    ? addDecimals(flightQuote.amount, hotelQuote.amount)
    : flightQuote.amount;

  let tripQuote = registerSupplierQuote(quoteRegistry, {
    quoteId: tripQuoteId,
    provider: hotelQuote
      ? "duffel + expedia-rapid (mock.travelkit.dev)"
      : "duffel (mock.travelkit.dev)",
    amount: initialTripAmount,
    currency: flightQuote.currency,
    components: [
      { kind: "flight", quoteId: flightQuote.quoteId, amount: flightQuote.amount, currency: flightQuote.currency },
      ...(hotelQuote
        ? [{ kind: "hotel", quoteId: hotelQuote.quoteId, amount: hotelQuote.amount, currency: hotelQuote.currency }]
        : []),
    ],
  });

  // Record initial human approval (bound strictly to initialTripAmount) if user passed --confirm
  let approval = confirmedByHuman
    ? recordHumanApproval(quoteRegistry, { quoteId: tripQuoteId })
    : null;

  // 4. Live supplier re-quote check (Expedia Rapid price_check HATEOAS link or deterministic +12% re-quote)
  if (priceCheckHref) {
    const priceCheck = await checkMockHotelPrice({
      priceCheckHref,
      sessionId,
      fetchImpl,
    });
    const recheckedHotelTotal = extractExpediaTotal(priceCheck);
    if (priceCheck?.status === "price_changed" && recheckedHotelTotal) {
      hotelQuote = registerSupplierQuote(quoteRegistry, {
        quoteId: hotelQuoteId,
        provider: "expedia-rapid (mock.travelkit.dev)",
        amount: recheckedHotelTotal.amount,
        currency: recheckedHotelTotal.currency,
      });
      const updatedTripAmount =
        hotelQuote.currency === flightQuote.currency
          ? addDecimals(flightQuote.amount, hotelQuote.amount)
          : flightQuote.amount;
      tripQuote = registerSupplierQuote(quoteRegistry, {
        quoteId: tripQuoteId,
        provider: "duffel + expedia-rapid (mock.travelkit.dev)",
        amount: updatedTripAmount,
        currency: flightQuote.currency,
        components: [
          { kind: "flight", quoteId: flightQuote.quoteId, amount: flightQuote.amount, currency: flightQuote.currency },
          { kind: "hotel", quoteId: hotelQuote.quoteId, amount: hotelQuote.amount, currency: hotelQuote.currency },
        ],
      });
    }
  } else if (scenario === "price-changed") {
    // Offline fallback when mocked availability omits HATEOAS price_check link:
    // host registers the deterministic +12% supplier re-quote snapshot into QuoteRegistry.
    const updatedHotelAmount = hotelQuote ? increaseDecimalByPercent(hotelQuote.amount, 12) : null;
    if (hotelQuote && updatedHotelAmount) {
      hotelQuote = registerSupplierQuote(quoteRegistry, {
        quoteId: hotelQuoteId,
        provider: "expedia-rapid (mock.travelkit.dev)",
        amount: updatedHotelAmount,
        currency: hotelQuote.currency,
      });
    }
    const updatedTripAmount =
      hotelQuote && hotelQuote.currency === flightQuote.currency
        ? addDecimals(flightQuote.amount, hotelQuote.amount)
        : increaseDecimalByPercent(tripQuote.amount, 12);
    tripQuote = registerSupplierQuote(quoteRegistry, {
      quoteId: tripQuoteId,
      provider: tripQuote.provider,
      amount: updatedTripAmount,
      currency: tripQuote.currency,
    });
  }

  // Fresh human reconfirmation is required if the host-side QuoteRegistry detected a price change
  if (tripQuote.priceChanged && confirmedByHuman && reconfirmedAfterPriceChange) {
    approval = recordHumanApproval(quoteRegistry, { quoteId: tripQuoteId });
  }

  // 5. Mandatory quote-bound Human-in-the-Loop (HITL) booking confirmation gate
  let gateOutcome;
  try {
    gateOutcome = assertBookingConfirmation({
      action: "create_order",
      quoteId: tripQuoteId,
      quoteRegistry,
      approvalNonce: approval?.nonce,
    });
  } catch (err) {
    if (err instanceof BookingSafetyError) {
      gateOutcome = { approved: false, code: err.code, reason: err.message };
    } else {
      throw err;
    }
  }

  // 6. Export RFC 5545 .ics calendar artifact via TravelKit Itinerary MCP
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
    sessionId,
    distance,
    acriss,
    flightCount: offers.length,
    cheapestOfferId: cheapestOffer?.id ?? null,
    hotelPropertyId: firstProperty?.property_id ?? propertyId,
    quote: {
      quoteId: tripQuote.quoteId,
      provider: tripQuote.provider,
      amount: tripQuote.amount,
      currency: tripQuote.currency,
      previousAmount: tripQuote.previousAmount ?? null,
      priceChanged: tripQuote.priceChanged,
      flightAmount: flightQuote.amount,
      hotelAmount: hotelQuote?.amount ?? null,
    },
    gateOutcome,
    icsPreview: typeof ics?.ics === "string" ? ics.ics.slice(0, 140) : JSON.stringify(ics).slice(0, 140),
  };
}

// Run when invoked directly via CLI (`node src/demo.mjs`)
const isDirectRun =
  process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;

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
