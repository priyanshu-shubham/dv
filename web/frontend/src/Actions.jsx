import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api } from "./api.js";
import { boot } from "./boot.js";
import { usePref } from "./prefs.js";
import { cx } from "./util.js";
import { Modal, modesFor, OFF_ON, Setting, usePaletteNav } from "./Overlays.jsx";
import { ModelPicker, Picker, useModelMenu } from "./Picker.jsx";
import {
  AgentIcon, IconArrowDown, IconAsk, IconBack, IconBolt, IconBranch, IconCheck, IconComment, IconEdit, IconEye, IconFile, IconGauge, IconKeyboard,
  IconNewSession, IconOpenOut, IconPad, IconPlus, IconRefresh, IconSettings, IconShell, IconSplit, IconTemporary, IconX,
} from "./icons.jsx";

// An action is kept to run in a click, from ⚡ at the top or Alt+A: a prompt,
// sent to the session last open in the Agent view or to a new one it sets up,
// which the server can close once its turn is done; or a command, which the
// server runs in the folder. Those of the repository come first, then the
// ones kept for every repository, then dv's own.
const NONE = [];
const BLANK = {
  name: "", kind: "prompt", prompt: "", command: "", scope: "repo", where: "new",
  agent: "", model: "", effort: "", mode: "", temporary: true, close: false, draft: false,
};
const EDIT = { edit: true };

// builtIns are dv's own, where they apply: pulling the branch checked out,
// and bringing the trunk up to date from another; both only fast-forward.
export function builtIns(meta) {
  const branch = meta?.head?.branch;
  const trunk = meta?.defaultBranch;
  if (!meta?.remote) return [];
  return [
    branch && { id: "pull", builtin: "pull", name: `Pull ${branch}` },
    trunk && trunk !== branch && meta.branches?.includes(trunk) && { id: "main", builtin: "main", name: `Update ${trunk}` },
  ].filter(Boolean);
}

export function useActions() {
  const [repo, setRepo] = usePref("repo", "actions", NONE);
  const [user, setUser] = usePref("user", "actions", NONE);
  const all = useMemo(() => [...repo.map((a) => ({ ...a, scope: "repo" })), ...user.map((a) => ({ ...a, scope: "user" }))], [repo, user]);
  return { all, set: { repo: setRepo, user: setUser } };
}

