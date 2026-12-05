/**
 * The web chat at `GET /`: one HTML page, no build step, no CDN, styled like a
 * ChatGPT conversation. The owner opens the agent's URL, enters `AUTH_TOKEN`
 * once, and talks to it; the page keeps the token in this browser's
 * `localStorage`.
 *
 * Layout: a collapsible left sidebar of conversations with `New chat`, `Extensions`
 * and `Log out` at its foot, a slim header with the agent's name and the model
 * button, a centered 760px conversation column, and a centered composer. The
 * model button names the model a run uses and opens the model sheet: the
 * providers this deployment can run on the left, the chosen provider's curated
 * models on the right, and a field beneath them for any other model id. A pick
 * applies and is remembered at once, and `+ Add Provider` in the sheet's head
 * folds a small form where another provider and its key are saved. Below 768px
 * the sidebar becomes an overlay drawer and the page keeps the safe-area
 * insets of a notched phone. Light and dark follow the system.
 * Picking a conversation follows it from `GET /threads/:id` with `Accept:
 * text/event-stream`: the stored transcript and state arrive as the stream's
 * first events — the transcript drawn as the conversation, the state kept for
 * the next run rather than opening a turn — and every event of a run on that
 * thread follows as it happens.
 *
 * Answers are rendered as escaped markdown — headings, emphasis, inline and
 * fenced code (with a copy button per block), lists, quotes, tables and
 * http(s) links — so nothing a model writes can inject markup. Enter sends,
 * Shift+Enter breaks the line, and a composing IME (Korean, Japanese, Chinese)
 * never sends on the Enter that commits its composition. The composer's button
 * is the messenger's: while a turn runs and the box is empty it is Stop, which
 * ends the turn on the agent (`POST /threads/:id/abort`) and keeps the part of
 * the answer already written; with text in the box it is Send again, and
 * sending stops the running turn and starts this message as a turn of its own,
 * so its answer is drawn under the message just sent instead of being appended
 * to the old turn. A turn runs on the agent whether or not this page is
 * watching it, so a stop is a real stop, not a dropped connection.
 *
 * A run is `POST /run` with `Accept: application/json`, answered `202` once the
 * prompt is admitted; its events come back on the conversation's subscription
 * instead of on the request. When that stream drops — the phone went to
 * background, the network changed — the page waits quietly and reopens it,
 * immediately with a short backoff and at once when the tab is visible again;
 * the reopened stream repeats the transcript and replays the turn in flight,
 * so the answer continues where it stopped rather than restarting.
 *
 * It reads the whole AG-UI 1.0 event set: each family is applied as it arrives —
 * the thinking process into a collapsible `Thinking` block, the answer into the
 * transcript, tool calls and results into their own blocks, and state
 * snapshots and deltas, activity, subagent and custom events without breaking
 * the stream. Kept to plain HTML/CSS/JS so the page stays small and the worker
 * bundle barely moves.
 *
 * The `Extensions` drawer holds both kinds of extension as one list of cards:
 * package extensions bundled at deploy time (`ownagent create --ext`), switched
 * on or off through `/extensions/:name/toggle`, and MCP servers, added,
 * reconnected and deleted through `/mcp*`. A card carries the name, a
 * Package/MCP badge, a switch and the tool names folded behind a `N tools`
 * pill; an MCP server adds its status pill, one-line URL and error line. The
 * `+ Add server` form stays closed until asked for, so browsing the list stays
 * compact, and asks for authentication as None, a Bearer token or custom
 * header rows rather than a JSON blob while still posting
 * `{ name, url, headers }`.
 *
 * When the worker has `AUTH_TOKEN` set, `/models`, `/threads` and `/run` answer 401
 * until the page carries it: the token is kept in `localStorage` (`own_token`)
 * and sent as `Authorization: Bearer …`, and a 401 opens a one-field prompt for
 * it and repeats the request that got it.
 */
const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<meta name="theme-color" content="#ffffff" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#212121" media="(prefers-color-scheme: dark)">
<title>__NAME__</title>
<style>
:root{
 --bg:#ffffff;--panel:#f9f9f9;--fg:#0d0d0d;--dim:#6b6b6b;--line:#e6e6e6;--hover:#ececec;
 --bubble:#f4f4f4;--accent:#0d0d0d;--accent-fg:#ffffff;--code:#f7f7f7;--inline:#f0f0f0;
 --link:#2563eb;--err:#b91c1c;--shadow:0 2px 12px rgba(0,0,0,.07);
 --ok:#15803d;--ok-bg:#e8f6ee;--warn:#a16207;--warn-bg:#fdf4e3;--err-bg:#fdeeee;--err-line:#f6d4d4;
 --sans:-apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,"Apple SD Gothic Neo","Malgun Gothic",sans-serif;
 --mono:ui-monospace,SFMono-Regular,Menlo,Consolas,"Liberation Mono",monospace;
}
@media (prefers-color-scheme:dark){
:root{
 --bg:#212121;--panel:#171717;--fg:#ececec;--dim:#a8a8a8;--line:#333333;--hover:#2a2a2a;
 --bubble:#2f2f2f;--accent:#ffffff;--accent-fg:#0d0d0d;--code:#171717;--inline:#2f2f2f;
 --link:#7aa7ff;--err:#f87171;--shadow:0 2px 12px rgba(0,0,0,.4);
 --ok:#4ade80;--ok-bg:#16301f;--warn:#fbbf24;--warn-bg:#33280f;--err-bg:#3a1c1c;--err-line:#5a2a2a;
}
}
*{box-sizing:border-box}
html,body{height:100%}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.6 var(--sans);
 -webkit-text-size-adjust:100%;-webkit-tap-highlight-color:transparent}
#app{display:flex;height:100dvh;overflow:hidden}
button{font:inherit;color:inherit}

/* ── Sidebar ─────────────────────────────────────────────────────────── */
#sidebar{flex:none;width:260px;background:var(--panel);border-right:1px solid var(--line);
 display:flex;flex-direction:column;gap:6px;padding:10px 8px;z-index:30;
 padding-top:calc(10px + env(safe-area-inset-top));
 padding-bottom:calc(10px + env(safe-area-inset-bottom))}
.sb-top{display:flex;gap:6px;align-items:center}
.new-chat{flex:1;display:flex;align-items:center;gap:8px;padding:9px 10px;border-radius:10px;
 border:0;background:transparent;cursor:pointer;font-size:14px;font-weight:500;text-align:left}
.new-chat:hover{background:var(--hover)}
.new-chat .plus{font-size:16px;line-height:1;color:var(--dim)}
.icon{flex:none;display:inline-flex;align-items:center;justify-content:center;width:34px;height:34px;
 border:0;border-radius:8px;background:transparent;cursor:pointer;font-size:16px;color:var(--dim)}
.icon:hover{background:var(--hover);color:var(--fg)}
#sb-close{display:none}
.sb-label{font-size:11px;font-weight:600;letter-spacing:.04em;text-transform:uppercase;
 color:var(--dim);padding:10px 10px 2px}
.threads{flex:1;min-height:0;overflow-y:auto;display:flex;flex-direction:column;gap:2px;
 overscroll-behavior:contain;margin:0 -2px;padding:0 2px}
.thread-item{display:block;width:100%;text-align:left;border:0;background:transparent;cursor:pointer;
 border-radius:10px;padding:8px 10px;overflow:hidden}
.thread-item:hover{background:var(--hover)}
.thread-item.active{background:var(--hover)}
.thread-item .t-label{display:block;font-size:13.5px;line-height:1.4;white-space:nowrap;
 overflow:hidden;text-overflow:ellipsis;color:var(--fg)}
.thread-item .t-meta{display:block;font-size:11px;color:var(--dim);margin-top:2px}
.sb-empty{color:var(--dim);font-size:13px;padding:8px 10px;margin:0}
.sb-foot{flex:none;display:flex;gap:6px;border-top:1px solid var(--line);padding-top:8px}
.sb-btn{flex:1;padding:8px 10px;border-radius:9px;border:1px solid var(--line);background:transparent;
 cursor:pointer;font-size:12.5px;color:var(--dim)}
.sb-btn:hover{background:var(--hover);color:var(--fg)}
#scrim{position:fixed;inset:0;background:rgba(0,0,0,.45);opacity:0;pointer-events:none;
 transition:opacity .2s ease;z-index:25}

/* ── Main column ─────────────────────────────────────────────────────── */
#main{flex:1;min-width:0;display:flex;flex-direction:column;height:100dvh}
#topbar{flex:none;display:flex;align-items:center;gap:10px;padding:0 12px;
 height:calc(52px + env(safe-area-inset-top));padding-top:env(safe-area-inset-top)}
#topbar h1{flex:1;min-width:0;margin:0;font-size:15px;font-weight:600;white-space:nowrap;
 overflow:hidden;text-overflow:ellipsis}
/* The model picker is one button: it names the model a run uses and opens the
   sheet that changes it. The name gives up width before anything else on the
   bar does, so the header stays one line on a phone. */
#model-btn{flex:0 1 auto;display:inline-flex;align-items:center;gap:5px;min-width:0;max-width:38vw;
 font-size:13px;color:var(--dim);background:transparent;border:1px solid var(--line);
 border-radius:8px;padding:5px 8px;cursor:pointer;overflow:hidden;text-overflow:ellipsis;
 white-space:nowrap}
#model-btn:hover{color:var(--fg);background:var(--hover)}
#model-label{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#model-btn .caret{flex:none;font-size:9px;opacity:.7}
#log{flex:1;min-height:0;overflow-y:auto;overscroll-behavior:contain;-webkit-overflow-scrolling:touch}
.column{max-width:760px;margin:0 auto;padding:16px 16px 28px;display:flex;flex-direction:column;
 gap:22px;min-height:100%}
#welcome{margin:auto;text-align:center;padding:32px 8px 48px;max-width:520px}
#welcome .mark{font-size:28px;color:var(--dim);margin-bottom:14px}
#welcome h2{margin:0 0 8px;font-size:26px;font-weight:600;letter-spacing:-.01em}
#welcome p{margin:0;color:var(--dim);font-size:14.5px}

/* ── Turns ───────────────────────────────────────────────────────────── */
.turn{display:flex;flex-direction:column;min-width:0}
.turn.user{align-items:flex-end}
.bubble{max-width:82%;background:var(--bubble);padding:10px 16px;border-radius:20px;
 white-space:pre-wrap;word-break:break-word;font-size:15px}
.turn.ai{align-items:stretch}
.content{min-width:0;display:flex;flex-direction:column;gap:10px}
.status{font-size:13px;color:var(--dim);display:flex;align-items:center;gap:7px}
.status:empty{display:none}
/* A run's progress is three small dots that rise and fade in turn — no words. */
.status.busy{gap:5px}
.status .dot{width:5px;height:5px;border-radius:50%;background:currentColor;opacity:.2;
 animation:dots 1.2s ease-in-out infinite}
.status .dot:nth-child(2){animation-delay:.16s}
.status .dot:nth-child(3){animation-delay:.32s}
/* The status line sits below the blocks a run has drawn, not above them. */
.content:not(:empty)+.status{margin-top:10px}
@keyframes dots{0%,100%{opacity:.2;transform:translateY(0)}50%{opacity:1;transform:translateY(-2px)}}
@media (prefers-reduced-motion:reduce){.status .dot{animation:none;opacity:.45}}
.note{font-size:13px;color:var(--dim);margin:0}
.meta{font-size:12px;color:var(--dim);margin:0}
.err{color:var(--err)}
.msg-actions{display:flex;gap:6px;margin-top:-2px}
.ghost-btn{border:0;background:transparent;color:var(--dim);font-size:12px;padding:3px 7px;
 border-radius:7px;cursor:pointer}
.ghost-btn:hover{background:var(--hover);color:var(--fg)}
.ghost-btn:disabled{opacity:.6;cursor:default}

/* ── Markdown ────────────────────────────────────────────────────────── */
.answer{word-break:break-word;overflow-wrap:anywhere;font-size:15px;line-height:1.7}
.answer>:first-child{margin-top:0}
.answer>:last-child{margin-bottom:0}
.answer p{margin:0 0 13px}
.answer h1,.answer h2,.answer h3{margin:22px 0 9px;line-height:1.3;font-weight:650;letter-spacing:-.01em}
.answer h1{font-size:1.35em}
.answer h2{font-size:1.18em}
.answer h3{font-size:1.04em}
.answer ul,.answer ol{margin:0 0 13px;padding-left:23px}
.answer li{margin:3px 0}
.answer li>ul,.answer li>ol{margin:4px 0}
.answer blockquote{margin:0 0 13px;padding:2px 0 2px 14px;border-left:3px solid var(--line);color:var(--dim)}
.answer hr{border:0;border-top:1px solid var(--line);margin:18px 0}
.answer a{color:var(--link);text-decoration:none}
.answer a:hover{text-decoration:underline}
.answer code{background:var(--inline);padding:2px 5px;border-radius:5px;font-family:var(--mono);font-size:.86em}
.answer .code{margin:2px 0 14px;background:var(--code);border:1px solid var(--line);border-radius:12px;overflow:hidden}
.code-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:5px 8px 5px 12px;
 border-bottom:1px solid var(--line);font-size:12px;color:var(--dim)}
.code-lang{font-family:var(--mono);letter-spacing:.02em}
.code pre{margin:0;padding:12px 14px;overflow-x:auto}
.answer .code code{display:block;background:none;padding:0;border-radius:0;font-size:12.5px;line-height:1.55;white-space:pre;min-width:0}
.table-wrap{overflow-x:auto;margin:0 0 14px}
.answer table{border-collapse:collapse;font-size:14px}
.answer th,.answer td{border:1px solid var(--line);padding:6px 11px;text-align:left;vertical-align:top}
.answer th{background:var(--panel);font-weight:600}

/* Collapsible detail blocks: thinking, tool calls and activities share one
   shape and one rule set — a quiet line that opens in place. */
details.reason,details.tool,details.act{border:0;border-radius:10px;
 padding:5px 8px;margin:0 -8px;font-size:13px;color:var(--dim)}
