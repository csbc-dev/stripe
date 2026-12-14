import { getConfig, getRemoteCoreUrl } from "../config.js";
import {
  IWcBindable, StripeStatus, StripeAmount, StripePaymentMethod, StripeError,
  StripeMode, IntentCreationResult, ConfirmationReport, IntentRequestHint,
  UnknownStatusDetail,
} from "../types.js";
// `StripeCore` itself is a node-only module (imports `node:crypto`). We only
// need the TYPE here — `_core: StripeCore | null`, `attachLocalCore(core:
// StripeCore)` — so `import type` keeps the Shell's browser module graph
// from transitively pulling `StripeCore.ts` at module-evaluation time.
// Runtime references go through `STRIPE_CORE_WC_BINDABLE` imported below.
import type { StripeCore } from "../core/StripeCore.js";
import { STRIPE_CORE_WC_BINDABLE } from "../core/wcBindable.js";
import { extractCardPaymentMethod } from "../internal/paymentMethodShape.js";
import {
  STRIPE_TAXONOMY_TOKEN_RE,
  STRIPE_ERROR_CODE_RE,
  STRIPE_CLASS_NAME_RE,
  STRIPE_TRANSIENT_CODES,
  clampErrorMessage,
  compactStripeError,
} from "../internal/errorTaxonomy.js";
import { raiseError } from "../raiseError.js";
import {
  createRemoteCoreProxy,
  WebSocketClientTransport,
  PENDING_LIMIT_ERROR_CODE,
  SHELL_PENDING_LIMIT_ERROR_CODE,
  type RemoteCoreProxy,
  type ClientTransport,
} from "@wc-bindable/remote";
import { bind } from "@wc-bindable/core";

/**
 * Minimal structural subset of `@stripe/stripe-js`'s `Stripe` / `Elements`
 * surface. Typed here rather than imported so `@stripe/stripe-js` stays a
 * truly-optional peer dependency and tests can inject a mock loader.
 *
 * 3DS resume is intentionally NOT modeled here. The post-redirect flow is
 * authoritatively driven server-side via `StripeCore.resumeIntent`, which
 * calls `provider.retrieveIntent` with the secret key. The earlier design
 * routed Stripe.js's own `stripe.retrievePaymentIntent(clientSecret)` /
 * `stripe.retrieveSetupIntent(clientSecret)` results through
 * `reportConfirmation`, but that path was a silent no-op after the
 * post-reload Core had no `_activeIntent` (see `_resumeFromRedirect`'s
 * docstring). Keeping those methods on this interface only grows the
 * loader contract — and the test fake surface — without any consumer.
 */
export interface StripeJsLike {
  elements(opts: { clientSecret: string; appearance?: Record<string, unknown> }): StripeElementsLike;
  confirmPayment(opts: {
    elements: StripeElementsLike;
    clientSecret?: string;
    confirmParams?: { return_url?: string };
    redirect?: "always" | "if_required";
  }): Promise<{ paymentIntent?: Record<string, unknown>; error?: Record<string, unknown> }>;
  confirmSetup(opts: {
    elements: StripeElementsLike;
    clientSecret?: string;
    confirmParams?: { return_url?: string };
    redirect?: "always" | "if_required";
  }): Promise<{ setupIntent?: Record<string, unknown>; error?: Record<string, unknown> }>;
}

export interface StripeElementsLike {
  create(type: "payment", opts?: Record<string, unknown>): StripePaymentElementLike;
  getElement(type: "payment"): StripePaymentElementLike | null;
}

export interface StripePaymentElementLike {
  mount(target: HTMLElement | string): void;
  unmount(): void;
  destroy(): void;
  on(event: "ready" | "change" | "loaderror", cb: (ev: Record<string, unknown>) => void): void;
}

/**
 * Loader signature — implementations take the publishable key and return
 * a Stripe.js instance. The default loader lazy-imports `@stripe/stripe-js`
 * but apps (and tests) can inject their own via `Stripe.setLoader`.
 */
export type StripeJsLoader = (publishableKey: string) => Promise<StripeJsLike>;

/**
 * Per-connection state the Shell needs to tell the producer's `sync`
 * snapshot apart from live `update` frames. Written by the transport
 * wrapper `Stripe._observeSyncFrames`; read by the `bind()` mirror. (Same
 * structure and names as s3-uploader's.)
 */
interface RemoteSession {
  /**
   * True once the `sync` response on this connection has been applied —
   * or, while it is still being handled, once the proxy has started to send
   * the calls it held back until then (see `_observeSyncFrames`). An
   * `update` that arrives before the response never reaches `bind()`
   * (`@wc-bindable/remote` ≥ 0.12 drops it), so this is a second guard
   * for that rule, kept for parity with s3-uploader.
   */
  synced: boolean;
  /**
   * True only while the proxy dispatches what a `sync` response delivers:
   * the snapshot, then any `update` it held while applying it. Cleared
   * before the first held call goes out.
   */
  applyingSync: boolean;
}

/**
 * Where the Shell's two "this failure has already been reported" signals
 * stood when an RPC was sent: `Stripe._remoteErrorSeq` and the connection it
 * counts on, and `Stripe._connectionFailureSeq`. See `Stripe._coreErrorWindow`,
 * `_coreErrorPublishedSince` and `_connectionFailureReportedSince`.
 */
interface CoreErrorWindow {
  readonly session: RemoteSession | null;
  readonly coreErrors: number;
  /**
   * `Stripe._connectionFailureSeq` when the RPC was sent: the WebSocket
   * failure handler has reported a drop since then iff the counter moved.
   * Same field as s3-uploader's `ErrorWindow.connectionFailures`.
   */
  readonly connectionFailures: number;
}

/**
 * The payment this element has sent to Stripe: an intent that confirm was
 * called for, or one resumed after the 3DS redirect. Holds the `clientSecret`
 * so the element can resume it on another connection (SPEC §5.4); kept in a
 * `#private` field only.
 */
interface SentPayment {
  readonly intentId: string;
  readonly clientSecret: string;
  readonly mode: StripeMode;
  /**
   * What is known about it:
   * - `open`: it may still charge, or may have. Not known, or in progress at
   *   Stripe; the app sees `processing` for both and cannot tell them apart.
   * - `action`: it waits for the customer (a 3DS challenge, a voucher).
   * - `paid`.
   */
  outcome: "open" | "action" | "paid";
  /** The element shows this payment right now, on this connection. */
  shown: boolean;
  /** The `_prepareGeneration` that deals with it; an event of an earlier one does not count. */
  generation: number;
  /** The confirm call of this page has not settled: its answer is still to come. */
  running: boolean;
  /** `reset()` / `abort()` came since: do not wait for that answer, cancel. */
  discarded: boolean;
  /** Read from the redirect URL; the Core has not confirmed yet that it is the customer's. */
  fromUrl: boolean;
  /** What was last asked of it, for when the answer of confirm arrives after all. */
  then: Settlement;
}

/**
 * What to do with a sent payment besides showing how it ended:
 * - `show`: nothing, a failure included (the 3DS return);
 * - `prepare`: if it failed, cancel it and show a new form;
 * - `abort`: cancel it, whatever its state.
 */
type Settlement = "show" | "prepare" | "abort";

/** Where an RPC of one prepare goes, even after the element has moved on to another connection. */
interface CoreLink {
  readonly proxy: RemoteCoreProxy | null;
  readonly core: StripeCore | null;
}

/**
 * Deadline of every RPC that waits for Stripe (`requestIntent`,
 * `reportConfirmation`, `cancelIntent`, `resumeIntent`). Without one, a server
 * that stopped answering left `prepare()`, `submit()`, `abort()` and the
 * disconnect cleanup waiting forever, and the old WebSocket open (SPEC §8).
 */
const CORE_RPC_TIMEOUT_MS = 60_000;
const TIMEOUT_CODE = "WC_BINDABLE_TIMEOUT";

/**
 * The intent inside a Stripe.js error that only says "this intent is past
 * that step": confirming a payment that already went through answers with
 * `payment_intent_unexpected_state` and the intent itself. That is the result
 * of the payment, not a failure of it. `undefined` for any other error.
 */
function settledIntentOf(error: Record<string, unknown>): Record<string, unknown> | undefined {
  if (error.code !== "payment_intent_unexpected_state" && error.code !== "setup_intent_unexpected_state") return undefined;
  const intent = error.payment_intent ?? error.setup_intent;
  if (!intent || typeof intent !== "object") return undefined;
  const status = (intent as Record<string, unknown>).status;
  return status === "succeeded" || status === "requires_capture" || status === "processing"
    ? intent as Record<string, unknown>
    : undefined;
}

/**
 * Whether an error of the confirm call is Stripe's definite "no": the card was
 * declined, or the request was refused, so nothing was charged. Everything else
 * (a connection error, a 5xx, a lock held by another request for the same
 * intent, an exception of unknown origin) only says that no answer arrived.
 *
 * `retry`: the answer to an earlier confirm of the same intent was lost. An
 * incomplete form or a refused request then speaks for this attempt only; what
 * settles both is the state of the intent itself.
 */
function isRefusal(error: unknown, retry: boolean): boolean {
  if (!error || typeof error !== "object") return false;
  const e = error as Record<string, unknown>;
  const intent = (e.payment_intent ?? e.setup_intent) as { status?: unknown } | null | undefined;
  if (intent?.status === "requires_payment_method" || intent?.status === "canceled") return true;
  if (retry || e.code === "payment_intent_unexpected_state" || e.code === "setup_intent_unexpected_state") return false;
  if (typeof e.code === "string" && STRIPE_TRANSIENT_CODES.has(e.code)) return false;
  return e.type === "card_error" || e.type === "validation_error" || e.type === "invalid_request_error";
}

/** The Core inputs the Shell forwards (`wcBindable.inputs`). */
type RemoteInputName = "mode" | "amountValue" | "amountCurrency" | "customerId";

/**
 * The `since` argument of `Stripe._setErrorStateFromUnknown` for a failure of
 * the Shell's own work — Stripe.js load / mount / confirm, the WebSocket
 * bootstrap. No RPC was sent, so no Core publish can be its notification and
 * the Shell always reports it itself.
 */
const SHELL_SIDE_FAILURE = null;

/**
 * The code namespace the wc-bindable protocol reserves for itself, and the one
 * code in it that can stand for a failure inside the Core.
 */
const PROTOCOL_CODE_PREFIX = "WC_BINDABLE_";
const REMOTE_THROW_CODE = "WC_BINDABLE_REMOTE_THROW";

/**
 * The two codes `@wc-bindable/remote` uses, outside the reserved namespace,
 * for a call it declined at a pending-call limit without starting it: the
 * consumer's `maxPendingInvocations` (`WCB_REMOTE_PENDING_LIMIT`, the call is
 * never sent) and the producer's `maxPendingCalls`
 * (`WCB_REMOTE_SHELL_PENDING_LIMIT`, answered before the Core is touched).
 * Both limits are on by default since remote 0.13 (1 024 each), and a
 * server may set `maxPendingCalls` lower.
 */
const PENDING_LIMIT_CODES: ReadonlySet<string> = new Set([
  PENDING_LIMIT_ERROR_CODE,
  SHELL_PENDING_LIMIT_ERROR_CODE,
]);

/**
 * `true` when a rejected RPC failed in the remote layer itself rather than
 * inside a Core command, so the Core never ran it and published nothing for
 * it: a consumer-side code (`WC_BINDABLE_TIMEOUT`, `_DISPOSED`,
 * `_TERMINAL_FAILURE`, `_SYNC_TIMEOUT`, `_PROTOCOL_ERROR` for a refused
 * `sync` or a malformed reply, `_INVALID_JSON_VALUE` for an argument refused
 * before sending, …), a producer-side refusal made before the Core is
 * touched (`_UNDECLARED_COMMAND`, `_UNDECLARED_INPUT`, `_PROTOCOL_ERROR`,
 * …), or a call declined at a pending-call limit (`PENDING_LIMIT_CODES`).
 * `WC_BINDABLE_REMOTE_THROW` is the exception: the producer substitutes it
 * for a Core throw whose own code sits in the reserved namespace, so it can
 * be a Core failure. The Core's own codes are lower-case, so neither
 * namespace can hide one. Same rule, pending-limit codes included, as
 * s3-uploader's helper of the same name.
 */
function isRemoteLayerFailure(error: unknown): boolean {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  if (typeof code !== "string") return false;
  if (PENDING_LIMIT_CODES.has(code)) return true;
  return code.startsWith(PROTOCOL_CODE_PREFIX) && code !== REMOTE_THROW_CODE;
}

/**
 * Node-safe `HTMLElement` base. The `<stripe-checkout>` Shell is a browser
 * component — under a browser (and under jsdom in tests) this resolves to
 * the real `HTMLElement` constructor and behavior is unchanged. In plain
 * Node (SSR frameworks, test pre-scanners, tooling that walks module graphs
 * through the browser barrel), `HTMLElement` is undefined and the raw
 * `class X extends HTMLElement` form crashes at module-evaluation time with
 * `ReferenceError: HTMLElement is not defined`. Swapping in an empty class
 * on that path lets the module evaluate without error; `customElements` is
 * also absent in plain Node, so the class still cannot actually be used as
 * a DOM custom element — the fallback only keeps `import` from exploding,
 * it does not pretend the component works on the server. The `/server`
 * subpath remains the supported Node-side entry.
 */
const HTMLElementCtor: typeof HTMLElement =
  typeof HTMLElement !== "undefined"
    ? HTMLElement
    // Node-side fallback. The class is reachable only because some tooling
    // chains (SSR pre-render, bundler graph walks) evaluate the browser
    // barrel under plain Node — see the docstring above. *Importing* must
    // not throw; *instantiating* should, because none of the DOM API the
    // Shell relies on (`getAttribute`, `appendChild`, `dispatchEvent`, …)
    // exists here, and a swallowed instantiation would surface as an
    // ambiguous `TypeError: this.getAttribute is not a function` deep in
    // a later `_syncInput` / mount path. Fail loud at construction time so
    // the actual misuse — wrong entry point — is visible at the call site.
    : (class {
      constructor() {
        throw new Error(
          "[@csbc-dev/stripe] <stripe-checkout> cannot be instantiated outside a browser. "
          + "Use @csbc-dev/stripe/server for Node-side StripeCore/StripeSdkProvider.",
        );
      }
    } as unknown as typeof HTMLElement);

/**
 * Browser shell for `<stripe-checkout>`. Mounts Stripe's Payment Element in a
 * slot inside this component, drives the confirmation flow, and reports
 * outcomes back to the Core over the wc-bindable wire.
 *
 * The card payload never crosses this component's JS. Elements renders an
 * iframe that talks directly to Stripe — our code handles only the
 * clientSecret (in memory, never observable) and the non-sensitive result
 * (paymentMethod id + brand + last4).
 */
export class Stripe extends HTMLElementCtor {
  /**
   * Stripe error taxonomy constants are hoisted to
   * `internal/errorTaxonomy.ts` so the Core's wire-side allowlist and
   * this Shell's purely-local allowlist cannot drift. The Core sanitizes
   * its wire emissions, but `_setErrorStateFromUnknown` is also reachable
   * from purely-local error sources (transport throws, key-change cmd
   * rejections, attribute-warning paths) that never touched the Core's
   * sanitizer — the local gate has to use the same allowlist.
   *
   * `private static` aliases keep the existing call sites
   * (`Stripe._STRIPE_TAXONOMY_TOKEN_RE.test(...)`) compiling unchanged
   * while the source of truth is shared.
   */
  private static readonly _STRIPE_TAXONOMY_TOKEN_RE = STRIPE_TAXONOMY_TOKEN_RE;
  private static readonly _STRIPE_ERROR_CODE_RE = STRIPE_ERROR_CODE_RE;
  private static readonly _STRIPE_CLASS_NAME_RE = STRIPE_CLASS_NAME_RE;

  /**
   * Validate a Stripe-taxonomy token before it is forwarded to the
   * `error` observable / `stripe-checkout:error` detail. Returns the
   * input string on pass, `undefined` on fail (drop the token, keep the
   * surrounding error shape valid).
   */
  private static _safeToken(value: unknown, re: RegExp): string | undefined {
    return typeof value === "string" && re.test(value) ? value : undefined;
  }
  /**
   * `type` accepts both lowercase taxonomy and PascalCase SDK class shapes.
   */
  private static _safeType(value: unknown): string | undefined {
    if (typeof value !== "string") return undefined;
    return Stripe._STRIPE_TAXONOMY_TOKEN_RE.test(value) || Stripe._STRIPE_CLASS_NAME_RE.test(value)
      ? value
      : undefined;
  }

  /**
   * Default Stripe.js loader. Captured as a frozen reference so
   * `resetLoader()` can restore it after a `setLoader()` override without
   * the caller having to cache the original themselves.
   */
  private static readonly _DEFAULT_LOADER: StripeJsLoader = async (key: string) => {
    // @ts-ignore — @stripe/stripe-js is an optional peer dep. In this
    // package's dev tree it IS resolvable (devDependencies pins it for
    // testing), but downstream apps that omit the peer per
    // peerDependenciesMeta.optional must still compile. `@ts-expect-error`
    // would emit `TS2578: Unused '@ts-expect-error' directive` here
    // because the typings DO resolve locally — leaving us with the worse
    // tradeoff of failing this package's own build for downstream
    // robustness. `@ts-ignore` silences only when needed.
    const mod = await import("@stripe/stripe-js");
    const loadStripe = (mod as { loadStripe?: (k: string) => Promise<unknown> }).loadStripe;
    if (!loadStripe) {
      raiseError("@stripe/stripe-js has no loadStripe export.");
    }
    const s = await loadStripe(key);
    if (!s) {
      raiseError("loadStripe returned null (blocked / offline / invalid key).");
    }
    return s as StripeJsLike;
  };

  /**
   * Shared Stripe.js loader. Swapped in tests via `Stripe.setLoader(mock)`.
   * Default path lazy-imports `@stripe/stripe-js` so the peer dep only
   * resolves at first use — apps that never hit the browser Shell (server-
   * only consumers) never need it installed.
   */
  private static _loader: StripeJsLoader = Stripe._DEFAULT_LOADER;

  /**
   * Override the Stripe.js loader. Primary use: tests inject a mock that
   * never actually hits Stripe. Also a fallback for apps bundling their own
   * `@stripe/stripe-js` under an alias.
   *
   * Global static state: the override applies to EVERY `<stripe-checkout>`
   * element in the same module realm. Test suites that run side-by-side
   * (vitest file-isolation boundaries, parallel describe blocks) MUST
   * call `resetLoader()` in `afterEach` / teardown to prevent cross-test
   * leakage — a mock installed by test A can otherwise be observed by
   * test B's `<stripe-checkout>` if B forgot to override.
   */
  static setLoader(loader: StripeJsLoader): void {
    // Reject non-function inputs at the entry point so a misuse fails loudly
    // here instead of surfacing as a `TypeError: Stripe._loader is not a
    // function` deep inside `_ensureStripeJs` after a partial async setup.
    // Same defensive shape as `registerIntentBuilder` /
    // `registerWebhookHandler` on the Core.
    //
    // NOTE: This deliberately does NOT match `setLogger`, which silently
    // coerces non-function inputs to a no-op. The asymmetry is intentional:
    // a missing logger fails open (cleanup proceeds, observability is the
    // only thing degraded), but a missing loader fails closed (no Stripe.js
    // → no Elements → no payment can complete). A coerced no-op loader
    // would manifest as a confusing async hang on the first prepare()
    // instead of a synchronous, easy-to-read setup-time error.
    if (typeof loader !== "function") {
      raiseError("setLoader requires a function.");
    }
    Stripe._loader = loader;
  }

  /**
   * Restore the default Stripe.js loader. Intended for test teardown;
   * apps in production rarely need to call this. Complements `setLoader`.
   *
   * Returning to the default is idempotent — calling `resetLoader()`
   * twice is a no-op.
   */
  static resetLoader(): void {
    Stripe._loader = Stripe._DEFAULT_LOADER;
  }

  /**
   * Optional logger sink for shell-side cleanup / lifecycle warnings that
   * cannot reach a regular `addEventListener` listener.
   *
   * The `_disposeRemoteWithBestEffortReset` cleanup runs AFTER the element
   * has been DOM-detached (`disconnectedCallback`), so any
   * `this.dispatchEvent(...)` inside that path only reaches listeners that
   * were attached directly via `el.addEventListener(...)` — bubbling no
   * longer leaves the element. Production operators usually wire
   * observability at the `document` / global level, which never sees those
   * events. This logger gives a single global sink for those failure phases
   * (cancelIntent / reset / unbind / proxy.dispose / ws.close).
   *
   * Default is a no-op so the path stays silent unless the integrator
   * explicitly opts in. Logger receives `(phase: string, error: unknown)`
   * — the same payload the `stripe-checkout:dispose-warning` event detail
   * carries.
   *
   * `private` so external code cannot bypass the `setLogger` typeof guard
   * by writing `Stripe._logger = badLogger` directly. Mirrors `_loader` —
   * the only supported entry points are `setLogger` / `resetLogger`.
   */
  private static _logger: (phase: string, error: unknown) => void = () => {};

  /**
   * Install a logger sink. Mirrors `setLoader` / `resetLoader` — global
   * static state shared by every `<stripe-checkout>` element in the
   * module realm. Tests calling `setLogger()` should call `resetLogger()`
   * in teardown to prevent cross-test leakage.
   *
   * Asymmetry with `setLoader` — intentional, documented here so the
   * misuse is not surprising:
   *
   * - `setLoader(null)` THROWS via `raiseError`. The loader is on the
   *   critical path; a coerced no-op loader would manifest as a
   *   confusing async hang on the first `prepare()` instead of a
   *   synchronous, easy-to-read setup-time error.
   * - `setLogger(null)` / `setLogger(undefined)` SILENTLY COERCES to
   *   the default no-op logger. The logger is observability-only;
   *   failing closed (cleanup paths stop logging) is preferable to
   *   failing loud (raise at every cleanup site).
   *
   * The asymmetry means `null` is NOT a "reset" pattern for either —
   * use `resetLogger()` / `resetLoader()` explicitly. Passing `null`
   * to `setLogger` reaches the no-op default by coincidence of the
   * coerce-on-non-function rule; passing `null` to `setLoader` raises
   * because the typeof guard rejects non-functions.
   */
  static setLogger(logger: (phase: string, error: unknown) => void): void {
    Stripe._logger = typeof logger === "function" ? logger : (() => {});
  }

  /**
   * Restore the default no-op logger.
   */
  static resetLogger(): void {
    Stripe._logger = () => {};
  }

