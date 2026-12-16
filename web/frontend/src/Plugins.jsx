import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "./api.js";
import { boot } from "./boot.js";
import { IconPlugin, IconRefresh } from "./icons.jsx";
import { renderMarkdown } from "./markdown.js";
import { say } from "./Notices.jsx";
import { Switch } from "./Overlays.jsx";
import { usePref } from "./prefs.js";
import { cx } from "./util.js";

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

export const pluginsFor = (plugins, place) => plugins.filter((p) => p.places?.includes(place));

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
      const picked = p.folder || state?.actions?.[a.id]?.folder;
      if (!picked && hereSlug === null) throw new Error(`Pick a folder for ${a.name} to run in, in Settings → Plugins`);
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

// PluginsSettings is Settings → Plugins: what is installed, turned on with
// what it asks for granted, its settings, and its actions' folders and times.
export function PluginsSettings() {
  const { data, states, setState, reload } = usePlugins();
  const [folders, setFolders] = useState([]);
  useEffect(() => {
    listFolders().then(setFolders, () => {});
  }, []);
  const [running, setRunning] = useState("");
  if (!data) return <div className="empty">Loading…</div>;
  const toggle = (p, on) => {
    const commands = (p.actions || []).filter((a) => a.command).map((a) => `• ${a.command}`);
    const asks = [
      p.permissions?.length && `It asks to:\n${describe(p.permissions, data.permissions)}`,
      commands.length && `Its actions run these commands in your folders:\n${commands.join("\n")}`,
    ].filter(Boolean);
    if (on && asks.length && !confirm(`Turn on ${p.name}?\n\n${asks.join("\n\n")}`)) return;
    setState(p.id, { on, granted: on ? p.permissions || [] : [] });
  };
  const runNow = async (p, a) => {
    setRunning(p.id + a.id);
    try {
      const picked = states[p.id]?.actions?.[a.id]?.folder;
      const target = folders.find((x) => (picked ? x.path === picked : x.slug === hereSlug));
      if (!target) throw new Error("pick a folder for it to run in");
      await api.call(baseOf(target.slug), `/api/plugins/${enc(p.id)}/actions/${enc(a.id)}/run`, { method: "POST", body: "{}" });
      say(`${a.name} is running`, `In a new session in ${target.name || target.place}`);
    } catch (e) {
      say(`Could not run ${a.name}`, e.message);
    } finally {
      setRunning("");
    }
  };
  return (
    <div className="plugin-settings">
      <p className="settings-note">
        A plugin is a folder in <code>{data.dir || "~/.config/dv/plugins"}</code> with a <code>plugin.json</code> and a page. An agent can write one for you: <code>dv api GET /api/plugins/guide</code> tells it how.
        <button className="link" onClick={reload}>
          Look again
        </button>
      </p>
      {data.error && <div className="empty error">{data.error}</div>}
      {!data.plugins.length && !data.error && <div className="empty">No plugins installed.</div>}
      {data.plugins.map((p) => {
        const st = states[p.id] || {};
        const ungranted = st.on ? (p.permissions || []).filter((x) => !st.granted?.includes(x)) : [];
        return (
          <section key={p.id} className="plugin-card">
            <div className="plugin-card-head">
              <PluginIcon plugin={p} />
              <span className="name">{p.name}</span>
              {p.version && <span className="dim">{p.version}</span>}
              <span className="spacer" />
              {!p.error && <Switch on={!!st.on} label={`${p.name} on`} onChange={(on) => toggle(p, on)} />}
            </div>
            {p.error ? (
              <div className="plugin-card-note error">{p.error}</div>
            ) : (
              <>
                {p.description && <div className="plugin-card-note">{p.description}</div>}
                {!!p.permissions?.length && (
                  <div className="plugin-card-note">
                    Asks to: {p.permissions.map((x) => data.permissions?.[x] || x).join("; ")}.
                    {ungranted.length > 0 && (
                      <button className="link" onClick={() => toggle(p, true)}>
                        {" "}
                        Grant what it now asks for
                      </button>
                    )}
                  </div>
                )}
                {st.on && (p.settings || []).map((s) => <PluginSetting key={s.key} s={s} value={settingsOf(p, st)[s.key]} folders={folders} onChange={(v) => setState(p.id, (x) => ({ settings: { ...x.settings, [s.key]: v } }))} />)}
                {st.on &&
                  (p.actions || []).map((a) => {
                    const as = st.actions?.[a.id] || {};
                    const set = (patch) => setState(p.id, (x) => ({ actions: { ...x.actions, [a.id]: { ...x.actions?.[a.id], ...patch } } }));
                    return (
                      <div key={a.id} className="plugin-action">
                        <span className="plugin-action-name">{a.name}</span>
                        <select value={as.folder || ""} onChange={(e) => set({ folder: e.target.value })} title="The folder its session runs in">
                          <option value="">Pick a folder</option>
                          {folders.map((f) => (
                            <option key={f.path} value={f.path}>
                              {f.name || f.place}
                            </option>
                          ))}
                        </select>
                        <select
                          value={as.folder ? String(as.every ?? a.every ?? 0) : "0"}
                          disabled={!as.folder}
                          onChange={(e) => set({ every: Number(e.target.value) })}
                          title={as.folder ? "How often it runs on its own" : "It runs on its own once it has a folder"}
                        >
                          {[...new Set([0, 5, 15, 30, 60, 180, 1440, a.every || 0])].sort((x, y) => x - y).map((m) => (
                            <option key={m} value={m}>
                              {m === 0 ? "When asked" : m < 60 ? `Every ${m} min` : m % 60 ? `Every ${m} min` : `Every ${m / 60} h`}
                            </option>
                          ))}
                        </select>
                        <select value={as.mode || ""} onChange={(e) => set({ mode: e.target.value })} title="The permission mode of its session">
                          <option value="">{a.mode ? `Its own (${a.mode})` : "Your default mode"}</option>
                          {MODES.map(([id, label]) => (
                            <option key={id} value={id}>
                              {label}
                            </option>
                          ))}
                        </select>
                        <button className="btn" disabled={running === p.id + a.id} onClick={() => runNow(p, a)} title="Run it now, in a new session">
                          <IconRefresh size={13} />
                          <span className="btn-label">Run now</span>
                        </button>
                      </div>
                    );
                  })}
              </>
            )}
          </section>
        );
      })}
    </div>
  );
}

