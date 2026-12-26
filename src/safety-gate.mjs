/**
 * Quote-bound Human-in-the-Loop (HITL) booking safety gate.
 *
 * TravelKit safety rules:
 *   1. Supplier quotes are registered exclusively by the host application from verified supplier
 *      API responses inside an immutable `QuoteRegistry` — never from LLM tool arguments.
 *   2. Explicit human approval binds cryptographically (via a single-use host nonce) to the
 *      exact `{ quoteId, provider, amount, currency }` snapshot and expires automatically.
 *   3. `priceChanged` is computed deterministically by comparing host-stored supplier quote
 *      snapshots. Any price or currency change automatically invalidates prior approvals and
 *      requires fresh human confirmation — an LLM passing `priceChanged: false` cannot bypass it.
 *   4. Approvals are strictly single-use: replaying a consumed approval nonce is rejected.
 */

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
    raw = String(value);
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

export function decimalAmountsEqual(a, b) {
  const pa = parseNonNegativeDecimal(a);
  const pb = parseNonNegativeDecimal(b);
  const scale = Math.max(pa.fracPart.length, pb.fracPart.length);
  const na = BigInt(pa.intPart + pa.fracPart.padEnd(scale, "0"));
  const nb = BigInt(pb.intPart + pb.fracPart.padEnd(scale, "0"));
  return na === nb;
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

  constructor({
    now = () => Date.now(),
    defaultQuoteTtlMs = 15 * 60_000,
    defaultApprovalTtlMs = 5 * 60_000,
  } = {}) {
    this.#now = now;
    this.#defaultQuoteTtlMs = defaultQuoteTtlMs;
    this.#defaultApprovalTtlMs = defaultApprovalTtlMs;
  }

  now() {
    return this.#now();
  }

  /**
   * Registers (or updates on supplier re-quote) a supplier quote directly from a verified
   * supplier API response. Computes `priceChanged` deterministically from host-stored snapshots
   * and invalidates prior unused approvals whenever the price or currency changes.
   */
  registerSupplierQuote({
    quoteId,
    provider,
    amount,
    currency,
    expiresAt,
    previousQuoteId,
    previousAmount,
    previousCurrency,
    components,
  }) {
    if (typeof quoteId !== "string" || !quoteId.trim()) {
      throw new BookingSafetyError("INVALID_QUOTE", "quoteId must be a non-empty string.");
    }
    if (typeof provider !== "string" || !provider.trim()) {
      throw new BookingSafetyError("INVALID_QUOTE", "provider must be a non-empty string.");
    }
    const normalizedAmount = parseNonNegativeDecimal(amount, "amount").raw;
    if (typeof currency !== "string" || !ISO_CURRENCY_RE.test(currency)) {
      throw new BookingSafetyError(
        "INVALID_QUOTE",
        `Invalid currency '${String(currency)}': expected 3-letter uppercase ISO 4217 code.`,
      );
    }

    const nowMs = this.#now();
    const expiresAtMs = normalizeTimestampMs(expiresAt, nowMs + this.#defaultQuoteTtlMs, "expiresAt");
    const existing = this.#quotes.get(quoteId) ?? (previousQuoteId ? this.#quotes.get(previousQuoteId) : null);

    let baselineAmount = existing ? existing.amount : null;
    let baselineCurrency = existing ? existing.currency : null;
    if (previousAmount !== undefined && previousAmount !== null) {
      baselineAmount = parseNonNegativeDecimal(previousAmount, "previousAmount").raw;
      baselineCurrency = previousCurrency ?? baselineCurrency ?? currency;
    }

    const priceChanged =
      baselineAmount !== null &&
      (!decimalAmountsEqual(baselineAmount, normalizedAmount) ||
        (baselineCurrency !== null && baselineCurrency !== currency));

    const frozenComponents = Array.isArray(components)
      ? Object.freeze(components.map((c) => Object.freeze({ ...c })))
      : undefined;

    const record = Object.freeze({
      quoteId,
      provider: provider.trim(),
      amount: normalizedAmount,
      currency,
      expiresAt: expiresAtMs,
      expiresAtIso: new Date(expiresAtMs).toISOString(),
      registeredAt: nowMs,
      ...(baselineAmount !== null ? { previousAmount: baselineAmount } : {}),
      ...(baselineCurrency !== null && baselineCurrency !== currency
        ? { previousCurrency: baselineCurrency }
        : {}),
      priceChanged,
      ...(frozenComponents ? { components: frozenComponents } : {}),
    });

    this.#quotes.set(quoteId, record);

    // Any price/currency/provider change on a quote immediately invalidates prior approvals for that quote.
    if (existing && (priceChanged || existing.provider !== record.provider)) {
      for (const approval of this.#approvals.values()) {
        if (
          (approval.quoteId === quoteId || (previousQuoteId && approval.quoteId === previousQuoteId)) &&
          !approval.consumedAt
        ) {
          approval.invalidatedReason = priceChanged ? "PRICE_CHANGED" : "QUOTE_CHANGED";
        }
      }
    }

    return record;
  }

  getQuote(quoteId) {
    return this.#quotes.get(quoteId) ?? null;
  }

  /**
   * Records an explicit, single-use human approval bound strictly to the current immutable
   * quote snapshot `{ quoteId, provider, amount, currency }` in this registry.
   */
  recordHumanApproval({ quoteId, ttlMs, nonce } = {}) {
    const quote = this.#quotes.get(quoteId);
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

    const approvalNonce = typeof nonce === "string" && nonce.trim() ? nonce.trim() : crypto.randomUUID();
    if (this.#approvals.has(approvalNonce)) {
      throw new BookingSafetyError("DUPLICATE_NONCE", `Approval nonce '${approvalNonce}' already exists.`);
    }

    const approvalTtl = typeof ttlMs === "number" && Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : this.#defaultApprovalTtlMs;
    const expiresAtMs = Math.min(quote.expiresAt, nowMs + approvalTtl);

    const internalRecord = {
      nonce: approvalNonce,
      quoteId: quote.quoteId,
      provider: quote.provider,
      amount: quote.amount,
      currency: quote.currency,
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
      approvedAt: internalRecord.approvedAt,
      approvedAtIso: internalRecord.approvedAtIso,
      expiresAt: internalRecord.expiresAt,
      expiresAtIso: internalRecord.expiresAtIso,
      reconfirmedPriceChange: internalRecord.reconfirmedPriceChange,
    });
  }

  /**
   * Verifies and consumes a single-use human approval against the current host-stored quote.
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
  } = {}) {
    if (typeof quoteId !== "string" || !quoteId.trim()) {
      throw new BookingSafetyError("UNKNOWN_QUOTE", `Blocked ${action}: missing valid quoteId.`);
    }

    const quote = this.#quotes.get(quoteId);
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
        `Blocked ${action} on ${quote.provider}: quote '${quoteId}' expired at ${quote.expiresAtIso}.`,
      );
    }

    if (expectedProvider !== undefined && expectedProvider !== quote.provider) {
      throw new BookingSafetyError(
        "APPROVAL_MISMATCH",
        `Blocked ${action}: provider '${expectedProvider}' does not match host-registered quote provider '${quote.provider}'.`,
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

    const nonce =
      typeof approvalNonce === "string" && approvalNonce.trim()
        ? approvalNonce.trim()
        : typeof approval?.nonce === "string" && approval.nonce.trim()
          ? approval.nonce.trim()
          : null;

    if (!nonce) {
      throw new BookingSafetyError(
        "CONFIRMATION_REQUIRED",
        `Blocked ${action} on ${quote.provider} (${quote.amount} ${quote.currency}): explicit human confirmation bound to quote '${quoteId}' is required before booking or charging.`,
      );
    }

    const storedApproval = this.#approvals.get(nonce);
    if (!storedApproval) {
      throw new BookingSafetyError(
        "CONFIRMATION_REQUIRED",
        `Blocked ${action} on ${quote.provider} (${quote.amount} ${quote.currency}): approval token is unknown or was not issued by the host.`,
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
      if (
        (approval.quoteId !== undefined && approval.quoteId !== storedApproval.quoteId) ||
        (approval.provider !== undefined && approval.provider !== storedApproval.provider) ||
        (approval.currency !== undefined && approval.currency !== storedApproval.currency) ||
        (approval.amount !== undefined && !decimalAmountsEqual(approval.amount, storedApproval.amount))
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

    const amountOrCurrencyChanged =
      !decimalAmountsEqual(storedApproval.amount, quote.amount) ||
      storedApproval.currency !== quote.currency;

    if (
      storedApproval.invalidatedReason === "PRICE_CHANGED" ||
      (quote.priceChanged && (amountOrCurrencyChanged || !storedApproval.reconfirmedPriceChange))
    ) {
      throw new BookingSafetyError(
        "PRICE_CHANGE_RECONFIRM_REQUIRED",
        `Blocked ${action} on ${quote.provider}: supplier re-quote changed price to ${quote.amount} ${quote.currency} (previously ${quote.previousAmount ?? storedApproval.amount} ${storedApproval.currency}). Present the updated total and obtain fresh human confirmation.`,
      );
    }

    if (storedApproval.invalidatedReason || storedApproval.provider !== quote.provider || amountOrCurrencyChanged) {
      throw new BookingSafetyError(
        "APPROVAL_MISMATCH",
        `Blocked ${action}: approval no longer matches host-registered quote '${quoteId}' (${quote.provider}, ${quote.amount} ${quote.currency}).`,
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
      priceChanged: quote.priceChanged,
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
 *   approval?: { nonce: string; quoteId?: string; provider?: string; amount?: string | number; currency?: string };
 *   expectedProvider?: string;
 *   expectedAmount?: string | number;
 *   expectedCurrency?: string;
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
