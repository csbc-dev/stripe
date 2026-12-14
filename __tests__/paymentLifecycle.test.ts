import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { RemoteShellProxy } from "@wc-bindable/remote";
import type { ClientMessage, ServerMessage, ServerTransport } from "@wc-bindable/remote";
import { Stripe as WcsStripe } from "../src/components/Stripe";
import { StripeCore } from "../src/core/StripeCore";
import { StripeSdkProvider } from "../src/providers/StripeSdkProvider";
import { setConfig, config as stripeConfig } from "../src/config";
import type {
  IStripeProvider, IntentCreationResult, PaymentIntentOptions, ServerErrorDetail, StripeEvent, StripeIntentView, StripeMode,
} from "../src/types";

/**
 * What happens to a payment when the attempt around it goes wrong: the
 * connection drops, the element is moved or removed, an answer never comes,
 * a late result contradicts an earlier one. The rule under test is that one
 * checkout charges at most once and a paid customer is never told otherwise.
 */

type Status = "requires_payment_method" | "requires_action" | "requires_capture" | "processing" | "succeeded" | "canceled";

/** The intents as Stripe holds them, shared by the provider and Stripe.js. */
class StripeAccount {
  readonly intents = new Map<string, { id: string; status: Status; amount: number; currency: string }>();
  readonly charges: string[] = [];
  readonly cancels: string[] = [];
  retrieve: ((mode: StripeMode, id: string) => Promise<StripeIntentView>) | null = null;

  readonly provider: IStripeProvider = {
    createPaymentIntent: async (opts: PaymentIntentOptions): Promise<IntentCreationResult> => {
      const id = `pi_${this.intents.size + 1}`;
      this.intents.set(id, { id, status: "requires_payment_method", amount: opts.amount, currency: opts.currency });
      return { intentId: id, clientSecret: `${id}_secret`, mode: "payment", amount: { value: opts.amount, currency: opts.currency } };
    },
    createSetupIntent: async () => ({ intentId: "seti_1", clientSecret: "seti_1_secret", mode: "setup" as const }),
    retrieveIntent: async (mode, id) => {
      if (this.retrieve) return this.retrieve(mode, id);
      const i = this.intents.get(id);
      if (!i) throw Object.assign(new Error("No such payment_intent"), { type: "StripeInvalidRequestError", code: "resource_missing" });
      return {
        id, mode, status: i.status, clientSecret: `${id}_secret`, amount: { value: i.amount, currency: i.currency },
        ...(i.status === "succeeded" ? { paymentMethod: { id: "pm_1", brand: "visa", last4: "4242" } } : {}),
      };
    },
    cancelPaymentIntent: async (id) => {
      const i = this.intents.get(id)!;
      this.cancels.push(id);
      // The statuses Stripe documents as cancelable (`processing` only rarely).
      if (!["requires_payment_method", "requires_action", "requires_capture"].includes(i.status)) throw unexpectedState(i);
      i.status = "canceled";
    },
    verifyWebhook: (raw) => JSON.parse(String(raw)) as StripeEvent,
  };

  /** What confirming does to the intent; replaced per test. */
  onConfirm: (id: string) => Promise<void> | void = (id) => this.charge(id);
  charge(id: string, status: Status = "succeeded"): void {
    const i = this.intents.get(id)!;
    if (i.status === "canceled") return;
    i.status = status;
    if (status === "succeeded") this.charges.push(id);
  }
  confirms = 0;
  readonly elementHandlers: Record<string, (ev: Record<string, unknown>) => void> = {};

  stripeJs() {
    const paymentElement = {
      mount() {}, unmount() {}, destroy() {},
      on: (event: string, cb: (ev: Record<string, unknown>) => void) => { this.elementHandlers[event] = cb; },
    };
    const elements = { create: () => paymentElement, getElement: () => paymentElement };
    return {
      elements: () => elements,
      confirmPayment: async (opts: { clientSecret?: string }) => {
        this.confirms++;
        const i = this.intents.get(String(opts.clientSecret).replace("_secret", ""))!;
        if (i.status !== "requires_payment_method") return { error: { ...unexpectedState(i), message: "unexpected state" } };
        await this.onConfirm(i.id);
        if (i.status === "requires_payment_method") return { error: { type: "card_error", code: "card_declined", message: "Your card was declined." } };
        if (i.status === "canceled") return { error: { ...unexpectedState(i), message: "unexpected state" } };
        return { paymentIntent: { id: i.id, status: i.status, payment_method: "pm_1" } };
      },
      confirmSetup: async () => ({ setupIntent: { id: "seti_1", status: "succeeded" } }),
    };
  }
}

function unexpectedState(i: { id: string; status: string }) {
  return Object.assign(new Error(`This PaymentIntent has a status of ${i.status}.`), {
    type: "invalid_request_error", code: "payment_intent_unexpected_state", payment_intent: { ...i },
  });
}

function webhook(type: string, id: string, object: Record<string, unknown> = {}): string {
  return JSON.stringify({ id, type, created: 1, data: { object: { id: "pi_1", client_secret: "pi_1_secret", payment_method: "pm_1", ...object } } });
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}
const never = (): Promise<never> => new Promise<never>(() => {});
const wait = (ms = 5): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i++) await wait(2);
  expect(check()).toBe(true);
}

