import { createContext, Fragment, useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import { api } from "./api.js";
import { applyFileFilters, chase, cx, isMac, isTyping, laidOut, listFilter, relTime, useElementWidth, usePersisted, yOf } from "./util.js";
import { quickQuestion, useQuickAnswer } from "./quickAnswer.js";
import { NO_FILTER, PathFilterPanel } from "./PathFilter.jsx";

const altKey = isMac ? "⌥" : "Alt";
import FileDiff from "./FileDiff.jsx";
import { flatten } from "./hunks.js";
import { usePref } from "./prefs.js";
import { useLookedAt } from "./looked.js";
import { Modal, OFF_ON, Setting } from "./Overlays.jsx";
import { MarkdownDocument, MarkdownPreview } from "./Preview.jsx";
import { ModelPicker, Picker, prettyModel, useModelMenu } from "./Picker.jsx";
import { filesIn, readImage, Shown } from "./Agent.jsx";
import { IconArchive, IconAsk, IconBack, IconBranch, IconCheck, IconDiff, IconChevron, IconChevronDown, IconFilter, IconLayers, IconLock, IconOpenOut, IconPanelFold, IconPanelOpen, IconPlus, IconSearch, IconTask, IconTaskDone, IconTrash, IconUndo, IconX, IconEdit } from "./icons.jsx";

// The board: a repository's tickets, each taken from a rough request through
// scope, plan, build and review to a merged pull request, with an agent at
// each stage that the reader can talk to at any time.

export const STAGES = [
  ["inbox", "Inbox"],
  ["scope", "Scope"],
  ["plan", "Plan"],
  ["build", "Build"],
  ["review", "Your review"],
  ["merged", "Merged"],
];
export const LABEL = Object.fromEntries(STAGES);
const INDEX = Object.fromEntries(STAGES.map(([k], i) => [k, i]));
const STARTS = [
  ["inbox", "Inbox", "Waits there until you move it."],
  ["scope", "Scope", "An agent starts turning it into a full ticket right away."],
  ["plan", "Plan", "Skips scoping: the description is the ticket, and a planner starts from it."],
  ["build", "Build", "Skips scoping and planning: the description is the plan, and a builder starts from it."],
];
const BUILTIN_REVIEWS = [
  { key: "correctness", name: "Correctness", on: true },
  { key: "quality", name: "Code quality", on: true },
  { key: "tests", name: "Test value", on: true },
];
const TEMPLATES = { ...Object.fromEntries(BUILTIN_REVIEWS.map((r) => [r.key, r.name])), risk: "Risk", main: "Trunk", new: "Since last review" };
const NO_REVIEWS = [];

// useReviews is the reviews a round can run here: the built-in ones, then the
// repository's own from Settings, as the server takes them.
export function useReviews() {
  const [own, setOwn] = usePref("repo", "board:reviews", NO_REVIEWS);
  const all = useMemo(() => [...BUILTIN_REVIEWS, ...own.filter((r) => r.name?.trim() && r.prompt?.trim())], [own]);
  return [all, own, setOwn];
}

// useReviewName names a reviewer's focus; one deleted since keeps its key.
export function useReviewName() {
  const [all] = useReviews();
  return useCallback((k) => all.find((r) => r.key === k)?.name || TEMPLATES[k] || k, [all]);
}
const PHASE = { review: "reviewing", fix: "fixing", recheck: "rechecking", guide: "updating your walkthrough", done: "done" };
const POLL_MS = 2500;
const NO_BOARD = { tickets: [], drives: true, templates: [] };

// useBoard is the board, read again while shown: what its agents are doing
// changes with no file changing.
export function useBoard(active) {
  const [board, setBoard] = useState(NO_BOARD);
  const [error, setError] = useState("");
  const load = useCallback(
    () =>
      api.board().then(
        (b) => {
          setBoard({ ...b, tickets: b.tickets || [] });
          setError("");
        },
        (e) => setError(e.message),
      ),
    [],
  );
  useEffect(() => {
    if (!active) return;
    load();
    const t = setInterval(() => document.visibilityState === "visible" && load(), POLL_MS);
    return () => clearInterval(t);
  }, [active, load]);
  return [board, load, error];
}

// short is the state beside its glyph where room is tight, the glyph saying
// what text spells out.
const waitsFor = (t) => ({ kind: "blocked", text: `Waits for ${t.blocked.join(", ")}`, short: t.blocked.join(", ") });
const waitsOn = (kids, noun, done) => {
  const n = kids.filter((k) => k.stage === "merged").length;
  return { kind: "split", text: `Waits for ${kids.length} ${noun} · ${n} ${done}`, short: `${n}/${kids.length}`, kids, sliced: noun === "slices" };
};

// cardState is the one line a card says of where its ticket is, and whether
// that waits on the reader.
export function cardState(t, byId) {
  if (t.task) {
    if (t.stage === "merged") return { kind: "idle", text: "Done" };
    const n = daysLeft(t);
    if (n !== null && n <= 1 && !t.archived) return { kind: "needs", text: dueText(n) };
    if (t.blocked?.length) return waitsFor(t);
    return t.doing ? { kind: "idle", text: "Doing" } : null;
  }
  // Merged, what's left for the reader is its follow-ups, filed or dismissed.
  if (t.stage === "merged") {
    const n = t.suggestions?.length || 0;
    if (n) return { kind: "needs", text: `${n} suggested follow-up${n === 1 ? "" : "s"} to decide` };
    return t.nothing ? { kind: "idle", text: "No change" } : null;
  }
  if (t.moving) return { kind: "working", text: `Moving to ${LABEL[t.stage]}` };
  if (t.problem) return { kind: "problem", text: t.problem.split("\n")[0] };
  // A split ticket's scoper still answers its parts' questions, with the reader.
  if (t.asking) return { kind: "needs", text: "Waiting on your answer" };
  if (t.nothing) return { kind: "needs", text: `Nothing to do, says the ${ROLE_NAME[t.nothing.by]?.toLowerCase() || t.nothing.by}` };
  if (t.split) {
    const kids = (t.children || []).map((id) => byId[id]).filter(Boolean);
    return waitsOn(kids, "parts", "merged");
  }
  // Built slice by slice: how far, until its own builder brings them together.
  if (t.sliced && t.stage === "build" && !t.sessions?.builder) {
    const kids = (t.children || []).map((id) => byId[id]).filter((k) => k?.slice);
    return waitsOn(kids, "slices", "in");
  }
  // What it handed over waits on the reader again once it stops: a question
  // answered leaves it as it was, and a change hands it over anew.
  if (t.ready && t.working) return { kind: "working", text: "Working on your message" };
  // Approving it now would start the next agent without what it waits for.
  if (t.ready && t.blocked?.length) return { kind: "blocked", text: `${t.stage === "scope" ? "Ticket" : "Plan"} ready · waits for ${t.blocked.join(", ")}` };
  if (t.ready && t.stage === "scope" && t.children?.length) return { kind: "needs", text: `Split into ${t.children.length} parts, ready to approve` };
  if (t.ready) return { kind: "needs", text: t.stage === "scope" ? "Ticket ready to approve" : "Plan ready to approve" };
  if (t.blocked?.length) return waitsFor(t);
  if (t.stage === "inbox") return null;
  if (t.stage === "review" && t.merging && t.mergesAfter) return { kind: "ci", text: `Queued · merges after ${t.mergesAfter}` };
  if (t.stage === "review") return t.merging ? { kind: "ci", text: "Merges when CI passes" } : { kind: "needs", text: "Ready for your review" };
  if (t.stage === "plan" && t.question) return { kind: t.working ? "working" : "idle", text: "The planner has the builder's question" };
  if (t.slice && t.question) return { kind: "idle", text: `${t.parent}'s planner has the builder's question` };
  if (t.scopeQuestion) {
    // A part waits in Plan while its parent's scoper answers.
    const lent = t.stage !== "scope";
    const on = lent ? byId[t.parent]?.owner === "scope" && byId[t.parent]?.working : t.working;
    const who = lent ? `${t.parent}'s scoper` : "The scoper";
    return { kind: on ? "working" : "idle", text: `${who} ${on ? "is answering" : "has"} the planner's question` };
  }
  if (reviewing(t)) {
    const r = t.rounds[t.rounds.length - 1];
    const what = r.kind === "main" ? "Checking what the trunk brought in ·" : r.kind === "new" ? "Reviewing what changed since the last review ·" : `Agent review · round ${t.rounds.length}`;
    return { kind: t.working ? "working" : "idle", text: `${what} ${PHASE[r.phase] || r.phase}` };
  }
  // The builder resolving conflicts with the trunk, before that check.
  if (t.catchUp?.conflicts && t.stage === "build") return { kind: t.working ? "working" : "idle", text: "Resolving conflicts with the trunk" };
  return { kind: t.working ? "working" : "idle", text: t.status || (t.working ? "Working" : "Idle") };
}

// NEEDS are what a ticket can wait on the reader for, in the order the
// sidebar lists them.
const NEEDS = [
  ["problem", "Something went wrong"],
  ["answer", "Answer a question"],
  ["due", "Due"],
  ["approve", "Approve"],
  ["review", "Review code"],
  ["decide", "Decide"],
];

// DUE_SOON is how many days ahead a due day moves its ticket up the Inbox.
const DUE_SOON = 3;

// daysLeft is how many days a ticket has until it is due, by the reader's
// calendar: 0 today, below it overdue; null with no due day.
export function daysLeft(t) {
  if (!t.due) return null;
  const [y, m, d] = t.due.split("-").map(Number);
  const now = new Date();
  return Math.round((new Date(y, m - 1, d) - new Date(now.getFullYear(), now.getMonth(), now.getDate())) / 86400000);
}

export function dueText(n) {
  if (n < 0) return `Overdue ${-n}d`;
  if (n === 0) return "Due today";
  if (n === 1) return "Due tomorrow";
  return `Due in ${n}d`;
}

// openTask is a task not yet done, which a due day concerns.
const openTask = (t) => t.task && t.stage !== "merged" && !t.archived;

// needOf is what the ticket waits on the reader for, one of NEEDS, given its
// card's state; "" when it doesn't.
export function needOf(t, s) {
  if (!needsYou(s) || t.archived) return "";
  if (s.kind === "problem") return "problem";
  if (t.asking) return "answer";
  if (t.task) return "due";
  if (t.ready && (t.stage === "scope" || t.stage === "plan")) return "approve";
  if (t.stage === "review") return "review";
  return "decide";
}

// waitingSince is when the ticket began to wait on the reader: handed over,
// or come to their review; what it has waited for since, its age.
export const waitingSince = (t) => (t.ready && t.readyAt) || (t.stage === "review" && t.stageAt) || t.stageAt || t.updatedAt;

// worktreeAt is the ticket's worktree as a path from the repository's root,
// "" before it has one.
export const worktreeAt = (t) => (t.worktree ? t.worktree.slice(t.worktree.lastIndexOf("/.dv/") + 1) + "/" : "");

// earlyMove is what to ask before a ticket moves on ahead of what it waits
// for, out of the Inbox or approved past it; "" when it doesn't wait.
export function earlyMove(t, stage) {
  if (!t.blocked?.length || INDEX[stage] <= INDEX[t.stage]) return "";
  const waits = `${t.id} waits for ${t.blocked.join(", ")}, which isn't merged.`;
  if (t.task) return `${waits}\n\nMark it done anyway?`;
  if (t.stage === "inbox") return `${waits} Started now, its worktree is cut from trunk without those changes, and its agents are told so.\n\nStart it anyway?`;
  if (stage === "merged") return `${waits} Merged now, it lands on the trunk before them.\n\nMerge it anyway?`;
  const agent = ROLE_NAME[MOVE_STARTS[stage]]?.toLowerCase() || "agent";
  return `${waits} Its ${agent} starts now on a worktree cut from trunk without those changes, and is told so.\n\nGo on anyway?`;
}

// reviewing is the built work under agent review, which is part of Build.
const reviewing = (t) => t.stage === "build" && !!t.rounds?.length && t.rounds[t.rounds.length - 1].phase !== "done";

// createTicket files a ticket with its images, and only then starts it, so
// its first agent has them.
export async function createTicket({ stage, images = [], pick, ...t }) {
  const made = await api.addTicket({ ...t, stage: "inbox" });
  for (const img of images) await api.addTicketImage(made.id, { mediaType: img.mediaType, data: img.data });
  if (pick) await api.patchTicket(made.id, { pick });
  if (stage !== "inbox") await api.moveTicket(made.id, stage);
  return made;
}

// readImages is what a paste or drop carries that a ticket can hold.
async function readImages(files) {
  const out = [];
  for (const f of files) if (f.type.startsWith("image/")) out.push(await readImage(f));
  return out;
}

const pasted = (e) => filesIn(e.clipboardData).filter((f) => f.type.startsWith("image/"));
const dropped = (e) => [...(e.dataTransfer?.files || [])].filter((f) => f.type.startsWith("image/"));

function Thumbs({ images, onRemove }) {
  if (!images.length) return null;
  return (
    <div className="board-thumbs">
      {images.map((img) => (
        <span key={img.key} className="board-thumb">
          <a href={img.url} target="_blank" rel="noreferrer">
            <img src={img.url} alt="" />
          </a>
          {onRemove && (
            <button title="Take this image off" onClick={() => onRemove(img)}>
              ×
            </button>
          )}
        </span>
      ))}
    </div>
  );
}

// TicketImages are a ticket's pictures, with room for more: pasted anywhere
// in the ticket's documents, or dropped on them.
function TicketImages({ t, drives, act }) {
  const images = (t.images || []).map((name) => ({ key: name, name, url: api.ticketImageURL(t.id, name) }));
  // Pasting or dropping works anywhere in the ticket; it is said only where the reader writes, the Inbox.
  const hint = drives && t.stage === "inbox" && !t.archived;
  if (!images.length && !hint) return null;
  return (
    <>
      <h4>Images</h4>
      <Thumbs images={images} onRemove={drives ? (img) => act(api.deleteTicketImage(t.id, img.name)) : null} />
      {hint && <p className="board-muted">Paste a screenshot, or drop an image here.</p>}
    </>
  );
}

export const needsYou = (s) => s?.kind === "needs" || s?.kind === "problem";

// allLabels is every label on the board, by how many tickets carry it. Tickets
// saved before labels ignored case may spell one two ways; the first met shows.
export const allLabels = (tickets) => labelCounts(tickets).map(([l]) => l);

function labelCounts(tickets) {
  const count = new Map();
  const spelled = new Map();
  for (const t of tickets)
    for (const l of t.labels || []) {
      const k = l.toLowerCase();
      if (!spelled.has(k)) spelled.set(k, l);
      count.set(k, (count.get(k) || 0) + 1);
    }
  return [...count.keys()].sort((a, b) => count.get(b) - count.get(a) || a.localeCompare(b)).map((k) => [spelled.get(k), count.get(k)]);
}

export const hasLabel = (t, l) => !!t.labels?.some((x) => x.toLowerCase() === l.toLowerCase());

export const toggleLabel = (list, l) => (list.some((x) => x.toLowerCase() === l.toLowerCase()) ? list.filter((x) => x.toLowerCase() !== l.toLowerCase()) : [...list, l]);

// onPick, given, makes each label a way to filter the board by it; a tag
// shows first, as a label does, but filters nothing.
export function Labels({ labels, tag, picked = [], onPick }) {
  if (!labels?.length && !tag) return null;
  return (
    <div className="board-labels">
      {tag && <span className="board-label">{tag}</span>}
      {(labels || []).map((l) =>
        onPick ? (
          <button
            key={l}
            className={cx("board-label", picked.some((x) => x.toLowerCase() === l.toLowerCase()) && "on")}
            title={`Only tickets labelled ${l}`}
            onClick={(e) => (e.stopPropagation(), onPick(l))}
          >
            {l}
          </button>
        ) : (
          <span key={l} className="board-label">
            {l}
          </span>
        ),
      )}
    </div>
  );
}

const INLINE_LABELS = 5;

// LabelFilter is the board's filter by label: the labels most used on open
// tickets as chips, every label in a menu that narrows as you type, and a
// label picked kept as a chip wherever it ranks. Labels only merged or
// archived tickets carry are in the menu alone, the archived ones only while
// those show. children lead the row.
export function LabelFilter({ tickets, archived, value, onChange, children }) {
  const { top, all } = useMemo(() => {
    const seen = tickets.filter((t) => !t.proposed && (archived || !t.archived));
    return {
      top: allLabels(seen.filter((t) => !t.archived && t.stage !== "merged")).slice(0, INLINE_LABELS),
      all: labelCounts(seen),
    };
  }, [tickets, archived]);
  const lower = (list) => list.map((l) => l.toLowerCase());
  const chips = [...top, ...value.filter((l) => !lower(top).includes(l.toLowerCase()))];
  const more = all.filter(([l]) => !lower(chips).includes(l.toLowerCase())).length;
  if (!all.length && !value.length && !children) return null;
  const toggle = (l) => onChange(toggleLabel(value, l));
  return (
    <div className="board-chips">
      {children}
      {chips.map((l) => (
        <button key={l} className={cx("board-chip", "small", lower(value).includes(l.toLowerCase()) && "on")} onClick={() => toggle(l)} title={`Only tickets labelled ${l}`}>
          {l}
        </button>
      ))}
      {more > 0 && (
        <Picker
          button="board-chip small"
          label={`${more} more`}
          title="Every label on the board"
          choices={all.map(([l, n]) => ({ id: l, label: l, tag: String(n) }))}
          value={all.map(([l]) => l).filter((l) => lower(value).includes(l.toLowerCase()))}
          multi
          down
          search="Find a label"
          onPick={toggle}
        />
      )}
    </div>
  );
}

// LabelEditor is a ticket's labels, each with a way off, and a box for one more
// that offers the board's others.
export function LabelEditor({ labels: given, known = [], onChange }) {
  const labels = given || [];
  const [text, setText] = useState("");
  const add = () => {
    const typed = text.trim();
    const l = known.find((x) => x.toLowerCase() === typed.toLowerCase()) ?? typed;
    setText("");
    if (l && !hasLabel({ labels }, l)) onChange([...labels, l]);
  };
  return (
    <div className="board-labels edit">
      {labels.map((l) => (
        <span key={l} className="board-label">
          {l}
          <button title={`Take ${l} off`} onClick={() => onChange(labels.filter((x) => x !== l))}>
            ×
          </button>
        </span>
      ))}
      <input
        list="board-label-list"
        value={text}
        placeholder={labels.length ? "+" : "Add a label"}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => (e.key === "Enter" || e.key === ",") && (e.preventDefault(), add())}
        onBlur={add}
      />
      <datalist id="board-label-list">
        {known
          .filter((l) => !hasLabel({ labels }, l))
          .map((l) => (
            <option key={l} value={l} />
          ))}
      </datalist>
    </div>
  );
}

// NEED_GLYPH tells apart, without reading, what a ticket waits on the reader
// for: an agent stopped on a question, code to review, a document to approve.
const NEED_GLYPH = { answer: IconAsk, review: IconDiff, approve: IconCheck };

export function StateGlyph({ kind, need, sliced }) {
  const Need = kind === "needs" && NEED_GLYPH[need];
  if (Need) return <Need size={12} className="board-need-glyph" />;
  if (kind === "working") return <span className="board-spin" />;
  if (kind === "ci") return <span className="board-spin ci" />;
  if (kind === "blocked") return <IconLock size={11} />;
  if (kind === "split") return sliced ? <IconLayers size={11} /> : <IconBranch size={11} />;
  return <span className={cx("board-dot", kind)} />;
}

export function PRBadge({ t }) {
  if (!t.pr) return null;
  const state = t.stage === "merged" ? "merged" : t.ci;
  const said = { passing: "CI passed", failing: "CI failed", pending: "CI running", merged: "Merged" }[state] || "No CI checks";
  const Tag = t.prURL ? "a" : "span";
  return (
    <Tag
      className={cx("board-pr", state)}
      href={t.prURL || undefined}
      target="_blank"
      rel="noopener noreferrer"
      title={t.prURL ? `${said} · open #${t.pr} on GitHub` : said}
      // On a card, the link and not the card.
      onClick={(e) => e.stopPropagation()}
    >
      {state === "passing" && <IconCheck size={10} />}
      {state === "failing" && <span className="board-pr-x">✕</span>}
      {state === "pending" && <span className="board-dot ci" />}#{t.pr}
    </Tag>
  );
}

// isQuiet is a card nothing can be done with yet: it waits for other tickets,
// or for its parts.
export const isQuiet = (s) => s?.kind === "blocked" || s?.kind === "split";

// The priorities the reader gives tickets, highest first; "" is normal.
export const PRIORITIES = [
  ["urgent", "Urgent"],
  ["high", "High"],
  ["", "Normal"],
  ["low", "Low"],
];
const RANK = Object.fromEntries(PRIORITIES.map(([k], i) => [k, i]));
export const byPriority = (a, b) => RANK[a.priority || ""] - RANK[b.priority || ""];

// PriorityIcon draws a priority as a scale of chevrons: three up for
// urgent, two for high, one down for low; normal has none.
// Normal draws an empty square, so a list of them lines up.
export function PriorityIcon({ p, size = 12 }) {
  const d = {
    urgent: "M4.5 5.5L8 2l3.5 3.5M4.5 9.5L8 6l3.5 3.5M4.5 13.5L8 10l3.5 3.5",
    high: "M4 8.5L8 4.5l4 4M4 12.5l4-4 4 4",
    low: "M4 6.5l4 4 4-4",
  }[p];
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden="true">
      {d && <path d={d} fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />}
    </svg>
  );
}

// PriorityMark is a ticket's priority on its card, its icon alone; normal shows nothing.
export const PriorityMark = ({ p }) =>
  p ? (
    <span className={cx("board-prio", p)} title={`${PRIORITIES.find(([k]) => k === p)?.[1]} priority`} aria-label={`${p} priority`}>
      <PriorityIcon p={p} size={14} />
    </span>
  ) : null;

// DuePick is a task's due day, picked from the system's calendar.
function DuePick({ t, drives, act }) {
  const ref = useRef(null);
  const n = daysLeft(t);
  const label = t.due ? `Due ${new Date(`${t.due}T12:00`).toLocaleDateString(undefined, { month: "short", day: "numeric" })}${openTask(t) ? ` · ${dueText(n).replace(/^Due /, "")}` : ""}` : "Due day";
  return (
    <span className="board-due-pick">
      <button className={cx("mini", openTask(t) && n !== null && n <= 1 && "near")} disabled={!drives} title={drives ? "When it's due: you're told the day before" : undefined} onClick={() => ref.current?.showPicker?.()}>
        {label}
      </button>
      <input ref={ref} type="date" tabIndex={-1} aria-hidden="true" value={t.due || ""} onChange={(e) => act(api.patchTicket(t.id, { due: e.target.value }))} />
      {drives && t.due && (
        <button className="ghost board-related-x" title="No due day" onClick={() => act(api.patchTicket(t.id, { due: "" }))}>
          <IconX size={10} />
        </button>
      )}
    </span>
  );
}

// PriorityPick changes a ticket's priority, at any stage.
function PriorityPick({ t, act }) {
  const p = t.priority || "";
  return (
    <Picker
      button={cx("mini", "board-prio-pick", p)}
      label={
        <span className="board-prio-label">
          <PriorityIcon p={p} />
          {p ? `${PRIORITIES.find(([k]) => k === p)[1]} priority` : "Priority"}
        </span>
      }
      title="How soon it matters: it orders the board, and the agents don't see it"
      choices={PRIORITIES.map(([id, label]) => ({
        id,
        label: (
          <span className={cx("board-prio-label", id)}>
            <PriorityIcon p={id} />
            {label}
          </span>
        ),
      }))}
      value={p}
      down
      onPick={(priority) => act(api.patchTicket(t.id, { priority }))}
    />
  );
}

const MERGES = [
  [false, "Waits for you", "Comes to your review once its agent review is done, as usual"],
  [true, "Merges itself", "Once its agent review is clean, its pull request opens and merges when CI passes. Sending it back from your review turns this off"],
];

// MergePick is whether the ticket merges once its agent review is clean, or
// waits for the reader. A slice merges into its parent's branch, so has none.
function MergePick({ t, act }) {
  if (t.slice > 0) return null;
  const on = !!t.autoMerge;
  return (
    <Picker
      button={cx("mini", "board-merge-pick", on && "on")}
      label={MERGES[on ? 1 : 0][1]}
      title={on ? MERGES[1][2] : "Whether it waits for your review or merges once its agent review is clean"}
      choices={MERGES.map(([id, label, description]) => ({ id, label, description }))}
      value={on}
      down
      onPick={(autoMerge) => act(api.patchTicket(t.id, { autoMerge }))}
    />
  );
}

const MINUTE = 60_000;

// spanOf is the time since iso, as a card has room for (3h) or in words (3 hours).
function spanOf(iso, words) {
  const mins = Math.max(0, (Date.now() - new Date(iso).getTime()) / MINUTE);
  const [n, unit] =
    mins < 1 ? [0, "minute"] : mins < 60 ? [mins, "minute"] : mins < 24 * 60 ? [mins / 60, "hour"] : mins < 14 * 24 * 60 ? [mins / 1440, "day"] : [mins / 10080, "week"];
  const whole = Math.floor(n);
  if (!words) return whole ? `${whole}${unit[0]}` : "now";
  return whole ? `${whole} ${unit}${whole === 1 ? "" : "s"}` : "under a minute";
}

const stampOf = (iso) => new Date(iso).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

// TaskMark tells a task from a ticket: a clipboard, the accent's while it is
// under way, ticked once done.
export function TaskMark({ t }) {
  const done = t.stage === "merged";
  const Icon = done ? IconTaskDone : IconTask;
  return (
    <span className={cx("board-task-mark", done && "done", t.doing && "doing")} title={done ? "A task, done" : t.doing ? "A task, under way" : "A task, done by hand"}>
      <Icon size={12} />
    </span>
  );
}

// CheckCount is how far through its checklist a task is.
function CheckCount({ t }) {
  const done = t.checklist.filter((c) => c.done).length;
  return (
    <span className={cx("board-check-count", done === t.checklist.length && "all")} title={`${done} of ${t.checklist.length} steps done`}>
      {done}/{t.checklist.length}
    </span>
  );
}

// DueMark is when an open task is due, louder as the day nears.
export function DueMark({ t }) {
  const n = daysLeft(t);
  if (n === null) return null;
  return (
    <span className={cx("board-due", n <= 1 && "near", n < 0 && "over")} title={`Due ${t.due}`}>
      {n < 0 ? `${-n}d over` : n === 0 ? "today" : n === 1 ? "tomorrow" : `in ${n}d`}
    </span>
  );
}

// StageAge is how long the ticket has been in its stage, the clock restarting
// whenever it moves; when its work began is in the tooltip. Tickets from
// before the board kept it show none.
export function StageAge({ t }) {
  if (!t.stageAt) return null;
  let title;
  if (t.stage === "merged") title = `${t.task ? "Done" : "Merged"} ${spanOf(t.stageAt, true)} ago, on ${stampOf(t.stageAt)}`;
  else if (t.stage === "inbox") title = `In the Inbox for ${spanOf(t.stageAt, true)}, since ${stampOf(t.stageAt)}`;
  else {
    title = `In ${LABEL[t.stage]} for ${spanOf(t.stageAt, true)}, since ${stampOf(t.stageAt)}`;
    if (t.startedAt) title += ` · work began ${spanOf(t.startedAt, true)} ago`;
  }
  return (
    <span className="board-age" title={title}>
      {spanOf(t.stageAt)}
    </span>
  );
}

// WaitAge is how long the ticket has waited on the reader.
export function WaitAge({ t }) {
  const at = waitingSince(t);
  if (!at) return null;
  return (
    <span className="board-age board-wait" title={`Waiting on you for ${spanOf(at, true)}, since ${stampOf(at)}`}>
      {spanOf(at)}
    </span>
  );
}

// waitingOrder puts what has waited on the reader longest first; rows are { t }.
const waitingOrder = (rows) => [...rows].sort((a, b) => (waitingSince(a.t) || "").localeCompare(waitingSince(b.t) || ""));