details.reason:hover,details.tool:hover,details.act:hover{background:var(--hover)}
details[open]{background:transparent}
details.reason>summary,details.tool>summary,details.act>summary{
 cursor:pointer;list-style:none;display:flex;align-items:center;gap:7px;color:var(--dim);
 font-size:13px;user-select:none;min-width:0}
summary::-webkit-details-marker{display:none}
summary::before{content:"\\25B8";font-size:10px;flex:none;transition:transform .15s ease}
details[open]>summary::before{transform:rotate(90deg)}
details[open]>summary{margin-bottom:8px}
.reason-body,.act-body,.tool-args,.tool-result{color:var(--fg);white-space:pre-wrap;
 word-break:break-word;font-size:13px}
.reason-body{color:var(--dim);line-height:1.65;padding-right:4px}
.tool-args,.tool-result{font-family:var(--mono);font-size:12px;color:var(--dim);max-height:260px;
 overflow:auto;background:var(--code);border:1px solid var(--line);border-radius:8px;
 padding:8px 10px;margin-top:6px}

/* ── Composer ────────────────────────────────────────────────────────── */
.composer-wrap{flex:none;padding:6px 12px calc(8px + env(safe-area-inset-bottom))}
.composer{max-width:760px;margin:0 auto;display:flex;align-items:flex-end;gap:8px;
 border:1px solid var(--line);border-radius:26px;background:var(--bg);box-shadow:var(--shadow);
 padding:6px 6px 6px 16px}
#text{flex:1;min-width:0;border:0;outline:0;background:transparent;color:inherit;font:inherit;
 resize:none;padding:8px 0;max-height:200px;line-height:1.5;overflow-y:auto;display:block}
#send{flex:none;width:36px;height:36px;border-radius:50%;border:0;background:var(--accent);
 color:var(--accent-fg);display:inline-flex;align-items:center;justify-content:center;cursor:pointer;
 transition:opacity .15s ease}
#send:disabled{opacity:.35;cursor:default}
.hint{max-width:760px;margin:6px auto 0;text-align:center;font-size:11px;color:var(--dim)}

/* ── Sheets and dialogs ──────────────────────────────────────────────── */
.sheet{position:fixed;inset:0;display:none;align-items:flex-end;justify-content:center;padding:16px;
 background:rgba(0,0,0,.5);z-index:40}
.sheet.on{display:flex}
.card{width:100%;max-width:560px;max-height:86dvh;overflow:auto;background:var(--bg);
 border:1px solid var(--line);border-radius:16px;padding:16px;display:flex;flex-direction:column;gap:10px}
.card-head{display:flex;align-items:center;gap:8px}
.card-head strong{flex:1;font-size:16px}
.stack{display:flex;flex-direction:column;gap:8px;margin:0}
.stack input{border:1px solid var(--line);border-radius:10px;padding:9px 11px;background:transparent;
 font:inherit;font-size:14px;min-width:0}
.stack input:focus{outline:2px solid var(--line)}
.primary{border:0;border-radius:10px;padding:10px 12px;background:var(--accent);color:var(--accent-fg);
 font-weight:600;cursor:pointer}
/* The Extensions drawer: one card per extension — name with its Package/MCP
   badge, an MCP server's status pill and one-line URL, a switch, a collapsible
   tool list and, for an MCP server, its reconnect and delete buttons. */
.mcp-card{padding:0;gap:0;max-width:600px}
.mcp-card .card-head{padding:13px 16px;border-bottom:1px solid var(--line);gap:8px;
 position:sticky;top:0;background:var(--bg);z-index:1}
.mcp-body{padding:14px 16px 16px;display:flex;flex-direction:column;gap:10px}
.mcp-body #ext-msg:empty{display:none}
.mcp-addbtn{flex:none;border:1px solid var(--line);border-radius:999px;background:transparent;
 color:var(--fg);font-size:12.5px;font-weight:500;padding:5px 11px;cursor:pointer}
.mcp-addbtn:hover{background:var(--hover)}
.mcp-addbtn[aria-expanded=true]{background:var(--hover)}
.mcp-list{display:flex;flex-direction:column;gap:8px}
.mcp-item{border:1px solid var(--line);border-radius:14px;padding:11px 12px;
 display:flex;flex-direction:column;gap:2px;min-width:0}
.mcp-top{display:flex;align-items:center;gap:8px;min-width:0}
.mcp-name{font-size:14px;font-weight:600;min-width:0;white-space:nowrap;
 overflow:hidden;text-overflow:ellipsis}
.pill{flex:none;display:inline-flex;align-items:center;gap:5px;font-size:11px;font-weight:600;
 padding:2px 8px;border-radius:999px;border:1px solid var(--line);background:var(--panel);
 color:var(--dim);white-space:nowrap}
.pill::before{content:"";width:6px;height:6px;border-radius:50%;background:currentColor}
.pill.ok{color:var(--ok);background:var(--ok-bg);border-color:transparent}
.pill.warn{color:var(--warn);background:var(--warn-bg);border-color:transparent}
.pill.bad{color:var(--err);background:var(--err-bg);border-color:transparent}
.pill.tools{margin:0;font-weight:500;background:transparent}
.pill.tools::before{display:none}
.mcp-top .switch{margin-left:auto}
.switch{flex:none;position:relative;width:36px;height:20px;padding:0;border:0;border-radius:999px;
 background:var(--line);cursor:pointer;transition:background .15s ease}
.switch::after{content:"";position:absolute;top:3px;left:3px;width:14px;height:14px;border-radius:50%;
 background:var(--bg);box-shadow:0 1px 2px rgba(0,0,0,.25);transition:transform .15s ease}
.switch[aria-checked=true]{background:var(--accent)}
.switch[aria-checked=true]::after{transform:translateX(16px);background:var(--accent-fg)}
.switch:disabled{opacity:.45;cursor:default}
.mcp-url{margin:0;font-family:var(--mono);font-size:11.5px;color:var(--dim);
 white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.mcp-err{margin:8px 0 0;font-size:12px;line-height:1.5;color:var(--err);background:var(--err-bg);
 border:1px solid var(--err-line);border-radius:9px;padding:6px 9px;word-break:break-word}
.mcp-foot{display:flex;align-items:center;gap:8px;margin-top:9px;min-height:26px}
.mcp-actions{flex:none;display:flex;gap:4px;margin-left:auto}
.mcp-icon{flex:none;width:28px;height:28px;padding:0;border:0;border-radius:8px;background:transparent;
 color:var(--dim);display:inline-flex;align-items:center;justify-content:center;cursor:pointer}
.mcp-icon:hover{background:var(--hover);color:var(--fg)}
.mcp-icon.danger:hover{background:var(--err-bg);color:var(--err)}
.mcp-icon:disabled{opacity:.45;cursor:default}
.mcp-tools{font-size:12px;min-width:0}
.mcp-tools>summary{list-style:none;cursor:pointer;display:inline-flex;align-items:center;gap:6px;
 color:var(--dim);user-select:none;border-radius:999px}
.mcp-tools>summary::-webkit-details-marker{display:none}
.mcp-tools>summary:hover .pill{background:var(--hover)}
.mcp-tools>summary::after{content:"\\25BE";font-size:9px;transition:transform .15s ease}
.mcp-tools[open]>summary::after{transform:rotate(180deg)}
.mcp-chips{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px}
.chip{font-family:var(--mono);font-size:11.5px;color:var(--dim);background:var(--code);
 border:1px solid var(--line);border-radius:7px;padding:2px 7px;word-break:break-all}
.mcp-empty{border:1px dashed var(--line);border-radius:14px;padding:22px 14px;text-align:center}
.mcp-empty strong{display:block;font-size:14px;font-weight:600;margin-bottom:4px}
.mcp-empty p{margin:0;font-size:12.5px;color:var(--dim)}
/* A package extension's settings: one input per declared field, under the
   card's name row, with its Save. */
.mcp-config{display:flex;flex-direction:column;gap:8px;margin-top:10px;padding-top:10px;
 border-top:1px solid var(--line)}
.mcp-config input{border:1px solid var(--line);border-radius:10px;padding:8px 10px;
 background:transparent;color:inherit;font:inherit;font-size:13.5px;min-width:0}
.mcp-config input:focus{outline:2px solid var(--link);outline-offset:-1px}
.mcp-config .mcp-save{align-self:flex-start;padding:7px 14px;font-size:13px}
.mcp-clear{align-self:flex-start;border:0;padding:0;background:transparent;color:var(--dim);
 font-size:11.5px;text-decoration:underline;cursor:pointer}
.mcp-clear:hover{color:var(--err)}
.mcp-clear:disabled{opacity:.5;cursor:default}
.mcp-add{display:none;flex-direction:column;gap:10px;border:1px solid var(--line);border-radius:14px;
 padding:12px;background:var(--panel)}
.mcp-add.on{display:flex;animation:mcp-in .16s ease}
@keyframes mcp-in{from{opacity:0;transform:translateY(-4px)}to{opacity:1;transform:none}}
.mcp-field{display:flex;flex-direction:column;gap:4px;font-size:12px;color:var(--dim)}
.mcp-field em{font-style:normal;opacity:.7}
.mcp-add input{border:1px solid var(--line);border-radius:10px;padding:9px 11px;background:var(--bg);
 color:inherit;font:inherit;font-size:14px;min-width:0}
.mcp-add input:focus,.mcp-select:focus{outline:2px solid var(--link);outline-offset:-1px}
.mcp-add input::placeholder{color:var(--dim);opacity:.75}
.mcp-add [hidden]{display:none}
.mcp-select{border:1px solid var(--line);border-radius:10px;padding:9px 11px;background:var(--bg);
 color:inherit;font:inherit;font-size:14px;min-width:0;cursor:pointer}
.mcp-hrows{display:flex;flex-direction:column;gap:6px}
.mcp-hrows:empty{display:none}
.mcp-hrow{display:flex;align-items:center;gap:6px}
.mcp-hrow input{flex:1}
.mcp-hrow .mcp-hkey{flex:0 0 38%}
.mcp-hdel{flex:none;width:28px;height:28px;padding:0;border:0;border-radius:8px;background:transparent;
 color:var(--dim);cursor:pointer;font-size:14px;line-height:1}
.mcp-hdel:hover{background:var(--hover);color:var(--err)}
.mcp-addheader{align-self:flex-start;border:1px dashed var(--line);border-radius:8px;background:transparent;
 color:var(--dim);font-size:12px;padding:5px 10px;cursor:pointer}
.mcp-addheader:hover{background:var(--hover);color:var(--fg)}
.mcp-add-actions{display:flex;align-items:center;justify-content:flex-end;gap:8px}
.mcp-add-actions .primary{padding:8px 14px;font-size:13.5px}
.mcp-hint{margin:0;font-size:11.5px;line-height:1.5;color:var(--dim)}
.mcp-hint code{font-family:var(--mono);font-size:11px;background:var(--inline);padding:1px 4px;border-radius:4px}
/* Provider setup: one quiet inline form inside the model sheet — the
   provider, its key, Cancel and Save. The key goes one way: it is saved in the
   agent's database and never sent back to a page. */
#setup-hint{color:var(--dim);font-size:13.5px;margin-top:10px}
#setup-hint a{color:var(--link);cursor:pointer}
/* The model sheet: one quiet 480px card split in two — a narrow Providers
   column on the left, the chosen provider's curated models as borderless menu
   rows on the right — with a field under the list for any other model id. A
   model row, or an id typed into that field and entered, applies and remembers
   at once, so the sheet carries no Save. */
.model-card{max-width:480px}
.model-body{display:flex;gap:10px;min-height:176px}
.model-providers{flex:0 0 36%;min-width:0;display:flex;flex-direction:column;gap:1px;
 padding-right:8px;border-right:1px solid var(--line)}
.model-provider{display:flex;align-items:center;gap:2px;min-width:0;border-radius:8px;
 padding:0 2px 0 9px}
.model-provider:hover{background:var(--panel)}
.model-provider.on{background:var(--hover)}
.model-provider-pick{flex:1;min-width:0;text-align:left;border:0;background:transparent;
 color:var(--dim);font:inherit;font-size:13px;padding:7px 0;cursor:pointer;
 white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.model-provider:hover .model-provider-pick{color:var(--fg)}
.model-provider.on .model-provider-pick{color:var(--fg);font-weight:600}
.provider-off{flex:none;width:22px;height:22px;padding:0;border:0;border-radius:6px;
 background:transparent;color:var(--dim);font-size:13px;line-height:1;cursor:pointer;opacity:.5}
.model-provider:hover .provider-off,.model-provider.on .provider-off{opacity:1}
.provider-off:hover{background:var(--bg);color:var(--err)}
.model-main{flex:1;min-width:0;display:flex;flex-direction:column;gap:8px}
.model-list{display:flex;flex-direction:column;gap:1px}
.model-item{display:flex;align-items:center;gap:6px;width:100%;text-align:left;min-width:0;
 border:0;border-radius:8px;padding:7px 9px;background:transparent;color:var(--fg);
 font:inherit;font-size:13px;cursor:pointer}
.model-item:hover{background:var(--panel)}
.model-item .model-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.model-item.on{background:var(--hover);font-weight:600}
.model-item.on::after{content:"\\2713";flex:none;color:var(--dim);font-size:12px;font-weight:400}
.model-empty{margin:auto 0;padding:8px 2px;text-align:center}
.model-empty p{margin:0 0 9px;font-size:12.5px;line-height:1.5;color:var(--dim)}
.model-empty .mcp-addbtn{font-size:12px}
.model-custom-wrap{display:flex;margin-top:auto}
.model-custom-wrap[hidden]{display:none}
.model-custom-wrap input{flex:1;min-width:0;border:1px solid var(--line);border-radius:9px;
 padding:7px 9px;background:var(--bg);color:inherit;font:inherit;font-size:13px}
.model-custom-wrap input:focus{outline:2px solid var(--link);outline-offset:-1px}
.model-custom-wrap input::placeholder{color:var(--dim);opacity:.8}
.badge{flex:none;font-size:10px;font-weight:600;letter-spacing:.03em;text-transform:uppercase;
 color:var(--dim);border:1px solid var(--line);border-radius:999px;padding:1px 7px}
#auth .card{max-width:340px}
#auth strong{font-size:16px}

/* ── Responsive ──────────────────────────────────────────────────────── */
@media (max-width:767px){
 #sidebar{position:fixed;top:0;bottom:0;left:0;width:280px;max-width:86vw;
  transform:translateX(-100%);transition:transform .22s ease;box-shadow:0 0 24px rgba(0,0,0,.28)}
 body.sb-open #sidebar{transform:none}
 body.sb-open #scrim{opacity:1;pointer-events:auto}
 #sb-close{display:inline-flex}
 .column{padding:12px 14px 24px}
 #welcome h2{font-size:23px}
 .hint{display:none}
}
@media (min-width:768px){
 #scrim{display:none}
 body.sb-collapsed #sidebar{display:none}
 .sheet{align-items:center}
}
/* On a phone the menu, the agent's name and the one model button share a
   single line: the name keeps its place and shrinks, and the model button
   ellipsizes its label instead of wrapping the bar. */
@media (max-width:600px){
 #topbar{flex-wrap:nowrap;height:calc(52px + env(safe-area-inset-top));
  gap:6px;padding:0 8px;padding-top:env(safe-area-inset-top)}
 #topbar h1{display:block;flex:1;min-width:0;font-size:14px}
 #model-btn{flex:0 1 auto;min-width:0;max-width:44vw}
}
/* A phone is too narrow for two columns: the providers become one wrapped row
   of pills above the models instead of a side column. */
