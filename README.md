# OwnAgent

**An AI agent that runs on your cloud or your own server — and stays yours.**

`ownagent` is a CLI plus a small agent runtime. One command puts an agent in a place you choose,
from free serverless (Cloudflare Workers, Cloud Run) to a plain Node process on your machine.
It speaks AG-UI, keeps conversations in your own storage, and treats the agent as something you
own outright: replace its code without losing memory, move it whole to another cloud, delete it
completely.

```bash
npx ownagent create mybot
# → Where should it run? (cf · gcp · server)
# → API keys, one provider at a time (Gemini · OpenAI · Anthropic · OpenRouter)
# → default model, by number or by id
# → prints the URL and the AUTH_TOKEN
```

## Why it is different

**1. Deploy anywhere in one command.**
Most agent frameworks want either a resident daemon bound to one server or a heavy all-in-one
platform. `npx ownagent create` instead writes a single prebuilt bundle into the runtime you pick:
a Cloudflare Worker with a Durable Object, a Cloud Run service with its own Firestore database, or
a Node + SQLite process on any machine you can SSH into. The target needs no build step and no
`npm install`; it receives one prebuilt bundle and runs it.

**2. Move freely across clouds (`move`).**
There is no vendor lock-in because no target is special. The agent hands out its whole state through
`GET /_export`, takes it back through `POST /_import`, and `ownagent move` chains those with a create
and a health check — conversations, memory, documents, AG-UI threads and MCP servers included. The
new agent issues its own `AUTH_TOKEN`, so nothing secret travels between platforms. Cloudflare ↔
Cloud Run ↔ your server, in either direction.

