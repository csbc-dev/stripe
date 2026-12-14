import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { RemoteShellProxy } from "@wc-bindable/remote";
import type { ClientMessage, ServerMessage } from "@wc-bindable/remote";
import { Stripe as WcsStripe } from "../src/components/Stripe";
import { StripeCore } from "../src/core/StripeCore";
import { setConfig, config as stripeConfig } from "../src/config";
import type { IStripeProvider, StripeEvent } from "../src/types";

/**
 * Random orders of what the app, the customer, the network and Stripe do around
 * one checkout, with latency on every leg. `paymentLifecycle.test.ts` pins the
 * cases we thought of; this looks for the ones we did not.
 *
 * Every run is fixed by its seed. `RUNS=5000 npx vitest run
 * __tests__/paymentInterleavings.test.ts` looks further, and `SEED=<n>` replays
 * one seed and prints what happened.
 */
const RUNS = Number(process.env.RUNS ?? 150);
const SEED = process.env.SEED ? Number(process.env.SEED) : null;

type Status = "requires_payment_method" | "requires_action" | "requires_capture" | "processing" | "succeeded" | "canceled";
interface Intent { readonly id: string; status: Status; locked: boolean }
interface Options {
  /** What a confirmed payment becomes. */
  readonly paid: "succeeded" | "requires_capture";
  /** Some payments settle later: 3DS, a bank debit, a voucher. */
  readonly later: boolean;
  /** The app also calls `abort()`. */
  readonly abort: boolean;
  /** The page is the return from a 3DS redirect. */
  readonly returned?: boolean;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => { setTimeout(r, ms); });
const quiet = (p: Promise<unknown>): void => { p.catch(() => {}); };

/** mulberry32 */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** One Core per connection, disposed on close. Frames arrive late but in order. */
class SlowSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static all: SlowSocket[] = [];
  static makeCore: () => StripeCore;
  static latency: () => number;

  readyState = 0;
  core: StripeCore | null = null;
  private _shell: RemoteShellProxy | null = null;
  private _toServer: ((m: ClientMessage) => void) | null = null;
  private _listeners: { type: string; fn: (ev: unknown) => void }[] = [];
  private _arrival = { up: 0, down: 0 };

  constructor(readonly url: string) {
    SlowSocket.all.push(this);
    setTimeout(() => {
      if (this.readyState !== 0) return;
      this.core = SlowSocket.makeCore();
      this._shell = new RemoteShellProxy(this.core, {
        send: (m: ServerMessage) => { const data = JSON.stringify(m); this._deliver("down", () => this._fire("message", { data })); },
        onMessage: (h) => { this._toServer = h; },
      });
      this.readyState = 1;
      this._fire("open", {});
    }, SlowSocket.latency());
  }
  addEventListener(type: string, fn: (ev: unknown) => void, opts?: boolean | AddEventListenerOptions): void {
    const signal = typeof opts === "object" ? opts.signal : undefined;
    if (signal?.aborted) return;
    this._listeners.push({ type, fn });
    signal?.addEventListener("abort", () => this.removeEventListener(type, fn), { once: true });
  }
  removeEventListener(type: string, fn: (ev: unknown) => void): void {
    this._listeners = this._listeners.filter((l) => l.type !== type || l.fn !== fn);
  }
  send(data: string): void {
    if (this.readyState !== 1) throw new Error("InvalidStateError");
    const message = JSON.parse(data) as ClientMessage;
    this._deliver("up", () => this._toServer?.(message));
  }
  close(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this._shell?.dispose();
    this.core?.dispose();
    this._fire("close", {});
  }
  private _deliver(way: "up" | "down", act: () => void): void {
    this._arrival[way] = Math.max(this._arrival[way], Date.now() + SlowSocket.latency());
    setTimeout(() => { if (this.readyState === 1) act(); }, this._arrival[way] - Date.now());
  }
  private _fire(type: string, ev: object): void {
    for (const l of [...this._listeners]) if (l.type === type && this._listeners.includes(l)) l.fn({ type, ...ev });
  }
}

if (!customElements.get("stripe-checkout-interleavings")) customElements.define("stripe-checkout-interleavings", WcsStripe);

