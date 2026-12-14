/**
 * Stripe error taxonomy regex / constants shared between Core and Shell.
 *
 * Why a shared module: both `StripeCore._sanitizeError` (server-side)
 * and `Stripe._setErrorStateFromUnknown` / `_safeType` (browser-side)
 * gate Stripe-shaped tokens against the same allowlist. Inlined copies
 * in two files drifted in the past — a tightening on Core (e.g. dropping
 * `/i`) silently left the Shell on the older shape, which would let a
 * forged `"Card_Error"` token through the Shell's purely-local error
 * paths (`_sanitizeStripeJsError`, key-change cmd-throw, transport-only
 * rejection) even after the Core wire-side closed the same gate.
 *
 * No `node:crypto` / DOM dependency lives here, so this module is safe
 * for the browser graph and the server graph alike.
 */

import type { StripeError } from "../types.js";
import { sliceWithoutSplittingPair, toWellFormed } from "./wireText.js";

/**
 * Stripe API object tokens (`card_error`, `invalid_request_error`, …) are
 * always lowercase snake. No `/i` flag — forged capitalized variants like
 * `"Card_Error"` must not forward downstream as if they were real tokens.
 */
export const STRIPE_TAXONOMY_TOKEN_RE: RegExp = /^[a-z0-9_]{1,64}$/;

/**
 * Stripe error code regex. 96 allows hierarchical dotted variants
 * (e.g. `"payment_intent.authentication_required"`). Lowercase only —
 * Stripe's error-code space does not use uppercase.
 */
export const STRIPE_ERROR_CODE_RE: RegExp = /^[a-z0-9_.]{1,96}$/;

/**
 * Stripe SDK error class names: `StripeCardError`, `StripeAPIError`,
 * `StripeConnectionError`, `StripeInvalidRequestError`,
 * `StripeIdempotencyError`, etc. Tight shape requirement (PascalCase
 * body + `Error` suffix) so a stray `StripeLeak` on a forged error
 * cannot pass the `startsWith("Stripe")` check.
 */
export const STRIPE_CLASS_NAME_RE: RegExp = /^Stripe[A-Z][A-Za-z]*Error$/;

/**
 * Known-safe Stripe error type tokens. `message` is only forwarded when
 * `type` matches one of these (or the "Stripe<ClassName>" SDK shape) — a
 * lax `*_error` suffix match would let an app throw
 * `Object.assign(new Error("db creds at 10.0.0.5"), { type: "app_config_error" })`
 * and leak the internal message across the wire (SPEC §9.3).
 */
export const STRIPE_KNOWN_TYPES: ReadonlySet<string> = new Set([
  "card_error",
  "validation_error",
  "invalid_request_error",
  "api_error",
  "idempotency_error",
  "rate_limit_error",
  "authentication_error",
  "api_connection_error",
]);

/**
 * Error types whose `message` Stripe writes for the payer. Any other Stripe
 * message describes the merchant's request or account (a masked API key, an
 * idempotency key, a customer id), so the Core does not forward it when the
 * failure comes from its own server-side calls (SPEC §6.3.1).
 */
export const STRIPE_PAYER_FACING_TYPES: ReadonlySet<string> = new Set([
  "card_error",
  "StripeCardError",
]);

/**
 * Stripe error codes that say "not now" rather than "no": the same request
 * can succeed later (a 429), or once the operator fixes the key. A 3DS resume
 * that fails with one of these keeps the redirect URL, like a failure without
 * a code (SPEC §4 "resume 失敗の分類"). Treating them as decisive dropped the
 * URL of a payment that may have gone through, and the next page load created
 * a second intent for the same cart.
 */
export const STRIPE_TRANSIENT_CODES: ReadonlySet<string> = new Set([
  "rate_limit",
  "lock_timeout",
  "api_key_expired",
  "platform_api_key_expired",
]);

/**
 * Upper bound on the sanitized `message` length that crosses the wire /
 * reaches the DOM. A pathological server-side throw (`new Error(bigString)`)
 * would otherwise flood logs, the WebSocket frame, and UI renderers.
 * 512 is comfortably above Stripe's own user-facing error messages
 * (observed < 200 chars) and a multi-sentence hand-written diagnostic
 * from this package's own internal errors.
 */
export const MAX_ERROR_MESSAGE_LENGTH: number = 512;

/**
 * The `message` of a sanitized `StripeError`, as both the Core
 * (`_sanitizeError`) and the Shell (`_sanitizeStripeJsError`,
 * `_setErrorStateFromUnknown`) build it: well-formed, then capped at
 * `MAX_ERROR_MESSAGE_LENGTH` code units with a trailing `…` when cut.
 *
 * Well-formed because the message crosses the wire — in the Core's `error`
 * update, in a command's `throw`, and in the `error` of `reportConfirmation`
 * — and since `@wc-bindable/remote` 0.13 a string holding an unpaired
 * surrogate is not a `JsonValue` (see `wireText.ts`). An unpaired surrogate
 * in the raw text becomes U+FFFD, and the cut never separates the two halves
 * of a pair, so the result is one unit shorter when it would have.
 */