  static wcBindable: IWcBindable = {
    protocol: "wc-bindable",
    version: 1,
    // Deep-copy each descriptor object (not just the outer array) so a caller
    // that mutates `Stripe.wcBindable.properties[0].event = "x"` via an `as
    // any` cast cannot also mutate `STRIPE_CORE_WC_BINDABLE.properties[0]`
    // and thereby rewrite the Core's event contract for every consumer. The
    // array-level spread alone kept element identity shared, leaving that
    // hole open; the element-level spread closes it. TypeScript `readonly`
    // is only a compile-time guard.
    properties: [
      ...STRIPE_CORE_WC_BINDABLE.properties.map(p => ({ ...p })),
      { name: "trigger", event: "stripe-checkout:trigger-changed" },
    ],
    // Same rationale as `properties` above — copy each input descriptor so
    // field-level mutation on `Stripe.wcBindable.inputs[i]` does not leak
    // through to the Core's descriptor. Array spread alone (the old shape)
    // only guarded against push/splice on the container.
    inputs: STRIPE_CORE_WC_BINDABLE.inputs
      ? STRIPE_CORE_WC_BINDABLE.inputs.map(i => ({ ...i }))
      : undefined,
    // Deliberately NOT forwarding the Core's full command surface. Only the
    // four orchestration methods the Shell itself implements publicly:
    // `prepare()` (create intent + mount Elements), `submit()` (confirm),
    // `reset()`, `abort()`. The Core's internal RPCs (`requestIntent`,
    // `reportConfirmation`, `cancelIntent`, `resumeIntent`) must not be
    // invoked from outside the Shell — doing so bypasses the Elements
    // lifecycle and leaves observable state inconsistent. Same pattern
    // s3-uploader and ai-agent use.
    commands: [
      { name: "prepare", async: true },
      { name: "submit", async: true },
      { name: "reset" },
      { name: "abort", async: true },
    ],
  };

  static get observedAttributes(): string[] {
    // `return-url` intentionally absent — it is read inside `submit()`
    // (`this.returnUrl`), never synced to Core or cached on change, so
    // observing it would just pay the mutation-tick cost for a no-op
    // branch.
    return ["mode", "amount-value", "amount-currency", "customer-id", "publishable-key"];
  }

  private _core: StripeCore | null = null;
  /**
   * Snapshot of the Core's `_target` taken at `attachLocalCore` time
   * so `disconnectedCallback` can restore it. The earlier shape
   * always restored to the Core itself (`core._setEventTarget(core)`),
   * which is correct only for Cores that were constructed with no
   * `target` option (the constructor default). A Core built with
   * `new StripeCore(provider, { target: customEventTarget })` would
   * have its original target silently lost on disconnect, breaking
   * the host's expectation that the Core continues firing events on
   * the configured sink after the Shell detaches.
   */
  private _coreOriginalTarget: EventTarget | null = null;
  private _proxy: RemoteCoreProxy | null = null;
  private _remoteValues: Record<string, unknown> = {};
  private _unbind: (() => void) | null = null;
  private _ws: WebSocket | null = null;
  /**
   * AbortController bundling every WebSocket lifecycle listener
   * (`open` / `error` / `close`) registered in `_initRemote`. Abort on
   * `_disposeRemote` (and on `_initRemote`'s own error path before
   * rethrow) so the closures — which capture `this` — can no longer
   * keep the Shell alive after the WS terminates. Without the abort,
   * the `{ once: true }` listeners self-clean only when the matching
   * event actually fires; a WS that is GC'd in some other path
   * (forced close from the parent realm, transport polyfill) would
   * never trigger the event and the closures would retain `this`
   * indefinitely. Mirrors the pattern used in
   * `_disposeRemoteWithBestEffortReset` for proxy cleanup ordering.
   */
  private _wsListenerAbort: AbortController | null = null;
  private _trigger: boolean = false;
  /**
   * Monotonic counter bumped on every `trigger = true` false→true edge.
   * Each setter's `.finally()` handler snapshots the value at its
   * trigger and only resets `_trigger = false` if the snapshot still
   * matches the current counter. Without this, two rapid
   * `false → true` writes against the same in-flight `submit()` promise
   * attach two `.finally()` chains: when submit resolves, the FIRST
   * `.finally` flips `_trigger` to false (and dispatches `false`), and
   * the second sees `_trigger = false` and does nothing — visually a
   * spurious off-pulse even though the user's last write was `true`.
   * The generation check makes only the most-recent setter's
   * `.finally` authoritative.
   */
  private _triggerGeneration: number = 0;
  private _errorState: StripeError | null = null;
  private _hasLocalError: boolean = false;
  /**
   * Monotonic count of non-null `error` values the remote Core PUBLISHED —
   * i.e. delivered by an `update` frame after the current connection's
   * initial `sync` snapshot was applied (see `_countsAsCorePublish`).
   *
   * Every RPC whose rejection the Shell reports snapshots it immediately
   * before sending (`_coreErrorWindow`). On rejection,
   * `_coreNotificationOf` / `_coreErrorPublishedSince` return the error the
   * Core published for THIS call, if any: `_setErrorStateFromUnknown` then
   * leaves the report to the `bind()` mirror (which already dispatched it,
   * `declineCode` / `type` intact), and the 3DS resume classification reads
   * its `code`. An error the Core published before the RPC was sent never
   * stands in for the RPC's own failure.
   *
   * What is NOT counted, and why (same rule as s3-uploader's counter):
   * - `null`. The Core clears its slot (`_setError(null)`) at the start of
   *   a command; that is not a reported failure. Counting it made a resume
   *   that merely reached the Core read as "the Core answered" even when
   *   its provider call then failed transiently.
   * - The `sync` snapshot, and the `update`s the proxy delivers with it
   *   (those it held while applying the snapshot). They describe Core state
   *   from BEFORE the producer processed anything this connection sent: the
   *   proxy sends no call until it has applied the snapshot. Yet an RPC can
   *   take its window before the snapshot arrives — the connect-time input
   *   `setWithAck`s and the post-redirect resume (the pre-sync window, see
   *   `_observeSyncFrames`) — so an error they carry would look like that
   *   RPC's publish.
   * - An `update` that arrives before the `sync` response: equally stale,
   *   and `@wc-bindable/remote` ≥ 0.12 drops it before it reaches `bind()`
   *   (`RemoteSession.synced` guards it as well).
   *
   * Never reset: a reset could make a pre-reset publish look unseen to a
   * window taken before it. Windows are scoped to their `RemoteSession`
   * instead, and `_endRemoteSession` closes the session, so a publish on one
   * connection never pairs with an RPC sent on another.
   */
  private _remoteErrorSeq: number = 0;
  /**
   * Monotonic count of WebSocket failures the `onFail` handler in
   * `_initRemote` reported (`transport_unavailable`). Every RPC the Shell
   * reports on `el.error` snapshots it in its window (`_coreErrorWindow`).
   * A rejection that arrives after the counter moved — the
   * `WC_BINDABLE_DISPOSED` that `_disposeRemote` gives every pending
   * `requestIntent` / `resumeIntent` / `setWithAck` — is a consequence of
   * the drop that has already been reported, so it adds no second
   * `stripe-checkout:error` and does not replace `transport_unavailable` on
   * `el.error` (see `_setErrorStateFromUnknown`). Same counter, same rule as
   * s3-uploader's `_connectionFailureSeq`.
   *
   * Never reset, like `_remoteErrorSeq`. In local mode there is no
   * WebSocket and it never moves.
   */
  private _connectionFailureSeq: number = 0;
  /** The error value whose delivery last advanced `_remoteErrorSeq`. */
  private _lastPublishedRemoteError: StripeError | null = null;
  /**
   * Sync bookkeeping for the current remote connection; `null` while no
   * proxy is attached. Replaced (never reused) by every `_connectRemote`,
   * so a late frame from a torn-down transport cannot mark the new
   * connection synced, and a window taken on one connection never matches
   * an error published on the next.
   */
  private _remoteSession: RemoteSession | null = null;

  /**
   * Stripe.js instance + the Elements group scoped to the active intent.
   * Re-created on every `requestIntent` success because Elements needs the
   * fresh clientSecret baked in at `stripe.elements({ clientSecret })` time.
   */
  private _stripeJs: StripeJsLike | null = null;
  /**
   * Publishable key the cached `_stripeJs` was initialized with. Tracked
   * so `publishable-key` attribute changes can invalidate a stale cache —
   * a `pk_A`-bound Stripe.js instance must NEVER be reused once the
   * element is reconfigured to `pk_B`, since the two keys likely point
   * at different Stripe accounts/environments and reuse would route
   * payment method submissions to the wrong account.
   */
  private _stripeJsKey: string = "";
  private _elements: StripeElementsLike | null = null;
  private _paymentElement: StripePaymentElementLike | null = null;
  /**
   * The clientSecret for the active intent. A `#private` field: no property,
   * attribute or CustomEvent detail carries it, and page script cannot read it
   * off the element. The only sinks are `stripe.elements({ clientSecret })` at
   * mount time, the confirm call, and the `resumeIntent` RPC (SPEC §5.2
   * non-exposure invariant).
   */
  #clientSecret: string = "";
  /**
   * The payment this element has sent to Stripe, from the moment confirm is
   * called. While it is set the element creates no other intent: `prepare()`
   * and auto-prepare first ask the Core how it ended. The charge may have gone
   * through while the WebSocket was down or the answer was lost, and a fresh
   * form would let the customer pay twice.
   *
   * It is forgotten in three cases only:
   * - Stripe refused it for certain (`isRefusal`);
   * - its cancel succeeded, or Stripe has no such intent;
   * - `reset()`, once the app has been shown that it is `paid` or waits for the
   *   customer. An `open` one stays: the app cannot know what it discards.
   * No event forgets it. Events arrive late, and cross a `reset()` on the wire.
   */
  #payment: SentPayment | null = null;
  /**
   * Id of the last intent that confirm was called for, or that was resumed,
   * unless Stripe refused it. Such an intent is the customer's payment, not an
   * orphan: removing the element must not cancel it. Stripe would accept the
   * cancel for an authorized manual capture and for a voucher waiting to be paid.
   */
  private _sentIntentId: string | null = null;
  /**
   * The work on `#payment`, or of `abort()`, that is under way. There is one at
   * a time: two resumes at once would supersede each other on the Core.
   * `prepare()` and `submit()` wait for it.
   */
  private _recovery: { readonly then: Settlement; readonly work: Promise<void> } | null = null;
  /**
   * The failure events held back by `_holdFailures` while an old confirmation
   * is settled or cancelled; `null` otherwise. "That confirm never happened" is an answer
   * the element acts on (it prepares again), not a failed payment to tell the
   * customer about. A supersede drops it: the next attempt reports its own.
   */
  private _heldFailures: Set<"status" | "error"> | null = null;
  /** Callbacks that stop the waits of a superseded prepare (`_untilSuperseded`). */
  private _supersedeWaiters: Set<() => void> = new Set();
  /** Appearance API payload (SetonProperty only; no attribute mirror). */
  private _appearance: Record<string, unknown> | undefined = undefined;
  /** Slot host element the payment Element mounts into. */
  private _mountHost: HTMLDivElement | null = null;
  /**
   * In-flight `prepare()` promise. Returned to concurrent callers so the
   * intent-create + Elements-mount pipeline runs exactly once even when
   * `submit()`, an auto-prepare hook, and a manual `prepare()` race on
   * connect. Cleared whether the promise fulfills or rejects — a failed
   * prepare should not wedge the element; the next call retries.
   */
  private _preparePromise: Promise<void> | null = null;
  /**
   * Dedupe guard for `submit()`. A double-click (or two sources calling
   * submit back-to-back) must not fire two `confirmPayment` calls for
   * the same intent — doing so lets the later result overwrite the
   * earlier one even though the Core only accepts one decisive outcome
   * per intent generation. Subsequent calls while a submit is in flight
   * return the same promise.
   */
  private _submitPromise: Promise<void> | null = null;
  /**
   * Monotonic counter bumped by any invalidation path that must stop an
   * in-flight `prepare()` — `_invalidateForKeyChange`, `reset()`,
   * `abort()`, `disconnectedCallback()`. Each `prepare()` snapshots it
   * at start and checks after every await — if the value advanced
   * mid-flight, the prepare has been superseded and must not proceed
   * to mount Elements / commit `_preparedMode`.
   */
  private _prepareGeneration: number = 0;
  /**
   * Classifies the most recent `_prepareGeneration` bump.
   *
   * - `false`: caused by `_invalidateForKeyChange`. The config changed
   *   but the element is still supposed to render — the prepare cleanup
   *   auto-retries so the new config converges.
   * - `true`:  caused by `reset()` / `abort()` / `disconnectedCallback()`.
   *   The user asked for terminal idle (or the element was removed) —
   *   auto-retry would silently undo that request. Cleanup MUST NOT
   *   re-fire `_maybeAutoPrepare`.
   *
   * Only read inside the prepare cleanup. Each invalidation sets the
   * flag fresh, so stickiness between unrelated supersedes is harmless.
   */
  private _supersedeIsUserAbort: boolean = false;
  /**
   * Count of the user-abort bumps. `submit()` compares it across its waits: a
   * key change right after a `reset()` overwrites `_supersedeIsUserAbort`.
   */
  private _userAborts: number = 0;
  /**
   * Set true while the Core is being asked about `#payment`
   * (`_showConfirmation`), the 3DS return included.
   */
  private _resuming: boolean = false;
  /**
   * Set once a resume has run to terminal (successful `_coreResume` OR a
   * swallowed Core-decisive error) on this element instance. Prevents
   * re-resume when `attachLocalCore` is called after `_connectRemote` or
   * vice versa.
   *
   * Lifetime: persists across `reset()` / `abort()` so the user-asked
   * idle on a resumed session does not silently re-hydrate from the
   * still-present URL params. `disconnectedCallback` DOES clear it,
   * because moving the same element instance out of and back into the
   * DOM is the documented "fresh page lifecycle" boundary — the
   * auto-prepare pipeline already treats `disconnectedCallback →
   * connectedCallback` as a session reset, and `_resumed` must match.
   * Without the disconnect-clear, an element moved between containers
   * by a framework's portal / teleport would refuse to fire resume on
   * the second mount even after a fresh 3DS redirect URL arrived in
   * between. A different element instance gets fresh defaults from the
   * class field declaration.
   */
  private _resumed: boolean = false;
  /**
   * Mode ("payment" | "setup") captured at prepare() success. submit()
   * uses this — NOT `this.mode` — to pick confirmPayment vs confirmSetup.
   * This keeps the confirm call aligned with the intent that was actually
   * created server-side, even if the `mode` attribute is flipped between
   * prepare() and submit(). A mode switch after prepare is a user error
   * that requires an explicit `reset()` + re-prepare, surfaced via the
   * `stripe-checkout:stale-config` event.
   */
  private _preparedMode: StripeMode | null = null;
  /** Intent id returned by the prepare-time requestIntent call. */
  private _preparedIntentId: string | null = null;
  /**
   * Latched flag so the `stripe-checkout:missing-return-url-warning` event
   * fires at most once per prepare lifecycle (cleared in
   * `_teardownElements`). Prevents a click-heavy checkout flow from
   * drowning listeners in repeat warnings.
   */
  private _warnedMissingReturnUrl: boolean = false;
  /**
   * Latched flag for the dangerous-return-url getter warning. Every
   * `submit()` re-reads `this.returnUrl`, so without this latch a
   * dangerous attribute would dispatch
   * `stripe-checkout:input-warning` on every read — submit dedup, the
   * missing-return-url branch, observability subscribers, etc. each
   * touch the getter once. Cleared in `_teardownElements` (same as
   * `_warnedMissingReturnUrl`) so a fresh prepare lifecycle can fire
   * the warning again if the dangerous value is still set.
   */
  private _warnedDangerousReturnUrl: boolean = false;

  constructor() {
    super();
    // Both modes dispatch the Core's transitions on this element (local mode
    // directly, remote mode through `bind()`), so one listener sees them all.
    // Registered first, so it can hold an event back from every other listener.
    const hold = (kind: "status" | "error", e: Event): void => {
      if (!this._heldFailures) return;
      this._heldFailures.add(kind);
      e.stopImmediatePropagation();
    };
    this.addEventListener("stripe-checkout:status-changed", (e) => {
      if (e.target !== this) return;
      const status = (e as CustomEvent).detail as StripeStatus;
      const payment = this.#payment?.generation === this._prepareGeneration ? this.#payment : null;
      if (payment && payment.outcome !== "paid") {
        // Failed after all: there is nothing left to keep on display, so the
        // next `prepare()` may settle it and start over.
        if (status === "failed") payment.shown = false;
        if (status === "succeeded") payment.shown = true;
        this._noteOutcome(payment, status);
      }
      if (status === "failed") hold("status", e);
      if (status === "succeeded") {
        // A Shell-side error of an earlier attempt must not stand next to a
        // success the webhook reported.
        this._clearErrorState();
      }
    });
    this.addEventListener("stripe-checkout:error", (e) => {
      if (e.target === this && (e as CustomEvent).detail) hold("error", e);
    });
  }

  private get _hasCore(): boolean {
    return this._core !== null || this._isRemote;
  }

  private get _isRemote(): boolean {
    return this._proxy !== null;
  }

  /**
   * Best-effort `Stripe._logger` invocation. Static logger may have been
   * replaced by app code with a function that throws (misuse: logger
   * itself accesses a sandboxed API, or wraps a third-party sink whose
   * own implementation panics). The cleanup paths that route through
   * the logger — `_disposeRemoteWithBestEffortReset.reportFailure`,
   * `disconnectedCallback`, `abort()`, `set trigger`, etc. — are
   * resilience paths whose forward progress matters more than logging.
   * Centralizing the `try { ... } catch { ... }` idiom here keeps the
   * five repeated call sites from drifting in error-suppression
   * semantics and makes the "logger never throws into cleanup" contract
   * a single line of code instead of an idiom-by-convention.
   */
  private _safeLog(phase: string, error: unknown): void {
    try { Stripe._logger(phase, error); }
    catch { /* a misbehaving logger must not break the surrounding path */ }
  }

  // --- Remote wiring ---

