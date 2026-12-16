import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api } from "./api.js";
import { Modal, settingsDot, SettingsOverlay, useLogTrouble, useUpdate } from "./Overlays.jsx";
import { followPrefs, usePref } from "./prefs.js";
import { FolderBadge, Notices, useAppBadge, useHubActivity, useNotices, useUnseen, waitingIn } from "./Notices.jsx";
import { copyText, cx, isMac, isTyping, LRM, openFolderSession, PHONE, PHONE_APP, PLUGIN_KEY, relTime, useDismiss, useFixedMenu, useMedia, usePersisted } from "./util.js";
import { enableBack } from "./phone/back.js";
import { usePush } from "./phone/push.js";
import { IconBolt, IconBranch, IconCheck, IconChevron, IconDots, IconPlus, IconSearch, IconSettings, IconTemporary, IconX } from "./icons.jsx";
import { ActionsPalette } from "./Actions.jsx";
import { tabDot } from "./favicon.js";
import { tabName, useAppearance, useLook, useTabIcon } from "./appearance.js";
import { PRChip } from "./Header.jsx";
import { startTask } from "./tasks.js";
import { HubMark, MachineMeter } from "./Machine.jsx";
import { PluginIcon, pluginsFor, PluginsView, usePlugins } from "./Plugins.jsx";

const POLL_MS = 2000;
const BUSY_POLL_MS = 700;
// How often git is asked again where each folder stands, which costs a few git
// commands a folder where the rest of a poll costs none.
const DETAILS_MS = 10000;
// Pull requests are asked of GitHub, and so more seldom still.
const PRS_MS = 60000;