@media (max-width:520px){
 .model-card{max-width:100%}
 .model-body{flex-direction:column;gap:10px;min-height:0}
 .model-providers{flex:none;flex-direction:row;flex-wrap:wrap;gap:6px;padding:0 0 2px;
  border-right:0}
 .model-provider{width:auto;max-width:100%;border:1px solid var(--line);border-radius:999px;
  padding:0 2px 0 9px}
 .model-provider.on{background:var(--hover);border-color:transparent}
 .model-provider-pick{padding:4px 0;font-size:12.5px}
 .provider-off{width:20px;height:20px}
 .model-empty{margin:10px 0}
}
</style>
</head>
<body>
<div id="app">
 <aside id="sidebar" aria-label="Conversations">
  <div class="sb-top">
   <button id="new" type="button" class="new-chat"><span class="plus">+</span> New chat</button>
   <button id="sb-close" type="button" class="icon" aria-label="Close sidebar">&#10005;</button>
  </div>
  <div class="sb-label">Chats</div>
  <nav id="thread-list" class="threads" aria-label="Chats"></nav>
  <div class="sb-foot">
   <button id="ext-open" type="button" class="sb-btn">Extensions</button>
   <button id="lock" type="button" class="sb-btn" title="Log out and clear the saved token">Log out</button>
  </div>
 </aside>
 <div id="scrim" aria-hidden="true"></div>
 <main id="main">
  <header id="topbar">
   <button id="sb-toggle" type="button" class="icon" aria-label="Toggle sidebar" title="Toggle sidebar">&#9776;</button>
   <h1>__NAME__</h1>
   <button id="model-btn" type="button" aria-label="Select model" aria-haspopup="dialog"
    aria-controls="model-sheet" title="Select model"><span id="model-label">No model</span><span class="caret" aria-hidden="true">&#9662;</span></button>
  </header>
  <div id="log" role="log" aria-live="polite">
   <div class="column" id="column">
    <div id="welcome">
     <div class="mark">&#10022;</div>
     <h2>What can I help with?</h2>
     <p>Ask anything. Your agent keeps every conversation, and you can pick one up from the sidebar.</p>
     <p id="setup-hint" hidden>No provider is set up yet. <a id="setup-open" role="button" tabindex="0">Add a provider</a> and save an API key, then pick a model.</p>
    </div>
   </div>
  </div>
  <div class="composer-wrap">
   <form id="form" class="composer">
    <textarea id="text" rows="1" autocomplete="off" enterkeyhint="send" aria-label="Message" placeholder="Message __NAME__"></textarea>
    <button id="send" type="button" aria-label="Send" title="Send"></button>
   </form>
   <p class="hint">Enter to send &#183; Shift+Enter for a new line</p>
  </div>
 </main>
</div>
<div id="ext-sheet" class="sheet" role="dialog" aria-modal="true" aria-labelledby="ext-title">
 <div class="card mcp-card">
  <header class="card-head">
   <strong id="ext-title">Extensions</strong>
   <button id="ext-add-open" type="button" class="mcp-addbtn" aria-expanded="false" aria-controls="ext-form">+ Add server</button>
   <button id="ext-close" type="button" class="icon" aria-label="Close" title="Close">&#10005;</button>
  </header>
  <div class="mcp-body">
   <form id="ext-form" class="mcp-add" aria-label="Add MCP server">
    <label class="mcp-field"><span>Name <em>optional</em></span>
     <input id="ext-name" placeholder="DeepWiki" autocomplete="off"></label>
    <label class="mcp-field"><span>Server URL</span>
     <input id="ext-url" placeholder="https://mcp.deepwiki.com/mcp" autocapitalize="off" autocomplete="off" inputmode="url"></label>
    <label class="mcp-field"><span>Authentication</span>
     <select id="ext-auth" class="mcp-select">
      <option value="none">None</option>
      <option value="bearer">Bearer token</option>
      <option value="custom">Custom headers</option>
     </select></label>
    <label id="ext-token-row" class="mcp-field" hidden><span>Token</span>
     <input id="ext-token" type="password" placeholder="Paste token" autocomplete="off" autocapitalize="off"></label>
    <div id="ext-headers-box" class="mcp-field" role="group" aria-label="Headers" hidden><span>Headers</span>
     <div id="ext-header-rows" class="mcp-hrows"></div>
     <button id="ext-add-header" type="button" class="mcp-addheader">+ Add header</button></div>
    <div class="mcp-add-actions">
     <button id="ext-cancel" type="button" class="ghost-btn">Cancel</button>
     <button type="submit" class="primary">Add server</button>
    </div>
   </form>
   <div id="ext-list" class="mcp-list"></div>
   <p id="ext-msg" class="status"></p>
   <p class="mcp-hint">Package extensions are bundled when the agent is deployed (<code>ownagent create --ext</code>) and switched on or off here; one that asks for settings shows them under its name. Authentication is stored with the server and sent as request headers when the agent connects.</p>
  </div>
 </div>
</div>
 </div>
</div>
<div id="model-sheet" class="sheet" role="dialog" aria-modal="true" aria-labelledby="model-title">
 <div class="card mcp-card model-card">
  <header class="card-head">
   <strong id="model-title">Model</strong>
   <button id="provider-add-open" type="button" class="mcp-addbtn" aria-expanded="false" aria-controls="provider-add-form">+ Add Provider</button>
   <button id="model-close" type="button" class="icon" aria-label="Close" title="Close">&#10005;</button>
  </header>
  <div class="mcp-body">
   <form id="provider-add-form" class="mcp-add" aria-label="Add a provider">
    <label class="mcp-field"><span>Provider</span>
     <select id="add-provider-id" class="mcp-select"></select></label>
    <label id="add-key-row" class="mcp-field"><span>API key</span>
     <input id="add-provider-key" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="Paste an API key"></label>
    <p id="add-no-key" class="mcp-hint" hidden>Workers AI runs on a Cloudflare deployment's own binding &#8212; no key needed.</p>
    <div class="mcp-add-actions">
     <button id="add-cancel" type="button" class="ghost-btn">Cancel</button>
     <button id="add-save" type="submit" class="primary">Save</button>
    </div>
   </form>
   <p id="model-msg" class="status"></p>
   <div class="model-body">
    <div id="model-providers" class="model-providers" role="tablist" aria-label="Providers"></div>
    <div class="model-main">
     <div id="model-list" class="model-list" role="listbox" aria-label="Models"></div>
     <div id="model-empty" class="model-empty" hidden>
      <p>No provider is switched on yet. Add a provider and save its API key, then pick a model.</p>
      <button id="model-empty-open" type="button" class="mcp-addbtn">+ Add provider</button>
     </div>
     <div id="custom-wrap" class="model-custom-wrap">
      <input id="custom-model" type="text" autocomplete="off" autocapitalize="off" spellcheck="false"
       aria-label="Custom model id" placeholder="Enter model ID">
     </div>
    </div>
   </div>
  </div>
 </div>
</div>
<div id="auth" class="sheet" role="dialog" aria-modal="true" aria-labelledby="auth-title">
 <form id="auth-form" class="card">
  <strong id="auth-title">Connect</strong>
  <p id="auth-note" class="meta">This agent needs a token.</p>
  <input id="token" type="password" autocomplete="current-password" placeholder="AUTH_TOKEN" enterkeyhint="go">
  <button type="submit" class="primary">Connect</button>
 </form>
</div>
<script>
var column=document.getElementById("column"),logEl=document.getElementById("log"),
    welcome=document.getElementById("welcome"),form=document.getElementById("form"),
    input=document.getElementById("text"),sendButton=document.getElementById("send"),
    modelBtn=document.getElementById("model-btn"),modelLabel=document.getElementById("model-label"),
    modelSheet=document.getElementById("model-sheet"),modelClose=document.getElementById("model-close"),
    modelProviders=document.getElementById("model-providers"),
    modelList=document.getElementById("model-list"),modelEmpty=document.getElementById("model-empty"),
    modelEmptyOpen=document.getElementById("model-empty-open"),
    providerAddOpen=document.getElementById("provider-add-open"),
    providerAddForm=document.getElementById("provider-add-form"),
    addProviderId=document.getElementById("add-provider-id"),
    addKeyRow=document.getElementById("add-key-row"),
    addProviderKey=document.getElementById("add-provider-key"),
    addNoKey=document.getElementById("add-no-key"),
    addCancel=document.getElementById("add-cancel"),
    modelMsg=document.getElementById("model-msg"),
    customWrap=document.getElementById("custom-wrap"),
    customModel=document.getElementById("custom-model"),
    setupHint=document.getElementById("setup-hint"),
    setupOpen=document.getElementById("setup-open"),
    threadList=document.getElementById("thread-list"),
    newButton=document.getElementById("new"),sbToggle=document.getElementById("sb-toggle"),
    sbClose=document.getElementById("sb-close"),scrim=document.getElementById("scrim"),
    lockButton=document.getElementById("lock"),authBox=document.getElementById("auth"),
    authForm=document.getElementById("auth-form"),tokenInput=document.getElementById("token"),
    authNote=document.getElementById("auth-note"),
    extSheet=document.getElementById("ext-sheet"),extOpenButton=document.getElementById("ext-open"),
    extCloseButton=document.getElementById("ext-close"),extBox=document.getElementById("ext-list"),
    extForm=document.getElementById("ext-form"),extName=document.getElementById("ext-name"),
    extUrl=document.getElementById("ext-url"),
    extAuth=document.getElementById("ext-auth"),extTokenRow=document.getElementById("ext-token-row"),
    extToken=document.getElementById("ext-token"),extHeadersBox=document.getElementById("ext-headers-box"),
    extHeaderRows=document.getElementById("ext-header-rows"),
    extAddHeaderButton=document.getElementById("ext-add-header"),
    extAddButton=document.getElementById("ext-add-open"),extCancelButton=document.getElementById("ext-cancel"),
    extMessage=document.getElementById("ext-msg");
var threadId=uuid(),threads=[],busy=false,pending=null,state={},stick=true;
/* The open thread's live side: the subscription following it, the panel the
   running turn draws into, the retry that reopens the stream after a drop, and
   the messages this page sent that the transcript it was given does not hold
   yet. */
var streamCtrl=null,liveOut=null,retryTimer=0,retryDelay=800,netNote=null,unsynced=[];
/* The composer's one button: the state it was last drawn in, whether a stop
   request is on its way, and the panel a stop was asked for (its turn ends
   under Stopped rather than as an answer that never came). */
var buttonState="",aborting=false,stoppedPanel=null;
var TICK=String.fromCharCode(96);
var wide=window.matchMedia("(min-width: 768px)");
var ARROW='<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M12 19V5M12 5l-6 6M12 5l6 6" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
var STOP='<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="3.5" fill="currentColor"/></svg>';

/* The token lives in localStorage under "own_token" and rides on /threads and
   /run only; the page, the health check and the preflight need none. */
var TOKEN_KEY="own_token";
var store={
  get:function(){try{return localStorage.getItem(TOKEN_KEY)||""}catch(e){return ""}},
  set:function(v){try{localStorage.setItem(TOKEN_KEY,v)}catch(e){}},
  clear:function(){try{localStorage.removeItem(TOKEN_KEY)}catch(e){}},
};
function headers(extra){
  var h=extra||{};
  var token=store.get();
  if(token)h.Authorization="Bearer "+token;
  return h;
}

function uuid(){return crypto.randomUUID?crypto.randomUUID():"thr-"+Date.now()+"-"+Math.random().toString(36).slice(2)}
function nearBottom(){return logEl.scrollHeight-logEl.scrollTop-logEl.clientHeight<120}
function bottom(force){if(force||stick)logEl.scrollTop=logEl.scrollHeight}
logEl.addEventListener("scroll",function(){stick=nearBottom()});

/* ── Copy ────────────────────────────────────────────────────────────── */
function flash(button,label){
  var original=button.getAttribute("data-label")||button.textContent;
  button.setAttribute("data-label",original);
  button.textContent=label;button.disabled=true;
  setTimeout(function(){button.textContent=original;button.disabled=false},1400);
}
function fallbackCopy(text){
  var area=document.createElement("textarea");
  area.value=text;area.setAttribute("readonly","");
  area.style.position="fixed";area.style.top="-1000px";area.style.opacity="0";
  document.body.appendChild(area);area.select();
  try{document.execCommand("copy")}catch(e){}
  document.body.removeChild(area);
}
function copyText(text,button){
  function done(){if(button)flash(button,"Copied")}
  if(navigator.clipboard&&navigator.clipboard.writeText){
    navigator.clipboard.writeText(text).then(done,function(){fallbackCopy(text);done()});
  }else{fallbackCopy(text);done()}
}

