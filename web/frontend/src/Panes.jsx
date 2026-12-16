import { useRef, useState } from "react";
import { usePref } from "./prefs.js";
import { Pad, PadDialog, padLine } from "./Pad.jsx";
import { agentName, cx, isMac, limitWindow, resetsWhen } from "./util.js";
import { AgentIcon, IconChevron, IconMaximize } from "./icons.jsx";

// The sidebar's panes, under the open mode's list. Each mode keeps its own
// folds, heights and maximised pane, as { [mode]: { [pane]: { folded, h }, max } }.
const DEFAULTS = { comments: { folded: false, h: 240 }, todo: { folded: false, h: 260 }, usage: { folded: true, h: 220 }, pad: { folded: true, h: 180 } };
const MIN_H = 64;
const DOUBLE_MS = 200;

export const paneOf = (panes, mode, id) => ({ ...DEFAULTS[id], ...panes[mode]?.[id] });

export function withPane(panes, mode, id, patch) {
  const was = panes[mode] || {};
  const next = { ...was, [id]: { ...paneOf(panes, mode, id), ...patch } };
  // Opening another pane gives a maximised one's room back.
  if (patch.folded === false && was.max && was.max !== id) next.max = null;
  return { ...panes, [mode]: next };
}

const withMax = (panes, mode, id) => {
  const was = panes[mode] || {};
  return { ...panes, [mode]: { ...was, max: was.max === id ? null : id, [id]: { ...paneOf(panes, mode, id), folded: false } } };
};

// SidePanes stacks items ({ id, label, summary, title, body, action, startsFolded }),
// each folding to its header, which sums it up; action is a button beside it. Double-clicking a header gives that pane the
// sidebar, the list above and the other panes giving way, until it is again.
export function SidePanes({ mode, panes, onPanes, items }) {
  const clickWait = useRef(0);
  const max = panes[mode]?.max && items.some((it) => it.id === panes[mode].max) ? panes[mode].max : null;
  return (
    <div className={cx("side-panes", max && "max")}>
      {items.map((it) => {
        const st = paneOf(panes, mode, it.id);
        const folded = max ? max !== it.id : (panes[mode]?.[it.id]?.folded ?? it.startsFolded ?? st.folded);
        return (
          <section key={it.id} className={cx("side-pane", "pane-" + it.id, folded && "folded", max === it.id && "max")}>
            {!folded && !max && <Grip onHeight={(h) => onPanes((p) => withPane(p, mode, it.id, { h }))} />}
            <div className="pane-bar">
              <button
                className="pane-head"
                aria-expanded={!folded}
                title={it.title || `Click to ${folded ? "open" : "fold"}, double-click to give it the sidebar`}
                // Folding moves the header, so a click waits to see if it is
                // the first of a double-click, which would otherwise land elsewhere.
                onClick={(e) => {
                  if (e.detail > 1) return;
                  clearTimeout(clickWait.current);
                  clickWait.current = setTimeout(() => onPanes((p) => (max ? withMax(p, mode, max) : withPane(p, mode, it.id, { folded: !folded }))), DOUBLE_MS);
                }}
                onDoubleClick={() => {
                  clearTimeout(clickWait.current);
                  onPanes((p) => withMax(p, mode, it.id));
                }}
              >
                <IconChevron size={11} className={cx("twisty", !folded && "open")} />
                <span className="pane-label">{it.label}</span>
                <span className="pane-sum">{it.summary}</span>
              </button>
              {it.action}
            </div>
            {!folded && (
              <div className="pane-body" style={max ? undefined : { height: st.h }}>
                {it.body}
              </div>
            )}
          </section>
        );
      })}
    </div>
  );
}

// Grip is the line over an open pane, dragged to change its height. As the
// sidebar's edge does, the drag writes to the DOM and commits on release.
function Grip({ onHeight }) {
  const drag = useRef(null);
  return (
    <div
      className="pane-grip"
      title="Drag to resize"
      onPointerDown={(e) => {
        e.preventDefault();
        const body = e.currentTarget.parentElement.querySelector(".pane-body");
        drag.current = { y: e.clientY, h: body.offsetHeight, body, to: 0 };
        e.currentTarget.setPointerCapture(e.pointerId);
        document.body.classList.add("resizing", "resizing-pane");
      }}
      onPointerMove={(e) => {
        const d = drag.current;
        if (!d) return;
        d.to = Math.round(Math.max(MIN_H, d.h - (e.clientY - d.y)));
        d.body.style.height = d.to + "px";
      }}
      onPointerUp={() => {
        const d = drag.current;
        drag.current = null;
        document.body.classList.remove("resizing", "resizing-pane");
        if (d?.to) onHeight(d.to);
      }}
    />
  );
}

// padItem is the Pad pane, folded to its first line.
// usePadItem is the Pad pane, folded to its first line, and opened over the
// page from its header for room to write.
export function usePadItem(focus) {
  const [text] = usePref("user", "pad", "");
  const [big, setBig] = useState(false);
  return {
    id: "pad",
    label: "Pad",
    summary: <span className="pad-peek">{padLine(text)}</span>,
    title: `Your scratch pad, the same in every folder (${isMac ? "⌥P" : "Alt+P"})`,
    body: <Pad focus={focus} />,
    action: (
      <>
        <button className="ghost pane-action" onClick={() => setBig(true)} title="Open the pad over the page">
          <IconMaximize size={12} />
        </button>
        {big && <PadDialog onClose={() => setBig(false)} />}
      </>
    ),
  };
}

