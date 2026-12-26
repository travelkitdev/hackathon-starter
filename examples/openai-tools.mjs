/**
 * Drop-in tool definitions for OpenAI, Anthropic, or Vercel AI SDK agents.
 * Wire these directly into your LLM tool-calling loop — zero provider API keys needed.
 *
 * Security model:
 * - Search tools propagate the host's per-run UUID `sessionId` and register verified supplier
 *   quotes directly into the host's `QuoteRegistry` (when provided in `hostContext`).
 * - `confirm_booking` accepts ONLY `quoteId` (plus optional display `summary`) from the LLM.
 *   It NEVER accepts `priceChanged`, `quotedAmount`, `currency`, or `provider` from model args;
 *   all quote totals, price-drift detection, and single-use human approvals live strictly inside
 *   `hostContext.quoteRegistry` and `hostContext.approvalNonce` / `hostContext.approval`.
 */
import { callMcpTool, createSessionId, searchMockFlights, searchMockHotels } from "../src/client.mjs";
import { QuoteRegistry, assertBookingConfirmation, registerSupplierQuote } from "../src/safety-gate.mjs";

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
      },
      required: ["origin", "destination", "departureDate"],
      additionalProperties: false,
    },
    execute: async (args, hostContext = {}) => {
      const sessionId = hostContext.sessionId || createSessionId();
      const response = await searchMockFlights({
        origin: args.origin,
        destination: args.destination,
        departureDate: args.departureDate,
        sessionId,
        fetchImpl: hostContext.fetchImpl,
      });
      if (hostContext.quoteRegistry instanceof QuoteRegistry) {
        for (const offer of response?.data?.offers ?? []) {
          if (offer?.id && offer?.total_amount && offer?.total_currency) {
            registerSupplierQuote(hostContext.quoteRegistry, {
              quoteId: offer.id,
              provider: "duffel",
              amount: offer.total_amount,
              currency: offer.total_currency,
              expiresAt: offer.expires_at,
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
      },
      required: ["checkin", "checkout"],
      additionalProperties: false,
    },
    execute: async (args, hostContext = {}) => {
      const sessionId = hostContext.sessionId || createSessionId();
      const response = await searchMockHotels({
        propertyId: args.propertyId,
        checkin: args.checkin,
        checkout: args.checkout,
        sessionId,
        fetchImpl: hostContext.fetchImpl,
      });
      if (hostContext.quoteRegistry instanceof QuoteRegistry && Array.isArray(response)) {
        for (const prop of response) {
          const rate = prop?.rooms?.[0]?.rates?.[0];
          const reqCur =
            rate?.occupancy_pricing?.["2"]?.totals?.inclusive?.request_currency ??
            rate?.occupancy_pricing?.["1"]?.totals?.inclusive?.request_currency;
          if (prop?.property_id && reqCur?.value && reqCur?.currency) {
            registerSupplierQuote(hostContext.quoteRegistry, {
              quoteId: `expedia:${prop.property_id}`,
              provider: "expedia-rapid",
              amount: reqCur.value,
              currency: reqCur.currency,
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
      "Confirm a previously quoted synthetic booking by `quoteId`. Pricing, price-drift detection, and single-use human confirmation are verified strictly by the host's QuoteRegistry — the model cannot override amounts or bypass price-change reconfirmation.",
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
     * `confirmedByHuman`) are completely ignored.
     */
    execute: async (args, hostContext = {}) =>
      assertBookingConfirmation({
        action: "confirm_booking",
        quoteId: args.quoteId,
        quoteRegistry: hostContext.quoteRegistry,
        approvalNonce: hostContext.approvalNonce,
        approval: hostContext.approval,
      }),
  },
];
