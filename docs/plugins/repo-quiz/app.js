// Repo quiz: an agent reads the repository and writes questions; the answers
// go to another, which grades them and writes an analysis, then stays on to
// answer questions about it. Everything lives in the plugin's store, so the
// page shows whatever the agents have got to, and survives a reload.
const doc = (c) => ({ get: () => dv.data(c).get("current"), put: (v) => dv.data(c).put("current", v), patch: (v) => dv.data(c).patch("current", v), clear: () => dv.data(c).clear() });
const quizDoc = doc("quiz"), answersDoc = doc("answers"), keyDoc = doc("key"), resultDoc = doc("result"), chatDoc = doc("chat");
const S = { quiz: null, answers: { answers: {} }, key: null, result: null, chat: { turns: [] }, asking: false };

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const md = [];
// md(text) leaves a place for Markdown, filled once dv has rendered it.
const mdSlot = (text, cls = "") => `<div class="dv-markdown ${cls}" data-md="${md.push(text || "") - 1}"></div>`;
const fail = (e) => ($("error").textContent = e ? e.message || String(e) : "");

async function load() {
  try {
    const [quiz, answers, key, result, chat] = await Promise.all([quizDoc.get(), answersDoc.get(), keyDoc.get(), resultDoc.get(), chatDoc.get()]);
    Object.assign(S, { quiz, answers: answers || { answers: {} }, key, result, chat: chat || { turns: [] } });
  } catch (e) {
    fail(e);
  }
  render();
}

function answered(q) {
  const a = S.answers.answers?.[q.id];
  return q.type === "text" ? !!String(a || "").trim() : Array.isArray(a) && a.length > 0;
}

function render() {
  md.length = 0;
  const q = S.quiz;
  $("title").textContent = q?.status === "ready" ? q.title || "" : "";
  let html;
  if (!q) html = start("An agent reads this repository and asks you about how it works: some multiple choice, some in your own words. Your answers come back with an analysis of what you know well and what to read next.", "Make a quiz");
  else if (q.status === "making") html = busy("Reading the repository and writing questions…");
  else if (S.result) html = results();
  else if (S.answers.submitted) html = busy("Grading your answers…");
  else html = quiz();
  $("main").innerHTML = html;
  fill();
}

const start = (text, button) => `<div class="start"><p class="dv-muted">${esc(text)}</p><button class="dv-btn primary" data-do="new">${esc(button)}</button></div>`;
const busy = (text) => `<div class="start"><div class="dv-spinner"></div><p class="dv-muted">${esc(text)}</p><p class="dv-dim dv-small">An agent is at work in a session of its own. This updates when it is done.</p></div>`;

function quiz() {
  const qs = S.quiz.questions || [];
  const done = qs.filter(answered).length;
  return `<div class="dv-page">
    ${S.quiz.about ? `<p class="about">${esc(S.quiz.about)}</p>` : ""}
    <div class="progress-row"><div class="dv-progress"><span style="width:${qs.length ? (done / qs.length) * 100 : 0}%"></span></div><span class="dv-dim dv-small">${done} of ${qs.length}</span></div>
    ${qs.map((q, i) => question(q, i)).join("")}
    <div class="foot">
      ${done < qs.length ? `<span class="dv-dim dv-small">${qs.length - done} unanswered</span>` : ""}
      <button class="dv-btn primary" data-do="submit" ${done ? "" : "disabled"}>Submit</button>
    </div>
  </div>`;
}

function question(q, i, graded) {
  const mine = S.answers.answers?.[q.id];
  const g = graded && S.result.questions?.find((x) => x.id === q.id);
  const right = g?.answer ?? (Array.isArray(S.key?.[q.id]?.answer) ? S.key[q.id].answer : null);
  const verdict = g && `<span class="dv-tag ${{ right: "add", partly: "mod", wrong: "del" }[g.verdict] || ""}">${esc(g.verdict)}</span>`;
  let body;
  if (q.type === "text")
    body = graded ? `<div class="note">${esc(mine || "No answer")}</div>` : `<textarea data-q="${esc(q.id)}" placeholder="In your own words">${esc(mine || "")}</textarea>`;
  else
    body = `<div class="options">${(q.options || [])
      .map((o, j) => {
        const picked = Array.isArray(mine) && mine.includes(j);
        const mark = graded && Array.isArray(right) ? (right.includes(j) ? "add" : picked ? "del" : "") : "";
        return `<label class="dv-choice ${mark}"><input type="${q.multi ? "checkbox" : "radio"}" name="${esc(q.id)}" data-q="${esc(q.id)}" data-i="${j}" ${picked ? "checked" : ""} ${graded ? "disabled" : ""} /><span>${esc(o)}</span></label>`;
      })
      .join("")}</div>`;
  return `<section class="dv-card q">
    <div class="dv-card-head"><span class="num">${i + 1}</span><span class="dv-title">${q.type === "text" ? "In your own words" : q.multi ? "Pick all that apply" : "Pick one"}</span>${q.file ? `<span class="dv-tag dv-mono">${esc(q.file)}</span>` : ""}${verdict || ""}</div>
    <div class="dv-card-body">
      ${mdSlot(q.prompt)}
      ${q.code ? `<pre><code>${esc(q.code)}</code></pre>` : ""}
      ${body}
      ${g?.note ? mdSlot(g.note, "note") : ""}
    </div>
  </section>`;
}