/** Runs one checkout and returns the rules it broke. */
async function run(seed: number, opts: Options, log: (line: string) => void): Promise<string[]> {
  const rnd = random(seed);
  const ms = (max: number): number => 1 + Math.floor(rnd() * max);
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)];
  const broken: string[] = [];

  // --- Stripe ---
  const intents = new Map<string, Intent>();
  let confirming = 0; // confirm calls under way
  const sent = new Set<string>(); // confirm was called
  const startedOver = new Set<string>(); // ... and the app called reset() / abort() after that
  let lookupFailed = false;
  const webhooks = rnd() < 0.5;
  const set = (i: Intent, status: Status, event: string): void => {
    i.status = status;
    log(`stripe: ${i.id} ${event}`);
    if (!webhooks) return;
    const body = JSON.stringify({ id: `evt_${Math.floor(rnd() * 1e9)}`, type: `payment_intent.${event}`, created: 1, data: { object: { id: i.id, status, client_secret: `${i.id}_secret` } } });
    setTimeout(() => { for (const s of SlowSocket.all) if (s.readyState === 1 && s.core) quiet(s.core.handleWebhook(body, "sig")); }, ms(60));
  };
  const settle = (i: Intent, declined: number): void => {
    if (i.status === "canceled") return;
    if (rnd() < declined) set(i, "requires_payment_method", "payment_failed");
    else set(i, opts.paid, opts.paid === "succeeded" ? "succeeded" : "amount_capturable_updated");
  };
  const fail = (i: Intent, code: string): Error => Object.assign(new Error(code), { type: "StripeInvalidRequestError", code, payment_intent: { id: i.id, status: i.status } });
  const provider: IStripeProvider = {
    createPaymentIntent: async (o) => {
      await sleep(ms(15));
      const i: Intent = { id: `pi_${intents.size + 1}`, status: "requires_payment_method", locked: false };
      intents.set(i.id, i);
      await sleep(ms(15));
      return { intentId: i.id, clientSecret: `${i.id}_secret`, mode: "payment", amount: { value: o.amount, currency: o.currency } };
    },
    createSetupIntent: async () => { throw new Error("not used"); },
    retrieveIntent: async (mode, id) => {
      await sleep(ms(10));
      const { status } = intents.get(id)!;
      await sleep(ms(10));
      if (rnd() < 0.08) { lookupFailed = true; throw new Error("ECONNRESET"); }
      return { id, mode, status, clientSecret: `${id}_secret` };
    },
    cancelPaymentIntent: async (id) => {
      await sleep(ms(10));
      const i = intents.get(id)!;
      if (i.locked) throw fail(i, "lock_timeout");
      if (!["requires_payment_method", "requires_action", "requires_capture"].includes(i.status)) throw fail(i, "payment_intent_unexpected_state");
      if (i.status === "requires_capture" && !startedOver.has(id)) broken.push("an authorized payment was cancelled although the app did not start over");
      set(i, "canceled", "canceled");
      await sleep(ms(10));
      if (rnd() < 0.05) throw new Error("ECONNRESET");
    },
    verifyWebhook: (raw) => JSON.parse(String(raw)) as StripeEvent,
  };

  // --- Stripe.js ---
  const confirm = async (i: Intent): Promise<Record<string, unknown>> => {
    const refused = (code: string, type = "invalid_request_error"): Record<string, unknown> => ({ error: { type, code, message: code, payment_intent: { id: i.id, status: i.status } } });
    if (i.locked) return { error: { type: "invalid_request_error", code: "lock_timeout", message: "locked" } };
    if (i.status !== "requires_payment_method") return refused("payment_intent_unexpected_state");
    i.locked = true;
    await sleep(ms(40));
    i.locked = false;
    const kind = opts.later ? pick(["now", "3ds", "3ds", "debit", "voucher"] as const) : "now";
    if (kind === "now") settle(i, 0.35);
    else if (kind === "debit") set(i, "processing", "processing");
    else set(i, "requires_action", "requires_action");
    if (kind === "3ds") { await sleep(ms(120)); settle(i, 0.4); }
    if (kind === "debit" || kind === "voucher") setTimeout(() => settle(i, 0.4), ms(300));
    if (i.status === "requires_payment_method") return refused("card_declined", "card_error");
    if (i.status === "canceled") return refused("payment_intent_unexpected_state");
    return { paymentIntent: { id: i.id, status: i.status, payment_method: "pm_1" } };
  };
  const paymentElement = { mount() {}, unmount() {}, destroy() {}, on() {} };
  const elements = { create: () => paymentElement, getElement: () => paymentElement };
  WcsStripe.setLoader((async () => {
    await sleep(ms(10));
    return {
      elements: () => elements,
      confirmPayment: async (o: { clientSecret?: string }) => {
        const i = intents.get(String(o.clientSecret).replace("_secret", ""))!;
        sent.add(i.id);
        confirming++;
        const lost = rnd() < 0.3;
        log(`confirm ${i.id}${lost ? ", its answer will be lost" : ""}`);
        await sleep(ms(25));
        const answer = lost && rnd() < 0.1 ? {} : await confirm(i); // or the request never arrived
        await sleep(ms(25));
        confirming--;
        if (!lost) return answer;
        if (rnd() < 0.5) throw new TypeError("Failed to fetch");
        return { error: { type: "api_connection_error", message: "no connection" } };
      },
      confirmSetup: async () => ({}),
    };
  }) as never);
  WcsStripe.setLogger((_phase, e) => { if (String((e as Error)?.message ?? e).includes("_secret")) broken.push("a client secret was logged"); });

  // --- the app ---
  SlowSocket.all = [];
  SlowSocket.latency = () => ms(8);
  SlowSocket.makeCore = () => {
    const c = new StripeCore(provider, { webhookSecret: "whsec_test" });
    c.registerIntentBuilder(() => ({ mode: "payment", amount: 1, currency: "jpy" }));
    return c;
  };
  if (opts.returned) {
    const i: Intent = { id: "pi_1", status: "requires_action", locked: false };
    intents.set(i.id, i);
    sent.add(i.id);
    if (rnd() < 0.5) settle(i, 0.4); else setTimeout(() => settle(i, 0.4), ms(150));
    history.replaceState(null, "", "?payment_intent=pi_1&payment_intent_client_secret=pi_1_secret");
  }
  const el = document.createElement("stripe-checkout-interleavings") as WcsStripe;
  for (const [k, v] of Object.entries({ mode: "payment", "publishable-key": "pk_0", "return-url": "https://example.com/" })) el.setAttribute(k, v);
  const hasForm = (): boolean => el.querySelector("div") !== null;
  // Once the element has shown that the payment is made, or waits for the
  // customer, reset() means another one (SPEC §5.4). This app does not want that.
  let paidShown = false;
  let actionShown = false;
  const noteAction = (): void => { if (el.status === "requires_action" && confirming === 0) actionShown = true; };
  for (const type of ["error", "status-changed", "intentId-changed", "amount-changed", "paymentMethod-changed"]) {
    el.addEventListener(`stripe-checkout:${type}`, (e) => {
      const { detail } = e as CustomEvent<unknown>;
      const text = JSON.stringify(detail) ?? "";
      if (type === "status-changed" || (type === "error" && detail)) log(`  ${type} ${text}`);
      if (text.includes("_secret")) broken.push("a client secret was in an event");
      if (type === "error" && /superseded/.test(text) && !/submit_superseded/.test(text)) broken.push(`the app was told about an internal supersede: ${text}`);
      if (type !== "status-changed") return;
      if (detail === "succeeded") paidShown = true;
      noteAction();
    });
  }
  const remount = (): void => { log("app: re-mount"); el.remove(); document.body.append(el); };
  const atOnce = rnd() < 0.3;
  el.addEventListener("stripe-checkout:error", (e) => {
    if ((e as CustomEvent<{ code?: string } | null>).detail?.code !== "transport_unavailable") return;
    if (atOnce) remount(); else setTimeout(remount, ms(40));
  });
  const startOver = (): void => { for (const id of sent) startedOver.add(id); };
  if (rnd() < 0.3) {
    // An app that offers the next form from inside its listener.
    el.addEventListener("stripe-checkout:status-changed", (e) => {
      if ((e as CustomEvent).detail !== "failed") return;
      log("app: reset, prepare, from its listener");
      startOver();
      el.reset();
      quiet(el.prepare());
    });
  }
  let keys = 0;
  const actions: Record<string, () => void> = {
    submit: () => quiet(el.submit()),
    prepare: () => quiet(el.prepare()),
    reset: () => { startOver(); el.reset(); },
    "reset, prepare": () => { startOver(); el.reset(); quiet(el.prepare()); },
    "new key": () => el.setAttribute("publishable-key", `pk_${++keys}`),
    remount,
    "drop the connection": () => SlowSocket.all.at(-1)!.close(),
    ...(opts.abort ? {
      abort: () => { startOver(); quiet(el.abort()); },
      "abort, prepare": () => { startOver(); quiet(el.abort()); quiet(el.prepare()); },
    } : {}),
  };
  const names = ["submit", "submit", "submit", ...Object.keys(actions)];
  const discards = new Set(["reset", "reset, prepare"]);

  document.body.append(el);
  for (let step = 4 + Math.floor(rnd() * 8); step > 0 && !paidShown; step--) {
    await vi.advanceTimersByTimeAsync(rnd() < 0.3 ? 0 : ms(60));
    if (paidShown) break;
    const name = pick(names);
    noteAction();
    if (actionShown && discards.has(name)) continue;
    log(`app: ${name} [${el.status}${hasForm() ? ", form" : ""}]`);
    actions[name]();
  }
  await vi.advanceTimersByTimeAsync(1_500);
  noteAction();

  // --- how it ended ---
  const live = (): string[] => [...intents.values()].filter((i) => i.status === "succeeded" || i.status === "requires_capture").map((i) => i.id);
  log(`settled: ${el.status}${hasForm() ? ", form" : ""}, ${JSON.stringify(el.error)}, paid: ${live().join() || "none"}`);
  if (live().length > 1) broken.push("the customer was charged twice");
  if (live().length && !paidShown && el.status === "failed" && !lookupFailed) broken.push("a paid customer was left looking at a failure");
  if (!paidShown && !actionShown) {
    // The documented way forward (SPEC §5.4): to the success, or to a form.
    for (let i = 0; i < 4 && !actionShown && el.status !== "succeeded" && !(hasForm() && el.status === "collecting"); i++) {
      startOver();
      el.reset();
      quiet(el.prepare());
      await vi.advanceTimersByTimeAsync(400);
    }
    const end = el.status === "succeeded" ? "succeeded" : hasForm() && el.status === "collecting" ? "form" : `${el.status}, ${JSON.stringify(el.error)}`;
    if (!actionShown && end !== (live().length ? "succeeded" : "form")) broken.push(`paid: ${live().length > 0}, but reset() and prepare() lead to: ${end}`);
  }
  el.remove();
  await vi.advanceTimersByTimeAsync(500);
  if (SlowSocket.all.some((s) => s.readyState !== 3)) broken.push("a connection was left open");
  return broken;
}

