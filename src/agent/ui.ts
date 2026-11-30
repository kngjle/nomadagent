/**
 * The mobile web chat at `GET /`: one HTML page, no build step, no CDN. The
 * owner opens the agent's URL, enters `AUTH_TOKEN` once, and talks to it; the
 * page keeps the token in this browser's `localStorage`.
 *
 * It speaks the same AG-UI 1.0 `POST /agent` the API does, and reads the whole
 * event set: a run's `data:` lines are parsed off the response stream and each
 * family is applied as it arrives — the thinking process into a collapsible
 * `Thinking` block, the answer into the bubble, tool calls and results into
 * their own blocks, and snapshots, state deltas, activity, subagent and custom
 * events without breaking the stream. Kept to plain HTML/CSS/JS so the page
 * stays small and the worker bundle barely moves.
 *
 * When the worker has `AUTH_TOKEN` set, `/models`, `/sessions` and `/agent` answer 401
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
<title>__NAME__</title>
<style>
:root{--bg:#fff;--fg:#111;--dim:#6b7280;--line:#e5e7eb;--me:#2563eb;--ai:#f3f4f6;--err:#dc2626}
@media (prefers-color-scheme:dark){:root{--bg:#0f1115;--fg:#e5e7eb;--dim:#9ca3af;--line:#262b33;--me:#2563eb;--ai:#1b1f26;--err:#f87171}}
*{box-sizing:border-box}
html,body{margin:0;height:100%}
body{display:flex;flex-direction:column;height:100dvh;background:var(--bg);color:var(--fg);
 font:15px/1.5 -apple-system,system-ui,"Apple SD Gothic Neo","Malgun Gothic",sans-serif}
header,form{flex:none;display:flex;gap:8px;align-items:center;border-color:var(--line)}
header{padding:8px 12px;padding-top:calc(8px + env(safe-area-inset-top));border-bottom:1px solid var(--line);flex-wrap:wrap}
h1{margin:0;font-size:16px;font-weight:700}
select,input,button{font-size:16px;font-family:inherit;color:inherit;background:var(--bg);
 border:1px solid var(--line);border-radius:10px;padding:8px 10px;min-width:0}
select{flex:1;text-overflow:ellipsis}
/* The model picker is a small chip: it rides the header row when there is room
   and drops to a line of its own, right-aligned, on a narrow phone. */
#model{flex:0 0 auto;max-width:60%;margin-left:auto;font-size:13px;padding:6px 8px}
button{cursor:pointer}
button:disabled{opacity:.5;cursor:default}
#lock{flex:none;padding:8px 9px;line-height:1}
#mcp-open{flex:none;padding:8px 9px;line-height:1}
/* The MCP drawer: switch registered servers on and off, add, reconnect, delete. */
#mcp-sheet{position:fixed;inset:0;display:none;align-items:flex-end;justify-content:center;
 padding:16px;background:rgba(0,0,0,.45);z-index:8}
#mcp-sheet.on{display:flex}
#mcp-sheet .sheet{width:100%;max-width:560px;max-height:86dvh;overflow:auto;padding:12px 14px;
 padding-bottom:calc(14px + env(safe-area-inset-bottom));background:var(--bg);border:1px solid var(--line);
 border-radius:14px;display:flex;flex-direction:column;gap:10px}
#mcp-sheet .sheet>header{display:flex;align-items:center;gap:8px}
#mcp-sheet .sheet>header strong{flex:1;font-size:16px}
#mcp-sheet .row{display:flex;gap:10px;align-items:flex-start;padding:8px 0;border-top:1px solid var(--line)}
#mcp-sheet .row:first-child{border-top:0}
#mcp-sheet .row .grow{flex:1;min-width:0}
#mcp-sheet .row b{font-size:14px}
#mcp-sheet .row p{margin:2px 0 0;font-size:12px;color:var(--dim);word-break:break-word;white-space:pre-wrap}
#mcp-sheet .row input[type=checkbox]{flex:none;width:20px;height:20px;margin:2px 0 0}
#mcp-sheet .row button{flex:none;padding:6px 8px;font-size:13px;border-radius:8px}
#mcp-sheet form{display:flex;flex-direction:column;gap:6px;border:0;padding:0}
#log{flex:1;overflow-y:auto;padding:12px;display:flex;flex-direction:column;gap:8px;
 overscroll-behavior:contain;-webkit-overflow-scrolling:touch}