**3. Ultra-lightweight, AG-UI native.**
No RAG pipeline, no workflow engine, no browser automation. What ships is [`pi-durable`](https://www.npmjs.com/package/@earendil-works/pi-durable)
memory and the standard **AG-UI** protocol (`POST /run`, SSE) in one bundle — 5.0 MB for the Worker,
6.1 MB for the Node server, dependencies and all (870 KB / 1.1 MB gzipped). Point any AG-UI client at
it, or use the single-page web chat it serves at `/` — no build step, no CDN.

**5. Five providers, any number of keys, any model.**
One agent can hold keys for Google, OpenAI, Anthropic and OpenRouter at once (Workers AI comes free
with the `cf` target), and a conversation can switch between their models — or to a model id this
build predates — on any turn.

**4. Upgrade code without touching memory (`upgrade`).**
`ownagent upgrade` replaces the agent's code or container image and keeps the conversations, the
stored memory, the `AUTH_TOKEN` and the settings it was deployed with (port, model, prompt, Gemini
key) exactly where they are. New behavior, same agent.

## Requirements

- Node.js 22.18 or newer (the CLI, and the `server` target)
- Per target:
  - `cf` — a Cloudflare account with a Wrangler login (`npx wrangler login`)
  - `gcp` — `gcloud` authenticated (`gcloud auth login`) and a project with a billing account
  - `server` — Node on that machine, and SSH access for a remote host (`--host user@host`)

## Commands

| Command | What it does |
|---|---|
| `ownagent create <name>` | Pick a target and deploy. Prints the **URL and `AUTH_TOKEN`** when it is up. |
| `ownagent upgrade <name>` | Replace the code/image only. Conversations, memory, settings and `AUTH_TOKEN` stay. |
| `ownagent list [--target …]` | Show what exists now: every target, or only the one `--target` names. Each agent is a line with its URL and state (`running`/`stopped`, region, model). Nothing is cached: the platform's own listing answers. |
| `ownagent move <name>` | Pick the source and destination (asked when `--from`/`--to` are left out): source `/_export` → create at the destination (its own new token) → wait for its `/health` → `/_import` → health and thread check → delete the source. The address always comes from the source target; the source's token is read there too, unless `--token` gives it. |
| `ownagent delete <name>` | Delete the agent and its data completely: on `gcp` the service and its own Firestore database `agent-<name>` go together, in one confirmation. |

Every command accepts `--dry-run`: it prints the plan and creates or deletes nothing.
`move` asks which target holds the agent, and where it should go, when `--from`/`--to` are left out.
The address and the `AUTH_TOKEN` both come from the source target, because each target knows where its
own agents live and how to read them: `server` reads `PORT` and `AUTH_TOKEN` from `agent.env`, `gcp`
reads the Cloud Run service through `gcloud run services describe --format=json` (`status.url` and the
container's `AUTH_TOKEN`), and `cf` reads the account's `workers.dev` subdomain and the Worker's
`AUTH_TOKEN` var through the Cloudflare API. The source is never changed: it keeps its own
`AUTH_TOKEN`, and the destination is a new agent on a new platform that issues its own — that is the
token printed at the end. `--token` overrides the source's token.

A Worker that was created by an older `ownagent` still keeps `AUTH_TOKEN` as a secret, and a secret
can never be read back. `move` then stops before exporting anything and asks for `--token`; one
`ownagent upgrade <name> --target cf --generate-token` moves that Worker onto the var.

`create` never lands on a name that is already taken on the chosen target: it stops before writing
anything and prints the `ownagent upgrade <name> --target <target>` command, which replaces only the
code and keeps the conversations, the memory, the settings and the `AUTH_TOKEN`. A new agent takes a
new name, or the old one is deleted first.

The `server` target also keeps off a port another process already holds: the port is checked before
`agent.env` and `data/` are written (over SSH too, with `--host`), so a deploy does not leave a
directory that can never serve. A `create` with no `--port` tries `8787` and the 19 ports after it
and takes the first free one, so an agent already on the default port does not keep a new one from
starting (all 20 taken stops it, and says which range it looked at); a `--port` you name is kept as
given, and a taken one stops the deploy instead of quietly moving to another port. And once it
starts, the process it launched has to be the one that answers `GET /health`; a process that died on
its way up (a port it could not take, a key it could not use) is reported with the last lines of
`ownagent.log` rather than passing on another server's answer.

`list` asks each target where its own agents are, so it needs no local state: `cf` reads the
account's Workers through the Cloudflare API and keeps the ones whose settings bind the `AGENT`
Durable Object, `gcp` lists Cloud Run services and keeps the ones whose container uses an agent's
Firestore database (`<name>-db`, or `agent-<name>`), and `server` reads `agents/<name>/agent.env`
under `--dir` (default `~/.ownagent`), over SSH with `--host`. A target that cannot be read at all
(no Wrangler login, no `gcloud`, an SSH host that is down) is one `skipped:` line and the other
targets still answer — unless `--target` named that target, in which case the command fails.

### Examples

```bash
# Cloudflare — starts on the free tier, no card required (Workers AI models)
ownagent create mybot --target cf

# … plus other providers on the same agent: every key given is registered
ownagent create mybot --target cf --openai-key "$OPENAI_API_KEY" --openrouter-key "$OPENROUTER_API_KEY"

# GCP — Cloud Run plus this agent's own Firestore database, agent-mybot
ownagent create mybot --target gcp --project my-project --region us-central1
#   without any key it issues a Gemini key in the same project and injects it

# Your server — this machine, or a remote host over SSH
ownagent create mybot --target server --gemini-key "$GEMINI_API_KEY"
ownagent create mybot --target server --host ubuntu@10.0.0.5 --port 9000 --model anthropic/claude-sonnet-5.5

# Move it, memory and all — the source target supplies the address and token
ownagent move mybot --from cf --to gcp
#   fully interactive (asks the name, then the two targets): ownagent move
#   the agent's files are not where its target expects them? point at them:
#   ownagent move mybot --from server --to gcp --host ubuntu@10.0.0.5 --dir /srv/ownagent

# New code, same memory
ownagent upgrade mybot --target cf

# Give a live agent one more provider (only what you name changes)
ownagent upgrade mybot --target cf --openai-key "$OPENAI_API_KEY"

# What is out there now — every target, or one of them
ownagent list
ownagent list --target gcp --project my-project
ownagent list --target server --host ubuntu@10.0.0.5 --dir /srv/ownagent

# Gone, with its data (gcp: the agent-<name> database goes with the service)
ownagent delete mybot --target gcp
```

### Options

```
--target cf|gcp|server   Where it runs (asked with descriptions when omitted)
--model <id>             Default model (DEFAULT_MODEL) — any model id, listed or custom
--prompt <text>          System prompt (--prompt-file <path> reads it from a file)
--token <secret>         Use this as AUTH_TOKEN (on move: the source's token; otherwise one is generated and printed)
--gemini-key <key>       Google API key      (otherwise GEMINI_API_KEY, then a question)
--openai-key <key>       OpenAI API key      (otherwise OPENAI_API_KEY, then a question)
--anthropic-key <key>    Anthropic API key   (otherwise ANTHROPIC_API_KEY, then a question)
--openrouter-key <key>   OpenRouter API key  (otherwise OPENROUTER_API_KEY, then a question)
--dry-run                Print the plan only
--yes                    Skip the type-the-name confirmation on delete
--project --region       gcp (region defaults to us-central1)
--host --port --dir      server
```

## Providers and models

One agent can hold a key for several providers at once. `create` asks for one key at a time
(`Add another provider key?`), `upgrade` adds or replaces one with a flag, and every provider with a
key is registered in the same agent — so any conversation can use any of their models, and switch
between them at any turn.

| Provider | Key | `cf` | `gcp` · `server` |
|---|---|---|---|
| Workers AI | none — the Worker's `AI` binding | built in | — |
| Google | `GEMINI_API_KEY` · `--gemini-key` | yes | yes (`gcp` issues one when no key at all is given) |
| OpenAI | `OPENAI_API_KEY` · `--openai-key` | yes | yes |
| Anthropic | `ANTHROPIC_API_KEY` · `--anthropic-key` | yes | yes |
| OpenRouter | `OPENROUTER_API_KEY` · `--openrouter-key` | yes | yes |

`GET /models` lists only the providers this deployment has (plus Workers AI on `cf`), each model with
the provider that runs it:

```json
{ "default": "gemini-3.5-flash-lite",
  "models": [
    { "id": "gemini-3.5-flash-lite", "label": "Gemini 3.5 Flash Lite", "provider": "google" },
    { "id": "gpt-5.4-mini", "label": "GPT-5.4 mini", "provider": "openai" }
  ] }
```

The lists come from pi-ai's own catalog, so a pi-ai upgrade brings new models along: Google, OpenAI
and Anthropic list their whole chat catalog, Workers AI lists the models this agent ships with on the
free plan, and OpenRouter shows a curated sixteen (its catalog is 417 models in 307 KB of JSON) while
any other OpenRouter id can be typed. `--model` prints only each provider's head in the question, and
takes any id when typed.

**Any model id runs.** `--model`, `DEFAULT_MODEL` and `forwardedProps.model` each take:

- a listed id — `gemini-3.5-flash-lite`, `@cf/qwen/qwen3.8-27b`, `anthropic/claude-sonnet-5.5`.
  A listed id wins, so the picker always resolves to the model it shows;
- `<provider>/<model-id>` — `openai/gpt-5.4-mini`, `openrouter/x-ai/grok-4.7`, `google/gemini-4-neon`;
- anything else as a custom id — a model newer than this build. It runs on the provider it names, on
  OpenRouter for a `vendor/model` shape, and otherwise on the deployment's default provider.

A custom id keeps the provider's own transport but gets limits this build cannot know (128k context,
8k output), zero cost and no reasoning options, so it runs without a release and without claiming a
price it never read. The web chat groups the picker by provider and ends it with `Custom model…`,
which takes an id of your own.

A key lives in the platform's own configuration, not in the agent's memory: the `cf` target puts each
one on the Worker as a secret, `gcp` in the service's environment, `server` in `agent.env`. A `move`
therefore carries conversations and memory but not keys — give the destination the ones it should run
with (`--openai-key …` on the `move` command, or in the environment).

## Configuration

The agent reads its settings from the environment; `create` writes them for you
(`agent.env` on a server, a Cloud Run env file on GCP, `wrangler.jsonc` `vars` on Cloudflare).
`upgrade` reads the existing ones back and changes only what you name with `--model`, `--prompt`,
`--token` or a provider key (`--openai-key` …); an unreadable setting stays as it is.

| Variable | Meaning |
|---|---|
| `STORAGE` | `memory`, `sqlite` or `firestore` |
| `GEMINI_API_KEY` | Google (Gemini) key — Google models |
| `OPENAI_API_KEY` | OpenAI key — OpenAI models |
| `ANTHROPIC_API_KEY` | Anthropic key — Claude models |
| `OPENROUTER_API_KEY` | OpenRouter key — OpenRouter models |
| `AUTH_TOKEN` | The bearer token every route but `/` and `/health` requires |
| `AGENT_NAME` | The name shown by the agent |
| `DEFAULT_MODEL` | Model a new session starts on |
| `PORT` | Listen port (default `8787`) |
| `HOST` | Listen host (default `127.0.0.1`) |

Leaving `AUTH_TOKEN` empty is development-only: the API then answers anyone who has the URL.
Do not do that on a public address. Leaving every provider key unset is not: the server says which
variables it accepts and stops, because it would have no model to answer with.

## HTTP surface

| Route | What it is |
|---|---|
| `GET /` | The single-page web chat. Enter `AUTH_TOKEN` once and the browser remembers it. |
| `GET /health` | Liveness — no token needed |
| `GET /models` | Models this deployment can use, each with its provider, and its default |
| `POST /run` | One AG-UI 1.0 run: `threadId`, `runId`, `messages` in; SSE events out |
| `GET /threads` | Recent threads (conversations), oldest first, each by the `threadId` a run was made on and with its last answer |
| `GET /threads/:id` | One conversation's transcript and state — the newest 50 entries, or `?limit=` up to 500 |
| `GET /_export` | The agent's whole state as one JSON snapshot |
| `POST /_import` | Restore a snapshot (records already present are skipped) |
| `GET /mcp` · `POST /mcp` | List remote MCP servers, or add one (`{ name?, url, headers? }`) |
| `POST /mcp/:id/toggle` · `POST /mcp/:id/refresh` · `DELETE /mcp/:id` | Enable or disable, reconnect, remove an MCP server |

Everything except `/` and `/health` needs `Authorization: Bearer <AUTH_TOKEN>`.

```bash
curl https://mybot.xxx.workers.dev/health
curl -H "Authorization: Bearer $TOKEN" https://mybot.xxx.workers.dev/threads
curl -H "Authorization: Bearer $TOKEN" https://mybot.xxx.workers.dev/threads/2
curl -H "Authorization: Bearer $TOKEN" -X POST https://mybot.xxx.workers.dev/run \
  -H 'Content-Type: application/json' \
  -d '{"threadId":"t1","runId":"r1","messages":[{"role":"user","content":"Hello"}]}'
```

## How moving works

The agent never talks to a platform's database directly. It reads its own `pi-durable` `Storage`
and writes conversations, entries, tasks, submissions, documents, AG-UI threads and MCP servers
into **one JSON document**; the receiving side replays that document through the same
`Storage.commit()` path. That is why the runtimes can be different — Durable Object SQLite,
a SQLite file, or Firestore — and the snapshot still applies.

```
source GET /_export → destination create (new AUTH_TOKEN) → destination /health (up to 30s)
                    → destination POST /_import (retried briefly while the edge catches up)
                    → /health · /threads check → source delete (--yes, or after confirming)
```

A destination made a moment ago is not always reachable yet: a new Cloudflare Worker's
`https://<name>.workers.dev` address can take a few seconds to reach every edge, and `/_import`
sent in that moment answers 404. `move` waits for `/health` before importing and retries an
`/_import` that answers 404/502/503/504, so a fresh destination does not fail the move.

If the check fails, or the destination never answers `/health`, the destination is left up but the
source is **not** deleted, so you can retry or remove either side by hand; `move` prints the
destination's URL and `AUTH_TOKEN` and the `delete` command for it when that happens.

## What each target creates

| Target | Runs as | Stores | Deleting it |
|---|---|---|---|
| `cf` | Cloudflare Worker + `Agent` Durable Object; Workers AI plus any keyed provider | The object's SQLite (`pi_*` tables) | Goes with the Worker |
| `gcp` | Cloud Run service (1 instance, public, API locked by token) | Firestore database `agent-<name>` (`pi_*` collections) | Service and its `agent-<name>` database, in one go |
| `server` | Node process at `~/.ownagent/agents/<name>/` (SSH for a remote host) | `data/agent.sqlite` under that folder | Stops the process and removes the folder |

One database per agent, in every target, and each layer's part of it is named for its owner:
`pi-durable`'s conversations, entries, tasks, submissions and documents are the `pi_` tables (a
SQLite file or the Durable Object's database) or the `pi_` collections (Firestore), while the
agent's own tables — the AG-UI threads and the MCP servers — keep their names (`agui_threads`,
`agui_state`, `mcp_servers`; `mcp`, `threads`, `threadStates`). A backup, a move or a delete is
therefore one file or one database, and nothing of one layer can be left behind on its own.