describe("StripeCore", () => {
  let stripe: StripeAccount;
  let core: StripeCore;
  let serverErrors: ServerErrorDetail[];

  function makeCore(build: () => unknown = () => ({ mode: "payment", amount: 1980, currency: "jpy" })): StripeCore {
    const c = new StripeCore(stripe.provider, { webhookSecret: "whsec_test" });
    c.registerIntentBuilder(build as never);
    c.addEventListener("stripe-checkout:server-error", (e) => serverErrors.push((e as CustomEvent<ServerErrorDetail>).detail));
    return c;
  }
  const request = (c = core): Promise<IntentCreationResult> => c.requestIntent({ mode: "payment", hint: {} });

  beforeEach(() => {
    stripe = new StripeAccount();
    serverErrors = [];
    core = makeCore();
  });

  describe("`succeeded` is final for an intent", () => {
    it.each([
      ["a confirm whose response was lost", { outcome: "failed", error: { type: "api_connection_error", message: "network" } }],
      ["a late requires_action", { outcome: "requires_action" }],
      ["a late processing", { outcome: "processing" }],
      ["another confirm starting", { outcome: "confirming" }],
    ] as const)("%s does not take back a success the webhook reported", async (_label, report) => {
      await request();
      await core.handleWebhook(webhook("payment_intent.succeeded", "evt_1"), "sig");
      await core.reportConfirmation({ intentId: "pi_1", ...report });
      expect(core.status).toBe("succeeded");
      expect(core.loading).toBe(false);
      expect(core.error).toBeNull();
    });

    it("a poll answered from before the webhook does not take it back", async () => {
      await request();
      const poll = deferred<StripeIntentView>();
      stripe.retrieve = () => poll.promise;
      const report = core.reportConfirmation({ intentId: "pi_1", outcome: "processing" });
      await wait();
      await core.handleWebhook(webhook("payment_intent.succeeded", "evt_1"), "sig");
      poll.resolve({ id: "pi_1", status: "processing", mode: "payment" });
      await report;
      expect(core.status).toBe("succeeded");
    });

    it("a cancel that Stripe refuses because the payment went through is not shown as a failure", async () => {
      await request();
      stripe.charge("pi_1");
      await core.reportConfirmation({ intentId: "pi_1", outcome: "succeeded" });
      await expect(core.cancelIntent("pi_1")).rejects.toThrow("Payment failed.");
      expect(core.status).toBe("succeeded");
      expect(core.error).toBeNull();
    });

    it("the next intent on the same Core starts over", async () => {
      await request();
      await core.reportConfirmation({ intentId: "pi_1", outcome: "succeeded" });
      await request();
      await core.reportConfirmation({ intentId: "pi_2", outcome: "failed" });
      expect(core.status).toBe("failed");
    });
  });

  it("confirming: processing / loading=true, the previous decline cleared, no provider call", async () => {
    await request();
    await core.reportConfirmation({ intentId: "pi_1", outcome: "failed" });
    stripe.retrieve = vi.fn(never);
    await core.reportConfirmation({ intentId: "pi_1", outcome: "confirming" });
    expect([core.status, core.loading, core.error]).toEqual(["processing", true, null]);
    expect(stripe.retrieve).not.toHaveBeenCalled();
  });

  it("a manual-capture authorization succeeds by webhook even if its report and poll were lost", async () => {
    await request();
    stripe.retrieve = async () => { throw new Error("down"); };
    await core.reportConfirmation({ intentId: "pi_1", outcome: "processing" });
    expect(core.status).toBe("processing");
    await core.handleWebhook(webhook("payment_intent.amount_capturable_updated", "evt_1", { status: "requires_capture" }), "sig");
    expect([core.status, core.loading]).toEqual(["succeeded", false]);
  });

  it("a failure Stripe gives no reason for still carries an error", async () => {
    await request();
    await core.handleWebhook(webhook("payment_intent.canceled", "evt_1", { status: "canceled" }), "sig");
    expect([core.status, core.error]).toEqual(["failed", { message: "Payment failed." }]);
  });

  describe("the brand / last4 lookup holds nothing back", () => {
    beforeEach(async () => {
      await request();
      stripe.retrieve = never;
    });

    it("the report resolves and the status is succeeded while it hangs", async () => {
      await core.reportConfirmation({ intentId: "pi_1", outcome: "succeeded" });
      expect([core.status, core.loading, core.paymentMethod]).toEqual(["succeeded", false, null]);
    });

    it("the webhook handlers run and the delivery resolves while it hangs", async () => {
      const fulfill = vi.fn();
      core.registerWebhookHandler("payment_intent.succeeded", fulfill);
      await core.handleWebhook(webhook("payment_intent.succeeded", "evt_1"), "sig");
      expect(fulfill).toHaveBeenCalledTimes(1);
      expect(core.status).toBe("succeeded");
    });

    it("a report and a webhook share one lookup, and the card arrives when it answers", async () => {
      const lookup = deferred<StripeIntentView>();
      stripe.retrieve = vi.fn(() => lookup.promise);
      await core.reportConfirmation({ intentId: "pi_1", outcome: "succeeded" });
      await core.handleWebhook(webhook("payment_intent.succeeded", "evt_1"), "sig");
      expect(stripe.retrieve).toHaveBeenCalledTimes(1);
      lookup.resolve({ id: "pi_1", status: "succeeded", mode: "payment", paymentMethod: { id: "pm_1", brand: "visa", last4: "4242" } });
      await wait();
      expect(core.paymentMethod).toEqual({ id: "pm_1", brand: "visa", last4: "4242" });
    });
  });

  describe("the operator sees the original exception, the browser a sanitized one", () => {
    it("IntentBuilder", async () => {
      const cause = new Error("DB down at 10.0.0.5");
      core = makeCore(() => { throw cause; });
      await expect(request()).rejects.toThrow("Payment failed.");
      expect(serverErrors).toEqual([{ operation: "buildIntent", error: cause, mode: "payment", intentId: null }]);
    });

    it("provider create / cancel / retrieve", async () => {
      const cause = Object.assign(new Error("Invalid API Key provided: sk_test_****0000"), { type: "StripeAuthenticationError" });
      stripe.retrieve = async () => { throw cause; };
      await request();
      stripe.provider.cancelPaymentIntent = async () => { throw cause; };
      await expect(core.cancelIntent("pi_1")).rejects.toThrow("Payment failed.");
      expect(core.error).toEqual({ type: "StripeAuthenticationError", message: "Payment failed." });
      await core.reportConfirmation({ intentId: "pi_1", outcome: "processing" });
      stripe.provider.createPaymentIntent = async () => { throw cause; };
      await expect(request()).rejects.toThrow("Payment failed.");
      expect(serverErrors.map((d) => [d.operation, d.intentId])).toEqual([["cancelIntent", "pi_1"], ["retrieveIntent", "pi_1"], ["createIntent", null]]);
      expect(serverErrors.every((d) => d.error === cause)).toBe(true);
    });

    it("a card error keeps the message Stripe wrote for the payer", async () => {
      stripe.provider.createPaymentIntent = async () => { throw Object.assign(new Error("Your card was declined."), { type: "StripeCardError", code: "card_declined" }); };
      await expect(request()).rejects.toThrow("Your card was declined.");
    });
  });

  it.each([[null, "null"], [undefined, "undefined"], [[], "array"]])("an IntentBuilder that returns %s fails cleanly", async (value, name) => {
    core = makeCore(() => value);
    await expect(request()).rejects.toMatchObject({ code: "intent_builder_invalid_result" });
    expect([core.status, core.loading]).toEqual(["idle", false]);
    expect(core.error?.message).toBe(`[@csbc-dev/stripe] IntentBuilder returned no options object (${name}).`);
  });

  it.each([null, {}, { intentId: "pi_1" }, { clientSecret: "x" }])("a provider that returns %j instead of an intent fails cleanly", async (value) => {
    stripe.intents.set("pi_1", { id: "pi_1", status: "requires_payment_method", amount: 1, currency: "jpy" });
    stripe.provider.createPaymentIntent = async () => value as never;
    await expect(request()).rejects.toThrow("[@csbc-dev/stripe] the provider did not return an intent with an id and a client secret.");
    expect([core.status, core.loading, core.intentId]).toEqual(["idle", false, null]);
    await wait();
    expect(stripe.cancels).toEqual(value && "intentId" in value ? ["pi_1"] : []);
  });

  describe("superseded or disposed while waiting", () => {
    it("superseded during the builder: no intent is created", async () => {
      const gate = deferred();
      core = makeCore(async () => { await gate.promise; return { mode: "payment", amount: 1, currency: "jpy" }; });
      const first = request();
      await wait();
      core.reset();
      gate.resolve();
      await expect(first).rejects.toThrow("[@csbc-dev/stripe] requestIntent superseded.");
      expect(stripe.intents.size).toBe(0);
    });

    it("disposed during the create call: the intent is still cancelled", async () => {
      const gate = deferred();
      const create = stripe.provider.createPaymentIntent;
      stripe.provider.createPaymentIntent = async (opts) => { const r = await create(opts); await gate.promise; return r; };
      const pending = request();
      await wait();
      core.dispose();
      gate.resolve();
      await expect(pending).rejects.toThrow("[@csbc-dev/stripe] StripeCore has been disposed.");
      await wait();
      expect(stripe.cancels).toEqual(["pi_1"]);
    });

    it.each(["reset", "dispose"] as const)("a resume cut off by %s() rejects without a code", async (how) => {
      const view = deferred<StripeIntentView>();
      stripe.retrieve = () => view.promise;
      const resume = core.resumeIntent("pi_1", "payment", "pi_1_secret").catch((e: unknown) => e as Error & { code?: string });
      await wait();
      core[how]();
      view.resolve({ id: "pi_1", status: "succeeded", mode: "payment", clientSecret: "pi_1_secret" });
      const err = await resume;
      expect(err).toBeInstanceOf(Error);
      expect((err as { code?: string }).code).toBeUndefined();
      expect(core.intentId).toBeNull();
    });
  });

  it("a webhook that arrives while a resume is being authorized is not lost", async () => {
    await request();
    stripe.intents.get("pi_1")!.status = "processing";
    const resumed = makeCore();
    const allow = deferred<boolean>();
    resumed.registerResumeAuthorizer(() => allow.promise);
    const resume = resumed.resumeIntent("pi_1", "payment", "pi_1_secret");
    await wait();
    stripe.charge("pi_1");
    await resumed.handleWebhook(webhook("payment_intent.succeeded", "evt_1"), "sig");
    allow.resolve(true);
    await resume;
    expect([resumed.status, resumed.loading]).toEqual(["succeeded", false]);
  });

  it.each([{ allowed: false }, "false", 1, {}])("an authorizer that answers %j does not grant: only true does", async (answer) => {
    await request();
    const resumed = makeCore();
    resumed.registerResumeAuthorizer((() => answer) as never);
    await expect(resumed.resumeIntent("pi_1", "payment", "pi_1_secret")).rejects.toMatchObject({ code: "resume_not_authorized" });
  });

  it("webhook-warning names the event and leaves its payload (client_secret) out", async () => {
    const details: unknown[] = [];
    core.addEventListener("stripe-checkout:webhook-warning", (e) => details.push((e as CustomEvent).detail));
    const cause = new Error("mail down");
    core.registerWebhookHandler("payment_intent.succeeded", () => { throw cause; }, { fatal: false });
    await core.handleWebhook(webhook("payment_intent.succeeded", "evt_1"), "sig");
    expect(details).toEqual([{ error: cause, eventId: "evt_1", type: "payment_intent.succeeded" }]);
    expect(JSON.stringify(details)).not.toContain("_secret");
  });
});

