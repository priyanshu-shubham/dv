// The Board tab. On a phone the reader is away from the desk, there to unblock
// the agents, put down an idea and see that work moves, so it opens on what
// waits on them rather than on stages: For you, Running, then All.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api.js";
import { cx } from "../util.js";
import { usePref } from "../prefs.js";
import { flatten } from "../hunks.js";
import { ensureLanguage, highlightLines } from "../highlight.js";
import { readImage } from "../Agent.jsx";
import { useLookedAt } from "../looked.js";
import { askerOf, useQuickAnswer } from "../quickAnswer.js";
import {
  allLabels, byPriority, canView, cardState, commitRev, countSlices, createTicket, daysLeft, Doc, dueText, earlyMove, firstView, Foot, hasLabel, isQuiet, LABEL, LabelEditor, needOf, needsYou, NothingNote, parseGuide, Parts, PRBadge, PriorityMark, Related, ROLE_NAME, SendBack, STAGE_VIEW, stageAgents, STAGES, StateGlyph, Suggested, toggleLabel, undoing, useBoard, useReviewName, useTicket, WaitAge, worktreeAt,
} from "../Board.jsx";
import { useBack } from "./back.js";
import { Icon } from "./icons.jsx";
import { Sheet } from "./Sheet.jsx";

const ORDER = Object.fromEntries(STAGES.map(([k], i) => [k, i]));

// NEEDS are what a ticket can wait on the reader for, most pressing first:
// what's broken, then agents stopped on a question.
const NEEDS = [
  ["problem", "Something went wrong"],
  ["answer", "Answer"],
  ["due", "Due"],
  ["approve", "Approve"],
  ["review", "Review code"],
  ["decide", "Decide"],
];

const UNDO_MS = 4000;
const LANDED = 8;
const PANES = ["you", "running", "all"];
const SWIPE_PX = 64;
// Android's Back is a swipe in from either edge.
const EDGE_PX = 24;

// usePaneSwipe turns to the next or last pane on a sideways swipe, as
// Material's tabs do; not from what scrolls sideways itself.
function usePaneSwipe(pane, setPane) {
  const from = useRef(null);
  return {
    onTouchStart: (e) => {
      const p = e.touches[0];
      const edge = p.clientX < EDGE_PX || p.clientX > innerWidth - EDGE_PX;
      from.current = e.touches.length === 1 && !edge && !e.target.closest(".p-chips, input, textarea") ? { x: p.clientX, y: p.clientY } : null;
    },
    onTouchEnd: (e) => {
      const s = from.current;
      from.current = null;
      if (!s) return;
      const p = e.changedTouches[0];
      const dx = p.clientX - s.x;
      if (Math.abs(dx) < SWIPE_PX || Math.abs(dx) < 2 * Math.abs(p.clientY - s.y)) return;
      const next = PANES[PANES.indexOf(pane) + (dx < 0 ? 1 : -1)];
      if (next) setPane(next);
    },
  };
}