// Hub is the page of a hub: the folders it serves, each opened at /<slug>/,
// with the worktrees made of them under them, and the ways to add one, from
// this machine's folders or by cloning.
export default function Hub() {
  // The settings of every folder's page. The ones kept by the browser are
  // shared by all the folders here, which are pages of this one address.
  const phone = useMedia(PHONE);
  const [theme, setTheme, settings, setSettings] = useLook();
  const [contextLines, setContextLines] = usePref("user", "context", 3);
  const [view, setView] = usePersisted("view", "split");
  const [wrapWide, setWrapWide] = usePersisted("wrap", false);
  const [wrapPhone, setWrapPhone] = usePersisted("wrapPhone", true);
  const [notices, setNotices] = usePersisted("desktopNotices", false);
  useAppearance(theme, settings);
  useEffect(() => {
    document.title = `${tabName(settings)} hub`;
  }, [settings.tabName]);
  // The installed app opens here: a subscription renewed or permission taken
  // back is caught without a folder opened.
  usePush(null);
  // On a phone, the app's look (phone.css), and Back closing a dialog.
  const phoneApp = useMedia(PHONE_APP);
  useEffect(() => {
    if (!phoneApp) return;
    const html = document.documentElement;
    html.classList.add("phone");
    const off = enableBack();
    return () => {
      html.classList.remove("phone");
      off();
    };
  }, [phoneApp]);

  // "settings", "actions", "folder" or "clone", or { worktree } or { hooks }, a folder.
  const [dialog, setDialog] = useState(null);
  // The folders, or one of the plugins turned on for the hub, by id.
  const plugins = usePlugins();
  const hubPlugins = useMemo(() => pluginsFor(plugins.on, "hub", plugins.states), [plugins.on, plugins.states]);
  const [hubView, setHubView] = usePersisted("hubView", "folders");
  const pluginShown = hubPlugins.some((p) => p.id === hubView) ? hubView : null;
  useEffect(() => {
    const asked = sessionStorage.getItem(PLUGIN_KEY);
    sessionStorage.removeItem(PLUGIN_KEY);
    if (asked) setHubView(asked);
  }, []);
  const filterRef = useRef(null);
  const newTask = () => startTask().catch((e) => setError(e.message));
  useEffect(() => {
    const onKey = (e) => {
      if (e.metaKey || e.ctrlKey || e.altKey || isTyping(e.target) || document.querySelector(".backdrop")) return;
      const to = { ",": "settings", a: "folder", c: "clone" }[e.key];
      if (to) setDialog(to);
      else if (e.key === "t") newTask();
      else if (e.key === "/" && filterRef.current) filterRef.current.focus();
      else if (e.key === "ArrowDown" || e.key === "ArrowUp") stepLinks(e.target, e.key === "ArrowDown" ? 1 : -1);
      else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  // The same keys as a folder's page, from the filter box too.
  useEffect(() => {
    const onKey = (e) => {
      const alt = e.code === "KeyA" && e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey;
      const palette = e.code === "KeyP" && e.shiftKey && !e.altKey && (isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey);
      if ((!alt && !palette) || document.querySelector(".backdrop")) return;
      e.preventDefault();
      setDialog("actions");
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);
  const hubActions = [
    { id: "add-folder", name: "Add a folder", note: "One on this machine · also A", run: () => setDialog("folder") },
    { id: "clone", name: "Clone a repository", note: "Into a folder of its own · also C", run: () => setDialog("clone") },
    { id: "new-task", name: "New task", note: "A session with no project, in a folder deleted when you close it · also T", run: newTask },
    { id: "settings", name: "Open settings", note: "For every folder · also the , key", run: () => setDialog("settings") },
  ];

  const [data, setData] = useState(null);
  // By path, a folder's remote and git status: read as the page loads, as a
  // folder first shows, and every DETAILS_MS.
  const [details, setDetails] = useState({});
  const detailsAt = useRef(0);
  const [prs, setPRs] = useState({});
  const prsAt = useRef(0);
  const known = useRef({ data, details });
  known.current = { data, details };
  const [error, setError] = useState("");
  const [pulled, setPulled] = useState("");
  const [offline, setOffline] = useState(false);
  const [filter, setFilter] = useState("");
  // The clone or worktree started here, which is opened once it is done.
  const [awaited, setAwaited] = useState(null);

  // What the folders are doing, for the sessions at work in them.
  const elsewhere = useHubActivity();
  useAppBadge(waitingIn(elsewhere));
  const unseen = useUnseen(null, null, elsewhere, "");
  const unseenIn = useMemo(() => new Set((elsewhere || []).filter((f) => f.sessions?.some((s) => unseen.has(s.id))).map((f) => f.slug)), [elsewhere, unseen]);
  const dot = tabDot(useNotices({ desktop: notices, go: openFolderSession, plugin: setHubView, sound: !phoneApp && settings.noticeSound !== false }));
  const update = useUpdate(settings.updateCheck === false);
  const { dot: settingsMark, note: settingsNote = "" } = settingsDot(update, useLogTrouble());
  useTabIcon(theme, settings, dot);

  const pickNotices = async (on) => {
    if (!on || typeof Notification === "undefined") return setNotices(false);
    const allowed = Notification.permission === "default" ? await Notification.requestPermission() : Notification.permission;
    setNotices(allowed === "granted");
    if (allowed === "denied") setError("The browser blocks notifications for this page; allow them in its site settings.");
  };

  const load = useCallback(() => {
    const { data, details } = known.current;
    const unread = !data || Date.now() - detailsAt.current > DETAILS_MS || data.folders.some((f) => !f.missing && !(f.path in details));
    return api.hubFolders(unread).then(
      (d) => {
        setData(d);
        setOffline(false);
        followPrefs(d.prefs);
        if (Date.now() - prsAt.current > PRS_MS) {
          prsAt.current = Date.now();
          api.hubPRs().then((p) => setPRs(p.prs), () => {});
        }
        if (unread) {
          detailsAt.current = Date.now();
          const read = d.folders.filter((f) => !f.missing).map((f) => [f.path, { git: f.git, remote: f.remote, status: f.status, default: f.default }]);
          setDetails((had) => ({ ...had, ...Object.fromEntries(read) }));
        }
      },
      (e) => (e instanceof TypeError ? setOffline(true) : setError(e.message)),
    );
  }, []);

  const busy = data?.jobs.some((j) => !j.error);
  useEffect(() => {
    let timer;
    const tick = async () => {
      if (!document.hidden) await load();
      timer = setTimeout(tick, busy ? BUSY_POLL_MS : POLL_MS);
    };
    tick();
    const onVisible = () => !document.hidden && load();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [load, busy]);

  // A list from before the job began lists neither it nor its folder, so the
  // job is only given up on once it has been seen. One that stops at a failure
  // stays here, where the failure shows.
  useEffect(() => {
    if (!awaited || !data) return;
    const listed = data.jobs.find((j) => j.id === awaited.id);
    const done = !listed && data.folders.find((f) => f.path === awaited.path);
    if (done) {
      setAwaited(null);
      location.href = `/${done.slug}/`;
    } else if (listed?.error || (!listed && awaited.seen)) setAwaited(null);
    else if (listed && !awaited.seen) setAwaited({ ...awaited, seen: true });
  }, [data, awaited]);

  // A page that could not open sends the reader back here, saying why.
  const [from, setFrom] = useState(() => {
    const p = new URLSearchParams(location.search);
    return p.get("from") && { slug: p.get("from"), why: p.get("why") || "" };
  });
  const dismissFrom = () => {
    setFrom(null);
    // The phone app's hub page is ?folders; / would take it to a folder.
    history.replaceState(null, "", phoneApp ? "/?folders" : "/");
  };

  const act = (promise) => promise.then(load, (e) => (setError(e.message), load()));
  const sessions = (n) => (n === 1 ? "the Claude Code session" : `the ${n} Claude Code sessions`);
  const on = {
    stop: (f) => {
      if (confirm(`Stop ${sessions(f.open.sessions)} dv runs in ${f.name}? Each carries on at your next message to it.`)) act(api.hubClose(f.slug));
    },
    remove: (f) => {
      const n = f.open?.sessions;
      const also = n ? ` It stops ${sessions(n)} dv runs there.` : "";
      if (confirm(`Take ${f.name} off the hub? The folder stays where it is.${also}`)) act(api.hubRemove(f.slug));
    },
    rename: (f, name) => act(api.hubUpdate(f.slug, { name })),
    newWorktree: (f) => setDialog({ worktree: f }),
    hooks: (f) => setDialog({ hooks: f }),
    setup: (f) => act(api.hubSetup(f.slug)),
    pull: (f, main) => {
      setPulled("");
      setError("");
      api.hubPull(f.slug, main).then(
        ({ branch, pulled }) => setPulled(pulled ? `Pulled ${pulled} commit${pulled === 1 ? "" : "s"} into ${branch}.` : `${branch} is up to date.`),
        (e) => setError(e.message),
      ).finally(() => {
        // The ahead and behind counts are read with the details, which would otherwise wait.
        detailsAt.current = 0;
        load();
      });
    },
    deleteWorktree: (f, main) => {
      const first = main?.teardown ? "The teardown hook runs first; then git" : "Git";
      if (confirm(`Delete the worktree at ${f.place}? ${first} removes it, unless it has uncommitted changes. The branch stays.`)) {
        act(api.hubDeleteWorktree(f.slug));
      }
    },
    retry: (j) => {
      if (j.retry === "setup") return act(api.hubSetup(j.slug));
      if (j.retry === "remove") return act(api.hubDeleteWorktree(j.slug, { skipTeardown: true, force: j.force, deleteBranch: j.deleteBranch }));
      const branch = j.deleteBranch ? "The branch goes too, if merged." : "The branch stays.";
      if (confirm(`Delete ${j.place} anyway? Its uncommitted changes are lost for good. ${branch}`)) act(api.hubDeleteWorktree(j.slug, { force: true, deleteBranch: j.deleteBranch }));
    },
    dismiss: (j) => act(api.hubDismissJob(j.id)),
    error: setError,
    // Straight to the Agent view, as a task is something to ask for.
    newTask,
    closeTask: (f) => {
      const n = f.open?.sessions;
      const also = n ? `, stops ${sessions(n)} dv runs there` : "";
      if (confirm(`Close ${f.name}? This deletes ${f.place} and everything in it${also}.`)) act(api.hubCloseTask(f.slug));
    },
  };

  // Worktrees go under the repository they were made of, when it is listed.
  const folders = useMemo(() => (data?.folders || []).map((f) => ({ ...f, ...details[f.path], pr: prs[f.slug] })), [data, details, prs]);
  const jobs = data?.jobs || [];
  const { mains, worktreesOf } = useMemo(() => {
    const paths = new Set(folders.map((f) => f.path));
    const worktreesOf = new Map();
    const mains = [];
    for (const f of folders) {
      if (f.worktreeOf && paths.has(f.worktreeOf)) worktreesOf.set(f.worktreeOf, [...(worktreesOf.get(f.worktreeOf) || []), f]);
      else mains.push(f);
    }
    return { mains, worktreesOf };
  }, [folders]);
  const q = filter.trim().toLowerCase();
  const matches = (f) => !q || [f.name, f.place, f.remote?.label, f.status?.branch].join(" ").toLowerCase().includes(q);
  // The latest used first - a page on it, a session running in it - and a
  // card as recent as the latest of its worktrees.
  const used = (f) => Date.parse(f.used || f.added) || 0;
  const shown = mains
    .map((main) => {
      const worktrees = [...(worktreesOf.get(main.path) || [])].sort((a, b) => used(b) - used(a));
      return { main, worktrees: matches(main) ? worktrees : worktrees.filter(matches) };
    })
    .filter(({ main, worktrees }) => matches(main) || worktrees.length)
    .sort((a, b) => Math.max(used(b.main), ...b.worktrees.map(used)) - Math.max(used(a.main), ...a.worktrees.map(used)));
  const loose = jobs.filter((j) => j.kind === "clone" || (j.kind !== "discard" && !mains.some((m) => m.slug === j.of)));
  const empty = data && !folders.length && !jobs.length;

  return (
    <>
    {/* Out of the page's grid, whose rows are the header's and the rest's. */}
    <Notices phone={phoneApp} />
    <div className="hub">
      <header className="topbar">
        <div className="topbar-left">
          <span className="logo">
            <HubMark settings={settings} />
          </span>
          {hubPlugins.length > 0 && (
            <span className="seg hub-views" role="tablist">
              <button role="tab" className={cx(!pluginShown && "on")} aria-selected={!pluginShown} onClick={() => setHubView("folders")}>
                Folders
              </button>
              {hubPlugins.map((p) => (
                <button key={p.id} role="tab" className={cx(pluginShown === p.id && "on")} aria-selected={pluginShown === p.id} onClick={() => setHubView(p.id)} title={p.description || p.name}>
                  <PluginIcon plugin={p} size={13} />
                  {p.name}
                </button>
              ))}
            </span>
          )}
        </div>
        <div className="topbar-right">
          {!phoneApp && <MachineMeter />}
          {!phoneApp && (
            <button className="icon" onClick={() => setDialog("actions")} title="Actions (Alt+A)">
              <IconBolt size={16} />
            </button>
          )}
          <button
            className={cx("icon", settingsMark)}
            onClick={() => setDialog("settings")}
            title={`Settings, for every folder (,)${settingsNote}`}
          >
            <IconSettings size={16} />
          </button>
        </div>
      </header>
      {hubPlugins.length > 0 && <PluginsView plugins={hubPlugins} states={plugins.states} setState={plugins.setState} picked={pluginShown} active={!!pluginShown} />}
      <main className="hub-main" hidden={!!pluginShown}>
        <div className="hub-col">
          {from && (
            <div className="filter-note hub-note">
              <span>{from.why || `Nothing is served at /${from.slug}/.`}</span>
              <button className="link" onClick={dismissFrom}>
                Dismiss
              </button>
            </div>
          )}
          {offline && <div className="filter-note hub-note error">The hub is not answering.</div>}
          {error && (
            <div className="filter-note hub-note error">
              <span>{error}</span>
              <button className="link" onClick={() => setError("")}>
                Dismiss
              </button>
            </div>
          )}
          {pulled && (
            <div className="filter-note hub-note">
              <span>{pulled}</span>
              <button className="link" onClick={() => setPulled("")}>
                Dismiss
              </button>
            </div>
          )}

          {empty ? (
            <Start onWay={(w) => (w === "task" ? newTask() : setDialog(w))} onAdded={load} />
          ) : (
            data && (
              <>
                <div className="sidebar-filter hub-bar">
                  <label className="hub-search">
                    <IconSearch size={13} />
                    <input
                      ref={filterRef}
                      value={filter}
                      placeholder="Filter by name, path, remote or branch"
                      onChange={(e) => setFilter(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "ArrowDown") stepLinks(null, 1);
                        else if (e.key === "Enter") hubLinks()[0]?.click();
                        else if (e.key === "Escape") filter ? setFilter("") : e.target.blur();
                        else return;
                        e.preventDefault();
                      }}
                    />
                    {!filter && <kbd>/</kbd>}
                  </label>
                  <button className="btn" onClick={() => setDialog("folder")} title="Add a folder on this machine (A)">
                    <IconPlus size={13} />
                    <span className="btn-label">Add</span>
                  </button>
                  <button className="btn" onClick={() => setDialog("clone")} title="Clone a repository into a folder (C)">
                    <IconBranch size={13} />
                    <span className="btn-label">Clone</span>
                  </button>
                  <button className="btn" onClick={on.newTask} title="Start a one-off task in a new folder, deleted when you close it (T)">
                    <IconTemporary size={13} />
                    <span className="btn-label">Task</span>
                  </button>
                </div>
                {loose.map((j) => (
                  <div key={j.id} className="session-row hub-row hub-loose">
                    <div className="session-row-head">
                      <span className={cx("session-dot", !j.error && "busy")} />
                      <span className="name">{j.title}</span>
                    </div>
                    <div className="hub-sub">
                      <span className="hub-place">
                        {LRM}
                        {j.place}
                      </span>
                    </div>
                    <JobState job={j} on={on} />
                  </div>
                ))}
                {shown.map(({ main, worktrees }) => (
                  <div key={main.slug} className={cx("session-row", "hub-row", main.missing && "missing")}>
                    <Entry folder={main} job={jobs.find((j) => j.path === main.path)} unseen={unseenIn.has(main.slug)} on={on} />
                    <Worktrees main={main} worktrees={worktrees} jobs={jobs.filter((j) => j.of === main.slug && j.kind !== "clone")} unseenIn={unseenIn} on={on} />
                  </div>
                ))}
                {q && !shown.length && (
                  <div className="empty">
                    No folders match.{" "}
                    <button className="link" onClick={() => setFilter("")}>
                      Clear the filter
                    </button>
                  </div>
                )}
              </>
            )
          )}
        </div>
      </main>

      {dialog === "settings" && (
        <SettingsOverlay
          phoneApp={phoneApp}
          theme={theme}
          onTheme={setTheme}
          view={view}
          onView={setView}
          contextLines={contextLines}
          onContext={setContextLines}
          wrap={phone ? wrapPhone : wrapWide}
          onWrap={phone ? setWrapPhone : setWrapWide}
          phone={phone}
          notices={notices}
          onNotices={pickNotices}
          hooks={null}
          settings={settings}
          onChange={(patch) => setSettings((s) => ({ ...s, ...patch }))}
          onClose={() => setDialog(null)}
          keys={false}
          working={(elsewhere || []).flatMap((f) => f.sessions || []).filter((s) => s.busy && s.running === "dv").length}
          update={update}
        />
      )}
      {dialog === "actions" && <ActionsPalette hub extra={hubActions} onRun={(a) => (setDialog(null), a.run())} onClose={() => setDialog(null)} />}
      {dialog === "folder" && (
        <AddFolder
          onClose={() => setDialog(null)}
          onAdded={() => {
            setDialog(null);
            load();
          }}
        />
      )}
      {dialog === "clone" && (
        <CloneRepo
          into={data?.cloneInto || "~"}
          onClose={() => setDialog(null)}
          onStarted={(j) => {
            setDialog(null);
            setAwaited(j);
            load();
          }}
        />
      )}
      {dialog?.worktree && (
        <NewWorktree
          folder={dialog.worktree}
          onClose={() => setDialog(null)}
          onStarted={(j) => {
            setDialog(null);
            setAwaited(j);
            load();
          }}
        />
      )}
      {dialog?.hooks && (
        <WorktreeHooks
          folder={dialog.hooks}
          onClose={() => setDialog(null)}
          onSaved={() => {
            setDialog(null);
            load();
          }}
        />
      )}
    </div>
    </>
  );
}

// Worktrees lists a repository's worktrees on its card, with those still
// being made.
function Worktrees({ main, worktrees, jobs, unseenIn, on }) {
  const making = jobs.filter((j) => !worktrees.some((w) => w.path === j.path));
  if (!worktrees.length && !making.length) return null;
  return (
    <div className="hub-worktrees">
      {worktrees.map((w) => (
        <Entry key={w.slug} folder={w} main={main} job={jobs.find((j) => j.path === w.path)} unseen={unseenIn.has(w.slug)} on={on} />
      ))}
      {making.map((j) => (
        <div key={j.id} className="hub-worktree">
          <div className="session-row-head">
            <span className={cx("session-dot", !j.error && "busy")} />
            <span className="name">{j.place.slice(j.place.lastIndexOf("/") + 1)}</span>
            <span className="hub-git">
              <Branch name={j.title} />
            </span>
          </div>
          <div className="hub-sub">
            <span className="hub-place">
              {LRM}
              {j.place}
            </span>
          </div>
          <JobState job={j} on={on} />
        </div>
      ))}
    </div>
  );
}

// Entry is a folder as its card's link, like a session's card: a dot for its
// state and where its checkout stands beside its name; under it where it is,
// where it came from and when it was last used, which its own actions take
// the place of while it is pointed at, so nothing beside the name moves; then
// what dv is doing in it. A worktree (main given) is a row under its
// repository's card. One open in another dv opens in a tab of its own, as
// that dv is not this hub's to come back from.
function Entry({ folder: f, main, job, unseen, on }) {
  const worktree = !!main;
  const [renaming, setRenaming] = useState(false);
  const [copied, setCopied] = useState(false);
  const opening = useRef(null);
  useEffect(() => () => clearTimeout(opening.current), []);
  // The card is a link: a click on its name waits to see whether a second
  // makes it a double-click, which renames rather than opens.
  const nameClick = (e) => {
    if (e.button !== 0 || e.detail === 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    clearTimeout(opening.current);
    if (e.detail > 1) {
      e.stopPropagation();
      setRenaming(true);
      return;
    }
    const href = e.currentTarget.closest("a")?.href;
    if (!href) return;
    opening.current = setTimeout(() => (f.elsewhere ? window.open(href, "_blank", "noopener") : location.assign(href)), DOUBLE_CLICK_MS);
  };
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(t);
  }, [copied]);

  // dv opens a folder when asked for and lets it go when idle, which is not
  // the reader's business; what runs in it is.
  const open = f.open;
  const running = open?.sessions > 0;
  let state;
  if (f.missing) state = <span className="del">Not there anymore</span>;
  else if (f.elsewhere) state = <span title="Opened by a dv started on its own">Open in another dv at {f.elsewhere}</span>;
  else if (running && !open.working && !open.waiting) state = <span>{open.sessions === 1 ? "a session" : `${open.sessions} sessions`} running</span>;
  // A task's folder is dv's own: it is closed and deleted, never left behind off the hub.
  const menu = [
    { label: "Rename", run: () => setRenaming(true) },
    ...(f.status?.upstream && !f.missing ? [{ label: `Pull ${f.status.branch}`, run: () => on.pull(f, false) }] : []),
    // Worktrees share the trunk with their repository, so only its card offers it.
    ...(!worktree && f.default && f.default !== f.status?.branch && !f.missing ? [{ label: `Update ${f.default}`, run: () => on.pull(f, true) }] : []),
    ...(!f.task && !worktree && f.git && !f.missing
      ? [
          { label: "New worktree…", run: () => on.newWorktree(f) },
          { label: f.setup || f.teardown ? "Worktree hooks…" : "Add worktree hooks…", run: () => on.hooks(f) },
        ]
      : []),
    ...(worktree && main.setup && !f.missing ? [{ label: "Run setup again", run: () => on.setup(f) }] : []),
    f.task ? { label: "Close task…", run: () => on.closeTask(f), danger: true } : { label: "Take off the hub", run: () => on.remove(f) },
    ...(worktree ? [{ label: "Delete worktree…", run: () => on.deleteWorktree(f, main), danger: true }] : []),
  ];

  return (
    <a
      className={cx(worktree ? "hub-worktree" : "hub-card-link", f.missing && "missing")}
      href={f.missing || renaming ? undefined : f.elsewhere || `/${f.slug}/`}
      {...(f.elsewhere && { target: "_blank", rel: "noopener" })}
    >
      <div className="session-row-head">
        <span className={cx("session-dot", running && "live-dv", f.elsewhere && "live-terminal", open?.working && "busy", open?.waiting && "asking")} />
        {renaming ? (
          <Rename
            name={f.name}
            onDone={(name) => {
              setRenaming(false);
              if (name !== null) on.rename(f, name);
            }}
          />
        ) : (
          <span className="name" title="Double-click to rename" onClick={nameClick}>
            {f.name}
          </span>
        )}
        <FolderBadge open={open} unseen={unseen} />
        <GitState status={f.status} pr={f.pr} />
        <CardMenu items={menu} />
      </div>
      <div className="hub-sub">
        <span className="hub-place">
          {LRM}
          {f.place}
        </span>
        {/* A worktree's remote is its repository's. */}
        {!worktree &&
          (f.remote?.web ? (
            <button className="hub-remote-link" title={`Open ${f.remote.web} in a new tab`} onClick={stop(() => window.open(f.remote.web, "_blank", "noopener"))}>
              {f.remote.label}
            </button>
          ) : (
            f.remote && (
              <span className="hub-remote-link" title={f.remote.url}>
                {f.remote.label}
              </span>
            )
          ))}
        <span className="spacer" />
        <span className="hub-used" title={new Date(f.used || f.added).toLocaleString()}>
          {relTime(f.used || f.added)}
        </span>
        {f.elsewhere && (
          <button
            className="mini hub-action"
            title={`Copy ${f.elsewhere}`}
            onClick={stop(() => copyText(f.elsewhere).then(() => setCopied(true), (e) => on.error(e.message)))}
          >
            {copied ? "Copied" : "Copy address"}
          </button>
        )}
        {running && (
          <button className="mini hub-action" title="Stop the sessions dv runs here" onClick={stop(() => on.stop(f))}>
            Stop sessions
          </button>
        )}
        {!f.task && !worktree && f.git && !f.missing && (
          <button className="mini hub-action hub-hover-only" title="Make a worktree of this repository, on a branch of its own" onClick={stop(() => on.newWorktree(f))}>
            New worktree
          </button>
        )}
        {f.task && !job && (
          <button className="mini hub-action" title="Delete this task's folder and take it off the hub" onClick={stop(() => on.closeTask(f))}>
            Close task
          </button>
        )}
      </div>
      {state && <div className="session-meta hub-state">{state}</div>}
      {job && <JobState job={job} on={on} />}
    </a>
  );
}

function Branch({ name, title }) {
  if (!name) return null;
  return (
    <span className="hub-branch" title={title || name}>
      <IconBranch size={11} />
      <span>{name}</span>
    </span>
  );
}

// GitState is where a checkout stands: its branch, how far it has moved from
// what it tracks, and how much is uncommitted in it. Nothing is said of a
// clean one but its branch.
function GitState({ status: s, pr }) {
  if (!s?.branch) return null;
  const n = (k) => s[k] || 0;
  const changed = n("staged") + n("unstaged") + n("untracked");
  const what = [
    [n("staged"), "staged"],
    [n("unstaged"), "changed"],
    [n("untracked"), "untracked"],
  ]
    .filter(([k]) => k)
    .map(([k, w]) => `${k} ${w}`)
    .join(", ");
  return (
    <span className="hub-git">
      <Branch name={s.branch} title={s.upstream ? `${s.branch}, tracking ${s.upstream}` : s.branch} />
      <PRChip pr={pr} />
      {(n("ahead") > 0 || n("behind") > 0) && (
        <span className="hub-ab" title={`${n("ahead")} to push and ${n("behind")} to pull, against ${s.upstream}`}>
          {[n("ahead") && `↑${n("ahead")}`, n("behind") && `↓${n("behind")}`].filter(Boolean).join(" ")}
        </span>
      )}
      {n("conflicts") > 0 ? (
        <span className="hub-changes del" title={`${n("conflicts")} in conflict${what ? `; ${what}` : ""}`}>
          {n("conflicts")} in conflict
        </span>
      ) : (
        changed > 0 && (
          <span className="hub-changes" title={what}>
            {changed} uncommitted
          </span>
        )
      )}
    </span>
  );
}

const hubLinks = () => [...document.querySelectorAll(".hub-col a[href]:is(.hub-card-link, .hub-worktree)")];

// stepLinks moves the focus to the next or previous folder's link from the
// one at, or from the top when at is no folder's.
function stepLinks(at, step) {
  const links = hubLinks();
  const i = links.indexOf(at);
  (i < 0 ? links[step > 0 ? 0 : links.length - 1] : links[i + step])?.focus();
}

// WAYS are the ways to give the hub a folder, as the start page offers them,
// each with the key that does it on either page.
const WAYS = [
  { id: "folder", key: "A", Icon: IconPlus, title: "Add a folder", note: "One on this machine, or the repository it is in" },
  { id: "clone", key: "C", Icon: IconBranch, title: "Clone a repository", note: "From a URL, or owner/repo on GitHub" },
  { id: "task", key: "T", Icon: IconTemporary, title: "Start a task", note: "In a scratch repository of its own, deleted when you close it" },
];

// Where people tend to keep their repositories, looked in as well as home.
const CODE_DIRS = /^(code|dev|developer|git|github|projects?|projs?|repos|repositories|source|src|work|workspace)$/i;

// Start is the page of a hub with no folders yet: what a hub is for, the ways
// to give it one, and the repositories found in home and the folders code is
// usually kept in, to add a few at once.
function Start({ onWay, onAdded }) {
  const [found, setFound] = useState(null);
  const [picked, setPicked] = useState(() => new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    (async () => {
      const home = await api.hubDirs("~/");
      const places = [home, ...(await Promise.all(home.dirs.filter((d) => !d.git && CODE_DIRS.test(d.name)).map((d) => api.hubDirs(`~/${d.name}/`).catch(() => null))))];
      const repos = places.filter(Boolean).flatMap((p) => p.dirs.filter((d) => d.git).map((d) => ({ name: d.name, place: `${p.place.replace(/\/$/, "")}/${d.name}` })));
      if (live) setFound(repos);
    })().catch(() => live && setFound([]));
    return () => {
      live = false;
    };
  }, []);

  const toggle = (place) =>
    setPicked((had) => {
      const next = new Set(had);
      next.has(place) ? next.delete(place) : next.add(place);
      return next;
    });
  const add = async () => {
    setBusy(true);
    setError("");
    // One at a time, as each is written to the hub's list in turn.
    for (const place of picked) {
      try {
        await api.hubAdd(place);
      } catch (e) {
        setError(`${place}: ${e.message}`);
      }
    }
    setBusy(false);
    onAdded();
  };

  return (
    <div className="hub-start">
      <div className="hub-start-head">
        <h1 className="agent-start-title">Welcome to your hub</h1>
        <p>One address for every folder you work in: review what changed, run Claude Code, and open terminals, from here or your phone.</p>
      </div>
      <div className="hub-ways">
        {WAYS.map(({ id, key, Icon, title, note }) => (
          <button key={id} className="hub-way" onClick={() => onWay(id)}>
            <span className="hub-way-icon">
              <Icon size={15} />
            </span>
            <span className="hub-way-title">{title}</span>
            <span className="hub-way-note">{note}</span>
            <kbd>{key}</kbd>
          </button>
        ))}
      </div>
      {found?.length > 0 && (
        <section className="hub-found">
          <div className="hub-found-head">
            <span className="menu-label">Repositories on this machine</span>
            <span className="spacer" />
            <button className="link" onClick={() => setPicked(picked.size === found.length ? new Set() : new Set(found.map((r) => r.place)))}>
              {picked.size === found.length ? "Pick none" : "Pick all"}
            </button>
          </div>
          <div className="palette-list hub-found-list">
            {found.map((r) => (
              <button key={r.place} className={cx("palette-row", picked.has(r.place) && "picked")} aria-pressed={picked.has(r.place)} onClick={() => toggle(r.place)}>
                <span className="hub-check">{picked.has(r.place) && <IconCheck size={11} />}</span>
                <span className="hub-dir-name">{r.name}</span>
                <span className="spacer" />
                <span className="hub-place">
                  {LRM}
                  {r.place}
                </span>
              </button>
            ))}
          </div>
          {error && <div className="hub-picker-error">{error}</div>}
          <div className="hub-picker-foot">
            <span className="hub-picker-note">{picked.size ? `${picked.size} picked` : "Pick the ones to add"}</span>
            <button className="primary" disabled={busy || !picked.size} onClick={add}>
              {picked.size > 1 ? `Add ${picked.size} folders` : "Add"}
            </button>
          </div>
        </section>
      )}
      <p className="hub-start-tip">
        To use it from your phone, open this address through a tunnel, or start the hub with <code>-host 0.0.0.0</code> on a network you trust.
      </p>
    </div>
  );
}

// stop keeps a button inside a card's link from following it.
const stop = (f) => (e) => {
  e.preventDefault();
  e.stopPropagation();
  f();
};

const DOUBLE_CLICK_MS = 300;

// Rename is a card's name being edited: Enter or leaving it keeps the name,
// Esc does not. An empty name goes back to the folder's own.
function Rename({ name, onDone }) {
  const [draft, setDraft] = useState(name);
  const done = (keep) => onDone(keep && draft.trim() !== name ? draft.trim() : null);
  return (
    <input
      className="session-rename"
      autoFocus
      value={draft}
      onFocus={(e) => e.target.select()}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => done(true)}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") done(true);
        else if (e.key === "Escape") done(false);
      }}
    />
  );
}

