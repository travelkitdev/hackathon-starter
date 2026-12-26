/**
 * Drop-in tool definitions for OpenAI, Anthropic, or Vercel AI SDK agents.
 * Wire these directly into your LLM tool-calling loop — zero provider API keys needed.
 *
 * Security model:
 * - Search tools propagate the host's per-run UUID `sessionId` and register verified supplier
 *   quotes — including exact itinerary details (routes, dates, property, occupancy/passengers) —
 *   directly into the host's `QuoteRegistry` (when provided in `hostContext`).
 * - `confirm_booking` accepts ONLY `quoteId` (plus optional display `summary`) from the LLM.
 *   It NEVER accepts `priceChanged`, `quotedAmount`, `currency`, `provider`, or `itinerary`
 *   overrides from model args; all quote totals, itinerary snapshot digests, price-drift
 *   detection, and single-use human approvals live strictly inside `hostContext`.
 */
import { callMcpTool, createSessionId, searchMockFlights, searchMockHotels } from "../src/client.mjs";
import { QuoteRegistry, assertBookingConfirmation, registerSupplierQuote } from "../src/safety-gate.mjs";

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

/**
 * Builds an itinerary-scoped hotel quote ID so searches for distinct stay dates or occupancies
 * on the same property never collide or share approval bindings.
 */
export function buildHotelQuoteId({ propertyId, checkin, checkout, occupancy = "2" }) {
  return `expedia:${String(propertyId)}:${String(checkin)}:${String(checkout)}:occ${String(occupancy)}`;
}