.msg{max-width:86%;padding:8px 12px;border-radius:14px;white-space:pre-wrap;word-break:break-word}
.me{align-self:flex-end;background:var(--me);color:#fff;border-bottom-right-radius:4px}
.ai{align-self:flex-start;background:var(--ai);border-bottom-left-radius:4px}
.run{display:flex;flex-direction:column;gap:6px;max-width:88%}
.note{align-self:center;margin:4px 0;color:var(--dim);font-size:13px;text-align:center}
.err{color:var(--err)}
.status{font-size:12px;color:var(--dim)}
.status:empty{display:none}
.answer{white-space:pre-wrap;word-break:break-word}
.meta{font-size:12px;color:var(--dim)}
/* Collapsible detail blocks: the thinking process, tool calls, activities and
   the session history have the same shape, so one rule styles them all. */
.reason,.tool,.act,.hist{border:1px solid var(--line);border-radius:10px;padding:4px 8px;
 font-size:13px;color:var(--dim);max-width:100%}
.reason summary,.tool summary,.act summary,.hist summary{cursor:pointer;color:var(--dim)}
.reason-body,.tool-args,.tool-result,.act-body,.hist-body{margin-top:4px;color:var(--fg);
 white-space:pre-wrap;word-break:break-word}
.tool-result{color:var(--dim)}
.hist-row{color:var(--fg);white-space:pre-wrap;word-break:break-word}
form{padding:8px 12px;padding-bottom:calc(8px + env(safe-area-inset-bottom));border-top:1px solid var(--line)}
#text{flex:1;border-radius:20px;padding:10px 14px}
#send{flex:none;border-radius:20px;padding:10px 14px;font-weight:600}
#auth{position:fixed;inset:0;display:none;align-items:center;justify-content:center;
 padding:16px;background:rgba(0,0,0,.45);z-index:9}
#auth.on{display:flex}
#auth form{flex-direction:column;align-items:stretch;width:100%;max-width:320px;padding:16px;
 background:var(--bg);border:1px solid var(--line);border-radius:14px}
#auth strong{font-size:15px}
#auth p{margin:0;font-size:13px;color:var(--dim)}
</style>
</head>
<body>
<header>
 <h1>__NAME__</h1>
 <select id="sessions" aria-label="Select conversation"><option value="">New conversation</option></select>
 <button id="new" type="button" title="New conversation">+ New</button>
 <button id="lock" type="button" title="Clear the token and enter it again" aria-label="Token">🔒</button>
 <button id="mcp-open" type="button" title="MCP servers" aria-label="MCP">⚙</button>
 <select id="model" aria-label="Select model"></select>
</header>
<div id="log" role="log" aria-live="polite"></div>
<form id="form">
 <input id="text" autocomplete="off" autocapitalize="sentences" enterkeyhint="send" placeholder="Message">
 <button id="send" type="submit">Send</button>
</form>
<div id="mcp-sheet" role="dialog" aria-modal="true" aria-labelledby="mcp-title">
 <div class="sheet">
  <header><strong id="mcp-title">MCP servers</strong><button id="mcp-close" type="button">Close</button></header>
  <section>
   <div id="mcp-list"></div>
   <form id="mcp-form">
    <input id="mcp-name" placeholder="Name (optional)" autocomplete="off">
    <input id="mcp-url" placeholder="https://mcp.deepwiki.com/mcp" autocapitalize="off" autocomplete="off" inputmode="url">
    <input id="mcp-headers" placeholder='Headers JSON (optional), e.g. {"Authorization":"Bearer ..."}' autocapitalize="off" autocomplete="off">
    <button type="submit">Add MCP</button>
   </form>
   <p class="meta">A server that needs auth takes an Authorization header in the headers JSON.</p>
   <p id="mcp-msg" class="status"></p>
  </section>
  <p id="mcp-tools" class="meta"></p>
 </div>
</div>
<div id="auth" role="dialog" aria-modal="true" aria-labelledby="auth-title">
 <form id="auth-form">
  <strong id="auth-title">Token</strong>
  <p id="auth-note">This agent needs a token.</p>
  <input id="token" type="password" autocomplete="current-password" placeholder="AUTH_TOKEN" enterkeyhint="go">
  <button type="submit">Connect</button>
 </form>
