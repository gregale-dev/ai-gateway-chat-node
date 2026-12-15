import assert from "node:assert/strict";
import { test } from "node:test";
import { gatewayConfig, opaqueUserId, userMessage, GatewayError } from "../gateway.js";
import { createServer } from "../server.js";

const config = gatewayConfig({
  OPENAI_BASE_URL: "https://outbound.example/i/int-1/v1",
  OPENAI_API_KEY: "unused",
  MODEL: "test-model",
});

function sse(...chunks) {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(c) {
      for (const t of chunks) c.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: t } }] })}\n\n`));
      c.enqueue(enc.encode("data: [DONE]\n\n"));
      c.close();
    },
  });
}

async function serve(fetchImpl) {
  const server = createServer({ config, fetchImpl });
  server.listen(0);
  await new Promise((r) => server.once("listening", r));
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

const cookie = "visitor=11111111-2222-3333-4444-555555555555";
const post = (base, path, body) =>
  fetch(base + path, { method: "POST", headers: { "content-type": "application/json", cookie }, body: JSON.stringify(body) });

test("streams the answer and passes user, tags and a token ceiling to the gateway", async () => {
  let sent;
  const { base, close } = await serve(async (url, init) => {
    sent = { url, init, body: JSON.parse(init.body) };
    return new Response(sse("Hel", "lo"), { headers: { "x-gregale-ai-call": "call-123" } });
  });
  try {
    const res = await post(base, "/api/chat", { messages: [{ role: "user", content: "hi" }] });
    const text = await res.text();
    assert.match(text, /event: meta\ndata: \{"call_id":"call-123"/);
    assert.match(text, /data: "Hel"\n\ndata: "lo"/);
    assert.equal(sent.url, "https://outbound.example/i/int-1/v1/chat/completions");
    assert.match(sent.init.headers["x-gregale-ai-user"], /^u_[0-9a-f]{32}$/);
    assert.equal(sent.init.headers["x-gregale-ai-tags"], "feature=chat");
    assert.equal(sent.body.model, "test-model");
    assert.equal(sent.body.max_completion_tokens, 1024);
    assert.equal(sent.body.messages[0].role, "system");
  } finally {
    close();
  }
});

test("a spent budget becomes a readable 429", async () => {
  const { base, close } = await serve(async () =>
    Response.json({ code: "outbound_budget_exhausted", detail: "daily cost limit reached" }, { status: 429, headers: { "retry-after": "3600" } }),
  );
  try {
    const res = await post(base, "/api/chat", { messages: [{ role: "user", content: "hi" }] });
    assert.equal(res.status, 429);
    assert.equal(res.headers.get("retry-after"), "3600");
    assert.match((await res.json()).message, /budget/);
  } finally {
    close();
  }
});

test("feedback goes to the integration's feedback endpoint", async () => {
  let sent;
  const { base, close } = await serve(async (url, init) => {
    sent = { url, body: JSON.parse(init.body) };
    return new Response(null, { status: 204 });
  });
  try {
    const res = await post(base, "/api/feedback", { call_id: "call-123", rating: "good" });
    assert.equal(res.status, 204);
    assert.equal(sent.url, "https://outbound.example/i/int-1/_gregale/feedback");
    assert.deepEqual(sent.body, { call_id: "call-123", rating: "good" });
  } finally {
    close();
  }
});

test("bad requests are refused before reaching the gateway", async () => {
  let calls = 0;
  const { base, close } = await serve(async () => {
    calls++;
    return new Response(null);
  });
  try {
    assert.equal((await post(base, "/api/chat", { messages: [{ role: "system", content: "x" }] })).status, 400);
    assert.equal((await post(base, "/api/chat", { messages: [] })).status, 400);
    assert.equal((await post(base, "/api/feedback", { call_id: "x", rating: "meh" })).status, 400);
    const noCookie = await fetch(base + "/api/chat", { method: "POST", body: "{}" });
    assert.equal(noCookie.status, 401);
    assert.equal(calls, 0);
  } finally {
    close();
  }
});

test("end-user IDs are stable, salted and not the raw value", () => {
  assert.equal(opaqueUserId("a", "s"), opaqueUserId("a", "s"));
  assert.notEqual(opaqueUserId("a", "s"), opaqueUserId("a", "t"));
  assert.ok(!opaqueUserId("ada@example.com", "s").includes("ada"));
  assert.match(userMessage(new GatewayError(400, "outbound_ai_content_blocked")), /content policy/);
  assert.match(userMessage(new GatewayError(429, "outbound_budget_exhausted", "", null, "user_daily_tokens")), /your daily limit/);
});