/* ── Markdown: escape first, then build only known tags ──────────────── */
function esc(value){
  return String(value==null?"":value).replace(/&/g,"&amp;").replace(/</g,"&lt;")
    .replace(/>/g,"&gt;").replace(/"/g,"&quot;");
}
/* Emphasis, links and strikethrough over an already escaped segment. */
function emph(text){
  var s=text;
  s=s.replace(/\\[([^\\]\\n]+)\\]\\((https?:\\/\\/[^\\s)]+)\\)/g,function(_,label,url){
    return '<a href="'+url+'" target="_blank" rel="noopener noreferrer">'+label+"</a>";
  });
  s=s.replace(/(^|[\\s(])(https?:\\/\\/[^\\s<)]*[^\\s<).,;:!?])/g,function(_,pre,url){
    return pre+'<a href="'+url+'" target="_blank" rel="noopener noreferrer">'+url+"</a>";
  });
  s=s.replace(/\\*\\*([^*\\n]+)\\*\\*/g,"<strong>$1</strong>");
  s=s.replace(/(^|[^*])\\*([^*\\n]+)\\*/g,"$1<em>$2</em>");
  s=s.replace(/\\b_([^_\\n]+)_\\b/g,"<em>$1</em>");
  s=s.replace(/~~([^~\\n]+)~~/g,"<del>$1</del>");
  return s;
}
function inlineMd(raw){
  var text=String(raw==null?"":raw),html="",i=0;
  while(i<text.length){
    if(text.charAt(i)===TICK){
      var closeAt=text.indexOf(TICK,i+1);
      var lineEnd=text.indexOf("\\n",i+1);
      if(closeAt>i+1&&(lineEnd<0||closeAt<lineEnd)){
        html+="<code>"+esc(text.slice(i+1,closeAt))+"</code>";
        i=closeAt+1;continue;
      }
    }
    var next=text.indexOf(TICK,i);
    var chunk=next<0?text.slice(i):text.slice(i,next);
    if(!chunk){html+=emph(esc(text.charAt(i)));i+=1;continue}
    html+=emph(esc(chunk));i+=chunk.length;
  }
  return html;
}
function codeBlock(lang,code){
  return '<div class="code"><div class="code-head"><span class="code-lang">'+esc(lang||"code")+
    '</span><button type="button" class="ghost-btn" data-copy>Copy</button></div>'+
    "<pre><code>"+esc(code)+"</code></pre></div>";
}
/* A fence's opening line: its language for a run of three or more TICKs, and
   null for a line that is not one. A bare fence opens or closes a block. */
function fenceOf(line){
  var t=String(line).replace(/^\\s+/,""),n=0;
  while(t.charAt(n)===TICK)n++;
  if(n<3)return null;
  var rest=t.slice(n).trim();
  if(rest&&!/^[A-Za-z0-9_+#.-]+$/.test(rest))return null;
  return {lang:rest,closed:rest===""};
}
function cells(row){
  var t=String(row).trim();
  if(t.charAt(0)==="|")t=t.slice(1);
  if(t.charAt(t.length-1)==="|")t=t.slice(0,-1);
  return t.split("|").map(function(cell){return cell.trim()});
}
function isTableSep(row){
  if(String(row).indexOf("|")<0)return false;
  var parts=cells(row);
  if(!parts.length)return false;
  for(var i=0;i<parts.length;i++){if(!/^:?-{2,}:?$/.test(parts[i]))return false}
  return true;
}
function blockStart(line){
  if(fenceOf(line))return true;
  return /^\\s{0,3}#{1,3}\\s+/.test(line)||/^\\s{0,3}>/.test(line)||
    /^\\s*[-*+]\\s+/.test(line)||/^\\s*\\d+[.)]\\s+/.test(line)||
    /^\\s{0,3}(-{3,}|\\*{3,}|_{3,})\\s*$/.test(line);
}
function md(raw){
  var lines=String(raw==null?"":raw).replace(/\\r\\n?/g,"\\n").split("\\n");
  var out="",i=0;
  while(i<lines.length){
    var line=lines[i];
    if(/^\\s*$/.test(line)){i++;continue}
    var fence=fenceOf(line);
    if(fence){
      var code=[];
      i++;
      while(i<lines.length){
        var probe=fenceOf(lines[i]);
        if(probe&&probe.closed)break;
        code.push(lines[i]);i++;
      }
      if(i<lines.length)i++;
      out+=codeBlock(fence.lang,code.join("\\n"));
      continue;
    }
    var heading=/^\\s{0,3}(#{1,3})\\s+(.*)$/.exec(line);
    if(heading){
      var level=heading[1].length;
      var title=heading[2].replace(/\\s+#+\\s*$/,"").trim();
      out+="<h"+level+">"+inlineMd(title)+"</h"+level+">";
      i++;continue;
    }
    if(/^\\s{0,3}(-{3,}|\\*{3,}|_{3,})\\s*$/.test(line)){out+="<hr>";i++;continue}
    if(/^\\s{0,3}>/.test(line)){
      var quote=[];
      while(i<lines.length&&/^\\s{0,3}>/.test(lines[i])){
        quote.push(lines[i].replace(/^\\s{0,3}>\\s?/,""));i++;
      }
      out+="<blockquote>"+md(quote.join("\\n"))+"</blockquote>";
      continue;
    }
    if(line.indexOf("|")>=0&&i+1<lines.length&&isTableSep(lines[i+1])){
      var head=cells(line);i+=2;
      var rows="";
      while(i<lines.length&&lines[i].indexOf("|")>=0&&!/^\\s*$/.test(lines[i])&&!blockStart(lines[i])){
        rows+="<tr>"+cells(lines[i]).map(function(cell){return "<td>"+inlineMd(cell)+"</td>"}).join("")+"</tr>";
        i++;
      }
      out+='<div class="table-wrap"><table><thead><tr>'+
        head.map(function(cell){return "<th>"+inlineMd(cell)+"</th>"}).join("")+
        "</tr></thead><tbody>"+rows+"</tbody></table></div>";
      continue;
    }
    if(/^\\s*[-*+]\\s+/.test(line)){
      var items=[];
      while(i<lines.length&&/^\\s*[-*+]\\s+/.test(lines[i])){
        items.push(lines[i].replace(/^\\s*[-*+]\\s+/,""));i++;
      }
      out+="<ul>"+items.map(function(item){return "<li>"+inlineMd(item)+"</li>"}).join("")+"</ul>";
      continue;
    }
    if(/^\\s*\\d+[.)]\\s+/.test(line)){
      var numbered=[];
      while(i<lines.length&&/^\\s*\\d+[.)]\\s+/.test(lines[i])){
        numbered.push(lines[i].replace(/^\\s*\\d+[.)]\\s+/,""));i++;
      }
      out+="<ol>"+numbered.map(function(item){return "<li>"+inlineMd(item)+"</li>"}).join("")+"</ol>";
      continue;
    }
    var para=[];
    while(i<lines.length&&!/^\\s*$/.test(lines[i])&&!blockStart(lines[i])&&
      !(lines[i].indexOf("|")>=0&&i+1<lines.length&&isTableSep(lines[i+1]))){
      para.push(lines[i]);i++;
    }
    out+="<p>"+inlineMd(para.join("\\n")).replace(/\\n/g,"<br>")+"</p>";
  }
  return out;
}
/* Copy buttons inside rendered markdown are delegated: the answer is redrawn
   on every stream delta, so per-button listeners would be rebuilt each time. */
column.addEventListener("click",function(e){
  var target=e.target;
  var button=target&&target.closest?target.closest("[data-copy]"):null;
  if(!button)return;
  var scope=button.closest?button.closest(".code"):null;
  var code=scope?scope.querySelector("code"):null;
  copyText(code?code.textContent:"",button);
});

/* ── Turns ───────────────────────────────────────────────────────────── */
function userTurn(text){
  welcome.hidden=true;
  var turn=document.createElement("div");turn.className="turn user";
  var bubble=document.createElement("div");bubble.className="bubble";bubble.textContent=text;
  turn.appendChild(bubble);column.appendChild(turn);bottom(true);
}
function aiText(text){
  welcome.hidden=true;
  var turn=document.createElement("div");turn.className="turn ai";
  var content=document.createElement("div");content.className="content";
  var answer=document.createElement("div");answer.className="answer";answer.innerHTML=md(text);
  content.appendChild(answer);turn.appendChild(content);column.appendChild(turn);bottom(true);
}
function columnNote(text){
  var p=document.createElement("p");p.className="note";p.textContent=text;
  column.appendChild(p);bottom(true);return p;
}
/* Show or hide the run's progress dots. The line carries no words: three spans
   animate in CSS, and aria-label is all a screen reader gets (see panel()). */
function setStatus(out,on){
  if(on){
    if(!out.status.children.length){
      for(var i=0;i<3;i++){var dot=document.createElement("span");dot.className="dot";out.status.appendChild(dot)}
    }
    out.status.classList.add("busy");
  }else{
    out.status.classList.remove("busy");
    if(out.status.children.length)out.status.textContent="";
  }
}

/* One run's turn: a column of blocks (thinking, tools, the answers, notes)
   that each event family fills in, and the run's progress dots under them all. */
function panel(){
  welcome.hidden=true;
  var turn=document.createElement("div");turn.className="turn ai";
  var content=document.createElement("div");content.className="content";
  turn.appendChild(content);column.appendChild(turn);
  var status=document.createElement("div");status.className="status";
  status.setAttribute("role","status");status.setAttribute("aria-label","Working");
  turn.appendChild(status);
  bottom(true);
  return {el:turn,content:content,status:status,answers:{},reasons:{},tools:{},acts:{},text:"",failed:false,started:Date.now()};
}
function resetPanel(out){
  out.content.textContent="";
  setStatus(out,false);
  out.el.appendChild(out.status); /* keeps the one status line last, never a second */
  out.answers={};out.reasons={};out.tools={};out.acts={};out.text="";out.failed=false;out.started=Date.now();
}
function line(out,cls,text){
  var el=document.createElement("div");el.className=cls;el.textContent=text||"";
  out.content.appendChild(el);bottom();return el;
}

function answerBlock(out,id){
  id=id||"answer";
  var block=out.answers[id];
  if(!block){
    var el=document.createElement("div");el.className="answer";el.setAttribute("data-message",id);
    var actions=document.createElement("div");actions.className="msg-actions";actions.hidden=true;
    var copy=document.createElement("button");copy.type="button";copy.className="ghost-btn";
    copy.textContent="Copy";copy.setAttribute("aria-label","Copy answer");
    actions.appendChild(copy);
    out.content.appendChild(el);out.content.appendChild(actions);
    block=out.answers[id]={el:el,actions:actions,copy:copy,text:"",raf:0};
    copy.addEventListener("click",function(){copyText(block.text,copy)});
    bottom();
  }
  return block;
}
/* Redraw a streaming answer at most once per frame. */
function paint(block){
  if(block.raf)return;
  block.raf=requestAnimationFrame(function(){
    block.raf=0;block.el.innerHTML=md(block.text);bottom();
  });
}
function finishBlock(block){
  if(block.raf){cancelAnimationFrame(block.raf);block.raf=0}
  block.el.innerHTML=md(block.text);
  block.actions.hidden=!block.text;
  bottom();
}

function reasonBlock(out,id){
  id=id||"reason";
  var block=out.reasons[id];
  if(!block){
    var box=document.createElement("details");box.className="reason";
    var summary=document.createElement("summary");summary.textContent="Thinking\\u2026";
    box.appendChild(summary);
    var body=document.createElement("div");body.className="reason-body";box.appendChild(body);
    out.content.appendChild(box);bottom();
    block=out.reasons[id]={box:box,summary:summary,body:body,text:"",started:Date.now()};
  }
  return block;
}
function toolBlock(out,id,name){
  id=id||"tool";
  var block=out.tools[id];
  if(!block){
    var box=document.createElement("details");box.className="tool";
    var summary=document.createElement("summary");summary.textContent="tool calling "+(name||id);
    box.appendChild(summary);
    var args=document.createElement("div");args.className="tool-args";args.hidden=true;box.appendChild(args);
    var result=document.createElement("div");result.className="tool-result";result.hidden=true;box.appendChild(result);
    out.content.appendChild(box);bottom();
    block=out.tools[id]={box:box,summary:summary,args:args,result:result,text:"",name:name||id,started:Date.now()};
  }
  return block;
}
function activityBlock(out,id,type,content,replace){
  id=id||"activity";
  var block=out.acts[id];
  if(!block){
    var box=document.createElement("details");box.className="act";
    var summary=document.createElement("summary");summary.textContent="Activity"+(type?" \\u00b7 "+type:"");
    box.appendChild(summary);
    var body=document.createElement("div");body.className="act-body";box.appendChild(body);
    out.content.appendChild(box);bottom();
    block=out.acts[id]={box:box,summary:summary,body:body,type:type||"",content:undefined};
  }
  if(content!==undefined&&(replace!==false||block.content===undefined))block.content=content;
  block.body.textContent=typeof block.content==="string"?block.content:JSON.stringify(block.content);
  return block;
}

/* A stored conversation as the page shows a live one: the user's turns as
   bubbles and the answers as rendered markdown. Tool results stay out of it:
   they belong to the turn that ran them, which a live stream shows as its
   tools unfold, and reading the conversation again is the exchange itself.
   Returns how many turns it drew, so an empty conversation can say so. */
function showConversation(list){
  var drawn=0;
  (list||[]).forEach(function(m){
    if(!m||typeof m!=="object")return;
    var text=m.content===undefined||m.content===null?"":String(m.content);
    if(m.role==="user"){
      if(!text)return;
      userTurn(text);drawn++;
    }else if(m.role==="assistant"){
      if(!text)return;
      aiText(text);drawn++;
    }
  });
  return drawn;
}

