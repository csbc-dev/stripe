import { describe, it, expect, beforeEach, vi } from "vitest";
import { isJsonValue } from "@wc-bindable/remote";

// Pass-through counter on the constant-time compare `resumeIntent` uses for
// the clientSecret ownership check, so a test can pin that the compare still
// runs whatever the provider put in `clientSecret` (no short-circuit for a
// missing or non-string value). Behavior is unchanged: the real
// `timingSafeEqual` does the work. Vitest resolves a builtin's named imports
// through its `default` export, so the wrapper goes on both.
const cryptoSpy = vi.hoisted(() => ({ timingSafeEqualCalls: 0 }));
vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  const timingSafeEqual = (a: NodeJS.ArrayBufferView, b: NodeJS.ArrayBufferView): boolean => {
    cryptoSpy.timingSafeEqualCalls++;
    return actual.timingSafeEqual(a, b);
  };
  return { ...actual, default: { ...actual, timingSafeEqual }, timingSafeEqual };
});
import { StripeCore } from "../src/core/StripeCore";
import { StripeSdkProvider, type StripeNodeLike } from "../src/providers/StripeSdkProvider";
import {
  IStripeProvider, IntentCreationResult, PaymentIntentOptions, SetupIntentOptions,
  StripeAmount, StripeEvent, StripeIntentView, StripeMode, StripePaymentMethod,
} from "../src/types";

class FakeProvider implements IStripeProvider {
  createPaymentCalls: PaymentIntentOptions[] = [];
  createSetupCalls: SetupIntentOptions[] = [];
  retrieveCalls: { mode: StripeMode; id: string }[] = [];
  cancelCalls: string[] = [];
  cancelSetupCalls: string[] = [];
  nextPaymentIntentId: string = "pi_123";
  nextSetupIntentId: string = "seti_123";
  nextClientSecret: string = "secret_abc";
  paymentError: Error | null = null;
  retrieveResult: StripeIntentView | null = null;
  webhookEvent: StripeEvent | null = null;
  webhookError: Error | null = null;

  async createPaymentIntent(opts: PaymentIntentOptions): Promise<IntentCreationResult> {
    if (this.paymentError) throw this.paymentError;
    this.createPaymentCalls.push(opts);
    return {
      intentId: this.nextPaymentIntentId,
      clientSecret: this.nextClientSecret,
      mode: "payment",
      amount: { value: opts.amount, currency: opts.currency },
    };
  }

  async createSetupIntent(opts: SetupIntentOptions): Promise<IntentCreationResult> {
    this.createSetupCalls.push(opts);
    return {
      intentId: this.nextSetupIntentId,
      clientSecret: this.nextClientSecret,
      mode: "setup",
    };
  }

  async retrieveIntent(mode: StripeMode, id: string): Promise<StripeIntentView> {
    this.retrieveCalls.push({ mode, id });
    return this.retrieveResult ?? { id, status: "succeeded", mode };
  }

  async cancelPaymentIntent(id: string): Promise<void> {
    this.cancelCalls.push(id);
  }

  async cancelSetupIntent(id: string): Promise<void> {
    this.cancelSetupCalls.push(id);
  }

  verifyWebhook(_body: string, _sig: string, _secret: string): StripeEvent {
    if (this.webhookError) throw this.webhookError;
    if (!this.webhookEvent) throw new Error("no event configured");
    return this.webhookEvent;
  }
}

