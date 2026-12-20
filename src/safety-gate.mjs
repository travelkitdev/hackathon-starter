/**
 * Human-in-the-Loop (HITL) booking safety gate.
 *
 * TravelKit safety rule:
 *   1. No autonomous agent may execute a booking, payment, or cancellation without explicit
 *      human confirmation for the exact quoted total.
 *   2. If a supplier re-quote detects a price increase (`priceChanged === true`), any prior
 *      approval is automatically invalidated and the user must re-confirm the new total.
 */

export class BookingSafetyError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "BookingSafetyError";
    this.code = code;
  }
}

/**
 * Verifies explicit human confirmation before allowing any booking/payment side effect.
 *
 * @param {{
 *   action: string;
 *   provider: string;
 *   quotedAmount: number | string;
 *   currency: string;
 *   confirmedByHuman: boolean;
 *   priceChanged?: boolean;
 *   reconfirmedAfterPriceChange?: boolean;
 * }} params
 */
export function assertBookingConfirmation(params) {
  const {
    action,
    provider,
    quotedAmount,
    currency,
    confirmedByHuman,
    priceChanged = false,
    reconfirmedAfterPriceChange = false,
  } = params;

  if (!confirmedByHuman) {
    throw new BookingSafetyError(
      "CONFIRMATION_REQUIRED",
      `Blocked ${action} on ${provider} (${quotedAmount} ${currency}): explicit human confirmation is required before booking or charging.`,
    );
  }

  if (priceChanged && !reconfirmedAfterPriceChange) {
    throw new BookingSafetyError(
      "PRICE_CHANGE_RECONFIRM_REQUIRED",
      `Blocked ${action} on ${provider}: supplier re-quote changed price to ${quotedAmount} ${currency}. Present the updated total and obtain fresh human confirmation.`,
    );
  }

  return {
    approved: true,
    action,
    provider,
    quotedAmount,
    currency,
  };
}