/* RFC 6902's add/replace/remove over the paths a state delta uses. */
function pointer(path){
  return String(path||"").split("/").slice(1).map(function(part){
    return part.replace(/~1/g,"/").replace(/~0/g,"~");
  });
}
function patch(doc,ops){
  if(!ops||!ops.length)return doc===undefined?{}:doc;
  var root=doc;
  if(root===undefined||root===null)root={};
  ops.forEach(function(op){
    if(!op||typeof op.path!=="string")return;
    var parts=pointer(op.path);
    if(parts.length===0){root=op.value;return}
    var parent=root,i;
    for(i=0;i<parts.length-1;i++){
      var key=parts[i];
      if(parent[key]===undefined||parent[key]===null)parent[key]={};
      parent=parent[key];
    }
    var last=parts[parts.length-1];
    if(op.op==="remove"){
      if(Array.isArray(parent))parent.splice(Number(last),1);
      else delete parent[last];
    }else{
      parent[Array.isArray(parent)?Number(last):last]=op.value;
    }
  });
  return root;
}
/* The thread's state belongs to the page, not to a turn: a snapshot replaces
   it and a delta patches it, and neither draws anything. It is merged without
   opening a panel, so the STATE_SNAPSHOT that opens a stored conversation
   leaves that conversation idle instead of handing the composer a Stop. */
function mergeState(ev){
  if(ev.type==="STATE_SNAPSHOT")state=ev.snapshot===undefined?{}:ev.snapshot;
  else state=patch(state,ev.delta);
}

function tokens(usage){
  if(!usage)return "";
  var parts=[];
  if(typeof usage.input==="number")parts.push("in "+usage.input);
  if(typeof usage.output==="number")parts.push("out "+usage.output);
  if(typeof usage.reasoning==="number")parts.push("reasoning "+usage.reasoning);
  if(!parts.length&&typeof usage.total==="number")parts.push("total "+usage.total);
  return parts.join(" \\u00b7 ");
}

/* Apply one AG-UI 1.0 event. Unknown families are ignored, and every known
   family is handled without assuming the ones before it arrived. */
function event(ev,out){
  var type=ev&&ev.type;
  if(type==="RUN_STARTED"){
    out.started=Date.now();
    setStatus(out,true);
  }else if(type==="STEP_STARTED"){
    /* Every step — the model's turn or a tool — reads the same: dots, no name. */
    setStatus(out,true);
  }else if(type==="REASONING_START"){
    reasonBlock(out,ev.messageId);
  }else if(type==="REASONING_MESSAGE_START"){
    var start=reasonBlock(out,ev.messageId);start.summary.textContent="Thinking\\u2026";
  }else if(type==="REASONING_MESSAGE_CONTENT"){
    var reason=reasonBlock(out,ev.messageId);
    reason.text+=ev.delta||"";reason.body.textContent=reason.text;
    reason.summary.textContent="Thinking\\u2026";bottom();
  }else if(type==="REASONING_MESSAGE_CHUNK"){
    if(ev.delta){
      var chunk=reasonBlock(out,ev.messageId);
      chunk.text+=ev.delta;chunk.body.textContent=chunk.text;
      chunk.summary.textContent="Thinking\\u2026";bottom();
    }
  }else if(type==="REASONING_MESSAGE_END"){
    var ended=out.reasons[ev.messageId];
    if(ended)ended.summary.textContent="Thought for "+thoughtFor(ended)+"s";
  }else if(type==="REASONING_END"){
    var done=out.reasons[ev.messageId];
    if(done){done.summary.textContent="Thought for "+thoughtFor(done)+"s";done.box.open=false}
  }else if(type==="REASONING_ENCRYPTED_VALUE"){
    /* Encrypted reasoning is forwarded to the agent, never shown. */
  }else if(type==="TEXT_MESSAGE_START"){
    /* The answer is on screen, so the dots go: a later step brings them back. */
    setStatus(out,false);
    answerBlock(out,ev.messageId);
  }else if(type==="TEXT_MESSAGE_CONTENT"){
    setStatus(out,false);
    var answer=answerBlock(out,ev.messageId);
    var delta=ev.delta||"";
    answer.text+=delta;out.text+=delta;paint(answer);
  }else if(type==="TEXT_MESSAGE_CHUNK"){
    setStatus(out,false);
    if(ev.delta){
      var streamed=answerBlock(out,ev.messageId);
      streamed.text+=ev.delta;out.text+=ev.delta;paint(streamed);
    }
  }else if(type==="TEXT_MESSAGE_END"){
    var finished=out.answers[ev.messageId];
    if(finished)finishBlock(finished);
  }else if(type==="TOOL_CALL_START"){
    toolBlock(out,ev.toolCallId,ev.toolCallName);
  }else if(type==="TOOL_CALL_ARGS"){
    var call=toolBlock(out,ev.toolCallId);
    call.text+=ev.delta||"";call.args.textContent=call.text;
    call.args.hidden=!call.text;bottom();
  }else if(type==="TOOL_CALL_CHUNK"){
    var part=toolBlock(out,ev.toolCallId,ev.toolCallName);
    if(ev.delta){
      part.text+=ev.delta;part.args.textContent=part.text;
      part.args.hidden=!part.text;bottom();
    }
  }else if(type==="TOOL_CALL_END"){
    var endedCall=out.tools[ev.toolCallId];
    if(endedCall)endedCall.summary.textContent="tool calling "+endedCall.name;
  }else if(type==="TOOL_CALL_RESULT"){
    var result=toolBlock(out,ev.toolCallId);
    result.result.textContent=ev.content===undefined?"":String(ev.content);
    result.result.hidden=!result.result.textContent;
    result.summary.textContent="tool "+result.name+" "+tookFor(result);
    bottom();
  }else if(type==="STATE_SNAPSHOT"||type==="STATE_DELTA"){
    mergeState(ev);
  }else if(type==="ACTIVITY_SNAPSHOT"){
    activityBlock(out,ev.messageId,ev.activityType,ev.content,ev.replace);
  }else if(type==="ACTIVITY_DELTA"){
    var activity=activityBlock(out,ev.messageId,ev.activityType);
    activity.content=patch(activity.content,ev.patch);
    activity.body.textContent=typeof activity.content==="string"?activity.content:JSON.stringify(activity.content);
  }else if(type==="SUBAGENT_STARTED"){
    line(out,"meta","\\u21b3 Subagent "+(ev.name||"")+" started");
  }else if(type==="SUBAGENT_FINISHED"){
    line(out,"meta","\\u21b3 Subagent "+(ev.subagentRunId||"")+" done");
  }else if(type==="SUBAGENT_ERROR"){
    line(out,"meta err","\\u21b3 Subagent error: "+(ev.message||ev.code||""));
  }else if(type==="RAW"){
    line(out,"meta","RAW"+(ev.source?" \\u00b7 "+ev.source:""));
  }else if(type==="CUSTOM"){
    line(out,"meta","CUSTOM "+(ev.name||""));
  }else if(type==="RUN_FINISHED"){
    setStatus(out,false);
    if(ev.outcome&&ev.outcome.type==="interrupt")line(out,"note","Waiting for input (interrupt)");
    /* The turn's own line: what it used and how long it took, the time shown
       even when the provider reported no usage. */
    var meta=[tokens(ev.usage),out.started?tookFor(out):""].filter(Boolean).join(" \\u00b7 ");
    if(meta)line(out,"meta",meta);
  }else if(type==="RUN_ERROR"){
    out.failed=true;
    var error=line(out,"answer err","\\u26a0 "+(ev.message||ev.code||"Error"));
    error.className="answer err";
    setStatus(out,false);
  }
}
function thoughtFor(block){
  var seconds=Math.round((Date.now()-block.started)/1000);
  return seconds<1?1:seconds;
}
/* How long a turn, or a tool call in it, took — to a tenth of a second. */
function tookFor(block){
  return ((Date.now()-block.started)/1000).toFixed(1)+"s";
}
/* Draw every answer of a run one last time and reveal its Copy button. */
function settle(out){
  Object.keys(out.answers).forEach(function(id){finishBlock(out.answers[id])});
  setStatus(out,false);
}

/* ── Token prompt ────────────────────────────────────────────────────── */
function askToken(text){
  if(text)authNote.textContent=text;
  authBox.classList.add("on");
  if(!pending){tokenInput.value=""}
  tokenInput.focus();
  if(pending)return pending.promise;
  var resolve;
  var promise=new Promise(function(settle){resolve=settle});
  pending={promise:promise,resolve:resolve};
  return promise;
}
authForm.addEventListener("submit",function(e){
  e.preventDefault();
  var value=tokenInput.value.trim();
  if(!value)return;
  store.set(value);
  authBox.classList.remove("on");
  tokenInput.value="";
  authNote.textContent="This agent needs a token.";
  var wait=pending;pending=null;
  if(wait)wait.resolve(true);
  loadAll();
});
authBox.addEventListener("click",function(e){if(e.target===authBox&&!pending)authBox.classList.remove("on")});
lockButton.addEventListener("click",function(){
  store.clear();
  document.body.classList.remove("sb-open");
  askToken("Token cleared. Enter it again.");
});

/* ── Conversations ───────────────────────────────────────────────────── */
/* Wipe the conversation column, keeping the welcome block for a page with
   nothing to show yet. Everything that belongs to the conversation on screen
   goes with it: the live panel, the messages not yet in the transcript, the
   state the next run merges into. */
function clearColumn(){
  Array.prototype.slice.call(column.children).forEach(function(node){
    if(node!==welcome)column.removeChild(node);
  });
  welcome.hidden=false;
  state={};liveOut=null;unsynced=[];netNote=null;stick=true;stoppedPanel=null;
}
function reset(){
  clearColumn();threadId=uuid();busyNow(false);renderThreads();
}
function renderThreads(){
  threadList.textContent="";
  if(!threads.length){
    var empty=document.createElement("p");empty.className="sb-empty";
    empty.textContent="No conversations yet.";threadList.appendChild(empty);
    return;
  }
  /* /threads is oldest first and names a conversation by the thread id a run
     was made on — a UUID from this page, not a number to sort. So the newest
     conversation is the last one there, and the first one here. */
  threads.slice().reverse().forEach(function(info){
    var item=document.createElement("button");item.type="button";item.className="thread-item";
    if(info.id===threadId)item.classList.add("active");
    var label=document.createElement("span");label.className="t-label";
    var title=(info.title||"").replace(/\\s+/g," ").trim();
    label.textContent=title||"New conversation";
    item.appendChild(label);
    /* The sidebar names a conversation by its first prompt, and one from before
       titles were saved has none to show, never by its id. The only second line
       it ever shows is that the run is still going. */
    if(info.busy){
      var meta=document.createElement("span");meta.className="t-meta";
      meta.textContent="running";
      item.appendChild(meta);
    }
    item.addEventListener("click",function(){open(info.id)});
    threadList.appendChild(item);
  });
}
function loadThreads(){
  return fetch("/threads",{headers:headers()}).then(function(r){
    if(r.status===401){
      store.clear();
      return askToken("This agent needs a token. Enter AUTH_TOKEN.").then(loadThreads);
    }
    if(!r.ok)return;
    return r.json().then(function(data){
      threads=data.threads||[];
      renderThreads();
    });
  }).catch(function(){});
}
/* Pick an existing conversation: the live subscription carries its stored
   transcript and its state, and from then on every event of a run on it — so
   opening a conversation is one request, not a load and a separate follow. */
function open(id){
  closeStream();
  clearColumn();
  welcome.hidden=true;
  threadId=id;
  /* The conversation just opened has its own state: a turn still running on
     the one left behind is that thread's, and its Stop button is not this
     one's. A run in this thread replays its RUN_STARTED below and sets it. */
  busyNow(false);
  renderThreads();
  if(!wide.matches)document.body.classList.remove("sb-open");
  connect(id);
  input.focus();
}
function showWelcome(){
  closeStream();
  reset();
  if(!wide.matches)document.body.classList.remove("sb-open");
  input.focus();
}

/* The model picker is one header button and one sheet. '#model-btn' names the
   model a run uses — the chosen model's label, or a custom id without its
   provider prefix — and opens '#model-sheet'. The sheet holds the providers
   this deployment can run right now ('GET /models' lists one only while it is
   switched on and has a key), that provider's curated models as rows, and a
   field for any other id. A pick applies at once, is remembered as the
   deployment's default, and puts the sheet away, so the sheet carries no Save
   button. */
var PROVIDERS={ "cloudflare-workers-ai":"Workers AI", google:"Google", openai:"OpenAI",
  anthropic:"Anthropic", openrouter:"OpenRouter" };
/* The provider ids in pi-ai's own order: the order a full id's prefix is
   matched in, and the order an id with no shape of its own falls back to. */
var PROVIDER_ORDER=["cloudflare-workers-ai","google","openai","anthropic","openrouter"];
/* How many of a provider's curated models the sheet lists; any other id is
   typed into the custom field instead. */
var MODEL_LIMIT=5;
/* What 'GET /models' last said: every entry it carried (a saved custom
   default included), the curated models the sheet lists, and the providers
   among them. */
var listedModels=[],curatedModels=[],enabledProviders=[];
/* The provider the left column has chosen; the right column lists its models.
   It follows the current pick whenever the sheet opens. */
var activeProvider="";
/* The pick's full id ('openai/gpt-6-luna'): what a run carries and what the
   header button names. Empty until a provider is on and a model is picked. */
var currentModel="";
function modelsOf(provider){
  return curatedModels.filter(function(model){return model.provider===provider});
}
function firstModelOf(provider){
  var models=modelsOf(provider);
  return models.length?models[0].id:"";
}
function offersProvider(provider){
  return provider!==undefined&&provider!==""&&enabledProviders.indexOf(provider)!==-1;
}
/* The provider an id belongs to, read the way the agent reads it: a model
   '/models' lists (a saved custom default included), our own prefix, an
   '@cf/' id, OpenRouter's 'vendor/model' shape, and finally the first
   provider on offer. */
function ownerOfModel(id){
  for(var i=0;i<listedModels.length;i++){
    if(listedModels[i].id===id&&listedModels[i].provider)return listedModels[i].provider;
  }
  for(var j=0;j<PROVIDER_ORDER.length;j++){
    if(id.indexOf(PROVIDER_ORDER[j]+"/")===0)return PROVIDER_ORDER[j];
  }
  if(id.indexOf("@cf/")===0)return "cloudflare-workers-ai";
  if(id.indexOf("/")>=0)return "openrouter";
  return enabledProviders.length?enabledProviders[0]:"";
}
/* An id without the provider's own prefix, as the custom field holds it. */
function withoutProvider(id,provider){
  return id.indexOf(provider+"/")===0?id.slice(provider.length+1):id;
}
/* The name the button and a list row give a model: the catalog's label, or —
   for an id no catalog lists — the id without its provider prefix. */