describe("StripeSdkProvider idempotency key", () => {
  it.each(["", 5, null])("refuses %j from buildIdempotencyKey instead of sending no key", async (key) => {
    const create = vi.fn();
    const provider = new StripeSdkProvider({ paymentIntents: { create } } as never, { buildIdempotencyKey: () => key as never });
    await expect(provider.createPaymentIntent({ amount: 1, currency: "jpy" })).rejects.toThrow(/buildIdempotencyKey must return a non-empty string/);
    expect(create).not.toHaveBeenCalled();
  });
});

/** WebSocket stand-in whose server end is a fresh Core per connection, disposed on close. */
class ServerSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static all: ServerSocket[] = [];
  static makeCore: () => StripeCore;

  readyState = 0;
  core: StripeCore | null = null;
  readonly sent: ClientMessage[] = [];
  private _listeners: { type: string; fn: (ev: unknown) => void; once: boolean }[] = [];
  private _serverHandler: ((m: ClientMessage) => void) | null = null;
  private _shell: RemoteShellProxy | null = null;

  constructor(readonly url: string) {
    ServerSocket.all.push(this);
    setTimeout(() => {
      if (this.readyState !== 0) return;
      this.core = ServerSocket.makeCore();
      const server: ServerTransport = {
        send: (m: ServerMessage) => {
          const data = JSON.stringify(m);
          queueMicrotask(() => { if (this.readyState === 1) this._fire("message", { data }); });
        },
        onMessage: (h) => { this._serverHandler = h; },
      };
      this._shell = new RemoteShellProxy(this.core, server);
      this.readyState = 1;
      this._fire("open", {});
    }, 0);
  }
  addEventListener(type: string, fn: (ev: unknown) => void, opts?: boolean | AddEventListenerOptions): void {
    const o = typeof opts === "object" ? opts : {};
    if (o.signal?.aborted) return;
    this._listeners.push({ type, fn, once: !!o.once });
    o.signal?.addEventListener("abort", () => this.removeEventListener(type, fn), { once: true });
  }
  removeEventListener(type: string, fn: (ev: unknown) => void): void {
    this._listeners = this._listeners.filter((l) => l.type !== type || l.fn !== fn);
  }
  send(data: string): void {
    if (this.readyState !== 1) throw new Error("InvalidStateError");
    const message = JSON.parse(data) as ClientMessage;
    this.sent.push(message);
    queueMicrotask(() => { if (this.readyState === 1) this._serverHandler?.(message); });
  }
  /** Closed by either side: the server drops its Core, as the README recommends. */
  close(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this._shell?.dispose();
    this.core?.dispose();
    this._fire("close", {});
  }
  private _fire(type: string, ev: object): void {
    for (const l of [...this._listeners]) {
      if (l.type !== type || !this._listeners.includes(l)) continue;
      if (l.once) this.removeEventListener(type, l.fn);
      l.fn({ type, ...ev });
    }
  }
}

