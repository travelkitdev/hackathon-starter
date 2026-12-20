/**
 * Drop-in tool definitions for OpenAI, Anthropic, or Vercel AI SDK agents.
 * Wire these directly into your LLM tool-calling loop — zero provider API keys needed.
 */
import { callMcpTool, searchMockFlights, searchMockHotels } from "../src/client.mjs";
import { assertBookingConfirmation } from "../src/safety-gate.mjs";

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
    },
    execute: (args) => callMcpTool({ toolName: "airport_distance", args }),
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
    },
    execute: (args) => searchMockFlights(args),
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
    },
    execute: (args) => searchMockHotels(args),
  },
  {
    name: "book_trip_guarded",
    description: "Guarded synthetic booking action that enforces explicit human confirmation.",
    parameters: {
      type: "object",
      properties: {
        provider: { type: "string" },
        quotedAmount: { type: "number" },
        currency: { type: "string" },
        confirmedByHuman: { type: "boolean" },
        priceChanged: { type: "boolean" },
        reconfirmedAfterPriceChange: { type: "boolean" },
      },
      required: ["provider", "quotedAmount", "currency", "confirmedByHuman"],
    },
    execute: async (args) =>
      assertBookingConfirmation({
        action: "book_trip",
        ...args,
      }),
  },
];
