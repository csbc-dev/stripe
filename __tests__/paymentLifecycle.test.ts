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
  /** The browser never gets the answer of the next confirm, whatever Stripe did with it. */
  loseAnswer: "error" | "throw" | null = null;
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
        const lose = this.loseAnswer;
        this.loseAnswer = null;
        await this.onConfirm(i.id);
        if (lose === "throw") throw new TypeError("Failed to fetch");
        if (lose === "error") return { error: { type: "api_connection_error", message: "An error occurred with our connection to Stripe." } };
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

    it("a resume of the active intent whose retrieve fails keeps a success folded meanwhile", async () => {
      await request();
      const answers: ((e: Error) => void)[] = [];
      stripe.retrieve = () => new Promise((_, reject) => { answers.push(reject); });
      const resume = core.resumeIntent("pi_1", "payment", "pi_1_secret");
      await wait();
      stripe.charge("pi_1");
      await core.handleWebhook(webhook("payment_intent.succeeded", "evt_1"), "sig");
      answers[0](new Error("ECONNREFUSED"));
      await resume;
      expect([core.status, core.loading, core.error]).toEqual(["succeeded", false, null]);
    });

    it("a resume of the intent it belongs to does not ask Stripe again", async () => {
      await request();
      await core.handleWebhook(webhook("payment_intent.succeeded", "evt_1"), "sig");
      stripe.retrieve = vi.fn(async () => { throw new Error("ECONNREFUSED"); });
      await core.resumeIntent("pi_1", "payment", "pi_1_secret");
      expect([core.status, core.error]).toEqual(["succeeded", null]);
      expect(stripe.retrieve).not.toHaveBeenCalled();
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

  describe("unknown: the browser lost the answer of confirm, so the Core asks Stripe", () => {
    const lost = { intentId: "pi_1", outcome: "unknown", error: { type: "api_connection_error", message: "no connection" } } as const;

    it.each([
      ["succeeded", ["succeeded", false, null]],
      ["requires_capture", ["succeeded", false, null]],
      ["processing", ["processing", true, null]],
      ["requires_action", ["requires_action", false, null]],
      ["requires_payment_method", ["failed", false, lost.error]],
      ["canceled", ["failed", false, lost.error]],
    ] as const)("Stripe holds %s", async (status, shown) => {
      await request();
      stripe.intents.get("pi_1")!.status = status;
      await core.reportConfirmation(lost);
      expect([core.status, core.loading, core.error]).toEqual(shown);
    });

    it("Stripe does not answer either: failed, and a webhook can still report the success", async () => {
      await request();
      stripe.retrieve = async () => { throw new Error("ECONNREFUSED"); };
      await core.reportConfirmation(lost);
      expect([core.status, core.error]).toEqual(["failed", lost.error]);
      expect(serverErrors.map((d) => d.operation)).toEqual(["retrieveIntent"]);
      await core.handleWebhook(webhook("payment_intent.succeeded", "evt_1"), "sig");
      expect([core.status, core.error]).toEqual(["succeeded", null]);
    });

    it("a webhook that arrives while Stripe is being asked wins", async () => {
      await request();
      const poll = deferred<StripeIntentView>();
      stripe.retrieve = () => poll.promise;
      const report = core.reportConfirmation(lost);
      await wait();
      await core.handleWebhook(webhook("payment_intent.succeeded", "evt_1"), "sig");
      poll.resolve({ id: "pi_1", status: "requires_payment_method", mode: "payment" });
      await report;
      expect([core.status, core.error]).toEqual(["succeeded", null]);
    });
  });

  describe("what came in while Stripe was being asked is newer than the answer", () => {
    const lost = { intentId: "pi_1", outcome: "unknown", error: { type: "api_connection_error", message: "no connection" } } as const;

    it("a processing webhook stands against an older view", async () => {
      await request();
      const poll = deferred<StripeIntentView>();
      stripe.retrieve = () => poll.promise;
      const report = core.reportConfirmation(lost);
      await wait();
      await core.handleWebhook(webhook("payment_intent.processing", "evt_1", { status: "processing" }), "sig");
      poll.resolve({ id: "pi_1", status: "requires_payment_method", mode: "payment" });
      await report;
      expect([core.status, core.error]).toEqual(["processing", null]);
    });

    it("so does the report of the next attempt", async () => {
      await request();
      const answers: { fail: (e: Error) => void }[] = [];
      stripe.retrieve = () => new Promise((_, fail) => { answers.push({ fail }); });
      const first = core.reportConfirmation(lost);
      const second = core.reportConfirmation({ intentId: "pi_1", outcome: "processing" });
      answers[0].fail(new Error("timeout"));
      await first;
      expect([core.status, core.error]).toEqual(["processing", null]);
      answers[1].fail(new Error("timeout"));
      await second;
      expect([core.status, core.loading, core.error]).toEqual(["processing", true, null]);
    });
  });

  describe("a decline is shown once, in the words the browser used", () => {
    const english = { type: "card_error", code: "card_declined", message: "Your card was declined." };
    const local = { ...english, message: "カードが拒否されました。" };
    const failed = (id: string): Promise<void> => core.handleWebhook(webhook("payment_intent.payment_failed", id, { last_payment_error: english }), "sig");

    it("payment_failed while the browser confirms is left to the browser's report", async () => {
      await request();
      await core.reportConfirmation({ intentId: "pi_1", outcome: "confirming" });
      await failed("evt_1");
      expect([core.status, core.error]).toEqual(["processing", null]);
      await core.reportConfirmation({ intentId: "pi_1", outcome: "failed", error: local });
      await failed("evt_2");
      expect([core.status, core.error]).toEqual(["failed", local]);
    });

    it("a payment on its way clears the decline of the attempt before it", async () => {
      await request();
      await failed("evt_1");
      expect(core.error).toEqual(english);
      await core.handleWebhook(webhook("payment_intent.processing", "evt_2", { status: "processing" }), "sig");
      expect([core.status, core.error]).toEqual(["processing", null]);
    });
  });

  describe("cancelIntent", () => {
    it("says whether there was anything to cancel", async () => {
      await request();
      expect(await core.cancelIntent("pi_1")).toBe(true);
      expect(await core.cancelIntent("pi_1")).toBe(false);
      expect(stripe.cancels).toEqual(["pi_1"]);
    });

    it("an intent that Stripe already holds as canceled counts as cancelled", async () => {
      await request();
      stripe.intents.get("pi_1")!.status = "canceled";
      await core.cancelIntent("pi_1");
      expect([core.status, core.error, core.intentId]).toEqual(["idle", null, null]);
    });

    it("ending while a newer requestIntent is being created does not supersede it", async () => {
      await request();
      const gate = deferred();
      const create = stripe.provider.createPaymentIntent;
      stripe.provider.createPaymentIntent = async (opts) => { const r = await create(opts); await gate.promise; return r; };
      const cancel = core.cancelIntent("pi_1");
      const next = request();
      await cancel;
      gate.resolve();
      expect((await next).intentId).toBe("pi_2");
      expect([core.status, core.intentId]).toEqual(["collecting", "pi_2"]);
      expect(stripe.cancels).toEqual(["pi_1"]);
    });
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

  it("a webhook that arrives while a resume reads the intent again is not lost", async () => {
    await request();
    stripe.intents.get("pi_1")!.status = "processing";
    const resumed = makeCore();
    const gates = [deferred(), deferred()];
    let reads = 0;
    stripe.retrieve = async (mode, id) => {
      const { status } = stripe.intents.get(id)!; // as of the question, not the answer
      await gates[reads++]?.promise;
      return { id, mode, status, clientSecret: `${id}_secret` };
    };
    const resume = resumed.resumeIntent("pi_1", "payment", "pi_1_secret");
    await wait();
    await resumed.handleWebhook(webhook("payment_intent.processing", "evt_0", { status: "processing" }), "sig");
    gates[0].resolve();
    await until(() => reads === 2);
    stripe.charge("pi_1");
    await resumed.handleWebhook(webhook("payment_intent.succeeded", "evt_1"), "sig");
    gates[1].resolve();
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
  /** The recovery SPEC §9.3 recommends. */
  function remount(): void {
    events.length = 0;
    el.remove();
    document.body.append(el);
  }
  /**
   * The connection drops while the card is being confirmed. If nothing was
   * charged, the answer of confirm is lost as well: a decline would settle it.
   */
  async function dropDuringConfirm(charged: boolean): Promise<void> {
    await mount();
    const bank = deferred();
    stripe.onConfirm = async (id) => { await bank.promise; if (charged) stripe.charge(id); };
    if (!charged) stripe.loseAnswer = "error";
    const submit = el.submit();
    await wait();
    ServerSocket.all.at(-1)!.close();
    expect(el.error?.code).toBe("transport_unavailable");
    bank.resolve();
    await submit;
    stripe.onConfirm = (id) => stripe.charge(id);
  }
  /** A page load that comes back from the 3DS redirect. */
  function returnFromRedirect(status: Status, attrs: Record<string, string> = {}): void {
    stripe.intents.set("pi_1", { id: "pi_1", status, amount: 1980, currency: "jpy" });
    history.replaceState(null, "", "?payment_intent=pi_1&payment_intent_client_secret=pi_1_secret");
    el = create(attrs);
    if (attrs["publishable-key"] === "") el.removeAttribute("publishable-key");
    document.body.append(el);
  }
  const down = async (): Promise<never> => { throw new Error("ECONNREFUSED"); };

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
    it("charged: the re-mounted element shows the success and creates no second intent", async () => {
      await dropDuringConfirm(true);
      remount();
      await until(() => el.status === "succeeded");
      await el.submit();
      expect(hasForm()).toBe(false);
      expect(stripe.intents.size).toBe(1);
      expect(stripe.charges).toEqual(["pi_1"]);
    });

    it("not charged: the old intent is cancelled, then a new form appears, and no failure is announced", async () => {
      await dropDuringConfirm(false);
      remount();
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
      remount();
      await until(() => el.status === "succeeded");
      expect(stripe.intents.size).toBe(1);
      expect(stripe.charges).toEqual(["pi_1"]);
    });

    it("the Core cannot tell: no form, no new intent, and prepare() asks again", async () => {
      await dropDuringConfirm(true);
      stripe.retrieve = down;
      remount();
      await until(() => el.error?.code === undefined && el.error !== null);
      expect([el.status, hasForm(), stripe.intents.size]).toEqual(["idle", false, 1]);
      stripe.retrieve = null;
      await el.prepare();
      expect([el.status, el.error, stripe.intents.size]).toEqual(["succeeded", null, 1]);
    });

    it("the Core cannot tell, then reset() and prepare(): the success is shown all the same", async () => {
      await dropDuringConfirm(true);
      stripe.retrieve = down;
      remount();
      await until(() => el.error?.code === undefined && el.error !== null);
      stripe.retrieve = null;
      el.reset();
      await el.prepare();
      expect([el.status, hasForm(), stripe.intents.size]).toEqual(["succeeded", false, 1]);
    });

    it("found on its way at the second try: the error of the first is gone, also for a submit()", async () => {
      await dropDuringConfirm(true);
      stripe.intents.get("pi_1")!.status = "processing";
      stripe.retrieve = never;
      vi.useFakeTimers();
      remount();
      await vi.advanceTimersByTimeAsync(61_000);
      vi.useRealTimers();
      expect(el.error).not.toBeNull();
      stripe.retrieve = null;
      await el.submit();
      expect([el.status, el.error]).toEqual(["processing", null]);
    });

    it("a secret key is refused also when the form replaces an old payment", async () => {
      await dropDuringConfirm(false);
      const load = vi.fn(async () => stripe.stripeJs() as never);
      WcsStripe.setLoader(load);
      el.setAttribute("publishable-key", "sk_live_1");
      remount();
      await until(() => el.error?.message.includes("must be a Stripe publishable key") ?? false);
      expect(load).not.toHaveBeenCalled();
    });

    it.each([
      ["refuses", () => false],
      ["is down", () => { throw new Error("db"); }],
    ] as const)("the resume authorizer %s: the payment is not forgotten", async (_label, authorize) => {
      await dropDuringConfirm(true);
      const makeCore = ServerSocket.makeCore;
      let on = true;
      ServerSocket.makeCore = () => {
        const c = makeCore();
        c.registerResumeAuthorizer(() => on ? authorize() : true);
        return c;
      };
      remount();
      await until(() => el.error !== null && el.error.code !== "transport_unavailable");
      on = false;
      await el.prepare();
      expect([el.status, stripe.intents.size]).toEqual(["succeeded", 1]);
    });

    it("the account has no such intent: the next prepare() shows a new form", async () => {
      await dropDuringConfirm(true);
      stripe.retrieve = async () => { throw Object.assign(new Error("No such payment_intent"), { type: "StripeInvalidRequestError", code: "resource_missing" }); };
      remount();
      await until(() => el.error?.code === "resource_missing");
      stripe.retrieve = null;
      await el.prepare();
      expect([el.status, el.intentId]).toEqual(["collecting", "pi_2"]);
    });

    it("the cancel of the old intent fails for now: no new intent until it has succeeded", async () => {
      await dropDuringConfirm(false);
      const cancel = stripe.provider.cancelPaymentIntent;
      stripe.provider.cancelPaymentIntent = down;
      remount();
      await until(() => el.error?.code === undefined && el.error !== null);
      await el.prepare();
      expect([hasForm(), stripe.intents.size]).toEqual([false, 1]);
      stripe.provider.cancelPaymentIntent = cancel;
      await el.prepare();
      expect([el.status, el.intentId]).toEqual(["collecting", "pi_2"]);
      expect(stripe.intents.get("pi_1")!.status).toBe("canceled");
    });

    it("the cancel succeeded but its answer was lost: the next re-mount shows a new form", async () => {
      await dropDuringConfirm(false);
      const cancel = stripe.provider.cancelPaymentIntent;
      stripe.provider.cancelPaymentIntent = async (id) => { await cancel(id); ServerSocket.all[1].close(); };
      remount();
      await until(() => stripe.intents.get("pi_1")!.status === "canceled" && el.error !== null);
      expect(hasForm()).toBe(false);
      stripe.provider.cancelPaymentIntent = cancel;
      remount();
      await formReady();
      expect([el.intentId, errors()]).toEqual(["pi_2", []]);
    });

    it("the connection drops again during that cancel: one error, transport_unavailable", async () => {
      await dropDuringConfirm(false);
      let asked = false;
      stripe.provider.cancelPaymentIntent = () => { asked = true; return never(); };
      remount();
      await until(() => asked);
      ServerSocket.all[1].close();
      await wait(20);
      expect(errors()).toEqual([expect.objectContaining({ code: "transport_unavailable" })]);
    });

    describe("a newer attempt while the old payment is still being looked up", () => {
      const slow = deferred<StripeIntentView>;
      let lookup: ReturnType<typeof slow>;
      beforeEach(async () => {
        await dropDuringConfirm(false);
        lookup = slow();
        stripe.retrieve = () => lookup.promise;
        remount();
        await wait(20);
      });
      const answer = (): void => lookup.resolve({ id: "pi_1", status: "requires_payment_method", mode: "payment", clientSecret: "pi_1_secret" });

      it("reports its own failures", async () => {
        el.reset();
        const prepare = el.prepare();
        stripe.retrieve = null;
        answer();
        await prepare;
        events.length = 0;
        stripe.onConfirm = () => {};
        await el.submit();
        await wait();
        expect(statuses()).toEqual(["processing", "failed"]);
        expect(errors()).toEqual([expect.objectContaining({ code: "card_declined" })]);
      });

      it("is not confirmed by a submit() that waited for the old one", async () => {
        const old = el.submit().catch((e: unknown) => e as Error);
        await wait();
        el.reset();
        const prepare = el.prepare();
        stripe.retrieve = null;
        answer();
        await prepare;
        await formReady();
        expect((await old as Error).message).toContain("superseded");
        await wait(20);
        expect([stripe.confirms, stripe.charges]).toEqual([1, []]);
      });
    });

    it("without re-mounting: prepare() says that there is no Core", async () => {
      await mount();
      stripe.onConfirm = never;
      void el.submit();
      await wait();
      ServerSocket.all[0].close();
      el.reset();
      await expect(el.prepare()).rejects.toThrow("no core attached.");
      expect(el.error?.message).toContain("no core attached.");
    });

    it("a payment still on its way is resumed as well", async () => {
      await mount();
      stripe.onConfirm = (id) => stripe.charge(id, "processing");
      await el.submit();
      expect(el.status).toBe("processing");
      ServerSocket.all[0].close();
      remount();
      await until(() => el.status === "processing");
      expect([hasForm(), stripe.intents.size]).toEqual([false, 1]);
    });
  });

  describe("the browser loses the answer of confirm", () => {
    it.each(["error", "throw"] as const)("charged (%s): submit() ends with the success", async (how) => {
      await mount();
      stripe.loseAnswer = how;
      await el.submit();
      expect([el.status, el.error, errors(), stripe.charges]).toEqual(["succeeded", null, [], ["pi_1"]]);
    });

    it("on its way: shown as processing, without an error", async () => {
      await mount();
      stripe.loseAnswer = "throw";
      stripe.onConfirm = (id) => stripe.charge(id, "processing");
      await el.submit();
      expect([el.status, errors()]).toEqual(["processing", []]);
    });

    it.each(["error", "throw"] as const)("not charged (%s): a failure, and the same form tries again", async (how) => {
      await mount();
      stripe.loseAnswer = how;
      stripe.onConfirm = () => {};
      const submit = el.submit();
      if (how === "throw") await expect(submit).rejects.toThrow("Failed to fetch");
      else await submit;
      expect([el.status, hasForm(), errors().length]).toEqual(["failed", true, 1]);
      stripe.onConfirm = (id) => stripe.charge(id);
      await el.submit();
      expect([el.status, el.error, stripe.charges]).toEqual(["succeeded", null, ["pi_1"]]);
    });

    describe.each(["error", "throw"] as const)("and the Core cannot tell either (%s)", (how) => {
      beforeEach(async () => {
        await mount();
        stripe.loseAnswer = how;
        stripe.retrieve = down;
        await el.submit().catch(() => {});
        expect([el.status, hasForm(), errors().length]).toEqual(["failed", true, 1]);
        stripe.retrieve = null;
      });
      it.each([
        ["the app re-mounts the element", async () => { remount(); await until(() => el.status === "succeeded"); }],
        ["reset(), then prepare()", async () => { el.reset(); await el.prepare(); }],
        ["reset() twice, then prepare()", async () => { el.reset(); el.reset(); await el.prepare(); }],
        ["the publishable key changes", async () => { el.setAttribute("publishable-key", "pk_test_2"); await until(() => el.status === "succeeded"); }],
        ["the customer tries again", () => el.submit()],
      ])("%s: the success is shown and nothing is charged twice", async (_label, act) => {
        await act();
        expect([el.status, stripe.intents.size, stripe.charges]).toEqual(["succeeded", 1, ["pi_1"]]);
      });

      it("an incomplete form after that does not settle the first attempt", async () => {
        stripe.retrieve = down;
        const incomplete = { error: { type: "validation_error", code: "incomplete_number", message: "Your card number is incomplete." } };
        const shell = el as unknown as { _stripeJs: { confirmPayment: () => Promise<unknown> } };
        shell._stripeJs.confirmPayment = async () => incomplete;
        await el.submit();
        expect(el.error?.code).toBe("incomplete_number");
        stripe.retrieve = null;
        el.reset();
        await el.prepare();
        expect([el.status, stripe.intents.size]).toEqual(["succeeded", 1]);
      });
    });

    describe("and the Core cannot be told", () => {
      const refuse = async (): Promise<void> => {
        const core = ServerSocket.all[0].core!;
        const report = core.reportConfirmation.bind(core);
        core.reportConfirmation = async (r) => { if (r.outcome === "unknown") throw new Error("limit"); await report(r); };
        await el.submit();
      };
      const timeOut = async (): Promise<void> => {
        stripe.retrieve = never;
        vi.useFakeTimers();
        const submit = el.submit();
        await vi.advanceTimersByTimeAsync(61_000);
        await submit;
        vi.useRealTimers();
        stripe.retrieve = null;
      };
      it.each([
        ["refuses, then reset() and prepare()", refuse, async () => { el.reset(); await el.prepare(); }],
        ["does not answer, then reset() and prepare()", timeOut, async () => { el.reset(); await el.prepare(); }],
        ["does not answer, then a new publishable key", timeOut, async () => { el.setAttribute("publishable-key", "pk_test_2"); await until(() => el.status === "succeeded"); }],
      ])("it %s: the element shows the error itself, and the payment is not forgotten", async (_label, submit, next) => {
        await mount();
        stripe.loseAnswer = "error";
        await submit();
        expect(errors()).toEqual([expect.objectContaining({ type: "api_connection_error" })]);
        await next();
        expect([el.status, hasForm(), stripe.intents.size, stripe.charges]).toEqual(["succeeded", false, 1, ["pi_1"]]);
      });
    });

    it("after a reset(): the next prepare() still asks", async () => {
      await mount();
      const bank = deferred();
      stripe.loseAnswer = "error";
      stripe.onConfirm = async (id) => { stripe.charge(id); await bank.promise; };
      const submit = el.submit();
      await wait();
      el.reset();
      bank.resolve();
      await submit;
      await el.prepare();
      expect([el.status, stripe.intents.size]).toEqual(["succeeded", 1]);
    });
  });

  describe("the app re-mounts while confirm still runs", () => {
    /** Ends the confirm with `status`; `requires_payment_method` is a decline. */
    async function remountDuringConfirm(): Promise<(status: Status) => Promise<void>> {
      await mount();
      const bank = deferred<Status>();
      stripe.onConfirm = async (id) => { const s = await bank.promise; if (s !== "requires_payment_method") stripe.charge(id, s); };
      const submit = el.submit();
      await wait();
      ServerSocket.all[0].close();
      remount();
      await until(() => el.status === "processing" && !el.error);
      await wait(20);
      return async (status) => { bank.resolve(status); await submit; await wait(20); };
    }

    it("shows processing, neither a failure nor a new form, and cancels nothing", async () => {
      await remountDuringConfirm();
      await el.prepare();
      expect([el.status, hasForm(), errors(), stripe.cancels]).toEqual(["processing", false, [], []]);
      expect(statuses()).not.toContain("failed");
    });

    it.each([
      ["succeeded", "succeeded"],
      ["requires_capture", "succeeded"],
      ["requires_action", "requires_action"],
      ["processing", "processing"],
    ] as const)("then it ends in %s: that is shown", async (status, shown) => {
      const finish = await remountDuringConfirm();
      await finish(status);
      expect([el.status, el.error, hasForm(), stripe.intents.size]).toEqual([shown, null, false, 1]);
      expect(stripe.intents.get("pi_1")!.status).toBe(status);
    });

    it("then the card is declined: announced once, and prepare() shows a new form", async () => {
      const finish = await remountDuringConfirm();
      await finish("requires_payment_method");
      expect([el.status, errors().length]).toEqual(["failed", 1]);
      await el.prepare();
      expect([el.status, el.error, el.intentId, stripe.cancels]).toEqual(["collecting", null, "pi_2", ["pi_1"]]);
    });

    it("confirm ends while the Core reads the intent: the view from before is not acted upon", async () => {
      await mount();
      const bank = deferred();
      stripe.onConfirm = async (id) => { await bank.promise; stripe.charge(id, "requires_capture"); };
      const submit = el.submit();
      await wait();
      ServerSocket.all[0].close();
      const read = deferred();
      const retrieve = stripe.provider.retrieveIntent;
      let first = true;
      stripe.provider.retrieveIntent = async (mode, id) => { const view = await retrieve(mode, id); if (first) { first = false; await read.promise; } return view; };
      remount();
      await until(() => !first);
      bank.resolve();
      await submit;
      read.resolve();
      await until(() => el.status === "succeeded");
      expect([stripe.cancels, stripe.intents.size]).toEqual([[], 1]);
    });

    it("a 3DS challenge completed after the re-mount is shown as paid", async () => {
      await mount();
      const challenge = deferred();
      stripe.onConfirm = async (id) => { stripe.charge(id, "requires_action"); await challenge.promise; stripe.charge(id); };
      const submit = el.submit();
      await wait();
      ServerSocket.all[0].close();
      remount();
      await until(() => el.status === "requires_action");
      challenge.resolve();
      await submit;
      await until(() => el.status === "succeeded");
      expect(stripe.charges).toEqual(["pi_1"]);
    });
  });

  describe("a declined card settles the attempt", () => {
    beforeEach(async () => {
      await mount();
      stripe.onConfirm = () => {};
      await el.submit();
      expect(el.status).toBe("failed");
    });

    it("removing the element cancels the intent like one nobody confirmed", async () => {
      el.remove();
      await until(() => ServerSocket.all[0].readyState === 3);
      expect(stripe.cancels).toEqual(["pi_1"]);
    });

    it("a re-mount after a drop goes straight to a new form", async () => {
      ServerSocket.all[0].close();
      stripe.retrieve = vi.fn(never);
      remount();
      await formReady();
      expect(stripe.retrieve).not.toHaveBeenCalled();
    });
  });

  describe("re-mounting from inside the transport_unavailable listener", () => {
    it.each([["idle", false], ["confirming", true]] as const)("while %s", async (_label, confirming) => {
      await mount();
      const bank = deferred();
      stripe.onConfirm = async (id) => { await bank.promise; stripe.charge(id); };
      el.addEventListener("stripe-checkout:error", (e) => {
        if ((e as CustomEvent<{ code?: string } | null>).detail?.code === "transport_unavailable") remount();
      });
      const submit = confirming ? el.submit() : null;
      await wait();
      if (confirming) stripe.charge("pi_1");
      ServerSocket.all[0].close();
      expect(statuses()).toEqual([]); // nothing of the old connection on top of the new one
      bank.resolve();
      await submit;
      if (confirming) await until(() => el.status === "succeeded");
      else await formReady();
      expect(ServerSocket.all.map((s) => s.readyState)).toEqual([3, 1]);
      expect(hasForm()).toBe(!confirming);
    });
  });

  describe("a paid customer never sees a new form", () => {
    const paid = (): void => expect([el.status, hasForm(), stripe.intents.size]).toEqual(["succeeded", false, 1]);

    it("the connection drops after the success and the app re-mounts", async () => {
      await mount();
      await el.submit();
      build = () => { throw new Error("cart already paid"); };
      ServerSocket.all[0].close();
      remount();
      await until(() => el.status === "succeeded");
      paid();
      expect(errors()).toEqual([]);
    });

    it.each(["succeeded", "requires_capture"] as const)("the publishable key arrives after the 3DS return (%s)", async (status) => {
      returnFromRedirect(status, { "publishable-key": "" });
      await until(() => el.status === "succeeded");
      el.setAttribute("publishable-key", "pk_test_1");
      await wait(20);
      paid();
      el.remove();
      await until(() => ServerSocket.all[0].readyState === 3);
      expect(stripe.cancels).toEqual([]);
    });

    it("prepare() after a recovered success, then removal: an authorized manual capture stays", async () => {
      await mount();
      const bank = deferred();
      stripe.onConfirm = async (id) => { await bank.promise; stripe.charge(id, "requires_capture"); };
      const submit = el.submit();
      await wait();
      ServerSocket.all[0].close();
      bank.resolve();
      await submit;
      remount();
      await until(() => el.status === "succeeded");
      await el.prepare();
      paid();
      el.remove();
      await until(() => ServerSocket.all[1].readyState === 3);
      expect(stripe.cancels).toEqual([]);
    });

    it("the webhook's success crosses a reset() on the wire, then prepare()", async () => {
      await mount();
      const bank = deferred();
      stripe.onConfirm = async (id) => { stripe.charge(id); await bank.promise; };
      const submit = el.submit();
      await wait();
      void ServerSocket.all[0].core!.handleWebhook(webhook("payment_intent.succeeded", "evt_1"), "sig");
      el.reset();
      await wait();
      bank.resolve();
      await submit;
      await el.prepare();
      paid();
    });

    it("a late payment_failed of the first attempt while the second is processing, then a re-mount", async () => {
      await mount();
      stripe.onConfirm = () => {};
      await el.submit();
      stripe.onConfirm = (id) => stripe.charge(id, "processing");
      await el.submit();
      await ServerSocket.all[0].core!.handleWebhook(webhook("payment_intent.payment_failed", "evt_1", { last_payment_error: { type: "card_error", code: "card_declined", message: "declined" } }), "sig");
      await wait();
      remount();
      await until(() => el.status === "processing");
      expect([hasForm(), stripe.intents.size]).toEqual([false, 1]);
    });

    it("reset() then submit() at once is another payment", async () => {
      await mount();
      await el.submit();
      el.reset();
      await el.submit();
      expect([el.status, el.intentId]).toEqual(["succeeded", "pi_2"]);
    });
  });

  describe("the 3DS return", () => {
    it.each([
      ["prepare()", async () => { await el.prepare(); }],
      ["reset(), then prepare()", async () => { el.reset(); await el.prepare(); }],
    ])("Stripe did not answer: %s asks again", async (_label, act) => {
      stripe.retrieve = down;
      returnFromRedirect("succeeded");
      await until(() => el.error !== null);
      stripe.retrieve = null;
      await act();
      expect([el.status, el.error, stripe.intents.size, location.search]).toEqual(["succeeded", null, 1, ""]);
    });

    it.each([["succeeded", "succeeded"], ["requires_payment_method", "failed"]] as const)("%s: a listener that starts over at once gets a form, not the same payment again", async (status, shown) => {
      let seen = 0;
      stripe.intents.set("pi_1", { id: "pi_1", status, amount: 1980, currency: "jpy" });
      history.replaceState(null, "", "?payment_intent=pi_1&payment_intent_client_secret=pi_1_secret");
      el = create();
      el.addEventListener("stripe-checkout:status-changed", (e) => {
        if ((e as CustomEvent).detail === shown && ++seen < 20) { el.reset(); void el.prepare(); }
      });
      document.body.append(el);
      await formReady();
      await wait(20);
      expect([seen, el.status, el.intentId, location.search]).toEqual([1, "collecting", "pi_2", ""]);
    });

    it("the resume authorizer is down for a moment: prepare() asks again", async () => {
      const makeCore = ServerSocket.makeCore;
      let on = true;
      ServerSocket.makeCore = () => {
        const c = makeCore();
        c.registerResumeAuthorizer(() => { if (on) throw new Error("db"); return true; });
        return c;
      };
      returnFromRedirect("succeeded");
      await until(() => el.error !== null);
      expect(location.search).not.toBe("");
      on = false;
      await el.prepare();
      expect([el.status, hasForm(), stripe.intents.size, location.search]).toEqual(["succeeded", false, 1, ""]);
    });

    it("the publishable key changes while it is being resumed", async () => {
      const gate = deferred();
      const retrieve = stripe.provider.retrieveIntent;
      stripe.provider.retrieveIntent = async (mode, id) => { await gate.promise; return retrieve(mode, id); };
      returnFromRedirect("succeeded");
      await wait(20);
      el.setAttribute("publishable-key", "pk_test_2");
      gate.resolve();
      await until(() => el.status === "succeeded");
      expect([hasForm(), stripe.intents.size]).toEqual([false, 1]);
    });

    it("a voucher that expires unpaid: prepare() replaces it with a new form", async () => {
      returnFromRedirect("requires_action");
      await until(() => el.status === "requires_action");
      await el.prepare();
      expect(hasForm()).toBe(false);
      stripe.intents.get("pi_1")!.status = "requires_payment_method";
      await ServerSocket.all[0].core!.handleWebhook(webhook("payment_intent.payment_failed", "evt_1"), "sig");
      await until(() => el.status === "failed");
      await el.prepare();
      expect([el.status, el.intentId, stripe.cancels]).toEqual(["collecting", "pi_2", ["pi_1"]]);
    });
  });

  it.each([["the form is mounted", false], ["Stripe.js is still loading", true]] as const)("the publishable key changes while %s: the cancel of the old intent does not cut off the new one", async (_label, loading) => {
    let first = true;
    if (loading) WcsStripe.setLoader((async () => { if (first) { first = false; return never(); } return stripe.stripeJs(); }) as never);
    const cancel = stripe.provider.cancelPaymentIntent;
    stripe.provider.cancelPaymentIntent = async (id) => { await wait(10); await cancel(id); };
    if (loading) {
      el = create();
      document.body.append(el);
      await until(() => el.status === "collecting");
    } else await mount();
    const build0 = build;
    build = async () => { await wait(30); return build0(); };
    el.setAttribute("publishable-key", "pk_test_2");
    await until(() => el.intentId === "pi_2" && hasForm());
    expect([el.status, el.error]).toEqual(["collecting", null]);
    expect([...stripe.intents.values()].map((i) => i.status)).toEqual(["canceled", "requires_payment_method"]);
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

  describe("submit() that waits for a prepare", () => {
    it("reset() cuts it off: it says so", async () => {
      const gate = deferred();
      const build0 = build;
      build = async () => { await gate.promise; return build0(); };
      el = create();
      document.body.append(el);
      await wait(20);
      const submit = el.submit();
      await wait();
      el.reset();
      gate.resolve();
      await expect(submit).rejects.toThrow("submit() superseded");
      expect(el.error?.code).toBe("submit_superseded");
    });

    it("a new publishable key cuts it off: it goes on with the form for that key", async () => {
      let first = true;
      WcsStripe.setLoader((async () => { if (first) { first = false; return never(); } return stripe.stripeJs(); }) as never);
      el = create();
      document.body.append(el);
      await until(() => el.status === "collecting");
      const submit = el.submit();
      await wait();
      el.setAttribute("publishable-key", "pk_test_2");
      await submit;
      expect([el.status, stripe.charges]).toEqual(["succeeded", ["pi_2"]]);
    });
  });

  describe("abort()", () => {
    /** abort() waits for prepare #1, whose intent is not there yet; `next` starts #2 meanwhile. */
    async function abortDuringPrepare(next: () => Promise<void>): Promise<() => Promise<void>> {
      const gate = deferred();
      let calls = 0;
      const build0 = build;
      build = async () => { if (++calls === 1) await gate.promise; return build0(); };
      el = create();
      document.body.append(el);
      await until(() => calls === 1);
      const abort = el.abort();
      await next();
      return async () => { gate.resolve(); await abort; await wait(20); };
    }

    it("does not take down the form of a reset() and prepare() that came after it", async () => {
      const finish = await abortDuringPrepare(async () => { el.reset(); await el.prepare(); });
      const id = el.intentId;
      await finish();
      expect([el.status, hasForm(), el.intentId, errors()]).toEqual(["collecting", true, id, []]);
      expect(stripe.cancels).not.toContain(id);
    });

    it("does not cancel a payment made after a re-mount that came after it", async () => {
      const finish = await abortDuringPrepare(async () => { remount(); await formReady(); });
      stripe.onConfirm = (id) => stripe.charge(id, "requires_capture");
      await el.submit();
      await finish();
      expect(el.status).toBe("succeeded");
      expect(stripe.intents.get(el.intentId!)!.status).toBe("requires_capture");
    });

    it.each(["processing", "requires_action"] as const)("of a payment shown as %s that has gone through meanwhile: the success is shown", async (pending) => {
      await mount();
      stripe.onConfirm = (id) => stripe.charge(id, pending);
      await el.submit();
      stripe.charge("pi_1");
      events.length = 0;
      await el.abort();
      expect([el.status, el.error, errors()]).toEqual(["succeeded", null, []]);
    });

    it("of a bank debit that cannot be cancelled: still processing, no error, and a later failure can be replaced", async () => {
      await mount();
      stripe.onConfirm = (id) => stripe.charge(id, "processing");
      await el.submit();
      events.length = 0;
      await el.abort();
      expect([el.status, el.error, errors()]).toEqual(["processing", null, []]);
      stripe.intents.get("pi_1")!.status = "requires_payment_method";
      await ServerSocket.all[0].core!.handleWebhook(webhook("payment_intent.payment_failed", "evt_1"), "sig");
      await until(() => el.status === "failed");
      await el.prepare();
      expect([el.status, hasForm()]).toEqual(["collecting", true]);
    });

    it("announces no failure when Stripe's canceled event is faster than its answer", async () => {
      await mount();
      const cancel = stripe.provider.cancelPaymentIntent;
      stripe.provider.cancelPaymentIntent = async (id) => {
        await cancel(id);
        await ServerSocket.all[0].core!.handleWebhook(webhook("payment_intent.canceled", "evt_1", { status: "canceled" }), "sig");
        await wait();
      };
      await el.abort();
      expect([el.status, statuses(), errors()]).toEqual(["idle", ["idle"], []]);
    });

    it.each([["", false], ["reset() and ", true]] as const)("%sabort(), then prepare() without waiting for it: a new form", async (_label, reset) => {
      await mount();
      stripe.onConfirm = never;
      void el.submit();
      await wait();
      if (reset) el.reset();
      void el.abort();
      await el.prepare();
      await wait(20);
      expect([el.status, hasForm(), el.error, stripe.intents.get("pi_1")!.status]).toEqual(["collecting", true, null, "canceled"]);
    });

    it("the element is moved while it waits for the cancel: the success is shown, without an error", async () => {
      await mount();
      const answer = deferred();
      stripe.onConfirm = async (id) => { stripe.charge(id); await answer.promise; };
      void el.submit();
      await wait();
      const gate = deferred();
      const cancel = stripe.provider.cancelPaymentIntent;
      stripe.provider.cancelPaymentIntent = async (id) => { await gate.promise; await cancel(id); };
      void el.abort();
      await wait();
      remount();
      await wait(20);
      gate.resolve();
      await until(() => el.status === "succeeded");
      expect([el.status, errors()]).toEqual(["succeeded", []]);
    });
  });

  describe("Stripe refuses the cancel because confirm holds the intent", () => {
    beforeEach(async () => { await mount(); });
    async function locked(): Promise<(charged: boolean) => Promise<void>> {
      const bank = deferred<boolean>();
      let busy = true;
      stripe.onConfirm = async (id) => { const charged = await bank.promise; busy = false; if (charged) stripe.charge(id); };
      const cancel = stripe.provider.cancelPaymentIntent;
      stripe.provider.cancelPaymentIntent = async (id) => {
        if (busy) throw Object.assign(new Error("This object cannot be accessed right now"), { type: "StripeRateLimitError", code: "lock_timeout" });
        await cancel(id);
      };
      const submit = el.submit();
      await wait();
      return async (charged) => { bank.resolve(charged); await submit; await wait(20); };
    }
    const acts = [
      ["reset() and prepare()", async () => { el.reset(); await el.prepare(); }],
      ["abort()", () => el.abort()],
    ] as const;

    it.each(acts)("%s: processing until the bank answers, then the success", async (_label, act) => {
      const finish = await locked();
      await act();
      expect([el.status, hasForm(), el.error]).toEqual(["processing", false, null]);
      await finish(true);
      expect([el.status, el.error, stripe.intents.size]).toEqual(["succeeded", null, 1]);
    });

    it("declined after reset() and prepare(): the form the app asked for", async () => {
      const finish = await locked();
      await acts[0][1]();
      await finish(false);
      expect([el.status, hasForm(), stripe.intents.get("pi_1")!.status]).toEqual(["collecting", true, "canceled"]);
    });

    it("declined after abort(): cancelled and idle", async () => {
      const finish = await locked();
      await acts[1][1]();
      await finish(false);
      expect([el.status, hasForm(), stripe.intents.get("pi_1")!.status]).toEqual(["idle", false, "canceled"]);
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

    it("reset() and prepare() twice while the cancel is slow: one new form", async () => {
      const { submit } = await confirmPending();
      const gate = deferred();
      const cancel = stripe.provider.cancelPaymentIntent;
      let calls = 0;
      stripe.provider.cancelPaymentIntent = async (id) => { calls++; await cancel(id); if (calls === 1) await gate.promise; };
      el.reset();
      const first = el.prepare().catch(() => {});
      await until(() => calls === 1);
      el.reset();
      const second = el.prepare();
      await wait();
      gate.resolve();
      await Promise.all([first, second]);
      expect([el.status, hasForm()]).toEqual(["collecting", true]);
      expect([...stripe.intents.values()].filter((i) => i.status !== "canceled")).toHaveLength(1);
      void submit;
    });

    it("reset(), then abort(): the payment is cancelled before it can charge", async () => {
      const { submit, charge } = await confirmPending();
      el.reset();
      events.length = 0;
      await el.abort();
      expect([el.status, errors()]).toEqual(["idle", []]);
      expect(statuses()).not.toContain("failed");
      await charge();
      await submit;
      expect(stripe.charges).toEqual([]);
      expect(stripe.intents.get("pi_1")!.status).toBe("canceled");
    });

    it("reset(), it charges, then abort(): the success is shown", async () => {
      const { submit, charge } = await confirmPending();
      el.reset();
      await charge();
      await submit;
      await el.abort();
      expect([el.status, el.error, hasForm()]).toEqual(["succeeded", null, false]);
    });

    it("a slow answer to abort() does not forget the payment of the next attempt", async () => {
      await mount();
      const gate = deferred();
      const cancel = stripe.provider.cancelPaymentIntent;
      stripe.provider.cancelPaymentIntent = async (id) => { await cancel(id); if (id === "pi_1") await gate.promise; };
      const abort = el.abort();
      await wait();
      await el.prepare();
      const bank = deferred();
      stripe.onConfirm = async (id) => { await bank.promise; stripe.charge(id); };
      const submit = el.submit();
      await wait();
      gate.resolve();
      await abort;
      ServerSocket.all[0].close();
      bank.resolve();
      await submit;
      remount();
      await until(() => el.status === "succeeded");
      expect([stripe.intents.size, stripe.charges]).toEqual([2, ["pi_2"]]);
    });

    it("a listener that submits again when trigger is released does not reach the old form", async () => {
      await mount();
      stripe.onConfirm = never;
      el.trigger = true;
      await wait();
      let formAtRelease: boolean | null = null;
      el.addEventListener("stripe-checkout:trigger-changed", (e) => { if (!(e as CustomEvent).detail) formAtRelease ??= hasForm(); });
      el.reset();
      expect(formAtRelease).toBe(false);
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
  let stripe: StripeAccount;
  let core: StripeCore;
  let el: WcsStripe;
  beforeEach(async () => {
    stripe = new StripeAccount();
    WcsStripe.setLoader(async () => stripe.stripeJs() as never);
    core = new StripeCore(stripe.provider, { webhookSecret: "whsec_test" });
    core.registerIntentBuilder(() => ({ mode: "payment", amount: 1, currency: "jpy" }));
    el = document.createElement("stripe-checkout-lifecycle") as WcsStripe;
    el.setAttribute("publishable-key", "pk_test_1");
    document.body.append(el);
    el.attachLocalCore(core);
    await until(() => el.querySelector("div") !== null);
  });
  afterEach(() => {
    el.remove();
    WcsStripe.resetLoader();
  });

  it("a success reported by the webhook clears the error of the attempt before it", async () => {
    stripe.onConfirm = () => {};
    await el.submit();
    expect(el.error?.code).toBe("card_declined");
    await core.handleWebhook(webhook("payment_intent.succeeded", "evt_1"), "sig");
    expect([el.status, el.error]).toEqual(["succeeded", null]);
  });

  it("a decline is announced once, and not again by reset()", async () => {
    const errors: unknown[] = [];
    el.addEventListener("stripe-checkout:error", (e) => { if ((e as CustomEvent).detail) errors.push((e as CustomEvent).detail); });
    stripe.onConfirm = () => {};
    await el.submit();
    el.reset();
    expect(errors).toEqual([expect.objectContaining({ code: "card_declined" })]);
  });

  it("abort() of a payment that has just gone through announces no failure", async () => {
    const errors: unknown[] = [];
    el.addEventListener("stripe-checkout:error", (e) => { if ((e as CustomEvent).detail) errors.push((e as CustomEvent).detail); });
    const answer = deferred();
    stripe.onConfirm = async (id) => { stripe.charge(id); await answer.promise; };
    const submit = el.submit();
    await wait();
    await el.abort();
    answer.resolve();
    await submit;
    expect([el.status, errors]).toEqual(["succeeded", []]);
  });

  it("replacing an old payment that did not go through announces no failure", async () => {
    stripe.onConfirm = never;
    void el.submit();
    await wait();
    const seen: unknown[] = [];
    el.addEventListener("stripe-checkout:status-changed", (e) => seen.push((e as CustomEvent).detail));
    el.addEventListener("stripe-checkout:error", (e) => seen.push((e as CustomEvent).detail));
    el.reset();
    await el.prepare();
    expect(seen).not.toContain("failed");
    expect(seen.filter((v) => v && typeof v === "object")).toEqual([]);
    expect([el.status, el.intentId]).toEqual(["collecting", "pi_2"]);
  });
});