describe("StripeCore", () => {
  let provider: FakeProvider;
  let core: StripeCore;

  beforeEach(() => {
    provider = new FakeProvider();
    core = new StripeCore(provider, { webhookSecret: "whsec_test" });
  });

  describe("requestIntent", () => {
    it("fail-louds when no IntentBuilder is registered", async () => {
      await expect(core.requestIntent({ mode: "payment", hint: {} })).rejects.toThrow(
        /registerIntentBuilder/
      );
      expect(core.status).toBe("idle");
      expect(core.error?.code).toBe("intent_builder_not_registered");
    });

    it("invokes the builder with hint+ctx and creates a PaymentIntent", async () => {
      const builderCalls: any[] = [];
      const userContext = { sub: "user_42" };
      const c = new StripeCore(provider, { userContext });
      c.registerIntentBuilder((req, ctx) => {
        builderCalls.push({ req, ctx });
        return { mode: "payment", amount: 1980, currency: "jpy" };
      });

      const result = await c.requestIntent({
        mode: "payment",
        hint: { amountValue: 100, amountCurrency: "usd" },
      });

      expect(builderCalls).toHaveLength(1);
      expect(builderCalls[0].req.mode).toBe("payment");
      expect(builderCalls[0].req.hint.amountValue).toBe(100);
      expect(builderCalls[0].ctx).toBe(userContext);
      // Server ignores the hint and uses the builder's amount.
      expect(provider.createPaymentCalls[0].amount).toBe(1980);
      expect(provider.createPaymentCalls[0].currency).toBe("jpy");
      expect(result.intentId).toBe("pi_123");
      expect(result.clientSecret).toBe("secret_abc");
      expect(c.status).toBe("collecting");
      expect(c.intentId).toBe("pi_123");
      expect(c.amount).toEqual({ value: 1980, currency: "jpy" });
    });

    it("passes through extended Stripe intent fields from IntentBuilder", async () => {
      core.registerIntentBuilder((req) => {
        if (req.mode === "payment") {
          return {
            mode: "payment",
            amount: 2500,
            currency: "usd",
            application_fee_amount: 250,
            transfer_data: { destination: "acct_123" },
            confirm: true,
          };
        }
        return {
          mode: "setup",
          payment_method: "pm_123",
          mandate_data: { customer_acceptance: { type: "online" } },
        };
      });

      await core.requestIntent({ mode: "payment", hint: {} });
      await core.requestIntent({ mode: "setup", hint: {} });

      expect(provider.createPaymentCalls).toHaveLength(1);
      expect(provider.createPaymentCalls[0]).not.toHaveProperty("mode");
      expect(provider.createPaymentCalls[0].application_fee_amount).toBe(250);
      expect(provider.createPaymentCalls[0].confirm).toBe(true);
      expect(provider.createPaymentCalls[0].transfer_data).toEqual({ destination: "acct_123" });

      expect(provider.createSetupCalls).toHaveLength(1);
      expect(provider.createSetupCalls[0]).not.toHaveProperty("mode");
      expect(provider.createSetupCalls[0].payment_method).toBe("pm_123");
      expect(provider.createSetupCalls[0].mandate_data).toEqual({
        customer_acceptance: { type: "online" },
      });
    });

    describe("return value is a Core-built JsonValue (regression: @wc-bindable/remote >= 0.10 INVALID_RETURN_VALUE)", () => {
      // The `requestIntent` return crosses the wire as the cmd `return`;
      // 0.10 rejects a non-JsonValue return with
      // WC_BINDABLE_INVALID_RETURN_VALUE after the intent already exists
      // at Stripe. The Core must not hand back the provider object
      // verbatim (SPEC §8.1 `{ intentId, clientSecret, mode, amount? }`).

      it("omits `amount` when the provider reports amount: undefined", async () => {
        core.registerIntentBuilder(() => ({ mode: "payment", amount: 1000, currency: "usd" }));
        provider.createPaymentIntent = async () => ({
          intentId: "pi_no_amount",
          clientSecret: "pi_no_amount_secret",
          mode: "payment",
          amount: undefined,
        });
        const result = await core.requestIntent({ mode: "payment", hint: {} });
        expect(result).toEqual({ intentId: "pi_no_amount", clientSecret: "pi_no_amount_secret", mode: "payment" });
        expect(Object.keys(result)).toEqual(["intentId", "clientSecret", "mode"]);
        expect(isJsonValue(result)).toBe(true);
        expect(core.amount).toBeNull();
      });

      it("drops provider-private fields and copies only { value, currency } into amount", async () => {
        core.registerIntentBuilder(() => ({ mode: "payment", amount: 1000, currency: "usd" }));
        provider.createPaymentIntent = async () => ({
          intentId: "pi_extra",
          clientSecret: "pi_extra_secret",
          mode: "payment",
          amount: { value: 1000, currency: "usd", fetchedAt: new Date(0) } as unknown as { value: number; currency: string },
          raw: { created: new Date(0) },
        } as unknown as IntentCreationResult);
        const result = await core.requestIntent({ mode: "payment", hint: {} });
        expect(result).toEqual({
          intentId: "pi_extra",
          clientSecret: "pi_extra_secret",
          mode: "payment",
          amount: { value: 1000, currency: "usd" },
        });
        expect(isJsonValue(result)).toBe(true);
        // The observable amount carries the same documented shape.
        expect(core.amount).toEqual({ value: 1000, currency: "usd" });
        expect(Object.keys(core.amount!)).toEqual(["value", "currency"]);
      });

      it("never returns an amount for a SetupIntent, even if the provider supplies one", async () => {
        core.registerIntentBuilder(() => ({ mode: "setup" }));
        provider.createSetupIntent = async () => ({
          intentId: "seti_amt",
          clientSecret: "seti_amt_secret",
          mode: "setup",
          amount: { value: 1, currency: "usd" },
        });
        const result = await core.requestIntent({ mode: "setup", hint: {} });
        expect(result).toEqual({ intentId: "seti_amt", clientSecret: "seti_amt_secret", mode: "setup" });
        expect(core.amount).toBeNull();
      });
    });

    it("empty hint object still picks up instance-level amount/currency/customer (regression: fallback merge)", async () => {
      // Regression: `requestIntent({ hint: {} })` used to completely
      // drop every instance-level input set via `core.amountValue =
      // ...`, because the merge logic was object-replacement
      // ("hint present → use hint, hint absent → use instance"). API
      // users who set inputs directly on the Core surface and then
      // called `requestIntent` with a Shell-style `hint: {}` argument
      // observed silently-dropped configuration. The fix is a
      // per-field merge so each missing hint key falls back to the
      // matching instance default.
      const builderInvocations: Array<{ amountValue?: number; amountCurrency?: string; customerId?: string }> = [];
      core.registerIntentBuilder((request) => {
        builderInvocations.push({
          amountValue: request.hint.amountValue,
          amountCurrency: request.hint.amountCurrency,
          customerId: request.hint.customerId,
        });
        return { mode: "payment", amount: 1000, currency: "usd" };
      });

      // Set instance-level inputs.
      core.amountValue = 12345;
      core.amountCurrency = "jpy";
      core.customerId = "cus_instance";

      // Empty hint — instance defaults MUST flow through.
      await core.requestIntent({ mode: "payment", hint: {} });
      expect(builderInvocations[0]).toEqual({
        amountValue: 12345,
        amountCurrency: "jpy",
        customerId: "cus_instance",
      });

      // Per-field merge: hint overrides one field, instance defaults
      // supply the rest.
      await core.requestIntent({
        mode: "payment",
        hint: { customerId: "cus_override" },
      });
      expect(builderInvocations[1]).toEqual({
        amountValue: 12345,
        amountCurrency: "jpy",
        customerId: "cus_override",
      });
    });

    it("clears stale payment amount when switching to setup mode on the same Core", async () => {
      // First request: payment mode — amount lands on observable state.
      core.registerIntentBuilder(() => ({ mode: "payment", amount: 1980, currency: "jpy" }));
      await core.requestIntent({ mode: "payment", hint: {} });
      expect(core.amount).toEqual({ value: 1980, currency: "jpy" });

      // Now switch the builder and issue a setup-mode request. SPEC §5.1
      // says `amount` is only meaningful for payment mode — the prior value
      // must not leak into the setup session.
      core.registerIntentBuilder(() => ({ mode: "setup" }));
      provider.nextSetupIntentId = "seti_switch";
      await core.requestIntent({ mode: "setup", hint: {} });
      expect(core.intentId).toBe("seti_switch");
      expect(core.amount).toBeNull();
    });

    it("rejects on builder mode mismatch", async () => {
      core.registerIntentBuilder(() => ({ mode: "setup" }));
      await expect(core.requestIntent({ mode: "payment", hint: {} })).rejects.toThrow(
        /mode "setup".*"payment"/
      );
      expect(core.status).toBe("idle");
      expect(core.error?.code).toBe("intent_builder_mode_mismatch");
    });

    it("does NOT expose clientSecret through any observable property", async () => {
      core.registerIntentBuilder(() => ({ mode: "payment", amount: 1000, currency: "usd" }));
      await core.requestIntent({ mode: "payment", hint: {} });
      // Scan every public getter for the clientSecret value.
      const dangerous = provider.nextClientSecret;
      const surfaces: Record<string, unknown> = {
        status: core.status,
        loading: core.loading,
        amount: core.amount,
        paymentMethod: core.paymentMethod,
        intentId: core.intentId,
        error: core.error,
      };
      for (const [name, value] of Object.entries(surfaces)) {
        expect(JSON.stringify(value)).not.toContain(dangerous);
        expect(name).not.toBe("clientSecret");
      }
      // And no enumerable "clientSecret" key on the core itself.
      expect(Object.keys(core)).not.toContain("clientSecret");
    });

    it("cancels the orphan when superseded mid-flight", async () => {
      core.registerIntentBuilder(() => ({ mode: "payment", amount: 1000, currency: "usd" }));
      let release: (() => void) | null = null;
      const firstStarted = new Promise<void>((resolveStarted) => {
        provider.createPaymentIntent = (opts) => new Promise<IntentCreationResult>((resolve) => {
          provider.createPaymentCalls.push(opts);
          release = () => resolve({
            intentId: "pi_orphan",
            clientSecret: "secret_orphan",
            mode: "payment",
            amount: { value: opts.amount, currency: opts.currency },
          });
          resolveStarted();
        });
      });
      const first = core.requestIntent({ mode: "payment", hint: {} });
      await firstStarted; // ensure the slow createPaymentIntent is in flight
      // Supersede with a second request BEFORE the first resolves.
      provider.createPaymentIntent = async (opts) => ({
        intentId: "pi_new",
        clientSecret: "secret_new",
        mode: "payment",
        amount: { value: opts.amount, currency: opts.currency },
      });
      const second = core.requestIntent({ mode: "payment", hint: {} });
      release!();
      await expect(first).rejects.toThrow(/superseded/);
      const r2 = await second;
      expect(r2.intentId).toBe("pi_new");
      expect(provider.cancelCalls).toContain("pi_orphan");
    });

    describe("hint shape validation (regression)", () => {
      // Hints reach the IntentBuilder from a RemoteCoreProxy verbatim, so
      // the Core shape-validates them up-front. Invalid shapes must be
      // rejected before the builder is invoked so builders need not
      // defensively coerce every field.
      beforeEach(() => {
        core.registerIntentBuilder(() => ({ mode: "payment", amount: 1000, currency: "usd" }));
      });

      it("rejects a non-object hint", async () => {
        await expect(core.requestIntent({ mode: "payment", hint: "not-an-object" as any }))
          .rejects.toThrow(/request\.hint/);
      });

      it("rejects hint.amountValue as a non-finite number", async () => {
        await expect(core.requestIntent({
          mode: "payment",
          hint: { amountValue: Number.NaN } as any,
        })).rejects.toThrow(/amountValue/);
      });

      it("rejects hint.amountValue as a negative number", async () => {
        await expect(core.requestIntent({
          mode: "payment",
          hint: { amountValue: -1 } as any,
        })).rejects.toThrow(/amountValue/);
      });

      it("rejects hint.amountValue as a non-number", async () => {
        await expect(core.requestIntent({
          mode: "payment",
          hint: { amountValue: { $gt: 0 } } as any,
        })).rejects.toThrow(/amountValue/);
      });

      it("rejects hint.amountCurrency as a non-string", async () => {
        await expect(core.requestIntent({
          mode: "payment",
          hint: { amountCurrency: 123 } as any,
        })).rejects.toThrow(/amountCurrency/);
      });

      it("rejects hint.customerId as a non-string", async () => {
        await expect(core.requestIntent({
          mode: "payment",
          hint: { customerId: { $injected: true } } as any,
        })).rejects.toThrow(/customerId/);
      });

      it("accepts a well-shaped hint unchanged", async () => {
        let seen: unknown = null;
        core.registerIntentBuilder((req) => {
          seen = req.hint;
          return { mode: "payment", amount: 500, currency: "usd" };
        });
        await core.requestIntent({
          mode: "payment",
          hint: { amountValue: 500, amountCurrency: "usd", customerId: "cus_1" },
        });
        expect(seen).toEqual({ amountValue: 500, amountCurrency: "usd", customerId: "cus_1" });
      });
    });
  });

  describe("reportConfirmation", () => {
    beforeEach(() => {
      core.registerIntentBuilder(() => ({ mode: "payment", amount: 1000, currency: "usd" }));
    });

    it("transitions to succeeded and records paymentMethod", async () => {
      await core.requestIntent({ mode: "payment", hint: {} });
      await core.reportConfirmation({
        intentId: "pi_123",
        outcome: "succeeded",
        paymentMethod: { id: "pm_1", brand: "visa", last4: "4242" },
      });
      expect(core.status).toBe("succeeded");
      expect(core.paymentMethod).toEqual({ id: "pm_1", brand: "visa", last4: "4242" });
      expect(core.loading).toBe(false);
    });

    it("transitions to failed and records error", async () => {
      await core.requestIntent({ mode: "payment", hint: {} });
      await core.reportConfirmation({
        intentId: "pi_123",
        outcome: "failed",
        error: { code: "card_declined", message: "Your card was declined." },
      });
      expect(core.status).toBe("failed");
      expect(core.error?.code).toBe("card_declined");
    });

    it("transitions to requires_action", async () => {
      await core.requestIntent({ mode: "payment", hint: {} });
      await core.reportConfirmation({ intentId: "pi_123", outcome: "requires_action" });
      expect(core.status).toBe("requires_action");
    });

    it("polls provider when outcome is processing", async () => {
      await core.requestIntent({ mode: "payment", hint: {} });
      provider.retrieveResult = {
        id: "pi_123",
        status: "succeeded",
        mode: "payment",
        paymentMethod: { id: "pm_1", brand: "visa", last4: "4242" },
      };
      await core.reportConfirmation({ intentId: "pi_123", outcome: "processing" });
      expect(provider.retrieveCalls).toEqual([{ mode: "payment", id: "pi_123" }]);
      expect(core.status).toBe("succeeded");
    });

    it("emits stripe-checkout:unknown-status from core when polled intent status is unrecognized", async () => {
      await core.requestIntent({ mode: "payment", hint: {} });
      const unknown: CustomEvent[] = [];
      core.addEventListener("stripe-checkout:unknown-status", (e) => unknown.push(e as CustomEvent));
      // Use a synthetic status that is guaranteed not to appear in Stripe's
      // documented PaymentIntent state machine so this test keeps verifying
      // the "truly unknown" path. Previously we used `requires_capture` here,
      // but that is now a documented manual-capture status and is mapped to
      // `"succeeded"` by `_reconcileFromIntentView`.
      provider.retrieveResult = {
        id: "pi_123",
        status: "some_future_stripe_status",
        mode: "payment",
      };

      await core.reportConfirmation({ intentId: "pi_123", outcome: "processing" });

      expect(core.status).toBe("processing");
      expect(unknown).toHaveLength(1);
      expect((unknown[0].detail as any).source).toBe("core");
      expect((unknown[0].detail as any).intentId).toBe("pi_123");
      expect((unknown[0].detail as any).mode).toBe("payment");
      expect((unknown[0].detail as any).status).toBe("some_future_stripe_status");
    });

    it("maps requires_capture (manual-capture flow) to succeeded, not unknown-status", async () => {
      // PaymentIntents created with `capture_method: "manual"` transition
      // to `requires_capture` after a successful authorization — the
      // browser-side user flow is complete, merchant captures later.
      // Previously this status fell to the default branch, firing
      // unknown-status and leaving the UI on `processing` forever.
      await core.requestIntent({ mode: "payment", hint: {} });
      const unknown: CustomEvent[] = [];
      core.addEventListener("stripe-checkout:unknown-status", (e) => unknown.push(e as CustomEvent));
      provider.retrieveResult = {
        id: "pi_123",
        status: "requires_capture",
        mode: "payment",
      };

      await core.reportConfirmation({ intentId: "pi_123", outcome: "processing" });

      expect(core.status).toBe("succeeded");
      expect(core.loading).toBe(false);
      expect(unknown).toHaveLength(0);
    });

    it("clears stale error on processing → succeeded poll path (fail-then-processing-then-succeed, regression)", async () => {
      // Same failure-then-success contract, but this time success
      // arrives through `_reconcileFromIntentView` (reportConfirmation
      // outcome=processing polls the provider and reconciles a
      // terminal succeeded view). Without clearing in the reconcile
      // branch, the direct and webhook succeeded paths are fixed but
      // this one still shows status=succeeded + error=card_declined.
      await core.requestIntent({ mode: "payment", hint: {} });
      await core.reportConfirmation({
        intentId: "pi_123",
        outcome: "failed",
        error: { code: "card_declined", message: "Declined." },
      });
      expect(core.error?.code).toBe("card_declined");

      // Provider poll resolves as succeeded → reconcile must clear error.
      provider.retrieveResult = {
        id: "pi_123",
        status: "succeeded",
        mode: "payment",
        paymentMethod: { id: "pm_retry", brand: "visa", last4: "9999" },
      };
      await core.reportConfirmation({ intentId: "pi_123", outcome: "processing" });
      expect(core.status).toBe("succeeded");
      expect(core.error).toBeNull();
    });

    it("clears stale error on succeeded (fail-then-succeed on same intent, regression)", async () => {
      // Real user flow: first confirm fails with card_declined, user
      // switches card on the same Elements mount and retries. The
      // second confirm's success MUST clear the prior decline — the
      // observable surface otherwise reads "succeeded" with a stale
      // card_declined error, which UI components render as "paid" +
      // "your card was declined" simultaneously.
      await core.requestIntent({ mode: "payment", hint: {} });
      await core.reportConfirmation({
        intentId: "pi_123",
        outcome: "failed",
        error: { code: "card_declined", message: "Your card was declined." },
      });
      expect(core.status).toBe("failed");
      expect(core.error?.code).toBe("card_declined");

      await core.reportConfirmation({
        intentId: "pi_123",
        outcome: "succeeded",
        paymentMethod: { id: "pm_retry", brand: "visa", last4: "9999" },
      });
      expect(core.status).toBe("succeeded");
      expect(core.error).toBeNull();
    });

    it("drops stale reports for a superseded intent", async () => {
      provider.nextPaymentIntentId = "pi_first";
      await core.requestIntent({ mode: "payment", hint: {} });
      // Supersede with a new intent id.
      provider.nextPaymentIntentId = "pi_second";
      await core.requestIntent({ mode: "payment", hint: {} });
      // A late report for the original intent — activeIntent has moved on.
      await core.reportConfirmation({
        intentId: "pi_first",
        outcome: "succeeded",
        paymentMethod: { id: "pm_stale", brand: "visa", last4: "0000" },
      });
      // The active intent (pi_second) is still collecting.
      expect(core.status).toBe("collecting");
      expect(core.intentId).toBe("pi_second");
    });
  });

  describe("cancelIntent", () => {
    beforeEach(() => {
      core.registerIntentBuilder(() => ({ mode: "payment", amount: 1000, currency: "usd" }));
    });

    it("cancels at the provider and returns to idle", async () => {
      await core.requestIntent({ mode: "payment", hint: {} });
      await core.cancelIntent("pi_123");
      expect(provider.cancelCalls).toContain("pi_123");
      expect(core.status).toBe("idle");
      expect(core.intentId).toBeNull();
    });

    it("rejects on id mismatch without calling the provider", async () => {
      await core.requestIntent({ mode: "payment", hint: {} });
      await expect(core.cancelIntent("pi_wrong")).rejects.toThrow(/mismatch/);
      expect(provider.cancelCalls).toHaveLength(0);
    });

    it("does not call provider for SetupIntent cancellation", async () => {
      const c = new StripeCore(provider);
      c.registerIntentBuilder(() => ({ mode: "setup" }));
      await c.requestIntent({ mode: "setup", hint: {} });
      await c.cancelIntent("seti_123");
      expect(provider.cancelCalls).toHaveLength(0);
      expect(provider.cancelSetupCalls).toHaveLength(0);
      expect(c.status).toBe("idle");
    });

    it("calls provider.cancelSetupIntent when cancelSetupIntents opt-in is enabled", async () => {
      const c = new StripeCore(provider, { cancelSetupIntents: true });
      c.registerIntentBuilder(() => ({ mode: "setup" }));
      await c.requestIntent({ mode: "setup", hint: {} });
      await c.cancelIntent("seti_123");
      expect(provider.cancelSetupCalls).toEqual(["seti_123"]);
      expect(c.status).toBe("idle");
      expect(c.intentId).toBeNull();
    });

    it("falls through to state-only reset when cancelSetupIntent is not implemented even with opt-in", async () => {
      (provider as any).cancelSetupIntent = undefined;
      const c = new StripeCore(provider as IStripeProvider, { cancelSetupIntents: true });
      c.registerIntentBuilder(() => ({ mode: "setup" }));
      await c.requestIntent({ mode: "setup", hint: {} });
      await c.cancelIntent("seti_123");
      expect(c.status).toBe("idle");
      expect(c.intentId).toBeNull();
    });

    it("preserves _activeIntent for setup mode when provider cancelSetupIntent fails", async () => {
      const c = new StripeCore(provider, { cancelSetupIntents: true });
      c.registerIntentBuilder(() => ({ mode: "setup" }));
      await c.requestIntent({ mode: "setup", hint: {} });
      const cancelErr = Object.assign(new Error("Connection to api.stripe.com lost."), {
        type: "StripeConnectionError",
      });
      let calls = 0;
      provider.cancelSetupIntent = async (id: string) => {
        calls++;
        provider.cancelSetupCalls.push(id);
        if (calls === 1) throw cancelErr;
      };

      await expect(c.cancelIntent("seti_123")).rejects.toThrow(/Connection to api\.stripe\.com/);
      expect(c.error?.message).toMatch(/Connection to api\.stripe\.com/);
      expect(c.intentId).toBe("seti_123");
      expect(c.status).toBe("collecting");

      await c.reportConfirmation({ intentId: "seti_123", outcome: "succeeded" });
      expect(c.status).toBe("succeeded");

      await c.cancelIntent("seti_123");
      expect(calls).toBe(2);
      expect(c.status).toBe("idle");
      expect(c.intentId).toBeNull();
      expect(c.error).toBeNull();
    });

    it("slow cancel does NOT clobber a newer session started during the await (regression: key-change race)", async () => {
      // Scenario: the Shell triggers `cancelIntent(pi_OLD)` on a
      // key-change, then lets auto-prepare run immediately. If the
      // cancel network call takes longer than the replacement
      // requestIntent, the old cancel's post-await state-clear would
      // wipe pi_NEW's intentId / amount / paymentMethod / status. The
      // generation-check after the await must bail in that case.
      await core.requestIntent({ mode: "payment", hint: {} }); // pi_123 active
      let releaseCancel!: () => void;
      provider.cancelPaymentIntent = (id: string) => {
        provider.cancelCalls.push(id);
        return new Promise<void>((resolve) => { releaseCancel = resolve; });
      };

      // Kick off cancel for pi_123 — it parks.
      const cancelPromise = core.cancelIntent("pi_123");
      // Start a replacement session BEFORE the cancel completes.
      provider.nextPaymentIntentId = "pi_NEW";
      await core.requestIntent({ mode: "payment", hint: {} });
      expect(core.intentId).toBe("pi_NEW");
      expect(core.status).toBe("collecting");
      expect(core.amount).toEqual({ value: 1000, currency: "usd" });

      // Let the stalled cancel resolve. Its post-await clear MUST NOT
      // wipe pi_NEW's state.
      releaseCancel();
      await cancelPromise;

      expect(core.intentId).toBe("pi_NEW");
      expect(core.status).toBe("collecting");
      expect(core.amount).toEqual({ value: 1000, currency: "usd" });
      // Stripe-side cancel did run for pi_123.
      expect(provider.cancelCalls).toContain("pi_123");
    });

    it("preserves _activeIntent when provider cancel fails so retry is still possible", async () => {
      await core.requestIntent({ mode: "payment", hint: {} });
      // stripe-node wraps transport failures as `StripeConnectionError` —
      // the sanitizer recognizes that shape and surfaces the message.
      // (A plain `new Error("network down")` would now collapse to the
      // generic "Payment failed." by design — see SPEC §9.3.)
      const cancelErr = Object.assign(new Error("Connection to api.stripe.com lost."), {
        type: "StripeConnectionError",
      });
      let calls = 0;
      provider.cancelPaymentIntent = async (id: string) => {
        calls++;
        provider.cancelCalls.push(id);
        if (calls === 1) throw cancelErr;
      };

      await expect(core.cancelIntent("pi_123")).rejects.toThrow(/Connection to api\.stripe\.com/);
      // The error must be surfaced, but state is otherwise intact — the
      // intent still exists at Stripe, so dropping ownership would make
      // subsequent reports/webhooks silently unroutable.
      expect(core.error?.message).toMatch(/Connection to api\.stripe\.com/);
      expect(core.intentId).toBe("pi_123");
      expect(core.status).toBe("collecting");

      // Late webhook for the same intent must still fold (ownership alive).
      provider.webhookEvent = {
        id: "evt_late",
        type: "payment_intent.succeeded",
        data: { object: { id: "pi_123" } },
        created: 0,
      };
      await core.handleWebhook("{}", "sig");
      expect(core.status).toBe("succeeded");

      // Caller can retry the cancel after the transient error clears.
      // (Even though the intent succeeded in this test, the point is that
      // `cancelIntent` is still callable — no ghost `_activeIntent = null`.)
      await core.cancelIntent("pi_123");
      expect(calls).toBe(2);
      expect(core.status).toBe("idle");
      expect(core.intentId).toBeNull();
      // The stale error from the failed first attempt must NOT leak into
      // the terminal idle state on successful retry.
      expect(core.error).toBeNull();
    });

    it("input-validation rejection messages are bounded against megabyte payloads (DoS-resistant diagnostic)", async () => {
      // Regression: `requestIntent` / `resumeIntent` / `cancelIntent`
      // raise messages used to embed `JSON.stringify(badPayload)`
      // verbatim. A wire-untrusted client could ship a megabyte-sized
      // object in `request.hint` and produce a megabyte-sized error
      // string that flooded the WebSocket frame echoing the throw, log
      // sinks, and any UI subscriber. The shared
      // `summarizeUntrustedValue` helper collapses every non-primitive
      // to `"[object]"` and trims strings to 32 chars + ellipsis.
      core.registerIntentBuilder(() => ({ mode: "payment", amount: 1000, currency: "usd" }));
      // Bypass the TS signature with an `as any` cast — exactly the
      // shape RemoteCoreProxy would forward verbatim from a tampered
      // browser.
      const huge = { evil: "X".repeat(1_000_000) };
      try {
        await core.requestIntent({ mode: huge as any, hint: {} });
        throw new Error("expected requestIntent to reject");
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        // Diagnostic must mention the failure but NOT inline the huge
        // payload — the `[object]` summary is intentionally shapeless.
        expect(msg).toMatch(/mode must be/);
        expect(msg).toMatch(/\[object\]/);
        // Bound the message under a comfortable cap — far below the
        // megabyte input size.
        expect(msg.length).toBeLessThan(256);
      }
      // String inputs are clipped to 32 chars + "...".
      try {
        await core.requestIntent({ mode: "Z".repeat(10_000) as any, hint: {} });
        throw new Error("expected requestIntent to reject");
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        expect(msg).toMatch(/mode must be/);
        // The summary should contain a 32-char prefix + ellipsis, NOT the
        // full 10k-char string.
        expect(msg.length).toBeLessThan(256);
        expect(msg).toContain("...");
      }
    });

    it("_setError takes a defensive copy on storage and dispatch (regression: caller mutation poison)", async () => {
      // Regression: `_setError` previously stored the caller-supplied
      // `err` reference verbatim. A caller that retained the original
      // reference (sanitized object from `_sanitizeError`, or a custom
      // provider's struct) and mutated it AFTER `_setError(err)` could
      // retroactively change observable state — and worse, the dedup
      // baseline used by the next `_setError` call. The fix copies on
      // the way in and out, symmetric with `_setAmount` /
      // `_setPaymentMethod`. Pin both ends here.
      core.registerIntentBuilder(() => ({ mode: "payment", amount: 1000, currency: "usd" }));
      await core.requestIntent({ mode: "payment", hint: {} });
      // Trigger an error fold via webhook so `_setError` lands.
      provider.webhookEvent = {
        id: "evt_pin",
        type: "payment_intent.payment_failed",
        data: {
          object: {
            id: "pi_123",
            // Include `type: "card_error"` so the Core's `_sanitizeError`
            // allowlist forwards `message` verbatim rather than collapsing
            // to "Payment failed." — see SPEC §9.3.
            last_payment_error: { code: "card_declined", message: "Declined.", type: "card_error" },
          },
        },
        created: 0,
      };
      await core.handleWebhook("{}", "sig");
      const errSnapshot = core.error;
      expect(errSnapshot?.message).toBe("Declined.");
      // Mutate the GETTER's return value. Without the defensive
      // read-side copy, this would poison `_error.message` directly.
      (errSnapshot as any).message = "POISONED";
      // Read again — the stored slot must still report the original.
      expect(core.error?.message).toBe("Declined.");
    });

    it("cancel error during a supersede does NOT taint the newer session's state", async () => {
      // Regression for the supersede-during-cancel-failure race
      // ([src/core/StripeCore.ts:1087-1090]): `cancelIntent` rejects after a
      // newer `requestIntent` has bumped `_generation` and rebuilt
      // `_activeIntent`. The cancel's catch must NOT call `_setError` on
      // the new session — the user-visible truth is the active new
      // session, not the dead pi_OLD's cancel failure.
      await core.requestIntent({ mode: "payment", hint: {} }); // pi_123 active
      let releaseCancel!: (e: Error) => void;
      provider.cancelPaymentIntent = (id: string) => {
        provider.cancelCalls.push(id);
        return new Promise<void>((_resolve, reject) => {
          releaseCancel = (err: Error) => reject(err);
        });
      };

      // Kick off cancel for pi_123 — it parks.
      const cancelPromise = core.cancelIntent("pi_123");
      // Start a replacement session BEFORE the cancel fails.
      provider.nextPaymentIntentId = "pi_NEW";
      // Restore the default no-throw cancel implementation for any future
      // supersede cleanup (Core's superseded-mid-flight code path may
      // call cancelPaymentIntent again on the orphan).
      provider.cancelPaymentIntent = async (id: string) => { provider.cancelCalls.push(id); };
      await core.requestIntent({ mode: "payment", hint: {} });
      expect(core.intentId).toBe("pi_NEW");
      expect(core.error).toBeNull();

      // Let the stalled cancel REJECT.
      const cancelErr = Object.assign(new Error("Connection to api.stripe.com lost."), {
        type: "StripeConnectionError",
      });
      releaseCancel(cancelErr);
      // The cancel call itself still rejects (and the rejection is
      // sanitized to a wire-safe shape).
      await expect(cancelPromise).rejects.toThrow();

      // Critical assertion: the new session's state is NOT clobbered by
      // the failed cancel's error path.
      expect(core.intentId).toBe("pi_NEW");
      expect(core.status).toBe("collecting");
      expect(core.error).toBeNull();
    });
  });

  describe("handleWebhook", () => {
    beforeEach(() => {
      core.registerIntentBuilder(() => ({ mode: "payment", amount: 1000, currency: "usd" }));
    });

    it("requires webhookSecret to be configured", async () => {
      const c = new StripeCore(provider);
      await expect(c.handleWebhook("{}", "sig")).rejects.toThrow(/webhookSecret/);
    });

    it("constructor rejects empty-string webhookSecret loudly (regression: misleading diagnostic)", () => {
      // Regression: `webhookSecret: ""` used to be silently stored as
      // `_webhookSecret = ""`, then `handleWebhook` would surface a
      // misleading "constructed without webhookSecret" diagnostic even
      // though the constructor DID receive a value (just an empty
      // string). Reject loudly at construction so the diagnostic points
      // at the misconfiguration's source. Also covers the `0 as any` /
      // non-string-typed false-y leakage from JS callers.
      expect(() => new StripeCore(provider, { webhookSecret: "" })).toThrow(/non-empty/);
      expect(() => new StripeCore(provider, { webhookSecret: 0 as any })).toThrow(/must be a string/);
      expect(() => new StripeCore(provider, { webhookSecret: null as any })).toThrow(/must be a string/);
      // Omitting the option entirely remains valid.
      expect(() => new StripeCore(provider)).not.toThrow();
    });

    it("propagates signature verification errors", async () => {
      provider.webhookError = new Error("bad signature");
      await expect(core.handleWebhook("{}", "sig")).rejects.toThrow(/bad signature/);
      // Error must NOT be folded into observable state — a forged payload
      // should not mutate UI state.
      expect(core.error).toBeNull();
    });

    it("accepts Buffer rawBody (express.raw middleware shape)", async () => {
      // Express's `express.raw({ type: "application/json" })` hands
      // `req.body` as a Buffer. Stripe-node's `constructEvent` accepts
      // Buffer natively; the Core must forward verbatim without forcing
      // callers to `.toString("utf8")` first.
      const seen: unknown[] = [];
      provider.verifyWebhook = (body: any, _h: string, _s: string) => {
        seen.push(body);
        return { id: "evt_buf", type: "x.y", data: { object: {} }, created: 1 };
      };
      const buf = Buffer.from('{"id":"evt_buf"}', "utf8");
      await core.handleWebhook(buf, "sig");
      expect(seen).toEqual([buf]);
    });

    it("accepts Uint8Array rawBody", async () => {
      const seen: unknown[] = [];
      provider.verifyWebhook = (body: any) => {
        seen.push(body);
        return { id: "evt_u8", type: "x.y", data: { object: {} }, created: 1 };
      };
      const u8 = new TextEncoder().encode('{"id":"evt_u8"}');
      await core.handleWebhook(u8, "sig");
      expect(seen).toEqual([u8]);
    });

    it("rejects rawBody that is neither string, Buffer, nor Uint8Array", async () => {
      await expect(core.handleWebhook({ body: "{}" } as unknown as string, "sig"))
        .rejects.toThrow(/rawBody/);
      await expect(core.handleWebhook(null as unknown as string, "sig"))
        .rejects.toThrow(/rawBody/);
    });

    it("rejects signatureHeader that is not a non-empty string (array / undefined)", async () => {
      // Node's `req.headers` types string headers as
      // `string | string[] | undefined`. An array shape typically means
      // the header was delivered multiple times; treating the first
      // element as canonical would be a forgery-friendly default, so
      // the Core rejects loudly instead.
      await expect(core.handleWebhook("{}", ["sig1", "sig2"] as unknown as string))
        .rejects.toThrow(/signatureHeader/);
      await expect(core.handleWebhook("{}", undefined as unknown as string))
        .rejects.toThrow(/signatureHeader/);
      await expect(core.handleWebhook("{}", ""))
        .rejects.toThrow(/signatureHeader/);
    });

    describe("a verifyWebhook result that is not a well-formed event (regression)", () => {
      // A custom provider's `verifyWebhook` returning a broken event made
      // handleWebhook throw a raw TypeError (`event.id` of null,
      // `event.type.startsWith` of a non-string) or silently accept an event
      // the handlers cannot read. The Core now checks the shape right after
      // signature verification and rejects with a fixed, sanitized
      // `[@csbc-dev/stripe]` error — the same policy as the retrieve-view
      // guard. `LEAK` marks provider values that must never be echoed.
      const valid = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
        id: "evt_retry",
        type: "payment_intent.succeeded",
        data: { object: { id: "pi_123" } },
        created: 1,
        ...over,
      });
      const withoutKey = (key: string): Record<string, unknown> => {
        const event = valid();
        delete event[key];
        return event;
      };
      const cases: [string, unknown, RegExp][] = [
        ["null", null, /not an event object \(null\)/],
        ["undefined", undefined, /not an event object \(undefined\)/],
        ["a string", "evt_LEAK", /not an event object \(string\)/],
        ["a number", 42, /not an event object \(number\)/],
        ["an array", [valid({ id: "evt_LEAK" })], /not an event object \(array\)/],
        ["no type", withoutKey("type"), /type is not a non-empty string \(undefined\)/],
        ["a numeric type", valid({ type: 42 }), /type is not a non-empty string \(number\)/],
        ["an object type", valid({ type: { name: "LEAK" } }), /type is not a non-empty string \(object\)/],
        ["an empty type", valid({ type: "" }), /type is not a non-empty string \(empty string\)/],
        ["no data", withoutKey("data"), /data is not an object \(undefined\)/],
        ["null data", valid({ data: null }), /data is not an object \(null\)/],
        ["string data", valid({ data: "LEAK" }), /data is not an object \(string\)/],
        ["no data.object", valid({ data: {} }), /data\.object is not an object \(undefined\)/],
        ["null data.object", valid({ data: { object: null } }), /data\.object is not an object \(null\)/],
        ["string data.object", valid({ data: { object: "pi_LEAK" } }), /data\.object is not an object \(string\)/],
        ["array data.object", valid({ data: { object: [{ id: "pi_123" }] } }), /data\.object is not an object \(array\)/],
      ];

      it.each(cases)("%s: rejected with a sanitized error, after signature verification, touching nothing", async (_label, broken, reason) => {
        await core.requestIntent({ mode: "payment", hint: {} });
        expect(core.status).toBe("collecting");
        let handled = 0;
        core.registerWebhookHandler("payment_intent.succeeded", () => { handled++; });
        const dispatched: string[] = [];
        for (const type of [
          "stripe-checkout:status-changed", "stripe-checkout:loading-changed", "stripe-checkout:error",
          "stripe-checkout:paymentMethod-changed", "stripe-checkout:webhook-deduped",
          "stripe-checkout:webhook-warning", "stripe-checkout:unknown-status",
        ]) {
          core.addEventListener(type, () => dispatched.push(type));
        }
        const verifyCalls: unknown[][] = [];
        provider.verifyWebhook = ((...args: unknown[]) => {
          verifyCalls.push(args);
          return broken;
        }) as unknown as FakeProvider["verifyWebhook"];

        const err = await core.handleWebhook("raw", "sig").then(() => null, (e: unknown) => e);

        // Signature verification ran, with the configured secret.
        expect(verifyCalls).toEqual([["raw", "sig", "whsec_test"]]);
        // A sanitized Core error, not a raw TypeError, naming only the field
        // and the value's type.
        expect(err).toBeInstanceOf(Error);
        expect(err).not.toBeInstanceOf(TypeError);
        const message = (err as Error).message;
        expect(message).toMatch(/^\[@csbc-dev\/stripe\] provider\.verifyWebhook did not return a valid event: /);
        expect(message).toMatch(reason);
        expect(message).not.toContain("LEAK");
        expect((err as { code?: unknown }).code).toBeUndefined();
        // Nothing was folded, dispatched, or handed to a handler.
        expect(core.status).toBe("collecting");
        expect(core.error).toBeNull();
        expect(handled).toBe(0);
        expect(dispatched).toEqual([]);

        // The event never entered the dedup window: once the provider is
        // fixed, Stripe's retry of the same event id goes through.
        provider.verifyWebhook = () => valid() as unknown as StripeEvent;
        await core.handleWebhook("raw", "sig");
        expect(handled).toBe(1);
        expect(core.status).toBe("succeeded");
      });
    });

    it("folds payment_intent.succeeded into status when id matches", async () => {
      await core.requestIntent({ mode: "payment", hint: {} });
      provider.webhookEvent = {
        id: "evt_1",
        type: "payment_intent.succeeded",
        data: { object: { id: "pi_123" } },
        created: 0,
      };
      await core.handleWebhook("{}", "sig");
      expect(core.status).toBe("succeeded");
    });

    it("late requires_action / payment_failed / processing does NOT demote a succeeded session (regression: terminal-state guard)", async () => {
      // Regression: webhook ordering / serialization per-intent is the
      // app's responsibility per SPEC §6.2, but parallel HTTP route
      // workers and Stripe's at-least-once delivery can cause
      // out-of-order arrival. Once observable status reaches
      // "succeeded", a delayed `requires_action` / `payment_failed` /
      // `processing` / `canceled` for the SAME intent would otherwise
      // silently demote the surface — flipping a confirmed payment
      // back to a non-terminal state and (worse) re-showing 3DS
      // challenges or "card declined" messages on a successful flow.
      // The fix locks succeeded as terminal-authoritative against
      // these four event types in `_foldWebhookIntoState`.
      await core.requestIntent({ mode: "payment", hint: {} });
      // Land succeeded first.
      provider.webhookEvent = {
        id: "evt_terminal_1",
        type: "payment_intent.succeeded",
        data: { object: { id: "pi_123" } },
        created: 0,
      };
      await core.handleWebhook("{}", "sig");
      expect(core.status).toBe("succeeded");

      // Now deliver an OUT-OF-ORDER `requires_action` for the same
      // intent. The fold MUST refuse to demote.
      provider.webhookEvent = {
        id: "evt_terminal_2",
        type: "payment_intent.requires_action",
        data: { object: { id: "pi_123" } },
        created: 0,
      };
      await core.handleWebhook("{}", "sig");
      expect(core.status).toBe("succeeded");

      // Same for `payment_failed`.
      provider.webhookEvent = {
        id: "evt_terminal_3",
        type: "payment_intent.payment_failed",
        data: { object: { id: "pi_123", last_payment_error: { code: "card_declined", message: "Declined.", type: "card_error" } } },
        created: 0,
      };
      await core.handleWebhook("{}", "sig");
      expect(core.status).toBe("succeeded");
      // The succeeded branch cleared error to null; the demotion-
      // guarded payment_failed must NOT have stamped a "declined"
      // error onto observable state.
      expect(core.error).toBeNull();

      // Same for `processing`.
      provider.webhookEvent = {
        id: "evt_terminal_4",
        type: "payment_intent.processing",
        data: { object: { id: "pi_123" } },
        created: 0,
      };
      await core.handleWebhook("{}", "sig");
      expect(core.status).toBe("succeeded");
      expect(core.loading).toBe(false);

      // Same for `canceled`.
      provider.webhookEvent = {
        id: "evt_terminal_5",
        type: "payment_intent.canceled",
        data: { object: { id: "pi_123" } },
        created: 0,
      };
      await core.handleWebhook("{}", "sig");
      expect(core.status).toBe("succeeded");
    });

    it("webhook succeeded clears stale error from a prior failed attempt (regression)", async () => {
      // Webhook-driven success path: pi_123 has a retained error from
      // an earlier failed confirm (stored in observable `error`). A
      // subsequent `payment_intent.succeeded` webhook arrives. The
      // observable surface must end in a clean succeeded state — error
      // cleared — or UIs will simultaneously show "paid" and "your
      // card was declined".
      await core.requestIntent({ mode: "payment", hint: {} });
      await core.reportConfirmation({
        intentId: "pi_123",
        outcome: "failed",
        error: { code: "card_declined", message: "Your card was declined." },
      });
      expect(core.error?.code).toBe("card_declined");

      provider.webhookEvent = {
        id: "evt_succ",
        type: "payment_intent.succeeded",
        data: { object: { id: "pi_123" } },
        created: 0,
      };
      await core.handleWebhook("{}", "sig");
      expect(core.status).toBe("succeeded");
      expect(core.error).toBeNull();
    });

    it("clears loading on payment_intent.requires_action webhook (regression: stuck spinner)", async () => {
      // Start with a processing session (loading=true). A
      // requires_action webhook must hand control back to the user —
      // mirror reportConfirmation's requires_action branch which
      // clears loading, so the UI can surface the 3DS / bank challenge
      // instead of showing an indefinite spinner.
      await core.requestIntent({ mode: "payment", hint: {} });
      // Keep the provider's retrieve returning "processing" so
      // reportConfirmation's poll does not short-circuit to succeeded.
      provider.retrieveResult = { id: "pi_123", status: "processing", mode: "payment" };
      await core.reportConfirmation({ intentId: "pi_123", outcome: "processing" });
      expect(core.status).toBe("processing");
      expect(core.loading).toBe(true);

      provider.webhookEvent = {
        id: "evt_ra",
        type: "payment_intent.requires_action",
        data: { object: { id: "pi_123" } },
        created: 0,
      };
      await core.handleWebhook("{}", "sig");
      expect(core.status).toBe("requires_action");
      expect(core.loading).toBe(false);
    });

    it("sets loading=true on payment_intent.processing webhook (contract symmetry)", async () => {
      // Inverse of the requires_action case. A processing webhook
      // after a collecting/idle session must ALSO raise loading so
      // UIs wired on `loading` show the spinner for the processing
      // window, matching reportConfirmation's processing branch.
      await core.requestIntent({ mode: "payment", hint: {} });
      expect(core.loading).toBe(false); // collecting
      provider.webhookEvent = {
        id: "evt_proc",
        type: "payment_intent.processing",
        data: { object: { id: "pi_123" } },
        created: 0,
      };
      await core.handleWebhook("{}", "sig");
      expect(core.status).toBe("processing");
      expect(core.loading).toBe(true);
    });

    it("surfaces last_payment_error on payment_intent.canceled webhook (regression: silent failed)", async () => {
      // Stripe's canceled PaymentIntent retains `last_payment_error`
      // when cancellation followed a failed attempt. The Core must
      // surface it so UIs can show *why*, not just "failed".
      await core.requestIntent({ mode: "payment", hint: {} });
      provider.webhookEvent = {
        id: "evt_cancel_err",
        type: "payment_intent.canceled",
        data: {
          object: {
            id: "pi_123",
            last_payment_error: {
              code: "card_declined",
              decline_code: "insufficient_funds",
              type: "card_error",
              message: "Your card has insufficient funds.",
            },
          },
        },
        created: 0,
      };
      await core.handleWebhook("{}", "sig");
      expect(core.status).toBe("failed");
      expect(core.error?.code).toBe("card_declined");
      expect(core.error?.declineCode).toBe("insufficient_funds");
      expect(core.error?.message).toMatch(/insufficient funds/);
    });

    it("surfaces last_setup_error on setup_intent.canceled webhook (regression)", async () => {
      const c = new StripeCore(provider, { webhookSecret: "whsec_test" });
      c.registerIntentBuilder(() => ({ mode: "setup" }));
      await c.requestIntent({ mode: "setup", hint: {} });
      provider.webhookEvent = {
        id: "evt_setup_cancel_err",
        type: "setup_intent.canceled",
        data: {
          object: {
            id: "seti_123",
            last_setup_error: {
              code: "setup_intent_authentication_failure",
              type: "invalid_request_error",
              message: "Mandate authentication failed.",
            },
          },
        },
        created: 0,
      };
      await c.handleWebhook("{}", "sig");
      expect(c.status).toBe("failed");
      expect(c.error?.code).toBe("setup_intent_authentication_failure");
      expect(c.error?.message).toMatch(/authentication failed/);
    });

    it("folds setup_intent.processing symmetrically with payment_intent.processing (regression)", async () => {
      // Stripe emits `setup_intent.processing` for SetupIntents whose
      // payment methods require async verification (ACH, SEPA
      // mandates, etc). The webhook fold must drive the same state
      // transition as the payment-mode event — otherwise a setup flow
      // that enters processing stays pinned to `collecting` and the
      // UI never shows the bridging spinner.
      const c = new StripeCore(provider, { webhookSecret: "whsec_test" });
      c.registerIntentBuilder(() => ({ mode: "setup" }));
      await c.requestIntent({ mode: "setup", hint: {} });
      expect(c.status).toBe("collecting");
      expect(c.loading).toBe(false);

      provider.webhookEvent = {
        id: "evt_setup_proc",
        type: "setup_intent.processing",
        data: { object: { id: "seti_123" } },
        created: 0,
      };
      await c.handleWebhook("{}", "sig");
      expect(c.status).toBe("processing");
      expect(c.loading).toBe(true);
    });

    it("does NOT fold events for a different intent id", async () => {
      await core.requestIntent({ mode: "payment", hint: {} });
      provider.webhookEvent = {
        id: "evt_1",
        type: "payment_intent.succeeded",
        data: { object: { id: "pi_OTHER" } },
        created: 0,
      };
      await core.handleWebhook("{}", "sig");
      expect(core.status).toBe("collecting");
    });

    it("invokes registered handlers in order", async () => {
      const order: string[] = [];
      core.registerWebhookHandler("payment_intent.succeeded", () => { order.push("a"); });
      core.registerWebhookHandler("payment_intent.succeeded", () => { order.push("b"); });
      provider.webhookEvent = {
        id: "evt_1",
        type: "payment_intent.succeeded",
        data: { object: { id: "pi_xx" } },
        created: 0,
      };
      await core.handleWebhook("{}", "sig");
      expect(order).toEqual(["a", "b"]);
    });

    it("handler that unregisters itself mid-dispatch does NOT skip the next handler (regression: iteration snapshot)", async () => {
      // Regression: handlers were dispatched via `for-of` over the live
      // backing array. A handler that called its own returned
      // `unregister()` splice'd the entry out, shifting every
      // subsequent entry down by one index — the iterator then
      // advanced past the next entry, skipping it. The fix snapshots
      // the array with `[...rawHandlers]` before iteration so
      // registration mutations apply only to the NEXT event.
      const order: string[] = [];
      let unregisterA!: () => void;
      unregisterA = core.registerWebhookHandler("payment_intent.succeeded", () => {
        order.push("a");
        unregisterA();
      });
      core.registerWebhookHandler("payment_intent.succeeded", () => { order.push("b"); });
      core.registerWebhookHandler("payment_intent.succeeded", () => { order.push("c"); });
      provider.webhookEvent = {
        id: "evt_unreg_mid",
        type: "payment_intent.succeeded",
        data: { object: { id: "pi_xx" } },
        created: 0,
      };
      await core.handleWebhook("{}", "sig");
      // All three must run on THIS event. Without the snapshot,
      // unregistering "a" would shift "b" down to the index "a"
      // occupied, the iterator would skip past it, and only ["a",
      // "c"] would fire.
      expect(order).toEqual(["a", "b", "c"]);
    });

    it("fatal handler aborts the chain", async () => {
      const order: string[] = [];
      core.registerWebhookHandler("payment_intent.succeeded", () => { order.push("a"); throw new Error("boom"); });
      core.registerWebhookHandler("payment_intent.succeeded", () => { order.push("b"); });
      provider.webhookEvent = {
        id: "evt_1",
        type: "payment_intent.succeeded",
        data: { object: { id: "pi_xx" } },
        created: 0,
      };
      await expect(core.handleWebhook("{}", "sig")).rejects.toThrow(/boom/);
      expect(order).toEqual(["a"]);
    });

    it("folds observable state before handlers; fatal throw still leaves folded status", async () => {
      core.registerIntentBuilder(() => ({ mode: "payment", amount: 1000, currency: "usd" }));
      await core.requestIntent({ mode: "payment", hint: {} });
      expect(core.status).toBe("collecting");

      core.registerWebhookHandler("payment_intent.succeeded", () => {
        throw new Error("boom");
      });
      provider.webhookEvent = {
        id: "evt_before_handler_fold",
        type: "payment_intent.succeeded",
        data: { object: { id: "pi_123" } },
        created: 0,
      };

      await expect(core.handleWebhook("{}", "sig")).rejects.toThrow(/boom/);
      expect(core.status).toBe("succeeded");
    });

    it("non-fatal handler continues chain and dispatches warning", async () => {
      const order: string[] = [];
      const warnings: CustomEvent[] = [];
      core.addEventListener("stripe-checkout:webhook-warning", (e) => warnings.push(e as CustomEvent));
      core.registerWebhookHandler("payment_intent.succeeded", () => { order.push("a"); throw new Error("boom"); }, { fatal: false });
      core.registerWebhookHandler("payment_intent.succeeded", () => { order.push("b"); });
      provider.webhookEvent = {
        id: "evt_1",
        type: "payment_intent.succeeded",
        data: { object: { id: "pi_xx" } },
        created: 0,
      };
      await core.handleWebhook("{}", "sig");
      expect(order).toEqual(["a", "b"]);
      expect(warnings).toHaveLength(1);
      expect((warnings[0].detail as any).error.message).toMatch(/boom/);
    });

    it("silently drops duplicate event.id and does not re-run handlers", async () => {
      const calls: string[] = [];
      core.registerWebhookHandler("payment_intent.succeeded", (ev) => {
        calls.push(ev.id);
      });

      provider.verifyWebhook = () => ({
        id: "evt_dup_1",
        type: "payment_intent.succeeded",
        data: { object: { id: "pi_1" } },
        created: 1,
      });

      await core.handleWebhook("raw", "sig");
      await core.handleWebhook("raw", "sig");

      expect(calls).toEqual(["evt_dup_1"]);
    });

    it("dispatches stripe-checkout:webhook-deduped on duplicate", async () => {
      let deduped: unknown = null;
      core.addEventListener("stripe-checkout:webhook-deduped", (e: Event) => {
        deduped = (e as CustomEvent).detail;
      });

      provider.verifyWebhook = () => ({
        id: "evt_dup_2",
        type: "x.y",
        data: { object: {} },
        created: 1,
      });

      await core.handleWebhook("raw", "sig");
      await core.handleWebhook("raw", "sig");

      expect(deduped).toEqual({ eventId: "evt_dup_2", type: "x.y" });
    });

    it("evicts the oldest id when capacity is exceeded", async () => {
      for (let i = 0; i < 1025; i++) {
        provider.verifyWebhook = () => ({
          id: `evt_${i}`,
          type: "x.y",
          data: { object: {} },
          created: i,
        });
        await core.handleWebhook("raw", "sig");
      }

      let calls = 0;
      core.registerWebhookHandler("x.y", () => { calls++; });
      provider.verifyWebhook = () => ({
        id: "evt_0",
        type: "x.y",
        data: { object: {} },
        created: 0,
      });
      await core.handleWebhook("raw", "sig");
      expect(calls).toBe(1);
    });

    it("does not add to dedup window when signature verification fails", async () => {
      provider.verifyWebhook = () => { throw new Error("bad signature"); };
      for (let i = 0; i < 10; i++) {
        await expect(core.handleWebhook("raw", "sig")).rejects.toThrow(/bad signature/);
      }

      let calls = 0;
      core.registerWebhookHandler("x.y", () => { calls++; });
      provider.verifyWebhook = () => ({
        id: "evt_valid",
        type: "x.y",
        data: { object: {} },
        created: 1,
      });
      await core.handleWebhook("raw", "sig");
      expect(calls).toBe(1);
    });

    it("evicts id when fatal handler throws, allowing Stripe retry", async () => {
      let attempts = 0;
      core.registerWebhookHandler("x.y", () => {
        attempts++;
        if (attempts === 1) throw new Error("transient DB lock");
      }, { fatal: true });

      provider.verifyWebhook = () => ({
        id: "evt_retry",
        type: "x.y",
        data: { object: {} },
        created: 1,
      });

      await expect(core.handleWebhook("raw", "sig")).rejects.toThrow(/transient DB lock/);
      await core.handleWebhook("raw", "sig");
      expect(attempts).toBe(2);
    });

    it("folds succeeded state before fatal throw, and Stripe retry keeps state idempotent", async () => {
      // Prepare an active intent so webhook folding is eligible.
      core.registerIntentBuilder(() => ({ mode: "payment", amount: 1200, currency: "usd" }));
      await core.requestIntent({ mode: "payment", hint: {} });
      const pmEvents: unknown[] = [];
      core.addEventListener("stripe-checkout:paymentMethod-changed", (e) => {
        pmEvents.push((e as CustomEvent).detail);
      });

      let attempts = 0;
      core.registerWebhookHandler("payment_intent.succeeded", () => {
        attempts++;
        if (attempts === 1) throw new Error("fulfillment db timeout");
      }, { fatal: true });

      provider.webhookEvent = {
        id: "evt_fold_then_fatal",
        type: "payment_intent.succeeded",
        created: 1,
        data: {
          object: {
            id: "pi_123",
            payment_method: {
              id: "pm_fold",
              card: { brand: "visa", last4: "4242" },
            },
          },
        },
      };

      // First delivery: fold runs first (UI moves to succeeded), then fatal
      // handler throws so the HTTP route can return 5xx and Stripe retries.
      await expect(core.handleWebhook("raw", "sig")).rejects.toThrow(/fulfillment db timeout/);
      expect(core.status).toBe("succeeded");
      expect(core.loading).toBe(false);
      expect(core.paymentMethod).toEqual({ id: "pm_fold", brand: "visa", last4: "4242" });

      // Retry delivery: fold is idempotent and handler now succeeds.
      await core.handleWebhook("raw", "sig");
      expect(attempts).toBe(2);
      expect(core.status).toBe("succeeded");
      expect(core.paymentMethod).toEqual({ id: "pm_fold", brand: "visa", last4: "4242" });
      expect(pmEvents).toHaveLength(1);
    });

    it("keeps dedup window on non-fatal throw (duplicate does not re-run handlers)", async () => {
      let attempts = 0;
      const warnings: CustomEvent[] = [];
      core.addEventListener("stripe-checkout:webhook-warning", (e) => warnings.push(e as CustomEvent));
      core.registerWebhookHandler("x.y", () => {
        attempts++;
        throw new Error("ancillary failure");
      }, { fatal: false });

      provider.verifyWebhook = () => ({
        id: "evt_nonfatal_dup",
        type: "x.y",
        data: { object: {} },
        created: 1,
      });

      await core.handleWebhook("raw", "sig");
      await core.handleWebhook("raw", "sig");

      expect(attempts).toBe(1);
      expect(warnings).toHaveLength(1);
    });

    it("bypasses dedup when event.id is empty or undefined", async () => {
      let calls = 0;
      core.registerWebhookHandler("x.y", () => { calls++; });

      provider.verifyWebhook = () => ({
        id: "",
        type: "x.y",
        data: { object: {} },
        created: 1,
      });
      await core.handleWebhook("raw", "sig");
      await core.handleWebhook("raw", "sig");

      provider.verifyWebhook = () => ({
        id: undefined,
        type: "x.y",
        data: { object: {} },
        created: 2,
      } as unknown as StripeEvent);
      await core.handleWebhook("raw", "sig");
      await core.handleWebhook("raw", "sig");

      expect(calls).toBe(4);
    });

    describe("only a non-blank string event.id is a dedup key (regression: the check was truthiness)", () => {
      // The contract (JSDoc, SPEC §6.2) says only a non-empty string id enters
      // the dedup window. The implementation checked `if (event.id)`, so a
      // custom provider's truthy non-string id (a number, an object, …) or a
      // whitespace-only id entered the window, and the redelivery that should
      // have run the handlers again was swallowed as a duplicate.

      function seenIds(c: StripeCore): Map<unknown, true> {
        return (c as unknown as { _seenWebhookIds: Map<unknown, true> })._seenWebhookIds;
      }

      it.each([
        ["a number", 42],
        ["zero", 0],
        ["an object", { id: "evt_in_an_object" }],
        ["an array", ["evt_in_an_array"]],
        ["true", true],
        ["null", null],
        ["an empty string", ""],
        ["a whitespace-only string", "   "],
        ["a tab / newline string", "\t\n"],
      ])("an id that is %s bypasses dedup: every delivery runs the handlers and nothing is recorded", async (_label, id) => {
        let calls = 0;
        const deduped: unknown[] = [];
        core.addEventListener("stripe-checkout:webhook-deduped", (e) => deduped.push((e as CustomEvent).detail));
        core.registerWebhookHandler("x.y", () => { calls++; });
        // Same value (same reference for the object / array) on every delivery.
        provider.verifyWebhook = () => ({
          id,
          type: "x.y",
          data: { object: {} },
          created: 1,
        } as unknown as StripeEvent);

        await core.handleWebhook("raw", "sig");
        await core.handleWebhook("raw", "sig");
        await core.handleWebhook("raw", "sig");

        expect(calls).toBe(3);
        expect(deduped).toEqual([]);
        expect(seenIds(core).size).toBe(0);
      });

      it("a non-string id is neither recorded nor evicted around a fatal handler throw", async () => {
        // A recorded string id that must survive untouched.
        provider.verifyWebhook = () => ({ id: "evt_kept", type: "other.type", data: { object: {} }, created: 1 });
        await core.handleWebhook("raw", "sig");

        let attempts = 0;
        core.registerWebhookHandler("x.y", () => {
          attempts++;
          if (attempts === 1) throw new Error("transient DB lock");
        }, { fatal: true });
        provider.verifyWebhook = () => ({ id: 7, type: "x.y", data: { object: {} }, created: 2 } as unknown as StripeEvent);

        await expect(core.handleWebhook("raw", "sig")).rejects.toThrow(/transient DB lock/);
        await core.handleWebhook("raw", "sig");
        await core.handleWebhook("raw", "sig");

        expect(attempts).toBe(3);
        expect([...seenIds(core).keys()]).toEqual(["evt_kept"]);
      });

      it("a non-blank string id is still deduped, as delivered (not trimmed)", async () => {
        const calls: unknown[] = [];
        const deduped: unknown[] = [];
        core.addEventListener("stripe-checkout:webhook-deduped", (e) => deduped.push((e as CustomEvent).detail));
        core.registerWebhookHandler("x.y", (ev) => { calls.push(ev.id); });
        const deliver = async (id: unknown) => {
          provider.verifyWebhook = () => ({ id, type: "x.y", data: { object: {} }, created: 1 } as unknown as StripeEvent);
          await core.handleWebhook("raw", "sig");
        };

        await deliver("evt_a");
        await deliver(42);        // bypasses dedup; does not disturb evt_a's entry
        await deliver("evt_a");   // duplicate
        await deliver(" evt_a "); // a different (non-blank) string key
        await deliver(" evt_a "); // duplicate of that key

        expect(calls).toEqual(["evt_a", 42, " evt_a "]);
        expect(deduped).toEqual([
          { eventId: "evt_a", type: "x.y" },
          { eventId: " evt_a ", type: "x.y" },
        ]);
        expect([...seenIds(core).keys()]).toEqual(["evt_a", " evt_a "]);
      });

      it("ids that bypass dedup take no slot, so they never evict a recorded string id", async () => {
        const small = new StripeCore(provider, { webhookSecret: "whsec_test", webhookDedupCapacity: 2 });
        try {
          let calls = 0;
          small.registerWebhookHandler("x.y", () => { calls++; });
          const deliver = async (id: unknown) => {
            provider.verifyWebhook = () => ({ id, type: "x.y", data: { object: {} }, created: 1 } as unknown as StripeEvent);
            await small.handleWebhook("raw", "sig");
          };

          await deliver("evt_1");
          await deliver("evt_2");
          for (const id of [1, 2, 3, { n: 4 }, "  "]) await deliver(id);
          expect(calls).toBe(7);

          // Both string ids are still in the window: their redeliveries are deduped.
          await deliver("evt_1");
          await deliver("evt_2");
          expect(calls).toBe(7);
          expect([...seenIds(small).keys()]).toEqual(["evt_1", "evt_2"]);
        } finally {
          small.dispose();
        }
      });
    });

    // Helpers for the in-flight and dispose-mid-processing tests below.
    type Internals = {
      _seenWebhookIds: Map<string, true>;
      _inflightWebhooks: Map<string, Promise<void>>;
      _inflightWebhookWaiters: Set<() => void>;
    };
    const internals = (c: StripeCore): Internals => c as unknown as Internals;

    const DISPOSED = "[@csbc-dev/stripe] StripeCore has been disposed.";

    /** A handler whose every call parks until the test settles it. */
    function parkedHandler() {
      const calls: { resolve: () => void; reject: (e: unknown) => void }[] = [];
      const handler = () => new Promise<void>((resolve, reject) => { calls.push({ resolve, reject }); });
      return { handler, calls };
    }

    /** Observes whether a promise has settled without awaiting it. */
    function track(promise: Promise<void>) {
      const state = { promise, settled: false };
      promise.then(() => { state.settled = true; }, () => { state.settled = true; });
      return state;
    }

    const flush = () => new Promise<void>((r) => setTimeout(r, 0));

    function deliver(id: unknown, type = "x.y"): void {
      provider.verifyWebhook = () => ({ id, type, data: { object: {} }, created: 1 } as unknown as StripeEvent);
    }

    function collectDeduped(c: StripeCore): unknown[] {
      const deduped: unknown[] = [];
      c.addEventListener("stripe-checkout:webhook-deduped", (e) => deduped.push((e as CustomEvent).detail));
      return deduped;
    }

    describe("a duplicate that arrives while the first delivery is still running waits for its outcome (regression: it was answered at once)", () => {
      // The dedup entry is recorded before the fold and the handlers run. A
      // delivery of the same id that reached the same process meanwhile (a
      // Stripe retry after a timeout, a resend from the dashboard) resolved
      // at once as a duplicate, so the route answered 200. If the first
      // delivery's fatal handler then threw, the id left the window, but
      // Stripe had its 2xx and stopped retrying: the event was lost. Now the
      // duplicate waits for the first delivery and settles with its outcome.

      it("first succeeds: the duplicate stays pending until then, resolves too, and runs neither the fold nor the handler", async () => {
        core.registerIntentBuilder(() => ({ mode: "payment", amount: 1000, currency: "usd" }));
        await core.requestIntent({ mode: "payment", hint: {} });
        const parked = parkedHandler();
        core.registerWebhookHandler("payment_intent.succeeded", parked.handler);
        const deduped = collectDeduped(core);
        // No payment_method on the event, so the fold calls retrieveIntent once per run.
        provider.webhookEvent = {
          id: "evt_inflight",
          type: "payment_intent.succeeded",
          created: 1,
          data: { object: { id: "pi_123", status: "succeeded" } },
        };

        const first = track(core.handleWebhook("raw", "sig"));
        await flush();
        expect(parked.calls).toHaveLength(1);
        const dup = track(core.handleWebhook("raw", "sig"));
        await flush();
        expect(dup.settled).toBe(false);
        expect(first.settled).toBe(false);
        expect(deduped).toEqual([]);
        expect(internals(core)._inflightWebhooks.size).toBe(1);

        parked.calls[0].resolve();
        await first.promise;
        await dup.promise;

        expect(parked.calls).toHaveLength(1);
        expect(provider.retrieveCalls).toHaveLength(1);
        expect(core.status).toBe("succeeded");
        expect(deduped).toEqual([{ eventId: "evt_inflight", type: "payment_intent.succeeded" }]);
        expect([...internals(core)._seenWebhookIds.keys()]).toEqual(["evt_inflight"]);
        expect(internals(core)._inflightWebhooks.size).toBe(0);
        expect(internals(core)._inflightWebhookWaiters.size).toBe(0);
      });

      it("first fails in a fatal handler: the duplicate rejects with the same error, the id leaves the window, and the retry is processed again", async () => {
        const parked = parkedHandler();
        core.registerWebhookHandler("x.y", parked.handler, { fatal: true });
        const deduped = collectDeduped(core);
        deliver("evt_inflight_fatal");

        const first = track(core.handleWebhook("raw", "sig"));
        await flush();
        const dup = track(core.handleWebhook("raw", "sig"));
        await flush();
        expect(dup.settled).toBe(false);

        const failure = new Error("transient DB lock");
        parked.calls[0].reject(failure);
        await expect(first.promise).rejects.toBe(failure);
        await expect(dup.promise).rejects.toBe(failure);

        expect(parked.calls).toHaveLength(1);
        expect(deduped).toEqual([]);
        expect(internals(core)._seenWebhookIds.has("evt_inflight_fatal")).toBe(false);
        expect(internals(core)._inflightWebhooks.size).toBe(0);
        expect(internals(core)._inflightWebhookWaiters.size).toBe(0);

        // Stripe retries both failed deliveries; the next one runs the handler again.
        const retry = core.handleWebhook("raw", "sig");
        await flush();
        expect(parked.calls).toHaveLength(2);
        parked.calls[1].resolve();
        await retry;
        expect(internals(core)._seenWebhookIds.has("evt_inflight_fatal")).toBe(true);
        expect(internals(core)._inflightWebhooks.size).toBe(0);
      });

      it("first fails in a non-fatal handler: both resolve, the warning fires once, and the id stays in the window", async () => {
        const parked = parkedHandler();
        core.registerWebhookHandler("x.y", parked.handler, { fatal: false });
        const deduped = collectDeduped(core);
        const warnings: unknown[] = [];
        core.addEventListener("stripe-checkout:webhook-warning", (e) => warnings.push((e as CustomEvent).detail));
        deliver("evt_inflight_nonfatal");

        const first = track(core.handleWebhook("raw", "sig"));
        await flush();
        const dup = track(core.handleWebhook("raw", "sig"));
        await flush();
        expect(dup.settled).toBe(false);

        parked.calls[0].reject(new Error("audit log down"));
        await first.promise;
        await dup.promise;

        expect(parked.calls).toHaveLength(1);
        expect(warnings).toHaveLength(1);
        expect(deduped).toEqual([{ eventId: "evt_inflight_nonfatal", type: "x.y" }]);
        expect(internals(core)._seenWebhookIds.has("evt_inflight_nonfatal")).toBe(true);
        expect(internals(core)._inflightWebhooks.size).toBe(0);
      });

      it.each([
        ["succeeds", true],
        ["fails in a fatal handler", false],
      ])("three duplicates in flight at once all settle like the first when it %s", async (_label, succeeds) => {
        const parked = parkedHandler();
        core.registerWebhookHandler("x.y", parked.handler);
        const deduped = collectDeduped(core);
        deliver("evt_inflight_many");

        const first = track(core.handleWebhook("raw", "sig"));
        await flush();
        const dups = [track(core.handleWebhook("raw", "sig")), track(core.handleWebhook("raw", "sig")), track(core.handleWebhook("raw", "sig"))];
        await flush();
        expect(dups.map((d) => d.settled)).toEqual([false, false, false]);
        expect(internals(core)._inflightWebhooks.size).toBe(1);
        expect(internals(core)._inflightWebhookWaiters.size).toBe(3);

        const failure = new Error("fulfillment db timeout");
        if (succeeds) parked.calls[0].resolve();
        else parked.calls[0].reject(failure);
        for (const d of [first, ...dups]) {
          if (succeeds) await expect(d.promise).resolves.toBeUndefined();
          else await expect(d.promise).rejects.toBe(failure);
        }

        expect(parked.calls).toHaveLength(1);
        expect(deduped).toHaveLength(succeeds ? 3 : 0);
        expect(internals(core)._seenWebhookIds.has("evt_inflight_many")).toBe(succeeds);
        expect(internals(core)._inflightWebhooks.size).toBe(0);
        expect(internals(core)._inflightWebhookWaiters.size).toBe(0);
      });

      it("after the first succeeded, a duplicate resolves at once, even while another event is still in flight", async () => {
        const parked = parkedHandler();
        core.registerWebhookHandler("x.y", parked.handler);
        const deduped = collectDeduped(core);

        deliver("evt_done");
        const done = core.handleWebhook("raw", "sig");
        await flush();
        parked.calls[0].resolve();
        await done;

        // A different id parks in its handler; it holds nothing up for evt_done.
        deliver("evt_other");
        const other = track(core.handleWebhook("raw", "sig"));
        await flush();
        expect(parked.calls).toHaveLength(2);

        deliver("evt_done");
        await core.handleWebhook("raw", "sig");
        expect(parked.calls).toHaveLength(2);
        expect(deduped).toEqual([{ eventId: "evt_done", type: "x.y" }]);
        expect(other.settled).toBe(false);

        parked.calls[1].resolve();
        await other.promise;
        expect(internals(core)._inflightWebhooks.size).toBe(0);
      });

      it("a duplicate is still signature- and shape-checked first: a failure there rejects at once without waiting", async () => {
        const parked = parkedHandler();
        core.registerWebhookHandler("x.y", parked.handler);
        deliver("evt_inflight_checked");
        const first = track(core.handleWebhook("raw", "sig"));
        await flush();

        const badSignature = Object.assign(new Error("No signatures found"), { type: "StripeSignatureVerificationError" });
        provider.verifyWebhook = () => { throw badSignature; };
        await expect(core.handleWebhook("raw", "sig")).rejects.toBe(badSignature);
        provider.verifyWebhook = () => ({ id: "evt_inflight_checked", type: "x.y", data: null, created: 1 } as unknown as StripeEvent);
        await expect(core.handleWebhook("raw", "sig")).rejects.toThrow(/did not return a valid event: data is not an object \(null\)/);

        expect(first.settled).toBe(false);
        expect(internals(core)._inflightWebhookWaiters.size).toBe(0);
        parked.calls[0].resolve();
        await first.promise;
        expect(parked.calls).toHaveLength(1);
        expect(internals(core)._inflightWebhooks.size).toBe(0);
      });

      it("dispose while duplicates wait: they reject with the disposed error at once, and so does the first delivery once its handler returns", async () => {
        const parked = parkedHandler();
        core.registerWebhookHandler("x.y", parked.handler);
        deliver("evt_inflight_dispose");

        const first = track(core.handleWebhook("raw", "sig"));
        await flush();
        const dups = [track(core.handleWebhook("raw", "sig")), track(core.handleWebhook("raw", "sig"))];
        await flush();
        expect(dups.map((d) => d.settled)).toEqual([false, false]);

        core.dispose();
        expect(internals(core)._inflightWebhooks.size).toBe(0);
        expect(internals(core)._inflightWebhookWaiters.size).toBe(0);
        // The first delivery's handler is still parked; the waiters do not wait for it.
        for (const d of dups) await expect(d.promise).rejects.toThrow(DISPOSED);
        expect(first.settled).toBe(false);

        // The handler succeeds, but the Core was disposed before it resumed:
        // the first delivery answers like its duplicates (500, Stripe retries).
        parked.calls[0].resolve();
        await expect(first.promise).rejects.toThrow(DISPOSED);
        expect(parked.calls).toHaveLength(1);
        expect(internals(core)._seenWebhookIds.size).toBe(0);
        expect(internals(core)._inflightWebhooks.size).toBe(0);
      });

      it("dispose, then the first delivery's fatal handler throws: both get the disposed error, not the throw", async () => {
        // A disposed Core cannot vouch for the event, so the answer is the
        // dispose even though the first delivery's handler ends in a throw.
        const parked = parkedHandler();
        core.registerWebhookHandler("x.y", parked.handler, { fatal: true });
        deliver("evt_inflight_dispose_fatal");
        const first = track(core.handleWebhook("raw", "sig"));
        await flush();
        const dup = track(core.handleWebhook("raw", "sig"));
        await flush();

        core.dispose();
        const failure = new Error("handler failed after dispose");
        parked.calls[0].reject(failure);
        await expect(first.promise).rejects.toThrow(DISPOSED);
        await expect(dup.promise).rejects.toThrow(DISPOSED);
        expect(internals(core)._seenWebhookIds.size).toBe(0);
        expect(internals(core)._inflightWebhooks.size).toBe(0);
        expect(internals(core)._inflightWebhookWaiters.size).toBe(0);
      });

      it.each([
        ["an empty string", ""],
        ["a whitespace-only string", "  "],
        ["a number", 42],
      ])("an id that is %s still bypasses dedup: concurrent deliveries run in parallel", async (_label, id) => {
        const parked = parkedHandler();
        core.registerWebhookHandler("x.y", parked.handler);
        deliver(id);

        const a = track(core.handleWebhook("raw", "sig"));
        const b = track(core.handleWebhook("raw", "sig"));
        await flush();
        expect(parked.calls).toHaveLength(2);
        expect(internals(core)._inflightWebhooks.size).toBe(0);

        parked.calls[1].resolve();
        await b.promise;
        expect(a.settled).toBe(false);
        parked.calls[0].resolve();
        await a.promise;
        expect(internals(core)._seenWebhookIds.size).toBe(0);
      });
    });

    describe("dispose while a delivery is being processed rejects it (regression: it resolved and skipped the remaining handlers)", () => {
      // `dispose()` during the fold or a handler used to end the handler
      // loop with a plain return: the delivery resolved, the route answered
      // 200, and Stripe stopped retrying an event whose remaining fatal
      // handlers never ran. Now the delivery rejects with the disposed error
      // once its current await returns (500, Stripe retries and another Core
      // or process handles the event), like the duplicates waiting on it.
      // The outcome is decided when the Core resumes after the last handler;
      // a dispose after that changes nothing.

      /** A handler that counts its calls and returns at once. */
      function countingHandler() {
        const counter = { calls: 0, handler: () => { counter.calls++; } };
        return counter;
      }

      function collectWarnings(c: StripeCore): unknown[] {
        const warnings: unknown[] = [];
        c.addEventListener("stripe-checkout:webhook-warning", (e) => warnings.push((e as CustomEvent).detail));
        return warnings;
      }

      function expectNothingLeft(c: StripeCore): void {
        expect(internals(c)._seenWebhookIds.size).toBe(0);
        expect(internals(c)._inflightWebhooks.size).toBe(0);
        expect(internals(c)._inflightWebhookWaiters.size).toBe(0);
      }

      it("during the fold's retrieve await: the delivery and its waiting duplicate reject, no handler runs, and the fold changes nothing", async () => {
        await core.requestIntent({ mode: "payment", hint: {} });
        let releaseRetrieve!: (v: StripeIntentView) => void;
        provider.retrieveIntent = () => new Promise<StripeIntentView>((resolve) => { releaseRetrieve = resolve; });
        const fatal = countingHandler();
        const nonFatal = countingHandler();
        core.registerWebhookHandler("payment_intent.succeeded", fatal.handler, { fatal: true });
        core.registerWebhookHandler("payment_intent.succeeded", nonFatal.handler, { fatal: false });
        // No payment_method on the event, so the fold awaits retrieveIntent.
        provider.webhookEvent = {
          id: "evt_dispose_fold",
          type: "payment_intent.succeeded",
          created: 1,
          data: { object: { id: "pi_123", status: "succeeded" } },
        };

        const first = track(core.handleWebhook("raw", "sig"));
        await flush();
        const dup = track(core.handleWebhook("raw", "sig"));
        await flush();
        expect(internals(core)._seenWebhookIds.has("evt_dispose_fold")).toBe(true);
        expect(internals(core)._inflightWebhooks.size).toBe(1);
        expect(internals(core)._inflightWebhookWaiters.size).toBe(1);

        core.dispose();
        await expect(dup.promise).rejects.toThrow(DISPOSED);
        expect(first.settled).toBe(false);

        releaseRetrieve({
          id: "pi_123",
          status: "succeeded",
          mode: "payment",
          paymentMethod: { id: "pm_late", brand: "visa", last4: "0001" },
        });
        await expect(first.promise).rejects.toThrow(DISPOSED);
        expect(fatal.calls).toBe(0);
        expect(nonFatal.calls).toBe(0);
        expect(core.status).toBe("collecting");
        expect(core.paymentMethod).toBeNull();
        expectNothingLeft(core);
      });

      it.each([
        ["returns", false],
        ["throws", true],
      ])("during a fatal handler's await (the handler then %s): the delivery and its waiting duplicate reject with the disposed error, and the remaining handlers do not run", async (_label, throws) => {
        const parked = parkedHandler();
        const laterFatal = countingHandler();
        const laterNonFatal = countingHandler();
        core.registerWebhookHandler("x.y", parked.handler, { fatal: true });
        core.registerWebhookHandler("x.y", laterFatal.handler, { fatal: true });
        core.registerWebhookHandler("x.y", laterNonFatal.handler, { fatal: false });
        const warnings = collectWarnings(core);
        deliver("evt_dispose_fatal");

        const first = track(core.handleWebhook("raw", "sig"));
        await flush();
        const dup = track(core.handleWebhook("raw", "sig"));
        await flush();
        expect(parked.calls).toHaveLength(1);

        core.dispose();
        await expect(dup.promise).rejects.toThrow(DISPOSED);
        expect(first.settled).toBe(false);

        if (throws) parked.calls[0].reject(new Error("fulfillment db down"));
        else parked.calls[0].resolve();
        await expect(first.promise).rejects.toThrow(DISPOSED);
        expect(parked.calls).toHaveLength(1);
        expect(laterFatal.calls).toBe(0);
        expect(laterNonFatal.calls).toBe(0);
        expect(warnings).toEqual([]);
        expectNothingLeft(core);
      });

      it.each([
        ["fatal", true],
        ["non-fatal", false],
      ])("the interrupted %s handler's own failure rides along as the disposed error's cause", async (_label, fatal) => {
        const parked = parkedHandler();
        core.registerWebhookHandler("x.y", parked.handler, { fatal });
        deliver("evt_dispose_cause");

        const first = track(core.handleWebhook("raw", "sig"));
        await flush();
        core.dispose();
        const handlerError = new Error("fulfillment db down");
        parked.calls[0].reject(handlerError);

        const error = await first.promise.catch((e: unknown) => e) as Error & { cause?: unknown };
        expect(error).toBeInstanceOf(Error);
        expect(error.message).toMatch(DISPOSED);
        expect(error.cause).toBe(handlerError);
        // Non-enumerable, like ES2022 `new Error(message, { cause })`.
        expect(Object.keys(error)).not.toContain("cause");
      });

      it("a handler that succeeds before the dispose is noticed leaves no cause", async () => {
        const parked = parkedHandler();
        core.registerWebhookHandler("x.y", parked.handler, { fatal: true });
        deliver("evt_dispose_no_cause");

        const first = track(core.handleWebhook("raw", "sig"));
        await flush();
        core.dispose();
        parked.calls[0].resolve();

        const error = await first.promise.catch((e: unknown) => e) as Error & { cause?: unknown };
        expect(error.message).toMatch(DISPOSED);
        expect("cause" in error).toBe(false);
      });
      it.each([
        ["returns", false],
        ["throws", true],
      ])("during a non-fatal handler's await (the handler then %s): the delivery and its waiting duplicate reject, no warning is dispatched, and the remaining handlers do not run", async (_label, throws) => {
        const parked = parkedHandler();
        const laterFatal = countingHandler();
        core.registerWebhookHandler("x.y", parked.handler, { fatal: false });
        core.registerWebhookHandler("x.y", laterFatal.handler, { fatal: true });
        const warnings = collectWarnings(core);
        deliver("evt_dispose_nonfatal");

        const first = track(core.handleWebhook("raw", "sig"));
        await flush();
        const dup = track(core.handleWebhook("raw", "sig"));
        await flush();

        core.dispose();
        await expect(dup.promise).rejects.toThrow(DISPOSED);
        expect(first.settled).toBe(false);

        if (throws) parked.calls[0].reject(new Error("audit log down"));
        else parked.calls[0].resolve();
        await expect(first.promise).rejects.toThrow(DISPOSED);
        expect(parked.calls).toHaveLength(1);
        expect(laterFatal.calls).toBe(0);
        expect(warnings).toEqual([]);
        expectNothingLeft(core);
      });

      it("a webhook-warning listener that disposes the Core: the delivery rejects before the next handler runs", async () => {
        core.registerWebhookHandler("x.y", () => { throw new Error("audit log down"); }, { fatal: false });
        const laterFatal = countingHandler();
        core.registerWebhookHandler("x.y", laterFatal.handler, { fatal: true });
        const warnings = collectWarnings(core);
        core.addEventListener("stripe-checkout:webhook-warning", () => core.dispose());
        deliver("evt_dispose_warning");

        await expect(core.handleWebhook("raw", "sig")).rejects.toThrow(DISPOSED);
        expect(warnings).toHaveLength(1);
        expect(laterFatal.calls).toBe(0);
        expectNothingLeft(core);
      });

      it("during the last handler's await, after the handler has returned but before the Core resumes: the delivery and its waiting duplicate still reject", async () => {
        // All handlers have done their work, but the outcome is not decided
        // until the Core resumes, and the duplicate was already rejected at
        // the dispose: the first delivery answers the same way.
        const parked = parkedHandler();
        core.registerWebhookHandler("x.y", parked.handler);
        deliver("evt_dispose_last");

        const first = track(core.handleWebhook("raw", "sig"));
        await flush();
        const dup = track(core.handleWebhook("raw", "sig"));
        await flush();

        parked.calls[0].resolve();
        core.dispose();
        await expect(first.promise).rejects.toThrow(DISPOSED);
        await expect(dup.promise).rejects.toThrow(DISPOSED);
        expect(parked.calls).toHaveLength(1);
        expectNothingLeft(core);
      });

      it.each([
        ["succeeded", true],
        ["failed in a fatal handler", false],
      ])("after the outcome is decided (the first delivery %s): a dispose before either promise settles changes nothing for the delivery or its waiting duplicate", async (_label, succeeds) => {
        const parked = parkedHandler();
        core.registerWebhookHandler("x.y", parked.handler, { fatal: true });
        const deduped = collectDeduped(core);
        deliver("evt_dispose_after");

        const first = track(core.handleWebhook("raw", "sig"));
        await flush();
        const dup = track(core.handleWebhook("raw", "sig"));
        await flush();

        // The Core's await on the handler resumes in the first microtask and
        // decides the outcome; dispose() runs in the next one, before either
        // promise has settled.
        const failure = new Error("fulfillment db down");
        if (succeeds) parked.calls[0].resolve();
        else parked.calls[0].reject(failure);
        let settledAtDispose: boolean[] = [];
        queueMicrotask(() => {
          settledAtDispose = [first.settled, dup.settled];
          core.dispose();
        });

        if (succeeds) {
          await expect(first.promise).resolves.toBeUndefined();
          await expect(dup.promise).resolves.toBeUndefined();
        } else {
          await expect(first.promise).rejects.toBe(failure);
          await expect(dup.promise).rejects.toBe(failure);
        }
        expect(settledAtDispose).toEqual([false, false]);
        expect(parked.calls).toHaveLength(1);
        // A disposed Core dispatches nothing, so the duplicate's
        // `webhook-deduped` is skipped even though it resolves.
        expect(deduped).toEqual([]);
        // dispose() cleared the window either way.
        expectNothingLeft(core);
      });

      it("an id that bypasses dedup is rejected the same way", async () => {
        const parked = parkedHandler();
        const laterFatal = countingHandler();
        core.registerWebhookHandler("x.y", parked.handler);
        core.registerWebhookHandler("x.y", laterFatal.handler);
        deliver("");

        const delivery = track(core.handleWebhook("raw", "sig"));
        await flush();
        core.dispose();
        parked.calls[0].resolve();
        await expect(delivery.promise).rejects.toThrow(DISPOSED);
        expect(laterFatal.calls).toBe(0);
        expectNothingLeft(core);
      });
    });

    it("cross-mode fold defense: setup_intent.* event with matching id does NOT flip a payment-mode active intent", async () => {
      // Stripe uses type-prefixed ids (`pi_` / `seti_`) so a colliding id
      // across modes is virtually impossible in practice, but the
      // `event.type` prefix check (`active.mode === "payment"` requires
      // `"payment_intent."` type) closes the theoretical window where a
      // custom IStripeProvider or a future Stripe change produces a
      // cross-shaped payload. Without this guard a `setup_intent.succeeded`
      // with a colliding id would flip a `mode="payment"` session to
      // succeeded.
      core.registerIntentBuilder(() => ({ mode: "payment", amount: 1000, currency: "usd" }));
      await core.requestIntent({ mode: "payment", hint: {} });
      expect(core.status).toBe("collecting");

      // Simulate a rogue setup_intent event whose object.id collides with
      // the active payment intent's id.
      provider.webhookEvent = {
        id: "evt_cross_mode",
        type: "setup_intent.succeeded",
        created: 1,
        data: {
          object: {
            id: "pi_123",  // colliding id
            status: "succeeded",
          },
        },
      };
      await core.handleWebhook("raw", "sig");

      // Must NOT have flipped to succeeded.
      expect(core.status).toBe("collecting");
    });
  });

  describe("dispose", () => {
    // `dispose()` gates every public command behind a `_disposed` flag and
    // null-outs secrets (see SPEC §9.2). These tests assert the six
    // externally observable invariants: command gating, idempotency,
    // handler clear, dedup reset, in-flight fold supersede, and the
    // webhook-secret null-out (indirectly via handleWebhook's
    // webhookSecret-required raise path).

    it("gates every public command with a _disposed raise", async () => {
      core.dispose();

      await expect(core.requestIntent({ mode: "payment", hint: {} })).rejects.toThrow(/disposed/);
      await expect(core.reportConfirmation({ intentId: "pi_x", outcome: "succeeded" })).rejects.toThrow(/disposed/);
      await expect(core.cancelIntent("pi_x")).rejects.toThrow(/disposed/);
      await expect(core.resumeIntent("pi_x", "payment", "cs_x")).rejects.toThrow(/disposed/);
      expect(() => core.reset()).toThrow(/disposed/);
      await expect(core.handleWebhook("{}", "sig")).rejects.toThrow(/disposed/);
      expect(() => core.registerIntentBuilder(() => ({ mode: "payment", amount: 1, currency: "usd" }))).toThrow(/disposed/);
      expect(() => core.registerWebhookHandler("payment_intent.succeeded", () => {})).toThrow(/disposed/);
      expect(() => core.registerResumeAuthorizer(() => true)).toThrow(/disposed/);
    });

    it("is idempotent — second dispose() is a no-op and does not throw", () => {
      core.dispose();
      expect(() => core.dispose()).not.toThrow();
    });

    it("clears registered webhook handlers so they no longer fire", async () => {
      let fired = 0;
      core.registerWebhookHandler("payment_intent.succeeded", () => { fired++; });
      core.dispose();

      // handleWebhook itself now raises, but even if we synthesize a call
      // through the (now-cleared) handler map there is nothing to fire.
      // The public surface assertion is that handleWebhook raises, and
      // structurally the handler map has been cleared.
      await expect(core.handleWebhook("{}", "sig")).rejects.toThrow(/disposed/);
      expect(fired).toBe(0);
    });

    it("resets the webhook dedup window", async () => {
      // Register a handler, fire an event to seed the dedup set, dispose,
      // then construct a FRESH core and verify the same event id is NOT
      // treated as already-seen. (The dedup set is per-instance; this
      // guards against a future refactor that moves dedup state to a
      // module-level singleton.)
      let calls = 0;
      core.registerWebhookHandler("payment_intent.succeeded", () => { calls++; });
      provider.webhookEvent = {
        id: "evt_dedup_after_dispose",
        type: "payment_intent.succeeded",
        created: 1,
        data: { object: { id: "pi_123", status: "succeeded" } },
      };
      await core.handleWebhook("raw", "sig");
      expect(calls).toBe(1);

      core.dispose();

      const fresh = new StripeCore(provider, { webhookSecret: "whsec_test" });
      fresh.registerWebhookHandler("payment_intent.succeeded", () => { calls++; });
      await fresh.handleWebhook("raw", "sig");
      // Fresh instance's dedup window is empty, so the same event id fires again.
      expect(calls).toBe(2);
      fresh.dispose();
    });

    it("null-outs webhookSecret so handleWebhook fails on the missing-secret path", async () => {
      // webhookSecret was non-null at construction (`whsec_test` above).
      // After dispose the public command gate fires first, so we cannot
      // directly observe the null — the test captures the invariant via
      // the dispose→ handleWebhook error path instead.
      core.dispose();
      await expect(core.handleWebhook("{}", "sig")).rejects.toThrow(/disposed/);
    });

    it("dispose during _foldWebhookIntoState's retrieve await drops the fold (regression: post-dispose dispatch race)", async () => {
      // Regression for the webhook-fold dispose race
      // ([src/core/StripeCore.ts:_foldWebhookIntoState]):
      // `handleWebhook` calls `_foldWebhookIntoState` which awaits
      // `provider.retrieveIntent`. If `dispose()` fires DURING that
      // await — e.g. a sibling handler in the same chain disposed
      // the Core — the post-await dispatch path would try to call
      // `_setStatus` / `_setPaymentMethod` on the now-released
      // target AND reach into a nulled `_provider`. The fix re-checks
      // `this._disposed` after the await and bails.
      core.registerIntentBuilder(() => ({ mode: "payment", amount: 1000, currency: "usd" }));
      await core.requestIntent({ mode: "payment", hint: {} });

      // Park provider.retrieveIntent.
      let releaseRetrieve!: (v: StripeIntentView) => void;
      provider.retrieveIntent = () => new Promise<StripeIntentView>((resolve) => {
        releaseRetrieve = resolve;
      });

      // Webhook event that triggers the succeeded-branch retrieve
      // fallback (paymentMethod absent, so the fold calls retrieve).
      provider.webhookEvent = {
        id: "evt_dispose_race",
        type: "payment_intent.succeeded",
        created: 1,
        data: { object: { id: "pi_123", status: "succeeded" } },
      };

      const handlePromise = core.handleWebhook("raw", "sig");
      // Let the synchronous prefix run until the fold's await blocks.
      await new Promise(r => setTimeout(r, 0));

      // Dispose mid-flight.
      core.dispose();

      // Resolve the retrieve. Without the dispose guard, the fold's
      // continuation would call `_setPaymentMethod(view.paymentMethod)`
      // on the released target. With the guard it short-circuits.
      releaseRetrieve({
        id: "pi_123",
        status: "succeeded",
        mode: "payment",
        paymentMethod: { id: "pm_late", brand: "visa", last4: "0001" },
      });
      // handleWebhook's own _disposed guard at entry ran before dispose; the
      // delivery rejects once the fold returns, so the route answers 500.
      await expect(handlePromise).rejects.toThrow(/StripeCore has been disposed/);

      // Critical: dispose drops _activeIntent, so the late paymentMethod
      // must NOT land on observable state. Reading post-dispose `error` /
      // `paymentMethod` / `status` goes through the standard getters
      // which still read the slot — the slot itself must remain null /
      // unaffected by the late retrieve.
      // (Direct slot probe — public getters keep returning the
      // disposed-state values.)
      expect(core.paymentMethod).toBeNull();
    });

    it("supersedes in-flight reportConfirmation via the _generation bump", async () => {
      // Start a reportConfirmation with `outcome: "processing"` that parks
      // on the provider's retrieveIntent await, then dispose mid-flight.
      // The post-await gen check must bail, and the pre-existing
      // processing status must not be overwritten by a stale reconcile.
      core.registerIntentBuilder(() => ({ mode: "payment", amount: 1000, currency: "usd" }));
      await core.requestIntent({ mode: "payment", hint: {} });

      let releaseRetrieve!: (v: StripeIntentView) => void;
      provider.retrieveIntent = () => new Promise<StripeIntentView>((resolve) => {
        releaseRetrieve = resolve;
      });

      const parked = core.reportConfirmation({ intentId: "pi_123", outcome: "processing" });
      // Let the sync prefix of reportConfirmation run (setStatus("processing"), setLoading(true))
      await new Promise(r => setTimeout(r, 0));

      core.dispose();

      // Resolve the retrieve — the post-await gen check should bail before
      // any _reconcileFromIntentView mutation.
      releaseRetrieve({ id: "pi_123", status: "succeeded", mode: "payment" });
      await parked;

      // Status should NOT have flipped to succeeded; dispose bumped gen
      // so the reconcile was dropped.
      expect(core.status).toBe("processing");
    });
  });

  describe("reset", () => {
    it("returns to idle and clears all observable state", async () => {
      core.registerIntentBuilder(() => ({ mode: "payment", amount: 1000, currency: "usd" }));
      await core.requestIntent({ mode: "payment", hint: {} });
      await core.reportConfirmation({
        intentId: "pi_123",
        outcome: "failed",
        error: { message: "nope" },
      });
      core.reset();
      expect(core.status).toBe("idle");
      expect(core.error).toBeNull();
      expect(core.intentId).toBeNull();
      expect(core.amount).toBeNull();
    });
  });

  describe("setter dispatch dedup", () => {
    it("does not dispatch duplicate amount/paymentMethod/intentId/error events for same values", () => {
      const c = new StripeCore(provider, { webhookSecret: "whsec_test" });
      const counts = {
        amount: 0,
        paymentMethod: 0,
        intentId: 0,
        error: 0,
      };
      c.addEventListener("stripe-checkout:amount-changed", () => { counts.amount++; });
      c.addEventListener("stripe-checkout:paymentMethod-changed", () => { counts.paymentMethod++; });
      c.addEventListener("stripe-checkout:intentId-changed", () => { counts.intentId++; });
      c.addEventListener("stripe-checkout:error", () => { counts.error++; });

      (c as any)._setAmount({ value: 1000, currency: "usd" });
      (c as any)._setAmount({ value: 1000, currency: "usd" });
      expect(counts.amount).toBe(1);

      (c as any)._setPaymentMethod({ id: "pm_1", brand: "visa", last4: "4242" });
      (c as any)._setPaymentMethod({ id: "pm_1", brand: "visa", last4: "4242" });
      expect(counts.paymentMethod).toBe(1);

      (c as any)._setIntentId("pi_123");
      (c as any)._setIntentId("pi_123");
      expect(counts.intentId).toBe(1);

      (c as any)._setError({ code: "card_declined", message: "Declined." });
      (c as any)._setError({ code: "card_declined", message: "Declined." });
      expect(counts.error).toBe(1);
    });

    it("_setAmount does not re-dispatch on identical value/currency through requestIntent", async () => {
      core.registerIntentBuilder(() => ({ mode: "payment", amount: 1980, currency: "jpy" }));
      const events: unknown[] = [];
      core.addEventListener("stripe-checkout:amount-changed", (e) => events.push((e as CustomEvent).detail));

      await core.requestIntent({ mode: "payment", hint: {} });
      const before = events.length;
      await core.requestIntent({ mode: "payment", hint: {} });
      expect(events.length).toBe(before);
    });

    it("_setIntentId does not re-dispatch on identical intentId through requestIntent", async () => {
      core.registerIntentBuilder(() => ({ mode: "payment", amount: 1000, currency: "usd" }));
      const events: unknown[] = [];
      core.addEventListener("stripe-checkout:intentId-changed", (e) => events.push((e as CustomEvent).detail));

      provider.nextPaymentIntentId = "pi_same";
      await core.requestIntent({ mode: "payment", hint: {} });
      const before = events.length;
      provider.nextPaymentIntentId = "pi_same";
      await core.requestIntent({ mode: "payment", hint: {} });
      expect(events.length).toBe(before);
    });

    it("_setPaymentMethod does not re-dispatch on identical payment method through reportConfirmation", async () => {
      core.registerIntentBuilder(() => ({ mode: "payment", amount: 1000, currency: "usd" }));
      const events: unknown[] = [];
      core.addEventListener("stripe-checkout:paymentMethod-changed", (e) => events.push((e as CustomEvent).detail));

      await core.requestIntent({ mode: "payment", hint: {} });
      await core.reportConfirmation({
        intentId: "pi_123",
        outcome: "succeeded",
        paymentMethod: { id: "pm_1", brand: "visa", last4: "4242" },
      });
      const before = events.length;
      await core.reportConfirmation({
        intentId: "pi_123",
        outcome: "succeeded",
        paymentMethod: { id: "pm_1", brand: "visa", last4: "4242" },
      });
      expect(events.length).toBe(before);
    });

    it("_setError does not re-dispatch on identical error through reportConfirmation", async () => {
      core.registerIntentBuilder(() => ({ mode: "payment", amount: 1000, currency: "usd" }));
      const events: unknown[] = [];
      core.addEventListener("stripe-checkout:error", (e) => events.push((e as CustomEvent).detail));

      await core.requestIntent({ mode: "payment", hint: {} });
      await core.reportConfirmation({
        intentId: "pi_123",
        outcome: "failed",
        error: { code: "card_declined", message: "Declined." },
      });
      const before = events.length;
      await core.reportConfirmation({
        intentId: "pi_123",
        outcome: "failed",
        error: { code: "card_declined", message: "Declined." },
      });
      expect(events.length).toBe(before);
    });

    it("re-dispatches paymentMethod after null reset even when card fields are identical", async () => {
      core.registerIntentBuilder(() => ({ mode: "payment", amount: 1000, currency: "usd" }));
      const events: unknown[] = [];
      core.addEventListener("stripe-checkout:paymentMethod-changed", (e) => events.push((e as CustomEvent).detail));

      await core.requestIntent({ mode: "payment", hint: {} });
      await core.reportConfirmation({
        intentId: "pi_123",
        outcome: "succeeded",
        paymentMethod: { id: "pm_1", brand: "visa", last4: "4242" },
      });
      const beforeReset = events.length;

      core.reset();
      await core.requestIntent({ mode: "payment", hint: {} });
      await core.reportConfirmation({
        intentId: "pi_123",
        outcome: "succeeded",
        paymentMethod: { id: "pm_1", brand: "visa", last4: "4242" },
      });

      expect(events.length).toBe(beforeReset + 2);
      expect(events[beforeReset]).toBeNull();
      expect(events[beforeReset + 1]).toEqual({ id: "pm_1", brand: "visa", last4: "4242" });
    });
  });

  describe("resumeIntent (regression: finding #1 + clientSecret authorization)", () => {
    it("status flips to processing during the retrieve await (regression: stale terminal status observable window)", async () => {
      // Regression: `resumeIntent` previously called `_setLoading(true)`
      // without touching status. A session that was previously
      // `succeeded` / `failed` / `collecting` would show the stale
      // terminal status with `loading=true` on top during the
      // provider's retrieve await — UIs rendering `${status}` /
      // `${loading}` simultaneously displayed a confused half-state.
      // The fix establishes the same `_setStatus("processing")` +
      // `_setLoading(true)` ordering `requestIntent` uses.
      core.registerIntentBuilder(() => ({ mode: "payment", amount: 1000, currency: "usd" }));
      // Seed a prior terminal status by running a full request+confirm.
      await core.requestIntent({ mode: "payment", hint: {} });
      await core.reportConfirmation({
        intentId: "pi_123",
        outcome: "failed",
        error: { message: "Declined.", type: "card_error" },
      });
      expect(core.status).toBe("failed");

      // Park the retrieve so we can probe status during the await.
      let releaseRetrieve!: (v: StripeIntentView) => void;
      provider.retrieveIntent = () => new Promise<StripeIntentView>((resolve) => {
        releaseRetrieve = resolve;
      });

      const resumePromise = core.resumeIntent(
        "pi_resume_status",
        "payment",
        "pi_resume_status_secret_zz",
      );
      // Synchronous prefix has run: status MUST be "processing", NOT
      // the stale "failed" from the prior session.
      expect(core.status).toBe("processing");
      expect(core.loading).toBe(true);

      // Resolve and complete.
      releaseRetrieve({
        id: "pi_resume_status",
        status: "succeeded",
        mode: "payment",
        clientSecret: "pi_resume_status_secret_zz",
      });
      await resumePromise;
      expect(core.status).toBe("succeeded");
    });

    it("rebuilds _activeIntent when clientSecret matches the retrieved intent", async () => {
      provider.retrieveResult = {
        id: "pi_resume_1",
        status: "succeeded",
        mode: "payment",
        amount: { value: 2500, currency: "usd" },
        paymentMethod: { id: "pm_x", brand: "visa", last4: "9999" },
        clientSecret: "pi_resume_1_secret_yyy",
      };
      await core.resumeIntent("pi_resume_1", "payment", "pi_resume_1_secret_yyy");
      expect(provider.retrieveCalls).toEqual([{ mode: "payment", id: "pi_resume_1" }]);
      expect(core.status).toBe("succeeded");
      expect(core.intentId).toBe("pi_resume_1");
      expect(core.amount).toEqual({ value: 2500, currency: "usd" });
      expect(core.paymentMethod).toEqual({ id: "pm_x", brand: "visa", last4: "9999" });
      // After successful resume, subsequent reportConfirmation is accepted
      // (regression guard for finding #1: was silently dropped before the
      // resumeIntent addition).
      await core.reportConfirmation({
        intentId: "pi_resume_1",
        outcome: "failed",
        error: { message: "late failure" },
      });
      expect(core.status).toBe("failed");
    });

    it("rejects when clientSecret does NOT match retrieved intent (regression: permission bypass)", async () => {
      // Attacker pastes a foreign intent id into the URL. Stripe still
      // returns the intent details via retrieve, BUT the attacker does not
      // know the secret.
      provider.retrieveResult = {
        id: "pi_victim",
        status: "succeeded",
        mode: "payment",
        amount: { value: 9999, currency: "usd" },
        paymentMethod: { id: "pm_victim", brand: "visa", last4: "0000" },
        clientSecret: "pi_victim_secret_real",
      };
      await expect(
        core.resumeIntent("pi_victim", "payment", "pi_victim_secret_GUESSED"),
      ).rejects.toMatchObject({ code: "resume_client_secret_mismatch" });
      // State must NOT hydrate the victim's intent.
      expect(core.status).toBe("idle");
      expect(core.intentId).toBeNull();
      expect(core.amount).toBeNull();
      expect(core.paymentMethod).toBeNull();
      expect(core.error?.code).toBe("resume_client_secret_mismatch");
    });

    it("subsequent cancelIntent cannot target a mismatched-secret intent", async () => {
      // The resume was denied above, so `_activeIntent` is null; a cancel
      // attempt with the victim id must fail the ownership guard (no
      // active intent to cancel → no-op, no provider.cancel call).
      provider.retrieveResult = {
        id: "pi_victim",
        status: "succeeded",
        mode: "payment",
        clientSecret: "pi_victim_secret_real",
      };
      await expect(core.resumeIntent("pi_victim", "payment", "WRONG")).rejects.toThrow();
      const cancelCountBefore = provider.cancelCalls.length;
      // No active intent → cancelIntent early-returns silently (see Core).
      await core.cancelIntent("pi_victim");
      expect(provider.cancelCalls.length).toBe(cancelCountBefore);
    });

    it("rejects when provider returns no clientSecret (defensive — bogus provider)", async () => {
      provider.retrieveResult = {
        id: "pi_noop",
        status: "succeeded",
        mode: "payment",
        // clientSecret missing
      };
      await expect(core.resumeIntent("pi_noop", "payment", "anything")).rejects.toMatchObject({ code: "resume_client_secret_mismatch" });
      expect(core.status).toBe("idle");
    });

    it("handles setup mode with matching clientSecret", async () => {
      provider.retrieveResult = {
        id: "seti_xx",
        status: "succeeded",
        mode: "setup",
        clientSecret: "seti_xx_secret_zzz",
      };
      await core.resumeIntent("seti_xx", "setup", "seti_xx_secret_zzz");
      expect(provider.retrieveCalls).toEqual([{ mode: "setup", id: "seti_xx" }]);
      expect(core.intentId).toBe("seti_xx");
    });

    it("surfaces lastPaymentError when resumed intent is already canceled (regression: silent failed)", async () => {
      // 3DS redirect back onto a PaymentIntent that Stripe canceled after
      // a failed attempt. `_reconcileFromIntentView` must lift the
      // lastPaymentError into observable state — same as the
      // requires_payment_method branch does — so the UI can explain the
      // failure. Before the fix, only status flipped to "failed" with
      // `core.error` left null.
      provider.retrieveResult = {
        id: "pi_resumed_canceled",
        status: "canceled",
        mode: "payment",
        clientSecret: "pi_resumed_canceled_secret_ok",
        lastPaymentError: {
          code: "card_declined",
          declineCode: "generic_decline",
          type: "card_error",
          message: "Your card was declined.",
        },
      };
      await core.resumeIntent("pi_resumed_canceled", "payment", "pi_resumed_canceled_secret_ok");
      expect(core.status).toBe("failed");
      expect(core.error?.code).toBe("card_declined");
      expect(core.error?.declineCode).toBe("generic_decline");
    });

    it("keeps loading=true when the resumed intent is still processing (regression: processing spinner)", async () => {
      // 3DS redirect can land while Stripe is still asynchronously
      // finalizing the charge — intent.status is "processing" and the
      // terminal state will arrive via webhook. The resume call must
      // NOT flip loading off in that window, or the UI drops the
      // spinner while money is still moving.
      provider.retrieveResult = {
        id: "pi_still_processing",
        status: "processing",
        mode: "payment",
        amount: { value: 1980, currency: "jpy" },
        clientSecret: "pi_still_processing_secret_ok",
      };
      await core.resumeIntent("pi_still_processing", "payment", "pi_still_processing_secret_ok");
      expect(core.status).toBe("processing");
      // Loading must bridge to the webhook-driven terminal state.
      expect(core.loading).toBe(true);
      expect(core.intentId).toBe("pi_still_processing");
    });

    it("drops amount from a setup-mode view (defense against custom providers)", async () => {
      // A conformant Stripe SDK never returns an amount on a setup intent,
      // but the provider interface is open to custom implementations. If
      // one leaks amount into the setup view, the reconciler must drop it
      // rather than expose a meaningless value through the bindable surface
      // (SPEC §5.1 — amount is payment-mode only).
      provider.retrieveResult = {
        id: "seti_amt",
        status: "succeeded",
        mode: "setup",
        amount: { value: 7777, currency: "usd" }, // bogus — should be ignored
        clientSecret: "seti_amt_secret_ok",
      };
      await core.resumeIntent("seti_amt", "setup", "seti_amt_secret_ok");
      expect(core.intentId).toBe("seti_amt");
      expect(core.amount).toBeNull();
    });

    it("rejects invalid mode", async () => {
      await expect(core.resumeIntent("pi_x", "bogus" as any, "cs")).rejects.toThrow(/mode must be/);
    });

    it("rejects missing intentId", async () => {
      await expect(core.resumeIntent("", "payment", "cs")).rejects.toThrow(/intentId/);
    });

    it("rejects missing clientSecret", async () => {
      await expect(core.resumeIntent("pi_x", "payment", "")).rejects.toThrow(/clientSecret/);
    });

    describe("registerResumeAuthorizer (defense-in-depth)", () => {
      beforeEach(() => {
        provider.retrieveResult = {
          id: "pi_auth",
          status: "succeeded",
          mode: "payment",
          clientSecret: "pi_auth_secret_ok",
        };
      });

      it("runs authorizer after clientSecret check passes; true accepts", async () => {
        const calls: any[] = [];
        core.registerResumeAuthorizer((intentId, mode, view, ctx) => {
          calls.push({ intentId, mode, view, ctx });
          return true;
        });
        await core.resumeIntent("pi_auth", "payment", "pi_auth_secret_ok");
        expect(calls).toHaveLength(1);
        expect(calls[0].intentId).toBe("pi_auth");
        expect(calls[0].mode).toBe("payment");
        expect(calls[0].view.id).toBe("pi_auth");
        expect(core.intentId).toBe("pi_auth");
      });

      it("false denies and does not hydrate state", async () => {
        core.registerResumeAuthorizer(() => false);
        await expect(core.resumeIntent("pi_auth", "payment", "pi_auth_secret_ok")).rejects.toMatchObject({
          code: "resume_not_authorized",
        });
        expect(core.status).toBe("idle");
        expect(core.intentId).toBeNull();
        expect(core.error?.code).toBe("resume_not_authorized");
      });

      it("async authorizer returning false also denies", async () => {
        core.registerResumeAuthorizer(async () => false);
        await expect(core.resumeIntent("pi_auth", "payment", "pi_auth_secret_ok")).rejects.toMatchObject({
          code: "resume_not_authorized",
        });
      });

      it("authorizer throws → normalized to resume_not_authorized denial (raw error goes to authorizer-error event)", async () => {
        const warnings: CustomEvent[] = [];
        core.addEventListener("stripe-checkout:authorizer-error", (e) => warnings.push(e as CustomEvent));
        const raw = new Error("acl lookup failed");
        core.registerResumeAuthorizer(() => { throw raw; });
        // The rejection the caller sees is the NORMALIZED denial — not
        // the raw authorizer error. This prevents internal ACL /
        // infrastructure details from leaking across the wire.
        await expect(core.resumeIntent("pi_auth", "payment", "pi_auth_secret_ok")).rejects.toMatchObject({
          code: "resume_not_authorized",
        });
        expect(core.status).toBe("idle");
        // Observable state error is ALSO the normalized form.
        expect(core.error?.code).toBe("resume_not_authorized");
        expect(core.error?.message).not.toMatch(/acl lookup/);
        // The raw error is observable ONLY via the authorizer-error event
        // on the Core's target (server-side observability for operators).
        expect(warnings).toHaveLength(1);
        expect((warnings[0].detail as any).error).toBe(raw);
        expect((warnings[0].detail as any).intentId).toBe("pi_auth");
        expect((warnings[0].detail as any).mode).toBe("payment");
      });

      it("authorizer false return does NOT dispatch authorizer-error (only throws do)", async () => {
        const warnings: CustomEvent[] = [];
        core.addEventListener("stripe-checkout:authorizer-error", (e) => warnings.push(e as CustomEvent));
        core.registerResumeAuthorizer(() => false);
        await expect(core.resumeIntent("pi_auth", "payment", "pi_auth_secret_ok")).rejects.toMatchObject({
          code: "resume_not_authorized",
        });
        expect(warnings).toHaveLength(0);
      });

      it("authorizer receives userContext from constructor", async () => {
        const userContext = { sub: "u_1", tenant: "t_42" };
        const c = new StripeCore(provider, { userContext });
        let got: unknown = null;
        c.registerResumeAuthorizer((_, __, ___, ctx) => { got = ctx; return true; });
        await c.resumeIntent("pi_auth", "payment", "pi_auth_secret_ok");
        expect(got).toBe(userContext);
      });
    });
  });

  describe("reportConfirmation paymentMethod fallback (regression: finding #3)", () => {
    beforeEach(() => {
      core.registerIntentBuilder(() => ({ mode: "payment", amount: 1000, currency: "usd" }));
    });

    it("fetches paymentMethod from provider when Shell report omits it", async () => {
      await core.requestIntent({ mode: "payment", hint: {} });
      // Simulate the common case: Stripe.js confirm result had `payment_method`
      // as a bare string, so the Shell could not populate brand/last4.
      provider.retrieveResult = {
        id: "pi_123",
        status: "succeeded",
        mode: "payment",
        paymentMethod: { id: "pm_from_retrieve", brand: "amex", last4: "0005" },
      };
      await core.reportConfirmation({
        intentId: "pi_123",
        outcome: "succeeded",
        // no paymentMethod in the report
      });
      expect(core.paymentMethod).toEqual({ id: "pm_from_retrieve", brand: "amex", last4: "0005" });
      expect(core.status).toBe("succeeded");
    });

    it("keeps report-provided paymentMethod and skips retrieve when present", async () => {
      await core.requestIntent({ mode: "payment", hint: {} });
      const before = provider.retrieveCalls.length;
      await core.reportConfirmation({
        intentId: "pi_123",
        outcome: "succeeded",
        paymentMethod: { id: "pm_direct", brand: "visa", last4: "4242" },
      });
      expect(core.paymentMethod).toEqual({ id: "pm_direct", brand: "visa", last4: "4242" });
      expect(provider.retrieveCalls.length).toBe(before);
    });

    it("webhook succeeded fills paymentMethod from expanded event.data.object (regression)", async () => {
      await core.requestIntent({ mode: "payment", hint: {} });
      // Simulate the race where reportConfirmation's retrieve fell through
      // (transient error → pm left null). The webhook must recover.
      provider.retrieveResult = { id: "pi_123", status: "succeeded", mode: "payment" };
      await core.reportConfirmation({ intentId: "pi_123", outcome: "succeeded" });
      expect(core.paymentMethod).toBeNull();

      // Webhook arrives with expanded payment_method in event.data.object —
      // Core must fold it into state without another retrieve round-trip.
      const retrievesBefore = provider.retrieveCalls.length;
      provider.webhookEvent = {
        id: "evt_pm_expanded",
        type: "payment_intent.succeeded",
        data: {
          object: {
            id: "pi_123",
            payment_method: {
              id: "pm_expanded",
              card: { brand: "amex", last4: "0005" },
            },
          },
        },
        created: 0,
      };
      await core.handleWebhook("{}", "sig");
      expect(core.paymentMethod).toEqual({ id: "pm_expanded", brand: "amex", last4: "0005" });
      // Expanded object in the event — no follow-up retrieve needed.
      expect(provider.retrieveCalls.length).toBe(retrievesBefore);
    });

    it("webhook succeeded falls back to provider.retrieveIntent when event.data.object has no expanded pm (regression)", async () => {
      await core.requestIntent({ mode: "payment", hint: {} });
      provider.retrieveResult = { id: "pi_123", status: "succeeded", mode: "payment" };
      await core.reportConfirmation({ intentId: "pi_123", outcome: "succeeded" });
      expect(core.paymentMethod).toBeNull();

      // Webhook payload has payment_method as a bare id string (Stripe's
      // default, no expansion configured) — Core must call retrieveIntent
      // to fill brand/last4.
      provider.retrieveResult = {
        id: "pi_123",
        status: "succeeded",
        mode: "payment",
        paymentMethod: { id: "pm_from_retrieve", brand: "discover", last4: "1117" },
      };
      provider.webhookEvent = {
        id: "evt_pm_string",
        type: "payment_intent.succeeded",
        data: { object: { id: "pi_123", payment_method: "pm_bare_id_only" } },
        created: 0,
      };
      await core.handleWebhook("{}", "sig");
      expect(core.paymentMethod).toEqual({
        id: "pm_from_retrieve", brand: "discover", last4: "1117",
      });
    });

    it("webhook succeeded retrieve stall + reset + new requestIntent does NOT leak stale pm/status (regression: TOCTOU)", async () => {
      // Scenario the guard protects against: webhook for pi_OLD parks on
      // provider.retrieveIntent; during the stall, user cancels the
      // session and starts a new intent pi_NEW; when the stale retrieve
      // finally resolves with pi_OLD's card, the result must NOT be
      // written onto pi_NEW's observable state.
      provider.nextPaymentIntentId = "pi_OLD";
      await core.requestIntent({ mode: "payment", hint: {} });
      // reportConfirmation leaves pm null so the webhook path takes the
      // retrieve fallback.
      provider.retrieveResult = { id: "pi_OLD", status: "succeeded", mode: "payment" };
      await core.reportConfirmation({ intentId: "pi_OLD", outcome: "succeeded" });
      expect(core.paymentMethod).toBeNull();

      // Stall the next retrieveIntent call (the webhook's fallback).
      let releaseRetrieve!: (v: StripeIntentView) => void;
      const originalRetrieve = provider.retrieveIntent.bind(provider);
      provider.retrieveIntent = ((_mode: StripeMode, _id: string) => {
        return new Promise<StripeIntentView>((resolve) => { releaseRetrieve = resolve; });
      }) as any;

      // Fire the webhook — it parks on the stalled retrieve.
      provider.webhookEvent = {
        id: "evt_stale",
        type: "payment_intent.succeeded",
        data: { object: { id: "pi_OLD", payment_method: "pm_string_only" } },
        created: 0,
      };
      const webhookPromise = core.handleWebhook("{}", "sig");
      await new Promise(r => setTimeout(r, 0));

      // Reset + start a new intent BEFORE the stalled retrieve resolves.
      provider.retrieveIntent = originalRetrieve;
      core.reset();
      provider.nextPaymentIntentId = "pi_NEW";
      await core.requestIntent({ mode: "payment", hint: {} });
      expect(core.intentId).toBe("pi_NEW");
      expect(core.paymentMethod).toBeNull();
      expect(core.status).toBe("collecting");

      // Unblock the stale retrieve with pi_OLD's card. The guard must
      // drop this write — the session it came from is superseded.
      releaseRetrieve({
        id: "pi_OLD",
        status: "succeeded",
        mode: "payment",
        paymentMethod: { id: "pm_OLD", brand: "visa", last4: "1111" },
      });
      await webhookPromise;

      // State of the CURRENT (pi_NEW) session must be untouched.
      expect(core.paymentMethod).toBeNull();
      expect(core.status).toBe("collecting");
      expect(core.intentId).toBe("pi_NEW");
    });

    it("webhook succeeded does NOT re-retrieve when paymentMethod already populated", async () => {
      await core.requestIntent({ mode: "payment", hint: {} });
      // reportConfirmation populated pm directly.
      await core.reportConfirmation({
        intentId: "pi_123",
        outcome: "succeeded",
        paymentMethod: { id: "pm_already", brand: "visa", last4: "4242" },
      });
      const retrievesBefore = provider.retrieveCalls.length;
      provider.webhookEvent = {
        id: "evt_already",
        type: "payment_intent.succeeded",
        data: { object: { id: "pi_123", payment_method: "pm_ignored" } },
        created: 0,
      };
      await core.handleWebhook("{}", "sig");
      expect(core.paymentMethod).toEqual({ id: "pm_already", brand: "visa", last4: "4242" });
      expect(provider.retrieveCalls.length).toBe(retrievesBefore);
    });
  });

  describe("provider amount / paymentMethod are rebuilt by the Core before reaching observable state (regression: @wc-bindable/remote >= 0.10)", () => {
    // A custom IStripeProvider's `retrieveIntent` (and `createPaymentIntent`)
    // result used to reach `amount` / `paymentMethod` as-is. Remote 0.10
    // drops an `update` whose value holds `undefined` / `Date` / `NaN` (and
    // lists it in `getterFailures` on `sync`), and any extra field rode
    // along to the browser. The Core now keeps only the documented fields
    // and treats a value that does not fit as "not reported".

    // Valid documented fields plus an internal id, `undefined`, a `Date`
    // and `NaN` — every kind of member the 0.10 wire rejects or must not see.
    const dirtyAmount = (value = 2500, currency = "usd"): StripeAmount => ({
      value,
      currency,
      internalOrderId: "ord_internal_42",
      note: undefined,
      fetchedAt: new Date(0),
      fxRate: Number.NaN,
    }) as unknown as StripeAmount;
    const dirtyPaymentMethod = (id = "pm_dirty"): StripePaymentMethod => ({
      id,
      brand: "visa",
      last4: "4242",
      fingerprint: "fp_internal_secret",
      wallet: undefined,
      createdAt: new Date(0),
      riskScore: Number.NaN,
    }) as unknown as StripePaymentMethod;

    const invalidAmounts: Array<[string, unknown]> = [
      ["value NaN", { value: Number.NaN, currency: "usd" }],
      ["value Infinity", { value: Number.POSITIVE_INFINITY, currency: "usd" }],
      ["value -Infinity", { value: Number.NEGATIVE_INFINITY, currency: "usd" }],
      ["value as a string", { value: "2500", currency: "usd" }],
      ["value undefined", { value: undefined, currency: "usd" }],
      ["currency missing", { value: 2500 }],
      ["currency undefined", { value: 2500, currency: undefined }],
      ["currency empty", { value: 2500, currency: "" }],
      ["currency as a number", { value: 2500, currency: 840 }],
      // Not a JsonValue since @wc-bindable/remote 0.13: the update would be dropped.
      ["currency with an unpaired surrogate", { value: 2500, currency: "us\uD800" }],
      ["a Date", new Date(0)],
      ["an array", [2500, "usd"]],
      ["a bare number", 2500],
      ["null", null],
    ];
    const invalidPaymentMethods: Array<[string, unknown]> = [
      ["last4 missing", { id: "pm_bad", brand: "visa" }],
      ["last4 undefined", { id: "pm_bad", brand: "visa", last4: undefined }],
      ["brand empty", { id: "pm_bad", brand: "", last4: "4242" }],
      ["id as a number", { id: 42, brand: "visa", last4: "4242" }],
      ["id over the length cap", { id: "pm_" + "x".repeat(200), brand: "visa", last4: "4242" }],
      // Not a JsonValue since @wc-bindable/remote 0.13: the update would be dropped.
      ["brand with an unpaired high surrogate", { id: "pm_bad", brand: "visa\uD83D", last4: "4242" }],
      ["last4 with an unpaired low surrogate", { id: "pm_bad", brand: "visa", last4: "\uDE004242" }],
      ["a bare pm id string", "pm_bare"],
      ["a Date", new Date(0)],
      ["null", null],
    ];

    function observe(c: StripeCore): { amounts: unknown[]; paymentMethods: unknown[] } {
      const amounts: unknown[] = [];
      const paymentMethods: unknown[] = [];
      c.addEventListener("stripe-checkout:amount-changed", (e) => amounts.push((e as CustomEvent).detail));
      c.addEventListener("stripe-checkout:paymentMethod-changed", (e) => paymentMethods.push((e as CustomEvent).detail));
      return { amounts, paymentMethods };
    }

    /** Both wire channels RemoteShellProxy reads: the getter (`sync`) and the event detail (`update`). */
    function expectCleanSurface(c: StripeCore, seen: { amounts: unknown[]; paymentMethods: unknown[] }, amount: StripeAmount | null, pm: StripePaymentMethod | null): void {
      expect(c.amount).toEqual(amount);
      expect(c.paymentMethod).toEqual(pm);
      expect(isJsonValue(c.amount)).toBe(true);
      expect(isJsonValue(c.paymentMethod)).toBe(true);
      if (amount) expect(Object.keys(c.amount!)).toEqual(["value", "currency"]);
      if (pm) expect(Object.keys(c.paymentMethod!)).toEqual(["id", "brand", "last4"]);
      for (const detail of [...seen.amounts, ...seen.paymentMethods]) {
        expect(isJsonValue(detail)).toBe(true);
      }
      const wire = JSON.stringify([c.amount, c.paymentMethod, seen.amounts, seen.paymentMethods]);
      expect(wire).not.toContain("ord_internal_42");
      expect(wire).not.toContain("fp_internal_secret");
    }

    it("resumeIntent: keeps only { value, currency } and { id, brand, last4 }", async () => {
      const seen = observe(core);
      provider.retrieveResult = {
        id: "pi_resume_dirty",
        status: "succeeded",
        mode: "payment",
        amount: dirtyAmount(),
        paymentMethod: dirtyPaymentMethod(),
        clientSecret: "pi_resume_dirty_secret_ok",
      };
      await core.resumeIntent("pi_resume_dirty", "payment", "pi_resume_dirty_secret_ok");

      expect(core.status).toBe("succeeded");
      expectCleanSurface(core, seen, { value: 2500, currency: "usd" }, { id: "pm_dirty", brand: "visa", last4: "4242" });
      expect(seen.amounts).toEqual([{ value: 2500, currency: "usd" }]);
      expect(seen.paymentMethods).toEqual([{ id: "pm_dirty", brand: "visa", last4: "4242" }]);
    });

    it("reportConfirmation(processing) reconcile: keeps only the documented fields", async () => {
      core.registerIntentBuilder(() => ({ mode: "payment", amount: 1000, currency: "usd" }));
      await core.requestIntent({ mode: "payment", hint: {} });
      const seen = observe(core);
      provider.retrieveResult = {
        id: "pi_123",
        status: "succeeded",
        mode: "payment",
        amount: dirtyAmount(1200, "usd"),
        paymentMethod: dirtyPaymentMethod(),
      };
      await core.reportConfirmation({ intentId: "pi_123", outcome: "processing" });

      expect(core.status).toBe("succeeded");
      expectCleanSurface(core, seen, { value: 1200, currency: "usd" }, { id: "pm_dirty", brand: "visa", last4: "4242" });
    });

    it("reportConfirmation(succeeded) server-side retrieve fallback: keeps only { id, brand, last4 }", async () => {
      core.registerIntentBuilder(() => ({ mode: "payment", amount: 1000, currency: "usd" }));
      await core.requestIntent({ mode: "payment", hint: {} });
      const seen = observe(core);
      provider.retrieveResult = {
        id: "pi_123",
        status: "succeeded",
        mode: "payment",
        paymentMethod: dirtyPaymentMethod("pm_fallback"),
      };
      await core.reportConfirmation({ intentId: "pi_123", outcome: "succeeded" });

      expect(provider.retrieveCalls).toEqual([{ mode: "payment", id: "pi_123" }]);
      expect(core.status).toBe("succeeded");
      expectCleanSurface(core, seen, { value: 1000, currency: "usd" }, { id: "pm_fallback", brand: "visa", last4: "4242" });
    });

    it("webhook succeeded retrieve fallback: keeps only { id, brand, last4 }", async () => {
      core.registerIntentBuilder(() => ({ mode: "payment", amount: 1000, currency: "usd" }));
      await core.requestIntent({ mode: "payment", hint: {} });
      const seen = observe(core);
      provider.retrieveResult = {
        id: "pi_123",
        status: "succeeded",
        mode: "payment",
        paymentMethod: dirtyPaymentMethod("pm_webhook"),
      };
      provider.webhookEvent = {
        id: "evt_dirty_pm",
        type: "payment_intent.succeeded",
        data: { object: { id: "pi_123", payment_method: "pm_bare_id_only" } },
        created: 0,
      };
      await core.handleWebhook("{}", "sig");

      expect(core.status).toBe("succeeded");
      expectCleanSurface(core, seen, { value: 1000, currency: "usd" }, { id: "pm_webhook", brand: "visa", last4: "4242" });
    });

    it.each(invalidAmounts)("an amount that does not fit (%s) is treated as not reported: reconcile keeps the current amount", async (_label, bad) => {
      core.registerIntentBuilder(() => ({ mode: "payment", amount: 1000, currency: "usd" }));
      await core.requestIntent({ mode: "payment", hint: {} });
      const seen = observe(core);
      provider.retrieveResult = {
        id: "pi_123",
        status: "succeeded",
        mode: "payment",
        amount: bad as StripeAmount,
      };
      await core.reportConfirmation({ intentId: "pi_123", outcome: "processing" });

      expect(core.status).toBe("succeeded");
      expect(core.amount).toEqual({ value: 1000, currency: "usd" });
      expect(seen.amounts).toEqual([]);
    });

    it.each(invalidAmounts)("an amount that does not fit (%s) is treated as not reported: resume leaves amount null", async (_label, bad) => {
      provider.retrieveResult = {
        id: "pi_resume_bad_amount",
        status: "succeeded",
        mode: "payment",
        amount: bad as StripeAmount,
        clientSecret: "pi_resume_bad_amount_secret",
      };
      await core.resumeIntent("pi_resume_bad_amount", "payment", "pi_resume_bad_amount_secret");
      expect(core.status).toBe("succeeded");
      expect(core.amount).toBeNull();
    });

    it.each(invalidPaymentMethods)("a paymentMethod that does not fit (%s) is treated as not reported by the retrieve fallback", async (_label, bad) => {
      core.registerIntentBuilder(() => ({ mode: "payment", amount: 1000, currency: "usd" }));
      await core.requestIntent({ mode: "payment", hint: {} });
      const seen = observe(core);
      provider.retrieveResult = {
        id: "pi_123",
        status: "succeeded",
        mode: "payment",
        paymentMethod: bad as StripePaymentMethod,
      };
      await core.reportConfirmation({ intentId: "pi_123", outcome: "succeeded" });

      // Same as a retrieve that found no card: succeeded, paymentMethod
      // left for the webhook path to fill.
      expect(core.status).toBe("succeeded");
      expect(core.paymentMethod).toBeNull();
      expect(seen.paymentMethods).toEqual([]);
    });

    it.each(invalidPaymentMethods)("a paymentMethod that does not fit (%s) does not replace the current one on reconcile", async (_label, bad) => {
      core.registerIntentBuilder(() => ({ mode: "payment", amount: 1000, currency: "usd" }));
      await core.requestIntent({ mode: "payment", hint: {} });
      await core.reportConfirmation({
        intentId: "pi_123",
        outcome: "succeeded",
        paymentMethod: { id: "pm_reported", brand: "visa", last4: "4242" },
      });
      provider.retrieveResult = {
        id: "pi_123",
        status: "succeeded",
        mode: "payment",
        paymentMethod: bad as StripePaymentMethod,
      };
      await core.reportConfirmation({ intentId: "pi_123", outcome: "processing" });
      expect(core.paymentMethod).toEqual({ id: "pm_reported", brand: "visa", last4: "4242" });
    });

    it.each(invalidPaymentMethods)("a paymentMethod that does not fit (%s) is ignored by the webhook retrieve fallback", async (_label, bad) => {
      core.registerIntentBuilder(() => ({ mode: "payment", amount: 1000, currency: "usd" }));
      await core.requestIntent({ mode: "payment", hint: {} });
      provider.retrieveResult = {
        id: "pi_123",
        status: "succeeded",
        mode: "payment",
        paymentMethod: bad as StripePaymentMethod,
      };
      provider.webhookEvent = {
        id: "evt_bad_pm",
        type: "payment_intent.succeeded",
        data: { object: { id: "pi_123" } },
        created: 0,
      };
      await core.handleWebhook("{}", "sig");
      expect(core.status).toBe("succeeded");
      expect(core.paymentMethod).toBeNull();
    });

    it("a setup-mode view still clears amount even when its amount is dirty", async () => {
      provider.retrieveResult = {
        id: "seti_dirty",
        status: "succeeded",
        mode: "setup",
        amount: dirtyAmount(),
        paymentMethod: dirtyPaymentMethod("pm_setup"),
        clientSecret: "seti_dirty_secret",
      };
      const seen = observe(core);
      await core.resumeIntent("seti_dirty", "setup", "seti_dirty_secret");
      expectCleanSurface(core, seen, null, { id: "pm_setup", brand: "visa", last4: "4242" });
    });

    it.each(invalidAmounts)("requestIntent: a provider amount that does not fit (%s) is omitted from the return and the observable amount", async (_label, bad) => {
      core.registerIntentBuilder(() => ({ mode: "payment", amount: 1000, currency: "usd" }));
      provider.createPaymentIntent = async () => ({
        intentId: "pi_bad_amount",
        clientSecret: "pi_bad_amount_secret",
        mode: "payment",
        amount: bad as StripeAmount,
      });
      const result = await core.requestIntent({ mode: "payment", hint: {} });
      expect(result).toEqual({ intentId: "pi_bad_amount", clientSecret: "pi_bad_amount_secret", mode: "payment" });
      expect("amount" in result).toBe(false);
      expect(isJsonValue(result)).toBe(true);
      expect(core.amount).toBeNull();
    });

    it("requestIntent: a dirty provider amount is rebuilt in the return and the observable amount", async () => {
      core.registerIntentBuilder(() => ({ mode: "payment", amount: 2500, currency: "usd" }));
      provider.createPaymentIntent = async () => ({
        intentId: "pi_dirty_amount",
        clientSecret: "pi_dirty_amount_secret",
        mode: "payment",
        amount: dirtyAmount(),
      });
      const seen = observe(core);
      const result = await core.requestIntent({ mode: "payment", hint: {} });
      expect(result.amount).toEqual({ value: 2500, currency: "usd" });
      expect(Object.keys(result.amount!)).toEqual(["value", "currency"]);
      expect(isJsonValue(result)).toBe(true);
      expectCleanSurface(core, seen, { value: 2500, currency: "usd" }, null);
    });

    it("the StripeSdkProvider view reaches observable state with the same values (default provider unchanged)", async () => {
      // A Stripe retrieve response carries far more than the view keeps;
      // StripeSdkProvider already narrows it, and the Core's rebuild must
      // not change any value it produces.
      const stripeIntent = {
        id: "pi_sdk",
        object: "payment_intent",
        status: "succeeded",
        amount: 1980,
        currency: "jpy",
        client_secret: "pi_sdk_secret_ok",
        metadata: { userId: "u_1" },
        payment_method: {
          id: "pm_sdk",
          object: "payment_method",
          card: { brand: "mastercard", last4: "4444", exp_month: 12, exp_year: 2030, fingerprint: "fp_sdk" },
        },
      };
      const client: StripeNodeLike = {
        paymentIntents: {
          async create() { throw new Error("not used"); },
          async retrieve() { return stripeIntent; },
          async cancel(id) { return { id, status: "canceled" }; },
        },
        setupIntents: {
          async create() { throw new Error("not used"); },
          async retrieve() { throw new Error("not used"); },
        },
        webhooks: {
          constructEvent() { throw new Error("not used"); },
        },
      };
      const sdkProvider = new StripeSdkProvider(client, { buildIdempotencyKey: () => undefined });
      const view = await sdkProvider.retrieveIntent("payment", "pi_sdk");
      const c = new StripeCore(sdkProvider);
      await c.resumeIntent("pi_sdk", "payment", "pi_sdk_secret_ok");

      expect(c.amount).toEqual(view.amount);
      expect(c.paymentMethod).toEqual(view.paymentMethod);
      expect(c.amount).toEqual({ value: 1980, currency: "jpy" });
      expect(c.paymentMethod).toEqual({ id: "pm_sdk", brand: "mastercard", last4: "4444" });
    });
  });

  describe("a retrieveIntent result that is not an intent view object (regression)", () => {
    // A custom IStripeProvider whose `retrieveIntent` resolved with `null`
    // (or `undefined`) made `resumeIntent` read `view.clientSecret` and
    // reject with a raw TypeError — unsanitized, with the Core left on
    // status=processing / loading=true. A string / number / array "view"
    // was read as an intent without a status or secret. The Core now checks
    // the container first and treats anything that is not a plain object as
    // "the provider gave no answer": the resume fails without a `code`
    // (transient, SPEC §4 — the redirect URL is kept for a retry), and the
    // best-effort retrieve paths behave as if the retrieve had failed.
    const NO_VIEW_MESSAGE = "[@csbc-dev/stripe] provider.retrieveIntent did not return an intent view object.";
    const notViews: Array<[string, unknown]> = [
      ["null", null],
      ["undefined", undefined],
      ["a string", "succeeded"],
      ["a number", 42],
      ["an array", [{ id: "pi_resume_bad", status: "succeeded", mode: "payment", clientSecret: "pi_resume_bad_secret_ok" }]],
    ];

    function answerWith(value: unknown): void {
      provider.retrieveIntent = async (mode, id) => {
        provider.retrieveCalls.push({ mode, id });
        return value as StripeIntentView;
      };
    }

    async function rejectionOf(p: Promise<unknown>): Promise<unknown> {
      return p.then(
        () => { throw new Error("expected a rejection"); },
        (e: unknown) => e,
      );
    }

    it.each(notViews)("resumeIntent: %s fails with a sanitized, code-less error and lands on idle / loading=false", async (_label, bad) => {
      const errors: unknown[] = [];
      const statuses: unknown[] = [];
      core.addEventListener("stripe-checkout:error", (e) => errors.push((e as CustomEvent).detail));
      core.addEventListener("stripe-checkout:status-changed", (e) => statuses.push((e as CustomEvent).detail));
      let authorizerCalls = 0;
      core.registerResumeAuthorizer(() => { authorizerCalls++; return true; });
      answerWith(bad);

      const rejection = await rejectionOf(core.resumeIntent("pi_resume_bad", "payment", "pi_resume_bad_secret_ok"));

      expect(provider.retrieveCalls).toEqual([{ mode: "payment", id: "pi_resume_bad" }]);
      expect(rejection).toBeInstanceOf(Error);
      expect(rejection).not.toBeInstanceOf(TypeError);
      expect((rejection as Error).message).toBe(NO_VIEW_MESSAGE);
      // No `code`: the Core reached no decision about the intent, so the
      // SPEC §4 rule classifies the failure as transient in both modes.
      expect("code" in (rejection as object)).toBe(false);
      expect(core.error).toEqual({ message: NO_VIEW_MESSAGE });
      expect(isJsonValue(core.error)).toBe(true);
      expect(errors.at(-1)).toEqual({ message: NO_VIEW_MESSAGE });
      expect(core.status).toBe("idle");
      expect(statuses).toEqual(["processing", "idle"]);
      expect(core.loading).toBe(false);
      expect(core.intentId).toBeNull();
      expect(core.amount).toBeNull();
      expect(core.paymentMethod).toBeNull();
      // Nothing after the retrieve ran: no authorizer, and the secret is
      // nowhere on the observable surface or in the rejection.
      expect(authorizerCalls).toBe(0);
      expect(JSON.stringify([core.error, errors, (rejection as Error).message])).not.toContain("pi_resume_bad_secret_ok");
      // `_activeIntent` was not rebuilt: a report for that id is dropped.
      await core.reportConfirmation({ intentId: "pi_resume_bad", outcome: "succeeded" });
      expect(core.status).toBe("idle");
      expect(core.intentId).toBeNull();
    });

    it("resumeIntent: the same URL resumes once the provider answers again (the failure is not a decision)", async () => {
      answerWith(null);
      await expect(core.resumeIntent("pi_resume_retry", "payment", "pi_resume_retry_secret_ok")).rejects.toThrow(NO_VIEW_MESSAGE);
      expect(core.status).toBe("idle");

      answerWith({
        id: "pi_resume_retry",
        status: "succeeded",
        mode: "payment",
        amount: { value: 2500, currency: "usd" },
        clientSecret: "pi_resume_retry_secret_ok",
      });
      await core.resumeIntent("pi_resume_retry", "payment", "pi_resume_retry_secret_ok");
      expect(core.status).toBe("succeeded");
      expect(core.loading).toBe(false);
      expect(core.intentId).toBe("pi_resume_retry");
      expect(core.amount).toEqual({ value: 2500, currency: "usd" });
      expect(core.error).toBeNull();
    });

    it("resumeIntent: a superseded resume that gets no view stays silent, like any superseded resume", async () => {
      provider.retrieveIntent = async () => { core.reset(); return null as unknown as StripeIntentView; };
      await expect(core.resumeIntent("pi_resume_sup", "payment", "pi_resume_sup_secret_ok")).resolves.toBeUndefined();
      expect(core.status).toBe("idle");
      expect(core.loading).toBe(false);
      expect(core.error).toBeNull();
    });

    it.each(notViews)("reportConfirmation(processing): %s is treated like a failed retrieve — processing / loading=true until the webhook", async (_label, bad) => {
      core.registerIntentBuilder(() => ({ mode: "payment", amount: 1000, currency: "usd" }));
      await core.requestIntent({ mode: "payment", hint: {} });
      const unknown: unknown[] = [];
      core.addEventListener("stripe-checkout:unknown-status", (e) => unknown.push((e as CustomEvent).detail));
      answerWith(bad);

      await core.reportConfirmation({ intentId: "pi_123", outcome: "processing" });

      expect(provider.retrieveCalls).toEqual([{ mode: "payment", id: "pi_123" }]);
      expect(core.status).toBe("processing");
      expect(core.loading).toBe(true);
      expect(core.error).toBeNull();
      expect(core.amount).toEqual({ value: 1000, currency: "usd" });
      expect(core.paymentMethod).toBeNull();
      expect(unknown).toEqual([]);

      // The webhook is still the authority and resolves the intent.
      provider.webhookEvent = {
        id: "evt_after_no_view",
        type: "payment_intent.succeeded",
        data: { object: { id: "pi_123" } },
        created: 0,
      };
      await core.handleWebhook("{}", "sig");
      expect(core.status).toBe("succeeded");
      expect(core.loading).toBe(false);
    });

    it.each(notViews)("reportConfirmation(succeeded) retrieve fallback: %s counts as no card found", async (_label, bad) => {
      core.registerIntentBuilder(() => ({ mode: "payment", amount: 1000, currency: "usd" }));
      await core.requestIntent({ mode: "payment", hint: {} });
      answerWith(bad);

      await core.reportConfirmation({ intentId: "pi_123", outcome: "succeeded" });

      expect(provider.retrieveCalls).toEqual([{ mode: "payment", id: "pi_123" }]);
      expect(core.status).toBe("succeeded");
      expect(core.loading).toBe(false);
      expect(core.paymentMethod).toBeNull();
      expect(core.error).toBeNull();
    });

    it.each(notViews)("webhook succeeded retrieve fallback: %s counts as no card found", async (_label, bad) => {
      core.registerIntentBuilder(() => ({ mode: "payment", amount: 1000, currency: "usd" }));
      await core.requestIntent({ mode: "payment", hint: {} });
      answerWith(bad);
      provider.webhookEvent = {
        id: "evt_no_view",
        type: "payment_intent.succeeded",
        data: { object: { id: "pi_123", payment_method: "pm_bare_id_only" } },
        created: 0,
      };

      await core.handleWebhook("{}", "sig");

      expect(provider.retrieveCalls).toEqual([{ mode: "payment", id: "pi_123" }]);
      expect(core.status).toBe("succeeded");
      expect(core.loading).toBe(false);
      expect(core.paymentMethod).toBeNull();
    });
  });

  describe("resumeIntent: the clientSecret compare always runs (constant-time, regression)", () => {
    // `clientSecretEquals` turns both sides into Buffers. A provider whose
    // `clientSecret` was a number or an object made `Buffer.from` throw a
    // raw TypeError (Core stuck on processing / loading=true, unsanitized
    // rejection). A value that is not a string now counts as "not
    // populated" — the documented hard reject — and still goes through the
    // constant-time compare.
    const nonStringSecrets: Array<[string, unknown]> = [
      ["a number", 12345],
      ["an object", { secret: "pi_resume_cs_secret_ok" }],
    ];

    beforeEach(() => { cryptoSpy.timingSafeEqualCalls = 0; });

    it.each(nonStringSecrets)("a clientSecret that is %s is a mismatch (decisive), compared in constant time", async (_label, bad) => {
      provider.retrieveResult = {
        id: "pi_resume_cs",
        status: "succeeded",
        mode: "payment",
        clientSecret: bad as string,
      };
      const rejection = await core.resumeIntent("pi_resume_cs", "payment", "pi_resume_cs_secret_ok").then(
        () => { throw new Error("expected a rejection"); },
        (e: unknown) => e,
      );
      expect(rejection).not.toBeInstanceOf(TypeError);
      expect(rejection).toMatchObject({
        code: "resume_client_secret_mismatch",
        message: "clientSecret does not match the retrieved intent -- resume denied.",
      });
      expect(cryptoSpy.timingSafeEqualCalls).toBe(1);
      expect(core.error).toEqual({
        code: "resume_client_secret_mismatch",
        message: "clientSecret does not match the retrieved intent -- resume denied.",
      });
      expect(core.status).toBe("idle");
      expect(core.loading).toBe(false);
      expect(core.intentId).toBeNull();
    });

    it("a missing clientSecret is compared too (no short-circuit before the compare)", async () => {
      provider.retrieveResult = { id: "pi_resume_cs", status: "succeeded", mode: "payment" };
      await expect(core.resumeIntent("pi_resume_cs", "payment", "pi_resume_cs_secret_ok")).rejects.toMatchObject({
        code: "resume_client_secret_mismatch",
      });
      expect(cryptoSpy.timingSafeEqualCalls).toBe(1);
    });

    it("a matching clientSecret is accepted through the same compare", async () => {
      provider.retrieveResult = { id: "pi_resume_cs", status: "succeeded", mode: "payment", clientSecret: "pi_resume_cs_secret_ok" };
      await core.resumeIntent("pi_resume_cs", "payment", "pi_resume_cs_secret_ok");
      expect(cryptoSpy.timingSafeEqualCalls).toBe(1);
      expect(core.status).toBe("succeeded");
    });
  });

  describe("a retrieved status that is not a string (regression)", () => {
    // `view.status` went into the `stripe-checkout:unknown-status` detail
    // as-is — in local mode that detail is a CustomEvent on the element. A
    // status that is not a string is now handled like any unknown status
    // (observable status unchanged, the webhook decides), and the detail
    // carries only `status: ""` plus a reason naming the value's type.
    const nonStringStatuses: Array<[string, unknown, string]> = [
      ["a number", 42, "number"],
      ["an object", { internal: "status_internal_marker" }, "object"],
      ["an array", ["status_internal_marker"], "array"],
      ["null", null, "null"],
      ["missing", undefined, "undefined"],
      ["a boolean", true, "boolean"],
    ];

    it.each(nonStringStatuses)("processing reconcile: %s → unknown-status with a safe detail, status unchanged", async (_label, bad, typeName) => {
      core.registerIntentBuilder(() => ({ mode: "payment", amount: 1000, currency: "usd" }));
      await core.requestIntent({ mode: "payment", hint: {} });
      const unknown: unknown[] = [];
      core.addEventListener("stripe-checkout:unknown-status", (e) => unknown.push((e as CustomEvent).detail));
      provider.retrieveResult = { id: "pi_123", status: bad as string, mode: "payment" };

      await core.reportConfirmation({ intentId: "pi_123", outcome: "processing" });

      expect(core.status).toBe("processing");
      expect(core.loading).toBe(true);
      expect(core.error).toBeNull();
      expect(unknown).toEqual([{
        source: "core",
        intentId: "pi_123",
        mode: "payment",
        status: "",
        reason: `retrieveIntent returned a non-string status (${typeName}).`,
      }]);
      expect(isJsonValue(unknown[0])).toBe(true);
      expect(JSON.stringify(unknown)).not.toContain("status_internal_marker");
    });

    it.each(nonStringStatuses)("3DS resume: %s → the resume is accepted, unknown-status with a safe detail, processing / loading=true", async (_label, bad, typeName) => {
      const unknown: unknown[] = [];
      core.addEventListener("stripe-checkout:unknown-status", (e) => unknown.push((e as CustomEvent).detail));
      provider.retrieveResult = {
        id: "pi_resume_status",
        status: bad as string,
        mode: "payment",
        amount: { value: 1980, currency: "jpy" },
        clientSecret: "pi_resume_status_secret_ok",
      };

      await core.resumeIntent("pi_resume_status", "payment", "pi_resume_status_secret_ok");

      expect(core.intentId).toBe("pi_resume_status");
      expect(core.amount).toEqual({ value: 1980, currency: "jpy" });
      expect(core.status).toBe("processing");
      expect(core.loading).toBe(true);
      expect(unknown).toEqual([{
        source: "core",
        intentId: "pi_resume_status",
        mode: "payment",
        status: "",
        reason: `retrieveIntent returned a non-string status (${typeName}).`,
      }]);
      expect(JSON.stringify(unknown)).not.toContain("status_internal_marker");
      expect(JSON.stringify(unknown)).not.toContain("pi_resume_status_secret_ok");
    });

    it("an unknown status string is still reported verbatim, without a reason", async () => {
      core.registerIntentBuilder(() => ({ mode: "payment", amount: 1000, currency: "usd" }));
      await core.requestIntent({ mode: "payment", hint: {} });
      const unknown: unknown[] = [];
      core.addEventListener("stripe-checkout:unknown-status", (e) => unknown.push((e as CustomEvent).detail));
      provider.retrieveResult = { id: "pi_123", status: "some_future_stripe_status", mode: "payment" };

      await core.reportConfirmation({ intentId: "pi_123", outcome: "processing" });

      expect(unknown).toEqual([{ source: "core", intentId: "pi_123", mode: "payment", status: "some_future_stripe_status" }]);
    });
  });

  describe("error sanitization (SPEC §9.3)", () => {
    it("redacts the message of a non-Stripe error thrown by the IntentBuilder", async () => {
      // A user-supplied IntentBuilder might throw with an internal message
      // (DB auth error, stack trace, hostnames) that must not reach the
      // browser via observable `error` or the cmd-throw wire. The sanitizer
      // replaces non-Stripe, non-internal messages with a generic string.
      const c = new StripeCore(provider);
      c.registerIntentBuilder(() => {
        throw new Error("FATAL: auth failed for user=admin@example.com via 10.0.0.5");
      });
      await expect(c.requestIntent({ mode: "payment", hint: {} })).rejects.toThrow();
      expect(c.error?.message).toBe("Payment failed.");
      expect(c.error?.message).not.toMatch(/admin/);
      expect(c.error?.message).not.toMatch(/10\.0\.0\.5/);
    });

    it("forwards the message of a Stripe SDK error (class-name shape)", async () => {
      // stripe-node throws instances whose `.type` is the class name
      // ("StripeCardError", "StripeAPIError", etc). Those messages are
      // Stripe-curated and safe to surface.
      const c = new StripeCore(provider);
      c.registerIntentBuilder(() => ({ mode: "payment", amount: 1000, currency: "usd" }));
      provider.paymentError = Object.assign(new Error("Your card was declined."), {
        type: "StripeCardError",
        code: "card_declined",
        decline_code: "insufficient_funds",
      });
      await expect(c.requestIntent({ mode: "payment", hint: {} })).rejects.toThrow();
      expect(c.error?.message).toBe("Your card was declined.");
      expect(c.error?.code).toBe("card_declined");
      expect(c.error?.declineCode).toBe("insufficient_funds");
      expect(c.error?.type).toBe("StripeCardError");
    });

    it("forwards the message of a Stripe API error object (webhook last_payment_error shape)", async () => {
      // Webhook payloads carry `last_payment_error` as a Stripe API error
      // object whose `.type` uses the snake_case "*_error" shape. Those are
      // also Stripe-curated and safe to surface — covers the sanitizer call
      // from the webhook fold path (StripeCore.ts `_foldWebhookIntoState`).
      const c = new StripeCore(provider, { webhookSecret: "whsec_test" });
      c.registerIntentBuilder(() => ({ mode: "payment", amount: 1000, currency: "usd" }));
      await c.requestIntent({ mode: "payment", hint: {} });
      provider.webhookEvent = {
        id: "evt_1",
        type: "payment_intent.payment_failed",
        created: 0,
        data: {
          object: {
            id: "pi_123",
            last_payment_error: {
              type: "card_error",
              code: "card_declined",
              message: "Your card was declined.",
            },
          },
        },
      };
      await c.handleWebhook("{}", "t=0,v1=abc");
      expect(c.error?.message).toBe("Your card was declined.");
      expect(c.error?.type).toBe("card_error");
    });

    it("drops non-taxonomy code/declineCode values while preserving Stripe-shaped message policy", async () => {
      const c = new StripeCore(provider);
      c.registerIntentBuilder(() => ({ mode: "payment", amount: 1000, currency: "usd" }));
      await c.requestIntent({ mode: "payment", hint: {} });
      await c.reportConfirmation({
        intentId: "pi_123",
        outcome: "failed",
        error: {
          type: "card_error",
          code: "card_declined<script>",
          declineCode: "insufficient_funds;DROP",
          message: "Your card was declined.",
        },
      });
      expect(c.error?.message).toBe("Your card was declined.");
      expect(c.error?.type).toBe("card_error");
      expect(c.error?.code).toBeUndefined();
      expect(c.error?.declineCode).toBeUndefined();
    });

    it("keeps dot-separated code/declineCode tokens while still dropping unsafe punctuation", async () => {
      const c = new StripeCore(provider);
      c.registerIntentBuilder(() => ({ mode: "payment", amount: 1000, currency: "usd" }));
      await c.requestIntent({ mode: "payment", hint: {} });
      await c.reportConfirmation({
        intentId: "pi_123",
        outcome: "failed",
        error: {
          type: "card_error",
          code: "payment_intent.authentication_required",
          declineCode: "issuer.authentication_required<script>",
          message: "Authentication required.",
        },
      });
      expect(c.error?.type).toBe("card_error");
      expect(c.error?.code).toBe("payment_intent.authentication_required");
      expect(c.error?.declineCode).toBeUndefined();
    });

    it("keeps dotted webhook decline_code (snake_case) from last_payment_error", async () => {
      const c = new StripeCore(provider, { webhookSecret: "whsec_test" });
      c.registerIntentBuilder(() => ({ mode: "payment", amount: 1000, currency: "usd" }));
      await c.requestIntent({ mode: "payment", hint: {} });
      provider.webhookEvent = {
        id: "evt_decline_dot",
        type: "payment_intent.payment_failed",
        created: 0,
        data: {
          object: {
            id: "pi_123",
            last_payment_error: {
              type: "card_error",
              decline_code: "issuer.insufficient_funds",
              message: "Declined.",
            },
          },
        },
      };
      await c.handleWebhook("{}", "t=0,v1=abc");
      expect(c.error?.declineCode).toBe("issuer.insufficient_funds");
    });

    it("rejects Stripe-shaped type impostors so their message does not pass through", async () => {
      const c = new StripeCore(provider);
      c.registerIntentBuilder(() => ({ mode: "payment", amount: 1000, currency: "usd" }));
      await c.requestIntent({ mode: "payment", hint: {} });
      await c.reportConfirmation({
        intentId: "pi_123",
        outcome: "failed",
        error: {
          type: "card_error<img src=x>_error",
          message: "sensitive server-side hostname leak",
        },
      });
      expect(c.error?.type).toBeUndefined();
      expect(c.error?.message).toBe("Payment failed.");
    });

    it("forwards our own [@csbc-dev/stripe]-prefixed internal errors", async () => {
      // Internal errors are hand-curated and carry useful programmer-facing
      // info (e.g. "provider returned no id/client_secret"). They are not
      // Stripe-shaped (no .type) so they would otherwise collapse to the
      // generic message, hurting debuggability.
      const c = new StripeCore(provider);
      c.registerIntentBuilder(() => {
        throw new Error("[@csbc-dev/stripe] builder invariant violated.");
      });
      await expect(c.requestIntent({ mode: "payment", hint: {} })).rejects.toThrow();
      expect(c.error?.message).toBe("[@csbc-dev/stripe] builder invariant violated.");
    });

    it("falls back to generic message when the thrown value has no usable shape", async () => {
      const c = new StripeCore(provider);
      c.registerIntentBuilder(() => { throw "plain string rejection"; });
      await expect(c.requestIntent({ mode: "payment", hint: {} })).rejects.toBeDefined();
      expect(c.error?.message).toBe("Payment failed.");
    });

    it("truncates pathologically large Stripe-shaped messages to a bounded length (regression)", async () => {
      // A giant message on a Stripe-shaped error would otherwise flood
      // logs / DOM / wire frames. The sanitizer caps `message` at a
      // fixed upper bound and appends an ellipsis so operators notice
      // truncation.
      const c = new StripeCore(provider);
      c.registerIntentBuilder(() => ({ mode: "payment", amount: 1000, currency: "usd" }));
      const huge = "A".repeat(10_000);
      provider.paymentError = Object.assign(new Error(huge), {
        type: "StripeCardError",
        code: "card_declined",
      });
      await expect(c.requestIntent({ mode: "payment", hint: {} })).rejects.toThrow();
      // Bounded under 1 KiB and carries a truncation marker.
      expect(c.error?.message).toBeDefined();
      expect(c.error!.message.length).toBeLessThanOrEqual(512);
      expect(c.error!.message.endsWith("…")).toBe(true);
      // code / type must still pass through.
      expect(c.error?.code).toBe("card_declined");
      expect(c.error?.type).toBe("StripeCardError");
    });

    it.each([
      // 510 units, then an emoji: the 511-unit cut would keep only its high half.
      ["the cut would split a surrogate pair", "A".repeat(510) + "😀" + "B".repeat(20), "A".repeat(510) + "…"],
      // A pair just before the cut stays whole.
      ["a pair ends right at the cut", "A".repeat(509) + "😀" + "B".repeat(20), "A".repeat(509) + "😀" + "…"],
      ["the raw message holds unpaired surrogates", "Card \uDC00 declined \uD800", "Card \uFFFD declined \uFFFD"],
    ])("the sanitized message is well-formed text when %s (regression: @wc-bindable/remote >= 0.13)", async (_label, raw, expected) => {
      // Since 0.13 a string holding an unpaired surrogate is not a
      // JsonValue: the producer would drop this `error` update and replace
      // the throw with a generic one that has no `code`.
      const c = new StripeCore(provider);
      c.registerIntentBuilder(() => ({ mode: "payment", amount: 1000, currency: "usd" }));
      provider.paymentError = Object.assign(new Error(raw), { type: "card_error", code: "card_declined" });
      const thrown = await c.requestIntent({ mode: "payment", hint: {} }).then(() => null, (e: unknown) => e);
      expect(c.error).toEqual({ code: "card_declined", type: "card_error", message: expected });
      expect(c.error!.message.length).toBeLessThanOrEqual(512);
      expect(isJsonValue(c.error)).toBe(true);
      expect((thrown as Error).message).toBe(expected);
    });

    it("an input-validation message never ends in half a surrogate pair (regression: @wc-bindable/remote >= 0.13)", async () => {
      // `summarizeUntrustedValue` caps the JSON-quoted value at 64 chars.
      // `JSON.stringify` escapes a control character as six ASCII chars but
      // keeps a pair as it is, so here the cut lands right after the high
      // half of the emoji. The message crosses the wire in a `throw`, where
      // an unpaired surrogate would replace it with a generic one.
      const value = "\u0001".repeat(9) + "xxxx" + "😀" + "y".repeat(10);
      const thrown = await core.requestIntent({ mode: value as any, hint: {} }).then(() => null, (e: unknown) => e);
      const msg = (thrown as Error).message;
      expect(msg).toMatch(/mode must be/);
      expect(msg).toContain('xxxx..."');
      expect(isJsonValue(msg)).toBe(true);
    });

    describe("wire shape: absent fields are omitted, not undefined (@wc-bindable/remote >= 0.10)", () => {
      // 0.10 rejects a whole value whose object members include
      // `undefined`, so an `error` carrying `code: undefined` was dropped
      // at the producer (update discarded / `getterFailures` on sync).
      // Pin the compact shape on every observable channel the
      // RemoteShellProxy reads: the getter (sync) and the event detail
      // (update).

      it("a provider error without code / decline_code yields { type, message } only", async () => {
        const c = new StripeCore(provider);
        c.registerIntentBuilder(() => ({ mode: "payment", amount: 1000, currency: "usd" }));
        const details: unknown[] = [];
        c.addEventListener("stripe-checkout:error", (e) => details.push((e as CustomEvent).detail));
        provider.paymentError = Object.assign(new Error("Could not connect to Stripe."), {
          type: "StripeConnectionError",
        });
        await expect(c.requestIntent({ mode: "payment", hint: {} })).rejects.toThrow();

        expect(Object.keys(c.error!)).toEqual(["type", "message"]);
        expect(isJsonValue(c.error)).toBe(true);
        const last = details[details.length - 1] as Record<string, unknown>;
        expect(Object.keys(last)).toEqual(["type", "message"]);
        expect(isJsonValue(last)).toBe(true);
      });

      it("the generic fallback and a failed report without error are { message } only", async () => {
        const c = new StripeCore(provider);
        c.registerIntentBuilder(() => ({ mode: "payment", amount: 1000, currency: "usd" }));
        await c.requestIntent({ mode: "payment", hint: {} });
        await c.reportConfirmation({ intentId: "pi_123", outcome: "failed" });
        expect(c.error).toEqual({ message: "Payment failed." });
        expect(Object.keys(c.error!)).toEqual(["message"]);
      });

      it("a sanitized error keeps the code / declineCode / type / message field order", async () => {
        const c = new StripeCore(provider);
        c.registerIntentBuilder(() => ({ mode: "payment", amount: 1000, currency: "usd" }));
        provider.paymentError = Object.assign(new Error("Your card was declined."), {
          type: "StripeCardError",
          code: "card_declined",
          decline_code: "insufficient_funds",
        });
        await expect(c.requestIntent({ mode: "payment", hint: {} })).rejects.toThrow();
        expect(Object.keys(c.error!)).toEqual(["code", "declineCode", "type", "message"]);
      });

      it("the storage sink compacts even a caller-built StripeError with undefined members", () => {
        const c = new StripeCore(provider);
        const details: unknown[] = [];
        c.addEventListener("stripe-checkout:error", (e) => details.push((e as CustomEvent).detail));
        (c as any)._setError({ code: undefined, declineCode: undefined, type: undefined, message: "x" });
        expect(Object.keys(c.error!)).toEqual(["message"]);
        expect(Object.keys(details[0] as object)).toEqual(["message"]);
      });
    });
  });

  describe("wcBindable contract", () => {
    it("declares the expected observable properties", () => {
      const names = StripeCore.wcBindable.properties.map(p => p.name);
      expect(names).toEqual(["status", "loading", "amount", "paymentMethod", "intentId", "error"]);
      // clientSecret must NOT appear in the surface (SPEC §5.2).
      expect(names).not.toContain("clientSecret");
    });

    it("declares the expected commands", () => {
      const names = StripeCore.wcBindable.commands!.map(c => c.name);
      expect(names).toContain("requestIntent");
      expect(names).toContain("reportConfirmation");
      expect(names).toContain("cancelIntent");
      expect(names).toContain("resumeIntent");
      expect(names).toContain("reset");
    });

    it("uses event names prefixed with stripe-checkout:", () => {
      for (const prop of StripeCore.wcBindable.properties) {
        expect(prop.event).toMatch(/^stripe-checkout:/);
      }
    });
  });
});
