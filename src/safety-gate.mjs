/**
 * Quote-bound Human-in-the-Loop (HITL) booking safety gate.
 *
 * TravelKit safety rules:
 *   1. Supplier quotes are registered exclusively by the host application from verified supplier
 *      API responses inside an immutable `QuoteRegistry` — never from LLM tool arguments.
 *   2. Explicit human approval binds cryptographically (via a single-use host nonce and SHA-256
 *      canonical snapshot digest) to the exact `{ quoteId, provider, totals, itinerary, components }`
 *      snapshot and expires automatically. Reusing an approval for different dates, routes,
 *      properties, or passenger/guest counts is rejected even when the price is identical.
 *   3. Multi-currency component quotes preserve exact per-currency totals and never silently drop
 *      components in a different currency. Attempting to collapse mixed-currency components into a
 *      single scalar total fails closed.
 *   4. `priceChanged` and `itineraryChanged` are computed deterministically from host-stored
 *      supplier quote snapshots. Any price, currency, or itinerary change automatically invalidates
 *      prior approvals and requires fresh human confirmation — an LLM passing `priceChanged: false`
 *      cannot bypass it.
 *   5. Approvals are strictly single-use: replaying a consumed approval nonce is rejected.
 */

import { createHash, randomUUID } from "node:crypto";

const ISO_CURRENCY_RE = /^[A-Z]{3}$/;
const NON_NEGATIVE_DECIMAL_RE = /^(0|[1-9]\d*)(\.\d+)?$/;

export class BookingSafetyError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "BookingSafetyError";
    this.code = code;
  }
}

function parseNonNegativeDecimal(value, fieldName = "amount") {
  let raw;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value < 0) {
      throw new BookingSafetyError(
        "INVALID_AMOUNT",
        `Invalid ${fieldName}: expected a finite non-negative number or decimal string.`,
      );
    }
    raw = Object.is(value, -0) ? "0" : String(value);
  } else if (typeof value === "string") {
    raw = value.trim();
  } else {
    throw new BookingSafetyError(
      "INVALID_AMOUNT",
      `Invalid ${fieldName}: expected a non-negative decimal string or finite number.`,
    );
  }

  if (!NON_NEGATIVE_DECIMAL_RE.test(raw)) {
    throw new BookingSafetyError(
      "INVALID_AMOUNT",
      `Invalid ${fieldName} '${raw}': must be a non-negative base-10 decimal.`,
    );
  }
  const [intPart, fracPart = ""] = raw.split(".");
  return { raw, intPart, fracPart };
}

function canonicalizeDecimal(value, fieldName = "amount") {
  const { intPart, fracPart } = parseNonNegativeDecimal(value, fieldName);
  const trimmedFrac = fracPart.replace(/0+$/, "");
  return trimmedFrac ? `${intPart}.${trimmedFrac}` : intPart;
}

export function decimalAmountsEqual(a, b) {
  const pa = parseNonNegativeDecimal(a);
  const pb = parseNonNegativeDecimal(b);
  const scale = Math.max(pa.fracPart.length, pb.fracPart.length);
  const na = BigInt(pa.intPart + pa.fracPart.padEnd(scale, "0"));
  const nb = BigInt(pb.intPart + pb.fracPart.padEnd(scale, "0"));
  return na === nb;
}