function labelOf(id){
  for(var i=0;i<listedModels.length;i++){
    if(listedModels[i].id===id)return listedModels[i].label||id;
  }
  return withoutProvider(id,ownerOfModel(id))||id;
}
function fillProviders(){
  modelProviders.textContent="";
  enabledProviders.forEach(function(provider){
    var row=document.createElement("div");
    row.className="model-provider"+(provider===activeProvider?" on":"");
    row.dataset.provider=provider;
    var pick=document.createElement("button");
    pick.type="button";
    pick.className="model-provider-pick";
    pick.setAttribute("role","tab");
    pick.setAttribute("aria-selected",provider===activeProvider?"true":"false");
    pick.textContent=PROVIDERS[provider]||provider;
    pick.addEventListener("click",function(){chooseProvider(provider)});
    row.appendChild(pick);
    var off=document.createElement("button");
    off.type="button";off.className="provider-off";off.textContent="\u00d7";
    off.setAttribute("aria-label","Disable provider");
    off.title="Disable provider";
    off.addEventListener("click",function(ev){
      if(ev&&ev.stopPropagation)ev.stopPropagation();
      if(!window.confirm("Disable "+(PROVIDERS[provider]||provider)+"?"))return;
      disableProvider(provider);
    });
    row.appendChild(off);
    modelProviders.appendChild(row);
  });
}
/* The left column only chooses which models the right column lists; the model
   a run uses changes when a row or the custom field is used. The custom field
   answers the provider above it, so a switch shows the applied custom id when
   it belongs to the provider switched to — coming back to the model's own
   provider restores it — and starts empty for any other provider, so the last
   provider's id is never carried over. */
function chooseProvider(provider){
  if(provider===activeProvider)return;
  activeProvider=provider;
  fillProviders();
  fillModelList(provider);
  customModel.value=customIdFor(provider);
}
/* The custom field's content for 'provider': the applied model's id without
   its provider prefix when that model is a custom one of this provider, and
   nothing for a listed model or another provider's id. */
function customIdFor(provider){
  if(currentModel==="")return "";
  var listed=curatedModels.some(function(model){
    return model.id===currentModel&&model.provider===provider;
  });
  if(listed||ownerOfModel(currentModel)!==provider)return "";
  return withoutProvider(currentModel,provider);
}
/* The chosen provider's curated models as clickable rows, the pick marked.
   A row is the model itself, so a click applies it. */
function fillModelList(provider){
  modelList.textContent="";
  var models=modelsOf(provider).slice(0,MODEL_LIMIT);
  models.forEach(function(model){
    var item=document.createElement("button");
    item.type="button";
    item.className="model-item";
    item.dataset.id=model.id;
    item.setAttribute("role","option");
    var on=model.id===currentModel;
    item.setAttribute("aria-selected",on?"true":"false");
    item.classList.toggle("on",on);
    var name=document.createElement("span");
    name.className="model-name";name.textContent=model.label||model.id;
    item.appendChild(name);
    item.addEventListener("click",function(){applyModel(model.id)});
    modelList.appendChild(item);
  });
  modelList.hidden=models.length===0;
  modelEmpty.hidden=true;
}
/* The custom field holds what a picked custom id adds to its provider; for a
   listed model it is empty, so the field always answers the current pick. */
function syncCustomField(){
  var provider=activeProvider;
  var listed=currentModel!==""&&curatedModels.some(function(model){
    return model.id===currentModel&&model.provider===provider;
  });
  customModel.value=listed?"":withoutProvider(currentModel,provider);
}
function updateModelButton(){
  var hasModel=enabledProviders.length>0&&currentModel!=="";
  modelLabel.textContent=hasModel?labelOf(currentModel):"No model";
  modelBtn.setAttribute("title",hasModel?currentModel:"Select a model");
}
/* Nothing to pick: no provider is switched on. The sheet still opens — it is
   where a provider is added — so it says so and offers the provider sheet. */
function clearPicker(){
  activeProvider="";
  modelProviders.textContent="";
  currentModel="";
  modelList.textContent="";
  modelList.hidden=true;
  modelEmpty.hidden=false;
  customWrap.hidden=true;
  customModel.value="";
  updateModelButton();
  setupHint.hidden=false;
}
/* Show 'id' as the pick without taking it as a new choice: its provider's
   model when that provider is on, its provider's first model when a saved id
   belongs to a provider that is off, and the first provider's own when there
   is no id at all. */
function setModel(id){
  id=String(id==null?"":id).trim();
  if(!enabledProviders.length){clearPicker();return}
  var owner=id===""?"":ownerOfModel(id);
  if(!offersProvider(owner)){
    owner=enabledProviders[0];
    id=firstModelOf(owner);
  }
  activeProvider=owner;
  currentModel=id;
  fillProviders();
  fillModelList(owner);
  syncCustomField();
  updateModelButton();
  setupHint.hidden=true;
}
/* Take 'id' as the pick: show it, remember it as the deployment's default so
   a new chat and every caller without a model of its own (an extension,
   Slack) start on it, and put the sheet away. */
function applyModel(id){
  id=String(id==null?"":id).trim();
  if(id==="")return;
  var owner=ownerOfModel(id);
  if(!offersProvider(owner))return;
  activeProvider=owner;
  currentModel=id;
  fillProviders();
  fillModelList(owner);
  syncCustomField();
  updateModelButton();
  setupHint.hidden=true;
  saveModel(id);
  closeModelSheet();
}
/* The custom field's id runs on the provider above it, as 'provider/id' — the
   form the agent resolves (openai/gpt-6-luna). An id that already carries that
   prefix is never doubled. */
function applyCustomModel(){
  var provider=activeProvider;
  if(!provider)return;
  var raw=customModel.value.trim();
  if(raw==="")return;
  applyModel(raw.indexOf(provider+"/")===0?raw:provider+"/"+raw);
}
/* The id a run carries in forwardedProps: the pick's full id. */
function selectedModel(){
  if(!enabledProviders.length)return "";
  return currentModel;
}
function loadModels(){
  return fetch("/models",{headers:headers()}).then(function(r){
    if(r.status===401){
      store.clear();
      return askToken("This agent needs a token. Enter AUTH_TOKEN.").then(loadModels);
    }
    if(!r.ok)return;
    return r.json().then(function(data){
      /* The pick is kept across a reload: a model still on offer stays, a
         custom id keeps its provider, and one whose provider has been
         switched off falls back to the first provider's first model. */
      var kept=currentModel,keptProvider=activeProvider;
      listedModels=data.models||[];
      /* True for a saved custom default: no provider's catalog lists this id,
         so it belongs in its provider's custom field, not in a list. */
      curatedModels=listedModels.filter(function(model){return model.custom!==true});
      enabledProviders=[];
      curatedModels.forEach(function(model){
        if(model.provider&&enabledProviders.indexOf(model.provider)===-1)enabledProviders.push(model.provider);
      });
      if(!enabledProviders.length){clearPicker();return}
      setupHint.hidden=true;
      setModel(kept||data.default||"");
      /* A reload after a provider change keeps the column the owner was
         browsing when that provider is still on. */
      if(kept!==""&&keptProvider!==activeProvider&&offersProvider(keptProvider)){
        activeProvider=keptProvider;
        fillProviders();
        fillModelList(keptProvider);
        syncCustomField();
      }
    });
  }).catch(function(){});
}
/* Enter in the custom field is its whole gesture: the id is applied, saved and
   the sheet put away, just as a model row's click is. */
customModel.addEventListener("keydown",function(ev){
  if(ev&&ev.key==="Enter"){
    ev.preventDefault();
    applyCustomModel();
  }
});
/* Remember the pick as this deployment's default, so a new chat and every
   caller without a model of its own (an extension, Slack) start on it. */
function saveModel(model){
  if(!model)return;
  api("POST","/settings/model",{model:model}).catch(function(){});
}
/* Open on the pick's provider, that provider's rows on the right, and the
   custom field holding the pick when it is an id no list carries. With no
   provider on, the sheet still opens on the empty state and its way to the
   provider sheet. */
function openModelSheet(withAdd){
  var owner=currentModel?ownerOfModel(currentModel):"";
  activeProvider=offersProvider(owner)?owner:(enabledProviders[0]||"");
  fillProviders();
  fillModelList(activeProvider);
  syncCustomField();
  if(!enabledProviders.length){
    modelList.hidden=true;
    modelEmpty.hidden=false;
    customWrap.hidden=true;
  }else{
    modelEmpty.hidden=true;
    customWrap.hidden=false;
  }
  closeAddForm();
  if(withAdd===true)openAddForm();
  modelSheet.classList.add("on");
}
function closeModelSheet(){
  modelSheet.classList.remove("on");
  closeAddForm();
  /* A field left half-typed does not outlive the sheet: what it holds always
     answers the current pick. */
  activeProvider=currentModel?ownerOfModel(currentModel):(enabledProviders[0]||"");
  syncCustomField();
}
modelBtn.addEventListener("click",function(){openModelSheet(false)});
modelClose.addEventListener("click",closeModelSheet);
modelSheet.addEventListener("click",function(e){if(e.target===modelSheet)closeModelSheet()});
/* Escape folds the add form first, then closes the sheet wherever the focus
   sits, like the backdrop and the close button do. */
document.addEventListener("keydown",function(e){
  if(!e||e.key!=="Escape"||!modelSheet.classList.contains("on"))return;
  if(providerAddForm.classList.contains("on"))closeAddForm();
  else closeModelSheet();
});
function loadAll(){loadModels();loadThreads()}

/* ── Model & providers ──────────────── */
/* What the add form offers and in what order: the four keyed providers, then
   the one a Cloudflare deployment supplies itself. */
var ADD_PROVIDERS=[["google","Google"],["anthropic","Anthropic"],["openai","OpenAI"],
  ["cloudflare-workers-ai","Cloudflare Workers AI"],["openrouter","OpenRouter"]];
function providerMsg(text,error){
  modelMsg.textContent=text||"";
  modelMsg.className=error?"status err":"status";
}
/* Switch a provider on or off, or save its key: the one write the model sheet
   makes to /settings. The model list is read again afterwards, so the columns
   and the header button answer what is saved now. */
function saveProvider(id,change){
  return api("PUT","/settings/providers/"+encodeURIComponent(id),change).then(function(view){
    return loadModels().then(function(){return view});
  }).catch(function(err){
    providerMsg(err&&err.message?err.message:String(err),true);
    return null;
  });
}
/* Take a provider off the left column; its key stays saved for later. */
function disableProvider(provider){
  providerMsg("",false);
  return saveProvider(provider,{enabled:false});
}
function syncAddKey(){
  var builtIn=addProviderId.value==="cloudflare-workers-ai";
  addKeyRow.hidden=builtIn;
  addProviderKey.disabled=builtIn;
  addNoKey.hidden=!builtIn;
}
function fillAddProviders(selected){
  addProviderId.textContent="";
  ADD_PROVIDERS.forEach(function(pair){
    var option=document.createElement("option");
    option.value=pair[0];option.textContent=pair[1];
    addProviderId.appendChild(option);
  });
  addProviderId.value=selected;
}
function openAddForm(){
  var choice="";
  ADD_PROVIDERS.forEach(function(pair){
    if(choice===""&&!offersProvider(pair[0]))choice=pair[0];
  });
  fillAddProviders(choice||ADD_PROVIDERS[0][0]);
  syncAddKey();
  providerMsg("",false);
  providerAddForm.classList.add("on");
  providerAddOpen.setAttribute("aria-expanded","true");
  addProviderKey.focus();
}
function closeAddForm(){
  providerAddForm.classList.remove("on");
  providerAddOpen.setAttribute("aria-expanded","false");
  addProviderKey.value="";
  providerMsg("",false);
}
/* Save the form's provider: switch it on with its key, then show it in the
   left column. A provider whose key is already saved comes back on without
   one; one with no key stays off, and the form says a key is needed. */
function addProvider(){
  var id=addProviderId.value;
  if(!id)return;
  var key=addProviderKey.value.trim();
  var body={enabled:true};
  if(key!=="")body.apiKey=key;
  providerMsg("Saving\u2026",false);
  saveProvider(id,body).then(function(view){
    if(!view)return;
    if(!offersProvider(id)){
      providerMsg("That provider needs an API key to switch on.",true);
      return;
    }
    closeAddForm();
    activeProvider=id;
    fillProviders();
    fillModelList(id);
    syncCustomField();
  });
}
providerAddOpen.addEventListener("click",function(){
  if(providerAddForm.classList.contains("on"))closeAddForm();
  else openAddForm();
});
addCancel.addEventListener("click",closeAddForm);
providerAddForm.addEventListener("submit",function(ev){
  if(ev&&ev.preventDefault)ev.preventDefault();
  addProvider();
});
addProviderId.addEventListener("change",syncAddKey);
modelEmptyOpen.addEventListener("click",openAddForm);
setupOpen.addEventListener("click",function(){openModelSheet(true)});
setupOpen.addEventListener("keydown",function(e){if(e.key==="Enter"||e.key===" "){e.preventDefault();openModelSheet(true)}});

/* ── The Extensions drawer ──────────────────────────────────────────── */
/* One list of both kinds: package extensions (bundled at deploy time, switched
   on or off here) and MCP servers (added, reconnected and deleted here). Each
   is a card — name, a Package/MCP badge, a switch and the tool names folded
   behind a 'N tools' pill; an MCP server adds its status, one-line URL, error
   line and its own reconnect and delete buttons. The '+ Add server' form stays
   closed until asked for, so browsing the list stays compact, and asks for
   authentication as None, a Bearer token or custom header rows rather than a
   JSON blob while still posting { name, url, headers }. */
