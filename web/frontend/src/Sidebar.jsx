import { useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { cx, isTyping, listFilter, LRM, statusLabel, statusLetter } from "./util.js";
import { useLayer } from "./Overlays.jsx";
import { ancestorsOf, buildTree, dirPaths, ignoredDirs, visibleRows } from "./tree.js";
import { AttachButton, ThreadList } from "./Threads.jsx";
import { SidePanes, usageItem, usePadItem } from "./Panes.jsx";
import { todoItem } from "./Todos.jsx";
import { SessionList } from "./Agent.jsx";
import { TerminalList } from "./Terminal.jsx";
import { BoardSideList } from "./Board.jsx";
import { PluginList } from "./Plugins.jsx";
import { PathFilterPanel } from "./PathFilter.jsx";
import { BranchRow, ModeSwitch } from "./Header.jsx";
import { FileIcon } from "./fileicons.jsx";
import {
  IconCheck, IconChevron, IconCollapse, IconComment, IconExpand, IconFile, IconFilter,
} from "./icons.jsx";

const MIN_WIDTH = 180;
// Rows drawn beyond each edge of the list's view, so a scroll does not show a gap.
const ROW_MARGIN = 20;
const clampWidth = (w) => Math.round(Math.max(MIN_WIDTH, Math.min(w, window.innerWidth / 2)));


// The left rail: the mode, over what it lists. In the diff that is the changed
// files; in Code mode it is the whole repository, with changed files marked
// as they are in the diff. In Agent mode the tree's place is taken by the
// sessions, and in Terminal by the terminals.
export default function Sidebar({
  meta, pr, right, mode, files, onOpenIgnored, threads, activePath, viewed, onSelect,
  generatedCount, hideGenerated, onHideGenerated, pathFilter, onPathFilter, filteredOut, hiddenGenerated,
  filtersPaused, onPauseFilters, onReset, oneFile, onOneFile, agent, terminal, board, plugins, onWidth, modes, onMode, attached, uncommitted, onFinishWorktree, onLog,
  guide, panes, onPanes, comments, commentsPath, usage, padFocus,
}) {
  const code = mode === "code";
  const openThreads = threads.filter((t) => !t.resolved).length;
  const padItem = usePadItem(padFocus);
  const items = [
    (mode === "diff" || code) && {
      id: "comments",
      label: "Comments",
      summary: openThreads > 0 && <span className="pane-count">{openThreads}</span>,
      title: `The review's comments, which agents read from ${commentsPath}`,
      // Until folded or opened by hand: open while there are some to read.
      startsFolded: openThreads === 0,
      body: <CommentsList {...comments} threads={threads} />,
    },
    mode === "agent" && agent.sessions && todoItem(agent),
    usageItem(usage),
    padItem,
  ].filter(Boolean);
  // A pane maximised hides the mode's own list; its foot stays.
  const paneMax = items.some((it) => it.id === panes[mode]?.max);
  const [filter, setFilter] = useState("");
  const [pathFilterOpen, setPathFilterOpen] = useState(false);
  const pathFilterOn = !!(pathFilter.include.trim() || pathFilter.exclude.trim());
  const hidden = filteredOut + hiddenGenerated;
  // Each tree keeps the folders flipped from where it starts. The diff's starts
  // open, since it holds only what changed; Code mode's is the whole
  // repository, so it starts folded. A filter starts with every match showing
  // and keeps its own throwaway folds, so clearing it brings the tree back. An
  // ignored folder starts folded in any of them: it is listed once opened.
  const [flips, setFlips] = useState(() => ({ diff: new Set(), code: new Set(), filter: new Set() }));

  const openByFile = useMemo(() => {
    const m = new Map();
    for (const t of threads) if (!t.resolved) m.set(t.file, (m.get(t.file) || 0) + 1);
    return m;
  }, [threads]);

  // Deferred, so what is typed shows at once and the list catches up after:
  // filtering and building the tree for a large folder takes a moment.
  const q = useDeferredValue(filter.trim());
  const shown = useMemo(() => {
    const keep = listFilter(q);
    return keep ? files.filter((f) => keep(f.path)) : files;
  }, [files, q]);
  const tree = useMemo(() => buildTree(shown), [shown]);
  const treeKind = q ? "filter" : code ? "code" : "diff";
  const ignored = useMemo(() => ignoredDirs(tree), [tree]);
  const startsOpen = useCallback((path) => treeKind !== "code" && !ignored.has(path), [treeKind, ignored]);
  const flipped = flips[treeKind];
  const isOpen = useCallback((path) => startsOpen(path) !== flipped.has(path), [startsOpen, flipped]);
  const setOpen = (paths, open) =>
    setFlips((f) => {
      const next = new Set(f[treeKind]);
      for (const p of paths) open === startsOpen(p) ? next.delete(p) : next.add(p);
      return { ...f, [treeKind]: next };
    });
  const rows = useMemo(() => visibleRows(tree, isOpen), [tree, isOpen]);
  const allDirs = useMemo(() => dirPaths(tree), [tree]);
  const allFolded = allDirs.length > 0 && !allDirs.some(isOpen);

  useEffect(() => {
    for (const { node } of rows) if (node.ignored && isOpen(node.path)) onOpenIgnored?.([node.path]);
  }, [rows]);

  // Keep the file being read in sight, as VS Code's explorer does: open the
  // folders it sits in, then scroll the tree to it. Only a change of file (or
  // of mode) does this, so folding or browsing the tree by hand is never undone
  // from under you. Code mode's tree arrives after its file does, and a file in
  // an ignored folder after that folder is listed, so the file turning up
  // counts as a change too.
  const listRef = useRef(null);
  const revealing = useRef(null);
  const activeIn = useMemo(() => !!activePath && files.some((f) => f.path === activePath), [files, activePath]);
  useEffect(() => {
    if (!activePath) return;
    const shut = ancestorsOf(tree, activePath).filter((p) => !isOpen(p));
    if (shut.length) setOpen(shut, true);
    revealing.current = activePath;
  }, [activePath, mode, activeIn]);

  // The list draws only the rows in view, plus a margin: a filter opens every
  // folder, and a button apiece for a folder of 40,000 files took seconds to
  // lay out. Rows are all one height, which the stylesheet sets.
  const [win, setWin] = useState({ top: 0, height: 0, row: 24 });
  const listMounted = mode !== "agent" && mode !== "terminal" && mode !== "board";
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const measure = () =>
      setWin({
        top: list.scrollTop,
        height: list.clientHeight,
        row: parseFloat(getComputedStyle(list).getPropertyValue("--row-h")) || 24,
      });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(list);
    list.addEventListener("scroll", measure, { passive: true });
    return () => {
      ro.disconnect();
      list.removeEventListener("scroll", measure);
    };
  }, [listMounted]);
  const first = Math.max(0, Math.floor(win.top / win.row) - ROW_MARGIN);
  const last = Math.min(rows.length, Math.ceil((win.top + win.height) / win.row) + ROW_MARGIN);

  // After every render: scroll once the row a reveal is waiting for is in the
  // list. It falls back to a folded folder only when that folder is not about
  // to open.
  useEffect(() => {
    const path = revealing.current;
    const list = listRef.current;
    if (!path || !list) return;
    const i = rows.findIndex(({ node }) => node.path === path || (node.dir && !isOpen(node.path) && path.startsWith(node.path + "/")));
    if (rows[i]?.node.path !== path && ancestorsOf(tree, path).some((p) => !isOpen(p))) return;
    revealing.current = null;
    if (i < 0) return;
    const top = i * win.row - list.scrollTop;
    // A row's worth of margin, so it does not sit flush against the edge.
    const off = top < 0 ? top - win.row : top + win.row > list.clientHeight ? top + 2 * win.row - list.clientHeight : 0;
    if (off) list.scrollTo({ top: list.scrollTop + off, behavior: "smooth" });
  });

  const toggleDir = (path) => setOpen([path], !isOpen(path));
  // Expanding all leaves ignored folders folded, or node_modules would be listed.
  const setAllOpen = (open) =>
    setFlips((f) => ({ ...f, [treeKind]: new Set(allDirs.filter((p) => (open && !ignored.has(p)) !== startsOpen(p))) }));

  const totals = useMemo(
    () =>
      files.reduce(
        (acc, f) => ({ add: acc.add + (f.additions || 0), del: acc.del + (f.deletions || 0) }),
        { add: 0, del: 0 },
      ),
    [files],
  );

  // As the ask panel does it: the drag writes to the DOM and commits on release.
  const rootRef = useRef(null);
  const drag = useRef(null);
  const onResizeDown = (e) => {
    e.preventDefault();
    drag.current = { x: e.clientX, w: rootRef.current.offsetWidth, to: 0 };
    e.currentTarget.setPointerCapture(e.pointerId);
    document.body.classList.add("resizing", "resizing-side");
  };
  const onResizeMove = (e) => {
    const d = drag.current;
    if (!d) return;
    d.to = clampWidth(d.w + (right ? d.x - e.clientX : e.clientX - d.x));
    rootRef.current.parentElement.style.setProperty("--side-w", d.to + "px");
  };
  const onResizeUp = () => {
    const d = drag.current;
    if (!d) return;
    drag.current = null;
    document.body.classList.remove("resizing", "resizing-side");
    if (d.to) onWidth(d.to);
  };
  // Code mode's decorations: what changed, by path.
  const statusOf = useMemo(() => new Map(files.filter((f) => f.status).map((f) => [f.path, f])), [files]);
  const ignoredCount = useMemo(() => files.reduce((n, f) => n + (f.ignored ? 1 : 0), 0), [files]);
  const seenCount = useMemo(() => files.reduce((n, f) => n + (viewed.has(f.path) ? 1 : 0), 0), [files, viewed]);
  const { unseen, sessions, elsewhere } = agent;
  const unseenCount = useMemo(
    () => (unseen?.size ? [sessions, ...(elsewhere || []).map((f) => f.sessions)].flat().filter((s) => s && unseen.has(s.id)).length : 0),
    [unseen, sessions, elsewhere],
  );

  return (
    <aside className={cx("sidebar", paneMax && "pane-max")} ref={rootRef}>
      <div
        className="side-resize"
        title="Drag to resize, double-click to reset"
        onPointerDown={onResizeDown}
        onPointerMove={onResizeMove}
        onPointerUp={onResizeUp}
        onPointerCancel={onResizeUp}
        onDoubleClick={() => {
          rootRef.current.parentElement.style.removeProperty("--side-w");
          onWidth(0);
        }}
      />
      <BranchRow meta={meta} pr={pr} onFinish={onFinishWorktree} onLog={onLog} />
      <div className="sidebar-modes">
        <ModeSwitch mode={mode} modes={modes} onMode={onMode} attached={attached} uncommitted={uncommitted} unseen={unseenCount} />
      </div>
      {mode === "agent" ? (
        <SessionList {...agent} />
      ) : mode === "terminal" ? (
        <TerminalList {...terminal} />
      ) : mode === "board" ? (
        <BoardSideList {...board} />
      ) : mode === "plugins" ? (
        <PluginList {...plugins} />
      ) : (
        <>
          {/* A board ticket's walkthrough, beside the files it goes through. */}
          {guide && <div className="sidebar-guide">{guide}</div>}
          <div className="sidebar-filter">
            <input
              value={filter}
              placeholder="Filter files or globs"
              title="Part of a path, or a glob: *.go, src/**/*.ts. Separate several with commas; start one with ! to hide what it matches."
              onChange={(e) => {
                setFilter(e.target.value);
                setFlips((f) => ({ ...f, filter: new Set() }));
              }}
              onKeyDown={(e) => e.stopPropagation()}
            />
            {!code && (
              <button
                className={cx("ghost", (pathFilterOn || hideGenerated) && !filtersPaused && "on")}
                aria-expanded={pathFilterOpen}
                title={
                  filtersPaused
                    ? "Filters paused - showing every file"
                    : "Hide generated files, or pick the files to include or exclude"
                }
                onClick={() => setPathFilterOpen((o) => !o)}
              >
                <IconFilter size={13} />
              </button>
            )}
            {!code && onOneFile && (
              <button
                className={cx("ghost", oneFile && "on")}
                aria-pressed={oneFile}
                title={oneFile ? "Show every file in one scroll (o)" : "Review one file at a time (o)"}
                onClick={() => onOneFile(!oneFile)}
              >
                <IconFile size={13} />
              </button>
            )}
            {allDirs.length > 0 && (
              <button
                className="ghost"
                title={allFolded ? "Expand all folders" : "Collapse all folders"}
                onClick={() => setAllOpen(allFolded)}
              >
                {allFolded ? <IconExpand size={13} /> : <IconCollapse size={13} />}
              </button>
            )}
          </div>
          {!code && pathFilterOpen && (
            <PathFilterPanel
              hideGenerated={hideGenerated}
              onHideGenerated={onHideGenerated}
              generatedCount={generatedCount}
              pathFilter={pathFilter}
              onPathFilter={onPathFilter}
            />
          )}
          {!code && hidden > 0 && (
            <div className={cx("filter-note", filtersPaused && "paused")}>
              <span>
                {filtersPaused ? `Filters paused: ${hidden} would be hidden` : `${hidden} hidden`} (
                {[hiddenGenerated && `${hiddenGenerated} generated`, filteredOut && `${filteredOut} excluded`]
                  .filter(Boolean)
                  .join(", ")}
                )
              </span>
              <button className="link" onClick={() => onPauseFilters(!filtersPaused)}>
                {filtersPaused ? "Resume" : "Show all"}
              </button>
            </div>
          )}
          <div className="file-list" ref={listRef}>
            <div style={{ height: rows.length * win.row, paddingTop: first * win.row, boxSizing: "border-box" }}>
            {rows.slice(first, last).map(({ node, depth }) => {
              if (node.dir) {
                const expanded = isOpen(node.path);
                // A folded folder stands in for everything inside it: its
                // unresolved comments, and the file being read.
                const open = expanded ? 0 : node.paths.reduce((n, p) => n + (openByFile.get(p) || 0), 0);
                const holdsActive = !expanded && activePath?.startsWith(node.path + "/");
                const changed = code && folderStatus(node.paths, statusOf);
                return (
                  <button
                    key={"d:" + node.path}
                    className={cx(
                      "file-row", "dir-row",
                      node.ignored && "ignored",
                      holdsActive && "holds-active",
                      changed && "st-" + changed,
                      !code && node.paths.every((p) => viewed.has(p)) && "seen",
                    )}
                    style={{ "--depth": depth }}
                    onClick={() => toggleDir(node.path)}
                    aria-expanded={expanded}
                    title={node.path + "/" + (node.ignored ? " - ignored" : "")}
                  >
                    <IconChevron size={12} className={cx("twisty", expanded && "open")} />
                    <span className="name">
                      {LRM}
                      {node.name}
                    </span>
                    {open > 0 && <CommentCount n={open} />}
                    {changed && <span className="change-dot" title="Holds changed files" />}
                  </button>
                );
              }
              const f = node.file;
              const open = openByFile.get(f.path) || 0;
              const letter = f.status && statusLetter(f);
              const seen = !code && viewed.has(f.path);
              const what = f.untracked ? "untracked" : statusLabel[f.status];
              return (
                <button
                  key={f.path}
                  className={cx("file-row", activePath === f.path && "on", letter && "st-" + letter, seen && "seen", f.ignored && "ignored")}
                  style={{ "--depth": depth }}
                  onClick={() => onSelect(f.path)}
                  title={
                    f.path +
                    (f.ignored ? " - ignored" : !letter ? "" : code ? ` - ${what} in this diff` : ` - ${what}${f.generated ? " (generated)" : ""}`)
                  }
                >
                  <FileIcon path={f.path} size={12} className="slot" />
                  <span className="name">
                    {LRM}
                    {node.name}
                  </span>
                  {!code && f.generated && <span className="gen-tag" title="Generated - diff not shown">gen</span>}
                  {open > 0 && <CommentCount n={open} />}
                  {seen && <IconCheck size={12} className="seen-check" />}
                  {!code && (
                    <span className="counts">
                      {f.additions > 0 && <span className="add">+{f.additions}</span>}
                      {f.deletions > 0 && <span className="del">-{f.deletions}</span>}
                    </span>
                  )}
                  {letter && <span className="st-letter">{letter}</span>}
                </button>
              );
            })}
            </div>
            {shown.length === 0 && <div className="empty">No files match.</div>}
          </div>
          <div className="sidebar-foot">
            {code ? (
              <span className="dim">
                {modes.includes("diff") && `${statusOf.size} changed of `}
                {(files.length - ignoredCount).toLocaleString()} files
              </span>
            ) : (
              <>
                <span className="add">+{totals.add}</span>
                <span className="del">-{totals.del}</span>
                <span className="spacer" />
                <span className="dim">
                  {seenCount}/{files.length} viewed
                </span>
                <ResetButton onReset={onReset} />
                <span className="review-progress" style={{ "--done": files.length ? seenCount / files.length : 0 }} />
              </>
            )}
          </div>
        </>
      )}
      <SidePanes mode={mode} panes={panes} onPanes={onPanes} items={items} />
    </aside>
  );
}