  private _initRemote(): void {
    const url = getRemoteCoreUrl();
    if (!url) {
      raiseError("remote.enableRemote is true but remoteCoreUrl is empty. Set remote.remoteCoreUrl or STRIPE_REMOTE_CORE_URL.");
    }
    const ws = new WebSocket(url);
    this._ws = ws;
    const abort = new AbortController();
    this._wsListenerAbort = abort;
    let opened = false;
    let failed = false;
    ws.addEventListener("open", () => { opened = true; }, { once: true, signal: abort.signal });
    // Strip secrets before letting the URL flow into observable error
    // state. `_setErrorState` writes through to `el.error`, the
    // `stripe-checkout:error` event detail, and (when remote logging is
    // wired) wire payloads. Operators sometimes carry a session token in
    // a query parameter, or — less recommended but seen in the wild —
    // basic-auth credentials in the userinfo of the WebSocket URL. None
    // of those should reappear on the DOM. Reduce to `protocol//host
    // /path` and drop `username`, `password`, `search`, and `hash`.
    // Falls back to a fixed placeholder if URL parsing fails (we still
    // tried to construct the WebSocket above, so a parse failure here
    // would be exotic — but never echo the raw string).
    let safeUrl: string;
    try {
      const u = new URL(url);
      u.username = "";
      u.password = "";
      u.search = "";
      u.hash = "";
      safeUrl = u.toString();
    } catch {
      safeUrl = "<unparseable>";
    }
    const onFail = (): void => {
      if (failed) return;
      failed = true;
      if (this._ws !== ws) return;
      // This drop is the one failure reported for whatever is in flight:
      // `_disposeRemote()` below rejects every pending RPC with
      // `WC_BINDABLE_DISPOSED`, and `_setErrorStateFromUnknown` drops each of
      // those rejections because this counter moved after its window was
      // taken. The event subscribers get is the one below, which names the
      // cause and the URL (s3-uploader's rule).
      this._connectionFailureSeq++;
      // Let go of the connection before telling anyone. The documented reaction
      // is to re-mount the element, and a listener may do that right here: the
      // connection it opens must not be the one disposed below.
      const values = this._remoteValues;
      this._disposeRemote();
      if (this.#payment) this.#payment.shown = false;
      this._setErrorState({
        code: "transport_unavailable",
        message: `WebSocket connection ${opened ? "lost" : "failed"}: ${safeUrl}`,
      });
      // Once a listener has re-mounted the element, the new connection speaks
      // for it, and these would overwrite what it says.
      this._announceDisconnected(values, () => this._ws === null);
    };
    // Registered before `WebSocketClientTransport` / the proxy attach their
    // own close / error listeners below, so `onFail` runs first on a drop:
    // `_connectionFailureSeq` has moved before the proxy rejects anything.
    ws.addEventListener("error", onFail, { once: true, signal: abort.signal });
    ws.addEventListener("close", onFail, { once: true, signal: abort.signal });
    // `_connectRemote` validates the local-Core / remote-Core mutual
    // exclusion and can throw before the proxy is bound. If it does,
    // `this._ws` is already pointing at a half-initialized socket whose
    // open / error / close listeners would otherwise outlive the failed
    // init — capturing closures over `this` indefinitely. Tear down the
    // WS (and detach the lifecycle listeners) before rethrowing so the
    // outer `connectedCallback` catch sees a clean state to fall back to.
    try {
      const transport = new WebSocketClientTransport(ws);
      this._connectRemote(transport);
    } catch (e) {
      // Abort listeners first — `try { ws.close() }` below can fire the
      // synthetic `close` event under some polyfills, and routing that
      // through `onFail` (which calls `_disposeRemote`) on a partially-
      // initialized Shell would re-enter the cleanup we are already
      // running.
      try { abort.abort(); } catch { /* ignore */ }
      this._wsListenerAbort = null;
      try { ws.close(); } catch { /* already-closed / sandbox */ }
      this._ws = null;
      throw e;
    }
  }

  private _disposeRemote(): void {
    if (this._unbind) {
      this._unbind();
      this._unbind = null;
    }
    if (this._proxy) {
      try { this._proxy.dispose(); } catch { /* already disposed */ }
      this._proxy = null;
    }
    this._remoteValues = {};
    this._endRemoteSession();
    // Abort lifecycle listeners BEFORE `ws.close()` so a synthetic close
    // event the implementation may fire as a result of our close call
    // cannot re-enter `onFail` and recurse into a second `_disposeRemote`
    // — and so the listener closures (which capture `this`) are
    // released even when the WS never naturally fires open/error/close
    // (e.g. polyfilled transport that GC's without dispatching).
    if (this._wsListenerAbort) {
      try { this._wsListenerAbort.abort(); } catch { /* ignore */ }
      this._wsListenerAbort = null;
    }
    if (this._ws) {
      const ws = this._ws;
      this._ws = null;
      try { ws.close(); } catch { /* already closed */ }
    }
  }

  /**
   * Graceful teardown for a remote-bound session.
   *
   * Order matters:
   * 1) capture current handles,
   * 2) synchronously detach instance fields so rapid re-connect can boot
   *    a fresh session,
   * 3) asynchronously wait any in-flight prepare, then issue reset,
   *    unbind, dispose, close.
   *
   * An intent created by a requestIntent that was still in flight is
   * cancelled by the superseded prepare itself, on this connection, before
   * the reset below goes out. If that RPC never answers, the intent may
   * survive as `requires_payment_method` until Stripe natural expiry. This has
   * no financial impact because nothing was confirmed.
   *
   * `orphanIdAtEntry` is the intent to cancel: one whose confirmation has not
   * started (`_sentIntentId`), or `undefined`.
   */
  private _disposeRemoteWithBestEffortReset(
    preparePromise: Promise<void> | null = this._preparePromise,
    orphanIdAtEntry: string | undefined = this._orphanIntentId(),
  ): void {
    const unbind = this._unbind;
    const proxy = this._proxy;
    const ws = this._ws;
    const wsListenerAbort = this._wsListenerAbort;

    // Detach local state immediately so a rapid re-connect can establish
    // a fresh remote session without waiting on network teardown.
    this._unbind = null;
    this._proxy = null;
    this._remoteValues = {};
    this._endRemoteSession();
    this._ws = null;
    this._wsListenerAbort = null;
    // Abort the WebSocket lifecycle listeners synchronously so the
    // post-detach `ws.close()` below cannot re-enter `onFail` (which
    // would call `_disposeRemote` on the now-detached state) and so the
    // closures release their captured `this` reference even when the
    // WS never fires open/error/close (polyfilled transport that GC's
    // without dispatching).
    if (wsListenerAbort) {
      try { wsListenerAbort.abort(); } catch { /* ignore */ }
    }

    // Observability helper. The element is about to be DOM-detached, so
    // dispatching on `this` only reaches listeners that were attached
    // directly via `el.addEventListener(...)` — but that is exactly the
    // surface a debugger / test can grab, which is what this event is
    // for. Silent failures in this cleanup block are otherwise invisible.
    //
    // Also fan out to the static `Stripe._logger` sink so production
    // operators wired at `document` / global level see the failure even
    // when bubbling cannot leave the now-detached element. The default
    // logger is a no-op (`Stripe.resetLogger()` for explicit reset).
    const reportFailure = (phase: string, error: unknown): void => {
      this.dispatchEvent(new CustomEvent("stripe-checkout:dispose-warning", {
        detail: { phase, error },
        bubbles: true,
      }));
      this._safeLog(phase, error);
    };

    void (async () => {
      if (preparePromise) {
        await preparePromise.catch(() => { /* supersede / prior failure */ });
      }

      // Best-effort orphan cleanup for the disconnect path where an
      // already-known intent id exists at teardown entry.
      if (orphanIdAtEntry && proxy) {
        await proxy.invokeWithOptions("cancelIntent", [orphanIdAtEntry], { timeoutMs: CORE_RPC_TIMEOUT_MS })
          .catch((e: unknown) => { reportFailure("cancelIntent", e); });
      }

      await proxy?.invoke("reset").catch((e: unknown) => { reportFailure("reset", e); });
      if (unbind) {
        try { unbind(); } catch (e) { reportFailure("unbind", e); }
      }
      if (proxy) {
        try { proxy.dispose(); } catch (e) { reportFailure("proxy.dispose", e); }
      }
      if (ws) {
        try { ws.close(); } catch (e) { reportFailure("ws.close", e); }
      }
    })();
  }

  /**
   * The intent this element created and may cancel on its own when it goes
   * away: the prepared one, unless it was sent to Stripe (`_sentIntentId`).
   * Never `this.intentId`: that is whatever the Core last had active, which
   * can be a paid intent. A prepare still in flight cancels its own.
   */
  private _orphanIntentId(): string | undefined {
    const id = this._preparedIntentId;
    return id !== null && id !== this._sentIntentId ? id : undefined;
  }

  /**
   * Announce that what a lost connection reported (`values`) is gone, for as
   * long as `stillDisconnected`. The getters answer `idle` / `null` already;
   * UIs wired on `-changed` events need the explicit dispatch, otherwise
   * "last card" / "last total" stays painted and can be confused for a
   * current charge.
   */
  private _announceDisconnected(values: Record<string, unknown>, stillDisconnected: () => boolean): void {
    const announce = (event: string, detail: unknown): void => {
      if (!stillDisconnected()) return;
      this.dispatchEvent(new CustomEvent(`stripe-checkout:${event}`, { detail, bubbles: true }));
    };
    if (values.loading) announce("loading-changed", false);
    if (values.status && values.status !== "idle") announce("status-changed", "idle");
    if (values.intentId != null) announce("intentId-changed", null);
    if (values.amount != null) announce("amount-changed", null);
    if (values.paymentMethod != null) announce("paymentMethod-changed", null);
  }

  private _setErrorState(err: StripeError): void {
    // Dedup identical successive errors so a controlled-prop framework
    // re-driving the same failure path (React StrictMode double-invoke,
    // a retry button that hits the same network shape) does not flood
    // listeners with duplicate `stripe-checkout:error` events. Mirrors
    // the Core's `_setError` set-based equality check.
    const prev = this._errorState;
    if (this._hasLocalError && prev && this._errorShapeEquals(prev, err)) return;
    this._errorState = err;
    this._hasLocalError = true;
    this.dispatchEvent(new CustomEvent("stripe-checkout:error", { detail: err, bubbles: true }));
  }

  /**
   * Set-based equality on the canonical `StripeError` keys. Mirrors the
   * Core's dedup shape so that two errors with the same observable
   * fields — even if they were constructed at different sites — collapse
   * to a single dispatch.
   */
  private _errorShapeEquals(a: StripeError, b: StripeError): boolean {
    return a.code === b.code
      && a.declineCode === b.declineCode
      && a.type === b.type
      && a.message === b.message;
  }

  private _clearErrorState(): void {
    if (!this._hasLocalError) return;
    this._hasLocalError = false;
    this._errorState = null;
    // `detail` uses `this.error` (not `null`) intentionally. In remote
    // mode, clearing the LOCAL error layer may still leave a Core-
    // authoritative `error` on `_remoteValues.error`; dispatching `null`
    // here would mislead listeners into thinking the Core has gone clean
    // when it has not. Other `-changed` setters dispatch the new value
    // directly because they own the single source of truth; this setter
    // is asymmetric because error has two layers (local / remote).
    this.dispatchEvent(new CustomEvent("stripe-checkout:error", { detail: this.error, bubbles: true }));
  }

  /**
   * Wrap a client transport so the Shell can see which deliveries are the
   * producer's `sync` snapshot. `@wc-bindable/remote` (≥ 0.13) handles a
   * `sync` response synchronously inside the handler call, in this order:
   * it dispatches the snapshot's values, then the `update`s that arrived
   * while it did so, then sends the calls made before the response, which
   * it has held back until now. Flagging the session from the start of that
   * call until the first of those sends marks exactly the snapshot
   * deliveries.
   *
   * Why the Shell needs to know: an `error` value carried by `sync` is the
   * Core's state from before the producer processed anything this
   * connection sent. A command issued right after `_connectRemote` — the
   * 3DS resume, the connect-time input `setWithAck`s — is made before the
   * snapshot arrives and takes its error window (`_coreErrorWindow`) then,
   * but goes out only after the snapshot has been applied (pre-sync calls
   * are queued by default since 0.11 and always since 0.13). So the moment
   * a command's Core publish can start is "after the snapshot", which is
   * what `_countsAsCorePublish` encodes. The flag is dropped at the first
   * held call, not when the handler returns: on a transport that delivers
   * the producer's reply synchronously, that call's publish arrives before
   * the handler returns, and it must count. (With the bundled
   * `WebSocketClientTransport` every frame arrives in its own task, so the
   * two are the same.) An `update` that arrives before the response is
   * dropped by the proxy (since 0.12) and never reaches `bind()`. (Same
   * wrapper as s3-uploader's.)
   *
   * Transparent otherwise: `send` / `onClose` / `dispose` delegate as
   * method calls (so `this` binding inside the transport is preserved).
   */
  private _observeSyncFrames(transport: ClientTransport, session: RemoteSession): ClientTransport {
    const observed: ClientTransport = {
      send: (message) => {
        // A send while a `sync` response is being handled is the first call
        // the proxy held for it: the snapshot has been dispatched.
        if (session.applyingSync) {
          session.applyingSync = false;
          session.synced = true;
        }
        transport.send(message);
      },
      onMessage: (handler) => transport.onMessage((message) => {
        if (message.type !== "sync") {
          handler(message);
          return;
        }
        session.applyingSync = true;
        try {
          handler(message);
        } finally {
          session.applyingSync = false;
          session.synced = true;
        }
      }),
    };
    if (typeof transport.onClose === "function") {
      observed.onClose = (handler) => transport.onClose!(handler);
    }
    if (typeof transport.dispose === "function") {
      observed.dispose = () => transport.dispose!();
    }
    return observed;
  }

  /**
   * True when an `error` delivery on `session` is a Core publish that
   * `_remoteErrorSeq` counts: a live `update` frame on the current
   * connection, after its `sync` snapshot was applied.
   */
  private _countsAsCorePublish(session: RemoteSession): boolean {
    return session === this._remoteSession && session.synced && !session.applyingSync;
  }

  /**
   * Snapshot taken immediately before an RPC is sent (see
   * `_remoteErrorSeq` and `_connectionFailureSeq`). In local mode there is
   * no `bind()` mirror and no WebSocket; the window then has no session,
   * `_coreErrorPublishedSince` always answers `null` and
   * `_connectionFailureReportedSince` always answers `false`, so every
   * local-mode failure is reported by the Shell exactly as before.
   */
  private _coreErrorWindow(): CoreErrorWindow {
    return {
      session: this._remoteSession,
      coreErrors: this._remoteErrorSeq,
      connectionFailures: this._connectionFailureSeq,
    };
  }

  /**
   * True when the WebSocket failure handler reported a drop
   * (`transport_unavailable`) after `since` was taken. The rejection of an
   * RPC sent before the drop is then the drop's consequence, not a failure
   * of its own. Always `false` for `SHELL_SIDE_FAILURE`: no RPC was sent.
   */
  private _connectionFailureReportedSince(since: CoreErrorWindow | null): boolean {
    // `== null` also absorbs an untyped caller that passes nothing.
    if (since == SHELL_SIDE_FAILURE) return false;
    return this._connectionFailureSeq !== since.connectionFailures;
  }

  /**
   * The error the remote Core published on the same connection after
   * `since` was taken, or `null` if it published none. Neither the `sync`
   * snapshot nor an error that was already there when the RPC was sent
   * counts (see `_remoteErrorSeq`). If the connection was torn down or
   * replaced in between, the answer is `null`: whatever the old Core
   * published can no longer be paired with the call.
   */
  private _coreErrorPublishedSince(since: CoreErrorWindow): StripeError | null {
    if (since.session === null || since.session !== this._remoteSession) return null;
    return this._remoteErrorSeq !== since.coreErrors ? this._lastPublishedRemoteError : null;
  }

  /**
   * The Core's own notification of the rejected RPC whose window is
   * `since`: the error it published after the RPC was sent on the same
   * connection (`_coreErrorPublishedSince`), or `null` when nothing can
   * stand for this failure —
   * - `since` is `SHELL_SIDE_FAILURE`: no RPC was sent;
   * - the rejection is a remote-layer failure (`isRemoteLayerFailure`): the
   *   Core never ran the command, so a publish in the window belongs to
   *   some other call (a concurrent command, a webhook fold);
   * - the Core published nothing on that connection since the send.
   *
   * The one source of truth for both "who reports this failure on
   * `el.error`" (`_setErrorStateFromUnknown`) and the 3DS resume
   * classification's remote backstop (`_resumeFromRedirect`), so the two
   * can never disagree about which publish answered a call.
   */
  private _coreNotificationOf(e: unknown, since: CoreErrorWindow | null): StripeError | null {
    // `== null` also absorbs an untyped caller that passes nothing.
    if (since == SHELL_SIDE_FAILURE || isRemoteLayerFailure(e)) return null;
    return this._coreErrorPublishedSince(since);
  }

  /**
   * Close the books on the current remote connection. The counter itself
   * stays monotonic; dropping the session is what keeps a window taken on
   * this connection from pairing with a publish on the next one (and a
   * late frame from the old transport from being counted at all, see
   * `_countsAsCorePublish`).
   */
  private _endRemoteSession(): void {
    this._remoteSession = null;
    this._lastPublishedRemoteError = null;
  }

  /** @internal — visible for testing */
  _connectRemote(transport: ClientTransport): void {
    // Reject the remote-on-local race symmetric with `attachLocalCore`'s
    // local-on-remote check. With both attached, observable getters and
    // `prepare()` would route to different Cores depending on path
    // (`_isRemote` favors the proxy; `_syncInput` falls through to
    // `_core`). Failing loud here keeps the lifecycle to ONE active
    // Core source.
    if (this._core) {
      raiseError(
        "_connectRemote called while a local Core is attached; detach the local Core (reset / disconnectedCallback) before connecting remote.",
      );
    }
    // Fresh per connection (see `_remoteSession`). Assigned after the proxy
    // so a throwing `createRemoteCoreProxy` (its initial `sync` send can
    // fail) leaves neither field set.
    const session: RemoteSession = { synced: false, applyingSync: false };
    this._proxy = createRemoteCoreProxy(STRIPE_CORE_WC_BINDABLE, this._observeSyncFrames(transport, session));
    this._remoteSession = session;
    this._unbind = bind(this._proxy, (name, value) => {
      // A delivery from a connection that is no longer the current one
      // changes nothing. `_disposeRemoteWithBestEffortReset` keeps the old
      // connection bound until its cleanup (orphan cancel, reset) returns,
      // and the element may already be on a new connection by then; writing
      // the old Core's `idle` / `intentId: null` into `_remoteValues` and
      // dispatching it would overwrite the new connection's state, and an
      // old `error` would clear the new connection's local error. The
      // session is the same one `_countsAsCorePublish` checks, so values,
      // events and the error count all stop at the same boundary.
      if (session !== this._remoteSession) return;
      this._remoteValues[name] = value;
      // A declined card is reported here first (`_submitImpl`), then recorded by
      // the Core, whose `error` update says the same thing again. It takes over
      // as the authoritative value but is not a second failure.
      const echo = name === "error" && !!value && this._hasLocalError && this._errorState !== null
        && this._errorShapeEquals(this._errorState, value as StripeError);
      if (name === "error" && value) {
        // Count a Core publish (see `_remoteErrorSeq` for what is left
        // out: `null`, the `sync` snapshot and the updates delivered with it).
        if (this._countsAsCorePublish(session)) {
          this._remoteErrorSeq++;
          this._lastPublishedRemoteError = value as StripeError;
        }
        // A truthy remote error — published or synced — supersedes any
        // stale local state: the Core has asserted authority. A null
        // delivery leaves local alone so a pre-connect transport-level
        // error (set before the first sync arrived) is not silently
        // cleared by an initial `error: null` sync.
        this._hasLocalError = false;
        this._errorState = null;
      }
      if (echo) return;
      const prop = Stripe.wcBindable.properties.find(p => p.name === name);
      if (prop) {
        this.dispatchEvent(new CustomEvent(prop.event, { detail: value, bubbles: true }));
      }
    });
    // Sync declarative inputs up to the Core. Same gating as s3-uploader:
    // `hasAttribute` (not truthiness) so an explicit empty string
    // overrides any server-seeded default.
    if (this.hasAttribute("mode")) this._sendRemoteInput("mode", this.mode);
    if (this.hasAttribute("amount-value")) this._sendRemoteInput("amountValue", this.amountValue);
    if (this.hasAttribute("amount-currency")) this._sendRemoteInput("amountCurrency", this.amountCurrency);
    if (this.hasAttribute("customer-id")) this._sendRemoteInput("customerId", this.customerId);
    // Symmetric with `attachLocalCore`: the Core (via proxy) is now
    // available, so a post-redirect resume that was deferred in
    // connectedCallback can run.
    void this._resumeFromRedirect();
    this._maybeAutoPrepare();
  }

  /**
   * Send one declarative input to the remote Core and report its rejection
   * against the window taken immediately before the send. Used by the
   * connect-time sync in `_connectRemote` and by `_syncInput`.
   */
  private _sendRemoteInput(name: RemoteInputName, value: unknown): void {
    const proxy = this._proxy;
    if (!proxy) return;
    const sent = this._coreErrorWindow();
    proxy.setWithAck(name, value).catch((e: unknown) => this._setErrorStateFromUnknown(e, sent));
  }

  /**
   * Report a failure on `el.error` exactly once.
   *
   * `since` says where the failure came from, and is required so no call
   * site can leave it out:
   * - the `CoreErrorWindow` an RPC (command or `setWithAck`) took
   *   immediately before it was sent, or
   * - `SHELL_SIDE_FAILURE` for the Shell's own work (Stripe.js load /
   *   mount / confirm, the WebSocket bootstrap), which no Core publish can
   *   stand for.
   *
   * In remote mode a Core command that fails usually publishes its
   * sanitized `StripeError` (`_setError`) before throwing, and
   * `RemoteShellProxy` forwards that `update` ahead of the `throw` on the
   * FIFO channel — so the `bind()` mirror has already dispatched it,
   * `declineCode` / `type` included, by the time the rejection arrives.
   * The rejection itself carries `name` / `message` and (since
   * @wc-bindable/remote 0.10) the producer's string `code`, never
   * `declineCode` / `type` (nor, since 0.11, `stack` unless the server
   * opted into `includeStack`). Hence the rules, in this order:
   * - the WebSocket failure handler reported a drop after THIS RPC was sent
   *   (`_connectionFailureReportedSince`) → stay silent. The rejection
   *   (`WC_BINDABLE_DISPOSED` from `_disposeRemote`) is that drop's
   *   consequence; reporting it would fire a second event and replace the
   *   informative `transport_unavailable` on `el.error`. s3-uploader's step 1.
   * - (`_coreNotificationOf`) the Core published an error after THIS RPC
   *   was sent, on the same connection, and the rejection is not a
   *   remote-layer failure → that publish is this failure's notification;
   *   stay silent (dispatching the sparser copy as well would fire twice and
   *   mask the richer error);
   * - otherwise → dispatch the sanitized rejection here. That covers a Core
   *   rejection that published nothing (validation `raiseError`, a
   *   disposed Core, a superseded generation, a deduplicated identical
   *   error), a remote-layer failure, a failure on a connection that has
   *   since been replaced without a reported drop (the element was moved),
   *   and every Shell-side or local-mode failure. An error that was already
   *   on the Core when the RPC went out — published earlier, or delivered by
   *   the initial `sync` — never stands in for it.
   */
  private _setErrorStateFromUnknown(e: unknown, since: CoreErrorWindow | null): void {
    if (this._connectionFailureReportedSince(since)) return;
    if (this._coreNotificationOf(e, since) !== null) return;
    if (e && typeof e === "object") {
      const rec = e as Record<string, unknown>;
      // Dual-name check is intentional: rejections reaching this path can
      // come from two sources with different casing conventions.
      //   1. Wire-originated (RemoteCoreProxy): the Core emits `StripeError`
      //      with camelCase `declineCode` (already sanitized from
      //      `decline_code`). Prefer that shape first.
      //   2. Stripe.js-originated (rare — most Stripe.js errors flow through
      //      `_sanitizeStripeJsError` at the confirm path, not here):
      //      Stripe.js uses snake_case `decline_code`. Fall back to that
      //      when the camelCase slot is empty.
      // `_sanitizeStripeJsError` only checks `decline_code` because its
      // input is known to be a Stripe.js shape; this function handles the
      // union of both origins and therefore must check both names.
      // Allowlist code / declineCode / type so a non-Stripe-shaped error
      // (Stripe.js error caught at a non-confirm site, transport-level
      // rejection that has been hand-decorated by middleware, key-change
      // cmd-throw whose message was stitched together client-side) cannot
      // smuggle non-taxonomy strings — including `"<script>…"` markers —
      // into the `stripe-checkout:error` event detail. The Core's wire
      // emissions are already taxonomy-gated; this closes the same gate
      // for the Shell's purely-local emissions.
      //
      // The same `code` gate is what keeps remote-layer codes out of
      // `el.error.code`: since @wc-bindable/remote 0.10 a rejection
      // carries the producer's `code`, and the codes the remote layer
      // synthesizes (`WC_BINDABLE_TIMEOUT`, `WC_BINDABLE_INVALID_JSON_VALUE`,
      // `WC_BINDABLE_REMOTE_THROW`, `WCB_REMOTE_PENDING_LIMIT`, …) are
      // upper-case, which the lower-case-only `STRIPE_ERROR_CODE_RE` rejects. The Core's own
      // codes (`resume_client_secret_mismatch`, `card_declined`, …) pass.
      const rawDeclineCode = typeof rec.declineCode === "string"
        ? rec.declineCode
        : (typeof rec.decline_code === "string" ? rec.decline_code : undefined);
      const rawMessage = typeof rec.message === "string" ? rec.message : "Unknown error.";
      // `compactStripeError` omits rejected / missing fields rather than
      // keeping them as `undefined`, so `el.error` has the same shape here
      // as an error the Core publishes over the wire (SPEC §8.2).
      this._setErrorState(compactStripeError({
        code: Stripe._safeToken(rec.code, Stripe._STRIPE_ERROR_CODE_RE),
        declineCode: Stripe._safeToken(rawDeclineCode, Stripe._STRIPE_ERROR_CODE_RE),
        type: Stripe._safeType(rec.type),
        // Length-cap the message here too so a proxy-serialized error that
        // bypasses `_sanitizeStripeJsError` / Core's `_sanitizeError` still
        // hits the DOM under the same bound. Mirrors the policy in both
        // the Shell and Core sanitizers.
        //
        // Deliberately NOT collapsing non-Stripe-shaped messages to
        // "Payment failed." here: this path also receives proxy-serialized
        // Core throws (which drop `type` / `declineCode` over the wire,
        // leaving `name` / `message` / `code`; `stack` only from a server
        // that opted into `includeStack`) and transport-layer diagnostics
        // (`synthetic transport send failure`, `WebSocket connection
        // lost: <safeUrl>`). Collapsing those would hide the operator-
        // facing diagnostic and contradict pinned behavior — see
        // `__tests__/stripeShell.test.ts` "local unknown-object fallback".
        // The Core's wire emissions are already taxonomy-gated upstream;
        // the Shell only adds defense-in-depth on `code` / `declineCode`
        // / `type` (whose presence alone could mislead UIs) but trusts
        // `message` here.
        message: clampErrorMessage(rawMessage),
      }));
    } else {
      this._setErrorState({ message: clampErrorMessage(String(e)) });
    }
  }

  /** @internal — tests / advanced setups to inject a local Core */
  attachLocalCore(core: StripeCore): void {
    // Re-attaching to the SAME core is a harmless no-op (tests / HMR).
    // Swapping to a DIFFERENT core silently strands the prior one:
    // registered webhook handlers on the old Core keep firing, but this
    // Shell no longer observes any of them, and in-flight intents on the
    // old Core are invisible. Either reset the prior Core first or pass
    // the same instance — both require an explicit user action.
    if (this._core && this._core !== core) {
      raiseError(
        "attachLocalCore called with a different core instance; reset() the prior core and detach before re-attaching.",
      );
    }
    // Guard against attaching a local Core while a remote proxy is live.
    // The two paths cannot coexist: remote-mode getters read from
    // `_remoteValues`, while local-mode getters delegate to `_core`. Letting
    // both fields hold a value at the same time would leave the surface
    // inconsistent — `prepare()` would route through the proxy while
    // observable reads / late property events would mix sources.
    if (this._isRemote) {
      raiseError(
        "attachLocalCore called while a remote Core proxy is attached; disconnect remote first.",
      );
    }
    // Inject the Shell as the Core's event target so `_setStatus` /
    // `_setLoading` / `_setAmount` / `_setPaymentMethod` / `_setIntentId` /
    // `_setError` dispatch on `this` and the events bubble up the DOM. The
    // Core's constructor defaults `_target` to the Core itself when no
    // target is provided — that is the right default for tests that
    // instantiate the Core standalone, but once the Shell takes ownership
    // of the Core the target must be the Shell so listeners attached via
    // `el.addEventListener("stripe-checkout:status-changed", ...)` actually
    // fire. Remote mode does not need this hop because `_connectRemote`'s
    // `bind()` callback re-dispatches every property update on `this`.
    //
    // Route through the Core's `_setEventTarget` @internal seam rather
    // than poking `_target` directly via a cast — the seam adds the same
    // `_disposed` / null-target guards the public command surface uses,
    // and a future Core refactor that renames or splits `_target` cannot
    // silently desync this dispatch routing.
    //
    // Snapshot the prior target BEFORE overwriting so
    // `disconnectedCallback` can restore the exact value the
    // application configured at Core construction (Core's constructor
    // default is `this` — i.e. the Core itself — when no `target` is
    // supplied; a custom `target: someEventTarget` option produces a
    // different value here). Only snapshot on the FIRST attach: a
    // re-attach to the same Core (the `this._core === core` no-op
    // path) must NOT overwrite a previously-saved value because by
    // that point `_target` is already `this`, and saving `this`
    // would lose the original.
    // Ordering: push attributes to the Core BEFORE we bind the Shell
    // as the Core's event target and BEFORE assigning `this._core`.
    // Any Core setter (`set mode` / `set amountValue` / …) can
    // raise synchronously on invalid input (negative amount, bogus
    // mode token reaching the Core from a typo'd attribute); if that
    // happens we want the bind to NOT have taken effect, so the
    // failure is "attach never happened" rather than "attach
    // happened halfway, _target rewired, _core assigned, but the
    // input push aborted mid-loop." A partial-init state would
    // leave `disconnectedCallback` responsible for cleanup of a Core
    // that, from the caller's perspective, never attached.
    //
    // Pushing attrs first is safe: at this point the Core's
    // `_target` is still whatever it was constructed with (Core
    // itself, or a custom sink), so any event dispatched by the
    // input setters (none of them actually dispatch in practice, but
    // a future change might) lands on the pre-attach target — the
    // same place observers would see events if attach had never been
    // called. Bind / target rewire / `this._core` assignment all
    // happen at the bottom and are atomic from the caller's view.
    if (this.hasAttribute("mode")) core.mode = this.mode;
    if (this.hasAttribute("amount-value")) core.amountValue = this.amountValue;
    if (this.hasAttribute("amount-currency")) core.amountCurrency = this.amountCurrency;
    if (this.hasAttribute("customer-id")) core.customerId = this.customerId;
    // Bind only after the input push completed without throwing.
    if (this._coreOriginalTarget === null) {
      this._coreOriginalTarget = core._getEventTarget();
    }
    core._setEventTarget(this);
    this._core = core;
    // Post-redirect resume may have been skipped in connectedCallback
    // because no Core was attached yet. Retry now that one is available.
    // `_maybeAutoPrepare` guards against racing with resume.
    void this._resumeFromRedirect();
    this._maybeAutoPrepare();
  }

  // --- Input attributes / properties ---

  get mode(): StripeMode {
    const raw = this.getAttribute("mode");
    return raw === "setup" ? "setup" : "payment";
  }
  set mode(value: StripeMode) {
    this.setAttribute("mode", value);
  }

  get amountValue(): number | null {
    const v = this.getAttribute("amount-value");
    if (v == null) return null;
    // A negative value is "not set", like one that does not parse: that is
    // what the input-warning says, and a hint must not block the payment.
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }
  set amountValue(value: number | null) {
    if (value == null) {
      this.removeAttribute("amount-value");
      return;
    }
    // Pre-validate at the Shell boundary so a bad value never lands on
    // the DOM as `amount-value="-100"` / `"NaN"` / `"Infinity"`. The
    // Core's setter already enforces "non-negative finite number", but
    // it only sees the value AFTER `attributeChangedCallback` parses
    // the attribute back to a Number — and in the meantime the rejected
    // value is observable via `el.getAttribute("amount-value")`,
    // mutation observers, and serialized DOM. Mirror the Core's check
    // here (`Number.isFinite && >= 0`) and raise synchronously, so the
    // setter and the Core stay aligned and the DOM never displays a
    // value that the Core would later reject.
    if (!Number.isFinite(value) || value < 0) {
      raiseError(`amountValue must be a non-negative finite number, got ${value}.`);
    }
    this.setAttribute("amount-value", String(value));
  }

  get amountCurrency(): string | null { return this.getAttribute("amount-currency"); }
  set amountCurrency(value: string | null) {
    if (value == null) this.removeAttribute("amount-currency");
    else this.setAttribute("amount-currency", value);
  }

  get customerId(): string | null { return this.getAttribute("customer-id"); }
  set customerId(value: string | null) {
    if (value == null) this.removeAttribute("customer-id");
    else this.setAttribute("customer-id", value);
  }

  get publishableKey(): string { return this.getAttribute("publishable-key") || ""; }
  set publishableKey(value: string | null) {
    // Mirror the `amountValue` / `amountCurrency` / `customerId` setters:
    // a null / empty assignment is a "clear the key" action that should
    // `removeAttribute` rather than persist `publishable-key=""` on the
    // DOM. Without this, `el.publishableKey = null` calls
    // `setAttribute("publishable-key", "null")` (the string), which
    // looks like a real value to mutation observers and would fail the
    // `pk_*` format check at prepare() time with a confusing diagnostic.
    if (value == null || value === "") {
      this.removeAttribute("publishable-key");
      return;
    }
    this.setAttribute("publishable-key", value);
  }

  /**
   * Check whether a return-url string carries a dangerous scheme. Used
   * by both `set returnUrl` (fail-loud at assignment time) and
   * `get returnUrl` (defense-in-depth for the attribute-only path —
   * `el.setAttribute("return-url", "javascript:alert(1)")` bypasses
   * the setter, and `return-url` is intentionally NOT in
   * `observedAttributes`, so the getter is the only chokepoint that
   * sees the attribute every time `submit()` reads it). Returns true
   * when the URL is dangerous (caller should reject), false otherwise.
   * An unparseable input is treated as benign here — Stripe.js's
   * confirm path will reject it with a clearer diagnostic, and
   * raising on a parse failure inside a getter is a worse DX (mutates
   * the read-side surface).
   */
  private static _isDangerousReturnUrl(value: string): boolean {
    if (!value) return false;
    let parsed: URL | null = null;
    try {
      // `URL` constructor accepts a base for relative resolution. Use
      // the current `location.href` as the base so a relative path
      // like `/return` does not throw and parses as `http(s):`.
      // Fall back to a benign placeholder when `location` is absent
      // (SSR / Node test).
      const base = globalThis.location?.href ?? "http://invalid.local/";
      parsed = new URL(value, base);
    } catch {
      // Unparseable: not actively dangerous, just typo'd. Stripe.js's
      // confirm path is the better diagnostic site for this case.
      return false;
    }
    const proto = parsed.protocol;
    return proto !== "http:" && proto !== "https:";
  }

  get returnUrl(): string {
    const raw = this.getAttribute("return-url") || "";
    // Defense-in-depth against the attribute-bypass path:
    // `el.setAttribute("return-url", "javascript:alert(1)")` skips
    // `set returnUrl`'s URL-scheme check (the setter is property-side
    // only, and `return-url` is intentionally NOT in
    // `observedAttributes`). Every consumer of `returnUrl` —
    // `_submitImpl`'s `confirmPayment` confirmParams, the missing-
    // return-url warning, observability subscribers reading
    // `el.returnUrl` — flows through this getter, so neutralising the
    // dangerous shape here keeps the rest of the code path free of
    // scheme checks. Returning `""` for a dangerous attribute also
    // keeps the `_warnedMissingReturnUrl` warning surfacing — apps
    // will see "return-url not set" rather than silently forwarding
    // `javascript:` to Stripe.js.
    if (raw && Stripe._isDangerousReturnUrl(raw)) {
      // Surface once so app code can detect the misuse. The shape
      // mirrors other `stripe-checkout:input-warning` events; emitting
      // from a getter is unusual but the read path is the only place
      // a dangerous attribute can be observed every time it gets used.
      // The warning is dedup'd by the latch below so repeated reads
      // (every `submit()` call) do not flood subscribers.
      if (!this._warnedDangerousReturnUrl) {
        this._warnedDangerousReturnUrl = true;
        this.dispatchEvent(new CustomEvent("stripe-checkout:input-warning", {
          detail: {
            field: "returnUrl",
            // Do NOT echo the raw value: a `javascript:` payload could
            // contain an attacker-crafted script-fragment that
            // accidentally lands on an HTML-rendering log sink.
            message: 'return-url attribute uses a non-http(s) scheme; treating as unset. Use el.setAttribute("return-url", "https://...") or el.returnUrl = "https://...".',
          },
          bubbles: true,
        }));
      }
      return "";
    }
    return raw;
  }
  set returnUrl(value: string | null) {
    // Mirror the `amountValue` / `amountCurrency` / `customerId` /
    // `publishableKey` setters: a null / empty assignment is a "clear
    // the attribute" action that should `removeAttribute` rather than
    // persist `return-url=""` (or worse, `return-url="null"`) on the
    // DOM. Without this, `el.returnUrl = null as any` calls
    // `setAttribute("return-url", "null")`, which looks like a real
    // value to mutation observers, fails the `_isDangerousReturnUrl`
    // gate harmlessly (`null:` is not a scheme `URL` parses), and
    // surfaces at confirm time as an opaque Stripe.js diagnostic.
    if (value == null || value === "") {
      this.removeAttribute("return-url");
      return;
    }
    // Reject dangerous URL schemes (`javascript:`, `data:`, `vbscript:`,
    // `file:`) before they reach the DOM attribute. Stripe.js's confirm
    // path rejects these too — but only at confirm time, with an opaque
    // "Invalid confirmParams" error that buries the actual cause. Failing
    // here turns the misuse into an `[@csbc-dev/stripe]`-prefixed
    // diagnostic at assignment time so the call site is visible in the
    // stack. Relative paths and absolute `http(s):` URLs pass; an
    // unparseable string (caller passed something exotic) also passes
    // and is the browser's problem at confirm time.
    if (Stripe._isDangerousReturnUrl(value)) {
      raiseError(
        `return-url must use http(s); got ${JSON.stringify(value.slice(0, 32))}. Stripe rejects non-http(s) return URLs at confirm time.`,
      );
    }
    this.setAttribute("return-url", value);
  }

  /**
   * Stripe Elements Appearance API payload. JS-only — not attribute-reflected.
   *
   * Caller responsibility for shape: this Shell forwards `_appearance`
   * verbatim to `stripe.elements({ appearance })` without local narrowing.
   * The defense in depth is Stripe Elements' own iframe sandbox — it
   * applies the appearance inside a Stripe-controlled origin and ignores
   * keys / values it does not recognize. The Shell-side validation surface
   * is intentionally minimal so that newly added Stripe Appearance keys
   * (themes, variables, rules) work without a package update. If your app
   * passes user-controlled strings into `appearance`, sanitize them at the
   * app boundary before assignment — do not rely on the Shell.
   *
   * Deep-copy degradation: when `structuredClone` is available (Node 17+ /
   * every current browser), `set appearance` clones the full nested
   * payload — `appearance.variables.colorPrimary = "..."` after assignment
   * has no effect on the stored snapshot. On legacy runtimes lacking
   * `structuredClone`, the setter falls back to a shallow `{ ...value }`
   * spread and ONLY the top-level keys are detached from the caller's
   * reference; nested mutations remain visible. The `setter throws → keep
   * previous` policy is enforced only on the deep-clone path because the
   * shallow path cannot fail in the first place. Apps targeting legacy
   * runtimes that need full isolation must clone at the app boundary.
   */
  get appearance(): Record<string, unknown> | undefined {
    // Symmetric with the setter's defensive copy. Returning the stored
    // snapshot directly would let a caller mutate the internal
    // `_appearance` object in place (`el.appearance.variables.colorPrimary =
    // "#000"`), bypassing the setter's `elements.update({ appearance })`
    // hot-swap path and silently desyncing observable / mounted state.
    // Deep-clone via `structuredClone` when available so nested branches
    // also decouple from the stored snapshot; fall back to shallow spread
    // on older runtimes (matches the setter's degradation policy).
    if (!this._appearance) return undefined;
    const clone = (globalThis as { structuredClone?: <T>(v: T) => T }).structuredClone;
    if (typeof clone === "function") {
      try { return clone(this._appearance); }
      catch { /* fall through to shallow copy */ }
    }
    return { ...this._appearance };
  }
  set appearance(value: Record<string, unknown> | undefined) {
    // Hot-swap if Elements is already mounted. `elements.update({ appearance })`
    // is the documented path — but it only exists on the Elements group, not
    // the loader. Skip if we have no active Elements (user sets appearance
    // before requestIntent); it will be picked up on the next mount.
    // Also skip when clearing (`undefined`): Stripe.js's reaction to
    // `elements.update({ appearance: undefined })` is unspecified and has
    // no "unset" semantics — a fresh mount is the supported path to
    // revert to defaults.
    if (value === undefined) {
      this._appearance = value;
      return;
    }
    // Deep defensive copy via `structuredClone`. Stripe Elements processes
    // `appearance` inside its iframe sandbox — but app code can keep a
    // reference to the same object and mutate it AFTER assignment, and
    // Stripe's Appearance API is nested (`appearance.variables.colorPrimary`,
    // `appearance.rules['.Input']['boxShadow']`, …). A shallow `{ ...value }`
    // would still leave nested branches share-referenced with the caller's
    // object, so a later `appearance.variables.colorPrimary = "#ff0000"`
    // would silently take effect on the next `_mountElements` call without
    // re-running this setter's update / latch path.
    //
    // `structuredClone` is available in Node 17+ / all current browsers
    // and is the documented deep-clone primitive. It throws on non-
    // cloneable inputs (Function, Symbol, DOM nodes, weakrefs) — none of
    // which belong in a Stripe Appearance payload, but a misuse should
    // fail at assignment time with a clear diagnostic rather than
    // half-clone. Fall back to the shallow spread if `structuredClone`
    // is unavailable (older runtimes) — the documented "top-level only"
    // guard is then in force.
    let snapshot: Record<string, unknown>;
    const clone = (globalThis as { structuredClone?: <T>(v: T) => T }).structuredClone;
    if (typeof clone === "function") {
      try {
        snapshot = clone(value);
      } catch (cloneError: unknown) {
        // Non-cloneable input. Stripe Elements would not accept these
        // shapes either; surface a warning rather than silently fall
        // back to a shallow copy (which would re-introduce the nested-
        // mutation footgun this branch was added to close).
        this.dispatchEvent(new CustomEvent("stripe-checkout:appearance-warning", {
          detail: {
            message: "appearance value contains non-cloneable entries (Function / Symbol / DOM node?); previous appearance retained.",
            error: cloneError,
          },
          bubbles: true,
        }));
        return;
      }
    } else {
      // Pre-structuredClone runtime: fall back to shallow copy. Document
      // the degradation so app code can detect and warn.
      snapshot = { ...value };
    }
    const el = this._elements as unknown as { update?: (opts: Record<string, unknown>) => void } | null;
    if (el && typeof el.update === "function") {
      // Assign AFTER update succeeds so a throwing appearance is not
      // latched on `this._appearance` and re-applied at the next mount
      // (which would repeat the same error in a loop until the caller
      // happens to overwrite with a valid value).
      try {
        el.update({ appearance: snapshot });
        this._appearance = snapshot;
      } catch (error: unknown) {
        this.dispatchEvent(new CustomEvent("stripe-checkout:appearance-warning", {
          detail: {
            message: "Failed to apply appearance via elements.update(); previous appearance retained.",
            error,
          },
          bubbles: true,
        }));
      }
    } else {
      // No mounted Elements yet — store for next mount. No update call
      // to fail, so no risk of latching a broken value.
      this._appearance = snapshot;
    }
  }

  // --- Output state (routed to local Core or remote proxy) ---

  get status(): StripeStatus {
    if (this._isRemote) return (this._remoteValues.status as StripeStatus) ?? "idle";
    return this._core?.status ?? "idle";
  }

  get loading(): boolean {
    if (this._isRemote) return (this._remoteValues.loading as boolean) ?? false;
    return this._core?.loading ?? false;
  }

  get amount(): StripeAmount | null {
    if (this._isRemote) return (this._remoteValues.amount as StripeAmount | null) ?? null;
    return this._core?.amount ?? null;
  }

  get paymentMethod(): StripePaymentMethod | null {
    if (this._isRemote) return (this._remoteValues.paymentMethod as StripePaymentMethod | null) ?? null;
    return this._core?.paymentMethod ?? null;
  }

  get intentId(): string | null {
    if (this._isRemote) return (this._remoteValues.intentId as string | null) ?? null;
    return this._core?.intentId ?? null;
  }

  get error(): StripeError | null {
    if (this._isRemote) {
      // Local layer wins when set: a transport-only rejection (cmd-send
      // throw, proxy timeout) never reached the Core and is only visible
      // locally. Covers the case where the Core-authoritative `error`
      // update is stale from a prior unrelated failure.
      if (this._hasLocalError) return this._errorState;
      // The `"error" in _remoteValues` discriminator distinguishes three
      // states:
      //   - not present: no remote sync has delivered an `error` frame
      //     yet on this session. Fall back to the local slot so a
      //     transport error set BEFORE the first sync stays observable.
      //   - present + non-null: Core published an error — return it.
      //   - present + null: Core published `error = null` (cleared). The
      //     ternary returns null, which is the intended authoritative
      //     "no error" signal.
      // `_disposeRemote` resets `_remoteValues = {}`, returning this
      // getter to the "not present" branch — correct because after
      // dispose there is no authoritative remote state any more.
      return "error" in this._remoteValues ? (this._remoteValues.error as StripeError | null) : this._errorState;
    }
    return this._core?.error ?? this._errorState;
  }

  // --- Trigger (reactive boolean → submit()) ---

  get trigger(): boolean { return this._trigger; }
  set trigger(value: boolean) {
    const v = !!value;
    // Edge-triggered on the false→ true transition only. Controlled-prop
    // frameworks (React, Vue) re-run assignments on every render, and a
    // non-edge-guarded setter would re-dispatch `trigger-changed` on
    // every pass — noisy for listeners and harder to reason about.
    // Submit itself has its own `_submitPromise` dedup so a redundant
    // true-on-true write is still a no-op for the network, but
    // suppressing the duplicate event here keeps the public surface
    // clean.
    if (v && !this._trigger) {
      this._trigger = true;
      this._triggerGeneration++;
      const triggerGen = this._triggerGeneration;
      this.dispatchEvent(new CustomEvent("stripe-checkout:trigger-changed", { detail: true, bubbles: true }));
      // Fire-and-forget by design: trigger is a declarative pulse, not an
      // imperative API surface. Rejections are surfaced through `error`
      // state / `stripe-checkout:error`; this setter only toggles the pulse.
      // Route the swallowed rejection through `Stripe._logger` so an
      // operator-installed logger sink can still observe submission
      // failures during debugging — the silent `catch(() => {})` made
      // these invisible to anything but a manual `error` subscriber.
      this.submit().catch((e: unknown) => {
        this._safeLog("trigger-submit", e);
      }).finally(() => {
        // The user may have manually written `trigger = false` while the
        // submit was in flight (the `else if` branch below already flipped
        // `_trigger` and dispatched). Re-issuing the false dispatch here
        // would emit a redundant `trigger-changed: false` event — noisy
        // for listeners and worse than the dedup we maintain on the
        // false→ true edge. Only finalize when we still hold the latched
        // `true` from the start of this submit cycle AND we are the
        // most-recent trigger generation — otherwise a rapid
        // `false → true → false → true` sequence against the same
        // in-flight `submit()` promise lets the first `.finally` flip
        // `_trigger` to false even though the user's last write was
        // `true`. The generation check ensures only the most-recent
        // setter's `.finally` is authoritative.
        if (this._trigger && triggerGen === this._triggerGeneration) {
          this._trigger = false;
          this.dispatchEvent(new CustomEvent("stripe-checkout:trigger-changed", { detail: false, bubbles: true }));
        }
      });
    } else if (!v && this._trigger) {
      // Keep read-back aligned with the written value so frameworks that
      // assign `el.trigger = false` observe the update. Does NOT cancel
      // a pending submit() — reset()/abort() are the cancellation APIs.
      this._trigger = false;
      this.dispatchEvent(new CustomEvent("stripe-checkout:trigger-changed", { detail: false, bubbles: true }));
    }
  }

  // --- Core RPC wrappers ---

  /**
   * Build the advisory `requestIntent` hint from the current attributes.
   *
   * An unset input is OMITTED from the hint, never sent as `undefined`
   * (SPEC §8.1 `hint: { amountValue?, amountCurrency?, customerId? }`).
   * `@wc-bindable/remote` ≥ 0.10 validates `invoke` arguments as strict
   * JsonValue and rejects the call locally — before anything is sent —
   * when an object member is `undefined`
   * (`WC_BINDABLE_INVALID_JSON_VALUE`). With the earlier
   * `{ customerId: this.customerId ?? undefined, … }` shape every remote
   * prepare() whose element omitted `customer-id` (or `amount-*`) failed
   * that way. Omission costs nothing on the Core side: `requestIntent`
   * falls back per field to its instance-level input for any hint field
   * that is absent.
   */
  private _buildIntentHint(): IntentRequestHint {
    const hint: IntentRequestHint = {};
    const amountValue = this.amountValue;
    if (amountValue !== null) hint.amountValue = amountValue;
    const amountCurrency = this.amountCurrency;
    if (amountCurrency !== null) hint.amountCurrency = amountCurrency;
    const customerId = this.customerId;
    if (customerId !== null) hint.customerId = customerId;
    return hint;
  }

  private async _requestIntent(hint: IntentRequestHint): Promise<IntentCreationResult> {
    const request = { mode: this.mode, hint };
    if (this._isRemote) {
      return await this._proxy!.invokeWithOptions("requestIntent", [request], { timeoutMs: CORE_RPC_TIMEOUT_MS }) as IntentCreationResult;
    }
    if (!this._core) raiseError("no core attached.");
    return await this._core.requestIntent(request);
  }

  private async _reportConfirmation(report: ConfirmationReport): Promise<void> {
    if (this._isRemote) {
      await this._proxy!.invokeWithOptions("reportConfirmation", [report], { timeoutMs: CORE_RPC_TIMEOUT_MS });
      return;
    }
    if (!this._core) raiseError("no core attached.");
    await this._core.reportConfirmation(report);
  }

  /**
   * Report a confirmation outcome without letting a rejection escape the
   * submit flow. Resolves to whether the Core took it: only then does the
   * status on display say anything about this report. The user-facing outcome (`error` state, events) is already
   * settled by the caller before the report, and the Core / webhook path
   * reconciles terminal state, so a failed report must not turn a declined
   * card into a thrown `submit()`. But it must not vanish either: the
   * former `.catch(() => {})` at every call site hid the 0.10 strict-JSON
   * rejection that kept the Core from ever reaching `succeeded`. Route it
   * through `Stripe._logger` (phase `report-confirmation`, or
   * `report-confirming` for the notice that precedes confirm) so an
   * operator-installed sink sees it.
   *
   * Like the other best-effort RPCs (the cleanup `cancelIntent`s, `reset`),
   * the rejection never reaches `el.error`, in either mode, so it needs no
   * error window: there is nothing for the Shell to report. If the Core
   * did publish an `error` for the call, the `bind()` mirror (remote) or
   * the Core's own dispatch on this element (local) has already reported
   * it once; and because every RPC the Shell DOES report on only counts
   * publishes made after its own send, such a publish can never be
   * mistaken for another call's failure (see `_setErrorStateFromUnknown`).
   */
  private async _reportConfirmationBestEffort(report: ConfirmationReport): Promise<boolean> {
    try {
      await this._reportConfirmation(report);
      return true;
    } catch (e: unknown) {
      // A lost `confirming` only costs the `processing` display; a lost result
      // is worth telling apart from it.
      this._safeLog(report.outcome === "confirming" ? "report-confirming" : "report-confirmation", e);
      return false;
    }
  }

  /**
   * Resolves to `false` when the Core has no active intent, so that nothing was
   * cancelled (a 0.3 server answers nothing for either case).
   */
  private async _cancelIntent(intentId: string, link: CoreLink = this._coreLink()): Promise<boolean> {
    if (link.proxy) {
      return (await link.proxy.invokeWithOptions("cancelIntent", [intentId], { timeoutMs: CORE_RPC_TIMEOUT_MS })) !== false;
    }
    if (!link.core) raiseError("no core attached.");
    return (await link.core.cancelIntent(intentId)) !== false;
  }

  /**
   * The Core this element talks to right now. A prepare keeps the one it
   * started on: after a re-mount, `this._proxy` is another connection whose
   * Core does not know the old intent.
   */
  private _coreLink(): CoreLink {
    return { proxy: this._proxy, core: this._core };
  }

  /**
   * Best-effort Core reset (SPEC §7.6 / §8): it never rejects, in either
   * mode. A failure goes to `Stripe._logger` (phase `reset`) and never to
   * `el.error`, and the caller's result (`reset()`, `abort()`, a key
   * change) does not change.
   *
   * The local branch needs its own try/catch. `StripeCore.reset()` throws
   * synchronously (a disposed Core's `_disposed` guard), and inside this
   * `async` function that throw would become a rejection. `abort()` awaits
   * this call without a catch, so before this guard a local Core whose
   * reset threw made `abort()` reject, and the failure never reached the
   * logger.
   */
  private async _coreReset(): Promise<void> {
    if (this._isRemote) {
      await this._proxy!.invoke("reset").catch((e: unknown) => { this._safeLog("reset", e); });
      return;
    }
    try { this._core?.reset(); }
    catch (e: unknown) { this._safeLog("reset", e); }
  }

  private async _coreResume(intentId: string, mode: StripeMode, clientSecret: string): Promise<void> {
    if (this._isRemote) {
      await this._proxy!.invokeWithOptions("resumeIntent", [intentId, mode, clientSecret], { timeoutMs: CORE_RPC_TIMEOUT_MS });
      return;
    }
    if (!this._core) raiseError("no core attached.");
    await this._core.resumeIntent(intentId, mode, clientSecret);
  }

  /**
   * True when the URL looks like a Stripe 3DS redirect return — i.e. it
   * has both the intent id AND the matching client_secret. Either alone
   * is NOT treated as a resume trigger: the Core's resume path refuses
   * to hydrate state without the secret (default-secure), so kicking off
   * resume with a bare id would just surface as a failed resume while
   * also blocking the auto-prepare path. Requiring both keeps the auto-
   * prepare path open when someone hand-crafts a URL with only `?payment_intent=...`.
   */
  private _isPostRedirect(): boolean {
    // Once a resume has already completed on this instance (success OR
    // failure), treat the URL as "consumed". Otherwise, a URL whose
    // redirect params survived `history.replaceState` — e.g. because the
    // page is in a sandbox that blocked it, or the app strips them in a
    // router navigation we did not observe — would indefinitely block
    // `prepare()` and `_maybeAutoPrepare`, breaking retry-on-same-page
    // and consecutive-payment flows. `_resumed` flips the gate off as
    // soon as resume has had its one shot.
    if (this._resumed) return false;
    const params = new URLSearchParams(globalThis.location?.search ?? "");
    // `URLSearchParams.get` returns the raw value, including whitespace-only
    // strings. A hand-crafted URL like `?payment_intent= &payment_intent_client_secret= `
    // would otherwise pass the `!!` truthiness gate and force this Shell
    // through `_resumeFromRedirect`, where the Core's constant-time
    // compare denies the resume and surfaces a perpetual
    // `resume_client_secret_mismatch` toast — blocking auto-prepare on
    // every connect. Trimming first treats whitespace-only values as
    // absent so the auto-prepare path stays open for legitimate users
    // who landed on this page via a tampered or stripped-then-restored
    // URL. (Note: `URLSearchParams.get` already URL-decodes, so this
    // also handles `%20`-encoded whitespace correctly.) `decodeURIComponent`
    // is not called explicitly because `URLSearchParams.get` already
    // applies it.
    const get = (k: string): string => (params.get(k) ?? "").trim();
    const hasPayment = !!get("payment_intent") && !!get("payment_intent_client_secret");
    const hasSetup = !!get("setup_intent") && !!get("setup_intent_client_secret");
    // Malformed URLs that carry both tuples are treated as post-redirect;
    // `_resumeFromRedirect()` applies deterministic payment-first precedence.
    return hasPayment || hasSetup;
  }

  /**
   * Remove Stripe's 3DS-return query parameters from `location` after the
   * resume has folded their content into observable state. Serves two
   * purposes:
   *
   * 1. A browser reload, share, or back-button on the completion page
   *    must not re-trigger resume — once the state is hydrated, the URL
   *    should look like an ordinary app route.
   * 2. Clears `_isPostRedirect()`'s URL-based branch so later `prepare()`
   *    calls (retry buttons, consecutive payments on the same page) can
   *    proceed without the element getting permanently wedged.
   *
   * Uses `history.replaceState` so no history entry is pushed. Silently
   * no-ops in environments where `history` is absent or sandbox-blocked
   * — the `_resumed` flag in `_isPostRedirect()` is the backup guarantee.
   */
  private _stripRedirectParamsFromUrl(): void {
    const loc = globalThis.location;
    const hist = globalThis.history;
    if (!loc || !hist || typeof hist.replaceState !== "function") return;
    let url: URL;
    try { url = new URL(loc.href); } catch { return; }
    const strip = [
      "payment_intent",
      "payment_intent_client_secret",
      "setup_intent",
      "setup_intent_client_secret",
      "redirect_status",
    ];
    let changed = false;
    for (const k of strip) {
      if (url.searchParams.has(k)) {
        url.searchParams.delete(k);
        changed = true;
      }
    }
    if (!changed) return;
    const next = url.pathname + (url.search ? url.search : "") + url.hash;
    try { hist.replaceState(hist.state, "", next); }
    catch { /* sandbox blocked — _resumed is the fallback gate */ }
  }

  /**
   * Mark any in-flight `prepare()` as superseded. Paths that bump the
   * generation go through this helper so the reason (user abort vs config
   * change) is always recorded in lockstep with the counter.
   */
  private _markSupersede(userAbort: boolean): void {
    this._prepareGeneration++;
    this._supersedeIsUserAbort = userAbort;
    if (userAbort) this._userAborts++;
    this._resuming = false;
    this._recovery = null;
    this._heldFailures = null;
    const waiters = [...this._supersedeWaiters];
    this._supersedeWaiters.clear();
    for (const stop of waiters) stop();
  }

  /**
   * Let go of the prepare / submit in flight, so the next `prepare()` /
   * `submit()` starts its own instead of joining one that was superseded.
   * The old one keeps running to clean up after itself; its generation keeps
   * it from touching the element. Without this, a `reset()` or a re-mount
   * during a prepare left an empty element, and a confirm that never settles
   * swallowed every later `submit()`.
   *
   * Returns what announces the released `trigger`. Call it once the old form is
   * gone: a listener may submit again, and must not reach that form.
   */
  private _releaseInFlight(): () => void {
    this._preparePromise = null;
    return this._releaseSubmit();
  }

  private _releaseSubmit(): () => void {
    this._submitPromise = null;
    if (!this._trigger) return () => {};
    this._trigger = false;
    return () => {
      if (this._trigger) return; // set again meanwhile
      this.dispatchEvent(new CustomEvent("stripe-checkout:trigger-changed", { detail: false, bubbles: true }));
    };
  }

  /** `reset()`: forget the payment if the app has seen that it is out of its hands (`#payment`). */
  private _forgetShownPayment(): void {
    const payment = this.#payment;
    if (!payment) return;
    payment.shown = false;
    payment.discarded = true;
    if (payment.outcome === "open") return;
    // Seen before the resume RPC returned, by a listener that starts over.
    if (payment.fromUrl) this._consumeRedirect();
    this.#payment = null;
  }

  private _noteOutcome(payment: SentPayment, status: StripeStatus): void {
    // A challenge that this page is running is part of the confirm.
    payment.outcome = status === "succeeded" ? "paid"
      : status === "requires_action" && !payment.running ? "action"
      : "open";
  }

  /** Nothing was charged on this intent, and nothing will be unless the form confirms it again. */
  private _forgetPayment(intentId: string): void {
    if (this.#payment?.intentId === intentId) this.#payment = null;
    if (this._sentIntentId === intentId) this._sentIntentId = null;
  }

  /** Settles like `p`, or rejects as soon as the current prepare is superseded. */
  private _untilSuperseded<T>(p: Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const stop = (): void => reject(new Error("[@csbc-dev/stripe] prepare() superseded."));
      this._supersedeWaiters.add(stop);
      p.then(
        (value) => { this._supersedeWaiters.delete(stop); resolve(value); },
        (e: unknown) => { this._supersedeWaiters.delete(stop); reject(e as Error); },
      );
    });
  }

