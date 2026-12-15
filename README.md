# Streaming AI chat with spend caps and per-user limits (Node.js)

[![Deploy on Gregale](https://gregale.dev/deploy-badge.svg)](https://gregale.dev/deploy?repo=https://github.com/gregale-dev/ai-gateway-chat-node)

A chat page that streams answers from an OpenAI-compatible model through
Gregale's [AI gateway](https://gregale.dev/docs/ai-gateway). Your provider
key never reaches the app, a runaway loop or a busy day can't run past the
budget you set, and every answer can be rated.

- **No provider key in the app.** `gregale add ai` stores the key on Gregale
  and points `OPENAI_BASE_URL` at the gateway. The app sends a placeholder;
  the gateway adds the real key.
- **Hard caps before the call.** Daily token and cost limits are checked
  before a request reaches the provider. A refused call becomes a readable
  message, such as "The daily AI budget is used up", instead of a stack
  trace.
- **Per-user limits without personal data.** Each visitor gets an anonymous
  cookie; the app sends a salted hash of it as `X-Gregale-AI-User`, so you
  can cap and see usage per user.
- **Usage by feature.** Calls carry `X-Gregale-AI-Tags: feature=chat`, so
  `gregale ai tags` breaks cost down by your own labels.
- **Ratings.** Each answer's `X-Gregale-AI-Call` ID goes to the page; 👍 and
  👎 post feedback to the gateway, which shows it next to each model's cost.
- **Streaming** over server-sent events, with a small output ceiling on
  every call so the cost cap admits more calls at once.
- **No dependencies:** Node.js 22 and `fetch`.

The same code runs against `api.openai.com` with a real key, or any
OpenAI-compatible API.

## Deploy to Gregale

```sh
gregale deploy --name ai-gateway-chat-node
OPENAI_API_KEY=sk-... gregale add ai --app ai-gateway-chat-node --provider openai
gregale app restart ai-gateway-chat-node
```

`gregale add ai` creates an AI integration for OpenAI (or reuses one of the
same name), stores the key sealed, binds it to the app and sets
`OPENAI_BASE_URL` and a placeholder `OPENAI_API_KEY`. Then set the limits:

```sh
gregale ai integrations list                      # the integration ID
gregale ai policy <id> --daily-cost 5 --user-daily-tokens 50000 --request-log on
gregale ai guardrails <id> --app ai-gateway-chat-node --rpm 30 --max-output-tokens 1024
```

`--request-log on` is what makes ratings work: feedback names a call in the
log. The AI gateway is in beta on the Hobby plan and higher.

To use Anthropic, Gemini, Bedrock or Vertex instead, add a
[fallback route](https://gregale.dev/docs/ai-gateway#what-you-get) on the
integration: it translates the OpenAI chat format, so this code stays the
same.

## Settings

| Variable | Default | |
|---|---|---|
| `MODEL` | `gpt-5-mini` | Any chat model your integration allows. |
| `MAX_OUTPUT_TOKENS` | `1024` | Output ceiling per answer. |
| `SYSTEM_PROMPT` | a short, friendly assistant | |
| `USER_ID_SALT` | `change-me` | Set a random secret: `gregale secrets set --app ai-gateway-chat-node USER_ID_SALT=$(openssl rand -hex 16)`. |

## Routes

| Method | Path | What it does |
|---|---|---|
| `GET` | `/` | The chat page. Sets the anonymous `visitor` cookie. |
| `POST` | `/api/chat` | `{"messages": [...]}` → server-sent events: `meta` (call ID), text deltas, `done`. |
| `POST` | `/api/feedback` | `{"call_id", "rating": "good" \| "bad"}`. |
| `GET` | `/healthz` | Health check. |

## Run it locally

```sh
OPENAI_API_KEY=sk-... npm start
```

Without `OPENAI_BASE_URL` it calls `api.openai.com` directly; ratings need
the gateway. `npm test` stubs the model.

## What we checked on Gregale

We deployed this code on 2026-12-15:

- **Deploy:** 44 seconds; 33 MB root filesystem.
- **The gateway path works end to end:** the call went from the app through
  the bound integration to the provider, with the key added by the gateway,
  and the provider's refusal of an expired key reached the page as a
  readable message.

## Things to know

- **The gateway serves production only.** Preview environments call the
  provider with their own key, outside the caps.
- **Stream long answers.** A non-streamed answer has to arrive within the
  integration's timeout (60 s on Hobby); a stream may run much longer.
- **The visitor cookie is not a login.** Anyone can clear it to get a new
  per-user allowance. Behind your own login, hash the user's ID instead.

## Using a coding agent

`AGENTS.md` tells Codex, Cursor, Claude Code and other agents how to deploy
and check this app with the `gregale` CLI. To let an agent manage your
Gregale account through MCP, see
[Use Gregale from coding agents](https://gregale.dev/docs/agents).

## License

MIT
