// What the reader has in front of them, for the Ask panel to send with a
// question: a chip's label now, and its text read from the page as the
// question goes, so the lines in view are the ones on screen then.
import { termFor } from "./Terminal.jsx";
import { statusLabel } from "./util.js";

// A ticket's tabs, each a stage: what the board shows under it.
const TICKET_VIEWS = {
  inbox: { label: "Inbox", shows: "the request as filed (`dv ticket show` prints it as Request)" },
  scope: { label: "Scope", shows: "the ticket the scoper writes from the request, and any questions put to the user (Ticket, in `dv ticket show`)" },
  plan: { label: "Plan", shows: "the planner's plan, its slices, and the plan reviewer's findings (Plan, in `dv ticket show`)" },
  build: { label: "Build", shows: "the builder's work: the branch's commits and its changes" },
  review: { label: "Your review", shows: "the finished branch for the user to approve: the reviewers' rounds and findings, and the walkthrough of its changes" },
  merged: { label: "Merged", shows: "the merged change" },
};
const STAGE_ORDER = Object.keys(TICKET_VIEWS);
const MAX_SELECTED = 4000;
const MAX_TERM_LINES = 80;
const base = (p) => p.slice(p.lastIndexOf("/") + 1);
const cut = (s, n) => (s.length > n ? s.slice(0, n) + "…" : s);
const range = ([a, b]) => (a === b ? `${a}` : `${a}-${b}`);

// inView is the lines on screen in root, by file and side.
function inView(root) {
  if (!root) return [];
  const box = root.getBoundingClientRect();
  const out = [];
  for (const section of root.querySelectorAll("section.file[data-path]")) {
    const r = section.getBoundingClientRect();
    if (r.bottom < box.top || r.top > box.bottom) continue;
    const sides = {};
    for (const cell of section.querySelectorAll("[data-line][data-side]")) {
      const c = cell.getBoundingClientRect();
      if (c.bottom < box.top || c.top > box.bottom) continue;
      const n = Number(cell.dataset.line);
      const s = (sides[cell.dataset.side] ||= [n, n]);
      s[0] = Math.min(s[0], n);
      s[1] = Math.max(s[1], n);
    }
    out.push({ path: section.dataset.path, sides });
  }
  return out;
}

// picked is the last text selected in a file, kept while the reader clicks
// into the Ask box, which takes the page's selection away; a click in the
// code itself lets it go.
let picked = null;
if (typeof document !== "undefined")
  document.addEventListener("selectionchange", () => {
    const sel = window.getSelection();
    const node = sel?.anchorNode;
    const el = node && (node.nodeType === 1 ? node : node.parentElement);
    const file = el?.closest?.("section.file[data-path]");
    if (!file) return;
    const text = sel.isCollapsed ? "" : sel.toString().trim();
    picked = text ? { text: cut(text, MAX_SELECTED), path: file.dataset.path, el: file } : null;
  });

// selectedIn is the text last selected inside root, with the file it is in,
// which goes with one question only; peek leaves it for the question.
function selectedIn(root, peek) {
  const sel = root && picked && root.contains(picked.el) ? picked : null;
  if (sel && !peek) picked = null;
  return sel;
}

function viewText(root, threads, { diff, peek }) {
  const parts = [];
  const shown = inView(root);
  if (shown.length) {
    const lines = shown.map(({ path, sides }) => {
      const s = [sides.new && `${diff ? "new " : ""}lines ${range(sides.new)}`, diff && sides.old && `old lines ${range(sides.old)}`].filter(Boolean);
      return `- ${path}${s.length ? ": " + s.join(", ") : ""}`;
    });
    parts.push("On screen:\n" + lines.join("\n"));
  }
  const sel = selectedIn(root, peek);
  if (sel) parts.push(`Selected${sel.path ? ` in ${sel.path}` : ""}:\n"""\n${sel.text}\n"""`);
  // Open comments on the lines in view, which the reader can see beside them.
  const near = threads.filter((t) => {
    if (t.resolved) return false;
    const on = shown.find((v) => v.path === t.file);
    const seen = on?.sides[t.side === "old" ? "old" : "new"];
    return on && (!t.startLine || (seen && t.startLine <= seen[1] && t.endLine >= seen[0]));
  });
  if (near.length) {
    const said = near.slice(0, 8).map((t) => `- ${t.file}${t.startLine ? ":" + range([t.startLine, t.endLine]) : ""}: ${cut(t.comments.map((c) => c.body).join(" / "), 300)}`);
    parts.push("Open review comments on those lines:\n" + said.join("\n"));
  }
  return parts;
}

function ticketText(t, worktree) {
  const lines = [
    `\`dv ticket show ${t.id}\` prints its request, ticket and plan, with where its work is.`,
    t.branch && `Its work is on branch ${t.branch}, which git reads from here (git diff, git show ${t.branch}:path).`,
    worktree && `Work its agents haven't committed is only in its worktree, ${worktree}.`,
  ];
  return lines.filter(Boolean).join("\n");
}