</div>
<script>
var log=document.getElementById("log"),form=document.getElementById("form"),
    input=document.getElementById("text"),sendButton=document.getElementById("send"),
    select=document.getElementById("sessions"),newButton=document.getElementById("new"),
    modelSelect=document.getElementById("model"),
    lockButton=document.getElementById("lock"),authBox=document.getElementById("auth"),
    authForm=document.getElementById("auth-form"),tokenInput=document.getElementById("token"),
    authNote=document.getElementById("auth-note"),
    mcpSheet=document.getElementById("mcp-sheet"),mcpOpenButton=document.getElementById("mcp-open"),
    mcpCloseButton=document.getElementById("mcp-close"),mcpBox=document.getElementById("mcp-list"),
    mcpForm=document.getElementById("mcp-form"),mcpName=document.getElementById("mcp-name"),
    mcpUrl=document.getElementById("mcp-url"),mcpHeaders=document.getElementById("mcp-headers"),
    mcpMessage=document.getElementById("mcp-msg"),mcpTools=document.getElementById("mcp-tools");
var threadId=uuid(),messages=[],sessions=[],busy=false,hint=null,pending=null;
/* The AG-UI state document of this page: STATE_SNAPSHOT replaces it and each
   STATE_DELTA applies RFC 6902 operations to it. */
var state={};

/* The token lives in localStorage under "own_token" and rides on /sessions and
   /agent only; the page, the health check and the preflight need none. */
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
function bottom(){log.scrollTop=log.scrollHeight}
function bubble(role,text){var el=document.createElement("div");el.className="msg "+role;el.textContent=text;log.appendChild(el);bottom();return el}
function note(text){var el=document.createElement("p");el.className="note";el.textContent=text;log.appendChild(el);bottom();return el}
function busyNow(on){busy=on;sendButton.disabled=on;input.disabled=on;input.placeholder=on?"Answering…":"Message"}

/* One run's bubble: a column of blocks (status line, history, thinking, tools,
   the answer, notes) that each event family fills in. */
function panel(){
  var el=document.createElement("div");el.className="msg ai run";log.appendChild(el);
  var status=document.createElement("div");status.className="status";el.appendChild(status);
  bottom();
  return {el:el,status:status,answers:{},reasons:{},tools:{},acts:{},text:"",failed:false};
}

function line(out,cls,text){
  var el=document.createElement("div");el.className=cls;el.textContent=text;
  out.el.appendChild(el);bottom();return el;
}

function answerBlock(out,id){
  id=id||"answer";
  var block=out.answers[id];
  if(!block){
    var el=document.createElement("div");el.className="answer";
    out.el.appendChild(el);bottom();
    block=out.answers[id]={el:el,text:""};
  }
  return block;
}

function reasonBlock(out,id){
  id=id||"reason";
  var block=out.reasons[id];
  if(!block){
    var box=document.createElement("details");box.className="reason";
    var summary=document.createElement("summary");summary.textContent="Thinking…";box.appendChild(summary);
    var body=document.createElement("div");body.className="reason-body";box.appendChild(body);
    out.el.appendChild(box);bottom();
    block=out.reasons[id]={box:box,summary:summary,body:body,text:""};
  }
  return block;
}

function toolBlock(out,id,name){
  id=id||"tool";
  var block=out.tools[id];
  if(!block){
    var box=document.createElement("details");box.className="tool";
    var summary=document.createElement("summary");
    summary.textContent="🔧 "+(name||id);box.appendChild(summary);
    var args=document.createElement("div");args.className="tool-args";box.appendChild(args);
    var result=document.createElement("div");result.className="tool-result";box.appendChild(result);
    out.el.appendChild(box);bottom();
    block=out.tools[id]={box:box,summary:summary,args:args,result:result,text:"",name:name||id};
  }
  return block;
}

function activityBlock(out,id,type,content,replace){
  id=id||"activity";
  var block=out.acts[id];
  if(!block){
    var box=document.createElement("details");box.className="act";
    var summary=document.createElement("summary");summary.textContent="Activity "+(type||"");box.appendChild(summary);
    var body=document.createElement("div");body.className="act-body";box.appendChild(body);
    out.el.appendChild(box);bottom();
    block=out.acts[id]={box:box,summary:summary,body:body,type:type||"",content:undefined};
  }
  if(content!==undefined&&(replace!==false||block.content===undefined))block.content=content;
  block.body.textContent=typeof block.content==="string"?block.content:JSON.stringify(block.content);
  return block;
}

