// Triage: the inbox the Fetch action fills, one item per thing waiting on
// the user, each with a drafted reply to send, or work to hand to a session,
// a ticket or a pull request review.
const inbox = dv.data("inbox");
const CLOSED = ["sent", "done", "delegated", "dismissed"];
const state = { items: [], folders: [], filter: "open", picked: null, busy: "" };

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const ago = (t) => {
  const s = (Date.now() - new Date(t)) / 1000;
  if (!isFinite(s)) return "";
  return s < 3600 ? `${Math.max(1, Math.round(s / 60))}m` : s < 86400 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86400)}d`;
};
const inFilter = (it) => {
  const st = it.value.status || "open";
  return state.filter === "closed" ? CLOSED.includes(st) : st === state.filter;
};
const NEEDS = { reply: "accent", investigate: "mod", review: "merged", fyi: "" };

function fail(e) {
  $("error").textContent = e ? e.message || String(e) : "";
}

async function load() {
  try {
    state.items = await inbox.list({ order: "received", desc: true });
  } catch (e) {
    fail(e);
  }
  render();
}

function folderOf(it) {
  const want = it.value.folder;
  return want && state.folders.find((f) => [f.path, f.name, f.place, f.slug].includes(want));
}

function render() {
  const shown = state.items.filter(inFilter);
  if (!shown.some((it) => it.key === state.picked)) state.picked = shown[0]?.key || null;
  const open = state.items.filter((it) => (it.value.status || "open") === "open").length;
  $("status").textContent = state.busy || (open ? `${open} open` : "");
  for (const b of $("filter").children) b.classList.toggle("on", b.dataset.f === state.filter);

  $("list").innerHTML = shown.length
    ? shown
        .map(
          (it) => `<button class="dv-item ${it.key === state.picked ? "on" : ""}" data-key="${esc(it.key)}">
            <span class="dv-title">${esc(it.value.title || it.key)}</span>
            <span class="dv-sub"><span>${esc(it.value.source || "")}</span><span>${esc(it.value.from || "")}</span><span class="when">${esc(ago(it.value.received))}</span></span>
          </button>`,
        )
        .join("")
    : `<div class="dv-empty">${state.filter === "open" ? "Nothing waiting. Refresh to look again." : "Nothing here."}</div>`;

  const it = state.items.find((x) => x.key === state.picked);
  $("main").innerHTML = it ? detail(it) : "";
}

function detail({ key, value: v }) {
  const f = folderOf({ value: v });
  const st = v.status || "open";
  const folderPick = `<select id="folder" title="The folder its work goes to">
      <option value="">${f ? "" : dv.context?.folder ? "This folder" : "Pick a folder"}</option>
      ${state.folders.map((x) => `<option value="${esc(x.path)}" ${f?.path === x.path ? "selected" : ""}>${esc(x.name || x.place)}</option>`).join("")}
    </select>`;
  return `<div class="item">
    <div class="item-head">
      <h2>${esc(v.title || key)}</h2>
      ${v.needs ? `<span class="dv-tag ${NEEDS[v.needs] || ""}">${esc(v.needs)}</span>` : ""}
      ${st !== "open" ? `<span class="dv-tag">${esc(st)}</span>` : ""}
    </div>
    <div class="meta dv-small dv-muted">${esc(v.source || "")}${v.from ? " · " + esc(v.from) : ""}${v.received ? " · " + esc(new Date(v.received).toLocaleString()) : ""}${v.url ? ` · <a href="${esc(v.url)}" target="_blank" rel="noopener">Open</a>` : ""}</div>
    ${v.error ? `<p class="dv-error dv-small">${esc(v.error)}</p>` : ""}
    <div class="dv-card"><div class="dv-card-body dv-prose">${esc(v.summary || "No summary.")}</div></div>

    ${
      v.needs === "fyi" || v.needs === "review"
        ? ""
        : `<div class="dv-label">Reply</div>
    <textarea class="draft" id="draft" placeholder="No draft yet">${esc(v.draft || "")}</textarea>
    <div class="actions">
      <button class="dv-btn primary" data-do="send" ${v.draft ? "" : "disabled"}>Send</button>
      <button class="dv-btn" data-do="copy">Copy</button>
    </div>`
    }

    <div class="dv-label">Work on it</div>
    <div class="actions">
      ${folderPick}
      ${v.pr ? `<button class="dv-btn chip" data-do="review">Review #${esc(v.pr)}</button>` : ""}
      <button class="dv-btn" data-do="ticket">File a ticket</button>
      ${v.session ? `<button class="dv-btn" data-do="session">Open its session</button>` : ""}
    </div>
    <div class="delegate">
      <textarea id="ask" rows="2" placeholder="What to find out or do, for a session in that folder"></textarea>
      <button class="dv-btn" data-do="delegate">Delegate</button>
    </div>

    <div class="actions">
      ${st === "open" ? `<button class="dv-btn" data-do="later">Later</button><button class="dv-btn" data-do="done">Done</button><button class="dv-btn danger" data-do="dismissed">Dismiss</button>` : `<button class="dv-btn" data-do="open">Back to open</button>`}
    </div>
  </div>`;
}

async function act(what) {
  const it = state.items.find((x) => x.key === state.picked);
  if (!it) return;
  const v = it.value;
  const folder = $("folder")?.value || folderOf(it)?.path || undefined;
  try {
    fail();
    if (["later", "done", "dismissed", "open"].includes(what)) await inbox.patch(it.key, { status: what });
    else if (what === "send") {
      const draft = $("draft").value;
      await inbox.patch(it.key, { draft, error: null });
      await dv.actions.run("send", { input: { key: it.key, ...v, draft } });
      dv.toast("Sending", v.title);
    } else if (what === "copy") await dv.copy($("draft").value);
    else if (what === "review") await dv.review.pr({ folder, pr: v.pr });
    else if (what === "ticket") {
      const t = await dv.tickets.file({ folder, title: v.title, request: [v.summary, v.url].filter(Boolean).join("\n\n") });
      await inbox.patch(it.key, { ticket: t.id, status: "delegated" });
      dv.toast("Ticket filed", `${t.id} in ${t.folder}`);
    } else if (what === "delegate") {
      const ask = $("ask").value.trim();
      const settings = await dv.settings.get();
      const prompt = `${ask || "Find out what this needs and do the work, or tell me what you'd do."}\n\nIt came from ${v.source}${v.url ? ` (${v.url})` : ""}:\n${v.title}\n\n${v.summary || ""}`;
      const s = await dv.sessions.start({ folder, prompt, title: v.title.slice(0, 60), model: settings.model || "" });
      await inbox.patch(it.key, { session: s.session, sessionFolder: s.folder, status: "delegated" });
      dv.toast("Delegated", `A session in ${s.folder || "this folder"} is on it`);
    } else if (what === "session") await dv.sessions.open({ folder: v.sessionFolder ?? folder, session: v.session });
  } catch (e) {
    fail(e);
  }
}

document.addEventListener("click", (e) => {
  const item = e.target.closest(".dv-item");
  if (item) {
    state.picked = item.dataset.key;
    return render();
  }
  const f = e.target.closest("#filter > button");
  if (f) {
    state.filter = f.dataset.f;
    return render();
  }
  const b = e.target.closest("[data-do]");
  if (b) act(b.dataset.do);
});

document.addEventListener("focusout", (e) => {
  if (e.target.id !== "draft") return;
  const it = state.items.find((x) => x.key === state.picked);
  if (it && e.target.value !== (it.value.draft || "")) inbox.patch(it.key, { draft: e.target.value }).catch(fail);
});

document.addEventListener("change", (e) => {
  if (e.target.id !== "folder") return;
  const it = state.items.find((x) => x.key === state.picked);
  if (it) inbox.patch(it.key, { folder: e.target.value }).catch(fail);
});

$("refresh").addEventListener("click", async () => {
  try {
    fail();
    const r = await dv.actions.run("fetch");
    state.busy = `Fetching, in a new session in ${r.folder || "this folder"}`;
    render();
    setTimeout(() => ((state.busy = ""), render()), 15000);
  } catch (e) {
    fail(e);
  }
});

dv.ready.then(async () => {
  state.folders = await dv.folders().catch(() => []);
  dv.on("change", () => {
    // Typing a draft is not interrupted by an agent's write elsewhere.
    if (document.activeElement?.id === "draft" || document.activeElement?.id === "ask") return;
    load();
  });
  load();
});