const RETRY = { setup: "Run setup again", remove: "Delete without teardown", force: "Delete anyway" };

// JobState is what a clone, or work on a worktree, is doing, or why it failed
// and what can be done about that.
function JobState({ job: j, on }) {
  const failed = !!j.error;
  return (
    <div className="hub-job">
      <div className={cx("hub-job-text", failed && "del")}>{failed ? j.error : `${j.step}${j.progress ? `: ${j.progress}` : "…"}`}</div>
      <div className="hub-job-actions">
        {failed && j.retry && (
          <button className={cx("mini", j.retry === "force" && "del")} onClick={stop(() => on.retry(j))}>
            {RETRY[j.retry]}
          </button>
        )}
        <button className="mini" onClick={stop(() => on.dismiss(j))}>
          {failed ? "Dismiss" : "Stop"}
        </button>
      </div>
    </div>
  );
}

// CardMenu is a card's other actions, behind its dots. The list is in the
// page's top layer, out of the card's link.
function CardMenu({ items }) {
  const [open, setOpen] = useState(false);
  const menu = useRef(null);
  const ref = useDismiss(open, () => setOpen(false), menu);
  const at = useFixedMenu(open, ref, menu);
  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    const onScroll = (e) => menu.current?.contains(e.target) || close();
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", close);
    };
  }, [open]);
  return (
    <span className="hub-menu" ref={ref}>
      <button
        className="hub-menu-button hub-action"
        title="More"
        aria-expanded={open}
        onClick={stop(() => setOpen((o) => !o))}
      >
        <IconDots size={12} />
      </button>
      {open &&
        createPortal(
          <div className="model-list attach-menu hub-menu-list" ref={menu} style={at}>
            {items.map((it) => (
              <button
                key={it.label}
                className={cx(it.danger && "del")}
                onClick={() => {
                  setOpen(false);
                  it.run();
                }}
              >
                <span className="model-name">{it.label}</span>
              </button>
            ))}
          </div>,
          document.body,
        )}
    </span>
  );
}