/* MESSAGES_SNAPSHOT: the session's transcript, reconciled by message id so a
   second snapshot updates the rows it already drew instead of repeating them. */
function history(out,list){
  if(!out.hist){
    var box=document.createElement("details");box.className="hist";
    var summary=document.createElement("summary");summary.textContent="History";box.appendChild(summary);
    var body=document.createElement("div");body.className="hist-body";box.appendChild(body);
    out.el.appendChild(box);bottom();
    out.hist={box:box,summary:summary,body:body,rows:{}};
  }
  var rows=out.hist.rows;
  (list||[]).forEach(function(m){
    if(!m||typeof m!=="object")return;
    var id=String(m.id||uuid());
    var text=m.content===undefined||m.content===null?"":String(m.content);
    if(m.toolCalls&&m.toolCalls.length){
      text+=(text?" ":"")+"🔧 "+m.toolCalls.map(function(c){
        return c&&c.function&&c.function.name?c.function.name:"tool";
      }).join(", ");
    }
    var prefix=m.role==="user"?"You: ":m.role==="assistant"?"":m.role==="tool"?"Tool: ":(m.role||"")+": ";
    var row=rows[id];
    if(!row){
      row=document.createElement("div");row.className="hist-row "+(m.role||"");
      out.hist.body.appendChild(row);rows[id]=row;
    }
    row.textContent=prefix+text;
  });
  out.hist.summary.textContent="History ("+Object.keys(rows).length+")";
}

