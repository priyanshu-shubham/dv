import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "./api.js";
import { boot } from "./boot.js";
import { IconBack, IconCheck, IconChevron, IconPlugin, IconRefresh } from "./icons.jsx";
import { renderMarkdown } from "./markdown.js";
import { say } from "./Notices.jsx";
import { Setting, Switch } from "./Overlays.jsx";
import { usePref } from "./prefs.js";
import { copyText, cx } from "./util.js";

// A plugin is a page of the user's, drawn in a frame with an origin of its
// own (Sandbox, as dv also sends it in a header), so dv's API is out of its
// reach. It asks this page instead, over postMessage, and this page does what
// the plugin was granted when it was turned on.
const SANDBOX = "allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads";

const inHub = boot.page === "hub" || !!boot.base;
// The folder this page is, by slug ("" for a lone dv's); null on the hub's own page.
const hereSlug = boot.page === "hub" ? null : boot.base.replace(/^\//, "");
const enc = encodeURIComponent;
const pageOf = (slug) => (inHub ? `/${slug}/` : "/");
const baseOf = (slug) => (inHub ? `/${slug}` : "");
// A plugin starts sessions that ask as much as the user's default, as an agent may.
const PLUGIN_MODES = ["", "default", "plan"];

export function usePlugins() {
  const [data, setData] = useState(null);
  const [states, setStates] = usePref("user", "plugins", {});
  const load = useCallback(() => api.plugins().then(setData, (e) => setData({ error: e.message, plugins: [] })), []);
  useEffect(() => {
    load();
  }, [load]);
  const setState = useCallback(
    (id, patch) => setStates((all) => ({ ...all, [id]: { ...all?.[id], ...(typeof patch === "function" ? patch(all?.[id] || {}) : patch) } })),
    [setStates],
  );
  const on = useMemo(() => (data?.plugins || []).filter((p) => !p.error && states?.[p.id]?.on), [data, states]);
  return { data, states: states || {}, setState, on, reload: load };
}

// pluginsFor are the plugins that show in place: where the user put each in
// Settings, else where its manifest says.
export const pluginsFor = (plugins, place, states) => plugins.filter((p) => (states?.[p.id]?.places || p.places)?.includes(place));

// HOME is a plugin's own folder, kept by dv for actions that need no
// repository, which the hub serves at /~<id>/ (plugin.Home on the server).
const HOME = "*";
const homeOf = (plugin) => ({ slug: `~${plugin.id}`, name: `${plugin.name}'s own folder`, path: HOME, place: "", worktreeOf: "", task: false });
// runsIn is where action a runs, as the user set it: its own pick, else the plugin's.
const runsIn = (state, a) => state?.actions?.[a.id]?.folder || state?.folder || "";

// PluginIcon is the plugin's own SVG, drawn in the text's colour as dv's marks are.
export function PluginIcon({ plugin, size = 14 }) {
  if (!plugin.icon) return <IconPlugin size={size} />;
  const url = `url("${boot.base}/plugins/${enc(plugin.id)}/${plugin.icon.split("/").map(enc).join("/")}")`;
  return <span className="plugin-icon" style={{ width: size, height: size, maskImage: url, WebkitMaskImage: url }} aria-hidden="true" />;
}

// The tokens a plugin's page is drawn with, as dv's are now.
const TOKENS = [
  "bg", "bg-panel", "bg-bar", "bg-shell", "bg-raised", "bg-hover", "bg-active", "bg-input", "backdrop",
  "border", "border-soft", "border-strong", "card-lip", "card-shadow", "shadow-modal",
  "fg", "fg-2", "fg-3", "fg-4", "accent", "accent-fill", "accent-fg", "accent-soft", "ring", "field-ring",
  "add", "del", "mod", "merged", "add-bg", "del-bg", "mod-bg", "add-soft", "mark", "scroll", "scroll-hover",
  "font-ui", "font-mono", "fs-tag", "fs-xs", "fs-sm", "fs-md", "fs-lg", "fs-xl",
  "r-sm", "r-md", "r-lg", "r-xl", "r-pill", "ctl-h", "ctl-h-sm", "row-h", "bar-h", "code-fs", "space",
];

const unquote = (s) => s.trim().replace(/^["']|["']$/g, "");

function currentLook() {
  const root = document.documentElement;
  const cs = getComputedStyle(root);
  const vars = {};
  for (const t of TOKENS) {
    const v = cs.getPropertyValue("--" + t).trim();
    if (v) vars["--" + t] = v;
  }
  return { vars, theme: root.dataset.theme || "dark", motion: root.dataset.motion || "", fonts: fontFaces(vars) };
}

// fontFaces are the @font-face rules of the fonts in use, with absolute URLs,
// for the frame to load the same faces.
function fontFaces(vars) {
  const families = new Set([vars["--font-ui"], vars["--font-mono"]].join(",").split(",").map(unquote));
  const out = [];
  for (const sheet of document.styleSheets) {
    let rules;
    try {
      rules = sheet.cssRules;
    } catch {
      continue;
    }
    for (const r of rules) {
      if (!(r instanceof CSSFontFaceRule) || !families.has(unquote(r.style.getPropertyValue("font-family")))) continue;
      out.push(r.cssText.replace(/url\((["']?)([^"')]+)\1\)/g, (_, q, u) => `url("${new URL(u, sheet.href || location.href).href}")`));
    }
  }
  return out;
}

function settingsOf(plugin, state) {
  const values = {};
  for (const s of plugin.settings || []) values[s.key] = state?.settings?.[s.key] ?? s.default ?? (s.type === "toggle" ? false : "");
  return { ...state?.settings, ...values };
}

async function listFolders() {
  if (inHub) {
    const d = await api.hubFolders();
    return (d.folders || []).map((f) => ({ slug: f.slug, name: f.name, path: f.path, place: f.place, worktreeOf: f.worktreeOf || "", task: !!f.task }));
  }
  const m = await api.meta();
  return [{ slug: "", name: m.root.split(/[\\/]/).pop(), path: m.root, place: m.place, worktreeOf: m.repoRoot !== m.root ? m.repoRoot : "", task: false }];
}

const go = (url, newTab) => (newTab ? window.open(url, "_blank", "noopener") : location.assign(url));

// PluginFrame is a plugin's page and the bridge it calls dv through.
export function PluginFrame({ plugin, state, setState, active, onOpenSession }) {
  const ref = useRef(null);
  const live = useRef({});
  live.current = { plugin, state, setState, onOpenSession };
  const src = `${boot.base}/plugins/${enc(plugin.id)}/${plugin.entry.split("/").map(enc).join("/")}`;

  useEffect(() => {
    const post = (m) => ref.current?.contentWindow?.postMessage({ dv: 1, ...m }, "*");
    let watching = null;
    const watch = () => {
      if (watching) return;
      watching = new AbortController();
      const { signal } = watching;
      (async () => {
        let after = -1;
        while (!signal.aborted) {
          try {
            const d = await api.call(boot.base, `/api/plugins/${enc(plugin.id)}/changes?after=${after}`, { signal, retry: false });
            if (after !== -1 && d.changes !== after) post({ event: "change", data: { changes: d.changes } });
            after = d.changes;
          } catch {
            if (signal.aborted) return;
            await new Promise((r) => setTimeout(r, 3000));
          }
        }
      })();
    };
    const onMessage = async (e) => {
      if (!ref.current || e.source !== ref.current.contentWindow || e.data?.dv !== 1 || !e.data.method) return;
      const { id, method, params } = e.data;
      try {
        const result = await bridge(method, params || {}, { ...live.current, watch, post });
        post({ id, result: result ?? null });
      } catch (err) {
        post({ id, error: err?.message || String(err) });
      }
    };
    addEventListener("message", onMessage);
    // Settings → Appearance changes attributes and styles on <html>.
    let frame = 0;
    const mo = new MutationObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => post({ event: "look", data: currentLook() }));
    });
    mo.observe(document.documentElement, { attributes: true });
    return () => {
      removeEventListener("message", onMessage);
      mo.disconnect();
      cancelAnimationFrame(frame);
      watching?.abort();
    };
  }, [plugin.id]);

  const settingsKey = JSON.stringify(settingsOf(plugin, state));
  useEffect(() => {
    ref.current?.contentWindow?.postMessage({ dv: 1, event: "settings", data: JSON.parse(settingsKey) }, "*");
  }, [settingsKey]);

  return <iframe ref={ref} className="plugin-frame" title={plugin.name} src={src} sandbox={SANDBOX} hidden={!active} allow="clipboard-write" />;
}

async function bridge(method, p, { plugin, state, setState, onOpenSession, watch, post }) {
  const need = (perm) => {
    if (!plugin.permissions?.includes(perm)) throw new Error(`${plugin.name} does not ask for "${perm}" in its plugin.json`);
    if (!state?.granted?.includes(perm)) throw new Error(`${plugin.name} was not granted "${perm}": turn it off and on again in Settings → Plugins`);
  };
  const folder = async (want) => {
    if (want === HOME) {
      if (!inHub) throw new Error(`${plugin.name}'s own folder is the hub's; this dv serves one folder`);
      return homeOf(plugin);
    }
    const all = await listFolders();
    if (!want) {
      const here = hereSlug !== null && all.find((f) => f.slug === hereSlug);
      if (here) return here;
      throw new Error("name a folder, by its slug or path: dv.folders() lists them");
    }
    const f = all.find((f) => [f.slug, f.path, f.place, f.name].includes(want));
    if (!f) throw new Error(`${want} is not one of dv's folders`);
    return f;
  };
  const data = (c, key) => `/api/plugins/${enc(plugin.id)}/data/${enc(c)}${key == null ? "" : "/" + enc(key)}`;
  const at = boot.base;
  const json = (method, body) => ({ method, body: JSON.stringify(body) });
  const openSession = (f, session, newTab) => {
    if (!newTab && f.slug === hereSlug && onOpenSession) return onOpenSession(session);
    go(`${pageOf(f.slug)}?session=${enc(session)}`, newTab);
  };

  switch (method) {
    case "hello":
      return {
        plugin: { id: plugin.id, name: plugin.name, version: plugin.version || "" },
        place: hereSlug === null ? "hub" : "folder",
        folder: hereSlug === null ? null : await folder().catch(() => null),
        hub: inHub,
        granted: state?.granted || [],
        settings: settingsOf(plugin, state),
        look: currentLook(),
      };

    case "data.list": {
      const q = new URLSearchParams();
      if (p.where) q.set("where", JSON.stringify(p.where));
      if (p.order) q.set("order", p.order);
      if (p.desc) q.set("desc", "1");
      if (p.limit) q.set("limit", String(p.limit));
      return (await api.call(at, `${data(p.collection)}?${q}`)).items;
    }
    case "data.get":
      return (await api.call(at, `${data(p.collection, p.key)}?missing`))?.value ?? null;
    case "data.put":
      return (await api.call(at, data(p.collection, p.key), json("PUT", p.value))).value;
    case "data.patch":
      return (await api.call(at, data(p.collection, p.key), json("PATCH", p.value))).value;
    case "data.delete":
      await api.call(at, data(p.collection, p.key ?? null), { method: "DELETE" });
      return null;
    case "data.write":
      return api.call(at, data(p.collection), json("POST", { items: p.items, merge: !!p.merge, replace: !!p.replace }));
    case "data.watch":
      watch();
      return null;

    case "folders":
      return listFolders();

    case "settings.get":
      return settingsOf(plugin, state);
    case "settings.set": {
      if (typeof p.key !== "string" || !p.key) throw new Error("settings.set takes a key and a value");
      setState(plugin.id, (s) => ({ settings: { ...s.settings, [p.key]: p.value } }));
      post({ event: "settings", data: { ...settingsOf(plugin, state), [p.key]: p.value } });
      return null;
    }

    case "actions.run": {
      const a = plugin.actions?.find((a) => a.id === p.action);
      if (!a) throw new Error(`${plugin.name} has no action "${p.action}" in its plugin.json`);
      const picked = p.folder || runsIn(state, a);
      if (!picked && hereSlug === null) throw new Error(`Pick where ${plugin.name} runs, in Settings → Plugins`);
      const f = await folder(picked);
      const d = await api.call(baseOf(f.slug), `/api/plugins/${enc(plugin.id)}/actions/${enc(a.id)}/run`, json("POST", { input: p.input ?? null }));
      if (d.command) return { command: true, folder: f.slug };
      if (p.open) openSession(f, d.session, p.newTab);
      return { session: d.session, folder: f.slug };
    }

    case "sessions.start": {
      need("sessions");
      if (!p.prompt?.trim()) throw new Error("sessions.start takes a prompt");
      if (!PLUGIN_MODES.includes(p.mode || "")) throw new Error(`a plugin starts sessions in the default or plan mode, not "${p.mode}"`);
      const f = await folder(p.folder);
      const d = await api.call(
        baseOf(f.slug),
        "/api/actions/run",
        json("POST", { name: p.title || plugin.name, prompt: p.prompt, session: "", model: p.model || "", effort: p.effort || "", mode: p.mode || "", temporary: !!p.temporary }),
      );
      if (p.open) openSession(f, d.session, p.newTab);
      return { session: d.session, folder: f.slug };
    }
    case "sessions.list": {
      need("sessions");
      const f = await folder(p.folder);
      const d = await api.call(baseOf(f.slug), "/api/agent/sessions");
      return {
        sessions: (d.sessions || []).map((s) => ({ id: s.id, title: s.title, busy: !!s.busy, updated: s.updated || s.modified || "" })),
        models: (d.models || []).map((m) => ({ id: m.id, label: m.label, efforts: m.efforts })),
      };
    }
    case "sessions.send": {
      need("sessions");
      const f = await folder(p.folder);
      await api.call(baseOf(f.slug), `/api/agent/sessions/${enc(p.session)}/messages`, json("POST", { text: p.text }));
      return null;
    }
    case "sessions.reply": {
      need("sessions");
      const f = await folder(p.folder);
      return api.call(baseOf(f.slug), `/api/agent/sessions/${enc(p.session)}/reply?wait=${Number(p.wait) || 0}`);
    }
    case "sessions.open": {
      need("sessions");
      openSession(await folder(p.folder), p.session, p.newTab);
      return null;
    }

    case "tickets.file": {
      need("tickets");
      if (!p.title?.trim()) throw new Error("tickets.file takes a title");
      const f = await folder(p.folder);
      const d = await api.call(baseOf(f.slug), "/api/board", json("POST", { title: p.title, request: p.request || "", labels: p.labels || [], priority: p.priority || "" }));
      const t = d?.ticket || d;
      return { id: t?.id, folder: f.slug };
    }
    case "tickets.list": {
      need("tickets");
      const f = await folder(p.folder);
      const d = await api.call(baseOf(f.slug), "/api/board");
      return (d.tickets || []).map((t) => ({ id: t.id, title: t.title, stage: t.stage, labels: t.labels || [], priority: t.priority || "", archived: !!t.archived }));
    }
    case "tickets.open": {
      need("tickets");
      const f = await folder(p.folder);
      go(`${pageOf(f.slug)}?board=${enc(p.id || "1")}`, p.newTab);
      return null;
    }

    case "review.pr": {
      need("review");
      if (!p.pr) throw new Error("review.pr takes pr: a number, URL or branch");
      const f = await folder(p.folder);
      let slug = f.slug;
      let pr = null;
      if (inHub && p.space !== "here") ({ slug, pr } = await api.call("", `/api/hub/folders/${enc(f.slug)}/review`, json("POST", { pr: String(p.pr) })));
      if (p.open !== false) go(`${pageOf(slug)}?review=${enc(pr?.number || p.pr)}`, p.newTab);
      return { folder: slug, pr };
    }

    case "notify":
      if (!p.title) throw new Error("notify takes a title");
      await api.call(at, `/api/plugins/${enc(plugin.id)}/notify`, json("POST", { title: String(p.title), body: String(p.body ?? "") }));
      return null;
    case "toast":
      say(p.title || plugin.name, p.body || "");
      return null;
    case "open": {
      const u = new URL(p.url, location.href);
      if (!["http:", "https:", "mailto:"].includes(u.protocol)) throw new Error("open takes an http, https or mailto link");
      window.open(u.href, "_blank", "noopener");
      return null;
    }
    case "copy":
      await navigator.clipboard.writeText(String(p.text ?? ""));
      return null;
    case "markdown":
      // A picture by relative path is one of the plugin's files.
      return renderMarkdown(String(p.text ?? ""), "", (name) => `/plugin-files/${enc(plugin.id)}/${name.split("/").map(enc).join("/")}`).html;
  }
  throw new Error(`dv has no "${method}" for plugins`);
}

// PluginsView is the plugins of a place: the picked one's page, with every
// one opened so far kept, as the Agent view keeps its sessions.
export function PluginsView({ plugins, states, setState, picked, active, onOpenSession }) {
  const [opened, setOpened] = useState(() => new Set(picked ? [picked] : []));
  if (picked && !opened.has(picked)) setOpened(new Set([...opened, picked]));
  return (
    <div className="plugins-view" hidden={!active}>
      {plugins
        .filter((p) => opened.has(p.id))
        .map((p) => (
          <PluginFrame key={p.id} plugin={p} state={states[p.id]} setState={setState} active={p.id === picked} onOpenSession={onOpenSession} />
        ))}
      {!plugins.some((p) => p.id === picked) && <div className="empty">Pick a plugin.</div>}
    </div>
  );
}

// PluginList is the sidebar's list in the Plugins mode.
export function PluginList({ plugins, picked, onPick }) {
  return (
    <div className="session-list plugin-list">
      {plugins.map((p) => (
        <div key={p.id} className={cx("session-row", p.id === picked && "on")} onClick={() => onPick(p.id)}>
          <div className="session-row-head">
            <PluginIcon plugin={p} />
            <span className="name">{p.name}</span>
          </div>
          {p.description && <div className="plugin-row-note">{p.description}</div>}
        </div>
      ))}
    </div>
  );
}

// dv's permission modes, as the server names them.
const MODES = [
  ["default", "Ask before edits"],
  ["acceptEdits", "Accept edits"],
  ["plan", "Plan"],
  ["auto", "Auto"],
];

const describe = (perms, all) => perms.map((p) => `• ${all?.[p] || p}`).join("\n");

const every = (m) => (m === 0 ? "When asked" : m < 60 || m % 60 ? `Every ${m} min` : m === 60 ? "Every hour" : `Every ${m / 60} h`);

// needs is what a plugin turned on lacks before its actions can run, "" for nothing.
const needs = (p, st) => (p.actions?.length && !st.folder && hereSlug === null && !p.actions.every((a) => st.actions?.[a.id]?.folder) ? "Pick where it runs" : "");

// PluginsSettings is Settings → Plugins: the plugins installed, each turned
// on from its row, and opened onto a page of its own for the rest.
export function PluginsSettings() {
  const { data, states, setState, reload } = usePlugins();
  const [open, setOpen] = useState(null);
  if (!data) return null;
  const toggle = (p, on) => {
    const commands = (p.actions || []).filter((a) => a.command).map((a) => `• ${a.command}`);
    const asks = [
      p.permissions?.length && `It asks to:\n${describe(p.permissions, data.permissions)}`,
      commands.length && `Its actions run these commands in your folders:\n${commands.join("\n")}`,
    ].filter(Boolean);
    if (on && asks.length && !confirm(`Turn on ${p.name}?\n\n${asks.join("\n\n")}`)) return;
    setState(p.id, { on, granted: on ? p.permissions || [] : [] });
  };
  const shown = open && data.plugins.find((p) => p.id === open);
  if (shown) return <PluginPage p={shown} st={states[shown.id] || {}} setState={setState} permissions={data.permissions} toggle={toggle} onBack={() => setOpen(null)} />;
  const dir = data.dir || "~/.config/dv/plugins";
  const prompt = `Write me a dv plugin that <what you want it to do>. Read \`dv api GET /api/plugins/guide\` first, and the examples it names. Put it in ${dir}.`;
  return (
    <>
      <div className="settings-heading">Installed</div>
      {data.error && (
        <div className="settings-row">
          <div className="settings-text">
            <div className="settings-note prompt-error">{data.error}</div>
          </div>
        </div>
      )}
      {!data.plugins.length && !data.error && (
        <div className="settings-row">
          <div className="settings-text">
            <div>None yet</div>
            <div className="settings-note">A plugin you put in its folder shows here, to turn on.</div>
          </div>
        </div>
      )}
      {data.plugins.map((p) => {
        const st = states[p.id] || {};
        const missing = !p.error && st.on && needs(p, st);
        return (
          <div
            key={p.id}
            className="settings-row plugin-pick"
            role="button"
            tabIndex={0}
            onClick={() => setOpen(p.id)}
            onKeyDown={(e) => e.key === "Enter" && e.target === e.currentTarget && setOpen(p.id)}
          >
            <div className="settings-text">
              <div className="plugin-name">
                <PluginIcon plugin={p} />
                {p.name}
              </div>
              <div className={cx("settings-note", p.error ? "prompt-error" : missing && "plugin-needs")}>{p.error || missing || p.description}</div>
            </div>
            <span className="settings-actions" onClick={(e) => e.stopPropagation()}>
              {!p.error && <Switch on={!!st.on} label={`${p.name} on`} onChange={(on) => toggle(p, on)} />}
            </span>
            <IconChevron size={12} className="plugin-pick-go" />
          </div>
        );
      })}
      <div className="settings-heading">Your own</div>
      <div className="settings-row">
        <div className="settings-text">
          <div>Make a plugin</div>
          <div className="settings-note">
            Ask an agent for one: the prompt tells it where to learn how. Plugins live in <code>{dir}</code>.
          </div>
        </div>
        <span className="settings-actions">
          <button className="btn" onClick={() => copyText(prompt).then(() => say("Prompt copied", "Paste it to an agent, saying what the plugin is for"), (e) => say("Could not copy", e.message))}>
            Copy a prompt
          </button>
          <button className="btn" onClick={reload} title="Read the plugins folder again">
            Look again
          </button>
        </span>
      </div>
    </>
  );
}

// PluginPage is one plugin's settings: where it runs and shows, its own
// settings, its actions, and what it may do.
function PluginPage({ p, st, setState, permissions, toggle, onBack }) {
  const [folders, setFolders] = useState([]);
  useEffect(() => {
    listFolders().then(setFolders, () => {});
  }, []);
  const [running, setRunning] = useState("");
  const runNow = async (p, a) => {
    setRunning(p.id + a.id);
    try {
      const picked = runsIn(st, a);
      const target = picked === HOME ? homeOf(p) : folders.find((x) => (picked ? x.path === picked : x.slug === hereSlug));
      if (!target) throw new Error(`pick where ${p.name} runs`);
      await api.call(baseOf(target.slug), `/api/plugins/${enc(p.id)}/actions/${enc(a.id)}/run`, { method: "POST", body: "{}" });
      say(`${a.name} is running`, a.command ? `Its command, in ${target.name || target.place}` : `In a new session in ${target.name || target.place}`);
    } catch (e) {
      say(`Could not run ${a.name}`, e.message);
    } finally {
      setRunning("");
    }
  };
  const places = st.places || p.places || [];
  const shows = places.includes("hub") && places.includes("folder") ? "both" : places.includes("folder") ? "folder" : "hub";
  const agents = (p.actions || []).some((a) => !a.command);
  const commands = (p.actions || []).filter((a) => a.command);
  const where = st.folder === HOME ? "home" : st.folder ? "folder" : "";
  const whereNote = {
    home: "Its own folder, which dv keeps for it: for work that needs no repository, as reading mail.",
    folder: "Its sessions and commands start in this folder.",
    "": hereSlug !== null ? "This folder, from its page here. On the hub and on a schedule, it needs one picked." : "Pick one for its actions to run, on their own or from its page.",
  }[where];
  return (
    <>
      <div className="plugin-page-head">
        <button className="ghost back" onClick={onBack} title="Back to Plugins">
          <IconBack size={13} />
        </button>
        <PluginIcon plugin={p} size={16} />
        <span className="plugin-page-name">{p.name}</span>
        {p.version && <span className="dim">{p.version}</span>}
        <span className="spacer" />
        {!p.error && <Switch on={!!st.on} label={`${p.name} on`} onChange={(on) => toggle(p, on)} />}
      </div>
      {(p.error || p.description) && <p className={cx("settings-note plugin-page-about", p.error && "prompt-error")}>{p.error || p.description}</p>}

      {!p.error && st.on && (
        <>
          <div className="settings-heading">Where</div>
          {p.actions?.length > 0 && (
            <div className="settings-row">
              <div className="settings-text">
                <div>Runs in</div>
                <div className={cx("settings-note", !where && hereSlug === null && "plugin-needs")}>{whereNote}</div>
              </div>
              <span className="settings-actions">
                <select value={st.folder || ""} onChange={(e) => setState(p.id, { folder: e.target.value })} aria-label="Where its actions run">
                  <option value="">{hereSlug !== null ? "This folder" : "Pick one"}</option>
                  {inHub && <option value={HOME}>Its own folder</option>}
                  {folders.map((f) => (
                    <option key={f.path} value={f.path}>
                      {f.name || f.place}
                    </option>
                  ))}
                </select>
                {agents && (
                  <select value={st.mode || ""} onChange={(e) => setState(p.id, { mode: e.target.value })} aria-label="The permission mode of its sessions">
                    <option value="">Your default mode</option>
                    {MODES.map(([id, label]) => (
                      <option key={id} value={id}>
                        {label}
                      </option>
                    ))}
                  </select>
                )}
              </span>
            </div>
          )}
          {inHub && (
            <Setting
              label="Shows"
              note={{ hub: "Beside Folders, on the hub's top bar.", folder: "In each folder's Plugins mode.", both: "On the hub's top bar, and in each folder's Plugins mode." }[shows]}
              value={shows}
              onPick={(v) => setState(p.id, { places: v === "both" ? ["hub", "folder"] : [v] })}
              choices={[
                ["hub", "Hub"],
                ["folder", "Folders"],
                ["both", "Both"],
              ]}
            />
          )}

          {p.settings?.length > 0 && <div className="settings-heading">Settings</div>}
          {(p.settings || []).map((s) => (
            <PluginSetting key={s.key} s={s} value={settingsOf(p, st)[s.key]} folders={folders} onChange={(v) => setState(p.id, (x) => ({ settings: { ...x.settings, [s.key]: v } }))} />
          ))}

          {p.actions?.length > 0 && <div className="settings-heading">Actions</div>}
          {(p.actions || []).map((a) => {
            const as = st.actions?.[a.id] || {};
            const placed = runsIn(st, a);
            const kind = a.command ? <code>{a.command}</code> : a.model ? `A new session on ${a.model}` : "A new session";
            return (
              <div key={a.id} className="settings-row">
                <div className="settings-text">
                  <div>{a.name}</div>
                  <div className="settings-note plugin-kind">
                    {kind}
                    {a.input && " · run from its page, on an item"}
                  </div>
                </div>
                {!a.input && (
                  <span className="settings-actions">
                    <select
                      value={placed ? String(as.every ?? a.every ?? 0) : "0"}
                      disabled={!placed}
                      onChange={(e) => setState(p.id, (x) => ({ actions: { ...x.actions, [a.id]: { ...x.actions?.[a.id], every: Number(e.target.value) } } }))}
                      title={placed ? "How often it runs on its own" : "It runs on its own once it has somewhere to run"}
                      aria-label={`How often ${a.name} runs`}
                    >
                      {[...new Set([0, 5, 15, 30, 60, 180, 1440, a.every || 0])].sort((x, y) => x - y).map((m) => (
                        <option key={m} value={m}>
                          {every(m)}
                        </option>
                      ))}
                    </select>
                    <button className="btn" disabled={running === p.id + a.id} onClick={() => runNow(p, a)} title={a.command ? "Run its command now" : "Run it now, in a new session"}>
                      <IconRefresh size={13} />
                      <span className="btn-label">Run now</span>
                    </button>
                  </span>
                )}
              </div>
            );
          })}
        </>
      )}

      {!p.error && (
        <>
          <div className="settings-heading">Access</div>
          {(p.permissions || []).map((perm) => {
            const granted = st.on && st.granted?.includes(perm);
            return (
              <div key={perm} className="settings-row">
                <div className="settings-text">
                  <div>{permissions?.[perm] || perm}</div>
                </div>
                <span className="settings-actions">
                  {granted ? (
                    <span className="plugin-granted">
                      <IconCheck size={12} />
                      Granted
                    </span>
                  ) : st.on ? (
                    <button className="btn" onClick={() => setState(p.id, (x) => ({ granted: [...new Set([...(x.granted || []), perm])] }))}>
                      Grant
                    </button>
                  ) : (
                    <span className="dim">Asked for</span>
                  )}
                </span>
              </div>
            );
          })}
          {commands.length > 0 && (
            <div className="settings-row">
              <div className="settings-text">
                <div>Runs commands</div>
                <div className="settings-note plugin-kind">
                  {commands.map((a) => (
                    <code key={a.id}>{a.command}</code>
                  ))}
                </div>
              </div>
            </div>
          )}
          <div className="settings-row">
            <div className="settings-text">
              <div>Always</div>
              <div className="settings-note">Its own store of data, notices to you, links, and running its own actions.</div>
            </div>
          </div>
        </>
      )}
      <p className="settings-note plugin-page-foot">
        Its page and <code>plugin.json</code> are in <code>{p.dir}</code>.
      </p>
    </>
  );
}

// PluginSetting is one of a plugin's own settings, as a row of Settings; a
// long text takes the row's width under its name.
function PluginSetting({ s, value, folders, onChange }) {
  const [draft, setDraft] = useState(value ?? "");
  useEffect(() => setDraft(value ?? ""), [value]);
  const commit = () => draft !== (value ?? "") && onChange(s.type === "number" ? Number(draft) : draft);
  const label = s.label || s.key;
  let input;
  if (s.type === "toggle") input = <Switch on={!!value} label={label} onChange={onChange} />;
  else if (s.type === "select" || s.type === "folder")
    input = (
      <select value={value ?? ""} onChange={(e) => onChange(e.target.value)} aria-label={label}>
        <option value="">None</option>
        {(s.type === "folder" ? folders.map((f) => [f.path, f.name || f.place]) : (s.options || []).map((o) => [o, o])).map(([v, l]) => (
          <option key={v} value={v}>
            {l}
          </option>
        ))}
      </select>
    );
  else if (s.type === "textarea") input = <textarea rows={3} value={draft} onChange={(e) => setDraft(e.target.value)} onBlur={commit} aria-label={label} />;
  else
    input = (
      <input
        type={s.type === "number" ? "number" : "text"}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => e.key === "Enter" && commit()}
        aria-label={label}
      />
    );
  return (
    <div className={cx("settings-row", s.type === "textarea" && "plugin-wide")}>
      <div className="settings-text">
        <div>{label}</div>
        {s.note && <div className="settings-note">{s.note}</div>}
      </div>
      {s.type === "textarea" ? input : <span className="settings-actions">{input}</span>}
    </div>
  );
}