function sumParsedDecimals(parsedItems) {
  const scale = parsedItems.reduce((max, item) => Math.max(max, item.fracPart.length), 0);
  let sum = 0n;
  for (const item of parsedItems) {
    sum += BigInt(item.intPart + item.fracPart.padEnd(scale, "0"));
  }
  if (scale === 0) return sum.toString();
  const digits = sum.toString().padStart(scale + 1, "0");
  return `${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
}

function validateCurrency(currency, fieldName = "currency", errorCode = "INVALID_QUOTE") {
  if (typeof currency !== "string" || !ISO_CURRENCY_RE.test(currency)) {
    throw new BookingSafetyError(
      errorCode,
      `Invalid ${fieldName} '${String(currency)}': expected 3-letter uppercase ISO 4217 code.`,
    );
  }
  return currency;
}

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function canonicalizeValue(value, fieldName, seen = new WeakSet()) {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new BookingSafetyError(
        "INVALID_ITINERARY",
        `Invalid ${fieldName}: numeric values must be finite.`,
      );
    }
    return Object.is(value, -0) ? 0 : value;
  }
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw new BookingSafetyError(
        "INVALID_ITINERARY",
        `Invalid ${fieldName}: Date value must be valid.`,
      );
    }
    return value.toISOString();
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) {
      throw new BookingSafetyError("INVALID_ITINERARY", `Invalid ${fieldName}: circular reference detected.`);
    }
    seen.add(value);
    const out = value.map((item, idx) => {
      if (item === undefined) {
        throw new BookingSafetyError(
          "INVALID_ITINERARY",
          `Invalid ${fieldName}[${idx}]: array elements cannot be undefined.`,
        );
      }
      return canonicalizeValue(item, `${fieldName}[${idx}]`, seen);
    });
    seen.delete(value);
    return Object.freeze(out);
  }
  if (isPlainObject(value)) {
    if (seen.has(value)) {
      throw new BookingSafetyError("INVALID_ITINERARY", `Invalid ${fieldName}: circular reference detected.`);
    }
    seen.add(value);
    const out = {};
    const keys = Object.keys(value).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const key of keys) {
      if (value[key] === undefined) continue;
      out[key] = canonicalizeValue(value[key], `${fieldName}.${key}`, seen);
    }
    seen.delete(value);
    return Object.freeze(out);
  }
  throw new BookingSafetyError(
    "INVALID_ITINERARY",
    `Invalid ${fieldName}: expected JSON-serializable plain object, array, string, finite number, boolean, or null.`,
  );
}

function normalizeItinerary(itinerary, fieldName = "itinerary") {
  if (itinerary === undefined || itinerary === null) return null;
  if (!isPlainObject(itinerary)) {
    throw new BookingSafetyError(
      "INVALID_ITINERARY",
      `Invalid ${fieldName}: expected a plain object describing the quoted itinerary.`,
    );
  }
  const canonical = canonicalizeValue(itinerary, fieldName);
  if (Object.keys(canonical).length === 0) {
    throw new BookingSafetyError(
      "INVALID_ITINERARY",
      `Invalid ${fieldName}: itinerary object must contain at least one field.`,
    );
  }
  return canonical;
}

function canonicalJson(value) {
  return JSON.stringify(value);
}

function normalizeTotalsList(totals, fieldName = "totals", errorCode = "INVALID_QUOTE") {
  if (!Array.isArray(totals) || totals.length === 0) {
    throw new BookingSafetyError(
      errorCode,
      `Invalid ${fieldName}: expected a non-empty array of { currency, amount } entries.`,
    );
  }
  const byCurrency = new Map();
  for (let i = 0; i < totals.length; i += 1) {
    const entry = totals[i];
    if (!isPlainObject(entry)) {
      throw new BookingSafetyError(
        errorCode,
        `Invalid ${fieldName}[${i}]: expected a { currency, amount } object.`,
      );
    }
    const currency = validateCurrency(entry.currency, `${fieldName}[${i}].currency`, errorCode);
    if (byCurrency.has(currency)) {
      throw new BookingSafetyError(
        errorCode,
        `Invalid ${fieldName}: duplicate currency '${currency}' entry.`,
      );
    }
    const parsed = parseNonNegativeDecimal(entry.amount, `${fieldName}[${i}].amount`);
    byCurrency.set(currency, Object.freeze({ currency, amount: parsed.raw }));
  }
  const sortedCurrencies = [...byCurrency.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return Object.freeze(sortedCurrencies.map((c) => byCurrency.get(c)));
}

function normalizeComponents(components) {
  if (components === undefined || components === null) return null;
  if (!Array.isArray(components) || components.length === 0) {
    throw new BookingSafetyError(
      "INVALID_COMPONENT",
      "Invalid components: expected a non-empty array of priced quote components.",
    );
  }
  const normalized = components.map((component, idx) => {
    if (!isPlainObject(component)) {
      throw new BookingSafetyError(
        "INVALID_COMPONENT",
        `Invalid components[${idx}]: expected a plain object.`,
      );
    }
    const parsedAmount = parseNonNegativeDecimal(component.amount, `components[${idx}].amount`);
    const currency = validateCurrency(component.currency, `components[${idx}].currency`, "INVALID_COMPONENT");
    const canonicalRest = {};
    const keys = Object.keys(component).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const key of keys) {
      if (key === "amount" || key === "currency" || component[key] === undefined) continue;
      if (key === "itinerary") {
        const itin = normalizeItinerary(component.itinerary, `components[${idx}].itinerary`);
        if (itin !== null) canonicalRest.itinerary = itin;
      } else {
        canonicalRest[key] = canonicalizeValue(component[key], `components[${idx}].${key}`);
      }
    }
    return Object.freeze({
      ...canonicalRest,
      amount: parsedAmount.raw,
      currency,
    });
  });
  return Object.freeze(normalized);
}

/**
 * Computes exact, sorted per-currency totals across an array of priced components.
 * Uses exact BigInt decimal arithmetic and never drops or merges distinct currencies.
 */
export function computeComponentTotals(components) {
  const normalized = normalizeComponents(components);
  const grouped = new Map();
  for (const comp of normalized) {
    const parsed = parseNonNegativeDecimal(comp.amount, "component.amount");
    const list = grouped.get(comp.currency);
    if (list) list.push(parsed);
    else grouped.set(comp.currency, [parsed]);
  }
  const currencies = [...grouped.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return Object.freeze(
    currencies.map((currency) =>
      Object.freeze({
        currency,
        amount: sumParsedDecimals(grouped.get(currency)),
      }),
    ),
  );
}

export function formatTotals(totals) {
  if (!Array.isArray(totals) || totals.length === 0) return "";
  return totals.map((t) => `${t.amount} ${t.currency}`).join(" + ");
}

function totalsEqual(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i].currency !== b[i].currency) return false;
    if (!decimalAmountsEqual(a[i].amount, b[i].amount)) return false;
  }
  return true;
}

function extractItineraryProjection(record) {
  const componentsProjection = Array.isArray(record.components)
    ? record.components.map((comp) => {
        const nonPrice = {};
        const keys = Object.keys(comp).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        for (const key of keys) {
          if (key === "amount" || key === "currency") continue;
          nonPrice[key] = comp[key];
        }
        return nonPrice;
      })
    : null;
  return {
    itinerary: record.itinerary ?? null,
    components: componentsProjection,
  };
}

function itinerariesEqual(a, b) {
  return canonicalJson(extractItineraryProjection(a)) === canonicalJson(extractItineraryProjection(b));
}

/**
 * Computes the canonical SHA-256 hex digest binding quoteId, provider, all per-currency totals,
 * itinerary details, and component details into an immutable snapshot fingerprint.
 */
export function computeQuoteSnapshotDigest({ quoteId, provider, totals, itinerary = null, components = null }) {
  const canonicalTotals = totals.map(({ currency, amount }) => ({
    currency,
    amount: canonicalizeDecimal(amount),
  }));
  const canonicalComponents = Array.isArray(components)
    ? components.map((comp) => {
        const out = {};
        const keys = Object.keys(comp).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        for (const key of keys) {
          out[key] = key === "amount" ? canonicalizeDecimal(comp.amount) : comp[key];
        }
        return out;
      })
    : null;
  const payload = {
    v: 1,
    quoteId,
    provider,
    totals: canonicalTotals,
    itinerary: itinerary ?? null,
    components: canonicalComponents,
  };
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

function normalizeTimestampMs(value, fallbackMs, fieldName) {
  if (value === undefined || value === null) return fallbackMs;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new BookingSafetyError("INVALID_TIMESTAMP", `Invalid ${fieldName}: expected finite epoch ms or ISO string.`);
    }
    return value;
  }
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isNaN(parsed)) {
      throw new BookingSafetyError("INVALID_TIMESTAMP", `Invalid ${fieldName}: '${value}' is not a valid ISO timestamp.`);
    }
    return parsed;
  }
  throw new BookingSafetyError("INVALID_TIMESTAMP", `Invalid ${fieldName}: expected epoch ms or ISO string.`);
}

function safeDecimalAmountsEqual(a, b) {
  try {
    return decimalAmountsEqual(a, b);
  } catch {
    return false;
  }
}

function safeTotalsEqual(candidate, expected) {
  try {
    const normalized = normalizeTotalsList(candidate, "approval.totals", "APPROVAL_TAMPERED");
    return totalsEqual(normalized, expected);
  } catch {
    return false;
  }
}

function safeCanonicalItineraryEqual(candidate, expected) {
  try {
    if (expected === null) return candidate === null;
    const normalized = normalizeItinerary(candidate, "approval.itinerary");
    return normalized !== null && canonicalJson(normalized) === canonicalJson(expected);
  } catch {
    return false;
  }
}

function safeCanonicalComponentsEqual(candidate, expected) {
  try {
    if (expected === null) return candidate === null;
    const normalized = normalizeComponents(candidate);
    if (!normalized || normalized.length !== expected.length) return false;
    const canonicalizeComp = (comp) => {
      const out = {};
      const keys = Object.keys(comp).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      for (const key of keys) {
        out[key] = key === "amount" ? canonicalizeDecimal(comp.amount) : comp[key];
      }
      return out;
    };
    return (
      canonicalJson(normalized.map(canonicalizeComp)) ===
      canonicalJson(expected.map(canonicalizeComp))
    );
  } catch {
    return false;
  }
}

/**
 * Host-owned immutable registry of supplier quotes and single-use human approvals.
 * Keep this instance strictly inside host application code; never expose write methods to an LLM.
 */
export class QuoteRegistry {
  #quotes = new Map();
  #approvals = new Map();
  #now;
  #defaultQuoteTtlMs;
  #defaultApprovalTtlMs;
  #requireItinerary;

  constructor({
    now = () => Date.now(),
    defaultQuoteTtlMs = 15 * 60_000,
    defaultApprovalTtlMs = 5 * 60_000,
    requireItinerary = false,
  } = {}) {
    this.#now = now;
    this.#defaultQuoteTtlMs = defaultQuoteTtlMs;
    this.#defaultApprovalTtlMs = defaultApprovalTtlMs;
    this.#requireItinerary = Boolean(requireItinerary);
  }

  now() {
    return this.#now();
  }

  listQuotes() {
    return Object.freeze([...this.#quotes.values()]);
  }

  /**
   * Registers (or updates on supplier re-quote) a supplier quote directly from a verified
   * supplier API response. Computes `priceChanged`, `itineraryChanged`, per-currency `totals`,
   * and canonical `snapshotDigest` deterministically from host-stored snapshots, and invalidates
   * prior unused approvals whenever pricing, currency, provider, components, or itinerary change.
   */
  registerSupplierQuote({
    quoteId,
    provider,
    amount,
    currency,
    totals,
    itinerary,
    expiresAt,
    previousQuoteId,
    previousAmount,
    previousCurrency,
    previousTotals,
    components,
  }) {
    if (typeof quoteId !== "string" || !quoteId.trim()) {
      throw new BookingSafetyError("INVALID_QUOTE", "quoteId must be a non-empty string.");
    }
    if (typeof provider !== "string" || !provider.trim()) {
      throw new BookingSafetyError("INVALID_QUOTE", "provider must be a non-empty string.");
    }

    const normalizedQuoteId = quoteId.trim();
    const normalizedProvider = provider.trim();
    const frozenItinerary = normalizeItinerary(itinerary, "itinerary");
    if (this.#requireItinerary && frozenItinerary === null) {
      throw new BookingSafetyError(
        "INVALID_ITINERARY",
        `Quote '${normalizedQuoteId}' must include non-empty itinerary details.`,
      );
    }

    const frozenComponents = normalizeComponents(components);
    const hasScalarAmount = amount !== undefined && amount !== null;
    const hasScalarCurrency = currency !== undefined && currency !== null;
    if (hasScalarAmount !== hasScalarCurrency) {
      throw new BookingSafetyError(
        "INVALID_QUOTE",
        "Both amount and currency must be provided together when specifying a scalar quote total.",
      );
    }

    const parsedScalarAmount = hasScalarAmount ? parseNonNegativeDecimal(amount, "amount").raw : null;
    const validatedScalarCurrency = hasScalarCurrency
      ? validateCurrency(currency, "currency", "INVALID_QUOTE")
      : null;
    const normalizedInputTotals =
      totals !== undefined && totals !== null ? normalizeTotalsList(totals, "totals", "INVALID_QUOTE") : null;

    let resolvedTotals;
    if (frozenComponents) {
      const computedTotals = computeComponentTotals(frozenComponents);
      if (computedTotals.length > 1 && hasScalarAmount) {
        throw new BookingSafetyError(
          "MIXED_CURRENCY_TOTAL",
          `Refusing to collapse mixed-currency components (${formatTotals(computedTotals)}) into a single scalar total (${parsedScalarAmount} ${validatedScalarCurrency}). Omit scalar amount/currency and preserve per-currency totals.`,
        );
      }
      if (hasScalarAmount) {
        const only = computedTotals[0];
        if (only.currency !== validatedScalarCurrency || !decimalAmountsEqual(only.amount, parsedScalarAmount)) {
          throw new BookingSafetyError(
            "COMPONENT_TOTAL_MISMATCH",
            `Declared quote total (${parsedScalarAmount} ${validatedScalarCurrency}) does not match component sum (${formatTotals(computedTotals)}).`,
          );
        }
      }
      if (normalizedInputTotals && !totalsEqual(normalizedInputTotals, computedTotals)) {
        throw new BookingSafetyError(
          "COMPONENT_TOTAL_MISMATCH",
          `Declared quote totals (${formatTotals(normalizedInputTotals)}) do not match component sum (${formatTotals(computedTotals)}).`,
        );
      }
      resolvedTotals =
        computedTotals.length === 1 && hasScalarAmount
          ? Object.freeze([Object.freeze({ currency: validatedScalarCurrency, amount: parsedScalarAmount })])
          : computedTotals;
    } else if (normalizedInputTotals) {
      if (hasScalarAmount) {
        if (normalizedInputTotals.length > 1) {
          throw new BookingSafetyError(
            "MIXED_CURRENCY_TOTAL",
            `Refusing to collapse mixed-currency totals (${formatTotals(normalizedInputTotals)}) into a single scalar total (${parsedScalarAmount} ${validatedScalarCurrency}).`,
          );
        }
        const only = normalizedInputTotals[0];
        if (only.currency !== validatedScalarCurrency || !decimalAmountsEqual(only.amount, parsedScalarAmount)) {
          throw new BookingSafetyError(
            "COMPONENT_TOTAL_MISMATCH",
            `Declared scalar total (${parsedScalarAmount} ${validatedScalarCurrency}) does not match totals (${formatTotals(normalizedInputTotals)}).`,
          );
        }
        resolvedTotals = Object.freeze([
          Object.freeze({ currency: validatedScalarCurrency, amount: parsedScalarAmount }),
        ]);
      } else {
        resolvedTotals = normalizedInputTotals;
      }
    } else if (hasScalarAmount) {
      resolvedTotals = Object.freeze([
        Object.freeze({ currency: validatedScalarCurrency, amount: parsedScalarAmount }),
      ]);
    } else {
      throw new BookingSafetyError(
        "INVALID_QUOTE",
        "Quote must specify either (amount, currency), totals, or components.",
      );
    }

    const mixedCurrency = resolvedTotals.length > 1;
    const resolvedAmount = mixedCurrency ? null : resolvedTotals[0].amount;
    const resolvedCurrency = mixedCurrency ? null : resolvedTotals[0].currency;
    const displayTotal = formatTotals(resolvedTotals);

    const nowMs = this.#now();
    const expiresAtMs = normalizeTimestampMs(expiresAt, nowMs + this.#defaultQuoteTtlMs, "expiresAt");
    const normalizedPreviousQuoteId =
      typeof previousQuoteId === "string" && previousQuoteId.trim() ? previousQuoteId.trim() : null;
    const existing =
      this.#quotes.get(normalizedQuoteId) ??
      (normalizedPreviousQuoteId ? this.#quotes.get(normalizedPreviousQuoteId) : null);

    let baselineTotals = existing ? existing.totals : null;
    if (previousTotals !== undefined && previousTotals !== null) {
      baselineTotals = normalizeTotalsList(previousTotals, "previousTotals", "INVALID_QUOTE");
    } else if (previousAmount !== undefined && previousAmount !== null) {
      const baselineAmt = parseNonNegativeDecimal(previousAmount, "previousAmount").raw;
      const baselineCur = validateCurrency(
        previousCurrency ?? existing?.currency ?? resolvedCurrency,
        "previousCurrency",
        "INVALID_QUOTE",
      );
      baselineTotals = Object.freeze([Object.freeze({ currency: baselineCur, amount: baselineAmt })]);
    }

    const priceChanged = baselineTotals !== null && !totalsEqual(baselineTotals, resolvedTotals);
    const snapshotDigest = computeQuoteSnapshotDigest({
      quoteId: normalizedQuoteId,
      provider: normalizedProvider,
      totals: resolvedTotals,
      itinerary: frozenItinerary,
      components: frozenComponents,
    });

    const candidateProjection = { itinerary: frozenItinerary, components: frozenComponents };
    const itineraryChanged = existing !== null && !itinerariesEqual(existing, candidateProjection);

    const baselineSingle = baselineTotals && baselineTotals.length === 1 ? baselineTotals[0] : null;
    const record = Object.freeze({
      quoteId: normalizedQuoteId,
      provider: normalizedProvider,
      amount: resolvedAmount,
      currency: resolvedCurrency,
      totals: resolvedTotals,
      displayTotal,
      mixedCurrency,
      snapshotDigest,
      expiresAt: expiresAtMs,
      expiresAtIso: new Date(expiresAtMs).toISOString(),
      registeredAt: nowMs,
      ...(baselineTotals !== null ? { previousTotals: baselineTotals } : {}),
      ...(baselineSingle !== null ? { previousAmount: baselineSingle.amount } : {}),
      ...(baselineSingle !== null && baselineSingle.currency !== resolvedCurrency
        ? { previousCurrency: baselineSingle.currency }
        : {}),
      priceChanged,
      itineraryChanged,
      ...(frozenItinerary ? { itinerary: frozenItinerary } : {}),
      ...(frozenComponents ? { components: frozenComponents } : {}),
    });

    this.#quotes.set(normalizedQuoteId, record);

    // Any change to price, currency, provider, itinerary, or components immediately invalidates
    // prior unused approvals for this quote.
    if (existing && (priceChanged || existing.snapshotDigest !== record.snapshotDigest)) {
      const reason = priceChanged
        ? "PRICE_CHANGED"
        : itineraryChanged
          ? "ITINERARY_CHANGED"
          : "QUOTE_CHANGED";
      for (const approval of this.#approvals.values()) {
        if (
          (approval.quoteId === normalizedQuoteId ||
            (normalizedPreviousQuoteId && approval.quoteId === normalizedPreviousQuoteId)) &&
          !approval.consumedAt
        ) {
          if (!approval.invalidatedReason || reason === "PRICE_CHANGED") {
            approval.invalidatedReason = reason;
          }
        }
      }
    }

    return record;
  }

  getQuote(quoteId) {
    if (typeof quoteId !== "string" || !quoteId.trim()) return null;
    return this.#quotes.get(quoteId.trim()) ?? null;
  }

  /**
   * Records an explicit, single-use human approval bound strictly to the current immutable
   * quote snapshot `{ quoteId, provider, totals, itinerary, components, snapshotDigest }`.
   */
  recordHumanApproval({ quoteId, ttlMs, nonce, expectedItinerary, expectedSnapshotDigest } = {}) {
    const normalizedQuoteId = typeof quoteId === "string" ? quoteId.trim() : "";
    const quote = normalizedQuoteId ? this.#quotes.get(normalizedQuoteId) : null;
    if (!quote) {
      throw new BookingSafetyError(
        "UNKNOWN_QUOTE",
        `Cannot record human approval for unregistered quote '${String(quoteId)}'.`,
      );
    }

    const nowMs = this.#now();
    if (nowMs > quote.expiresAt) {
      throw new BookingSafetyError(
        "QUOTE_EXPIRED",
        `Cannot approve expired quote '${quoteId}' (expired at ${quote.expiresAtIso}). Re-quote from the supplier first.`,
      );
    }

    if (expectedSnapshotDigest !== undefined && expectedSnapshotDigest !== quote.snapshotDigest) {
      throw new BookingSafetyError(
        "APPROVAL_MISMATCH",
        `Cannot approve quote '${quoteId}': expected snapshot digest does not match host-registered quote.`,
      );
    }

    if (expectedItinerary !== undefined) {
      const normalizedExpected = normalizeItinerary(expectedItinerary, "expectedItinerary");
      if (!quote.itinerary || canonicalJson(normalizedExpected) !== canonicalJson(quote.itinerary)) {
        throw new BookingSafetyError(
          "ITINERARY_MISMATCH",
          `Cannot approve quote '${quoteId}': expected itinerary does not match host-registered quote itinerary.`,
        );
      }
    }

    const approvalNonce = typeof nonce === "string" && nonce.trim() ? nonce.trim() : randomUUID();
    if (this.#approvals.has(approvalNonce)) {
      throw new BookingSafetyError("DUPLICATE_NONCE", `Approval nonce '${approvalNonce}' already exists.`);
    }

    const approvalTtl =
      typeof ttlMs === "number" && Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : this.#defaultApprovalTtlMs;
    const expiresAtMs = Math.min(quote.expiresAt, nowMs + approvalTtl);

    const internalRecord = {
      nonce: approvalNonce,
      quoteId: quote.quoteId,
      provider: quote.provider,
      amount: quote.amount,
      currency: quote.currency,
      totals: quote.totals,
      displayTotal: quote.displayTotal,
      mixedCurrency: quote.mixedCurrency,
      itinerary: quote.itinerary ?? null,
      components: quote.components ?? null,
      snapshotDigest: quote.snapshotDigest,
      approvedAt: nowMs,
      approvedAtIso: new Date(nowMs).toISOString(),
      expiresAt: expiresAtMs,
      expiresAtIso: new Date(expiresAtMs).toISOString(),
      reconfirmedPriceChange: quote.priceChanged,
      consumedAt: null,
      invalidatedReason: null,
    };

    this.#approvals.set(approvalNonce, internalRecord);

    return Object.freeze({
      nonce: internalRecord.nonce,
      quoteId: internalRecord.quoteId,
      provider: internalRecord.provider,
      amount: internalRecord.amount,
      currency: internalRecord.currency,
      totals: internalRecord.totals,
      displayTotal: internalRecord.displayTotal,
      mixedCurrency: internalRecord.mixedCurrency,
      snapshotDigest: internalRecord.snapshotDigest,
      ...(internalRecord.itinerary ? { itinerary: internalRecord.itinerary } : {}),
      ...(internalRecord.components ? { components: internalRecord.components } : {}),
      approvedAt: internalRecord.approvedAt,
      approvedAtIso: internalRecord.approvedAtIso,
      expiresAt: internalRecord.expiresAt,
      expiresAtIso: internalRecord.expiresAtIso,
      reconfirmedPriceChange: internalRecord.reconfirmedPriceChange,
    });
  }

  /**
   * Verifies and consumes a single-use human approval against the current host-stored quote
   * snapshot (including canonical digest, per-currency totals, and itinerary details).
   * Ignores any untrusted caller claims such as `priceChanged: false`.
   */
  assertBookingConfirmation({
    action = "confirm_booking",
    quoteId,
    approvalNonce,
    approval,
    expectedProvider,
    expectedAmount,
    expectedCurrency,
    expectedTotals,
    expectedItinerary,
    expectedSnapshotDigest,
  } = {}) {
    if (typeof quoteId !== "string" || !quoteId.trim()) {
      throw new BookingSafetyError("UNKNOWN_QUOTE", `Blocked ${action}: missing valid quoteId.`);
    }

    const quote = this.#quotes.get(quoteId.trim());
    if (!quote) {
      throw new BookingSafetyError(
        "UNKNOWN_QUOTE",
        `Blocked ${action}: quote '${quoteId}' was not registered from a verified supplier response.`,
      );
    }

    const nowMs = this.#now();
    if (nowMs > quote.expiresAt) {
      throw new BookingSafetyError(
        "QUOTE_EXPIRED",
        `Blocked ${action} on ${quote.provider}: quote '${quote.quoteId}' expired at ${quote.expiresAtIso}.`,
      );
    }

    if (expectedProvider !== undefined && expectedProvider !== quote.provider) {
      throw new BookingSafetyError(
        "APPROVAL_MISMATCH",
        `Blocked ${action}: provider '${expectedProvider}' does not match host-registered quote provider '${quote.provider}'.`,
      );
    }

    if (expectedSnapshotDigest !== undefined && expectedSnapshotDigest !== quote.snapshotDigest) {
      throw new BookingSafetyError(
        "APPROVAL_MISMATCH",
        `Blocked ${action}: expected snapshot digest '${expectedSnapshotDigest}' does not match host-registered quote '${quote.quoteId}'.`,
      );
    }

    if (expectedTotals !== undefined) {
      const normalizedExpectedTotals = normalizeTotalsList(expectedTotals, "expectedTotals", "APPROVAL_MISMATCH");
      if (!totalsEqual(normalizedExpectedTotals, quote.totals)) {
        throw new BookingSafetyError(
          "APPROVAL_MISMATCH",
          `Blocked ${action}: expected totals (${formatTotals(normalizedExpectedTotals)}) do not match host-registered quote totals (${quote.displayTotal}).`,
        );
      }
    }

    if (expectedCurrency !== undefined || expectedAmount !== undefined) {
      if (quote.mixedCurrency) {
        throw new BookingSafetyError(
          "MIXED_CURRENCY_TOTAL",
          `Blocked ${action}: quote '${quote.quoteId}' has mixed-currency totals (${quote.displayTotal}) and cannot be verified against a single expectedAmount/expectedCurrency; pass expectedTotals covering all currencies.`,
        );
      }
      if (expectedCurrency !== undefined && expectedCurrency !== quote.currency) {
        throw new BookingSafetyError(
          "APPROVAL_MISMATCH",
          `Blocked ${action}: currency '${expectedCurrency}' does not match host-registered quote currency '${quote.currency}'.`,
        );
      }
      if (expectedAmount !== undefined && !decimalAmountsEqual(expectedAmount, quote.amount)) {
        throw new BookingSafetyError(
          "APPROVAL_MISMATCH",
          `Blocked ${action}: amount '${expectedAmount}' does not match host-registered quote amount '${quote.amount}'.`,
        );
      }
    }

    if (expectedItinerary !== undefined) {
      const normalizedExpectedItinerary = normalizeItinerary(expectedItinerary, "expectedItinerary");
      if (!quote.itinerary || canonicalJson(normalizedExpectedItinerary) !== canonicalJson(quote.itinerary)) {
        throw new BookingSafetyError(
          "ITINERARY_MISMATCH",
          `Blocked ${action} on ${quote.provider}: requested booking itinerary does not match host-registered quote '${quote.quoteId}'.`,
        );
      }
    }

    const nonce =
      typeof approvalNonce === "string" && approvalNonce.trim()
        ? approvalNonce.trim()
        : typeof approval?.nonce === "string" && approval.nonce.trim()
          ? approval.nonce.trim()
          : null;

    if (!nonce) {
      throw new BookingSafetyError(
        "CONFIRMATION_REQUIRED",
        `Blocked ${action} on ${quote.provider} (${quote.displayTotal}): explicit human confirmation bound to quote '${quote.quoteId}' is required before booking or charging.`,
      );
    }

    const storedApproval = this.#approvals.get(nonce);
    if (!storedApproval) {
      throw new BookingSafetyError(
        "CONFIRMATION_REQUIRED",
        `Blocked ${action} on ${quote.provider} (${quote.displayTotal}): approval token is unknown or was not issued by the host.`,
      );
    }

    if (storedApproval.consumedAt !== null) {
      throw new BookingSafetyError(
        "APPROVAL_ALREADY_USED",
        `Blocked ${action} on ${quote.provider}: approval nonce '${nonce}' has already been consumed (replay rejected).`,
      );
    }

    // If caller supplied an approval object alongside nonce, verify no fields were tampered with.
    if (approval && typeof approval === "object") {
      const amountTampered =
        approval.amount !== undefined &&
        (storedApproval.amount === null
          ? approval.amount !== null
          : approval.amount === null || !safeDecimalAmountsEqual(approval.amount, storedApproval.amount));
      const totalsTampered =
        approval.totals !== undefined && !safeTotalsEqual(approval.totals, storedApproval.totals);
      const itineraryTampered =
        approval.itinerary !== undefined &&
        !safeCanonicalItineraryEqual(approval.itinerary, storedApproval.itinerary);
      const componentsTampered =
        approval.components !== undefined &&
        !safeCanonicalComponentsEqual(approval.components, storedApproval.components);

      if (
        (approval.quoteId !== undefined && approval.quoteId !== storedApproval.quoteId) ||
        (approval.provider !== undefined && approval.provider !== storedApproval.provider) ||
        (approval.currency !== undefined && approval.currency !== storedApproval.currency) ||
        (approval.displayTotal !== undefined && approval.displayTotal !== storedApproval.displayTotal) ||
        (approval.mixedCurrency !== undefined && approval.mixedCurrency !== storedApproval.mixedCurrency) ||
        (approval.snapshotDigest !== undefined && approval.snapshotDigest !== storedApproval.snapshotDigest) ||
        amountTampered ||
        totalsTampered ||
        itineraryTampered ||
        componentsTampered
      ) {
        throw new BookingSafetyError(
          "APPROVAL_TAMPERED",
          `Blocked ${action} on ${quote.provider}: supplied approval fields do not match host-recorded approval.`,
        );
      }
    }

    if (storedApproval.quoteId !== quote.quoteId) {
      throw new BookingSafetyError(
        "APPROVAL_MISMATCH",
        `Blocked ${action}: approval nonce '${nonce}' is bound to quote '${storedApproval.quoteId}', not '${quote.quoteId}'.`,
      );
    }

    const totalsChanged = !totalsEqual(storedApproval.totals, quote.totals);

    if (
      storedApproval.invalidatedReason === "PRICE_CHANGED" ||
      (quote.priceChanged && (totalsChanged || !storedApproval.reconfirmedPriceChange))
    ) {
      const prevDisplay = formatTotals(quote.previousTotals ?? storedApproval.totals);
      throw new BookingSafetyError(
        "PRICE_CHANGE_RECONFIRM_REQUIRED",
        `Blocked ${action} on ${quote.provider}: supplier re-quote changed price to ${quote.displayTotal} (previously ${prevDisplay}). Present the updated total and obtain fresh human confirmation.`,
      );
    }

    if (storedApproval.invalidatedReason === "ITINERARY_CHANGED" || !itinerariesEqual(storedApproval, quote)) {
      throw new BookingSafetyError(
        "ITINERARY_MISMATCH",
        `Blocked ${action} on ${quote.provider}: quoted itinerary for '${quote.quoteId}' changed since human approval. Present the updated itinerary and obtain fresh human confirmation.`,
      );
    }

    if (
      storedApproval.invalidatedReason ||
      storedApproval.provider !== quote.provider ||
      totalsChanged ||
      storedApproval.snapshotDigest !== quote.snapshotDigest
    ) {
      throw new BookingSafetyError(
        "APPROVAL_MISMATCH",
        `Blocked ${action}: approval no longer matches host-registered quote '${quote.quoteId}' (${quote.provider}, ${quote.displayTotal}).`,
      );
    }

    if (nowMs > storedApproval.expiresAt) {
      throw new BookingSafetyError(
        "APPROVAL_EXPIRED",
        `Blocked ${action} on ${quote.provider}: human approval expired at ${storedApproval.expiresAtIso}. Request fresh confirmation.`,
      );
    }

    // Single-use consumption: prevent replay immediately before returning approval.
    storedApproval.consumedAt = nowMs;

    return Object.freeze({
      approved: true,
      action,
      quoteId: quote.quoteId,
      provider: quote.provider,
      quotedAmount: quote.amount,
      currency: quote.currency,
      totals: quote.totals,
      displayTotal: quote.displayTotal,
      mixedCurrency: quote.mixedCurrency,
      priceChanged: quote.priceChanged,
      snapshotDigest: quote.snapshotDigest,
      ...(quote.itinerary ? { itinerary: quote.itinerary } : {}),
      ...(quote.components ? { components: quote.components } : {}),
      approvalNonce: storedApproval.nonce,
      approvedAt: storedApproval.approvedAt,
    });
  }
}

export function registerSupplierQuote(registry, quoteInput) {
  if (!(registry instanceof QuoteRegistry)) {
    throw new BookingSafetyError(
      "INVALID_HOST_CONTEXT",
      "registerSupplierQuote requires a host-owned QuoteRegistry instance.",
    );
  }
  return registry.registerSupplierQuote(quoteInput);
}

export function recordHumanApproval(registry, approvalInput) {
  if (!(registry instanceof QuoteRegistry)) {
    throw new BookingSafetyError(
      "INVALID_HOST_CONTEXT",
      "recordHumanApproval requires a host-owned QuoteRegistry instance.",
    );
  }
  return registry.recordHumanApproval(approvalInput);
}

/**
 * Verifies explicit quote-bound human confirmation against a host-owned `QuoteRegistry`.
 *
 * @param {{
 *   action?: string;
 *   quoteId: string;
 *   quoteRegistry: QuoteRegistry;
 *   approvalNonce?: string;
 *   approval?: {
 *     nonce: string;
 *     quoteId?: string;
 *     provider?: string;
 *     amount?: string | number | null;
 *     currency?: string | null;
 *     totals?: Array<{ currency: string; amount: string | number }>;
 *     itinerary?: Record<string, unknown> | null;
 *     snapshotDigest?: string;
 *   };
 *   expectedProvider?: string;
 *   expectedAmount?: string | number;
 *   expectedCurrency?: string;
 *   expectedTotals?: Array<{ currency: string; amount: string | number }>;
 *   expectedItinerary?: Record<string, unknown>;
 *   expectedSnapshotDigest?: string;
 * }} params
 */
export function assertBookingConfirmation(params = {}) {
  const { quoteRegistry } = params;
  if (!(quoteRegistry instanceof QuoteRegistry)) {
    throw new BookingSafetyError(
      "INVALID_HOST_CONTEXT",
      `Blocked ${params.action ?? "confirm_booking"}: a host-owned QuoteRegistry is required to verify quote-bound human confirmation.`,
    );
  }
  return quoteRegistry.assertBookingConfirmation(params);
}