describe("random interleavings of one checkout", () => {
  let origWs: typeof WebSocket;
  let origRemote: typeof stripeConfig.remote;
  beforeEach(() => {
    document.body.innerHTML = "";
    origWs = globalThis.WebSocket;
    origRemote = { ...stripeConfig.remote };
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = SlowSocket;
    setConfig({ remote: { enableRemote: true, remoteSettingType: "config", remoteCoreUrl: "ws://test.invalid/stripe" } });
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    history.replaceState(null, "", location.pathname);
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = origWs;
    setConfig({ remote: origRemote });
    WcsStripe.resetLoader();
    WcsStripe.resetLogger();
  });

  it.each<[string, Options]>([
    ["automatic capture", { paid: "succeeded", later: false, abort: false }],
    ["automatic capture, with abort()", { paid: "succeeded", later: false, abort: true }],
    ["manual capture", { paid: "requires_capture", later: false, abort: false }],
    ["manual capture, with abort()", { paid: "requires_capture", later: false, abort: true }],
    ["3DS, bank debits and vouchers", { paid: "succeeded", later: true, abort: false }],
    ["3DS, bank debits and vouchers, with abort()", { paid: "succeeded", later: true, abort: true }],
    ["the return from a 3DS redirect", { paid: "succeeded", later: true, abort: false, returned: true }],
    ["the same for a manual capture, with abort()", { paid: "requires_capture", later: true, abort: true, returned: true }],
  ])("%s", { timeout: 600_000 }, async (_label, opts) => {
    const found: Record<string, number[]> = {}; // broken rule → the seeds that broke it
    for (let seed = SEED ?? 1; seed < (SEED === null ? 1 + RUNS : SEED + 1); seed++) {
      const lines: string[] = [];
      history.replaceState(null, "", location.pathname);
      const broken = await run(seed, opts, (line) => lines.push(`${String(Date.now() % 1e6).padStart(6)} ${line}`));
      if (SEED !== null) console.log(lines.join("\n"));
      for (const rule of new Set(broken)) (found[rule] ??= []).push(seed);
    }
    expect(found).toEqual({});
  });
});