export default function PhoneBoard({ shown, ticket, onTicketTaken, models, requests, onOpenSession, onOpenFile }) {
  const [board, load, loadError] = useBoard(shown);
  const since = useLookedAt(shown);
  const [pane, setPane] = useState("you");
  const swipe = usePaneSwipe(pane, setPane);
  const [openId, setOpenId] = useState(null);
  // A notice's ticket opens over the board.
  useEffect(() => {
    if (!ticket) return;
    setOpenId(ticket);
    onTicketTaken?.();
  }, [ticket, onTicketTaken]);
  const [adding, setAdding] = useState(false);
  const [filed, setFiled] = useState(null);
  const [back, setBack] = useState(null);
  const [error, setError] = useState("");
  useBack(shown && !!openId, () => setOpenId(null));
  useEffect(() => {
    if (!filed) return;
    const t = setTimeout(() => setFiled(null), UNDO_MS);
    return () => clearTimeout(t);
  }, [filed]);

  const byId = useMemo(() => Object.fromEntries(board.tickets.map((t) => [t.id, t])), [board.tickets]);
  const known = useMemo(() => allLabels(board.tickets), [board.tickets]);
  const act = useCallback(
    (p) =>
      p.then(
        () => (setError(""), load()),
        (e) => (setError(e.message), load()),
      ),
    [load],
  );
  const move = (id, stage, undo) => {
    const t = byId[id];
    if (undo || (ORDER[stage] < ORDER[t.stage] && stage !== "inbox")) return setBack({ id, stage });
    const early = earlyMove(t, stage);
    if (early && !confirm(early)) return;
    return act(api.moveTicket(id, stage, "", !!early));
  };

  const rows = useMemo(() => board.tickets.filter((t) => !t.proposed).map((t) => ({ t, s: cardState(t, byId) })), [board.tickets, byId]);
  const live = rows.filter(({ t }) => !t.archived);
  const needs = live.filter(({ t, s }) => needOf(t, s));
  const working = live.filter(({ t }) => t.working || t.moving);

  return (
    <div className="p-board">
      <div className="p-seg p-board-seg" role="tablist">
        {[
          ["you", "For you", needs.length],
          ["running", "Running", working.length],
          ["all", "All", 0],
        ].map(([k, l, n]) => (
          <button key={k} role="tab" aria-selected={pane === k} className={cx(pane === k && "on")} onClick={() => setPane(k)}>
            {l}
            {n > 0 && <span className="p-board-n">{n}</span>}
          </button>
        ))}
      </div>
      {(error || loadError) && <div className="board-error p-board-error">{error || loadError}</div>}
      <div className="p-board-pane" {...swipe}>
        {pane === "you" && (
          <ForYou
            needs={needs}
            live={live}
            since={since}
            working={working.length}
            requests={requests}
            drives={board.drives}
            onOpen={setOpenId}
            onOpenSession={onOpenSession}
            onRunning={() => setPane("running")}
            onMove={move}
            act={act}
          />
        )}
        {pane === "running" && <Running live={live} working={working} onOpen={setOpenId} onOpenSession={onOpenSession} />}
        {pane === "all" && <All rows={rows} tickets={board.tickets} loaded={!!board.base} onOpen={setOpenId} />}
        <div className="p-fab-room" />
      </div>
      <button className="p-fab" onClick={() => setAdding(true)}>
        <Icon name="plus" />
        New
      </button>
      {filed && (
        <div className="p-board-notice" role="status">
          <span>{filed.id} is in the Inbox</span>
          <button onClick={() => (setFiled(null), setOpenId(filed.id))}>Open</button>
        </div>
      )}

      {adding && (
        <Capture
          known={known}
          onClose={() => setAdding(false)}
          onFile={(t) =>
            createTicket(t).then((made) => {
              setAdding(false);
              setFiled(made);
              load();
            })
          }
        />
      )}
      <div className={cx("p-screen p-ticket-screen", openId && "open")} aria-hidden={!openId}>
        {openId && byId[openId] && (
          <TicketScreen
            key={openId}
            id={openId}
            summary={byId[openId]}
            byId={byId}
            known={known}
            drives={board.drives}
            models={models}
            requests={requests}
            onBack={() => setOpenId(null)}
            onOpenSession={onOpenSession}
            onOpenTicket={setOpenId}
            onOpenFile={onOpenFile}
            onMove={move}
            act={act}
          />
        )}
      </div>
      {back && (
        <SendBack
          id={back.id}
          stage={back.stage}
          {...undoing(byId[back.id], back.stage)}
          onClose={() => setBack(null)}
          onSend={(note) => {
            setBack(null);
            act(api.moveTicket(back.id, back.stage, note));
          }}
        />
      )}
    </div>
  );
}

// ForYou is what waits on the reader, by what it asks of them, each answered
// where it shows when it's small: a question, follow-ups, a task to tick.
// Under it, what moved on since they last looked.
function ForYou({ needs, live, since, working, requests, drives, onOpen, onOpenSession, onRunning, onMove, act }) {
  const landed = since
    ? live
        .filter(({ t, s }) => t.stage !== "inbox" && t.stageAt && new Date(t.stageAt) > new Date(since) && !needOf(t, s))
        .sort((a, b) => b.t.stageAt.localeCompare(a.t.stageAt))
        .slice(0, LANDED)
    : [];
  const groups = NEEDS.map(([k, l]) => [k, l, needs.filter(({ t, s }) => needOf(t, s) === k)]).filter(([, , list]) => list.length);
  return (
    <>
      {groups.map(([k, label, list]) => (
        <section key={k}>
          <div className="p-sec">
            {label}
            {k === "answer" && <span className="p-sec-aside">stopped until you do</span>}
          </div>
          {list.map(({ t, s }) => (
            <NeedCard key={t.id} t={t} s={s} need={k} requests={requests} drives={drives} onOpen={onOpen} onOpenSession={onOpenSession} onMove={onMove} act={act} />
          ))}
        </section>
      ))}
      {!needs.length && (
        <div className="p-board-clear">
          <Icon name="check" />
          <span>Nothing waits on you.</span>
          {working > 0 && (
            <button className="p-chip" onClick={onRunning}>
              {working} at work
            </button>
          )}
        </div>
      )}
      {landed.length > 0 && (
        <section>
          <div className="p-sec">Since you looked</div>
          {landed.map(({ t }) => (
            <button key={t.id} className="p-row p-board-row" onClick={() => onOpen(t.id)}>
              <span className="p-row-body">
                <span className="p-row-title">{t.title}</span>
                <span className="p-row-sub p-board-line">
                  <span className="board-id">{t.id}</span>
                  {t.stage === "merged" ? (t.task ? "Done" : "Merged") : `Moved to ${LABEL[t.stage]}`}
                  <PRBadge t={t} />
                </span>
              </span>
              <span className="p-board-when">{ago(t.stageAt)}</span>
            </button>
          ))}
        </section>
      )}
    </>
  );
}