function AddFolder({ onClose, onAdded }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const add = async (path) => {
    setBusy(true);
    try {
      await api.hubAdd(path);
      onAdded();
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  };
  return (
    <Modal onClose={onClose} centred className="hub-picker">
      <DialogHead title="Add a folder" onClose={onClose} />
      <FolderPicker
        start="~"
        error={error}
        action={(chosen) => (
          <button className="primary" disabled={busy} onClick={() => add(chosen)}>
            Add
          </button>
        )}
        onSubmit={add}
        note={(chosen) => <>Add {chosen || "~"}; one inside a repository adds the repository</>}
      />
    </Modal>
  );
}

function DialogHead({ title, onClose }) {
  return (
    <div className="viewer-head dialog-head">
      <span className="path">{title}</span>
      <span className="spacer" />
      <button className="ghost" onClick={onClose}>
        <IconX size={13} />
      </button>
    </div>
  );
}

function CloneRepo({ into, onClose, onStarted }) {
  const [source, setSource] = useState("");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const named = name.trim() || repoName(source.trim());
  const clone = async (dir) => {
    if (!source.trim()) return setError("Say what to clone: a URL, or owner/repo on GitHub.");
    setBusy(true);
    try {
      onStarted(await api.hubClone(source.trim(), dir, name.trim()));
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  };
  // Enter goes on down the dialog, to the folder box, where it clones.
  const next = (e) => {
    e.stopPropagation();
    if (e.key !== "Enter") return;
    e.preventDefault();
    const fields = [...e.currentTarget.closest(".modal").querySelectorAll("input")];
    fields[fields.indexOf(e.currentTarget) + 1]?.focus();
  };
  return (
    <Modal onClose={onClose} centred className="hub-picker">
      <DialogHead title="Clone a repository" onClose={onClose} />
      <div className="palette-input hub-source">
        <IconBranch size={15} />
        <input
          autoFocus
          value={source}
          placeholder="URL, or owner/repo on GitHub"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          onChange={(e) => {
            setSource(e.target.value);
            setError("");
          }}
          onKeyDown={next}
        />
      </div>
      <div className="palette-input hub-as">
        <span className="hub-as-label">as</span>
        <input
          value={name}
          placeholder={repoName(source.trim()) || "the repository's own name"}
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          onChange={(e) => {
            setName(e.target.value);
            setError("");
          }}
          onKeyDown={next}
        />
      </div>
      <div className="menu-label hub-into">Into</div>
      <FolderPicker
        start={into}
        error={error}
        action={(chosen) => (
          <button className="primary" disabled={busy || !source.trim()} onClick={() => clone(chosen)}>
            Clone
          </button>
        )}
        onSubmit={clone}
        note={(chosen) => (
          <>
            Clone into {(chosen || "~").replace(/\/$/, "")}/{named || "…"}. Claude Code sessions there use the repository's own settings and hooks.
          </>
        )}
      />
    </Modal>
  );
}

// repoName is the folder git clone makes, as the hub works it out.
function repoName(source) {
  const s = source.replace(/\/+$/, "");
  return s.slice(Math.max(s.lastIndexOf("/"), s.lastIndexOf(":")) + 1).replace(/\.git$/, "");
}

// NewWorktree makes a worktree of a repository, beside it: of a branch there
// already, locally or on a remote, or of a new one started from another.
function NewWorktree({ folder: f, onClose, onStarted }) {
  const [info, setInfo] = useState(null);
  const [branch, setBranch] = useState("");
  const [base, setBase] = useState("");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    api.hubBranches(f.slug).then(setInfo, (e) => setError(e.message));
  }, [f.slug]);

  const b = branch.trim();
  const local = !!info?.branches.includes(b);
  const exists = local || !!info?.remote.includes(b);
  // A branch only a remote has is checked out as a local one tracking it; a new
  // branch starts from a local one.
  const bases = useMemo(() => (info?.branches ?? []).map((value) => ({ value })), [info]);
  const branches = useMemo(
    () => [...bases, ...(info?.remote ?? []).filter((r) => !info.branches.includes(r)).map((value) => ({ value, tag: "remote" }))],
    [info, bases],
  );
  const folder = name.trim() || (b && info ? `${info.repo}-${b.replaceAll("/", "-")}` : "");
  const create = async () => {
    if (!b || busy) return;
    setBusy(true);
    try {
      onStarted(await api.hubWorktree(f.slug, { branch: b, base: exists ? "" : base.trim(), name: name.trim() }));
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  };
  const onKey = (e) => {
    e.stopPropagation();
    if (e.key === "Enter") {
      e.preventDefault();
      create();
    }
  };
  const what = !b
    ? "Name a branch: one to check out, or a new one"
    : exists
      ? `Checks out ${b}${local ? "" : ", tracking the remote's"}`
      : `Makes ${b} from ${base.trim() || info?.base || "HEAD"}`;
  return (
    <Modal onClose={onClose} centred className="hub-form">
      <DialogHead title={`New worktree of ${f.name}`} onClose={onClose} />
      <div className="settings-body hub-form-body">
        <label className="hub-field">
          <span>Branch</span>
          <Combo autoFocus value={branch} options={branches} placeholder="fix/login" onChange={setBranch} onEnter={create} />
        </label>
        <label className="hub-field">
          <span>Start from</span>
          <Combo
            value={exists ? "" : base}
            options={bases}
            disabled={exists}
            placeholder={exists ? "the branch as it is" : info?.base}
            onChange={setBase}
            onEnter={create}
          />
        </label>
        <label className="hub-field">
          <span>Folder</span>
          <span className="hub-field-path">
            <span className="dim">{info ? `${info.into}/` : ""}</span>
            <input value={name} placeholder={folder || "…"} autoCapitalize="off" autoCorrect="off" spellCheck={false} onChange={(e) => setName(e.target.value)} onKeyDown={onKey} />
          </span>
        </label>
      </div>
      {error && <div className="hub-picker-error">{error}</div>}
      <div className="hub-picker-foot">
        <span className="hub-picker-note">
          {what}
          {b && f.setup ? ", then runs the setup hook" : ""}.
        </span>
        <button className="primary" disabled={busy || !b} onClick={create}>
          Create
        </button>
      </div>
    </Modal>
  );
}

// Combo is a text box offering choices as it is typed in, drawn as dv's own
// menus are rather than as the browser's list: options [{ value, tag }], the
// ones holding what is typed, those starting with it first. ↑↓ pick one and
// Enter takes it; with none picked Enter is onEnter. The list is in the page's
// top layer, so the dialog around the box does not clip it.
function Combo({ value, options, onChange, onEnter, disabled, ...rest }) {
  const [open, setOpen] = useState(false);
  const [sel, setSel] = useState(-1);
  const [at, setAt] = useState(null);
  const boxRef = useRef(null);
  const listRef = useRef(null);
  const q = value.trim().toLowerCase();
  const shown = useMemo(() => {
    const hits = options.filter((o) => o.value.toLowerCase().includes(q));
    return (q ? hits.sort((a, b) => b.value.toLowerCase().startsWith(q) - a.value.toLowerCase().startsWith(q)) : hits).slice(0, 100);
  }, [options, q]);
  // Once what is typed is the one choice there is, there is nothing to offer.
  const showing = open && !disabled && shown.length > 0 && !(shown.length === 1 && shown[0].value === value.trim());
  useEffect(() => setSel(-1), [q]);
  // Placed again whenever anything draws, as the dialog it sits over can move:
  // it is centred, and grows with an error under it.
  const place = useCallback(() => {
    const r = boxRef.current.getBoundingClientRect();
    setAt((a) => (a?.top === r.bottom + 4 && a.left === r.left && a.width === r.width ? a : { top: r.bottom + 4, left: r.left, width: r.width }));
  }, []);
  useLayoutEffect(() => {
    if (showing) place();
  });
  useEffect(() => {
    if (!showing) return;
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [showing, place]);
  useEffect(() => {
    listRef.current?.querySelector(".on")?.scrollIntoView({ block: "nearest" });
  }, [sel]);
  const pick = (o) => {
    onChange(o.value);
    setOpen(false);
  };
  return (
    <>
      <input
        {...rest}
        ref={boxRef}
        value={value}
        disabled={disabled}
        role="combobox"
        aria-expanded={showing}
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onChange={(e) => {
          onChange(e.target.value);
          setOpen(true);
        }}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "ArrowDown") {
            e.preventDefault();
            setOpen(true);
            setSel((s) => Math.min(shown.length - 1, s + 1));
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            setSel((s) => Math.max(-1, s - 1));
          } else if (e.key === "Escape" && showing) {
            e.preventDefault();
            setOpen(false);
          } else if (e.key === "Enter") {
            e.preventDefault();
            if (showing && shown[sel]) pick(shown[sel]);
            else onEnter?.();
          }
        }}
      />
      {showing &&
        at &&
        createPortal(
          // Pressing in the list must not take the focus, and the list with it, from the box.
          <div className="model-list hub-combo-list" ref={listRef} style={at} onMouseDown={(e) => e.preventDefault()}>
            {shown.map((o, i) => (
              <button key={o.value} className={cx(i === sel && "on")} onMouseMove={() => setSel(i)} onClick={() => pick(o)}>
                <span className="model-name">
                  {o.value}
                  {o.tag && <span className="model-tag">{o.tag}</span>}
                </span>
              </button>
            ))}
          </div>,
          document.body,
        )}
    </>
  );
}

