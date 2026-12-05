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
# → prints the URL and the AUTH_TOKEN
# Then open it: switch a provider on in the model sheet, paste its API key, pick a model.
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
and a health check — conversations, memory, documents, AG-UI threads, MCP servers and extension
switches included. The destination is a new agent with a new `AUTH_TOKEN`, while the source keeps its
own, so no token crosses platforms — only the state snapshot does. Cloudflare ↔ Cloud Run ↔ your
server, in either direction.

**3. Ultra-lightweight, AG-UI native.**
No RAG pipeline, no workflow engine, no browser automation. What ships is [`pi-durable`](https://www.npmjs.com/package/@earendil-works/pi-durable)
memory and the standard **AG-UI** protocol (`POST /run`, SSE) in one bundle — 5.1 MB for the Worker,
7.3 MB for the Node server, dependencies and all (918 KB / 1.6 MB gzipped). Point any AG-UI client at
it, or use the single-page web chat it serves at `/` — no build step, no CDN.

**4. Upgrade code without touching memory (`upgrade`).**
`ownagent upgrade` replaces the agent's code or container image and keeps the conversations, the
stored memory, the `AUTH_TOKEN`, the extensions, the provider setup (switches, saved keys, chosen
model) and the deployment settings (port, prompt) exactly where they are. New behavior, same agent.

**5. Five providers, set up in the browser, kept with the agent.**
Google, Anthropic, OpenAI, OpenRouter and (on Cloudflare) Workers AI. An agent is created bare: you
add a provider in the web UI's model sheet, paste its API key, and pick a model from pi-ai's own
catalog. The key is saved in the agent's database — not in this shell's environment and not in a
deploy secret — so it moves with the agent (`move` carries it) and `ctx.run` from an extension or
Slack uses the same default model and keys.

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
# Cloudflare — starts on the free tier, no card required (Workers AI is on from the start)
ownagent create mybot --target cf

# GCP — Cloud Run plus this agent's own Firestore database, agent-mybot
ownagent create mybot --target gcp --project my-project --region us-central1

# Your server — this machine, or a remote host over SSH
ownagent create mybot --target server
ownagent create mybot --target server --host ubuntu@10.0.0.5 --port 9000
# Then open the URL and set a provider up in the model sheet (no key is asked here).

# Move it, memory and all — the source target supplies the address and token
ownagent move mybot --from cf --to gcp
#   fully interactive (asks the name, then the two targets): ownagent move
#   the agent's files are not where its target expects them? point at them:
#   ownagent move mybot --from server --to gcp --host ubuntu@10.0.0.5 --dir /srv/ownagent

# New code, same memory
ownagent upgrade mybot --target cf

# Extensions: see what it bundles, add one, take one out (each re-bundles and redeploys)
ownagent ext list mybot --target cf
#   hello   on   ./hello-ext.mjs   tools: hello_tool
#   wiki    on   https://mcp.example/mcp
# Package extensions are code, so they are chosen at deploy time; the deployment
# records them as PACKAGE_EXTENSIONS, and `upgrade` keeps that list unless told otherwise.
ownagent create mybot --target cf --ext @scope/ext --ext ./my-ext.ts
ownagent ext install mybot ./another-ext.ts
ownagent ext remove mybot another-ext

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
--ext <pkg|path>         Bundle a pi-durable extension into the agent (repeatable; create, upgrade, ext, move)
                          create records the list; upgrade keeps it when --ext is omitted; --ext replaces it
--no-ext                  Bundle none: upgrade drops the recorded list, create starts without one
--prompt <text>          System prompt (--prompt-file <path> reads it from a file)
--token <secret>         Use this as AUTH_TOKEN (on move: the source's token; otherwise one is generated and printed)
--dry-run                Print the plan only
--yes                    Skip the type-the-name confirmation on delete
--project --region       gcp (region defaults to us-central1)
--host --port --dir      server
```

## Providers and models

Exactly five providers are offered: **Google**, **Anthropic**, **OpenAI**, **OpenRouter**, and
**Workers AI** (on a Cloudflare Worker, where the `AI` binding supplies it — no key). An agent is
created bare, with no provider, key or model. Open it, press the header's model button, and use
**+ Add** in that sheet:

- pick a provider in the form, paste its API key and press **Save** — the key is saved in the agent's
  own database (`agent_settings` on SQLite, `settings/providers` on Firestore) and is never sent back
  to a page. The provider then joins the sheet's left column; the `×` beside it switches it off and
  keeps its key for later;
- pick the model with the header's model button: it names the model new chats start on and opens a
  sheet with the switched-on providers on the left and the chosen provider's short model list on the
  right. A pick applies and is saved as the deployment's default model at once, so a new chat and any
  caller without a model of its own (`ctx.run` from an extension, Slack) start on it;
- a model newer than this build, or one outside the short list, goes in the sheet's custom field under
  the list: open **+ Custom model…**, type the model id alone (the provider column supplies the
  provider) and press **Use**. An id that already starts with the provider's prefix is taken as it is.

Keys are not read from the shell. `create` and `upgrade` never ask for one and never pass one, so a
`GEMINI_API_KEY` exported in a laptop's shell for something else cannot end up in an agent. A `move`
carries the saved keys inside the snapshot, so the destination answers on the same provider without
being set up again.

| Provider | Key | `cf` | `gcp` · `server` |
|---|---|---|---|
| Workers AI | none — the Worker's `AI` binding | built in, on by default | — |
| Google | `GEMINI_API_KEY` saved in the model sheet | yes | yes |
| OpenAI | `OPENAI_API_KEY` saved in the model sheet | yes | yes |
| Anthropic | `ANTHROPIC_API_KEY` saved in the model sheet | yes | yes |
| OpenRouter | `OPENROUTER_API_KEY` saved in the model sheet | yes | yes |

The lists are `@earendil-works/pi-ai`'s own catalogs, installed with the agent — no provider API is
called to build the picker. Each provider offers five curated chat models, its representative
first; a model outside those five is still reachable as a custom id:

| Provider | Representative | Models |
|---|---|---|
| Google | `gemini-3.5-flash-lite` | five Gemini chat models |
| Anthropic | `claude-sonnet-4-6` | five Claude models |
| OpenAI | `gpt-5.4` | five GPT/o-series models |
| Workers AI | `@cf/google/gemma-4-26b-a4b-it` | five `@cf/…` chat models |
| OpenRouter | `anthropic/claude-sonnet-5.5` | five chat models |

The representative of the first provider you switch on becomes the default model. `GET /models`
lists only the providers that are switched on (and Workers AI on `cf`), each model with the provider
that runs it:

```json
{ "default": "gemini-3.5-flash-lite",
  "models": [
    { "id": "gemini-3.5-flash-lite", "label": "Gemini 3.5 Flash Lite", "provider": "google" },
    { "id": "gemini-4-neon", "label": "Gemini 4 Neon", "provider": "google" }
  ] }
```

**Any model id runs.** `forwardedProps.model`, a saved default and a conversation's stored model
each take:

- a listed id — `gemini-3.5-flash-lite`, `@cf/qwen/qwen3.8-27b`, `anthropic/claude-sonnet-5.5`.
  A listed id wins, so the picker always resolves to the model it shows;
- `<provider>/<model-id>` — `openai/gpt-5.4`, `openrouter/x-ai/grok-4.7`, `google/gemini-4-neon`;
- anything else as a custom id — a model newer than this build. It runs on the provider it names, on
  OpenRouter for a `vendor/model` shape, and otherwise on the deployment's default provider. A
  provider the id names but that is switched off is refused; the id is never quietly sent to
  another provider.

A custom id keeps the provider's own transport but gets limits this build cannot know (128k context,
8k output), zero cost and no reasoning options, so it runs without a release and without claiming a
price it never read.

A turn before any provider is switched on is refused with a plain `400` and the sentence
`No provider is set up yet. Add a provider in the web UI's model sheet and save its API key, then pick a model.` — not a stream
that fails somewhere inside pi.

## Configuration

The agent reads its deployment settings from the environment; `create` writes them for you
(`agent.env` on a server, a Cloud Run env file on GCP, `wrangler.jsonc` `vars` on Cloudflare).
`upgrade` reads the existing ones back and changes only what you name with `--prompt` or `--token`;
an unreadable setting stays as it is. Providers, keys and the model are **not** here: they are saved
in the agent's database from the web UI (see above).

| Variable | Meaning |
|---|---|
| `STORAGE` | `memory`, `sqlite` or `firestore` |
| `AUTH_TOKEN` | The bearer token every route but `/` and `/health` requires |
| `AGENT_NAME` | The name shown by the agent |
| `SYSTEM_PROMPT` | The agent's own instructions |
| `PACKAGE_EXTENSIONS` | The `--ext` list this deployment was built with, as JSON — written by `create`/`upgrade`, read back so an upgrade keeps it and `ownagent ext` can change it |
| `PORT` | Listen port (default `8787`) |
| `HOST` | Listen host (default `127.0.0.1`) |

Leaving `AUTH_TOKEN` empty is development-only: the API then answers anyone who has the URL.
Do not do that on a public address. A deployment with no provider set up still starts — it just has
no model to answer with until its owner saves a key in the model sheet.

## HTTP surface

| Route | What it is |
|---|---|
| `GET /` | The single-page web chat. Enter `AUTH_TOKEN` once and the browser remembers it. |
| `GET /health` | Liveness — no token needed |
| `GET /models` | Models this deployment can use, each with its provider, and its default |
| `GET /settings` | The five providers: whether each is on, whether a key is saved (never the key), and the models they offer |
| `POST /settings/providers/:id` | Switch a provider on or off, or save/remove its key (`{ enabled?, apiKey? }`; `apiKey: ""` removes it) |
| `POST /settings/model` | Choose the default model (`{ model }`) — listed or a custom id |
| `POST /run` | One AG-UI 1.0 run: `threadId`, `runId`, `messages` in; SSE events out (with `Accept: application/json`, `202 { threadId, runId, operationId }` and the run continues in the background) |
| `GET /threads` | Recent threads (conversations), oldest first, each by the `threadId` a run was made on and named by its first prompt — read from the thread store, never from a transcript |
| `GET /threads/:id` | One conversation's transcript and state — the newest 50 entries, or `?limit=` up to 500. With `Accept: text/event-stream`: a `MESSAGES_SNAPSHOT` and `STATE_SNAPSHOT` of the stored thread, then every event of a run on it, live |
| `POST /threads/:id/abort` | Stop the turn that thread is running (`{ aborted: true }` once it has ended; `404` for a thread with no conversation) |
| `GET /_export` | The agent's whole state as one JSON snapshot |
| `POST /_import` | Restore a snapshot (records already present are skipped; extension switches and settings are re-applied) |
| `GET /extensions` | Built-in and package extensions plus MCP servers as one list, with the registry's tool names and a package's settings (a secret only as "saved", never its value) |
| `POST /extensions/:name/toggle` | Switch one extension on or off (`{ enabled }`), built-in or bundled |
| `POST /extensions/:name/config` | Save settings a package extension asked for (`{ config: { key: value } }`; a key left out keeps its value) |
| `/ext/<name>/*` | A package extension's own routes — see [Extensions](#extensions) |
| `GET /mcp` · `POST /mcp` | List remote MCP servers, or add one (`{ name?, url, headers? }`) |
| `POST /mcp/:id/toggle` · `POST /mcp/:id/refresh` · `DELETE /mcp/:id` | Enable or disable, reconnect, remove an MCP server |

Everything except `/`, `/health` and `/ext/<name>/*` needs `Authorization: Bearer <AUTH_TOKEN>`.

### Following a run instead of holding one

`POST /run` has two answers, chosen by `Accept`:

```
POST /run                       Accept: text/event-stream (the default)
→ 200, the run's AG-UI events as they happen, until it ends

POST /run                       Accept: application/json
→ 202 { "threadId": "…", "runId": "…", "operationId": "…" }, Location: /threads/<threadId>
GET /threads/<threadId>         Accept: text/event-stream
→ MESSAGES_SNAPSHOT, STATE_SNAPSHOT, then the run's events
```

With the JSON answer the turn runs on the agent, not on the request: the platform keeps it alive
(`ctx.waitUntil` in the Durable Object, the server's background set on Node), the model is called and
the answer is committed to the conversation whether or not the client is still connected. A client
follows it on `GET /threads/:id`, which opens with the stored transcript and state, replays the turn
in flight (the text and tool calls not committed yet), and then streams what happens next — so a
client that reconnects mid-answer continues where it stopped. A `threadId` nothing has run on opens
with empty snapshots rather than a 404, so a client can subscribe before it starts the conversation.
A prompt sent while the thread is running rides in `forwardedProps.whenBusy`: `steer` joins the
running turn, `followUp` (the default) is answered as the next one. `POST /threads/:id/abort` stops
the running turn instead (`Conversation.abort()`): it ends where it is, the part it wrote stays in
the transcript, and the event stream closes it with `RUN_FINISHED` rather than `RUN_ERROR`. The call
answers once the conversation is idle, so a `POST /run` sent after it starts a turn of its own.

On Cloud Run with request-based billing the CPU is throttled once the `202` has gone out, so a long
background turn can stall between events: run the service with CPU always allocated
(`--no-cpu-throttling`) when the JSON answer is what clients use.

## Extensions

Two kinds of extension reach the model's tool list, and the web UI's **Extensions** button shows
both, each with a switch.

| Kind | Where it comes from | What the UI does |
|---|---|---|
| **Built-in** | Ships with `ownagent`: `coding-tools` (`read` · `write` · `edit` · `bash`), `tool-search`, `codemode` | Switch it on or off. Off until you turn it on, and it cannot be removed. |
| **Package** | A `pi-durable` `Extension` bundled into the deployment: `ownagent create mybot --target gcp --ext @scope/ext --ext ./my-ext.ts` (`upgrade` takes `--ext` too) | Switch it on or off. It cannot be added or deleted at runtime. |
| **MCP** | A remote HTTP MCP server | Add one (URL, optional name, auth as a Bearer token or header rows), switch, reconnect, delete |

The built-ins are code `ownagent` already carries, so nothing is installed for them; each switch
keeps its choice the same way a package extension's does. `coding-tools` reaches the files and the
shell of the machine the agent runs on (a Node server, Cloud Run) through pi-durable's
`ExecutionEnv`. `codemode` runs model-written JavaScript that calls the agent's tools in a QuickJS
sandbox; the wasm ships inside `dist/node-server.mjs`, since a deployment has no `node_modules`.
On Cloudflare Workers neither can run (no file system, and the wasm cannot be compiled there), so
the Worker carries only `tool-search`.

A module given to `--ext` exports its extension as `default` or as `extension`, and its tools are
named as it declares them. The bundle is built around the deployment's own runtime, so the target
still needs no install step.

Package extensions are **code**, so the list is fixed when the deployment is built. That list is
recorded beside the agent's settings — `PACKAGE_EXTENSIONS` in `wrangler.jsonc` `vars`, the Cloud Run
environment, or `agent.env` — and read back from there:

| Command | What it does |
|---|---|
| `ownagent ext list mybot` | The built-in and package extensions (name, switch, tools, the `--ext` specifier each came from) and the MCP servers |
| `ownagent ext install mybot ./my-ext.ts` | Adds to the recorded list, then re-bundles and redeploys through `upgrade` |
| `ownagent ext remove mybot my-ext` | Takes one out by package, path or extension name, then redeploys |
| `ownagent upgrade mybot` | Keeps the recorded list as it is |
| `ownagent upgrade mybot --ext ./other.ts` | Replaces the list with what `--ext` names |
| `ownagent upgrade mybot --no-ext` | Drops every package extension |

`ext` asks which target when `--target` is left out, like `create`, and `--dry-run` plans without
deploying. `ownagent move` carries the list: the destination is built with the same extensions as
the source (or with `--ext` / `--no-ext` when you say so). A local path (`./my-ext.ts`) is read on
the machine that runs `ownagent`, from the directory it is run in; an npm package name is resolved
from `node_modules` there.

Each switch lives in the agent's database — the Durable Object's SQLite, the server's SQLite file,
or Firestore — so a restart keeps it, and `/_export` · `/_import` carry it when the agent moves.

### Extension settings and routes

An `ownagent` extension is a `pi-durable` `Extension` with two optional additions; one that has
neither is a plain `pi-durable` extension and works as before:

```ts
export default {
  ...piExtension,                       // name, tools, sections, hooks, tasks, …
  config: [                             // the owner fills these in the Extensions drawer
    { key: "apiKey", label: "API key", secret: true },
    { key: "channel", label: "Channel" }
  ],
  fetch: async (request, ctx) => {      // /ext/<name>/… , with the request as it was sent
    const detail = await ctx.run({ threadId: "inbox", message: request.headers.get("X-Text") ?? "" });
    ctx.waitUntil(sendReceipt(detail.text));   // background work the runtime keeps alive
    return Response.json({ ok: true });
  }
};
```

- `ctx.config` is every saved setting, secrets included. `GET /extensions` shows non-secret values
  and only whether a secret is saved, so a key never travels back to a browser.
- `ctx.run()` puts a message on a thread and returns `{ threadId, status, text, reason?, model? }` —
  the same thread mapping and model choice `POST /run` uses: the default model and the keys saved in
  the web UI, so an extension or a Slack message runs on what the owner set up in the browser.
- `ctx.waitUntil()` keeps work going after the response: a Durable Object's `ctx.waitUntil` on
  Cloudflare, logged-and-continued in the Node server.
- `/ext/<name>/*` is **not** behind `AUTH_TOKEN`: it is for webhooks, whose sender verifies itself
  (a signature over the exact bytes, so the request reaches `fetch` untouched). An unknown name or
  an extension without `fetch` is 404; a switched-off one is 503, so its webhook stops with it.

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
| `cf` | Cloudflare Worker + `Agent` Durable Object; Workers AI (on by default) plus any provider switched on in the model sheet | The object's SQLite (`pi_*` tables, `agent_settings`) | Goes with the Worker |
| `gcp` | Cloud Run service (1 instance, public, API locked by token) | Firestore database `agent-<name>` (`pi_*` collections) | Service and its `agent-<name>` database, in one go |
| `server` | Node process at `~/.ownagent/agents/<name>/` (SSH for a remote host) | `data/agent.sqlite` under that folder | Stops the process and removes the folder |

One database per agent, in every target, and each layer's part of it is named for its owner:
`pi-durable`'s conversations, entries, tasks, submissions and documents are the `pi_` tables (a
SQLite file or the Durable Object's database) or the `pi_` collections (Firestore), while the
agent's own tables — the AG-UI threads, the MCP servers and the package extension switches — keep
their names (`agui_threads`, `mcp_servers`, `package_extensions`; `aguiThreads`, `mcpServers`,
`extensions`). A thread is one row, or one `aguiThreads` document: the conversation it continues,
the state it keeps between runs, and the title its conversation is listed by. A backup, a move or
a delete is therefore one file or one database, and nothing of one layer can be left behind on its
own.

Cloud Run runs with `--max-instances=1` for correctness, not for cost: `pi-durable` assumes one
process writes a store. Requests get a 3600 s timeout and 512 MiB.

## Development

```bash
npm install
npm run check     # tsc for the Node side and for the Worker side
npm run build     # dist/cf-worker.mjs · dist/node-server.mjs · dist/cli.mjs
npm test          # ownership/move, AG-UI and routes, Firestore names, server (SQLite and memory), extensions, web UI, CLI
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
│   ├── routes.ts         /health · /models · /threads · /threads/:id · /threads/:id/abort · /run · /_export · /_import · /extensions · /ext/<name>/* · /mcp · /
│   ├── live.ts           a running turn's events, and the streams that follow them
│   ├── models.ts         the five providers and their catalogs (from pi-ai), picker order
│   ├── settings.ts       provider switches, saved keys and the chosen model — the DB and /settings
│   ├── providers.ts      the pi-ai provider factories a process builds
│   ├── registry.ts       the pi Models registry: listed and custom model ids
│   ├── mcp.ts            remote MCP servers and their tools
│   ├── extensions.ts     built-in and bundled package extensions, their switches, settings and /ext/<name>
│   ├── builtins.node.ts  built-in extensions of a Node runtime (coding-tools · tool-search · codemode)
│   ├── builtins.worker.ts built-in extensions of a Worker (tool-search)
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
    └── lib/              gcloud · Firestore Admin REST · --ext bundling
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
- A `/_export` snapshot contains every conversation, the **header values of your MCP servers**
  (which may be credentials), the extension switches, and the **provider API keys saved in the model sheet**
  (that is what lets `move` keep the agent answering on the same provider). It sits behind
  `AUTH_TOKEN` and `ownagent move` passes it in memory, but a snapshot you saved to disk must be
  treated like a secret. A key is never handed back by `GET /settings` — only whether one is saved.
- Storage names changed once, in both layouts: a `server` agent kept pi's data in a second file
  (`data/pi.sqlite`), and a `gcp` agent's database was `<name>-db`; now there is one file
  (`data/agent.sqlite`) and one database (`agent-<name>`). An agent made by an older version is not
  migrated automatically — before upgrading it, take its state (`GET /_export`) and put it back into
  the new one (`POST /_import`); the snapshots are the same format (`ownagent move` carries them
  between two agents). The old file or database is left where it is: it is simply no longer read.

## License

MIT
