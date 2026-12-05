/**
 * Well-formed text for the `@wc-bindable/remote` wire.
 *
 * A string on the wire is a sequence of Unicode scalar values. Since
 * `@wc-bindable/remote` 0.13 a string (or an object key) that holds an
 * unpaired surrogate is not a `JsonValue`, so a value carrying one does not
 * cross:
 *
 * - the consumer (Shell side) rejects an `invoke` / `setWithAck` argument
 *   with `WC_BINDABLE_INVALID_JSON_VALUE` before sending it — for the
 *   best-effort `reportConfirmation` that failure only reaches
 *   `Stripe._logger`, and the Core never records the outcome;
 * - the producer (Core side) drops a property `update` (and lists the
 *   property in `getterFailures` on `sync`), so the browser keeps its stale
 *   value;
 * - a `throw` envelope whose `message` holds one is replaced by a generic
 *   `RemoteShellProxyError` (`WC_BINDABLE_REMOTE_THROW`) without the Core's
 *   `code`.
 *
 * The usual source is not the input but this package's own truncation: a
 * `slice()` that ends between the two halves of a pair (an emoji, a rare
 * kanji) leaves the high half alone. These helpers keep the text the package
 * builds itself well-formed. Pure functions with no dependencies, so the
 * browser and server graphs can both import them.
 */

function isHighSurrogate(unit: number): boolean {
  return unit >= 0xd800 && unit <= 0xdbff;
}

function isLowSurrogate(unit: number): boolean {
  return unit >= 0xdc00 && unit <= 0xdfff;
}

/** Whether `text` holds a surrogate code unit that is not part of a pair. */
export function hasUnpairedSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (isHighSurrogate(unit)) {
      // `charCodeAt` past the end is NaN, which is not a low surrogate.
      if (isLowSurrogate(text.charCodeAt(i + 1))) {
        i++;
        continue;
      }
      return true;
    }
    if (isLowSurrogate(unit)) return true;
  }
  return false;
}

/**
 * `text` with every unpaired surrogate replaced by U+FFFD — what
 * `String.prototype.toWellFormed` does (ES2024, outside this package's
 * ES2020 lib). Returns `text` itself when there is nothing to replace.
 */
export function toWellFormed(text: string): string {
  if (!hasUnpairedSurrogate(text)) return text;
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (isHighSurrogate(unit) && isLowSurrogate(text.charCodeAt(i + 1))) {
      out += text.slice(i, i + 2);
      i++;
    } else if (isHighSurrogate(unit) || isLowSurrogate(unit)) {
      out += "\uFFFD";
    } else {
      out += text[i];
    }
  }
  return out;
}

/**
 * `text.slice(0, end)`, except that a cut between the two halves of a
 * surrogate pair drops the high half too (the result is then one code unit
 * shorter). A well-formed `text` gives a well-formed result.
 */
export function sliceWithoutSplittingPair(text: string, end: number): string {
  if (end <= 0) return "";
  if (end >= text.length) return text;
  return isHighSurrogate(text.charCodeAt(end - 1)) ? text.slice(0, end - 1) : text.slice(0, end);
}