// useAgentChoices is what a new session can start on. Claude Code is asked
// for its models by the first listing, so they can come a moment after it.
// The last answer is kept, so the list opens on it rather than redrawing.
let choices = null;
export function useAgentChoices(off = false) {
  const [info, setInfo] = useState(choices);
  useEffect(() => {
    if (off) return;
    let live = true;
    let timer;
    const load = (tries) =>
      api.agentSessions().then((d) => {
        if (!live) return;
        choices = d;
        setInfo(d);
        if (tries < 5 && d.available && !d.models?.length) timer = setTimeout(() => load(tries + 1), 600);
      }, () => {});
    load(0);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [off]);
  return info;
}

// useFolders is where an action kept for every repo can run on its own: a
// hub's folders, or a lone dv's own; here is the one this page is on.
function useFolders() {
  const [folders, setFolders] = useState(null);
  useEffect(() => {
    let live = true;
    const here = api.meta().then((m) => m.root, () => undefined);
    const hub = api.hubFolders().then((r) => r.folders.filter((f) => !f.missing).map(({ path, name, place }) => ({ path, name, place })), () => null);
    Promise.all([here, hub]).then(([root, list]) => {
      if (live) setFolders({ here: root, list: list || (root ? [{ path: root, name: root.split("/").pop(), place: root }] : []) });
    });
    return () => {
      live = false;
    };
  }, []);
  return folders;
}

const modelsFor = (a, info) => (a.agent === "codex" ? info?.codex?.models : info?.models) || [];

// An action can run on its own every so many minutes (every), while dv is
// open: one kept for every repo once, in its folder. The server keeps time.
const EVERY = [15, 30, 60, 180, 360, 720, 1440, 10080];
const UNITS = [[10080, "week"], [1440, "day"], [60, "hour"], [1, "minute"]];
export function everyText(m) {
  const [n, unit] = UNITS.find(([n]) => m % n === 0);
  return m === n ? `every ${unit}` : `every ${m / n} ${unit}s`;
}
const repeats = (a) => a.kind === "command" || (a.where !== "current" && (a.agent !== "codex" || !!a.exec));

// describe is what an action does, in the few words under its name, from the
// action alone where it can be: the model's label is kept with it.
export function describe(a, info) {
  const d = describeOnce(a, info);
  return a.every > 0 && repeats(a) ? `${d} · ${everyText(a.every)}` : d;
}

function describeOnce(a, info) {
  // The page's own say what they do, or that it goes without saying.
  if (a.note !== undefined) return a.note;
  if (a.builtin) return "Built in · only when it fast-forwards";
  if (a.kind === "command") return "Runs " + a.command.trim().split("\n")[0];
  if (a.where === "current") return a.draft ? "Current session · into its message box" : "Current session";
  // No model picked is the default one, which Claude Code's list names under "".
  const model = modelsFor(a, info).find((m) => m.id === (a.model || ""));
  return [
    a.agent === "codex" ? (a.exec ? "Runs with codex exec" : "New terminal") : a.temporary ? "New temporary session" : "New session",
    a.agent === "codex" ? "Codex" : "Claude",
    a.model ? a.modelLabel || model?.label || a.model : model?.label,
    a.effort,
    a.mode && modesFor(a.agent).find(([id]) => id === a.mode)?.[1],
    a.agent !== "codex" && a.close && "closes when done",
  ]
    .filter(Boolean)
    .join(" · ");
}

// isCommand is an action the server runs as a command runs, with output to
// show and a Stop, codex exec's too.
export const isCommand = (a) => a.kind === "command" || (a.agent === "codex" && a.exec && a.where !== "current");

// runAction sends a to the server, to session when it runs in the current one.
export function runAction(a, session) {
  if (a.kind === "command") return api.runAction({ id: a.id, name: a.name, kind: "command", command: a.command });
  const current = a.where === "current";
  return api.runAction({
    id: a.id,
    name: a.name,
    prompt: a.prompt,
    session: current ? session : "",
    ...(!current && { agent: a.agent, exec: !!a.exec, model: a.model, effort: a.effort, mode: a.mode, temporary: a.temporary, close: a.close }),
  });
}

// useRunning follows the command actions under way, by id, while the list is
// open, with the time it was when they were last looked at, and those whose
// output dv keeps.
export function useRunning(off = false) {
  const [state, setState] = useState({ running: {}, ran: new Set(), at: Date.now() });
  const look = useCallback(
    () =>
      api.actionsRunning().then(
        (d) => setState({ running: Object.fromEntries(d.running.map((r) => [r.id, r])), ran: new Set(d.ran), at: Date.now() }),
        () => {},
      ),
    [],
  );
  useEffect(() => {
    if (off) return;
    look();
    const t = setInterval(look, 1000);
    return () => clearInterval(t);
  }, [look, off]);
  return { ...state, look };
}

// The last few run from the list head it until something is typed, so Enter
// alone runs the last one again. Each folder keeps its own, and the hub too.
const RECENT_ACTIONS = 3;
const RECENT_PREF = boot.page === "hub" ? ["user", "hubRecentActions"] : ["repo", "recentActions"];
export const actionKey = (a) => `${a.scope || "dv"}:${a.id}`;

export function useRecentActions() {
  const [keys, setKeys] = usePref(...RECENT_PREF, NONE);
  const used = (a) => setKeys((k) => [actionKey(a), ...k.filter((x) => x !== actionKey(a))].slice(0, RECENT_ACTIONS));
  return [keys, used];
}

// pickRecent is list's recent ones, latest first, that can run now; one that
// can't stays in its own group, where it says why.
export function pickRecent(list, keys, ok) {
  const by = new Map(list.map((a) => [actionKey(a), a]));
  return keys.map((k) => by.get(k)).filter((a) => a && ok(a));
}

export function elapsed(from, at) {
  const s = Math.max(0, Math.round((at - Date.parse(from)) / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

// ready is whether a can run now: one for the current session needs one.
export const ready = (a, session) => a.kind === "command" || a.builtin || a.run || a.where !== "current" || !!session;

// ActionsPalette is Alt+A: the actions, found by name, run with Enter. One for
// the current session waits for there to be one; Enter on a command running
// stops it. A command that has run offers its output. A phone has ActionsSheet.
// The hub has only its own, extra, having no folder to run the rest in.
export function ActionsPalette({ meta, session, extra = NONE, hub = false, onRun, onEdit, onOutput, onClose }) {
  const { all: kept } = useActions();
  const all = hub ? NONE : kept;
  const info = useAgentChoices(hub);
  const { running, ran, at, look } = useRunning(hub);
  const [recentKeys, used] = useRecentActions();
  const [q, setQ] = useState("");
  const term = q.trim().toLowerCase();
  const found = [...all, ...(hub ? NONE : builtIns(meta)), ...extra].filter((a) => a.name.toLowerCase().includes(term));
  const canRun = (a) => ready(a, session);
  const recent = term ? NONE : pickRecent(found, recentKeys, canRun);
  const shown = [...recent, ...found.filter((a) => !recent.includes(a))];
  const rows = hub ? shown : [...shown, EDIT];
  const stop = (a) => api.stopAction(a.id).then(look, () => {});
  const pick = (row) => (row === EDIT ? onEdit() : running[row.id] ? stop(row) : canRun(row) && (used(row), onRun(row)));
  const { sel, setSel, onKey, listRef } = usePaletteNav(rows.length, (i) => pick(rows[i]));
  const note = (a) => {
    if (running[a.id]) return `Running for ${elapsed(running[a.id].started, at)} · Enter stops it`;
    return canRun(a) ? describe(a, info) : "Open a session in the Agent view first";
  };
  // Headed by where each comes from, once there is more than one place.
  const groupAt = (i) => (i < recent.length ? "recent" : groupOf(shown[i]));
  const headed = new Set(shown.map((_, i) => groupAt(i))).size > 1;
  return (
    <Modal onClose={onClose} className="palette actions">
      <div className="palette-input">
        <IconBolt size={15} />
        <input
          autoFocus
          value={q}
          placeholder="Run an action..."
          onChange={(e) => {
            setQ(e.target.value);
            setSel(0);
          }}
          onKeyDown={onKey}
        />
      </div>
      <div className="palette-list" ref={listRef}>
        {shown.map((a, i) => (
          <Fragment key={(a.scope || "") + a.id}>
            {headed && (i === 0 || groupAt(i) !== groupAt(i - 1)) && <div className="menu-label action-group">{GROUPS[groupAt(i)]}</div>}
          <div className="action-line">
            <button
              className={cx("palette-row", "action-row", i === sel && "on", !canRun(a) && "unready", running[a.id] && "running")}
              onMouseMove={() => setSel(i)}
              onClick={() => pick(a)}
              title={a.kind === "command" ? a.command : a.prompt}
            >
              <span className="action-kind">
                <ActionIcon a={a} />
              </span>
              <span className="sym">{a.name}</span>
              <span className="dim">{note(a)}</span>
              {a.keys && (
                <>
                  <span className="spacer" />
                  <kbd>{a.keys}</kbd>
                </>
              )}
            </button>
            {ran.has(a.id) && (
              <button className="ghost action-output" onMouseMove={() => setSel(i)} onClick={() => onOutput(a.id)}>
                Output
              </button>
            )}
          </div>
          </Fragment>
        ))}
        {shown.length === 0 && <div className="empty">{all.length || hub ? "No actions match." : "No actions yet: a prompt or a command you keep here, to run in a click."}</div>}
        {!hub && (
          <button className={cx("palette-row", "action-row", "action-edit", sel === shown.length && "on")} onMouseMove={() => setSel(shown.length)} onClick={onEdit}>
            <span className="action-kind">{all.length ? <IconEdit size={13} /> : <IconPlus size={13} />}</span>
            <span className="dim">{all.length ? "Edit actions…" : "Add an action…"}</span>
          </button>
        )}
      </div>
      <div className="palette-foot">
        <span>
          <kbd>↑</kbd> <kbd>↓</kbd> to pick, <kbd>Enter</kbd> to run{Object.keys(running).length ? " or stop" : ""}
        </span>
      </div>
    </Modal>
  );
}

// dv's own by id, or its start, as the phone's sheet has them.
const OWN_ICONS = {
  "new-session": IconNewSession, "new-worktree": IconBranch, "finish-worktree": IconCheck, commits: IconBranch, "new-task": IconTemporary, "close-task": IconX,
  comments: IconComment, notes: IconFile, pad: IconPad, ask: IconAsk, "new-note": IconPlus, scope: IconSplit,
  pr: IconOpenOut, "review-pr": IconEye, branch: IconBranch, settings: IconSettings, restart: IconRefresh,
  hub: IconBack, "add-folder": IconPlus, clone: IconBranch, pull: IconArrowDown, main: IconArrowDown, monitor: IconGauge, keys: IconKeyboard,
};

function ActionIcon({ a }) {
  if (a.kind === "command") return <IconShell size={14} />;
  if (a.kind === "prompt") return <AgentIcon agent={a.agent} size={13} />;
  const Own = OWN_ICONS[a.id] || OWN_ICONS[a.id.split("-")[0]] || IconBolt;
  return <Own size={13} />;
}

const groupOf = (a) => (a.scope === "repo" || a.scope === "user" ? a.scope : "dv");
const GROUPS = { recent: "Recent", repo: "This repository", user: "Every repository", dv: "Built in" };

// shownOutput is output as a terminal would leave it: colours dropped, and a
// line written over with \r, as progress is, only as it ended.
const shownOutput = (text) =>
  text
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .split("\n")
    .map((l) => l.replace(/\r+$/, "").split("\r").pop())
    .join("\n");

// CommandOutput is what an action's command printed in its latest run, as
// much as dv keeps, followed while it runs. It stays at the foot as lines
// come, unless scrolled up from it.
export function CommandOutput({ id, onClose }) {
  const [run, setRun] = useState(null);
  const [error, setError] = useState("");
  const ref = useRef(null);
  const atEnd = useRef(true);
  useEffect(() => {
    let live = true;
    let timer;
    const look = () =>
      api.actionOutput(id).then(
        (r) => {
          if (!live) return;
          setRun(r);
          if (r.running) timer = setTimeout(look, 1000);
        },
        (e) => live && setError(e.message),
      );
    look();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [id]);
  const text = useMemo(() => shownOutput(run?.output || ""), [run?.output]);
  useLayoutEffect(() => {
    if (atEnd.current && ref.current) ref.current.scrollTop = ref.current.scrollHeight;
  }, [text]);
  return (
    <Modal onClose={onClose} wide centred className="viewer">
      <div className="viewer-head">
        <span className="path command-output-title">{run?.title || "Output"}</span>
        {run && (
          <span className="dim command-output-of" title={run.command}>
            {run.command.split("\n")[0]}
          </span>
        )}
        <span className="spacer" />
        {run?.running && (
          <button className="ghost" onClick={() => api.stopAction(id).catch(() => {})}>
            Stop
          </button>
        )}
        <button className="ghost" onClick={onClose}>
          <IconX size={13} />
        </button>
      </div>
      {error ? (
        <div className="empty error">{error}</div>
      ) : (
        <pre
          ref={ref}
          className="command-output"
          onScroll={(e) => {
            const el = e.currentTarget;
            atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
          }}
        >
          {run?.cut && <span className="dim">{"Only the last megabyte is kept.\n"}</span>}
          {text || (run && !run.running && <span className="dim">It printed nothing.</span>)}
        </pre>
      )}
    </Modal>
  );
}

// modeFor is the mode a start keeps on moving to agent: one it has no way to
// do becomes the most careful it has.
const modeFor = (agent, mode) => (modesFor(agent).some(([id]) => id === mode) ? mode : agent === "codex" ? "" : "default");

// The Ask panel's conversation starts as Settings say, not as the last pick:
// Ask before edits, so a question cannot change the code under review.
const ASK_START = { agent: "", model: "", effort: "", mode: "default" };
export const ASK_PROMPTS = [
  "Explain this",
  "What does this change do?",
  "Why might this have changed?",
  "Any bugs or risks here?",
  "Where is this used?",
  "Is there a simpler way?",
];
const NO_ASK = {};

// useAskSettings is { agent, model, effort, mode, prompts }, and its setter.
export function useAskSettings() {
  const [ask, setAsk] = usePref("user", "ask", NO_ASK);
  // agent is kept from when Ask could run Codex, which it no longer does.
  return [useMemo(() => ({ ...ASK_START, prompts: ASK_PROMPTS, ...ask, agent: "" }), [ask]), setAsk];
}

// AskSettings is Settings' Ask tab.
export function AskSettings() {
  const [ask, setAsk] = useAskSettings();
  const info = useAgentChoices();
  const [adding, setAdding] = useState("");
  const edit = (patch) => setAsk((a) => ({ ...a, ...patch }));
  const choices = useModelMenu(modelsFor(ask, info), ask.model);
  const model = choices.find((m) => m.id === ask.model);
  const setPrompts = (prompts) => edit({ prompts: prompts.map((p) => p.trim()).filter(Boolean) });
  const add = () => {
    if (adding.trim()) setPrompts([...ask.prompts, adding]);
    setAdding("");
  };
  const usual = JSON.stringify(ask.prompts) === JSON.stringify(ASK_PROMPTS);
  return (
    <>
      <div className="settings-note">
        Ask answers questions about the code you are reading, beside it or over it, without leaving it: pick lines or a file and use <IconAsk size={11} />{" "}
        beside Send. New questions join the same conversation, which stays out of the session list, and each repository keeps its own until you start a new one.
      </div>
      <div className="settings-row">
        <div className="settings-text">
          <div>Model</div>
        </div>
        <ModelPicker
          className=""
          label={model?.label || ask.model || "Default"}
          models={choices}
          model={ask.model}
          efforts={model?.efforts}
          effort={ask.effort}
          usual
          onPick={(p) => edit("model" in p ? { model: p.model, effort: "" } : p)}
        />
      </div>
      <Setting label="Mode" note="Ask before edits keeps a question from changing the code you are reviewing." value={ask.mode} onPick={(mode) => edit({ mode })} choices={modesFor(ask.agent)} />
      <Setting
        label="Opens"
        note="Where the Ask button and a question from the code bring it up. Alt+K always opens the dialog, and either one moves to the other from its corner."
        value={!!ask.dialog}
        onPick={(dialog) => edit({ dialog: dialog || undefined })}
        choices={[
          [false, "Beside the page"],
          [true, "In a dialog"],
        ]}
      />
      <div className="settings-row">
        <div className="settings-text">
          <div>Prompts</div>
          <div className="settings-note">Offered over the Ask box. One click asks it, with whatever is in the box.</div>
        </div>
        {!usual && (
          <button className="mini" onClick={() => setPrompts(ASK_PROMPTS)}>
            Reset
          </button>
        )}
      </div>
      <div className="ask-prompt-list">
        {ask.prompts.map((p, i) => (
          <div key={p + i} className="ask-prompt-row">
            <input
              defaultValue={p}
              onBlur={(e) => e.target.value !== p && setPrompts(ask.prompts.with(i, e.target.value))}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (e.key === "Enter") e.target.blur();
              }}
            />
            <button className="ghost" title="Remove this prompt" onClick={() => setPrompts(ask.prompts.filter((_, j) => j !== i))}>
              <IconX size={12} />
            </button>
          </div>
        ))}
        <div className="ask-prompt-row">
          <input
            value={adding}
            placeholder="Add a prompt"
            onChange={(e) => setAdding(e.target.value)}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === "Enter") add();
            }}
          />
          <button className="ghost" title="Add it" disabled={!adding.trim()} onClick={add}>
            <IconPlus size={12} />
          </button>
        </div>
      </div>
    </>
  );
}

