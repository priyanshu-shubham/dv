import { boot } from "./boot.js";

const base = boot.base;

// RESTART_KEY holds, in the tab that asked for a restart, the run it replaces:
// that tab reloads itself, then says what changed.
export const RESTART_KEY = "dv:restart";

// How long a request lost on the way waits before each try again.
const RETRY_MS = [500, 1500, 4000];
// What a proxy in front of dv answers when it could not reach it.
const UNREACHED = [502, 503, 504];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Thin wrapper over the Go API. Every call throws on a non-2xx response with
// the server's error message, which the UI surfaces directly. The hub's own
// calls go to its root, as a folder's page makes them too. A request lost to
// a poor connection is tried again where that is safe: reads, and with retry
// a send dv takes only once, however often it comes.
async function req(path, { retry, ...opts } = {}, at = base) {
  retry ??= !opts.method || opts.method === "GET";
  for (let i = 0; ; i++) {
    let res, text;
    try {
      res = await fetch(at + path, {
        ...opts,
        headers: opts.body ? { "content-type": "application/json" } : undefined,
      });
      text = await res.text();
    } catch (e) {
      if (!retry || i >= RETRY_MS.length || !(e instanceof TypeError)) throw e;
      await sleep(RETRY_MS[i]);
      continue;
    }
    // A proxy's error page is not JSON.
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch (e) {
      if (res.ok) throw e;
    }
    if (retry && i < RETRY_MS.length && UNREACHED.includes(res.status) && !data?.error) {
      await sleep(RETRY_MS[i]);
      continue;
    }
    if (!res.ok) throw Object.assign(new Error(data?.error || `${res.status} ${res.statusText}`), { status: res.status });
    return data;
  }
}

const REOPEN_MS = 3000;
// dv pings a quiet stream every 15s. One silent for this long is dead, though
// it still looks open - as a phone's is once it has changed network.
const SILENT_MS = 40000;
const VERSION_WAIT_MS = 15000;

// stream follows server-sent events until the returned func is called, and
// tells the page each time it is back after a drop ("dv:reconnected"), since
// dv may have restarted meanwhile. The browser retries a dropped connection
// itself, but gives up for good on an error answered in dv's place - a
// tunnel's 502 while dv is down - which reopen retries, for the streams a page
// keeps for as long as it is open. A page shown again, as a phone is unlocked,
// or back online reconnects at once rather than at the browser's next retry,
// as does one whose stream has gone silent. A stream whose events carry ids
// is opened again from the last one had, to be sent only what came since.
function stream(url, onMessage, onError, reopen) {
  let es;
  let timer = 0;
  let opened = false;
  let stopped = false;
  let heard = 0;
  let last = "";
  // Doubled each time silence is what reopened it: an event is heard only
  // once all of it is in, which on a slow enough link is a while.
  let patience = SILENT_MS;
  const silent = () => Date.now() - heard > patience;
  const reconnect = () => {
    clearTimeout(timer);
    es.close();
    open();
  };
  const hear = () => {
    heard = Date.now();
    patience = SILENT_MS;
  };
  const again = () => {
    if (document.hidden || stopped || (es.readyState === EventSource.OPEN && !silent())) return;
    reconnect();
  };
  const open = () => {
    heard = Date.now();
    es = new EventSource(last ? `${url}${url.includes("?") ? "&" : "?"}last=${encodeURIComponent(last)}` : url);
    es.onmessage = (e) => {
      hear();
      if (e.lastEventId) last = e.lastEventId;
      onMessage(e);
    };
    es.addEventListener("ping", hear);
    es.onopen = () => {
      heard = Date.now();
      if (opened) window.dispatchEvent(new Event("dv:reconnected"));
      opened = true;
    };
    es.onerror = () => {
      onError?.();
      if (reopen && es.readyState === EventSource.CLOSED && !stopped) timer = setTimeout(open, REOPEN_MS);
    };
  };
  open();
  // Hidden too: a hidden page still hears of prompts and finished turns.
  const watch = setInterval(() => {
    if (stopped || es.readyState !== EventSource.OPEN || !silent()) return;
    patience = Math.min(patience * 2, 8 * SILENT_MS);
    reconnect();
  }, SILENT_MS / 4);
  document.addEventListener("visibilitychange", again);
  window.addEventListener("online", again);
  return () => {
    stopped = true;
    clearTimeout(timer);
    clearInterval(watch);
    es.close();
    document.removeEventListener("visibilitychange", again);
    window.removeEventListener("online", again);
  };
}

// follow reads a stream of JSON events until the returned func is called. It
// reconnects on its own after a drop; the first event after is a reset, unless
// the stream goes on from where it was (its events carry ids).
function follow(path, onEvent, onDrop, at = base, reopen = false) {
  return stream(at + path, (e) => onEvent(JSON.parse(e.data)), onDrop, reopen);
}