function NeedCard({ t, s, need, requests, drives, onOpen, onOpenSession, onMove, act }) {
  const open = () => onOpen(t.id);
  const head = (
    <button className="p-need-head" onClick={open}>
      <span className="p-need-top">
        <span className={cx("p-need-what", s.kind, need)}>
          <StateGlyph kind={s.kind} need={need} />
          {need === "answer" ? `${askerOf(t)} asks` : need === "problem" ? "Problem" : s.text}
        </span>
        <span className="board-id">{t.id}</span>
        <PriorityMark p={t.priority} />
        <span className="spacer" />
        <WaitAge t={t} />
      </span>
      <span className="p-need-title">{t.title}</span>
    </button>
  );
  if (need === "due") {
    const n = daysLeft(t);
    const list = t.checklist || [];
    return (
      <div className="p-need">
        <div className="p-need-task">
          <button className="p-tick" aria-label="Mark done" disabled={!drives} onClick={() => onMove(t.id, "merged")}>
            <Icon name="check" size={16} />
          </button>
          <button className="p-need-head" onClick={open}>
            <span className="p-need-top">
              <span className="p-need-what due">{dueText(n)}</span>
              <span className="board-id">{t.id}</span>
              {list.length > 0 && (
                <span className="p-need-meta">
                  {list.filter((c) => c.done).length} of {list.length} done
                </span>
              )}
            </span>
            <span className="p-need-title">{t.title}</span>
          </button>
        </div>
      </div>
    );
  }
  return (
    <div className="p-need">
      {head}
      {need === "answer" && <Ask t={t} req={requests?.find((r) => r.session === t.askingSession)} onOpenSession={onOpenSession} />}
      {need === "problem" && <p className="p-need-meta p-need-problem">{t.problem}</p>}
      {need === "decide" && t.suggestions?.length > 0 && <FollowUps t={t} drives={drives} act={act} />}
      {need === "approve" && (
        <div className="p-need-acts">
          <button className="p-btn filled" onClick={open}>
            {t.stage === "scope" ? (t.children?.length ? "Look at the split" : "Read the ticket") : "Read the plan"}
          </button>
        </div>
      )}
      {need === "review" && (
        <div className="p-need-acts">
          <button className="p-btn filled" onClick={open}>
            {hasGuide(t) ? "Walk through it" : "Review the changes"}
          </button>
          <PRBadge t={t} />
        </div>
      )}
      {(need === "problem" || (need === "decide" && !t.suggestions?.length)) && (
        <div className="p-need-acts">
          <button className="p-btn tonal" onClick={open}>
            Look at it
          </button>
        </div>
      )}
    </div>
  );
}

const hasGuide = (t) => !!t.guideRound && t.guideRound === t.rounds?.length;

// Ask is an agent's question answered where it shows; anything more than a
// pick is answered in the agent's session.
function Ask({ t, req, onOpenSession }) {
  const { q, picked, sent, error, pick, undo } = useQuickAnswer(req);
  const qs = req?.tool === "AskUserQuestion" ? req.input?.questions || [] : [];
  const session = () => onOpenSession(t.askingSession);
  if (picked)
    return (
      <div className="p-ask-done">
        <Icon name="check" size={18} />
        <span>
          {sent ? "Answered" : "Answering"}: {picked}
        </span>
        {!sent && <button onClick={undo}>Undo</button>}
      </div>
    );
  if (!q)
    return (
      <div className="p-ask">
        <div className="p-ask-q">{qs.length ? `${qs.length} questions` : req ? `Wants to ${req.headline}` : "Waiting on you in its session"}</div>
        <div className="p-need-acts">
          <button className="p-btn filled" onClick={session}>
            Answer in its session
          </button>
        </div>
      </div>
    );
  return (
    <div className="p-ask">
      <div className="p-ask-q">{q.question}</div>
      {error && <div className="board-error">{error}</div>}
      {q.options.map((o) => (
        <button key={o.label} className="p-row p-choice p-ask-opt" onClick={() => pick(o.label)}>
          <span className="p-radio" />
          <span className="p-row-body">
            <span className="p-row-title p-wrap">{o.label}</span>
            {o.description && <span className="p-row-sub">{o.description}</span>}
          </span>
        </button>
      ))}
      <button className="p-row p-choice p-ask-opt" onClick={session}>
        <span className="p-radio p-ask-other" />
        <span className="p-row-body">
          <span className="p-row-title">Something else…</span>
          <span className="p-row-sub">In its session</span>
        </span>
      </button>
    </div>
  );
}