function extMsg(text,error){
  extMessage.textContent=text||"";
  extMessage.className=error?"status err":"status";
}
function api(method,path,body){
  var options={method:method,headers:headers(body?{"content-type":"application/json"}:{})};
  if(body)options.body=JSON.stringify(body);
  return fetch(path,options).then(function(r){
    if(r.status===401){
      store.clear();
      return askToken("This agent needs a token. Enter AUTH_TOKEN.").then(function(){return api(method,path,body)});
    }
    if(!r.ok)return r.json().catch(function(){return{}}).then(function(data){
      throw new Error(data&&data.error?data.error:"HTTP "+r.status);
    });
    return r.json();
  });
}
var EXT_REFRESH='<svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true"><path d="M20 11a8 8 0 1 0-2.3 5.7M20 4v6h-6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
var EXT_TRASH='<svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>';
function extIcon(label,svg,danger,onClick){
  var button=document.createElement("button");button.type="button";
  button.className=danger?"mcp-icon danger":"mcp-icon";
  button.setAttribute("aria-label",label);button.title=label;button.innerHTML=svg;
  button.addEventListener("click",onClick);
  return button;
}
function extStatusLabel(status){
  return status==="connected"?"Connected":status==="cached"?"Cached":status==="error"?"Error":"Off";
}
function extStatusClass(status){
  return status==="connected"?"pill ok":status==="cached"?"pill warn":status==="error"?"pill bad":"pill";
}
/* The switch posts to the route of its kind — a package extension's own name,
   an MCP server's id — and keeps the guard: disabled while the request is out,
   and put back when it fails. The list is read again afterwards, because the
   two routes answer with their own state and only /extensions carries both. */
function extSwitch(ext){
  var box=document.createElement("button");box.type="button";box.className="switch";
  box.setAttribute("role","switch");
  box.setAttribute("aria-checked",ext.enabled?"true":"false");
  box.setAttribute("aria-label",ext.name+" enabled");
  box.title=ext.enabled?"Turn off":"Turn on";
  box.addEventListener("click",function(){
    var next=!ext.enabled;
    var path=ext.kind==="package"
      ?"/extensions/"+encodeURIComponent(ext.name)+"/toggle"
      :"/mcp/"+encodeURIComponent(ext.id)+"/toggle";
    box.disabled=true;box.setAttribute("aria-checked",next?"true":"false");extMsg("",false);
    api("POST",path,{enabled:next}).then(loadExtensions).catch(function(err){
      box.setAttribute("aria-checked",ext.enabled?"true":"false");extMsg(err.message,true);
    }).then(function(){box.disabled=false});
  });
  return box;
}
/* Tools fold into one pill per extension; with none the pill is plain text. */
function extToolList(ext){
  var names=ext.tools||[];
  if(!names.length){
    var none=document.createElement("span");none.className="pill tools";
    none.textContent="No tools";return none;
  }
  var details=document.createElement("details");details.className="mcp-tools";
  var summary=document.createElement("summary");
  var pill=document.createElement("span");pill.className="pill tools";
  pill.textContent=names.length+(names.length===1?" tool":" tools");
  summary.appendChild(pill);details.appendChild(summary);
  var chips=document.createElement("div");chips.className="mcp-chips";
  names.forEach(function(name){
    var chip=document.createElement("span");chip.className="chip";chip.textContent=name;chips.appendChild(chip);
  });
  details.appendChild(chips);
  return details;
}
/* A package extension that asks for settings gets a form under its name row:
   one input per declared field. A secret is never read back from the agent —
   the input starts empty, its placeholder only says one is saved, and an
   empty input on Save means "keep it", so clearing one is its own button. */
function extConfigForm(ext){
  var fields=ext.configFields||[];
  if(!fields.length)return null;
  var config=ext.config||{};
  var secrets=ext.secrets||[];
  var form=document.createElement("div");form.className="mcp-config";
  var inputs={};
  fields.forEach(function(field){
    var row=document.createElement("div");row.className="mcp-field";
    var label=document.createElement("span");label.textContent=field.label||field.key;
    var input=document.createElement("input");
    input.type=field.secret?"password":"text";
    input.autocomplete="off";
    input.setAttribute("aria-label",field.label||field.key);
    if(field.placeholder)input.placeholder=field.placeholder;
    if(field.secret){
      var saved=secrets.indexOf(field.key)!==-1;
      input.value="";
      input.placeholder=saved?"Saved \u2014 type to replace":(field.placeholder||"Not set");
    }else{
      input.value=config[field.key]||"";
    }
    row.appendChild(label);row.appendChild(input);
    if(field.secret&&secrets.indexOf(field.key)!==-1){
      var clear=document.createElement("button");clear.type="button";clear.className="mcp-clear";
      clear.textContent="Clear";
      clear.addEventListener("click",function(){
        clear.disabled=true;
        saveExtConfig(ext,[[field.key,""]]);
      });
      row.appendChild(clear);
    }
    form.appendChild(row);
    inputs[field.key]=input;
  });
  var save=document.createElement("button");save.type="button";save.className="primary mcp-save";
  save.textContent="Save";
  save.addEventListener("click",function(){
    var patch=[];
    fields.forEach(function(field){
      var input=inputs[field.key];
      if(!input)return;
      var value=input.value;
      // An empty secret means "keep what is saved"; a secret is never sent
      // back by a save, because the drawer never received it.
      if(field.secret&&value==="")return;
      if(!field.secret&&value===(config[field.key]||""))return;
      patch.push([field.key,value]);
    });
    if(!patch.length){extMsg("No changes to save.",false);return;}
    save.disabled=true;
    saveExtConfig(ext,patch,function(){save.disabled=false});
  });
  form.appendChild(save);
  return form;
}
function saveExtConfig(ext,patch,done){
  var body={config:{}};
  patch.forEach(function(pair){body.config[pair[0]]=pair[1]});
  extMsg("",false);
  api("POST","/extensions/"+encodeURIComponent(ext.name)+"/config",body).then(function(){
    extMsg("Settings saved.",false);loadExtensions();
  }).catch(function(err){
    extMsg(err.message,true);
  }).then(function(){if(done)done()});
}
function renderExtensions(data){
  var items=(data&&data.extensions)||[];
  extBox.textContent="";
  if(!items.length){
    var empty=document.createElement("div");empty.className="mcp-empty";
    var title=document.createElement("strong");title.textContent="No extensions yet";
    var hint=document.createElement("p");hint.textContent="Bundle one at deploy time (ownagent create --ext) or connect an MCP server below.";    empty.appendChild(title);empty.appendChild(hint);extBox.appendChild(empty);
  }
  items.forEach(function(ext){
    var packaged=ext.kind==="package";
    var item=document.createElement("div");item.className="mcp-item";
    var top=document.createElement("div");top.className="mcp-top";
    var name=document.createElement("span");name.className="mcp-name";
    name.textContent=ext.name;name.title=ext.name;
    var badge=document.createElement("span");badge.className="badge";
    badge.textContent=ext.builtin===true?"Built-in":packaged?"Package":"MCP";
    if(ext.builtin===true&&typeof ext.description==="string")badge.title=ext.description;
    top.appendChild(name);top.appendChild(badge);
    if(!packaged){
      var status=document.createElement("span");status.className=extStatusClass(ext.status);
      status.textContent=extStatusLabel(ext.status);top.appendChild(status);
    }
    top.appendChild(extSwitch(ext));
    item.appendChild(top);
    if(packaged){
      var configForm=extConfigForm(ext);
      if(configForm)item.appendChild(configForm);
    }
    if(ext.builtin===true&&typeof ext.description==="string"){
      var about=document.createElement("p");about.className="mcp-hint";
      about.textContent=ext.description;item.appendChild(about);
    }
    if(!packaged){
      var url=document.createElement("p");url.className="mcp-url";
      url.textContent=ext.url;url.title=ext.url;item.appendChild(url);
      if(ext.error){
        var error=document.createElement("p");error.className="mcp-err";
        error.textContent=ext.error;item.appendChild(error);
      }
    }
    var foot=document.createElement("div");foot.className="mcp-foot";
    foot.appendChild(extToolList(ext));
    if(!packaged){
      var actions=document.createElement("div");actions.className="mcp-actions";
      actions.appendChild(extIcon("Reconnect "+ext.name,EXT_REFRESH,false,function(){
        extMsg("Reconnecting...",false);
        api("POST","/mcp/"+encodeURIComponent(ext.id)+"/refresh",{}).then(function(){
          extMsg("",false);loadExtensions();
        }).catch(function(err){extMsg(err.message,true)});
      }));
      actions.appendChild(extIcon("Delete "+ext.name,EXT_TRASH,true,function(){
        if(!confirm("Delete the MCP server "+ext.name+"?"))return;
        api("DELETE","/mcp/"+encodeURIComponent(ext.id)).then(loadExtensions).catch(function(err){extMsg(err.message,true)});
      }));
      foot.appendChild(actions);
    }
    item.appendChild(foot);
    extBox.appendChild(item);
  });
}
function loadExtensions(){
  extMsg("",false);
  api("GET","/extensions").then(renderExtensions).catch(function(err){extMsg(err.message,true)});
}
function addHeaderRow(key,value){
  var row=document.createElement("div");row.className="mcp-hrow";
  var name=document.createElement("input");name.className="mcp-hkey";
  name.placeholder="Header";name.setAttribute("aria-label","Header name");name.autocomplete="off";name.value=key||"";
  var val=document.createElement("input");val.className="mcp-hval";
  val.placeholder="Value";val.setAttribute("aria-label","Header value");val.autocomplete="off";val.value=value||"";
  var remove=document.createElement("button");remove.type="button";remove.className="mcp-hdel";
  remove.setAttribute("aria-label","Remove header");remove.textContent="\u00d7";
  remove.addEventListener("click",function(){row.parentNode.removeChild(row)});
  row.appendChild(name);row.appendChild(val);row.appendChild(remove);
  extHeaderRows.appendChild(row);
  return name;
}
function setAuthMode(mode){
  extAuth.value=mode;
  extTokenRow.hidden=mode!=="bearer";
  extHeadersBox.hidden=mode!=="custom";
  if(mode==="custom"&&!extHeaderRows.children.length)addHeaderRow("","");
}
function authHeaders(){
  var mode=extAuth.value;
  if(mode==="none")return {};
  if(mode==="bearer"){
    var token=extToken.value.trim();
    if(!token){extMsg("Enter a token for Bearer authentication.",true);extToken.focus();return null}
    return {Authorization:token.slice(0,7).toLowerCase()==="bearer "?token:"Bearer "+token};
  }
  var headers={},rows=extHeaderRows.children;
  for(var i=0;i<rows.length;i++){
    var key=rows[i].children[0].value.trim();
    var value=rows[i].children[1].value.trim();
    if(!key&&!value)continue;
    if(!key){extMsg("Every header value needs a header name.",true);rows[i].children[0].focus();return null}
    headers[key]=value;
  }
  return headers;
}
function resetAdd(){
  extName.value="";extUrl.value="";extToken.value="";
  extHeaderRows.textContent="";
  setAuthMode("none");
  extMsg("",false);
}
function setAddOpen(open){
  extForm.classList.toggle("on",open);
  extAddButton.setAttribute("aria-expanded",open?"true":"false");
  if(open)extUrl.focus();
}
extAuth.addEventListener("change",function(){
  setAuthMode(extAuth.value);
  if(extAuth.value==="bearer")extToken.focus();
});
extAddHeaderButton.addEventListener("click",function(){addHeaderRow("","").focus()});
extAddButton.addEventListener("click",function(){
  var open=!extForm.classList.contains("on");
  if(open)setAddOpen(true);else{resetAdd();setAddOpen(false)}
});
extCancelButton.addEventListener("click",function(){resetAdd();setAddOpen(false)});
extOpenButton.addEventListener("click",function(){
  document.body.classList.remove("sb-open");
  resetAdd();setAddOpen(false);
  extSheet.classList.add("on");loadExtensions();
});
extCloseButton.addEventListener("click",function(){extSheet.classList.remove("on")});
extSheet.addEventListener("click",function(e){if(e.target===extSheet)extSheet.classList.remove("on")});
extForm.addEventListener("submit",function(e){
  e.preventDefault();
  var url=extUrl.value.trim();
  if(!url){extMsg("Enter the server URL.",true);extUrl.focus();return}
  var headers=authHeaders();
  if(headers===null)return;
  var body={url:url};
  if(extName.value.trim())body.name=extName.value.trim();
  if(Object.keys(headers).length)body.headers=headers;
  extMsg("Connecting...",false);
  api("POST","/mcp",body).then(function(){
    resetAdd();setAddOpen(false);loadExtensions();
  }).catch(function(err){extMsg(err.message,true)});
});

/* ── The live subscription ───────────────────────────────────────────── */
/* The open conversation is followed, not just loaded. One
   GET /threads/:id with Accept: text/event-stream answers with the stored
   transcript and state (MESSAGES_SNAPSHOT, STATE_SNAPSHOT) and then every
   event of a run on that thread as it happens — a run started from this page
   and a run started anywhere else. POST /run answered with 202 therefore
   has nothing to stream: the turn runs on the agent and its events arrive
   here, which is also what lets a turn outlive the tab that started it. */