// AskPanel is the Ask conversation at the page's right in any mode, opened and
// closed from the header. Its width is dragged from its left edge.
export function AskPanel({ ask, widthVar, onWidth, onClose }) {
  const rootRef = useRef(null);
  const drag = useRef(null);
  const onResizeDown = (e) => {
    e.preventDefault();
    drag.current = { x: e.clientX, w: rootRef.current.offsetWidth, to: 0 };
    e.currentTarget.setPointerCapture(e.pointerId);
    document.body.classList.add("resizing", "resizing-comments");
  };
  const onResizeMove = (e) => {
    const d = drag.current;
    if (!d) return;
    d.to = Math.round(Math.max(MIN_WIDTH + 60, Math.min(d.w - (e.clientX - d.x), window.innerWidth / 2)));
    rootRef.current.parentElement.style.setProperty(widthVar, d.to + "px");
  };
  const onResizeUp = () => {
    const d = drag.current;
    if (!d) return;
    drag.current = null;
    document.body.classList.remove("resizing", "resizing-comments");
    if (d.to) onWidth(d.to);
  };
  return (
    // Esc from within closes it, but not from a box being written in.
    <aside className="comments-panel ask-panel" ref={rootRef} onKeyDown={(e) => e.key === "Escape" && !isTyping(e.target) && onClose()}>
      <div
        className="side-resize comments-resize"
        title="Drag to resize, double-click to reset"
        onPointerDown={onResizeDown}
        onPointerMove={onResizeMove}
        onPointerUp={onResizeUp}
        onPointerCancel={onResizeUp}
        onDoubleClick={() => {
          rootRef.current.parentElement.style.removeProperty(widthVar);
          onWidth(0);
        }}
      />
      {ask}
    </aside>
  );
}