function FollowUps({ t, drives, act }) {
  return (
    <div className="p-followups">
      {t.suggestions.map((s) => (
        <div key={s.id} className="p-followup">
          <span className="p-followup-title">{s.title}</span>
          {drives && (
            <>
              <button className="p-btn tonal" onClick={() => act(api.suggestion(t.id, s.id, true))}>
                File
              </button>
              <button className="p-btn text" onClick={() => act(api.suggestion(t.id, s.id, false))}>
                Dismiss
              </button>
            </>
          )}
        </div>
      ))}
    </div>
  );
}

// Running is the work going on without the reader: agents at it, each with
// what it is doing; what merges on CI; what waits for other tickets.
function Running({ live, working, onOpen, onOpenSession }) {
  const merging = live.filter(({ s }) => s?.kind === "ci");
  const waiting = live.filter(({ s }) => isQuiet(s));
  const reviewName = useReviewName();
  // A round's reviewers work side by side, the lead often done first: the one
  // still at it is the one to watch.
  const atWork = (t) => {
    const a = stageAgents(t, t.stage, reviewName).find((x) => x.role === t.owner);
    const r = a?.rounds?.filter((x) => x.working);
    if (r?.length) return { sid: r[0].sid, label: r.length > 1 ? `${r.length} reviewers` : r[0].label };
    return { sid: a?.sid || t.sessions?.[t.owner], label: ROLE_NAME[t.owner] || t.owner };
  };
  const watch = (t) => {
    const { sid } = atWork(t);
    sid ? onOpenSession(sid) : onOpen(t.id);
  };
  const row = ({ t, s }, onClick, lead) => (
    <button key={t.id} className="p-row p-board-row" onClick={onClick}>
      {lead}
      <span className="p-row-body">
        <span className="p-board-line">
          <span className="board-id">{t.id}</span>
          {t.working && t.owner && <span className="p-board-who">{atWork(t).label}</span>}
        </span>
        <span className="p-row-title">{t.title}</span>
        <span className="p-row-sub">{s?.text}</span>
      </span>
    </button>
  );
  return (
    <>
      <div className="p-sec">At work</div>
      {working.length ? working.map((r) => row(r, () => watch(r.t), <span className="board-spin" />)) : <div className="p-board-empty">No agent is working.</div>}
      {merging.length > 0 && (
        <>
          <div className="p-sec">Merging</div>
          {merging.map((r) => row(r, () => onOpen(r.t.id), <span className="board-spin ci" />))}
        </>
      )}
      {waiting.length > 0 && (
        <>
          <div className="p-sec">Waiting on other tickets</div>
          {waiting.map((r) => row(r, () => onOpen(r.t.id), <StateGlyph kind={r.s.kind} />))}
        </>
      )}
    </>
  );
}

// All is the board to look through: a stage at a time, searched, filtered by
// label, or what's archived.
function All({ rows, tickets, loaded, onOpen }) {
  const [stage, setStage] = usePref("repo", "board:phone-stage", "inbox");
  const [search, setSearch] = useState("");
  const [labels, setLabels] = useState([]);
  const [archived, setArchived] = useState(false);
  const [filtering, setFiltering] = useState(false);
  const q = search.trim().toLowerCase();
  const shown = rows.filter(
    ({ t }) =>
      (archived ? t.archived : !t.archived) &&
      (!labels.length || labels.some((l) => hasLabel(t, l))) &&
      (!q || [t.id, t.title, t.request, ...(t.labels || [])].join("\n").toLowerCase().includes(q)),
  );
  // A search looks through every stage.
  const list = (q ? shown : shown.filter(({ t }) => t.stage === stage)).slice();
  const at = ({ t }) => t.stageAt || t.updatedAt || "";
  if (!q && stage === "merged") list.sort((a, b) => at(b).localeCompare(at(a)));
  else list.sort((a, b) => !!b.t.doing - !!a.t.doing || isQuiet(a.s) - isQuiet(b.s) || byPriority(a.t, b.t));
  const filters = labels.length + (archived ? 1 : 0);
  return (
    <>
      <div className="p-board-search">
        <Icon name="search" size={20} />
        <input type="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search tickets" />
        <button className={cx("p-icon", filters > 0 && "on")} aria-label="Filter" onClick={() => setFiltering(true)}>
          <Icon name="filter" />
          {filters > 0 && <span className="p-board-n">{filters}</span>}
        </button>
      </div>
      {!q && (
        <div className="p-chips p-board-stages">
          {STAGES.map(([k, l]) => (
            <button key={k} className={cx("p-chip", k === stage && "on")} onClick={() => setStage(k)}>
              {l}
              <span className="p-board-n">{shown.filter(({ t }) => t.stage === k).length}</span>
            </button>
          ))}
        </div>
      )}
      {list.map(({ t, s }) => (
        <button key={t.id} className="p-row p-board-row" onClick={() => onOpen(t.id)}>
          <span className="p-row-body">
            <span className="p-board-line">
              <span className="board-id">{t.id}</span>
              {q && <span>{LABEL[t.stage]}</span>}
              <PriorityMark p={t.priority} />
              {(t.labels || []).slice(0, 2).map((l) => (
                <span key={l} className="p-board-label">
                  {l}
                </span>
              ))}
            </span>
            <span className="p-row-title">{t.title}</span>
            {s && !t.archived && (
              <span className={cx("p-row-sub p-board-state", s.kind)}>
                <StateGlyph kind={s.kind} need={needOf(t, s)} sliced={s.sliced} />
                {s.text}
              </span>
            )}
          </span>
        </button>
      ))}
      {loaded && !list.length && <div className="p-board-empty">{q || filters ? "No ticket matches." : `Nothing in ${LABEL[stage]}.`}</div>}
      {filtering && (
        <Sheet title="Filter" onClose={() => setFiltering(false)}>
          <div className="p-chips wrap">
            <button className={cx("p-chip", archived && "on")} onClick={() => setArchived((a) => !a)}>
              Archived
            </button>
            {allLabels(tickets).map((l) => (
              <button key={l} className={cx("p-chip", labels.some((x) => x.toLowerCase() === l.toLowerCase()) && "on")} onClick={() => setLabels((v) => toggleLabel(v, l))}>
                {l}
              </button>
            ))}
          </div>
        </Sheet>
      )}
    </>
  );
}