/* RFC 6902's add/replace/remove over the paths a state delta uses. */
function pointer(path){
  return String(path||"").split("/").slice(1).map(function(p){
    return p.replace(/~1/g,"/").replace(/~0/g,"~");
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

function tokens(usage){
  if(!usage)return "";
  var parts=[];
  if(typeof usage.input==="number")parts.push("in "+usage.input);
  if(typeof usage.output==="number")parts.push("out "+usage.output);
  if(typeof usage.reasoning==="number")parts.push("reasoning "+usage.reasoning);
  if(!parts.length&&typeof usage.total==="number")parts.push("total "+usage.total);
  return parts.join(" · ");
}

/* Apply one AG-UI 1.0 event. Unknown families are ignored, and every known
   family is handled without assuming the ones before it arrived. */
function event(ev,out){
  var type=ev&&ev.type;
  if(type==="RUN_STARTED"){
    out.status.textContent="Starting…";
  }else if(type==="STEP_STARTED"){
    out.status.textContent="Running "+(ev.stepName||"step")+"…";
  }else if(type==="STEP_FINISHED"){
    out.status.textContent="";
  }else if(type==="REASONING_START"){
    reasonBlock(out,ev.messageId);
  }else if(type==="REASONING_MESSAGE_START"){
    var start=reasonBlock(out,ev.messageId);start.summary.textContent="Thinking…";
  }else if(type==="REASONING_MESSAGE_CONTENT"){
    var reason=reasonBlock(out,ev.messageId);
    reason.text+=ev.delta||"";reason.body.textContent=reason.text;
    reason.summary.textContent="Thinking…";bottom();
  }else if(type==="REASONING_MESSAGE_CHUNK"){
    if(ev.delta){
      var chunk=reasonBlock(out,ev.messageId);
      chunk.text+=ev.delta;chunk.body.textContent=chunk.text;bottom();
    }
  }else if(type==="REASONING_MESSAGE_END"){
    var ended=out.reasons[ev.messageId];
    if(ended)ended.summary.textContent="Thinking";
  }else if(type==="REASONING_END"){
    var done=out.reasons[ev.messageId];
    if(done){done.summary.textContent="Thinking";done.box.open=false}
  }else if(type==="REASONING_ENCRYPTED_VALUE"){
    /* Encrypted reasoning is forwarded to the agent, never shown. */
  }else if(type==="TEXT_MESSAGE_START"){
    answerBlock(out,ev.messageId);
  }else if(type==="TEXT_MESSAGE_CONTENT"){
    var answer=answerBlock(out,ev.messageId);
    var delta=ev.delta||"";
    answer.text+=delta;answer.el.textContent=answer.text;out.text+=delta;bottom();
  }else if(type==="TEXT_MESSAGE_CHUNK"){
    if(ev.delta){
      var streamed=answerBlock(out,ev.messageId);
      streamed.text+=ev.delta;streamed.el.textContent=streamed.text;out.text+=ev.delta;bottom();
    }
  }else if(type==="TEXT_MESSAGE_END"){
    /* The block stays; the next message gets its own. */
  }else if(type==="TOOL_CALL_START"){
    toolBlock(out,ev.toolCallId,ev.toolCallName);
  }else if(type==="TOOL_CALL_ARGS"){
    var call=toolBlock(out,ev.toolCallId);
    call.text+=ev.delta||"";call.args.textContent=call.text;bottom();
  }else if(type==="TOOL_CALL_CHUNK"){
    var part=toolBlock(out,ev.toolCallId,ev.toolCallName);
    if(ev.delta){part.text+=ev.delta;part.args.textContent=part.text;bottom()}
  }else if(type==="TOOL_CALL_END"){
    var endedCall=out.tools[ev.toolCallId];
    if(endedCall)endedCall.summary.textContent="🔧 "+endedCall.name+" (call ended)";
  }else if(type==="TOOL_CALL_RESULT"){
    var result=toolBlock(out,ev.toolCallId);
    result.result.textContent="Result: "+(ev.content===undefined?"":String(ev.content));
    result.summary.textContent="🔧 "+result.name+" (result)";bottom();
  }else if(type==="STATE_SNAPSHOT"){
    state=ev.snapshot===undefined?{}:ev.snapshot;
  }else if(type==="STATE_DELTA"){
    state=patch(state,ev.delta);
  }else if(type==="MESSAGES_SNAPSHOT"){
    history(out,ev.messages);
  }else if(type==="ACTIVITY_SNAPSHOT"){
    activityBlock(out,ev.messageId,ev.activityType,ev.content,ev.replace);
  }else if(type==="ACTIVITY_DELTA"){
    var activity=activityBlock(out,ev.messageId,ev.activityType);
    activity.content=patch(activity.content,ev.patch);
    activity.body.textContent=typeof activity.content==="string"?activity.content:JSON.stringify(activity.content);
  }else if(type==="SUBAGENT_STARTED"){
    line(out,"meta","↳ Subagent "+(ev.name||"")+" started");
  }else if(type==="SUBAGENT_FINISHED"){
    line(out,"meta","↳ Subagent "+(ev.subagentRunId||"")+" done");
  }else if(type==="SUBAGENT_ERROR"){
    line(out,"meta err","↳ Subagent error: "+(ev.message||ev.code||""));
  }else if(type==="RAW"){
    line(out,"meta","RAW"+(ev.source?" · "+ev.source:""));
  }else if(type==="CUSTOM"){
    line(out,"meta","CUSTOM "+(ev.name||""));
  }else if(type==="RUN_FINISHED"){
    out.status.textContent="";
    if(ev.outcome&&ev.outcome.type==="interrupt")line(out,"meta","Waiting for input (interrupt)");
    var usage=tokens(ev.usage);
    if(usage)line(out,"meta",usage);
  }else if(type==="RUN_ERROR"){
    out.failed=true;
    var error=line(out,"answer err","⚠ "+(ev.message||ev.code||"Error"));
    error.className="answer err";
    out.status.textContent="";
  }
}

/* Ask for the token and wait for it. Every request that needs it joins the one
   prompt, so one entry (and one retry round) serves them all. */
function askToken(text){
  if(text)authNote.textContent=text;
  authBox.classList.add("on");
  if(!pending){tokenInput.value=""}
  tokenInput.focus();
  if(pending)return pending.promise;
  var resolve;
  var promise=new Promise(function(r){resolve=r});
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

lockButton.addEventListener("click",function(){
  store.clear();
  askToken("Token cleared. Enter it again.");
});

function reset(text){
  if(hint){hint.remove();hint=null}
  log.textContent="";messages=[];state={};threadId=uuid();select.value="";
  hint=note(text||"New conversation");
}

/* The model picker: GET /models fills it and the default model is selected
   first. A 401 opens the same token prompt /sessions does. */
function loadModels(){
  return fetch("/models",{headers:headers()}).then(function(r){
    if(r.status===401){
      store.clear();
      return askToken("This agent needs a token. Enter AUTH_TOKEN.").then(loadModels);
    }
    return r.json().then(function(data){
      var keep=modelSelect.value,list=data.models||[];
      modelSelect.textContent="";
      list.forEach(function(m){
        var o=document.createElement("option");o.value=m.id;o.textContent=m.label||m.id;
        modelSelect.appendChild(o);
      });
      modelSelect.value=keep||data.default||"";
    });
  }).catch(function(){});
}

function loadAll(){loadModels();loadSessions()}

/* ---- The MCP drawer ---- */
function mcpMsg(text,error){
  mcpMessage.textContent=text||"";
  mcpMessage.className=error?"status err":"status";
}

/* A request that opens the token prompt on 401 and repeats itself once the token is in. */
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

function mcpButton(text,title,onClick){
  var button=document.createElement("button");button.type="button";button.textContent=text;
  if(title)button.title=title;
  button.addEventListener("click",onClick);
  return button;
}

/* Draw the switchboard: one row per MCP server, and the tools it put in the registry. */
function renderMcp(data){
  var servers=(data&&data.servers)||[];
  mcpBox.textContent="";
  if(!servers.length){
    var empty=document.createElement("p");empty.className="meta";empty.textContent="No MCP servers registered.";
    mcpBox.appendChild(empty);
  }
  servers.forEach(function(s){
    var row=document.createElement("div");row.className="row";
    var box=document.createElement("input");box.type="checkbox";box.checked=!!s.enabled;
    box.setAttribute("aria-label",s.name+" enabled");
    box.addEventListener("change",function(){
      box.disabled=true;mcpMsg("",false);
      api("POST","/mcp/"+encodeURIComponent(s.id)+"/toggle",{enabled:box.checked}).then(renderMcp).catch(function(err){
        box.checked=!box.checked;mcpMsg(err.message,true);
      }).then(function(){box.disabled=false});
    });
    var grow=document.createElement("div");grow.className="grow";
    var title=document.createElement("b");title.textContent=s.name+" · "+s.status;grow.appendChild(title);
    var detail=document.createElement("p");
    detail.textContent=s.url+(s.error?"\\nError: "+s.error:"")+"\\nTools: "+(s.tools.length?s.tools.join(", "):"none");
    grow.appendChild(detail);
    var controls=document.createElement("div");controls.style.display="flex";controls.style.gap="6px";
    controls.appendChild(mcpButton("↻","Reconnect",function(){
      mcpMsg("Reconnecting…",false);
      api("POST","/mcp/"+encodeURIComponent(s.id)+"/refresh",{}).then(function(next){
        mcpMsg("",false);renderMcp(next);
      }).catch(function(err){mcpMsg(err.message,true)});
    }));
    controls.appendChild(mcpButton("Delete","Delete this MCP server",function(){
      if(!confirm("Delete the MCP server "+s.name+"?"))return;
      api("DELETE","/mcp/"+encodeURIComponent(s.id)).then(renderMcp).catch(function(err){mcpMsg(err.message,true)});
    }));
    row.appendChild(box);row.appendChild(grow);row.appendChild(controls);mcpBox.appendChild(row);
  });
  mcpTools.textContent="Tools: "+(((data&&data.tools)||[]).join(", ")||"none");
}

function loadMcp(){
  mcpMsg("",false);
  api("GET","/mcp").then(renderMcp).catch(function(err){mcpMsg(err.message,true)});
}

mcpOpenButton.addEventListener("click",function(){mcpSheet.classList.add("on");loadMcp()});
mcpCloseButton.addEventListener("click",function(){mcpSheet.classList.remove("on")});
mcpSheet.addEventListener("click",function(e){if(e.target===mcpSheet)mcpSheet.classList.remove("on")});
mcpForm.addEventListener("submit",function(e){
  e.preventDefault();
  var url=mcpUrl.value.trim();
  if(!url)return;
  var body={url:url};
  if(mcpName.value.trim())body.name=mcpName.value.trim();
  var raw=mcpHeaders.value.trim();
  if(raw){
    var parsed;try{parsed=JSON.parse(raw)}catch(err){mcpMsg("Headers must be a JSON object.",true);return}
    if(!parsed||typeof parsed!=="object"||Array.isArray(parsed)){mcpMsg("Headers must be a JSON object.",true);return}
    body.headers=parsed;
  }
  mcpMsg("Connecting…",false);
  api("POST","/mcp",body).then(function(data){
    mcpName.value="";mcpUrl.value="";mcpHeaders.value="";mcpMsg("",false);renderMcp(data);
  }).catch(function(err){mcpMsg(err.message,true)});
});

function loadSessions(){
  fetch("/sessions",{headers:headers()}).then(function(r){
    if(r.status===401){
      store.clear();
      return askToken("This agent needs a token. Enter AUTH_TOKEN.").then(loadSessions);
    }
    return r.json().then(function(data){
      sessions=data.sessions||[];
      var keep=select.value;
      select.textContent="";
      var first=document.createElement("option");first.value="";first.textContent="New conversation";select.appendChild(first);
      sessions.forEach(function(s){
        var o=document.createElement("option");o.value=s.id;
        o.textContent="#"+s.id+(s.lastAnswer?" · "+s.lastAnswer.slice(0,24):"");
        select.appendChild(o);
      });
      select.value=keep;
    });
  }).catch(function(){});
}

/* Pick an existing conversation: its pi session id becomes the threadId, so
   the next run continues it. /sessions only carries the last answer, so the
   page shows that as context and lets the model's own history do the rest. */
function open(id){
  var s=sessions.filter(function(x){return x.id===id})[0]||{id:id};
  reset("Continuing session #"+id);
  threadId=id;select.value=id;
  if(s.lastAnswer)bubble("ai",s.lastAnswer);
}

/* AG-UI has no model field, so the picker rides in forwardedProps: the server
   switches this thread's session to it before the turn, keeping the context. */
function run(out){
  var payload={threadId:threadId,runId:uuid(),messages:messages,state:state};
  if(modelSelect.value)payload.forwardedProps={model:modelSelect.value};
  return fetch("/agent",{
    method:"POST",
    headers:headers({"content-type":"application/json","accept":"text/event-stream"}),
    body:JSON.stringify(payload)
  }).then(function(res){
    if(res.status===401){
      store.clear();
      out.text="";out.failed=false;
      if(out.status)out.status.textContent="";
      Object.keys(out.answers).forEach(function(id){out.answers[id].text="";out.answers[id].el.textContent=""});
      return askToken("This agent needs a token. Enter AUTH_TOKEN.").then(function(){return run(out)});
    }
    if(!res.ok)return res.json().catch(function(){return {}}).then(function(body){
      throw new Error(body.error||("HTTP "+res.status));
    });
    var reader=res.body.getReader(),decoder=new TextDecoder(),buffer="";
    return (function pump(){
      return reader.read().then(function(chunk){
        if(chunk.done)return;
        buffer+=decoder.decode(chunk.value,{stream:true});
        var cut;
        while((cut=buffer.indexOf("\\n\\n"))>=0){
          var frame=buffer.slice(0,cut);buffer=buffer.slice(cut+2);
          frame.split("\\n").forEach(function(line){
            if(line.indexOf("data:")!==0)return;
            var ev;try{ev=JSON.parse(line.slice(5))}catch(_){return}
            event(ev,out);
          });
        }
        return pump();
      });
    })();
  });
}

form.addEventListener("submit",function(e){
  e.preventDefault();
  var text=input.value.trim();
  if(!text||busy)return;
  if(hint){hint.remove();hint=null}
  input.value="";
  bubble("me",text);
  messages.push({id:uuid(),role:"user",content:text});
  var out=panel();
  out.status.textContent="Connecting…";
  busyNow(true);
  run(out).then(function(){
    if(out.text)messages.push({id:uuid(),role:"assistant",content:out.text});
    if(!out.text&&!out.failed)line(out,"answer","(empty answer)");
    if(!out.failed)loadSessions();
  }).catch(function(err){
    out.failed=true;
    var failed=line(out,"answer err","⚠ "+(err&&err.message?err.message:String(err)));
    failed.className="answer err";
  }).then(function(){
    busyNow(false);input.focus();
  });
});

newButton.addEventListener("click",function(){reset("New conversation");input.focus()});
select.addEventListener("change",function(){if(select.value)open(select.value)});

reset("Send a message to start.");
loadAll();
</script>
</body>
</html>
`;

/**
 * The page for an agent of this name. The name reaches the markup as text, so
 * it is escaped here rather than trusted: it is set by a deployment, and a
 * stray `&` in it must not break the page.
 */
export function page(name: string): string {
	const safe = name
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");
	return PAGE.replaceAll("__NAME__", safe || "OwnAgent");
}
