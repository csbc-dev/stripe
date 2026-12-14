import "dotenv/config";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { WebSocketServer } from "ws";
import { RemoteShellProxy, WebSocketServerTransport } from "@wc-bindable/remote";
import type { WebSocketLike } from "@wc-bindable/remote";
import type { StripeCore } from "@csbc-dev/stripe/server";
import { createProviderFactory, createCore, createWebhookCore } from "./makeCore.js";

const PORT = Number(process.env.PORT ?? 8787);

const factory = await createProviderFactory();

// The Core that receives webhooks. It lives as long as the process and holds the
// fulfillment handlers: the customer may close the tab right after paying, and
// then no per-connection Core is left to run them (SPEC §6.2).
const webhookCore = createWebhookCore(factory);

// Every live per-connection Core, so a verified event can also move the status
// of the checkout it belongs to. Display only.
const liveCores = new Set<StripeCore>();

// Example-grade upper bound on the buffered webhook body. Real Stripe events
// are well under this; the cap just prevents an oversized/abusive POST from
// growing `chunks` without limit. Production should also enforce limits at the
// proxy/load-balancer layer.
const MAX_WEBHOOK_BYTES = 1_048_576; // 1 MiB

function handleWebhook(req: IncomingMessage, res: ServerResponse): void {
  // CRITICAL: collect the RAW bytes. Signature verification needs the exact
  // body Stripe sent — do not run any JSON parser before `handleWebhook`.
  const chunks: Buffer[] = [];
  let total = 0;
  let aborted = false;
  req.on("data", (c: Buffer) => {
    if (aborted) return;
    total += c.length;
    if (total > MAX_WEBHOOK_BYTES) {
      aborted = true;
      res.writeHead(413, { "content-type": "text/plain" });
      res.end("payload too large");
      // Drain the rest of the body without buffering (the `aborted` guard
      // drops further chunks) instead of `req.destroy()`, which would reset
      // the connection mid-upload and prevent the client from cleanly reading
      // the 413 response.
      req.resume();
      return;
    }
    chunks.push(c);
  });
  // Surface a mid-stream transport error (client abort / connection reset)
  // instead of leaving an unhandled 'error' on the request stream, which would
  // otherwise crash the process.
  req.on("error", () => {
    if (aborted) return;
    aborted = true;
    if (!res.headersSent) {
      res.writeHead(400, { "content-type": "text/plain" });
      res.end("request stream error");
    }
  });
  req.on("end", async () => {
    if (aborted) return;
    const raw = Buffer.concat(chunks);
    const sig = req.headers["stripe-signature"];

    if (!factory.webhookSecret) {
      // Mock mode (or real mode without STRIPE_WEBHOOK_SECRET): nothing to verify.
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("webhook secret not configured — skipped");
      return;
    }
    if (typeof sig !== "string" || sig === "") {
      res.writeHead(400, { "content-type": "text/plain" });
      res.end("missing stripe-signature header");
      return;
    }

    // Verify and fulfill first; this outcome alone decides the response.
    let status = 200;
    try {
      await webhookCore.handleWebhook(raw, sig);
    } catch (err) {
      const e = err as { type?: string; message?: string };
      // A bad signature is a 400. Anything else (a fatal handler threw, or a
      // `[@csbc-dev/stripe]` config / provider error) is a failure on our side.
      status = e?.type === "StripeSignatureVerificationError" ? 400 : 500;
      if (status === 500) console.error("[webhook] error:", e?.message ?? err);
    }
    // Then show it: only the Core whose active intent matches reacts, and none
    // has a handler. A failure here must not make Stripe retry a handled event.
    // Example-grade: a production server routes by intent id to the owning
    // session, which may be connected to another process.
    if (status === 200) {
      for (const core of liveCores) {
        core.handleWebhook(raw, sig).catch((err: unknown) => {
          console.warn("[webhook] display update failed:", (err as Error)?.message ?? err);
        });
      }
    }
    // Stripe retries every non-2xx response (4xx included) for up to 3 days in
    // live mode; only a 2xx stops the retries
    // (https://docs.stripe.com/webhooks#automatic-retries). 400 = not a valid
    // Stripe delivery (bad signature); 500 = our failure, fixed by a retry;
    // 200 = acked. See ../../SPEC.md §6.2.
    res.writeHead(status);
    res.end();
  });
}

const httpServer = createServer((req, res) => {
  if (req.method === "GET" && req.url === "/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, mode: factory.live ? "live-stripe" : "mock" }));
    return;
  }
  if (req.method === "POST" && req.url === "/webhooks/stripe") {
    handleWebhook(req, res);
    return;
  }
  res.writeHead(404, { "content-type": "text/plain" });
  res.end("not found");
});

// The browser <stripe-checkout> connects here in remote mode.
const wss = new WebSocketServer({ server: httpServer, path: "/stripe" });

wss.on("connection", (ws) => {
  const sessionId = randomUUID();
  const core = createCore(factory, sessionId);
  liveCores.add(core);

  // RemoteShellProxy binds to the Core's events and forwards them to this
  // client; it also applies the client's input writes + command invocations
  // back onto the Core.
  const transport = new WebSocketServerTransport(ws as unknown as WebSocketLike);
  const shell = new RemoteShellProxy(core, transport);

  const cleanup = (): void => {
    if (!liveCores.has(core)) return;
    liveCores.delete(core);
    try { shell.dispose(); } catch { /* already disposed */ }
    try { core.dispose(); } catch { /* already disposed */ }
  };
  ws.on("close", cleanup);
  ws.on("error", cleanup);
});

httpServer.listen(PORT, () => {
  console.log(`[stripe-core] ${factory.live ? "LIVE Stripe test mode" : "MOCK mode (no Stripe account)"}`);
  console.log(`[stripe-core] WS   ws://localhost:${PORT}/stripe`);
  console.log(`[stripe-core] POST http://localhost:${PORT}/webhooks/stripe`);
  console.log(`[stripe-core] GET  http://localhost:${PORT}/health`);
});