const DUE_CHOICES = [
  ["", "None"],
  [0, "Today"],
  [1, "Tomorrow"],
];

const dayAhead = (n) => {
  const d = new Date();
  d.setDate(d.getDate() + n);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

// Capture puts something in the Inbox in one box, its first line the title,
// as dictation or a paste comes; the scoper writes the ticket from it later.
function Capture({ known, onClose, onFile }) {
  const [task, setTask] = useState(false);
  const [text, setText] = useState("");
  const [labels, setLabels] = useState([]);
  const [due, setDue] = useState("");
  const [picking, setPicking] = useState(false);
  const [images, setImages] = useState([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const photo = useRef(null);
  const [title, ...rest] = text.trim().split("\n");
  const file = () => {
    if (!title || busy) return;
    setBusy(true);
    onFile({ title: title.trim(), request: rest.join("\n").trim(), labels, stage: "inbox", images, ...(task && { task, due }) }).catch((e) => (setError(e.message), setBusy(false)));
  };
  const take = async (files) => {
    try {
      const got = await Promise.all([...files].filter((f) => f.type.startsWith("image/")).map(readImage));
      setImages((list) => [...list, ...got.map((g) => ({ ...g, url: `data:${g.mediaType};base64,${g.data}` }))]);
    } catch (e) {
      setError(e.message);
    }
  };
  return (
    <Sheet
      className="p-capture"
      onClose={onClose}
      foot={
        <>
          <button className="p-icon" aria-label="Add a photo" onClick={() => photo.current?.click()}>
            <Icon name="camera" />
          </button>
          <span className="spacer" />
          <button className="p-btn filled" disabled={!title || busy} onClick={file}>
            To the Inbox
          </button>
        </>
      }
    >
      <div className="p-seg p-capture-kind">
        <button className={cx(!task && "on")} onClick={() => setTask(false)}>
          Ticket
        </button>
        <button className={cx(task && "on")} onClick={() => setTask(true)}>
          Task for me
        </button>
      </div>
      <textarea
        className="p-capture-box"
        autoFocus
        rows={5}
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder={task ? "What to do\nand anything it involves" : "What should change\nand as much as you know of why"}
      />
      <div className="p-capture-hint">The first line is its title.</div>
      {images.length > 0 && (
        <div className="p-capture-thumbs">
          {images.map((img, i) => (
            <button key={i} onClick={() => setImages((list) => list.filter((x) => x !== img))} aria-label="Remove">
              <img src={img.url} alt="" />
            </button>
          ))}
        </div>
      )}
      <input ref={photo} type="file" accept="image/*" multiple hidden onChange={(e) => (take(e.target.files), (e.target.value = ""))} />
      {task && (
        <div className="p-chips p-capture-row">
          {DUE_CHOICES.map(([n, l]) => {
            const day = n === "" ? "" : dayAhead(n);
            return (
              <button key={l} className={cx("p-chip", !picking && due === day && "on")} onClick={() => (setPicking(false), setDue(day))}>
                {l}
              </button>
            );
          })}
          <button className={cx("p-chip", (picking || (due && due !== dayAhead(0) && due !== dayAhead(1))) && "on")} onClick={() => setPicking(true)}>
            {due && due !== dayAhead(0) && due !== dayAhead(1) ? due : "Pick a day"}
          </button>
          {picking && <input type="date" className="p-capture-date" value={due} onChange={(e) => setDue(e.target.value)} />}
        </div>
      )}
      {known.length > 0 && (
        <div className="p-chips p-capture-row">
          {known.map((l) => (
            <button key={l} className={cx("p-chip", labels.includes(l) && "on")} onClick={() => setLabels((v) => toggleLabel(v, l))}>
              {l}
            </button>
          ))}
        </div>
      )}
      {error && <div className="board-error">{error}</div>}
    </Sheet>
  );
}

function TicketScreen({ id, summary, byId, known, drives, models, requests, onBack, onOpenSession, onOpenTicket, onOpenFile, onMove, act }) {
  const data = useTicket(id, summary);
  const t = data.ticket;
  const [view, setView] = useState(firstView(t));
  const shown = t.task ? "inbox" : canView(t, view) ? view : t.stage;
  const chats = (t.chats || []).map((sid, i, all) => ({ sid, label: all.length > 1 ? `Agent ${i + 1}` : "Agent" }));
  const parent = byId[t.parent];
  const lent =
    t.scopeQuestion && t.stage !== "scope" && shown === t.stage && parent?.sessions?.scope
      ? [{ sid: parent.sessions.scope, label: `${t.parent}'s scoper`, working: parent.owner === "scope" && parent.working }]
      : [];
  const agents = [...lent, ...stageAgents(t, shown, useReviewName()), ...chats];
  const [opening, setOpening] = useState(false);
  const openChat = () => {
    setOpening(true);
    api.openChat(t.id).then(
      ({ id: sid }) => (setOpening(false), act(Promise.resolve()), onOpenSession(sid)),
      (e) => (setOpening(false), act(Promise.reject(e))),
    );
  };
  const s = cardState(t, byId);
  const [details, setDetails] = useState(false);
  const guide = useMemo(() => parseGuide(t, data.docs?.guide), [t.guideRound, t.rounds?.length, data.docs?.guide]);
  const code = STAGE_VIEW[shown][0] === "code";
  const [walking, setWalking] = useState(t.stage === "review");
  const walk = code && guide && walking;
  const [last, setLast] = useState(false);
  const asking = t.askingSession && <Ask t={t} req={requests?.find((r) => r.session === t.askingSession)} onOpenSession={onOpenSession} />;
  return (
    <>
      <header className="p-bar">
        <button className="p-icon" onClick={onBack} aria-label="Back">
          <Icon name="back" />
        </button>
        <div className="p-title">
          <span className="p-title-main">{t.id}</span>
          <span className="p-title-sub">
            {t.task ? (t.stage === "merged" ? "Task · done" : "Task") : LABEL[t.stage]}
            {t.archived && " · archived"}
            {t.labels?.length > 0 && ` · ${t.labels.join(" · ")}`}
          </span>
        </div>
        <button className="p-icon" onClick={() => setDetails(true)} aria-label="Details">
          <Icon name="dots" />
        </button>
      </header>
      <div className="p-ticket-scroll">
        <h1 className="p-ticket-h">{t.title}</h1>
        {!t.task && <Stages t={t} shown={shown} onPick={setView} />}
        {/* Walking, the step is all there is under the stages, but a question. */}
        {!walk && (
          <div className="p-ticket-related">
            <Related t={t} byId={byId} onOpen={onOpenTicket} />
          </div>
        )}
        {asking ? (
          <div className="p-need p-ticket-ask">
            <div className="p-need-what needs">
              <StateGlyph kind="needs" need="answer" />
              {askerOf(t)} asks
            </div>
            {asking}
          </div>
        ) : (
          !walk &&
          needsYou(s) &&
          !t.archived && (
            <div className={cx("p-ticket-need", s.kind)}>
              <StateGlyph kind={s.kind} need={needOf(t, s)} />
              <span>{t.problem || s.text}</span>
              <WaitAge t={t} />
            </div>
          )
        )}
        {!walk && <NothingNote t={t} />}
        {!walk && <Suggested t={t} drives={drives} act={act} known={known} />}
        {!walk && <Parts t={t} byId={byId} onOpen={onOpenTicket} drives={drives && !t.archived} act={act} />}
        {!walk && (agents.length > 0 || (drives && !t.archived)) && (
          <div className="p-ticket-agents">
            {agents.map((a) => {
              const busy = a.working ?? (a.role === t.owner && shown === t.stage && t.working);
              return (
                <button key={a.sid} className="p-row p-agent" onClick={() => onOpenSession(a.sid)}>
                  <span className="p-agent-mark">{busy ? <span className="board-spin" /> : a.label[0]}</span>
                  <span className="p-row-body">
                    <span className="p-row-title">{a.label}</span>
                    <span className="p-row-sub">{t.askingSession === a.sid ? "Waiting on your answer" : busy ? t.status || "Working" : "Talk to it"}</span>
                  </span>
                  <Icon name="comment" size={20} className="p-row-icon" />
                </button>
              );
            })}
            {drives && !t.archived && (
              <button className="p-row p-agent" disabled={opening} onClick={openChat}>
                <span className="p-agent-mark">
                  <Icon name="plus" size={18} />
                </span>
                <span className="p-row-body">
                  <span className="p-row-title">{opening ? "Opening an agent…" : "Talk it over with an agent"}</span>
                  <span className="p-row-sub">It reads the ticket and stays with it</span>
                </span>
              </button>
            )}
          </div>
        )}
        {code && guide && (
          <div className="p-chips p-ticket-tabs">
            <button className={cx("p-chip", walking && "on")} onClick={() => setWalking(true)}>
              Walkthrough
            </button>
            <button className={cx("p-chip", !walking && "on")} onClick={() => setWalking(false)}>
              Changes
            </button>
          </div>
        )}
        <div className="p-ticket-doc">
          {walk ? (
            <Walk t={t} guide={guide} changes={data.changes} onOpenFile={onOpenFile} onLast={setLast} />
          ) : (
            <Doc t={t} remote={data.remote} docs={data.docs} versions={data.versions} mockups={data.mockups} parent={data.parent} tab={STAGE_VIEW[shown][0]} models={models} drives={drives} act={act} reload={data.reload} onSession={onOpenSession} onOpenFile={onOpenFile} changes={data.changes} commits={data.commits} />
          )}
        </div>
      </div>
      {walk && !last ? null : <Foot t={t} remote={data.remote} drives={drives} models={models} onMove={onMove} act={act} slices={countSlices(data.docs?.plan)} />}
      {details && (
        <Sheet title={t.title} onClose={() => setDetails(false)}>
          <div className="p-ticket-details">
            <div className="p-sec">Labels</div>
            <LabelEditor labels={t.labels} known={known} onChange={(labels) => act(api.patchTicket(t.id, { labels }))} />
            {drives && !t.archived && <Related t={t} byId={byId} onOpen={(x) => (setDetails(false), onOpenTicket(x))} onWaits={(after) => act(api.patchTicket(t.id, { after }))} />}
            {drives && (
              <button className="p-row" onClick={() => (setDetails(false), act(api.patchTicket(t.id, { archived: !t.archived })))}>
                <Icon name={t.archived ? "undo" : "down"} className="p-row-icon" />
                <span className="p-row-body">
                  <span className="p-row-title">{t.archived ? "Restore" : "Archive"}</span>
                </span>
              </button>
            )}
          </div>
        </Sheet>
      )}
    </>
  );
}

// Stages is the ticket's way through the board as one thin bar, a stage it
// has reached opening what was written there.
function Stages({ t, shown, onPick }) {
  const now = ORDER[t.stage];
  return (
    <div className="p-stages">
      {STAGES.map(([k, l], i) => {
        const skip = i > 0 && i < ORDER[t.started] && i !== now && !t.sessions?.[STAGE_VIEW[k][1]];
        const open = canView(t, k);
        return (
          <button key={k} disabled={!open} aria-pressed={k === shown} className={cx("p-stage", skip ? "skip" : i === now ? "now" : open && "past", k === shown && "shown")} onClick={() => onPick(k)}>
            <i />
            {l === "Your review" ? "Review" : l}
          </button>
        );
      })}
    </div>
  );
}

// Walk is the reviewer's walkthrough a step at a time, each with only its own
// lines, as a phone reads one place at a time. Where it is is kept with the
// ticket, as the computer's walk keeps it, so either picks it up.
function Walk({ t, guide, changes, onOpenFile, onLast }) {
  const steps = guide.steps;
  const [at, setAt] = usePref("repo", `board:walk-at:${t.id}:${t.guideRound}`, null);
  const [seen, setSeen] = usePref("repo", `board:walk:${t.id}:${t.guideRound}`, []);
  const i = Math.min(at ?? Math.max(0, steps.findIndex((_, k) => !seen.includes(k))), steps.length - 1);
  const step = steps[i];
  const last = i === steps.length - 1;
  const top = useRef(null);
  const moved = useRef(false);
  useEffect(() => {
    if (!seen.includes(i)) setSeen((d) => [...d, i]);
    onLast(last);
    // A step walked to starts at the top; the first leaves the ticket's head in view.
    if (moved.current) top.current?.scrollIntoView({ block: "start" });
    moved.current = true;
  }, [i]);
  useEffect(() => () => onLast(false), []);
  const go = (n) => setAt(Math.max(0, Math.min(steps.length - 1, n)));
  const lines = `${step.start}${step.end > step.start ? `–${step.end}` : ""}`;
  return (
    <div className="p-walk" ref={top}>
      <div className="p-walk-where">
        Step {i + 1} of {steps.length}
        <span className="p-walk-part">{{ users: "What users see", internals: "How it works", tests: "What the tests guarantee" }[step.part] || step.part}</span>
      </div>
      <div className="p-walk-title">{step.title}</div>
      <button className="p-walk-file" onClick={() => onOpenFile?.(`${worktreeAt(t)}${step.file}`, step.start)}>
        <Icon name="file" size={14} />
        {step.file}
        <span>:{lines}</span>
      </button>
      {step.say && <p className="p-walk-say">{step.say}</p>}
      {[
        ["Check", step.check],
        ["Guarantees", step.proves],
        ["Leaves out", step.misses],
      ].map(
        ([k, v]) =>
          v && (
            <div key={k} className="p-walk-fact">
              <b>{k}</b> {v}
            </div>
          ),
      )}
      {!step.context && <StepLines t={t} step={step} changes={changes} />}
      <div className="p-walk-dots">
        {steps.map((_, k) => (
          <button key={k} aria-label={`Step ${k + 1}`} className={cx(k === i && "on", seen.includes(k) && "seen")} onClick={() => go(k)} />
        ))}
      </div>
      {last ? (
        i > 0 && (
          <button className="p-btn text" onClick={() => go(i - 1)}>
            Back to step {i}
          </button>
        )
      ) : (
        <div className="p-walk-nav">
          <button className="p-btn outline" disabled={i === 0} onClick={() => go(i - 1)}>
            Back
          </button>
          <button className="p-btn filled" onClick={() => go(i + 1)}>
            <span className="p-walk-next">Next · {steps[i + 1].title}</span>
          </button>
        </div>
      )}
    </div>
  );
}

// MAX_LINES is as much of a step as is drawn, as the computer's walk unfolds.
const MAX_LINES = 400;

// StepLines are the step's own lines out of the branch's change, those deleted
// among them too.
function StepLines({ t, step, changes }) {
  const [fd, setFd] = useState(null);
  const [error, setError] = useState("");
  const [, redraw] = useState(0);
  const rev = changes && commitRev(changes.slice(0, changes.indexOf("...")), t.branch, null, null);
  useEffect(() => {
    if (!rev) return;
    let live = true;
    setFd(null);
    api.diffFiles({ kind: "custom", rev }, [step.file]).then(
      (got) => live && (got[step.file]?.fd ? setFd(got[step.file].fd) : setError(got[step.file]?.error || "")),
      (e) => live && setError(e.message),
    );
    return () => {
      live = false;
    };
  }, [rev, step.file]);
  useEffect(() => {
    if (fd?.lang) ensureLanguage(fd.lang, () => redraw((n) => n + 1));
  }, [fd?.lang]);
  const rowsOf = () => {
    const all = flatten(fd.ops || []);
    const end = Math.max(step.start, step.end || step.start);
    let i = all.findIndex((l) => l.n >= 0 && l.n + 1 >= step.start);
    if (i < 0) return [];
    while (i > 0 && all[i - 1].t === "d") i--;
    const out = [];
    for (; i < all.length && !(all[i].n >= 0 && all[i].n + 1 > end) && out.length < MAX_LINES; i++) out.push(all[i]);
    return out;
  };
  if (error) return <div className="board-error">{error}</div>;
  if (!fd) return <div className="p-walk-code loading" />;
  const oldHtml = highlightLines(step.file + " old", fd.oldLines || [], fd.lang);
  const newHtml = highlightLines(step.file + " new", fd.newLines || [], fd.lang);
  return (
    <div className="p-walk-code">
      {rowsOf().map((l, k) => (
        <div key={k} className={cx("p-walk-line", l.t === "d" && "del", l.t === "i" && "add")}>
          <span className="p-walk-n">{l.t === "d" ? l.o + 1 : l.n + 1}</span>
          <span className="p-walk-text" dangerouslySetInnerHTML={{ __html: (l.t === "d" ? oldHtml[l.o] : newHtml[l.n]) || " " }} />
        </div>
      ))}
    </div>
  );
}

function ago(iso) {
  const mins = Math.round((Date.now() - new Date(iso)) / 60000);
  if (mins < 60) return `${Math.max(1, mins)}m`;
  if (mins < 1440) return `${Math.round(mins / 60)}h`;
  return `${Math.round(mins / 1440)}d`;
}