  /**
   * Fire an auto-prepare if all prerequisites are met. Idempotent: no-op if
   * already prepared, preparing, or in a post-3DS-redirect resume where
   * `_resumeFromRedirect` is the authoritative state rebuild path.
   *
   * Called from `connectedCallback`, `attachLocalCore`, and `_connectRemote`
   * — each of those can be the last prerequisite to arrive, so each is a
   * potential trigger point. Running more often than needed is fine because
   * of the guards below.
   */
  private _maybeAutoPrepare(): void {
    if (!this.isConnected) return;
    if (!this._hasCore || this._recovery) return;
    // A payment was sent. Show how it ended if that is not on display yet;
    // either way, never create a second intent next to it.
    const payment = this.#payment;
    if (payment) {
      if (!payment.shown && !this._paymentElement) {
        this._recover(payment.fromUrl ? "show" : "prepare", true).catch(() => { /* on `el.error` already, as below */ });
      }
      return;
    }
    if (this._isPostRedirect()) return;
    if (!this.publishableKey) return;
    if (this._paymentElement || this._preparePromise) return;
    this.prepare().catch(() => {
      // Errors are already surfaced via `_setErrorState` inside prepare();
      // swallow here so the auto path does not log unhandled rejections.
    });
  }

  // --- Elements lifecycle ---