// scope.in, a board ticket's ID, compares in its worktree.
const scopeQuery = (scope) => {
  const p = new URLSearchParams({ scope: scope.kind });
  if (scope.rev) p.set("rev", scope.rev);
  if (scope.in) p.set("in", scope.in);
  // A stretch of a branch's commits: its own changes, not what it merged in.
  if (scope.own) p.set("own", "1");
  return p;
};

export const api = {
  meta: () => req("/api/meta"),
  // call is a request to the dv at at: "" for the hub's own routes, "/<slug>"
  // for one of its folders'.
  call: (at, path, opts) => req(path, opts, at),
  // plugins: { dir, plugins, permissions }, every plugin installed.
  plugins: () => req("/api/plugins"),

  diffList: (scope) => req(`/api/diff?${scopeQuery(scope)}`),
  // diffCommits is the commits a comparison covers: { base, commits (newest
  // first), worktree, uncommitted }.
  diffCommits: (scope) => req(`/api/diff/commits?${scopeQuery(scope)}`),

  // version fingerprints the repository; it moves whenever any diff could have.
  // Polled, so tried once, and given up on in time for the page to say dv is
  // out of reach rather than wait on a connection gone dead.
  version: () => req("/api/version", { retry: false, signal: AbortSignal.timeout(VERSION_WAIT_MS) }),
  // pull fast-forwards the checked-out branch, or with main the trunk: { branch, pulled }.
  pull: (main = false) => req("/api/pull", { method: "POST", body: JSON.stringify({ main }) }),
  // canSwitch: { blocked, createBlocked, branches, elsewhere, worktrees }, each blocked the reason it can't
  // be done now; worktrees the repository's other checkouts, [{ path, place, branch, sha }].
  // remote is the remotes' branches no local one is named for, { ref, branch };
  // fetch has the remotes fetched first, which fetchError says went wrong.
  // commits: { base, commits: [{ sha, short, subject, body, author, when }] }, what the
  // branch adds since base, or the latest on HEAD with base "" when it adds none.
  commits: () => req("/api/commits"),
  // history: { commits, more, missing }, a page of branch's history ("" for
  // HEAD), q searching the messages; missing the shas of it HEAD does not have.
  history: (branch, skip, q) => req(`/api/history?${new URLSearchParams({ branch, skip, q })}`),
  canSwitch: (fetch) => req("/api/switch" + (fetch ? "?fetch" : "")),
  // switchTo checks out a local branch, refused where anything could be lost, or with create makes it at HEAD,
  // or with track makes it tracking that remote branch, as a switch: { head }. Given a branch menu's row.
  switchTo: ({ branch, create = false, track = "" }) => req("/api/switch", { method: "POST", body: JSON.stringify({ branch, create, track }) }),
  // runAction sends an action's prompt, to its session or a new one: { session }.
  runAction: (action) => req("/api/actions/run", { method: "POST", body: JSON.stringify(action) }),
  // actionsRunning: { running: [{ id, name, started }], ran: [id] }, the command
  // actions under way, and those whose output is kept.
  actionsRunning: () => req("/api/actions/running"),
  stopAction: (id) => req(`/api/actions/${encodeURIComponent(id)}/stop`, { method: "POST", body: "{}" }),
  // actionOutput: { name, command, title, running, output, cut }, of the command's latest run.
  actionOutput: (id) => req(`/api/actions/${encodeURIComponent(id)}/output`),
  // pr: { pr }, the checked-out branch's pull request or null.
  pr: () => req("/api/pr"),
  // prs: { prs }, the open pull requests, each with here or elsewhere when its branch is checked out.
  prs: () => req("/api/prs"),
  // reviewPR fetches a pull request - number, URL or branch - for the { kind: "pr" } scope: { pr }.
  reviewPR: (pr) => req("/api/pr/review", { method: "POST", body: JSON.stringify({ pr: String(pr) }) }),
  // discard puts files back as the last commit has them.
  discard: (paths) => req("/api/discard", { method: "POST", body: JSON.stringify({ paths }) }),

  diffFile: (scope, path) => {
    const p = scopeQuery(scope);
    p.set("path", path);
    return req(`/api/diff/file?${p}`);
  },

  // diffFiles is diffFile for many paths: { path: { fd } or { error } }.
  diffFiles: (scope, paths) =>
    req(`/api/diff/files?${scopeQuery(scope)}`, { method: "POST", body: JSON.stringify({ paths }) }),

  // Without a side this is the working tree; with "old" or "new", that side of
  // the scope, which is where the diff's line numbers come from.
  file: (path, scope, side) => {
    const p = side ? scopeQuery(scope) : new URLSearchParams();
    p.set("path", path);
    if (side) p.set("side", side);
    return req(`/api/file?${p}`);
  },

  // viewURL serves a file from anywhere on disk: an absolute path, or one from
  // ~. A page's own relative URLs resolve beside it.
  viewURL: (path) => `${base}/api/view/${path.replace(/^[\\/]+/, "").split(/[\\/]/).map(encodeURIComponent).join("/")}`,

  // mediaURL serves an image, video or sound off the scope's new side, or its
  // old one. stamp is the version to show, so a changed file is fetched again.
  mediaURL: (path, scope, side, stamp) => {
    const p = scope ? scopeQuery(scope) : new URLSearchParams();
    p.set("path", path);
    if (side === "old") p.set("side", "old");
    if (stamp) p.set("v", stamp);
    return `${base}/api/media?${p}`;
  },

  // downloadURL saves any file off the scope's new side, or its old one.
  downloadURL: (path, scope, side) => {
    const p = scope ? scopeQuery(scope) : new URLSearchParams();
    p.set("path", path);
    if (side === "old") p.set("side", "old");
    return `${base}/api/download?${p}`;
  },

  // inTicket, here and in symbols and search, looks in that board ticket's
  // worktree, whose paths come back as its own.
  files: (q, limit = 60, inTicket = "") => req(`/api/files?${new URLSearchParams({ q, limit: String(limit), in: inTicket })}`),

  // tree lists every file on the scope's new side, for Code mode's explorer.
  tree: (scope, open = []) => {
    const p = scopeQuery(scope);
    for (const dir of open) p.append("open", dir);
    return req(`/api/tree?${p}`);
  },

  threads: () => req("/api/threads"),

  // board: { tickets, version, drives, templates, base }; drives is whether this dv runs its agents.
  board: () => req("/api/board"),
  // ticket: { ticket, docs: { ticket, plan } }.
  ticket: (id) => req(`/api/board/${encodeURIComponent(id)}`),
  addTicket: (t) => req("/api/board", { method: "POST", body: JSON.stringify(t) }),
  // patch: any of { title, request, templates, model }.
  patchTicket: (id, patch) => req(`/api/board/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(patch) }),
  deleteTicket: (id) => req(`/api/board/${encodeURIComponent(id)}`, { method: "DELETE" }),
  openChat: (id) => req(`/api/board/${encodeURIComponent(id)}/chats`, { method: "POST", body: "{}" }),
  removeChat: (id, sid) => req(`/api/board/${encodeURIComponent(id)}/chats/${encodeURIComponent(sid)}`, { method: "DELETE" }),
  startOver: (id) => req(`/api/board/${encodeURIComponent(id)}/start-over`, { method: "POST", body: "{}" }),
  // anyway starts a ticket out of the Inbox though what it waits for isn't merged.
  moveTicket: (id, stage, note = "", anyway = false) =>
    req(`/api/board/${encodeURIComponent(id)}/move`, { method: "POST", body: JSON.stringify({ stage, note, anyway }) }),
  // comments: [{ quote, text }] on doc, "ticket" or "plan", for the agent writing it to revise.
  commentTicket: (id, doc, comments) => req(`/api/board/${encodeURIComponent(id)}/comments`, { method: "POST", body: JSON.stringify({ doc, comments }) }),
  // replyComment is the reader's turn on a comment sent: { text } to its author, or { resolved }.
  replyComment: (id, cid, turn) =>
    req(`/api/board/${encodeURIComponent(id)}/comments/${encodeURIComponent(cid)}`, { method: "POST", body: JSON.stringify(turn) }),
  // suggestion files a follow-up an agent suggested, to the Inbox, or dismisses it.
  suggestion: (id, sid, file) => req(`/api/board/${encodeURIComponent(id)}/suggestions/${encodeURIComponent(sid)}`, { method: "POST", body: JSON.stringify({ file }) }),
  // slicePlan approves a ticket's plan to be built slice by slice, a ticket each.
  slicePlan: (id, anyway = false) => req(`/api/board/${encodeURIComponent(id)}/slices`, { method: "POST", body: JSON.stringify({ anyway }) }),
  // nothing closes a ticket an agent found needs no change, or tells it note.
  nothing: (id, close, note = "") => req(`/api/board/${encodeURIComponent(id)}/nothing`, { method: "POST", body: JSON.stringify({ close, note }) }),
  editSuggestion:(id, sid, title, request) =>
    req(`/api/board/${encodeURIComponent(id)}/suggestions/${encodeURIComponent(sid)}`, { method: "PATCH", body: JSON.stringify({ title, request }) }),
  labelSuggestion: (id, sid, labels) =>
    req(`/api/board/${encodeURIComponent(id)}/suggestions/${encodeURIComponent(sid)}`, { method: "PATCH", body: JSON.stringify({ labels }) }),
  // publishTicket pushes the ticket's branch and opens its pull request.
  publishTicket: (id) => req(`/api/board/${encodeURIComponent(id)}/publish`, { method: "POST", body: "{}" }),
  // rerunCI re-runs a ticket's failed CI; approve also approves it to merge once that passes.
  rerunCI: (id, approve) => req(`/api/board/${encodeURIComponent(id)}/rerun`, { method: "POST", body: JSON.stringify({ approve }) }),
  // askGuide has the lead reviewer of a settled round write a walkthrough of the branch.
  askGuide: (id) => req(`/api/board/${encodeURIComponent(id)}/guide`, { method: "POST", body: "{}" }),
  // codeComments: [{ file, start, end, side, quote, text }], to the builder.
  codeComments: (id, comments) => req(`/api/board/${encodeURIComponent(id)}/code-comments`, { method: "POST", body: JSON.stringify({ comments }) }),
  // boardPrompts: every prompt the board's agents get, for a made-up ticket:
  // { parts: [{ key, name, note, text }], prompts: [{ key, name, note, segments: [{ text } | { part, block }] }] }.
  boardPrompts: () => req("/api/board/prompts"),
  reviewPlan: (id, note = "") => req(`/api/board/${encodeURIComponent(id)}/plan-review`, { method: "POST", body: JSON.stringify({ note }) }),
  // focuses are the reviews this round runs, in place of the ticket's; note goes to their reviewers.
  runRound: (id, focuses, note = "") => req(`/api/board/${encodeURIComponent(id)}/round`, { method: "POST", body: JSON.stringify({ focuses, note }) }),
  // image: { mediaType, data }, data in base64.
  addTicketImage: (id, image) => req(`/api/board/${encodeURIComponent(id)}/images`, { method: "POST", body: JSON.stringify(image) }),
  deleteTicketImage: (id, name) => req(`/api/board/${encodeURIComponent(id)}/images/${encodeURIComponent(name)}`, { method: "DELETE" }),
  ticketImageURL: (id, name) => `${base}/api/board/${encodeURIComponent(id)}/images/${encodeURIComponent(name)}`,

  // key is the comparison's label: a file is viewed in one diff, not all of them.
  viewed: (key) => req(`/api/viewed?${new URLSearchParams({ key })}`),

  markViewed: (key, paths, viewed) =>
    req("/api/viewed", { method: "POST", body: JSON.stringify({ key, paths, viewed }) }),

  // reset deletes every comment and viewed mark, as `dv reset` does.
  reset: () => req("/api/reset", { method: "POST" }),

  createThread: (body) =>
    req("/api/threads", { method: "POST", body: JSON.stringify(body) }),

  reply: (id, body) =>
    req(`/api/threads/${id}/replies`, { method: "POST", body: JSON.stringify({ body }) }),

  setResolved: (id, resolved) =>
    req(`/api/threads/${id}`, { method: "PATCH", body: JSON.stringify({ resolved }) }),

  deleteThread: (id) => req(`/api/threads/${id}`, { method: "DELETE" }),

  editComment: (id, cid, body) =>
    req(`/api/threads/${id}/comments/${cid}`, { method: "PATCH", body: JSON.stringify({ body }) }),

  deleteComment: (id, cid) =>
    req(`/api/threads/${id}/comments/${cid}`, { method: "DELETE" }),

  // from is the file the reader is in. The server does not filter by it, it
  // ranks by it, so the nearest definition comes back first.
  symbols: (q, from = "", limit = 60, inTicket = "") =>
    req(`/api/symbols?${new URLSearchParams({ q, from, limit: String(limit), in: inTicket })}`),

  // draft: { path, text }, a file as an edit not yet made would leave it,
  // read in place of the one on disk.
  resolveSymbol: (name, from = "", draft, inTicket = "") =>
    draft
      ? req("/api/symbols", { method: "POST", body: JSON.stringify({ name, from, draft }) })
      : req(`/api/symbols?${new URLSearchParams({ name, from, in: inTicket })}`),

  refreshSymbols: () => req("/api/symbols/refresh", { method: "POST" }),

  // claudeEvents follows the Claude Code prompts waiting on the reader, and what
  // the open sessions are doing: { requests } or { sessions }, each whole, as a
  // stream rather than a poll so they still arrive while the tab is hidden.
  // It reconnects on its own and is sent both afresh; until then nothing shown
  // could be answered.
  claudeEvents: (on) =>
    stream(base + "/api/claude/requests", (e) => on(JSON.parse(e.data)), () => on({ requests: [] }), true),

  // answer: { allow, note, suggestion } where suggestion indexes the request's
  // suggestions to apply along with an allow.
  claudeAnswer: (id, answer) =>
    req(`/api/claude/requests/${id}`, { method: "POST", body: JSON.stringify(answer) }),

  // claudeHooks: { on, path }, whether terminal sessions' prompts can reach dv
  // through hooks in the Claude Code settings file at path.
  claudeHooks: () => req("/api/claude/hooks"),
  setClaudeHooks: (on) => req("/api/claude/hooks", { method: "POST", body: JSON.stringify({ on }) }),

  agentSessions: () => req("/api/agent/sessions"),
  // agentCommands is the slash commands an agent's sessions take: { commands: [{ name, description, argumentHint }] }.
  agentCommands: () => req("/api/agent/commands"),
  // agentModel puts a model on the agent's list, as /model names it, or takes one put there off.
  agentModel: (agent, model, add) => req("/api/agent/models", { method: "POST", body: JSON.stringify({ agent, model, add }) }),

  // agentCreate makes a session to send a first message to; nothing runs yet.
  // ask makes it the Ask panel's, never listed.
  agentCreate: (ask = false) => req("/api/agent/sessions", { method: "POST", body: JSON.stringify({ ask }) }),
  // agentAsk takes a session out of the Ask panel, into the list, or back.
  agentAsk: (id, ask) => req(`/api/agent/sessions/${id}/ask`, { method: "POST", body: JSON.stringify({ ask }) }),

  // Open sessions are the ones whose permission prompts come up in the page.
  // folder is another of the hub's folders, the session's.
  agentOpen: (id, open, folder) =>
    req(`/api/agent/sessions/${id}/open`, { method: "POST", body: JSON.stringify({ open }) }, folder ? `/${folder}` : undefined),
  agentStart: (id) => req(`/api/agent/sessions/${id}/start`, { method: "POST", body: "{}" }),
  // A temporary session leaves the list once it is closed.
  agentTemporary: (id, temporary) => req(`/api/agent/sessions/${id}/temporary`, { method: "POST", body: JSON.stringify({ temporary }) }),
  // Settling puts a session in the list's Settled, closing it; opening it again brings it back.
  agentSettled: (id, settled) => req(`/api/agent/sessions/${id}/settled`, { method: "POST", body: JSON.stringify({ settled }) }),
  // Closes it if open and takes it out of the list; agentTemporary(id, false) brings it back.
  agentRemove: (id) => req(`/api/agent/sessions/${id}/remove`, { method: "POST", body: "{}" }),
  // A kept session is never stopped for being idle, and starts with dv.
  agentKeep: (id, keep) => req(`/api/agent/sessions/${id}/keep`, { method: "POST", body: JSON.stringify({ keep }) }),
  // on: what the session sends that looks like a secret waits for the user
  agentSecretsAsking: (id, on) => req(`/api/agent/sessions/${id}/secrets-asking`, { method: "POST", body: JSON.stringify({ on }) }),
  // Lets dv talk to a session a terminal has open, until it closes there or here.
  agentShare: (id) => req(`/api/agent/sessions/${id}/share`, { method: "POST", body: "{}" }),

  // agentEvents follows a session: each update carries the items new or changed
  // since the last (all of them when `reset`) and what the session is doing.
  // from is where the conversation is shown from: "" for its latest compaction,
  // the key of an earlier one, or "all".
  agentEvents: (id, onUpdate, onDrop, from = "") =>
    // Reopened like the others a page keeps: a 502 from a tunnel while dv
    // restarts is an answer, which the browser gives up on for good.
    follow(`/api/agent/sessions/${id}/events${from ? `?from=${encodeURIComponent(from)}` : ""}`, onUpdate, onDrop, base, true),
  // agentSubagentEvents is the same for the conversation of an agent that one
  // of a session's calls started.
  agentSubagentEvents: (id, call, onUpdate, onDrop) => follow(`/api/agent/sessions/${id}/agents/${call}/events`, onUpdate, onDrop, base, true),
  // agentTaskOutput follows what a call left running in the background writes:
  // { text, reset, cut } as it grows (cut: the start is left out), { gone } once
  // Claude Code has cleared the file away.
  agentTaskOutput: (id, tool, onChunk) => follow(`/api/agent/sessions/${id}/tools/${tool}/live`, onChunk),

  // images: [{ mediaType, data }], data in base64. uuid is what the message is
  // known by, in the transcript and in the session's queue.
  agentSend: (id, text, uuid, images) =>
    req(`/api/agent/sessions/${id}/messages`, { method: "POST", body: JSON.stringify({ text, uuid, images }), retry: true }),
  // agentShell runs a command typed after !, whose output goes to the agent as the message uuid.
  agentShell: (id, command, uuid) => req(`/api/agent/sessions/${id}/shell`, { method: "POST", body: JSON.stringify({ command, uuid }), retry: true }),
  // agentPrompts is every message and command in a session, back to its start: { prompts: [item] }.
  agentPrompts: (id) => req(`/api/agent/sessions/${id}/prompts`),
  agentUnqueue: (id, message) => req(`/api/agent/sessions/${id}/messages/${message}/unqueue`, { method: "POST", body: "{}" }),
  // agentUpload saves a file into the folder's root, beside any of the same
  // name rather than over it: { path }.
  agentUpload: async (file) => {
    const res = await fetch(`${base}/api/agent/uploads?${new URLSearchParams({ name: file.name })}`, {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: file,
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new Error(data?.error || `${res.status} ${res.statusText}`);
    return data;
  },
  agentPromptImageURL: (id, message, n) => `${base}/api/agent/sessions/${id}/messages/${message}/images/${n}`,

  agentInterrupt: (id) => req(`/api/agent/sessions/${id}/interrupt`, { method: "POST", body: "{}" }),
  // agentStopTask stops a command or agent left running in the background, by
  // its task: the call's result.detail.background.
  agentStopTask: (id, task) => req(`/api/agent/sessions/${id}/tasks/${encodeURIComponent(task)}/stop`, { method: "POST", body: "{}" }),

  // settings: { model }, { mode } and/or { effort }.
  agentSettings: (id, settings) => req(`/api/agent/sessions/${id}/settings`, { method: "POST", body: JSON.stringify(settings) }),
  agentRename: (id, title) => req(`/api/agent/sessions/${id}/title`, { method: "POST", body: JSON.stringify({ title }) }),
  todoAdd: (id, text) => req(`/api/agent/sessions/${id}/todos`, { method: "POST", body: JSON.stringify({ text }) }),
  todoDone: (id, todo) => req(`/api/agent/sessions/${id}/todos/${todo}`, { method: "DELETE" }),
  // todoSend sends an entry to its session as a message, taking it off the list.
  todoSend: (id, todo) => req(`/api/agent/sessions/${id}/todos/${todo}/send`, { method: "POST" }),

  // rewind: { prompt, before, conversation, code }. The id that comes back is
  // a new session's when the rewind went past the first prompt.
  agentRewind: (id, rewind) => req(`/api/agent/sessions/${id}/rewind`, { method: "POST", body: JSON.stringify(rewind) }),

  agentEdit: (id, tool) => req(`/api/agent/sessions/${id}/edits/${encodeURIComponent(tool)}`),
  agentOutput: (id, tool) => req(`/api/agent/sessions/${id}/tools/${encodeURIComponent(tool)}`),
  agentImageURL: (id, tool) => `${base}/api/agent/sessions/${id}/tools/${encodeURIComponent(tool)}/image`,

  search: (opts) => {
    const p = new URLSearchParams({ q: opts.query });
    if (opts.regex) p.set("regex", "1");
    if (opts.caseSens) p.set("case", "1");
    if (opts.wholeWord) p.set("word", "1");
    if (opts.glob) p.set("glob", opts.glob);
    if (opts.inTicket) p.set("in", opts.inTicket);
    return req(`/api/search?${p}`);
  },

  // prefs is the settings kept on disk: { user, repo }, each by key.
  prefs: () => req("/api/prefs"),
  // setPref stores one, or deletes it given null. keepalive lets it finish as
  // the page goes away.
  setPref: (where, key, value, keepalive) =>
    req("/api/prefs", { method: "PATCH", body: JSON.stringify({ where, key, value }), keepalive }),

  // run is which run of dv answers now: { started, version, binary, ui };
  // restart runs it again from the binary installed. At the root, as a hub
  // restarts with all its folders.
  run: () => req("/api/restart", {}, ""),
  restart: () => req("/api/restart", { method: "POST", body: "{}" }, ""),
  // logs: { lines: [{ n, at, err, text }], next }, what this dv printed to its
  // terminal after line `after`. At the root, as a hub's is the process's.
  logs: (after = 0) => req(`/api/logs?after=${after}`, {}, ""),
  // logTrouble: { warn, err, started }, the numbers of the last warning and
  // error lines, 0 for none.
  logTrouble: () => req("/api/logs?trouble", {}, ""),
  // updateCheck: { version, latest, newer }, or just { version: "dev" } for a
  // build of one's own, fresh from GitHub if asked; update installs latest
  // and restarts into it.
  updateCheck: (fresh) => req("/api/update" + (fresh ? "?fresh" : ""), {}, ""),
  update: (version) => req("/api/update", { method: "POST", body: JSON.stringify({ version }) }, ""),

  // notices follows what the reader is told of - the whole process's, a hub's
  // folders and all - as { notices }. page names this page, whose reader counts
  // as at dv while it is open and says so through presence: { page, focused,
  // input, ago }, ago in milliseconds since they last used it.
  notices: (page, on) => follow(`/api/notify?page=${page}`, on, null, "", true),
  // machine: the computer dv runs on, the process's rather than a folder's:
  // { host, os, uptime, cpu: { percent, cores, load }, memory, swap: { total, used },
  // disks: [{ mount, total, used, free }], dv: { memory, processes },
  // history: [{ at, cpu, mem }], the last ten minutes }
  machine: () => req("/api/machine", {}, ""),
  // keepalive: the report a phone being locked makes is to arrive, not to be
  // cancelled as the page is put away.
  presence: (report) => req("/api/notify/presence", { method: "POST", body: JSON.stringify(report), keepalive: true }, ""),
  // telegram: { bot, chat, connect, origin, sending, sender }, {} with no bot
  // set up. Links in its messages go to the page's address as it sets up or tests.
  telegram: () => req("/api/notify/telegram", {}, ""),
  // secrets: [{ name, preview }], masked in what any session sends a model
  secrets: () => req("/api/secrets", {}, ""),
  // gemini: { vertex, key: "saved" | "env" | "", project, found, location, models, error }, how the gateway answers gemini/ models
  gemini: () => req("/api/gemini", {}, ""),
  // providers: [{ id, key: "saved" | "env" | "", models, error }], how OpenAI's API ("openai") and the endpoints the user added stand
  providers: () => req("/api/providers", {}, ""),
  // accounts: { claude: { email, subscriptionType, apiProvider } | null, codex: { email, plan } | { error } }
  accounts: () => req("/api/accounts", {}, ""),
  // agy: { installed, version, probing, signIn, error, models, checked }, how Antigravity stands; recheck asks agy again
  agy: (recheck) => req("/api/agy" + (recheck ? "?recheck" : ""), {}, ""),
  secretValue: (name) => req(`/api/secrets/${encodeURIComponent(name)}/value`, {}, ""),
  // secretScan: { found }, what in text looks like a secret and isn't masked
  secretScan: (text) => req("/api/secrets/scan", { method: "POST", body: JSON.stringify({ text }) }, ""),
  secretAllow: (values) => req("/api/secrets/allow", { method: "POST", body: JSON.stringify({ values }) }, ""),
  // secretsHeld: [{ id, session, cwd, found: [{ preview, name, where, detail, before, after }] }], requests waiting over what looks like a secret
  secretsHeld: () => req("/api/secrets/held", {}, ""),
  secretHeldValue: (id, i) => req(`/api/secrets/held/${id}/${i}`, {}, ""),
  // quiet: the session is not asked about again; label names it in Settings
  secretAnswer: (id, names, quiet = false, label = "") => req(`/api/secrets/held/${id}`, { method: "POST", body: JSON.stringify({ names, quiet, label }) }, ""),
  // { allowed: [{ key, preview, at }], unasked: [{ key, label, at }] }: values sent as is, sessions not asked
  secretExemptions: () => req("/api/secrets/exemptions", {}, ""),
  secretForget: (key) => req(`/api/secrets/allowed/${key}`, { method: "DELETE" }, ""),
  secretAskAgain: (session) => req(`/api/secrets/unasked/${session}`, { method: "DELETE" }, ""),
  secretAdd: (name, value) => req("/api/secrets", { method: "POST", body: JSON.stringify({ name, value }) }, ""),
  secretRemove: (name) => req(`/api/secrets/${encodeURIComponent(name)}`, { method: "DELETE" }, ""),
  telegramSetUp: (token) => req("/api/notify/telegram", { method: "POST", body: JSON.stringify({ token, origin: location.origin }) }, ""),
  telegramRemove: () => req("/api/notify/telegram", { method: "DELETE" }, ""),
  telegramTest: () => req("/api/notify/telegram/test", { method: "POST", body: JSON.stringify({ origin: location.origin }) }, ""),
  // telegramPicture makes a JPEG, in base64, the bot's picture.
  telegramPicture: (photo) => req("/api/notify/telegram/picture", { method: "POST", body: JSON.stringify({ photo }) }, ""),
  // gchat: { relay, code, expires, name, owner, email, connected, elsewhere, lost, sealed }
  gchat: () => req("/api/notify/gchat", {}, ""),
  gchatSetUp: (relay) => req("/api/notify/gchat", { method: "POST", body: JSON.stringify({ relay, origin: location.origin }) }, ""),
  gchatRemove: () => req("/api/notify/gchat", { method: "DELETE" }, ""),
  gchatTest: () => req("/api/notify/gchat/test", { method: "POST", body: JSON.stringify({ origin: location.origin }) }, ""),
  // Web push, to the phones that turned it on: pushStatus is { key, devices,
  // subscribed }, key the one every dv on this computer signs with, to subscribe with.
  pushStatus: (endpoint) => req("/api/notify/push" + (endpoint ? `?endpoint=${encodeURIComponent(endpoint)}` : ""), {}, ""),
  pushSubscribe: (sub) => req("/api/notify/push", { method: "POST", body: JSON.stringify(sub) }, ""),
  pushUnsubscribe: (endpoint) => req("/api/notify/push", { method: "DELETE", body: JSON.stringify({ endpoint }) }, ""),
  // pushTest sends this device a notification, after seconds if given.
  pushTest: (endpoint, after = 0) => req("/api/notify/push/test", { method: "POST", body: JSON.stringify({ endpoint, after }) }, ""),

  // The hub's own. hubFolders: { folders, jobs, cloneInto, prefs }, prefs the
  // user's settings' version; with details, each git folder has its remote and
  // branch too.
  hubFolders: (details) => req(`/api/hub/folders${details ? "?details=1" : ""}`, {}, ""),
  // hubPRs: { prs: { slug: pr } }, for the folders whose branch has one.
  hubPRs: () => req("/api/hub/prs", {}, ""),
  hubAdd: (path) => req("/api/hub/folders", { method: "POST", body: JSON.stringify({ path }) }, ""),
  // patch: { name, setup, teardown }, any of them.
  hubUpdate: (slug, patch) => req(`/api/hub/folders/${encodeURIComponent(slug)}`, { method: "PATCH", body: JSON.stringify(patch) }),
  hubRemove: (slug) => req(`/api/hub/folders/${encodeURIComponent(slug)}`, { method: "DELETE" }),
  hubClose: (slug) => req(`/api/hub/folders/${encodeURIComponent(slug)}/close`, { method: "POST", body: "{}" }),
  // hubPull fast-forwards the checked-out branch, or with main the trunk: { branch, pulled }.
  hubPull: (slug, main = false) => req(`/api/hub/folders/${encodeURIComponent(slug)}/pull`, { method: "POST", body: JSON.stringify({ main }) }),
  // hubBranches: { branches, base, repo, into }, what a new worktree is made with.
  hubBranches: (slug) => req(`/api/hub/folders/${encodeURIComponent(slug)}/branches`),
  // wt: { branch, base, name, here }, here starting the branch from what the
  // folder has checked out. A folder's page asks it too, so it goes to the root.
  hubWorktree: (slug, wt) => req(`/api/hub/folders/${encodeURIComponent(slug)}/worktrees`, { method: "POST", body: JSON.stringify(wt) }, ""),
  hubSetup: (slug) => req(`/api/hub/folders/${encodeURIComponent(slug)}/setup`, { method: "POST", body: "{}" }),
  // how: { skipTeardown, force, deleteBranch }, force deleting it with uncommitted changes.
  hubDeleteWorktree: (slug, how = {}) =>
    req(`/api/hub/folders/${encodeURIComponent(slug)}/delete`, { method: "POST", body: JSON.stringify(how) }, ""),
  // hubFinish: { branch, into, intoPlace, main, ahead, uncommitted, upstream,
  // unpushed, mergeBlocked, teardown }, a worktree's state against the main
  // checkout, ahead the commits into has not. A folder's page asks it too.
  hubFinish: (slug) => req(`/api/hub/folders/${encodeURIComponent(slug)}/finish`, {}, ""),
  // hubMerge merges a worktree's branch into what the main checkout has: { into, merged }.
  hubMerge: (slug) => req(`/api/hub/folders/${encodeURIComponent(slug)}/merge`, { method: "POST", body: "{}" }, ""),
  // A task is a folder the hub makes, deleted when closed.
  hubNewTask: (name = "") => req("/api/hub/tasks", { method: "POST", body: JSON.stringify({ name }) }, ""),
  hubCloseTask: (slug) => req(`/api/hub/folders/${encodeURIComponent(slug)}/discard`, { method: "POST", body: "{}" }, ""),
  // hubDirs: { path, place, parent, parentPlace, git, dirs: [{ name, git }], more }.
  // hubActivity follows every folder open in the hub: { folders: [{ slug,
  // name, sessions, requests }] }.
  hubActivity: (onEvent, onDrop) => follow("/api/hub/activity", onEvent, onDrop, "", true),
  hubDirs: (path) => req(`/api/hub/dirs?${new URLSearchParams({ path })}`),
  // hubMakeDir: { path, place }; a folder already there is taken as made.
  hubMakeDir: (into, name) => req("/api/hub/dirs", { method: "POST", body: JSON.stringify({ in: into, name }) }),
  hubClone: (source, into, name) => req("/api/hub/clones", { method: "POST", body: JSON.stringify({ source, into, name }) }),
  hubDismissJob: (id) => req(`/api/hub/jobs/${encodeURIComponent(id)}`, { method: "DELETE" }),

  // terminals: { terminals: [{ id, name, named, dir, busy, command, since, output, ended, exit, tmux, notify }],
  // tmux: [{ name, flags, dir, here, windows, attached, activity }] }, the sessions no terminal shows.
  terminals: () => req("/api/terminals"),
  // newTerminal opens one, attached to a tmux session given one of the list's.
  newTerminal: (session) =>
    req("/api/terminals", { method: "POST", body: JSON.stringify(session ? { tmux: { session: session.name, flags: session.flags } } : {}) }),
  renameTerminal: (id, name) => req(`/api/terminals/${id}`, { method: "PATCH", body: JSON.stringify({ name }) }),
  // notifyTerminal has the reader told, once, when what runs in it ends.
  notifyTerminal: (id, notify) => req(`/api/terminals/${id}`, { method: "PATCH", body: JSON.stringify({ notify }) }),
  closeTerminal: (id) => req(`/api/terminals/${id}`, { method: "DELETE" }),
  // restartTerminal starts a shell again in one whose shell has exited.
  restartTerminal: (id) => req(`/api/terminals/${id}/start`, { method: "POST", body: "{}" }),
  // terminalSocket is where to attach to a terminal, with a ticket good for one go.
  // mark, { epoch, at }, is where what the page has of it ends, for only what
  // came after; without one, most bounds the bytes of what came before.
  terminalSocket: async (id, mark, most) => {
    const { ticket } = await req(`/api/terminals/${id}/ticket`, { method: "POST", body: "{}" });
    const p = new URLSearchParams({ ticket });
    if (mark) {
      p.set("epoch", mark.epoch);
      p.set("at", String(mark.at));
    } else if (most) p.set("most", String(most));
    return `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}${base}/api/terminals/${id}/attach?${p}`;
  },
};