function PluginSetting({ s, value, folders, onChange }) {
  const [draft, setDraft] = useState(value ?? "");
  useEffect(() => setDraft(value ?? ""), [value]);
  const commit = () => draft !== value && onChange(s.type === "number" ? Number(draft) : draft);
  let input;
  if (s.type === "toggle") input = <Switch on={!!value} label={s.label || s.key} onChange={onChange} />;
  else if (s.type === "select" || s.type === "folder")
    input = (
      <select value={value ?? ""} onChange={(e) => onChange(e.target.value)}>
        <option value="">—</option>
        {(s.type === "folder" ? folders.map((f) => [f.path, f.name || f.place]) : (s.options || []).map((o) => [o, o])).map(([v, l]) => (
          <option key={v} value={v}>
            {l}
          </option>
        ))}
      </select>
    );
  else if (s.type === "textarea") input = <textarea rows={3} value={draft} onChange={(e) => setDraft(e.target.value)} onBlur={commit} />;
  else input = <input type={s.type === "number" ? "number" : "text"} value={draft} onChange={(e) => setDraft(e.target.value)} onBlur={commit} onKeyDown={(e) => e.key === "Enter" && commit()} />;
  return (
    <label className={cx("plugin-setting", s.type === "toggle" && "inline")}>
      <span>{s.label || s.key}</span>
      {input}
      {s.note && <span className="dim">{s.note}</span>}
    </label>
  );
}
