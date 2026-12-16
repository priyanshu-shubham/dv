import { Fragment, lazy, memo, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { api } from "./api.js";
import Header, { AUTO, CommitNote, PRESETS, prBase, usePR } from "./Header.jsx";
import { CommitLog } from "./Commits.jsx";
import Sidebar, { AskDialog, AskPanel } from "./Sidebar.jsx";
import { NO_FILTER } from "./PathFilter.jsx";
import FileDiff, { cssId, unshownBody } from "./FileDiff.jsx";
import CodeView from "./CodeView.jsx";
import { FilePalette, FileViewer, FinishWorktree, HelpOverlay, okToRestart, restartDv, SearchPanel, settingsDot, SettingsOverlay, useLogTrouble, useUpdate, WorktreeSession } from "./Overlays.jsx";
import FolderSwitcher from "./FolderSwitcher.jsx";
import { ActionsPalette, ActionsSettings, AskSettings, CommandOutput, isCommand, runAction, useAskSettings } from "./Actions.jsx";
import { BranchPalette } from "./Branches.jsx";
import { PRPalette } from "./PullRequests.jsx";
import { setPaths } from "./links.js";
import AgentView, { attachKey, ModelsSettings, RESUME } from "./Agent.jsx";
import TerminalView, { leavesArrows, useTerminals } from "./Terminal.jsx";
import { pluginsFor, PluginsView, usePlugins } from "./Plugins.jsx";
import BoardView, {
  CommitRange, commitRev, Guide, GuideStep, pickOf, readRange, ReviewsSettings, stepAim, stepPlaces, stretchOf, UNCOMMITTED, useBoard, useCommitRange, useGuideMarks, useTicketGuide, worktreeAt,
} from "./Board.jsx";
import AgentPrompt, { useAgentEvents } from "./AgentPrompt.jsx";
import { Notices, say, useAppBadge, useHubActivity, useNotices, useUnseen, waitingIn } from "./Notices.jsx";
import { HeldSecrets, SecretHover } from "./Secrets.jsx";
import { pushable, subscribe, usePush } from "./phone/push.js";
import { AttachTarget } from "./Threads.jsx";
import { withPane } from "./Panes.jsx";
import { lookingAt } from "./looking.js";
import { compareTreePaths, sortTreePaths } from "./tree.js";
import { mapLine, newLineFor, plainDiff } from "./hunks.js";
import { captureAnchor, restoreAnchor, useVersionPoll } from "./live.js";
import FindBar from "./FindBar.jsx";
import { IconBack, IconForward } from "./icons.jsx";
import { cellPos, fileMatches, findRegExp, headMatches, MAX_FOUND } from "./find.js";
import { blockAt } from "./markdown.js";
import { asMedia } from "./Preview.jsx";
import {
  BOARD_KEY,
  REVIEW_KEY,
  PLUGIN_KEY,
  byLastSent,
  cx,
  applyFileFilters,
  heldElsewhere,
  isFindKey,
  isMac,
  isSearchKey,
  isTyping,
  modKey,
  openFolderSession,
  OUTPUT_KEY,
  PHONE_APP,
  searchSeed,
  selecting,
  splitPath,
  TERMINAL_KEY,
  useDebounced,
  useMedia,
  usePersisted,
  chase,
  laidOut,
  yOf,
} from "./util.js";
import { followPrefs, readPref, setPref, usePref } from "./prefs.js";
import { boot, slug } from "./boot.js";
import { tabDot } from "./favicon.js";
import { tabName, useAppearance, useLook, useTabIcon } from "./appearance.js";
import { closeTask, startTask } from "./tasks.js";

// Shared empty lists so files without comments keep a stable `threads` prop.
const NO_THREADS = [];
const NO_FILES = [];
const RECENT_FILES = 10;
const NO_ATTACHED = [];
const NO_ATTACHED_BY = {};
const MODES = ["agent", "board", "diff", "code", "terminal"];
const FOLDER_MODES = ["agent", "code", "terminal"];

// dialogUp is a dialog over the page, which has the keys; a board ticket's is
// not one here, being worked in as a view is, and a file or search opens over it.
const dialogUp = () => document.querySelector(".backdrop:not(:has(> .board-ticket)), .prompt-backdrop:not([hidden])");


// The phone app's shell is its own chunk, fetched only by a phone; the parts
// it shares with the page's views come with them.
const Phone = lazy(() => import("./phone/Phone.jsx"));
const ActionsSheet = lazy(() => import("./phone/ActionsSheet.jsx"));

export default function App() {
  const [meta, setMeta] = useState(null);
  // A picked scope is a pin for this tab; a new session follows the work again.
  const [scope, setScope] = usePersisted("scope", AUTO, { session: true, folder: true });
  const [diff, setDiff] = useState(null);
  const [threads, setThreads] = useState([]);
  const [error, setError] = useState("");

  // A phone gets the phone app, drawn from the same state, rather than this
  // page. It has room for one side of a diff, and wraps by default, with its
  // own setting.
  const phoneApp = useMedia(PHONE_APP);
  const [viewPicked, setView] = usePersisted("view", "split");
  const view = phoneApp ? "unified" : viewPicked;
  const [contextLines, setContextLines] = usePref("user", "context", 3);
  const [wrapWide, setWrapWide] = usePersisted("wrap", false);
  const [wrapPhone, setWrapPhone] = usePersisted("wrapPhone", true);
  const [wrap, setWrap] = phoneApp ? [wrapPhone, setWrapPhone] : [wrapWide, setWrapWide];
  // The phone app lists its files apart already, so it keeps to the one scroll.
  const [oneFilePicked, setOneFile] = usePersisted("oneFile", false);
  const oneFile = oneFilePicked && !phoneApp;
  const [theme, setTheme, settings, setSettings] = useLook();
  const [hideGenerated, setHideGenerated] = usePref("repo", "hideGenerated", false);
  const [pathFilter, setPathFilter] = usePref("repo", "pathFilter", NO_FILTER);
  // Show all pauses the filters rather than clearing them, so they come back
  // as they were. Editing one, or a new page, turns them back on.
  const [filtersPaused, setFiltersPaused] = useState(false);
  const [sideWidth, setSideWidth] = usePersisted("sidebarWidth", 0); // 0: the stylesheet's default

  // Per-file view state. "I've read this" is a claim about one comparison, so
  // it is keyed on the resolved label — which for the auto scope is whatever it
  // settled on, not the word "auto". The marks live in .dv/viewed.json.
  const viewKey = diff ? scopeKey(scope, diff) : "";
  const [viewedList, setViewedList] = useState([]);
  const viewed = useMemo(() => new Set(viewedList), [viewedList]);
  const [collapsed, setCollapsed] = useState(() => new Set());

  const [fileData, setFileData] = useState({}); // path -> { fd, loading, error }
  const [activePath, setActivePath] = useState(null);
  // The line a jump is aiming at. Its block may be virtualised away, so the
  // file is told to keep that one mounted until the jump has landed.
  const [reveal, setReveal] = useState(null);
  const [composing, setComposing] = useState(null); // { path, side, start, end, quote, selected }
  // The overlay trail. Its last entry is what is on screen; the ones behind it
  // are the definitions the reader walked through to reach it, so a jump that
  // led somewhere unhelpful can be retraced instead of restarted.
  const [stack, setStack] = useState([]);
  const overlay = stack[stack.length - 1] || null;
  const behind = stack[stack.length - 2] || null;
  // Agent mode: the session on screen, the sessions to list, and what goes
  // with the next message - code, files and comments added from anywhere.
  const [agentId, setAgentId] = usePersisted("agentSession", "", { folder: true });
  const [agent, setAgent] = useState({ available: true, sessions: [], models: [], modes: [] });
  // By session, "" being the one the next new session starts as.
  const [attachedBy, setAttachedBy] = usePref("repo", "agentAttachedBy", NO_ATTACHED_BY);
  const [attachPick, setAttachPick] = usePref("repo", "agentAttachTo", null);
  const [temporaryNew, setTemporaryNew] = useState(false); // the blank session's Temporary toggle
  const agents = useMemo(() => ({ "": { available: agent.available, models: agent.models || [], mode: agent.mode, usage: agent.usage } }), [agent]);
  const planUsage = useMemo(
    () => [
      { agent: "", limits: agent.usage },
      { agent: "codex", limits: agent.codex?.usage },
      { agent: "agy", limits: agent.agy?.usage },
    ],
    [agent.usage, agent.codex?.usage, agent.agy?.usage],
  );
  const sideRight = settings.sidebar === "right";
  const [agentReveal, setAgentReveal] = useState(null);
  // Counts what was put in the Agent view's message box from elsewhere, each
  // to leave the box ready to write in.
  const [boxFocus, setBoxFocus] = useState(0);
  // The phone app shows a session over its tabs, which says when it is open;
  // going to a session from a notice asks it to open, by count.
  const [phoneSession, setPhoneSession] = useState(false);
  const [showSession, setShowSession] = useState(0);
  const [showCode, setShowCode] = useState(0);
  const phoneRef = useRef(phoneApp);
  phoneRef.current = phoneApp;
  // The phone's Comments tab; the desktop's comments are a pane of the sidebar.
  const [phoneComments, setPhoneComments] = usePersisted("commentsOpen", false, { folder: true });
  const [askOpen, setAskOpen] = usePersisted("askOpen", false, { folder: true });
  const [askWidth, setAskWidth] = usePersisted("askWidth", 0); // 0: the stylesheet's default
  // The Ask panel's conversation, out of the session list: "" until the first
  // question, and again after a new one. Kept by folder, so going to another
  // of the hub's and back, or a reload, finds it. askNow is a question asked
  // from the code, for its view to send; askFocus, code added for one.
  const [askId, setAskId] = usePersisted("askSession", "", { folder: true });
  const [askNow, setAskNow] = useState(null);
  const [askFocus, setAskFocus] = useState(0);
  const [askSettings] = useAskSettings();
  // Ask over the page instead of beside it; one or the other, never both.
  const [askDialog, setAskDialog] = useState(false);
  const askShown = (askOpen || askDialog) && !phoneApp;
  const askAs = askSettings.dialog ? "dialog" : "panel";
  const askIn = useCallback(
    (to) => {
      setAskDialog(to === "dialog");
      setAskOpen(to === "panel");
      if (to) setAskFocus((n) => n + 1);
    },
    [setAskOpen],
  );
  // What the Ask conversation was last seen doing: null until known. Hidden,
  // it is followed only while it may yet finish, for the Ask button's dot.
  const [askLive, setAskLive] = useState(null);
  const askLiveRef = useRef(askLive);
  askLiveRef.current = askLive;
  const [askDone, setAskDone] = useState(false);
  useEffect(() => {
    setAskLive(null);
    setAskDone(false);
  }, [askId]);
  useEffect(() => {
    if (askShown) setAskDone(false);
  }, [askShown]);
  const askMayWork = !askLive || askLive.busy || askLive.waiting;
  useEffect(() => {
    if (askShown || !askId || !askMayWork) return;
    return api.agentEvents(
      askId,
      (u) => {
        const now = { busy: !!u.live?.busy && !u.live.waiting, waiting: !!u.live?.waiting };
        if (askLiveRef.current?.busy && !now.busy) setAskDone(true);
        askLiveRef.current = now;
        setAskLive(now);
      },
      () => {},
    );
  }, [askShown, askId, askMayWork]);
  // The key of the Looking at chip taken out of the Ask box, until the view moves on.
  const [lookingOff, setLookingOff] = useState("");
  const [panes, setPanes] = usePersisted("sidePanes", {});
  const [padFocus, setPadFocus] = useState(0);
  const padFrom = useRef(null);
  const [phonePad, setPhonePad] = useState(false);

  const hovered = useRef(null); // { path, side, line } under the cursor
  const scrollRef = useRef(null);

  // Code mode: the whole repository, one file at a time. Both panes stay
  // mounted and the hidden one keeps its scroll, so switching back and forth
  // costs nothing. codeNav is its trail of files, like an editor's back and
  // forward: entries are { path, line, top, scroll }, scroll noted on leaving.
  // A folder outside git has nothing to diff, so it opens on its files.
  const folder = meta?.git === false;
  const plugins = usePlugins();
  const folderPlugins = useMemo(() => pluginsFor(plugins.on, "folder", plugins.states), [plugins.on, plugins.states]);
  // Until the list comes, a page left in Plugins stays there rather than flash another mode.
  const hasPlugins = folderPlugins.length > 0 || !plugins.data;
  const modes = useMemo(
    () => [...(folder ? FOLDER_MODES : MODES).filter((m) => m !== "terminal" || meta?.terminal), ...(folderPlugins.length ? ["plugins"] : [])],
    [folder, meta?.terminal, folderPlugins.length],
  );
  const [modePicked, setMode] = usePersisted("mode", "agent", { folder: true });
  const mode = folder && modePicked === "diff" ? "code" : modePicked === "plugins" && !hasPlugins ? "agent" : modePicked;
  const [pluginPicked, setPluginPicked] = usePersisted("plugin", "", { folder: true });
  const pluginShown = folderPlugins.some((p) => p.id === pluginPicked) ? pluginPicked : folderPlugins[0]?.id || "";
  const [pluginsVisited, setPluginsVisited] = useState(mode === "plugins");
  if (mode === "plugins" && !pluginsVisited) setPluginsVisited(true);
  const modeRef = useRef(mode);
  modeRef.current = mode;
  // Once opened, the Agent view stays, hidden in the other modes like they are
  // in it: drawing a long conversation again takes a second.
  const [agentVisited, setAgentVisited] = useState(mode === "agent");
  if (mode === "agent" && !agentVisited) setAgentVisited(true);
  // So does the Terminal view, which keeps the terminals it showed attached.
  const [termVisited, setTermVisited] = useState(mode === "terminal");
  if (mode === "terminal" && !termVisited) setTermVisited(true);
  const [boardVisited, setBoardVisited] = useState(mode === "board");
  if (mode === "board" && !boardVisited) setBoardVisited(true);
  const [board, loadBoard, boardError] = useBoard(mode === "board" && !phoneApp);
  const [ticketOpen, setTicketOpen] = useState(null);
  const [ticketSession, setTicketSession] = useState(null); // the session the open ticket shows
  const [ticketView, setTicketView] = useState(null); // { view, agent, sid }: where in the open ticket the reader is
  // A ticket is a dialog over the board alone: going anywhere else, as a
  // notice or a link to a session takes you, closes it.
  useEffect(() => {
    if (mode !== "board") setTicketOpen(null);
  }, [mode]);
  // A ticket open is a step in the browser's history, so Back, or a mouse's
  // back button, returns to the board. The phone app keeps history its own way.
  const ticketPushed = useRef(false);
  useEffect(() => {
    if (phoneApp) return;
    if (ticketOpen && !ticketPushed.current) {
      history.pushState({ dvTicket: ticketOpen }, "");
      ticketPushed.current = true;
    } else if (ticketOpen) history.replaceState({ dvTicket: ticketOpen }, "");
    else if (ticketPushed.current) {
      ticketPushed.current = false;
      if (history.state?.dvTicket) history.back();
    }
  }, [ticketOpen, phoneApp]);
  useEffect(() => {
    const onPop = () => {
      if (!ticketPushed.current || history.state?.dvTicket) return;
      ticketPushed.current = false;
      setTicketOpen(null);
    };
    addEventListener("popstate", onPop);
    return () => removeEventListener("popstate", onPop);
  }, []);
  // A ticket open has Go to file and Search look in its worktree.
  const boardLook = useMemo(() => {
    const t = mode === "board" && ticketOpen && board?.tickets?.find((x) => x.id === ticketOpen);
    return t?.worktree ? { id: t.id, root: worktreeAt(t) } : null;
  }, [mode, ticketOpen, board]);
  const [terms, loadTerms, tmuxSessions] = useTerminals(mode === "terminal");
  const [termPicked, setTermId] = usePersisted("terminal", "", { folder: true });
  const termId = terms?.some((t) => t.id === termPicked) ? termPicked : terms?.[0]?.id || "";
  const [termFocus, setTermFocus] = useState(0);
  const codeRef = useRef(null);
  const [lastCode, setLastCode] = usePersisted("codePath", "", { folder: true });
  const [codeNav, setCodeNav] = useState(() => {
    if (!lastCode) return { stack: [], at: -1 };
    const was = readPlace().code;
    return { stack: [{ path: lastCode, scroll: was?.path === lastCode ? was.scroll : undefined }], at: 0 };
  });
  const codeAt = codeNav.stack[codeNav.at] || null;
  const codePath = codeAt?.path || "";
  const [plain, setPlain] = useState(null); // { path, fd } or { path, error }: a file outside the diff
  const [repoFiles, setRepoFiles] = useState(null); // { files, ignored }
  // The ignored folders opened in the explorer, which lists them a level at a time.
  const [openIgnored, setOpenIgnored] = useState(() => new Set());
  const listIgnored = useCallback(
    (dirs) => setOpenIgnored((s) => (dirs.every((d) => s.has(d)) ? s : new Set([...s, ...dirs]))),
    [],
  );

  useAppearance(theme, settings);

  // Automatic moves to another comparison as the work does - a commit leaves
  // nothing uncommitted - and says so, or the diff changes under the reader
  // with nothing to show why. Not on the first load, nor on picking it. Only
  // the diff shows it, so a move made elsewhere is told on coming back to it.
  const autoWas = useRef(null); // { picked, label }
  const autoNow = scope.kind === "auto" && diff?.scope?.picked ? diff.scope : null;
  useEffect(() => {
    if (mode !== "diff") return;
    const was = autoWas.current;
    autoWas.current = autoNow && { picked: autoNow.picked, label: autoNow.label };
    if (!was || !autoNow || was.picked === autoNow.picked) return;
    const why = was.picked === "working" ? "Nothing is uncommitted any more" : autoNow.picked === "working" ? "There are uncommitted changes again" : autoNow.desc;
    say(`Diff now shows ${autoNow.label}`, why);
  }, [autoNow?.picked, mode]);

  // Claude Code's prompts waiting on the reader. The session on screen in the
  // Agent view asks in its conversation; the rest are told of in notices, and
  // answered in a window over the page opened from one or from the bell.
  const { requests, sessions: activity } = useAgentEvents();
  const elsewhere = useHubActivity();
  useAppBadge(requests.length + waitingIn(elsewhere));
  const unseen = useUnseen(activity, agent.board, elsewhere, (phoneApp ? (phoneSession && agentId) : mode === "agent" ? agentId : mode === "board" && ticketSession) || "");
  const unseenIn = useMemo(() => new Set((elsewhere || []).filter((f) => f.sessions?.some((s) => unseen.has(s.id))).map((f) => f.slug)), [elsewhere, unseen]);
  // Sessions dv runs that are at work, here or in the hub's other folders: a restart stops them.
  const working = [activity, ...(elsewhere || []).map((f) => f.sessions)].flat().filter((s) => s?.busy && s.running === "dv").length;
  // What the conversation on screen asks, it asks in place: the Agent view's, and the Ask panel's.
  const windowed = useMemo(
    () => requests.filter((r) => (mode !== "agent" || r.session !== agentId) && (!askShown || r.session !== askId)),
    [requests, mode, agentId, askShown, askId],
  );
  const askingSessions = useMemo(() => new Set(requests.map((r) => r.session)), [requests]);
  const [promptOpen, setPromptOpen] = useState(false);
  const promptRef = useRef(false);
  promptRef.current = promptOpen && windowed.length > 0;
  const [promptFocus, setPromptFocus] = useState(null);
  const seenRequests = useRef(new Set());
  const [arrived, setArrived] = useState(0);
  useEffect(() => {
    const fresh = requests.filter((r) => !seenRequests.current.has(r.id));
    for (const r of fresh) seenRequests.current.add(r.id);
    if (fresh.length) setArrived((n) => n + fresh.length);
    if (!windowed.length) setPromptOpen(false);
  }, [requests, windowed]);
  const closePrompt = useCallback(() => setPromptOpen(false), []);
  const [desktopNotices, setDesktopNotices] = usePersisted("desktopNotices", false);

  useEffect(() => {
    api.meta().then(setMeta).catch((e) => setError(e.message));
  }, []);

  // The versions of the comments and viewed marks on screen. Both can change
  // outside this page - another tab, `dv reset`, an agent - and the poll
  // reloads whichever moved.
  const threadsAt = useRef("");
  const viewedAt = useRef("");

  const loadThreads = useCallback(() => {
    api
      .threads()
      .then((r) => {
        threadsAt.current = r.version;
        setThreads(r.threads || []);
      })
      .catch(() => {});
  }, []);

  // Read the current set through a ref so callbacks keep one identity for the
  // life of the page; every memoised file section depends on that.
  const viewedRef = useRef(viewed);
  viewedRef.current = viewed;
  const viewKeyRef = useRef(viewKey);
  viewKeyRef.current = viewKey;
  // Counts marks sent, so a load that one of them overtook is dropped rather
  // than briefly undoing it. The write moves the version; the poll loads again.
  const viewedWrites = useRef(0);

  const loadViewed = useCallback(() => {
    const key = viewKeyRef.current;
    if (!key) return;
    const writes = viewedWrites.current;
    api
      .viewed(key)
      .then((r) => {
        if (key !== viewKeyRef.current || writes !== viewedWrites.current) return;
        viewedAt.current = r.version;
        // Unmarked elsewhere, a file opens back up as it would unmarked here.
        const now = new Set(r.paths);
        const gone = [...viewedRef.current].filter((p) => !now.has(p));
        setViewedList(r.paths);
        if (gone.length)
          setCollapsed((c) => {
            const next = new Set(c);
            for (const p of gone) next.delete(p);
            return next;
          });
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    setViewedList([]);
    loadViewed();
  }, [viewKey, loadViewed]);

  const onNotes = useCallback(
    (v) => {
      if (v.comments !== threadsAt.current) {
        threadsAt.current = v.comments;
        loadThreads();
      }
      if (v.viewed !== viewedAt.current) {
        viewedAt.current = v.viewed;
        loadViewed();
      }
      followPrefs(v.prefs);
    },
    [loadThreads, loadViewed],
  );

  // Live updates. versionRef is the repository fingerprint the diff on screen
  // was listed at. loadGen counts full loads, so a fetch one of them overtook
  // is dropped instead of landing on a different comparison.
  const versionRef = useRef("");
  const [repoAt, setRepoAt] = useState(0);
  const loadGen = useRef(0);
  const diffRef = useRef(diff);
  diffRef.current = diff;
  const fileDataRef = useRef(fileData);
  fileDataRef.current = fileData;
  const composingRef = useRef(composing);
  composingRef.current = composing;
  const fetchSeq = useRef(new Map()); // path -> latest request, so an older one cannot land last
  const held = useRef(new Map()); // path -> newer diff, waiting for the composer there to close

  // applyInPlace commits an update without moving what the reader is looking
  // at: the line at the top of the view is noted, the update rendered
  // synchronously, and the line put back. `swap` is a file whose diff is being
  // replaced, which that line may have moved within.
  const applyInPlace = useCallback((update, swap) => {
    const root = scrollRef.current;
    const a = captureAnchor(root);
    const follow = a?.line && swap?.path === a.path;
    if (follow) {
      const prev = fileDataRef.current[a.path]?.fd;
      if (prev) Object.assign(a, mapLine(prev, swap.fd, a.side, a.line));
    }
    flushSync(() => {
      // Where the line landed may be a block virtualisation has let go of.
      if (follow) setReveal({ path: a.path, line: a.line });
      update();
    });
    if (a) restoreAnchor(root, a);
  }, []);

  const swapFile = useCallback(
    (path, fd) => applyInPlace(() => setFileData((p) => (p[path] ? { ...p, [path]: { fd } } : p)), { path, fd }),
    [applyInPlace],
  );

  // fetchFile loads one file's diff. A refresh keeps the current one on screen
  // until the new one is in, rather than a loading stub whose height would
  // shift the page, and holds it back from a file that is being commented on:
  // swapping the rows would take the draft with them.
  const fetchFile = useCallback(
    (path, refresh) => {
      const gen = loadGen.current;
      const seq = (fetchSeq.current.get(path) || 0) + 1;
      fetchSeq.current.set(path, seq);
      const current = () => gen === loadGen.current && fetchSeq.current.get(path) === seq;
      api
        .diffFile(scope, path)
        .then((fd) => {
          if (!current()) return;
          if (refresh) {
            if (composingRef.current?.path === path) held.current.set(path, fd);
            else swapFile(path, fd);
            return;
          }
          setFileData((p) => ({ ...p, [path]: { fd } }));
          // The listing may have moved on while this was in flight.
          const e = diffRef.current?.files.find((f) => f.path === path);
          if (e && e.rev !== fd.rev) fetchFile(path, true);
        })
        .catch((e) => {
          if (current() && !refresh) setFileData((p) => ({ ...p, [path]: { error: e.message } }));
        });
    },
    [scope, swapFile],
  );

  const loadDiff = useCallback(
    async (opts = {}) => {
      const gen = ++loadGen.current;
      held.current.clear();
      try {
        const d = await api.diffList(scope);
        if (gen !== loadGen.current) return;
        d.files?.sort((a, b) => compareTreePaths(a.path, b.path));
        // A worktree's version isn't the checkout's the poll compares it with.
        if (!scope.in) versionRef.current = d.version;
        setDiff(d);
        setError("");
        // Dropping cached file bodies is what makes a reload (r) honest: each
        // visible section refetches against the new working tree.
        setFileData({});
        if (!opts.keepActive) setActivePath(d.files[0]?.path ?? null);
      } catch (e) {
        if (gen !== loadGen.current) return;
        setError(e.message);
        setDiff(null);
      }
    },
    [scope],
  );

  useEffect(() => {
    loadDiff();
    loadThreads();
  }, [loadDiff, loadThreads]);

  const needFile = useCallback(
    (path) => {
      // Media is shown from its own URL; its diff would only read it whole.
      if (asMedia(diffRef.current?.files.find((f) => f.path === path))) return;
      setFileData((prev) => {
        if (prev[path]) return prev;
        fetchFile(path, false);
        return { ...prev, [path]: { loading: true } };
      });
    },
    [fetchFile],
  );

  // needFiles is needFile for a whole list, a batch a request, for find in page:
  // it wants every file at once, and one request apiece would list the
  // comparison on the server once for each.
  const needFiles = useCallback(
    (paths) => {
      const fresh = paths.filter((p) => !fileDataRef.current[p]);
      if (!fresh.length) return;
      setFileData((prev) => {
        const next = { ...prev };
        for (const p of fresh) next[p] ||= { loading: true };
        return next;
      });
      const gen = loadGen.current;
      for (let i = 0; i < fresh.length; i += FILES_PER_REQUEST) {
        const batch = fresh.slice(i, i + FILES_PER_REQUEST);
        const seqs = new Map();
        for (const p of batch) {
          const seq = (fetchSeq.current.get(p) || 0) + 1;
          fetchSeq.current.set(p, seq);
          seqs.set(p, seq);
        }
        const current = (p) => gen === loadGen.current && fetchSeq.current.get(p) === seqs.get(p);
        const land = (each) => {
          const landed = {};
          for (const p of batch) if (current(p)) landed[p] = each(p);
          setFileData((prev) => ({ ...prev, ...landed }));
          return landed;
        };
        api
          .diffFiles(scope, batch)
          .then((res) => {
            const landed = land((p) => (res[p]?.fd ? { fd: res[p].fd } : { error: res[p]?.error || "Not loaded" }));
            // The listing may have moved on while this was in flight.
            for (const [p, st] of Object.entries(landed)) {
              const e = diffRef.current?.files.find((f) => f.path === p);
              if (st.fd && e && e.rev !== st.fd.rev) fetchFile(p, true);
            }
          })
          .catch((e) => land(() => ({ error: e.message })));
      }
    },
    [scope, fetchFile],
  );

  // liveUpdate folds the repository's current state into the page. Entries
  // that did not change keep their identity, so their sections skip the
  // render; files whose content moved are refetched and swapped in place.
  const liveUpdate = useCallback(async () => {
    const was = diffRef.current;
    if (!was) return loadDiff({ keepActive: true });
    const gen = loadGen.current;
    const d = await api.diffList(scope);
    if (gen !== loadGen.current) return;
    d.files?.sort((a, b) => compareTreePaths(a.path, b.path));
    if (!scope.in) versionRef.current = d.version;

    const before = new Map(was.files.map((f) => [f.path, f]));
    const files = (d.files || []).map((f) => {
      const b = before.get(f.path);
      return b && JSON.stringify(b) === JSON.stringify(f) ? b : f;
    });
    const unchanged =
      files.length === was.files.length &&
      files.every((f, i) => f === was.files[i]) &&
      JSON.stringify([d.scope, d.head, d.uncommitted]) === JSON.stringify([was.scope, was.head, was.uncommitted]);
    // The same diff over different files: an edit outside it, or anything at
    // all in a folder outside git. Code mode reads those files still.
    if (unchanged) return scope.in || setRepoAt((n) => n + 1);

    const byPath = new Map(files.map((f) => [f.path, f]));
    applyInPlace(() => {
      setDiff({ ...d, files });
      setMeta((m) => (m ? { ...m, head: d.head } : m));
      // A file gone from the diff drops its body; one that failed gets another try.
      setFileData((p) => Object.fromEntries(Object.entries(p).filter(([path, st]) => byPath.has(path) && !st.error)));
    });
    for (const [path, st] of Object.entries(fileDataRef.current)) {
      if (st.fd && st.fd.rev !== byPath.get(path)?.rev) fetchFile(path, true);
    }
  }, [scope, loadDiff, applyInPlace, fetchFile]);

  const [offline, setOffline] = useState(false);
  useVersionPoll(versionRef, liveUpdate, onNotes, setOffline);
  // The checkout's version doesn't move with a ticket's worktree, so that is listed again on its own.
  useEffect(() => {
    if (!scope.in) return;
    const tick = setInterval(() => document.visibilityState === "visible" && liveUpdate(), 5000);
    return () => clearInterval(tick);
  }, [scope.in, liveUpdate]);

  // A file that changed while a comment was being written there catches up
  // once the composer closes. Deferred a tick, because the swap renders
  // synchronously and React will not do that from inside an effect.
  useEffect(() => {
    for (const [path, fd] of held.current) {
      if (composing?.path === path) continue;
      held.current.delete(path);
      setTimeout(() => swapFile(path, fd));
    }
  }, [composing, swapFile]);

  // The Diff toggle counts uncommitted files wherever the page is not showing them.
  const showingUncommitted = mode === "diff" && [diff?.scope.kind, diff?.scope.picked].includes("working");
  // Listed in a ticket's worktree, the count is the worktree's, not this checkout's.
  const ownUncommitted = scope.in ? 0 : diff?.uncommitted || 0;
  const uncommittedElsewhere = showingUncommitted ? 0 : ownUncommitted;

  const generatedCount = useMemo(() => (diff?.files || []).filter((f) => f.generated).length, [diff]);
  // A board ticket's branch, as "Open in Code view" shows it, comes with the
  // stretch of its commits picked to read, shared with the ticket, and its
  // reviewer's walkthrough, whose step walked to is scrolled to and marked.
  const shownTicket = useTicketGuide(scope);
  const guided = shownTicket?.guide ? shownTicket : null;
  // So does a ticket's branch in the Diff view: the main checkout may be on
  // another branch entirely, whose index puts its names on other lines.
  const shownTicketT = mode === "diff" && scope.ticket && shownTicket?.t?.worktree ? shownTicket.t : null;
  const lookWithin = useMemo(
    () => boardLook || (shownTicketT ? { id: shownTicketT.id, root: worktreeAt(shownTicketT) } : null),
    [boardLook, shownTicketT?.id, shownTicketT?.worktree],
  );
  const lookRef = useRef(lookWithin);
  lookRef.current = lookWithin;
  const [guideStep, setGuideStep] = useState(null);
  const guideCarry = useRef(null); // the step the ticket was on, coming from it
  useEffect(() => {
    setGuideStep(guided ? guideCarry.current : null);
    if (guided) guideCarry.current = null;
  }, [guided?.t.id]);
  const guideAt = guided && guideStep != null ? guided.guide.steps[guideStep] : null;
  const [pickedCommits, pickCommits] = useCommitRange(shownTicket?.t.id || "none");
  const ticketCommits = useMemo(() => [...(shownTicket?.commits || [])].reverse(), [shownTicket]);
  const readCommits = shownTicket ? readRange(shownTicket.t, ticketCommits, pickedCommits) : null;
  // The walkthrough reads the whole.
  const ticketFrom = guideStep != null ? null : readCommits?.from;
  const ticketTo = guideStep != null ? null : readCommits?.to;
  const ticketBase = shownTicket?.changes?.slice(0, shownTicket.changes.indexOf("..."));
  // In Build, read in its worktree, as the ticket does: the checkout has only
  // the branch's commits, not the builder's work on top.
  const ticketBuilding = shownTicket?.t.stage === "build" && !!shownTicket.t.worktree && !!ticketBase;
  // On the scope too: "Open in Code view" on the ticket already shown resets
  // it to the committed range without fetching the ticket again. A scope
  // moved off the ticket still sees it here for a render, so isn't pulled back.
  useEffect(() => {
    if (!shownTicket || !ticketBase || scope.kind !== "custom") return;
    const id = shownTicket.t.id;
    if (scope.ticket !== id && !scope.rev.endsWith("..." + shownTicket.t.branch)) return;
    const within = ticketBuilding ? id : undefined;
    const rev =
      ticketBuilding && !ticketTo ? (ticketFrom ? `${ticketFrom.slice(0, 12)}..` : `${ticketBase}...`) : commitRev(ticketBase, shownTicket.t.branch, ticketFrom, ticketTo);
    if (scope.rev !== rev || scope.ticket !== id || scope.in !== within || !!scope.own !== !!ticketFrom)
      setScope({ kind: "custom", rev, ticket: id, in: within, own: !!ticketFrom });
  }, [shownTicket, ticketBase, ticketBuilding, ticketFrom, ticketTo, scope]);

  // Any other comparison over more than one commit, or commits and work not
  // yet committed, is read a stretch at a time too: the stretch is a custom
  // range that keeps, as `within`, the comparison it was taken from.
  const whole = scope.within || scope;
  const [span, setSpan] = useState(null); // { base, commits newest first, worktree, uncommitted }
  const wholeKey = JSON.stringify([whole.kind, whole.rev]);
  useEffect(() => {
    setSpan(null);
    if (mode !== "diff" || shownTicket || scope.ticket) return;
    let live = true;
    api.diffCommits(whole).then((s) => live && setSpan(s), () => {});
    return () => {
      live = false;
    };
  }, [mode, wholeKey, !!shownTicket, diff?.head, !!diff?.uncommitted]);
  const spanStops = useMemo(
    () => (span ? [...span.commits].reverse().concat(span.uncommitted ? [UNCOMMITTED] : []) : []),
    [span],
  );
  // The stretch read, of a ticket's commits or this comparison's stops.
  const ticketHasU = ticketBuilding && scope.in === shownTicket.t.id && diff?.uncommitted > 0;
  const ticketStops = useMemo(() => (ticketHasU ? [...ticketCommits, UNCOMMITTED] : ticketCommits), [ticketCommits, ticketHasU]);
  const stretch = shownTicket ? stretchOf(ticketStops, ticketFrom, ticketTo) : stretchOf(spanStops, scope.within ? scope.from : null, scope.within ? scope.to : null);
  const stretchStops = shownTicket ? ticketStops : spanStops;
  const pickStretch = (l, h) => {
    if (shownTicket) return pickCommits(pickOf(ticketStops, l, h));
    if (l === 0 && h === spanStops.length - 1) return setScope(whole);
    const { from, to } = pickOf(spanStops, l, h);
    const start = (from || span.base).slice(0, 12);
    // Run on to the working tree, a range with nothing after its two dots.
    const end = to ? to.slice(0, 12) : span.worktree ? "" : spanStops[spanStops.length - 1].sha.slice(0, 12);
    setScope({ kind: "custom", rev: `${start}..${end}`, within: whole, withinLabel: scope.within ? scope.withinLabel : diff?.scope?.label, from, to, own: !!from });
  };
  // Ending before the last stop, the code is as it was then: read only.
  const earlierStretch = stretchStops.length > 1 && stretch.hi !== stretchStops.length - 1;
  const guideFd = guideAt && fileData[guideAt.file]?.fd;
  const guidePlaces = useMemo(() => stepPlaces(guideAt, guideFd), [guideAt, guideFd]);
  const guidePin = useMemo(() => guideAt && { start: guideAt.start, end: guideAt.end }, [guideAt]);
  useGuideMarks("guide-marks-code", mode === "diff" ? guidePlaces : null);
  const { files, filteredOut, hiddenGenerated } = useMemo(
    () => applyFileFilters(diff?.files || [], { hideGenerated, pathFilter, paused: filtersPaused }),
    [diff, hideGenerated, pathFilter, filtersPaused],
  );
  // A file the filters hide, or none yet, gives way to the first.
  const shownPath = oneFile ? (files.some((f) => f.path === activePath) ? activePath : files[0]?.path) : null;
  const currentPath = oneFile ? shownPath : activePath;
  const showAll = useCallback(() => setFiltersPaused(true), []);
  const changeHideGenerated = useCallback(
    (v) => {
      setFiltersPaused(false);
      setHideGenerated(v);
    },
    [setHideGenerated],
  );
  const changePathFilter = useCallback(
    (f) => {
      setFiltersPaused(false);
      setPathFilter(f);
    },
    [setPathFilter],
  );
  const threadsByFile = useMemo(() => {
    const m = new Map();
    for (const t of threads) {
      // The old side of Claude's edit is the file before that edit, which no
      // comparison here shows.
      if (t.origin && t.side === "old") continue;
      if (!m.has(t.file)) m.set(t.file, []);
      m.get(t.file).push(t);
    }
    return m;
  }, [threads]);

  // jumpToFile brings a file, or a line in it, into the diff: the line a third
  // of the way down, a file where its header pins.
  const jumpToFile = useCallback(
    (path, line) => {
      setActivePath(path);
      if (line) setReveal({ path, line });
      needFile(path); // do not wait for the observer to notice we are heading there
      const root = scrollRef.current;
      const section = () => document.getElementById("file-" + cssId(path));
      if (!root) return;
      // One file at a time, the file is only drawn once this render lands, and
      // it starts at the top. Scrolling first leaves no frame of the old file mid-way.
      if (oneFile) {
        root.scrollTo({ top: 0, behavior: "instant" });
        if (!line) return;
      } else if (!section()) return;
      chase(root, () => {
        const el = section();
        if (!el) return null;
        const found = line ? el.querySelector(`[data-line="${line}"]`) : null;
        const anchor = laidOut(found) ? found : null;
        return { y: yOf(root, anchor || el, anchor ? root.clientHeight / 3 : FILE_TOP), final: !line || !!anchor };
      });
    },
    [needFile, oneFile],
  );

  // jumpToStep brings a walkthrough's step into the diff, as stepAim places it.
  const jumpToStep = useCallback(
    (st) => {
      setActivePath(st.file);
      setReveal({ path: st.file, line: st.start });
      needFile(st.file);
      const root = scrollRef.current;
      const section = () => document.getElementById("file-" + cssId(st.file));
      if (!root) return;
      if (oneFile) root.scrollTo({ top: 0, behavior: "instant" });
      else if (!section()) return;
      chase(root, () => {
        const el = section();
        if (!el) return null;
        const y = stepAim(root, el, st);
        return y != null ? { y, final: true } : { y: yOf(root, el, FILE_TOP), final: false };
      });
    },
    [needFile, oneFile],
  );

  // A walkthrough's step is jumped to as it is walked to, or once its file is
  // listed, the diff coming in after the walkthrough.
  const guideFileListed = !!guideAt && files.some((f) => f.path === guideAt.file);
  useEffect(() => {
    if (mode === "diff" && guideFileListed) jumpToStep(guideAt);
  }, [guideAt, guideFileListed]);

  // Switching between the two, the file being read stays on screen.
  const wasOneFile = useRef(oneFile);
  useEffect(() => {
    if (wasOneFile.current === oneFile) return;
    wasOneFile.current = oneFile;
    if (activePath) jumpToFile(activePath);
  }, [oneFile]);

  // openCode shows a file in Code mode as a new step in its trail, with `line`
  // brought to `top` px down (a third of the way when not given). `replace`
  // moves the current step instead when it is on the same file.
  const openCode = useCallback((path, line = 0, { top, replace } = {}) => {
    const root = codeRef.current;
    const y = modeRef.current === "code" && root ? root.scrollTop : undefined;
    setCodeNav((nav) => {
      const { stack, at } = nav;
      const cur = stack[at];
      if (cur?.path === path && (replace || cur.line === line)) {
        if (!replace) return nav; // already there
        return { stack: [...stack.slice(0, at), { path, line, top }, ...stack.slice(at + 1)], at };
      }
      const kept = stack.slice(0, at + 1);
      if (cur) kept[at] = { ...cur, scroll: y ?? cur.scroll };
      // A jump marks the line it lands on; a mode switch only keeps the place.
      const trail = [...kept, { path, line, top, hit: replace ? 0 : line }].slice(-50);
      return { stack: trail, at: trail.length - 1 };
    });
  }, []);

  const stepCode = useCallback((d) => {
    const y = codeRef.current?.scrollTop;
    setCodeNav(({ stack, at }) => {
      if (!stack[at + d]) return { stack, at };
      const trail = [...stack];
      trail[at] = { ...trail[at], scroll: y };
      trail[at + d] = { ...trail[at + d] }; // a new identity, so the view goes back to it
      return { stack: trail, at: at + d };
    });
  }, []);

  useEffect(() => setLastCode(codePath), [codePath, setLastCode]);

  // Rendered or as source, the line at the top stays where it was.
  const [preview, setPreview] = usePref("user", "preview", false);
  const togglePreview = useCallback(
    (on) => {
      const a = captureAnchor(codeRef.current);
      setPreview(on);
      if (a?.line) openCode(a.path, a.line, { top: a.top, replace: true });
    },
    [setPreview, openCode],
  );

  // Leaving the page notes where the reader was, in the view they were in.
  const placeRef = useRef(null);
  placeRef.current = { scope: scopeKey(scope, diff), path: codePath };
  useEffect(() => {
    const save = () => {
      const place = readPlace();
      if (modeRef.current === "diff") place.diff = { scope: placeRef.current.scope, at: captureAnchor(scrollRef.current) };
      if (modeRef.current === "code" && codeRef.current) place.code = { path: placeRef.current.path, scroll: codeRef.current.scrollTop };
      try {
        sessionStorage.setItem(PLACE_KEY, JSON.stringify(place));
      } catch {}
    };
    const onHide = () => document.visibilityState === "hidden" && save();
    window.addEventListener("pagehide", save);
    document.addEventListener("visibilitychange", onHide);
    return () => {
      window.removeEventListener("pagehide", save);
      document.removeEventListener("visibilitychange", onHide);
    };
  }, []);
  // Coming back to Diff, the line goes back where it was once its file is
  // drawn: for the same comparison, and only as the page opens.
  const placed = useRef(mode !== "diff");
  useEffect(() => {
    if (placed.current || !diff) return;
    placed.current = true;
    const was = readPlace().diff;
    const a = was?.at;
    const root = scrollRef.current;
    if (!a || !root || was.scope !== scopeKey(scope, diff)) return;
    if (a.line) setReveal({ path: a.path, line: a.line });
    chase(root, () => {
      const section = document.getElementById("file-" + cssId(a.path));
      if (!section) return null;
      const cell = a.line ? section.querySelector(`[data-side="${a.side}"][data-line="${a.line}"]`) : null;
      const el = cell || section;
      const y = root.scrollTop + el.getBoundingClientRect().top - root.getBoundingClientRect().top - (cell ? a.top : a.sectionTop);
      return { y, final: !!cell || !a.line };
    });
  }, [diff]);

  // Arriving at a step: back to where it was left, or to its line.
  useEffect(() => {
    const root = codeRef.current;
    if (!root || !codeAt || modeRef.current !== "code") return;
    const { path, line, top, scroll } = codeAt;
    if (scroll != null) return chase(root, () => ({ y: scroll, final: !!root.querySelector(".code-file .row") }));
    if (!line) {
      root.scrollTo({ top: 0, behavior: "instant" });
      return;
    }
    setReveal({ path, line });
    return chase(root, () => {
      const cell = root.querySelector(`.code-file [data-line="${line}"]`) || blockAt(root, line);
      return cell && { y: yOf(root, cell, top ?? root.clientHeight / 3), final: true };
    });
  }, [codeAt]);

  // The explorer is what the new side of the comparison holds - plus what the
  // diff deletes, which is still part of the review - and follows live updates.
  useEffect(() => {
    if (mode !== "code") return;
    let live = true;
    api.tree(scope, [...openIgnored]).then((r) => live && setRepoFiles(r)).catch(() => {});
    return () => {
      live = false;
    };
  }, [mode, scope, diff, repoAt, openIgnored]);
  // A file read inside an ignored folder, as when the page is opened again,
  // needs the folders down to it listed before the tree can show it.
  useEffect(() => {
    const top = codePath && repoFiles?.ignored.find((p) => p.endsWith("/") && codePath.startsWith(p));
    if (!top) return;
    const parts = codePath.split("/");
    const dirs = [];
    for (let i = top.split("/").length - 1; i < parts.length; i++) dirs.push(parts.slice(0, i).join("/"));
    listIgnored(dirs);
  }, [repoFiles, codePath, listIgnored]);
  // Ignored entries go under the rest, so a file force-added in an ignored
  // folder is not dimmed. A folder not yet listed ends in "/".
  const explorer = useMemo(() => {
    if (!repoFiles) return [];
    const entries = new Map();
    for (const p of repoFiles.ignored) entries.set(p, { path: p, ignored: true });
    for (const p of repoFiles.files) entries.set(p, { path: p });
    for (const f of diff?.files || []) entries.set(f.path, f);
    return sortTreePaths([...entries.keys()]).map((p) => entries.get(p));
  }, [repoFiles, diff]);

  // A changed file comes from the diff, which knows what changed in it; any
  // other is read off the same side of the comparison.
  const codeEntry = useMemo(() => diff?.files.find((f) => f.path === codePath) || null, [diff, codePath]);
  useEffect(() => {
    if (mode !== "code" || !codePath) return;
    if (codeEntry) {
      needFile(codePath);
      return;
    }
    let live = true;
    api
      .file(codePath, scope, "new")
      .then((r) => live && setPlain(r.media ? { path: codePath, media: { type: r.media, stamp: r.stamp } } : { path: codePath, fd: plainDiff(r) }))
      .catch((e) => live && setPlain({ path: codePath, error: e.message }));
    return () => {
      live = false;
    };
  }, [mode, codePath, codeEntry, scope, diff, needFile, repoAt]);
  const codeState = codeEntry ? fileData[codePath] : plain?.path === codePath ? plain : null;
  const viewing = overlay?.type === "file" ? overlay.file : "";
  useEffect(() => {
    if (viewing && diff?.files.some((f) => f.path === viewing)) needFile(viewing);
  }, [viewing, diff, needFile]);

  // Find in page, in whichever pane is showing. DiffBody publishes the rows each
  // file lays out into `bodies`, drawn or not, and the matches come from those,
  // so what is found does not depend on what virtualisation has mounted. `find`
  // is the bar's query and toggles while it is open; findCur is the match it is
  // on, { path, side, line, start }.
  const [find, setFind] = useState(null);
  const lastFind = useRef({ query: "", caseSens: false, wholeWord: false, regex: false, focus: 0 });
  const [findCur, setFindCur] = useState(null);
  const bodies = useRef({ diff: new Map(), code: new Map() });
  const [bodiesAt, setBodiesAt] = useState(0);
  const findOpen = useRef(false);
  findOpen.current = !!find;
  const onBody = useMemo(() => {
    const publish = (pane) => (path, body) => {
      if (body) bodies.current[pane].set(path, body);
      else bodies.current[pane].delete(path);
      if (findOpen.current) setBodiesAt((n) => n + 1);
    };
    return { diff: publish("diff"), code: publish("code") };
  }, []);

  const findQuery = useDebounced(find?.query ?? "", 120);
  const findSpec = find && { ...find, query: findQuery };
  const compiled = useMemo(() => findSpec && findRegExp(findSpec), [findQuery, find?.caseSens, find?.wholeWord, find?.regex, !!find]);
  // find stays set when switching to a mode without the bar, which searches nothing.
  const findPaths = useMemo(
    () => (mode === "code" ? (codePath ? [codePath] : []) : mode === "diff" ? files.map((f) => f.path) : []),
    [mode, codePath, files],
  );
  // In the diff a file's header path is found too, expanded or not; in Code
  // mode the one header is the file already open, so only its lines are.
  // One file at a time, the files not shown publish nothing, so find lays them
  // out itself. Kept per fd, as the search re-runs with each keystroke.
  const unshownCache = useRef(new WeakMap());
  const unshown = (path) => {
    const fd = fileData[path]?.fd;
    if (!fd) return null;
    const threads = threadsByFile.get(path) || NO_THREADS;
    const hit = unshownCache.current.get(fd);
    if (hit?.view === view && hit.contextLines === contextLines && hit.threads === threads) return hit.body;
    const body = unshownBody(fd, view, contextLines, threads);
    unshownCache.current.set(fd, { view, contextLines, threads, body });
    return body;
  };
  const found = useMemo(() => {
    if (!compiled?.re) return null;
    const list = [];
    const byFile = new Map();
    const heads = new Map();
    let capped = false;
    for (const [i, path] of findPaths.entries()) {
      if (list.length >= MAX_FOUND) {
        capped = true;
        break;
      }
      const head = mode === "diff" && headMatches(files[i], compiled.re);
      if (head) {
        heads.set(path, head.ranges);
        for (const m of head.list) list.push(m);
      }
      const body = bodies.current[mode].get(path) || (mode === "diff" && oneFile && unshown(path));
      const f = body ? fileMatches(path, body, compiled.re) : null;
      if (!f?.list.length) continue;
      byFile.set(path, f.byLine);
      for (const m of f.list) list.push(m);
    }
    return { list, byFile, heads, capped: capped || list.length > MAX_FOUND };
  }, [compiled, findPaths, files, mode, bodiesAt, oneFile, fileData, view, contextLines, threadsByFile]);
  const findIndex = useMemo(() => (found && findCur ? found.list.findIndex((m) => sameMatch(m, findCur)) : -1), [found, findCur]);

  // The diff's files still to load: a match in one of them is not found yet.
  // Folded files and generated ones are left out, as they would be on screen.
  const findWants = useMemo(
    () => (find && mode === "diff" ? files.filter((f) => !f.generated && !asMedia(f) && !collapsed.has(f.path)).map((f) => f.path) : []),
    [!!find, mode, files, collapsed],
  );
  useEffect(() => {
    if (findQuery && findWants.length) needFiles(findWants);
  }, [findQuery, findWants, needFiles]);
  const findPending = findQuery ? findWants.filter((p) => !fileData[p] || fileData[p].loading).length : 0;

  // showMatch puts the find bar on a match, and scrolls to it unless it is
  // already in view. The row may be virtualised away, so reveal keeps its
  // block mounted until the scroll lands.
  const showMatch = useCallback(
    (m) => {
      setFindCur({ path: m.path, side: m.side, line: m.line, start: m.start });
      const code = modeRef.current === "code";
      const root = code ? codeRef.current : scrollRef.current;
      // One file at a time, a match in another file is drawn only once it is shown.
      const sectionOf = () => (code ? root?.querySelector(".code-file") : document.getElementById("file-" + cssId(m.path)));
      if (!root || (!sectionOf() && (code || !oneFile))) return;
      if (!m.line) {
        setActivePath(m.path);
        const section = sectionOf();
        const top = section ? section.getBoundingClientRect().top - root.getBoundingClientRect().top : -1;
        if (top >= 0 && top <= root.clientHeight - 80) return;
        return chase(root, () => {
          const s = sectionOf();
          return s && { y: yOf(root, s, FILE_TOP), final: true };
        });
      }
      const cellAt = () => sectionOf()?.querySelector(`[data-side="${m.side}"][data-line="${m.line}"]`);
      const cell = cellAt();
      if (cell && inView(root, cell)) return;
      setReveal({ path: m.path, line: m.line });
      if (!code) {
        setActivePath(m.path);
        needFile(m.path);
      }
      chase(root, () => {
        const s = sectionOf();
        if (!s) return null;
        const c = cellAt();
        return c ? { y: yOf(root, c, root.clientHeight / 3), final: true } : { y: yOf(root, s, FILE_TOP), final: false };
      });
    },
    [needFile, oneFile],
  );

  // nearestMatch is the first match at or after the line at the top of the view.
  const nearestMatch = () => {
    const list = found.list;
    const pane = modeRef.current;
    const a = captureAnchor(pane === "code" ? codeRef.current : scrollRef.current);
    const order = new Map(findPaths.map((p, i) => [p, i]));
    const fa = order.get(a?.path);
    if (fa === undefined) return list[0];
    const body = bodies.current[pane].get(a.path);
    const pa = a.line && body ? cellPos(body, a.side, a.line) : 0;
    return list.find((m) => order.get(m.path) > fa || (m.path === a.path && m.pos >= pa)) || list[0];
  };

  const stepFind = useRef(null);
  stepFind.current = (dir) => {
    const list = found?.list;
    if (!list?.length) return;
    if (findIndex >= 0) return showMatch(list[(findIndex + dir + list.length) % list.length]);
    const near = nearestMatch();
    showMatch(dir > 0 ? near : list[(list.indexOf(near) - 1 + list.length) % list.length]);
  };

  // A new query lands on the match nearest the reader, as a browser's find does,
  // unless the match it was on still matches. It waits for files still loading
  // when nothing has matched yet.
  const landing = useRef(false);
  useEffect(() => {
    landing.current = true;
  }, [findQuery, find?.caseSens, find?.wholeWord, find?.regex]);
  useEffect(() => {
    if (!found || !landing.current) return;
    if (!found.list.length) {
      if (!findPending) landing.current = false;
      return;
    }
    landing.current = false;
    if (findIndex < 0) showMatch(nearestMatch());
  }, [found, findPending]);

  const openFind = useCallback((seed) => {
    setFind((f) => {
      const base = f || lastFind.current;
      return { ...base, query: seed || base.query, focus: base.focus + 1 };
    });
  }, []);
  const changeFind = useCallback((patch) => setFind((f) => f && { ...f, ...patch }), []);
  const closeFind = useCallback(() => {
    setFind((f) => {
      if (f) lastFind.current = f;
      return null;
    });
    setFindCur(null);
  }, []);

  // Ctrl+F is taken before anything focused can keep it, so it reaches find from
  // a composer too, seeded like Ctrl+K: the selection in a text box, else on the
  // page, else the code whose selection opened the composer - which goes if
  // nothing was typed in it. Over a modal, Claude's request or a Markdown preview
  // in Code mode the browser's own find stays: those draw every line.
  useEffect(() => {
    const onKey = (e) => {
      if (promptRef.current || document.querySelector(".backdrop") || ["agent", "terminal", "board"].includes(modeRef.current)) return;
      if (modeRef.current === "code" && codeRef.current?.querySelector(".md-preview")) return;
      if (isFindKey(e)) {
        e.preventDefault();
        if (e.target.closest?.(".find-bar")) return openFind("");
        const t = e.target;
        const box = t.closest?.(".composer");
        const typed = typeof t.selectionStart === "number" ? t.value.slice(t.selectionStart, t.selectionEnd) : "";
        const seed = searchSeed(typed || window.getSelection()?.toString()) || box?.dataset.selected || "";
        if (box?.dataset.selected && !box.dataset.draft && seed === box.dataset.selected) setComposing(null);
        openFind(seed);
      } else if (findOpen.current && (e.key === "F3" || ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "g"))) {
        e.preventDefault();
        stepFind.current(e.shiftKey ? -1 : 1);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [openFind]);

  // Alt+H goes where ← dv at the top left does, from the message box too. Read
  // by code, as Option+H on a Mac types a dead key.
  useEffect(() => {
    if (!boot.base) return;
    const onKey = (e) => {
      if (e.code !== "KeyH" || !e.altKey || e.metaKey || e.ctrlKey || e.shiftKey) return;
      if (document.querySelector(".backdrop, .prompt-backdrop:not([hidden])")) return;
      e.preventDefault();
      location.href = phoneRef.current ? "/?folders" : "/";
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  const findBar = find && (
    <FindBar
      find={find}
      total={found?.list.length || 0}
      index={findIndex}
      capped={!!found?.capped}
      pending={findPending}
      error={compiled?.error}
      onChange={changeFind}
      onStep={(dir) => stepFind.current(dir)}
      onClose={closeFind}
    />
  );

  // Switching mode keeps the reader's place: the line at the top of one view is
  // put at the same height in the other, when the other has it.
  const pendingDiff = useRef(null);
  // `at` is where to land, { path, side, line, top }, in place of the line
  // at the top of the view.
  const switchMode = useCallback(
    (next, at) => {
      const from = modeRef.current;
      // Board again, from a ticket, is the way back to the board.
      if (next === from && next === "board") return setTicketOpen(null);
      if (next === from) return;
      if ([next, from].some((m) => m === "agent" || m === "terminal" || m === "board" || m === "plugins")) return setMode(next);
      const a = at || captureAnchor(from === "diff" ? scrollRef.current : codeRef.current);
      if (next === "code") {
        const path = a?.path || activePath;
        if (path) {
          const fd = fileDataRef.current[path]?.fd;
          const side = diffRef.current?.files.find((f) => f.path === path)?.status === "D" ? "old" : "new";
          const line = !a?.line ? 0 : a.side === side || !fd ? a.line : newLineFor(fd, a.line);
          openCode(path, line, { top: a?.line ? a.top : undefined, replace: true });
        }
      } else {
        const path = a?.path || codePath;
        if (diffRef.current?.files.some((f) => f.path === path)) pendingDiff.current = a?.line ? a : { path };
      }
      setMode(next);
    },
    [activePath, codePath, openCode, setMode],
  );
  const onCodeDiff = useCallback((at) => switchMode("diff", at), [switchMode]);
  useEffect(() => {
    if (mode !== "diff") return;
    const a = pendingDiff.current;
    pendingDiff.current = null;
    const root = scrollRef.current;
    const el = a && document.getElementById("file-" + cssId(a.path));
    if (!root || !el) return;
    setActivePath(a.path);
    needFile(a.path);
    if (a.line) setReveal({ path: a.path, line: a.line });
    return chase(root, () => {
      const cell = a.line && el.querySelector(`[data-side="${a.side}"][data-line="${a.line}"]`);
      // A line folded into a gap has no row; the top of its file is the nearest place.
      if (cell) return { y: yOf(root, cell, a.top), final: true };
      return { y: yOf(root, el, FILE_TOP), final: !a.line || !el.dataset.pending };
    });
  }, [mode, needFile]);

  const collapsedRef = useRef(collapsed);
  collapsedRef.current = collapsed;

  // Folding a file that has been scrolled into keeps its header where it was
  // pinned. Left alone, the page keeps its offset, and with the file's rows
  // gone that offset lands partway into the next file.
  const setFolded = useCallback((path, fold) => {
    const apply = () =>
      setCollapsed((c) => {
        const next = new Set(c);
        if (fold) next.add(path);
        else next.delete(path);
        return next;
      });
    const root = scrollRef.current;
    const el = document.getElementById("file-" + cssId(path));
    if (!fold || !root || !el || el.getBoundingClientRect().top >= root.getBoundingClientRect().top) return apply();
    flushSync(apply);
    const y = root.scrollTop + el.getBoundingClientRect().top - root.getBoundingClientRect().top - FILE_TOP;
    root.scrollTo({ top: y, behavior: "instant" });
  }, []);

  const toggleViewed = useCallback(
    (path) => {
      const wasViewed = viewedRef.current.has(path);
      setViewedList((list) => (wasViewed ? list.filter((p) => p !== path) : [...list, path]));
      viewedWrites.current++;
      api.markViewed(viewKeyRef.current, [path], !wasViewed).catch(loadViewed);
      // Marking a file viewed folds it away; un-marking opens it back up.
      setFolded(path, !wasViewed);
    },
    [setFolded, loadViewed],
  );

  // One file at a time, a file marked viewed gives way to the next still to
  // view, coming round to those skipped earlier.
  const viewAndNext = useCallback(
    (path) => {
      const was = viewedRef.current.has(path);
      toggleViewed(path);
      if (was) return;
      const i = files.findIndex((f) => f.path === path);
      const next = [...files.slice(i + 1), ...files.slice(0, i)].find((f) => !viewedRef.current.has(f.path));
      if (next) jumpToFile(next.path);
    },
    [files, toggleViewed, jumpToFile],
  );
  const onToggleViewed = oneFile ? viewAndNext : toggleViewed;

  const resetReview = useCallback(async () => {
    const n = threads.length;
    const what = n ? `${n === 1 ? "the comment thread" : `all ${n} comment threads`} and every viewed mark` : "every viewed mark";
    if (!confirm(`Start the review over? This deletes ${what}, in every comparison, and can't be undone.`)) return;
    try {
      await api.reset();
    } catch (e) {
      setError(e.message);
      return;
    }
    loadThreads();
    loadViewed();
  }, [threads, loadThreads, loadViewed]);

  const toggleCollapse = useCallback((path) => setFolded(path, !collapsedRef.current.has(path)), [setFolded]);

  const createComment = useCallback(
    async (payload) => {
      // Under the whole comparison, whatever stretch of it is read: a ticket's
      // branch's range, as the ticket files them, or the one the stretch came from.
      const t = await api.createThread({ scope: shownTicket?.changes || scope.withinLabel || diff?.scope?.label || scope.kind, ...payload });
      loadThreads();
      return t;
    },
    [diff, scope, loadThreads, shownTicket],
  );

  const onThreadAction = useCallback(
    async (action) => {
      const { type, thread } = action;
      if (type === "jump") {
        if (thread.origin) {
          setMode("agent");
          setAgentId(thread.origin.session);
          setShowSession((n) => n + 1);
          return setAgentReveal({ tool: thread.origin.tool });
        }
        // A comment on a file outside the diff can only be shown in Code mode.
        const entry = diffRef.current?.files.find((f) => f.path === thread.file);
        if (modeRef.current === "diff" && entry) return jumpToFile(thread.file, thread.endLine);
        // Code shows the new side, where a removed line stands at its replacement.
        const fd = fileDataRef.current[thread.file]?.fd;
        const moved = thread.side === "old" && entry?.status !== "D" && fd;
        setMode("code");
        setShowCode((n) => n + 1);
        return openCode(thread.file, moved ? newLineFor(fd, thread.endLine) : thread.endLine);
      }
      if (type === "reply") await api.reply(thread.id, action.body);
      else if (type === "resolve") await api.setResolved(thread.id, action.resolved);
      else if (type === "editComment") await api.editComment(thread.id, action.commentId, action.body);
      else if (type === "deleteComment") {
        const last = thread.comments.length === 1;
        if (last && !confirm("Delete this comment? The thread goes with it.")) return;
        await api.deleteComment(thread.id, action.commentId);
      }
      loadThreads();
    },
    [jumpToFile, loadThreads, openCode, setMode, setAgentId],
  );

  // Opening an overlay from the diff starts a fresh trail; following a symbol
  // out of one extends it. `left` is noted on the overlay being covered - where
  // it was scrolled to, what had been typed - so stepping back returns to it as
  // it was rather than to the top of the definition they arrived at.
  const openOverlay = useCallback((o) => setStack([o]), []);
  useEffect(() => {
    // A new at opens Settings anew on tab, where it is open already on another.
    const open = (e) => openOverlay({ type: "settings", tab: e.detail?.tab, at: Date.now() });
    window.addEventListener("dv:settings", open);
    return () => window.removeEventListener("dv:settings", open);
  }, [openOverlay]);
  // The last search as it was left, which asking for search again without a
  // new query brings back: its results, and the row and scroll it had.
  const lastSearch = useRef(null);
  const keepSearch = useCallback((o, { query, opts, place }) => {
    const same = query === o.query;
    lastSearch.current = {
      type: "search", query, opts, place, from: o.from,
      seed: same ? o.seed : undefined, source: same ? o.source : undefined, draft: same ? o.draft : undefined,
    };
  }, []);
  const openSearch = useCallback(
    (query) => {
      const last = lastSearch.current;
      openOverlay(last && (!query || query === last.query) ? last : { type: "search", query: query || undefined });
    },
    [openOverlay],
  );
  const pushOverlay = useCallback((o, left) => {
    setStack((s) => {
      const trail = left && s.length ? [...s.slice(0, -1), { ...s[s.length - 1], ...left }] : s;
      return [...trail, o];
    });
  }, []);
  const goBack = useCallback(() => setStack((s) => s.slice(0, -1)), []);
  const closeOverlay = useCallback(() => setStack([]), []);

  // The phone app shows a file on a screen of its own, over whatever it was
  // opened from; it is asked to by count.
  const showCodeAt = useCallback(
    (file, line = 0) => {
      setStack([]);
      setMode("code");
      openCode(file, line);
      setShowCode((n) => n + 1);
    },
    [openCode, setMode],
  );

  // Where a jump lands: in place in Code mode, and in a viewer over the diff -
  // or over Claude's request, when that is open, so Esc comes back to it. One
  // into an edit not yet made, a draft, only a viewer can show.
  const goTo = useCallback(
    (file, line, left, draft) => {
      if (draft) return pushOverlay({ type: "file", file, line, draft }, left);
      if (phoneRef.current && !promptRef.current) return showCodeAt(file, line);
      if (modeRef.current !== "code" || promptRef.current) return pushOverlay({ type: "file", file, line }, left);
      setStack([]);
      openCode(file, line);
    },
    [pushOverlay, openCode, showCodeAt],
  );

  // reviewFile takes a file an agent changed to where changes are reviewed: in
  // Diff, at the file, while the diff holds it; else to the file itself. The
  // jump waits for Diff to be drawn, which the switch only asks for.
  const reviewFile = useCallback(
    (path) => {
      if (!diffRef.current?.files.some((f) => f.path === path)) return goTo(path);
      switchMode("diff");
      requestAnimationFrame(() => requestAnimationFrame(() => jumpToFile(path)));
    },
    [goTo, switchMode, jumpToFile],
  );

  // A path in what an agent or a comment says opens where a jump does. The
  // files it can name are the repository's, read once as the page opens, or
  // as Files lists them, with the diff's, which are always current.
  const [pathFiles, setPathFiles] = useState(null);
  useEffect(() => {
    api.tree(AUTO).then((r) => setPathFiles(r.files), () => {});
  }, []);
  useEffect(() => {
    if (!meta) return;
    setPaths([...(repoFiles?.files || pathFiles || []), ...(diff?.files || []).map((f) => f.path)], [meta.root, meta.place]);
  }, [meta, pathFiles, repoFiles, diff]);

  // The files read lately, however they were opened, for Go to file to offer.
  const [recentFiles, setRecentFiles] = usePref("repo", "recentFiles", NO_FILES);
  const reading = mode === "code" ? codePath : "";
  const inViewer = overlay?.type === "file" && !overlay.draft ? overlay.file : "";
  useEffect(() => {
    for (const p of [reading, inViewer]) if (p) setRecentFiles((r) => [p, ...r.filter((x) => x !== p)].slice(0, RECENT_FILES));
  }, [reading, inViewer, setRecentFiles]);
  // Less the one on screen, and any since deleted, once the files are known.
  const known = repoFiles?.files || pathFiles;
  const offerRecent = useMemo(() => {
    const has = known && new Set([...known, ...(diff?.files || []).map((f) => f.path)]);
    const open = mode === "code" ? codePath : behind?.type === "file" ? behind.file : "";
    return recentFiles.filter((p) => p !== open && (!has || has.has(p)));
  }, [recentFiles, known, diff, mode, codePath, behind]);
  useEffect(() => {
    const onClick = (e) => {
      const a = e.target.closest?.("a.path-link");
      // One its own view has opened already - a document's, a ticket's - is not opened again here.
      if (!a || e.defaultPrevented) return;
      e.preventDefault();
      goTo(a.dataset.path, Number(a.dataset.line) || 0);
    };
    document.addEventListener("click", onClick);
    return () => document.removeEventListener("click", onClick);
  }, [goTo]);

  // Cmd/Ctrl+clicking an identifier resolves it to definitions, ranked by how
  // close each one is to the file it was clicked in. One opens straight away;
  // otherwise the search comes up with the candidates over the word's uses.
  // Clicked in an edit waiting on an answer, draft is { path, fd }, the file
  // as the edit would leave it, whose definitions are found there.
  const onSymbol = useCallback(
    async (name, from = "", leftAt = 0, draft) => {
      const left = leftAt ? { scroll: leftAt } : null;
      const search = { type: "search", query: name, from, opts: { caseSens: true, wholeWord: true } };
      // A board ticket's file is looked up in its worktree, and found there;
      // so is one of the ticket's diff, whose paths are the worktree's own.
      const wt = /^\.dv\/worktrees\/([^/]+)\//.exec(from);
      const look = wt ? { id: wt[1], root: wt[0] } : lookRef.current;
      const root = look?.root || "";
      try {
        const r = await api.resolveSymbol(name, wt ? from.slice(root.length) : from, draft && { path: draft.path, text: draft.fd.newLines.join("\n") }, look?.id);
        const defs = (r.defs || []).map((d) => (root ? { ...d, file: root + d.file } : d));
        if (defs.length === 1) goTo(defs[0].file, defs[0].line, left, defs[0].draft && draft);
        else pushOverlay({ ...search, seed: defs, source: r.source, draft }, left);
      } catch {
        pushOverlay(search, left);
      }
    },
    [pushOverlay, goTo],
  );

  // viewFile opens the whole file at the line being read, off the side of the
  // comparison the diff shows so the line numbers agree. A deleted file only
  // has its old side; anywhere else an old-side line is taken to where it
  // stands in the new file.
  const viewFile = useCallback(
    (path) => {
      const entry = diffRef.current?.files.find((f) => f.path === path);
      if (!entry) return;
      const side = entry.status === "D" ? "old" : "new";
      const at = lineOnScreen(scrollRef.current, path);
      const fd = fileDataRef.current[path]?.fd;
      const line = !at ? 0 : at.side === side || !fd ? at.line : newLineFor(fd, at.line);
      if (phoneRef.current && side === "new") return showCodeAt(path, line);
      openOverlay({ type: "file", file: path, line, side });
    },
    [openOverlay, showCodeAt],
  );

  // Cmd+P reads files from the working tree, like every other jump; only a file
  // this diff deletes is shown from before, having nothing on disk to show.
  const openFromPalette = useCallback(
    (path, query) => {
      if (modeRef.current === "code" && !promptRef.current) {
        setStack([]);
        return openCode(path);
      }
      const deleted = diffRef.current?.files.some((f) => f.path === path && f.status === "D");
      if (phoneRef.current && !deleted) return showCodeAt(path);
      pushOverlay({ type: "file", file: path, side: deleted ? "old" : undefined }, { query });
    },
    [pushOverlay, openCode, showCodeAt],
  );

  const loadSessions = useCallback(() => {
    api.agentSessions().then(setAgent).catch(() => {});
  }, []);
  // Once in any mode: Send can go to a session that is not open, and names it.
  useEffect(() => loadSessions(), [loadSessions]);
  useEffect(() => {
    if (mode !== "agent") return;
    loadSessions();
    const t = setInterval(() => document.hidden || loadSessions(), 2500);
    return () => clearInterval(t);
  }, [mode, loadSessions]);
  // The sidebar's Usage pane is in every mode, so elsewhere the limits are
  // looked at now and then; the first ask only sets dv off fetching them.
  const usageTries = useRef(0);
  const noUsage = !agent.usage && !agent.codex?.usage && !agent.agy?.usage;
  useEffect(() => {
    if (mode === "agent" || phoneApp) return;
    if (noUsage && usageTries.current < 3) {
      const t = setTimeout(() => (usageTries.current++, loadSessions()), 3000);
      return () => clearTimeout(t);
    }
    const t = setInterval(() => document.hidden || loadSessions(), 60e3);
    return () => clearInterval(t);
  }, [mode, phoneApp, noUsage, agent, loadSessions]);
  // The models come from asking Claude Code, which the first load sets off.
  useEffect(() => {
    // The board picks its reviewers' models from the same list.
    if ((mode !== "agent" && mode !== "board") || !agent.available || agent.models?.length) return;
    const t = setTimeout(loadSessions, 500);
    return () => clearTimeout(t);
  }, [mode, agent, loadSessions]);

  // Opening a session is what brings its prompts into the page, which only
  // matters for one that is running; a past one opens when it is sent to.
  const selectSession = useCallback(
    (id) => {
      setAgentId(id);
      const row = agent.sessions.find((x) => x.id === id);
      if (row?.running && !row.open) api.agentOpen(id, true).then(loadSessions, () => {});
    },
    [agent.sessions, setAgentId, loadSessions],
  );
  // An open session dv stopped while it sat idle starts again once looked at
  // for a moment, so other sessions can send to it; stepping through the list
  // does not start each one passed.
  const onScreen = mode === "agent" ? agent.sessions.find((x) => x.id === agentId) : null;
  const wake = onScreen?.open && !onScreen.running ? onScreen.id : "";
  useEffect(() => {
    if (!wake) return;
    const t = setTimeout(() => api.agentStart(wake).then(loadSessions, () => {}), 1000);
    return () => clearTimeout(t);
  }, [wake, loadSessions]);
  // A session is made when its first message is sent; until then it is the
  // page's blank one.
  const newSession = useCallback(async () => {
    const { id } = await api.agentCreate();
    setAgentId(id);
    loadSessions();
    return id;
  }, [setAgentId, loadSessions]);
  const startSession = useCallback(() => {
    setAgentId("");
    requestAnimationFrame(() => document.querySelector(".agent-composer textarea")?.focus());
  }, [setAgentId]);
  // A session in a new worktree, which only a hub makes, of a repository.
  const [worktreeOpen, setWorktreeOpen] = useState(false);
  // A worktree starts from a commit; a task has no worktrees at all.
  const newWorktree = boot.base && meta?.git && meta.head?.sha && !meta.task ? () => setWorktreeOpen(true) : null;
  const [finishOpen, setFinishOpen] = useState(false);
  // The branch whose commits are being read, "" for this one; null when closed.
  const [logRef, setLogRef] = useState(null);
  const openLog = meta?.git && meta.head?.sha ? (ref = "") => setLogRef(ref) : null;
  const showCommit = (sha) => {
    setScope({ kind: "custom", rev: sha });
    switchMode("diff");
  };
  const finishWorktree = boot.base && meta?.git && meta.repoRoot !== meta.root && !meta.task ? () => setFinishOpen(true) : null;
  // endTask closes this page's task, every session in it stopping, asking
  // first if that would lose work.
  const endTask = useCallback(async () => {
    const working = agent.sessions.filter((s) => s.running === "dv" && s.busy).length;
    const made = diff?.uncommitted || 0;
    const lost = [made > 0 && `the ${made} file${made === 1 ? "" : "s"} in it`, meta?.head?.sha && "its commits"].filter(Boolean);
    const stops = working ? `${working === 1 ? "A session still working stops" : `${working} sessions still working stop`}, and its folder` : "Its folder";
    if ((lost.length || working) && !confirm(`Close this task? ${stops} is deleted${lost.length ? `, with ${lost.join(" and ")}` : ""}.`)) return;
    await closeTask().catch((e) => say("Could not close the task", e.message));
  }, [agent.sessions, diff?.uncommitted, meta?.head?.sha]);
  // closeSession reports whether it closed: one still working is asked about.
  const closeSession = useCallback(
    async (id) => {
      const row = agent.sessions.find((x) => x.id === id);
      if (row?.running === "dv" && row.busy && !confirm("Claude is still working in this session. Stop it and close?")) return false;
      await api.agentOpen(id, false).catch(() => {});
      if (id === agentId) setAgentId("");
      loadSessions();
      return true;
    },
    [agent.sessions, agentId, setAgentId, loadSessions],
  );
  const removeSession = useCallback(
    async (id) => {
      const row = agent.sessions.find((x) => x.id === id);
      if (row?.running === "dv" && row.busy && !confirm("Claude is still working in this session. Stop it and remove it?")) return false;
      try {
        await api.agentRemove(id);
      } catch (e) {
        say("Could not remove the session", e.message);
        return false;
      }
      if (id === agentId) setAgentId("");
      loadSessions();
      const undo = () => api.agentTemporary(id, false).then(loadSessions, (e) => say("Could not bring it back", e.message));
      say(
        "Removed from the list",
        heldElsewhere(row) ? "It goes once the terminal running it closes" : `Its transcript stays for ${RESUME}`,
        [{ label: "Undo", primary: true, run: undo }],
        10000,
      );
      return true;
    },
    [agent.sessions, agentId, setAgentId, loadSessions],
  );

  const settleSession = useCallback(
    async (id, on) => {
      const row = agent.sessions.find((x) => x.id === id);
      if (on && row?.running === "dv" && row.busy && !confirm("Claude is still working in this session. Stop it and settle it?")) return;
      try {
        await api.agentSettled(id, on);
      } catch (e) {
        return say(on ? "Could not settle the session" : "Could not bring it back", e.message);
      }
      loadSessions();
    },
    [agent.sessions, loadSessions],
  );

  const pr = usePR(meta?.head?.branch, meta?.remote);
  // The branch is measured from its pull request's base once the server has
  // heard of one, which can be after the diff first loaded.
  useEffect(() => {
    if (pr?.baseSha && [scope.kind, diff?.scope?.picked].includes("branch")) liveUpdate();
  }, [pr?.baseSha]);
  // A pull request checked out here is this branch, with what is not pushed
  // yet; any other reads as GitHub has it, wherever else it is checked out.
  const reviewPR = useCallback(
    (p) => {
      const next = p.here ? { kind: "branch", rev: "" } : { kind: "pr", rev: String(p.number) };
      if (next.kind === scope.kind && next.rev === scope.rev) loadDiff({ keepActive: true });
      else setScope(next);
      switchMode("diff");
      if (p.here) return say(`#${p.number} is checked out here`, `Showing this branch since it left ${p.base}, with what is not pushed yet`);
      if (!p.elsewhere) return;
      const told = (actions) => say(`#${p.number} is checked out in ${p.elsewhere}`, "Shown here as GitHub has it, without what is not pushed from there", actions);
      if (!boot.base) return told();
      api.hubFolders().then(
        (d) => {
          const f = d.folders?.find((f) => f.place === p.elsewhere);
          told(f && [{ label: "Open it there", primary: true, run: () => (location.href = `/${f.slug}/`) }]);
        },
        () => told(),
      );
    },
    [scope, setScope, loadDiff, switchMode],
  );
  useEffect(() => {
    const asked = sessionStorage.getItem(REVIEW_KEY);
    sessionStorage.removeItem(REVIEW_KEY);
    if (asked) api.reviewPR(asked).then((d) => reviewPR(d.pr), (e) => say(`Could not open pull request ${asked}`, e.message));
  }, []);
  // The page's own actions, which do what their buttons and keys do. What the
  // diff compares is the bar's menu in Diff mode; Files reads by it instead.
  const base = prBase(pr) || meta?.defaultBranch || "";
  const comparing = mode === "diff" && !folder;
  const pageActions = [
    {
      id: "new-session",
      name: "New session",
      note: phoneApp ? "" : "In the Agent view",
      keys: !phoneApp && (isMac ? "⌥N" : "Alt+N"),
      run: () => {
        switchMode("agent");
        startSession();
        setShowSession((n) => n + 1);
      },
    },
    newWorktree && { id: "new-worktree", name: "New worktree", note: "A session in a new worktree of this repo", run: newWorktree },
    finishWorktree && { id: "finish-worktree", name: "Finish worktree", note: "Merge its branch, then delete this worktree", run: finishWorktree },
    openLog && { id: "commits", name: "Recent commits", note: "Read any branch's commits, and show one in the Diff", run: () => openLog() },
    // A task's folder is the hub's to make and hold, as the hub's button does.
    boot.base && {
      id: "new-task",
      name: "New task",
      note: "A session with no project, in a folder deleted when you close it",
      run: () => startTask().catch((e) => say("Could not start a task", e.message)),
    },
    meta?.task && { id: "close-task", name: "Close task", note: "Its sessions stop, and its folder is deleted", run: endTask },
    { id: "comments", name: phoneApp && phoneComments ? "Close comments" : "Open comments", note: "The comments in the review", run: () => openComments() },
    { id: "pad", name: "Open pad", note: "Your scratch pad, the same in every folder", keys: !phoneApp && (isMac ? "⌥P" : "Alt+P"), run: () => openPad() },
    // A phone has no room beside the code.
    !phoneApp && { id: "ask", name: `${askShown ? "Close" : "Open"} Ask`, note: "Questions about what you are looking at, answered without leaving it", run: () => askIn(askShown ? "" : askAs) },
    !phoneApp && { id: "ask-dialog", name: "Ask in a dialog", note: "The same conversation, over the page", keys: isMac ? "⌥K" : "Alt+K", run: () => askIn("dialog") },
    ...(comparing
      ? PRESETS.filter((p) => p.kind !== scope.kind).map((p) => ({
          id: "scope-" + p.kind,
          name: `Show ${p.label.toLowerCase()}`,
          note: `${p.hint(base)} · pinned for this tab`,
          run: () => setScope({ kind: p.kind, rev: "" }),
        }))
      : []),
    comparing && scope.kind !== "auto" && { id: "scope-auto", name: "Show automatically", note: "Follows your work, as the page starts", run: () => setScope(AUTO) },
    pr && { id: "pr", name: `Open pull request #${pr.number}`, note: pr.title, run: () => window.open(pr.url, "_blank", "noopener") },
    meta?.git && meta.remote && {
      id: "review-pr",
      name: "Review a pull request",
      note: "Its changes as GitHub shows them, without checking it out",
      run: () => openOverlay({ type: "review-pr" }),
    },
    meta?.git && meta.head?.sha && { id: "branch", name: "Switch branch", note: "Or make a new one · also the branch in the bar", run: () => openOverlay({ type: "branch" }) },
    { id: "settings", name: "Open settings", note: "", keys: !phoneApp && ",", run: () => openOverlay({ type: "settings" }) },
    !phoneApp && { id: "keys", name: "Keyboard shortcuts", note: "", keys: "?", run: () => openOverlay({ type: "help" }) },
    {
      id: "monitor",
      name: "Server metrics and logs",
      note: "CPU, memory and disks of the computer dv runs on, and what dv has printed · Settings → Monitor",
      run: () => openOverlay({ type: "settings", tab: "monitor" }),
    },
    {
      id: "restart",
      name: "Restart dv",
      note: "Runs it again from the version installed · also in Settings",
      run: async () => {
        if (!(await okToRestart(working))) return;
        say("Restarting dv", "The page reloads once it is back.");
        restartDv().catch((e) => say("Could not restart dv", e.message));
      },
    },
    // On a phone / opens the folder last used; ?folders is the hub's page.
    boot.base && { id: "hub", name: "Back to the hub", note: phoneApp ? "" : "Also Alt+H", run: () => (location.href = phoneApp ? "/?folders" : "/") },
  ].filter(Boolean);

  // An action run from outside the Agent view, or in a session of its own,
  // happens out of sight, so the page says it went.
  // keep leaves the list open, as a phone's is for a command to be watched.
  const doAction = useCallback(
    (a, keep) => {
      if (!keep) closeOverlay();
      if (a.run) return a.run();
      if (a.builtin) {
        api.pull(a.builtin === "main").then(
          ({ branch, pulled }) => say(pulled ? `Pulled ${pulled} commit${pulled === 1 ? "" : "s"} into ${branch}` : `${branch} is up to date`),
          (e) => say(`Could not ${a.name.toLowerCase()}`, e.message),
        );
        return;
      }
      if (a.agent === "codex" && a.where !== "current" && !a.exec) {
        runAction(a).then(
          ({ terminal }) => say(`${a.name} started`, "In a new terminal. You are told each time Codex is done.", [{ label: "Open", primary: true, opens: true, run: () => openTerminal(terminal) }]),
          (e) => say(`Could not run ${a.name}`, e.message),
        );
        return;
      }
      if (isCommand(a)) {
        runAction(a).then(
          () =>
            say(`${a.name} started`, `You are told how it ends; ${phoneApp ? "⚡" : "Alt+A"} lists it while it runs.`, [
              { label: "Output", opens: true, run: () => openOverlay({ type: "output", id: a.id }) },
            ]),
          (e) => say(`Could not run ${a.name}`, e.message),
        );
        return;
      }
      const openSession = (session) => {
        setPromptOpen(false);
        setAgentId(session);
        switchMode("agent");
        setShowSession((n) => n + 1);
      };
      // Into the message box instead, after what is typed there, to be edited.
      if (a.where === "current" && a.draft) {
        const key = "draft:" + agentId;
        setPref("repo", key, [readPref("repo", key, ""), a.prompt].filter((t) => t.trim()).join("\n\n"), "");
        setBoxFocus((n) => n + 1);
        return openSession(agentId);
      }
      runAction(a, agentId).then(
        ({ session }) => {
          const open = { label: "Open", primary: true, opens: true, run: () => openSession(session) };
          if (a.where === "new") say(`${a.name} started`, "In a new session. You are told when it is done.", [open]);
          else if (mode !== "agent") say(`${a.name} sent`, "To the session open in the Agent view.", [open]);
          loadSessions();
        },
        (e) => say(`Could not run ${a.name}`, e.message),
      );
    },
    [agentId, mode, closeOverlay, openOverlay, loadSessions, setAgentId, switchMode],
  );
  // Alt+A lists the actions, from the message box too; Cmd/Ctrl+Shift+P as
  // well, where the browser leaves it to the page.
  useEffect(() => {
    const onKey = (e) => {
      const alt = e.code === "KeyA" && e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey;
      const palette = e.code === "KeyP" && e.shiftKey && !e.altKey && (isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey);
      if (!alt && !palette) return;
      if (dialogUp()) return;
      e.preventDefault();
      openOverlay({ type: "actions" });
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [openOverlay]);
  // Going to a file and searching work from a text box too, by the platform's
  // own modifier only: on a Mac, Ctrl+P and Ctrl+K move the caret there, as
  // they do in a terminal everywhere. A comment's box seeds its search itself.
  useEffect(() => {
    const onKey = (e) => {
      const t = e.target;
      if (!isTyping(t) || e.altKey || (isMac ? !e.metaKey : !e.ctrlKey || t.closest(".term-view"))) return;
      if (dialogUp()) return;
      if (isSearchKey(e)) {
        if (t.closest(".composer")) return;
        e.preventDefault();
        openSearch(searchSeed(typeof t.selectionStart === "number" ? t.value.slice(t.selectionStart, t.selectionEnd) : ""));
      } else if (!e.shiftKey && e.key.toLowerCase() === "p") {
        e.preventDefault();
        openOverlay({ type: "files" });
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [openOverlay, openSearch]);

  // Leaving the pad puts the reader back in the box they were typing in, the
  // message box mostly.
  const setPane = useCallback((m, id, patch) => setPanes((p) => withPane(p, m, id, patch)), [setPanes]);
  const openPad = useCallback(() => {
    if (phoneApp) return setPhonePad(true);
    padFrom.current = isTyping(document.activeElement) ? document.activeElement : null;
    setPane(mode, "pad", { folded: false });
    setPadFocus((n) => n + 1);
  }, [phoneApp, mode, setPane]);
  const leavePad = useCallback(() => {
    setPane(mode, "pad", { folded: true });
    if (padFrom.current?.isConnected) padFrom.current.focus();
    padFrom.current = null;
  }, [mode, setPane]);
  // Comments are the Diff's and Files', so from elsewhere they open in the Diff.
  const openComments = useCallback(() => {
    if (phoneApp) return setPhoneComments((o) => !o);
    const to = mode === "diff" || mode === "code" ? mode : modes.includes("diff") ? "diff" : "code";
    if (to !== mode) switchMode(to);
    setPane(to, "comments", { folded: false });
  }, [phoneApp, mode, modes, switchMode, setPane, setPhoneComments]);
  // Alt+P, from the message box too, goes to the pad, and from it back.
  useEffect(() => {
    const onKey = (e) => {
      if (e.code !== "KeyP" || !e.altKey || e.metaKey || e.ctrlKey || e.shiftKey) return;
      if (document.querySelector(".backdrop, .prompt-backdrop:not([hidden])")) return;
      e.preventDefault();
      if (e.target.closest?.(".pad")) leavePad();
      else openPad();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [openPad, leavePad]);

  // Given a tmux session, the terminal opens on it.
  const newTerminal = useCallback(
    (session) =>
      api.newTerminal(session?.name ? session : null).then(
        async (t) => {
          setTermId(t.id);
          setTermFocus((n) => n + 1);
          // Listed before it is shown, or the phone's screen takes it for gone.
          await loadTerms();
          return t;
        },
        (e) => say("Could not open a terminal", e.message),
      ),
    [setTermId, loadTerms],
  );
  const notifyTerminal = useCallback(
    (id, on) => api.notifyTerminal(id, on).then(loadTerms, (e) => say(on ? "Could not ask to be told" : "Could not take that back", e.message)),
    [loadTerms],
  );
  // openTerminal shows one, as its notice asks; showTerm tells the phone app
  // to open its screen.
  const [showTerm, setShowTerm] = useState(0);
  // The board, as a board notice opens it: on the ticket it is about, if any.
  const openBoard = useCallback(
    (ticket) => {
      setStack([]);
      setTicketOpen(ticket || null);
      switchMode("board");
    },
    [switchMode],
  );
  const openTerminal = useCallback(
    (id) => {
      setTermId(id);
      switchMode("terminal");
      setTermFocus((n) => n + 1);
      setShowTerm((n) => n + 1);
    },
    [setTermId, switchMode],
  );
  const closeTerminal = useCallback(
    (id) =>
      api.closeTerminal(id).then(
        () => (loadTerms(), setTermFocus((n) => n + 1)),
        (e) => say("Could not close the terminal", e.message),
      ),
    [loadTerms],
  );
  const renameTerminal = useCallback((id, name) => api.renameTerminal(id, name).then(loadTerms, (e) => say("Could not rename the terminal", e.message)), [loadTerms]);
  // Coming to the Terminal view with none open opens one, to type in at once;
  // a phone's tab lists them, to be read more than typed in.
  useEffect(() => {
    if (mode !== "terminal" || phoneApp) return;
    let live = true;
    loadTerms().then((list) => live && list?.length === 0 && newTerminal());
    return () => (live = false);
  }, [mode === "terminal"]);
  // Ctrl+`, as in VS Code, goes to the Terminal view from anywhere, and from
  // it back to where the reader was.
  const beforeTerm = useRef(null);
  if (mode !== "terminal") beforeTerm.current = mode;
  useEffect(() => {
    if (!modes.includes("terminal")) return;
    const onKey = (e) => {
      if (e.code !== "Backquote" || !e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;
      if (document.querySelector(".backdrop, .prompt-backdrop:not([hidden])")) return;
      e.preventDefault();
      e.stopPropagation();
      if (modeRef.current !== "terminal") return switchMode("terminal");
      switchMode(modes.includes(beforeTerm.current) ? beforeTerm.current : modes[0]);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [modes, switchMode]);
  // Shift+Up and Down go through the terminals, as through the Agent view's
  // sessions, from a terminal too unless its program keeps them.
  useEffect(() => {
    if (mode !== "terminal" || !terms?.length) return;
    const onKey = (e) => {
      if (!e.shiftKey || e.metaKey || e.ctrlKey || e.altKey || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
      if (isTyping(e.target) && !leavesArrows(e.target)) return;
      if (selecting() || document.querySelector(".backdrop, .prompt-backdrop:not([hidden])")) return;
      e.preventDefault();
      e.stopPropagation();
      const i = terms.findIndex((t) => t.id === termId);
      const step = e.key === "ArrowDown" ? 1 : -1;
      setTermId(terms[i < 0 ? 0 : (i + step + terms.length) % terms.length].id);
      setTermFocus((n) => n + 1);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [mode, terms, termId, setTermId]);
  // Alt+N there opens another, from a terminal too.
  useEffect(() => {
    if (mode !== "terminal") return;
    const onKey = (e) => {
      if (e.code !== "KeyN" || !e.altKey || e.metaKey || e.ctrlKey || e.shiftKey) return;
      if (document.querySelector(".backdrop, .prompt-backdrop:not([hidden])")) return;
      e.preventDefault();
      e.stopPropagation();
      newTerminal();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [mode, newTerminal]);

  // A notice's session, from its toast or a notification clicked.
  const openPlugin = (id) => {
    setPluginPicked(id);
    switchMode("plugins");
  };
  const openNoticed = (id) => {
    setPromptOpen(false);
    // The Ask panel's conversation is in the panel, not the list.
    if (id === askId) return askShown || askIn(askAs);
    selectSession(id);
    switchMode("agent");
    setShowSession((n) => n + 1);
  };
  const notices = useNotices({
    looking: phoneApp ? (phoneSession ? agentId : null) : mode === "agent" ? agentId : mode === "board" ? ticketSession : null,
    phone: phoneApp,
    buzz: phoneApp && settings.noticeHaptics !== false,
    sound: !phoneApp && settings.noticeSound !== false,
    asking: askShown ? askId : null,
    desktop: desktopNotices && !pushable,
    go: openFolderSession,
    review: (id) => {
      setPromptFocus(id);
      setPromptOpen(true);
    },
    open: openNoticed,
    output: (id) => openOverlay({ type: "output", id }),
    terminal: openTerminal,
    board: openBoard,
    plugin: openPlugin,
  });
  // A command's notification that opened the page shows its output; a
  // terminal's, the terminal.
  useEffect(() => {
    const id = sessionStorage.getItem(OUTPUT_KEY);
    sessionStorage.removeItem(OUTPUT_KEY);
    if (id) openOverlay({ type: "output", id });
    const term = sessionStorage.getItem(TERMINAL_KEY);
    sessionStorage.removeItem(TERMINAL_KEY);
    if (term) openTerminal(term);
    const board = sessionStorage.getItem(BOARD_KEY);
    sessionStorage.removeItem(BOARD_KEY);
    if (board) openBoard(board === "1" ? null : board);
    const plugin = sessionStorage.getItem(PLUGIN_KEY);
    sessionStorage.removeItem(PLUGIN_KEY);
    if (plugin) openPlugin(plugin);
  }, []);
  // Desktop notifications are the browser's to allow, asked when turned on.
  // Hooks are asked after with the sessions, but Settings opens in any mode.
  const setHooks = useCallback((hooks) => setAgent((a) => ({ ...a, hooks })), []);
  useEffect(() => {
    if (overlay?.type === "settings") api.claudeHooks().then(setHooks, () => {});
  }, [overlay?.type, setHooks]);
  const pickHooks = useCallback(
    (on) => api.setClaudeHooks(on).then(setHooks, (e) => say(on ? "Could not add the hooks" : "Could not take the hooks out", e.message)),
    [setHooks],
  );
  const pickDesktopNotices = useCallback(
    async (on) => {
      if (!on || typeof Notification === "undefined") return setDesktopNotices(false);
      const allowed = Notification.permission === "default" ? await Notification.requestPermission() : Notification.permission;
      setDesktopNotices(allowed === "granted");
      if (allowed === "denied") say("Notifications are blocked", "The browser blocks them for this page; allow them in its site settings.");
    },
    [setDesktopNotices],
  );
  // A computer's notifications come by push where its browser takes it, as a
  // phone's do, so with dv closed too. One turned on before is moved over,
  // its permission given already. A click on one opens its session here.
  usePush(phoneApp ? null : notices);
  useEffect(() => {
    if (phoneApp || !pushable || !desktopNotices || Notification.permission !== "granted") return;
    subscribe().then(() => setDesktopNotices(false), () => {});
  }, []);
  const openNotified = useRef();
  openNotified.current = openNoticed;
  // The phone app opens a session's screen itself.
  useEffect(() => {
    const sw = navigator.serviceWorker;
    if (!sw) return;
    const onMessage = (e) => {
      if (e.data?.type !== "dv:open") return;
      if (e.data.board) openBoard(e.data.ticket);
      else if (e.data.action) openOverlay({ type: "output", id: e.data.action });
      else if (e.data.terminal) openTerminal(e.data.terminal);
      else if (e.data.session && !phoneApp) openNotified.current(e.data.session);
    };
    sw.addEventListener("message", onMessage);
    return () => sw.removeEventListener("message", onMessage);
  }, [phoneApp, openOverlay, openTerminal, openBoard]);

  const dot = tabDot(notices);
  // The waiting note trails so a narrow tab still shows which repository it
  // is; the count up front is enough to catch the eye. The path is for
  // checkouts that share a name.
  useEffect(() => {
    const n = requests.length;
    const who = tabName(settings);
    const repo = meta ? `${who} - ${meta.repo} (${meta.place})` : who;
    const ended = dot === "done";
    const note = n > 0 ? "Claude is waiting" : ended && "Finished";
    document.title = [n ? `(${n}) ${repo}` : ended ? `✓ ${repo}` : repo, note].filter(Boolean).join(" - ");
  }, [requests, dot, meta, settings.tabName]);
  const update = useUpdate(settings.updateCheck === false);
  const trouble = useLogTrouble();
  useTabIcon(theme, settings, dot);

  // Shift+Up and Down go through the open sessions in the order the list has
  // them. The message box keeps them for selecting text, unless it is empty,
  // and so does text selected in the page.
  // Captured, because the box stops the keys it handles from bubbling.
  useEffect(() => {
    if (mode !== "agent") return;
    const onKey = (e) => {
      if (!e.shiftKey || e.metaKey || e.ctrlKey || e.altKey || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
      if (isTyping(e.target) && !(e.target.matches(".agent-composer textarea") && !e.target.value)) return;
      if (selecting()) return;
      if (document.querySelector(".backdrop, .prompt-backdrop:not([hidden])")) return;
      // As the list has them: a board ticket's agents are folded away.
      const listed = (s) => !agent.board?.[s.id] || s.id === agentId || askingSessions.has(s.id);
      const open = agent.sessions.filter((s) => (s.open || s.running === "dv") && listed(s)).sort(byLastSent);
      if (!open.length) return;
      e.preventDefault();
      e.stopPropagation();
      const i = open.findIndex((s) => s.id === agentId);
      const step = e.key === "ArrowDown" ? 1 : -1;
      selectSession(open[i < 0 ? (step > 0 ? 0 : open.length - 1) : (i + step + open.length) % open.length].id);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [mode, agent.sessions, agent.board, askingSessions, agentId, selectSession]);

  // What is added from Diff and Code goes to a session that can be written to:
  // the one last looked at or picked, open or not, else the first open one,
  // else a new one. The open sessions come with the requests, in every mode.
  const writable = (s) => s && !heldElsewhere(s);
  useEffect(() => {
    if (agentId && agentId !== attachPick && writable(agent.sessions.find((s) => s.id === agentId))) setAttachPick(agentId);
  }, [agentId, agent.sessions, attachPick, setAttachPick]);
  const attachChoices = useMemo(() => {
    const choice = (s) => ({ id: s.id, label: s.title || s.prompt || "Untitled session" });
    const out = (activity || []).filter(writable).map(choice);
    const picked = agent.sessions.find((s) => s.id === attachPick);
    if (writable(picked) && !out.some((c) => c.id === picked.id)) out.unshift(choice(picked));
    return out;
  }, [activity, agent.sessions, attachPick]);
  const attachTo = attachChoices.some((c) => c.id === attachPick) ? attachPick : attachChoices[0]?.id || "";

  // attach puts something in a session's message box and goes there, where it
  // waits for the words that go with it. Code is taken as it reads on screen,
  // so it says which version that was.
  const openAdded = useCallback(() => {
    setStack([]);
    setAgentId("");
    if (settings.addedTemporary) setTemporaryNew(true);
    switchMode("agent");
  }, [setAgentId, settings.addedTemporary, switchMode]);
  const addAttached = useCallback(
    (a, to) => {
      const sc = diffRef.current?.scope;
      const newAt = sc?.newAt === "index" ? "staged" : sc?.newAt || "working tree";
      const at = a.kind !== "lines" ? "" : a.at || (a.side === "old" && modeRef.current !== "code" ? sc?.oldAt || "HEAD" : newAt);
      const key = attachKey(a);
      setAttachedBy((by) => {
        const list = by[to] || [];
        return list.some((x) => x.key === key) ? by : { ...by, [to]: [...list, { ...a, at, key }] };
      });
    },
    [setAttachedBy],
  );
  const attach = useCallback(
    (a, to = attachTo) => {
      addAttached(a, to);
      setBoxFocus((n) => n + 1);
      if (to === "") return openAdded();
      setStack([]);
      setAgentId(to);
      switchMode("agent");
    },
    [attachTo, addAttached, openAdded, setAgentId, switchMode],
  );
  // askAbout puts code in Ask's box, opening it where Settings say; with a
  // question, that is asked at once. Before the first, the box's is "ask".
  const askAbout = useCallback(
    (a, question = "") => {
      addAttached(a, askId || "ask");
      if (!askShown) askIn(askAs);
      if (question.trim()) setAskNow({ text: question, n: Date.now() + Math.random() });
      else setAskFocus((n) => n + 1);
    },
    [addAttached, askId, askShown, askAs, askIn],
  );
  // The Ask panel sits beside the code, which a phone has no room for.
  const attachTarget = useMemo(
    () => ({ choices: attachChoices, target: attachTo, onTarget: setAttachPick, onAsk: !phoneApp && agent.available ? askAbout : null }),
    [attachChoices, attachTo, setAttachPick, askAbout, agent.available, phoneApp],
  );
  // Alt+K, from a text box too, brings Ask up over the page, and puts it away
  // again; beside the page, it moves over.
  const canAsk = !!attachTarget.onAsk;
  useEffect(() => {
    if (!canAsk) return;
    const onKey = (e) => {
      if (e.code !== "KeyK" || !e.altKey || e.metaKey || e.ctrlKey || e.shiftKey) return;
      if (!askDialog && dialogUp()) return;
      e.preventDefault();
      e.stopPropagation();
      askIn(askDialog ? "" : "dialog");
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [askDialog, askIn, canAsk]);
  const newAsk = useCallback(async () => {
    const { id } = await api.agentCreate(true);
    setAskId(id);
    return id;
  }, []);
  // A new conversation ends the one there, whose transcript stays for the agent's resume.
  const endAsk = useCallback(
    (busy) => {
      if (busy && !confirm("It is still answering. Stop it and start a new conversation?")) return;
      if (askId) api.agentOpen(askId, false).catch(() => {});
      setAskId("");
      setAskFocus((n) => n + 1);
    },
    [askId],
  );
  // Grown into real work, it becomes an ordinary session, in the list and the Agent view.
  const askToAgent = useCallback(async () => {
    const id = askId;
    try {
      await api.agentAsk(id, false);
      await api.agentOpen(id, true);
    } catch (e) {
      return say("Could not open it in the Agent view", e.message);
    }
    setAskId("");
    setAskDialog(false);
    await loadSessions();
    setAgentId(id);
    switchMode("agent");
  }, [askId, loadSessions, setAgentId, switchMode]);
  // sendThreads hands comments over together, with a line to send them with
  // where nothing is typed there yet; deleteThreads is the panel's way to
  // clear out what the review is done with.
  const sendThreads = useCallback(
    (list, to = attachTo) => {
      for (const t of list) attach({ kind: "thread", threadId: t.id }, to);
      const key = "draft:" + (to || "new");
      if (!readPref("repo", key, "")) setPref("repo", key, "Address these comments.", "");
    },
    [attach, attachTo],
  );
  // sendText puts text in a session's message box, after what is typed there:
  // a note, or what a terminal printed.
  const sendText = useCallback(
    (text, to = attachTo) => {
      const key = "draft:" + (to || "new");
      setPref("repo", key, [readPref("repo", key, ""), text].filter((t) => t.trim()).join("\n\n"), "");
      setBoxFocus((n) => n + 1);
      if (to === "") return openAdded();
      setStack([]);
      setAgentId(to);
      switchMode("agent");
    },
    [attachTo, openAdded, setAgentId, switchMode],
  );
  // Discarding is offered where the diff is your uncommitted work, the working
  // tree against the last commit: elsewhere it would undo something else.
  const uncommitted = diff?.scope?.kind === "working" || diff?.scope?.picked === "working";
  const discard = useCallback(
    (entry) => {
      const { path, oldPath, status } = entry;
      const ask =
        entry.untracked || status === "A"
          ? `Delete ${path}? It's new since the last commit, so it can't be brought back.`
          : status === "D"
            ? `Bring back ${path} as the last commit has it?`
            : `Discard your changes to ${path}${oldPath ? ` and move it back to ${oldPath}` : ""}? They can't be brought back.`;
      if (!confirm(ask)) return;
      api.discard(oldPath ? [oldPath, path] : [path]).then(
        () => loadDiff({ keepActive: true }),
        (e) => say(`Could not discard ${path}`, e.message),
      );
    },
    [loadDiff],
  );
  const deleteThreads = useCallback(
    async (list) => {
      const what = list.length === 1 ? "this comment thread" : `these ${list.length} comment threads`;
      if (!confirm(`Delete ${what}? This can't be undone.`)) return;
      for (const t of list) await api.deleteThread(t.id);
      loadThreads();
    },
    [loadThreads],
  );
  const attachedFor = useCallback(
    (to, change) =>
      setAttachedBy((by) => {
        const { [to]: list = [], ...rest } = by;
        const next = change(list);
        return next.length ? { ...rest, [to]: next } : rest;
      }),
    [setAttachedBy],
  );
  // A comment added and since deleted goes with nothing, so nothing counts it.
  const attachedLive = useMemo(() => {
    const ids = new Set(threads.map((t) => t.id));
    const out = {};
    for (const [to, list] of Object.entries(attachedBy)) {
      const kept = list.filter((a) => a.kind !== "thread" || ids.has(a.threadId));
      if (kept.length) out[to] = kept.length === list.length ? list : kept;
    }
    return out;
  }, [attachedBy, threads]);
  const attachedHere = attachedLive[agentId] || NO_ATTACHED;
  // Only what a session still open, or the next new one, would send.
  const attachedCount = attachChoices.reduce((n, c) => n + (attachedLive[c.id]?.length || 0), attachedLive[""]?.length || 0);

  // attachHere is `a`: the line under the pointer, else the file being read,
  // asked about in the Ask panel. Shift+A, or no agent there to ask, adds it
  // to the next message instead.
  const attachHere = useCallback(
    (add) => {
      const to = (!add && attachTarget.onAsk) || attach;
      const h = hovered.current;
      const fd = h && (fileDataRef.current[h.path]?.fd || (plain?.path === h.path ? plain.fd : null));
      if (fd) {
        const src = h.side === "old" ? fd.oldLines : fd.newLines;
        return to({ kind: "lines", file: h.path, side: h.side, start: h.line, end: h.line, quote: [src[h.line - 1]] });
      }
      const path = modeRef.current === "code" ? codePath : activePath;
      if (path) to({ kind: "file", file: path });
    },
    [attach, attachTarget.onAsk, plain, codePath, activePath],
  );

  const startCommentAtCursor = useCallback(() => {
    const h = hovered.current;
    if (!h) return;
    const fd = fileData[h.path]?.fd || (plain?.path === h.path ? plain.fd : null);
    const src = h.side === "old" ? fd?.oldLines : fd?.newLines;
    setComposing({
      path: h.path,
      side: h.side,
      start: h.line,
      end: h.line,
      quote: src ? [src[h.line - 1]] : [],
    });
  }, [fileData, plain]);

  // Scroll-spy: whichever file is crossing a line 12px below the top of the
  // viewport - the one whose header is pinned there - is the one file steps and
  // `v` act on. The line sits just under where a jump puts a file's top. It
  // used to be at 80px, and a jump to a file shorter than that (a folded one is
  // only its header) made the file after it active, so the next step skipped one.
  //
  // This used to measure every mounted file on each animation frame, which
  // forces a synchronous layout per frame - and with content-visibility on the
  // hunks, that layout is not cheap. An observer watching a one-pixel band gets
  // the same answer off the main thread. The band is expressed in pixels, so it
  // is rebuilt whenever the viewport height changes.
  useEffect(() => {
    const root = scrollRef.current;
    if (!root || files.length === 0 || oneFile) return;

    let io = null;
    const inBand = new Set();
    const build = () => {
      io?.disconnect();
      const h = root.clientHeight;
      if (h < 100) return;
      io = new IntersectionObserver(
        (entries) => {
          for (const e of entries) {
            if (e.isIntersecting) inBand.add(e.target);
            else inBand.delete(e.target);
          }
          if (inBand.size === 0) return;
          // Ties go to the last file to cross, which is the one being read.
          let best = null;
          for (const el of inBand) {
            if (!best || el.offsetTop > best.offsetTop) best = el;
          }
          setActivePath(best.dataset.path);
        },
        { root, rootMargin: `-12px 0px -${h - 13}px 0px`, threshold: 0 },
      );
      for (const el of root.querySelectorAll("section.file")) io.observe(el);
    };

    build();
    const ro = new ResizeObserver(build);
    ro.observe(root);
    return () => {
      ro.disconnect();
      io?.disconnect();
    };
  }, [files.length, oneFile]);

  useEffect(() => {
    const onKey = (e) => {
      const mod = e.metaKey || e.ctrlKey;
      // Round the modes in the order the sidebar has them. The Agent view's
      // message box nearly always has focus, so an empty one lets these by,
      // as does a terminal whose program leaves them. Selected text keeps
      // them, as does an overlay, which has the page.
      if (e.shiftKey && !mod && !e.altKey && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
        if (selecting() || document.querySelector(".backdrop, .prompt-backdrop:not([hidden])")) return;
        if (!isTyping(e.target) || (e.target.closest(".agent-composer") && !e.target.value) || leavesArrows(e.target)) {
          e.preventDefault();
          const i = modes.indexOf(mode) + (e.key === "ArrowRight" ? 1 : -1);
          switchMode(modes[(i + modes.length) % modes.length]);
          return;
        }
      }
      if (isTyping(e.target)) return;

      if (isSearchKey(e)) {
        e.preventDefault();
        openSearch(searchSeed(window.getSelection()?.toString()));
        return;
      }
      if (mod && !e.shiftKey && e.key.toLowerCase() === "p") {
        e.preventDefault(); // the browser's Print
        openOverlay({ type: "files" });
        return;
      }
      const code = mode === "code";
      if (code && e.altKey && !mod && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
        e.preventDefault(); // otherwise the browser's own Back and Forward
        stepCode(e.key === "ArrowLeft" ? -1 : 1);
        return;
      }
      if (mod || e.altKey) return;
      // The Agent view has keys of its own; these few mean the same there.
      if (mode === "agent" && !["?", "u", "w"].includes(e.key)) return;
      if ((mode === "terminal" || mode === "board") && e.key !== "?") return;

      // A step between files goes through the changed ones. In Code mode it
      // starts from the open file, which need not be one of them.
      const stepFile = (dir) => {
        if (!code) {
          const i = files.findIndex((f) => f.path === currentPath);
          const next = dir > 0 ? Math.min(files.length - 1, i + 1) : Math.max(0, i - 1);
          if (files[next]) jumpToFile(files[next].path);
          return;
        }
        const next =
          dir > 0
            ? files.find((f) => !codePath || compareTreePaths(f.path, codePath) > 0)
            : files.findLast((f) => !codePath || compareTreePaths(f.path, codePath) < 0);
        if (next) openCode(next.path);
      };

      switch (e.key) {
        case "Escape":
          closeOverlay();
          closeFind();
          // Keys typed in a composer stop there, so one reached from here is
          // unfocused and its draft is read off the page.
          if (!document.querySelector(".composer[data-draft]")) setComposing(null);
          break;
        case "?":
          openOverlay({ type: "help" });
          break;
        case ",":
          openOverlay({ type: "settings" });
          break;
        case "[":
        case "]":
          e.preventDefault();
          stepFile(e.key === "]" ? 1 : -1);
          break;
        case "n":
        case "N":
        case "p":
        case "P": {
          e.preventDefault();
          const dir = e.key.toLowerCase() === "n" ? 1 : -1;
          // Shift makes it a whole file. Read off shiftKey rather than the
          // letter's case, which caps lock flips.
          if (e.shiftKey) stepFile(dir);
          else if (!stepChange(code ? codeRef.current : scrollRef.current, dir, needFile) && oneFile && !code) stepFile(dir);
          break;
        }
        case "o":
          if (!code) setOneFile(!oneFile);
          break;
        case "c":
          e.preventDefault();
          startCommentAtCursor();
          break;
        case "a":
        case "A":
          e.preventDefault();
          attachHere(e.shiftKey);
          break;
        case "f": {
          if (code) break; // Code mode is already the whole file
          // The file under the pointer, if it is over a line; else the one being read.
          const cell = scrollRef.current?.querySelector("[data-line][data-side]:hover");
          const path = cell?.closest("section.file")?.dataset.path || currentPath;
          if (path) viewFile(path);
          break;
        }
        case "v":
          // Viewed is a mark on the diff; Code mode reads files, it does not review them.
          if (!code && currentPath) onToggleViewed(currentPath);
          break;
        case "u":
          setView(view === "split" ? "unified" : "split");
          break;
        case "w":
          setWrap(!wrap);
          break;
        case "r":
          loadDiff({ keepActive: true });
          loadThreads();
          break;
        default:
          break;
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [
    files, currentPath, oneFile, setOneFile, view, wrap, jumpToFile, onToggleViewed, setView, setWrap,
    loadDiff, loadThreads, startCommentAtCursor, attachHere, openOverlay, openSearch, closeOverlay, closeFind, needFile, viewFile,
    mode, modes, codePath, openCode, stepCode, switchMode,
  ]);

  const onMouseOver = useCallback((e) => {
    const cell = e.target.closest?.("[data-line][data-side]");
    const section = e.target.closest?.("section.file");
    if (cell && section) {
      hovered.current = {
        path: section.dataset.path,
        side: cell.dataset.side,
        line: Number(cell.dataset.line),
      };
    }
  }, []);

  // What the page and the phone app both draw, each in its own frame.
  const diffInner = (
    <>
      {mode === "diff" && findBar}
      {error && <div className="banner error">{error}</div>}
      {diff?.scope?.commit && !error && <CommitNote key={diff.scope.commit.sha} commit={diff.scope.commit} />}
      {mode === "diff" && stretchStops.length > 1 && (
        <div className="guide-in-code">
          <CommitRange
            stops={stretchStops}
            lo={stretch.lo}
            hi={stretch.hi}
            onPick={pickStretch}
            locked={!!shownTicket && guideStep != null}
            shortcuts={
              readCommits?.lastReviewed && (ticketFrom !== readCommits.lastReviewed || ticketTo)
                ? [{ label: "Since your last review", title: "What the builder did after you sent it back", run: () => pickCommits({ from: readCommits.lastReviewed, to: null }) }]
                : []
            }
          />
        </div>
      )}
      {/* On a computer the walkthrough is in the files panel; a phone has none. */}
      {guided && mode === "diff" && phoneApp && (
        <div className="guide-in-code">
          <Guide t={guided.t} guide={guided.guide} step={guideStep} onStep={setGuideStep} />
        </div>
      )}
      {guided && mode === "diff" && guideStep != null && (
        <div className="guide-in-code guide-step-pin">
          <GuideStep t={guided.t} guide={guided.guide} step={guideStep} onStep={setGuideStep} onOpenFile={(p, line) => goTo(worktreeAt(guided.t) + p, line)} onReturn={() => jumpToStep(guideAt)} />
        </div>
      )}
      {meta && !folder && diff && files.length === 0 && !error && (
        <div className="empty-state">
          <h2>Nothing to review</h2>
          {filteredOut + hiddenGenerated > 0 ? (
            <p>
              {filteredOut > 0
                ? "No changed file gets past the sidebar's filter."
                : "Every change here is to a generated file, and the filter hides those."}{" "}
              <button className="link" onClick={showAll}>
                Show all
              </button>
            </p>
          ) : (
            <p>{diff.scope.desc} produced no changes. Pick another scope from the header.</p>
          )}
        </div>
      )}
      {(oneFile ? files.filter((f) => f.path === shownPath) : files).map((entry) => (
        <Fragment key={entry.path}>
        <FileSection
          entry={entry}
          state={fileData[entry.path]}
          onNeed={needFile}
          view={view}
          contextLines={contextLines}
          wrap={wrap}
          threads={earlierStretch ? NO_THREADS : threadsByFile.get(entry.path) || NO_THREADS}
          collapsed={collapsed.has(entry.path)}
          onToggleCollapse={toggleCollapse}
          viewed={viewed.has(entry.path)}
          onToggleViewed={onToggleViewed}
          composing={mode === "diff" && composing?.path === entry.path ? composing : null}
          setComposing={setComposing}
          onComment={earlierStretch ? undefined : createComment}
          onThreadAction={onThreadAction}
          onSymbol={onSymbol}
          onAttach={attach}
          onSearch={openSearch}
          onView={viewFile}
          onDiscard={uncommitted ? discard : null}
          scope={scope}
          onOpenFile={goTo}
          reveal={reveal?.path === entry.path ? reveal.line : guidePlaces?.get(entry.path)?.[0]?.start || 0}
          pin={mode === "diff" && guideAt?.file === entry.path ? guidePin : undefined}
          onBody={onBody.diff}
          found={(mode === "diff" && found?.byFile.get(entry.path)) || null}
          foundHead={(mode === "diff" && found?.heads.get(entry.path)) || null}
          foundAt={mode === "diff" && findCur?.path === entry.path ? findCur : null}
        />
        </Fragment>
      ))}
      {oneFile && files.length > 1 && <FilePager files={files} path={shownPath} onGo={jumpToFile} />}
    </>
  );

  const codeInner = (
    <>
      {mode === "code" && findBar}
      {codePath ? (
        <CodeView
          path={codePath}
          entry={codeEntry}
          fd={codeState?.fd}
          error={codeState?.error}
          at={(codeEntry?.status === "D" ? diff?.scope?.oldAt : diff?.scope?.newAt) || ""}
          threads={threadsByFile.get(codePath) || NO_THREADS}
          wrap={wrap}
          reveal={reveal?.path === codePath ? reveal.line : 0}
          hit={codeAt?.hit || 0}
          composing={mode === "code" && composing?.path === codePath ? composing : null}
          setComposing={setComposing}
          onComment={createComment}
          onThreadAction={onThreadAction}
          onSymbol={onSymbol}
          onAttach={attach}
          onSearch={openSearch}
          onBody={onBody.code}
          found={(mode === "code" && found?.byFile.get(codePath)) || null}
          foundAt={mode === "code" && findCur?.path === codePath ? findCur : null}
          onDiff={onCodeDiff}
          onBack={codeNav.at > 0 ? () => stepCode(-1) : null}
          onForward={codeNav.at < codeNav.stack.length - 1 ? () => stepCode(1) : null}
          scope={scope}
          preview={preview}
          onPreview={togglePreview}
          onOpenFile={openCode}
          media={codeEntry ? null : codeState?.media}
        />
      ) : (
        <div className="empty-state">
          <h2>Pick a file</h2>
          <p>{folder ? "The explorer lists every file in the folder." : "The explorer lists every file in the repository, with changed ones marked."}</p>
          <span className="keys">
            <span>
              <kbd>{modKey}+P</kbd> open a file
            </span>
            {!folder && (
              <span>
                <kbd>[</kbd> <kbd>]</kbd> next changed file
              </span>
            )}
          </span>
        </div>
      )}
    </>
  );

  const agentProps = {
    id: agentId,
    session: agent.sessions.find((x) => x.id === agentId),
    agents,
    modes: agent.modes,
    root: meta?.root || "",
    view,
    contextLines,
    wrap,
    threads,
    attached: attachedHere,
    onAttach: (a, to = agentId) => attach(a, to),
    onDetach: (key) => attachedFor(agentId, (list) => list.filter((x) => x.key !== key)),
    onClearAttached: () => attachedFor(agentId, () => []),
    onRestoreAttached: (to, back) => attachedFor(to, (list) => [...back.filter((a) => !list.some((x) => x.key === a.key)), ...list]),
    onJump: (a) => (a.kind === "thread" ? onThreadAction({ type: "jump", thread: threads.find((t) => t.id === a.threadId) }) : goTo(a.file, a.start || 0)),
    onComment: createComment,
    onThreadAction,
    onSymbol,
    onOpenFile: goTo,
    onReview: reviewFile,
    requests,
    hooks: agent.hooks,
    onHooks: pickHooks,
    onSelect: selectSession,
    onNew: newSession,
    onStart: startSession,
    onStartAdded: openAdded,
    temporaryNew,
    onTemporaryNew: setTemporaryNew,
    onClose: closeSession,
    task: !!meta?.task,
    onChanged: loadSessions,
    reveal: agentReveal,
    boxFocus,
    offline,
  };

  const openInAgent = (sid) => {
    selectSession(sid);
    setMode("agent");
  };
  // A ticket's agent, talked to from the ticket: the Ask panel's docked view,
  // its keys left to the board.
  const boardSession = (sid, empty) => (
    <AgentView
      {...agentProps}
      key={sid}
      docked
      replies
      empty={empty}
      takeFocus={false}
      id={sid}
      session={agent.sessions.find((x) => x.id === sid)}
      attached={attachedLive[sid] || NO_ATTACHED}
      onAttach={(a, to = sid) => attach(a, to)}
      onDetach={(key) => attachedFor(sid, (list) => list.filter((x) => x.key !== key))}
      onClearAttached={() => attachedFor(sid, () => [])}
      onAskToAgent={() => openInAgent(sid)}
      reveal={undefined}
      boxFocus={undefined}
    />
  );

  const commentsProps = {
    threads,
    onJump: (thread) => onThreadAction({ type: "jump", thread }),
    onThreadAction,
    onAttach: (thread, to) => attach({ kind: "thread", threadId: thread.id }, to),
    onSend: sendThreads,
    onDelete: deleteThreads,
  };
  const askAttached = attachedLive[askId || "ask"] || NO_ATTACHED;
  const boardTicket = mode === "board" && ticketOpen && board?.tickets?.find((x) => x.id === ticketOpen);
  const looking =
    askShown &&
    lookingAt({
      mode,
      diff,
      files: diff?.files || NO_FILES,
      currentPath,
      codePath,
      diffRoot: scrollRef.current,
      codeRoot: codeRef.current,
      threads,
      scopeTicket: shownTicketT && { ...shownTicketT, worktreePath: worktreeAt(shownTicketT) },
      ticket: boardTicket && { ...boardTicket, worktreePath: worktreeAt(boardTicket) },
      ticketView: ticketView?.id === ticketOpen ? ticketView : null,
      session: agent.sessions.find((s) => s.id === agentId),
      term: terms?.find((t) => t.id === termId),
    });
  const askBox = looking && looking.key !== lookingOff ? [looking, ...askAttached] : askAttached;
  // From the dialog, what opens in the page itself rather than over it puts
  // the dialog away, or it would open unseen behind.
  const askGoTo = (file, line) => {
    if (askDialog && modeRef.current === "code") setAskDialog(false);
    goTo(file, line);
  };
  const askProps = {
    // Over the sidebar on the right, the two are one column, one width.
    widthVar: sideRight ? "--side-w" : "--comments-w",
    onWidth: sideRight ? setSideWidth : setAskWidth,
    onClose: () => askIn(""),
    ask: attachTarget.onAsk && (
      <AgentView
        docked
        id={askId}
        agents={agents}
        modes={agent.modes}
        root={meta?.root || ""}
        view={view}
        contextLines={contextLines}
        wrap={wrap}
        threads={threads}
        attached={askBox}
        onAttach={(a, to) => attach(a, to)}
        onDetach={(key) => (key === looking?.key ? setLookingOff(key) : attachedFor(askId || "ask", (list) => list.filter((x) => x.key !== key)))}
        onClearAttached={() => attachedFor(askId || "ask", () => [])}
        onRestoreAttached={(to, back) => attachedFor(to || "ask", (list) => [...back.filter((a) => !list.some((x) => x.key === a.key)), ...list])}
        onJump={(a) => {
          if (a.kind !== "thread") return askGoTo(a.file, a.start || 0);
          setAskDialog(false);
          onThreadAction({ type: "jump", thread: threads.find((t) => t.id === a.threadId) });
        }}
        onComment={createComment}
        onThreadAction={onThreadAction}
        onSymbol={onSymbol}
        onOpenFile={askGoTo}
        requests={requests}
        hooks={agent.hooks}
        onHooks={pickHooks}
        onSelect={selectSession}
        onNew={newAsk}
        onStart={() => endAsk(false)}
        onStartAdded={openAdded}
        onClose={() => endAsk(false)}
        onChanged={loadSessions}
        boxFocus={askFocus}
        offline={offline}
        startAs={askSettings}
        sendNow={askNow}
        askPrompts={askSettings.prompts}
        onEndAsk={endAsk}
        onAskToAgent={askToAgent}
        onHide={() => askIn("")}
        onLive={setAskLive}
        lookingBack={looking && looking.key === lookingOff ? { label: looking.label, onBack: () => setLookingOff("") } : null}
        askAs={askDialog ? "dialog" : "panel"}
        onAskAs={askIn}
      />
    ),
  };

  const overlays = (
    <>
      <SecretHover />
      <HeldSecrets sessions={agent.sessions} />
      {windowed.length > 0 && (
        <AgentPrompt
          requests={windowed}
          open={promptOpen}
          focusId={promptFocus}
          view={view}
          contextLines={contextLines}
          wrap={wrap}
          onClose={closePrompt}
          onSymbol={onSymbol}
          onOpenFile={goTo}
          onOpenSession={(id) => {
            setPromptOpen(false);
            selectSession(id);
            switchMode("agent");
          }}
        />
      )}

      {boot.base && <FolderSwitcher mode={mode} unseenIn={unseenIn} />}
      {overlay?.type === "files" && (
        <FilePalette
          initialQuery={overlay.query || ""}
          changed={files}
          recent={offerRecent}
          within={lookWithin}
          onClose={closeOverlay}
          onBack={behind && goBack}
          backTo={trailLabel(behind)}
          onOpen={openFromPalette}
        />
      )}
      {overlay?.type === "search" && (
        <SearchPanel
          key={stack.length}
          initialQuery={overlay.query || ""}
          seed={overlay.seed}
          source={overlay.source}
          draft={overlay.draft}
          from={overlay.from || activePath}
          opts={overlay.opts}
          place={overlay.place}
          within={lookWithin}
          onClose={closeOverlay}
          onBack={behind && goBack}
          backTo={trailLabel(behind)}
          onLeave={(left) => keepSearch(overlay, left)}
          onOpen={({ file, line, draft }, { query, opts, place }) =>
            // Kept for the way back. The seed answered the query it came with, not an edited one.
            goTo(
              file,
              line,
              query === overlay.query ? { opts, place } : { query, opts, place, seed: undefined, source: undefined, draft: undefined },
              draft && overlay.draft,
            )
          }
        />
      )}
      {overlay?.type === "file" && (
        <FileViewer
          // On a phone each one stacked is its own window, with its own Back.
          key={phoneApp ? stack.length : undefined}
          file={overlay.file}
          line={overlay.line}
          side={overlay.side}
          draft={overlay.draft}
          scope={scope}
          scroll={overlay.scroll || 0}
          onClose={closeOverlay}
          onBack={behind && goBack}
          backTo={trailLabel(behind)}
          onSymbol={onSymbol}
          threads={overlay.draft ? NO_THREADS : threadsByFile.get(overlay.file) || NO_THREADS}
          changes={overlay.draft ? overlay.draft.fd : fileData[overlay.file]?.fd}
          wrap={wrap}
          preview={preview}
          onPreview={setPreview}
          onOpenFile={goTo}
          onComment={createComment}
          onThreadAction={onThreadAction}
          onAttach={attach}
          onSearch={openSearch}
        />
      )}
      {overlay?.type === "help" && <HelpOverlay onClose={closeOverlay} />}
      {overlay?.type === "actions" &&
        (phoneApp ? (
          <Suspense fallback={null}>
            <ActionsSheet
              meta={meta}
              session={agentId}
              extra={pageActions}
              onRun={doAction}
              onEdit={() => openOverlay({ type: "settings", tab: "actions" })}
              onOutput={(id) => openOverlay({ type: "output", id })}
              onClose={closeOverlay}
            />
          </Suspense>
        ) : (
          <ActionsPalette
            meta={meta}
            session={agentId}
            extra={pageActions}
            onRun={doAction}
            onEdit={() => openOverlay({ type: "settings", tab: "actions" })}
            onOutput={(id) => openOverlay({ type: "output", id })}
            onClose={closeOverlay}
          />
        ))}
      {overlay?.type === "output" && <CommandOutput id={overlay.id} onClose={closeOverlay} />}
      {overlay?.type === "branch" && <BranchPalette meta={meta} onDone={(msg) => (closeOverlay(), say(msg))} onClose={closeOverlay} />}
      {overlay?.type === "review-pr" && <PRPalette onPick={(p) => (closeOverlay(), reviewPR(p))} onClose={closeOverlay} />}
      {overlay?.type === "settings" && (
        <SettingsOverlay
          key={overlay.at}
          theme={theme}
          onTheme={setTheme}
          view={view}
          onView={setView}
          contextLines={contextLines}
          onContext={setContextLines}
          wrap={wrap}
          onWrap={setWrap}
          oneFile={oneFile}
          onOneFile={setOneFile}
          phone={phoneApp}
          phoneApp={phoneApp}
          notices={desktopNotices}
          onNotices={pickDesktopNotices}
          hooks={agent.available ? agent.hooks : null}
          onHooks={pickHooks}
          terminal={modes.includes("terminal") && !phoneApp}
          settings={settings}
          onChange={(patch) => setSettings((s) => ({ ...s, ...patch }))}
          onClose={closeOverlay}
          working={working}
          update={update}
          actions={<ActionsSettings />}
          ask={<AskSettings />}
          board={modes.includes("board") ? <ReviewsSettings models={agents[""].models} /> : null}
          models={agent.available ? <ModelsSettings models={agent.models || []} onChanged={loadSessions} /> : null}
          tab={overlay.tab}
        />
      )}
    </>
  );

  if (phoneApp) {
    return (
      <AttachTarget.Provider value={attachTarget}>
        <Notices phone />
        {worktreeOpen && <WorktreeSession repo={meta.repo} from={meta.head?.branch || meta.head?.sha || "HEAD"} onClose={() => setWorktreeOpen(false)} />}
        {finishOpen && <FinishWorktree meta={meta} pr={pr} onClose={() => setFinishOpen(false)} />}
        {logRef !== null && <CommitLog meta={meta} initialRef={logRef} onPick={showCommit} onClose={() => setLogRef(null)} />}
        <Suspense fallback={null}>
          <Phone
            app={{
              meta,
              folder,
              mode,
              modes,
              onMode: switchMode,
              // The ticket a notice opened, which the phone's board takes up.
              ticket: phoneApp ? ticketOpen : null,
              onTicketTaken: () => setTicketOpen(null),
              offline,
              diff,
              files,
              uncommitted: ownUncommitted,
              viewedCount: files.filter((f) => viewed.has(f.path)).length,
              scope,
              onScope: setScope,
              scrollRef,
              codeRef,
              diffInner,
              codeInner,
              codePath,
              showCode,
              openCode,
              explorer,
              explorerLoading: !repoFiles,
              listIgnored,
              endComposing: () => setComposing(null),
              threads,
              openComments: threads.filter((t) => !t.resolved).length,
              commentsOn: phoneComments,
              onComments: setPhoneComments,
              commentsProps,
              padOn: phonePad,
              onPad: setPhonePad,
              agent,
              agentProps,
              agentVisited,
              requests,
              elsewhere,
              unseen,
              notices,
              showSession,
              onSessionShown: setPhoneSession,
              selectSession,
              startSession,
              closeSession,
              removeSession,
              settleSession,
              closeTask: meta?.task ? endTask : null,
              newWorktree,
              renameSession: (id, title) => api.agentRename(id, title).then(loadSessions, (e) => say("Could not rename the session", e.message)),
              openOverlay,
              openSearch,
              pull: () => doAction({ builtin: "pull", name: `Pull ${meta?.head?.branch || ""}` }),
              terminal: {
                terms,
                sessions: tmuxSessions,
                id: termId,
                show: showTerm,
                theme: "dark", // as the phone app is, whatever Settings say
                typeAhead: settings.typeAhead !== false,
                onSelect: setTermId,
                onNew: newTerminal,
                onClose: closeTerminal,
                onRename: renameTerminal,
                onNotify: notifyTerminal,
                onAsk: (text) => sendText("```\n" + text.replace(/\s+$/, "") + "\n```"),
              },
            }}
          />
        </Suspense>
        {overlays}
      </AttachTarget.Provider>
    );
  }

  return (
    <AttachTarget.Provider value={attachTarget}>
    {/* Out of the page's grid, whose rows are the header's and the rest's. */}
    <Notices />
    {worktreeOpen && <WorktreeSession repo={meta.repo} from={meta.head?.branch || meta.head?.sha || "HEAD"} onClose={() => setWorktreeOpen(false)} />}
    {finishOpen && <FinishWorktree meta={meta} pr={pr} onClose={() => setFinishOpen(false)} />}
    {logRef !== null && <CommitLog meta={meta} initialRef={logRef} onPick={showCommit} onClose={() => setLogRef(null)} />}
    <div className={cx("app", offline && "offline")}>
      <Header
        meta={meta}
        folder={folder}
        mode={mode}
        onMode={switchMode}
        scope={scope}
        resolvedScope={diff?.scope}
        onScope={setScope}
        onSearch={() => openSearch()}
        onSettings={() => openOverlay({ type: "settings" })}
        waiting={requests.length}
        arrived={arrived}
        onBell={() => (windowed.length ? setPromptOpen((o) => !o) : document.querySelector(".agent-ask")?.scrollIntoView({ block: "nearest" }))}
        bellOn={promptOpen}
        settingsDot={settingsDot(update, trouble)}
        pr={pr}
        onReviewPR={meta?.git && meta.remote ? () => openOverlay({ type: "review-pr" }) : null}
        onActions={() => openOverlay({ type: "actions" })}
        askOn={askShown && !askDialog}
        askDot={askShown || !askId ? "" : requests.some((r) => r.session === askId) ? "asking" : askDone ? "done" : askLive?.busy || askLive?.waiting ? "busy" : ""}
        onAsk={attachTarget.onAsk ? () => askIn(askShown ? "" : askAs) : null}
        onCloseTask={meta?.task ? endTask : null}
        onFinishWorktree={finishWorktree}
        onLog={openLog}
        settings={settings}
      />

      <div
        className={cx("main", sideRight && "side-right", askShown && !askDialog && "with-comments")}
        style={{ ...(sideWidth && { "--side-w": sideWidth + "px" }), ...(askWidth && { "--comments-w": askWidth + "px" }) }}
      >
        <Sidebar
          meta={meta}
          pr={pr}
          onFinishWorktree={finishWorktree}
          onLog={openLog}
          right={sideRight}
          mode={mode}
          modes={modes}
          onMode={switchMode}
          plugins={{ plugins: folderPlugins, picked: pluginShown, onPick: setPluginPicked }}
          attached={attachedCount}
          uncommitted={uncommittedElsewhere}
          files={mode === "code" ? explorer : files}
          onOpenIgnored={listIgnored}
          threads={threads}
          panes={panes}
          onPanes={setPanes}
          comments={commentsProps}
          commentsPath={meta?.commentsPath || ".dv/comments.json"}
          usage={planUsage}
          padFocus={padFocus}
          activePath={mode === "code" ? codePath : currentPath}
          viewed={viewed}
          onSelect={mode === "code" ? openCode : jumpToFile}
          generatedCount={generatedCount}
          hideGenerated={hideGenerated}
          onHideGenerated={changeHideGenerated}
          pathFilter={pathFilter}
          onPathFilter={changePathFilter}
          filteredOut={filteredOut}
          hiddenGenerated={hiddenGenerated}
          filtersPaused={filtersPaused}
          onPauseFilters={setFiltersPaused}
          onReset={resetReview}
          oneFile={oneFile}
          onOneFile={phoneApp ? null : setOneFile}
          agent={{
            sessions: agent.sessions,
            available: agent.available,
            activeId: agentId,
            added: attachedLive,
            board: agent.board,
            asking: askingSessions,
            unseen,
            elsewhere,
            repoRoot: meta?.repoRoot,
            onSelect: selectSession,
            onNew: startSession,
            onNewWorktree: newWorktree,
            onNewTask: boot.base ? () => startTask().catch((e) => say("Could not start a task", e.message)) : null,
            onClose: closeSession,
            onRemove: removeSession,
            onSettle: settleSession,
            onRename: (id, title) => api.agentRename(id, title).then(loadSessions, (e) => say("Could not rename the session", e.message)),
            todos: agent.todos,
            onChanged: loadSessions,
          }}
          board={{ board, openId: ticketOpen, onOpen: setTicketOpen, requests }}
          guide={guided && mode === "diff" && !phoneApp && <Guide t={guided.t} guide={guided.guide} step={guideStep} onStep={setGuideStep} />}
          terminal={{
            terms,
            sessions: tmuxSessions,
            activeId: termId,
            folder: meta?.repo,
            onSelect: (id) => (setTermId(id), setTermFocus((n) => n + 1)),
            onNew: () => newTerminal(),
            onAttach: newTerminal,
            onClose: closeTerminal,
            onRename: renameTerminal,
          }}
          onWidth={setSideWidth}
        />

        <div className={cx("content", oneFile && "one-file")} ref={scrollRef} onMouseOver={onMouseOver} hidden={mode !== "diff"}>
          {diffInner}
        </div>

        <div className="content code-pane" ref={codeRef} onMouseOver={onMouseOver} hidden={mode !== "code"}>
          {codeInner}
        </div>

        {agentVisited && <AgentView {...agentProps} active={mode === "agent"} />}
        {termVisited && (
          <TerminalView
            terms={terms}
            shownId={termId}
            active={mode === "terminal"}
            theme={theme}
            focus={termFocus}
            copyOnSelect={settings.copyOnSelect !== false}
            typeAhead={settings.typeAhead !== false}
            onNew={newTerminal}
          />
        )}
        {boardVisited && (
          <BoardView
            active={mode === "board"}
            board={board}
            load={loadBoard}
            loadError={boardError}
            openId={ticketOpen}
            onOpen={setTicketOpen}
            models={agents[""].models}
            session={boardSession}
            onLooking={setTicketSession}
            onView={setTicketView}
            onOpenFile={goTo}
            onSymbol={onSymbol}
            onOpenCode={(range, builder, step, ticket) => {
              // The ticket's branch in the Code view, its comments going to the builder.
              guideCarry.current = step ?? null;
              setGuideStep(step ?? null); // the range already shown finds no ticket again
              setScope({ kind: "custom", rev: range, ticket });
              if (builder) setAttachPick(builder);
              switchMode("diff");
            }}
          />
        )}
        {pluginsVisited && (
          <PluginsView
            plugins={folderPlugins}
            states={plugins.states}
            setState={plugins.setState}
            picked={pluginShown}
            active={mode === "plugins"}
            onOpenSession={openNoticed}
          />
        )}
        {askShown && !askDialog && askProps.ask && <AskPanel {...askProps} />}
        {askShown && askDialog && askProps.ask && <AskDialog ask={askProps.ask} onClose={askProps.onClose} />}
      </div>

      {overlays}
    </div>
    </AttachTarget.Provider>
  );
}

// FileSection defers fetching a file's contents until it is nearly on screen.
// Memoised for the same reason FileDiff is: scrolling past file 3 must not
// re-render files 1 through 40.
const FileSection = memo(function FileSection({ entry, state, onNeed, ...rest }) {
  const ref = useRef(null);
  // A generated file's diff is not fetched at all until it is asked for, so a
  // branch that regenerates a lock file costs nothing to review.
  const [shown, setShown] = useState(false);
  const hidden = !!entry.generated && !shown;
  const onShowGenerated = useCallback(() => setShown(true), []);

  useEffect(() => {
    const el = ref.current;
    if (!el || hidden) return;
    const io = new IntersectionObserver(
      ([e]) => {
        if (e.isIntersecting) {
          onNeed(entry.path);
          io.disconnect();
        }
      },
      // Against the pane that scrolls, or the margin never reaches past it.
      { root: el.closest(".content"), rootMargin: "800px 0px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [entry.path, onNeed, state, hidden]);

  return (
    <div ref={ref} className="file-section">
      <FileDiff
        entry={entry}
        fd={state?.fd}
        loading={state?.loading}
        error={state?.error}
        generatedHidden={hidden}
        onShowGenerated={onShowGenerated}
        {...rest}
      />
    </div>
  );
});

// FilePager is the way on from the one file shown, named so the next one is
// known before it is opened.
function FilePager({ files, path, onGo }) {
  const i = files.findIndex((f) => f.path === path);
  const side = (f, dir) => (
    <button className={cx("ghost", dir)} disabled={!f} title={f?.path} onClick={() => onGo(f.path)}>
      {dir === "prev" && <IconBack size={13} />}
      {f && <span className="file-pager-name">{splitPath(f.path)[1]}</span>}
      {dir === "next" && <IconForward size={13} />}
    </button>
  );
  return (
    <nav className="file-pager">
      {side(files[i - 1], "prev")}
      <span className="count">
        {i + 1} of {files.length}
      </span>
      {side(files[i + 1], "next")}
    </nav>
  );
}

// A diff's changed rows, and Code mode's marked ones.
const CHANGED = ".row:has(> .cell.add, > .cell.del, > .cell.mk)";
const UNRENDERED = ".block[data-changes]:empty, section.file[data-pending]";

// stepChange glides the next or previous run of changed lines up to the
// reading line: just under the file's pinned header, with three lines of
// context above. The reader is taken to be at that line - where a step lands -
// so each press moves on from the change the last one brought there. (It once
// measured from one place and landed at another, so `n` kept finding the change
// it had just shown and never moved.) It is false when there is no change left
// that way.
function stepChange(root, dir, need) {
  if (!root) return true;
  const lead = FILE_INSET + (root.querySelector(".file-head")?.offsetHeight ?? 40) + 60;
  const line = () => root.getBoundingClientRect().top + lead;
  // Every place a step can land, in page order: the first row of each rendered
  // run of changes, and - standing in for runs not rendered yet - blocks that
  // virtualisation let go of and files still to load. Keeping them in one list
  // is what stops a step skipping a change just because it is off in a spacer.
  const stops = [...root.querySelectorAll(`.block[data-changes] > ${CHANGED}, ${UNRENDERED}`)].filter(
    (el) => !el.matches(CHANGED) || !el.previousElementSibling?.matches(CHANGED),
  );
  // Mid-glide, or still where the last step left the page, a press steps on
  // from that stop in page order. Positions would also do there, except where
  // the page ends before a change can reach the line.
  const here = glide.raf || Math.abs(root.scrollTop - glide.at) < 3 ? glide.row : null;
  const i = here ? stops.indexOf(here) : -1;
  const y = line();
  const stop =
    i >= 0
      ? stops[i + dir]
      : dir > 0
        ? stops.find((el) => el.getBoundingClientRect().top > y + 3)
        : stops.findLast((el) => el.getBoundingClientRect().bottom < y - 3);
  if (!stop) return false;
  // At the page's end a step cannot bring a change any nearer, and one already
  // on screen has been seen, so there is no change left that way to go to.
  const box = root.getBoundingClientRect();
  if (dir > 0 && root.scrollTop >= root.scrollHeight - root.clientHeight - 1 && stop.getBoundingClientRect().bottom <= box.bottom) return false;

  const aim = (row) => ({ y: root.scrollTop + row.getBoundingClientRect().top - line(), final: true });
  const go = (row) => {
    glide.row = row;
    glideTo(root, () => row.isConnected && aim(row));
  };
  if (stop.matches(CHANGED)) {
    go(stop);
    return true;
  }

  // Head for the unrendered place, and switch to its change the moment the
  // rows exist; the glide bends onto it without slowing. Fetching the file now
  // rather than when the scroll brings it near usually has it in first.
  if (stop.matches("section")) need(stop.dataset.path);
  glide.row = stop;
  const until = performance.now() + 4000;
  glideTo(root, () => {
    const rows = [...stop.querySelectorAll(`.block[data-changes] > ${CHANGED}`)].filter(
      (r) => !r.previousElementSibling?.matches(CHANGED),
    );
    const found = dir > 0 ? rows[0] : rows[rows.length - 1];
    if (found) {
      go(found);
      return aim(found);
    }
    if (performance.now() > until) return null;
    const r = stop.getBoundingClientRect();
    return { y: root.scrollTop + (dir > 0 ? r.top : r.bottom) - line(), final: false };
  });
  return true;
}

// glideTo carries the diff towards whatever `aim` returns, reading it afresh
// each frame, so a destination that moves while content loads - or a new step
// taken mid-flight - bends the motion instead of restarting it. The motion is a
// critically damped spring: it eases in and out and keeps its speed through a
// change of target, which the browser's own smooth scroll does not; retargeting
// that one stalls it for a frame and starts over. `aim` returns { y, final }, or
// nothing to stop; a glide only ends once it has settled on a final target.
const glide = { raf: 0, row: null, at: -1, aim: null, y: 0, v: 0, t: 0 };
const SPRING = 170;
const RAMP = 45000; // px/s², about Chrome's own ease-in
const TAKEOVER = ["wheel", "touchstart", "mousedown", "keydown"];

function glideTo(root, aim) {
  glide.aim = aim;
  if (glide.raf) return;
  glide.y = root.scrollTop;
  glide.v = 0;
  glide.t = performance.now();
  const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  for (const e of TAKEOVER) window.addEventListener(e, takeover, { capture: true, passive: true });

  const frame = (now) => {
    const a = glide.aim();
    if (!a) return stopGlide();
    const to = Math.min(root.scrollHeight - root.clientHeight, Math.max(0, a.y));
    // Something else moved the page - scroll anchoring, as content above
    // loads - so carry on from where it actually is.
    if (Math.abs(root.scrollTop - glide.y) > 2) glide.y = root.scrollTop;
    // At most a frame and a bit: a frame that ran long (mounting and
    // highlighting a big block) should slow the glide a touch, not be made up
    // for with a visible leap.
    const dt = Math.max(0, Math.min(0.02, (now - glide.t) / 1000));
    glide.t = now;
    if (still) {
      glide.y = to;
      glide.v = 0;
    } else {
      let acc = SPRING * (to - glide.y) - 2 * Math.sqrt(SPRING) * glide.v;
      // Speeding up is capped so a long glide builds up instead of lurching off
      // the mark; slowing down is left to the spring, which never overshoots.
      if (!glide.v || Math.sign(acc) === Math.sign(glide.v)) acc = Math.max(-RAMP, Math.min(RAMP, acc));
      glide.v += acc * dt;
      glide.y += glide.v * dt;
    }
    root.scrollTo({ top: glide.y, behavior: "instant" });
    if (a.final && Math.abs(to - glide.y) < 1 && Math.abs(glide.v) < 30) {
      // Remember where it came to rest: the next press steps on from this
      // stop as long as the page has not been moved since.
      glide.at = root.scrollTop;
      return stopGlide(true);
    }
    glide.raf = requestAnimationFrame(frame);
  };
  glide.raf = requestAnimationFrame(frame);
}

// takeover ends a glide when the reader steers. A plain n or p is exempt: it
// retargets the glide rather than stopping it, which keeps quick presses fluid.
function takeover(e) {
  const step = e.type === "keydown" && /^[np]$/i.test(e.key) && !(e.shiftKey || e.metaKey || e.ctrlKey || e.altKey);
  if (!step) stopGlide();
}

function stopGlide(settled = false) {
  cancelAnimationFrame(glide.raf);
  glide.raf = 0;
  if (!settled) glide.row = null;
  for (const e of TAKEOVER) window.removeEventListener(e, takeover, true);
}

// The strip of ground kept over the diff and Code, which a file's header pins
// below (--inset in styles.css).
const FILE_INSET = 12;

// A file lands with its header where it will stay pinned.
const FILE_TOP = FILE_INSET;

// Batches of file diffs find in page asks for at once.
const FILES_PER_REQUEST = 50;

const sameMatch = (a, b) => a.path === b.path && a.side === b.side && a.line === b.line && a.start === b.start;

// inView is whether el sits in root's view clear of the pinned file header and
// the find bar floating under it.
const inView = (root, el) => {
  const box = root.getBoundingClientRect();
  const r = el.getBoundingClientRect();
  return r.top >= box.top + 80 && r.bottom <= box.bottom - 8;
};


const scopeKey = (s, diff) => diff?.scope?.label || (s.kind === "custom" ? "custom:" + s.rev : s.kind);

// Where the reader was, kept for the tab through a reload or a trip to another
// of the hub's folders and back: { diff: { scope, at }, code: { path, scroll } }.
const PLACE_KEY = `dv:${slug ? slug + ":" : ""}place`;
function readPlace() {
  try {
    return JSON.parse(sessionStorage.getItem(PLACE_KEY)) || {};
  } catch {
    return {};
  }
}

// What the Back control says it leads to, so a step backwards is a known
// destination rather than a guess.
function trailLabel(o) {
  if (!o) return "";
  if (o.type === "file") return o.line ? `${o.file}:${o.line}` : o.file;
  if (o.type === "search") return o.query ? `search for ${o.query}` : "search";
  if (o.type === "files") return o.query ? `files matching ${o.query}` : "files";
  return "";
}

// lineOnScreen is the diff line of `path` the reader is at: the one under the
// pointer, else the first one showing below the file's pinned header.
function lineOnScreen(root, path) {
  const section = document.getElementById("file-" + cssId(path));
  if (!root || !section) return null;
  let cell = section.querySelector("[data-line][data-side]:hover");
  if (!cell) {
    const below = root.getBoundingClientRect().top + FILE_INSET + (section.querySelector(".file-head")?.offsetHeight ?? 0);
    cell = [...section.querySelectorAll("[data-line][data-side]")].find((c) => c.getBoundingClientRect().bottom > below);
  }
  return cell ? { side: cell.dataset.side, line: Number(cell.dataset.line) } : null;
}