// WorktreeHooks edits the scripts run in a repository's worktrees as the hub
// makes and deletes them.
function WorktreeHooks({ folder: f, onClose, onSaved }) {
  const [setup, setSetup] = useState(f.setup || "");
  const [teardown, setTeardown] = useState(f.teardown || "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const save = async () => {
    setBusy(true);
    try {
      await api.hubUpdate(f.slug, { setup, teardown });
      onSaved();
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  };
  const onKey = (e) => {
    e.stopPropagation();
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      save();
    }
  };
  return (
    <Modal onClose={onClose} centred className="hub-form">
      <DialogHead title={`Worktree hooks of ${f.name}`} onClose={onClose} />
      <div className="settings-body hub-form-body">
        <label className="hub-field">
          <span>Setup</span>
          <span className="settings-note">Runs in a new worktree once git has made it.</span>
          <textarea rows={5} value={setup} placeholder={'npm ci\ncp "$DV_REPO/.env" .env'} spellCheck={false} onChange={(e) => setSetup(e.target.value)} onKeyDown={onKey} />
        </label>
        <label className="hub-field">
          <span>Teardown</span>
          <span className="settings-note">Runs before a worktree is deleted; if it fails, the worktree stays.</span>
          <textarea rows={3} value={teardown} placeholder="docker compose down" spellCheck={false} onChange={(e) => setTeardown(e.target.value)} onKeyDown={onKey} />
        </label>
        <div className="settings-note">
          Each runs in the worktree with sh, which stops at the first command that fails. <code>$DV_REPO</code> is this repository,{" "}
          <code>$DV_WORKTREE</code> the worktree and <code>$DV_BRANCH</code> its branch.
        </div>
      </div>
      {error && <div className="hub-picker-error">{error}</div>}
      <div className="hub-picker-foot">
        <span className="hub-picker-note">{isMac ? "⌘" : "Ctrl"}+Enter saves</span>
        <button className="primary" disabled={busy} onClick={save}>
          Save
        </button>
      </div>
    </Modal>
  );
}