Cloud Run runs with `--max-instances=1` for correctness, not for cost: `pi-durable` assumes one
process writes a store. Requests get a 3600 s timeout and 512 MiB.

## Development

```bash
npm install
npm run check     # tsc for the Node side and for the Worker side
npm run build     # dist/cf-worker.mjs · dist/node-server.mjs · dist/cli.mjs
npm test          # ownership/move, AG-UI and routes, Firestore names, server (SQLite and memory), CLI
GEMINI_API_KEY=... npm run dev
```

`npm run dev` runs `src/runtimes/node-server.ts` directly, with no build step and
`STORAGE=memory` — conversations and files vanish when the process stops, and `--watch` restarts
it when you edit the source. Values come from the environment only; there is no `.env` loading.

The dev server listens on `http://127.0.0.1:8787/`; `PORT`, `HOST` and `AUTH_TOKEN` change that.

### Layout

```
src/
├── agent/                ★ the agent itself — the same one wherever it runs
│   ├── core.ts           pi-durable harness, model choice, AG-UI execution
│   ├── agui.ts           AG-UI 1.0 events and the SSE stream
│   ├── ownership.ts      /_export · /_import snapshots (the one contract between runtimes)
│   ├── routes.ts         /health · /models · /threads · /threads/:id · /run · /_export · /_import · /mcp · /
│   ├── models.ts         the five providers and their model catalogs (from pi-ai)
│   ├── providers.ts      the pi-ai provider factories a process builds
│   ├── registry.ts       the pi Models registry: listed and custom model ids
│   ├── mcp.ts            remote MCP servers and their tools
│   └── ui.ts             the single-page web chat
├── runtimes/             where the agent rides
│   ├── cf-worker.ts      Cloudflare Worker + Durable Object
│   ├── node-server.ts    plain server (SQLite) · npm run dev (memory) · Cloud Run
│   ├── gcp-cloudrun.ts   Firestore runtime for Cloud Run
│   └── firestore.ts      pi Storage on Firestore
└── cli/
    ├── index.ts          create · upgrade · list · move · delete
    ├── kit.ts            shared helpers and the target contract
    ├── targets/          cf.ts · gcp.ts · server.ts (the only platform-aware code)
    └── lib/              gcloud · Firestore Admin REST
```