  private async _ensureStripeJs(): Promise<StripeJsLike> {
    const key = this.publishableKey;
    if (!key) {
      raiseError("publishable-key is required before prepare().");
    }
    // Self-consistency: if the cached instance was built for a different
    // key, drop it. `attributeChangedCallback` proactively invalidates on
    // key change, but this keeps `_ensureStripeJs` robust on its own — a
    // future refactor that routes keys through a different channel would
    // otherwise regress silently.
    if (this._stripeJs && this._stripeJsKey !== key) {
      this._stripeJs = null;
      this._stripeJsKey = "";
    }
    if (this._stripeJs) return this._stripeJs;
    const loaded = await Stripe._loader(key);
    // Loader is async. If `publishable-key` flipped between the dispatch
    // and resolution of this loader call, the `loaded` instance is bound
    // to the OLD key's Stripe account — returning it would let the caller
    // mount Elements / submit payment methods against the wrong account.
    // Fail loud; the outer prepare()'s supersede guard catches this and
    // `_maybeAutoPrepare` re-fires with the new key afterward.
    if (this.publishableKey !== key) {
      raiseError("publishable-key changed during Stripe.js load — aborting prepare().");
    }
    this._stripeJs = loaded;
    this._stripeJsKey = key;
    return loaded;
  }

  private _ensureMountHost(): HTMLDivElement {
    if (this._mountHost && this._mountHost.isConnected) return this._mountHost;
    // `HTMLElement.ownerDocument` is `Document | null` per the WebIDL —
    // typically non-null once the element exists (connected or not), but
    // pre-render / detached / SSR-shim environments can leave it null.
    // Fall back to the global `document` so a `_ensureMountHost` call
    // outside a normal DOM tree fails with a clear "no document" message
    // rather than a `null.createElement` TypeError that obscures the
    // root cause.
    const doc = this.ownerDocument ?? (typeof document !== "undefined" ? document : null);
    if (!doc) raiseError("ownerDocument is unavailable; cannot mount Stripe Elements outside a document.");
    const host = doc.createElement("div") as HTMLDivElement;
    host.dataset.stripeCheckoutMount = "";
    this.appendChild(host);
    this._mountHost = host;
    return host;
  }

  private _teardownElements(): void {
    if (this._paymentElement) {
      try { this._paymentElement.destroy(); } catch { /* already detached */ }
      this._paymentElement = null;
    }
    this._elements = null;
    // Do NOT null out `_stripeJs` — it is keyed to the publishable key, not
    // the intent, so the same instance is reusable across intents.
    if (this._mountHost) {
      try { this._mountHost.remove(); } catch { /* already removed */ }
      this._mountHost = null;
    }
    // Clear the clientSecret slot on teardown. A stale clientSecret kept
    // past its intent is never useful (Stripe binds it to that single
    // intent) and a test or future refactor that accidentally references
    // it should fail fast, not succeed with a half-stale value.
    this.#clientSecret = "";
    // `_preparedMode` is scoped to the mounted Elements lifetime — same
    // as clientSecret. A fresh prepare() reassigns it.
    this._preparedMode = null;
    this._preparedIntentId = null;
    // Re-arm the return-url warning so the next prepare lifecycle can
    // fire it again if the caller has still not set a return-url.
    this._warnedMissingReturnUrl = false;
    // Same re-arm for the dangerous-return-url getter warning.
    this._warnedDangerousReturnUrl = false;
  }

  private async _mountElements(clientSecret: string, gen: number): Promise<void> {
    const stripeJs = await this._untilSuperseded(this._ensureStripeJs());
    // Nothing below awaits. A superseded prepare must stop here: the element
    // may already hold the Elements of the prepare that replaced it.
    if (gen !== this._prepareGeneration) raiseError("prepare() superseded.");
    // Try the configured `appearance` first; on a Stripe.js
    // `elements()` throw retry once with `appearance: undefined`.
    // The `set appearance` setter has a hot-swap try/catch on the
    // post-mount path (`elements.update({ appearance })`), but the
    // initial-mount path had no such recovery — a pre-prepare
    // assignment of a malformed Appearance payload would otherwise
    // wedge prepare() entirely (Stripe.js throws inside `elements()`
    // before we ever reach a hot-swap site). This retry isolates the
    // appearance contribution: if Stripe.js accepts the call with
    // `appearance: undefined`, the misconfiguration is on the
    // Appearance side and prepare can still complete with default
    // styling; if the second call also throws, the failure is
    // unrelated to appearance and the original error is propagated
    // up to `prepare()` for normal error handling.
    let elements: StripeElementsLike;
    try {
      elements = stripeJs.elements({ clientSecret, appearance: this._appearance });
    } catch (appearanceErr: unknown) {
      // Only retry if a non-undefined appearance was passed —
      // otherwise the error is not appearance-related and retrying
      // is pointless work that would mask the real diagnostic.
      if (this._appearance === undefined) throw appearanceErr;
      this.dispatchEvent(new CustomEvent("stripe-checkout:appearance-warning", {
        detail: {
          message: "stripe.elements({ appearance }) threw at mount; retrying with default appearance.",
          error: appearanceErr,
        },
        bubbles: true,
      }));
      elements = stripeJs.elements({ clientSecret });
    }
    const paymentElement = elements.create("payment", {});
    const host = this._ensureMountHost();
    paymentElement.mount(host);
    paymentElement.on("ready", () => {
      this.dispatchEvent(new CustomEvent("stripe-checkout:element-ready", { bubbles: true }));
    });
    paymentElement.on("change", (ev: Record<string, unknown>) => {
      // Surface only the completeness flag — Stripe ships the full element
      // value here which can include sensitive hints; leaking them via a
      // CustomEvent detail would violate our PCI scope claim.
      this.dispatchEvent(new CustomEvent("stripe-checkout:element-change", {
        detail: { complete: !!ev.complete },
        bubbles: true,
      }));
    });
    paymentElement.on("loaderror", (ev: Record<string, unknown>) => {
      // Stripe could not load the form (blocked iframe, bad client secret).
      // `mount()` does not throw for it, so without this the customer saw an
      // empty box under `status = "collecting"` and no error.
      if (this._paymentElement !== paymentElement) return;
      const cause = ev.error && typeof ev.error === "object" ? ev.error as Record<string, unknown> : {};
      this._setErrorState(this._sanitizeStripeJsError(typeof cause.message === "string"
        ? cause
        : { ...cause, message: "[@csbc-dev/stripe] the Payment Element failed to load." }));
    });
    this._elements = elements;
    this._paymentElement = paymentElement;
  }

  // --- Public commands ---

