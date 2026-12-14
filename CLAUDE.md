# CLAUDE.md

This repository (`@csbc-dev/stripe`) was forked from [`@wc-bindable/stripe`](https://github.com/wc-bindable-protocol/wc-bindable-protocol/tree/main/packages/stripe) and re-packaged as part of the csbc-dev/arch family of architectures. Two background documents are summarized below as prerequisites for understanding the design intent, followed by a section specific to this package.

---

## 1. wc-bindable-protocol overview

A framework-agnostic, minimal protocol that lets any class extending `EventTarget` declare its own reactive properties. It allows the reactivity systems of React / Vue / Svelte / Angular / Solid (and others) to bind to arbitrary components without writing framework-specific glue code.

### Core idea

- The component author declares **what** is bindable.
- The framework consumer decides **how** to bind it.
- Neither side needs to know about the other.

### How to declare

Just put a schema on the `static wcBindable` field.

```javascript
class MyFetchCore extends EventTarget {
  static wcBindable = {
    protocol: "wc-bindable",
    version: 1,
    properties: [
      { name: "value",   event: "my-fetch:value-changed" },
      { name: "loading", event: "my-fetch:loading-changed" },
    ],
    inputs:   [{ name: "url" }, { name: "method" }],   // optional
    commands: [{ name: "fetch", async: true }, { name: "abort" }],  // optional
  };
}
```

| Field | Required | Role |
|---|---|---|
| `properties` | ✅ | Properties whose state changes are notified through `CustomEvent` (output) |
| `inputs` | — | Configurable properties (input; declaration-only, no automatic sync) |
| `commands` | — | Invocable methods (intended for remote proxies / tooling) |

### How binding works

An adapter only has to:

1. Read `target.constructor.wcBindable`.
2. Verify `protocol === "wc-bindable" && version === 1`.
3. For each `property`, read `target[name]` synchronously to deliver the initial value, then subscribe to `event`.

A working `bind()` is implementable in roughly 20 lines. A framework adapter fits in tens of lines.

### Out of scope (intentionally)

- Automatic two-way sync (input reflection is the caller's responsibility).
- Form integration.
- SSR / hydration.
- Value type or schema validation.

### Why EventTarget

Setting the minimum requirement to `EventTarget` rather than `HTMLElement` lets the same protocol run in non-browser runtimes such as Node.js / Deno / Cloudflare Workers. Because `HTMLElement` is a subclass of `EventTarget`, Web Components are automatically compatible.

Reference: [wc-bindable-protocol/SPEC.md](https://github.com/wc-bindable-protocol/wc-bindable-protocol/blob/main/SPEC.md)

---

## 2. Core/Shell Bindable Component (CSBC) architecture overview

An architecture built on top of wc-bindable-protocol that **moves business logic — particularly async logic — out of the framework layer and into the Web Component**, structurally eliminating framework lock-in.

### The problem it solves

The real source of framework migration cost is not UI compatibility but **async logic that is tightly coupled to framework-specific lifecycle APIs (`useEffect` / `onMounted` / `onMount`, …)**. Templates can be rewritten mechanically, but async code requires semantic understanding, so its porting cost explodes.

### Three-layer structure

1. **Headless Web Component layer** — encapsulates async work (fetch / WebSocket / timers / …) and state (`value`, `loading`, `error`, …) internally. It has no UI; it acts as a pure service layer.
2. **Protocol layer (wc-bindable-protocol)** — exposes the above state externally via `static wcBindable` + `CustomEvent`.
3. **Framework layer** — connects to the protocol with a thin adapter and renders the received state. **No async code is written here at all.**

### Core / Shell separation

The headless layer is further split into two. **The single invariant is not "the Shell is always thin" but where authority lives**:

- **Core (`EventTarget`) — owns decisions.**
  Business logic, policy, state transitions, authorization-related behavior, event dispatch. If kept DOM-independent, it is portable to Node.js / Deno / Workers.
- **Shell (`HTMLElement`) — owns only execution that cannot be delegated.**
  Framework hookup, DOM lifecycle, work that can only run in a browser.

The design key is the **target injection** pattern: the Core's constructor accepts an arbitrary `EventTarget` and dispatches every event to it. When the Shell passes `this`, Core events fire directly from the DOM element and no re-dispatch is needed.

### Four canonical cases

| Case | Core location | Shell role | Examples |
|---|---|---|---|
| A | Browser | Thin wrapper over a browser-bound Core | `auth0-gate` (local) |
| B1 | Server | Thin Shell that proxies / mediates commands | `ai-agent` (remote) |
| B2 | Server | Observation-only thin Shell (subscribes to a remote session) | `feature-flags` |
| C | Server | Shell that drives a browser-anchored data plane | `s3-uploader`, `passkey-auth`, **`stripe-checkout`** |

Case C is a **first-class case** of CSBC. It arises when there is a data plane that can only execute in the browser — direct upload, WebRTC, WebUSB, the `File System Access API`, work that requires a user gesture, Stripe Elements (used to keep PCI scope contained), and so on. A thicker Shell is **not** a CSBC violation as long as the **decisions stay in the Core**.

> Invariant:
> **The Core owns every decision. The Shell owns only execution that cannot be delegated.**

### Three boundaries that are crossed

| Boundary | Crossing party | Mechanism |
|---|---|---|
| Runtime boundary | Core (`EventTarget`) | DOM-independent; runs on Node / Deno / Workers |
| Framework boundary | Shell (`HTMLElement`) | Attribute mapping + `ref` binding |
| Network boundary | `@wc-bindable/remote` | Proxy EventTarget + JSON wire protocol |

`@wc-bindable/remote` is a `RemoteShellProxy` (server side) / `RemoteCoreProxy` (client side) pair that pushes the Core entirely onto the server while keeping the client-side `bind()` unchanged. The default transport is WebSocket, but anything that satisfies the minimal `ClientTransport` / `ServerTransport` interface — MessagePort, BroadcastChannel, WebTransport, etc. — is a drop-in.

### Where this package sits

`@csbc-dev/stripe` is **Case C**: every Stripe payment decision (creating PaymentIntents / SetupIntents, verifying webhooks, authorizing 3DS resume) is held server-side by `StripeCore` (the Core, an `EventTarget`), while `<stripe-checkout>` (the Shell, an `HTMLElement`) handles the browser-only data plane — loading Stripe.js, mounting the Payment Element inside a Stripe-sandboxed iframe, calling `confirmPayment` / `confirmSetup`, and handling the 3DS redirect return.

Card data never traverses the WebSocket (Stripe Elements POSTs directly from inside its iframe to Stripe). Only intent-creation requests, confirmation outcomes, and webhook-driven status updates flow through the server. This keeps `STRIPE_SECRET_KEY` out of the browser, prevents PCI scope expansion, and preserves the CSBC invariant that "the Core owns decisions and the Shell owns only execution that cannot be delegated."

Reference: [csbc-dev/arch](https://github.com/csbc-dev/arch/blob/main/README.md)

---

## 3. This package — `@csbc-dev/stripe`

A headless Stripe payments component built on wc-bindable-protocol. It is **not** a visual UI widget — it is an **I/O node** that wires Stripe's PaymentIntent / SetupIntent + Elements flow into reactive state, with PCI-safe card entry, 3DS redirect handling, and server-side webhook reconciliation.

### Bindable surface (the `wcBindable` contract)

Defined in [src/core/wcBindable.ts](src/core/wcBindable.ts). The Shell extends this descriptor with one additional input (`publishable-key`) and the imperative `submit()` / `prepare()` / `reset()` / `abort()` commands.

- **Inputs**: `mode`, `amountValue`, `amountCurrency`, `customerId` (and `publishable-key` on the Shell).
- **Outputs**: `status`, `loading`, `amount`, `paymentMethod`, `intentId`, `error`.
- **Commands**: `requestIntent`, `reportConfirmation`, `cancelIntent`, `resumeIntent`, `reset`.

`status` follows the lifecycle `idle → collecting → processing → (requires_action →) succeeded | failed`. See [src/types.ts](src/types.ts#L71-L77) for the canonical union.

### Source layout

| Path | Role |
|---|---|
| [src/core/StripeCore.ts](src/core/StripeCore.ts) | The Core (`EventTarget`). Owns intent creation, webhook verification + dispatch, 3DS resume authorization, status state machine. Server-only — imports `node:crypto` for the constant-time `clientSecret` compare. |
| [src/core/wcBindable.ts](src/core/wcBindable.ts) | The `wcBindable` descriptor for `StripeCore`. Split out so the browser graph never transitively pulls `StripeCore.ts` and its `node:crypto` dependency. |
| [src/components/Stripe.ts](src/components/Stripe.ts) | The Shell (`<stripe-checkout>` Custom Element). Loads Stripe.js, mounts the Payment Element in a Stripe-sandboxed iframe, drives `confirmPayment` / `confirmSetup`, handles 3DS redirect return. Guards its `HTMLElement` base with a `typeof` fallback so the browser barrel stays evaluable under plain Node. |
| [src/providers/StripeSdkProvider.ts](src/providers/StripeSdkProvider.ts) | Default `IStripeProvider` adapter over stripe-node. Holds the secret key. |
| [src/types.ts](src/types.ts) | All public types. The provider seam (`IStripeProvider`), the `IntentBuilder` contract, and the observable shapes (`WcsStripeCoreValues`, `WcsStripeValues`) live here. |
| [src/index.ts](src/index.ts) | Browser barrel. Re-exports `<stripe-checkout>` and config helpers. **Must not** re-export `StripeCore` / `StripeSdkProvider`. |
| [src/server.ts](src/server.ts) | Server entry (`@csbc-dev/stripe/server`). Re-exports `StripeCore` / `StripeSdkProvider`. |
| [src/config.ts](src/config.ts) | Module configuration — custom-element tag name and remote (WebSocket) transport settings. Setters validate atomically. |
| [src/bootstrapStripe.ts](src/bootstrapStripe.ts), [src/registerComponents.ts](src/registerComponents.ts) | Browser-side bootstrap that calls `customElements.define`. Idempotent on the same class; fails loud on a tag-name collision with a different class. |
| [src/internal/paymentMethodShape.ts](src/internal/paymentMethodShape.ts) | Internal helpers for the observable `paymentMethod` view: `toObservablePaymentMethod` (Shell reports and provider views) and `extractCardPaymentMethod` (raw Stripe objects). |
| [src/internal/amountShape.ts](src/internal/amountShape.ts) | Internal helper (`toObservableAmount`) that rebuilds the observable `amount` view from a provider value. |
| [src/internal/wireText.ts](src/internal/wireText.ts) | Well-formed text for the wire (`hasUnpairedSurrogate`, `toWellFormed`, `sliceWithoutSplittingPair`), used by `clampErrorMessage` in `errorTaxonomy.ts` and by the shape helpers. |
| [docs/branch-ledger/](docs/branch-ledger/README.md) | Record of the 2026-12-15 check of SPEC.md for undecided cases: what was found in v0.3.0, what was decided, what is still unverified against the real Stripe. SPEC.md is the current contract. |
| [SPEC.md](SPEC.md) | Full protocol specification — state machine, wcBindable surface, 3DS resume authorization model, PCI scope invariants, webhook pipeline, security (§9). |

### Two entry points (do not blur them)

- `@csbc-dev/stripe` — **browser barrel**. Re-exports `<stripe-checkout>` (extends `HTMLElement`). Designed to be evaluable under plain Node (for SSR pre-render, test pre-scanners, bundler graph walks) but not functional there.
- `@csbc-dev/stripe/server` — **server entry**. Re-exports `StripeCore`, `StripeSdkProvider`, and types. This is the only entry that pulls in `node:crypto`.

The split is enforced by [src/core/wcBindable.ts](src/core/wcBindable.ts): the Shell needs `StripeCore.wcBindable` at module scope, but importing `StripeCore` directly would drag `node:crypto` into the browser graph. The descriptor lives in its own module so the Shell consumes only the descriptor (and a `import type { StripeCore }` slot, which is erased at emit time).

### Non-negotiable invariants

These are properties the implementation must preserve. Several are the reason for non-obvious code shapes; before refactoring near them, read SPEC.md §9.

- **The server decides the amount.** `IntentBuilder` must compute amount / currency / customer from authenticated user context. `request.hint.amountValue` is advisory and tampered-with by definition.
- **Card data never crosses the WebSocket.** Stripe Elements POSTs directly to Stripe from its iframe. Anything that would route a `card_number` field through the Core is a CSBC violation.
- **An idempotency key belongs to one attempt.** `buildIdempotencyKey` must return a key that is new for every `requestIntent` (per-connection id + counter). Never document or build one from the user and the cart alone: Stripe replays the first response for at least 24 hours, so a returning customer gets the intent that was canceled when they left, or the one already paid. stripe-node keys its own automatic retries. An empty key is refused, because stripe-node treats it as none. See SPEC.md §6.3.
- **One Core is one customer's checkout.** Never document or write a setup that shares a Core between connections: status, amount, card brand / last4 and the active intent are instance state, pushed to every connected browser. Webhook handlers (fulfillment) go on a separate, process-wide Core, because the customer's Core is gone once the tab closes; per-connection Cores get the event for display only. See SPEC.md §6.2 and `examples/server`.
- **`succeeded` is final for an intent.** `reportConfirmation` (every outcome but `succeeded`), `_reconcileFromIntentView` and the webhook fold all check it. A new path that writes `_status` needs the same check: the first two were once missing it, and a paid customer saw "failed".
- **One checkout charges at most once.** From the moment `_submitImpl` calls confirm, or `_resumeFromRedirect` reads the 3DS return, `#payment` names the intent, and while it is set no path may create another one. Everything that settles it goes through `_recover` / `_settlePayment`: resume the old intent; if it did not go through, cancel it, and create a new intent only once the cancel succeeded. Do not "simplify" a retry path into a plain `requestIntent`. `#payment` is forgotten in three cases only (SPEC.md §5.4):
  - Stripe refused it for certain (`isRefusal`). A connection error, a 5xx or an unknown exception is not a refusal: report `outcome: "unknown"` and let the Core ask Stripe. Calling that a failure was how a customer whose answer got lost could be charged twice.
  - Its cancel succeeded (`cancelIntent` resolved to `true`, not merely resolved), or Stripe has no such intent (`resource_missing`). A refused resume (`resume_not_authorized`) is not a reason: it says nothing about the charge.
  - `reset()` after the app was shown `succeeded` or `requires_action` (`_forgetShownPayment`). Not after `processing`: the app cannot tell a confirm under way from a bank debit. Not on a key change, and never from an event listener.
- **What is on display counts only if the Core said it about this report.** `processing` is shown from the moment confirm starts, so `_notePending` runs only when the report got through. Reading the status after a report that timed out made a charged payment look settled, and `reset()` forgot it.
- **One settlement at a time.** `_recovery` (set by `_track`) is the work on `#payment` or of `abort()` that is under way; `prepare()` and `submit()` wait for it. Two resumes at once supersede each other on the Core, and the app saw "resumeIntent superseded.". After every await, check that the generation has not moved before touching the element: an `abort()` that waited for an old prepare once took down the form that came after it, and cancelled the payment made on it.
- **A confirm of this page that still runs is waited for, not cancelled** (`payment.running` in `_settlePayment`), unless the app called `reset()` / `abort()`. "Failed" then only means "not yet", and Stripe processes the cancel after the confirm: it would hit the authorization the customer has just given. For the same reason a view the Core read before the confirm settled is read again.
- **Failures are held back while an old payment is settled** (`_holdFailures`), and announced afterwards if they still stand.
- **Cleanup never cancels a payment.** `_orphanIntentId()` is the only source of an intent to cancel on disconnect / key change. It answers the prepared intent unless that one was sent to Stripe (`_sentIntentId`: confirm called and not refused, or the intent was resumed), and never `this.intentId`. Stripe accepts the cancel of an authorized manual capture and of an unpaid voucher, so a cancel there destroys the customer's payment. Only `abort()` cancels those.
- **Let go of a lost connection before announcing it.** `onFail` disposes the remote session, then dispatches `transport_unavailable`: the documented reaction is to re-mount the element, and a listener may do that synchronously. Whatever `onFail` dispatches after that checks that no new connection has taken over.
- **What a superseded wait held back is dropped.** `_markSupersede` clears `_resuming`, `_recovery` and `_heldFailures` for both kinds of supersede. Left set, they blocked the next resume, or swallowed the next attempt's `failed`.
- **`reset()` and a disconnect let go of the prepare / submit in flight** (`_releaseInFlight`), so the next call starts its own. A superseded prepare must not touch the element: `_mountElements` re-checks the generation after its only await, before it writes `_elements`. `abort()` keeps the prepare on purpose, it waits for it to learn which intent to cancel.
- **Nothing waits for the brand / last4 lookup.** `_fillPaymentMethod` is never awaited: not before `status = "succeeded"`, not by `reportConfirmation`, not before a webhook handler. It is display data, and a hanging Stripe call must not hold back fulfillment.
- **Every RPC that waits for Stripe has a deadline** (`CORE_RPC_TIMEOUT_MS`). Do not go back to `timeoutMs: 0`: the disconnect cleanup waits for these calls before it closes the WebSocket.
- **The original exception goes to `stripe-checkout:server-error`.** Every catch around the IntentBuilder or a provider call reports it through `_reportServerError`, best-effort calls included. The wire only carries the sanitized copy.
- **Raw webhook body, byte-for-byte.** Signature verification needs the unparsed bytes Stripe sent — preserve them before any JSON middleware runs.
- **3DS resume needs `clientSecret` proof.** `StripeCore.resumeIntent` does a constant-time compare against the Stripe-issued value (hence `node:crypto`). `clientSecret` MUST NOT appear on observable state, `CustomEvent.detail`, attributes, dataset, or logs. `registerResumeAuthorizer` is a defense-in-depth hook for layered tenant isolation; only its answer is decisive, a throw denies without a `code` so the resume can be retried. The one resume that skips the checks is of the intent this Core already has active and shows as `succeeded`: it returns at once, and discloses nothing new.
- **Errors are sanitized at the wire.** `StripeError` keeps `code` / `declineCode` / `type`; for the Core's own calls (`_sanitizeError(e, "server")`) only a card error keeps its message, everything else collapses to a generic `"Payment failed."` Do not fake Stripe type tokens (`Object.assign(err, { type: "card_error" })`) on user errors to bypass the allowlist. Since `@wc-bindable/remote` 0.10 a rejected command's string `code` also crosses the wire (`declineCode` / `type` still do not — the full error arrives as the Core's `error` update); the Shell re-gates it with the lower-case taxonomy regex, which is also what keeps remote-layer `WC_BINDABLE_*` / `WCB_REMOTE_*` codes off `el.error.code`. Since remote 0.11 the `throw` carries no `stack` / `cause` unless the server opts in (`includeStack` / `includeCause`); nothing here reads them.
- **Wire values are strict JsonValue (`@wc-bindable/remote` ≥ 0.10).** An object member set to `undefined` makes remote reject the whole value: the consumer rejects an `invoke` before sending it, the producer drops a property `update` (and lists it in `getterFailures` on `sync`), and a command return becomes `WC_BINDABLE_INVALID_RETURN_VALUE`. Optional fields are therefore **omitted, never `undefined`**: the Shell builds the `requestIntent` hint with `_buildIntentHint` and adds `paymentMethod` to a report only when present; every `StripeError` goes through `compactStripeError` (Core `_sanitizeError` / `_setError`, Shell `_sanitizeStripeJsError` / `_setErrorStateFromUnknown`); `requestIntent` returns a Core-built `{ intentId, clientSecret, mode, amount? }` instead of the provider's object. Do not "simplify" these back to `{ x: maybe ?? undefined }` literals — under 0.10 the failure is easy to miss (the Shell does not surface `reportConfirmation` rejections; `_reportConfirmationBestEffort` only routes them to `Stripe._logger`). See SPEC.md §8.
  - Since remote 0.13 a string holding an unpaired surrogate is not a JsonValue either, and a `throw` whose `message` holds one is replaced by a generic one without the Core's `code`. Every `StripeError.message` the package builds goes through `clampErrorMessage` (`src/internal/errorTaxonomy.ts`): unpaired surrogates become U+FFFD and the 512-unit cut never splits a pair. `summarizeUntrustedValue` cuts with `sliceWithoutSplittingPair`, and the amount / paymentMethod shape helpers treat a string with an unpaired surrogate as not fitting. Do not go back to a plain `slice(0, MAX - 1)`: cutting an emoji in half silently lost the Core's error update and the decline report.
- **Provider results are rebuilt by the Core.** Every path that reads `IStripeProvider.createPaymentIntent` / `retrieveIntent` passes `amount` through `toObservableAmount` and `paymentMethod` through `toObservablePaymentMethod` before `_setAmount` / `_setPaymentMethod`. Those paths are the `requestIntent` amount, 3DS resume, the processing reconcile, and the succeeded-branch and webhook retrieve fallbacks. A value that does not fit counts as absent. Do not hand `view.amount` / `view.paymentMethod` to the setters directly: the setters copy only the documented fields but do not validate them.
  - Every `retrieveIntent` result passes `isRetrievedIntentView` before any member is read. A non-object (`null`, a primitive, an array) is "no answer": `resumeIntent` publishes and throws the fixed `NO_INTENT_VIEW_MESSAGE` **without a `code`**, and the processing reconcile / succeeded / webhook fallbacks change nothing. Do not add a code: that would make the failure decisive, and consuming the URL exposes a duplicate charge.
  - A `view.status` that is not a string is an unknown status. Its `unknown-status` detail carries `status: ""` plus a type-name `reason`, never the value (local mode puts it on the element).
  - A non-string `view.clientSecret` is treated as `""` and still goes through `clientSecretEquals`. Never short-circuit before the constant-time compare.
  - Every `verifyWebhook` result passes `webhookEventDefect` after signature verification and before any member is read: it must be an object with a non-empty string `type` and object `data` / `data.object`. A defect rejects via `raiseError`, naming only the field and the value's type, and touches no observable state, handler or dedup entry. `id` is not checked (dedup-bypass contract).
- **A failed RPC is reported once, judged against the window taken when it was sent (remote mode).** Every RPC whose rejection the Shell reports on `el.error` takes `_coreErrorWindow()` immediately before sending and passes it to `_setErrorStateFromUnknown(e, since)`. Those RPCs are `requestIntent` (prepare), `resumeIntent` and input `setWithAck` (`_sendRemoteInput`).
  - `since` is required. Shell-side failures (Stripe.js, mount, WebSocket bootstrap) pass `SHELL_SIDE_FAILURE`.
  - `_coreNotificationOf` decides. If the Core published a non-null `error` on the same connection after the send, and the rejection is not a remote-layer failure (`WC_BINDABLE_*` other than `WC_BINDABLE_REMOTE_THROW`, or a pending-limit decline `WCB_REMOTE_PENDING_LIMIT` / `WCB_REMOTE_SHELL_PENDING_LIMIT`, see `isRemoteLayerFailure`), the mirror already reported it and the Shell stays silent. Otherwise the Shell reports the rejection.
  - The pending-limit codes sit outside the reserved namespace, but the call was never started (both limits are on by default since remote 0.13, and a server may set `maxPendingCalls` low). Do not reduce `isRemoteLayerFailure` to the `WC_BINDABLE_` prefix again: a declined resume would borrow another call's decisive code and consume the URL.
  - Local mode never matches a publish, so its behavior is unchanged. Best-effort RPCs (`reportConfirmation`, cleanup `cancelIntent`, `reset`) never report on `el.error` in either mode; they go to `Stripe._logger`. See SPEC.md §8.
  - Do not compare against "the last local error set" (the removed `_localErrorSeqSync`), and do not call `_setErrorStateFromUnknown` without a window. An error published before the RPC went out (a decline recorded by `reportConfirmation`, a failed cancel, a webhook fold) would then stand in for the new failure, which is never shown.
  - A WebSocket drop is reported once, by `onFail` (`transport_unavailable`). `onFail` bumps `_connectionFailureSeq` before `_disposeRemote` rejects pending RPCs with `WC_BINDABLE_DISPOSED`. Every window carries `connectionFailures`, and `_setErrorStateFromUnknown` checks `_connectionFailureReportedSince(since)` before `_coreNotificationOf`. Same rule and names as s3-uploader. Keep `onFail` registered before the transport / proxy listeners.
  - `abort()`'s `cancelIntent` is best-effort like the others: `_safeLog("cancelIntent", e)`, never an empty catch.
  - `onFail` lets go of the connection before it announces the drop (see "Let go of a lost connection" above).
- **A replaced connection changes nothing.** The `bind()` callback in `_connectRemote` returns unless `session === this._remoteSession`. Do not remove that check: `_disposeRemoteWithBestEffortReset` keeps the old connection bound until its cancel / reset returns, and its updates would otherwise overwrite the new connection's `_remoteValues` and dispatch events.
- **Only a non-blank string `event.id` is a webhook dedup key** (`webhookDedupKey`), used as delivered. The in-flight lookup / has / set / fatal-throw delete all use that one key, and a bypassing id never enters `_inflightWebhooks` (concurrent deliveries of it run in parallel). Any other id (empty, whitespace-only, missing, non-string) bypasses dedup and takes no window slot. Do not go back to a truthiness check. `StripeSdkProvider.verifyWebhook` applies the same rule: it rejects a non-string, empty or whitespace-only `id` (`trim() === ""`) with the existing `no id` error, and returns a non-blank id untrimmed.
- **`_coreReset` never rejects in either mode.** The local branch wraps the synchronous `StripeCore.reset()` throw and routes it to `_safeLog("reset", e)`. `abort()` awaits it without a catch, so removing that try / catch makes `abort()` reject.
- **Stripe retries every non-2xx webhook response, 4xx included; only a 2xx stops retries.** Never document 4xx as "Stripe stops retrying". Route: 200 on resolve, 400 for a missing `stripe-signature` header or a `StripeSignatureVerificationError`, 500 for everything else (including `[@csbc-dev/stripe]` errors). See SPEC.md §6.2.
- **The webhook route answers after processing, by design.** `handleWebhook` settles only after the fold and every handler (fatal and non-fatal) have run, so a fatal failure reaches Stripe as a 500 and is retried. Do not "fix" this into an early 2xx inside the Core. Keep handlers fast, and document heavy work as app-side queueing (SPEC.md §6.2). A dispose mid-processing rejects instead (see below).
- **An in-flight duplicate settles with the first delivery's outcome.** `handleWebhook` keeps `_inflightWebhooks` (dedup key → processing promise) and checks it before the window. A delivery whose key is in flight is signature- and shape-checked, then `_joinInflightWebhook` waits for the first delivery:
  - If it resolves, the duplicate resolves and dispatches `webhook-deduped`. If it rejects, the duplicate rejects with the same error. If `dispose()` runs before the first delivery's outcome is decided, it rejects at once with the disposed error (`_inflightWebhookWaiters`), and so does the first delivery. It never runs the fold or a handler.
  - The entry is removed by `onSettled` in `_processWebhookEvent`'s `finally`, in the same step the outcome is decided, so a retry after a failure is processed again instead of joining it; `dispose()` clears it.
  - Do not go back to answering an in-flight duplicate at once: the route would send 200 before the outcome is known, and Stripe would stop retrying an event whose fatal handler then fails. A handler must not await `handleWebhook` for its own event. See SPEC.md §6.2.
- **A delivery disposed mid-processing rejects.** `_processWebhookEvent` calls `_throwIfDisposedDuringWebhook` after the fold (which awaits nothing), after every handler's await (the last one included, before looking at the handler's own failure), and after every `webhook-warning` dispatch.
  - Once `dispose()` has run, the delivery runs no further handler and rejects with the disposed error; the route answers 500 and Stripe retries. The id leaves the window. The interrupted handler's own failure (fatal or not) becomes the disposed error's non-enumerable `cause`.
  - The outcome is decided when `_processWebhookEvent` returns or throws: `processing` is that method's own promise (no `.finally` wrapper), and `onSettled` removes the in-flight entry in the same step. `_joinInflightWebhook` decides by the race winner (`DISPOSED_WHILE_WAITING`), never by reading `_disposed` afterwards, and dispatches no `webhook-deduped` on a disposed Core.
  - Do not go back to `return` on dispose (the route answered 200 for skipped fatal handlers), do not wrap `processing`, and do not re-read `_disposed` in the waiter: each reopens a window where the first delivery and its duplicates disagree. See SPEC.md §6.2.
- **3DS resume failure classification uses only error codes and is identical in both modes.** A resume rejection consumes the redirect URL only when the Core's answer carries a Stripe-taxonomy `code` that is not one of `STRIPE_TRANSIENT_CODES` (a 429, an expired API key). A superseded or disposed resume rejects without a code; it must not resolve, which would read as success and drop the URL. That is either the rejection's `code`, or, in remote mode only, the code of `_coreNotificationOf(e, sent)`: the `error` the Core published *after the resume RPC was sent* on the same connection, never consulted for a remote-layer rejection. No code means transient, and the URL is kept for retry.
  - `_remoteErrorSeq` counts only non-null `error` **updates** delivered after the connection's initial `sync` snapshot (and the updates the proxy held while applying it). The Shell wraps the client transport in `_observeSyncFrames` to tell `sync` frames apart.
  - Never count `sync` values, pre-sync updates or `null`, and do not reset the counter; `_endRemoteSession` closes the session instead, so a window never pairs with a publish on another connection.
  - `applyingSync` is required. The proxy holds a call made before the `sync` response and sends it only after the snapshot has been applied (≥ 0.11, the only mode since 0.13), but the call's window is taken when it is issued, so the snapshot arrives inside every connect-time window (the post-redirect resume, the connect-time `setWithAck`s). The pre-sync resume test pins this.
  - `applyingSync` drops at the first send inside the `sync` handler (the first held call), or when the handler returns if nothing was held. Do not move it back to "when the handler returns" only: on a transport that delivers synchronously, the Core's publish for a held call arrives before the handler returns, is taken for the snapshot, and the rejection is reported twice. The synchronous-transport `setWithAck` test pins this.
  - `synced` is a second guard: `@wc-bindable/remote` ≥ 0.12 drops an `update` that arrives before the `sync` response, so it never decides anything with the bundled proxy. Keep it anyway: `RemoteSession` and `_observeSyncFrames` are the same wrapper as s3-uploader's, with the same names and structure, so change both Shells together.
  - Do not reintroduce "any error delivery since the resume started" as a "Core spoke" signal. On a post-redirect load the resume is issued before the sync snapshot arrives, so that signal strips the URL on transient failures, which exposes the user to a duplicate charge. See SPEC.md §4.

### Tests

| Path | What it covers |
|---|---|
| [__tests__/stripeCore.test.ts](__tests__/stripeCore.test.ts) | Core state machine, IntentBuilder, webhook dedup, 3DS resume auth (constant-time compare, authorizer hook), provider amount / paymentMethod normalization (unpaired surrogates included), well-formed error-message truncation, non-object retrieve views and non-string status / clientSecret (`timingSafeEqual` is a pass-through mock that counts calls), malformed `verifyWebhook` events, non-string / blank event ids bypassing dedup, in-flight duplicates (success / fatal / non-fatal, three at once, dispose while waiting, signature and shape checked first, bypassing ids run in parallel, in-flight map cleanup), dispose mid-processing (fold / fatal / non-fatal handler / warning listener / last handler / after the outcome is decided / bypassing id, and the interrupted handler's failure as `cause`). |
| [__tests__/stripeShell.test.ts](__tests__/stripeShell.test.ts) | Shell behavior — Elements mount, `confirmPayment` / `confirmSetup`, 3DS redirect-return, abort/disconnect cleanup, and remote-proxy integration through a real `RemoteShellProxy` / `RemoteCoreProxy` pair (including the strict-JsonValue wire: omitted fields since 0.10, well-formed text since 0.13), resume-classification parity (local vs remote, pre / post sync, stale sync error, an `update` before `sync`, a `sync` the server never answers), the RPC error window (per RPC: stale error before the send, Core-published failure, unpublished failure, remote-layer failure incl. a `maxPendingCalls` decline, a publish delivered synchronously inside the `sync` handler, reconnect, best-effort), a WebSocket drop reported once (`BridgedWebSocket` harness), stale updates from a replaced connection, abort cancel logging, abort() fallback reset logging (local throw), and provider-supplied retrieve values over the wire. Uses happy-dom. |
| [__tests__/paymentLifecycle.test.ts](__tests__/paymentLifecycle.test.ts) | What happens to a payment when the attempt around it goes wrong, with one simulated Stripe account behind the provider and Stripe.js: dropped connection, removal, move, reset / abort during confirm, hanging calls, late or contradicting results, one charge per checkout. |
| [__tests__/paymentInterleavings.test.ts](__tests__/paymentInterleavings.test.ts) | Random orders of submit / reset / abort / prepare / re-mount / drop / key change against a simulated Stripe with latency, locks, lost answers and webhooks. Checks the rules (one charge, no authorization cancelled, a way forward), not single cases. Deterministic per seed: `RUNS=5000` looks further, `SEED=<n>` replays one. Run it with many seeds after any change to the payment flow. |
| [__tests__/stripeSdkProvider.test.ts](__tests__/stripeSdkProvider.test.ts) | `StripeSdkProvider` adapter — idempotency key plumbing, retrieve / cancel routing. |
| [__tests__/config.test.ts](__tests__/config.test.ts) | `setConfig` validation, atomic commit, deep-freeze. |
| [__tests__/nodeRootImport.test.ts](__tests__/nodeRootImport.test.ts) | Asserts that the bare `@csbc-dev/stripe` barrel is evaluable under plain Node (no `HTMLElement is not defined`). |
| [tests/integration/](tests/integration/) | Playwright end-to-end tests (run with `npm run test:integration`), including a transient resume failure that keeps the redirect URL. |

### Build and test commands

| Command | Effect |
|---|---|
| `npm run build` | `tsc` — emits `dist/`. |
| `npm run dev` | `tsc --watch`. |
| `npm test` | `vitest run __tests__` (unit + happy-dom). |
| `npm run test:watch` | Same, in watch mode. |
| `npm run test:ci` | `npm run build && vitest run __tests__`. |
| `npm run test:integration` | `npm run build && playwright test` against `tests/integration/`. |