## Things to know

- `pi-durable` is experimental. Its storage format is not guaranteed compatible across minor
  versions, so this package pins the `@earendil-works/*` packages to exact versions.
- Costs are zero within the free tiers (Workers AI, Cloud Run and Firestore monthly allowances) and
  billed only for what goes beyond them.
- On `cf`, the agent's settings (including `AUTH_TOKEN`) are Worker **vars**, not secrets: that is
  what lets `upgrade` keep them and `move` read them. They are not public — a Worker's vars are only
  visible to your own Cloudflare account — but the dashboard shows the token in plain text, so treat
  that account's access like the token itself. A Worker from an older `ownagent` keeps its secret
  until you run `ownagent upgrade <name> --target cf --generate-token`.
- A `/_export` snapshot contains every conversation and the **header values of your MCP servers**
  (which may be credentials). It sits behind `AUTH_TOKEN` and `ownagent move` passes it in memory,
  but a snapshot you saved to disk must be treated like a secret.
- Storage names changed once, in both layouts: a `server` agent kept pi's data in a second file
  (`data/pi.sqlite`), and a `gcp` agent's database was `<name>-db`; now there is one file
  (`data/agent.sqlite`) and one database (`agent-<name>`). An agent made by an older version is not
  migrated automatically — before upgrading it, take its state (`GET /_export`) and put it back into
  the new one (`POST /_import`); the snapshots are the same format (`ownagent move` carries them
  between two agents). The old file or database is left where it is: it is simply no longer read.

## License

MIT