// FolderPicker picks a folder on the hub's machine, which a phone has no file
// dialog onto. The box is a path, as typed at a shell: the folders listed are
// the ones in it up to its last slash, narrowed by what follows, and picking one
// goes into it. Enter goes into the one picked - typing picks the best match,
// the arrows any - and with none picked (or with Ctrl/Cmd) takes the folder the
// box names. A name typed that is not there offers to make it.
function FolderPicker({ start, error, action, onSubmit, note }) {
  const [text, setText] = useState(() => withSlash(start));
  const cut = text.lastIndexOf("/") + 1;
  const dir = text.slice(0, cut);
  const typed = text.slice(cut).trim();
  const tail = typed.toLowerCase();
  const [listing, setListing] = useState(null); // { dir, res } or { dir, error }
  const [sel, setSel] = useState(0);
  const [making, setMaking] = useState(false);
  const [makeError, setMakeError] = useState("");
  const listRef = useRef(null);
  const inputRef = useRef(null);

  useEffect(() => {
    let live = true;
    const t = setTimeout(
      () =>
        api.hubDirs(dir).then(
          (res) => live && setListing({ dir, res }),
          (e) => live && setListing({ dir, error: e.message }),
        ),
      listing ? 80 : 0,
    );
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [dir]);

  const res = listing?.res;
  const rows = useMemo(() => {
    if (!res) return [];
    const dirs = tail ? res.dirs.filter((d) => d.name.toLowerCase().includes(tail)) : res.dirs;
    // Names that start with what was typed come first, as a shell completes.
    const sorted = tail ? [...dirs].sort((a, b) => b.name.toLowerCase().startsWith(tail) - a.name.toLowerCase().startsWith(tail)) : dirs;
    // Not for what is on its way to a path: ~, . and .. before their slash.
    const makeable = typed && !/^(~|\.\.?)$/.test(typed) && !typed.startsWith("-") && !res.dirs.some((d) => d.name === typed);
    const make = makeable ? [{ name: typed, make: true }] : [];
    return [...(!tail && res.parent ? [{ name: "..", up: true }] : []), ...sorted, ...make];
  }, [res, tail, typed]);
  useEffect(() => setSel(tail ? 0 : -1), [dir, tail]);
  useEffect(() => {
    listRef.current?.querySelector(".on")?.scrollIntoView({ block: "nearest" });
  }, [sel]);

  const chosen = tail ? text : dir.replace(/(.)\/$/, "$1");
  const enter = async (row) => {
    if (row.make) {
      if (making) return;
      setMaking(true);
      try {
        await api.hubMakeDir(dir, row.name);
      } catch (e) {
        return setMakeError(e.message);
      } finally {
        setMaking(false);
      }
    }
    setText(row.up ? withSlash(res.parentPlace) : dir + row.name + "/");
    inputRef.current?.focus();
  };
  const onKey = (e) => {
    e.stopPropagation();
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setSel((s) => Math.min(rows.length - 1, s + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setSel((s) => Math.max(0, s - 1));
    } else if (e.key === "Tab" && rows[sel] && tail) {
      e.preventDefault();
      enter(rows[sel]);
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (rows[sel] && !(e.metaKey || e.ctrlKey)) enter(rows[sel]);
      else onSubmit(chosen);
    }
  };

  const failed = listing?.dir === dir && listing.error;
  return (
    <>
      <div className="palette-input">
        <input
          ref={inputRef}
          className="hub-dir-input"
          value={text}
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          onChange={(e) => {
            setText(e.target.value);
            setMakeError("");
          }}
          onKeyDown={onKey}
        />
      </div>
      <div className="palette-list hub-dirs" ref={listRef}>
        {rows.map((row, i) => (
          <button
            key={row.make ? "\0make" : row.name}
            className={cx("palette-row", i === sel && "on")}
            disabled={row.make && making}
            onMouseMove={() => setSel(i)}
            onClick={() => enter(row)}
          >
            {row.make && <IconPlus size={12} className="dim" />}
            <span className="hub-dir-name">{row.make ? <>New folder {row.name}</> : row.name}</span>
            {row.git && (
              <span className="dim hub-dir-git" title="A git repository">
                <IconBranch size={12} />
              </span>
            )}
            <span className="spacer" />
            {!row.up && !row.make && <IconChevron size={12} className="dim" />}
          </button>
        ))}
        {failed && <div className="empty error">{listing.error}</div>}
        {res && !failed && !rows.length && <div className="empty">{tail ? "No folders match." : "No folders in here. Type a name to make one."}</div>}
        {res?.more > 0 && !tail && <div className="empty">{res.more.toLocaleString()} more: type to narrow them down</div>}
      </div>
      {(makeError || error) && <div className="hub-picker-error">{makeError || error}</div>}
      <div className="hub-picker-foot">
        <span className="hub-picker-note">{note(chosen)}</span>
        {action(chosen)}
      </div>
      <div className="palette-foot dim hub-keys">
        Type or ↑↓ to pick a folder and Enter to go into it, or type a new name to make one; Enter with none picked, or {isMac ? "⌘" : "Ctrl"}+Enter, takes this one
      </div>
    </>
  );
}

const withSlash = (p) => (p.endsWith("/") ? p : p + "/");
