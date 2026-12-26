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
  decimalAmountsEqual,
  recordHumanApproval,
  registerSupplierQuote,
} from "./safety-gate.mjs";

function increaseDecimalByPercent(amountStr, pct) {
  const [intPart, fracPart = ""] = String(amountStr).trim().split(".");
  const scale = Math.max(fracPart.length, 2);
  const scaled = BigInt(intPart + fracPart.padEnd(scale, "0"));
  // Half-up rounding for exact percentage adjustment (e.g., +12% => * 112 / 100)
  const adjusted = (scaled * BigInt(100 + pct) + 50n) / 100n;
  const digits = adjusted.toString().padStart(scale + 1, "0");
  return `${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
}

function parseOccupancyGuestCount(occupancy) {
  const raw = String(occupancy ?? "2").trim();
  const [adultsPart, childrenPart] = raw.split("-");
  const adults = Number.parseInt(adultsPart, 10);
  const childCount = childrenPart
    ? childrenPart
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean).length
    : 0;
  return Number.isFinite(adults) && adults > 0 ? adults + childCount : null;
}

function extractExpediaTotal(propertyOrPriceCheck, occupancy = "2") {
  const pricing =
    propertyOrPriceCheck?.occupancy_pricing ??
    propertyOrPriceCheck?.rooms?.[0]?.rates?.[0]?.occupancy_pricing ??
    null;
  if (!pricing || typeof pricing !== "object") return null;
  const occ = pricing[String(occupancy)] ?? Object.values(pricing)[0];
  const totalCur =
    occ?.totals?.inclusive?.request_currency ?? occ?.totals?.inclusive?.billable_currency;
  if (
    totalCur &&
    (typeof totalCur.value === "string" || typeof totalCur.value === "number") &&
    typeof totalCur.currency === "string"
  ) {
    return { amount: String(totalCur.value).trim(), currency: totalCur.currency.trim() };
  }
  return null;
}

function extractExpediaPriceCheckHref(property) {
  const rate = property?.rooms?.[0]?.rates?.[0];
  if (!rate?.bed_groups || typeof rate.bed_groups !== "object") return null;
  const firstBedGroup = Object.values(rate.bed_groups)[0];
  return firstBedGroup?.links?.price_check?.href ?? null;
}

function registerTripQuote(quoteRegistry, { tripQuoteId, flightQuote, hotelQuote, departureDate, checkoutDate }) {
  const components = [
    {
      kind: "flight",
      quoteId: flightQuote.quoteId,
      provider: flightQuote.provider,
      amount: flightQuote.amount,
      currency: flightQuote.currency,
      itinerary: flightQuote.itinerary,
    },
    ...(hotelQuote
      ? [
          {
            kind: "hotel",
            quoteId: hotelQuote.quoteId,
            provider: hotelQuote.provider,
            amount: hotelQuote.amount,
            currency: hotelQuote.currency,
            itinerary: hotelQuote.itinerary,
          },
        ]
      : []),
  ];

  const itinerary = {
    kind: "trip",
    departureDate,
    checkoutDate,
    flight: flightQuote.itinerary,
    ...(hotelQuote ? { hotel: hotelQuote.itinerary } : {}),
  };

  // Pass components directly without collapsing mixed currencies into a single scalar total.
  // QuoteRegistry derives exact single-currency or per-currency totals and binds them in snapshotDigest.
  return registerSupplierQuote(quoteRegistry, {
    quoteId: tripQuoteId,
    provider: hotelQuote
      ? "duffel + expedia-rapid (mock.travelkit.dev)"
      : "duffel (mock.travelkit.dev)",
    itinerary,
    components,
  });
}

export async function runTravelAgentDemo(opts = {}) {
  const fetchImpl = opts.fetchImpl || fetch;
  const scenario = opts.scenario || "happy-path";
  const confirmedByHuman = Boolean(opts.confirmedByHuman);
  const reconfirmedAfterPriceChange = Boolean(opts.reconfirmedAfterPriceChange);
  const sessionId = opts.sessionId || createSessionId();
  const origin = opts.origin || "LHR";
  const destination = opts.destination || "IST";
  const departureDate = opts.departureDate || futureDateIso(30);
  const checkoutDate = opts.checkoutDate || futureDateIso(32);
  const passengers = Array.isArray(opts.passengers) && opts.passengers.length > 0 ? opts.passengers : [{ type: "adult" }];
  const cabinClass = opts.cabinClass || "economy";
  const occupancy = String(opts.occupancy ?? "2");
  const hotelCurrency = opts.hotelCurrency || "EUR";
  const quoteRegistry = opts.quoteRegistry || new QuoteRegistry();

  // 1. Deterministic MCP utility calls (zero API key, read-only)
  const distance = await callMcpTool({
    toolName: "airport_distance",
    args: { from: origin, to: destination },
    fetchImpl,
  });

  const acriss = await callMcpTool({
    toolName: "decode_acriss",
    args: { code: "CDAR" },
    fetchImpl,
  });

  // 2. Keyless Duffel Air v2 flight search (synthetic sandbox)
  const flightRes = await searchMockFlights({
    origin,
    destination,
    departureDate,
    passengers,
    cabinClass,
    sessionId,
    fetchImpl,
  });
  const offers = flightRes?.data?.offers || [];
  const cheapestOffer = offers[0] || null;
  const flightAmount = cheapestOffer?.total_amount ?? "249.00";
  const flightCurrency = cheapestOffer?.total_currency ?? "EUR";
  const flightPassengerCount =
    Array.isArray(cheapestOffer?.passengers) && cheapestOffer.passengers.length > 0
      ? cheapestOffer.passengers.length
      : passengers.length;

  // 3. Keyless Expedia Rapid v3 hotel search (strict EAN SHA-512 signing)
  const propertyId = opts.propertyId || (scenario === "price-changed" ? "99001" : "10001");
  const hotels = await searchMockHotels({
    propertyId,
    checkin: departureDate,
    checkout: checkoutDate,
    occupancy,
    currency: hotelCurrency,
    sessionId,
    fetchImpl,
  });
  const firstProperty = Array.isArray(hotels) ? hotels[0] : null;
  const hotelInitialTotal = extractExpediaTotal(firstProperty, occupancy);
  if (firstProperty && !hotelInitialTotal) {
    throw new BookingSafetyError(
      "INVALID_QUOTE",
      `Hotel property '${String(firstProperty.property_id ?? propertyId)}' returned no parseable inclusive total; refusing to silently omit hotel pricing.`,
    );
  }
  const priceCheckHref = extractExpediaPriceCheckHref(firstProperty);

  // Register host-verified quotes directly from supplier API responses (never from LLM args),
  // strictly scoped and bound to exact itinerary details (routes, dates, property, passenger/guest counts).
  const flightQuoteId = `flight:${cheapestOffer?.id ?? sessionId}:${origin}-${destination}:${departureDate}:p${flightPassengerCount}`;
  let flightQuote = registerSupplierQuote(quoteRegistry, {
    quoteId: flightQuoteId,
    provider: "duffel (mock.travelkit.dev)",
    amount: flightAmount,
    currency: flightCurrency,
    expiresAt: cheapestOffer?.expires_at,
    itinerary: {
      kind: "flight",
      offerId: cheapestOffer?.id ?? null,
      origin,
      destination,
      departureDate,
      passengers: flightPassengerCount,
      cabinClass: cheapestOffer?.cabin_class ?? cabinClass,
    },
  });

  const resolvedPropertyId = String(firstProperty?.property_id ?? propertyId);
  const hotelRoomId = firstProperty?.rooms?.[0]?.id ? String(firstProperty.rooms[0].id) : null;
  const hotelRateId = firstProperty?.rooms?.[0]?.rates?.[0]?.id
    ? String(firstProperty.rooms[0].rates[0].id)
    : null;
  const hotelQuoteId = `hotel:${resolvedPropertyId}:${departureDate}:${checkoutDate}:occ${occupancy}`;
  let hotelQuote = null;
  if (hotelInitialTotal) {
    hotelQuote = registerSupplierQuote(quoteRegistry, {
      quoteId: hotelQuoteId,
      provider: "expedia-rapid (mock.travelkit.dev)",
      amount: hotelInitialTotal.amount,
      currency: hotelInitialTotal.currency,
      itinerary: {
        kind: "hotel",
        propertyId: resolvedPropertyId,
        checkin: departureDate,
        checkout: checkoutDate,
        occupancy,
        guests: parseOccupancyGuestCount(occupancy),
        ...(hotelRoomId ? { roomId: hotelRoomId } : {}),
        ...(hotelRateId ? { rateId: hotelRateId } : {}),
      },
    });
  }

  const tripQuoteId = hotelQuote
    ? `trip:${flightQuote.quoteId}+${hotelQuote.quoteId}`
    : `trip:${flightQuote.quoteId}`;

  let tripQuote = registerTripQuote(quoteRegistry, {
    tripQuoteId,
    flightQuote,
    hotelQuote,
    departureDate,
    checkoutDate,
  });

  // Record initial human approval (bound strictly to full snapshot digest & per-currency totals)
  // if user passed --confirm and no external approval nonce/object was provided.
  const hasExternalApproval = Boolean(opts.approvalNonce || opts.approval);
  let approval =
    confirmedByHuman && !hasExternalApproval
      ? recordHumanApproval(quoteRegistry, {
          quoteId: tripQuoteId,
          expectedItinerary: tripQuote.itinerary,
        })
      : null;

  // 4. Live supplier re-quote check (Expedia Rapid price_check HATEOAS link or deterministic +12% re-quote)
  let priceCheckFailedClosedError = null;
  if (priceCheckHref) {
    const priceCheck = await checkMockHotelPrice({
      priceCheckHref,
      sessionId,
      fetchImpl,
    });
    const recheckedHotelTotal = extractExpediaTotal(priceCheck, occupancy);
    const hotelTotalChanged =
      recheckedHotelTotal &&
      (!hotelQuote ||
        !decimalAmountsEqual(hotelQuote.amount, recheckedHotelTotal.amount) ||
        hotelQuote.currency !== recheckedHotelTotal.currency);

    if (priceCheck?.status === "price_changed" && !recheckedHotelTotal) {
      priceCheckFailedClosedError = new BookingSafetyError(
        "PRICE_CHANGE_RECONFIRM_REQUIRED",
        `Blocked create_order on ${tripQuote.provider}: supplier price_check reported price_changed without a parseable updated hotel total.`,
      );
    } else if ((priceCheck?.status === "price_changed" || hotelTotalChanged) && recheckedHotelTotal) {
      hotelQuote = registerSupplierQuote(quoteRegistry, {
        quoteId: hotelQuoteId,
        provider: "expedia-rapid (mock.travelkit.dev)",
        amount: recheckedHotelTotal.amount,
        currency: recheckedHotelTotal.currency,
        itinerary: hotelQuote?.itinerary ?? {
          kind: "hotel",
          propertyId: resolvedPropertyId,
          checkin: departureDate,
          checkout: checkoutDate,
          occupancy,
          guests: parseOccupancyGuestCount(occupancy),
        },
      });
      tripQuote = registerTripQuote(quoteRegistry, {
        tripQuoteId,
        flightQuote,
        hotelQuote,
        departureDate,
        checkoutDate,
      });
    }
  } else if (scenario === "price-changed") {
    // Offline fallback when mocked availability omits HATEOAS price_check link:
    // host registers the deterministic +12% supplier re-quote snapshot into QuoteRegistry.
    if (hotelQuote) {
      hotelQuote = registerSupplierQuote(quoteRegistry, {
        quoteId: hotelQuoteId,
        provider: "expedia-rapid (mock.travelkit.dev)",
        amount: increaseDecimalByPercent(hotelQuote.amount, 12),
        currency: hotelQuote.currency,
        itinerary: hotelQuote.itinerary,
      });
    } else {
      flightQuote = registerSupplierQuote(quoteRegistry, {
        quoteId: flightQuote.quoteId,
        provider: flightQuote.provider,
        amount: increaseDecimalByPercent(flightQuote.amount, 12),
        currency: flightQuote.currency,
        itinerary: flightQuote.itinerary,
      });
    }
    tripQuote = registerTripQuote(quoteRegistry, {
      tripQuoteId,
      flightQuote,
      hotelQuote,
      departureDate,
      checkoutDate,
    });
  }

  // Fresh human reconfirmation is required if the host-side QuoteRegistry detected a price change
  if (tripQuote.priceChanged && confirmedByHuman && reconfirmedAfterPriceChange && !hasExternalApproval) {
    approval = recordHumanApproval(quoteRegistry, {
      quoteId: tripQuoteId,
      expectedItinerary: tripQuote.itinerary,
    });
  }

  // 5. Mandatory quote-bound Human-in-the-Loop (HITL) booking confirmation gate
  let gateOutcome;
  if (priceCheckFailedClosedError) {
    gateOutcome = {
      approved: false,
      code: priceCheckFailedClosedError.code,
      reason: priceCheckFailedClosedError.message,
    };
  } else {
    try {
      gateOutcome = assertBookingConfirmation({
        action: "create_order",
        quoteId: tripQuoteId,
        quoteRegistry,
        approvalNonce: approval?.nonce ?? opts.approvalNonce,
        approval: opts.approval,
        expectedItinerary: opts.expectedItinerary ?? tripQuote.itinerary,
        expectedTotals: opts.expectedTotals ?? tripQuote.totals,
      });
    } catch (err) {
      if (err instanceof BookingSafetyError) {
        gateOutcome = { approved: false, code: err.code, reason: err.message };
      } else {
        throw err;
      }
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
          summary: `${origin} -> ${destination} (Demo Flight)`,
          startTime: `${departureDate}T09:15:00Z`,
          endTime: `${departureDate}T13:15:00Z`,
          location: `${origin} -> ${destination}`,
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
      totals: tripQuote.totals,
      displayTotal: tripQuote.displayTotal,
      mixedCurrency: tripQuote.mixedCurrency,
      previousAmount: tripQuote.previousAmount ?? null,
      previousTotals: tripQuote.previousTotals ?? null,
      priceChanged: tripQuote.priceChanged,
      snapshotDigest: tripQuote.snapshotDigest,
      itinerary: tripQuote.itinerary,
      flightAmount: flightQuote.amount,
      flightCurrency: flightQuote.currency,
      hotelAmount: hotelQuote?.amount ?? null,
      hotelCurrency: hotelQuote?.currency ?? null,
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