// lookingAt is the Ask panel's chip for what the reader has in front of them,
// or null where there is nothing to point at.
export function lookingAt(v) {
  const { mode } = v;
  let label, text;
  if (mode === "diff" && v.diff) {
    const sc = v.diff.scope || {};
    const path = v.currentPath;
    label = path ? `${base(path)} · ${sc.label}` : sc.label;
    text = (peek) => {
      const f = path && v.files.find((x) => x.path === path);
      const at = [sc.oldAt && `old side at ${sc.oldAt}`, sc.newAt && `new side at ${sc.newAt}`].filter(Boolean).join(", ");
      return [
        `The user is reviewing a diff in dv: ${sc.desc || sc.label} (${sc.label}${at ? "; " + at : ""}), ${v.files.length} file${v.files.length === 1 ? "" : "s"} changed.`,
        v.scopeTicket && `It is the branch of board ticket ${v.scopeTicket.id}, "${v.scopeTicket.title}". ${ticketText(v.scopeTicket, v.scopeTicket.worktreePath)}`,
        f && `The file open: ${f.path} (${f.untracked ? "untracked" : statusLabel[f.status] || "changed"}, +${f.additions || 0} -${f.deletions || 0}).`,
        ...viewText(v.diffRoot, v.threads, { diff: true, peek }),
      ]
        .filter(Boolean)
        .join("\n\n");
    };
  } else if (mode === "code" && v.codePath) {
    label = base(v.codePath);
    text = (peek) => {
      const f = v.files.find((x) => x.path === v.codePath && x.status);
      return [
        `The user is reading ${v.codePath} in dv's file browser${f ? `, which the diff has as ${f.untracked ? "untracked" : statusLabel[f.status] || "changed"}` : ""}.`,
        ...viewText(v.codeRoot, v.threads, { diff: false, peek }),
      ].join("\n\n");
    };
  } else if (mode === "board") {
    const t = v.ticket;
    const tv = v.ticketView;
    const part = tv && TICKET_VIEWS[tv.view];
    // The tab before the title, which a narrow box cuts short.
    label = t ? `${t.id}${part ? ` · ${part.label}` : ""} · ${t.title}` : "the board";
    text = () =>
      t
        ? [
            `The user has board ticket ${t.id}, "${t.title}", open in dv. It is in its ${t.stage} stage${t.labels?.length ? `, labelled ${t.labels.join(", ")}` : ""}.`,
            part && `They are on its ${part.label} tab${tv.view === t.stage ? "" : `, a stage it ${STAGE_ORDER.indexOf(tv.view) < STAGE_ORDER.indexOf(t.stage) ? "has left" : "hasn't reached"}`}, which shows ${part.shows}.`,
            tv?.agent && `Open beside it: the ticket's ${tv.agent} session, ${tv.sid}.`,
            ticketText(t, t.worktreePath),
          ]
            .filter(Boolean)
            .join("\n")
        : "The user is looking at this repository's dv board. `dv ticket list` lists its tickets and `dv ticket show ID` prints one.";
  } else if (mode === "agent" && v.session) {
    const s = v.session;
    label = s.title || s.prompt || "this session";
    text = () => {
      const claude = !s.agent;
      return [
        `The user has a ${claude ? "Claude Code" : s.agent === "agy" ? "Antigravity" : s.agent} session open in dv: "${s.title || s.prompt}", id ${s.id}, in ${s.cwd}${s.branch ? ` on branch ${s.branch}` : ""}${s.busy ? ", working now" : ""}.`,
        claude && `Its transcript is ${s.id}.jsonl, under the projects folder of Claude Code's config (~/.claude/projects/, or $CLAUDE_CONFIG_DIR/projects/): one JSON message a line.`,
        s.last && `Its last message${s.lastBy ? `, from ${s.lastBy}` : ""}:\n"""\n${cut(s.last, 1500)}\n"""`,
      ]
        .filter(Boolean)
        .join("\n\n");
    };
  } else if (mode === "terminal" && v.term) {
    const t = v.term;
    label = `terminal ${t.name || t.id}`;
    text = () => {
      const tail = termTail(t.id);
      return [
        `The user has a terminal open in dv: "${t.name || t.id}", in ${t.dir}${t.command ? `, running ${t.command}` : ""}${t.tmux ? `, on tmux session ${t.tmux}` : ""}.`,
        tail && `Its last lines on screen:\n\`\`\`\n${tail}\n\`\`\``,
      ]
        .filter(Boolean)
        .join("\n\n");
    };
  }
  if (!label) return null;
  return { kind: "looking", key: `looking:${mode}:${label}`, label, title: "What you are looking at, read as the question goes. Follows you until then.", text };
}

function termTail(id) {
  const b = termFor(id)?.buffer.active;
  if (!b) return "";
  const lines = [];
  const end = b.baseY + b.cursorY;
  for (let i = Math.max(0, end - MAX_TERM_LINES + 1); i <= end; i++) lines.push(b.getLine(i)?.translateToString(true) ?? "");
  while (lines.length && !lines[0].trim()) lines.shift();
  while (lines.length && !lines.at(-1).trim()) lines.pop();
  return lines.join("\n");
}
