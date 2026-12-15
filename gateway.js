// Calls an OpenAI-compatible chat API through Gregale's AI gateway.
//
// `gregale add ai --provider openai` sets OPENAI_BASE_URL to the gateway and
// OPENAI_API_KEY to a placeholder: the gateway adds the real key, checks the
// caps before the call reaches the provider, and records usage per app, model,
// end user and tag. The same code works against api.openai.com with a real key.
import { createHash } from "node:crypto";

export class GatewayError extends Error {
  constructor(status, code, detail, retryAfter, budget) {
    super(detail || code || `HTTP ${status}`);
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
    // Which cap refused the call, such as daily_cost or user_daily_tokens.
    this.budget = budget;
  }
}

// An end-user ID the gateway can count and cap without receiving personal
// data: a salted hash of whatever identifies the user in your app.
export function opaqueUserId(raw, salt) {
  return "u_" + createHash("sha256").update(`${salt}:${raw}`).digest("hex").slice(0, 32);
}

export function gatewayConfig(env = process.env) {
  const baseUrl = (env.OPENAI_BASE_URL || "https://api.openai.com/v1").replace(/\/$/, "");
  // .../i/<integration-id>/v1 when the app is bound to a Gregale integration.
  const match = baseUrl.match(/^(.*\/i\/[^/]+)\/v1$/);
  return {
    baseUrl,
    apiKey: env.OPENAI_API_KEY || "unused",
    integrationRoot: match ? match[1] : null,
    model: env.MODEL || "gpt-5-mini",
    maxTokens: Number(env.MAX_OUTPUT_TOKENS || 1024),
  };
}

// Starts a streamed chat completion. Returns the gateway's call ID (for
// feedback) and an async iterator of text deltas.
export async function streamChat({ messages, user, tags, signal }, { config = gatewayConfig(), fetchImpl = fetch } = {}) {
  const headers = {
    "content-type": "application/json",
    authorization: `Bearer ${config.apiKey}`,
    "x-gregale-ai-user": user,
  };
  if (tags) headers["x-gregale-ai-tags"] = Object.entries(tags).map(([k, v]) => `${k}=${v}`).join(",");

  const res = await fetchImpl(`${config.baseUrl}/chat/completions`, {
    method: "POST",
    headers,
    signal,
    body: JSON.stringify({
      model: config.model,
      messages,
      stream: true,
      // Setting a ceiling keeps the reservation small, so a cost cap admits
      // more concurrent calls.
      max_completion_tokens: config.maxTokens,
    }),
  });
  if (!res.ok) {
    let problem = {};
    try {
      problem = await res.json();
    } catch {}
    throw new GatewayError(
      res.status,
      problem.code ?? problem.error?.code,
      problem.detail ?? problem.error?.message,
      res.headers.get("retry-after"),
      problem.budget,
    );
  }
  return {
    callId: res.headers.get("x-gregale-ai-call"),
    outputCapped: res.headers.get("x-gregale-ai-output-capped"),
    deltas: parseSSE(res.body),
  };
}

async function* parseSSE(body) {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    let idx;
    while ((idx = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") return;
      try {
        const text = JSON.parse(data).choices?.[0]?.delta?.content;
        if (text) yield text;
      } catch {}
    }
  }
}

// Rates a call through the gateway. Needs the request log on for the
// integration (`gregale ai policy <id> --request-log on`).
export async function sendFeedback({ callId, rating, label }, { config = gatewayConfig(), fetchImpl = fetch } = {}) {
  if (!config.integrationRoot) throw new GatewayError(501, "feedback_unavailable", "feedback needs the Gregale AI gateway");
  const res = await fetchImpl(`${config.integrationRoot}/_gregale/feedback`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(label ? { call_id: callId, rating, label } : { call_id: callId, rating }),
  });
  if (!res.ok) {
    let problem = {};
    try {
      problem = await res.json();
    } catch {}
    throw new GatewayError(res.status, problem.code, problem.detail);
  }
}

// What to tell the user when the gateway refuses a call.
export function userMessage(err) {
  switch (err.code) {
    case "outbound_budget_exhausted":
    case "outbound_ai_reservation_exceeds_budget":
      // Per-end-user caps (gregale ai policy --user-daily-tokens) name a
      // user_* budget; the others are the app's or the integration's.
      if (String(err.budget ?? "").startsWith("user_")) return "You've reached your daily limit. Try again tomorrow.";
      return "The daily AI budget is used up. Try again tomorrow.";
    case "outbound_ai_content_blocked":
      return "That message can't be sent: it contains something the content policy blocks.";
    case "outbound_ai_response_blocked":
    case "outbound_ai_response_flagged":
      return "The answer was withheld by the content policy.";
    case "outbound_ai_model_not_allowed":
      return "This model isn't allowed for the app. Check MODEL and the guardrails.";
    default:
      if (err.status === 429) return "Too many requests. Wait a moment and try again.";
      return "The model is unavailable right now.";
  }
}