if (!customElements.get("stripe-checkout-lifecycle")) customElements.define("stripe-checkout-lifecycle", WcsStripe);

describe("<stripe-checkout> over a WebSocket", () => {
  let stripe: StripeAccount;
  let el: WcsStripe;
  let build: () => unknown;
  let logged: string[];
  let events: { type: string; detail: unknown }[];
  let origWs: typeof WebSocket;
  let origRemote: typeof stripeConfig.remote;

  function create(attrs: Record<string, string> = {}): WcsStripe {
    const node = document.createElement("stripe-checkout-lifecycle") as WcsStripe;
    const all = { mode: "payment", "publishable-key": "pk_test_1", "return-url": "https://example.com/done", ...attrs };
    for (const [k, v] of Object.entries(all)) node.setAttribute(k, v);
    for (const type of ["error", "status-changed", "unknown-status", "stale-config", "trigger-changed"]) {
      node.addEventListener(`stripe-checkout:${type}`, (e) => events.push({ type, detail: (e as CustomEvent).detail }));
    }
    return node;
  }
  const hasForm = (): boolean => el.querySelector("div") !== null;
  const formReady = (): Promise<void> => until(() => el.status === "collecting" && hasForm());
  const errors = (): unknown[] => events.filter((e) => e.type === "error" && e.detail).map((e) => e.detail);
  const statuses = (): unknown[] => events.filter((e) => e.type === "status-changed").map((e) => e.detail);
  async function mount(attrs: Record<string, string> = {}): Promise<void> {
    el = create(attrs);
    document.body.append(el);
    await formReady();
    events.length = 0;
  }

  beforeEach(() => {
    document.body.innerHTML = "";
    history.replaceState(null, "", location.pathname);
    stripe = new StripeAccount();
    build = () => ({ mode: "payment", amount: 1980, currency: "jpy" });
    logged = [];
    events = [];
    WcsStripe.setLoader(async () => stripe.stripeJs() as never);
    WcsStripe.setLogger((phase) => logged.push(phase));
    ServerSocket.all = [];
    ServerSocket.makeCore = () => {
      const c = new StripeCore(stripe.provider, { webhookSecret: "whsec_test" });
      c.registerIntentBuilder((() => build()) as never);
      return c;
    };
    origWs = globalThis.WebSocket;
    origRemote = { ...stripeConfig.remote };
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = ServerSocket;
    setConfig({ remote: { enableRemote: true, remoteSettingType: "config", remoteCoreUrl: "ws://test.invalid/stripe" } });
  });
  afterEach(() => {
    document.body.innerHTML = "";
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = origWs;
    setConfig({ remote: origRemote });
    WcsStripe.resetLoader();
    WcsStripe.resetLogger();
    history.replaceState(null, "", location.pathname);
    vi.useRealTimers();
  });

  describe("the connection drops while the card is being confirmed", () => {
    async function dropDuringConfirm(charged: boolean): Promise<void> {
      await mount();
      const bank = deferred();
      stripe.onConfirm = async (id) => { await bank.promise; if (charged) stripe.charge(id); };
      const submit = el.submit();
      await wait();
      ServerSocket.all[0].close();
      expect(el.error?.code).toBe("transport_unavailable");
      bank.resolve();
      await submit;
      stripe.onConfirm = (id) => stripe.charge(id);
      events.length = 0;
      // The recovery SPEC §9.3 recommends.
      el.remove();
      document.body.append(el);
    }

    it("charged: the re-mounted element shows the success and creates no second intent", async () => {
      await dropDuringConfirm(true);
      await until(() => el.status === "succeeded");
      await el.submit();
      expect(hasForm()).toBe(false);
      expect(stripe.intents.size).toBe(1);
      expect(stripe.charges).toEqual(["pi_1"]);
    });

    it("not charged: the old intent is cancelled, then a new form appears, and no failure is announced", async () => {
      await dropDuringConfirm(false);
      await formReady();
      expect(stripe.intents.get("pi_1")!.status).toBe("canceled");
      expect(el.intentId).toBe("pi_2");
      expect(errors()).toEqual([]);
      expect(statuses()).not.toContain("failed");
      await el.submit();
      expect(stripe.charges).toEqual(["pi_2"]);
    });

    it("charged between the question and the cancel: Stripe refuses the cancel and the success is shown", async () => {
      const cancel = stripe.provider.cancelPaymentIntent;
      stripe.provider.cancelPaymentIntent = async (id) => { stripe.charge(id); await cancel(id); };
      await dropDuringConfirm(false);
      await until(() => el.status === "succeeded");
      expect(stripe.intents.size).toBe(1);
      expect(stripe.charges).toEqual(["pi_1"]);
    });

    it("the Core cannot tell: no form, no new intent, and prepare() asks again", async () => {
      stripe.retrieve = async () => { throw new Error("ECONNREFUSED"); };
      await dropDuringConfirm(true);
      await until(() => el.error !== null);
      expect([el.status, hasForm(), stripe.intents.size]).toEqual(["idle", false, 1]);
      stripe.retrieve = null;
      await el.prepare();
      expect([el.status, el.error, stripe.intents.size]).toEqual(["succeeded", null, 1]);
    });

    it("a payment still on its way is resumed as well", async () => {
      await mount();
      stripe.onConfirm = (id) => stripe.charge(id, "processing");
      await el.submit();
      expect(el.status).toBe("processing");
      ServerSocket.all[0].close();
      el.remove();
      document.body.append(el);
      await until(() => el.status === "processing");
      expect([hasForm(), stripe.intents.size]).toEqual([false, 1]);
    });
  });

  it("submit() on an element that lost its Core does not touch the card", async () => {
    await mount();
    ServerSocket.all[0].close();
    await expect(el.submit()).rejects.toThrow("no core attached.");
    expect(stripe.confirms).toBe(0);
  });

  describe("removing the element", () => {
    it.each([
      ["an authorized manual capture", "requires_capture", "succeeded"],
      ["a voucher waiting to be paid", "requires_action", "requires_action"],
    ] as const)("keeps %s", async (_label, status, shown) => {
      await mount();
      stripe.onConfirm = (id) => stripe.charge(id, status);
      await el.submit();
      await until(() => el.status === shown);
      el.remove();
      await until(() => ServerSocket.all[0].readyState === 3);
      expect(stripe.cancels).toEqual([]);
      expect(stripe.intents.get("pi_1")!.status).toBe(status);
    });

    it("keeps a payment that is being confirmed", async () => {
      await mount();
      const bank = deferred();
      stripe.onConfirm = async (id) => { await bank.promise; stripe.charge(id); };
      const submit = el.submit();
      await wait();
      el.remove();
      await until(() => ServerSocket.all[0].readyState === 3);
      bank.resolve();
      await submit;
      expect(stripe.cancels).toEqual([]);
      expect(stripe.charges).toEqual(["pi_1"]);
    });

    it("keeps a payment resumed after the 3DS redirect", async () => {
      stripe.intents.set("pi_1", { id: "pi_1", status: "requires_capture", amount: 1, currency: "jpy" });
      history.replaceState(null, "", "?payment_intent=pi_1&payment_intent_client_secret=pi_1_secret");
      el = create();
      document.body.append(el);
      await until(() => el.status === "succeeded");
      el.remove();
      await until(() => ServerSocket.all[0].readyState === 3);
      expect(stripe.cancels).toEqual([]);
    });

    it("cancels an intent nobody confirmed", async () => {
      await mount();
      el.remove();
      await until(() => ServerSocket.all[0].readyState === 3);
      expect(stripe.cancels).toEqual(["pi_1"]);
    });

    it("during requestIntent: the intent that arrives afterwards is cancelled, then the socket closes", async () => {
      const gate = deferred();
      const create0 = stripe.provider.createPaymentIntent;
      stripe.provider.createPaymentIntent = async (opts) => { const r = await create0(opts); await gate.promise; return r; };
      el = create();
      document.body.append(el);
      await until(() => stripe.intents.size === 1);
      el.remove();
      await wait();
      gate.resolve();
      await until(() => ServerSocket.all[0].readyState === 3);
      expect(stripe.cancels).toEqual(["pi_1"]);
    });
  });

  it("changing publishable-key after the payment does not cancel it", async () => {
    await mount();
    stripe.onConfirm = (id) => stripe.charge(id, "requires_capture");
    await el.submit();
    el.setAttribute("publishable-key", "pk_test_2");
    await wait(20);
    expect(stripe.cancels).toEqual([]);
  });

  describe("a new attempt does not join an old one", () => {
    it("moving the element in the same tick it was added still shows the form", async () => {
      el = create();
      const box = document.createElement("section");
      document.body.append(box, el);
      box.append(el);
      await formReady();
      expect(el.error).toBeNull();
    });

    it("moving it while requestIntent is in flight shows the form and leaves one live intent", async () => {
      const gate = deferred();
      let first = true;
      build = async () => { if (first) { first = false; await gate.promise; } return { mode: "payment", amount: 1, currency: "jpy" }; };
      el = create();
      document.body.append(el);
      await until(() => !first);
      el.remove();
      document.body.append(el);
      await formReady();
      gate.resolve();
      await until(() => ServerSocket.all[0].readyState === 3);
      expect(hasForm()).toBe(true);
      expect([...stripe.intents.values()].filter((i) => i.status !== "canceled")).toHaveLength(1);
    });

    it.each(["builder", "loader"] as const)("reset() then prepare() works while the %s never answers", async (which) => {
      let first = true;
      const hangOnce = <T>(value: () => T) => (): T | Promise<never> => { if (first) { first = false; return never(); } return value(); };
      if (which === "builder") build = hangOnce(build);
      else WcsStripe.setLoader(hangOnce(() => Promise.resolve(stripe.stripeJs() as never)) as never);
      el = create();
      document.body.append(el);
      await until(() => !first);
      el.reset();
      await el.prepare();
      expect([el.status, hasForm()]).toEqual(["collecting", true]);
    });

    it("abort() ends while Stripe.js never loads, and cancels the intent once", async () => {
      WcsStripe.setLoader(never);
      el = create();
      document.body.append(el);
      await until(() => el.status === "collecting");
      await el.abort();
      expect(el.status).toBe("idle");
      expect(stripe.cancels).toEqual(["pi_1"]);
    });

    it("an old prepare that finishes late does not tear down the new form", async () => {
      const slow = deferred();
      let first = true;
      WcsStripe.setLoader((async () => { if (first) { first = false; await slow.promise; } return stripe.stripeJs(); }) as never);
      el = create();
      document.body.append(el);
      await until(() => el.status === "collecting");
      el.reset();
      await el.prepare();
      slow.resolve();
      await wait(20);
      expect(hasForm()).toBe(true);
      await el.submit();
      expect(stripe.charges).toEqual([el.intentId]);
    });
  });

  describe("reset() / abort() while the card is being confirmed", () => {
    async function confirmPending(): Promise<{ submit: Promise<void>; charge: () => Promise<void> }> {
      await mount();
      const bank = deferred();
      let finish = (): void => {};
      const done = new Promise<void>((r) => { finish = r; });
      stripe.onConfirm = async (id) => { if (id === "pi_1") { await bank.promise; stripe.charge(id); finish(); } else stripe.charge(id); };
      const submit = el.submit();
      await wait();
      return { submit, charge: async () => { bank.resolve(); await done; await wait(); } };
    }

    it("reset(), then prepare() before it settles: the old intent is cancelled first, so only one can charge", async () => {
      const { submit, charge } = await confirmPending();
      el.reset();
      await el.prepare();
      expect(stripe.intents.get("pi_1")!.status).toBe("canceled");
      await el.submit();
      await charge();
      await submit;
      expect(stripe.charges).toEqual(["pi_2"]);
    });

    it("reset(), it charges, then prepare(): the success is shown instead of a new form", async () => {
      const { submit, charge } = await confirmPending();
      el.reset();
      await charge();
      await submit;
      expect(el.status).toBe("idle");
      expect(logged).toContain("late-confirmation");
      await el.prepare();
      expect([el.status, hasForm(), stripe.intents.size]).toEqual(["succeeded", false, 1]);
    });

    it("reset(), it is declined, then prepare(): just a new form", async () => {
      await mount();
      const bank = deferred();
      stripe.onConfirm = () => bank.promise;
      const submit = el.submit();
      await wait();
      el.reset();
      bank.resolve();
      await submit;
      expect(el.error).toBeNull();
      await el.prepare();
      expect([el.status, el.intentId]).toEqual(["collecting", "pi_2"]);
    });

    it("abort() loses to the charge: the success is shown", async () => {
      const { submit, charge } = await confirmPending();
      await charge();
      await submit;
      expect(el.status).toBe("succeeded");
      await el.abort();
      expect([el.status, el.error]).toEqual(["succeeded", null]);
    });

    it("abort() while Stripe has charged but the browser does not know yet", async () => {
      await mount();
      const answer = deferred();
      stripe.onConfirm = async (id) => { stripe.charge(id); await answer.promise; };
      const submit = el.submit();
      await wait();
      await el.abort();
      expect([el.status, hasForm()]).toEqual(["succeeded", false]);
      answer.resolve();
      await submit;
      expect(stripe.charges).toEqual(["pi_1"]);
    });

    it("trigger is released, so the next pulse submits again", async () => {
      await mount();
      stripe.onConfirm = never;
      el.trigger = true;
      await wait();
      el.reset();
      expect(el.trigger).toBe(false);
      stripe.onConfirm = (id) => stripe.charge(id);
      await el.prepare();
      el.trigger = true;
      await until(() => el.status === "succeeded");
      expect(stripe.charges).toEqual(["pi_2"]);
    });
  });

  it("status is processing while the card is being confirmed, and the notice leaves before confirm starts", async () => {
    await mount();
    let sentBefore: string[] = [];
    stripe.onConfirm = async (id) => {
      sentBefore = ServerSocket.all[0].sent.flatMap((m) => m.type === "cmd" && m.name === "reportConfirmation" ? [(m.args[0] as { outcome: string }).outcome] : []);
      await wait();
      expect([el.status, el.loading]).toEqual(["processing", true]);
      stripe.charge(id);
    };
    await el.submit();
    expect(sentBefore).toEqual(["confirming"]);
    expect(statuses()).toEqual(["processing", "succeeded"]);
  });

  it("submit() after a success does nothing", async () => {
    await mount();
    await el.submit();
    await el.submit();
    expect([el.status, el.error, stripe.confirms]).toEqual(["succeeded", null, 1]);
  });

  it("confirming an intent that is already paid counts as paid", async () => {
    await mount();
    stripe.charge("pi_1");
    await el.submit();
    expect([el.status, el.error]).toEqual(["succeeded", null]);
  });

  it("the webhook reports success first, then confirm loses its response: submit() resolves and no error is shown", async () => {
    await mount();
    stripe.onConfirm = async (id) => {
      stripe.charge(id);
      await ServerSocket.all[0].core!.handleWebhook(webhook("payment_intent.succeeded", "evt_1"), "sig");
      await wait();
      throw new Error("network");
    };
    await el.submit();
    expect([el.status, el.error]).toEqual(["succeeded", null]);
  });

  it("a decline is announced once and can be retried on the same intent", async () => {
    await mount();
    stripe.onConfirm = () => {};
    await el.submit();
    await wait();
    expect(errors()).toEqual([{ code: "card_declined", type: "card_error", message: "Your card was declined." }]);
    expect(el.status).toBe("failed");
    stripe.onConfirm = (id) => stripe.charge(id);
    await el.submit();
    expect([el.status, el.error, stripe.intents.size]).toEqual(["succeeded", null, 1]);
  });

  it("a manual-capture confirm is a success, not an unknown status", async () => {
    await mount();
    stripe.onConfirm = (id) => stripe.charge(id, "requires_capture");
    await el.submit();
    expect(el.status).toBe("succeeded");
    expect(events.filter((e) => e.type === "unknown-status")).toEqual([]);
  });

  it("a Payment Element that cannot load is an error", async () => {
    await mount();
    stripe.elementHandlers.loaderror({ elementType: "payment", error: { type: "invalid_request_error", message: "bad client secret" } });
    expect(el.error).toEqual({ type: "invalid_request_error", message: "bad client secret" });
    stripe.elementHandlers.loaderror({ elementType: "payment" });
    expect(el.error).toEqual({ message: "[@csbc-dev/stripe] the Payment Element failed to load." });
  });

  it("requestIntent that never answers: prepare() gives up after 60 s and the Core is told to drop it", async () => {
    vi.useFakeTimers();
    build = never;
    el = create();
    document.body.append(el);
    await vi.advanceTimersByTimeAsync(59_000);
    expect([el.status, el.error]).toEqual(["processing", null]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(el.error).not.toBeNull();
    expect([el.status, el.loading]).toEqual(["idle", false]);
  });

  it("a cleanup that never gets an answer still closes the socket", async () => {
    await mount();
    stripe.provider.cancelPaymentIntent = never;
    vi.useFakeTimers();
    el.remove();
    await vi.advanceTimersByTimeAsync(61_000);
    expect(ServerSocket.all[0].readyState).toBe(3);
    expect(logged).toContain("cancelIntent");
  });

  describe("a resume that Stripe throttles is not a refusal", () => {
    it.each([["rate_limit", true], ["lock_timeout", true], ["api_key_expired", true], ["resource_missing", false]] as const)("%s: URL kept = %s", async (code, kept) => {
      stripe.retrieve = async () => { throw Object.assign(new Error("x"), { type: "StripeRateLimitError", code }); };
      history.replaceState(null, "", "?payment_intent=pi_1&payment_intent_client_secret=pi_1_secret");
      el = create();
      document.body.append(el);
      await until(() => el.error !== null);
      await wait();
      expect(el.error?.code).toBe(code);
      expect(location.search !== "").toBe(kept);
    });
  });

  describe("misconfiguration is visible on the element", () => {
    it("a secret key in publishable-key", async () => {
      el = create({ "publishable-key": "sk_live_1" });
      document.body.append(el);
      await until(() => el.error !== null);
      expect(el.error?.message).toContain("must be a Stripe publishable key");
      expect(JSON.stringify(el.error)).not.toContain("sk_live_1");
    });

    it("a redirect URL with repeated parameters", async () => {
      history.replaceState(null, "", "?payment_intent=pi_1&payment_intent=pi_2&payment_intent_client_secret=x");
      el = create();
      document.body.append(el);
      await until(() => el.error !== null);
      expect(el.error?.code).toBe("redirect_url_ambiguous");
    });

    it("mode / amount changed while prepare is in flight", async () => {
      const gate = deferred();
      let asked = false;
      build = async () => { asked = true; await gate.promise; return { mode: "payment", amount: 1, currency: "jpy" }; };
      el = create();
      document.body.append(el);
      await until(() => asked);
      el.setAttribute("amount-value", "5");
      expect(events.filter((e) => e.type === "stale-config")).toHaveLength(1);
      gate.resolve();
      await formReady();
    });
  });

  it("a negative amount-value is ignored like any other invalid hint", async () => {
    await mount({ "amount-value": "-5" });
    expect(el.amountValue).toBeNull();
    expect(el.error).toBeNull();
  });

  it("page script cannot read the client secret off the element", async () => {
    await mount();
    const seen: string[] = [];
    for (let o: object | null = el; o && o !== HTMLElement.prototype; o = Object.getPrototypeOf(o) as object | null) {
      for (const key of Reflect.ownKeys(o)) {
        const d = Object.getOwnPropertyDescriptor(o, key);
        if (d && "value" in d && typeof d.value === "string") seen.push(d.value);
      }
    }
    expect(seen.some((v) => v.includes("_secret"))).toBe(false);
  });
});

describe("<stripe-checkout> with a local Core", () => {
  it("a success reported by the webhook clears the error of the attempt before it", async () => {
    const stripe = new StripeAccount();
    WcsStripe.setLoader(async () => stripe.stripeJs() as never);
    const core = new StripeCore(stripe.provider, { webhookSecret: "whsec_test" });
    core.registerIntentBuilder(() => ({ mode: "payment", amount: 1, currency: "jpy" }));
    const el = document.createElement("stripe-checkout-lifecycle") as WcsStripe;
    el.setAttribute("publishable-key", "pk_test_1");
    document.body.append(el);
    try {
      el.attachLocalCore(core);
      await until(() => el.querySelector("div") !== null);
      stripe.onConfirm = () => {};
      await el.submit();
      expect(el.error?.code).toBe("card_declined");
      await core.handleWebhook(webhook("payment_intent.succeeded", "evt_1"), "sig");
      expect([el.status, el.error]).toEqual(["succeeded", null]);
    } finally {
      el.remove();
      WcsStripe.resetLoader();
    }
  });
});
