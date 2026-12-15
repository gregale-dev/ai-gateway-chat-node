import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import http from "node:http";
import { GatewayError, gatewayConfig, opaqueUserId, sendFeedback, streamChat, userMessage } from "./gateway.js";

const PAGE = readFileSync(new URL("./public/index.html", import.meta.url));
const MAX_BODY = 64 * 1024;
const MAX_TURNS = 20;
const SYSTEM = process.env.SYSTEM_PROMPT || "You are a concise, friendly assistant.";
// Salt for end-user IDs. Set USER_ID_SALT to a random secret so IDs can't be
// matched across apps.
const SALT = process.env.USER_ID_SALT || "change-me";

export function createServer({ config = gatewayConfig(), fetchImpl = fetch } = {}) {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    try {
      if (req.method === "GET" && url.pathname === "/") {
        const visitor = visitorId(req) ?? randomUUID();
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "set-cookie": `visitor=${visitor}; Path=/; Max-Age=31536000; HttpOnly; Secure; SameSite=Lax`,
        });
        return res.end(PAGE);
      }
      if (req.method === "GET" && url.pathname === "/healthz") return json(res, 200, { ok: true });
      if (req.method === "POST" && url.pathname === "/api/chat") return chat(req, res, { config, fetchImpl });
      if (req.method === "POST" && url.pathname === "/api/feedback") return feedback(req, res, { config, fetchImpl });
      json(res, 404, { error: "not_found" });
    } catch (err) {
      console.error(JSON.stringify({ msg: "request failed", error: String(err) }));
      if (!res.headersSent) json(res, 500, { error: "internal_error" });
      else res.end();
    }
  });
}

async function chat(req, res, deps) {
  const visitor = visitorId(req);
  if (!visitor) return json(res, 401, { error: "open the page first to get a visitor cookie" });
  const body = await readJSON(req);
  const messages = validMessages(body?.messages);
  if (!messages) return json(res, 400, { error: "expected {messages: [{role: 'user'|'assistant', content: string}]}" });

  const abort = new AbortController();
  res.on("close", () => abort.abort());
  let stream;
  try {
    stream = await streamChat(
      {
        messages: [{ role: "system", content: SYSTEM }, ...messages],
        user: opaqueUserId(visitor, SALT),
        tags: { feature: "chat" },
        signal: abort.signal,
      },
      deps,
    );
  } catch (err) {
    if (!(err instanceof GatewayError)) throw err;
    console.warn(JSON.stringify({ msg: "gateway refused", status: err.status, code: err.code }));
    const headers = err.retryAfter ? { "retry-after": err.retryAfter } : {};
    return json(res, err.status === 429 ? 429 : 502, { error: err.code ?? "gateway_error", message: userMessage(err) }, headers);
  }

  // Server-sent events to the page: the call ID first, then text deltas.
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", "x-accel-buffering": "no" });
  res.write(`event: meta\ndata: ${JSON.stringify({ call_id: stream.callId, output_capped: stream.outputCapped })}\n\n`);
  try {
    for await (const text of stream.deltas) res.write(`data: ${JSON.stringify(text)}\n\n`);
    res.write("event: done\ndata: {}\n\n");
  } catch (err) {
    if (!abort.signal.aborted) res.write(`event: error\ndata: ${JSON.stringify({ message: "The answer was cut off." })}\n\n`);
  }
  res.end();
}

async function feedback(req, res, deps) {
  const body = await readJSON(req);
  const callId = body?.call_id;
  const rating = body?.rating;
  if (typeof callId !== "string" || callId.length > 100 || !["good", "bad"].includes(rating)) {
    return json(res, 400, { error: "expected {call_id, rating: 'good'|'bad'}" });
  }
  try {
    await sendFeedback({ callId, rating }, deps);
  } catch (err) {
    if (!(err instanceof GatewayError)) throw err;
    return json(res, err.status === 404 ? 404 : 502, { error: err.code ?? "feedback_failed" });
  }
  res.writeHead(204).end();
}

function validMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0 || messages.length > MAX_TURNS) return null;
  for (const m of messages) {
    if (!m || !["user", "assistant"].includes(m.role) || typeof m.content !== "string" || m.content.length > 8000) return null;
  }
  if (messages.at(-1).role !== "user") return null;
  return messages.map(({ role, content }) => ({ role, content }));
}

function visitorId(req) {
  const m = /(?:^|;\s*)visitor=([0-9a-f-]{36})(?:;|$)/.exec(req.headers.cookie ?? "");
  return m ? m[1] : null;
}

async function readJSON(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) return null;
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return null;
  }
}

function json(res, status, body, headers = {}) {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.PORT ?? 8080);
  const server = createServer();
  server.listen(port, "0.0.0.0", () => console.log(JSON.stringify({ msg: "listening", port, model: gatewayConfig().model })));
  process.on("SIGTERM", () => server.close(() => process.exit(0)));
}