function results() {
  const r = S.result;
  const qs = S.quiz.questions || [];
  const count = (v) => (r.questions || []).filter((x) => x.verdict === v).length;
  return `<div class="dv-page">
    <section class="dv-card"><div class="dv-card-body overview">
      <div id="score"></div>
      <div class="counts">
        <div class="dv-stat"><b>${count("right")}</b><span>right</span></div>
        <div class="dv-stat"><b>${count("partly")}</b><span>partly</span></div>
        <div class="dv-stat"><b>${count("wrong")}</b><span>wrong</span></div>
      </div>
      <div id="verdicts"></div>
    </div></section>
    ${r.summary ? `<section>${mdSlot(r.summary)}</section>` : ""}
    ${r.areas?.length ? `<section class="dv-card"><div class="dv-card-body" id="areas"></div></section>` : ""}
    ${r.next ? `<section><div class="dv-label">Read next</div>${mdSlot(r.next)}</section>` : ""}
    <div class="dv-label">Your answers</div>
    ${qs.map((q, i) => question(q, i, true)).join("")}
    <div class="dv-label">Ask about it</div>
    <section class="chat">
      ${S.chat.turns.map((t) => (t.who === "me" ? `<div class="turn me">${esc(t.text)}</div>` : mdSlot(t.text, "turn"))).join("")}
      ${S.asking ? `<div class="dv-row-flex dv-dim dv-small"><span class="dv-spinner"></span>Thinking…</div>` : ""}
      <div class="ask">
        <textarea id="ask" rows="2" placeholder="Why was my answer to 3 wrong? What should I read on the store?" ${S.answers.session ? "" : "disabled"}></textarea>
        <button class="dv-btn" data-do="ask" ${S.answers.session && !S.asking ? "" : "disabled"}>Ask</button>
      </div>
    </section>
  </div>`;
}

async function fill() {
  const r = S.result;
  if (r && $("score")) {
    dvChart.meter($("score"), { value: r.score ?? 0, max: 100, label: "score" });
    const n = (v) => (r.questions || []).filter((x) => x.verdict === v).length;
    dvChart.donut($("verdicts"), {
      data: [
        { label: "Right", value: n("right"), tone: "good" },
        { label: "Partly", value: n("partly"), tone: "warn" },
        { label: "Wrong", value: n("wrong"), tone: "bad" },
      ].filter((d) => d.value),
    });
    if ($("areas")) dvChart.bar($("areas"), { title: "By area", data: r.areas, max: 100, unit: "%" });
  }
  for (const el of document.querySelectorAll("[data-md]")) {
    const text = md[+el.dataset.md];
    dv.markdown(text).then((html) => (el.innerHTML = html), () => (el.textContent = text));
  }
}

async function setAnswer(id, value) {
  S.answers.answers = { ...S.answers.answers, [id]: value };
  try {
    await answersDoc.patch({ answers: { [id]: value } });
  } catch (e) {
    fail(e);
  }
}

async function act(what) {
  try {
    fail();
    if (what === "new") {
      await Promise.all([answersDoc.clear(), resultDoc.clear(), chatDoc.clear(), keyDoc.clear()]);
      await quizDoc.put({ status: "making" });
      await dv.actions.run("make");
    } else if (what === "submit") {
      await answersDoc.patch({ submitted: true });
      const r = await dv.actions.run("grade", { input: S.answers.answers });
      await answersDoc.patch({ session: r.session, folder: r.folder });
    } else if (what === "ask") ask();
  } catch (e) {
    fail(e);
  }
  load();
}

// ask sends a question to the session that graded the answers, and keeps its
// reply. Its last reply is noted first, to tell the new one from it.
async function ask() {
  const text = $("ask").value.trim();
  const { session, folder } = S.answers;
  if (!text || !session) return;
  S.asking = true;
  S.chat.turns = [...S.chat.turns, { who: "me", text }];
  render();
  try {
    const before = (await dv.sessions.reply({ folder, session })).reply;
    await dv.sessions.send({ folder, session, text });
    let r;
    for (let i = 0; i < 20; i++) {
      r = await dv.sessions.reply({ folder, session, wait: 280 });
      if (!r.busy && r.reply && r.reply !== before) break;
      await new Promise((ok) => setTimeout(ok, 1500));
    }
    S.chat.turns = [...S.chat.turns, { who: "agent", text: r?.reply || "No answer came." }];
    await chatDoc.put({ turns: S.chat.turns });
  } catch (e) {
    fail(e);
  }
  S.asking = false;
  render();
}

document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-do]");
  if (b && !b.disabled) act(b.dataset.do);
});
$("new").addEventListener("click", () => {
  if (!S.quiz || confirm("Start a new quiz? Your answers to this one go.")) act("new");
});

document.addEventListener("change", (e) => {
  const t = e.target;
  if (!t.dataset.q || t.tagName === "TEXTAREA") return;
  const picked = [...document.querySelectorAll(`input[data-q="${CSS.escape(t.dataset.q)}"]:checked`)].map((x) => +x.dataset.i);
  setAnswer(t.dataset.q, picked).then(render);
});
document.addEventListener("focusout", (e) => {
  const t = e.target;
  if (t.tagName === "TEXTAREA" && t.dataset.q && t.value !== (S.answers.answers?.[t.dataset.q] || "")) setAnswer(t.dataset.q, t.value).then(render);
});

dv.ready.then(() => {
  // Typing an answer is not cut short by the agents' writes; the page catches up after.
  dv.on("change", () => !document.activeElement?.matches("textarea") && !S.asking && load());
  load();
});