// ActionsSettings is Settings' Actions tab: the list, and the form for one.
export function ActionsSettings() {
  const { all, set } = useActions();
  const info = useAgentChoices();
  const [editing, setEditing] = useState(null); // the action as it was, BLANK for a new one
  const save = (a) => {
    const { scope, ...kept } = a;
    const was = editing.scope;
    set[scope]((list) => {
      const i = list.findIndex((x) => x.id === kept.id);
      return i >= 0 ? list.with(i, kept) : [...list, kept];
    });
    if (was && was !== scope) set[was]((list) => list.filter((x) => x.id !== kept.id));
    setEditing(null);
  };
  const remove = (a) => confirm(`Delete the action ${a.name}?`) && set[a.scope]((list) => list.filter((x) => x.id !== a.id));

  if (editing) return <ActionForm action={editing} info={info} onSave={save} onCancel={() => setEditing(null)} />;
  return (
    <>
      <div className="settings-note">
        A prompt or a command you keep to run in a click, from <IconBolt size={11} /> at the top or Alt+A, in any mode. A prompt goes to the
        session open in the Agent view, or to a new one set up as it says; a command runs in this folder. You are told when it is done.
      </div>
      {all.map((a) => (
        <div key={a.scope + a.id} className="settings-row">
          <div className="settings-text">
            <div>{a.name}</div>
            <div className="settings-note">
              {describe(a, info)} · {a.scope === "repo" ? "this repo" : "every repo"}
            </div>
          </div>
          <span className="settings-actions">
            <button className="mini" onClick={() => setEditing(a)}>
              Edit
            </button>
            <button className="mini" onClick={() => remove(a)}>
              Delete
            </button>
          </span>
        </div>
      ))}
      <div>
        <button className="mini" onClick={() => setEditing(BLANK)}>
          <IconPlus size={12} /> New action
        </button>
      </div>
    </>
  );
}