  /**
   * Create the intent on the Core and mount Stripe Elements into this
   * element. Idempotent — concurrent callers share one in-flight promise
   * and a second call after success is a no-op until `reset()` / `abort()`.
   *
   * Normally auto-fires from `connectedCallback` / `attachLocalCore` /
   * `_connectRemote` (whichever is the last prerequisite to land), so that
   * a `<stripe-checkout publishable-key="..." mode="payment">` tag renders
   * Elements without any imperative setup. Callers that prefer explicit
   * control can turn off the auto path by setting the required attributes
   * AFTER `connectedCallback` (unsupported in v1 — prepare() manually) or
   * just call `prepare()` directly.
   *
   * Failure is stored on `this.error` and the promise rejects. A failed
   * prepare does NOT wedge the element: the next call re-attempts from
   * scratch (the rolled-back intent is cancelled on the server).
   */
  async prepare(): Promise<void> {
    if (this._recovery) {
      const { then, work } = this._recovery;
      if (then !== "abort") return work;
      // `abort()` is about the payment so far, this call about the next one.
      const gen = this._prepareGeneration;
      await work.catch(() => { /* superseded */ });
      if (gen !== this._prepareGeneration) raiseError("prepare() superseded.");
      return this.prepare();
    }
    if (this._paymentElement && this._elements && this.#clientSecret) return;
    if (this._preparePromise) return this._preparePromise;
    // A payment was sent and may have charged the card. If its outcome is on
    // display there is nothing to prepare (`reset()` starts another payment);
    // if not, ask for it first. The same goes for a payment that the redirect
    // URL names: creating an intent instead would double-charge.
    if (this.#payment?.shown) return;
    if (this.#payment || this._isPostRedirect()) {
      if (!this._hasCore) this._refusePrepare("no core attached.");
      return this.#payment ? this._recover("prepare") : this._resumeFromRedirect();
    }
    return this._prepareNew();
  }

  /**
   * Reject a `prepare()` and say why on `el.error` as well: auto-prepare
   * swallows the rejection, and a mispasted key used to leave an empty element
   * with no error.
   */
  private _refusePrepare(message: string): never {
    this._setErrorState({ message: `[@csbc-dev/stripe] ${message}` });
    raiseError(message);
  }

  /** The way to a form when no earlier payment is in the way. */
  private async _prepareNew(): Promise<void> {
    if (!this.publishableKey) {
      this._refusePrepare("publishable-key is required before prepare().");
    }
    // Early format check. Stripe publishable keys always have the `pk_`
    // prefix (`pk_live_...` / `pk_test_...` / future `pk_*_...` variants).
    // Without this, a mispasted secret key (`sk_live_...`) gets all the
    // way to Stripe.js before failing with an opaque "Invalid API Key"
    // message — the local fail-loud here turns a DX cliff into an
    // `[@csbc-dev/stripe]`-prefixed diagnostic.
    if (!this.publishableKey.startsWith("pk_")) {
      this._refusePrepare('publishable-key must be a Stripe publishable key (starts with "pk_").');
    }
    return this._startPrepare();
  }

  /** The pipeline behind `prepare()`: create an intent, then mount the form. */
  private _startPrepare(): Promise<void> {
    // Snapshot the mode at the top of prepare so that an attribute flip
    // after this point cannot desync the confirm path.
    const preparedMode: StripeMode = this.mode;
    // Supersede marker. Captured before any await so every await boundary
    // below can verify the prepare still represents the current config.
    // `_invalidateForKeyChange` bumps `_prepareGeneration`, which causes
    // the checks below to abort the rest of this prepare.
    const gen = this._prepareGeneration;
    const link = this._coreLink();
    // A new attempt reports its own failures, whatever still goes on about the last.
    this._heldFailures = null;
    // Cancel the intent of a prepare that did not finish. After a user abort
    // the caller waits for it, so `abort()` and the disconnect cleanup, which
    // wait for this promise, do not cancel a second time or close the
    // connection under it.
    const discard = async (intentId: string): Promise<void> => {
      const cancelled = this._cancelIntent(intentId, link).catch((e: unknown) => { this._safeLog("cancelIntent", e); });
      if (gen !== this._prepareGeneration && this._supersedeIsUserAbort) await cancelled;
    };
    const promise = (async () => {
      this._clearErrorState();
      let creation: IntentCreationResult;
      const hint = this._buildIntentHint();
      // Window for the requestIntent RPC, taken right before it is sent
      // (`_requestIntent` sends synchronously on entry).
      const sent = this._coreErrorWindow();
      try {
        creation = await this._requestIntent(hint);
      } catch (e: unknown) {
        // If a supersede already ran (reset / abort / disconnect / key
        // change), the Core's own cancellation path throws a
        // "requestIntent superseded" error that should NOT reach
        // observable state — the user-visible truth is that this prepare
        // was explicitly aborted. Matches the gen-check in the mount
        // catch below.
        if (gen === this._prepareGeneration) {
          this._setErrorStateFromUnknown(e, sent);
          // The Core may still be working on it and would land on
          // `collecting` with no form here. Supersede it: the Core then
          // cancels the intent when it arrives.
          if ((e as { code?: unknown } | null)?.code === TIMEOUT_CODE) void this._coreReset();
        }
        throw e;
      }
      // Config superseded during _requestIntent. The intent we just
      // created (or the Core's cancel path created and cancelled) is
      // orphaned under the old configuration — best-effort cancel it
      // before aborting so the prior account does not retain a
      // requires_payment_method row forever. The cleanup handler decides
      // whether to auto-retry based on the supersede reason.
      if (gen !== this._prepareGeneration) {
        await discard(creation.intentId);
        raiseError("prepare() superseded.");
      }
      // Latch the intent id BEFORE the `_mountElements` await so a
      // `disconnectedCallback` that fires mid-mount (portal/teleport,
      // user navigation, framework tear-down) can see the orphan id
      // and route it through `_disposeRemoteWithBestEffortReset` /
      // `abort()`'s cancel path. Without this latch, the cleanup paths
      // would observe `_preparedIntentId === null` even though the
      // intent already exists at Stripe — leaking a `requires_payment_
      // method` row until natural expiry.
      //
      // `#clientSecret` and `_preparedMode` are NOT latched here:
      //   - `#clientSecret` (SPEC §5.2) MUST NOT widen its lifetime —
      //     it stays a local argument until mount succeeds. The Shell
      //     never needs the secret on the failure path, and a latch
      //     would also widen its retention window across the
      //     `_mountElements` await for no benefit.
      //   - `_preparedMode` is the "submit() may proceed" latch and
      //     must NOT flip true until Elements is actually mounted —
      //     otherwise a `submit()` interleaved between
      //     `_requestIntent` and `_mountElements` would observe a
      //     non-null `_preparedMode` and skip the auto-prepare path.
      this._preparedIntentId = creation.intentId;
      // Defer field-assignment of `#clientSecret` until AFTER `_mountElements`
      // succeeds (SPEC §5.2 — secrets MUST NOT be retained for longer than
      // strictly necessary). Mounting only needs the value as an argument,
      // so on the failure path the secret never lands on `this`. Pre-mount
      // assignment widened the lifetime of the secret across the entire
      // `_mountElements` await for no benefit.
      try {
        await this._mountElements(creation.clientSecret, gen);
      } catch (e: unknown) {
        // Elements mount failed — roll back the intent on the server so it
        // does not sit in requires_payment_method forever billing nothing
        // but leaking a row. cancelIntent is a no-op for SetupIntents.
        const discarded = discard(creation.intentId);
        // Release the early-latched intent id on the mount-failure path
        // so a subsequent abort/disconnect does not double-cancel the
        // intent we already canceled here.
        if (this._preparedIntentId === creation.intentId) {
          this._preparedIntentId = null;
        }
        // Do not record the supersede-abort as an observable error: it is
        // a normal consequence of user action (key swap / reset / abort /
        // disconnect), not a failure mode.
        if (gen === this._prepareGeneration) {
          this._setErrorStateFromUnknown(e, SHELL_SIDE_FAILURE);
        }
        await discarded;
        throw e;
      }
      // Superseded by a listener that ran inside _mountElements. Tear down
      // and cancel.
      if (gen !== this._prepareGeneration) {
        this._teardownElements();
        await discard(creation.intentId);
        // Same release as the mount-failure branch above.
        if (this._preparedIntentId === creation.intentId) {
          this._preparedIntentId = null;
        }
        raiseError("prepare() superseded.");
      }
      this.#clientSecret = creation.clientSecret;
      this._preparedMode = preparedMode;
      // `_preparedIntentId` was already latched immediately after
      // `_requestIntent` (see above); re-assign here as a no-op for
      // symmetry with `_preparedMode` / `#clientSecret`.
      this._preparedIntentId = creation.intentId;
    })();
    this._preparePromise = promise;
    // Clear the slot on both branches so a rejected prepare does not
    // permanently latch the element into "preparing forever". On a
    // supersede caused by CONFIG change (key-change), re-fire auto-prepare
    // so the new config converges. On a USER abort (reset / abort /
    // disconnect), do NOT retry — the user asked for idle and retrying
    // would silently undo that request.
    const cleanup = (): void => {
      if (this._preparePromise === promise) this._preparePromise = null;
      if (gen !== this._prepareGeneration && !this._supersedeIsUserAbort) {
        this._maybeAutoPrepare();
      }
    };
    promise.then(cleanup, cleanup);
    return promise;
  }

  /**
   * Confirm the active intent. Requires `prepare()` to have already
   * mounted Elements — if not, `submit()` waits for an in-flight prepare
   * or kicks one off, then fails with "not prepared" if Elements still
   * isn't mounted by then (e.g. missing publishable-key).
   *
   * Once the payment has succeeded it does nothing: Stripe would answer the
   * second confirm with an error, and the customer has paid. Call `reset()`
   * and `prepare()` for another payment.
   *
   * Legal outcomes:
   *   - succeeded / processing / requires_action / failed → `reportConfirmation`
   *   - 3DS redirect → `confirmPayment` redirects away; the next page load's
   *     `connectedCallback` handles `_resumeFromRedirect`.
   */
  submit(): Promise<void> {
    // Dedupe concurrent submits. A double-click must yield ONE confirm,
    // not two that race on reportConfirmation — the Core only
    // distinguishes by intentId + generation, so a second confirm for
    // the same intent would overwrite the first's outcome.
    //
    // Return the in-flight promise directly (not an `async` wrapper
    // around it) so repeat callers share identity and can observe a
    // unified resolution rather than racing on separately-allocated
    // wrappers around the same underlying work.
    if (this._submitPromise) return this._submitPromise;
    const promise = this._submitImpl();
    this._submitPromise = promise;
    const cleanup = (): void => {
      if (this._submitPromise === promise) this._submitPromise = null;
    };
    promise.then(cleanup, cleanup);
    return promise;
  }

  private async _submitImpl(): Promise<void> {
    if (this._isPaid()) return;
    this._clearErrorState();

    // Snapshot the prepare-generation BEFORE awaiting any in-flight
    // prepare. If a user-abort path (reset / abort / disconnect) bumps
    // the generation while we are parked on `_preparePromise`, we MUST
    // NOT silently fall through to the auto-prepare branch below — that
    // would create a SECOND PaymentIntent under the same submit() call,
    // exposing the app to a duplicate charge.
    //
    // The Core also drops superseded reportConfirmation calls, but the
    // double-intent has already happened at Stripe by the time the
    // confirm fires. The fix has to land at the Shell, before another
    // `_requestIntent` is allowed.
    //
    // Distinguish user-abort (reset/abort/disconnect) from config-change
    // supersede (key-change `_invalidateForKeyChange`): the latter's
    // cleanup auto-retries prepare itself, so submit should wait for that
    // and proceed via the auto-prepare branch. Only user-abort must fail
    // loud.
    const userAborts = this._userAborts;
    const failIfAborted = (): void => {
      // The user fired reset() / abort() / disconnect during the prepare
      // wait. Going on would silently undo that: create a brand new intent
      // for the same `submit()` call, or confirm the form of the attempt
      // that came after it. Fail loud so the caller observes the supersede,
      // can re-arm prepare deliberately, and is not surprised by a charge
      // that bypassed the abort. (A config change, `_invalidateForKeyChange`,
      // falls through: its cleanup already scheduled a fresh auto-prepare,
      // and the auto-prepare branch below will pick it up.)
      if (userAborts === this._userAborts) return;
      const err = new Error("[@csbc-dev/stripe] submit() superseded by reset() / abort() / disconnect during prepare wait — call prepare() explicitly to retry.");
      // Not over an attempt that has taken the place of this one.
      const replaced = (this._paymentElement !== null && this._paymentElement !== form)
        || (this._preparePromise !== null && this._preparePromise !== awaited)
        || (this._recovery !== null && this._recovery.then !== "abort");
      if (!replaced) this._setErrorState({ code: "submit_superseded", message: err.message });
      throw err;
    };
    const form = this._paymentElement;
    const awaited = this._preparePromise;

    // With a recovery under way, `prepare()` below knows what to wait for.
    if (awaited && !this._recovery) {
      // Propagate the prior prepare's rejection instead of swallowing it.
      // The old behavior — swallow + fall through to a second `prepare()`
      // call below — would create a second PaymentIntent while the first
      // prepare's best-effort `_cancelIntent(creation.intentId)` is still
      // in flight, leaving the app with one canceled + one live intent
      // and the original failure hidden from the caller.
      const gen = this._prepareGeneration;
      try {
        await awaited;
      } catch (e: unknown) {
        failIfAborted();
        // A new publishable key cut it off: go on with the prepare for that one.
        if (gen === this._prepareGeneration) throw e;
      }
    }
    failIfAborted();
    if (!this._paymentElement || !this._elements || !this.#clientSecret) {
      // Auto-prepare as an ergonomic fallback. Only reachable when no
      // prior `prepare()` was in flight (the await above already either
      // succeeded or threw). Users who set attrs before appendChild get
      // auto-prepare for free in connectedCallback; this branch covers
      // the path where attrs arrive later and the user then calls
      // `submit()` directly without an explicit `prepare()`.
      try {
        await this.prepare();
      } catch (e: unknown) {
        failIfAborted();
        throw e;
      }
      failIfAborted();
      // `prepare()` may have found that an earlier payment went through, or is
      // on its way.
      if (this.#payment?.shown) return;
    }
    if (!this._paymentElement || !this._elements || !this.#clientSecret) {
      const err = new Error("[@csbc-dev/stripe] Elements not mounted — prepare() did not complete.");
      this._setErrorState({ message: err.message });
      throw err;
    }

    // Confirming without a Core would charge the card with nobody to record
    // it: the form survives a dropped WebSocket until the element is re-mounted.
    if (!this._hasCore) {
      const err = new Error("[@csbc-dev/stripe] no core attached.");
      this._setErrorState({ message: err.message });
      throw err;
    }

    const stripeJs = this._stripeJs!;
    const returnUrl = this.returnUrl;
    // DX warning: `redirect: "if_required"` + no return_url is a valid
    // combination for strictly inline flows, but if Stripe.js decides
    // a redirect IS required at confirm time it throws with an opaque
    // "Invalid confirmParams" message. Dispatch a single observability
    // event when this configuration is reached so apps can listen and
    // surface the risk — listen to nothing and the flow still behaves
    // exactly as before.
    //
    // Fires for BOTH payment and setup modes: SetupIntent flows ALSO
    // redirect for several common European payment methods (iDEAL,
    // Bancontact, SEPA Direct Debit mandate, BLIK) when used with
    // `automatic_payment_methods: { enabled: true }`. The earlier
    // payment-only gating was based on an "empirically rare" intuition
    // that is no longer justified — Stripe's setup-mode redirect
    // surface has grown, and the Stripe.js error on missing
    // `return_url` is the same opaque "Invalid confirmParams" message
    // for both modes, so the DX warning is equally valuable on either.
    const submitMode = this._preparedMode ?? this.mode;
    if (!returnUrl && !this._warnedMissingReturnUrl) {
      this._warnedMissingReturnUrl = true;
      this.dispatchEvent(new CustomEvent("stripe-checkout:missing-return-url-warning", {
        detail: {
          // Cover the full class of affected payment methods. Naming
          // only 3DS would misroute the reader into thinking
          // card-only accounts are immune, and naming only payment-
          // mode would mislead apps that prepare in setup mode (which
          // can also redirect for iDEAL / Bancontact mandates / SEPA
          // / BLIK).
          mode: submitMode,
          message: submitMode === "payment"
            ? "submit() reached without a return-url. Redirect-required payment methods (3DS cards, Konbini, wallets, Klarna, etc.) will fail at confirm time with an opaque error. Set return-url if any payment method in the account may require a redirect."
            : "submit() reached without a return-url. Setup-mode redirect-required payment methods (iDEAL, Bancontact mandates, SEPA Direct Debit, BLIK) will fail at confirm time with an opaque error. Set return-url if any payment method in the account may require a redirect.",
        },
        bubbles: true,
      }));
    }
    const common = {
      elements: this._elements!,
      clientSecret: this.#clientSecret,
      confirmParams: returnUrl ? { return_url: returnUrl } : {},
      // `redirect: "if_required"` lets confirmPayment resolve inline for
      // non-redirect PaymentMethods (cards without 3DS challenge) and only
      // redirect when Stripe's next_action requires it. Without this the
      // SPA-style inline-succeed path would never be reachable.
      redirect: "if_required" as const,
    };

    // Dispatch on the mode captured at prepare() — NOT `this.mode`. If the
    // consumer flipped the attribute between prepare and submit, the
    // mounted Elements and clientSecret are still bound to preparedMode,
    // so calling the other confirm API would throw inside Stripe.js with
    // an opaque "clientSecret does not match the intent type" error. We
    // already emitted `stripe-checkout:stale-config` when the attribute
    // changed; silent mis-dispatch on top of that would be worse.
    // Snapshot the supersede counter BEFORE confirm. `reset()` / `abort()` /
    // `disconnectedCallback()` all call `_markSupersede(true)` which bumps
    // `_prepareGeneration`. A late confirm result (success, decline, or
    // network throw) arriving after the user has asked to discard the
    // attempt must NOT leak back into observable state — the Core already
    // drops the stale `reportConfirmation` via its `_activeIntent == null`
    // guard, but the Shell's own `_setErrorState` / error-event dispatch
    // runs before that RPC and would otherwise paint `this.error` with
    // `card_declined` (or similar) after `reset()` cleared it. Mirrors the
    // same supersede discipline prepare() already uses around its awaits.
    const submitGen = this._prepareGeneration;
    const confirmMode = this._preparedMode ?? this.mode;
    let result: { paymentIntent?: Record<string, unknown>; setupIntent?: Record<string, unknown>; error?: Record<string, unknown> };
    const intentIdForReport = this._preparedIntentId ?? this.intentId ?? "";
    // Defense: by this point we have passed the `!_paymentElement` gate
    // above, so `_preparedIntentId` is expected to be set. If some future
    // refactor ever lets an empty id slip through, downstream
    // `_applyIntentOutcome` would unconditionally call `_setErrorState`
    // in the `requires_payment_method` / `canceled` branches even though
    // Core drops the report for an unmatched id — leaving a ghost error
    // observable on `this.error`. Fail loud here before that happens.
    //
    // Populate `_errorState` BEFORE raising so the standard "submit()
    // rejects AND `el.error` is set" contract holds. `_submitImpl` is
    // entered from `submit()` which has already cleared local error
    // state at the top, so without this explicit setError the reject
    // would leave `el.error === null` — inconsistent with every other
    // failure path in this method (confirm-throw, result.error,
    // malformed result, requires_payment_method, …) and surprising for
    // app code that wires "show error on submit reject" off `el.error`.
    if (!intentIdForReport) {
      const invariantErr: StripeError = {
        code: "prepare_invariant_violated",
        message: "[@csbc-dev/stripe] submit() reached confirm with no intent id — prepare() invariant violated.",
      };
      this._setErrorState(invariantErr);
      raiseError(invariantErr.message);
    }
    // From here on the card may be charged. Remember the intent until its
    // result is known, stop treating it as ours to cancel, and let the Core
    // show `processing` (SPEC §4). The report is not awaited: it must leave
    // before confirm starts, not delay it.
    const retry = this.#payment !== null;
    this._sentIntentId = intentIdForReport;
    const payment: SentPayment = this.#payment = {
      intentId: intentIdForReport, clientSecret: this.#clientSecret, mode: confirmMode,
      outcome: "open", shown: false, generation: submitGen,
      running: true, discarded: false, fromUrl: false, then: "prepare",
    };
    void this._reportConfirmationBestEffort({ intentId: intentIdForReport, outcome: "confirming" });
    try {
      result = confirmMode === "payment"
        ? await stripeJs.confirmPayment(common)
        : await stripeJs.confirmSetup(common);
      payment.running = false;
    } catch (e: unknown) {
      payment.running = false;
      // Superseded mid-confirm (abort / reset / disconnect). The user-
      // visible truth is their terminate request — swallow the confirm
      // throw entirely rather than surface it through `this.error` or a
      // `stripe-checkout:error` event, and skip the Core report (Core will
      // drop it anyway; calling it on a null `_activeIntent` would still
      // add a no-op round-trip across the remote transport).
      if (submitGen !== this._prepareGeneration) {
        this._noteLateResult(payment, { error: e }, retry);
        return;
      }
      // The response was lost but the webhook has already reported success.
      if (this._isPaid()) return;
      // Sanitize the throw before piping its message into a
      // `reportConfirmation` payload that crosses the wire. A browser
      // extension / proxy / custom loader can decorate Stripe.js's
      // confirm throw with a pathologically long `message` (or one
      // containing internal hostnames, query parameters, secret-looking
      // strings, …). Forwarding it verbatim would inflate the
      // RemoteShellProxy frame echoing the report and surface the same
      // raw string on Core's `_error` until `_sanitizeError` re-runs.
      // `_sanitizeStripeJsError` length-caps the message under
      // `MAX_ERROR_MESSAGE_LENGTH` and shape-normalizes the rest —
      // mirroring the policy used on the `result.error` branch below.
      const rawThrowError = (e && typeof e === "object")
        ? this._sanitizeStripeJsError(e as Record<string, unknown>)
        : { message: "confirm threw." };
      if (isRefusal(e, retry)) {
        await this._applyRefusal(intentIdForReport, rawThrowError);
        throw e;
      }
      await this._applyLostAnswer(intentIdForReport, rawThrowError, submitGen);
      // Discarded meanwhile, or it went through (or is on its way) after all.
      if (submitGen !== this._prepareGeneration || payment.shown) return;
      throw e;
    }

    if (submitGen !== this._prepareGeneration) {
      this._noteLateResult(payment, result, retry);
      return;
    }

    if (result.error) {
      const settled = settledIntentOf(result.error);
      if (settled) {
        await this._applyIntentOutcome(settled, intentIdForReport, submitGen);
        return;
      }
      if (this._isPaid()) return; // the webhook was faster
      const err = this._sanitizeStripeJsError(result.error);
      if (isRefusal(result.error, retry)) await this._applyRefusal(intentIdForReport, err);
      else await this._applyLostAnswer(intentIdForReport, err, submitGen);
      return;
    }

    const intent = (result.paymentIntent ?? result.setupIntent) as Record<string, unknown> | undefined;
    if (!intent) {
      // Stripe.js is contracted to return one of {paymentIntent, setupIntent, error};
      // reaching this branch means a malformed result slipped through. Do
      // not leave the UI wedged on `processing` / `loading=true`. Surface
      // the anomaly for observability and fall back to a processing
      // report so the webhook path can still reconcile terminal state.
      this.dispatchEvent(new CustomEvent<UnknownStatusDetail>("stripe-checkout:unknown-status", {
        detail: {
          source: "shell-malformed",
          intentId: intentIdForReport,
          mode: this._preparedMode ?? this.mode,
          status: "",
          reason: "stripe.confirm returned no intent and no error",
        },
        bubbles: true,
      }));
      await this._reportConfirmationBestEffort({
        intentId: intentIdForReport,
        outcome: "processing",
      });
      return;
    }
    await this._applyIntentOutcome(intent, intentIdForReport, submitGen);
  }

  /** Stripe said no: nothing was charged. The form stays for another try. */
  private async _applyRefusal(intentId: string, err: StripeError): Promise<void> {
    const gen = this._prepareGeneration;
    this._forgetPayment(intentId);
    // A local Core announces the report's error on this element itself.
    const local = this._core !== null;
    if (!local) this._setErrorState(err);
    await this._reportConfirmationBestEffort({ intentId, outcome: "failed", error: err });
    if (local && gen === this._prepareGeneration && !this.error) this._setErrorState(err);
  }

  /**
   * The confirm's answer was lost, so nobody here knows whether the card was
   * charged. Do not call it a failure: the Core asks Stripe and publishes what
   * it finds (`err` if the payment did not go through). `#payment` stays even
   * then, because the confirm may still be on its way to Stripe.
   */
  private async _applyLostAnswer(intentId: string, err: StripeError, submitGen: number): Promise<void> {
    const asked = await this._reportConfirmationBestEffort({ intentId, outcome: "unknown", error: err });
    if (submitGen !== this._prepareGeneration || this._isPaid()) return;
    if (asked) this._notePending(intentId);
    // The Core could not be asked, so nobody has said anything yet. (Without
    // a Core, `transport_unavailable` is on display already.)
    if (this._hasCore && !this.#payment?.shown && !this.error) this._setErrorState(err);
  }

  /**
   * The Core has taken a report, and shows that the payment is on its way. Call
   * it only then: `processing` is on display from the moment confirm starts.
   */
  private _notePending(intentId: string): void {
    const payment = this.#payment;
    if (payment?.intentId !== intentId || payment.outcome === "paid" || !this._paymentPending()) return;
    payment.shown = true;
    this._noteOutcome(payment, this.status);
  }

  /**
   * A confirm that settled after `reset()` / `abort()` / a disconnect. What it
   * says is not shown as such: the Core decides. If the element has cleared its
   * display, a refusal settles the payment, and anything else waits for the next
   * `prepare()`. If it is showing this payment again (after a re-mount, or
   * because the cancel was refused), the display is out of date: ask the Core
   * once more.
   */
  private _noteLateResult(
    payment: SentPayment,
    result: { paymentIntent?: Record<string, unknown>; setupIntent?: Record<string, unknown>; error?: unknown },
    retry: boolean,
  ): void {
    const status = (result.paymentIntent ?? result.setupIntent)?.status;
    const refused = isRefusal(result.error, retry) || status === "requires_payment_method" || status === "canceled";
    if (!refused) {
      this._safeLog("late-confirmation", new Error(
        `[@csbc-dev/stripe] ${payment.intentId} may have been charged after the attempt was discarded (${typeof status === "string" ? status : "no answer"}).`,
      ));
    }
    if (this.#payment !== payment) return; // cancelled meanwhile
    if (payment.generation === this._prepareGeneration) void this._askAgain(payment);
    else if (refused) this._forgetPayment(payment.intentId);
  }

  private async _askAgain(payment: SentPayment): Promise<void> {
    const gen = this._prepareGeneration;
    while (this._recovery) await this._recovery.work.catch(() => { /* reported already */ });
    if (gen !== this._prepareGeneration || this.#payment !== payment || !this._hasCore || this._isPaid()) return;
    // The element was showing this payment, so a failure is news to the customer
    // and is announced, unless the app has asked for another form already.
    const then = payment.then === "abort" ? "abort" : payment.discarded ? "prepare" : "show";
    await this._recover(then, true).catch(() => { /* on `el.error` already */ });
  }

  /**
   * Tear down Elements + return the Core to idle. Does NOT call the Stripe
   * API to cancel the intent — use `abort()` for that. `reset()` is the
   * cheap "user navigated away / UI wants a clean slate" path.
   *
   * It does not prepare again: call `prepare()` after it to show a new form
   * (SPEC §5.4). Both can be called back to back, also while an earlier
   * prepare or submit is still in flight. If nobody knows yet whether the last
   * confirm charged the card, that `prepare()` finds out first (`_recover`).
   */
  reset(): void {
    // Supersede any in-flight prepare() BEFORE teardown, so a prepare
    // parked on `_requestIntent` / `_mountElements` does not resume and
    // silently re-mount / re-seed state after reset returned. User-abort
    // semantics — cleanup must NOT auto-retry.
    this._markSupersede(true);
    const announce = this._releaseInFlight();
    this._forgetShownPayment();
    this._teardownElements();
    // Before the local error: clearing that one announces what is under it.
    this._coreReset().catch((e: unknown) => { this._safeLog("reset", e); });
    this._clearErrorState();
    announce();
  }

  /**
   * Cancel the in-flight intent on the server and tear down Elements.
   * Safe to call when there is no active intent (no-op). A payment that was
   * sent and whose outcome is not on display, because `reset()` came first or
   * the connection was replaced, is resumed and then cancelled. If Stripe no
   * longer cancels it, the element shows how it ended.
   */
  async abort(): Promise<void> {
    // Same rationale as `reset()`: stop any in-flight prepare before the
    // teardown + cancel sequence so a parked prepare cannot resume and
    // undo the abort afterward.
    this._markSupersede(true);
    // The prepare is not released here, unlike in `reset()`: it is awaited
    // below, and a new one must not slip in before this abort has read which
    // intent to cancel.
    const announce = this._releaseSubmit();
    await this._track("abort", () => this._abort(announce)).catch(() => { /* superseded */ });
  }

  private async _abort(announce: () => void): Promise<void> {
    const gen = this._prepareGeneration;
    // In remote mode, `this.intentId` reads from `_remoteValues.intentId`
    // — populated asynchronously by `update` frames from the Core. If a
    // prepare is still in flight (Core may already have created the
    // intent and queued updates + return, but the client has not
    // processed them yet), reading intentId right now returns null and
    // we would fall through to `_coreReset`. Core's reset then clears
    // `_activeIntent` BEFORE the prepare's own supersede cleanup can
    // call `_cancelIntent(creation.intentId)` — whose Core-side check
    // `if (!active) return;` now no-ops, leaving the PaymentIntent
    // orphaned at Stripe.
    //
    // Await the in-flight prepare first so one of two stable outcomes
    // holds by the time we read intentId:
    //   1. Prepare resolved → intentId is synced and `_cancelIntent`
    //      below cancels it.
    //   2. Prepare was superseded by the `_markSupersede(true)` above
    //      → its own cleanup already called `_cancelIntent(pi_X)` on
    //      a still-active `_activeIntent` — pi_X is canceled at Stripe,
    //      intentId has since gone to null, and `_coreReset` below
    //      becomes a no-op.
    const preparePromise = this._preparePromise;
    if (preparePromise) {
      // Deliberate asymmetry with `_submitImpl`'s `await this._preparePromise`
      // (which propagates). `abort()` is a best-effort teardown path — the
      // caller has already said "discard the attempt" and wants a clean
      // element state regardless of prepare's outcome. Propagating prepare's
      // reject would skip the `_teardownElements` + cancel-or-reset cleanup
      // below and leave the element in whatever half-mounted state prepare
      // died in. Swallow and continue; any lingering error is already on
      // `this.error` via prepare's own `_setErrorState`.
      await preparePromise.catch(() => { /* supersede / prior failure */ });
      // `reset()`, another `abort()` or a re-mount came meanwhile: what the
      // element holds now is not this call's to take down. The old prepare has
      // cancelled its own intent.
      if (gen !== this._prepareGeneration) {
        announce();
        return;
      }
    }
    // Prefer the locally-captured `_preparedIntentId` over `this.intentId`.
    // In remote mode, `this.intentId` reads from `_remoteValues.intentId`
    // which is updated by inbound `update` frames — that frame may not
    // have arrived yet even after prepare resolved (the resolve is on
    // the cmd return, not on the property publish). The locally-set
    // `_preparedIntentId` is captured at the prepare success site and
    // therefore tracks the actual intent we just created. `submit()`
    // already uses this same fallback (`_preparedIntentId ?? this.intentId`).
    //
    // A payment that is not on display is not active on the Core either, so it
    // has to be resumed first. `this.intentId` may still name it for a moment
    // after a `reset()`.
    const payment = this.#payment;
    const active = payment !== null && (payment.shown || payment.intentId === this._preparedIntentId);
    const id = this._preparedIntentId ?? this.intentId;
    if (payment) {
      payment.discarded = true;
      payment.then = "abort";
    }
    // Defense-in-depth: `_teardownElements` is internally try/catch-wrapped
    // on every Stripe.js call, so reaching here with a throw should be
    // impossible today — but a future refactor that adds a non-wrapped
    // step would, without this outer guard, skip the `_cancelIntent`
    // below and leak an open intent at Stripe. Wrap so the cancel is
    // unconditionally reached.
    // Best-effort teardown: do not block the cancel below on a Stripe.js
    // throw, but pipe the error to the static `Stripe._logger` sink so
    // production observability (`Stripe.setLogger`) can still see it.
    // Mirrors the `reportFailure` shape used in `_disposeRemoteWithBestEffortReset`.
    try { this._teardownElements(); }
    catch (err) { this._safeLog("teardown", err); }
    const cancelled = this._holdFailures(async () => {
      if (payment) {
        if (this._hasCore) await this._settlePayment(payment, "abort", gen, !active);
      } else if (id) {
        // Best-effort, like every cleanup cancel (SPEC §7.6 / §8): the
        // rejection never reaches `el.error` — if the Core published an
        // `error` for it, the mirror (remote) or the Core's own dispatch
        // (local) reports that once — and it is never dropped silently
        // either: it goes to `Stripe._logger`, same phase as the orphan
        // cancels in prepare(), `_invalidateForKeyChange` and
        // `_disposeRemoteWithBestEffortReset`.
        await this._cancelIntent(id).catch((e: unknown) => { this._safeLog("cancelIntent", e); });
      } else {
        // Best-effort too: `_coreReset` routes a failure (a disposed local
        // Core throws from `reset()`) to `_safeLog("reset", e)` and never
        // rejects, so abort() still resolves.
        await this._coreReset();
      }
    });
    // Nobody has confirmed this intent, so the next `prepare()` need not wait
    // for Stripe to cancel it.
    if (!payment) this._recovery = null;
    // After the cancel has left: a listener may call into the element.
    announce();
    await cancelled;
  }

  // --- Confirmation result helpers ---

  /**
   * Sanitize Stripe.js-originated errors before putting them into Shell state
   * and sending `reportConfirmation` to Core.
   *
   * Unlike Core's `_sanitizeError` (which handles arbitrary server-side
   * throwables), this path only receives objects produced by Stripe.js
   * confirm/retrieve flows in the browser. We therefore trust Stripe.js's own
   * client-side sanitization contract for `message` and keep it when present.
   *
   * `message` is still length-capped — Stripe.js errors are empirically short,
   * but a bundler's global error handler / extension proxy could theoretically
   * splice large strings into the object before we reach it. The cap matches
   * Core's `_sanitizeError` bound so DOM sinks see a consistent upper bound
   * regardless of which side produced the error. `clampErrorMessage` also
   * keeps it well-formed: the message is the `error` of a `reportConfirmation`
   * that crosses the wire, and since @wc-bindable/remote 0.13 a string with
   * an unpaired surrogate — which a plain `slice` leaves when it cuts an
   * emoji in half — makes the consumer reject the whole report before
   * sending it, so the Core would never record the decline.
   *
   * If this function is ever reused for non-Stripe.js inputs, DO NOT keep this
   * policy: align with Core's stricter allowlist-gated message forwarding.
   */
  private _sanitizeStripeJsError(err: Record<string, unknown>): StripeError {
    const rawMessage = typeof err.message === "string" ? err.message : "Payment failed.";
    const message = clampErrorMessage(rawMessage);
    // Taxonomy-gate `code` / `declineCode` / `type` even on this
    // Stripe.js-trusted path. The reasoning is the same as the
    // Core-side `_sanitizeError`: the Stripe.js result reaches this
    // function as a plain object from a browser environment that may
    // contain browser extensions, monkey-patched fetch / Stripe.js
    // proxies, or custom-loader-decorated payloads — none of which
    // are part of Stripe's documented contract. Without these gates
    // a tampered object can smuggle non-taxonomy strings (`<script>…`
    // markers, attacker-encoded fragments) into the
    // `stripe-checkout:error` event detail and the wire payload
    // `_reportConfirmation` produces, even though the Core's own
    // sanitizer re-runs on the wire-receiving end. Symmetric with
    // `_setErrorStateFromUnknown`'s allowlist, so every Shell-side
    // error sink converges on the same shape policy.
    //
    // Omit (never `undefined`) a field Stripe.js did not supply or the
    // allowlist rejected. This object is the `error` argument of the
    // `outcome: "failed"` `reportConfirmation` (SPEC §8.1 `error?: { code?,
    // declineCode?, message, type? }`), and @wc-bindable/remote ≥ 0.10
    // rejects an `invoke` whose argument holds an `undefined` member before
    // sending it. A decline without `decline_code` / `type` — the common
    // case — would otherwise never reach the Core, which then never
    // records `failed` (`_reportConfirmationBestEffort` only logs the
    // local rejection; it does not surface it).
    return compactStripeError({
      code: Stripe._safeToken(err.code, Stripe._STRIPE_ERROR_CODE_RE),
      declineCode: Stripe._safeToken(err.decline_code, Stripe._STRIPE_ERROR_CODE_RE),
      type: Stripe._safeType(err.type),
      message,
    });
  }

  /**
   * Map Stripe.js confirm/retrieve intent status strings onto Core
   * `reportConfirmation` outcomes.
   *
   * Unknown statuses are treated as `processing` (not `failed`) and emit
   * `stripe-checkout:unknown-status` for observability. This keeps the flow on
   * the webhook-authoritative path so newly introduced Stripe statuses can
   * converge to a terminal result without false-failure retries.
   *
   * In environments where webhooks are disabled/misconfigured, an unknown
   * status can therefore remain `processing`/loading until app policy times
   * out. Subscribe to `stripe-checkout:unknown-status` and apply an app-level
   * timeout/escalation policy.
   */
  private async _applyIntentOutcome(intent: Record<string, unknown>, intentId: string, submitGen?: number): Promise<void> {
    const status = typeof intent.status === "string" ? intent.status : "";
    const pm = extractCardPaymentMethod(intent);

    // The caller (`_submitImpl`) already gen-checked at the top after the
    // confirm await. But the synchronous `_setErrorState(err)` in the
    // `requires_payment_method` / `canceled` branch below dispatches a
    // `stripe-checkout:error` event BEFORE the `_reportConfirmation` await,
    // which means a listener could observe a transient `card_declined`
    // shape between the user's reset/abort/disconnect and the subsequent
    // `_clearErrorState`. Re-check here so the synchronous dispatch is
    // also gated on the generation snapshot. `submitGen` is undefined
    // when `_applyIntentOutcome` is called from a future non-submit site;
    // in that case we skip the gate (legacy behavior).
    const stillCurrent = (): boolean =>
      submitGen === undefined || submitGen === this._prepareGeneration;

    switch (status) {
      case "succeeded":
      // A manual-capture authorization: the customer is done (SPEC §4).
      case "requires_capture":
        if (!stillCurrent()) return;
        await this._reportConfirmationBestEffort({
          intentId,
          outcome: "succeeded",
          // SPEC §6.4 / §8.1: include `paymentMethod` only when Stripe.js
          // returned `payment_method` expanded; otherwise OMIT the key.
          // The usual Stripe.js result carries a bare `pm_…` id string, so
          // `pm` is `undefined` here, and `paymentMethod: undefined` makes
          // @wc-bindable/remote ≥ 0.10 reject the whole `invoke` locally
          // (strict JsonValue arguments). The Core would then never reach
          // `succeeded` nor run its server-side retrieve fallback.
          ...(pm ? { paymentMethod: pm } : {}),
        });
        break;
      case "requires_action":
      case "requires_confirmation":
        if (!stillCurrent()) return;
        if (await this._reportConfirmationBestEffort({
          intentId,
          outcome: "requires_action",
        }) && stillCurrent()) this._notePending(intentId);
        break;
      case "processing":
        if (!stillCurrent()) return;
        if (await this._reportConfirmationBestEffort({
          intentId,
          outcome: "processing",
        }) && stillCurrent()) this._notePending(intentId);
        break;
      case "requires_payment_method":
      case "canceled": {
        if (!stillCurrent()) return;
        const lastErr = intent.last_payment_error ?? intent.last_setup_error;
        const err = lastErr && typeof lastErr === "object"
          ? this._sanitizeStripeJsError(lastErr as Record<string, unknown>)
          : { message: "Payment failed." };
        await this._applyRefusal(intentId, err);
        break;
      }
      default: {
        if (!stillCurrent()) return;
        this.dispatchEvent(new CustomEvent<UnknownStatusDetail>("stripe-checkout:unknown-status", {
          detail: {
            source: "shell-confirm",
            intentId,
            mode: this._preparedMode ?? this.mode,
            status,
          },
          bubbles: true,
        }));
        await this._reportConfirmationBestEffort({
          intentId,
          outcome: "processing",
        });
        break;
      }
    }
  }


  // --- 3DS redirect return ---

  /**
   * On connect, check whether we are in the post-3DS page load. Stripe
   * redirects to `return_url` with `payment_intent=pi_xxx` (or
   * `setup_intent=seti_xxx`) in the query string. When present, remember it
   * like a payment confirmed on this page (`#payment`) and hand the
   * intent id off to the Core's `resumeIntent` RPC — the Core performs a
   * server-side `retrieveIntent` (authoritative, expanded
   * `payment_method`) and rebuilds `_activeIntent` + observable state.
   *
   * Reviewer caught the earlier bug: the old code routed the Stripe.js
   * client-side `retrievePaymentIntent` result through
   * `reportConfirmation`, which drops the report when `_activeIntent`
   * is null — and after a page reload, the fresh Core instance has no
   * active intent, so the entire resume was a silent no-op. The new path
   * goes through `resumeIntent`, which explicitly sets `_activeIntent`
   * before folding state, so the resumed session can receive subsequent
   * webhook updates and `cancelIntent` calls normally.
   */
  private async _resumeFromRedirect(): Promise<void> {
    if (this._resumed || this._recovery) return;
    // No Core attached yet. Leave the call to the next trigger point
    // (`attachLocalCore` / `_connectRemote`); the URL params are still
    // readable then and the resume can fire for real.
    if (!this._hasCore) return;

    const params = new URLSearchParams(globalThis.location?.search ?? "");
    // Duplicate-key defense. `URLSearchParams.get` returns the FIRST
    // value when a key repeats. A tampered URL like
    // `?payment_intent=pi_victim&payment_intent=pi_legit` would
    // therefore route resume to pi_victim while the user sees the
    // legitimate post-3DS bookmark / shared link, defeating the
    // clientSecret-based ownership check downstream (it would still
    // succeed if pi_victim's secret also appeared first, but the
    // attacker has now redirected the resume to the wrong intent).
    // Detect repeats up-front, emit an observability warning, and
    // bail. Apps subscribing to `stripe-checkout:input-warning` can
    // surface this to operators.
    const DUP_KEYS = [
      "payment_intent",
      "payment_intent_client_secret",
      "setup_intent",
      "setup_intent_client_secret",
    ] as const;
    for (const k of DUP_KEYS) {
      if (params.getAll(k).length > 1) {
        this.dispatchEvent(new CustomEvent("stripe-checkout:input-warning", {
          detail: {
            field: "redirect-url",
            // Do NOT echo the duplicated values — `payment_intent`
            // ids are not secret, but echoing the secrets would leak
            // them to any log subscriber that captures the warning
            // payload, and the user-supplied victim-id portion could
            // contain attacker-encoded fragments meant for an HTML
            // log renderer.
            message: `Post-3DS URL repeats the "${k}" query parameter; the duplicate is a tampering / concatenation signal and resume is bailed. Strip duplicates or navigate to a clean URL.`,
          },
          bubbles: true,
        }));
        // Neither resume nor prepare runs for such a URL, so say so on
        // `el.error` as well: the warning alone left an empty element.
        this._setErrorState({
          code: "redirect_url_ambiguous",
          message: `[@csbc-dev/stripe] the page URL repeats "${k}"; open the page from a clean URL.`,
        });
        return;
      }
    }
    // Trim before consuming — same rationale as `_isPostRedirect`. A
    // whitespace-only value is treated as absent so a tampered URL does
    // not force the Core's constant-time compare to deny a perpetual
    // resume.
    const trimOrNull = (v: string | null): string | null => {
      if (v === null) return null;
      const t = v.trim();
      return t === "" ? null : t;
    };
    const paymentIntentId = trimOrNull(params.get("payment_intent"));
    const paymentSecret = trimOrNull(params.get("payment_intent_client_secret"));
    const setupIntentId = trimOrNull(params.get("setup_intent"));
    const setupSecret = trimOrNull(params.get("setup_intent_client_secret"));

    // Require BOTH the intent id and the Stripe-issued client_secret.
    // Stripe's redirect always includes both; a URL with only one (id or
    // secret) is either hand-crafted or tampered, and the Core's resume
    // path would reject it anyway. Bailing here keeps the auto-prepare
    // path open for such URLs rather than surfacing a pointless
    // "resume_client_secret_mismatch" error on the element.
    let intentId: string | null = null;
    let clientSecret: string | null = null;
    let mode: StripeMode | null = null;
    // Deterministic tie-break for malformed URLs containing both tuples:
    // prefer payment so behavior is stable across runs. ALSO dispatch
    // an observability event when both are present — a real Stripe
    // redirect never carries both, so the URL is either tampered or
    // produced by a router that concatenated query strings from two
    // routes. Apps can listen and decide whether to block the resume
    // entirely. We do not auto-reject here because the more common
    // ergonomic case is that the app does want to honor the URL (the
    // user genuinely just completed a payment redirect and a stray
    // setup_intent query param drifted in); the warning is sufficient
    // signal for apps that need stricter handling.
    const hasPaymentTuple = !!paymentIntentId && !!paymentSecret;
    const hasSetupTuple = !!setupIntentId && !!setupSecret;
    if (hasPaymentTuple && hasSetupTuple) {
      this.dispatchEvent(new CustomEvent("stripe-checkout:input-warning", {
        detail: {
          field: "redirect-url",
          message: "Post-3DS URL carries both `payment_intent` and `setup_intent` tuples. Stripe never produces this shape; the URL is likely tampered or concatenated. Defaulting to payment.",
        },
        bubbles: true,
      }));
    }
    if (hasPaymentTuple) {
      intentId = paymentIntentId;
      clientSecret = paymentSecret;
      mode = "payment";
    } else if (hasSetupTuple) {
      intentId = setupIntentId;
      clientSecret = setupSecret;
      mode = "setup";
    }
    if (!intentId || !clientSecret || !mode) return;

    // Asked before, without an answer: keep what is known about it.
    if (this.#payment?.intentId !== intentId) {
      this.#payment = {
        intentId, clientSecret, mode,
        outcome: "open", shown: false, generation: this._prepareGeneration,
        running: false, discarded: false, fromUrl: true, then: "show",
      };
    }
    await this._recover("show", true).catch(() => { /* superseded */ });
  }

  /**
   * The redirect URL has served its purpose: the Core gave a definitive answer
   * about its intent, so neither a reload nor this element resumes it again.
   */
  private _consumeRedirect(): void {
    this._resumed = true;
    this._stripRedirectParamsFromUrl();
  }

  /** A method, not a comparison: the status changes across the awaits of `submit()`. */
  private _isPaid(): boolean {
    // Not `this.status`: after `reset()` the remote mirror still says
    // `succeeded` until the Core's update arrives.
    return this.#payment !== null && this.#payment.shown && this.#payment.outcome === "paid";
  }

  /** The payment left the customer's hands but has not settled. */
  private _paymentPending(): boolean {
    return this.status === "processing" || this.status === "requires_action";
  }

  /** Register `run` as the work that `prepare()` and `submit()` wait for. */
  private _track(then: Settlement, run: () => Promise<void>): Promise<void> {
    // Registered before `run` starts: it dispatches events, and a listener may
    // call `prepare()`.
    let start!: (work: Promise<void>) => void;
    const work = new Promise<void>((resolve) => { start = resolve; });
    const recovery = this._recovery = { then, work };
    const cleanup = (): void => { if (this._recovery === recovery) this._recovery = null; };
    work.then(cleanup, cleanup);
    start(run());
    return work;
  }

  /**
   * Keep failure events back while `run` works, then announce what is still a
   * failure. A supersede drops them (`_markSupersede`).
   */
  private async _holdFailures<T>(run: () => Promise<T>): Promise<T> {
    const held = this._heldFailures = new Set<"status" | "error">();
    try {
      return await run();
    } finally {
      if (this._heldFailures === held) {
        this._heldFailures = null;
        if (held.has("status") && this.status === "failed") {
          this.dispatchEvent(new CustomEvent("stripe-checkout:status-changed", { detail: "failed", bubbles: true }));
        }
        if (held.has("error") && this.error) {
          this.dispatchEvent(new CustomEvent("stripe-checkout:error", { detail: this.error, bubbles: true }));
        }
      }
    }
  }

  /**
   * Find out how the payment in `#payment` ended before the element shows a
   * form again (SPEC §5.4):
   *
   * - succeeded, or still pending: shown as such; no form, no new intent.
   * - failed: the old intent is cancelled first, then a new one is prepared.
   *   Only the cancel makes sure that a confirm still under way cannot charge
   *   the card next to the new payment. If Stripe refuses it, the payment may
   *   have just gone through: ask once more and show that.
   * - no answer: kept; the next connection or `prepare()` asks again.
   * - no such intent: forgotten, `prepare()` creates a new one.
   *
   * Rejects like `prepare()`. `auto`: nobody called `prepare()`, so a missing
   * publishable key is no error.
   */
  private _recover(then: Settlement, auto = false): Promise<void> {
    return this._track(then, async () => {
      const gen = this._prepareGeneration;
      const payment = this.#payment!;
      payment.then = then;
      this._clearErrorState();
      const settle = (): Promise<boolean> => this._settlePayment(payment, then, gen);
      const cancelled = await (then === "show" ? settle() : this._holdFailures(settle));
      if (gen !== this._prepareGeneration) raiseError("prepare() superseded.");
      if (then === "prepare" && cancelled && (this.publishableKey || !auto)) await this._prepareNew();
    });
  }

  /**
   * `true` when the old intent is cancelled and can no longer charge.
   * `ask: false`: it is the Core's active intent, so cancel it right away.
   */
  private async _settlePayment(payment: SentPayment, then: Settlement, gen: number, ask = true): Promise<boolean> {
    const current = (): boolean => gen === this._prepareGeneration && this.#payment === payment;
    payment.generation = gen;
    let status: StripeStatus | null = this.status;
    // A confirm that settles while the Core reads the intent makes that view
    // out of date, so read again: "failed" may be from before the payment.
    for (let stale = ask; stale;) {
      const ran = payment.running;
      status = await this._showConfirmation(payment);
      if (!current() || status === null) return false;
      stale = status === "failed" && ran && !payment.running;
    }
    // While the confirm of this page still runs, "failed" only means "not yet",
    // and the answer is on its way (`_noteLateResult`). A cancel now would hit
    // the payment the customer is making: Stripe takes it once the confirm has
    // ended in an authorization or a voucher. Unless the app asked to start
    // over: then the challenge it runs is off, too.
    const startOver = payment.running && payment.discarded;
    if (then === "abort" || (then === "prepare"
      && (status === "failed" ? !payment.running || startOver : status === "requires_action" && startOver))) {
      const result = await this._cancelPayment(payment);
      if (result === "cancelled") return true;
      if (!current()) return false;
      if (result === "inactive" && !ask) return this._settlePayment(payment, then, gen);
      if (this._isPaid()) return false;
      status = await this._showConfirmation(payment);
      if (!current()) return false;
    }
    if (status === "failed" && payment.running) {
      // Not a failure as long as the answer is out.
      const shown = await this._reportConfirmationBestEffort({ intentId: payment.intentId, outcome: "confirming" });
      if (shown && current() && this.status === "processing") payment.shown = true;
    }
    return false;
  }

  private async _cancelPayment(payment: SentPayment): Promise<"cancelled" | "refused" | "inactive"> {
    try {
      if (!await this._cancelIntent(payment.intentId)) return "inactive";
    } catch (e: unknown) {
      this._safeLog("cancelIntent", e);
      return "refused";
    }
    // Also when superseded meanwhile: the intent is dead, whoever asks next.
    this._forgetPayment(payment.intentId);
    return "cancelled";
  }

  /**
   * Resume the intent of `payment` on the current Core, after the 3DS return
   * as well as after a lost connection or answer. Returns the status it landed
   * on, or `null` when the Core gave none. Never rejects.
   */
  private async _showConfirmation(payment: SentPayment): Promise<StripeStatus | null> {
    if (!this._hasCore) return null;
    // A supersede (reset / abort / disconnect / a new key) takes the resume
    // away from this call: it must not touch the element or the URL any more.
    const gen = this._prepareGeneration;
    payment.shown = false;
    this._resuming = true;
    this._sentIntentId = payment.intentId;
    // Snapshot the Core-error window right before the RPC goes out, so the
    // only Core publishes this resume consults are the ones made AFTER it
    // was sent on this connection. The initial `sync` snapshot — even when
    // this resume was issued before it arrived, which is the normal case
    // on a post-redirect page load (the proxy holds the call until the
    // snapshot has been applied, but this window is taken now) — and an
    // error that was already on the session never count (see
    // `_remoteErrorSeq`). Counting them made a
    // resume that started right after connect read as "the Core answered"
    // whenever the snapshot carried an old error. In local mode the window
    // has no session and never matches a publish.
    const sent = this._coreErrorWindow();
    try {
      await this._coreResume(payment.intentId, payment.mode, payment.clientSecret);
    } catch (e: unknown) {
      if (gen !== this._prepareGeneration) return null;
      this._resuming = false;
      if (this._isPaid()) return this.status; // a webhook was faster
      // One rule for both modes: which failure it is depends only on the
      // Stripe-taxonomy `code` of the Core's answer. Local mode reads it off
      // the thrown error. Remote mode reads the same code off the
      // rejection — since @wc-bindable/remote 0.10 the throw envelope
      // carries the producer's string `code` — or, as a backstop, off the
      // error the Core published for this call (its `error` update
      // precedes the `throw` on the FIFO channel, and an older producer
      // forwards no `code` on the throw). The backstop is the same
      // `_coreNotificationOf` that decides who reports the failure on
      // `el.error`, so a remote-layer rejection never borrows a code another
      // call published inside its window.
      const codes = [Stripe._errorCodeOf(e), this._coreNotificationOf(e, sent)?.code];
      // A URL nobody has vouched for is given up on any decisive code, or a
      // forged one would be resumed forever. A transient failure keeps it, and
      // the memory: the 3DS flow may have charged the card, and a new intent
      // for the same cart would charge it twice. A payment known to be the
      // customer's is given up only if this account does not have it: a refusal
      // to resume says nothing about the charge.
      const fromUrl = payment.fromUrl;
      const over = fromUrl ? codes.some((c) => Stripe._isDecisiveResumeCode(c)) : codes.includes("resource_missing");
      if (over) this._forgetPayment(payment.intentId);
      if (over && fromUrl) this._consumeRedirect();
      this._setErrorStateFromUnknown(e, sent);
      return null;
    }
    if (gen !== this._prepareGeneration) return null;
    this._resuming = false;
    if (payment.fromUrl) {
      payment.fromUrl = false;
      this._consumeRedirect();
    }
    const status = this.status;
    payment.shown = status === "succeeded" || this._paymentPending();
    this._noteOutcome(payment, status);
    return status;
  }

  /** The string `code` a rejection carries, or `undefined`. */
  private static _errorCodeOf(e: unknown): string | undefined {
    if (!e || typeof e !== "object") return undefined;
    const code = (e as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }

  /**
   * Resume failure classification: is `code` the Core's decisive answer?
   *
   * - Decisive = the Core authoritatively decided this resume cannot
   *   proceed: clientSecret mismatch (`resume_client_secret_mismatch`), the
   *   registered authorizer said no (`resume_not_authorized`), the Stripe
   *   API answered with an application-level reject (`resource_missing`
   *   for a tampered / cancelled intent id, an invalid request, a rejected
   *   API key, …). Retrying with the same URL params would hit the same
   *   denial, so the URL is consumed — the only thing that prevents an
   *   infinite resume loop on reload.
   * - Anything else is transient: the Core never reached a decision (the
   *   provider could not reach Stripe — a `StripeConnectionError` has no
   *   `code` — the cmd never reached the Core, a remote-layer failure).
   * - So are the Stripe codes that mean "not now" (`STRIPE_TRANSIENT_CODES`:
   *   a 429, an expired API key): the same URL works once that has passed.
   *
   * The test is the Stripe error-code taxonomy regex (`STRIPE_ERROR_CODE_RE`,
   * lower-case + `_` / `.`, ≤ 96 chars), which every code the Core's
   * sanitizer lets through matches — the two Core-internal denial codes
   * included — so a future Stripe-side decisive code needs no new entry.
   * Remote-layer codes (`WC_BINDABLE_TIMEOUT`, `_DISPOSED`,
   * `_REMOTE_THROW`, `_INVALID_JSON_VALUE`, `_SYNC_TIMEOUT`, …, and the
   * pending-limit codes `WCB_REMOTE_PENDING_LIMIT` /
   * `WCB_REMOTE_SHELL_PENDING_LIMIT`) are upper-case and never match.
   */
  private static _isDecisiveResumeCode(code: unknown): boolean {
    return typeof code === "string" && Stripe._STRIPE_ERROR_CODE_RE.test(code) && !STRIPE_TRANSIENT_CODES.has(code);
  }

  // --- Lifecycle ---

  connectedCallback(): void {
    if (getConfig().remote.enableRemote && !this._isRemote) {
      try {
        this._initRemote();
        this._clearErrorState();
      } catch (error) {
        this._setErrorStateFromUnknown(error, SHELL_SIDE_FAILURE);
      }
    }
    // Post-3DS page load: resume takes precedence over auto-prepare.
    // `_maybeAutoPrepare` bails while `_resumeFromRedirect` is at work
    // (`_recovery`), so it does not create a second intent alongside the one
    // we are rebuilding.
    void this._resumeFromRedirect();
    this._maybeAutoPrepare();
  }

  /**
   * Custom Elements lifecycle hook. Fired by the browser whenever an
   * `observedAttributes`-listed attribute changes — see the static
   * `observedAttributes` getter for the listed set.
   *
   * Premise of the early-return guard below:
   *   The Custom Elements spec (Web Components: "Attribute change callback")
   *   fires this callback on EVERY `setAttribute()` invocation regardless
   *   of whether the new value differs from the old. Controlled-prop
   *   frameworks (React's `<element attr={x}>`, Vue's `:attr="x"`,
   *   Svelte's `bind:attr`) typically write the same value on every
   *   render. Without the `oldValue === newValue` gate, every branch
   *   below would:
   *     - re-emit `stripe-checkout:stale-config` (via
   *       `_warnIfConfigChangedAfterPrepare`), flooding subscribers,
   *     - re-run `_syncInput` to push the same value to Core / wire,
   *     - re-evaluate `_isDangerousReturnUrl` / `_invalidateForKeyChange`,
   *     - re-fire `stripe-checkout:input-warning` on a bad value (the
   *       latches like `_warnedDangerousReturnUrl` would still dedupe
   *       the dispatch, but the recomputation would still happen).
   *   None of those are observable bugs in isolation but they
   *   collectively waste a measurable amount of work on hot re-render
   *   paths. The `publishable-key` branch had its own
   *   `newValue !== oldValue` guard for `_invalidateForKeyChange`
   *   precisely because that path's cost is high; hoisting the guard
   *   covers every branch uniformly and the publishable-key inner
   *   guard becomes redundant (kept for defense-in-depth).
   */
  attributeChangedCallback(name: string, oldValue: string | null, newValue: string | null): void {
    if (oldValue === newValue) return;
    if (name === "mode") {
      // Surface unrecognized values explicitly. The getter collapses anything
      // that is not "setup" to "payment", so a typo (`mode="setpu"`) or a
      // non-empty unrecognized value would silently route an app intending
      // "setup" through the "payment" path. Symmetric with the
      // `amount-value` parse-failure warning below — both keep the
      // attribute / observable divergence loud rather than silent. The
      // empty string is treated as "unset" (default to payment) without a
      // warning to keep parity with the historical default-payment
      // behavior controlled-prop frameworks rely on when clearing.
      if (newValue != null && newValue !== "" && newValue !== "payment" && newValue !== "setup") {
        this.dispatchEvent(new CustomEvent("stripe-checkout:input-warning", {
          detail: {
            field: "mode",
            value: newValue,
            message: 'mode attribute must be "payment" or "setup"; treating as "payment". Set mode="payment" or mode="setup" explicitly.',
          },
          bubbles: true,
        }));
      }
      this._syncInput("mode", newValue === "setup" ? "setup" : "payment");
      // After prepare, mode is locked to whatever was captured at prepare
      // time (see _preparedMode). Warn so app code doesn't silently assume
      // the change is effective for the next submit() — it is not.
      this._warnIfConfigChangedAfterPrepare("mode");
    } else if (name === "amount-value") {
      const v = newValue != null && newValue !== "" ? Number(newValue) : null;
      const finite = Number.isFinite(v as number) ? (v as number) : null;
      // Surface unparseable values explicitly. The DOM attribute keeps the
      // raw string, but the getter and the synced Core value collapse to
      // `null`, which would otherwise hide a typo (`amount-value="abc"`)
      // behind silent "not set" semantics — apps that subscribed to the
      // attribute would see a string while the Core observed `null`. The
      // warning event is the same shape as `stripe-checkout:stale-config`
      // so app-level observability sinks treat it uniformly.
      if (newValue != null && newValue !== "" && finite === null) {
        this.dispatchEvent(new CustomEvent("stripe-checkout:input-warning", {
          detail: {
            field: "amountValue",
            value: newValue,
            message: 'amount-value attribute is not a finite number; treating as null. Use a numeric value (e.g. amount-value="1000") or remove the attribute.',
          },
          bubbles: true,
        }));
      }
      // Treat negative values as a parse failure too: the Core's `amountValue`
      // setter rejects negatives synchronously via `raiseError`, which would
      // otherwise propagate out of `attributeChangedCallback` and crash the
      // browser's microtask queue in local mode (remote mode is asymmetric —
      // the remote path uses `setWithAck` whose rejection is caught and
      // routed to `_setErrorStateFromUnknown`). Match the unparseable path:
      // emit a warning, collapse to null, and keep the raw DOM attribute
      // so the divergence is observable. The property setter path
      // (`set amountValue`) still throws — apps writing the JS property
      // directly opt into synchronous validation.
      let parsed: number | null = finite;
      if (finite !== null && finite < 0) {
        this.dispatchEvent(new CustomEvent("stripe-checkout:input-warning", {
          detail: {
            field: "amountValue",
            value: newValue,
            message: 'amount-value attribute must be non-negative; treating as null. Use a non-negative numeric value (e.g. amount-value="1000") or remove the attribute.',
          },
          bubbles: true,
        }));
        parsed = null;
      }
      this._syncInput("amountValue", parsed);
      this._warnIfConfigChangedAfterPrepare("amountValue");
    } else if (name === "amount-currency") {
      this._syncInput("amountCurrency", newValue || null);
      this._warnIfConfigChangedAfterPrepare("amountCurrency");
    } else if (name === "customer-id") {
      this._syncInput("customerId", newValue || null);
      this._warnIfConfigChangedAfterPrepare("customerId");
    } else if (name === "publishable-key") {
      // Observed but not synced to the Core (it is a Stripe.js configuration,
      // not a wcBindable input). Its late arrival can nevertheless be the
      // last missing prerequisite for auto-prepare — per SPEC §5.4
      // "auto-prepare のライフサイクル", auto-prepare must fire whenever
      // the last prerequisite lands, independent of ordering.
      //
      // A *change* of the key (not just the initial set) also requires
      // invalidating any cached Stripe.js instance, tearing down Elements,
      // and cancelling the orphan intent on the server. pk_A and pk_B
      // typically belong to different Stripe accounts/environments;
      // reusing a pk_A-bound `_stripeJs` under a pk_B configuration
      // would route payment method submissions to the wrong account.
      // Treat an empty OLD value as "no key" — a framework that stages
      // the element with `publishable-key=""` before setting the real
      // key would otherwise trip `_invalidateForKeyChange` on a purely
      // initial transition (wasted teardown + coreReset work).
      //
      // An empty NEW value, by contrast, is a real "clear the key"
      // action — the caller wants Elements torn down so a subsequent
      // prepare() does not early-return on the stale `_paymentElement`
      // that is still bound to pk_OLD. Do NOT skip invalidation in
      // that direction.
      if (oldValue != null && oldValue !== "" && newValue !== oldValue) {
        this._invalidateForKeyChange();
      }
      // Early format-warning. Mirrors the `mode` / `amount-value` warnings
      // above so a mispasted secret key (`sk_live_...`) — by far the most
      // common publishable-key mistake — is surfaced through the standard
      // `stripe-checkout:input-warning` channel BEFORE prepare's hard error.
      // Prepare still rejects (the Shell never trusts an attribute alone),
      // so a misconfigured value cannot reach Stripe.js — this just
      // shortens the diagnostic loop for app-level observability sinks.
      if (newValue != null && newValue !== "" && !newValue.startsWith("pk_")) {
        this.dispatchEvent(new CustomEvent("stripe-checkout:input-warning", {
          detail: {
            field: "publishableKey",
            // Do NOT echo the value — even an evidently-malformed one may
            // be a real `sk_live_...` mispaste, and crossing the wire on
            // the warning frame would re-propagate the secret into
            // arbitrary observability sinks.
            message: 'publishable-key must be a Stripe publishable key (starts with "pk_"). prepare() will reject.',
          },
          bubbles: true,
        }));
      }
      this._maybeAutoPrepare();
    }
  }

  /**
   * Drop all state bound to the prior publishable key. Synchronous parts
   * (Elements teardown, cache null-out, `_preparedMode`, `#clientSecret`)
   * run inline so `_maybeAutoPrepare` sees a clean slate on the very next
   * statement. The server-side orphan cancel is fire-and-forget — it uses
   * the Core's provider (secret key), which is independent of the
   * publishable key that just changed.
   *
   * Bumping `_prepareGeneration` tells any prepare() currently parked on
   * an await (in particular `Stripe._loader(pk_A)`) to abort instead of
   * carrying the old key's Stripe.js into `_mountElements`. The prepare
   * cleanup observes the bump and re-fires `_maybeAutoPrepare` so the
   * new config converges.
   */
  private _invalidateForKeyChange(): void {
    // key-change supersede — cleanup auto-retries with the new key.
    this._markSupersede(false);
    // Symmetric with `_disposeRemoteWithBestEffortReset` and `abort()`:
    // prefer the locally-captured `_preparedIntentId` over the wire-
    // synced `_remoteValues.intentId` (read via `this.intentId`). In
    // remote mode, the `intentId-changed` publish lands AFTER the
    // `requestIntent` cmd return resolved, so a key flip that fires
    // between those two events would observe `this.intentId === null`
    // but `_preparedIntentId === "pi_X"` — without this fallback, the
    // orphan PaymentIntent created for pk_A stays alive at Stripe
    // until natural expiry. Read BEFORE `_teardownElements` because
    // teardown clears both `_preparedIntentId` and the local Elements
    // cache.
    //
    // An intent that was sent to Stripe is not an orphan (`_sentIntentId`):
    // only the Core is put back to idle. Its submit is let go; one that still
    // waits for a prepare goes on with the new key.
    const orphanId = this._orphanIntentId();
    const announce = this._preparedIntentId !== null && !orphanId ? this._releaseSubmit() : () => {};
    // The payment stays: a new key is no request for another payment.
    if (this.#payment) this.#payment.shown = false;
    this._teardownElements();  // clears Elements, #clientSecret, _preparedMode, _preparedIntentId
    this._stripeJs = null;
    this._stripeJsKey = "";
    if (orphanId) {
      this._cancelIntent(orphanId).catch((e: unknown) => { this._safeLog("cancelIntent", e); });
    } else {
      // No intent to cancel, but the Core may still hold stale observable
      // state (e.g. `error` from a prior failed prepare). Put it back to
      // idle so the upcoming auto-prepare starts from a clean baseline.
      this._coreReset().catch((e: unknown) => { this._safeLog("reset", e); });
    }
    announce();
  }

  /**
   * Emit an observability event when an input that feeds prepare() (mode /
   * amount / customer) is changed AFTER prepare has locked in a clientSecret.
   * The change does NOT retroactively re-issue the PaymentIntent — the
   * mounted Elements and its clientSecret stay bound to the values captured
   * at prepare time. Apps that actually want to switch modes / amounts
   * must call reset() or abort() and re-prepare. Silent divergence here
   * is the exact failure finding #2 warns against.
   */
  private _warnIfConfigChangedAfterPrepare(field: string): void {
    // A prepare in flight has already sent its mode and hint.
    if (!this._preparedMode && !this._preparePromise) return;
    this.dispatchEvent(new CustomEvent("stripe-checkout:stale-config", {
      detail: {
        field,
        message: `${field} changed after prepare() — call reset() and then prepare() to use the new value.`,
      },
      bubbles: true,
    }));
  }

  /**
   * Proxy a declarative input from the Shell attribute surface to the
   * Core (local mode) or to the wire (remote mode). `name` is restricted
   * to the four bindable inputs declared in `wcBindable.inputs` — any
   * other value is a bug, not a runtime concern, so we raise rather than
   * silently dropping.
   *
   * Dispatching via a typed switch (not a dynamic `(core as any)[name] = v`)
   * keeps the call site under TypeScript's checker — a rename of
   * `amountValue` on the Core would surface here as a compile error
   * instead of a runtime null-write at the end of a long chain.
   */
  private _syncInput(name: RemoteInputName, value: unknown): void {
    if (this._isRemote && this._proxy) {
      this._sendRemoteInput(name, value);
      return;
    }
    if (!this._core) return;
    switch (name) {
      case "mode":
        this._core.mode = value as StripeMode;
        return;
      case "amountValue":
        this._core.amountValue = value as number | null;
        return;
      case "amountCurrency":
        this._core.amountCurrency = value as string | null;
        return;
      case "customerId":
        this._core.customerId = value as string | null;
        return;
      default: {
        // Exhaustiveness check. If a new bindable input is added to the
        // Core's wcBindable.inputs, the type narrowing above catches the
        // missing branch at compile time; this runtime assertion
        // additionally catches a caller passing a string outside the
        // declared union (e.g. via a dynamic cast). Silent drop was the
        // old behavior — surfacing makes the misuse debuggable.
        const exhaustive: never = name;
        raiseError(`_syncInput: unknown input name: ${JSON.stringify(exhaustive as unknown)}.`);
      }
    }
  }

  disconnectedCallback(): void {
    // Stop any in-flight prepare BEFORE teardown so a parked prepare does
    // not resume and mount Stripe Elements into a now-detached DOM
    // subtree (memory leak + orphan Stripe iframe). Same user-abort
    // semantics as reset()/abort() — do NOT auto-retry.
    this._markSupersede(true);
    // Read both before they are cleared below.
    const preparePromise = this._preparePromise;
    const orphanId = this._orphanIntentId();
    const announce = this._releaseInFlight();
    if (this.#payment) this.#payment.shown = false;
    this._teardownElements();
    // Treat `disconnectedCallback → connectedCallback` as a session
    // boundary for resume gating. The class JSDoc on `_resumed` claims
    // a "fresh `_resumed = false`" arrives on detach+remount, but
    // without this assignment the SAME element instance carrying
    // `_resumed = true` would re-attach with the flag still latched —
    // `_isPostRedirect()` would refuse to fire resume the next time
    // around even when a fresh 3DS redirect URL is present. The flag
    // is set inside `_resumeFromRedirect`'s `finally` block, so a
    // mid-resume detach can race the assignment, but `_resuming` is
    // also cleared here so the next connect starts from a clean state
    // either way. (A different instance gets fresh defaults from the
    // class declaration; clearing here covers the same-instance move
    // case.)
    this._resumed = false;
    this._resuming = false;
    if (this._isRemote) {
      this._disposeRemoteWithBestEffortReset(preparePromise, orphanId);
    } else {
      // Reset state on the attached Core, then drop our reference.
      // Keeping the reference would otherwise cause a re-mount followed
      // by `attachLocalCore(newCore)` to trip the "different core"
      // guard in `attachLocalCore`, making lifecycle re-use impossible.
      // The Core's own registrations (webhook handlers, intent builder)
      // survive — the caller is responsible for reusing the same Core
      // or explicitly disposing the old one before passing a new one.
      //
      // Wrap reset() in try/catch: a Core that has been `dispose()`d
      // before the element is removed will throw from the `_disposed`
      // guard inside `reset()`, which would otherwise propagate out of
      // the Custom Element's detach lifecycle and corrupt the parent
      // DOM mutation. Mirror the best-effort discipline used in the
      // remote path's `_disposeRemoteWithBestEffortReset`.
      try { this._core?.reset(); }
      catch (e) { this._safeLog("local-reset", e); }
      // Restore `_target` to the Core itself before dropping our
      // reference. `attachLocalCore` rewired `_target` to `this` so
      // observable events would dispatch on the Shell DOM node; if we
      // leave that pointer in place after detach, every subsequent
      // event the Core dispatches (a delayed webhook, an authorizer
      // callback, etc.) keeps a strong reference to the now-detached
      // Shell and prevents it from being garbage collected. Restore
      // to the EXACT target that was installed at the time of
      // `attachLocalCore` — `_coreOriginalTarget` captures it from
      // `core._getEventTarget()` before the overwrite, so a Core
      // built with `new StripeCore(provider, { target: customSink })`
      // keeps its custom sink after the Shell detaches. Falling back
      // to `this._core` matches the constructor's default-target
      // semantics for Cores built without an explicit target option.
      //
      // Use the `_setEventTarget` @internal seam (same routing as
      // `attachLocalCore`) rather than poking `_target` via cast. The
      // seam silently no-ops on a disposed Core — same resilience
      // contract as Core's other input setters — so we do NOT need to
      // pre-probe `_disposed` (the GC-pressure concern is moot anyway
      // because `dispose()` already clears the Core's own _provider /
      // secret retention). Keeping the call outside any disposed-state
      // probe avoids reintroducing a private-field cast through the
      // Shell, which was the whole point of moving to this seam in the
      // first place.
      if (this._core) {
        const restoreTarget: EventTarget = this._coreOriginalTarget ?? this._core;
        try { this._core._setEventTarget(restoreTarget); }
        catch (e) { this._safeLog("local-set-target", e); }
      }
      this._core = null;
      this._coreOriginalTarget = null;
    }
    announce();
  }
}
