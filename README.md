# TravelKit.dev Hackathon Starter (Zero API Keys)

[![License: MIT](https://img.shields.io/badge/License-MIT-0f766e.svg)](./LICENSE)
[![Node.js >= 22](https://img.shields.io/badge/Node.js-%3E%3D22-339933.svg)](https://nodejs.org/)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-0f766e.svg)](./package.json)

Build a working **AI travel agent in under 5 minutes** with **zero provider signups, zero API keys, and zero npm dependencies** — powered by **[TravelKit.dev](https://travelkit.dev)** (open-source travel integration hub & contract-shaped mock sandboxes — **not a booking broker or OTA**).

Click **"Use this template"** on GitHub or clone and run immediately:

```bash
git clone https://github.com/travelkitdev/hackathon-starter.git
cd hackathon-starter
npm start
```

> **Requirements:** Node.js `>= 22.0.0` (uses native `fetch` and Web Crypto `crypto.subtle`). Works in GitHub Codespaces out of the box (`.devcontainer/`).

---

## What Runs Out of the Box (`npm start`)

1. **Deterministic Travel MCP Tools (`https://mcp.travelkit.dev/mcp`):** Calls `airport_distance` (`LHR -> IST`: `2488.3 km`) and `decode_acriss` (`CDAR`) over Streamable HTTP JSON-RPC — zero key required.
2. **Flight Search (`https://mock.travelkit.dev/duffel`):** Calls Duffel Air v2 mock sandbox with synthetic demo bearer token (`duffel_test_tk_demo`).
3. **Hotel Availability (`https://mock.travelkit.dev/expedia-rapid`):** Signs an exact Expedia Group Rapid v3 `EAN SHA-512` `Authorization` header using Web Crypto and queries property `10001`.
4. **Human-in-the-Loop (HITL) Booking Safety Gate (`src/safety-gate.mjs`):** Blocks autonomous bookings unless explicitly confirmed by a human (`--confirm`), and **automatically blocks again** if a supplier re-quote triggers a `+12%` price change (`npm run start:price-change` with `property_id=99001`).
5. **RFC 5545 Calendar Export (`itinerary_to_ics`):** Generates a downloadable `.ics` itinerary via TravelKit Itinerary MCP.

## Test Offline (Zero Network)

```bash
npm test
# Runs 18 unit & regression tests verifying EAN SHA-512 signing, SSE MCP parsing, timeouts/UUID sessions,
# .env loading, sold_out/expired/empty-offer fail-closed guards, mandatory snapshot-digest & currency-bound
# HITL safety gate (including €200 -> €900 pre-approval price jump rejection), and the full flow offline.

npm run start:offline
# Runs the demo end-to-end with explicit built-in offline synthetic fixtures (or set OFFLINE=1).
```

## Configuration (`.env`)

Copy [`.env.example`](./.env.example) to `.env` to override `TRAVELKIT_MCP_URL`, `TRAVELKIT_MOCK_URL`, or synthetic demo tokens. `src/demo.mjs`, `src/client.mjs`, and `examples/openai-tools.mjs` automatically load `.env` without overwriting environment variables already set in your shell.

## Connect Directly to Claude Code, Cursor, Codex, or OpenAI

- **Claude Code:**
  ```bash
  claude mcp add --transport http travelkit https://mcp.travelkit.dev/mcp
  claude mcp add --transport http travelkit-sandbox https://mcp.travelkit.dev/sandbox
  npx skills add travelkitdev/skills
  ```
- **Cursor / VS Code / Windsurf:** Copy [`examples/cursor-mcp.json`](./examples/cursor-mcp.json) into `.cursor/mcp.json`.
- **OpenAI / Anthropic / Vercel AI SDK:** Reuse the ready-made tool definitions in [`examples/openai-tools.mjs`](./examples/openai-tools.mjs).
- **Prefer 100% local offline mocks?** Run `npx @travelkit/mock-cli --port 4010` and set `TRAVELKIT_MOCK_URL=http://127.0.0.1:4010`.

## All 13 Keyless Travel Sandboxes Available

Swap or extend `src/client.mjs` with any of TravelKit's 13 contract-shaped sandboxes (all synthetic data only — never send real partner credentials):

- [Expedia Rapid v3](https://travelkit.dev/mock/expedia-rapid) · [Duffel Air v2](https://travelkit.dev/mock/duffel) · [Hotelbeds 1.0](https://travelkit.dev/mock/hotelbeds) · [Booking.com v3.3](https://travelkit.dev/mock/booking-com) · [GetYourGuide v1](https://travelkit.dev/mock/getyourguide) · [Apaleo PMS v1](https://travelkit.dev/mock/apaleo) · [Airwallex VCC v1](https://travelkit.dev/mock/airwallex) · [Rail Europe ERA v1](https://travelkit.dev/mock/rail-europe) · [Avis Budget Cars v2](https://travelkit.dev/mock/avis-budget) · [Amadeus Self-Service v2](https://travelkit.dev/mock/amadeus-self-service) · [OCTO v1](https://travelkit.dev/mock/octo) · [RateHawk ETG v3](https://travelkit.dev/mock/ratehawk) · [Airalo eSIM v2](https://travelkit.dev/mock/airalo)

Also grab the [Postman v2.1 Collection](https://travelkit.dev/postman/travelkit-catalog-and-mocks.postman_collection.json) or debug auth/webhook headers in [travelkit.dev/tools/webhook-signature](https://travelkit.dev/tools/webhook-signature).

## Safety & Non-Affiliation

All endpoints on `mock.travelkit.dev` and `mcp.travelkit.dev/sandbox` return **synthetic demo data only** and do not execute real bookings or payments. TravelKit.dev is independent and not affiliated with, sponsored by, or endorsed by any travel provider.