export const TRAVEL_AGENT_TOOLS = [
  {
    name: "airport_distance",
    description: "Calculate great-circle distance and EU261 compensation band between two IATA airports.",
    parameters: {
      type: "object",
      properties: {
        from: { type: "string", description: "Origin 3-letter IATA code (e.g. LHR)" },
        to: { type: "string", description: "Destination 3-letter IATA code (e.g. IST)" },
      },
      required: ["from", "to"],
      additionalProperties: false,
    },
    execute: (args, hostContext = {}) =>
      callMcpTool({
        toolName: "airport_distance",
        args,
        fetchImpl: hostContext.fetchImpl,
      }),
  },
  {
    name: "search_flights_mock",
    description: "Search synthetic NDC flight offers on mock.travelkit.dev/duffel (no API key required).",
    parameters: {
      type: "object",
      properties: {
        origin: { type: "string" },
        destination: { type: "string" },
        departureDate: { type: "string", description: "YYYY-MM-DD" },
        passengers: { type: "integer", minimum: 1, description: "Number of adult passengers (default 1)" },
        cabinClass: { type: "string", description: "Cabin class (default economy)" },
      },
      required: ["origin", "destination", "departureDate"],
      additionalProperties: false,
    },
    execute: async (args, hostContext = {}) => {
      const sessionId = hostContext.sessionId || createSessionId();
      const requestedPassengerCount =
        Number.isInteger(args.passengers) && args.passengers > 0 ? args.passengers : 1;
      const requestedPassengers = Array.from({ length: requestedPassengerCount }, () => ({ type: "adult" }));
      const cabinClass = typeof args.cabinClass === "string" && args.cabinClass.trim() ? args.cabinClass.trim() : "economy";

      const response = await searchMockFlights({
        origin: args.origin,
        destination: args.destination,
        departureDate: args.departureDate,
        passengers: requestedPassengers,
        cabinClass,
        sessionId,
        fetchImpl: hostContext.fetchImpl,
      });
      if (hostContext.quoteRegistry instanceof QuoteRegistry) {
        for (const offer of response?.data?.offers ?? []) {
          if (offer?.id && offer?.total_amount && offer?.total_currency) {
            const slices = Array.isArray(offer.slices) && offer.slices.length > 0
              ? offer.slices.map((s) => ({
                  origin: s?.origin?.iata_code ?? s?.origin ?? args.origin,
                  destination: s?.destination?.iata_code ?? s?.destination ?? args.destination,
                  departureDate:
                    s?.segments?.[0]?.departing_at?.slice(0, 10) ??
                    s?.departure_date ??
                    args.departureDate,
                  ...(s?.segments?.[0]?.departing_at ? { departingAt: s.segments[0].departing_at } : {}),
                  ...(s?.segments?.[s.segments.length - 1]?.arriving_at
                    ? { arrivingAt: s.segments[s.segments.length - 1].arriving_at }
                    : {}),
                }))
              : [
                  {
                    origin: args.origin,
                    destination: args.destination,
                    departureDate: args.departureDate,
                  },
                ];
            const passengerCount =
              Array.isArray(offer.passengers) && offer.passengers.length > 0
                ? offer.passengers.length
                : requestedPassengerCount;
            registerSupplierQuote(hostContext.quoteRegistry, {
              quoteId: offer.id,
              provider: "duffel",
              amount: offer.total_amount,
              currency: offer.total_currency,
              expiresAt: offer.expires_at,
              itinerary: {
                kind: "flight",
                offerId: offer.id,
                origin: slices[0]?.origin ?? args.origin,
                destination: slices[0]?.destination ?? args.destination,
                departureDate: slices[0]?.departureDate ?? args.departureDate,
                passengers: passengerCount,
                cabinClass: offer.cabin_class ?? cabinClass,
                slices,
              },
            });
          }
        }
      }
      return response;
    },
  },
  {
    name: "search_hotels_mock",
    description: "Search synthetic hotel availability on mock.travelkit.dev/expedia-rapid (EAN SHA-512 signed).",
    parameters: {
      type: "object",
      properties: {
        propertyId: { type: "string", description: "10001..10020 (or 99001 for price-changed)" },
        checkin: { type: "string", description: "YYYY-MM-DD" },
        checkout: { type: "string", description: "YYYY-MM-DD" },
        occupancy: { type: "string", description: "Expedia occupancy string (default '2')" },
        currency: { type: "string", description: "3-letter ISO 4217 currency code (default 'EUR')" },
      },
      required: ["checkin", "checkout"],
      additionalProperties: false,
    },
    execute: async (args, hostContext = {}) => {
      const sessionId = hostContext.sessionId || createSessionId();
      const occupancy = String(args.occupancy ?? "2");
      const currency = args.currency || "EUR";
      const response = await searchMockHotels({
        propertyId: args.propertyId,
        checkin: args.checkin,
        checkout: args.checkout,
        occupancy,
        currency,
        sessionId,
        fetchImpl: hostContext.fetchImpl,
      });
      if (hostContext.quoteRegistry instanceof QuoteRegistry && Array.isArray(response)) {
        for (const prop of response) {
          const room = prop?.rooms?.[0];
          const rate = room?.rates?.[0];
          const pricingMap = rate?.occupancy_pricing;
          const occPricing =
            pricingMap && typeof pricingMap === "object"
              ? pricingMap[occupancy] ?? Object.values(pricingMap)[0]
              : null;
          const totalCur =
            occPricing?.totals?.inclusive?.request_currency ??
            occPricing?.totals?.inclusive?.billable_currency;
          if (prop?.property_id && totalCur?.value !== undefined && totalCur?.currency) {
            const quoteId = buildHotelQuoteId({
              propertyId: prop.property_id,
              checkin: args.checkin,
              checkout: args.checkout,
              occupancy,
            });
            registerSupplierQuote(hostContext.quoteRegistry, {
              quoteId,
              provider: "expedia-rapid",
              amount: totalCur.value,
              currency: totalCur.currency,
              itinerary: {
                kind: "hotel",
                propertyId: String(prop.property_id),
                checkin: args.checkin,
                checkout: args.checkout,
                occupancy,
                guests: parseOccupancyGuestCount(occupancy),
                ...(room?.id ? { roomId: String(room.id) } : {}),
                ...(rate?.id ? { rateId: String(rate.id) } : {}),
              },
            });
          }
        }
      }
      return response;
    },
  },
  {
    name: "confirm_booking",
    description:
      "Confirm a previously quoted synthetic booking by `quoteId`. Pricing, itinerary snapshot binding, price-drift detection, and single-use human confirmation are verified strictly by the host's QuoteRegistry — the model cannot override amounts, dates, or bypass reconfirmation.",
    parameters: {
      type: "object",
      properties: {
        quoteId: {
          type: "string",
          description: "Exact quoteId registered by the host from a prior supplier search/re-quote.",
        },
        summary: {
          type: "string",
          description: "Optional human-readable display summary for logging only (ignored by safety verification).",
        },
      },
      required: ["quoteId"],
      additionalProperties: false,
    },
    /**
     * `hostContext` MUST come from the host application UI/CLI after displaying the host-stored
     * quote and obtaining explicit user confirmation — NEVER from model-generated `args`.
     * Any extra model-supplied properties (e.g., `priceChanged: false`, `quotedAmount`, `provider`,
     * `confirmedByHuman`, `itinerary`) are completely ignored.
     */
    execute: async (args, hostContext = {}) =>
      assertBookingConfirmation({
        action: "confirm_booking",
        quoteId: args.quoteId,
        quoteRegistry: hostContext.quoteRegistry,
        approvalNonce: hostContext.approvalNonce,
        approval: hostContext.approval,
        expectedProvider: hostContext.expectedProvider,
        expectedAmount: hostContext.expectedAmount,
        expectedCurrency: hostContext.expectedCurrency,
        expectedTotals: hostContext.expectedTotals,
        expectedItinerary: hostContext.expectedItinerary,
        expectedSnapshotDigest: hostContext.expectedSnapshotDigest,
      }),
  },
];