// ---- Usage ----

const HOUR = 3600e3;

// judge reads a limit by pace: where it would end up by its reset at the rate
// spent so far. The window's first tenth counts as a tenth, so the opening
// minutes of a window don't read as a sprint.
function judge(limit, minutes, now) {
  const pct = Math.min(100, limit.percent);
  const win = (limit.window || minutes) * 60e3;
  const left = limit.resetsAt ? new Date(limit.resetsAt) - now : NaN;
  if (!(left > 0 && left <= win)) {
    const state = pct >= 90 ? "out" : pct >= 75 ? "warn" : "ok";
    return { pct, projected: pct, state, pace: 0, outIn: Infinity, left: NaN };
  }
  const used = win - left;
  const projected = pct >= 100 ? Infinity : pct / Math.max(0.1, used / win);
  const outIn = pct > 0 ? ((100 - pct) * used) / pct : Infinity;
  const state = pct >= 100 || (projected > 140 && outIn < left) ? "out" : projected > 100 || pct >= 90 ? "warn" : "ok";
  return { pct, projected, state, pace: (used / win) * 100, outIn, left };
}

const dur = (ms) => {
  const h = ms / HOUR;
  if (h >= 24) return `${Math.floor(h / 24)}d ${Math.round(h % 24)}h`;
  if (h >= 3) return `${Math.round(h)}h`;
  if (h >= 1) return `${Math.floor(h)}h ${Math.round((h % 1) * 60)}m`;
  return `${Math.max(1, Math.round(h * 60))}m`;
};

// limitsOf is every limit a plan reports, each named and judged.
function limitsOf(plan, now) {
  const l = plan.limits;
  const out = [];
  const add = (limit, minutes) => {
    if (!limit) return;
    const [short, long] = limit.model ? [limit.model, `${limit.model}, this week`] : limitWindow(limit, minutes);
    out.push({ ...judge(limit, minutes, now), agent: plan.agent, short, long, resetsAt: limit.resetsAt });
  };
  add(l.session, 5 * 60);
  add(l.week, 7 * 24 * 60);
  for (const m of l.models || []) add(m, 7 * 24 * 60);
  return out;
}

const Meter = ({ l }) => (
  <span className="meter">
    <span style={{ width: `${l.pct}%` }} />
    {l.pace > 0 && l.pace < 100 && <i style={{ left: `${l.pace}%` }} title="Where you'd be on pace" />}
  </span>
);

const said = (l) => (l.state === "out" && l.outIn < Infinity ? `out in ~${dur(l.outIn)}` : l.state === "warn" && l.projected > 100 ? "ahead of pace" : "");

// usageItem is the Usage pane: folded, the limit nearest to running out at the
// rate so far; open, every plan's limits with when each starts again.
export function usageItem(usage) {
  const plans = (usage || []).filter((u) => u.limits);
  if (!plans.length) return null;
  const now = Date.now();
  const byPlan = plans.map((p) => ({ agent: p.agent, limits: limitsOf(p, now) })).filter((p) => p.limits.length);
  const all = byPlan.flatMap((p) => p.limits);
  if (!all.length) return null;
  const tight = all.reduce((a, b) => (b.projected > a.projected ? b : a));
  const many = byPlan.length > 1;
  return {
    id: "usage",
    label: "Usage",
    summary: (
      <span className={cx("usage-sum", tight.state)} title={`${agentName(tight.agent)}: ${tight.long}, ${Math.round(tight.pct)}%${said(tight) ? ", " + said(tight) : ""}`}>
        {many && <AgentIcon agent={tight.agent} size={11} />}
        {tight.short}
        <Meter l={tight} />
        {Math.round(tight.pct)}%{said(tight) && <span className="usage-said"> · {said(tight)}</span>}
      </span>
    ),
    body: (
      <div className="usage-list">
        {byPlan.map((p) => (
          <div key={p.agent} className="usage-plan">
            <div className="usage-plan-name">
              <AgentIcon agent={p.agent} size={12} />
              {agentName(p.agent)}
            </div>
            {p.limits.map((l) => (
              <div key={l.short} className={cx("usage-limit", l.state, l === tight && "tight")} title={l.long}>
                <span>{l.short}</span>
                <Meter l={l} />
                <span className="usage-pct">{Math.round(l.pct)}%</span>
                {/* In the same units as how soon it runs out, to read the two against each other. */}
                <span className="usage-when" title={l.resetsAt ? `Resets ${resetsWhen(l.resetsAt)}` : undefined}>
                  {[said(l), l.resetsAt && `resets in ${dur(new Date(l.resetsAt) - now)}`].filter(Boolean).join(", ")}
                </span>
              </div>
            ))}
          </div>
        ))}
      </div>
    ),
  };
}