export function clampErrorMessage(raw: string): string {
  const text = toWellFormed(raw);
  if (text.length <= MAX_ERROR_MESSAGE_LENGTH) return text;
  // Reserve 1 unit for the ellipsis so the result is at most
  // `MAX_ERROR_MESSAGE_LENGTH` long.
  return sliceWithoutSplittingPair(text, MAX_ERROR_MESSAGE_LENGTH - 1) + "…";
}

/**
 * Assemble a `StripeError` that carries ONLY the optional fields holding a
 * value — an absent `code` / `declineCode` / `type` is omitted, never
 * present-as-`undefined`.
 *
 * Why omission is load-bearing: the `StripeError` shapes built by the Core
 * sanitizer and the Shell's local paths cross the wire — as the Core's
 * `error` property (`update` / `sync`, SPEC §8.2) and as the `error`
 * argument of `reportConfirmation` (SPEC §8.1). `@wc-bindable/remote`
 * ≥ 0.10 validates every value it sends as a strict JsonValue
 * (SPEC-extensions.md § Design invariants, invariant 3), and an own
 * property whose value is `undefined` rejects the WHOLE value instead of
 * being silently dropped the way `JSON.stringify` drops it. A
 * `{ code: undefined, … }` shape therefore made the producer discard the
 * `error` update (and list `error` in `getterFailures` on sync) and made
 * the consumer reject a `reportConfirmation` before it was sent. SPEC
 * §8.1 / §8.2 already define these fields as "omitted when absent"; this
 * helper is the one place that enforces it for both Core and Shell.
 *
 * Only `undefined` is dropped and the field order of the earlier literal
 * (`code` / `declineCode` / `type` / `message`) is kept. This helper does
 * NOT sanitize — callers still apply the taxonomy allowlist and the
 * message length cap before handing the fields over.
 */
export function compactStripeError(fields: StripeError): StripeError {
  const out: Partial<StripeError> = {};
  if (fields.code !== undefined) out.code = fields.code;
  if (fields.declineCode !== undefined) out.declineCode = fields.declineCode;
  if (fields.type !== undefined) out.type = fields.type;
  out.message = fields.message;
  return out as StripeError;
}

/**
 * Bounded, shape-preserving summary of an arbitrary wire-untrusted value
 * for inclusion in `raiseError` / log diagnostic messages.
 *
 * Used at every Core input-validation site (`requestIntent`,
 * `resumeIntent`, `reportConfirmation`, …) that needs to mention the
 * offending value in its rejection. A naive `JSON.stringify(value)` on a
 * megabyte-sized tampered payload would otherwise produce a
 * megabyte-sized error message that floods the WebSocket frame echoing
 * the throw and any log sink. `set mode` already uses this exact shape
 * for the same reason; extracting it here keeps every command's
 * diagnostic under the same DoS-resistant bound.
 *
 * Output bounds:
 *   - `typeof` `"object"`  → `"null"` / `"[object]"` (no JSON expansion).
 *   - `typeof` `"string"`  → quoted, truncated to 32 chars + ellipsis.
 *   - everything else      → `String(value)` (typeof "number" / "boolean"
 *                            / "undefined" / "function" / "symbol" /
 *                            "bigint" all produce short literal strings).
 *
 * The output is purely diagnostic — never used in security decisions.
 */
export function summarizeUntrustedValue(value: unknown): string {
  if (typeof value === "object") {
    return value === null ? "null" : "[object]";
  }
  if (typeof value === "string") {
    // Two-stage cap. The first slice trims the raw char count to a
    // reasonable preview window; the second cap is applied AFTER
    // `JSON.stringify` because escaping can multiply the output size
    // by ~6× — every control character and every unpaired surrogate
    // serializes as a 6-character `\uHHHH` escape, so a 32-char string
    // of them balloons to almost 200 characters of JSON. The
    // post-stringify cap (64) keeps the rendered diagnostic bounded
    // regardless of the input's escape expansion. Truncated output ends
    // with the same `..."` shape as the pre-stringify path so the
    // abbreviation is visible.
    //
    // Neither cut separates the halves of a surrogate pair (`JSON.stringify`
    // keeps a pair as it is): the summary goes into `raiseError` messages,
    // which cross the wire in a `throw`, and since @wc-bindable/remote 0.13
    // a message holding an unpaired surrogate is replaced by a generic one.
    const POST_JSON_CAP = 64;
    const clipped = value.length > 32 ? sliceWithoutSplittingPair(value, 32) + "..." : value;
    const json = JSON.stringify(clipped);
    if (json.length <= POST_JSON_CAP) return json;
    // Reserve 4 chars for `..."` terminator so the final string is a
    // syntactically-recognizable truncated quoted-string.
    return sliceWithoutSplittingPair(json, POST_JSON_CAP - 4) + '..."';
  }
  return String(value);
}