function ActionForm({ action, info, onSave, onCancel }) {
  const [a, setA] = useState(() => ({ ...BLANK, id: newID(), ...action }));
  const edit = (patch) => setA((x) => ({ ...x, ...patch }));
  const models = modelsFor(a, info);
  const menu = useModelMenu(models, a.model);
  // Codex's own list, for codex exec, isn't the picker's to arrange.
  const codex = a.agent === "codex";
  const choices = codex ? models : menu;
  const model = choices.find((m) => m.id === a.model);
  const command = a.kind === "command";
  const every = repeats(a) && a.every > 0 ? a.every : 0;
  const folders = useFolders();
  const folder = a.folder || folders?.here;
  const ok = a.name.trim() && (command ? a.command : a.prompt).trim() && !(every && a.scope === "user" && !folder);
  const save = () =>
    ok &&
    onSave({
      ...a,
      name: a.name.trim(),
      prompt: a.prompt.trim(),
      command: a.command.trim(),
      modelLabel: a.modelLabel || (a.model && model?.label) || "",
      every: every || undefined,
      folder: every && a.scope === "user" ? folder : undefined,
    });
  const onKey = (e) => {
    e.stopPropagation();
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) save();
  };
  return (
    <>
      <label className="hub-field">
        <span>Name</span>
        <input autoFocus value={a.name} placeholder={command ? "Run the tests" : "Post review"} onChange={(e) => edit({ name: e.target.value })} onKeyDown={onKey} />
      </label>
      <Setting label="Does" value={a.kind} onPick={(kind) => edit({ kind })} choices={[["prompt", "Sends a prompt"], ["command", "Runs a command"]]} />
      {command ? (
        <label className="hub-field">
          <span>Command</span>
          <span className="settings-note">
            Runs in this folder with sh, which stops at the first command that fails. <code>$DV_REPO</code> is the repository,{" "}
            <code>$DV_WORKTREE</code> this folder and <code>$DV_BRANCH</code> its branch. You are told how it ended, with the last of its output; Output there shows all of it, as it runs too.
          </span>
          <textarea rows={5} value={a.command} placeholder="npm test" spellCheck={false} onChange={(e) => edit({ command: e.target.value })} onKeyDown={onKey} />
        </label>
      ) : (
        <label className="hub-field">
          <span>Prompt</span>
          <textarea
            rows={6}
            value={a.prompt}
            placeholder="Post the open comments in .dv/comments.json as a review on this branch's pull request, with gh."
            onChange={(e) => edit({ prompt: e.target.value })}
            onKeyDown={onKey}
          />
        </label>
      )}
      <Setting label="Kept for" value={a.scope} onPick={(scope) => edit({ scope })} choices={[["repo", "This repo"], ["user", "Every repo"]]} />
      {!command && (
        <Setting
          label="Runs in"
          note={a.where === "current" ? "The session open in the Agent view, or last open there." : ""}
          value={a.where}
          onPick={(where) => edit({ where })}
          choices={[["new", "A new session"], ["current", "The current session"]]}
        />
      )}
      {!command && a.where === "current" && (
        <Setting
          label="The prompt"
          note={a.draft ? "Added to what is already typed there, to edit before you send it." : ""}
          value={!!a.draft}
          onPick={(draft) => edit({ draft })}
          choices={[[false, "Is sent"], [true, "Goes in the message box"]]}
        />
      )}
      {!command && a.where === "new" && (
        <>
          {info?.codex && (
            <Setting
              label="Runs with"
              value={a.agent}
              onPick={(agent) => edit({ agent, model: "", effort: "", modelLabel: "", mode: modeFor(agent, a.mode) })}
              choices={[["", "Claude Code"], ["codex", "Codex CLI"]]}
            />
          )}
          {a.agent === "codex" && (
            <Setting
              label="Shown in"
              note={
                a.exec
                  ? "codex exec, out of sight: its output shows under Actions, and a notice says when it is done."
                  : "Codex itself, in a new terminal you can reply in. A notice brings each reply it finishes; it asks no approvals, so the sandbox is what holds it."
              }
              value={!!a.exec}
              onPick={(exec) => edit({ exec })}
              choices={[[false, "A terminal"], [true, "Actions' output"]]}
            />
          )}
          <div className="settings-row">
            <div className="settings-text">
              <div>Model</div>
            </div>
            <ModelPicker
              className=""
              label={model?.label || a.model || "Default"}
              models={choices}
              model={a.model}
              efforts={model?.efforts}
              effort={a.effort}
              usual
              fixed={codex}
              onPick={(p) => edit("model" in p ? { model: p.model, effort: "", modelLabel: choices.find((m) => m.id === p.model)?.label || "" } : p)}
            />
          </div>
          <Setting label={a.agent === "codex" ? "Sandbox" : "Mode"} value={a.mode} onPick={(mode) => edit({ mode })} choices={modesFor(a.agent)} />
          {a.agent !== "codex" && (
            <>
              <Setting label="Temporary" note="Once closed, it leaves the session list." value={a.temporary} onPick={(temporary) => edit({ temporary })} choices={OFF_ON} />
              <Setting
                label="When it is done"
                note="Closing stops the session. One that ends on an error, or that you interrupt, is left open."
                value={a.close}
                onPick={(close) => edit({ close })}
                choices={[[false, "Keep it"], [true, "Close it"]]}
              />
            </>
          )}
        </>
      )}
      {repeats(a) && (
        <div className="settings-row">
          <div className="settings-text">
            <div>On its own</div>
            <div className="settings-note">
              {every
                ? "While dv is open. One missed while it wasn't runs once when it is, and it waits while its last run is still going."
                : "Runs only when you run it."}
            </div>
          </div>
          <Picker
            label={every ? everyText(every).replace(/^e/, "E") : "Off"}
            choices={[0, ...EVERY, ...(every && !EVERY.includes(every) ? [every] : [])].map((m) => ({ id: m, label: m ? everyText(m).replace(/^e/, "E") : "Off" }))}
            value={every}
            onPick={(v) => edit({ every: v || undefined })}
          />
        </div>
      )}
      {every > 0 && a.scope === "user" && (
        <div className="settings-row">
          <div className="settings-text">
            <div>In the folder</div>
            <div className="settings-note">Kept for every repo, it runs once, here.</div>
          </div>
          <Picker
            label={folders?.list.find((f) => f.path === folder)?.name || folder || "Pick one"}
            choices={(folders?.list || []).map((f) => ({ id: f.path, label: f.name, description: f.place }))}
            value={folder || ""}
            onPick={(folder) => edit({ folder })}
          />
        </div>
      )}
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

const newID = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
