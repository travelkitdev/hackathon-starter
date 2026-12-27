/**
 * 5-Minute Zero-Key Agentic Travel Demo
 *
 * Run:
 *   npm start                                       # Happy-path flight + hotel + MCP utility + safety gate
 *   npm run start:price-change                      # Triggers +12% price-changed fixture (property_id=99001)
 *   npm run start:offline                           # Explicit offline fixture mode (no network required)
 *   node src/demo.mjs --confirm                     # Explicitly approves booking confirmation gate
 *   node src/demo.mjs --scenario=price-changed --confirm --reconfirm-price-change
 */
import { pathToFileURL } from "node:url";
import { loadEnvFile } from "./env.mjs";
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
  assertOfferBookable,
  decimalAmountsEqual,
  invalidateSupplierQuote,
  recordHumanApproval,
  registerSupplierQuote,
} from "./safety-gate.mjs";

loadEnvFile();

function isTruthyEnv(value) {
  if (typeof value !== "string") return false;
  const norm = value.trim().toLowerCase();
  return norm === "1" || norm === "true" || norm === "yes" || norm === "on";
}

function minExpiryMs(...values) {
  let earliest = null;
  for (const val of values) {
    if (typeof val === "number" && Number.isFinite(val)) {
      earliest = earliest === null ? val : Math.min(earliest, val);
    }
  }
  return earliest;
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

function extractOccupancyPricingEntry(rateOrPriceCheck, occupancy = "2") {
  const pricing = rateOrPriceCheck?.occupancy_pricing;
  if (!pricing || typeof pricing !== "object") return null;
  const occ = pricing[String(occupancy)] ?? Object.values(pricing)[0];
  if (!occ || typeof occ !== "object") return null;
  const totalCur =
    occ?.totals?.inclusive?.request_currency ?? occ?.totals?.inclusive?.billable_currency;
  const total =
    totalCur &&
    (typeof totalCur.value === "string" || typeof totalCur.value === "number") &&
    typeof totalCur.currency === "string" &&
    String(totalCur.value).trim() !== "" &&
    totalCur.currency.trim() !== ""
      ? { amount: String(totalCur.value).trim(), currency: totalCur.currency.trim() }
      : null;
  return { occ, total };
}

function extractExpediaTotal(propertyOrPriceCheck, occupancy = "2") {
  const direct = extractOccupancyPricingEntry(propertyOrPriceCheck, occupancy);
  if (direct?.total) return direct.total;
  const nested = extractOccupancyPricingEntry(propertyOrPriceCheck?.rooms?.[0]?.rates?.[0], occupancy);
  return nested?.total ?? null;
}

function extractRatePriceCheckHref(rate, nowMs) {
  if (!rate?.bed_groups || typeof rate.bed_groups !== "object") return null;
  for (const bedGroup of Object.values(rate.bed_groups)) {
    if (!bedGroup || typeof bedGroup !== "object") continue;
    try {
      assertOfferBookable(bedGroup, { label: "Hotel bed group", nowMs });
    } catch {
      continue;
    }
    if (bedGroup?.links?.price_check?.href) {
      return bedGroup.links.price_check.href;
    }
  }
  return null;
}

/**
 * Selects the first genuinely bookable, non-expired, validly priced flight offer from
 * a Duffel search response. Never fabricates a fallback price when the supplier returns
 * 0 offers or only expired/unavailable offers.
 */
function selectBookableFlightOffer(flightRes, { origin, destination, departureDate, nowMs }) {
  const offers = flightRes?.data?.offers;
  if (!Array.isArray(offers) || offers.length === 0) {
    throw new BookingSafetyError(
      "NO_BOOKABLE_OFFERS",
      `No bookable flight offers returned by Duffel for ${origin} -> ${destination} on ${departureDate}; refusing to fabricate a fallback flight quote.`,
    );
  }

  let expiredError = null;
  let unavailableError = null;
  let invalidError = null;

  for (let idx = 0; idx < offers.length; idx += 1) {
    const offer = offers[idx];
    const offerLabel = `Flight offer '${String(offer?.id ?? idx)}'`;

    let offerExpiryMs = null;
    try {
      const validated = assertOfferBookable(offer, { label: offerLabel, nowMs });
      offerExpiryMs = validated.expiresAtMs;
      if (Array.isArray(offer.slices)) {
        for (let sIdx = 0; sIdx < offer.slices.length; sIdx += 1) {
          const slice = offer.slices[sIdx];
          if (slice && typeof slice === "object") {
            const sliceRes = assertOfferBookable(slice, {
              label: `${offerLabel} slice[${sIdx}]`,
              nowMs,
            });
            offerExpiryMs = minExpiryMs(offerExpiryMs, sliceRes.expiresAtMs);
            if (Array.isArray(slice.segments)) {
              for (let segIdx = 0; segIdx < slice.segments.length; segIdx += 1) {
                const seg = slice.segments[segIdx];
                if (seg && typeof seg === "object") {
                  const segRes = assertOfferBookable(seg, {
                    label: `${offerLabel} slice[${sIdx}].segment[${segIdx}]`,
                    nowMs,
                  });
                  offerExpiryMs = minExpiryMs(offerExpiryMs, segRes.expiresAtMs);
                }
              }
            }
          }
        }
      }
    } catch (err) {
      if (err instanceof BookingSafetyError) {
        if (err.code === "QUOTE_EXPIRED" && !expiredError) expiredError = err;
        else if (err.code === "OFFER_UNAVAILABLE" && !unavailableError) unavailableError = err;
        else if (!invalidError) invalidError = err;
        continue;
      }
      throw err;
    }

    const offerId = typeof offer.id === "string" ? offer.id.trim() : "";
    const amountRaw =
      typeof offer.total_amount === "number" || typeof offer.total_amount === "string"
        ? String(offer.total_amount).trim()
        : "";
    const currencyRaw = typeof offer.total_currency === "string" ? offer.total_currency.trim() : "";

    if (!offerId || !amountRaw || !currencyRaw) {
      if (!invalidError) {
        invalidError = new BookingSafetyError(
          "INVALID_QUOTE",
          `${offerLabel} is missing required id, total_amount, or total_currency; refusing to fabricate fallback pricing.`,
        );
      }
      continue;
    }

    return {
      offer,
      offerId,
      amount: amountRaw,
      currency: currencyRaw,
      expiresAtMs: offerExpiryMs,
    };
  }

  throw (
    expiredError ??
    unavailableError ??
    invalidError ??
    new BookingSafetyError(
      "NO_BOOKABLE_OFFERS",
      `No bookable flight offers returned by Duffel for ${origin} -> ${destination} on ${departureDate}.`,
    )
  );
}

/**
 * Selects the first genuinely bookable, non-expired hotel room & rate with valid inclusive
 * pricing from an Expedia Rapid availability response. Fails closed with `BookingSafetyError`
 * when properties/rooms/rates are `sold_out`, unavailable, zero-inventory, expired, or unpriced.
 */
function selectBookableHotelOffer(hotels, { propertyId, occupancy, nowMs }) {
  if (!Array.isArray(hotels) || hotels.length === 0) {
    throw new BookingSafetyError(
      "OFFER_UNAVAILABLE",
      `Hotel availability returned no bookable properties for property '${propertyId}'.`,
    );
  }

  let unavailableError = null;
  let expiredError = null;
  let invalidError = null;

  for (let pIdx = 0; pIdx < hotels.length; pIdx += 1) {
    const property = hotels[pIdx];
    const propId = String(property?.property_id ?? propertyId);
    const propLabel = `Hotel property '${propId}'`;

    let propExpiryMs = null;
    try {
      propExpiryMs = assertOfferBookable(property, { label: propLabel, nowMs }).expiresAtMs;
    } catch (err) {
      if (err instanceof BookingSafetyError) {
        if (err.code === "QUOTE_EXPIRED" && !expiredError) expiredError = err;
        else if (err.code === "OFFER_UNAVAILABLE" && !unavailableError) unavailableError = err;
        else if (!invalidError) invalidError = err;
        continue;
      }
      throw err;
    }

    const rooms = property?.rooms;
    if (!Array.isArray(rooms) || rooms.length === 0) {
      if (!unavailableError) {
        unavailableError = new BookingSafetyError(
          "OFFER_UNAVAILABLE",
          `${propLabel} returned no available rooms.`,
        );
      }
      continue;
    }

    for (let rIdx = 0; rIdx < rooms.length; rIdx += 1) {
      const room = rooms[rIdx];
      const roomLabel = `${propLabel} room '${String(room?.id ?? rIdx)}'`;

      let roomExpiryMs = null;
      try {
        roomExpiryMs = assertOfferBookable(room, { label: roomLabel, nowMs }).expiresAtMs;
      } catch (err) {
        if (err instanceof BookingSafetyError) {
          if (err.code === "QUOTE_EXPIRED" && !expiredError) expiredError = err;
          else if (err.code === "OFFER_UNAVAILABLE" && !unavailableError) unavailableError = err;
          else if (!invalidError) invalidError = err;
          continue;
        }
        throw err;
      }

      const rates = room?.rates;
      if (!Array.isArray(rates) || rates.length === 0) {
        if (!unavailableError) {
          unavailableError = new BookingSafetyError(
            "OFFER_UNAVAILABLE",
            `${roomLabel} has no available rates.`,
          );
        }
        continue;
      }

      for (let rtIdx = 0; rtIdx < rates.length; rtIdx += 1) {
        const rate = rates[rtIdx];
        const rateLabel = `${roomLabel} rate '${String(rate?.id ?? rtIdx)}'`;

        let rateExpiryMs = null;
        try {
          rateExpiryMs = assertOfferBookable(rate, { label: rateLabel, nowMs }).expiresAtMs;
        } catch (err) {
          if (err instanceof BookingSafetyError) {
            if (err.code === "QUOTE_EXPIRED" && !expiredError) expiredError = err;
            else if (err.code === "OFFER_UNAVAILABLE" && !unavailableError) unavailableError = err;
            else if (!invalidError) invalidError = err;
            continue;
          }
          throw err;
        }

        const occEntry = extractOccupancyPricingEntry(rate, occupancy);
        let occExpiryMs = null;
        if (occEntry?.occ) {
          try {
            occExpiryMs = assertOfferBookable(occEntry.occ, {
              label: `${rateLabel} occupancy '${occupancy}'`,
              nowMs,
            }).expiresAtMs;
          } catch (err) {
            if (err instanceof BookingSafetyError) {
              if (err.code === "QUOTE_EXPIRED" && !expiredError) expiredError = err;
              else if (err.code === "OFFER_UNAVAILABLE" && !unavailableError) unavailableError = err;
              else if (!invalidError) invalidError = err;
              continue;
            }
            throw err;
          }
        }

        if (!occEntry?.total) {
          if (!invalidError) {
            invalidError = new BookingSafetyError(
              "INVALID_QUOTE",
              `${propLabel} returned no parseable inclusive total; refusing to silently omit hotel pricing.`,
            );
          }
          continue;
        }

        return {
          property,
          propertyId: propId,
          room,
          rate,
          total: occEntry.total,
          priceCheckHref: extractRatePriceCheckHref(rate, nowMs),
          expiresAtMs: minExpiryMs(propExpiryMs, roomExpiryMs, rateExpiryMs, occExpiryMs),
        };
      }
    }
  }

  throw (
    unavailableError ??
    expiredError ??
    invalidError ??
    new BookingSafetyError(
      "OFFER_UNAVAILABLE",
      `Hotel property '${propertyId}' has no bookable rooms or rates.`,
    )
  );
}

/**
 * Explicit offline synthetic fixture transport used ONLY when `--offline` / `OFFLINE=1` /
 * `opts.offline: true` is configured. Never used as a silent fallback for live supplier
 * errors, empty offer arrays, `sold_out` rooms, or expired offers.
 */
export function createOfflineDemoFetch({ scenario = "happy-path", nowMs = Date.now() } = {}) {
  const offerExpiresAt = new Date(nowMs + 15 * 60_000).toISOString();
  return async (url, init = {}) => {
    const target = String(url);
    if (target.includes("/mcp")) {
      const body = JSON.parse(init.body);
      const name = body.params?.name;
      if (name === "airport_distance") {
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            structuredContent: {
              from: body.params?.arguments?.from ?? "LHR",
              to: body.params?.arguments?.to ?? "IST",
              greatCircleKm: 2488.3,
              offlineFixture: true,
            },
          },
        });
      }
      if (name === "decode_acriss") {
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            structuredContent: {
              code: body.params?.arguments?.code ?? "CDAR",
              category: "Compact",
              transmission: "Automatic",
              offlineFixture: true,
            },
          },
        });
      }
      if (name === "itinerary_to_ics") {
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            structuredContent: {
              ics: "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//TravelKit//Offline Demo//EN\r\nEND:VCALENDAR",
            },
          },
        });
      }
      throw new Error(`Unsupported offline MCP tool: ${String(name)}`);
    }

    if (target.includes("/duffel/air/offer_requests")) {
      const req = JSON.parse(init.body)?.data ?? {};
      return Response.json(
        {
          data: {
            id: "orq_offline_demo",
            offers: [
              {
                id: "off_offline_demo_1",
                status: "available",
                expires_at: offerExpiresAt,
                total_amount: "215.00",
                total_currency: "EUR",
                cabin_class: req.cabin_class ?? "economy",
                passengers: req.passengers ?? [{ type: "adult" }],
                slices: req.slices ?? [],
              },
            ],
          },
        },
        { status: 201 },
      );
    }

    if (target.includes("/expedia-rapid/v3/properties/availability")) {
      const u = new URL(target);
      const propId = u.searchParams.get("property_id") || "10001";
      const occ = u.searchParams.get("occupancy") || "2";
      const currency = u.searchParams.get("currency") || "EUR";
      return Response.json(
        [
          {
            property_id: propId,
            status: "available",
            rooms: [
              {
                id: "room_offline_std",
                status: "available",
                rates: [
                  {
                    id: "rate_offline_flex",
                    status: "available",
                    available_rooms: 4,
                    expires_at: offerExpiresAt,
                    occupancy_pricing: {
                      [occ]: {
                        totals: {
                          inclusive: {
                            request_currency: { value: "300.00", currency },
                          },
                        },
                      },
                    },
                    bed_groups: {
                      bg1: {
                        links: {
                          price_check: {
                            href: `/v3/properties/${propId}/price-check?currency=${encodeURIComponent(currency)}&occupancy=${encodeURIComponent(occ)}`,
                          },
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
      const u = new URL(target);
      const currency = u.searchParams.get("currency") || "EUR";
      const occ = u.searchParams.get("occupancy") || "2";
      const isPriceChanged = scenario === "price-changed" || target.includes("/99001/");
      return Response.json(
        isPriceChanged
          ? {
              status: "price_changed",
              expires_at: offerExpiresAt,
              occupancy_pricing: {
                [occ]: {
                  totals: {
                    inclusive: {
                      request_currency: { value: "336.00", currency },
                    },
                  },
                },
              },
            }
          : { status: "matched", expires_at: offerExpiresAt },
        { status: 200 },
      );
    }

    throw new Error(`Unexpected offline fixture URL: ${target}`);
  };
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

  const tripExpiresAt = hotelQuote
    ? Math.min(flightQuote.expiresAt, hotelQuote.expiresAt)
    : flightQuote.expiresAt;

  // Pass components directly without collapsing mixed currencies into a single scalar total.
  // QuoteRegistry derives exact single-currency or per-currency totals, clamps TTL to never
  // exceed any component supplier expiry, and binds everything in snapshotDigest.
  return registerSupplierQuote(quoteRegistry, {
    quoteId: tripQuoteId,
    provider: hotelQuote
      ? "duffel + expedia-rapid (mock.travelkit.dev)"
      : "duffel (mock.travelkit.dev)",
    expiresAt: tripExpiresAt,
    itinerary,
    components,
  });
}

export async function runTravelAgentDemo(opts = {}) {
  const scenario = opts.scenario || "happy-path";
  const confirmedByHuman = Boolean(opts.confirmedByHuman);
  const reconfirmedAfterPriceChange = Boolean(opts.reconfirmedAfterPriceChange);
  const sessionId = opts.sessionId || createSessionId();
  const origin = opts.origin || "LHR";
  const destination = opts.destination || "IST";
  const quoteRegistry = opts.quoteRegistry || new QuoteRegistry();
  const nowDate = new Date(quoteRegistry.now());
  const departureDate = opts.departureDate || futureDateIso(30, nowDate);
  const checkoutDate = opts.checkoutDate || futureDateIso(32, nowDate);
  const passengers = Array.isArray(opts.passengers) && opts.passengers.length > 0 ? opts.passengers : [{ type: "adult" }];
  const cabinClass = opts.cabinClass || "economy";
  const occupancy = String(opts.occupancy ?? "2");
  const hotelCurrency = opts.hotelCurrency || "EUR";

  // Explicit offline fixture mode is ONLY activated when explicitly requested via `opts.offline`
  // or `OFFLINE=1` (when no custom `fetchImpl` was provided). Never fall back to offline fixtures
  // when a live/mock supplier returns 0 offers, sold-out rooms, or expired offers.
  const offlineMode =
    opts.offline !== undefined
      ? Boolean(opts.offline)
      : !opts.fetchImpl && isTruthyEnv(process.env.OFFLINE);
  const fetchImpl =
    opts.fetchImpl || (offlineMode ? createOfflineDemoFetch({ scenario, nowMs: quoteRegistry.now() }) : fetch);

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

  // 2. Keyless Duffel Air v2 flight search (synthetic sandbox) — fail closed on 0/expired/invalid offers
  const flightRes = await searchMockFlights({
    origin,
    destination,
    departureDate,
    passengers,
    cabinClass,
    sessionId,
    fetchImpl,
  });
  const offers = Array.isArray(flightRes?.data?.offers) ? flightRes.data.offers : [];
  const selectedFlight = selectBookableFlightOffer(flightRes, {
    origin,
    destination,
    departureDate,
    nowMs: quoteRegistry.now(),
  });
  const cheapestOffer = selectedFlight.offer;
  const flightAmount = selectedFlight.amount;
  const flightCurrency = selectedFlight.currency;
  const flightPassengerCount =
    Array.isArray(cheapestOffer?.passengers) && cheapestOffer.passengers.length > 0
      ? cheapestOffer.passengers.length
      : passengers.length;

  // 3. Keyless Expedia Rapid v3 hotel search (strict EAN SHA-512 signing) — fail closed on sold_out/unavailable/expired rooms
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
  const selectedHotel = selectBookableHotelOffer(hotels, {
    propertyId,
    occupancy,
    nowMs: quoteRegistry.now(),
  });
  const firstProperty = selectedHotel.property;
  const resolvedPropertyId = selectedHotel.propertyId;
  const hotelInitialTotal = selectedHotel.total;
  const priceCheckHref = selectedHotel.priceCheckHref;

  // Register host-verified quotes directly from supplier API responses (never from LLM args),
  // strictly scoped and bound to exact itinerary details (routes, dates, property, passenger/guest counts)
  // and clamped to supplier expiry timestamps.
  const flightQuoteId = `flight:${selectedFlight.offerId}:${origin}-${destination}:${departureDate}:p${flightPassengerCount}`;
  let flightQuote = registerSupplierQuote(quoteRegistry, {
    quoteId: flightQuoteId,
    provider: "duffel (mock.travelkit.dev)",
    amount: flightAmount,
    currency: flightCurrency,
    expiresAt: selectedFlight.expiresAtMs ?? cheapestOffer?.expires_at,
    itinerary: {
      kind: "flight",
      offerId: selectedFlight.offerId,
      origin,
      destination,
      departureDate,
      passengers: flightPassengerCount,
      cabinClass: cheapestOffer?.cabin_class ?? cabinClass,
    },
  });

  const hotelRoomId = selectedHotel.room?.id ? String(selectedHotel.room.id) : null;
  const hotelRateId = selectedHotel.rate?.id ? String(selectedHotel.rate.id) : null;
  const hotelQuoteId = `hotel:${resolvedPropertyId}:${departureDate}:${checkoutDate}:occ${occupancy}`;
  let hotelQuote = registerSupplierQuote(quoteRegistry, {
    quoteId: hotelQuoteId,
    provider: "expedia-rapid (mock.travelkit.dev)",
    amount: hotelInitialTotal.amount,
    currency: hotelInitialTotal.currency,
    expiresAt: selectedHotel.expiresAtMs ?? undefined,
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

  const tripQuoteId = `trip:${flightQuote.quoteId}+${hotelQuote.quoteId}`;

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
          expectedSnapshotDigest: tripQuote.snapshotDigest,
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
    const recheckNowMs = quoteRegistry.now();
    let priceCheckExpiryMs = null;
    try {
      const checked = assertOfferBookable(priceCheck, {
        label: `Hotel price_check for property '${resolvedPropertyId}'`,
        nowMs: recheckNowMs,
      });
      priceCheckExpiryMs = checked.expiresAtMs;
      const recheckOccEntry = extractOccupancyPricingEntry(priceCheck, occupancy);
      if (recheckOccEntry?.occ) {
        const occChecked = assertOfferBookable(recheckOccEntry.occ, {
          label: `Hotel price_check occupancy '${occupancy}' for property '${resolvedPropertyId}'`,
          nowMs: recheckNowMs,
        });
        priceCheckExpiryMs = minExpiryMs(priceCheckExpiryMs, occChecked.expiresAtMs);
      }
    } catch (err) {
      if (err instanceof BookingSafetyError) {
        invalidateSupplierQuote(quoteRegistry, hotelQuoteId, {
          code: err.code,
          reason: err.message,
        });
        invalidateSupplierQuote(quoteRegistry, tripQuoteId, {
          code: err.code,
          reason: err.message,
        });
      }
      throw err;
    }

    const recheckedHotelTotal = extractExpediaTotal(priceCheck, occupancy);
    const hotelTotalChanged =
      recheckedHotelTotal &&
      (!decimalAmountsEqual(hotelQuote.amount, recheckedHotelTotal.amount) ||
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
        expiresAt: minExpiryMs(hotelQuote.expiresAt, priceCheckExpiryMs) ?? hotelQuote.expiresAt,
        itinerary: hotelQuote.itinerary,
      });
      tripQuote = registerTripQuote(quoteRegistry, {
        tripQuoteId,
        flightQuote,
        hotelQuote,
        departureDate,
        checkoutDate,
      });
    } else if (priceCheckExpiryMs !== null && priceCheckExpiryMs < hotelQuote.expiresAt) {
      hotelQuote = registerSupplierQuote(quoteRegistry, {
        quoteId: hotelQuoteId,
        provider: "expedia-rapid (mock.travelkit.dev)",
        amount: hotelQuote.amount,
        currency: hotelQuote.currency,
        expiresAt: priceCheckExpiryMs,
        itinerary: hotelQuote.itinerary,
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
    // Fallback when mocked availability omits HATEOAS price_check link:
    // host registers the deterministic +12% supplier re-quote snapshot into QuoteRegistry.
    hotelQuote = registerSupplierQuote(quoteRegistry, {
      quoteId: hotelQuoteId,
      provider: "expedia-rapid (mock.travelkit.dev)",
      amount: increaseDecimalByPercent(hotelQuote.amount, 12),
      currency: hotelQuote.currency,
      expiresAt: hotelQuote.expiresAt,
      itinerary: hotelQuote.itinerary,
    });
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
      expectedSnapshotDigest: tripQuote.snapshotDigest,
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
    offlineMode,
    sessionId,
    distance,
    acriss,
    flightCount: offers.length,
    cheapestOfferId: selectedFlight.offerId,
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
      expiresAtIso: tripQuote.expiresAtIso,
      snapshotDigest: tripQuote.snapshotDigest,
      itinerary: tripQuote.itinerary,
      flightAmount: flightQuote.amount,
      flightCurrency: flightQuote.currency,
      hotelAmount: hotelQuote.amount,
      hotelCurrency: hotelQuote.currency,
    },
    gateOutcome,
    icsPreview: typeof ics?.ics === "string" ? ics.ics.slice(0, 140) : JSON.stringify(ics).slice(0, 140),
  };
}

// Run when invoked directly via CLI (`node src/demo.mjs`)
const isDirectRun =
  process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;

if (isDirectRun) {
  loadEnvFile();
  const args = process.argv.slice(2);
  const scenarioArg = args.find((a) => a.startsWith("--scenario="));
  const scenario = scenarioArg ? scenarioArg.split("=")[1] : "happy-path";
  const confirmedByHuman = args.includes("--confirm");
  const reconfirmedAfterPriceChange = args.includes("--reconfirm-price-change");
  const offline = args.includes("--offline") ? true : undefined;

  console.log("TravelKit.dev Hackathon Starter — Zero-Key Travel Agent Demo");
  console.log(
    `Scenario: ${scenario} | Human confirmed: ${confirmedByHuman}${offline || isTruthyEnv(process.env.OFFLINE) ? " | Mode: offline fixtures" : ""}\n`,
  );

  runTravelAgentDemo({ scenario, confirmedByHuman, reconfirmedAfterPriceChange, offline })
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
      if (err instanceof TypeError && /fetch failed/i.test(err.message)) {
        console.error("Tip: re-run with `--offline` or `OFFLINE=1` to use built-in synthetic fixtures without network access.");
      }
      process.exit(1);
    });
}