// AskDialog is the same conversation over the page, for when there is no room
// to keep it beside. Not the overlays' Modal, whose Esc would beat the message
// box's own: there Esc takes back what was sent, or stops the turn.
export function AskDialog({ ask, onClose }) {
  const ref = useRef(null);
  useLayer(ref, 100);
  return createPortal(
    <div
      className="backdrop centred ask-backdrop"
      ref={ref}
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
      onKeyDown={(e) => e.key === "Escape" && !isTyping(e.target) && onClose()}
    >
      <div className="modal ask-dialog">{ask}</div>
    </div>,
    document.body,
  );
}

// CommentsList is every comment in the review: the Diff's and Files' pane on
// the desktop, the Comments tab on a phone.
export function CommentsList({ threads, onJump, onThreadAction, onAttach, onSend, onDelete }) {
  // Ticked comments go to a session, or go, together. Ones since deleted drop out.
  const [ticked, setTicked] = useState(() => new Set());
  const picked = threads.filter((t) => ticked.has(t.id));
  const tick = useCallback((id, on) => {
    setTicked((was) => {
      const next = new Set(was);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);
  const all = threads.length > 0 && picked.length === threads.length;
  return (
    <div className="comments">
      {/* A lone comment's own tick is its All; the bar comes with what it ticks. */}
      {(threads.length > 1 || picked.length > 0) && onSend && (
        <div className="comment-picks">
          <label className="pick-all" title={all ? "Take the ticks off" : "Tick them all"}>
            <input type="checkbox" className="tick" checked={all} onChange={() => setTicked(all ? new Set() : new Set(threads.map((t) => t.id)))} />
            {picked.length > 0 ? `${picked.length} of ${threads.length}` : "All"}
          </label>
          {picked.length > 0 && (
            <>
              <AttachButton
                what={picked.length === 1 ? "this comment" : `these ${picked.length} comments`}
                onClick={(to) => {
                  onSend(picked, to);
                  setTicked(new Set());
                }}
              />
              <button className="mini danger" onClick={() => onDelete(picked).then(() => setTicked(new Set()))}>
                Delete
              </button>
            </>
          )}
        </div>
      )}
      <div className="comment-list">
        {threads.length === 0 ? (
          <div className="empty">No comments yet. Drag across line numbers, or hover a line and hit +.</div>
        ) : (
          <ThreadList
            threads={threads}
            compact
            onAttach={onAttach}
            ticked={ticked}
            onTick={onSend ? tick : undefined}
            onAction={(action) => {
              if (action.type === "jump") onJump(action.thread);
              else onThreadAction(action);
            }}
          />
        )}
      </div>
    </div>
  );
}

const CommentCount = ({ n }) => (
  <span className="pill" title={`${n} open comment${n === 1 ? "" : "s"}`}>
    <IconComment size={11} />
    {n}
  </span>
);

// folderStatus is the decoration a folder takes from the changes inside it:
// modified wins over added, which wins over deleted, as in VS Code.
function folderStatus(paths, statusOf) {
  let best = "";
  for (const p of paths) {
    const f = statusOf.get(p);
    if (!f) continue;
    const s = f.status === "A" || f.status === "D" ? statusLetter(f) : "M";
    if (s === "M") return "M";
    if (best !== "A" && best !== "U") best = s;
  }
  return best;
}

function ResetButton({ onReset }) {
  return (
    <button className="reset" onClick={onReset} title="Delete every comment and viewed mark, to start the review over">
      Reset
    </button>
  );
}
