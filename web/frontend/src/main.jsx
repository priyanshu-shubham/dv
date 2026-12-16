import { createRoot } from "react-dom/client";
import App from "./App.jsx";
import { boot, slug } from "./boot.js";
import { api } from "./api.js";
import { BOARD_KEY, OUTPUT_KEY, PHONE_APP, PHONE_FOLDER_KEY, pickSession, PLUGIN_KEY, REVIEW_KEY, TERMINAL_KEY } from "./util.js";

// A link to a session, as a notice sent to the phone has, opens on it; one to
// a command action's output, or a terminal, as their notices' have, shows that.
const params = new URLSearchParams(location.search);
const linked = params.get("session");
const output = params.get("output");
const terminal = params.get("terminal");
const board = params.has("board");
const review = params.get("review");
const plugin = params.get("plugin");
if (linked || output || terminal || board || review || plugin) {
  if (plugin) sessionStorage.setItem(PLUGIN_KEY, plugin);
  if (boot.page !== "hub" && review) sessionStorage.setItem(REVIEW_KEY, review);
  if (boot.page !== "hub" && /^[0-9a-f-]{36}$/.test(linked)) pickSession(slug, linked);
  if (boot.page !== "hub" && output) sessionStorage.setItem(OUTPUT_KEY, output);
  if (boot.page !== "hub" && terminal) sessionStorage.setItem(TERMINAL_KEY, terminal);
  if (boot.page !== "hub" && board) sessionStorage.setItem(BOARD_KEY, params.get("board") || "1");
  history.replaceState(null, "", location.pathname + location.hash);
}

const root = createRoot(document.getElementById("root"));
const hub = () => import("./Hub.jsx").then(({ default: Hub }) => root.render(<Hub />));
// The phone app opens on the folder it was last in, as an app opens where it
// was left; /?folders is the hub's own page, as is a folder that would not
// open (?from), which would only be sent back here.
const asked = new URLSearchParams(location.search);
if (boot.page === "hub" && matchMedia(PHONE_APP).matches && !asked.has("folders") && !asked.has("from")) {
  api.hubFolders().then(({ folders = [] }) => {
    const used = (f) => Date.parse(f.used || f.added) || 0;
    const last = folders.find((f) => f.slug === localStorage.getItem(PHONE_FOLDER_KEY)) || folders.reduce((a, f) => (!a || used(f) > used(a) ? f : a), null);
    if (last) location.replace(`/${last.slug}/`);
    else hub();
  }, hub);
} else if (boot.page === "hub") hub();
else root.render(<App />);
