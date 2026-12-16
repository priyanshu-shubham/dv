// dv.js: a plugin page's way to dv. The page runs sandboxed, with an origin
// of its own, so every call is a message to the dv page hosting it, which
// does it - or refuses what the plugin was not granted - and answers.
// See GET /api/plugins/guide for the whole of it.
(() => {
  if (window.dv) return;
  const pending = new Map();
  const listeners = new Map();
  let seq = 0;
  let readyResolve;
  const ready = new Promise((r) => (readyResolve = r));

  const call = (method, params) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { resolve, reject });
      parent.postMessage({ dv: 1, id, method, params }, "*");
    });

  const emit = (event, data) => (listeners.get(event) || []).forEach((f) => f(data));

  const fontStyle = document.createElement("style");
  function applyLook(look) {
    if (!look) return;
    const root = document.documentElement;
    for (const [k, v] of Object.entries(look.vars || {})) root.style.setProperty(k, v);
    root.dataset.theme = look.theme || "dark";
    root.dataset.motion = look.motion || "";
    root.classList.add("dv");
    fontStyle.textContent = (look.fonts || []).join("\n");
    if (!fontStyle.isConnected) document.head.append(fontStyle);
  }

  addEventListener("message", (e) => {
    if (e.source !== parent || !e.data || e.data.dv !== 1) return;
    const m = e.data;
    if (m.id) {
      const p = pending.get(m.id);
      if (!p) return;
      pending.delete(m.id);
      m.error ? p.reject(new Error(m.error)) : p.resolve(m.result);
      return;
    }
    if (m.event === "look") applyLook(m.data);
    if (m.event === "settings") dv.context.settings = m.data;
    emit(m.event, m.data);
  });

  const data = (collection) => ({
    list: (q = {}) => call("data.list", { collection, ...q }),
    get: (key) => call("data.get", { collection, key }),
    put: (key, value) => call("data.put", { collection, key, value }),
    patch: (key, value) => call("data.patch", { collection, key, value }),
    delete: (key) => call("data.delete", { collection, key }),
    clear: () => call("data.delete", { collection }),
    write: (items, opts = {}) => call("data.write", { collection, items, ...opts }),
  });

  const dv = {
    ready,
    context: null,
    call,
    on(event, f) {
      listeners.set(event, [...(listeners.get(event) || []), f]);
      if (event === "change") call("data.watch");
      return () => listeners.set(event, (listeners.get(event) || []).filter((g) => g !== f));
    },
    data,
    folders: () => call("folders"),
    settings: {
      get: () => call("settings.get"),
      set: (key, value) => call("settings.set", { key, value }),
    },
    actions: { run: (action, opts = {}) => call("actions.run", { action, ...opts }) },
    sessions: {
      start: (opts) => call("sessions.start", opts),
      list: (opts = {}) => call("sessions.list", opts),
      send: (opts) => call("sessions.send", opts),
      reply: (opts) => call("sessions.reply", opts),
      open: (opts) => call("sessions.open", opts),
    },
    tickets: {
      file: (opts) => call("tickets.file", opts),
      list: (opts = {}) => call("tickets.list", opts),
      open: (opts) => call("tickets.open", opts),
    },
    review: { pr: (opts) => call("review.pr", opts) },
    // A notice as dv's own: on its pages, and on to the phone, desktop or chat.
    notify: (title, body) => call("notify", { title, body }),
    // A word on this page alone, gone in a few seconds.
    toast: (title, body) => call("toast", { title, body }),
    open: (url) => call("open", { url }),
    copy: (text) => call("copy", { text }),
    // Markdown as dv renders it, cleaned of anything that could run: HTML for
    // an element with the dv-markdown class.
    markdown: (text) => call("markdown", { text }),
  };
  window.dv = dv;

  call("hello").then((ctx) => {
    dv.context = ctx;
    applyLook(ctx.look);
    readyResolve(ctx);
  });
})();