// Card is a ticket at work past the Inbox. grouped, it sits under its
// parent's heading, which names the parent for it.
// usePointerDrag drags a ticket by the pointer, not the browser's own drag
// and drop, whose cursor can't be styled: a press that travels a few pixels
// lifts a copy of the element to follow the pointer, a grabbing hand
// throughout, the list under it scrolling near its edges. over(el) is told
// what is under the pointer, drop() of a release, end() either way; Esc
// cancels. It returns the onPointerDown to give a draggable, with its ID.
function usePointerDrag({ start, over, drop, end }) {
  const cbs = useRef();
  cbs.current = { start, over, drop, end };
  return useCallback((e, id) => {
    if (e.button !== 0 || e.pointerType === "touch" || e.target.closest("button, a, input, textarea, select, [contenteditable]")) return;
    const el = e.currentTarget;
    const x0 = e.clientX;
    const y0 = e.clientY;
    let ghost = null;
    let at = null;
    let frame = 0;
    const under = () => document.elementFromPoint(at.x, at.y);
    // Near a scrolling list's top or bottom, it scrolls, faster the nearer.
    const scroll = () => {
      frame = 0;
      let s = under();
      while (s && !(s.scrollHeight > s.clientHeight && /auto|scroll/.test(getComputedStyle(s).overflowY))) s = s.parentElement;
      if (!s) return;
      const r = s.getBoundingClientRect();
      const edge = 48;
      const by = at.y < r.top + edge ? at.y - r.top - edge : at.y > r.bottom - edge ? at.y - r.bottom + edge : 0;
      if (!by) return;
      s.scrollTop += by / 4;
      cbs.current.over(under());
      frame = requestAnimationFrame(scroll);
    };
    const onMove = (ev) => {
      if (!ghost) {
        if (Math.hypot(ev.clientX - x0, ev.clientY - y0) < 5) return;
        const r = el.getBoundingClientRect();
        ghost = el.cloneNode(true);
        ghost.classList.add("board-ghost");
        Object.assign(ghost.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px` });
        document.body.append(ghost);
        document.body.classList.add("board-grabbing");
        window.getSelection()?.removeAllRanges();
        cbs.current.start(id);
      }
      ghost.style.transform = `translate(${ev.clientX - x0}px, ${ev.clientY - y0}px) rotate(1deg)`;
      at = { x: ev.clientX, y: ev.clientY };
      cbs.current.over(under());
      if (!frame) frame = requestAnimationFrame(scroll);
    };
    const finish = (dropped) => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("keydown", onKey, true);
      cancelAnimationFrame(frame);
      if (!ghost) return;
      ghost.remove();
      document.body.classList.remove("board-grabbing");
      if (dropped) {
        // The release would click what it ends on: a drop isn't an open.
        const eat = (c) => c.stopPropagation();
        window.addEventListener("click", eat, true);
        setTimeout(() => window.removeEventListener("click", eat, true));
        cbs.current.drop();
      }
      cbs.current.end();
    };
    const onUp = () => finish(true);
    const onCancel = () => finish(false);
    const onKey = (ev) => {
      if (ev.key !== "Escape" || !ghost) return;
      ev.preventDefault();
      ev.stopPropagation();
      finish(false);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("keydown", onKey, true);
  }, []);
}

// ShowFollowUps narrows the board to one ticket's follow-ups, by its ID.
const ShowFollowUps = createContext(null);

// FromLink is a follow-up's "from X", which shows X's other follow-ups.
function FromLink({ t, byId }) {
  const show = useContext(ShowFollowUps);
  const title = `A follow-up of ${t.from}: ${byId[t.from]?.title || ""}`;
  if (!show)
    return (
      <span className="board-from" title={title}>
        from {t.from}
      </span>
    );
  return (
    <button
      className="board-from"
      title={`${title}. Click to show only its follow-ups`}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation();
        show(t.from);
      }}
    >
      from {t.from}
    </button>
  );
}

function Card({ t, byId, onOpen, dragging, onDrag, grouped }) {
  const s = cardState(t, byId);
  const quiet = isQuiet(s);
  const needs = needsYou(s) && !t.archived;
  const done = t.stage === "merged" || t.archived;
  const open = () => onOpen(t.id);
  return (
    <div
      className={cx("board-card", needs && "needs", quiet && "quiet", t.priority === "low" && "low", done && "done", dragging && "dragging")}
      role="button"
      tabIndex={0}
      onPointerDown={t.moving ? undefined : (e) => onDrag(e, t.id)}
      onClick={open}
      onKeyDown={(e) => e.target === e.currentTarget && (e.key === "Enter" || e.key === " ") && (e.preventDefault(), open())}
    >
      <div className="board-card-top">
        <span className="board-id">{t.id}</span>
        {t.task && <TaskMark t={t} />}
        {t.from && <FromLink t={t} byId={byId} />}
        {t.parent && !grouped && (
          <span className="board-from" title={byId[t.parent]?.title}>
            {t.slice ? `slice ${t.slice} of` : "part of"} {t.parent}
          </span>
        )}
        {t.slice > 0 && grouped && <span className="board-card-tag">slice {t.slice}</span>}
        <PriorityMark p={t.priority} />
        {t.autoMerge && !done && (
          <span className="board-card-tag" title="Merges once its agent review is clean and CI passes">
            Merges itself
          </span>
        )}
        {t.images?.length > 0 && (
          <span className="board-imgs" title={`${t.images.length} image${t.images.length === 1 ? "" : "s"}`}>
            <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
              <rect x="2" y="3" width="12" height="10" rx="1.5" />
              <path d="M2.5 11.5l3.5-3.5 3 3 2-2 2.5 2.5" />
            </svg>
            {t.images.length}
          </span>
        )}
        <PRBadge t={t} />
        <span className="board-card-age">{needs ? <WaitAge t={t} /> : <StageAge t={t} />}</span>
      </div>
      <div className="board-card-title">{t.title}</div>
      {(t.labels?.length > 0 || t.archived) && <div className="board-card-labels">{[t.archived && "Archived", ...(t.labels || [])].filter(Boolean).join(" · ")}</div>}
      {s && !t.archived && (
        <div className={cx("board-state", s.kind)} title={s.short && s.text}>
          <StateGlyph kind={s.kind} need={needOf(t, s)} sliced={s.sliced} />
          <span className="board-state-text">{s.short || s.text}</span>
          {s.kids && (
            <span className="board-bar">
              {s.kids.map((k) => (
                <i
                  key={k.id}
                  className={k.stage === "merged" ? "fin" : (k.slice ? !k.blocked?.length : INDEX[k.stage] > INDEX.plan) ? "mid" : ""}
                  title={`${k.id} · ${k.slice ? `slice ${k.slice}: ${k.title}` : LABEL[k.stage]}`}
                />
              ))}
            </span>
          )}
        </div>
      )}
      {t.question && (t.stage === "plan" || t.slice) && <div className="board-notice">Build paused</div>}
      {t.scopeQuestion && <div className="board-notice">Plan paused</div>}
    </div>
  );
}

// BoardSideList is the sidebar in Board mode: what waits on the reader, then
// what its agents are working on.
export function BoardSideList({ board, openId, onOpen, requests }) {
  const byId = useMemo(() => Object.fromEntries(board.tickets.map((t) => [t.id, t])), [board.tickets]);
  const sideRef = useRef(null);
  const roomy = useElementWidth(sideRef) >= SIDE_ANSWER_PX;
  const rows = board.tickets
    .filter((t) => !t.archived && !t.proposed)
    .map((t) => {
      const s = cardState(t, byId);
      return { t, s, need: needOf(t, s) };
    })
    .filter(({ s }) => s && s.kind !== "split" && s.kind !== "blocked");
  const needs = waitingOrder(rows.filter(({ s }) => needsYou(s)));
  const working = rows.filter(({ s }) => !needsYou(s) && (s.kind === "working" || s.kind === "ci"));
  const row = ({ t, s, need }, waited) => {
    const req = roomy && need === "answer" && requests?.find((r) => r.session === t.askingSession);
    const button = (
      <button key={t.id} className={cx("board-side-row", openId === t.id && "on")} onClick={() => onOpen(t.id)}>
        <span className="board-side-title">
          <span className="board-id">{t.id}</span> {t.title}
        </span>
        <span className={cx("board-state", s.kind)}>
          <StateGlyph kind={s.kind} need={need} />
          <span className="board-state-text">{s.text}</span>
          {waited && <WaitAge t={t} />}
        </span>
      </button>
    );
    if (!quickQuestion(req)) return button;
    return (
      <Fragment key={t.id}>
        {button}
        <SideAnswer key={req.id} req={req} onElse={() => onOpen(t.id)} />
      </Fragment>
    );
  };
  return (
    <>
      <div className="board-side" ref={sideRef} onClick={(e) => openId && !e.target.closest(".board-side-row, .board-side-ask") && onOpen(null)}>
        {NEEDS.map(([k, label]) => {
          const list = needs.filter((r) => r.need === k);
          return (
            list.length > 0 && (
              <Fragment key={k}>
                <div className="session-group">
                  {label}
                  <span className="session-group-count">{list.length}</span>
                </div>
                {list.map((r) => row(r, true))}
              </Fragment>
            )
          );
        })}
        {working.length > 0 && (
          <div className="session-group">
            Working<span className="session-group-count">{working.length}</span>
          </div>
        )}
        {working.map((r) => row(r, false))}
        {!needs.length && !working.length && <div className="board-empty">Nothing waits on you, and no agent is working.</div>}
      </div>
    </>
  );
}

// SIDE_ANSWER_PX is how wide the sidebar's list is before its questions are
// answered in it: narrower, the options would wrap to a word a line.
const SIDE_ANSWER_PX = 340;

// SideAnswer is an agent's question under its ticket in the sidebar, picked
// with a click; anything else is said in the ticket, beside its agent.
function SideAnswer({ req, onElse }) {
  const { q, picked, sent, error, pick, undo } = useQuickAnswer(req);
  if (picked)
    return (
      <div className="board-side-ask done">
        <IconCheck size={12} />
        <span className="board-side-picked">
          {sent ? "Answered" : "Answering"}: {picked}
        </span>
        {!sent && (
          <button className="ghost" onClick={undo}>
            Undo
          </button>
        )}
      </div>
    );
  return (
    <div className="board-side-ask">
      <div className="board-side-q">{q.question}</div>
      {error && <div className="board-error">{error}</div>}
      <div className="prompt-list">
        <div className="prompt-options">
          {[...q.options.map((o) => [o.label, o.description, () => pick(o.label)]), ["Something else", "In the ticket, beside its agent", onElse]].map(([label, desc, go], i) => (
            <button key={label} className="palette-row prompt-option choice" onClick={go}>
              <span className="badge">{i < q.options.length ? i + 1 : "…"}</span>
              <span className="prompt-choice">
                <span className="label">{label}</span>
                {desc && <span className="prompt-choice-desc">{desc}</span>}
              </span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

// The stages agents work in, between the Inbox and Merged.
const WORK_STAGES = STAGES.filter(([k]) => k !== "inbox" && k !== "merged");

// columnOrder is a stage's cards: what waits on the reader, longest first,
// then the rest by priority, and what can't go on yet last.
function columnOrder(list, byId) {
  const rank = (t) => {
    const s = cardState(t, byId);
    return needsYou(s) ? 0 : isQuiet(s) ? 2 : 1;
  };
  return [...list].sort((a, b) => rank(a) - rank(b) || (rank(a) === 0 ? (waitingSince(a) || "").localeCompare(waitingSince(b) || "") : byPriority(a, b)));
}

// The stages as a board with no tickets yet tells them: who has a ticket
// there, and what happens to it.
const START_STEPS = [
  ["inbox", "You", "Filed by you or an agent, it waits here until you move it on."],
  ["scope", "Scoper", "Turns a rough request into a full ticket, and asks what it can't decide."],
  ["plan", "Planner", "Looks into it and plans it in slices; another model reviews the plan."],
  ["build", "Builder", "Builds it on a branch of its own, and reviewers check each round."],
  ["review", "You", "Read the change, comment, send it back, or approve it and open the PR."],
  ["merged", "", "Done. Kept here until it's archived."],
];

// BoardStart is the board before its first ticket: what it does, and the
// two kinds of thing it holds, N and T opening each.
function BoardStart({ active, drives, onNew }) {
  useEffect(() => {
    if (!active) return;
    const onKey = (e) => {
      if (e.metaKey || e.ctrlKey || e.altKey || isTyping(e.target) || document.querySelector(".backdrop")) return;
      const k = e.key.toLowerCase();
      if (k !== "n" && k !== "t") return;
      e.preventDefault();
      onNew(k === "t" ? "task" : "inbox");
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [active, onNew]);
  return (
    <div className="board-start">
      <div className="hub-start-head">
        <h1 className="agent-start-title">Hand work to agents</h1>
        <p>Each ticket is a change to this repository. Move one on and an agent takes each stage, hands it to the next, and stops when it needs you.</p>
      </div>
      <ol className="board-start-track">
        {START_STEPS.map(([key, who, note]) => (
          <li key={key} className={cx(who === "You" && "yours")}>
            <span className="board-start-dot" />
            <span className="board-start-stage">{LABEL[key]}</span>
            <span className="board-start-who">{who}</span>
            <span className="board-start-note">{note}</span>
          </li>
        ))}
      </ol>
      <div className="hub-ways board-start-ways">
        <button className="hub-way" onClick={() => onNew("inbox")}>
          <span className="hub-way-icon">
            <IconPlus size={15} />
          </span>
          <span className="hub-way-title">New ticket</span>
          <span className="hub-way-note">A change to the code. File it in the Inbox, or start it at Scope, Plan or Build.</span>
          <kbd>N</kbd>
        </button>
        <button className="hub-way" onClick={() => onNew("task")}>
          <span className="hub-way-icon">
            <IconTask size={15} />
          </span>
          <span className="hub-way-title">New task</span>
          <span className="hub-way-note">Something you do by hand, with a due day you're reminded of, a checklist and notes.</span>
          <kbd>T</kbd>
        </button>
      </div>
      <p className="hub-start-tip">
        {drives
          ? "Agents file tickets too: ask one in any session here to put something on the board, and it lands in the Inbox."
          : "The board's agents run in the dv of the repository's main checkout; open it there to move tickets on."}
      </p>
    </div>
  );
}

// BoardView is the Board mode: the Inbox, the stages at work and the merged
// shelf, or the ticket open in their place, which keeps them as they were.
// session(id) draws a session's conversation, to talk to its agent.
export default function BoardView({ active, board, load, loadError, openId, onOpen: setOpenId, models, session, onOpenFile, onSymbol, onOpenCode, onLooking, onView }) {
  const [adding, setAdding] = useState(false); // or the stage the new ticket starts at
  useLookedAt(active);
  const [archived, setArchived] = useState(false);
  const [search, setSearch] = useState("");
  const [labelFilter, setLabelFilter] = useState([]);
  const [prioFilter, setPrioFilter] = useState([]);
  const [hideWaiting, setHideWaiting] = usePref("repo", "board:hideWaiting", false);
  const [followOf, setFollowOf] = useState("");
  const [drag, setDrag] = useState(null);
  const [over, setOver] = useState(null);
  const [back, setBack] = useState(null); // { id, stage }
  const [error, setError] = useState("");
  const searchRef = useRef(null);
  const byId = useMemo(() => Object.fromEntries(board.tickets.map((t) => [t.id, t])), [board.tickets]);
  const live = board.tickets.filter((t) => !t.archived && !t.proposed);
  // What waits on the reader, longest first: the way from one ticket to the next.
  const queue = waitingOrder(live.map((t) => ({ t, s: cardState(t, byId) })).filter(({ s }) => needsYou(s))).map(({ t }) => t.id);
  const known = useMemo(() => allLabels(board.tickets), [board.tickets]);
  const onBoard = active && !openId;
  useEffect(() => {
    if (!onBoard) return;
    const onKey = (e) => {
      if (e.key !== "/" || isTyping(e.target) || document.querySelector(".backdrop")) return;
      e.preventDefault();
      searchRef.current?.focus();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onBoard]);

  const act = useCallback(
    (p) =>
      p.then(
        () => (setError(""), load()),
        (e) => (setError(e.message), load()),
      ),
    [load],
  );
  const [moving, setMoving] = useState({}); // the stage a ticket is on its way to, by ID
  const going = useCallback(
    (id, stage) =>
      setMoving(({ [id]: _, ...rest }) => (stage ? { ...rest, [id]: stage } : rest)),
    [],
  );
  const move = useCallback(
    (id, stage, undo) => {
      const t = byId[id];
      if (!t || (t.stage === stage && !undo)) return;
      if (undo || (INDEX[stage] < INDEX[t.stage] && stage !== "inbox")) return setBack({ id, stage });
      const early = earlyMove(t, stage);
      if (early && !confirm(early)) return;
      return start(id, stage, early);
    },
    [byId, act, going],
  );
  const start = (id, stage, early) => {
    going(id, stage);
    return act(api.moveTicket(id, stage, "", !!early)).finally(() => going(id, null));
  };
  // A card dropped where an agent starts had no picker beside it, as the
  // ticket's own buttons do: its model is asked for first.
  const [starting, setStarting] = useState(null); // { id, stage, early }
  const drop = (id, stage) => {
    const t = byId[id];
    const role = MOVE_STARTS[stage];
    if (t && role && !t.task && !t.sessions?.[role] && INDEX[stage] > INDEX[t.stage]) setStarting({ id, stage, early: earlyMove(t, stage) });
    else move(id, stage);
  };

  const q = search.trim().toLowerCase();
  // A ticket on its way shows where it's going: its move held for undo, or
  // with the server, which makes its worktree first.
  const placed = board.tickets.map((t) => (moving[t.id] && moving[t.id] !== t.stage ? { ...t, stage: moving[t.id], moving: true } : t));
  // A proposed part shows in its parent, until the split is approved.
  const shown = placed.filter(
    (t) =>
      !t.proposed &&
      (archived || !t.archived) &&
      (!followOf || t.from === followOf) &&
      (!labelFilter.length || labelFilter.some((l) => hasLabel(t, l))) &&
      (!prioFilter.length || prioFilter.includes(t.priority || "")) &&
      (!hideWaiting || !isQuiet(cardState(t, byId))) &&
      (!q || [t.id, t.title, t.request, ...(t.labels || [])].join("\n").toLowerCase().includes(q)),
  );
  // Where a drag would land, by the data-drop of what's under the pointer: a
  // stage, or within the Inbox, Up next or the rest, which an Inbox ticket is
  // ordered in and any other moves to the Inbox from.
  const dragging = useRef(null);
  const target = useRef(null);
  const inboxDrop = useRef(null);
  const onDrag = usePointerDrag({
    start: (id) => ((dragging.current = id), setDrag(id)),
    over: (el) => {
      let key = el?.closest("[data-drop]")?.dataset.drop || null;
      // A task goes nowhere an agent would take it up.
      if (byId[dragging.current]?.task && INDEX[key] > INDEX.inbox && key !== "merged") key = null;
      const within = key === "upnext" || key === "rest";
      if (within && byId[dragging.current]?.stage === "inbox") {
        inboxDrop.current?.over(key, el);
        setOver(null);
      } else {
        inboxDrop.current?.leave();
        if (within) key = "inbox";
        setOver(key);
      }
      target.current = key;
    },
    drop: () => {
      const key = target.current;
      if (key === "upnext" || key === "rest") inboxDrop.current?.drop(key, dragging.current);
      else if (key) drop(dragging.current, key);
    },
    end: () => {
      inboxDrop.current?.leave();
      dragging.current = target.current = null;
      setDrag(null);
      setOver(null);
    },
  });
  const fresh = board.version !== undefined && !board.tickets.length;
  return (
    <div className="board-pane" hidden={!active}>
      {fresh ? (
        <BoardStart active={onBoard && !adding} drives={board.drives} onNew={setAdding} />
      ) : (
      <ShowFollowUps.Provider value={setFollowOf}>
      <div className="board-main" hidden={!!openId}>
      <div className="board-bar-top">
        <label className="hub-search board-find">
          <IconSearch size={13} />
          <input ref={searchRef} value={search} onChange={(e) => setSearch(e.target.value)} onKeyDown={(e) => e.key === "Escape" && (setSearch(""), e.currentTarget.blur())} placeholder="Search tickets" />
          {!search && <kbd>/</kbd>}
        </label>
        <BoardFilter tickets={board.tickets} archived={archived} onArchived={setArchived} hideWaiting={hideWaiting} onHideWaiting={setHideWaiting} labels={labelFilter} onLabels={setLabelFilter} prios={prioFilter} onPrios={setPrioFilter} />
        {followOf && (
          <button className="board-chip small on" title={`${byId[followOf]?.title || followOf}. Take this filter off`} onClick={() => setFollowOf("")}>
            Follow-ups of {followOf}
            <IconX size={9} />
          </button>
        )}
        {!board.drives && <span className="board-note">The board's agents run in the dv of the repository's main checkout; open it there to move tickets.</span>}
        {(error || loadError) && <span className="board-error">{error || loadError}</span>}
        <span className="spacer" />
        <button className="btn" onClick={() => setAdding("inbox")}>
          <IconPlus size={13} />
          New ticket
        </button>
      </div>
      <div className="board-cols">
        <InboxColumn
          list={shown.filter((t) => t.stage === "inbox")}
          narrowed={!!followOf}
          tickets={board.tickets}
          loaded={board.version !== undefined}
          byId={byId}
          drives={board.drives}
          models={models}
          keys={onBoard}
          act={act}
          onOpen={setOpenId}
          onNew={() => setAdding("inbox")}
          drag={drag}
          onDrag={onDrag}
          dropOver={over === "inbox"}
          dropRef={inboxDrop}
          onGoing={going}
        />
        {WORK_STAGES.map(([key, label]) => {
          const list = columnOrder(
            shown.filter((t) => t.stage === key),
            byId,
          );
          // An empty stage is a rail: its width goes to the others, and it takes a drop.
          if (!list.length)
            return (
              <section key={key} data-stage={key} data-drop={key} className={cx("board-col", "bare", over === key && "drop")} title={`Nothing in ${label}: drop a ticket here to move it there`}>
                <span className="board-rail-label">{label}</span>
              </section>
            );
          return (
            <section key={key} data-stage={key} data-drop={key} className={cx("board-col", over === key && "drop")}>
              <div className="board-col-head">
                {label}
                <span className="board-col-n">{list.length}</span>
                {/* A ticket filed here starts work at once, so the + waits for a hover. */}
                {MOVE_STARTS[key] && (
                  <button className="board-col-add on-hover" title={`New ticket starting at ${label}: its agent starts on it`} onClick={() => setAdding(key)}>
                    <IconPlus size={12} />
                  </button>
                )}
              </div>
              <div className="board-col-body">
                <GroupedCards list={list} byId={byId} onOpen={setOpenId} drag={drag} onDrag={onDrag} />
              </div>
            </section>
          );
        })}
      </div>
      <MergedShelf list={shown.filter((t) => t.stage === "merged")} byId={byId} drives={board.drives} act={act} onOpen={setOpenId} dropOver={over === "merged"} />
      </div>
      </ShowFollowUps.Provider>
      )}
      {starting && byId[starting.id] && (
        <StartAt
          t={byId[starting.id]}
          stage={starting.stage}
          early={starting.early}
          models={models}
          act={act}
          onClose={() => setStarting(null)}
          onStart={() => {
            setStarting(null);
            start(starting.id, starting.stage, starting.early);
          }}
        />
      )}
      {adding && (
        <NewTicket
          start={adding === "task" ? "inbox" : adding}
          asTask={adding === "task"}
          known={known}
          models={models}
          picks={board.picks}
          onClose={() => setAdding(false)}
          onCreate={(t) =>
            createTicket(t).then((made) => {
              setAdding(false);
              load();
              if (t.stage !== "inbox") setOpenId(made.id);
            })
          }
        />
      )}
      {openId && byId[openId] && (
        <TicketPage
          key={openId}
          id={openId}
          summary={byId[openId]}
          byId={byId}
          known={known}
          drives={board.drives}
          models={models}
          session={session}
          queue={queue}
          keys={active}
          onOpenTicket={setOpenId}
          onLooking={onLooking}
          onView={onView}
          onOpenFile={onOpenFile}
          onSymbol={onSymbol}
          onOpenCode={onOpenCode}
          onClose={() => setOpenId(null)}
          onMove={move}
          act={act}
        />
      )}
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

const NO_IDS = [];
const INBOX_TABS = [
  ["all", "All"],
  ["yours", "Yours"],
  ["follow", "Follow-ups"],
];
const INBOX_SORTS = [
  ["newest", "Newest"],
  ["oldest", "Oldest"],
  ["priority", "Priority"],
];
// HOLD_MS is how long an Inbox action can be undone.
const HOLD_MS = 5000;

// InboxColumn is the Inbox as a list to triage: Up next in the reader's own
// order, then the rest, sorted; a row read in place, acted on by a button or
// a key, the selection going on to the next. Up next keeps the place of a
// ticket that leaves the Inbox until it's merged or archived. Moving one on
// starts an agent no undo takes back, so the move waits out its undo first,
// shown where it's going, and goes at once if anything else is done or the
// page is left.
function InboxColumn({ list, narrowed, tickets, loaded, byId, drives, models, keys, act, onOpen, onNew, drag, onDrag, dropOver, dropRef, onGoing }) {
  const [upNext, setUpNext] = usePref("repo", "board:upNext", NO_IDS);
  const [tab, setTab] = usePersisted("board:inboxTab", "all", { folder: true });
  const [sort, setSort] = usePersisted("board:inboxSort", "newest", { folder: true });
  const [sel, setSel] = useState(null); // a ticket's ID
  const [peek, setPeek] = useState(null);
  const [held, setHeld] = useState(null); // { id, stage, early, timer }
  const [toast, setToast] = useState(null); // { text, undo }
  const [into, setInto] = useState(undefined); // where a row dragged into Up next lands: before an ID, null for the end
  const heldRef = useRef(null);
  const listRef = useRef(null);

  // A ticket out of the Inbox keeps its place, for when it's sent back.
  useEffect(() => {
    if (!loaded) return;
    const open = new Set(tickets.filter((t) => t.stage !== "merged" && !t.archived).map((t) => t.id));
    if (upNext.some((id) => !open.has(id))) setUpNext(upNext.filter((id) => open.has(id)));
  }, [loaded, tickets, upNext, setUpNext]);

  const commit = useCallback(() => {
    const h = heldRef.current;
    if (!h) return;
    heldRef.current = null;
    clearTimeout(h.timer);
    setHeld(null);
    act(api.moveTicket(h.id, h.stage, "", h.early)).finally(() => onGoing(h.id, null));
  }, [act, onGoing]);
  useEffect(() => {
    const away = () => document.visibilityState === "hidden" && commit();
    document.addEventListener("visibilitychange", away);
    window.addEventListener("pagehide", commit);
    return () => {
      document.removeEventListener("visibilitychange", away);
      window.removeEventListener("pagehide", commit);
      commit();
    };
  }, [commit]);
  useEffect(() => {
    if (!toast) return;
    const h = setTimeout(() => setToast(null), HOLD_MS);
    return () => clearTimeout(h);
  }, [toast]);

  const all = list.filter((t) => t.id !== held?.id);
  const yours = all.filter((t) => !t.from);
  const follow = all.filter((t) => t.from);
  // Narrowed to one ticket's follow-ups, Yours would hide them all.
  const shown = narrowed ? all : tab === "yours" ? yours : tab === "follow" ? follow : all;
  // Tasks under way come first, then Up next, then the rest, where a task due
  // within DUE_SOON days comes up, the soonest first.
  const doing = shown.filter((t) => t.task && t.doing);
  const waiting = shown.filter((t) => !(t.task && t.doing));
  const up = upNext.map((id) => waiting.find((t) => t.id === id)).filter(Boolean);
  const newest = (a, b) => (b.createdAt || "").localeCompare(a.createdAt || "");
  const order = { oldest: (a, b) => -newest(a, b), priority: (a, b) => byPriority(a, b) || newest(a, b) }[sort] || newest;
  const soon = (t) => {
    const n = daysLeft(t);
    return n !== null && n <= DUE_SOON ? n : Infinity;
  };
  const rest = waiting.filter((t) => !upNext.includes(t.id)).sort((a, b) => soon(a) - soon(b) || (a.priority === "low") - (b.priority === "low") || order(a, b));
  const rows = [...doing, ...up, ...rest];
  const selected = rows.find((t) => t.id === sel);

  useEffect(() => {
    if (sel) listRef.current?.querySelector(`[data-id="${sel}"]`)?.scrollIntoView({ block: "nearest" });
  }, [sel, peek]);

  const say = (text, undo) => setToast({ text, undo });
  const undo = () => {
    toast?.undo?.();
    setToast(null);
  };
  // What the selection goes on to once t is dealt with: the row under it.
  const onFrom = (t) => {
    const i = rows.indexOf(t);
    const next = (rows[i + 1] || rows[i - 1])?.id || null;
    setSel(next);
    if (peek) setPeek(next);
  };
  const run = (k, t) => {
    if (!t) return;
    if (k === "o") return onOpen(t.id);
    if (!drives) return;
    commit();
    if (t.archived) {
      if (k === "e") act(api.patchTicket(t.id, { archived: false }));
      return;
    }
    // A task is started, stopped and done by hand; it has no stage to go to.
    if (t.task && k === "s") {
      act(api.patchTicket(t.id, { doing: !t.doing }));
      say(t.doing ? `${t.id} is back to do` : `${t.id} is under way, in Doing`, () => act(api.patchTicket(t.id, { doing: !!t.doing })));
      return setSel(t.id);
    }
    if (t.task && k === "d") {
      act(api.moveTicket(t.id, "merged"));
      say(`${t.id} is done`, () => act(api.moveTicket(t.id, "inbox").then(() => t.doing && api.patchTicket(t.id, { doing: true }))));
      return onFrom(t);
    }
    if (t.task && k === "p") return;
    if (k === "s" || k === "p") {
      const stage = k === "s" ? "scope" : "plan";
      const early = earlyMove(t, stage);
      if (early && !confirm(early)) return;
      const h = { id: t.id, stage, early: !!early, timer: setTimeout(() => commit(), HOLD_MS) };
      heldRef.current = h;
      setHeld(h);
      onGoing(t.id, stage);
      say(`${t.id} goes to ${LABEL[stage]}, where its ${stage === "scope" ? "scoper" : "planner"} starts`, () => {
        clearTimeout(h.timer);
        heldRef.current = null;
        setHeld(null);
        onGoing(t.id, null);
        setSel(t.id);
      });
    } else if (k === "e") {
      act(api.patchTicket(t.id, { archived: true }));
      say(`${t.id} archived`, () => act(api.patchTicket(t.id, { archived: false })));
    } else if (k === "l") {
      const was = t.priority || "";
      const now = was === "low" ? "" : "low";
      act(api.patchTicket(t.id, { priority: now }));
      say(now ? `${t.id} is Low, at the bottom` : `${t.id} is back to Normal`, () => act(api.patchTicket(t.id, { priority: was })));
    } else if (k === "u") {
      const was = upNext;
      const there = was.includes(t.id);
      setUpNext(there ? was.filter((x) => x !== t.id) : [...was, t.id]);
      const n = was.filter((x) => byId[x]?.stage === "inbox").length + 1;
      say(there ? `${t.id} taken out of Up next` : `${t.id} is Up next, number ${n}`, () => setUpNext(was));
    } else return;
    onFrom(t);
  };
  // Alt+↑/↓ swaps a ticket in Up next with the one shown above or below it.
  const shift = (t, by) => {
    const ids = up.map((x) => x.id);
    const i = ids.indexOf(t.id);
    if (i < 0 || !ids[i + by]) return;
    const n = [...upNext];
    const a = n.indexOf(ids[i]);
    const b = n.indexOf(ids[i + by]);
    [n[a], n[b]] = [n[b], n[a]];
    setUpNext(n);
  };

  const keyRef = useRef(null);
  keyRef.current = (e) => {
    if (e.metaKey || e.ctrlKey || isTyping(e.target) || document.querySelector(".backdrop")) return;
    // A card or a button focused elsewhere on the board has keys of its own.
    if (e.target !== document.body && !e.target.closest?.(".board-inbox")) return;
    const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    const at = rows.indexOf(selected);
    if ((k === "ArrowDown" || k === "ArrowUp") && e.altKey) {
      if (selected) shift(selected, k === "ArrowUp" ? -1 : 1);
    } else if (k === "ArrowDown" || k === "ArrowUp") {
      const next = rows[at < 0 ? 0 : Math.max(0, Math.min(rows.length - 1, at + (k === "ArrowUp" ? -1 : 1)))];
      if (!next) return;
      setSel(next.id);
      if (peek) setPeek(next.id);
    } else if (k === " " && (selected || rows[0])) {
      const t = selected || rows[0];
      setSel(t.id);
      setPeek(peek === t.id ? null : t.id);
    } else if (k === "Enter" && selected) run("o", selected);
    else if (k === "Escape" && (peek || sel)) peek ? setPeek(null) : setSel(null);
    else if ("spleud".includes(k) && k.length === 1 && !e.altKey && selected) run(k, selected);
    else if (k === "z" && !e.altKey && toast?.undo) undo();
    else if (k === "n" && !e.altKey && drives) onNew();
    else return;
    e.preventDefault();
  };
  useEffect(() => {
    if (!keys) return;
    const onKey = (e) => keyRef.current(e);
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [keys]);

  const inboxDrag = drag && byId[drag]?.stage === "inbox";
  // An Inbox ticket dragged within the Inbox: into Up next before the row
  // under the pointer, or at its end; or out of it, to the rest.
  const intoRef = useRef(undefined);
  const aim = (v) => {
    intoRef.current = v;
    setInto(v);
  };
  dropRef.current = {
    over: (zone, el) => aim(zone === "upnext" ? el.closest("[data-id]")?.dataset.id || null : undefined),
    leave: () => aim(undefined),
    drop: (zone, id) => {
      const n = upNext.filter((x) => x !== id);
      if (zone === "upnext") {
        const i = intoRef.current ? n.indexOf(intoRef.current) : -1;
        n.splice(i < 0 ? n.length : i, 0, id);
      }
      setUpNext(n);
    },
  };
  const row = (t, rank) => (
    <Fragment key={t.id}>
      <div
        data-id={t.id}
        tabIndex={-1}
        className={cx("board-row", sel === t.id && "sel", peek === t.id && "open", t.priority === "low" && "low", t.archived && "archived", drag === t.id && "dragging", rank > 0 && into === t.id && "before")}
        onPointerDown={drives && !t.archived ? (e) => onDrag(e, t.id) : undefined}
        onClick={() => (setSel(t.id), setPeek(peek === t.id ? null : t.id))}
        onDoubleClick={() => onOpen(t.id)}
      >
        {rank > 0 && <span className="board-row-rank">{rank}</span>}
        <span className="board-id">{t.id}</span>
        {t.task && <TaskMark t={t} />}
        <span className="board-row-title" title={[t.title, ...(t.labels || [])].join(" · ")}>
          {t.title}
        </span>
        {t.from && <FromLink t={t} byId={byId} />}
        {t.blocked?.length > 0 && (
          <span className="board-row-mark" title={`Waits for ${t.blocked.join(", ")}`}>
            <IconLock size={10} />
          </span>
        )}
        {t.priority !== "low" && <PriorityMark p={t.priority} />}
        {t.checklist?.length > 0 && <CheckCount t={t} />}
        {t.archived ? <span className="board-muted">archived</span> : openTask(t) && t.due ? <DueMark t={t} /> : <StageAge t={t} />}
      </div>
      {peek === t.id && (
        <div className="board-row-peek">
          {t.request ? <Markdown text={t.request} /> : <p className="board-muted">No description: the title is all there is.</p>}
          {drives && (
            <div className="board-row-acts">
              {t.archived ? (
                <button className="btn" title="Restore (E)" onClick={() => run("e", t)}>
                  Restore
                </button>
              ) : (
                <>
                  {t.task ? (
                    <>
                      <button className="btn" onClick={() => run("s", t)} title={t.doing ? "Back to do (S)" : "You've started on it: it goes to Doing (S)"}>
                        {t.doing ? "Not doing" : "Start"}
                      </button>
                      <button className="btn" onClick={() => run("d", t)} title="Done: it goes to Merged, releasing what waits for it (D)">
                        Done
                      </button>
                    </>
                  ) : (
                    <>
                      <span className="board-row-scope">
                        <button className="btn" onClick={() => run("s", t)} title="Its scoper starts on it (S)">
                          Scope
                        </button>
                        <RolePick t={t} role="scope" models={models} act={act} />
                      </span>
                      <span className="board-row-scope">
                        <button className="btn" onClick={() => run("p", t)} title="Skips scoping: its planner starts from the description (P)">
                          Start at Plan
                        </button>
                        <RolePick t={t} role="planner" models={models} act={act} />
                      </span>
                    </>
                  )}
                  <button className="btn" title="U" onClick={() => run("u", t)}>
                    {upNext.includes(t.id) ? "Out of Up next" : "Up next"}
                  </button>
                  <button className="btn" title="L" onClick={() => run("l", t)}>
                    {t.priority === "low" ? "Normal" : "Low"}
                  </button>
                  <button className="btn" title="E" onClick={() => run("e", t)}>
                    Archive
                  </button>
                </>
              )}
              <button className="btn" title="Enter" onClick={() => run("o", t)}>
                Open
              </button>
            </div>
          )}
        </div>
      )}
    </Fragment>
  );
  return (
    <section className={cx("board-col", "board-inbox", dropOver && "drop")} data-stage="inbox" data-drop="inbox">
      <div className="board-col-head">
        Inbox
        {drives && (
          <button className="board-col-add" title="New ticket in the Inbox (N)" onClick={onNew}>
            <IconPlus size={12} />
          </button>
        )}
      </div>
      <div className="board-tabs">
        {INBOX_TABS.map(([k, l]) => (
          <button
            key={k}
            className={cx((narrowed ? "all" : tab) === k && "on")}
            title={k === "follow" ? "Filed from another ticket: agents' suggested follow-ups, and the ones you filed from them" : undefined}
            onClick={() => setTab(k)}
          >
            {l}
            <span className="board-col-n">{(k === "yours" ? yours : k === "follow" ? follow : all).length}</span>
          </button>
        ))}
        <span className="spacer" />
        <Picker button="mini board-sort" label={INBOX_SORTS.find(([k]) => k === sort)?.[1] || "Newest"} title="How the tickets past Up next are sorted; Low ones stay at the bottom" choices={INBOX_SORTS.map(([id, label]) => ({ id, label }))} value={sort} down onPick={setSort} />
      </div>
      <div className="board-col-body board-rows" ref={listRef} data-drop="rest">
        {doing.length > 0 && (
          <div className="board-doing">
            <div className="board-side-kind">
              Doing<span className="board-col-n">{doing.length}</span>
            </div>
            {doing.map((t) => row(t, 0))}
          </div>
        )}
        <div className={cx("board-upnext", inboxDrag && "taking")} data-drop="upnext">
          <div className="board-side-kind">
            Up next
            {up.length > 0 && <span className="board-col-n">{up.length}</span>}
            <span className="board-upnext-how">{up.length > 1 ? `in your order: drag, or ${altKey}+↑/↓` : ""}</span>
          </div>
          {up.length ? up.map((t, i) => row(t, i + 1)) : <div className="board-upnext-empty">{drives ? "Drag a ticket here, or press U on one, to say what's next" : "Nothing yet"}</div>}
        </div>
        <div>
          {up.length > 0 && (
            <div className="board-side-kind">
              The rest<span className="board-col-n">{rest.length}</span>
            </div>
          )}
          {rest.map((t) => row(t, 0))}
          {!rows.length && <div className="board-empty">{list.length ? "Nothing in this tab." : "Nothing in the Inbox."}</div>}
        </div>
      </div>
      {sel && drives && (
        <div className="board-keys">
          {(selected?.task ? [["S", selected.doing ? "Not doing" : "Start"], ["D", "Done"]] : [["S", "Scope"], ["P", "Plan"]]).concat([["U", "Up next"], ["L", "Low"], ["E", "Archive"], ["Space", "Read"], ["↵", "Open"]]).map(([k, l]) => (
            <span key={k}>
              <kbd>{k}</kbd>
              {l}
            </span>
          ))}
        </div>
      )}
      {toast && (
        <div className="board-toast" role="status">
          {toast.text}
          {toast.undo && (
            <button className="btn" onClick={undo}>
              Undo <kbd>Z</kbd>
            </button>
          )}
        </div>
      )}
    </section>
  );
}

// BoardFilter is the board's one filter: archived tickets, waiting ones,
// priorities and labels in a menu, what's picked shown beside it as chips to
// take off.
function BoardFilter({ tickets, archived, onArchived, hideWaiting, onHideWaiting, labels, onLabels, prios, onPrios }) {
  const counts = useMemo(() => labelCounts(tickets.filter((t) => !t.proposed && (archived || !t.archived))), [tickets, archived]);
  const choices = [
    { id: "archived", label: "Archived tickets too" },
    { id: "waiting", label: "Hide waiting tickets" },
    ...PRIORITIES.map(([k, l]) => ({
      id: `p:${k}`,
      label: (
        <span className={cx("board-prio-label", k)}>
          <PriorityIcon p={k} />
          {l} priority
        </span>
      ),
    })),
    ...counts.map(([l, n]) => ({ id: `l:${l}`, label: l, tag: String(n) })),
  ];
  const value = [archived && "archived", hideWaiting && "waiting", ...prios.map((k) => `p:${k}`), ...labels.map((l) => `l:${l}`)].filter(Boolean);
  const pick = (id) => {
    if (id === "archived") onArchived(!archived);
    else if (id === "waiting") onHideWaiting(!hideWaiting);
    else if (id.startsWith("p:")) onPrios(prios.includes(id.slice(2)) ? prios.filter((k) => k !== id.slice(2)) : [...prios, id.slice(2)]);
    else onLabels(toggleLabel(labels, id.slice(2)));
  };
  const chip = (id, text) => (
    <button key={id} className="board-chip small on" title="Take this filter off" onClick={() => pick(id)}>
      {text}
      <IconX size={9} />
    </button>
  );
  return (
    <div className="board-chips">
      <Picker button="btn" label={value.length ? `Filter · ${value.length}` : "Filter"} title="Show only some tickets" choices={choices} value={value} multi down search="Find a label" onPick={pick} />
      {archived && chip("archived", "Archived too")}
      {hideWaiting && chip("waiting", "Waiting hidden")}
      {prios.map((k) => chip(`p:${k}`, `${PRIORITIES.find(([x]) => x === k)[1]} priority`))}
      {labels.map((l) => chip(`l:${l}`, l))}
    </div>
  );
}

// GroupedCards is a stage's cards in their order, a ticket's parts or slices
// gathered under it, where the first of them falls. A parent in the same
// stage leads its own, its card their head; one elsewhere is named by a head.
function GroupedCards({ list, byId, onOpen, drag, onDrag }) {
  const here = new Set(list.map((t) => t.id));
  const node = (t, grouped) => {
    const card = <Card key={t.id} t={t} byId={byId} onOpen={onOpen} dragging={drag === t.id} onDrag={onDrag} grouped={grouped} />;
    const kids = list.filter((k) => k.parent === t.id);
    if (!kids.length) return card;
    return (
      <div key={`of:${t.id}`} className="board-group led">
        {card}
        {kids.map((k) => node(k, true))}
      </div>
    );
  };
  const out = [];
  const done = new Set();
  for (const t of list) {
    if (here.has(t.parent)) continue;
    const p = t.parent && byId[t.parent];
    if (!p) {
      out.push(node(t, false));
      continue;
    }
    if (done.has(p.id)) continue;
    done.add(p.id);
    const kids = list.filter((k) => k.parent === p.id);
    // Its others are in other stages, or merged.
    const all = (p.children || []).filter((id) => byId[id] && !byId[id].proposed).length;
    const noun = kids.some((k) => k.slice) ? "slices" : "parts";
    out.push(
      <div key={`of:${p.id}`} className="board-group">
        <button className="board-group-head" title={`Open ${p.id} · ${p.title}${all > kids.length ? `\n${kids.length} of its ${all} ${noun} are here` : ""}`} onClick={() => onOpen(p.id)}>
          <span>{noun === "slices" ? "Slices of" : "Parts of"}</span>
          <span className="board-id">{p.id}</span>
          <span className="board-group-title">{p.title}</span>
          <span className="board-col-n">{all > kids.length ? `${kids.length} of ${all}` : kids.length}</span>
        </button>
        {kids.map((k) => node(k, true))}
      </div>,
    );
  }
  return out;
}

const dayOf = (iso) => {
  const d = new Date(iso);
  const days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(d).setHours(0, 0, 0, 0)) / 86400000);
  return days === 0 ? "Today" : days === 1 ? "Yesterday" : d.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" });
};

// MergedShelf is what has merged, under the board: folded to a line by
// default, open as a log by day. A ticket's merged parts fold into its row,
// and what still waits on the reader - follow-ups to decide - comes first.
function MergedShelf({ list, byId, drives, act, onOpen, dropOver }) {
  const [open, setOpen] = usePersisted("board:shelf", false, { folder: true });
  const at = (t) => t.stageAt || t.updatedAt || "";
  const latest = [...list].sort((a, b) => at(b).localeCompare(at(a)));
  const ids = new Set(list.map((t) => t.id));
  const tops = latest.filter((t) => !(t.parent && ids.has(t.parent)));
  const parts = (t) => list.filter((k) => k.parent === t.id);
  const waiting = tops.filter((t) => needsYou(cardState(t, byId)) && !t.archived);
  const days = [];
  for (const t of tops.filter((t) => !waiting.includes(t))) {
    const d = dayOf(at(t));
    if (days.at(-1)?.[0] !== d) days.push([d, []]);
    days.at(-1)[1].push(t);
  }
  const live = list.filter((t) => !t.archived);
  const pr = latest.find((t) => t.pr);
  const row = (t) => {
    const kids = parts(t);
    const s = cardState(t, byId);
    return (
      <button key={t.id} className={cx("board-shelf-row", t.archived && "archived")} onClick={() => onOpen(t.id)} title={`${t.id} · ${t.title}`}>
        <span className={cx("board-shelf-pr", !t.pr && "none")}>{t.pr ? `#${t.pr}` : t.id}</span>
        {t.task && <TaskMark t={t} />}
        <span className="board-shelf-title">{t.title}</span>
        {needsYou(s) && !t.archived ? <span className="board-state needs">{s.text}</span> : kids.length > 0 && <span className="board-muted">{kids.length} {t.sliced ? "slices" : "parts"}</span>}
      </button>
    );
  };
  return (
    <section className={cx("board-shelf", open && "open", dropOver && "drop")} data-stage="merged" data-drop="merged">
      <div className="board-shelf-head" onClick={() => setOpen(!open)}>
        <span className="board-shelf-name">Merged</span>
        <span className="board-col-n">{list.length}</span>
        {waiting.length > 0 && (
          <span className="board-state needs">
            {waiting.length} with follow-ups to decide
          </span>
        )}
        {!open && pr && (
          <span className="board-shelf-latest">
            · latest #{pr.pr} {pr.title}, {dayOf(at(pr))}
          </span>
        )}
        <span className="spacer" />
        {open && drives && live.length > 0 && (
          <button
            className="board-col-act"
            title="Archive the merged tickets shown; the rest go by themselves, as Settings has it"
            onClick={(e) => (e.stopPropagation(), act(Promise.all(live.map((t) => api.patchTicket(t.id, { archived: true })))))}
          >
            Archive {live.length} shown
          </button>
        )}
        <button className="board-col-act" aria-expanded={open}>
          {open ? <IconChevronDown size={11} /> : <IconChevron size={11} />}
          {open ? "Fold" : "Show"}
        </button>
      </div>
      {open && (
        <div className="board-shelf-days">
          {waiting.length > 0 && (
            <div className="board-shelf-day">
              <div className="board-side-kind">Follow-ups to decide</div>
              {waiting.map(row)}
            </div>
          )}
          {days.map(([d, ts]) => (
            <div key={d} className="board-shelf-day">
              <div className="board-side-kind">{d}</div>
              {ts.map(row)}
            </div>
          ))}
          {!list.length && <div className="board-empty">Nothing merged{drives ? " that isn't archived" : ""}.</div>}
        </div>
      )}
    </section>
  );
}

export function NewTicket({ start = "inbox", asTask = false, known, models, picks, onClose, onCreate }) {
  const [title, setTitle] = useState("");
  const [request, setRequest] = useState("");
  const [labels, setLabels] = useState([]);
  const [priority, setPriority] = useState("");
  const [images, setImages] = useState([]);
  const [stage, setStage] = useState(start);
  const [picked, setPicked] = useState({}); // by role, what was changed from the last pick
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  // A task is done by hand: no stage's agent takes it up.
  const [task, setTask] = useState(asTask);
  const [due, setDue] = useState("");
  const role = !task && MOVE_STARTS[stage];
  const create = () => {
    if (!title.trim() || busy) return;
    setBusy(true);
    const pick = role && picked[role] && { role, ...picked[role] };
    const made = task ? { title, request, labels, priority, stage: "inbox", images, task, due } : { title, request, labels, priority, stage, images, pick };
    onCreate(made).catch((e) => (setError(e.message), setBusy(false)));
  };
  const take = (files) =>
    files.length &&
    readImages(files).then(
      (got) => setImages((list) => [...list, ...got.map((g) => ({ ...g, url: `data:${g.mediaType};base64,${g.data}` }))]),
      (e) => setError(e.message),
    );
  return (
    <Modal onClose={onClose} className="board-form">
      <div
        onPaste={(e) => {
          const files = pasted(e);
          if (!files.length) return;
          if (!e.clipboardData.getData("text/plain")) e.preventDefault();
          take(files);
        }}
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          const files = dropped(e);
          if (!files.length) return;
          e.preventDefault();
          take(files);
        }}
      >
      <div className="board-form-head">
        {task ? "New task" : "New ticket"}
        <span className="spacer" />
        <div className="board-chips" role="radiogroup" aria-label="Kind">
          {[
            [false, "Ticket", "A change to the code, which the board's agents scope, plan, build and review"],
            [true, "Task", "Something you do by hand, such as applying for a grant: to do, doing, done"],
          ].map(([k, l, note]) => (
            <button key={l} role="radio" aria-checked={task === k} className={cx("board-chip", task === k && "on")} title={note} onClick={() => setTask(k)}>
              {l}
            </button>
          ))}
        </div>
      </div>
      <label className="board-field">
        <span>Title</span>
        <input autoFocus value={title} onChange={(e) => setTitle(e.target.value)} placeholder={task ? "What to do" : "What should change"} onKeyDown={(e) => e.key === "Enter" && create()} />
      </label>
      <label className="board-field">
        <span>Description</span>
        <textarea rows={4} value={request} onChange={(e) => setRequest(e.target.value)} placeholder={task ? "What it involves, links, what it needs. Paste or drop screenshots too." : "As rough as you like. Paste or drop screenshots too."} />
      </label>
      <Thumbs images={images} onRemove={(img) => setImages((list) => list.filter((x) => x !== img))} />
      <div className="board-field">
        <span>Labels</span>
        <LabelEditor labels={labels} known={known} onChange={setLabels} />
      </div>
      <div className="board-field">
        <span>Priority</span>
        <div className="board-chips">
          {PRIORITIES.map(([k, l]) => (
            <button key={k || "normal"} className={cx("board-chip", "board-prio-chip", k, k === priority && "on")} onClick={() => setPriority(k)}>
              {k && <PriorityIcon p={k} />}
              {l}
            </button>
          ))}
        </div>
      </div>
      {task ? (
        <label className="board-field">
          <span>Due</span>
          <input type="date" className="board-due-input" value={due} onChange={(e) => setDue(e.target.value)} />
          <div className="board-hint">Optional. You're told the day before, and it moves up the Inbox as the day nears.</div>
        </label>
      ) : (
      <div className="board-field">
        <span>Starts in</span>
        <div className="board-chips">
          {STARTS.map(([k, l]) => (
            <button key={k} className={cx("board-chip", k === stage && "on")} onClick={() => setStage(k)}>
              {l}
            </button>
          ))}
        </div>
        <div className="board-hint">{STARTS.find((s) => s[0] === stage)[2]}</div>
        {role && (
          <div className="board-next">
            <span className="board-muted">{ROLE_NAME[role]} starts on</span>
            <PickModel pick={{ ...picks?.[role], ...picked[role] }} models={models} onPick={(p) => setPicked((all) => ({ ...all, [role]: { ...all[role], ...p } }))} />
          </div>
        )}
      </div>
      )}
      {error && <div className="board-error">{error}</div>}
      <div className="board-form-foot">
        <span className="spacer" />
        <button className="btn" onClick={onClose}>
          Cancel
        </button>
        <button className="primary" disabled={!title.trim() || busy} onClick={create}>
          Create
        </button>
      </div>
      </div>
    </Modal>
  );
}

// children go above the note: what else the sending picks.
export function SendBack({
  id, stage, onClose, onSend, head = `Send ${id} back to ${LABEL[stage]}`, ask = "What needs another look", button = "Send back", warn,
  placeholder = "The agent picks up from here", ready = true, children,
}) {
  const [note, setNote] = useState("");
  return (
    <Modal onClose={onClose} className="board-form">
      <div className="board-form-head">{head}</div>
      {warn && <p className="board-form-warn">{warn}</p>}
      {children}
      <label className="board-field">
        <span>{ask}</span>
        <textarea autoFocus rows={3} value={note} onChange={(e) => setNote(e.target.value)} placeholder={placeholder} />
      </label>
      <div className="board-form-foot">
        <span className="spacer" />
        <button className="btn" onClick={onClose}>
          Cancel
        </button>
        <button className="primary" disabled={!ready} onClick={() => onSend(note)}>
          {button}
        </button>
      </div>
    </Modal>
  );
}

// undoing is what sending t back to stage takes apart, for SendBack to say
// first: an approved split, or a plan's slices.
export function undoing(t, stage) {
  if (t?.split && stage === "scope")
    return { head: `Undo ${t.id}'s split`, warn: `Its ${t.children?.length || 0} parts are deleted, with any work done on them, and its scoper writes it as one ticket again.`, button: "Undo the split" };
  if (t?.sliced && INDEX[stage] < INDEX.build)
    return { warn: "Its slices not yet merged are deleted, with any work their builders have done. Merged ones stay in its branch, for the plan to build the rest on." };
  return {};
}

// useTicket is a ticket with its documents, read again while it is open, and
// at once by reload, as after the reader saves one. The board's own read is
// as fresh for what it has, and drawn first.
export function useTicket(id, summary) {
  const [data, setData] = useState(null);
  const loadRef = useRef(() => Promise.resolve());
  useEffect(() => {
    let live = true;
    const load = () => api.ticket(id).then((d) => live && setData(d), () => {});
    loadRef.current = load;
    load();
    const t = setInterval(() => document.visibilityState === "visible" && load(), POLL_MS);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [id]);
  const reload = useCallback(() => loadRef.current(), []);
  return data ? { ...data, ticket: { ...data.ticket, ...summary }, reload } : summary ? { ticket: summary, docs: null, reload } : null;
}

// What each stage was about: the document it wrote or worked from, and its
// agent.
export const STAGE_VIEW = {
  // The Inbox is the request as the reader filed it; Scope, the ticket written from it.
  inbox: ["request", null],
  scope: ["ticket", "scope"],
  plan: ["plan", "planner"],
  // From Build on, the code: what is being built, then reviewed.
  build: ["code", "builder"],
  review: ["code", "builder"],
  merged: ["code", "builder"],
};
export const ROLE_NAME = { scope: "Scoper", planner: "Planner", "plan-reviewer": "Plan reviewer", builder: "Builder", reviewer: "Reviewer" };

// stageAgents are the sessions a stage was worked in: the plan's reviewer
// beside its planner, the code's reviewer beside its builder. A reviewer is
// its latest round's, one still at work before the lead, with every round's in
// rounds, newest first.
export function stageAgents(t, stage, reviewName) {
  const s = t.sessions || {};
  const list = [];
  const add = (role, sid, rounds) => sid && !list.some((a) => a.sid === sid) && list.push({ role, sid, label: ROLE_NAME[role], rounds });
  const newest = (sids, name) =>
    sids
      .map((sid, i) => ({ sid, label: `${name} ${i + 1}` }))
      .filter((r) => r.sid)
      .reverse();
  if (stage === "plan") {
    add("planner", s.planner);
    const rounds = newest([...(t.earlierPlanReviews || []).map((r) => r.session), t.planReview?.session || s["plan-reviewer"]], "Round");
    add("plan-reviewer", rounds[0]?.sid, rounds);
  } else if (["build", "review", "merged"].includes(stage)) {
    add("builder", s.builder);
    // Each round's reviewers, one a focus, the lead first; newest round first.
    const rounds = (t.rounds || [])
      .flatMap((r, i) => {
        const name = r.kind === "main" ? "Catch-up" : r.kind === "new" ? `Round ${i + 1} · since last` : `Round ${i + 1}`;
        const rs = r.reviews?.length ? r.reviews : [{ session: r.session }];
        const live = ["review", "recheck"].includes(r.phase);
        return rs.map((v) => ({
          sid: v.session,
          label: rs.length > 1 ? `${name} · ${reviewName(v.focus)}` : name,
          round: i,
          working: live && !v.done,
          done: live && !!v.done,
        }));
      })
      .filter((r) => r.sid)
      .sort((a, b) => b.round - a.round);
    add("reviewer", (rounds.find((r) => r.working) || rounds[0])?.sid || s.reviewer, rounds);
  } else if (STAGE_VIEW[stage][1]) add(STAGE_VIEW[stage][1], s[STAGE_VIEW[stage][1]]);
  return list;
}

// canView is whether the strip opens a stage: one the ticket is in or has been
// through, a skipped one too, for the document it stood in for. A slice's
// stands in its Inbox.
export const canView = (t, stage) => !(t.slice && stage === "scope") && INDEX[stage] <= Math.max(INDEX[t.stage], INDEX[t.reached] ?? -1);

// firstView is the stage a ticket opens on: its own, but a split one's scope,
// where its sub-tickets came from, and a proposed part's, its ticket.
export const firstView = (t) => (t.split || t.proposed ? "scope" : t.stage);

// stageAgent is the role whose session a stage shows: the one at work, for
// the stage the ticket is in, else the one the stage belongs to.
export function stageAgent(t, stage) {
  return stage === t.stage && t.owner ? t.owner : STAGE_VIEW[stage][1];
}

// Related is how the ticket stands to others: its parent, what it waits for
// and what waits for it, each a way to that ticket; its parts are Parts'.
// onWaits, given, changes what it waits for: one more from a picker, or one
// taken off; it may wait for any number.
export function Related({ t, byId, onOpen, onWaits }) {
  const all = Object.values(byId);
  const after = t.after || [];
  const blocks = all.filter((x) => x.after?.includes(t.id)).map((x) => x.id);
  const followUps = all.filter((x) => x.from === t.id).map((x) => x.id);
  const groups = [
    t.parent && [t.proposed ? "Proposed part of" : t.slice ? `Slice ${t.slice} of` : "Part of", [t.parent]],
    t.from && ["Came from", [t.from]],
    followUps.length && ["Follow-ups", followUps],
    after.length && ["Waits for", after],
    blocks.length && ["Holds up", blocks],
  ].filter(Boolean);
  // What it could wait for: open tickets, not itself or one already waited for.
  const choices = onWaits
    ? all
        .filter((x) => x.id !== t.id && !x.archived && !x.proposed && x.stage !== "merged" && !after.includes(x.id))
        .map((x) => ({ id: x.id, label: `${x.id} · ${x.title}`, tag: LABEL[x.stage] }))
    : [];
  if (!groups.length && !choices.length) return null;
  return (
    <div className="board-related">
      {groups.map(([label, ids]) => (
        <span key={label} className="board-related-group">
          <span className="board-muted">{label}</span>
          {ids.map((id) => (
            <span key={id} className="board-related-item">
              <button className="board-related-link" title={byId[id]?.title} onClick={() => onOpen(id)}>
                <span className="board-id">{id}</span>
                <span className="board-related-title">{byId[id]?.title}</span>
                {byId[id] && <span className="board-muted">· {byId[id].proposed ? "Proposed" : LABEL[byId[id].stage]}</span>}
              </button>
              {label === "Waits for" && onWaits && (
                <button className="ghost board-related-x" title={`Stop waiting for ${id}`} onClick={() => onWaits(after.filter((a) => a !== id))}>
                  <IconX size={10} />
                </button>
              )}
            </span>
          ))}
        </span>
      ))}
      {choices.length > 0 && (
        <Picker
          button="mini board-waits-add"
          label={
            <>
              <IconPlus size={11} />
              Waits for
            </>
          }
          title="A ticket this one waits for: it stays in the Inbox until that's merged, unless you start it anyway"
          choices={choices}
          value=""
          down
          search="Find a ticket by its ID or title"
          onPick={(id) => onWaits([...after, id])}
        />
      )}
    </div>
  );
}

const NO_PANES = {};

// agentColumns are a ticket's columns with the agents w wide, the document
// keeping 360px of a narrower window.
const agentColumns = (w) => `minmax(0, 1fr) min(${w}px, calc(100% - 360px))`;

// InboxEdit is an Inbox ticket's title and description, changed in place.
function InboxEdit({ draft, onChange, onSave, onCancel, rows = 10 }) {
  const save = () => draft.title.trim() && onSave();
  return (
    <div className="board-doc board-edit">
      <label className="board-field">
        <span>Title</span>
        <input autoFocus value={draft.title} onChange={(e) => onChange({ ...draft, title: e.target.value })} onKeyDown={(e) => e.key === "Enter" && save()} />
      </label>
      <label className="board-field">
        <span>Description</span>
        <textarea
          rows={rows}
          value={draft.request}
          onChange={(e) => onChange({ ...draft, request: e.target.value })}
          onKeyDown={(e) => (e.metaKey || e.ctrlKey) && e.key === "Enter" && save()}
        />
      </label>
      <div className="board-edit-foot">
        <button className="btn" onClick={onCancel}>
          Cancel
        </button>
        <button className="primary" disabled={!draft.title.trim()} onClick={save} title={`Save (${isMac ? "⌘" : "Ctrl"}+Enter)`}>
          Save
        </button>
      </div>
    </div>
  );
}

// PendingCode is how a ticket's changes tell it of line comments not yet sent
// to the builder, tell({ count, send }) or tell(null), and that some were
// sent, sent().
const PendingCode = createContext(null);

// TicketPage is a ticket in the board's place: its stages as tabs, each
// stage's document with its agents beside it, and what the reader can do
// with the stage the ticket is in. queue is what waits on the reader, for
// going from one to the next.
function TicketPage({ id, summary, byId, known, drives, models, session, queue, keys, onOpenTicket, onOpenFile, onSymbol, onOpenCode, onLooking, onView, onClose, onMove, act }) {
  const data = useTicket(id, summary);
  const t = data.ticket;
  // The tabs are the way round a ticket: a stage shows its document and its
  // agent together. An earlier round's reviewer is picked from the review.
  // Opened while an agent asks, it opens on that agent.
  const [view, setView] = useState(() => (summary.askingSession ? summary.askingStage : firstView(t)));
  const [chosen, setChosen] = useState(summary.askingSession || null); // a session picked within the stage
  // The agents fold to a strip, giving the page the room: by default on a
  // stage the ticket has left or the finished code, or where no agent has
  // worked, else as the reader folded them on this ticket, kept by stage. The
  // stage they were taken to, to answer an agent, has them open.
  const [panes, setPanes] = usePref("repo", `board:pane:${id}`, NO_PANES);
  // The agents' width, dragged at their edge: 0 is the split's own. The drag
  // writes to the DOM and commits on release, as the sidebar's does.
  const [agentW, setAgentW] = usePref("user", "board:agentWidth", 0);
  const splitRef = useRef(null);
  const sizing = useRef(null);
  const resize = {
    onPointerDown: (e) => {
      e.preventDefault();
      sizing.current = { x: e.clientX, w: e.currentTarget.parentElement.offsetWidth, to: 0 };
      e.currentTarget.setPointerCapture(e.pointerId);
      document.body.classList.add("resizing", "resizing-board");
    },
    onPointerMove: (e) => {
      const d = sizing.current;
      if (!d) return;
      d.to = Math.round(Math.max(320, Math.min(d.w + d.x - e.clientX, splitRef.current.offsetWidth - 360)));
      splitRef.current.style.gridTemplateColumns = agentColumns(d.to);
    },
    onPointerUp: () => {
      const d = sizing.current;
      if (!d) return;
      sizing.current = null;
      document.body.classList.remove("resizing", "resizing-board");
      if (d.to) setAgentW(d.to);
    },
  };
  resize.onPointerCancel = resize.onPointerUp;
  const [answering, setAnswering] = useState(summary.askingSession ? summary.askingStage : null);
  const [codePending, setCodePending] = useState(null);
  const [editing, setEditing] = useState(null); // an Inbox ticket's { title, request } being changed
  // Comments sent, the builder is shown taking them up.
  const toBuilder = () => {
    setView("build");
    setChosen(t.sessions?.builder || null);
    setPanes((p) => ({ ...p, build: true }));
  };
  const pendingCtx = { tell: setCodePending, sent: toBuilder };
  // A task has one page, whatever it stands at.
  const shown = t.task ? "inbox" : canView(t, view) ? view : t.stage;
  // The reader's own agents on the ticket are on every tab, after the stage's.
  // One just opened is shown before the board has it.
  const [opened, setOpened] = useState(null);
  const chatIds = [...(t.chats || []), ...(opened && !t.chats?.includes(opened) ? [opened] : [])];
  const chats = chatIds.map((sid, i) => ({ sid, role: `chat:${sid}`, label: chatIds.length > 1 ? `Agent ${i + 1}` : "Agent", chat: true }));
  // A part's question to its parent's scoper, which answers it from there.
  const parent = byId[t.parent];
  const lent =
    t.scopeQuestion && t.stage !== "scope" && shown === t.stage && parent?.sessions?.scope
      ? [{ sid: parent.sessions.scope, role: "parent-scope", label: `${t.parent}'s scoper`, working: parent.owner === "scope" && parent.working }]
      : [];
  const agents = [...lent, ...stageAgents(t, shown, useReviewName()), ...chats];
  const busy = (a) => a.working ?? (a.role === t.owner && shown === t.stage && t.working);
  // The agents open by themselves only on an agent at work in the ticket's
  // stage, and stay open once it stops while the reader is here.
  const working = t.working || lent.some((a) => a.working);
  const [sawWorking, setSawWorking] = useState({});
  useEffect(() => {
    if (working) setSawWorking((s) => (s[t.stage] ? s : { ...s, [t.stage]: true }));
  }, [working, t.stage]);
  // An agent asking while the reader is elsewhere in the ticket is said in a
  // bar, not taken to: that would lose their place.
  const answer = () => {
    setView(t.askingStage);
    setChosen(t.askingSession);
    setAnswering(t.askingStage);
  };
  const choose = (sid) => {
    setChosen(sid);
    setPaneOpen(true, chatIds.includes(sid));
  };
  const openChat = () =>
    api.openChat(t.id).then(
      ({ id: sid }) => (setOpened(sid), choose(sid), act(Promise.resolve())),
      (e) => act(Promise.reject(e)),
    );
  const removeChat = (a) => {
    if (!confirm(`Remove ${a.label} from ${t.id}? It stops if it's working, and its conversation leaves the ticket and the session list.`)) return;
    setChosen(null);
    if (opened === a.sid) setOpened(null);
    act(api.removeChat(t.id, a.sid));
  };
  // An earlier round's reviewer is shown under the reviewer's tab.
  const tabOf = (sid) => agents.find((a) => a.sid === sid || a.rounds?.some((r) => r.sid === sid));
  const picked = chosen && tabOf(chosen) && { ...tabOf(chosen), sid: chosen };
  const current = picked || lent[0] || agents.find((a) => a.role === stageAgent(t, shown)) || agents[0];
  const sid = current?.sid;
  const inbox = t.stage === "inbox";
  // Folded or not, the reader's agents are so on every tab; the stage's, per stage.
  const open = answering === shown || (current?.chat ? (panes.chat ?? true) : (panes[shown] ?? (shown === t.stage && !!sawWorking[shown] && agents.length > 0)));
  function setPaneOpen(on, chat = current?.chat) {
    if (!on) setAnswering(null);
    setPanes((p) => ({ ...p, [chat ? "chat" : shown]: on }));
  }
  // What the session shown here says is seen here, not raised as a notice.
  useEffect(() => {
    onLooking?.((open && sid) || null);
    return () => onLooking?.(null);
  }, [sid, open, onLooking]);
  // Where in the ticket the reader is, for the Ask panel to say.
  const agentShown = (open && current?.label) || "";
  useEffect(() => {
    onView?.({ id: t.id, view: shown, agent: agentShown, sid: open ? sid : null });
    return () => onView?.(null);
  }, [t.id, shown, agentShown, sid, open, onView]);
  const pick = (stage) => {
    setView(stage);
    setChosen((c) => (chatIds.includes(c) ? c : null));
  };
  // In the queue, or else the way into it.
  const at = queue.indexOf(t.id);
  const step = (by) => {
    const next = at < 0 ? queue[by > 0 ? 0 : queue.length - 1] : queue[at + by];
    if (next) onOpenTicket(next);
  };
  const keyRef = useRef(null);
  keyRef.current = (e) => {
    if (isTyping(e.target) || document.querySelector(".backdrop") || e.target.closest?.(".composer, .board-session, [aria-expanded='true']")) return;
    if (e.key === "Escape" && !e.altKey && !e.metaKey && !e.ctrlKey) onClose();
    else if (e.altKey && !e.metaKey && !e.ctrlKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) step(e.key === "ArrowUp" ? -1 : 1);
    else return;
    e.preventDefault();
  };
  useEffect(() => {
    if (!keys) return;
    const onKey = (e) => keyRef.current(e);
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [keys]);
  const s = cardState(t, byId);
  // Who asks, as the bar names them.
  const asker = t.askingSession && (Object.entries(t.sessions || {}).find(([, x]) => x === t.askingSession)?.[0] || (t.parent && t.scopeQuestion ? "parent" : ""));
  const askerName = !asker ? "An agent" : asker === "parent" ? `${t.parent}'s scoper` : `The ${(ROLE_NAME[asker] || asker).toLowerCase()}`;
  const there = t.askingSession && shown === t.askingStage && open && sid === t.askingSession;
  // The document on screen, and the one the ticket's own stage is about.
  const doc = STAGE_VIEW[shown][0];
  const away = doc !== STAGE_VIEW[t.stage][0] && !t.archived && !t.task;

  return (
    <div className={cx("board-ticket", inbox && "narrow")}>
      {/* A path named in the ticket - its documents, its diff, what its agents say - is
          the worktree's, not this checkout's; caught first, so it opens once, there. */}
      <div
        style={{ display: "contents" }}
        onClickCapture={(e) => {
          const a = e.target.closest?.("a.path-link, a[data-path]");
          const at = worktreeAt(t);
          if (!a?.dataset.path || !at || !onOpenFile) return;
          e.preventDefault();
          e.stopPropagation();
          const p = a.dataset.path;
          onOpenFile(p.startsWith(".dv/") ? p : at + p, Number(a.dataset.line) || 0);
        }}
      >
      <div className="board-ticket-head">
        <button className="ghost board-back" title="Back to the board (Esc)" onClick={onClose}>
          <IconBack size={13} />
          Board
        </button>
        <span className="board-id" title={t.branch ? `Branch ${t.branch}` : undefined}>
          {t.id}
        </span>
        <span className="board-ticket-title" title={t.title}>
          {t.title}
        </span>
        <PRBadge t={t} />
        <span className={cx("board-at", needsYou(s) && !t.archived && "needs", s?.kind === "problem" && "problem")} title="The stage the ticket is in, and where it stands">
          {t.task
            ? `Task · ${t.archived ? "archived" : t.stage === "merged" ? "done" : t.doing ? "doing" : "to do"}${s && !["Done", "Doing"].includes(s.text) ? ` · ${s.text}` : ""}`
            : t.archived
            ? `Archived · in ${LABEL[t.stage]}`
            : t.proposed
              ? `Proposed part of ${t.parent}`
              : s?.text.startsWith(LABEL[t.stage])
                ? s.text
                : `In ${LABEL[t.stage]}${s ? ` · ${s.text}` : ""}`}
        </span>
        <span className="spacer" />
        {queue.length > 0 && (
          <span className="board-queue">
            <span className="board-muted">{at < 0 ? `${queue.length} waiting on you` : `${at + 1} of ${queue.length} waiting on you`}</span>
            <button className="ghost" disabled={at === 0} title={`The one before (${altKey}+↑)`} onClick={() => step(-1)}>
              ↑
            </button>
            <button className="ghost" disabled={at === queue.length - 1} title={`The next (${altKey}+↓)`} onClick={() => step(1)}>
              ↓
            </button>
          </span>
        )}
        {/* The Inbox holds your own words until it moves on; past it, the agents' ticket is changed by commenting. */}
        {drives && inbox && !t.archived && !editing && (
          <button className="ghost" aria-label="Edit" title="Edit its title or description" onClick={() => setEditing({ title: t.title, request: t.request || "" })}>
            <IconEdit size={13} />
          </button>
        )}
        {drives && t.archived && (
          <button className="btn" title="Put it back on the board where it was" onClick={() => act(api.patchTicket(t.id, { archived: false }))}>
            Restore
          </button>
        )}
        {/* Moved back to the Inbox, a ticket keeps what its agents did, which this clears too. */}
        {drives && !t.task && (!inbox || t.startedAt || t.children?.length > 0) && !t.parent && t.stage !== "merged" && !t.merging && (
          <button
            className="ghost"
            aria-label="Start over"
            title="Start over: back to the Inbox as you filed it; everything its agents did goes, its parts and slices too"
            onClick={() => {
              const under = (id) => Object.values(byId).filter((x) => x.parent === id).flatMap((x) => [x, ...under(x.id)]);
              const parts = under(t.id).length;
              const family = new Set([t.id, ...under(t.id).map((x) => x.id)]);
              const follows = Object.values(byId).filter((x) => family.has(x.from) && !family.has(x.id)).length;
              const lines = [
                `Start ${t.id} over? It ${inbox ? "stays in" : "goes back to"} the Inbox as you filed it: your title, request, labels, priority and images stay.`,
                `Gone for good: its ticket and plan with their versions, its agents' sessions, comments, answers and reviews, and its worktree and branch.`,
                parts && `Its ${parts} ${t.sliced ? "slices" : "parts"} are deleted the same way.`,
                follows && `The ${follows === 1 ? "follow-up" : `${follows} follow-ups`} you filed from it stay, as tickets of their own; ones suggested and not yet filed go.`,
                t.pr && `Its pull request #${t.pr} stays open on GitHub, with the branch pushed there: close it yourself.`,
              ];
              if (confirm(lines.filter(Boolean).join("\n\n"))) act(api.startOver(t.id)).then(() => setView("inbox"));
            }}
          >
            <IconUndo size={13} />
          </button>
        )}
        {drives && !t.archived && (
          <button className="ghost" aria-label="Archive" title="Archive: out of the board's way; its agents stop, its worktree stays" onClick={() => act(api.patchTicket(t.id, { archived: true }))}>
            <IconArchive size={13} />
          </button>
        )}
        {drives && (
          <button
            className="ghost"
            aria-label="Delete"
            title="Delete the ticket, its worktree and its branch"
            onClick={() => {
              const parts = (t.children || []).filter((id) => byId[id]?.proposed).length;
              const also = parts ? `, and its ${parts === 1 ? "proposed part" : `${parts} proposed parts`}` : "";
              if (!confirm(`Delete ${t.id}? Its worktree and branch go too${also}.`)) return;
              onClose();
              act(api.deleteTicket(t.id));
            }}
          >
            <IconTrash size={13} />
          </button>
        )}
      </div>
      <div className="board-ticket-labels">
        {drives && <PriorityPick t={t} act={act} />}
        {t.task && <DuePick t={t} drives={drives && !t.archived} act={act} />}
        {drives && !inbox && !t.archived && t.stage !== "merged" && <MergePick t={t} act={act} />}
        <LabelEditor labels={t.labels} known={known} onChange={(labels) => act(api.patchTicket(t.id, { labels }))} />
        <Related t={t} byId={byId} onOpen={onOpenTicket} onWaits={drives && !t.archived ? (after) => act(api.patchTicket(t.id, { after })) : undefined} />
      </div>
      {!t.task && <Steps t={t} shown={shown} onPick={pick} />}
      <div ref={splitRef} className={cx("board-split", !open && "folded")} style={open && agentW > 0 ? { gridTemplateColumns: agentColumns(agentW) } : undefined}>
        <div className="board-doc-pane">
          {away && (
            <div className="board-away">
              <span>
                {INDEX[shown] < INDEX[t.stage] ? `Reading ${LABEL[shown]}, which the ticket has moved on from.` : `Reading ${LABEL[shown]} as it was before the ticket went back to ${LABEL[t.stage]}.`} It is in <b>{LABEL[t.stage]}</b>
                {s ? `: ${/^[A-Z][a-z]/.test(s.text) ? s.text.charAt(0).toLowerCase() + s.text.slice(1) : s.text}` : ""}.
              </span>
            </div>
          )}
          {t.askingSession && !there && (
            <div className="board-away asking">
              <span className="board-dot needs" />
              <span>{askerName} is asking you something.</span>
              <button className="primary" onClick={answer}>
                Answer
              </button>
            </div>
          )}
          <Reading key={`${t.id}:${doc}`} id={t.id} doc={doc} on={!editing && (doc === "ticket" || doc === "plan")} version={data.docs?.[doc] ? `${t.startedAt || ""}#${(data.versions?.[doc]?.length || 0) + 1}` : ""}>
            <NothingNote t={t} />
            <Suggested t={t} drives={drives} act={act} known={known} />
            <Parts t={t} byId={byId} onOpen={onOpenTicket} drives={drives && !t.archived} act={act} />
            {editing ? (
              <InboxEdit
                draft={editing}
                onChange={setEditing}
                onCancel={() => setEditing(null)}
                onSave={() => act(api.patchTicket(t.id, { title: editing.title.trim(), request: editing.request })).then(() => setEditing(null))}
              />
            ) : (
            <PendingCode.Provider value={pendingCtx}>
              <Doc t={t} remote={data.remote} docs={data.docs} versions={data.versions} mockups={data.mockups} parent={data.parent} tab={doc} models={models} drives={drives} act={act} reload={data.reload} onSession={choose} onOpenFile={onOpenFile} onSymbol={onSymbol} onOpenCode={onOpenCode} changes={data.changes} commits={data.commits} />
            </PendingCode.Provider>
            )}
          </Reading>
        </div>
        {!open && (
          <div className="board-agent-rail">
            {agents.length > 0 && (
              <button className="ghost board-rail-open" title="Show the agents" onClick={() => setPaneOpen(true)}>
                <IconPanelOpen size={14} />
              </button>
            )}
            {agents.map((a) => (
              <button
                key={a.sid}
                className="board-rail-agent"
                title={a.chat ? "Talk to the agent you opened on this ticket" : a === lent[0] ? `Talk to ${a.label}, which answers the planner's question` : `Talk to the ${a.label.toLowerCase()}`}
                onClick={() => choose(a.sid)}
              >
                {busy(a) && <span className="board-spin" />}
                <span>{a.label}</span>
              </button>
            ))}
            {drives && !t.archived && (
              <button className="ghost board-rail-add" title="Open an agent to talk this ticket over with; it stays with the ticket, on every tab" onClick={openChat}>
                <IconPlus size={14} />
              </button>
            )}
          </div>
        )}
        {open && (
          <div className="board-session-pane">
            <div
              className="side-resize board-agent-resize"
              title="Drag to resize, double-click to reset"
              {...resize}
              onDoubleClick={() => {
                splitRef.current.style.gridTemplateColumns = "";
                setAgentW(0);
              }}
            />
            <div className="board-pane-head">
              {/* At the edge between the panes, which the agents fold away from. */}
              <button className="ghost board-pane-fold" title="Fold the agents to the side, giving the page the room" onClick={() => setPaneOpen(false)}>
                <IconPanelFold size={14} />
              </button>
              {/* A stage two agents work in names both, to switch between. */}
              {agents.length > 1 ? (
                <span className="board-agents">
                  {agents.map((a) => {
                    const on = a.role === current?.role;
                    const spin = busy(a) && <span className="board-spin" />;
                    // A reviewer of several rounds, shown, is its own picker of them.
                    return on && a.rounds?.length > 1 ? (
                      <Picker
                        key={a.sid}
                        button="btn on"
                        down
                        label={
                          <>
                            {spin}
                            {a.label} · {a.rounds.find((r) => r.sid === sid)?.label}
                          </>
                        }
                        title={`Each round's ${a.label.toLowerCase()}, the latest first`}
                        choices={a.rounds.map((r, i) => ({
                          id: r.sid,
                          label: r.working ? (
                            <>
                              <span className="board-spin" />
                              {r.label}
                            </>
                          ) : (
                            r.label
                          ),
                          tag: r.done ? "done" : i === 0 && !r.working ? "latest" : "",
                        }))}
                        value={sid}
                        onPick={setChosen}
                      />
                    ) : (
                      <button key={a.sid} className={cx("btn", on && "on")} onClick={() => setChosen(a.sid)}>
                        {spin}
                        {a.label}
                      </button>
                    );
                  })}
                </span>
              ) : (
                <>
                  {current && busy(current) && <span className="board-spin" />}
                  <span className="board-pane-title">{current?.label || "No agent"}</span>
                </>
              )}
              <span className="spacer" />
              {drives && current?.chat && (
                <button className="ghost board-pane-remove" aria-label={`Remove ${current.label}`} title={`Remove ${current.label} from the ticket`} onClick={() => removeChat(current)}>
                  <IconTrash size={13} />
                </button>
              )}
              {drives && !t.archived && (
                <button className="ghost board-pane-add" title="Open another agent to talk this ticket over with; it stays with the ticket, on every tab" onClick={openChat}>
                  <IconPlus size={14} />
                </button>
              )}
            </div>
            <div className="board-session">
              {sid ? (
                session(sid, current?.chat ? "Talk this ticket over. The agent knows which ticket it is and reads it as it stands, with its code; moving it on stays with its stage agents." : undefined)
              ) : <div className="board-empty">{shown === t.stage ? "No agent has started on this stage yet." : "No agent worked on this stage."}</div>}
            </div>
          </div>
        )}
      </div>
      <Foot t={t} remote={data.remote} drives={drives} models={models} onMove={onMove} act={act} codePending={codePending} onSent={toBuilder} slices={countSlices(data.docs?.plan)} away={away} onGo={() => pick(t.stage)} />
      </div>
    </div>
  );
}

// Steps is the stage strip: how far the ticket is, and which stage is shown.
export function Steps({ t, shown, onPick }) {
  const now = INDEX[t.stage];
  const reached = INDEX[t.reached] ?? -1;
  // The stages questions wait on: a planner can ask while answering the builder.
  const held = (k) => (k === "build" && !!t.question) || (k === "plan" && t.stage === "scope" && !!t.scopeQuestion);
  return (
    <div className="board-steps">
      {STAGES.map(([k, l], i) => {
        // Skipped by where the ticket started, unless it came back to it, as
        // a builder's question takes it to Plan.
        const skip = i > 0 && i < INDEX[t.started] && i !== now && !t.sessions?.[STAGE_VIEW[k][1]];
        const cls = skip ? "skip" : i === now ? "now" : held(k) ? "held" : i < now || i <= reached ? "past" : "";
        const open = canView(t, k);
        return (
          <button
            key={k}
            className={cx("board-step", cls, k === shown && "shown")}
            disabled={!open}
            aria-pressed={k === shown}
            onClick={() => onPick(k)}
            title={open ? `${l}: what it ${skip ? "had" : "wrote"}, and its agent` : skip ? `Skipped: a slice's ticket is its part of the plan, in the Inbox` : `Not reached yet`}
          >
            <span>
              {cls === "past" && <IconCheck size={10} />}
              {l}
              {i === now && <span className="board-step-now">now</span>}
            </span>
          </button>
        );
      })}
    </div>
  );
}

const WORDS_A_MINUTE = 230;

// outlineOf is a document's parts, in order: its headings, a folded section
// as one, and the boxes after it marked data-outline; not what boxes beside
// it, as the parent's ticket, hold.
function outlineOf(root) {
  const items = [];
  for (const el of root.querySelectorAll(".md-preview :is(h1, h2, h3), .md-preview details > summary, [data-outline]")) {
    if (el.matches("[data-outline]")) items.push({ el, name: el.dataset.outline });
    else if (el.closest(".board-box")) continue;
    else if (el.matches("summary")) {
      if (!el.parentElement.parentElement.closest("details")) items.push({ el: el.parentElement, name: el.textContent.trim() });
    } else if (!el.closest("details")) items.push({ el, name: el.textContent.trim(), sub: el.tagName === "H3" });
  }
  // A fold repeated through the document, as each slice's notes for the builder, is no landmark.
  const seen = (name) => items.filter((it) => it.name === name).length;
  return items.filter((it) => it.name && (!it.el.matches("details") || seen(it.name) === 1));
}

// Reading is the stage's page, scrolled. On a document it says where the
// reader is: an outline marking the part they are in and those read, how far
// through and how long is left, and their place, kept by ticket and document,
// come back to quietly while the document is the same version.
function Reading({ id, doc, on, version, children }) {
  const ref = useRef(null);
  const [saved, setSaved] = usePersisted(`board:read:${id}:${doc}`, null, { folder: true });
  const [items, setItems] = useState([]);
  const [at, setAt] = useState({ i: -1, frac: 0 });
  const [words, setWords] = useState(0);
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const restored = useRef(false);
  const saveTimer = useRef(0);

  const measure = useCallback(() => {
    const root = ref.current;
    if (!root) return;
    const max = root.scrollHeight - root.clientHeight;
    const top = root.getBoundingClientRect().top;
    let i = -1;
    const frac = max > 0 ? root.scrollTop / max : 1;
    // At the end, the last part on screen is where they are, however short.
    const line = frac > 0.995 ? root.clientHeight - 24 : 64;
    itemsRef.current.forEach((it, k) => {
      if (it.el.isConnected && it.el.getBoundingClientRect().top - top <= line) i = k;
    });
    setAt({ i, frac });
  }, []);

  useEffect(() => {
    const root = ref.current;
    if (!on || !root) return;
    let frame = 0;
    const build = () => {
      frame = 0;
      setItems(outlineOf(root));
      const main = root.querySelector(".board-commentable, .board-version");
      // Folded parts count too: they are there to be read.
      setWords((main?.textContent || "").split(/\s+/).filter(Boolean).length);
      measure();
    };
    build();
    const mo = new MutationObserver(() => (frame ||= requestAnimationFrame(build)));
    mo.observe(root, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["open"] });
    return () => (mo.disconnect(), cancelAnimationFrame(frame));
  }, [on, measure]);

  // Once the document has come, and is long enough to be where they were.
  useEffect(() => {
    const root = ref.current;
    if (!on || !root || restored.current || !version) return;
    if (!saved || saved.top < 200 || saved.v !== version) {
      restored.current = true;
      return;
    }
    const tryIt = () => {
      if (restored.current || root.scrollHeight - root.clientHeight < saved.top) return false;
      restored.current = true;
      root.scrollTop = saved.top;
      return true;
    };
    if (tryIt()) return;
    const ro = new ResizeObserver(tryIt);
    for (const c of root.children) ro.observe(c);
    const give = setTimeout(() => ((restored.current = true), ro.disconnect()), 4000);
    return () => (ro.disconnect(), clearTimeout(give));
  }, [on, version, saved, items.length]);

  const onScroll = () => {
    measure();
    if (!on || !restored.current) return;
    clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => {
      const root = ref.current;
      if (root) setSaved({ top: Math.round(root.scrollTop), v: version });
    }, 600);
  };
  const go = (el) => {
    const root = ref.current;
    if (el.matches("details")) el.open = true;
    root.scrollTo({ top: el.getBoundingClientRect().top - root.getBoundingClientRect().top + root.scrollTop - 8, behavior: "smooth" });
  };
  const outlined = on && items.length >= 3;
  const left = Math.round(((1 - at.frac) * words) / WORDS_A_MINUTE);
  return (
    <div className={cx("board-reading", outlined && "outlined")}>
      {outlined && (
        <nav className="board-outline" aria-label="Parts of the document">
          <div className="board-outline-where">{at.frac > 0.995 ? "Read to the end" : `${Math.round(at.frac * 100)}%${words >= 300 ? ` · ~${Math.max(1, left)} min left` : ""}`}</div>
          {items.map((it, k) => (
            <button key={k} className={cx(it.sub && "sub", k === at.i && "on", k < at.i && "read")} onClick={() => go(it.el)} title={it.name}>
              {it.name}
            </button>
          ))}
        </nav>
      )}
      <div className="board-doc-body" ref={ref} onScroll={onScroll}>
        {on && (
          <div className="board-progress" aria-hidden="true">
            <i style={{ width: `${at.frac * 100}%` }} />
          </div>
        )}
        {children}
      </div>
    </div>
  );
}

function Markdown({ text, onOpenFile }) {
  const lines = useMemo(() => text.split("\n"), [text]);
  return <MarkdownPreview lines={lines} path="ticket.md" onOpenFile={onOpenFile} />;
}

// Changes is the text `to` rendered with what it changed from `from` marked.
function Changes({ from, to, onOpenFile }) {
  const was = useMemo(() => from.split("\n"), [from]);
  const lines = useMemo(() => to.split("\n"), [to]);
  return <MarkdownPreview lines={lines} was={was} path="ticket.md" onOpenFile={onOpenFile} />;
}

// Versioned is a ticket's document with the texts it had before: stepped
// back through, each read whole or with what its revision changed marked.
// Only the current text takes comments.
function Versioned({ doc, text, versions: given, onOpenFile, children }) {
  const versions = given || [];
  const texts = [...versions.map((v) => v.text), text];
  const [at, setAt] = useState(null); // null is the current text
  const [changes, setChanges] = useState(false);
  const i = at === null || at >= texts.length - 1 ? texts.length - 1 : at;
  const current = i === texts.length - 1;
  const showing = changes && i > 0;
  const ref = useRef(null);
  usePlanMarks(ref, doc === "plan" && (showing || !current));
  const [count, setCount] = useState(0);
  const [step, setStep] = useState(-1);
  useEffect(() => {
    setCount(ref.current?.querySelectorAll("[data-chg]").length || 0);
    setStep(-1);
  }, [showing, i, text]);
  if (!versions.length) return children(text);

  // Asked of the page each time: a grammar loading redraws the marks afresh.
  const go = (by) => {
    const marks = [...(ref.current?.querySelectorAll("[data-chg]") || [])];
    if (!marks.length) return;
    const n = (((step < 0 && by < 0 ? 0 : step + by) % marks.length) + marks.length) % marks.length;
    for (const m of marks) m.classList.toggle("md-chg-at", m === marks[n]);
    marks[n].scrollIntoView({ block: "center", behavior: "smooth" });
    setStep(n);
  };
  return (
    <>
      <div className="board-versions">
        <button className="btn" disabled={i === 0} onClick={() => setAt(i - 1)} title={`The ${doc} before`}>
          ‹
        </button>
        <span>
          Version {i + 1} of {texts.length}
          <span className="board-muted">{current ? " · current" : ` · replaced ${relTime(versions[i].replaced)}`}</span>
        </span>
        <button className="btn" disabled={current} onClick={() => setAt(i + 1 === texts.length - 1 ? null : i + 1)} title={`The ${doc} after`}>
          ›
        </button>
        {i > 0 && (
          <button className={cx("btn", changes && "on")} onClick={() => setChanges((c) => !c)} title={`Mark what version ${i + 1} changed from version ${i}`}>
            Changes
          </button>
        )}
        {showing && (
          <span className="board-versions-nav">
            <span className="board-muted">{count ? `${step >= 0 ? `${step + 1} of ` : ""}${count} change${count === 1 ? "" : "s"}` : "No change"}</span>
            {count > 0 && (
              <>
                <button className="btn" onClick={() => go(-1)} title="The change before">
                  ↑
                </button>
                <button className="btn" onClick={() => go(1)} title="The next change">
                  ↓
                </button>
              </>
            )}
          </span>
        )}
      </div>
      {showing || !current ? (
        <div ref={ref} className={cx("board-version", doc === "plan" && "plan-doc", showing && "doc-changes")}>
          {showing ? <Changes from={texts[i - 1]} to={texts[i]} onOpenFile={onOpenFile} /> : <Markdown text={texts[i]} onOpenFile={onOpenFile} />}
        </div>
      ) : (
        children(text)
      )}
    </>
  );
}

const AUTHOR = { ticket: ["scope", "scope", "scoper"], plan: ["planner", "plan", "planner"], pr: ["builder", "review", "builder"] };

// docOpen is whether doc's author takes the reader's comments now, as the
// server's docOpen decides.
function docOpen(t, doc) {
  const [role, stage] = AUTHOR[doc];
  if (t.archived || !t.sessions?.[role]) return false;
  return t.stage === stage || (doc === "plan" && t.sliced && t.stage === "build" && !t.sessions?.builder);
}

// A plan's slices carry flags - its judgement calls, each a list item led by
// its kind - and what works after each; marked so they stand out from the
// prose. Again whenever the rendered document is redrawn.
const PLAN_FLAGS = { "You chose": "you", "Asks you": "ask", Choice: "choice", "Not in the ticket": "new", Assumes: "assume", Untested: "untested" };
const FLAG_LEAD = new RegExp(`^(${Object.keys(PLAN_FLAGS).join("|")}):`);

// markWorksLine marks "Works after this" written on the line after a slice's
// text, which Markdown runs into the same paragraph: from there to the end.
function markWorksLine(p) {
  const walk = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
  for (let n = walk.nextNode(); n; n = walk.nextNode()) {
    const i = n.data.search(/\nWorks after( this)?:/);
    if (i < 0 || n.parentNode !== p) continue;
    const rest = n.splitText(i + 1);
    const span = document.createElement("span");
    span.className = "plan-works";
    p.insertBefore(span, rest);
    while (span.nextSibling) span.append(span.nextSibling);
    return;
  }
}

function usePlanMarks(ref, on) {
  useEffect(() => {
    const root = ref.current;
    if (!on || !root) return;
    const mark = () => {
      for (const li of root.querySelectorAll(".md-preview li")) {
        const m = FLAG_LEAD.exec(li.textContent.trim());
        if (m && li.dataset.flag !== PLAN_FLAGS[m[1]]) li.dataset.flag = PLAN_FLAGS[m[1]];
      }
      for (const p of root.querySelectorAll(".md-preview p")) {
        if ("works" in p.dataset || p.querySelector(".plan-works")) continue;
        if (/^Works after( this)?:/.test(p.textContent)) p.dataset.works = "";
        else markWorksLine(p);
      }
    };
    mark();
    const mo = new MutationObserver(mark);
    mo.observe(root, { childList: true, subtree: true });
    return () => mo.disconnect();
  }, [ref, on]);
}
const DOC_NAME = { pr: "description" };

// Commentable is a ticket's document the reader can point at, as a file in
// review is: selecting some of it opens a comment box under its block, where
// the comment then stays; or a comment on the whole. They gather until sent
// together to the agent writing it, which revises it and hands it back.
function Commentable({ t, doc, text, drives, act, onOpenFile }) {
  const who = AUTHOR[doc][2];
  const can = drives && docOpen(t, doc);
  const lines = useMemo(() => text.split("\n"), [text]);
  // Kept on disk until sent, so a reload or a restart of dv loses none.
  const [saved, setSaved] = usePref("repo", `board:comments:${t.id}:${doc}`, null);
  const pending = saved?.pending || []; // { key, end, quote, text }, end 0 for the whole
  const draft = saved?.draft || null; // { quote, text }, a comment on the whole
  const setPending = (f) => setSaved((s) => ({ ...s, pending: f(s?.pending || []) }));
  const setDraft = (d) => setSaved((s) => ({ ...s, draft: d }));
  const [composing, setComposing] = useState(null);
  const [editing, setEditing] = useState(null); // { key, text }, a pending comment being changed
  const startComment = useCallback(
    (side, start, end, selected, excerpt) => setComposing({ side, start, end, quote: lines.slice(start - 1, end), selected, excerpt }),
    [lines],
  );
  const keep = (c) => setPending((p) => [...p, { key: String(Date.now() + Math.random()), ...c }]);
  const remove = (c) => setPending((p) => p.filter((x) => x.key !== c.key));
  const save = () => {
    setPending((p) => p.map((x) => (x.key === editing.key ? { ...x, text: editing.text } : x)));
    setEditing(null);
  };
  const box = ({ quote, text, onText, onCancel, onDone, done }) => (
    <div className="board-comment draft">
      {quote && <blockquote>{quote}</blockquote>}
      <textarea
        autoFocus
        rows={3}
        value={text}
        placeholder={`What should the ${who} change?`}
        onChange={(e) => onText(e.target.value)}
        onKeyDown={(e) => (e.key === "Enter" && (e.metaKey || e.ctrlKey) ? text.trim() && onDone() : e.key === "Escape" && (e.stopPropagation(), onCancel()))}
      />
      <div className="board-comment-acts">
        <button className="btn" onClick={onCancel}>
          Cancel
        </button>
        <button className="btn" disabled={!text.trim()} onClick={onDone}>
          {done}
        </button>
      </div>
    </div>
  );
  const card = (c) =>
    editing?.key === c.key ? (
      box({ quote: c.quote, text: editing.text, onText: (text) => setEditing({ key: c.key, text }), onCancel: () => setEditing(null), onDone: save, done: "Save" })
    ) : (
      <div className="board-comment">
        {c.quote && <blockquote>{c.quote}</blockquote>}
        <p>{c.text}</p>
        <span className="board-comment-tools">
          <button className="board-comment-x" title="Edit this comment" onClick={() => setEditing({ key: c.key, text: c.text })}>
            <IconEdit size={12} />
          </button>
          <button className="board-comment-x" title="Take this comment back" onClick={() => remove(c)}>
            ×
          </button>
        </span>
      </div>
    );
  const notes = pending.filter((c) => c.end).map((c) => ({ key: c.key, line: c.end, node: card(c) }));
  const add = () => {
    if (draft.text.trim()) keep({ end: 0, quote: draft.quote, text: draft.text });
    setDraft(null);
  };
  const send = () => act(api.commentTicket(t.id, doc, pending.map(({ quote, text }) => ({ quote, text }))).then(() => setSaved(null)));
  const rootRef = useRef(null);
  usePlanMarks(rootRef, doc === "plan");
  return (
    <div className={cx("board-commentable", doc === "plan" && "plan-doc")} ref={rootRef}>
      <MarkdownDocument
        lines={lines}
        path={`${doc}.md`}
        onOpenFile={onOpenFile}
        composing={can ? composing : null}
        setComposing={setComposing}
        onStartComment={can ? startComment : undefined}
        onComment={async ({ endLine, quote, excerpt, body }) => keep({ end: endLine, quote: (excerpt || quote?.join("\n") || "").trim(), text: body })}
        notes={notes}
      />
      {can && (
        <div className="board-comments">
          {pending.filter((c) => !c.end).map((c) => (
            <div key={c.key}>{card(c)}</div>
          ))}
          {draft ? (
            box({ quote: draft.quote, text: draft.text, onText: (text) => setDraft({ ...draft, text }), onCancel: () => setDraft(null), onDone: add, done: "Add comment" })
          ) : (
            <div className="board-comment-acts">
              <span className="board-muted">Select text to comment on it, or</span>
              <button className="btn" onClick={() => setDraft({ quote: "", text: "" })}>
                comment on the whole {DOC_NAME[doc] || doc}
              </button>
              <span className="spacer" />
              {pending.length > 0 && (
                <button className="primary" onClick={send}>
                  Send {pending.length} comment{pending.length === 1 ? "" : "s"} to the {who}
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// onOpenFile opens a path the document names in the ticket's worktree, which
// has the code it was written about, whatever the main checkout has.
// Asked is the questions the builder put to the planner, or the planner to the
// scoper: the one waiting, and those answered, which the document took in.
const ASKED = {
  builder: { open: "question", from: "Build", waits: "the build waits", during: "build", answerer: "planner" },
  planner: { open: "scopeQuestion", from: "Plan", waits: "the plan waits", during: "planning", answerer: "scoper" },
};

// AskedOpen is the question waiting, as it was put, at the top of the page.
function AskedOpen({ t, asker, onOpenFile }) {
  const a = ASKED[asker];
  const open = t[a.open];
  if (!open) return null;
  return (
    <div className="board-box open">
      <div className="board-box-head">
        Question from {a.from} · {a.waits}
      </div>
      <Markdown text={open.text} onOpenFile={onOpenFile} />
    </div>
  );
}

// listed is an answer typed as "1) … 2) …" on one line, as the list it is.
const listed = (text) => (/^\s*1\)\s/.test(text) ? text.replace(/(^|\s)(\d+)\)\s/g, (_, at, n) => `${at ? "\n" : ""}${n}. `) : text);

// AskedDone is the questions answered, folded under the document: it took
// the answers in, so they are its history.
function AskedDone({ t, asker, onOpenFile }) {
  const a = ASKED[asker];
  const done = (t.answered || []).filter((q) => (q.asker || "builder") === asker);
  const [open, setOpen] = useState(false);
  if (!done.length) return null;
  const byYou = done.every((q) => q.by === "you");
  return (
    <div className="board-box board-asked" data-outline={byYou ? "Decided with you" : `Answered during ${a.during}`}>
      <div className="board-box-head board-review-head">
        <button className="board-fold" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? <IconChevronDown size={10} /> : <IconChevron size={10} />}
          {byYou ? "Decided with you" : `Answered during ${a.during}`}
        </button>
        <span className="board-muted">
          {done.length === 1 ? `the ${asker}'s question` : `${done.length} of the ${asker}'s questions`}, taken into the {asker === "planner" ? "ticket" : "plan"}
        </span>
      </div>
      {open &&
        done.map((q, i) => (
          <div key={i} className="board-qa">
            <div className="board-qa-who">The {asker} asked</div>
            <Markdown text={q.text} onOpenFile={onOpenFile} />
            <div className="board-qa-who">{q.by === "you" ? "You answered" : `The ${a.answerer} answered, from ${q.source}`}</div>
            <div className="board-qa-answer">
              <Markdown text={listed(q.answer)} onOpenFile={onOpenFile} />
            </div>
          </div>
        ))}
    </div>
  );
}

// OriginalRequest is the reader's words the ticket began from: the page until
// a ticket is written from them, then under it, out of the way already.
// Checklist is a task's steps: ticked, added, changed and taken off here, or
// by its agent. What is changed shows at once, ahead of the board's next read.
function Checklist({ t, drives, act }) {
  const [shown, setShown] = useState(null); // the list as last changed here
  const pending = useRef(0);
  const [adding, setAdding] = useState("");
  const [editing, setEditing] = useState(-1);
  const items = shown ?? t.checklist ?? [];
  const save = (list) => {
    setShown(list);
    pending.current++;
    act(api.patchTicket(t.id, { checklist: list })).finally(() => --pending.current || setShown(null));
  };
  if (!items.length && !drives) return null;
  const done = items.filter((c) => c.done).length;
  const add = () => {
    if (!adding.trim()) return;
    save([...items, { text: adding.trim() }]);
    setAdding("");
  };
  return (
    <div className="board-checklist">
      <h4>
        Checklist
        {items.length > 0 && <span className="board-col-n">{done} of {items.length}</span>}
      </h4>
      {items.map((c, i) => (
        <div key={i} className={cx("board-check", c.done && "done")}>
          <input type="checkbox" checked={!!c.done} disabled={!drives} aria-label={c.text} onChange={() => save(items.with(i, { ...c, done: !c.done }))} />
          {editing === i ? (
            <input
              autoFocus
              className="board-check-edit"
              defaultValue={c.text}
              onBlur={(e) => {
                setEditing(-1);
                const text = e.target.value.trim();
                if (text && text !== c.text) save(items.with(i, { ...c, text }));
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") e.currentTarget.blur();
                else if (e.key === "Escape") (e.stopPropagation(), (e.currentTarget.value = c.text), e.currentTarget.blur());
              }}
            />
          ) : (
            <span className="board-check-text" onClick={() => drives && setEditing(i)}>
              {c.text}
            </span>
          )}
          {drives && (
            <button className="ghost board-check-x" aria-label={`Take off "${c.text}"`} title="Take it off" onClick={() => save(items.filter((_, k) => k !== i))}>
              <IconX size={10} />
            </button>
          )}
        </div>
      ))}
      {drives && (
        <input
          className="board-check-add"
          value={adding}
          placeholder={items.length ? "Add a step" : "Add the steps it takes, one at a time"}
          onChange={(e) => setAdding(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") add();
            else if (e.key === "Escape") (e.stopPropagation(), setAdding(""), e.currentTarget.blur());
          }}
          onBlur={add}
        />
      )}
    </div>
  );
}

// TaskDoc is a task's Markdown document, which the reader writes here and
// its agent with `dv ticket write ticket`; each saving keeps the last.
function TaskDoc({ t, text, versions, drives, act, reload, onOpenFile }) {
  const [draft, setDraft] = useState(null);
  // Leaving it keeps what was written; only Cancel drops it. The editor stays
  // until the saved text is there to show in its place.
  const save = () =>
    draft.trim() === (text || "").trim()
      ? setDraft(null)
      : act(api.patchTicket(t.id, { doc: draft }))
          .then(() => reload?.())
          .then(() => setDraft(null));
  if (draft !== null) {
    return (
      <div className="board-task-doc" onBlur={(e) => !e.currentTarget.contains(e.relatedTarget) && save()}>
        <h4>Document</h4>
        <textarea
          autoFocus
          className="board-task-edit"
          rows={18}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (((e.metaKey || e.ctrlKey) && e.key === "Enter") || e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              save();
            }
          }}
          placeholder="Markdown: notes, links, what to send, a draft to work on"
        />
        <div className="board-edit-foot">
          <button className="btn" onClick={() => setDraft(null)}>
            Cancel
          </button>
          <button className="primary" onClick={save} title={`Save (${isMac ? "⌘" : "Ctrl"}+Enter)`}>
            Save
          </button>
        </div>
      </div>
    );
  }
  // A click edits it, but not one that follows a link, works its versions, or
  // ends a selection being copied.
  const edit = (e) => {
    if (!drives || e.target.closest("a, button, input, details > summary") || String(window.getSelection() || "")) return;
    setDraft(text || "");
  };
  return (
    <div className="board-task-doc">
      <h4>Document</h4>
      <div className={cx("board-task-body", drives && "editable")} title={drives ? "Click to edit" : undefined} onClick={edit}>
        {text ? (
          <Versioned doc="ticket" text={text} versions={versions} onOpenFile={onOpenFile}>
            {(shown) => <Markdown text={shown} onOpenFile={onOpenFile} />}
          </Versioned>
        ) : (
          <p className="board-muted">{drives ? "Click to write notes or a draft, or open an agent with + to draft it with you." : "Nothing yet."}</p>
        )}
      </div>
    </div>
  );
}

function OriginalRequest({ text, after, onOpenFile, head = "Original request" }) {
  return (
    <div className="board-orig-wrap" data-outline={after ? head : undefined}>
      <h4>{head}</h4>
      <div className="board-orig">
        <Markdown text={text} onOpenFile={onOpenFile} />
      </div>
    </div>
  );
}

// NothingNote is an agent's finding that the ticket needs no change, with its
// evidence: for the reader to close it on, and after, why it closed.
export function NothingNote({ t }) {
  if (!t.nothing) return null;
  return (
    <div className="board-box board-nothing">
      <div className="board-box-head board-review-head">
        <span className="board-nothing-head">{t.stage === "merged" ? "Closed with no change" : "Nothing to do"}</span>
        <span className="board-muted">from the {ROLE_NAME[t.nothing.by]?.toLowerCase() || t.nothing.by}</span>
      </div>
      <div className="board-nothing-why">{t.nothing.why}</div>
    </div>
  );
}

// Parts is what a split or sliced ticket waits for, each part where it
// stands. Before the split is approved they are proposals, dropped here.
export function Parts({ t, byId, onOpen, drives, act }) {
  const [open, setOpen] = useState(null);
  const kids = (t.children || []).map((id) => byId[id]).filter(Boolean);
  if (!kids.length) return null;
  const merged = kids.filter((k) => k.stage === "merged").length;
  const done = merged === kids.length;
  const shown = open ?? !done;
  const noun = t.sliced ? "slices" : "parts";
  const say =
    !t.split && !t.sliced
      ? `${kids.length} proposed parts · they start at Plan once you approve the split`
      : done
        ? `All ${kids.length} ${noun} ${t.sliced ? "in" : "merged"}`
        : `Waits for ${kids.length} ${noun} · ${merged} ${t.sliced ? "in" : "merged"}`;
  return (
    <div className="board-box board-parts">
      <div className="board-box-head board-review-head">
        <button className="board-fold" aria-expanded={shown} onClick={() => setOpen(!shown)}>
          {shown ? <IconChevronDown size={10} /> : <IconChevron size={10} />}
          {say}
        </button>
      </div>
      {shown &&
        kids.map((k) => {
          const s = k.stage === "merged" ? { kind: "merged", text: "Merged" } : k.proposed ? null : cardState(k, byId);
          return (
            <div key={k.id} className="board-part">
              <button className="board-part-link" title={`Open ${k.id}`} onClick={() => onOpen(k.id)}>
                <span className="board-id">{k.id}</span>
                <span className="board-part-title">{k.slice ? `${k.slice}. ${k.title}` : k.title}</span>
                {!k.proposed && k.stage !== "merged" && <span className="board-muted">{LABEL[k.stage]}</span>}
                {s && (
                  <span className={cx("board-state", s.kind)} title={s.short && s.text}>
                    {s.kind === "merged" ? <IconCheck size={10} /> : <StateGlyph kind={s.kind} need={needOf(k, s)} sliced={s.sliced} />}
                    <span className="board-state-text">{s.short || s.text}</span>
                  </span>
                )}
              </button>
              {k.proposed && drives && (
                <button className="ghost board-related-x" title="Drop this part" onClick={() => confirm(`Drop ${k.id}, “${k.title}”, from the split?`) && act(api.deleteTicket(k.id))}>
                  <IconX size={10} />
                </button>
              )}
            </div>
          );
        })}
    </div>
  );
}

// Suggested is the follow-ups the ticket's agents offered, each to read, file
// to the Inbox or dismiss.
export function Suggested({ t, drives, act, known = [] }) {
  const [open, setOpen] = useState(null);
  const [editing, setEditing] = useState(null); // { id, title, request }
  const list = t.suggestions || [];
  if (!list.length) return null;
  return (
    <div className="board-box board-suggested">
      {list.map((s) => (
        <div key={s.id}>
          <div className="board-box-head board-review-head">
            <button className="board-fold" aria-expanded={open === s.id} onClick={() => setOpen(open === s.id ? null : s.id)}>
              {open === s.id ? <IconChevronDown size={10} /> : <IconChevron size={10} />}
              Suggested follow-up · {s.title}
            </button>
            <span className="board-muted">from the {ROLE_NAME[s.by]?.toLowerCase() || s.by}</span>
            <span className="spacer" />
            {drives && editing?.id !== s.id && (
              <>
                <button
                  className="btn"
                  title="Change its title and request before filing it"
                  onClick={() => (setEditing({ id: s.id, title: s.title, request: s.request || "" }), setOpen(s.id))}
                >
                  Edit
                </button>
                <button className="btn" onClick={() => act(api.suggestion(t.id, s.id, false))}>
                  Dismiss
                </button>
                <button className="btn" title="Put it in the Inbox as a follow-up of this ticket" onClick={() => act(api.suggestion(t.id, s.id, true))}>
                  File
                </button>
              </>
            )}
          </div>
          {editing?.id === s.id ? (
            <InboxEdit
              draft={editing}
              rows={5}
              onChange={setEditing}
              onCancel={() => setEditing(null)}
              onSave={() => act(api.editSuggestion(t.id, s.id, editing.title.trim(), editing.request).then(() => setEditing(null)))}
            />
          ) : (
            open === s.id && <Markdown text={s.request} />
          )}
          {drives ? (
            <LabelEditor labels={s.labels} known={known} onChange={(labels) => act(api.labelSuggestion(t.id, s.id, labels))} />
          ) : (
            <Labels labels={s.labels} />
          )}
        </div>
      ))}
    </div>
  );
}

// Background is the ticket a sub-ticket is part of, which holds the problem,
// edge cases and decisions the part doesn't repeat; folded, as it is read once.
function Background({ parent, onOpenFile }) {
  const [open, setOpen] = useState(false);
  if (!parent) return null;
  return (
    <div className="board-box">
      <div className="board-box-head board-review-head">
        <button className="board-fold" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
          {open ? <IconChevronDown size={10} /> : <IconChevron size={10} />}
          Background · from {parent.id}, which this is part of
        </button>
      </div>
      {open && <Markdown text={parent.ticket || ""} onOpenFile={onOpenFile} />}
    </div>
  );
}

// Mockups are the pages made to show how the ticket's UI should look, live
// here and full size on asking.
function Mockups({ paths }) {
  if (!paths?.length) return null;
  return (
    <div className="board-mockups">
      <h4>Mock-ups</h4>
      {paths.map((p) => (
        <Shown key={p} file={{ path: p, title: p.slice(p.lastIndexOf("/") + 1, -".html".length), rest: "" }} root="" />
      ))}
    </div>
  );
}

export function Doc({ t, remote, docs, versions, mockups, parent, changes, commits, tab, models, drives, act, reload, onSession, onOpenFile: open, onSymbol: lookUp, onOpenCode }) {
  const at = worktreeAt(t);
  const onOpenFile = open && ((path, line) => open(at + path, line));
  // Cmd/Ctrl+click on a name in the changes finds it in the worktree.
  const onSymbol = lookUp && at && ((name, path) => lookUp(name, at + path));
  const take = (files) =>
    readImages(files).then((got) => act(Promise.all(got.map((img) => api.addTicketImage(t.id, { mediaType: img.mediaType, data: img.data })))));
  // A page images are pasted or dropped on, for the ticket.
  const takesImages = {
    className: "board-doc",
    // Focusable, so a paste after clicking in it comes here.
    tabIndex: -1,
    onPaste: (e) => {
      const files = drives ? pasted(e) : [];
      if (!files.length || e.target.closest("input, textarea")) return;
      e.preventDefault();
      take(files);
    },
    onDragOver: (e) => drives && e.preventDefault(),
    onDrop: (e) => {
      const files = drives ? dropped(e) : [];
      if (!files.length) return;
      e.preventDefault();
      take(files);
    },
  };
  if (tab === "request") {
    // A slice's ticket is its section of the plan, revised with it.
    if (t.slice) {
      return (
        <div {...takesImages}>
          <Background parent={parent} onOpenFile={onOpenFile} />
          <CommentLog t={t} doc="ticket" drives={drives} act={act} />
          {docs?.ticket ? (
            <Versioned doc="ticket" text={docs.ticket} versions={versions?.ticket} onOpenFile={onOpenFile}>
              {(text) => <Commentable t={t} doc="ticket" text={text} drives={drives} act={act} onOpenFile={onOpenFile} />}
            </Versioned>
          ) : (
            t.request && <OriginalRequest text={t.request} onOpenFile={onOpenFile} />
          )}
          <TicketImages t={t} drives={drives} act={act} />
        </div>
      );
    }
    // A part's text is its ticket, which its parent's scoper wrote.
    if (t.parent) {
      return (
        <div className="board-doc">
          <p className="board-muted">{`A part of ${t.parent}, written by its scoper; it never went through the Inbox.`}</p>
        </div>
      );
    }
    if (t.task) {
      return (
        <div {...takesImages}>
          {t.request && <OriginalRequest head="Description" text={t.request} onOpenFile={onOpenFile} />}
          <Checklist t={t} drives={drives && !t.archived} act={act} />
          <TaskDoc t={t} text={docs?.ticket} versions={versions?.ticket} drives={drives && !t.archived} act={act} reload={reload} onOpenFile={onOpenFile} />
          <TicketImages t={t} drives={drives} act={act} />
        </div>
      );
    }
    return (
      <div {...takesImages}>
        {t.request ? <OriginalRequest text={t.request} onOpenFile={onOpenFile} /> : <p className="board-muted">Filed with a title alone.</p>}
        {t.stage === "inbox" && !docs?.ticket && <p className="board-muted">Scope turns this into the full ticket: the problem, what's out, edge cases, and how you'll know it's done.</p>}
        <TicketImages t={t} drives={drives} act={act} />
      </div>
    );
  }
  if (tab === "ticket") {
    return (
      <div {...takesImages}>
        {/* Until the scoper writes the ticket, the reader's words are the page; after, they come under it. A part's text is its ticket, not a request in the reader's words. */}
        {t.request && !t.parent && !docs?.ticket && <OriginalRequest text={t.request} onOpenFile={onOpenFile} />}
        <AskedOpen t={t} asker="planner" />
        <Background parent={parent} onOpenFile={onOpenFile} />
        <CommentLog t={t} doc="ticket" drives={drives} act={act} />
        {docs?.ticket ? (
          <Versioned doc="ticket" text={docs.ticket} versions={versions?.ticket} onOpenFile={onOpenFile}>
            {(text) => (
              <Commentable t={t} doc="ticket" text={text} drives={drives} act={act} onOpenFile={onOpenFile} />
            )}
          </Versioned>
        ) : (
          <p className="board-muted">The scoper hasn't written the ticket yet.</p>
        )}
        {docs?.ticket && <Mockups paths={mockups} />}
        <AskedDone t={t} asker="planner" onOpenFile={onOpenFile} />
        {t.request && !t.parent && docs?.ticket && <OriginalRequest text={t.request} after onOpenFile={onOpenFile} />}
        <TicketImages t={t} drives={drives} act={act} />
      </div>
    );
  }
  if (tab === "plan") {
    return (
      <div className="board-doc">
        <PlanReview t={t} models={models} drives={drives} act={act} onSession={onSession} />
        <AskedOpen t={t} asker="builder" />
        {/* A part's question waits in Plan, the stage on screen. */}
        {t.stage === "plan" && <AskedOpen t={t} asker="planner" />}
        <CommentLog t={t} doc="plan" drives={drives} act={act} />
        {docs?.plan ? (
          <Versioned doc="plan" text={docs.plan} versions={versions?.plan} onOpenFile={onOpenFile}>
            {(text) => (
              <Commentable t={t} doc="plan" text={text} drives={drives} act={act} onOpenFile={onOpenFile} />
            )}
          </Versioned>
        ) : (
          <p className="board-muted">The planner hasn't written the plan yet.</p>
        )}
        {/* A ticket begun at Plan has its interface, and so its mock-ups, from the planner. */}
        {!docs?.ticket && <Mockups paths={mockups} />}
        <AskedDone t={t} asker="builder" onOpenFile={onOpenFile} />
      </div>
    );
  }
  return <CodeTab t={t} remote={remote} docs={docs} versions={versions} changes={changes} commits={commits} models={models} drives={drives} act={act} onSession={onSession} onOpenFile={onOpenFile} onSymbol={onSymbol} onOpenCode={onOpenCode} />;
}

// CodeTab is Build and Your review: the agent review, the pull request, the
// reviewer's walkthrough of the branch and the branch's changes, which the
// step walked to is marked and scrolled to in.
function CodeTab({ t, remote, docs, versions, changes, commits, models, drives, act, onSession, onOpenFile, onSymbol, onOpenCode }) {
  const guide = useMemo(() => parseGuide(t, docs?.guide), [t.guideRound, t.rounds?.length, docs?.guide]);
  const [step, setStep] = useState(null);
  const [returned, setReturned] = useState(0); // asks the changes back to the step
  const focus = guide && step != null ? guide.steps[step] : null;
  return (
    <div className="board-doc">
      <Review t={t} models={models} drives={drives} act={act} onSession={onSession} />
      {remote && <PullRequest t={t} text={docs?.pr || ""} versions={versions?.pr} drives={drives} act={act} onOpenFile={onOpenFile} />}
      {guide ? (
        <Guide t={t} guide={guide} step={step} onStep={setStep} onCode={onOpenCode && changes ? () => onOpenCode(changes, t.sessions?.builder, step, t.id) : undefined} />
      ) : (
        <AskGuide t={t} drives={drives} act={act} />
      )}
      {guide && step != null && <GuideStep t={t} guide={guide} step={step} onStep={setStep} onOpenFile={onOpenFile} onReturn={() => setReturned((n) => n + 1)} />}
      <CodeChanges t={t} range={changes} commits={commits} focus={focus} returned={returned} drives={drives} act={act} onOpenFile={onOpenFile} onSymbol={onSymbol} onOpenCode={onOpenCode} />
    </div>
  );
}

// parseGuide is the ticket's walkthrough while it is the current round's, and
// in the shape walked: one written as stories before has none.
export const parseGuide = (t, text) => {
  try {
    const g = t.guideRound && t.guideRound === t.rounds?.length && text ? JSON.parse(text) : null;
    return g?.steps?.length ? g : null;
  } catch {
    return null;
  }
};

// stepPlaces is a step's place, by file, as the diff marks it: its lines, by
// the new side, and in old the lines deleted among them, with those it
// replaced at its start, given fd, the file's diff.
export function stepPlaces(step, fd) {
  if (!step) return null;
  const old = [];
  const lines = fd?.ops ? flatten(fd.ops) : [];
  const end = Math.max(step.start, step.end || step.start);
  let i = lines.findIndex((l) => l.n >= 0 && l.n + 1 >= step.start);
  if (i >= 0) {
    while (i > 0 && lines[i - 1].t === "d") i--;
    for (; i < lines.length && !(lines[i].n >= 0 && lines[i].n + 1 > end); i++) if (lines[i].t === "d") old.push(lines[i].o + 1);
  }
  return new Map([[step.file, [{ ...step, old }]]]);
}

// stepAim is where a step is scrolled to in the diff root: its first line
// just under what is pinned over the diff (the strip, the step bar, the
// file's head), or the whole step centred in the room left, if it fits.
export function stepAim(root, section, step) {
  const first = section.querySelector(`[data-line="${step.start}"][data-side="new"]`);
  if (!laidOut(first)) return null;
  const last = section.querySelector(`[data-line="${step.end || step.start}"][data-side="new"]`);
  const css = getComputedStyle(root);
  const px = (v) => parseFloat(css.getPropertyValue(v)) || 0;
  const over = px("--inset") + px("--pin") + px("--file-head-h") + 8;
  const room = root.clientHeight - over;
  const span = laidOut(last) ? last.getBoundingClientRect().bottom - first.getBoundingClientRect().top : Infinity;
  return yOf(root, first, over + (span < room - 32 ? (room - span) / 2 : 16));
}

// usePinBar is a ref for a step bar pinned over a diff, which gives the
// diff's pane its height as --pin, for the files' heads to pin below it.
export function usePinBar() {
  const pinned = useRef(null);
  return useCallback((el) => {
    const was = pinned.current;
    was?.ro.disconnect();
    was?.on.style.removeProperty("--pin");
    pinned.current = null;
    const on = el?.closest(".content, .board-doc-body");
    if (!on) return;
    const ro = new ResizeObserver(() => on.style.setProperty("--pin", `${el.offsetHeight}px`));
    ro.observe(el);
    pinned.current = { ro, on };
  }, []);
}

// useStepScroll brings the step, in the diff under within, into view.
// Chased, not scrolled to once: the rows passed on the way are drawn as they
// come near and change height, which stopped a smooth scroll part-way, in
// another file.
function useStepScroll(places, within, ready, again) {
  useEffect(() => {
    const [file, looks] = places ? [...places][0] : [];
    if (!file) return;
    const sectionOf = () => document.querySelector(`${within} .file[data-path="${CSS.escape(file)}"]`);
    let root = sectionOf()?.parentElement;
    while (root && !/(auto|scroll)/.test(getComputedStyle(root).overflowY)) root = root.parentElement;
    if (!root) return;
    return chase(root, () => {
      const s = sectionOf();
      if (!s) return null;
      const y = stepAim(root, s, looks[0]);
      return y != null ? { y, final: true } : { y: yOf(root, s, 0), final: false };
    });
  }, [places, within, ready, again]);
}

// useGuideMarks marks, within root (the page if none), the lines a step's
// places cover, deleted ones too, as the diff draws them: a stripe beside
// them, which leaves the shades saying added and deleted to be read.
// As a stylesheet of the lines, not classes on them: a diff redrawing its rows
// would drop a class, never a rule. id keeps the ticket's and the Code view's
// apart; within scopes the rule to that diff.
export function useGuideMarks(id, places, within = "") {
  useEffect(() => {
    if (!places) return;
    const rules = [];
    for (const [file, looks] of places) {
      const at = (side, n) => `${within} .file[data-path="${CSS.escape(file)}"] .cell[data-side="${side}"][data-line="${n}"] > .code`;
      for (const l of looks) {
        const end = Math.min(Math.max(l.start, l.end || l.start), l.start + 400);
        for (let n = l.start; n <= end; n++) rules.push(at("new", n));
        for (const n of (l.old || []).slice(0, 400)) rules.push(at("old", n));
      }
    }
    const el = document.createElement("style");
    el.id = id;
    // Drawn in the gutter's padding, not over the code: a wrapped line starts at its edge.
    el.textContent = `${rules.join(",\n")} { border-left: 3px solid var(--accent); margin-left: -3px; }`;
    document.head.appendChild(el);
    return () => el.remove();
  }, [id, places, within]);
}

// useTicketGuide is the ticket a diff is the branch of, as "Open in Code view"
// sets it, or the pull request of, with its reviewer's guide while that is
// current.
// It is { t, guide, commits, changes }: the walkthrough null if it has none
// current, its commits newest first, and its branch's whole range. A scope set
// on a stretch of its commits names the ticket itself, as `ticket`.
export function useTicketGuide(scope) {
  const id = scope?.ticket || "";
  const branch = !id && scope?.kind === "custom" && scope.rev.includes("...") ? scope.rev.slice(scope.rev.indexOf("...") + 3) : "";
  const pr = !id && scope?.kind === "pr" ? Number(scope.rev) : 0;
  const [found, setFound] = useState(null);
  useEffect(() => {
    setFound(null);
    if (!id && !branch && !pr) return;
    let live = true;
    (id ? api.ticket(id) : api.board().then((b) => {
      const t = b.tickets.find((x) => (branch ? x.branch === branch : x.pr === pr));
      return t && api.ticket(t.id);
    }))
      .then((d) => {
        if (!live || !d?.ticket) return;
        setFound({ t: d.ticket, guide: parseGuide(d.ticket, d.docs?.guide), commits: d.commits || [], changes: d.changes });
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [id, branch, pr]);
  return found;
}

// The walkthrough's parts, in the order walked.
const GUIDE_PARTS = { users: "What users see", internals: "How it works", tests: "What the tests guarantee" };

// useSeen is the walkthrough's steps the reader has been to, kept with the
// ticket so a walk picks up where it stopped, here or in the Code view.
const useSeen = (t) => usePref("repo", `board:walk:${t.id}:${t.guideRound}`, []);
// useWalkAt is the step the reader was last on, which Resume goes back to;
// null once the walk is finished.
const useWalkAt = (t) => usePref("repo", `board:walk-at:${t.id}:${t.guideRound}`, null);

// Guide is the reviewer's walkthrough of the branch for the reader: its steps
// in order, under the part each belongs to, and what can be skimmed. A step
// picked is walked to; the ones been to are ticked. onCode takes the walk to
// the Code view, where the diff has the whole width.
export function Guide({ t, guide, step, onStep, onCode }) {
  const [seen] = useSeen(t);
  const [at] = useWalkAt(t);
  // Folded to its line: the list is for jumping, the step bar for walking.
  const [open, setOpen] = useState(false);
  const [skimOpen, setSkimOpen] = useState(false);
  const steps = guide.steps || [];
  const skim = guide.skim || [];
  const done = steps.filter((_, i) => seen.includes(i)).length;
  const left = at != null && at < steps.length;
  const resume = left ? at : Math.max(0, steps.findIndex((_, i) => !seen.includes(i)));
  const go = (i) => {
    onStep(i);
    setOpen(false);
  };
  return (
    <section className={cx("guide", !open && "folded")}>
      <header className="guide-head">
        <button className="guide-fold" aria-expanded={open} onClick={() => setOpen((o) => !o)} title={open ? "Fold the steps away" : "Every step, to jump to"}>
          {open ? <IconChevronDown size={10} /> : <IconChevron size={10} />}
          <span className="guide-title">Walkthrough</span>
        </button>
        <span className="guide-progress" title={`${done} of ${steps.length} steps read`}>
          <i style={{ width: `${(100 * done) / Math.max(1, steps.length)}%` }} />
        </span>
        <span className="guide-count">
          {done}/{steps.length}
        </span>
        <span className="spacer" />
        {onCode && (
          <button className="ghost guide-code" title="Walk through it in the Code view, side by side if it fits" onClick={onCode}>
            In Code view
          </button>
        )}
        {step == null && (
          <button className="btn" onClick={() => go(resume)} title={left ? `Back to step ${at + 1}, where you left off` : undefined}>
            {done === 0 ? "Start" : left || done < steps.length ? "Resume" : "Walk again"}
          </button>
        )}
      </header>
      {open && (
      <ol className="guide-steps">
        {steps.map((s, i) => (
          <Fragment key={i}>
            {s.part !== steps[i - 1]?.part && <li className="guide-part">{GUIDE_PARTS[s.part] || s.part}</li>}
            <li className={cx("guide-row", i === step && "on", seen.includes(i) && "done")}>
              <button onClick={() => go(i)}>
                <span className="guide-badge">{seen.includes(i) && i !== step ? <IconCheck size={11} /> : i + 1}</span>
                <span className="guide-row-title">{s.title}</span>
                <span className="guide-row-file">
                  {s.file.slice(s.file.lastIndexOf("/") + 1)}:{s.start}
                </span>
              </button>
            </li>
          </Fragment>
        ))}
      </ol>
      )}
      {open && skim.length > 0 && (
        <div className="guide-skim">
          <button className="guide-skim-head" aria-expanded={skimOpen} onClick={() => setSkimOpen((o) => !o)}>
            {skimOpen ? <IconChevronDown size={10} /> : <IconChevron size={10} />}
            Skim · {skim.length} file{skim.length === 1 ? "" : "s"}
          </button>
          {skimOpen && (
            <ul className="guide-places">
              {skim.map((k, i) => (
                <li key={i}>
                  <span className="guide-place quiet">{k.file}</span>
                  <span className="guide-check">{k.why}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}

// AskGuide is a walkthrough to ask the reviewer for, in Guide's place, once
// the agent review has settled: rounds settle without one.
function AskGuide({ t, drives, act }) {
  const round = t.rounds?.[t.rounds.length - 1];
  if (!drives || t.archived || t.stage !== "review" || round?.phase !== "done" || !t.sessions?.reviewer) return null;
  return (
    <section className="guide folded">
      <header className="guide-head">
        <span className="guide-title">Walkthrough</span>
        <span className="spacer" />
        {t.guideAsked ? (
          <span className="board-muted">The reviewer is writing it…</span>
        ) : (
          <button className="btn" onClick={() => act(api.askGuide(t.id))} title="The reviewer walks you through the change step by step: what users see, how it works, then the tests">
            Write one
          </button>
        )}
      </header>
    </section>
  );
}

// GuideStep is the step walked to, pinned over the changes while they are
// read: what happens there, what to check, or for a test what it guarantees
// and leaves unchecked; and the way on. onReturn brings the changes back to
// the step, scrolled away from; a step in a file the branch doesn't change
// isn't in them, and opens the file instead.
export function GuideStep({ t, guide, step, onStep, onOpenFile, onReturn }) {
  const [seen, setSeen] = useSeen(t);
  const [, setAt] = useWalkAt(t);
  const pin = usePinBar();
  const barRef = useRef(null);
  const steps = guide.steps || [];
  const s = steps[step];
  const last = step === steps.length - 1;
  const next = () => (last && setAt(null), onStep(last ? null : step + 1));
  const prev = () => step > 0 && onStep(step - 1);
  useEffect(() => {
    if (!s) return;
    if (!seen.includes(step)) setSeen((d) => [...d, step]);
    setAt(step);
  }, [step]);
  // Alt+→ and Alt+← walk on and back, the bar's Next and Back, unless
  // something is open over the bar or a box is being typed in.
  const keys = useRef();
  keys.current = { next, prev };
  useEffect(() => {
    const onKey = (e) => {
      if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || (e.key !== "ArrowRight" && e.key !== "ArrowLeft")) return;
      const bar = barRef.current;
      const over = [...document.querySelectorAll(".backdrop")].pop();
      if (!bar?.offsetParent || isTyping(e.target) || (over && !over.contains(bar))) return;
      e.preventDefault(); // the browser's Back and Forward
      e.key === "ArrowRight" ? keys.current.next() : keys.current.prev();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  if (!s) return null;
  const lines = `${s.start}${s.end > s.start ? `–${s.end}` : ""}`;
  const open = () => onOpenFile?.(s.file, s.start);
  const back = s.context || !onReturn ? open : onReturn;
  return (
    <div
      className="guide-step"
      ref={(el) => {
        barRef.current = el;
        pin(el);
      }}
    >
      <div className="guide-step-head">
        <span className="guide-step-part" title={GUIDE_PARTS[s.part] || s.part}>
          {step + 1}/{steps.length}
        </span>
        <button className="guide-step-title" onClick={back} title={s.context ? `Open ${s.file}` : "Back to this step's lines"}>
          {s.title}
        </button>
        <button className="guide-place" onClick={back} title={s.context ? `Open ${s.file} at ${lines}, which the branch doesn't change` : `Back to ${s.file}:${lines}`}>
          {s.file.slice(s.file.lastIndexOf("/") + 1)}
          <span>:{lines}</span>
        </button>
        {s.context ? (
          <span className="guide-context">context</span>
        ) : (
          <button className="ghost guide-open" onClick={open} title={`Open the whole of ${s.file} at ${lines}`}>
            <IconOpenOut size={12} />
          </button>
        )}
        <span className="spacer" />
        <button className="ghost" disabled={step === 0} onClick={prev} title={`The step before (${altKey}+←)`}>
          Back
        </button>
        <button className="btn" onClick={next} title={last ? "Done walking" : `The next step (${altKey}+→)`}>
          {last ? "Finish" : "Next"}
        </button>
        <button className="ghost guide-step-x" title="Stop walking; the changes stay as they are" onClick={() => onStep(null)}>
          <IconX size={12} />
        </button>
      </div>
      {s.say && <p className="guide-say">{s.say}</p>}
      <dl className="guide-facts">
        {s.check && (
          <>
            <dt>Check</dt>
            <dd>{s.check}</dd>
          </>
        )}
        {s.proves && (
          <>
            <dt>Guarantees</dt>
            <dd>{s.proves}</dd>
          </>
        )}
        {s.misses && (
          <>
            <dt>Leaves out</dt>
            <dd>{s.misses}</dd>
          </>
        )}
      </dl>
    </div>
  );
}

// PullRequest is the builder's title and description for the pull request,
// read and commented on before the reader publishes it, and once open, its
// link. Folded until asked for: the code is what's read first.
function PullRequest({ t, text, versions, drives, act, onOpenFile }) {
  const [shown, setOpen] = useState(false);
  if (!text && !t.pr) return null;
  return (
    <div className="board-box">
      <div className="board-box-head board-review-head">
        <button className="board-fold" aria-expanded={shown} onClick={() => setOpen(!shown)}>
          {shown ? <IconChevronDown size={10} /> : <IconChevron size={10} />}
          Pull request · {t.prTitle || t.title}
        </button>
        {t.pr ? <PRBadge t={t} /> : <span className="board-muted">not opened yet</span>}
      </div>
      {shown &&
        (text ? (
          <Versioned doc="pr" text={text} versions={versions} onOpenFile={onOpenFile}>
            {(now) => <Commentable t={t} doc="pr" text={now} drives={drives} act={act} onOpenFile={onOpenFile} />}
          </Versioned>
        ) : (
          <p className="board-muted">The builder hasn't written its description.</p>
        ))}
      {shown && <CommentLog t={t} doc="pr" drives={drives} act={act} />}
    </div>
  );
}

// CommentLog is the reader's comments on a document once sent, with what its
// author answered to each: the reader replies, or resolves one they're done
// with. Folded, but for an answer waiting to be read.
function CommentLog({ t, doc, drives, act }) {
  // Folded or not as the reader left it on this ticket; till then, open on answers to read.
  const [open, setOpen] = usePref("repo", `board:comments-open:${t.id}:${doc}`, null);
  const [showResolved, setShowResolved] = useState(false);
  const list = (t.comments || []).filter((c) => c.doc === doc);
  if (!list.length) return null;
  const who = AUTHOR[doc][2];
  const withAuthor = (c) => !c.resolved && c.thread[c.thread.length - 1]?.by === "you";
  const live = list.filter((c) => !c.resolved);
  const done = list.filter((c) => c.resolved);
  const waiting = live.filter(withAuthor).length;
  const answered = live.length - waiting;
  const shown = open ?? answered > 0;
  // A reply goes to the author while the ticket is in its stage, where it can act on it.
  const canReply = drives && docOpen(t, doc);
  return (
    <div className="board-box board-comment-log">
      <div className="board-box-head board-review-head">
        <button className="board-fold" aria-expanded={shown} onClick={() => setOpen(!shown)}>
          {shown ? <IconChevronDown size={10} /> : <IconChevron size={10} />}
          Your comments · {list.length}
          {waiting > 0 && ` · ${waiting} with the ${who}`}
          {answered > 0 && ` · ${answered} answered`}
          {done.length > 0 && ` · ${done.length} resolved`}
        </button>
      </div>
      {shown && (
        <>
          <ol className="board-comment-list">
            {live.map((c) => (
              <CommentItem key={c.id} t={t} c={c} who={who} canReply={canReply} drives={drives} act={act} />
            ))}
          </ol>
          {done.length > 0 && (
            <button className="board-fold board-comment-done" aria-expanded={showResolved} onClick={() => setShowResolved((o) => !o)}>
              {showResolved ? <IconChevronDown size={10} /> : <IconChevron size={10} />}
              Resolved · {done.length}
            </button>
          )}
          {showResolved && (
            <ol className="board-comment-list resolved">
              {done.map((c) => (
                <CommentItem key={c.id} t={t} c={c} who={who} drives={drives} act={act} />
              ))}
            </ol>
          )}
        </>
      )}
    </div>
  );
}

// CommentItem is one comment's turns, and the reader's next one.
function CommentItem({ t, c, who, canReply, drives, act }) {
  const [draft, setDraft] = useState(null);
  const send = () => draft?.trim() && act(api.replyComment(t.id, c.id, { text: draft })).then(() => setDraft(null));
  const resolve = (resolved) => act(api.replyComment(t.id, c.id, { resolved }));
  return (
    <li className="board-comment">
      {c.quote && <blockquote className="board-comment-quote">{c.quote}</blockquote>}
      {c.thread.map((p, i) => (
        <div key={i} className={cx("board-comment-post", p.by === "you" ? "mine" : "theirs")}>
          <span className="board-comment-by">
            {p.by === "you" ? "You" : ROLE_NAME[p.by] || p.by}
            {p.kind && <span className={cx("board-comment-kind", p.kind)}>{p.kind}</span>}
          </span>
          <span className="board-comment-text">{p.text}</span>
        </div>
      ))}
      {c.thread[c.thread.length - 1]?.by === "you" && !c.resolved && <span className="board-muted">With the {who}.</span>}
      {draft != null ? (
        <div className="board-comment-reply">
          <textarea
            autoFocus
            rows={3}
            value={draft}
            placeholder={`Reply to the ${who}`}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => (e.metaKey || e.ctrlKey) && e.key === "Enter" && send()}
          />
          <div className="board-edit-foot">
            <button className="btn" onClick={() => setDraft(null)}>
              Cancel
            </button>
            <button className="primary" disabled={!draft.trim()} onClick={send}>
              Send to the {who}
            </button>
          </div>
        </div>
      ) : (
        drives && (
          <div className="board-comment-acts">
            {!c.resolved && canReply && (
              <button className="ghost" onClick={() => setDraft("")}>
                Reply
              </button>
            )}
            <button className="ghost" onClick={() => resolve(!c.resolved)}>
              {c.resolved ? "Reopen" : "Resolve"}
            </button>
          </div>
        )
      )}
    </li>
  );
}

// CodeCommentLog is the reader's comments on the branch's code in one place,
// as a document's are: each thread's lines, its turns, and where it stands,
// state(thread) being unsent, with, answered or resolved. A click on one
// takes the changes to it.
function CodeCommentLog({ id, threads, state, canReply, onAction, onJump }) {
  const [open, setOpen] = usePref("repo", `board:comments-open:${id}:code`, null);
  const [showResolved, setShowResolved] = useState(false);
  const live = threads.filter((th) => !th.resolved);
  const done = threads.filter((th) => th.resolved);
  const count = (s) => live.filter((th) => state(th) === s).length;
  const unsent = count("unsent");
  const withBuilder = count("with");
  const answered = count("answered");
  const shown = open ?? (answered > 0 || unsent > 0);
  const item = (th) => <CodeCommentItem key={th.id} th={th} st={state(th)} canReply={canReply} onAction={onAction} onJump={onJump} />;
  return (
    <div className="board-box board-comment-log">
      <div className="board-box-head board-review-head">
        <button className="board-fold" aria-expanded={shown} onClick={() => setOpen(!shown)}>
          {shown ? <IconChevronDown size={10} /> : <IconChevron size={10} />}
          Your comments on the code · {threads.length}
          {unsent > 0 && ` · ${unsent} not sent`}
          {withBuilder > 0 && ` · ${withBuilder} with the builder`}
          {answered > 0 && ` · ${answered} answered`}
          {done.length > 0 && ` · ${done.length} resolved`}
        </button>
      </div>
      {shown && (
        <>
          <ol className="board-comment-list">{live.map(item)}</ol>
          {done.length > 0 && (
            <button className="board-fold board-comment-done" aria-expanded={showResolved} onClick={() => setShowResolved((o) => !o)}>
              {showResolved ? <IconChevronDown size={10} /> : <IconChevron size={10} />}
              Resolved · {done.length}
            </button>
          )}
          {showResolved && <ol className="board-comment-list resolved">{done.map(item)}</ol>}
        </>
      )}
    </div>
  );
}

// CodeCommentItem is one thread on the code: where, its turns, the reader's next.
function CodeCommentItem({ th, st, canReply, onAction, onJump }) {
  const [draft, setDraft] = useState(null);
  const send = () => draft?.trim() && Promise.resolve(onAction({ type: "reply", thread: th, body: draft.trim() })).then(() => setDraft(null));
  const lines = th.endLine > th.startLine ? `${th.startLine}-${th.endLine}` : th.startLine;
  return (
    <li className="board-comment">
      <button className="board-comment-loc" title="Show it in the changes" onClick={() => onJump(th)}>
        {th.file}:{lines}
        {th.side === "old" && " (before the branch)"}
      </button>
      {th.quote?.length > 0 && <blockquote className="board-comment-quote board-comment-code">{th.quote.join("\n")}</blockquote>}
      {th.comments.map((c) => (
        <div key={c.id} className={cx("board-comment-post", c.author === "you" || !c.author ? "mine" : "theirs")}>
          <span className="board-comment-by">{c.author === "you" || !c.author ? "You" : ROLE_NAME[c.author] || c.author}</span>
          <span className="board-comment-text">{c.body}</span>
        </div>
      ))}
      {st === "unsent" && <span className="board-muted">Not sent to the builder yet.</span>}
      {st === "with" && <span className="board-muted">With the builder.</span>}
      {draft != null ? (
        <div className="board-comment-reply">
          <textarea
            autoFocus
            rows={3}
            value={draft}
            placeholder="Reply; it goes to the builder with your next comments"
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              e.stopPropagation();
              if ((e.metaKey || e.ctrlKey) && e.key === "Enter") send();
            }}
          />
          <div className="board-edit-foot">
            <button className="btn" onClick={() => setDraft(null)}>
              Cancel
            </button>
            <button className="primary" disabled={!draft.trim()} onClick={send}>
              Reply
            </button>
          </div>
        </div>
      ) : (
        onAction && (
          <div className="board-comment-acts">
            {!th.resolved && canReply && (
              <button className="ghost" onClick={() => setDraft("")}>
                Reply
              </button>
            )}
            <button className="ghost" onClick={() => onAction({ type: "resolve", thread: th, resolved: !th.resolved })}>
              {th.resolved ? "Reopen" : "Resolve"}
            </button>
          </div>
        )
      )}
    </li>
  );
}

const NO_THREADS = [];
// The narrowest the changes go side by side; half the dialog is narrower.
const SPLIT_WIDTH = 1000;

// useCommitRange is the stretch of a ticket's commits its changes are read
// across, the ticket's and the Code view's alike: { from, to }, the commit
// read after and the last one read, null for the branch's start and latest.
// Unset, it is the stage's: since the reader's last review, else all.
export const useCommitRange = (id) => usePref("repo", `board:commits:${id}`, null);

// readRange is that stretch for ticket t, its commits oldest first, the shas
// checked against them.
export function readRange(t, oldest, picked) {
  const has = (sha) => sha && oldest.some((c) => c.sha === sha);
  const lastReviewed = has(t.reviewedAt) && oldest[oldest.length - 1]?.sha !== t.reviewedAt ? t.reviewedAt : null;
  if (!picked) return { from: t.stage === "review" ? lastReviewed : null, to: null, lastReviewed };
  return { from: has(picked.from) ? picked.from : null, to: has(picked.to) ? picked.to : null, lastReviewed };
}

// commitRev is the diff range of that stretch: from the trunk, or from after
// `from`, to the branch's latest commit, or `to`.
// Shas cut short, as the Code view's header shows the range.
export const commitRev = (base, branch, from, to) => {
  const end = to ? to.slice(0, 12) : branch;
  return from ? `${from.slice(0, 12)}..${end}` : `${base}...${end}`;
};

// UNCOMMITTED is the last stop of a comparison that runs on to a working
// tree with work not yet committed.
export const UNCOMMITTED = { uncommitted: true, sha: "uncommitted" };

// stretchOf is the handles of { from, to } over stops: from the commit read
// after, null for the start; to the last commit read, null for the end.
export function stretchOf(stops, from, to) {
  const n = stops.length;
  const lo = from ? stops.findIndex((c) => c.sha === from) + 1 : 0;
  const hi = to ? stops.findIndex((c) => c.sha === to) : n - 1;
  return { lo: Math.min(Math.max(lo, 0), n - 1), hi: hi < 0 ? n - 1 : hi };
}

// pickOf is the { from, to } of handles lo and hi over stops.
export const pickOf = (stops, lo, hi) => ({ from: lo === 0 ? null : stops[lo - 1].sha, to: hi === stops.length - 1 ? null : stops[hi].sha });

// CommitRange picks the stretch of a comparison read: two handles on a slider
// of its stops, the commits oldest first and uncommitted work last. Ending
// before the last stop, the code is as it was then, where comments, held to
// the code as it stands, can't go. shortcuts are { label, title, run }.
export function CommitRange({ stops, lo, hi, onPick, shortcuts = [], locked }) {
  const ticks = useId();
  const n = stops.length;
  const hasU = !!stops[n - 1]?.uncommitted;
  const c = n - (hasU ? 1 : 0); // the commits
  const and = hasU && hi === n - 1 ? " and uncommitted changes" : "";
  const what =
    hasU && lo === n - 1
      ? "Only the uncommitted changes"
      : lo === 0 && hi === n - 1
        ? `All ${c} commit${c === 1 ? "" : "s"}${and}`
        : hi >= c - 1
          ? `The last ${c - lo} of ${c} commits${and}`
          : `Commits ${lo + 1}–${hi + 1} of ${c}`;
  // A thumb's centre travels between half its width (8px) from each end, not the slider's edges.
  const at = (i) => `calc(8px + (100% - 16px) * ${i / Math.max(1, n - 1)})`;
  const name = (s) =>
    s.uncommitted ? (
      "the uncommitted changes"
    ) : (
      <>
        <code>{s.short}</code> {s.subject}
      </>
    );
  const tip = (s) => (s.uncommitted ? "Not committed yet" : `${s.short} ${s.subject}${s.when ? ` · ${s.when}` : ""}`);

  // The slider drags its handles itself: the inputs' own would leave the top one
  // to take the pointer when they meet, which can't pass the other. Met, the
  // first move's direction picks the end ("either" until then).
  const slider = useRef(null);
  const drag = useRef(null);
  const stopAt = (x) => {
    const r = slider.current.getBoundingClientRect();
    return Math.round(Math.min(1, Math.max(0, (x - r.left - 8) / (r.width - 16))) * (n - 1));
  };
  const move = (end, i) => {
    const [l, h] = end === "lo" ? [Math.min(i, hi), hi] : [lo, Math.max(i, lo)];
    if (l !== lo || h !== hi) onPick(l, h);
  };
  const down = (e) => {
    if (locked || e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    const i = stopAt(e.clientX);
    const end = lo !== hi ? (i - lo < hi - i ? "lo" : "hi") : i < lo ? "lo" : i > hi ? "hi" : "either";
    drag.current = end;
    if (end !== "either") move(end, i);
  };
  const drift = (e) => {
    if (!drag.current) return;
    const i = stopAt(e.clientX);
    if (drag.current === "either") {
      if (i === lo) return;
      drag.current = i < lo ? "lo" : "hi";
    }
    move(drag.current, i);
  };
  const up = () => (drag.current = null);

  return (
    <div className={cx("board-commits", locked && "locked")}>
      <span
        ref={slider}
        className="board-commits-slider"
        title={locked ? "The walkthrough reads all of them" : undefined}
        onPointerDown={down}
        onPointerMove={drift}
        onPointerUp={up}
        onPointerCancel={up}
      >
        <span className="board-commits-track" />
        <span className="board-commits-fill" style={{ left: at(lo), right: `calc(100% - ${at(hi)})` }} />
        <input
          type="range"
          min={0}
          max={n - 1}
          value={lo}
          list={ticks}
          disabled={locked}
          aria-label="The first commit read"
          onChange={(e) => onPick(Math.min(Number(e.target.value), hi), hi)}
        />
        <input
          type="range"
          min={0}
          max={n - 1}
          value={hi}
          disabled={locked}
          aria-label="The last commit read"
          onChange={(e) => onPick(lo, Math.max(Number(e.target.value), lo))}
        />
        <datalist id={ticks}>
          {stops.map((s, i) => (
            <option key={s.sha} value={i} />
          ))}
        </datalist>
      </span>
      <span className="board-commits-what">{what}</span>
      {/* Each end is also picked by name, which a long branch's ticks are too close to pick by. */}
      {[
        ["from", lo, 0, hi, (i) => onPick(i, hi)],
        ["to", hi, lo, n - 1, (i) => onPick(lo, i)],
      ].map(([word, at, min, max, set]) => (
        <span key={word} className="board-commits-from" title={tip(stops[at])}>
          <Picker
            button="mini board-commits-pick"
            label={
              <span className="board-commits-pick-label">
                {word} {name(stops[at])}
              </span>
            }
            title={`The ${word === "from" ? "first" : "last"} ${stops[at].uncommitted ? "stop" : "commit"} read`}
            choices={stops
              .map((s, i) => ({ id: String(i), label: s.uncommitted ? "Uncommitted changes" : `${s.short} ${s.subject}`, tag: s.when }))
              .slice(min, max + 1)
              .reverse()}
            value={String(at)}
            down
            search={max - min > 8 ? "Find a commit" : undefined}
            onPick={(i) => !locked && set(Number(i))}
          />
        </span>
      ))}
      {!locked &&
        shortcuts.map((s) => (
          <button key={s.label} className="link" title={s.title} onClick={s.run}>
            {s.label}
          </button>
        ))}
      {!locked && (lo !== 0 || hi !== n - 1) && (
        <button className="link" onClick={() => onPick(0, n - 1)}>
          All
        </button>
      )}
      {hi !== n - 1 && <span className="board-commits-note">An earlier state of the code: comments go on the latest, so they're off here.</span>}
    </div>
  );
}

const sameSet = (set, files) => set.size === files.length && files.every((f) => set.has(f.path));

// CodeChanges is what the ticket's branch changes since it left the trunk,
// file by file as the Code view shows it; in Build, its worktree's too, as the
// builder makes them, marking the files not committed yet. Comments on its
// lines are the repository's review threads under the branch's range, so the
// Code view has them too; unresolved, they go to the builder together.
function CodeChanges({ t, range, commits, focus, returned, drives, act, onOpenFile, onSymbol, onOpenCode }) {
  const building = t.stage === "build" && !!t.worktree && range?.includes("...");
  // The stretch of its commits read, shared with the Code view. Back in their
  // review, the reader starts where they left off; a walkthrough goes over the
  // whole. Ending before the latest, it is read only.
  const oldest = useMemo(() => [...(commits || [])].reverse(), [commits]);
  const [picked, setPicked] = useCommitRange(t.id);
  const read = readRange(t, oldest, picked);
  const from = focus ? null : read.from;
  const to = focus ? null : read.to;
  const scope = useMemo(() => {
    const base = range?.slice(0, range.indexOf("..."));
    // Building, up to the worktree as it stands, uncommitted edits and all.
    if (building && !to) return { kind: "custom", rev: from ? `${from}..` : `${base}...`, in: t.id, own: !!from };
    return { kind: "custom", rev: commitRev(base, t.branch, from, to), in: building ? t.id : undefined, own: !!from };
  }, [range, building, from, to, t.id, t.branch]);
  const [uncommitted, setUncommitted] = useState(() => new Set());
  // Its stops: the commits, then in Build the builder's work not yet committed.
  const hasU = building && uncommitted.size > 0;
  const stops = useMemo(() => [...oldest, ...(hasU ? [UNCOMMITTED] : [])], [oldest, hasU]);
  const { lo, hi } = stretchOf(stops, from, to);
  const earlier = hi !== stops.length - 1; // read only: comments go on the code as it stands
  const [diff, setDiff] = useState(null); // { files, scope } or { error }
  const [fds, setFds] = useState({});
  // The walkthrough's step walked to, marked and scrolled to in the changes.
  const stepFd = focus && fds[focus.file]?.fd;
  const places = useMemo(() => stepPlaces(focus, stepFd), [focus, stepFd]);
  useGuideMarks("guide-marks-ticket", places, ".board-changes");
  const pin = useMemo(() => focus && { start: focus.start, end: focus.end }, [focus]);
  useStepScroll(places, ".board-changes", !!diff?.files, returned);
  const [threads, setThreads] = useState(NO_THREADS);
  const [collapsed, setCollapsed] = useState(() => new Set());
  // A step in a folded file opens it.
  useEffect(() => {
    if (focus) setCollapsed((c) => (c.has(focus.file) ? new Set([...c].filter((p) => p !== focus.file)) : c));
  }, [focus]);
  const [composing, setComposing] = useState(null);
  const [contextLines] = usePref("user", "context", 3);
  const [wrap] = usePersisted("wrap", false);
  // The repository's file filters, as the Code view has them and shared with
  // it; the box narrows the list for now, and isn't kept.
  const [hideGenerated, setHideGenerated] = usePref("repo", "hideGenerated", false);
  const [pathFilter, setPathFilter] = usePref("repo", "pathFilter", NO_FILTER);
  const [paused, setPaused] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [narrow, setNarrow] = useState("");
  // Side by side, as the Code view has it, once there is the room: the agents folded away.
  const [viewPicked] = usePersisted("view", "split");
  const boxRef = useRef(null);
  const [roomy, setRoomy] = useState(false);
  useEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setRoomy(e.contentRect.width >= SPLIT_WIDTH));
    ro.observe(el);
    return () => ro.disconnect();
  }, [!range]);
  const view = roomy && viewPicked === "split" ? "split" : "unified";
  const seen = useRef("");
  const loadThreads = useCallback(() => api.threads().then((r) => setThreads(r.threads || NO_THREADS), () => {}), []);
  useEffect(() => {
    if (!range) return;
    let live = true;
    seen.current = ""; // another range is new files, whatever their counts
    // The list is cheap; the files are fetched again only when it changes.
    const load = () => {
      if (building)
        api.diffList({ kind: "working", in: t.id }).then(
          (w) => live && setUncommitted((had) => (sameSet(had, w.files) ? had : new Set(w.files.map((f) => f.path)))),
          () => {},
        );
      return api.diffList(scope).then(
        async (d) => {
          if (!live) return;
          setDiff(d);
          // The version too: an edit can leave a file's counts as they were.
          const sig = d.scope?.newAt + d.version + JSON.stringify(d.files.map((f) => [f.path, f.additions, f.deletions]));
          if (sig === seen.current) return;
          seen.current = sig;
          const got = d.files.length ? await api.diffFiles(scope, d.files.map((f) => f.path)) : {};
          if (live) setFds(got);
        },
        (e) => live && setDiff({ error: e.message }),
      );
    };
    load();
    loadThreads();
    const tick = setInterval(() => document.visibilityState === "visible" && load(), 5000);
    return () => {
      live = false;
      clearInterval(tick);
    };
  }, [range, scope, building, t.id, loadThreads]);

  // The branch's range, building or not, so comments made in Build are there in review.
  const label = range;
  const mine = useMemo(() => threads.filter((th) => th.scope === label && !th.origin), [threads, label]);
  const byFile = useMemo(() => {
    const m = new Map();
    for (const th of mine) m.set(th.file, [...(m.get(th.file) || []), th]);
    return m;
  }, [mine]);
  // Open threads the builder hasn't had, or that the reader has added to since
  // it last did, are theirs to send; those it has and hasn't answered are
  // with it. It answers in the thread, and the reader resolves it.
  const sentAt = new Map((t.codeThreads || []).map((s) => [s.id, s.sent]));
  const lastBy = (th) => th.comments[th.comments.length - 1]?.author;
  const pending = mine.filter((th) => !th.resolved && (!sentAt.has(th.id) || (th.comments.length > sentAt.get(th.id) && lastBy(th) !== "builder")));
  const withBuilder = mine.filter((th) => !th.resolved && sentAt.has(th.id) && th.comments.length <= sentAt.get(th.id) && lastBy(th) !== "builder").length;
  const stateOf = (th) => (th.resolved ? "resolved" : pending.includes(th) ? "unsent" : lastBy(th) === "builder" ? "answered" : "with");
  // A comment picked in the list, brought into view in the changes: its file
  // unfolded and shown whatever hides it, at the code as it stands.
  const [jumpTo, setJumpTo] = useState(null); // { id, file, line }
  const jump = (th) => {
    setCollapsed((c) => (c.has(th.file) ? new Set([...c].filter((p) => p !== th.file)) : c));
    if (earlier) setPicked(pickOf(stops, lo, stops.length - 1));
    setJumpTo({ id: th.id, file: th.file, line: th.side === "old" ? 0 : th.startLine });
  };
  useEffect(() => {
    const box = boxRef.current;
    if (!jumpTo || !box) return;
    let root = box.parentElement;
    while (root && !/(auto|scroll)/.test(getComputedStyle(root).overflowY)) root = root.parentElement;
    if (!root) return;
    return chase(root, () => {
      const el = box.querySelector(`[data-thread="${CSS.escape(jumpTo.id)}"]`);
      if (el && laidOut(el)) return { y: yOf(root, el, 120), final: true };
      const s = box.querySelector(`.file[data-path="${CSS.escape(jumpTo.file)}"]`);
      return s ? { y: yOf(root, s, 0), final: false } : null;
    });
  }, [jumpTo]);
  const onComment = useCallback(async (payload) => {
    const th = await api.createThread({ scope: label, ...payload });
    loadThreads();
    return th;
  }, [label, loadThreads]);
  const onThreadAction = useCallback(
    async ({ type, thread, ...a }) => {
      if (type === "jump") return;
      if (type === "reply") await api.reply(thread.id, a.body);
      else if (type === "resolve") await api.setResolved(thread.id, a.resolved);
      else if (type === "editComment") await api.editComment(thread.id, a.commentId, a.body);
      else if (type === "deleteComment") {
        if (thread.comments.length === 1 && !confirm("Delete this comment? The thread goes with it.")) return;
        await api.deleteComment(thread.id, a.commentId);
      }
      loadThreads();
    },
    [loadThreads],
  );
  const toggle = useCallback((path) => setCollapsed((c) => {
    const n = new Set(c);
    n.has(path) ? n.delete(path) : n.add(path);
    return n;
  }), []);
  // A thread sent before goes again with only what the reader added since.
  const send = () =>
    act(
      api
        .codeComments(
          t.id,
          pending.map((th) => ({
            thread: th.id, file: th.file, start: th.startLine, end: th.endLine, side: th.side,
            quote: (th.quote || []).join("\n"),
            text: th.comments.slice(sentAt.get(th.id) || 0).map((c) => c.body).join("\n\n"),
          })),
        )
        .then(loadThreads),
    );
  const canSend = drives && !t.archived && !!t.sessions?.builder && ["build", "review"].includes(t.stage);
  // Told to the ticket, whose foot offers them in place of approving.
  const { tell, sent } = useContext(PendingCode) || {};
  const sendNow = useRef(send);
  sendNow.current = send;
  const unsent = canSend ? pending.length : 0;
  useEffect(() => {
    tell?.(unsent ? { count: unsent, send: () => sendNow.current() } : null);
  }, [tell, unsent]);
  useEffect(() => () => tell?.(null), [tell]);

  if (!range) return <p className="board-muted">{t.branch ? "The branch is gone; its pull request keeps the changes." : "No branch yet."}</p>;
  const all = diff?.files || [];
  const add = all.reduce((n, f) => n + (f.additions || 0), 0);
  const del = all.reduce((n, f) => n + (f.deletions || 0), 0);
  // The walkthrough's file is shown whatever the filters say.
  const keep = focus?.file || jumpTo?.file;
  const filtered = applyFileFilters(all, { hideGenerated, pathFilter, paused, keep });
  const boxFilter = listFilter(narrow);
  const files = boxFilter ? filtered.files.filter((f) => f.path === keep || boxFilter(f.path)) : filtered.files;
  const byBox = filtered.files.length - files.length;
  const hidden = filtered.hiddenGenerated + filtered.filteredOut;
  const filtersOn = !!(hideGenerated || pathFilter.include.trim() || pathFilter.exclude.trim());
  return (
    <div className="board-changes" ref={boxRef}>
      <div className="board-changes-head">
        <h4>Changes</h4>
        {diff && !diff.error && (
          <span className="board-muted">
            {all.length} file{all.length === 1 ? "" : "s"} · <span className="add">+{add}</span> <span className="del">-{del}</span>
            {building
              ? uncommitted.size > 0 && (
                  <span title="Changed in the builder's worktree and not committed yet: it is still working on them">
                    {" "}· {uncommitted.size} not committed yet
                  </span>
                )
              : t.stage === "build" && " · committed so far"}
          </span>
        )}
        <span className="spacer" />
        <input
          className="board-changes-filter"
          type="search"
          value={narrow}
          placeholder="Filter files"
          title="Part of a path, or a glob: *.go, src/**/*.ts. Separate several with commas; start one with ! to hide what it matches."
          onChange={(e) => setNarrow(e.target.value)}
          onKeyDown={(e) => e.stopPropagation()}
        />
        <button
          className={cx("ghost", filtersOn && !paused && "on")}
          aria-expanded={filtersOpen}
          title="Hide generated files, or pick the files to include or exclude - the repository's filters, which the Code view shares"
          onClick={() => setFiltersOpen((o) => !o)}
        >
          <IconFilter size={13} />
        </button>
        {onOpenCode && (
          <button className="btn" title={`See ${range} in the Code view, its comments going to the builder`} onClick={() => onOpenCode(range, t.sessions?.builder, undefined, t.id)}>
            Open in Code view
          </button>
        )}
        {withBuilder > 0 && (
          <span className="board-muted" title="Sent; its answers come as replies in the threads">
            {withBuilder} comment{withBuilder === 1 ? "" : "s"} with the builder
          </span>
        )}
        {canSend && pending.length > 0 && (
          <button className="primary" title={t.stage === "build" ? "The builder takes them now" : "Sends the ticket back to Build with them"} onClick={() => send().then(() => sent?.())}>
            Send {pending.length} comment{pending.length === 1 ? "" : "s"} to the builder
          </button>
        )}
      </div>
      {mine.length > 0 && <CodeCommentLog id={t.id} threads={mine} state={stateOf} canReply={canSend} onAction={drives ? onThreadAction : null} onJump={jump} />}
      {stops.length > 1 && (
        <CommitRange
          stops={stops}
          lo={lo}
          hi={hi}
          onPick={(l, h) => setPicked(pickOf(stops, l, h))}
          locked={!!focus}
          shortcuts={
            read.lastReviewed && (from !== read.lastReviewed || earlier)
              ? [{ label: "Since your last review", title: "What the builder did after you sent it back", run: () => setPicked({ from: read.lastReviewed, to: null }) }]
              : []
          }
        />
      )}
      {filtersOpen && (
        <PathFilterPanel
          hideGenerated={hideGenerated}
          onHideGenerated={(v) => (setPaused(false), setHideGenerated(v))}
          generatedCount={all.filter((f) => f.generated).length}
          pathFilter={pathFilter}
          onPathFilter={(f) => (setPaused(false), setPathFilter(f))}
        />
      )}
      {/* Nothing hidden without saying so, and how to see it. */}
      {(hidden > 0 || byBox > 0) && (
        <div className={cx("filter-note", paused && "paused")}>
          <span>
            {paused ? `Filters paused: ${hidden} would be hidden` : `${hidden + byBox} hidden`} (
            {[
              filtered.hiddenGenerated && `${filtered.hiddenGenerated} generated`,
              filtered.filteredOut && `${filtered.filteredOut} excluded`,
              byBox && `${byBox} by the filter box`,
            ]
              .filter(Boolean)
              .join(", ")}
            )
          </span>
          {hidden > 0 && (
            <button className="link" onClick={() => setPaused((p) => !p)}>
              {paused ? "Resume" : "Show all"}
            </button>
          )}
        </div>
      )}
      {!diff && <p className="board-muted">Loading…</p>}
      {diff?.error && <p className="board-error">{diff.error}</p>}
      {diff && !diff.error && !all.length && <p className="board-muted">Nothing committed on the branch yet.</p>}
      {files.map((entry) => (
        <div key={entry.path} className={cx("file-section", building && uncommitted.has(entry.path) && "uncommitted")}>
          <FileDiff
            reveal={(jumpTo?.file === entry.path && jumpTo.line) || places?.get(entry.path)?.[0]?.start || 0}
            pin={focus?.file === entry.path ? pin : undefined}
            entry={entry}
            fd={fds[entry.path]?.fd}
            loading={!fds[entry.path]}
            error={fds[entry.path]?.error}
            view={view}
            contextLines={contextLines}
            wrap={wrap}
            threads={earlier ? NO_THREADS : byFile.get(entry.path) || NO_THREADS}
            collapsed={collapsed.has(entry.path)}
            onToggleCollapse={toggle}
            composing={composing?.path === entry.path ? composing : null}
            setComposing={setComposing}
            onComment={earlier ? undefined : onComment}
            onThreadAction={onThreadAction}
            onSymbol={onSymbol}
            onView={onOpenFile}
            scope={scope}
            onOpenFile={onOpenFile}
          />
        </div>
      ))}
    </div>
  );
}

// modelName names a model off the list too, as a family's bare name.
const modelName = (id) => {
  const name = prettyModel(id);
  return name ? name[0].toUpperCase() + name.slice(1) : "Default model";
};

// useNextReviews is the reviews a ticket's rounds run, as the server picks
// them: those it ticked still offered, else the ones on by default.
function useNextReviews(t, act) {
  const [reviews] = useReviews();
  const kept = (t.templates || []).filter((k) => reviews.some((r) => r.key === k));
  const picked = kept.length ? kept : reviews.filter((r) => r.on).map((r) => r.key);
  const toggle = (k) => {
    const next = picked.includes(k) ? picked.filter((x) => x !== k) : [...picked, k];
    if (next.length) act(api.patchTicket(t.id, { templates: next }));
  };
  return { reviews, picked, toggle };
}

function NextReviews({ t, act }) {
  const { reviews, picked, toggle } = useNextReviews(t, act);
  return (
    <div className="board-chips">
      {reviews.map((r) => (
        <button key={r.key} className={cx("board-chip", picked.includes(r.key) && "on")} aria-pressed={picked.includes(r.key)} title={r.prompt} onClick={() => toggle(r.key)}>
          {r.name}
        </button>
      ))}
    </div>
  );
}

// StartAt is a ticket on its way into a stage whose agent starts there, held
// for its model and the review of that stage's work, and for the go-ahead
// when it waits on others. All of it is the ticket's, as set in it.
function StartAt({ t, stage, early, models, act, onClose, onStart }) {
  const role = MOVE_STARTS[stage];
  return (
    <Modal onClose={onClose} className="board-form menus-out">
      <div className="board-form-head">
        Start {t.id} at {LABEL[stage]}
      </div>
      {early && <p className="board-form-warn">{early.replace(/\n\n.*$/s, "")}</p>}
      <div className="board-field">
        <span>Its {ROLE_NAME[role].toLowerCase()} runs on</span>
        <RolePick t={t} role={role} models={models} act={act} only />
      </div>
      {stage === "plan" && (
        <div className="board-field">
          <span>Another model reviews the plan</span>
          <div className="board-chips">
            <button className={cx("board-chip", !t.noPlanReview && "on")} onClick={() => act(api.patchTicket(t.id, { noPlanReview: false }))}>
              On
            </button>
            <button className={cx("board-chip", t.noPlanReview && "on")} onClick={() => act(api.patchTicket(t.id, { noPlanReview: true }))}>
              Off
            </button>
            {!t.noPlanReview && <RolePick t={t} role="plan-reviewer" models={models} act={act} only />}
          </div>
        </div>
      )}
      {stage === "build" && (
        <div className="board-field">
          <span>Agent review, once it's built</span>
          <div className="board-chips">
            <RolePick t={t} role="reviewer" models={models} act={act} only />
          </div>
          <NextReviews t={t} act={act} />
        </div>
      )}
      <p className="board-hint">For this ticket only: the next one starts on your usual picks.</p>
      <div className="board-form-foot">
        <span className="spacer" />
        <button className="btn" onClick={onClose}>
          Cancel
        </button>
        <button className="primary" autoFocus onClick={onStart}>
          {early ? "Start anyway" : "Start"}
        </button>
      </div>
    </Modal>
  );
}

// RolePick is the model and effort a role starts on next; dv keeps a pick for
// the role on the tickets to come, unless only this ticket's.
function RolePick({ t, role, models, act, only = false }) {
  return <PickModel pick={t.picks?.[role]} models={models} onPick={(p) => act(api.patchTicket(t.id, { pick: { role, ...p, only } }))} />;
}

// PickModel is a model and effort picked, as onPick is told them: { model } or { effort }.
function PickModel({ pick = {}, models, onPick }) {
  const menu = useModelMenu(models || [], pick.model || "");
  const of = (id) => menu.find((m) => m.id === id);
  const on = of(pick.model || "");
  const choose = (p) => {
    // An effort the new model doesn't take goes back to the model's own.
    if (p.model !== undefined && pick.effort && !of(p.model)?.efforts?.includes(pick.effort)) p = { ...p, effort: "" };
    onPick(p);
  };
  return <ModelPicker label={on?.label || modelName(pick.model)} models={menu} model={pick.model || ""} efforts={on?.efforts} effort={pick.effort} usual onPick={choose} />;
}

const PLAN_PHASE = {
  review: "Another model is reading the plan",
  judge: "The planner is weighing the findings",
  recheck: "The reviewer is checking the planner's answers",
  done: "Reviewed",
};

// PlanReview is another model's reading of the plan, and the planner's answer
// to each finding; before a plan is handed on, whether there is one and who
// does it.
function PlanReview({ t, models, drives, act, onSession }) {
  const menu = useModelMenu(models || [], "");
  const [open, setOpen] = useState(false);
  const [again, setAgain] = useState(false);
  const r = t.planReview;
  const can = t.stage === "plan" && drives && !t.archived;
  if (!r && !can) return null;
  const picker = <RolePick t={t} role="plan-reviewer" models={models} act={act} />;
  // A plan handed over without one - written before plan review was on, or
  // with it off - can still be sent to one.
  if (!r && t.ready) {
    return (
      <div className="board-settings">
        <span>Plan review</span>
        <div className="board-chips">
          <span className="board-muted">Not reviewed</span>
          {picker}
          <button className="btn" onClick={() => act(api.reviewPlan(t.id))}>
            Have another model review it
          </button>
        </div>
      </div>
    );
  }
  if (!r) {
    return (
      <div className="board-settings">
        <span>Plan review</span>
        <div className="board-chips">
          <button className={cx("board-chip", !t.noPlanReview && "on")} onClick={() => act(api.patchTicket(t.id, { noPlanReview: false }))}>
            On
          </button>
          <button className={cx("board-chip", t.noPlanReview && "on")} onClick={() => act(api.patchTicket(t.id, { noPlanReview: true }))}>
            Off
          </button>
          {!t.noPlanReview && picker}
        </div>
      </div>
    );
  }
  // Folded, one line of totals across every review, to say whether it is worth
  // opening; open, each review under its own head, newest first.
  const all = [...(t.earlierPlanReviews || []), r];
  const label = (x) => menu.find((m) => m.id === x.model)?.label || modelName(x.model);
  const title = all.length > 1 ? `Plan reviews · ${all.length} rounds` : `Plan review · ${label(r)}`;
  const totals = countFindings(all.flatMap((x) => x.findings || []));
  const line = r.phase === "done" ? totals || "No findings" : `${PLAN_PHASE[r.phase] || r.phase}${totals ? ` · ${totals}` : ""}`;
  return (
    <div className={cx("board-box", r.phase !== "done" && "open")}>
      <div className="board-box-head board-review-head">
        <button className="board-fold" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
          {open ? <IconChevronDown size={10} /> : <IconChevron size={10} />}
          {title} · {line}
        </button>
        <span className="spacer" />
        {r.phase === "done" && can && (
          <>
            {picker}
            <button className="btn" title="Have the model picked beside it read the plan as it stands now" onClick={() => setAgain(true)}>
              Review again
            </button>
          </>
        )}
      </div>
      {again && (
        <SendBack
          head={`Review ${t.id}'s plan again`}
          ask="Anything for the reviewer this time?"
          placeholder="Optional: what changed, or what to look at"
          button="Review again"
          onClose={() => setAgain(false)}
          onSend={(note) => {
            setAgain(false);
            act(api.reviewPlan(t.id, note));
          }}
        />
      )}
      {open &&
        all
          .map((x, i) => (
            <div key={i} className="board-review-round">
              <div className="board-review-head">
                <span>
                  {all.length > 1 ? `Review ${i + 1} · ` : ""}
                  {label(x)} · {x.phase === "done" ? countFindings(x.findings || []) || "No findings" : PLAN_PHASE[x.phase] || x.phase}
                </span>
                <span className="spacer" />
                {x.session && onSession && (
                  <button className="btn" onClick={() => onSession(x.session)}>
                    Its reviewer
                  </button>
                )}
              </div>
              <AskedNote note={x.note} />
              <Findings findings={x.findings || []} phase={x.phase} />
            </div>
          ))
          .reverse()}
    </div>
  );
}

// AskedNote is what the reader asked of a review they started.
function AskedNote({ note }) {
  if (!note) return null;
  return (
    <p className="board-asked">
      <span className="board-muted">You asked:</span> {note}
    </p>
  );
}

// countFindings says how many findings there are and how the planner took
// them, "" for none.
function countFindings(findings) {
  if (!findings.length) return "";
  const taken = findings.filter((f) => f.verdict === "taken").length;
  const rejected = findings.filter((f) => f.verdict === "rejected").length;
  const how = [taken && `${taken} taken`, rejected && `${rejected} rejected`].filter(Boolean).join(", ");
  return `${findings.length} finding${findings.length === 1 ? "" : "s"}${how ? `: ${how}` : ""}`;
}

// A failed answer loses its verdict while the planner weighs it again, so its
// recheck shows on its own.
function Findings({ findings, phase }) {
  return findings.map((f) => (
    <div key={f.id} className="board-finding">
      <div>
        <span className="board-fid">{f.id}</span> {f.text}
      </div>
      {(f.verdict || f.recheck) && (
        <div className="board-verdict">
          {f.verdict && (
            <>
              <span className={cx("board-tag", f.verdict === "taken" ? "fixed" : "rejected")}>{f.verdict === "taken" ? "Taken" : "Rejected"}</span>
              {f.reason}
            </>
          )}
          {f.recheck === "holds" && <span className="board-ok"> ✓ {f.verdict === "taken" ? "holds" : "reviewer agrees"}</span>}
          {f.recheck === "fails" && (
            <span className="board-fails">
              {" "}✕ {f.fails > 1 && `failed ${f.fails} times: `}
              {f.note}
            </span>
          )}
          {f.verdict && !f.recheck && phase === "recheck" && <span className="board-running"> Rechecking…</span>}
        </div>
      )}
    </div>
  ));
}

// ReviewsSettings is Settings' Board tab: when merged tickets archive, and the
// repository's own reviews, run beside the built-in ones by a reviewer each.
// ARCHIVE_AFTER is the days dv leaves a merged ticket out before archiving it, unless set.
const ARCHIVE_AFTER = 14;

export function ReviewsSettings({ models }) {
  const [all, own, setOwn] = useReviews();
  const [fixed, setFixed] = usePref("repo", "board:reviewModels", NO_FIXED);
  const [archiveAfter, setArchiveAfter] = usePref("repo", "board:archiveAfter", ARCHIVE_AFTER);
  const [editing, setEditing] = useState(null); // the review as it was, {} for a new one
  const [prompts, setPrompts] = useState(false);
  const [rewritten] = usePref("repo", PROMPTS_PREF, NO_PROMPTS);
  const save = (r) => {
    setOwn((list) => {
      const i = list.findIndex((x) => x.key === r.key);
      return i >= 0 ? list.with(i, r) : [...list, r];
    });
    setEditing(null);
  };
  const remove = (r) => {
    if (!confirm(`Delete the review ${r.name}? Tickets that picked it run without it.`)) return;
    setOwn((list) => list.filter((x) => x.key !== r.key));
    setFixed(({ [r.key]: _, ...rest }) => rest);
  };
  if (editing) return <ReviewForm review={editing} taken={all.map((r) => r.key)} onSave={save} onCancel={() => setEditing(null)} />;
  if (prompts) return <PromptsEditor onDone={() => setPrompts(false)} />;
  const changed = Object.keys(rewritten).length;
  return (
    <>
      <Setting
        label="Archive merged tickets"
        note="How long a merged ticket stays on the board's Merged shelf before it goes to Archived by itself. One with suggested follow-ups you haven't decided stays until you do."
        value={archiveAfter}
        onPick={setArchiveAfter}
        choices={[
          [7, "After a week"],
          [14, "After 2 weeks"],
          [30, "After a month"],
          [0, "Never"],
        ]}
      />
      <div className="settings-heading">Reviews</div>
      <div className="settings-note">
        Each review a round runs has a reviewer of its own going over the ticket's branch, side by side with the others. Besides Correctness, Code quality and Test value, add
        your own for this repository; a ticket picks which run on its Agent review box.
      </div>
      <div className="settings-note">
        A review runs on the model picked for the ticket's reviewers unless you fix one for it here. A smaller model suits a review that checks a short list of things; keep
        the ones that reason about what the code does on a large one. Every finding costs the builder a fix or an answer, so a reviewer that raises weak ones costs more than
        it saves.
      </div>
      {all.map((r) => {
        const mine = own.includes(r);
        return (
          <div key={r.key} className="settings-row">
            <div className="settings-text">
              <div>{r.name}</div>
              <div className="settings-note">
                {!mine ? "Built in · runs unless a ticket picks otherwise" : r.on ? "Runs unless a ticket picks otherwise" : "Runs on the tickets that pick it"}
              </div>
            </div>
            <span className="settings-actions">
              <ReviewModelPick
                models={models}
                fixed={fixed[r.key]}
                onPick={(m) => setFixed(({ [r.key]: _, ...rest }) => (m ? { ...rest, [r.key]: m } : rest))}
              />
              {mine && (
                <>
                  <button className="mini" onClick={() => setEditing(r)}>
                    Edit
                  </button>
                  <button className="mini" onClick={() => remove(r)}>
                    Delete
                  </button>
                </>
              )}
            </span>
          </div>
        );
      })}
      <div>
        <button className="mini" onClick={() => setEditing({})}>
          <IconPlus size={12} /> New review
        </button>
      </div>
      <div className="settings-heading">Prompts</div>
      <div className="settings-row">
        <div className="settings-text">
          <div>Agents' prompts</div>
          <div className="settings-note">
            What each agent is told, in full. Rewrite how they scope, plan, slice, build and review for this repository; the commands that hand a ticket on stay dv's.
            {changed > 0 && ` ${changed} part${changed === 1 ? "" : "s"} rewritten.`}
          </div>
        </div>
        <span className="settings-actions">
          <button className="mini" onClick={() => setPrompts(true)}>
            {changed ? "Edit" : "Show"}
          </button>
        </span>
      </div>
    </>
  );
}

// PROMPTS_PREF is the repository's rewrites of its agents' prompt parts, { key: text }.
const PROMPTS_PREF = "board:prompts";
const NO_PROMPTS = {};

// PromptsEditor shows a prompt as its agent gets it, for a made-up ticket:
// dv's own words, which tie the agent to the board, greyed, and the parts the
// repository may rewrite open to edit in place. A part shared by several
// prompts is one rewrite for all of them.
function PromptsEditor({ onDone }) {
  const [page, setPage] = useState(null);
  const [error, setError] = useState("");
  const [which, setWhich] = useState("plan");
  const [own, setOwn] = usePref("repo", PROMPTS_PREF, NO_PROMPTS);
  useEffect(() => {
    api.boardPrompts().then(setPage, (e) => setError(e.message));
  }, []);
  const head = (
    <button className="mini" onClick={onDone}>
      <IconBack size={12} /> Board settings
    </button>
  );
  if (!page) return <div className="settings-row">{head}{error ? <span className="settings-note error">{error}</span> : <span className="board-muted">Loading…</span>}</div>;
  const parts = Object.fromEntries(page.parts.map((p) => [p.key, p]));
  const view = page.prompts.find((v) => v.key === which) || page.prompts[0];
  const edits = (v) => v.segments.filter((g) => g.part && g.part in own).length;
  const choices = page.prompts.map((v) => ({ id: v.key, label: v.name, tag: edits(v) ? "rewritten" : "" }));
  // Back to dv's words is no rewrite, so the part follows dv's from then on.
  const write = (key, text) => setOwn(({ [key]: _, ...rest }) => (text === parts[key].text.trim() ? rest : { ...rest, [key]: text }));
  const reset = (key) => setOwn(({ [key]: _, ...rest }) => rest);
  return (
    <>
      <div className="settings-row">
        {head}
        <span className="spacer" />
        <Picker label={view.name} title="Which agent's prompt" choices={choices} value={view.key} onPick={setWhich} search down />
      </div>
      <div className="settings-note">
        {view.note ? `${view.note} ` : ""}As sent for a made-up ticket, DV-12. Grey is dv's and stays; the boxes are yours to rewrite, or empty to leave out. Changes reach agents
        as they start or are next told something.
      </div>
      <div className="prompt-doc">
        {view.segments.map((g, i) => {
          if (!g.part) {
            const text = g.text.replace(/^\n+|\n+$/g, "");
            return text.trim() && <div key={i} className="prompt-fixed">{text}</div>;
          }
          const p = parts[g.part];
          const mine = g.part in own;
          return (
            <div key={i} className={cx("prompt-part", mine && "mine")}>
              <div className="prompt-part-head">
                <span>{p.name}</span>
                {mine && <span className="board-tag">Rewritten</span>}
                {!g.block && <span className="board-muted">runs on in its sentence</span>}
                <span className="spacer" />
                {mine && (
                  <button className="mini" onClick={() => reset(g.part)}>
                    <IconUndo size={12} /> dv's words
                  </button>
                )}
              </div>
              {p.note && <div className="settings-note">{p.note}</div>}
              <textarea
                value={own[g.part] ?? p.text.trim()}
                placeholder={p.text ? "Left out" : "Nothing here yet. What you write is added to this agent's prompt."}
                onChange={(e) => write(g.part, e.target.value)}
                onKeyDown={(e) => e.stopPropagation()}
                spellCheck={false}
              />
            </div>
          );
        })}
      </div>
    </>
  );
}

const NO_FIXED = {};
const ROUND_MODEL = "@round";

// ReviewModelPick is the model a review runs on: the round's reviewers', or
// fixed, { model, effort }, whatever the ticket picks.
function ReviewModelPick({ models, fixed, onPick }) {
  const menu = useModelMenu(models || [], fixed?.model ?? "");
  const choices = useMemo(() => [{ id: ROUND_MODEL, label: "Round's reviewer", description: "Whatever the ticket's reviewers run on" }, ...menu], [menu]);
  const on = fixed ? menu.find((m) => m.id === fixed.model) : null;
  const choose = (p) => {
    if (p.model === ROUND_MODEL) return onPick(null);
    if (p.model !== undefined) {
      // An effort the new model doesn't take goes back to the model's own.
      const keep = fixed?.effort && menu.find((m) => m.id === p.model)?.efforts?.includes(fixed.effort);
      return onPick({ model: p.model, effort: keep ? fixed.effort : "" });
    }
    if (fixed) onPick({ ...fixed, effort: p.effort });
  };
  return (
    <ModelPicker
      className=""
      label={fixed ? on?.label || modelName(fixed.model) : "Round's reviewer"}
      models={choices}
      model={fixed ? fixed.model : ROUND_MODEL}
      efforts={on?.efforts}
      effort={fixed?.effort}
      usual
      onPick={choose}
    />
  );
}

// reviewKey names a new review's reviewer, for good: its role, and who a
// finding is by, keep it whatever the review is renamed to.
function reviewKey(name, taken) {
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) || "review";
  let key = base;
  for (let n = 2; taken.includes(key); n++) key = `${base}-${n}`;
  return key;
}

function ReviewForm({ review, taken, onSave, onCancel }) {
  const [r, setR] = useState(() => ({ name: "", prompt: "", on: true, ...review }));
  const edit = (patch) => setR((x) => ({ ...x, ...patch }));
  const ok = r.name.trim() && r.prompt.trim();
  const save = () => ok && onSave({ ...r, key: r.key || reviewKey(r.name, [...taken, "main", "new"]), name: r.name.trim(), prompt: r.prompt.trim() });
  const onKey = (e) => {
    e.stopPropagation();
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) save();
  };
  return (
    <>
      <label className="hub-field">
        <span>Name</span>
        <input autoFocus value={r.name} placeholder="Accessibility" onChange={(e) => edit({ name: e.target.value })} onKeyDown={onKey} />
      </label>
      <label className="hub-field">
        <span>Review for</span>
        <span className="settings-note">What its reviewer looks for in the branch. It is told the ticket, the plan, how to record findings and the other reviews running beside it.</span>
        <textarea
          rows={6}
          value={r.prompt}
          placeholder="Check that every control the branch adds can be reached and used from the keyboard, has a label a screen reader reads, and keeps enough contrast in both themes."
          onChange={(e) => edit({ prompt: e.target.value })}
          onKeyDown={onKey}
        />
      </label>
      <Setting
        label="Runs by default"
        note="On a ticket that hasn't picked its reviews. Off, a ticket runs it only once picked on its Agent review box."
        value={!!r.on}
        onPick={(on) => edit({ on })}
        choices={OFF_ON}
      />
      <div className="action-form-foot">
        <button className="mini" onClick={onCancel}>
          Cancel
        </button>
        <button className="primary" disabled={!ok} onClick={save}>
          Save
        </button>
      </div>
    </>
  );
}

// Review is the agent review of the code, shown as the plan's is: folded to a
// line of totals across its rounds, with the next round's kinds, its model and
// Run another round on that line; open, each round, newest first.
function Review({ t, models, drives, act, onSession }) {
  const menu = useModelMenu(models || [], "");
  const [open, setOpen] = useState(false);
  const [again, setAgain] = useState(null); // the reviews ticked for a round run by hand
  const rounds = t.rounds || [];
  const last = rounds[rounds.length - 1];
  const { reviews, picked } = useNextReviews(t, act);
  const reviewName = useReviewName();
  const settable = drives && !t.archived && t.stage !== "merged";
  const canRun = settable && ["build", "review"].includes(t.stage) && !!t.sessions?.builder && (!last || last.phase === "done");
  const findings = rounds.flatMap((r) => r.findings || []);
  const fixed = findings.filter((f) => f.verdict === "fixed").length;
  const rejected = findings.filter((f) => f.verdict === "rejected").length;
  const hold = findings.length > 0 && findings.every((f) => f.recheck === "holds");
  const totals = findings.length
    ? `${findings.length} finding${findings.length === 1 ? "" : "s"}${fixed + rejected ? `: ${[fixed && `${fixed} fixed`, rejected && `${rejected} rejected`].filter(Boolean).join(", ")}` : ""}${hold ? " · all hold" : ""}`
    : "";
  const line = !last
    ? t.stage === "build" ? "runs when the builder hands over" : "not run yet"
    : last.phase === "done" ? totals || "No findings" : `round ${rounds.length} ${PHASE[last.phase] || last.phase}${totals ? ` · ${totals}` : ""}`;
  return (
    <div className={cx("board-box", last && last.phase !== "done" && "open")}>
      <div className="board-box-head board-review-head">
        <button className="board-fold" aria-expanded={open} disabled={!rounds.length && !settable} onClick={() => setOpen((o) => !o)}>
          {open ? <IconChevronDown size={10} /> : <IconChevron size={10} />}
          {rounds.length > 1 ? `Agent review · ${rounds.length} rounds` : "Agent review"} · {line}
        </button>
        <span className="spacer" />
        {settable && <RolePick t={t} role="reviewer" models={models} act={act} />}
        {canRun && (
          <button
            className="btn"
            title="Have the model picked beside it review the branch as it stands now"
            // Another round is mostly a check of fixes: correctness alone, unless more are ticked.
            onClick={() => (rounds.length ? setAgain(reviews.some((r) => r.key === "correctness") ? ["correctness"] : picked) : act(api.runRound(t.id)))}
          >
            {rounds.length ? "Run another round" : "Run a round"}
          </button>
        )}
      </div>
      {again && (
        <SendBack
          head={`Review ${t.id} again`}
          ask="Anything for them this round?"
          placeholder="Optional: what changed, or what to look at"
          button="Run round"
          ready={again.length > 0}
          onClose={() => setAgain(null)}
          onSend={(note) => {
            setAgain(null);
            act(api.runRound(t.id, again, note));
          }}
        >
          <div className="board-field">
            <span>Reviewers</span>
            <div className="board-chips">
              {reviews.map((r) => (
                <button
                  key={r.key}
                  className={cx("board-chip", again.includes(r.key) && "on")}
                  aria-pressed={again.includes(r.key)}
                  title={r.prompt}
                  onClick={() => setAgain((a) => (a.includes(r.key) ? a.filter((k) => k !== r.key) : [...a, r.key]))}
                >
                  {r.name}
                </button>
              ))}
            </div>
            <p className="board-hint">For this round only: the rounds that run by themselves keep the ticket's Next round.</p>
          </div>
        </SendBack>
      )}
      {open && settable && (
        <div className="board-settings">
          <span>Next round</span>
          <NextReviews t={t} act={act} />
        </div>
      )}
      {open &&
        rounds
          .map((r, i) => (
        <div key={i} className="board-review-round">
          <div className="board-review-head">
            <span>
              Round {i + 1} · {r.kind ? reviewName(r.kind) : (r.templates || []).map(reviewName).join(", ")}
              {r.model ? ` · ${menu.find((m) => m.id === r.model)?.label || modelName(r.model)}` : ""} · {PHASE[r.phase] || r.phase}
            </span>
            <span className="spacer" />
            {/* Its reviewers, one a focus, each marked once done with the phase at hand. */}
            {onSession &&
              (r.reviews?.length ? r.reviews : [{ focus: "", session: r.session }])
                .filter((v) => v.session)
                .map((v) => (
                  <button
                    key={v.session}
                    className="btn"
                    title={
                      v.focus
                        ? `The ${reviewName(v.focus)} reviewer${v.fixed ? `, on ${menu.find((m) => m.id === v.model)?.label || modelName(v.model)} as Settings fix it` : ""}${v.done && ["review", "recheck"].includes(r.phase) ? ", done" : ""}`
                        : undefined
                    }
                    onClick={() => onSession(v.session)}
                  >
                    {!v.done && ["review", "recheck"].includes(r.phase) && <span className="board-spin" />}
                    {v.focus ? reviewName(v.focus) : "Its reviewer"}
                    {v.done && ["review", "recheck"].includes(r.phase) && " ✓"}
                  </button>
                ))}
          </div>
          <AskedNote note={r.note} />
          {r.escalated ? (
            <p className="board-muted">Asked for a full review: {r.escalated}</p>
          ) : (
            !r.findings?.length && <p className="board-muted">{r.phase === "review" ? "Reviewing…" : "No findings."}</p>
          )}
          {(r.findings || []).map((f) => (
            <div key={f.id} className="board-finding">
              <div>
                <span className="board-fid">{f.id}</span> {f.by && <span className="board-by">{reviewName(f.by)}</span>} {f.text}
              </div>
              {f.verdict && (
                <div className="board-verdict">
                  <span className={cx("board-tag", f.verdict)}>{f.verdict === "fixed" ? "Fixed" : "Rejected"}</span>
                  {f.reason}
                  {f.recheck === "holds" && <span className="board-ok"> ✓ {f.verdict === "fixed" ? "holds" : "reviewer agrees"}</span>}
                  {f.recheck === "fails" && (
                    <span className="board-fails">
                      {" "}✕ {f.fails > 1 && `failed ${f.fails} times: `}
                      {f.note}
                    </span>
                  )}
                  {!f.recheck && r.phase === "recheck" && <span className="board-running"> Rechecking…</span>}
                </div>
              )}
            </div>
          ))}
        </div>
          ))
          .reverse()}
    </div>
  );
}

// The agent a move starts, and so picks the model for.
const MOVE_STARTS = { scope: "scope", plan: "planner", build: "builder" };

// codePending is the line comments not yet sent to the builder ({ count,
// send }); onSent shows the builder taking them.
// countSlices is how many slices a plan has: "### N." headings in its
// "## Slices" section, as dv reads them to make their tickets.
export function countSlices(plan) {
  let inSlices = false;
  let n = 0;
  for (const line of (plan || "").split("\n")) {
    if (line.startsWith("## ")) inSlices = /^##\s+Slices\s*$/i.test(line);
    else if (inSlices && /^###\s+\d+\.\s+\S/.test(line)) n++;
  }
  return n;
}

// slices is the plan's count, for building it slice by slice. away is the
// reader on another stage's document than the ticket's own: what would
// approve or move it on is a way to that document instead, so nothing is
// approved unseen; sending back stays, being about the stage, not its page.
export function Foot({ t, remote, drives, models, onMove, act, codePending, onSent, slices = 0, away = false, onGo }) {
  // The pull request description's, kept on disk as its box keeps them.
  const [prSaved, setPrSaved] = usePref("repo", `board:comments:${t.id}:pr`, null);
  // The button clicked while what it does is under way - pushing and opening a
  // pull request, a fetch and a worktree - which takes seconds, and says so.
  const [busy, setBusy] = useState("");
  const [deciding, setDeciding] = useState(false); // its follow-ups, asked about as it is approved
  const [disputing, setDisputing] = useState(false); // an agent's "nothing to do", answered with what's left
  const run = (key, work) => {
    setBusy(key);
    Promise.resolve(work()).finally(() => setBusy(""));
  };
  const working = (key, label, doing) => (busy === key ? doing || `${label}…` : label);
  if (!drives) return <div className="board-foot"><span className="board-muted">Open the main checkout's dv to move this ticket.</span></div>;
  if (t.archived) return <div className="board-foot"><span className="board-muted">Archived. Restore it to move it again.</span></div>;
  if (t.proposed) return <div className="board-foot"><span className="board-muted">A proposed part of {t.parent}: its planning starts once you approve {t.parent}'s split.</span></div>;
  if (t.task) {
    const done = t.stage === "merged";
    return (
      <div className="board-foot">
        {!done && t.blocked?.length > 0 && <span className="board-muted">Waits for {t.blocked.join(", ")}.</span>}
        <span className="spacer" />
        {!done && (
          <button className="btn" disabled={!!busy} onClick={() => run("doing", () => act(api.patchTicket(t.id, { doing: !t.doing })))}>
            {t.doing ? "Not doing" : "Start"}
          </button>
        )}
        {done ? (
          <button className="btn" disabled={!!busy} onClick={() => run("inbox", () => onMove(t.id, "inbox"))}>
            To do again
          </button>
        ) : (
          <button className="primary" disabled={!!busy} onClick={() => run("merged", () => onMove(t.id, "merged"))}>
            Mark done
          </button>
        )}
      </div>
    );
  }
  const to = (stage, label, primary, doing) => {
    const button = (
      <button key={stage + label} className={primary ? "primary" : "btn"} disabled={!!busy} onClick={() => run(stage, () => onMove(t.id, stage))}>
        {working(stage, label, doing)}
      </button>
    );
    const role = MOVE_STARTS[stage];
    if (!role || t.sessions?.[role] || INDEX[stage] < INDEX[t.stage]) return button;
    return (
      <span key={stage + label} className="board-next">
        <span className="board-muted">{ROLE_NAME[role]}</span>
        <RolePick t={t} role={role} models={models} act={act} />
        {button}
      </span>
    );
  };
  const backs = [];
  const back = (stage) => {
    const b = to(stage, `Send back to ${LABEL[stage]}`);
    backs.push(b);
    return b;
  };
  let hint = "";
  let buttons = [];
  let approveNow = () => onMove(t.id, "merged");
  if (t.nothing && t.stage !== "merged") {
    buttons = [
      <button key="dispute" className="btn" disabled={!!busy} title="Tell the agent what's still to do; it carries on" onClick={() => setDisputing(true)}>
        It isn't done
      </button>,
      <button key="close" className="primary" disabled={!!busy} title="Merged with no change, releasing what waits for it" onClick={() => run("close", () => act(api.nothing(t.id, true)))}>
        {working("close", "Close as done", "Closing…")}
      </button>,
    ];
  } else switch (t.stage) {
    case "inbox":
      buttons = [to("plan", "Start at Plan"), to("scope", "Move to Scope", true)];
      break;
    case "scope":
      if (t.split) {
        hint = "Its sub-tickets carry the work; it closes when they are merged.";
        buttons = [
          <button key="unsplit" className="btn" disabled={!!busy} title="Before any part is merged: its parts are deleted, and its scoper writes it as one ticket again" onClick={() => onMove(t.id, "scope", true)}>
            Undo the split
          </button>,
        ];
      }
      else if (t.scopeQuestion) hint = "The plan resumes once the question is answered.";
      else buttons = [to("plan", t.children?.length ? "Approve the split" : "Approve ticket", t.ready && !t.working && !t.blocked?.length)];
      break;
    case "plan":
      if (t.question) hint = "The build resumes once the question is answered.";
      else if (t.scopeQuestion) hint = `The plan resumes once ${t.parent}'s scoper answers.`;
      else {
        // Built slice by slice, a ticket each, once there are enough slices to
        // be worth it: one approval, with how it is built as its choice.
        const ready = t.ready && !t.working && !t.blocked?.length;
        const bySlice = slices >= 4;
        const early = earlyMove(t, "build");
        const sliced = () => (!early || confirm(early)) && run("slices", () => act(api.slicePlan(t.id, !!early)));
        const whole = () => run("build", () => onMove(t.id, "build"));
        const ways = [
          { id: "slices", label: `Build as ${slices} slices`, description: "A ticket for each slice, built and reviewed one after another into this ticket's branch; one pull request once the last is in", go: sliced },
          { id: "whole", label: "Build in one go", description: "One builder, one pull request", go: whole },
        ];
        const [first, other] = bySlice ? ways : ways.reverse();
        const role = MOVE_STARTS.build;
        buttons = [
          INDEX[t.started] <= INDEX.scope && back("scope"),
          slices >= 2 ? (
            <span key="approve" className="board-next">
              {!t.sessions?.[role] && (
                <>
                  <span className="board-muted">{ROLE_NAME[role]}</span>
                  <RolePick t={t} role={role} models={models} act={act} />
                </>
              )}
              <span className="board-split-btn">
                <button className={ready ? "primary" : "btn"} disabled={!!busy} title={first.description} onClick={first.go}>
                  {busy === "slices" ? "Making the slices…" : busy === "build" ? "Approving…" : `Approve · ${first.label.charAt(0).toLowerCase()}${first.label.slice(1)}`}
                </button>
                <Picker
                  button={cx(ready ? "primary" : "btn", "board-split-more")}
                  label=""
                  title="Approve, built another way"
                  choices={[first, other].map(({ id, label, description }) => ({ id, label: `Approve · ${label.charAt(0).toLowerCase()}${label.slice(1)}`, description }))}
                  value={first.id}
                  onPick={(id) => (id === first.id ? first : other).go()}
                />
              </span>
            </span>
          ) : (
            to("build", "Approve plan", ready)
          ),
        ].filter(Boolean);
      }
      break;
    case "build":
      if (t.sliced && !t.sessions?.builder) {
        hint = "Its slices are built one by one, a ticket each; it opens one pull request once they are all in. Comment on its plan to have the planner revise the slices still to merge.";
        buttons = [
          <button key="unslice" className="btn" disabled={!!busy} title="Its slices not yet merged are deleted, and the plan approved again, to build the rest in one go" onClick={() => onMove(t.id, "plan")}>
            Back to Plan, unsliced
          </button>,
        ];
      } else if (t.slice && t.question) hint = `The build resumes once ${t.parent}'s planner answers.`;
      else buttons = [back("plan"), reviewing(t) && to("review", "Skip to your review")].filter(Boolean);
      break;
    case "review": {
      if (t.merging && t.mergesAfter)
        hint = `Approved tickets merge one at a time: this one waits for ${t.mergesAfter}, then catches up with what landed, once, and merges when CI passes.`;
      else if (t.merging) hint = "Merges once CI passes.";
      else if (t.suggestions?.length) hint = `${t.suggestions.length} suggested follow-up${t.suggestions.length === 1 ? "" : "s"} undecided`;
      // Comments not yet sent are the review going on: sending them is the
      // next step, and approving asks first.
      const prPending = t.sessions?.builder ? prSaved?.pending || [] : [];
      const unsent = (codePending?.count || 0) + prPending.length;
      const sendAll = async () => {
        // The description's first, while the ticket is still in review, where they go.
        if (prPending.length) await act(api.commentTicket(t.id, "pr", prPending.map(({ quote, text }) => ({ quote, text }))).then(() => setPrSaved(null)));
        if (codePending) await codePending.send();
        onSent?.();
      };
      // A slice merges into its parent's branch, with no pull request of its own.
      const opening = remote && !t.pr && !t.slice;
      // Approving over failed CI would send the builder to fix it; failed for
      // reasons of its own, a lost runner say, it only needs running again.
      const rerun = !!t.pr && t.ci === "failing";
      const approve = t.slice
        ? `Approve: merge into ${t.parent}`
        : opening
          ? "Approve: open it, merge when CI passes"
          : rerun
            ? "Re-run CI, merge when it passes"
            : "Approve, merge when CI passes";
      const approving = t.slice ? "Merging…" : opening ? "Opening the pull request…" : rerun ? "Re-running CI…" : "Approving…";
      if (rerun) approveNow = () => act(api.rerunCI(t.id, true));
      // Nothing is published until you say so: open it for others to see, or approve and it opens on the way to merging.
      buttons = [
        back("build"),
        opening && (
          <button
            key="publish"
            className="btn"
            disabled={!!busy}
            title="Push the branch and open the pull request with the builder's description"
            onClick={() => run("publish", () => act(api.publishTicket(t.id)))}
          >
            {working("publish", "Open pull request", "Opening the pull request…")}
          </button>
        ),
        !t.merging && (
          <button
            key="approve"
            className={unsent ? "btn" : "primary"}
            disabled={!!busy}
            onClick={() => {
              if (unsent && !confirm(`${unsent} comment${unsent === 1 ? " hasn't" : "s haven't"} been sent to the builder. Approve anyway?`)) return;
              // Its follow-ups are decided before it goes, or they go with it into the archive.
              if (t.suggestions?.length) return setDeciding(true);
              run("merged", approveNow);
            }}
          >
            {working("merged", approve, approving)}
          </button>
        ),
        unsent > 0 && (
          <button key="send" className="primary" disabled={!!busy} title={codePending ? "The builder takes them in Build" : "The builder revises the description"} onClick={() => run("send", sendAll)}>
            {working("send", `Send ${unsent} comment${unsent === 1 ? "" : "s"} to the builder`, "Sending…")}
          </button>
        ),
      ].filter(Boolean);
      break;
    }
  }
  if (away && buttons.length > backs.length)
    buttons = [
      ...buttons.filter((b) => backs.includes(b)),
      <button key="go" className="primary" onClick={onGo} title={`What you'd approve is ${LABEL[t.stage]}'s: read it there`}>
        Go to {LABEL[t.stage]}
      </button>,
    ];
  if (!t.problem && !hint && !buttons.length && !disputing && !deciding) return null;
  return (
    <div className="board-foot">
      {t.problem && <span className="board-error">{t.problem}</span>}
      <span className="spacer" />
      {hint && <span className="board-muted">{hint}</span>}
      {buttons}
      {disputing && (
        <SendBack
          id={t.id}
          head={`${t.id} isn't done`}
          ask="What's still to do"
          button={`Tell the ${ROLE_NAME[t.nothing?.by]?.toLowerCase() || "agent"}`}
          onClose={() => setDisputing(false)}
          onSend={(note) => (setDisputing(false), act(api.nothing(t.id, false, note)))}
        />
      )}
      {deciding && (
        <FollowUpsDialog
          t={t}
          act={act}
          onClose={() => setDeciding(false)}
          onApprove={(file) => {
            setDeciding(false);
            // The ticked filed, the rest dismissed, before it goes.
            run("merged", () =>
              act(
                (async () => {
                  if (file) for (const s of t.suggestions) await api.suggestion(t.id, s.id, file.has(s.id));
                })(),
              ).then(approveNow),
            );
          }}
        />
      )}
    </div>
  );
}

// FollowUpsDialog asks, as a ticket is approved, what becomes of the
// follow-ups its agents suggested: each filed to the Inbox, ticked by
// default, or dismissed; or all left on it for later.
function FollowUpsDialog({ t, act, onApprove, onClose }) {
  const list = t.suggestions || [];
  const [ticked, setTicked] = useState(() => new Set(list.map((s) => s.id)));
  const [editing, setEditing] = useState(null); // { id, title, request }
  const flip = (id) => setTicked((s) => (s.has(id) ? new Set([...s].filter((x) => x !== id)) : new Set([...s, id])));
  return (
    <Modal onClose={onClose} className="board-form board-followups">
      <div className="board-form-head">
        Before {t.id} merges: {list.length} suggested follow-up{list.length === 1 ? "" : "s"}
      </div>
      <p className="board-muted">Ticked ones go to the Inbox as follow-ups of {t.id}; the rest are dismissed.</p>
      <ul className="board-followup-list">
        {list.map((s) => (
          <li key={s.id}>
            {editing?.id === s.id ? (
              <InboxEdit
                draft={editing}
                rows={4}
                onChange={setEditing}
                onCancel={() => setEditing(null)}
                onSave={() => act(api.editSuggestion(t.id, s.id, editing.title.trim(), editing.request).then(() => setEditing(null)))}
              />
            ) : (
              <div className="board-followup-row">
                <label className="check">
                  <input type="checkbox" className="tick" checked={ticked.has(s.id)} onChange={() => flip(s.id)} />
                  <span>
                    <span className="board-followup-title">{s.title}</span>
                    <span className="board-muted"> · from the {ROLE_NAME[s.by]?.toLowerCase() || s.by}</span>
                    {s.request && <span className="board-followup-request">{s.request}</span>}
                  </span>
                </label>
                <button className="mini" title="Change its title and request before filing it" onClick={() => setEditing({ id: s.id, title: s.title, request: s.request || "" })}>
                  Edit
                </button>
              </div>
            )}
          </li>
        ))}
      </ul>
      <div className="board-edit-foot">
        <button className="btn" onClick={() => onApprove(null)} title="Approve, and leave them all on the ticket">
          Approve, decide later
        </button>
        <button className="primary" onClick={() => onApprove(ticked)}>
          {ticked.size ? `File ${ticked.size === list.length ? (list.length === 1 ? "it" : "them") : ticked.size} and approve` : "Dismiss them and approve"}
        </button>
      </div>
    </Modal>
  );
}