function closeStream(){
  if(retryTimer){clearTimeout(retryTimer);retryTimer=0}
  var ctrl=streamCtrl;streamCtrl=null;
  if(ctrl){try{ctrl.abort()}catch(e){}}
}
/* One SSE response's data: lines, in order, to onEvent. */
function sse(res,onEvent){
  var reader=res.body.getReader(),decoder=new TextDecoder(),buffer="";
  return (function pump(){
    return reader.read().then(function(chunk){
      if(chunk.done)return;
      buffer+=decoder.decode(chunk.value,{stream:true});
      var cut;
      while((cut=buffer.indexOf("\\n\\n"))>=0){
        var frame=buffer.slice(0,cut);buffer=buffer.slice(cut+2);
        frame.split("\\n").forEach(function(row){
          if(row.indexOf("data:")!==0)return;
          var ev;
          try{ev=JSON.parse(row.slice(5))}catch(_){return}
          onEvent(ev);
        });
      }
      return pump();
    });
  })();
}
/* Follow one thread id until the page moves on or the stream ends. */
function connect(id){
  closeStream();
  var ctrl=new AbortController();streamCtrl=ctrl;
  retryDelay=800;
  var note=columnNote("Loading conversation\\u2026");
  fetch("/threads/"+encodeURIComponent(id),{headers:headers({accept:"text/event-stream"}),signal:ctrl.signal})
    .then(function(res){
      if(res.status===401){
        store.clear();
        return askToken("This agent needs a token. Enter AUTH_TOKEN.").then(function(){
          if(streamCtrl===ctrl)connect(id);
        });
      }
      if(!res.ok)throw new Error("HTTP "+res.status);
      if(!res.body||!res.body.getReader)throw new Error("no stream");
      return sse(res,function(ev){
        if(note.parentNode)note.parentNode.removeChild(note);
        live(ev,id);
      });
    })
    .then(function(){
      /* The stream ended while nobody closed it: the phone went to sleep, the
         network changed, a proxy let it go. Nothing was lost — the turn kept
         running on the agent and its events are still there to replay — so
         reopen it rather than leave the page with a dead conversation. */
      if(streamCtrl===ctrl){streamCtrl=null;reconnect(id)}
    })
    .catch(function(err){
      if(streamCtrl!==ctrl)return;
      streamCtrl=null;
      if(err&&err.name==="AbortError")return;
      reconnect(id);
    });
}
/* Reopen the stream while the page can: at once with a short backoff, and as
   soon as the tab is visible again — a phone in the background suspends the
   connection, and retrying before anyone is looking only burns power. */
function reconnect(id){
  if(threadId!==id||retryTimer)return;
  if(!netNote||!netNote.parentNode)netNote=columnNote("\\u26a0 Connection lost \\u2014 reconnecting\\u2026");
  if(document.visibilityState&&document.visibilityState!=="visible")return;
  retryTimer=setTimeout(function(){
    retryTimer=0;
    if(threadId===id)connect(id);
  },retryDelay);
  retryDelay=Math.min(retryDelay*2,8000);
}
function visibleAgain(){
  if(document.visibilityState&&document.visibilityState!=="visible")return;
  if(streamCtrl)return;
  if(retryTimer){clearTimeout(retryTimer);retryTimer=0}
  connect(threadId);
}
if(document.addEventListener)document.addEventListener("visibilitychange",visibleAgain);
window.addEventListener("online",visibleAgain);

/* One event of the thread's live stream: the snapshot starts the conversation
   from what the thread holds, and every later event fills the panel of the
   turn it belongs to. */
function live(ev,id){
  if(threadId!==id)return;
  if(ev&&ev.type==="MESSAGES_SNAPSHOT"){
    clearColumn();
    var list=ev.messages||[];
    showConversation(list);
    /* A message this page sent may not have reached the transcript the
       snapshot was read from yet: leave it on screen until it does. */
    var seen=list.filter(function(m){return m.role==="user"}).map(function(m){return String(m.content)});
    unsynced=unsynced.filter(function(text){
      var at=seen.lastIndexOf(text);
      if(at>=0){seen.splice(at,1);return false}
      userTurn(text);return true;
    });
    welcome.hidden=column.children.length>1;
    /* The snapshot is the conversation as stored, not a turn being received:
       whatever the page was drawing belongs to the conversation left behind.
       A turn still running on this thread replays its RUN_STARTED right after
       the snapshot, and that is what turns the Stop button back on. */
    busyNow(false);
    return;
  }
  /* The stored state rides along with the transcript and arrives as
     STATE_SNAPSHOT, with later changes as STATE_DELTA. Neither is a turn's
     event, so neither opens a panel: an idle conversation opened from the
     sidebar keeps its messages and its Send button, not an empty turn and a
     Stop that has nothing to stop. */
  if(ev&&(ev.type==="STATE_SNAPSHOT"||ev.type==="STATE_DELTA")){
    mergeState(ev);
    return;
  }
  /* A turn this page already ended (a stop the agent answered without a
     RUN_FINISHED, and then that event arriving late): there is no panel to
     finish and nothing running, so it draws nothing. */
  if(ev&&ev.type==="RUN_FINISHED"&&!liveOut&&!busy)return;
  var out=livePanel();
  event(ev,out);
  if(ev&&ev.type==="RUN_STARTED")busyNow(true);
  else if(ev&&(ev.type==="RUN_FINISHED"||ev.type==="RUN_ERROR")){
    /* A turn the page stopped ends here: it keeps whatever text it wrote, and
       with none it says Stopped rather than reporting an answer that never
       came. The messages this page sent stay in unsynced until a snapshot
       holds them: the next run's own message may have been sent after this one
       ended and is not in the transcript yet. */
    var stopped=out===stoppedPanel;
    if(stopped)stoppedPanel=null;
    if(!out.text&&!out.failed)line(out,"note",stopped?"Stopped":"(no answer)");
    settle(out);liveOut=null;busyNow(false);loadThreads();
  }
}
/* The panel one turn draws into, made when its first event arrives. */
function livePanel(){
  if(!liveOut){liveOut=panel();busyNow(true)}
  return liveOut;
}

/* ── One run ─────────────────────────────────────────────────────────── */
/* AG-UI has no model field, so the picker rides in forwardedProps: the server
   switches this thread's conversation to it before the turn, keeping the context.

   Only the message just submitted rides along: the conversation itself lives
   in the agent's pi-durable storage, so the page never sends the transcript
   back. The answer is the 202 the run was accepted with; the turn's events
   come back on the subscription the page already holds. */
function send(payload,out){
  if(!streamCtrl)connect(threadId);
  return fetch("/run",{
    method:"POST",
    headers:headers({"content-type":"application/json","accept":"application/json"}),
    body:JSON.stringify(payload)
  }).then(function(res){
    if(res.status===401){
      store.clear();
      if(out)resetPanel(out);
      return askToken("This agent needs a token. Enter AUTH_TOKEN.").then(function(){return send(payload,out)});
    }
    if(!res.ok)return res.json().catch(function(){return {}}).then(function(body){
      throw new Error(body.error||("HTTP "+res.status));
    });
    return res.json();
  });
}

/* ── Send and stop ───────────────────────────────────────────────────── */
/* One button, as a messenger has: while a turn runs and the box is empty it
   is Stop, and with text in the box it is Send again. Sending while a turn
   runs stops that turn first and starts this message as a turn of its own
   (POST /threads/:id/abort, then POST /run), so its answer is drawn below
   the message just sent rather than appended to the old turn's panel. */
function updateButton(){
  var mode=busy&&input.value.trim()===""?"stop":"send";
  var state=mode+(busy?"+busy":"");
  if(state===buttonState)return;
  buttonState=state;
  if(mode==="stop"){
    sendButton.innerHTML=STOP;
    sendButton.setAttribute("aria-label","Stop");
    sendButton.title="Stop the running turn";
  }else{
    sendButton.innerHTML=ARROW;
    sendButton.setAttribute("aria-label","Send");
    sendButton.title=busy?"Send \\u2014 stops the running turn and starts this message":"Send";
  }
}
function busyNow(on){busy=on;updateButton()}

/* POST /threads/:id/abort: stop the turn id runs, and resolve once the
   agent's conversation is idle again. A thread with no conversation there has
   nothing to stop, so a 404 is not an error here. */
function stopRun(id){
  return fetch("/threads/"+encodeURIComponent(id)+"/abort",{
    method:"POST",
    headers:headers({accept:"application/json"})
  }).then(function(res){
    if(res.status===401){
      store.clear();
      return askToken("This agent needs a token. Enter AUTH_TOKEN.").then(function(){return stopRun(id)});
    }
    if(res.status===404)return undefined;
    if(!res.ok)return res.json().catch(function(){return {}}).then(function(body){
      throw new Error(body&&body.error?body.error:"HTTP "+res.status);
    });
    return res.json();
  });
}
/* How long a stopped turn's RUN_FINISHED still has to arrive before the page
   ends the panel itself. */
var STOP_GRACE=1000;
/* End a panel whose stop the agent answered with an idle conversation, so no
   RUN_FINISHED is on its way: the turn it no longer has, a stop that raced the
   turn's own end, an event that was lost. The panel keeps the answer it wrote
   and says Stopped when it wrote none, and the composer gets its Send back —
   unless the page moved on (another conversation, another turn) meanwhile, or
   RUN_FINISHED ended the panel first. */
function endStopped(panel,id){
  setTimeout(function(){
    if(threadId!==id||stoppedPanel!==panel)return;
    var current=liveOut===panel;
    stoppedPanel=null;
    if(!panel.text&&!panel.failed)line(panel,"note","Stopped");
    settle(panel);
    if(current){liveOut=null;busyNow(false);loadThreads()}
  },STOP_GRACE);
}
/* Stop: the turn ends where it is and keeps the text it wrote. Its
   RUN_FINISHED arrives on the subscription, which clears the panel and gives
   the composer its Send button back; a stop the agent answers without one is
   ended here by endStopped. */
function stopTurn(){
  if(aborting||!busy)return;
  aborting=true;
  var panel=liveOut;
  /* Stopping is still a run in progress: the dots stay until it ends. */
  if(panel){stoppedPanel=panel;setStatus(panel,true)}
  var id=threadId;
  stopRun(id).then(function(){
    aborting=false;
    if(panel)endStopped(panel,id);
  },function(err){
    /* The turn could not be stopped: it is still running, so its panel keeps
       drawing and the composer keeps its Stop. The failed stop is shown in it. */
    aborting=false;stoppedPanel=null;
    if(threadId!==id||!liveOut)return;
    setStatus(liveOut,true);
    line(liveOut,"note err","\\u26a0 Could not stop the turn: "+(err&&err.message?err.message:String(err)));
  });
}
/* A message sent while a turn runs: stop it, then send this one. Waiting for
   the abort's answer is what orders them — the agent's conversation is idle
   when it replies, so the run sent after it starts a turn of its own instead
   of queueing behind the old one. The new turn opens its panel on its own
   RUN_STARTED: until then the stopped turn may still be writing into its
   panel, and its RUN_FINISHED comes before the new turn's RUN_STARTED. */
function interrupt(payload){
  /* A stop is already on its way: send this message behind it (pi queues it)
     rather than asking for a second stop that could hit the new turn. */
  if(aborting){attempt(payload,false);return}
  var id=threadId;
  aborting=true;
  if(liveOut){stoppedPanel=liveOut;setStatus(liveOut,true)}
  var after=function(){
    aborting=false;
    attempt(payload,threadId===id);
  };
  stopRun(id).then(after,function(err){
    /* The turn could not be stopped (the network, a refused route). The message
       still goes: pi queues it behind the turn that kept running, and its own
       RUN_STARTED opens the panel once that turn ends. */
    if(threadId===id)columnNote("\\u26a0 Could not stop the running turn \\u2014 sending anyway");
    attempt(payload,false);
    aborting=false;
  });
}
/* One run: panelNow opens its panel here and now — a message sent while
   nothing runs. A message that interrupted a turn leaves the panel to its own
   RUN_STARTED (see interrupt), because the stopped turn may still write. */
function attempt(payload,panelNow){
  var out=null;
  if(panelNow){
    out=livePanel();
    setStatus(out,true);
    busyNow(true);
  }
  send(payload,out).catch(function(err){
    var text="\\u26a0 "+(err&&err.message?err.message:String(err));
    if(out){
      liveOut=null;busyNow(false);
      out.failed=true;
      line(out,"answer err",text);
      settle(out);
    }else{
      columnNote(text);
    }
    loadThreads();
    input.focus();
  });
}
function submit(){
  var text=input.value.trim();
  if(!text)return;
  input.value="";
  grow();
  updateButton();
  stick=true;
  userTurn(text);
  unsynced.push(text);
  var payload={threadId:threadId,runId:uuid(),messages:[{id:uuid(),role:"user",content:text}],state:state};
  var model=selectedModel();
  if(model)payload.forwardedProps={model:model};
  /* While a turn runs the message interrupts it: messenger style, where what
     was just typed is the thing to answer now. */
  if(busy){interrupt(payload);return}
  attempt(payload,true);
}

/* Auto-growing composer: Enter sends, Shift+Enter breaks the line, and an
   IME's composing Enter (Korean, Japanese, Chinese) never sends. */
function grow(){
  input.style.height="auto";
  var height=input.scrollHeight;
  input.style.height=Math.min(height,200)+"px";
}
input.addEventListener("input",function(){grow();updateButton()});
input.addEventListener("keydown",function(e){
  if(e.key!=="Enter"||e.shiftKey)return;
  if(e.isComposing||e.keyCode===229)return;
  e.preventDefault();
  submit();
});
form.addEventListener("submit",function(e){e.preventDefault();submit()});
sendButton.addEventListener("click",function(){
  /* An empty box while a turn runs means the button is Stop. */
  if(busy&&input.value.trim()===""){stopTurn();return}
  submit();
});

/* ── Sidebar ─────────────────────────────────────────────────────────── */
function toggleSidebar(){
  if(wide.matches)document.body.classList.toggle("sb-collapsed");
  else document.body.classList.toggle("sb-open");
}
sbToggle.addEventListener("click",toggleSidebar);
sbClose.addEventListener("click",function(){document.body.classList.remove("sb-open")});
scrim.addEventListener("click",function(){document.body.classList.remove("sb-open")});
newButton.addEventListener("click",showWelcome);

setAuthMode("none");
reset();
busyNow(false);
grow();
loadAll();
</script>
</body>
</html>
`;

/**
 * The agent's name as the page writes it: words split on `-`, `_` and spaces,
 * each starting with a capital and keeping the letters it was given, so a
 * deployment's `assist`, `my-agent`, `my_agent` and `ownAgent` read as
 * `Assist`, `MyAgent`, `MyAgent` and `OwnAgent`.
 */
function displayName(name: string): string {
	return name
		.split(/[-_\s]+/)
		.filter((word) => word !== "")
		.map((word) => word[0].toUpperCase() + word.slice(1))
		.join("");
}

/**
 * The page for an agent of this name. The name reaches the markup as text, so
 * it is escaped here rather than trusted: it is set by a deployment, and a
 * stray `&` in it must not break the page.
 */
export function page(name: string): string {
	const safe = displayName(name)
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");
	return PAGE.replaceAll("__NAME__", safe || "OwnAgent");
}
