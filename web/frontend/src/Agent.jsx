import { createContext, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import MarkdownIt from "markdown-it";
import { linkPaths, linkText, Markdown, usePathsVersion } from "./links.js";
import { mathSyntax } from "./math.js";
import { api } from "./api.js";
import { hashesAsSecrets, maskable, reloadSecrets, secretsInText, useSecrets, useSecretsVersion } from "./secrets.js";
import { LooseSecrets, looseItems, MaskSecret, reviewHeld, useHeldFor } from "./Secrets.jsx";
import { commentEvent, Request, RequestTitle, saidWith } from "./AgentPrompt.jsx";
import { DiffBody } from "./FileDiff.jsx";
import { grow } from "./hunks.js";
import { codeBlocks, ensureLanguage, highlightLines, langReady } from "./highlight.js";
import { FilePreview, Media, MarkdownDocument, previewKind, PreviewToggle } from "./Preview.jsx";
import { PdfView } from "./Pdf.jsx";
import { absolute, inlineFiles, inside, kindOf, splitShown } from "./shown.js";
import { Orb } from "./Orb.jsx";
import { Modal, NO_SNIPPETS, Switch } from "./Overlays.jsx";
import { say, useOpenIn } from "./Notices.jsx";
import { choicesOf, EFFORTS, ModelPicker, NO_HIDDEN, NO_NAMES, NO_ORDER, Picker, prettyModel, useRoom } from "./Picker.jsx";
import { AttachButton, AttachTarget } from "./Threads.jsx";
import {
  attr,
  byLastSent,
  splitSettled,
  inOrder,
  modelSource,
  useReorder,
  copyText,
  cx,
  duration,
  heldElsewhere,
  isTyping,
  LOST_MS,
  LRM,
  modKey,
  openFolderSession,
  openSettings,
  PHONE_APP,
  plainText,
  relTime,
  splitPath,
  TOUCH,
  useCopy,
  useDismiss,
  useLasting,
  useMedia,
  selectedAttr,
  usePersisted,
} from "./util.js";
import { readPref, setPref, usePref } from "./prefs.js";
import { slug } from "./boot.js";
import {
  AgentIcon, IconArrowUp, IconAsk, IconBack, IconBolt, IconBranch, IconChat, IconCheck, IconChevron, IconCopy, IconSplit, IconFold, IconUnfold, IconEdit, IconChevronDown, IconChevronUp, IconFile, IconForward, IconGrip, IconLock, IconMaximize, IconNewSession, IconOpenOut, IconPanelFold, IconPin, IconPlus, IconReply, IconStop,
  IconTemporary,
  IconTrash,
  IconUndo, IconX,
} from "./icons.jsx";
import { AttachSheet, Composer as PhoneComposer, HoldSheet, JumpPad, JumpSheet, Marks, ModelSheet, ModeSheet, QueuedSheet, SessionBar } from "./phone/Session.jsx";
import { useLongPress } from "./phone/Sheet.jsx";
import { useBack } from "./phone/back.js";
import { Icon as PhoneIcon } from "./phone/icons.jsx";
import { FileIcon } from "./fileicons.jsx";
import { Photo } from "./phone/Photo.jsx";
import { TodoCount } from "./Todos.jsx";

const md = mathSyntax(inlineFiles(codeBlocks(linkPaths(new MarkdownIt({ html: false, linkify: true })))));
// A command's output is Markdown, or lines of plain text that must stay lines.
const mdOutput = codeBlocks(linkPaths(new MarkdownIt({ html: false, linkify: true, breaks: true })));
const NO_THREADS = [];
const NO_SETTINGS = {};
const NO_IMAGES = [];
const NO_QUEUED = [];
const NO_COMMANDS = [];
const NO_MODELS = [];
const NO_PICKED = {};
const NO_NOTE = {};
const DOUBLE_ESC_MS = 600;
// How long the reader goes without a key before a request takes the keys.
const KEYS_SETTLE_MS = 1000;
// How long after sending Esc takes the message back instead of stopping the
// agent.
const TAKE_BACK_MS = 2000;
// A phone's Undo, under the message, wants longer to be reached.
const PHONE_TAKE_BACK_MS = 4000;
// Stop takes Send's place once a message goes while the agent works; a tap on
// it this soon is the one that sent, come down twice.
const STOP_ARMS_MS = 600;
const UNDER_PX = 40; // the bar naming the message the view is under, and its gap
// Claude scales down anything bigger itself; past this, the upload is only slower.
const IMAGE_PX = 2000;
const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];

// useSession follows one session: its conversation, kept in order and patched
// by key as updates arrive, and what it is doing now. lost is set while the
// stream is down - dv stopped, most likely - and live is only what it last was.
// With call, it is the conversation of the agent that call started instead.
function useSession(id, call = "", from = "") {
  const masks = useSecretsVersion();
  const key = id && `${id} ${call}`;
  const [state, setState] = useState({ key, items: [], live: null, lost: false });
  useEffect(() => {
    // Shown from further back, what is on screen stays until the rest comes.
    setState((s) => (s.key === key ? s : { key, items: [], live: null, lost: false }));
    if (!id) return;
    const follow = call ? (...a) => api.agentSubagentEvents(id, call, ...a) : (update, drop) => api.agentEvents(id, update, drop, from);
    return follow(
      (u) =>
        setState((s) => {
          let items = s.items;
          if (u.reset) items = u.items || [];
          // Another branch shown: the start the two share stays.
          else if (u.keep !== undefined || u.items?.length) {
            items = items.slice(0, u.keep ?? items.length);
            const at = new Map(items.map((it, i) => [it.key, i]));
            for (const it of u.items || []) {
              const i = at.get(it.key);
              if (i === undefined) {
                at.set(it.key, items.length);
                items.push(it);
              } else items[i] = it;
            }
          }
          // A long conversation comes end first, the rest going above it.
          if (u.before?.length) items = [...u.before, ...items];
          return { key, items, live: u.live, earlier: u.earlier, lost: false, more: !!u.more };
        }),
      () => setState((s) => (s.lost ? s : { ...s, lost: true })),
    );
  }, [key, from, masks]);
  return state.key === key ? state : { key, items: [], live: null, lost: false };
}

// toggled tells the conversation the reader opened or closed something in it,
// which then keeps that in view as it changes size.
const toggled = (el, open) => el?.dispatchEvent(new CustomEvent("dv:toggle", { bubbles: true, detail: { open } }));

// anchorOf is what holds a scrolled-up reader's place: the topmost thing in
// view, as deep as a diff line, then the item it is in should that one go, with
// where each is. It is below anything in view still loading, which is about to
// grow and is not what is being read; and a file header stuck to the top stays
// put whatever moves, so it cannot be one.
//
// Where is in the content, not on screen: a scroll and a diff arriving can land
// in one frame, with the scroll event after the growth.
// loadingNear reports whether anything close enough to the view to be fetched
// is still loading (EditCard fetches within 600px).
function loadingNear(scroller) {
  const box = scroller.getBoundingClientRect();
  return [...scroller.querySelectorAll(".loading")].some((n) => {
    const r = n.getBoundingClientRect();
    return r.bottom > box.top - 600 && r.top < box.bottom + 600;
  });
}

// commentInView is a comment box open where the reader can see it: the main
// message box is outside the scroller, so every .composer in it is one.
function commentInView(scroller) {
  const box = scroller.getBoundingClientRect();
  return [...scroller.querySelectorAll(".composer")].find((c) => {
    const r = c.getBoundingClientRect();
    return r.bottom > box.top && r.top < box.bottom;
  });
}

// itemEls are the conversation's items as drawn, one child of the log each,
// after the way to what is above them.
const itemEls = (scroller) => scroller.firstElementChild.querySelectorAll(":scope > :not(.agent-earlier)");

// placeOf is an anchor as what outlives the conversation being drawn again: the
// item's key, and how far down the view it is.
function placeOf(scroller, anchor, items) {
  const item = anchor?.at(-1).el;
  const i = item ? Array.prototype.indexOf.call(itemEls(scroller), item) : -1;
  return i >= 0 && i < items.length ? { key: items[i].key, at: item.getBoundingClientRect().top - scroller.getBoundingClientRect().top } : null;
}

const offsetIn = (scroller, el) => el.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
function anchorOf(scroller) {
  const log = scroller.firstElementChild;
  const box = scroller.getBoundingClientRect();
  const x = log.getBoundingClientRect().left + 40;
  let from = box.top + 4;
  for (const note of log.querySelectorAll(".loading")) {
    const r = note.closest(".agent-log > *").getBoundingClientRect();
    if (r.top < box.bottom && r.bottom > box.top) from = Math.max(from, r.bottom + 4);
  }
  if (from >= box.bottom) from = box.top + 4;
  for (let y = from; y < box.bottom; y += 16) {
    const hit = document.elementFromPoint(x, y);
    // Nor can the way to earlier items, which they arrive under.
    if (!hit || hit === log || !log.contains(hit) || hit.closest(".file-head, .hbars, .agent-earlier")) continue;
    return [hit.closest("[data-line]") || hit, hit.closest(".agent-log > *")].map((el) => ({ el, at: offsetIn(scroller, el) }));
  }
  return null;
}

// What goes with a message is appended in a block Claude reads as context and
// the page reads back into chips: code as it was seen, whole files by name,
// and review comments with the lines they were left on.
const CONTEXT = /\n*<dv-context>\n?([\s\S]*?)\n?<\/dv-context>\s*$/;
const unattr = (s) => s.replace(/&(amp|quot|lt|gt);/g, (_, e) => ({ amp: "&", quot: '"', lt: "<", gt: ">" })[e]);
const span = (a, b) => (a === b ? `${a}` : `${a}-${b}`);

function contextEntries(block) {
  return [...block.matchAll(/<(code|file|comment|note|looking)((?: \w+="[^"]*")*) ?(?:\/>|>\n?([\s\S]*?)\n?<\/\1>)/g)].map(([, kind, attrs, body = ""]) => ({
    kind,
    a: Object.fromEntries([...attrs.matchAll(/(\w+)="([^"]*)"/g)].map(([, k, v]) => [k, unattr(v)])),
    body,
  }));
}

// A note or comment holds the lines it quotes, then what was written under them.
function unquote(body) {
  const lines = body.split("\n");
  const n = lines.findLastIndex((l) => l.startsWith("> ")) + 1;
  return { quote: lines.slice(0, n).map((l) => l.slice(2)), words: lines.slice(n).join("\n") };
}

const codeLines = (body) => body.split("\n").map((l) => l.replace(/^ *\d+ {2}/, ""));

// commandOf is the slash command a message is, as Claude Code takes it -
// { name, description, argumentHint, text } - or null for words to Claude.
function commandOf(message, commands) {
  const m = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(message.trim());
  const c = m && commands.find((c) => c.name === m[1]);
  if (!c) return null;
  const args = (m[2] || "").trim();
  return { ...c, text: `/${c.name}${args ? " " + args : ""}` };
}

// commandsFor is what a box holding a slash and part of a name could go on to
// be: names that start so - or whose part after a plugin's colon does - then
// names that hold it anywhere.
function commandsFor(draft, commands) {
  const m = /^\/(\S*)$/.exec(draft);
  if (!m) return [];
  const q = m[1].toLowerCase();
  const starts = [];
  const within = [];
  for (const c of commands) {
    const n = c.name.toLowerCase();
    if (n.startsWith(q) || n.split(":").at(-1).startsWith(q)) starts.push(c);
    else if (n.includes(q)) within.push(c);
  }
  const byName = (a, b) => (a.name === q ? -1 : b.name === q ? 1 : a.name.includes(":") - b.name.includes(":") || a.name.localeCompare(b.name));
  return [...starts.sort(byName), ...within.sort(byName)];
}

// attachKey tells one attachment from another: two notes on the same lines
// are two, as they say different things.
export const attachKey = (a) => JSON.stringify([a.kind, a.file, a.side, a.start, a.end, a.threadId, a.body]);

// contextPart is what one attachment adds to a message, as the agent gets it.
// peek reads it without sending: what is looked at keeps the selection it
// would otherwise use up.
function contextPart(a, threads, peek = false) {
  if (a.kind === "lines") {
    const width = String(a.end).length;
    const body = (a.quote || []).map((l, i) => `${String(a.start + i).padStart(width)}  ${l}`).join("\n");
    return `<code path="${attr(a.file)}" lines="${span(a.start, a.end)}" from="${attr(a.at)}">\n${body}\n</code>`;
  }
  if (a.kind === "file") return `<file path="${attr(a.file)}" />`;
  if (a.kind === "note") {
    // Written by the line and sent, rather than left in the review.
    const quote = (a.quote || []).map((l) => `> ${l}`).join("\n");
    return `<note path="${attr(a.file)}" lines="${span(a.start, a.end)}" side="${a.side}"${selectedAttr(a.excerpt)}>\n${quote ? quote + "\n" : ""}${a.body}\n</note>`;
  }
  if (a.kind === "thread") {
    const t = threads.find((x) => x.id === a.threadId);
    if (!t) return "";
    const quote = (t.quote || []).map((l) => `> ${l}`).join("\n");
    const said = t.comments.map((c) => (t.comments.length > 1 ? `${c.author}: ${c.body}` : c.body)).join("\n\n");
    const on = t.origin ? ` on="your edit"` : "";
    // A comment on the file itself names no lines: it is about all of it.
    const lines = t.startLine ? ` lines="${span(t.startLine, t.endLine)}"` : "";
    return `<comment path="${attr(t.file)}"${lines} side="${t.side}"${on}${selectedAttr(t.excerpt)}>\n${quote ? quote + "\n" : ""}${said}\n</comment>`;
  }
  if (a.kind === "looking") {
    // What the reader had in front of them, read as the message goes.
    const body = a.text(peek);
    return body ? `<looking label="${attr(a.label)}">\n${body}\n</looking>` : "";
  }
  return "";
}

function composeMessage(text, attached, threads) {
  const parts = attached.map((a) => contextPart(a, threads)).filter(Boolean);
  const body = text.trim();
  return parts.length ? `${body}\n\n<dv-context>\n${parts.join("\n")}\n</dv-context>` : body;
}

// saidAs is a message as it was typed: a command run with ! keeps its !.
const saidAs = (it) => (it.kind === "shell" ? "!" + it.text : splitContext(it.text).text);
// promptLine is the first line of a message of yours as drawn.
const promptLine = (el) => el.querySelector(".agent-prompt-text:not(.dim)")?.textContent.split("\n")[0] || "(images)";

const refsOf = (block) => contextEntries(block).map(({ kind, a, body }) => ({ kind, path: a.path, lines: a.lines, from: a.from, label: a.label, body }));

function splitContext(text) {
  const m = CONTEXT.exec(text || "");
  if (!m) return { text: text || "", refs: [] };
  return { text: text.slice(0, m.index), refs: refsOf(m[1]), via: VIA.exec(m[1])?.[1] };
}

// splitSaid is what was written with an answer to a call, as splitContext has
// a message.
function splitSaid(said) {
  const s = splitContext(said);
  if (s.refs.length) return s;
  // Comments once followed the note bare.
  const i = said.search(/<(comment|note) /);
  return i < 0 ? s : { text: said.slice(0, i).trim(), refs: refsOf(said) };
}

// The server notes in a message where it was written - a chat app, or dv again
// after one - and the mode it went in, which the page did not put there.
const VIA = /<via app="([^"]*)">[\s\S]*?<\/via>/;
const NOTES = /\n?<(via|mode) [^>]*>[\s\S]*?<\/\1>/g;
const withoutVia = (text = "") => text.replace(NOTES, "").replace(/\n*<dv-context>\n*<\/dv-context>\s*$/, "");

function Chip({ kind, path, lines, label, title, on, onClick, onRemove }) {
  const name = label || splitPath(path)[1];
  return (
    <span className={cx("agent-chip", (kind === "comment" || kind === "note") && "comment", kind === "looking" && "looking", on && "on")} title={title || path + (lines ? `:${lines}` : "")}>
      <button className="agent-chip-label" onClick={onClick} disabled={!onClick}>
        {kind === "comment" && "comment · "}
        {kind === "note" && "note · "}
        {kind === "looking" && <span className="dim">Looking at </span>}
        {name}
        {lines && <span className="dim">:{lines}</span>}
      </button>
      {onRemove && (
        <button className="agent-chip-x" onClick={onRemove} title="Leave it out">
          <IconX size={10} />
        </button>
      )}
    </span>
  );
}

// RESUME is how a closed session is picked up again outside dv.
export const RESUME = "claude --resume";

// What the blank session offers to start from: the work dv is for.
const SUGGESTIONS = [
  "Review my uncommitted changes",
  "Find bugs in the current diff",
  "Write tests for what changed",
  "Explain how this repository fits together",
  "Draft a commit message",
];

const dataURL = (img) => `data:${img.mediaType};base64,${img.data}`;

// newUUID works where crypto.randomUUID does not: dv reached by address over
// plain http is not a secure context.
function newUUID() {
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

// readBack is what went with a message sent from elsewhere - another tab,
// before a reload - as the transcript kept it: its pictures, and what was
// added to it, read back from its context as far as the page can still find
// each (a comment by where it was left).
async function readBack(message, session, threads) {
  const images = [];
  for (let i = 0; message.uuid && i < (message.images || 0); i++) {
    try {
      const r = await fetch(api.agentPromptImageURL(session, message.uuid, i));
      if (r.ok) images.push(await imageOf(await r.blob()));
    } catch {}
  }
  const attached = [];
  const m = CONTEXT.exec(message.text || "");
  for (const { kind, a, body } of m ? contextEntries(m[1]) : []) {
    const [start, end = start] = (a.lines || "").split("-").map(Number);
    if (kind === "file") attached.push({ kind, file: a.path });
    else if (kind === "code") attached.push({ kind: "lines", file: a.path, side: "new", start, end, at: a.from, quote: codeLines(body) });
    else if (kind === "note") {
      const { quote, words } = unquote(body);
      attached.push({ kind, file: a.path, side: a.side || "new", start, end, quote, excerpt: a.selected, body: words });
    } else {
      const t = threads.find((t) => t.file === a.path && t.side === a.side && t.startLine === start && t.endLine === end);
      if (t) attached.push({ kind: "thread", threadId: t.id });
    }
  }
  for (const a of attached) a.key = attachKey(a);
  return { draft: splitContext(message.text).text, attached, images };
}

// imageOf is a picture as a message carries it, base64.
async function imageOf(blob, name) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return { key: newUUID(), mediaType: blob.type, data: btoa(bin), name };
}

// readImage takes a picture for a message, scaled down if it is bigger than
// Claude would look at or than it takes (5 MB, as base64).
export async function readImage(file) {
  if (!IMAGE_TYPES.includes(file.type)) throw new Error(`${file.name || "That"} is not an image dv can send: PNG, JPEG, GIF or WebP.`);
  let blob = file;
  const bitmap = file.type === "image/gif" ? null : await createImageBitmap(file).catch(() => null);
  const long = bitmap ? Math.max(bitmap.width, bitmap.height) : 0;
  if (bitmap && (long > IMAGE_PX || file.size > 3.5e6)) {
    const scale = Math.min(1, IMAGE_PX / long);
    const canvas = new OffscreenCanvas(Math.round(bitmap.width * scale), Math.round(bitmap.height * scale));
    canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    blob = await canvas.convertToBlob({ type: "image/png" });
    if (blob.size > 3.5e6) blob = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.9 });
  }
  if (blob.size > 3.75e6) throw new Error(`${file.name || "That image"} is over the 5 MB dv sends.`);
  return imageOf(blob, file.name);
}

// filesIn is the files a paste carries. Some browsers list a copied image
// only among the items.
export function filesIn(data) {
  const files = [...data.files];
  if (!files.length) for (const it of data.items || []) if (it.kind === "file") files.push(it.getAsFile());
  return files.filter(Boolean);
}

// Android's keyboard and its long-press Paste put only text in a plain text
// box, so a phone pastes a picture by asking for the clipboard - which a page
// can do only over https or on localhost.
const canReadClipboard = () => !!navigator.clipboard?.read && matchMedia("(hover: none)").matches;

async function pasteImages() {
  const files = [];
  for (const item of await navigator.clipboard.read()) {
    const type = item.types.find((t) => t.startsWith("image/"));
    if (type) files.push(new File([await item.getType(type)], "Pasted image", { type }));
  }
  return files;
}

// AddImages is the box's +: a file, or on a phone that can, what was copied;
// a secret to mask, and whether this session asks about ones it isn't told of
// (asking: { on, set }).
function AddImages({ onFiles, onPaste, onMask, asking }) {
  const [open, setOpen] = useState(false);
  const ref = useDismiss(open, () => setOpen(false));
  const pick = (fn) => () => (setOpen(false), fn());
  return (
    <div className="model-menu" ref={ref}>
      <button className="ghost composer-add" onClick={() => setOpen((o) => !o)} title="Add images or files - or paste or drop them in - or mask a secret">
        <IconPlus size={15} />
      </button>
      {open && (
        <div className="model-list up">
          <button onClick={pick(onFiles)}>
            <span className="model-name">Photo or file</span>
          </button>
          {canReadClipboard() && (
            <button onClick={pick(onPaste)}>
              <span className="model-name">Paste image</span>
            </button>
          )}
          {onMask && (
            <button onClick={pick(onMask)}>
              <span className="model-name">Mask a secret…</span>
              <span className="model-note">Models are sent a placeholder in its place</span>
            </button>
          )}
          {asking && (
            <div className="model-editor-row menu-switch">
              <span className="model-editor-text" onClick={() => asking.set(!asking.on)}>
                <span className="model-name">Ask about secrets in this session</span>
                <span className="model-note">
                  {asking.on ? "What looks like a secret waits for you to mask it or send it" : "Off: what looks like a secret is sent as is"}
                </span>
              </span>
              <Switch on={asking.on} label="Ask about secrets in this session" onChange={asking.set} />
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// sameModel matches a model id with or without its 1M suffix, which the
// transcript leaves off.
const sameModel = (a, b) => !!a && !!b && a.replace("[1m]", "") === b.replace("[1m]", "");

// SessionName is a session's name on its card, renamed by double-clicking it
// (the terminal's /rename). A session a terminal runs is its to rename.
export function SessionName({ title, hint, onRename }) {
  const [draft, setDraft] = useState(null);
  if (draft === null) {
    return (
      <span
        className="name"
        title={onRename ? `${hint}\nDouble-click to rename` : hint}
        onDoubleClick={onRename && ((e) => (e.stopPropagation(), setDraft(title)))}
      >
        {title}
      </span>
    );
  }
  const done = (save) => {
    const t = draft.trim();
    if (save && t && t !== title) onRename(t);
    setDraft(null);
  };
  return (
    <input
      className="session-rename"
      autoFocus
      value={draft}
      onFocus={(e) => e.target.select()}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => done(true)}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") done(true);
        else if (e.key === "Escape") done(false);
      }}
    />
  );
}

const tokens = (n) => (n >= 1e6 ? `${+(n / 1e6).toFixed(1)}M` : `${Math.round(n / 1000)}k`);

// ContextMeter is how full the session's context is, with a tick where Claude
// Code compacts it. Near there it says how close, as the terminal does. Given
// onCompact, it is also where to compact it now.
function ContextMeter({ context: { used, max, compact }, onCompact }) {
  const [open, setOpen] = useState(false);
  const ref = useDismiss(open, () => setOpen(false));
  const pct = Math.min(100, (used / max) * 100);
  const limit = compact || max;
  const left = Math.max(0, Math.round(((compact - used) / compact) * 100));
  const near = compact > 0 && left <= 20;
  const className = cx("agent-context", used >= limit * 0.9 ? "high" : used >= limit * 0.75 && "warn");
  const title =
    `Context: ${used.toLocaleString()} of ${max.toLocaleString()} tokens (${Math.round(pct)}%). ` +
    (compact
      ? `Claude Code compacts the conversation at ${compact.toLocaleString()}, summarising it to make room.`
      : "Claude Code compacts the conversation as it nears the end, when auto-compact is on.");
  const meter = (
    <>
      <Bar pct={pct} tick={compact && (compact / max) * 100} />
      <span className="agent-context-tokens">
        {tokens(used)} / {tokens(max)}
      </span>
      {near && (
        <span className="agent-context-left">{left}% until auto-compact</span>
      )}
    </>
  );
  if (!onCompact) {
    return (
      <span className={className} title={title}>
        {meter}
      </span>
    );
  }
  return (
    <div className="model-menu" ref={ref}>
      <button className={cx("ghost", className)} title={title} onClick={() => setOpen((o) => !o)}>
        {meter}
      </button>
      {open && (
        <div className="model-list">
          <button onClick={() => (setOpen(false), onCompact())}>
            <span className="model-name">Compact now</span>
            <span className="model-note">Summarise the conversation so far to free up context, as /compact does</span>
          </button>
        </div>
      )}
    </div>
  );
}

const Bar = ({ pct, tick }) => (
  <span className="meter">
    <span style={{ width: `${pct}%` }} />
    {tick > 0 && tick < 100 && <i style={{ left: `${tick}%` }} />}
  </span>
);

const renamed = (names, id, name) => {
  const { [id]: _, ...rest } = names;
  return name ? { ...rest, [id]: name } : rest;
};

// ModelsSettings is the picker's list in Settings, which its Edit the list… opens.
export function ModelsSettings({ models, onChanged }) {
  const [names, setNames] = usePref("user", "modelNames", NO_NAMES);
  const [order, setOrder] = usePref("user", "modelOrder", NO_ORDER);
  const [hidden, setHidden] = usePref("user", "hiddenModels", NO_HIDDEN);
  const [error, setError] = useState("");
  const all = useMemo(() => inOrder(choicesOf(models, names), order), [models, names, order]);
  const change = (p) => p.then(onChanged, (e) => setError(e.message));
  // Claude Code is asked what it offers once a folder opens, which can still be on its way.
  const none = models.length === 0;
  useEffect(() => {
    if (!none) return;
    const timer = setInterval(onChanged, 2000);
    return () => clearInterval(timer);
  }, [none, onChanged]);
  if (none) return <div className="settings-note">Asking Claude Code which models it offers…</div>;
  return (
    <>
      {error && <div className="settings-note prompt-error">{error}</div>}
      <ModelListEditor
        models={all}
        hidden={hidden}
        onHide={(id, hide) => setHidden((h) => (hide ? [...h.filter((x) => x !== id), id] : h.filter((x) => x !== id)))}
        onOrder={setOrder}
        onRename={(id, name) => setNames((n) => renamed(n, id, name))}
        onAdd={(name) => change(api.agentModel("", name, true))}
        onDrop={(name) => change(api.agentModel("", name, false))}
      />
    </>
  );
}

// AgentView is Agent mode's main pane: one session's conversation, and the box
// to talk to it in. A session running in a terminal is followed, not talked to.
export default function AgentView({
  id, session, agents, modes: allModes, root, view, contextLines, wrap, threads, attached,
  onAttach, onDetach, onClearAttached, onRestoreAttached, onJump, onComment, onThreadAction, onSymbol, onOpenFile, onReview,
  requests, hooks, onHooks, onSelect, onNew, onStart, onStartAdded, temporaryNew, onTemporaryNew, onClose, task = false, onChanged, reveal, boxFocus, offline, active = true,
  docked = false, startAs, sendNow, askPrompts, onEndAsk, onAskToAgent, onHide, onLive, askAs, onAskAs, lookingBack, phone = null, replies = false, empty,
  // Off beside a page whose way back is Esc, which here stops a turn: the box
  // isn't focused as the session opens, and Esc is this view's only within it.
  takeFocus = true,
}) {
  // In the phone app: { onBack, onActions }, and the sheet open over the session.
  const [sheet, setSheet] = useState(null);
  const [dock, setDock] = useState(null);
  const takeBackMs = phone ? PHONE_TAKE_BACK_MS : TAKE_BACK_MS;
  // A session shows from its latest compaction until the reader asks for what
  // came before: by session, where it is shown from then.
  const [fromBy, setFromBy] = useState({});
  const from = fromBy[id] || "";
  const { items: read, live, earlier, lost: dropped, more } = useSession(id, "", from);
  const items = useMemo(() => withWorked(read, !!live?.busy && !live.waiting), [read, live?.busy, live?.waiting]);
  const name = live?.agent === "agy" ? "Antigravity" : "Claude";
  const { available, models = NO_MODELS, mode: defaultMode } = agents[""];
  const [unaskedText] = usePref("user", "unaskedEdits", "");
  const modes = useMemo(() => {
    const globs = globLines(unaskedText);
    return globs.length ? allModes.map((m) => (m.id === "autoAskEdits" ? { ...m, description: `Not for ${globs.join(", ")}` } : m)) : allModes;
  }, [allModes, unaskedText]);
  const unaskedGear = { id: "autoAskEdits", title: "Edits it doesn't ask about", panel: <UnaskedEdits /> };
  // Hidden rather than gone in the other modes, so coming back draws nothing
  // again; its keys and its grabs for focus wait until then.
  // Docked in the Ask panel, it is shown beside another view whose keys they are.
  const activeRef = useRef(active);
  activeRef.current = active && !docked;
  const lost = offline || dropped;
  const saidLost = useLasting(lost, LOST_MS);
  const [draft, setDraft] = usePref("repo", "draft:" + (id || (docked ? "ask" : "new")), "");
  // The slash commands the agent takes, asked for on coming to the view and
  // again on starting to type one, which is when a new skill would be wanted.
  const [commands, setCommands] = useState(NO_COMMANDS);
  const slashing = draft.startsWith("/");
  useEffect(() => {
    if (!active || !available || (commands.length && !slashing)) return;
    api.agentCommands().then((r) => r.commands?.length && setCommands(r.commands), () => {});
  }, [active, available, slashing]);
  // The suggestions under a slash: which is picked, and the draft Esc put them away for.
  const [pick, setPick] = useState(0);
  const [unsuggested, setUnsuggested] = useState(null);
  // A # starting a word before the caret offers the masked secrets, to put a
  // placeholder in the message for the model to use the secret by.
  const [caret, setCaret] = useState(0);
  useEffect(() => {
    const track = () => document.activeElement === inputRef.current && setCaret(inputRef.current.selectionStart);
    track();
    document.addEventListener("selectionchange", track);
    return () => document.removeEventListener("selectionchange", track);
  }, [draft]);
  const secretList = useSecrets();
  const [userSettings] = usePref("user", "settings", NO_SETTINGS);
  const hash = useMemo(() => /(?:^|\s)#([A-Za-z0-9_]*)$/.exec(draft.slice(0, caret)), [draft, caret]);
  // A ; starting a word offers the snippets kept in Settings.
  const semi = useMemo(() => /(?:^|\s);([A-Za-z0-9_-]*)$/.exec(draft.slice(0, caret)), [draft, caret]);
  const snippets = userSettings.snippets || NO_SNIPPETS;
  const suggestions = useMemo(() => {
    if (draft === unsuggested) return NO_COMMANDS;
    const slashed = commandsFor(draft, commands);
    if (slashed.length) return slashed;
    if (semi) {
      const q = semi[1].toLowerCase();
      const name = (s) => s.name.toLowerCase();
      const hits = [...snippets.filter((s) => name(s).startsWith(q)), ...snippets.filter((s) => !name(s).startsWith(q) && name(s).includes(q))];
      if (hits.length) return hits.map((s) => ({ name: s.name, snippet: s }));
      return snippets.length || q ? NO_COMMANDS : [{ name: ";new", newSnippet: true }];
    }
    if (!hash) return slashed;
    const q = hash[1].toUpperCase();
    const hits = [...secretList.filter((s) => s.name.startsWith(q)), ...secretList.filter((s) => !s.name.startsWith(q) && s.name.includes(q))];
    return [...hits.map((s) => ({ name: s.name, secret: s })), { name: "#new", newSecret: true, as: q }];
  }, [draft, unsuggested, commands, hash, semi, snippets, secretList]);
  // Behind the box, each #NAME of a masked secret drawn as a chip: the box
  // can't draw one, and the name it holds is what the message is sent with.
  const mirrorRef = useRef(null);
  const mirror = useMemo(() => {
    if (!draft.includes("#")) return null;
    const out = [];
    let at = 0;
    for (const m of draft.matchAll(/#([A-Za-z0-9_]+)/g)) {
      if ((m.index > 0 && !/\s/.test(draft[m.index - 1])) || !secretList.some((s) => s.name === m[1])) continue;
      out.push(draft.slice(at, m.index), <mark key={m.index}>{m[0]}</mark>);
      at = m.index + m[0].length;
    }
    // The space keeps a last empty line as tall as the box's.
    return out.length ? [...out, draft.slice(at) + " "] : null;
  }, [draft, secretList]);
  useLayoutEffect(() => {
    const m = mirrorRef.current;
    const el = inputRef.current;
    if (!m || !el) return;
    Object.assign(m.style, { top: `${el.offsetTop}px`, left: `${el.offsetLeft}px`, width: `${el.clientWidth}px`, height: `${el.clientHeight}px` });
    m.scrollTop = el.scrollTop;
  });
  useEffect(() => setPick(0), [draft]);
  // Pictures to go with the next message, by session like the draft: { key, mediaType, data }.
  const [imagesBy, setImagesBy] = useState({});
  const images = imagesBy[id || ""] || NO_IMAGES;
  const setImages = (change, to = id || "") => setImagesBy((by) => ({ ...by, [to]: change(by[to] || NO_IMAGES) }));
  // Files still on their way into the folder: { key, name, to }. A message
  // waits for them, or it would go without.
  const [uploads, setUploads] = useState([]);
  const uploadsHere = uploads.filter((u) => u.to === (id || ""));
  // Sent from here, not yet in the conversation: { text, uuid, seen }, seen
  // being the keys of what already said the same, so a repeat still waits. Keys
  // rather than a count: the conversation can come again from a later
  // compaction, a /compact's own, with fewer of them.
  const [pending, setPending] = useState([]);
  // What each message sent from here was written as, to put back in the box
  // when it is taken back: uuid -> { draft, attached, images }.
  const sent = useRef(new Map());
  // The last message sent, which Esc takes back for a moment after.
  const lastSent = useRef(null);
  const sentAt = useRef(0); // when Send was last pressed, sent or not
  const carry = useRef(null); // sent from the blank session, until its own is on screen
  const shownId = useRef(id);
  shownId.current = id;
  const [justSent, setJustSent] = useState(null);
  const [undoing, setUndoing] = useState(null); // { uuid, until }
  const [error, setError] = useState("");
  const [rewinding, setRewinding] = useState(null); // { prompt } or {} to pick one
  const [masking, setMasking] = useState(null); // { picked }: a secret being masked
  const heldHere = useHeldFor(id);
  const [loose, setLoose] = useState(null); // { found, words }: a message held over what looks like a secret
  const inputRef = useRef(null);
  const scrollRef = useRef(null);
  const paneRef = useRef(null);
  // Text quoted from the conversation goes after what the box holds, with the
  // caret after it. Taken to a new session, it waits until that box is the one
  // on screen, after its own draft is read.
  const quoted = useRef(null);
  const caretToEnd = useRef(false);
  const addQuote = useCallback(
    (q) => {
      caretToEnd.current = true;
      setDraft((d) => `${[d.trimEnd(), q].filter(Boolean).join("\n\n")}\n`);
    },
    [setDraft],
  );
  // file is the page a quote was taken from, which goes with it.
  const replyWith = useCallback(
    (text, code, file) => {
      addQuote(quote(text, code));
      if (file && onAttach) onAttach({ kind: "file", file }, id);
    },
    [addQuote, onAttach, id],
  );
  // What you might say next, under the latest reply: Claude Code's guess after it.
  const offered = useMemo(() => {
    if (userSettings.promptSuggestions === false || !live?.suggestion) return [];
    return [{ label: live.suggestion, prompt: live.suggestion }];
  }, [live?.suggestion, userSettings.promptSuggestions]);
  const putDraft = useCallback(
    (text) => {
      caretToEnd.current = true;
      setDraft((d) => [d.trimEnd(), text].filter(Boolean).join("\n\n"));
    },
    [setDraft],
  );
  const askInNew = useCallback(
    (text, code, file) => {
      quoted.current = quote(text, code);
      // Added to a new session's box, the page opens one itself.
      if (file && onAttach) onAttach({ kind: "file", file }, "");
      else onStartAdded();
    },
    [onStartAdded, onAttach],
  );
  useEffect(() => {
    if (id || !quoted.current) return;
    addQuote(quoted.current);
    quoted.current = null;
  }, [id]);
  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!caretToEnd.current || !el) return;
    caretToEnd.current = false;
    el.focus({ preventScroll: true });
    el.setSelectionRange(el.value.length, el.value.length);
    el.scrollTop = el.scrollHeight;
  }, [draft]);
  // After the render that shows what was put in, and after a closing palette
  // has handed the focus back.
  useEffect(() => {
    const el = inputRef.current;
    if (!boxFocus || !el) return;
    el.focus({ preventScroll: true });
    el.setSelectionRange(el.value.length, el.value.length);
    el.scrollTop = el.scrollHeight;
  }, [boxFocus]);
  // stick follows the end as the conversation grows; otherwise anchor holds the
  // reader's place, and for a moment after something is opened, opened keeps it
  // in view while it fills. top is where the view last was, and back where to
  // put it once the conversation is in.
  const follow = useRef({ stick: true, anchor: null, opened: null, top: 0, back: null });
  const [away, setAway] = useState(false);
  // Where the reader left each session scrolled up, to come back to there, from
  // another of the hub's folders or a reload too.
  const places = useRef(null);
  places.current ??= loadPlaces();
  useEffect(() => {
    const save = () => {
      const all = loadPlaces();
      for (const [k, v] of places.current) all.delete(k), all.set(k, v);
      try {
        sessionStorage.setItem(PLACES_KEY, JSON.stringify([...all].slice(-50)));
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
  const shown = useRef(null);
  shown.current = { items, live, more };

  const running = live?.running || session?.running || "";
  const shared = !!(live?.shared || session?.shared);
  const readOnly = running === "terminal" && !shared;
  // Not known while dv is out of reach; the rest of live is only what it was.
  // A command run with ! holds the session as a turn does.
  const shellRunning = !!live?.shell && !live.shell.error && !live.shell.stopped;
  // Only waiting on its background work, its turn is over and a message starts the next.
  const busy = ((!!live?.busy && !live.waiting) || shellRunning) && !lost;
  const backgrounded = !!live?.waiting && !lost;
  useEffect(() => {
    if (!lost) onLive?.(live && { busy, waiting: backgrounded });
  }, [busy, backgrounded, !live, lost]);
  // Code added from a conversation goes with that conversation's next message,
  // whichever session Diff and Files are adding to.
  const attachTarget = useMemo(
    () => ({ choices: [{ id, label: "this session" }], target: id, onTarget: () => {} }),
    [id],
  );
  const byTool = useMemo(() => {
    const m = new Map();
    for (const t of threads) if (t.origin?.session === id) m.set(t.origin.tool, [...(m.get(t.origin.tool) || []), t]);
    return m;
  }, [threads, id]);
  // What can be rewound to: a command too, whose output - or a skill's turn - goes with it.
  const prompts = useMemo(() => items.filter((it) => (it.kind === "prompt" || it.kind === "command" || it.kind === "shell") && it.uuid), [items]);

  // Before anything is drawn for the new session, or its first update would
  // be followed to the end.
  useLayoutEffect(() => {
    setError("");
    setPending(carry.current ? [carry.current] : []);
    carry.current = null;
    browse.current = null;
    const place = places.current.get(id);
    follow.current = { stick: true, anchor: null, opened: null, top: 0, back: place && { ...place } };
    setAway(false);
    if (!readOnly && activeRef.current && !phone && takeFocus) focusBox();
  }, [id]);
  // A phone's keyboard would come up over the conversation just opened.
  useEffect(() => {
    if (active && !readOnly && !phone && takeFocus) focusBox();
  }, [active]);
  // A page just opened would put the caret before the draft: it goes back where
  // it was when the page was left - a reload, or another of the hub's folders -
  // else after it all.
  const caretKey = CARET_KEY + (docked ? ":ask" : "");
  const caretPut = useRef(false);
  const focusBox = () => {
    const el = inputRef.current;
    if (!el) return;
    el.focus({ preventScroll: true });
    if (caretPut.current) return;
    caretPut.current = true;
    let was = null;
    try {
      was = JSON.parse(sessionStorage.getItem(caretKey));
    } catch {}
    const n = el.value.length;
    const [from, to] = was?.id === (id || "") ? was.at : [n, n];
    el.setSelectionRange(Math.min(from, n), Math.min(to, n));
  };
  useEffect(() => {
    const save = () => {
      const el = inputRef.current;
      if (!el) return;
      try {
        sessionStorage.setItem(caretKey, JSON.stringify({ id: shownId.current || "", at: [el.selectionStart, el.selectionEnd] }));
      } catch {}
    };
    const onHide = () => document.visibilityState === "hidden" && save();
    window.addEventListener("pagehide", save);
    document.addEventListener("visibilitychange", onHide);
    return () => {
      window.removeEventListener("pagehide", save);
      document.removeEventListener("visibilitychange", onHide);
    };
  }, [caretKey]);

  const said = useMemo(() => {
    const by = new Map();
    const uuids = new Set();
    for (const it of items) {
      const text = it.kind === "shell" ? "!" + it.text : it.kind === "prompt" || it.kind === "command" ? withoutVia(it.text) : null;
      if (text === null) continue;
      by.get(text)?.push(it.key) ?? by.set(text, [it.key]);
      if (it.uuid) uuids.add(it.uuid);
    }
    return { by, uuids };
  }, [items]);
  const seenAs = (text) => new Set(said.by.get(text));
  useEffect(() => {
    const arrived = (m) => said.uuids.has(m.uuid) || (said.by.get(m.text) || []).some((k) => !m.seen.has(k));
    setPending((p) => (p.some(arrived) ? p.filter((m) => !arrived(m)) : p));
  }, [said]);
  // What is on its way in: queued in the session from anywhere - another tab,
  // before a reload - until Claude takes it up, then sent from here until the
  // transcript has it.
  const queued = live?.queued || NO_QUEUED;
  const incoming = useMemo(() => {
    const out = queued.map((q) => ({ ...q, queued: true }));
    // One sent after a message still queued waits behind it, before the
    // server has said so, rather than showing above it as taken up.
    let behind = false;
    for (const m of pending) {
      if (out.some((w) => w.uuid === m.uuid)) behind = true;
      else out.push(behind ? { ...m, behind } : m);
    }
    return out;
  }, [queued, pending]);
  // Nothing said yet: the page's blank session, or one made and not written to.
  // Docked, a question is the way in, so there is no page for starting one.
  const blank = !docked && !items.length && !incoming.length && (!id || (live && !live.found));
  // Up goes back through what was said here, as in the terminal.
  const history = useMemo(() => prompts.map(saidAs).filter((t) => t.trim()), [prompts]);
  const runs = useMemo(() => runsOf(items, !!live?.busy, running), [items, live?.busy, running]);
  // Whether edits show their hunks or just their file is the reader's mood
  // for the repository, so it is kept for it, as last picked.
  const [hunksFolded, setHunksFolded] = usePersisted("hunksFolded", false, { folder: true });
  const pictures = usePictures(id, items, root);
  // What Claude left at work - agents, and commands in the background - over
  // the message box, each opening on what it is doing; peek is the call open.
  const atWork = useAtWork(id, items, !!live?.busy, running);
  const [peek, setPeek] = useState(null);
  const peekItem = peek && items.find((it) => it.toolId === peek);
  const peekAgent = !!peekItem && peekable(peekItem) === "agent";
  const sub = useSession(peekAgent ? id : "", peekAgent ? peek : "");
  const peekRef = useRef(null);
  peekRef.current = peekItem;
  useEffect(() => setPeek(null), [id]);
  const browse = useRef(null); // { i, saved }: the entry shown, and the draft it replaced

  // Whenever the conversation changes size - an update, an edit's diff fetched
  // as it nears the screen, rows drawn, something opened - it is put back to
  // where the reader was. The browser's own scroll anchoring does not hold here.
  const keep = useCallback(() => {
    const el = scrollRef.current;
    // Hidden, everything measures 0: a place taken now would be lost on return.
    if (!el?.clientHeight) return;
    const anchor = follow.current.anchor;
    const a = anchor?.find((a) => a.el.isConnected);
    const moved = a ? offsetIn(el, a.el) - a.at : 0;
    if (Math.abs(moved) < 1) return;
    for (const b of anchor) if (b.el.isConnected) b.at = offsetIn(el, b.el);
    el.scrollTop += moved;
    follow.current.top = el.scrollTop;
  }, []);
  const hold = useCallback(() => {
    const el = scrollRef.current;
    const f = follow.current;
    if (!el?.clientHeight) return;
    if (f.back) {
      const { items, live, more } = shown.current;
      if (!live) return;
      const i = items.findIndex((it) => it.key === f.back.key);
      // The conversation comes end first; the place may be in what is to come.
      if (i < 0 && more) return;
      const item = i >= 0 && itemEls(el)[i];
      f.back.until ??= performance.now() + 3000;
      if (item && performance.now() < f.back.until) {
        const off = () => item.getBoundingClientRect().top - el.getBoundingClientRect().top - f.back.at;
        el.scrollTop += off();
        Object.assign(f, { stick: false, anchor: [{ el: item, at: offsetIn(el, item) }], top: el.scrollTop });
        // Drawn again, its diffs load again: until what is below has, the view
        // may not go down far enough, and until those around it have, it is
        // not laid out as it was. Each time something loads, it goes again.
        if (off() < 1 && !loadingNear(el)) f.back = null;
        return;
      }
      f.back = null;
    }
    if (f.opened && (!f.opened.el.isConnected || performance.now() > f.opened.until)) f.opened = null;
    // Following the end would carry a comment being written out of sight. It
    // holds the view instead, and the end is followed again once it closes.
    const writing = !f.opened && f.stick && commentInView(el);
    if (f.opened || writing) {
      // As much of it as fits, without pushing its top out.
      const box = el.getBoundingClientRect();
      const r = (writing || f.opened.el).getBoundingClientRect();
      const down = Math.min(r.bottom - box.bottom + 12, r.top - box.top - 12);
      if (down > 0) el.scrollTop += down;
      f.top = el.scrollTop;
    } else if (f.stick) {
      el.scrollTop = el.scrollHeight;
      f.top = el.scrollTop;
    } else {
      keep();
    }
  }, [keep]);
  useLayoutEffect(hold, [items, live, incoming]);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el?.firstElementChild) return;
    const ro = new ResizeObserver(hold);
    ro.observe(el.firstElementChild);
    // The view itself shrinks as the message box grows.
    ro.observe(el);
    // What was opened stays where it was clicked, and comes into view as it
    // fills; closing it leaves it where it was.
    const onToggle = (e) => {
      const f = follow.current;
      f.anchor = [{ el: e.target, at: offsetIn(el, e.target) }];
      f.opened = e.detail.open ? { el: e.target, until: performance.now() + 1500 } : null;
    };
    // Until the reader scrolls themselves.
    const onReader = () => {
      follow.current.opened = follow.current.back = null;
    };
    el.addEventListener("dv:toggle", onToggle);
    el.addEventListener("wheel", onReader, { passive: true });
    el.addEventListener("pointerdown", onReader);
    el.addEventListener("keydown", onReader);
    return () => {
      ro.disconnect();
      el.removeEventListener("dv:toggle", onToggle);
      el.removeEventListener("wheel", onReader);
      el.removeEventListener("pointerdown", onReader);
      el.removeEventListener("keydown", onReader);
    };
  }, [available, hold, blank]);
  const onScroll = () => {
    const el = scrollRef.current;
    const f = follow.current;
    if (!el.clientHeight) return;
    findUnder();
    // The last session's conversation giving way, not the reader.
    if (f.back || !live) return;
    const below = el.scrollHeight - el.scrollTop - el.clientHeight;
    // Only scrolling up leaves the end. Otherwise a diff that loaded after the
    // view went to the end, but before the event for that came, would read as
    // the reader having moved away from it.
    f.stick = below < 8 || (f.stick && !f.opened && el.scrollTop >= f.top - 1);
    f.top = el.scrollTop;
    if (f.stick) {
      f.anchor = null;
      if (below >= 8) hold();
    } else {
      // What grew in the frame this scroll came in, before taking a new place.
      keep();
      f.anchor = anchorOf(el);
    }
    places.current.set(id, f.stick ? null : placeOf(el, f.anchor, items));
    setAway(el.scrollHeight - el.scrollTop - el.clientHeight > 150);
  };
  // What came before shows above, the view holding on to what was at the top.
  const showEarlier = () => {
    const el = scrollRef.current;
    const first = el && itemEls(el)[0];
    if (first) Object.assign(follow.current, { stick: false, opened: null, back: null, anchor: [{ el: first, at: offsetIn(el, first) }] });
    setFromBy((by) => ({ ...by, [id]: earlier.next }));
  };
  const toLatest = () => {
    const el = scrollRef.current;
    el.scrollTop = el.scrollHeight;
    follow.current = { stick: true, anchor: null, opened: null, top: el.scrollTop };
  };

  // Your messages are easy to scroll past in a long session: the one the view
  // is under, once it is out of sight, is named over the conversation, and [
  // and ] step between them.
  const [under, setUnder] = useState(null); // { text }
  const yours = () => [...(scrollRef.current?.querySelectorAll(".agent-log > .agent-prompt:not(.pending)") || [])];
  const findUnder = () => {
    const el = scrollRef.current;
    const all = yours();
    // Under the bar's own height, a message counts as reached.
    const top = el.getBoundingClientRect().top + UNDER_PX;
    let lo = 0;
    let hi = all.length - 1;
    let at = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (all[mid].getBoundingClientRect().top <= top) (at = mid), (lo = mid + 1);
      else hi = mid - 1;
    }
    const p = all[at];
    const out = p && p.getBoundingClientRect().bottom < top - UNDER_PX + 8;
    const text = out ? promptLine(p) : null;
    setUnder((u) => (u?.text === text && u?.at === at ? u : text === null ? null : { text, at }));
  };
  const toYours = (dir) => {
    const el = scrollRef.current;
    if (!el) return;
    const top = el.getBoundingClientRect().top;
    const all = yours();
    const to = dir < 0 ? all.findLast((p) => p.getBoundingClientRect().top < top - 4) : all.find((p) => p.getBoundingClientRect().top > top + UNDER_PX);
    if (!to) return dir > 0 && toLatest();
    Object.assign(follow.current, { opened: null, back: null });
    el.scrollTop += to.getBoundingClientRect().top - top - 18; // clear of the strip under the header
  };
  useEffect(() => setUnder(null), [id]);
  const step = useRef();
  step.current = toYours;
  useEffect(() => {
    const onKey = (e) => {
      if (!activeRef.current || peekRef.current || (e.key !== "[" && e.key !== "]") || e.metaKey || e.ctrlKey || e.altKey || isTyping(e.target)) return;
      if (document.querySelector(".backdrop, .prompt-backdrop:not([hidden])")) return;
      e.preventDefault();
      step.current(e.key === "]" ? 1 : -1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  // Ctrl/Cmd+Down goes to the end of the conversation, from the message box
  // too, which is why it is taken on the way down. At the end already, the box
  // keeps the key.
  const latest = useRef();
  latest.current = toLatest;
  useEffect(() => {
    const onKey = (e) => {
      if (!activeRef.current || e.key !== "ArrowDown" || !(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey) return;
      const el = scrollRef.current;
      if (!el || el.scrollHeight - el.scrollTop - el.clientHeight < 8) return;
      if (document.querySelector(".backdrop, .prompt-backdrop:not([hidden])")) return;
      e.preventDefault();
      e.stopPropagation();
      latest.current();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);
  // Alt+N starts a session, since the browser keeps Ctrl+N. Read by code, as
  // Option+N on a Mac types a dead key.
  useEffect(() => {
    const onKey = (e) => {
      if (!activeRef.current || e.code !== "KeyN" || !e.altKey || e.metaKey || e.ctrlKey || e.shiftKey) return;
      if (document.querySelector(".backdrop, .prompt-backdrop:not([hidden])")) return;
      e.preventDefault();
      e.stopPropagation();
      onStart();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onStart]);

  // A comment's way back to the edit it was left on.
  useEffect(() => {
    if (!reveal?.tool || !items.length) return;
    const el = document.getElementById("tool-" + reveal.tool);
    if (!el) {
      // Before what is shown, maybe; items changing comes back here.
      if (earlier) setFromBy((by) => ({ ...by, [id]: "all" }));
      return;
    }
    follow.current = { stick: false, anchor: null, opened: null, top: 0 };
    el.scrollIntoView({ block: "center" });
  }, [reveal, items.length]);

  // The message shows at once, and from the blank session is carried into the
  // one made for it.
  // words are sent in place of the box's, and go back in it if it fails: a
  // prompt picked, or a question asked from the code.
  const send = async (words, checked = false) => {
    const typed = typeof words === "string" ? words : draft;
    if (lost) return; // the note over the box says why; the draft stays
    // What is looked at goes with a question, never as one.
    if (!typed.trim() && !images.length && !attached.some((a) => a.kind !== "looking")) return;
    sentAt.current = Date.now();
    if (uploadsHere.length) return setError("Wait for the files being added.");
    if (typed.startsWith("!")) return runShell(typed.slice(1).trim());
    // A command goes alone; what was added and the pictures wait in the box for the next message.
    const command = commandOf(typed, commands);
    if (command?.name === "clear") {
      setDraft("");
      onStart();
      return;
    }
    // What looks like a secret, and isn't masked, is asked about first.
    if (!command && !checked && typed.length >= 20 && userSettings.askLooseSecrets !== false) {
      const { found, names } = await api.secretScan(typed).catch(() => ({ found: [] }));
      if (found.length) return setLoose({ found, names, words });
    }
    const text = command ? command.text : composeMessage(hashesAsSecrets(typed), attached, threads);
    const pictures = command ? NO_IMAGES : images;
    if ((!text && !pictures.length) || readOnly) return;
    setError("");
    const uuid = newUUID();
    // What was looked at is the view's to say again, not the box's to keep.
    sent.current.set(uuid, { draft: typed, attached: command ? [] : attached.filter((a) => a.kind !== "looking"), images: pictures });
    const entry = { text, uuid, pictures, seen: seenAs(text), command: !!command };
    carry.current = id ? null : entry;
    setPending((p) => [...p, entry]);
    setDraft("");
    if (!command) {
      setImages(() => NO_IMAGES);
      onClearAttached();
    }
    browse.current = null;
    Object.assign(follow.current, { stick: true, anchor: null, opened: null, back: null });
    let to = id;
    try {
      to ||= await onNew();
      const start = id ? null : { ...startWith, ...picks };
      if (start && Object.keys(start).length) {
        await api.agentSettings(to, start);
        setPicks({});
      }
      // Remembered on starting rather than on picking, which Shift+Tab does on
      // its way past each mode. Plan is for the one task.
      if (!id && !docked && picks.mode && picks.mode !== "plan") {
        setPicked((all) => ({ ...all, "": { ...(all[""] || NO_PICKED), mode: picks.mode } }));
      }
      if (!id && temporaryNew && !docked) {
        await api.agentTemporary(to, true);
        onTemporaryNew(false);
      }
      await api.agentSend(to, text, uuid, pictures.map(({ mediaType, data }) => ({ mediaType, data })));
      // Taking a message back rewinds to before it, which does not undo a command.
      if (!command) {
        lastSent.current = { session: to, uuid, at: Date.now(), queued: busy };
        setJustSent(uuid);
      }
      onChanged();
    } catch (e) {
      carry.current = null;
      putBack([entry], to || "");
      setError(e.message);
    }
  };
  // What the box holds goes along with a prompt picked or a question asked.
  const withDraft = (text) => [text, draft].filter((t) => t.trim()).join("\n\n");
  // A question asked from the code. The panel comes and goes with the view in
  // it, so each is sent once, whatever mounts it.
  useEffect(() => {
    if (!sendNow || sendNow.n === sentNow) return;
    sentNow = sendNow.n;
    send(withDraft(sendNow.text));
  }, [sendNow]);
  // runShell is the terminal's !: dv runs the command, and the agent is sent it
  // with what it printed. What was added and the pictures wait for the next message.
  const runShell = async (command) => {
    if (!command || readOnly) return;
    setError("");
    const uuid = newUUID();
    const entry = { text: "!" + command, uuid, shell: command, seen: seenAs("!" + command) };
    sent.current.set(uuid, { draft, attached: [], images: NO_IMAGES });
    carry.current = id ? null : entry;
    setPending((p) => [...p, entry]);
    setDraft("");
    browse.current = null;
    Object.assign(follow.current, { stick: true, anchor: null, opened: null, back: null });
    let to = id;
    try {
      to ||= await onNew();
      await api.agentShell(to, command, uuid);
      onChanged();
    } catch (e) {
      carry.current = null;
      putBack([entry], to || "");
      setError(e.message);
    }
  };
  // A command stopped, or that could not reach the agent, comes back to the box.
  useEffect(() => {
    const s = live?.shell;
    const entry = (s?.error || s?.stopped) && pending.find((w) => w.uuid === s.uuid);
    if (!entry) return;
    putBack([entry], id);
    if (s.error) setError(s.error);
  }, [live?.shell?.error, live?.shell?.stopped]);
  // compactNow is the terminal's /compact, sent without touching the box.
  const compactNow = async () => {
    const entry = { text: "/compact", uuid: newUUID(), seen: seenAs("/compact"), command: true };
    setError("");
    setPending((p) => [...p, entry]);
    Object.assign(follow.current, { stick: true, anchor: null, opened: null, back: null });
    try {
      await api.agentSend(id, entry.text, entry.uuid, []);
      onChanged();
    } catch (e) {
      setPending((p) => p.filter((w) => w !== entry));
      setError(e.message);
    }
  };
  useEffect(() => {
    if (!justSent) return;
    const t = setTimeout(() => setJustSent(null), takeBackMs);
    return () => clearTimeout(t);
  }, [justSent]);

  // addFiles sends a picture Claude can look at as one. Anything else - or a
  // picture too big to send - is saved into the folder and goes as a file the
  // agent reads there.
  const addFiles = async (files) => {
    const to = id || "";
    for (const file of files) {
      if (IMAGE_TYPES.includes(file.type)) {
        try {
          const img = await readImage(file);
          setImages((list) => [...list, img], to);
          continue;
        } catch {}
      }
      const up = { key: newUUID(), name: file.name, to };
      setUploads((list) => [...list, up]);
      try {
        const a = { kind: "file", file: (await api.agentUpload(file)).path };
        onRestoreAttached(to, [{ ...a, key: attachKey(a) }]);
      } catch (e) {
        setError(e.message);
      } finally {
        setUploads((list) => list.filter((x) => x !== up));
      }
    }
  };

  // putBack returns messages to the box they were sent from: their words, the
  // pictures and what was added with them. to is the session whose box it is,
  // "" for the blank one.
  const putBack = async (messages, to) => {
    const from = id;
    setPending((p) => p.filter((w) => !messages.some((m) => m.uuid === w.uuid)));
    setJustSent(null);
    const words = [];
    const pictures = [];
    for (const m of messages) {
      if (lastSent.current?.uuid === m.uuid) lastSent.current = null;
      const s = sent.current.get(m.uuid) || (await readBack(m, from, threads));
      words.push(s.draft);
      pictures.push(...s.images);
      if (s.attached.length) onRestoreAttached(to, s.attached);
    }
    // In the order they were sent, ahead of any already in the box, as the words are.
    if (pictures.length) setImages((list) => [...pictures, ...list], to);
    const put = (old) => [...words, old].filter((t) => t.trim()).join("\n\n");
    // The box's draft follows the session on screen, which may have moved on
    // since this was called.
    if (to === (shownId.current || "")) setDraft(put);
    else {
      const key = "draft:" + (to || (docked ? "ask" : "new"));
      setPref("repo", key, put(readPref("repo", key, "")), "");
    }
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  // Messages still waiting for the step Claude is on come back to be edited.
  const takeBackQueued = async () => {
    const back = [];
    for (const q of queued) {
      const r = await api.agentUnqueue(id, q.uuid).catch(() => null);
      if (r?.cancelled) back.push(q);
    }
    if (back.length) putBack(back, id);
  };
  // One of them, on a phone: back to the box, or dropped.
  const taking = useRef(new Set()); // asked for, so a second tap asks again for nothing
  const takeBackOne = async (q, keep) => {
    if (taking.current.has(q.uuid)) return;
    taking.current.add(q.uuid);
    const r = await api.agentUnqueue(id, q.uuid).catch((e) => ({ error: e.message }));
    taking.current.delete(q.uuid);
    if (r.error) return setError(r.error);
    if (!r.cancelled) return setError(`${name} has already read it.`);
    if (keep) return putBack([q], id);
    setPending((p) => p.filter((w) => w.uuid !== q.uuid));
    sent.current.delete(q.uuid);
    if (lastSent.current?.uuid === q.uuid) lastSent.current = null;
  };

  // A message that started a turn a moment ago is taken back once Claude has
  // stopped and the transcript has it: the conversation goes back to before
  // it, and so does any file it got as far as changing.
  const takeBack = (s) => {
    lastSent.current = null;
    setUndoing({ uuid: s.uuid, until: Date.now() + 10_000 });
    if (busy) api.agentInterrupt(id).catch(() => {});
  };
  useEffect(() => {
    if (!undoing) return;
    const i = items.findIndex((it) => it.uuid === undoing.uuid);
    if (i < 0 || busy) {
      const t = setTimeout(() => {
        setUndoing(null);
        setError(`Could not take the message back: ${name} has not stopped. Esc Esc rewinds to before it once it has.`);
      }, undoing.until - Date.now());
      return () => clearTimeout(t);
    }
    setUndoing(null);
    const prompt = items[i];
    const code = items.slice(i + 1).some((it) => it.result?.edited);
    rewind(prompt, { conversation: true, code });
  }, [undoing, items, busy]);

  const interrupt = () => api.agentInterrupt(id).catch((e) => setError(e.message));
  const tapStop = () => Date.now() - sentAt.current >= STOP_ARMS_MS && interrupt();
  // Saying no leaves the agent going, so stopping while it asks is both: no to
  // everything waiting, which lets it read again, and then the interrupt.
  const stopAsked = async () => {
    try {
      for (const r of waiting) await api.claudeAnswer(r.id, { allowed: false });
      await api.agentInterrupt(id);
    } catch (e) {
      setError(e.message);
    }
  };
  // With no session yet, the mode picked waits for the one the first message
  // starts; the model and effort are the remembered ones below.
  const [picks, setPicks] = useState({});
  // The model, effort and mode last picked, where a new session starts:
  // { "": { model, effort, mode } }, keyed as when dv ran more than one agent.
  const [picked, setPicked] = usePref("user", "newModel", NO_PICKED);
  // Only what the agent still offers: a model it has dropped, or an effort that
  // model no longer takes, is not asked for - dv would turn it down, as would
  // the agent. Until it has answered with its models, nothing is.
  // Docked, it starts as Settings say instead.
  const startWith = useMemo(() => {
    const want = (docked ? startAs : picked[""]) || NO_PICKED;
    const on = models.find((c) => c.id === (want.model || ""));
    // Settings name it on purpose, so it goes even before the agent has said what it offers.
    const unknown = docked && !models.length;
    const start = {};
    // "" is the agent's own model, which a session starts on anyway.
    if (want.model && (on || unknown)) start.model = want.model;
    if (want.effort && (on?.efforts?.includes(want.effort) || unknown)) start.effort = want.effort;
    if (want.mode && (docked || modes.some((m) => m.id === want.mode))) start.mode = want.mode;
    return start;
  }, [picked, models, modes, docked, startAs]);
  const temporary = id ? !!session?.temporary : temporaryNew;
  const toggleTemporary = () => {
    if (!id) return onTemporaryNew(!temporary);
    api.agentTemporary(id, !temporary).then(onChanged, (e) => setError(e.message));
  };
  const kept = !!session?.kept;
  const toggleKept = () => api.agentKeep(id, !kept).then(onChanged, (e) => setError(e.message));
  const share = () => {
    const ask = "Talk to this session here as well as in its terminal? Neither sees what's said in the other. Closing it here leaves it to the terminal again.";
    if (confirm(ask)) api.agentShare(id).then(onChanged, (e) => setError(e.message));
  };
  const shareLink = (
    <>
      {" "}
      <button className="link" onClick={share}>
        Talk to it here anyway
      </button>
    </>
  );
  // A model or effort picked for the session to come is where the next one
  // starts too; one picked in a session under way is that conversation's own.
  // The mode is remembered once the session starts in it, see send.
  const settings = (patch) => {
    if (id) return api.agentSettings(id, patch).catch((e) => setError(e.message));
    // Docked, a pick is for this conversation alone: Settings say how the next starts.
    if (docked) return setPicks((p) => ({ ...p, ...patch }));
    const { mode, ...pick } = patch;
    if (Object.keys(pick).length) {
      setPicked((all) => {
        const next = { ...(all[""] || NO_PICKED), ...pick };
        // As a session does: an effort the new model does not take is dropped.
        const m = pick.model !== undefined && models.find((c) => c.id === pick.model);
        if (m && !m.efforts?.includes(next.effort)) delete next.effort;
        return { ...all, "": next };
      });
    }
    if (mode !== undefined) setPicks((p) => ({ ...p, mode }));
  };

  // The picker has every message, those from before the compaction the page
  // shows from fetched as it opens: what is on the page lists at once.
  const [allPrompts, setAllPrompts] = useState(null); // { id, list }
  const picking = !!rewinding && !rewinding.prompt;
  useEffect(() => {
    if (!picking || !earlier) return;
    let gone = false;
    api.agentPrompts(id).then((r) => gone || setAllPrompts({ id, list: r.prompts || [] }), () => {});
    return () => {
      gone = true;
    };
  }, [picking, id]);
  const rewindable = useMemo(() => {
    if (!earlier || allPrompts?.id !== id) return prompts;
    const shown = new Set(prompts.map((p) => p.key));
    return [...allPrompts.list.filter((p) => !shown.has(p.key)).map((p) => ({ ...p, compacted: true })), ...prompts];
  }, [prompts, allPrompts, earlier, id]);

  const rewind = async (prompt, how) => {
    setRewinding(null);
    setError("");
    try {
      // Back past the first message there is no conversation left to keep:
      // the blank session starts again, and this one is put away.
      const first = !prompt.before && how.conversation;
      if (!first || how.code) await api.agentRewind(id, { prompt: prompt.uuid, before: prompt.before, conversation: how.conversation && !first, code: how.code });
      if (first) {
        await api.agentOpen(id, false);
        onSelect("");
      }
      // The message comes back to be edited, as the terminal does it.
      if (how.conversation) putBack([prompt], first ? "" : id);
      onChanged();
    } catch (e) {
      setError(e.message);
    }
  };

  // Editing a message is rewinding the conversation alone to before it, the
  // message coming back to change. Steady, for the memoised rows.
  const editRef = useRef();
  editRef.current = (prompt) => rewind(prompt, { conversation: true, code: false });
  const editPrompt = useCallback((prompt) => editRef.current(prompt), []);
  // editedSince is whether a turn after the message changed files, which an
  // edit leaves as they are with the agent no longer knowing it did.
  const editedSince = (prompt) => {
    const i = items.findIndex((it) => it.key === prompt.key);
    return i >= 0 && items.slice(i + 1).some((it) => it.kind === "tool" && it.result?.edited);
  };

  // Esc twice picks a message to rewind to, as in the terminal. Once, it takes
  // back what is queued, or a message sent a moment ago; otherwise, while
  // Claude works, it stops it.
  const lastEsc = useRef(0);
  const escape = useRef();
  escape.current = () => {
    if (peekRef.current) return setPeek(null);
    const now = Date.now();
    if (now - lastEsc.current < DOUBLE_ESC_MS) {
      lastEsc.current = 0;
      if (!readOnly && (prompts.length || earlier)) setRewinding({});
      return;
    }
    lastEsc.current = now;
    if (readOnly || lost) return;
    // A request waiting holds the turn, so an interrupt alone would not reach
    // the agent: Esc says no to what is asked and then stops it, as it does in
    // the terminal. The buttons keep their own meanings, plans included.
    if (waiting.length) {
      stopAsked();
      lastEsc.current = 0;
      return;
    }
    if (!undoLast()) {
      if (busy && (running === "dv" || shellRunning)) interrupt();
      return;
    }
    lastEsc.current = 0;
  };
  // Takes back what is queued, or the message sent a moment ago, reporting
  // whether there was one.
  const undoLast = () => {
    const s = lastSent.current;
    if (queued.length) takeBackQueued();
    else if (s?.session === id && !s.queued && Date.now() - s.at < takeBackMs && running === "dv") takeBack(s);
    else return false;
    return true;
  };
  // Undo is on the message itself, which may be queued behind others.
  const undoSent = (uuid) => {
    const q = queued.find((w) => w.uuid === uuid);
    if (q) takeBackOne(q, true);
    else undoLast();
  };
  const onEscape = useCallback(() => escape.current(), []);
  useEffect(() => {
    const onKey = (e) => {
      if (!activeRef.current || e.key !== "Escape" || e.shiftKey || isTyping(e.target)) return;
      if (document.querySelector(".backdrop, .prompt-backdrop:not([hidden])")) return;
      // Beside a page of its own, Esc is the page's unless the reader is in here.
      if (!takeFocus && !paneRef.current?.contains(e.target)) return;
      onEscape();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onEscape, takeFocus]);

  // Up, on the box's first line, brings back what is queued, else steps back
  // through what was said; Down steps forward again, to the draft it replaced.
  const recall = (e) => {
    const el = e.currentTarget;
    if (e.altKey || e.metaKey || e.ctrlKey || e.shiftKey || el.selectionStart !== el.selectionEnd) return;
    const b = browse.current?.i < history.length && draft === history[browse.current.i] ? browse.current : null;
    if (e.key === "ArrowUp") {
      if (draft.lastIndexOf("\n", el.selectionStart - 1) >= 0) return;
      if (!draft.trim() && queued.length) {
        e.preventDefault();
        takeBackQueued();
        return;
      }
      const at = b ? b.i : draft.trim() ? 0 : history.length;
      if (at === 0) return;
      e.preventDefault();
      browse.current = { i: at - 1, saved: b ? b.saved : draft };
      setDraft(history[at - 1]);
      requestAnimationFrame(() => el.setSelectionRange(0, 0));
    } else if (e.key === "ArrowDown" && b) {
      if (draft.indexOf("\n", el.selectionEnd) >= 0) return;
      e.preventDefault();
      browse.current = b.i + 1 < history.length ? { i: b.i + 1, saved: b.saved } : null;
      setDraft(browse.current ? history[b.i + 1] : b.saved);
    }
  };

  // Until a session starts, it is on what was last picked for its agent, and
  // otherwise in whatever the user's settings start it in.
  const asked = id ? live : { ...startWith, ...picks };
  // Shift+Tab steps the picker at once, and only the mode it stops on goes to
  // Claude Code: stepping through plan mode mid-turn would put Claude in it.
  const [stepping, setStepping] = useState(null); // { id, mode, sent }
  const stepTimer = useRef(null);
  const mode = (stepping?.id === id && stepping.mode) || asked?.mode || defaultMode || "default";
  useEffect(() => {
    if (stepping?.sent && (stepping.id !== id || asked?.mode === stepping.mode)) setStepping(null);
  }, [stepping, id, asked?.mode]);
  const cycleMode = () => {
    const i = modes.findIndex((m) => m.id === mode);
    const next = modes[(i + 1) % modes.length].id;
    if (!id) return settings({ mode: next });
    setStepping({ id, mode: next });
    clearTimeout(stepTimer.current);
    stepTimer.current = setTimeout(() => {
      api.agentSettings(id, { mode: next }).then(
        () => setStepping((s) => (s?.mode === next ? { ...s, sent: true } : s)),
        (e) => {
          setError(e.message);
          setStepping(null);
        },
      );
    }, MODE_SETTLE_MS);
  };
  const pickMode = (m) => {
    clearTimeout(stepTimer.current);
    setStepping(null);
    settings({ mode: m });
  };
  const [modelNames] = usePref("user", "modelNames", NO_NAMES);
  const modelChoices = useMemo(() => choicesOf(models, modelNames), [models, modelNames]);
  // Claude's ids read as names; Codex's are named by its own list; any by the user's own name for it.
  const nameOf = (model) =>
    modelChoices.find((m) => modelNames[m.id] && sameModel(m.model, model))?.label ||
    (/^claude-/.test(model || "") ? prettyModel(model) : modelChoices.find((m) => sameModel(m.model, model))?.label || model);
  // Claude Code offers only the latest of each kind. A session put on an older
  // one with /model lists it too, taking the levels of its kind's latest.
  const using = live?.using;
  const offList = useMemo(() => {
    if (!using || !modelChoices.length || modelChoices.some((m) => m.id === using || sameModel(m.model, using))) return null;
    const kind = (m) => (m || "").replace(/-\d.*$/, "");
    const like = modelChoices.find((m) => m.model && kind(m.model) === kind(using));
    return { id: using, model: using, label: nameOf(using), tag: "this session", efforts: like?.efforts };
    // nameOf reads only modelChoices.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [modelChoices, using]);
  // As the user arranged them in Settings, Models.
  const [modelOrder] = usePref("user", "modelOrder", NO_ORDER);
  const choices = useMemo(() => inOrder(offList ? [...modelChoices, offList] : modelChoices, modelOrder), [modelChoices, offList, modelOrder]);
  // The model the session is on: what it reports once running, else what was
  // asked for, else - resumed - what the transcript was last answered on.
  const chosen = choices.find((m) => m.id === (asked?.model || ""));
  const onModel =
    (using && choices.find((m) => m.id === using || sameModel(m.model, using))) ||
    (!live?.model && live?.lastModel && choices.find((m) => sameModel(m.model, live.lastModel))) ||
    chosen;
  const modelLabel = nameOf(live?.using) || (!live?.model && live?.lastModel && (onModel?.label || nameOf(live.lastModel))) || chosen?.label || asked?.model;
  const effort = live?.effortUsing || asked?.effort || onModel?.effort || "";
  // Taken off the menu in Settings, but for the one the session is on. Once
  // something is said, a session stays with its agent: agy's models or Claude
  // Code's, as neither takes up the other's conversation.
  const [hiddenModels] = usePref("user", "hiddenModels", NO_HIDDEN);
  const agyOnly = live?.found ? live.agent === "agy" : null;
  const shownChoices = useMemo(
    () =>
      choices.filter(
        (c) => (!hiddenModels.includes(c.id) || c.id === onModel?.id) && (agyOnly === null || c.id.startsWith("agy/") === agyOnly),
      ),
    [choices, hiddenModels, onModel?.id, agyOnly],
  );

  // Asked here, where the terminal would ask it, one at a time.
  const waiting = requests.filter((r) => r.session === id);
  const ask = waiting[0];
  const [drafts, setDrafts] = useState({}); // request id -> { note, comments }
  // The message box gives way to a request as the terminal's does, but not
  // with a message half written, where a digit typed next would answer it.
  // A board ticket's agent is the one being talked to there, so it does too.
  const grabFocus = () => {
    const a = document.activeElement;
    return (activeRef.current || (active && replies)) && (!a || a === document.body || (a === inputRef.current && !a.value));
  };
  // Nor while the reader is pressing keys: an empty box is also where Shift+Tab
  // steps the mode, and the next one would answer the request instead. It shows
  // at once, and has the keys once they stop.
  const lastKey = useRef(0);
  useEffect(() => {
    const onKey = () => (lastKey.current = performance.now());
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);
  const [settled, setSettled] = useState(null); // the request that has the keys
  useEffect(() => {
    if (!ask) return;
    let t;
    const wait = () => {
      const left = lastKey.current + KEYS_SETTLE_MS - performance.now();
      if (left <= 0) setSettled(ask.id);
      else t = setTimeout(wait, left);
    };
    wait();
    return () => clearTimeout(t);
  }, [ask?.id]);
  useEffect(() => {
    const a = document.activeElement;
    if (activeRef.current && !ask && !readOnly && !phone && (!a || a === document.body)) inputRef.current?.focus({ preventScroll: true });
  }, [ask?.id]);
  // Coming back to the window lands in the message box too, unless a field or
  // a window has the focus. Not on a touch screen, where it brings up the keyboard.
  useEffect(() => {
    if (ask || readOnly || matchMedia("(pointer: coarse)").matches) return;
    const onFocus = () => {
      if (!activeRef.current || isTyping(document.activeElement) || document.querySelector(".backdrop, .prompt-backdrop:not([hidden])")) return;
      inputRef.current?.focus({ preventScroll: true });
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [ask?.id, readOnly]);

  // c and a act on the edit line under the pointer, as they do in Diff.
  useEffect(() => {
    const onKey = (e) => {
      if (!activeRef.current || (e.key !== "c" && e.key !== "a") || e.metaKey || e.ctrlKey || e.altKey || isTyping(e.target)) return;
      if (document.querySelector(".backdrop, .prompt-backdrop:not([hidden])")) return;
      const cell = document.querySelector(".agent-edit [data-line][data-side]:hover");
      if (!cell) return;
      e.preventDefault();
      const ev = commentEvent(cell);
      cell.closest(".agent-edit").dispatchEvent(e.key === "c" ? ev : new CustomEvent("dv:attach", { detail: ev.detail }));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // The box grows with what is written in it, to a point. Its card holds its
  // height while the box is measured: collapsed, the box would let the
  // conversation grow for a moment, and the view would slip off its end.
  // Hidden, as the view is while another is shown, it would measure as
  // nothing and keep that once shown: it is measured again then instead.
  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el || !el.clientWidth) return;
    const card = el.parentElement;
    card.style.minHeight = card.offsetHeight + "px";
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, 320) + "px";
    card.style.minHeight = "";
  }, [draft, blank, readOnly, lost, active, phone && ask && drafts[ask.id]?.note]);

  const [dropping, setDropping] = useState(false);
  const [peekKey, setPeekKey] = useState(null); // the added thing whose text is shown under the chips
  const fileRef = useRef(null);
  const canSend = !!(draft.trim() || images.length || attached.some((a) => a.kind !== "looking"));
  // A phone's keyboard shows Enter as a new line, and there the button sends.
  const enterSends = !useMedia(TOUCH);
  const command = useMemo(() => commandOf(draft, commands), [draft, commands]);
  const shell = draft.startsWith("!");
  const menuRef = useRef(null);
  useEffect(() => {
    menuRef.current?.children[pick]?.scrollIntoView({ block: "nearest" });
  }, [pick]);
  // putSecret has #name in the box where the # being written was, from start.
  const putSecret = (name, start, end) => {
    const put = `#${name} `;
    setDraft((d) => d.slice(0, start) + put + d.slice(end));
    setCaret(start + put.length);
    requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.setSelectionRange(start + put.length, start + put.length);
    });
  };
  const complete = (c) => {
    if (c.newSnippet) openSettings("agent", ".modal.settings .snippets-head");
    else if (c.snippet) {
      const start = caret - semi[0].trimStart().length;
      const at = start + c.snippet.text.length;
      setDraft((d) => d.slice(0, start) + c.snippet.text + d.slice(caret));
      setCaret(at);
      requestAnimationFrame(() => inputRef.current?.setSelectionRange(at, at));
    } else if (c.secret || c.newSecret) {
      const start = caret - hash[0].length + (hash[0].startsWith("#") ? 0 : 1);
      // A new one is named as written so far, and put in the box once masked.
      if (c.newSecret) setMasking({ name: c.as, put: (name) => putSecret(name, start, start + hash[0].trimStart().length) });
      else putSecret(c.name, start, caret);
    } else setDraft(`/${c.name} `);
    inputRef.current?.focus();
  };
  const pasteFiles = (e) => {
    const files = filesIn(e.clipboardData);
    if (!files.length) return;
    if (!e.clipboardData.getData("text/plain")) e.preventDefault();
    addFiles(files);
  };
  // The box's parts both of its layouts draw: the commands a slash offers,
  // what goes with the message, and what a command or ! does.
  const commandMenu = suggestions.length > 0 && (
    <div className="model-list up command-menu" ref={menuRef}>
      {suggestions.map((c, i) => (
        <button
          key={(c.snippet ? ";" : "") + c.name}
          className={cx(i === pick && "on")}
          onMouseDown={(e) => e.preventDefault()}
          onMouseMove={() => setPick(i)}
          onClick={() => complete(c)}
        >
          {c.secret ? (
            <>
              <span className="model-name">
                #{c.name} <span className="secret-chip">{c.secret.preview}</span>
              </span>
              <span className="model-note">{c.secret.from ? `From ${c.secret.from}` : "The model is sent a placeholder; commands it runs get the value"}</span>
            </>
          ) : c.newSecret ? (
            <span className="model-name">{c.as ? `Mask a new secret as #${c.as}…` : "Mask a new secret…"}</span>
          ) : c.snippet ? (
            <>
              <span className="model-name">;{c.name}</span>
              <span className="model-note">{c.snippet.text}</span>
            </>
          ) : c.newSnippet ? (
            <>
              <span className="model-name">Add snippets…</span>
              <span className="model-note">Text you keep in Settings, put in by name after a ;</span>
            </>
          ) : (
            <>
              <span className="model-name">
                /{c.name}
                {c.argumentHint && <span className="command-args"> {c.argumentHint}</span>}
              </span>
              {c.description && <span className="model-note">{c.description}</span>}
            </>
          )}
        </button>
      ))}
    </div>
  );
  const peeked = attached.find((a) => a.key === peekKey);
  const showSent = (a) => () => setPeekKey((k) => (k === a.key ? null : a.key));
  const attachedRow = (attached.length > 0 || images.length > 0 || uploadsHere.length > 0 || lookingBack) && (
    <>
    <div className={cx("agent-attached", (command || shell) && "held")}>
      {images.map((img) => (
        <span className="agent-image-chip" key={img.key} title={img.name || "Image"}>
          <img src={dataURL(img)} alt="" />
          <button className="agent-chip-x" onClick={() => setImages((list) => list.filter((x) => x !== img))} title="Leave it out">
            <IconX size={10} />
          </button>
        </span>
      ))}
      {attached.map((a) => {
        const t = a.kind === "thread" ? threads.find((x) => x.id === a.threadId) : null;
        if (a.kind === "thread" && !t) return null;
        if (a.kind === "looking")
          return <Chip key={a.key} kind="looking" label={a.label} title={`${a.title} Click to see what goes.`} on={a.key === peekKey} onClick={showSent(a)} onRemove={() => onDetach(a.key)} />;
        return (
          <Chip
            key={a.key}
            kind={a.kind === "lines" ? "code" : a.kind === "thread" ? "comment" : a.kind === "note" ? "note" : "file"}
            path={t ? t.file : a.file}
            lines={t ? span(t.startLine, t.endLine) : a.kind === "lines" || a.kind === "note" ? span(a.start, a.end) : ""}
            on={a.key === peekKey}
            onClick={showSent(a)}
            onRemove={() => onDetach(a.key)}
          />
        );
      })}
      {lookingBack && (
        <span className="agent-chip looking off" title="Left out of your message: click to put it back">
          <button className="agent-chip-label" onClick={lookingBack.onBack}>
            <IconPlus size={9} /> <span className="dim">Looking at </span>
            {lookingBack.label}
          </button>
        </span>
      )}
      {uploadsHere.map((u) => (
        <span className="agent-chip adding" key={u.key} title={`Saving ${u.name} into the folder`}>
          <span className="agent-chip-label">{u.name}</span>
        </span>
      ))}
      {attached.length > 1 && (
        <button className="link" onClick={onClearAttached}>
          Clear
        </button>
      )}
      {(command || shell) && <span className="agent-attached-held">Kept for your next message</span>}
    </div>
    {peeked && (
      <div className="agent-peek">
        <div className="agent-peek-head">
          <span>{peeked.kind === "looking" ? "Goes with your message, read again as it is sent" : "Goes with your message"}</span>
          <span className="spacer" />
          {peeked.kind !== "looking" && (
            <button className="link" onClick={() => onJump(peeked)}>
              Go to it
            </button>
          )}
          <button className="ghost" onClick={() => setPeekKey(null)} title="Close">
            <IconX size={11} />
          </button>
        </div>
        <pre className="agent-sent-raw">{contextPart(peeked, threads, true)}</pre>
      </div>
    )}
    </>
  );
  const commandNote = command && !suggestions.length ? (
    <div className="composer-command" title={command.description}>
      <span className="composer-command-name">/{command.name}</span>
      <span className="composer-command-note">{command.description || "A Claude Code command"}</span>
    </div>
  ) : (
    shell && (
      <div className="composer-command">
        <span className="composer-command-name">!</span>
        <span className="composer-command-note">Runs in your shell, and {name} is sent what it prints</span>
      </div>
    )
  );
  const box = (
    <div className="agent-composer">
      {docked && askPrompts?.length > 0 && !ask && !items.length && !incoming.length && (
        <div className="ask-prompts">
          {askPrompts.map((p) => (
            <button key={p} title={`Ask: ${p}`} onClick={() => send(withDraft(p))}>
              {p}
            </button>
          ))}
        </div>
      )}
      <div
        className={cx("composer-card", dropping && "dropping", (command || shell) && "command")}
        onDragOver={(e) => {
          if (!e.dataTransfer.types.includes("Files")) return;
          e.preventDefault();
          setDropping(true);
        }}
        onDragLeave={(e) => e.currentTarget.contains(e.relatedTarget) || setDropping(false)}
        onDrop={(e) => {
          if (!e.dataTransfer.files.length) return;
          e.preventDefault();
          setDropping(false);
          addFiles([...e.dataTransfer.files]);
        }}
      >
        {commandMenu}
        {attachedRow}
        {mirror && (
          <div className="composer-mirror" aria-hidden ref={mirrorRef}>
            {mirror}
          </div>
        )}
        <textarea
          ref={inputRef}
          value={draft}
          rows={blank ? 2 : 1}
          onScroll={(e) => mirrorRef.current && (mirrorRef.current.scrollTop = e.target.scrollTop)}
          placeholder={
            (busy ? `Add to what ${name} is doing` : blank ? (task ? `Ask ${name} anything` : `Ask ${name} to do something in this repository`) : `Reply to ${name}`) +
            " · / for commands, # for secrets, ; for snippets"
          }
          onChange={(e) => {
            setDraft(e.target.value);
          }}
          onPaste={pasteFiles}
          onKeyDown={(e) => {
            // With nothing to select, Shift+arrows go on to step the modes.
            if (!(draft === "" && e.shiftKey && (e.key === "ArrowLeft" || e.key === "ArrowRight"))) e.stopPropagation();
            // Over suggestions, the arrows pick one and Tab takes it; so does
            // Enter, unless it is what is written already.
            if (suggestions.length && !e.nativeEvent.isComposing) {
              const c = suggestions[pick];
              if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                e.preventDefault();
                setPick((p) => (p + (e.key === "ArrowDown" ? 1 : -1) + suggestions.length) % suggestions.length);
                return;
              }
              // A # that names no secret is left as written: Enter goes on to send.
              if ((e.key === "Tab" && !e.shiftKey) || (e.key === "Enter" && !e.shiftKey && draft !== `/${c.name}` && !c.newSecret && !c.newSnippet)) {
                e.preventDefault();
                complete(c);
                return;
              }
              if (e.key === "Escape") {
                e.preventDefault();
                setUnsuggested(draft);
                return;
              }
            }
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && (enterSends || e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              send();
            } else if (e.key === "Escape") {
              e.preventDefault();
              onEscape();
            } else if (e.key === "Tab" && e.shiftKey) {
              e.preventDefault();
              cycleMode();
            } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
              recall(e);
            }
          }}
        />
        {commandNote}
        <div className="composer-bar">
          <AddImages
            onFiles={() => fileRef.current.click()}
            onPaste={() => pasteImages().then((files) => (files.length ? addFiles(files) : setError("There is no image to paste."))).catch((e) => setError(e.message))}
            onMask={() => setMasking({})}
            asking={
              id && !readOnly && userSettings.askLooseSecrets !== false
                ? { on: !session?.unasked, set: (on) => api.agentSecretsAsking(id, on).then(onChanged, (e) => setError(e.message)) }
                : null
            }
          />
          <input
            ref={fileRef}
            type="file"
            multiple
            hidden
            onChange={(e) => {
              addFiles([...e.target.files]);
              e.target.value = "";
            }}
          />
          {/* Hidden for the moment it takes to ask the agent, rather than naming no model. */}
          {choices.length > 0 && (
            <ModelPicker
              label={modelLabel}
              models={shownChoices}
              model={offList?.id || asked?.model || ""}
              efforts={onModel?.efforts}
              effort={effort}
              onPick={(patch) => settings(patch)}
            />
          )}
          <Picker
            label={modes.find((m) => m.id === mode)?.label || MODE_NAMES[mode] || mode}
            title="Permission mode (Shift+Tab)"
            choices={modes}
            value={mode}
            onPick={pickMode}
            gear={unaskedGear}
          />
          {!readOnly && !docked && (
            <button
              className={cx("ghost", temporary && "on")}
              aria-pressed={temporary}
              onClick={toggleTemporary}
              title={
                temporary
                  ? `Temporary: once closed, this session leaves the list. Its transcript stays for ${RESUME}. Click to keep it.`
                  : "Make this session temporary: once closed, it leaves the list"
              }
            >
              <IconTemporary size={13} />
              {temporary && <span className="btn-label">Temporary</span>}
            </button>
          )}
          {id && !readOnly && !docked && (
            <button
              className={cx("ghost", kept && "on")}
              aria-pressed={kept}
              onClick={toggleKept}
              title={
                kept
                  ? "Kept running: dv doesn't stop it when idle, and starts it with dv. Click to let it stop when idle again."
                  : "Keep this session running: dv won't stop it when idle, and starts it with dv, so other sessions can always reach it"
              }
            >
              <IconPin size={13} />
              {kept && <span className="btn-label">Kept running</span>}
            </button>
          )}
          <span className="spacer" />
          {busy && (running === "dv" || shellRunning) && !canSend ? (
            <button className="composer-send stop" onClick={tapStop} title={shellRunning ? "Stop the command (Esc)" : `Stop what ${name} is doing (Esc)`}>
              <IconStop size={12} />
            </button>
          ) : (
            <button
              className="composer-send"
              onClick={send}
              disabled={!canSend || lost}
              title={busy ? `Send: ${name} reads it once the step it is on is done (Enter)` : "Send (Enter, Shift+Enter for a new line)"}
            >
              <IconArrowUp size={15} />
            </button>
          )}
        </div>
      </div>
    </div>
  );

  // The phone's ways in, where a keyboard has Esc, Up and [ ]: a message held
  // offers its sheet, and a queued one tapped is taken back or dropped.
  const holdPrompt = useCallback((item) => setSheet({ type: "hold", item }), []);
  const closeSheet = useCallback(() => setSheet(null), []);
  useEffect(closeSheet, [id]);
  useBack(!!phone && !!peekItem, () => setPeek(null));
  // The message just sent has Undo under it, for as long as Esc would take it back.
  const undoable = (uuid) =>
    uuid === justSent &&
    !lost &&
    (queued.some((q) => q.uuid === uuid) || (lastSent.current?.uuid === uuid && !lastSent.current.queued && running === "dv"));

  // A message on its way in: pictures sent from here are shown from what was sent.
  // One queued is taken back to edit by a click, alone.
  const bubble = (w) => (
    <Prompt
      key={w.uuid}
      item={w.shell ? { kind: "shell", text: w.shell } : { kind: w.command || commandOf(w.text, commands) ? "command" : "prompt", text: w.text, images: w.images }}
      pictures={w.pictures || sent.current.get(w.uuid)?.images}
      pending
      queued={w.queued || w.behind}
      hint={w.queued && !undoable(w.uuid) ? (phone ? "Tap to edit" : "Click or Esc to edit") : undefined}
      onUndo={undoable(w.uuid) ? () => undoSent(w.uuid) : undefined}
      onTap={w.queued ? () => (phone ? setSheet({ type: "queued", w }) : takeBackOne(w, true)) : undefined}
    />
  );

  const noting = !!phone && !!ask && ask.tool !== "AskUserQuestion";
  const noted = (noting && drafts[ask.id]) || NO_NOTE;
  const full = live?.context?.max > 0 ? Math.round((live.context.used / live.context.max) * 100) : null;
  const openThreads = phone ? threads.filter((t) => !t.resolved) : NO_THREADS;
  // Your messages on the page, to step to from the bar's list, which marks the
  // one the view is in.
  const readingAt = () => {
    const el = scrollRef.current;
    if (!el) return -1;
    const top = el.getBoundingClientRect().top + el.clientHeight / 3;
    return yours().findLastIndex((p) => p.getBoundingClientRect().top <= top);
  };
  const toPrompt = (i) => {
    const el = scrollRef.current;
    const to = yours()[i];
    if (!el || !to) return;
    Object.assign(follow.current, { stick: false, opened: null, back: null });
    el.scrollTop += to.getBoundingClientRect().top - el.getBoundingClientRect().top - 8;
  };
  const sessionMenu = [
    prompts.length > 1 && { icon: "up", label: "Jump to a message", run: () => setSheet({ type: "jump" }) },
    !readOnly && (prompts.length > 0 || earlier) && { icon: "undo", label: "Rewind…", run: () => setRewinding({}) },
    full !== null && !readOnly && !lost && { icon: "compress", label: `Compact (${full}% full)`, run: compactNow },
    { icon: "hunk", label: hunksFolded ? "Show edits' hunks" : "Fold edits to their files", run: () => setHunksFolded(!hunksFolded) },
    "-",
    !readOnly && { icon: "timer", label: temporary ? "Keep in the list" : "Make temporary", run: toggleTemporary },
    id && !readOnly && { icon: "pin", label: kept ? "Let it stop when idle" : "Keep running", run: toggleKept },
    id && { icon: "x", label: "Close", run: () => onClose(id) },
  ];
  const phoneBox = phone && (
    <PhoneComposer
      name={name}
      draft={noting ? noted.note || "" : draft}
      onDraft={noting ? (note) => setDrafts((d) => ({ ...d, [ask.id]: { ...d[ask.id], note } })) : setDraft}
      inputRef={inputRef}
      onPaste={noting ? undefined : pasteFiles}
      placeholder={busy ? `Add to what ${name} is doing` : blank ? `Ask ${name} to do something` : `Reply to ${name}`}
      canSend={canSend}
      onSend={send}
      onStop={tapStop}
      stop={busy && (running === "dv" || shellRunning) && !canSend}
      lost={lost}
      extras={
        <>
          {commandMenu}
          {attachedRow}
          {commandNote}
        </>
      }
      model={choices.length > 0 ? String(modelLabel || "").replace(/ \(1M\)$/, "") : ""}
      effort={EFFORT_SHORT[effort] || EFFORTS[effort] || effort}
      mode={MODE_SHORT[mode] || modes.find((m) => m.id === mode)?.label || MODE_NAMES[mode] || mode}
      onModel={() => setSheet({ type: "model" })}
      onMode={() => setSheet({ type: "mode" })}
      onAttach={() => setSheet({ type: "attach" })}
      asking={noting}
      said={noting ? saidWith(noted.note || "", noted.comments || []) : ""}
      dockRef={setDock}
      offered={!busy && !ask && !readOnly ? offered : []}
      onOffer={putDraft}
      chips={
        // A session's bar marks it; a new one's is how it will start.
        temporary && !id && (
          <button className="p-chip small on" onClick={toggleTemporary} title="Temporary: once closed, it leaves the list">
            <PhoneIcon name="timer" size={16} />
          </button>
        )
      }
    />
  );
  const phoneSheets = phone && (
    <>
      {sheet?.type === "hold" && (
        <HoldSheet
          text={saidAs(sheet.item)}
          onEdit={!readOnly && sheet.item.uuid ? () => editPrompt(sheet.item) : null}
          edited={editedSince(sheet.item)}
          onRewind={!readOnly && sheet.item.uuid ? () => setRewinding({ prompt: sheet.item }) : null}
          onAgain={!readOnly ? () => putDraft(saidAs(sheet.item)) : null}
          onClose={closeSheet}
        />
      )}
      {sheet?.type === "queued" && (
        <QueuedSheet
          text={sent.current.get(sheet.w.uuid)?.draft ?? splitContext(sheet.w.text).text}
          name={name}
          onEdit={() => takeBackOne(sheet.w, true)}
          onDrop={() => takeBackOne(sheet.w, false)}
          onClose={closeSheet}
        />
      )}
      {sheet?.type === "jump" && <JumpSheet said={yours().map(promptLine)} at={readingAt()} onPick={toPrompt} onClose={closeSheet} />}
      {sheet?.type === "model" && (
        <ModelSheet
          models={shownChoices}
          model={offList?.id || asked?.model || ""}
          efforts={onModel?.efforts}
          effort={effort}
          onPick={settings}
          onClose={closeSheet}
        />
      )}
      {sheet?.type === "mode" && (
        <ModeSheet
          // Named as the box names them, in full under.
          modes={modes.map((m) => (MODE_SHORT[m.id] ? { ...m, label: MODE_SHORT[m.id], description: [m.label, m.description].filter(Boolean).join(" · ") } : m))}
          mode={mode}
          onPick={pickMode}
          gear={unaskedGear}
          onClose={closeSheet}
        />
      )}
      {sheet?.type === "attach" && (
        <AttachSheet
          onMask={() => setMasking({})}
          onFiles={addFiles}
          comments={openThreads.length}
          onComments={() => openThreads.forEach((t) => onAttach({ kind: "thread", threadId: t.id }, id))}
          onShell={() => {
            if (!draft.startsWith("!")) setDraft("!" + draft);
            inputRef.current?.focus();
          }}
          onCompact={full !== null && !readOnly && !lost ? compactNow : null}
          onClose={closeSheet}
        />
      )}
    </>
  );

  // A board ticket's agent works in the ticket's worktree, inside the
  // repository: a file it names is that worktree's copy, not this checkout's.
  const worktree = session?.cwd?.startsWith(root + "/.dv/worktrees/") ? session.cwd.slice(root.length + 1) + "/" : "";
  const review = useMemo(() => onReview && ((p) => onReview(worktree + p)), [onReview, worktree]);

  if (!agents[""].available) {
    return (
      <div className="agent-pane" hidden={!active}>
        <div className="empty-state">
          <h2>Claude Code is not installed</h2>
          <p>
            The Agent view runs the <code>claude</code> CLI, which is not on your PATH. Install it and reload.
          </p>
        </div>
      </div>
    );
  }

  const inWorktree = (e) => {
    const a = worktree ? e.target.closest?.("a.path-link") : null;
    if (!a?.dataset.path || !onOpenFile) return;
    e.preventDefault();
    e.stopPropagation();
    const p = a.dataset.path;
    onOpenFile(p.startsWith(".dv/") ? p : worktree + p, Number(a.dataset.line) || 0);
  };

  return (
    <AttachTarget.Provider value={attachTarget}>
    <OpenCall.Provider value={setPeek}>
    <Pictures.Provider value={pictures}>
    <SessionDir.Provider value={session?.cwd || ""}>
    <div className={cx("agent-pane", docked && "docked")} hidden={!active} ref={paneRef} onClickCapture={inWorktree}>
      <SelectionAsk within={paneRef} active={active} onReply={id && !readOnly ? replyWith : null} onAsk={askInNew} onMask={(text) => setMasking({ picked: text })} />
      {phone ? (
        peekItem ? (
          <SessionBar
            title={toolSummary(peekItem.tool, peekItem.input, root).what}
            sub={`${peekable(peekItem) === "agent" ? peekItem.input?.subagent_type || "Agent" : "Command"} · ${STATES[toolState(peekItem, !!live?.busy, running)]}`}
            onBack={() => setPeek(null)}
            menu={[]}
          />
        ) : (
          <SessionBar
            title={id ? session?.title || session?.prompt || "New session" : "New session"}
            sub={
              // The model says the agent; it gives way, never the numbers.
              <>
                <Marks s={id && session} />
                <span className="p-sub-what">{modelLabel || name}</span>
                {full !== null && <span className="p-sub-stat">{full}% context</span>}
                {live?.cost > 0 && <span className="p-sub-stat">${live.cost.toFixed(2)}</span>}
              </>
            }
            onBack={phone.onBack}
            onTitle={prompts.length > 1 ? () => setSheet({ type: "jump" }) : null}
            onActions={phone.onActions}
            pad
            menu={sessionMenu}
          />
        )
      ) : (id || onHide) && (
        // What the session is and where it runs, its card in the list says; this
        // is what to do in it. Ask's has its close before any question.
        <header className="agent-head">
          {peekItem ? (
            <PeekTitle
              item={peekItem}
              root={root}
              busy={!!live?.busy}
              running={running}
              model={peekAgent ? nameOf(sub.live?.using || sub.live?.lastModel) : ""}
              effort={peekAgent ? sub.live?.effortUsing || sub.live?.lastEffort : ""}
              onBack={() => setPeek(null)}
              onStop={
                running === "dv"
                  ? (task) => api.agentStopTask(id, task).catch((e) => setError(e.message))
                  : null
              }
            />
          ) : under && !blank && (
            <span className="agent-under">
              <button className="agent-under-text" onClick={() => toYours(-1)} title="Back to this message of yours ([)">
                <span className="dim">You:</span> {under.text}
              </button>
              <button className="ghost" onClick={() => toYours(-1)} title="Your previous message ([)">
                <IconChevronUp size={12} />
              </button>
              <button className="ghost" onClick={() => toYours(1)} title="Your next message (])">
                <IconChevronDown size={12} />
              </button>
            </span>
          )}
          <span className="spacer" />
          {!docked && (
            <button
              className="ghost agent-hunks"
              aria-pressed={hunksFolded}
              onClick={() => setHunksFolded(!hunksFolded)}
              title={hunksFolded ? "Unfold edits to show their hunks (every session here)" : "Fold edits to their files (every session here)"}
            >
              {hunksFolded ? <IconUnfold size={14} /> : <IconFold size={14} />}
            </button>
          )}
          {live?.context?.max > 0 && <ContextMeter context={live.context} onCompact={!readOnly && !lost ? compactNow : null} />}
          {live?.cost > 0 && <span className="dim agent-cost">${live.cost.toFixed(2)}</span>}
          {docked && (
            <>
              {id && onEndAsk && (
                <button className="ghost" onClick={() => onEndAsk(busy)} title="New conversation: this one ends, and the next question starts afresh">
                  <IconPlus size={13} />
                </button>
              )}
              {id && (
                <button className="ghost" onClick={onAskToAgent} title="Open in the Agent view, as a session in the list">
                  <IconOpenOut size={13} />
                </button>
              )}
              {onAskAs && (
                <button
                  className="ghost"
                  onClick={() => onAskAs(askAs === "dialog" ? "panel" : "dialog")}
                  title={askAs === "dialog" ? "Dock beside the page" : "Open as a dialog (Alt+K)"}
                >
                  {askAs === "dialog" ? <IconPanelFold size={13} /> : <IconMaximize size={13} />}
                </button>
              )}
              {onHide && (
                <button className="ghost" onClick={onHide} title="Close Ask (Esc); the conversation stays for next time">
                  <IconX size={13} />
                </button>
              )}
            </>
          )}
          {/* As on its card: what closing does depends on what runs it, and says so. */}
          {!docked && (
            <button className="ghost agent-close" onClick={() => onClose(id)} title={closeHint(running, temporary, shared)}>
              <IconX size={13} />
            </button>
          )}
        </header>
      )}

      {blank ? (
        <div className="agent-start">
          <h1 className="agent-start-title">How can I help you today?</h1>
          {!phone && box}
          {/* A task has no project for them to be about. */}
          {!task && (
            <div className="agent-suggestions">
              {SUGGESTIONS.map((s) => (
                <button
                  key={s}
                  onClick={() => {
                    setDraft(s);
                    inputRef.current?.focus();
                  }}
                >
                  {s}
                </button>
              ))}
            </div>
          )}
          {error && <div className="agent-note error">{error}</div>}
        </div>
      ) : null}
      {blank && phoneBox}
      {!blank && (
      <>
      {peekItem &&
        (peekAgent ? (
          <SubagentView
            key={peek}
            session={id}
            items={sub.items}
            live={sub.live}
            working={working(peekItem, !!live?.busy, running)}
            root={root}
            view={view}
            contextLines={contextLines}
            wrap={wrap}
            onComment={onComment}
            onThreadAction={onThreadAction}
            onSymbol={onSymbol}
            onOpenFile={onOpenFile}
          />
        ) : (
          <TaskOutput key={peek} session={id} call={peek} item={peekItem} />
        ))}
      {/* Kept, hidden, while a call is open: coming back finds the place held. */}
      <div className="agent-scroll" ref={scrollRef} onScroll={onScroll} hidden={!!peekItem}>
        <div className={cx("agent-log", lost && "lost")}>
          {earlier && items.length > 0 && (
            <div className="agent-earlier">
              {/* Asked for and not come yet, it is still the one it was. */}
              <button className="ghost" onClick={showEarlier} disabled={!!from && earlier.next === from}>
                <IconChevronUp size={12} />
                {from && earlier.next === from ? "Loading" : "Show the conversation before this"}
              </button>
              {earlier.messages > 0 && (
                <span className="dim">
                  {earlier.messages} {earlier.messages === 1 ? "message" : "messages"}
                </span>
              )}
            </div>
          )}
          {docked && !items.length && !incoming.length && !(id && !live && !lost) && (
            <div className="agent-ask-empty">
              {empty ?? (
                <>
                  Ask about what you are looking at: it goes with your question, the lines on screen and what you selected with it. Lines or a file picked with <IconAsk size={12} /> beside Send go too.
                </>
              )}
            </div>
          )}
          {items.map((it) => (
            <Item
              key={it.key}
              item={it}
              session={id}
              onHold={phone ? holdPrompt : undefined}
              onUndo={undoable(it.uuid) ? undoSent : undefined}
              run={runs.byFirst.get(it.key)}
              folded={runs.folded.has(it.key)}
              onReview={review}
              hunksFolded={hunksFolded}
              root={root}
              // As last heard, while dv is out of reach: the rows hold still instead.
              busy={!!live?.busy}
              running={running}
              view={view}
              contextLines={contextLines}
              wrap={wrap}
              threads={byTool.get(it.toolId) || NO_THREADS}
              canRewind={!readOnly}
              onRewind={setRewinding}
              onEdit={phone ? undefined : editPrompt}
              onAttach={readOnly ? null : onAttach}
              onComment={onComment}
              onThreadAction={onThreadAction}
              onSymbol={onSymbol}
              onOpenFile={onOpenFile}
            />
          ))}
          {live?.blocks?.map((b, i) => (
            <Streaming key={i} block={b} root={root} />
          ))}
          {/* What Claude is doing is under what it was asked; what waits for it, under that. */}
          {incoming.filter((w) => !w.queued && !w.behind).map(bubble)}
          {/* A terminal's turn is only known to have started by its last message. */}
          {busy && !ask && (
            <Activity live={live} items={items} root={root} held={heldHere} since={live?.shell?.since || live?.since || items.findLast((it) => it.turn)?.at} />
          )}
          {!busy && !lost && !ask && live?.waiting && <Waiting background={live.background} />}
          {incoming.filter((w) => w.queued || w.behind).map(bubble)}
          {/* As the terminal's guess, they are there while the box is empty. */}
          {/* The phone's are chips over its box. */}
          {offered.length > 0 && !phone && !busy && !ask && !readOnly && !draft.trim() && !incoming.length && (
            <div className="agent-followups">
              {offered.map((f, i) => (
                <button key={i} title={`Put in the message box: ${f.prompt}`} onClick={() => putDraft(f.prompt)}>
                  {f.label}
                </button>
              ))}
            </div>
          )}
          {ask && (
            <div className="agent-ask prompt">
              <div className="agent-ask-head prompt-head">
                <RequestTitle req={ask} />
                <span className="spacer" />
                {waiting.length > 1 && <span className="prompt-count">{waiting.length - 1} more after this</span>}
              </div>
              <Request
                key={ask.id}
                req={ask}
                active={settled === ask.id}
                grab={grabFocus}
                draft={drafts[ask.id]}
                onDraft={(patch) => setDrafts((d) => ({ ...d, [ask.id]: { ...d[ask.id], ...patch } }))}
                view={view}
                contextLines={contextLines}
                wrap={wrap}
                onSymbol={onSymbol}
                onOpenFile={onOpenFile}
                phone={!!phone}
                dock={dock}
              />
            </div>
          )}
          {(live?.error || error) && <div className="agent-note error">{error || live.error}</div>}
        </div>
        {/* A long conversation takes a moment to read and a moment to draw. */}
        {id && !live && !lost && !items.length && !incoming.length && (
          <div className="agent-loading">
            <Orb state="breathing" />
            Loading the conversation
          </div>
        )}
        {(away || phone) && (
          <div className="agent-jump">
            {away && (
              <button onClick={toLatest} title={`Scroll to the end of the conversation (${modKey}+↓)`}>
                <IconChevronDown size={12} /> Latest
              </button>
            )}
            {phone && <JumpPad scrollRef={scrollRef} mine={() => yours().length} onStep={toYours} />}
          </div>
        )}
      </div>

      {atWork.length > 0 && (
        <AtWork calls={atWork} open={peekItem?.toolId} last={!!peekItem} root={root} onOpen={(call) => setPeek(peekItem?.toolId === call ? null : call)} />
      )}
      {saidLost && id && (
        <div className="agent-readonly agent-lost">
          Lost the connection to dv. Is it still running? The page picks up again as soon as dv is back
          {readOnly ? "." : "; until then, a message waits in the box."}
        </div>
      )}
      {/* The box stays through a lost connection: taken out, it would take the
          focus and the cursor of someone still typing with it. */}
      {peekItem ? null : readOnly && hooks?.on === false ? (
        // Asked here, where the prompts would have come up, rather than when dv
        // is installed or first run: hooks go in Claude Code's settings for good.
        <div className="agent-readonly">
          This session is open in a terminal, and only the terminal can talk to it. For its prompts to come up here as
          well, dv needs hooks in {hooks.path}.{" "}
          <button className="link" onClick={() => onHooks(true)}>
            Add them
          </button>
          {" ·"}
          {shareLink}
        </div>
      ) : readOnly ? (
        <>
          {/* No box to answer over in a terminal's session: the answers dock alone. */}
          {noting && (
            <div className="p-composer">
              <div className="p-dock" ref={setDock} />
            </div>
          )}
          <div className="agent-readonly">
            This session is open in a terminal. dv follows it and shows its prompts, but only the terminal can talk to it.
            {shareLink}
          </div>
        </>
      ) : (
        phoneBox || box
      )}
      </>
      )}

      {phoneSheets}
      {masking && <MaskSecret picked={masking.picked} suggested={masking.name} onMasked={masking.put} onClose={() => setMasking(null)} />}
      {loose && (
        <LooseSecrets
          note="Your message isn't sent yet."
          items={looseItems(loose.found, loose.names)}
          onMask={async (names) => {
            for (const [i, v] of loose.found.entries()) await api.secretAdd(names[i], v);
            await reloadSecrets();
            setLoose(null);
            send(loose.words, true);
          }}
          onAllow={async () => {
            await api.secretAllow(loose.found);
            setLoose(null);
            send(loose.words, true);
          }}
          onClose={() => setLoose(null)}
        />
      )}
      {rewinding && (
        <RewindPicker
          prompts={rewindable}
          loading={picking && !!earlier && allPrompts?.id !== id}
          start={rewinding.prompt}
          running={running}
          onClose={() => setRewinding(null)}
          onRewind={rewind}
        />
      )}
    </div>
    </SessionDir.Provider>
    </Pictures.Provider>
    </OpenCall.Provider>
    </AttachTarget.Provider>
  );
}

let sentNow = 0; // the last question from the code the docked view sent
const CARET_KEY = `dv:${slug ? slug + ":" : ""}caret`; // { id, at: [start, end] }, for the tab
const PLACES_KEY = `dv:${slug ? slug + ":" : ""}places`; // [[session id, place]], for the tab
function loadPlaces() {
  try {
    return new Map(JSON.parse(sessionStorage.getItem(PLACES_KEY)) || []);
  } catch {
    return new Map();
  }
}

// OpenCall opens the conversation page on a call, from the call's own line.
const OpenCall = createContext(null);

// Pictures is every picture in the conversation, in order, which a full-size
// one steps through with the arrow keys.
const Pictures = createContext(NO_IMAGES);

// SessionDir is the folder the session works in, which a path its replies
// write relatively is from: a board ticket's worktree, say, not the repository's root.
const SessionDir = createContext("");

function usePictures(session, items, root) {
  return useMemo(() => {
    const out = items
      .filter((it) => sawImage(it) || (it.tool === "ImageGeneration" && it.result?.detail?.kind === "image" && !it.result.isError))
      .map((it) => ({ src: api.agentImageURL(session, it.toolId), name: toolSummary(it.tool, it.input || {}, root).what }));
    return out.length ? out : NO_IMAGES;
  }, [session, items, root]);
}

// LINGER_MS is how long a call that has finished stays over the message box,
// so one ending is seen there rather than simply gone.
const LINGER_MS = 10000;

// useAtWork is what the agent left at work - its own agents, and commands in
// the background - each with `done` once it has ended and is only lingering.
function useAtWork(session, items, busy, running) {
  const at = useMemo(() => items.filter((it) => peekable(it) && working(it, busy, running)), [items, busy, running]);
  const [done, setDone] = useState([]); // [{ item, until }]
  const was = useRef([]);
  const wasFor = useRef(session);
  useEffect(() => {
    // Calls gone with a switch to another session are out of sight, not ended.
    if (wasFor.current !== session) {
      wasFor.current = session;
      was.current = at;
      return setDone([]);
    }
    const ids = new Set(at.map((c) => c.toolId));
    const ended = was.current.filter((c) => !ids.has(c.toolId));
    was.current = at;
    if (!ended.length) return setDone((had) => (had.some((d) => ids.has(d.item.toolId)) ? had.filter((d) => !ids.has(d.item.toolId)) : had));
    // One at work again - a command read once more - is at work, not done.
    setDone((had) => [...had.filter((d) => !ids.has(d.item.toolId)), ...ended.map((item) => ({ item, until: Date.now() + LINGER_MS }))]);
  }, [at, session]);
  useEffect(() => {
    if (!done.length) return;
    const drop = () => setDone((had) => (had.some((d) => d.until <= Date.now()) ? had.filter((d) => d.until > Date.now()) : had));
    const t = setTimeout(drop, Math.max(0, Math.min(...done.map((d) => d.until)) - Date.now()) + 50);
    return () => clearTimeout(t);
  }, [done]);
  return useMemo(() => [...at, ...done.map((d) => ({ ...d.item, done: true }))], [at, done]);
}

// AtWork is what Claude left at work, over the message box: each agent, and
// each command in the background, opens on what it is doing.
// Where a selection is not offered: what is typed, and the edits' code, whose
// comment box has its own way to a new session.
const NOT_ASKED = "textarea, input, .agent-composer, .agent-head, .agent-edit .file-body";
// Code drawn as a block; a `code` outside one is inline, in what was said.
const CODE_BLOCK = "pre, .agent-code, .agent-found-line";

// What Copy all takes for a selection inside an element: a reply's Markdown as
// written, or an output's every line however few are shown. On a phone,
// dragging a selection's handle across screens of it is the hard way.
const wholeOf = new WeakMap();
const copiesAll = (text) => (el) => el && wholeOf.set(el, text);

// SelectionAsk is a small bar over text selected in the conversation - what was
// said, a call, its result, a page a reply shows - that quotes it in a reply
// here (onReply, when this session can be written to) or in a new session's
// message box. A page's quote goes with the page, for the agent to know where it
// is from. It waits for the selection to be done, not each change.
function SelectionAsk({ within, active, onReply, onAsk, onMask }) {
  const [at, setAt] = useState(null); // { top, left, text, code, file, doc }
  const bar = useRef(null);
  const shown = useRef(false);
  shown.current = !!at;
  useEffect(() => {
    if (!active) return setAt(null);
    let pressed = false;
    let settle = 0;
    // The document the selection is in: the page's, or a shown page's own.
    let doc = document;
    const docOf = (e) => e.target.ownerDocument || e.target;
    const place = (snap) => {
      const sel = doc.getSelection();
      const root = within.current;
      const frame = doc === document ? null : doc.defaultView?.frameElement;
      if (!sel?.rangeCount || sel.isCollapsed || !root || (doc !== document && !root.contains(frame))) return setAt(null);
      const el = (n) => (n.nodeType === Node.ELEMENT_NODE ? n : n.parentElement);
      const ends = [el(sel.getRangeAt(0).startContainer), el(sel.getRangeAt(0).endContainer)];
      if (!frame && ends.some((e) => !root.contains(e) || e.closest(NOT_ASKED))) return setAt(null);
      // Android drops its handles and menu for a selection a script changed,
      // which ended a drag across long text wherever the finger paused.
      if (snap && !matchMedia(TOUCH).matches) snapToWords(sel);
      const text = sel.toString().replace(/^\s*\n|\s+$/g, "");
      if (!text) return setAt(null);
      let r = sel.getRangeAt(0).getBoundingClientRect();
      let box = root.getBoundingClientRect();
      if (frame) {
        // A shown page's own coordinates start at its frame, which clips it.
        const f = frame.getBoundingClientRect();
        r = { top: r.top + f.top, bottom: r.bottom + f.top, left: r.left + f.left, right: r.right + f.left };
        box = { top: Math.max(box.top, f.top), bottom: Math.min(box.bottom, f.bottom), left: box.left, right: box.right };
      }
      if (r.bottom < box.top || r.top > box.bottom) return setAt(null);
      const above = r.top - 34;
      const inline = ends.map((e) => e.closest("code"));
      let whole;
      for (let n = !frame && el(sel.getRangeAt(0).commonAncestorContainer); n && n !== root && whole == null; n = n.parentElement) whole = wholeOf.get(n);
      setAt({
        top: above >= box.top ? above : Math.min(r.bottom + 6, box.bottom - 34),
        left: Math.min(Math.max((r.left + r.right) / 2, box.left + 80), box.right - 80),
        text,
        code: ends.every((e) => e.closest(CODE_BLOCK)) ? "block" : inline[0] && inline[0] === inline[1] ? "inline" : false,
        file: (frame || ends[0]).closest(".agent-shown-card")?.dataset.path,
        whole,
        doc,
      });
    };
    const onDown = (e) => {
      if (bar.current?.contains(e.target)) return;
      pressed = true;
      setAt(null);
    };
    const onUp = (e) => {
      pressed = false;
      doc = docOf(e);
      setTimeout(() => place(true));
    };
    // Keys and a touch's handles select without a press to wait for.
    const onChange = (e) => {
      clearTimeout(settle);
      const d = docOf(e);
      if (d.getSelection()?.isCollapsed) return d === doc && setAt(null);
      doc = d;
      if (!pressed) settle = setTimeout(() => place(true), 250);
    };
    const onMove = () => shown.current && place(false);
    const listen = (d, add) => {
      const on = add ? "addEventListener" : "removeEventListener";
      d[on]("pointerdown", onDown, true);
      d[on]("pointerup", onUp, true);
      d[on]("pointercancel", onUp, true);
      d[on]("selectionchange", onChange);
      d.defaultView?.[on]("scroll", onMove, true);
    };
    // Each page a reply shows is a document of its own, heard from as it loads.
    const pages = new Set();
    const hear = (frame) => {
      const d = frame.contentDocument;
      if (!d || pages.has(d)) return;
      pages.add(d);
      listen(d, true);
    };
    const onPage = (e) => hear(e.target);
    listen(document, true);
    window.addEventListener("resize", onMove);
    document.addEventListener("dv:page", onPage, true);
    within.current?.querySelectorAll(".agent-shown-body iframe").forEach(hear);
    return () => {
      clearTimeout(settle);
      listen(document, false);
      window.removeEventListener("resize", onMove);
      document.removeEventListener("dv:page", onPage, true);
      pages.forEach((d) => listen(d, false));
    };
  }, [active, within]);
  // Beside the selection with a pointer; under a finger the browser's own copy
  // menu sits right there, so it goes along the foot of the window instead.
  const touch = useMedia(TOUCH);
  if (!at) return null;
  const take = (to) => {
    at.doc.getSelection()?.removeAllRanges();
    setAt(null);
    to(at.text, at.code, at.file);
  };
  return createPortal(
    <div
      ref={bar}
      className={cx("selection-ask", touch && "at-foot")}
      style={touch ? undefined : { top: at.top, left: at.left }}
      onMouseDown={(e) => e.preventDefault()}
    >
      {touch && at.whole != null && (
        <button className="attach-btn" onClick={() => take(() => copyText(at.whole).then(() => say("Copied"), () => say("Could not copy")))}>
          <IconCopy size={13} />
          <span>Copy all</span>
        </button>
      )}
      {onReply && (
        <button className="attach-btn" onClick={() => take(onReply)} title="Quote this in your reply, in this session">
          <IconReply size={13} />
          <span>Reply</span>
        </button>
      )}
      <button className="attach-btn" onClick={() => take(onAsk)} title="Start a new session with this in its message">
        <IconNewSession size={13} />
        <span>New session</span>
      </button>
      {onMask && maskable(at.text) && (
        <button className="attach-btn" onClick={() => take(onMask)} title="Mask it as a secret: models are sent a placeholder in its place">
          <IconLock size={13} />
          <span>Mask</span>
        </button>
      )}
    </div>,
    // In a dialog, the rest of the page is inert: the bar is drawn in it.
    within.current?.closest(".backdrop") || document.body,
  );
}


const WORD = /[\p{L}\p{N}_]/u;

// snapToWords widens a selection that starts or ends partway into a word to
// the whole word, keeping which end the reader was dragging.
function snapToWords(sel) {
  const r = sel.getRangeAt(0);
  const inWord = (t, i) => i > 0 && i < t.length && WORD.test(t[i - 1]) && WORD.test(t[i]);
  let { startContainer: sn, startOffset: so, endContainer: en, endOffset: eo } = r;
  if (sn.nodeType === Node.TEXT_NODE && inWord(sn.data, so)) while (so > 0 && WORD.test(sn.data[so - 1])) so--;
  if (en.nodeType === Node.TEXT_NODE && inWord(en.data, eo)) while (eo < en.data.length && WORD.test(en.data[eo])) eo++;
  if (so === r.startOffset && eo === r.endOffset) return;
  const backward = sel.focusNode === r.startContainer && sel.focusOffset === r.startOffset;
  if (backward) sel.setBaseAndExtent(en, eo, sn, so);
  else sel.setBaseAndExtent(sn, so, en, eo);
}

// quote is text taken into a message: a block of code fenced as it was, the
// rest as a quote, with inline code kept in its backticks.
function quote(text, code) {
  const ticks = Math.max(0, ...[...text.matchAll(/`+/g)].map((m) => m[0].length)) + 1;
  if (code === "block") {
    const fence = "`".repeat(Math.max(3, ticks));
    return `${fence}\n${text}\n${fence}`;
  }
  if (code === "inline") {
    const tick = "`".repeat(ticks);
    const pad = /^`|`$/.test(text) ? " " : "";
    text = `${tick}${pad}${text}${pad}${tick}`;
  }
  return text.split("\n").map((l) => `> ${l}`).join("\n");
}

// `last` is for when a call is open, which hides the message box under it.
function AtWork({ calls, open, last, root, onOpen }) {
  return (
    <div className={cx("agent-at-work", last && "last")}>
      {calls.map((c) => {
        const agent = peekable(c) === "agent";
        const { what } = toolSummary(c.tool, c.input, root);
        // A command is named by the command itself, as a terminal would: what
        // it is doing is the reason to look, and its own words say it best.
        const said = agent ? what : (c.input?.command || what || "").split("\n")[0];
        const why = c.done ? "Finished - here a moment longer" : agent ? "See this agent's conversation as it goes" : "See this command's output as it comes";
        const label = [!agent && c.input?.description, why].filter(Boolean).join(" · ");
        return (
          <button
            key={c.toolId}
            className={cx("agent-at-work-call", !agent && "mono", c.done && "done", open === c.toolId && "on")}
            onClick={() => onOpen(c.toolId)}
            title={open === c.toolId ? "Back to the conversation (Esc)" : label}
          >
            <span className="agent-at-work-dot" />
            <span className="agent-at-work-kind">{agent ? c.input?.subagent_type || "Agent" : "Command"}</span>
            <span className="agent-at-work-what">{said}</span>
          </button>
        );
      })}
    </div>
  );
}

// PeekTitle stands in the header for the call open: what it is, and how it is.
// onStop, where dv runs the session, stops work left in the background.
function PeekTitle({ item, root, busy, running, model, effort, onBack, onStop }) {
  const agent = peekable(item) === "agent";
  const { what } = toolSummary(item.tool, item.input, root);
  const state = toolState(item, busy, running);
  const task = state === "background" && item.result?.detail?.background;
  const [stopping, setStopping] = useState(false);
  useEffect(() => setStopping(false), [task]);
  return (
    <span className="agent-peek-title">
      <button className="ghost" onClick={onBack} title="Back to the conversation (Esc)">
        <IconBack size={13} />
      </button>
      <span className="agent-peek-kind">{agent ? item.input?.subagent_type || "Agent" : "Command"}</span>
      <span className="agent-peek-what">{what}</span>
      <span className={cx("agent-tool-state", state)} title={STATES[state]} />
      <span className="dim">{STATES[state]}</span>
      {model && (
        <span className="agent-peek-model">
          {model}
          {effort && <span className="composer-effort">{EFFORTS[effort] || effort}</span>}
        </span>
      )}
      {task && onStop && (
        <button
          className="ghost agent-peek-stop"
          disabled={stopping}
          onClick={() => {
            setStopping(true);
            onStop(task).finally(() => setStopping(false));
          }}
          title={agent ? "Stop this agent" : "Stop this command"}
        >
          <IconStop size={11} />
          <span className="btn-label">{stopping ? "Stopping" : "Stop"}</span>
        </button>
      )}
    </span>
  );
}

// useAtEnd keeps a view at its end as what is in it grows, until the reader
// scrolls up from there.
function useAtEnd() {
  const ref = useRef(null);
  useEffect(() => {
    const el = ref.current;
    let stick = true;
    const onScroll = () => {
      stick = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
    };
    const ro = new ResizeObserver(() => stick && (el.scrollTop = el.scrollHeight));
    ro.observe(el);
    ro.observe(el.firstElementChild);
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      ro.disconnect();
      el.removeEventListener("scroll", onScroll);
    };
  }, []);
  return ref;
}

// SubagentView is the conversation of an agent a call started, followed as it
// goes. Its own agents are not opened from here.
function SubagentView({ session, items, live, working, root, ...rest }) {
  const runs = useMemo(() => runsOf(items, working, "dv"), [items, working]);
  const pictures = usePictures(session, items, root);
  const ref = useAtEnd();
  return (
    <OpenCall.Provider value={null}>
    <Pictures.Provider value={pictures}>
      <div className="agent-scroll" ref={ref}>
        <div className="agent-log">
          {items.map((it) => (
            <Item
              key={it.key}
              item={it}
              session={session}
              run={runs.byFirst.get(it.key)}
              folded={runs.folded.has(it.key)}
              root={root}
              busy={working}
              running="dv"
              threads={NO_THREADS}
              canRewind={false}
              {...rest}
            />
          ))}
          {working && live && <Activity live={null} items={items} root={root} />}
        </div>
        {(!live || !live.found) && (
          <div className="agent-loading">
            <Orb state="breathing" />
            {live ? "Waiting for the agent to start" : "Loading the agent's conversation"}
          </div>
        )}
      </div>
    </Pictures.Provider>
    </OpenCall.Provider>
  );
}

// Past this, the start of a command's output is let go.
const OUTPUT_MAX = 1 << 20;
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

// TaskOutput is what a command left running in the background has written,
// followed as it writes more, under the command whole: the header has room
// for its description or first line only.
function TaskOutput({ session, call, item }) {
  const [out, setOut] = useState(null); // { text, cut, gone }
  useEffect(
    () =>
      api.agentTaskOutput(session, call, (c) =>
        setOut((o) => {
          if (c.gone) return { text: "", ...o, gone: true };
          const text = (c.reset || !o ? "" : o.text) + c.text;
          return { text: text.slice(-OUTPUT_MAX), cut: (c.reset ? c.cut : o?.cut) || text.length > OUTPUT_MAX, gone: false };
        }),
      ),
    [session, call],
  );
  // A progress line redraws itself after a carriage return: the last draw is what shows.
  const shown = useMemo(
    () => (out?.text || "").replace(ANSI, "").split("\n").map((l) => l.slice(l.lastIndexOf("\r", l.length - 2) + 1)).join("\n"),
    [out?.text],
  );
  const ref = useAtEnd();
  return (
    <div className="agent-scroll" ref={ref}>
      <div className="agent-log">
        {item.input?.command && <Command text={item.input.command} lang={item.tool === "PowerShell" ? "powershell" : "bash"} />}
        {out?.cut && <div className="agent-note">Earlier output is left out.</div>}
        {shown && <pre className="agent-task-output">{shown}</pre>}
        {out && !shown && <div className="agent-note">{out.gone ? "The output is no longer kept." : "No output yet."}</div>}
      </div>
      {!out && (
        <div className="agent-loading">
          <Orb state="breathing" />
          Loading the output
        </div>
      )}
    </div>
  );
}

// closeHint says what closing a session does, which depends on what runs it.
function closeHint(running, temporary, shared) {
  if (shared) {
    return "Stop talking to this session in dv. Its terminal has it to itself again.";
  }
  if (running === "terminal") {
    return "Stop following this session in dv. It keeps running in its terminal, which goes back to being the only place it asks for permission.";
  }
  const after = temporary
    ? "It is temporary, so it leaves the list."
    : "It moves to Recent, and carries on from where it was when you next send to it.";
  return running === "dv" ? `Close the session: dv stops the Claude Code running it. ${after}` : `Close the session. ${after}`;
}

// TURN_STEPS are what a turn does, whose times say when it was last at work.
const TURN_STEPS = new Set(["text", "thinking", "tool", "note"]);

// withWorked ends each of Claude's turns with how long it worked, as the
// terminal does, where Claude Code did not write that down: from what began
// the turn to the last thing done in it. The turn still going has none, and a
// marker is an item of its own, so the log stays one child per item.
function withWorked(items, busy) {
  const out = [];
  let start = null;
  let end = 0;
  let last = -1;
  let recorded = false;
  const close = () => {
    if (start && last >= 0 && !recorded && end > start.at) out.splice(last + 1, 0, { key: "worked:" + start.key, kind: "worked", took: end - start.at });
  };
  for (const it of items) {
    if (it.turn) {
      close();
      [start, end, last, recorded] = [{ key: it.key, at: Date.parse(it.at) }, 0, -1, false];
    } else if (it.kind === "worked") recorded = true;
    else if (TURN_STEPS.has(it.kind) && it.at) {
      end = Math.max(end, Date.parse(it.at) + (it.result?.took || 0));
      last = out.length;
    }
    out.push(it);
  }
  if (!busy) close();
  return out;
}

const Item = memo(function Item(props) {
  const { item } = props;
  switch (item.kind) {
    case "worked":
      return <div className="agent-worked">Worked for {duration(Math.max(item.took, 1000), true)}</div>;
    case "prompt":
    case "command":
    case "shell":
      return (
        <Prompt
          item={item}
          session={props.session}
          hint={props.hint}
          canRewind={props.canRewind}
          onRewind={props.onRewind}
          onEdit={props.onEdit}
          onOpenFile={props.onOpenFile}
          onHold={props.onHold}
          onUndo={props.onUndo}
        />
      );
    case "text":
      return <AgentText text={item.text} root={props.root} onAttach={props.onAttach} />;
    case "thinking":
      return <Thinking text={item.text} />;
    case "note":
      return <div className={cx("agent-note", item.error && "error")}>{item.text}</div>;
    case "output":
      return <Markdown md={mdOutput} text={item.text} className={cx("markdown agent-text agent-output", item.error && "error")} />;
    case "compact":
      return <Compacted item={item} />;
    case "mode":
      return <div className="agent-mode-line">{modeChange(item.from, item.text)}</div>;
    case "model":
      return <ModelChange item={item} />;
    case "peer":
      return <PeerMessage item={item} />;
    case "report":
      return <AgentReport item={item} />;
    case "tool":
      // Folded into the run's first call, but still one child per item: the
      // view finds items by their place among the conversation's children.
      if (props.folded) return <div hidden />;
      if (props.run) {
        return <ToolGroup calls={props.run} session={props.session} root={props.root} busy={props.busy} running={props.running} onOpenFile={props.onOpenFile} />;
      }
      const call = item.result?.edited ? (
        <EditCard {...props} />
      ) : (
        <ToolRow item={item} session={props.session} root={props.root} busy={props.busy} running={props.running} onOpenFile={props.onOpenFile} />
      );
      if (!item.result?.said) return call;
      return (
        <div className="agent-answered">
          {call}
          <Answered result={item.result} onOpenFile={props.onOpenFile} />
        </div>
      );
  }
  return null;
});

// PeerMessage is what another session sent this one with SendMessage. It is
// not what you said, so it keeps to the left, with who sent it.
function PeerMessage({ item }) {
  return (
    <div className="agent-peer">
      <div className="agent-peer-from">Message from {item.from || "another session"}</div>
      <Markdown md={md} text={item.text} className="markdown agent-text" />
    </div>
  );
}

// AgentReport is what an agent left running came back with: its words, not
// yours, under the task it was given, with the way into its conversation.
function AgentReport({ item }) {
  const openCall = useContext(OpenCall);
  return (
    <div className="agent-peer agent-report">
      <div className="agent-peer-from">
        <span>{item.from ? `Report · ${item.from}` : "An agent's report"}</span>
        {openCall && item.toolId && (
          <button className="link" onClick={() => openCall(item.toolId)} title="The agent's own conversation">
            Conversation
          </button>
        )}
      </div>
      <Folded>
        <Markdown md={md} text={item.text} className="markdown agent-text" />
      </Folded>
    </div>
  );
}

// Prompt is what you said, set to the right. One still on its way in is
// pending; its pictures are the ones sent, where the transcript's are fetched.
// On a phone, onHold is a long press on it, onTap a tap, and onUndo its Undo.
function Prompt({ item, session, pictures, pending, queued, hint, canRewind, onRewind, onEdit, onOpenFile, onHold, onUndo, onTap }) {
  const { text, refs, via: viaApp } = useMemo(() => (item.answer ? splitSaid : splitContext)(item.text), [item.text, item.answer]);
  const via = viaApp !== "dv" && viaApp;
  const n = item.images || 0;
  const srcs = pictures ? pictures.map(dataURL) : pending ? [] : Array.from({ length: n }, (_, i) => api.agentPromptImageURL(session, item.uuid, i));
  const press = useLongPress(() => onHold(item));
  // Not a click that ends selecting its text, nor one on what has a click of
  // its own in it - a chip, a picture, what a picture opens over the page.
  const tap = (e) => e.currentTarget.contains(e.target) && !e.target.closest("a, button") && getSelection().isCollapsed && onTap();
  const touch = onHold && !pending ? press : onTap ? { onClick: tap } : null;
  return (
    <div
      className={cx(
        "agent-prompt",
        (item.kind === "command" || item.kind === "shell") && "command",
        item.kind === "shell" && "shell",
        pending && "pending",
        queued && "queued",
        onTap && "tappable",
      )}
      {...touch}
    >
      {srcs.length > 0 && (
        <div className="agent-prompt-images">
          {srcs.map((src, i) => (
            <ToolImage key={i} src={src} name={`Image ${i + 1}`} />
          ))}
        </div>
      )}
      {!srcs.length && n > 0 && <div className="agent-prompt-text dim">{n === 1 ? "An image" : `${n} images`}</div>}
      {item.kind === "shell" ? (
        <>
          <div className="agent-prompt-text">
            <span className="shell-bang">!</span> {item.text}
          </div>
          {item.result &&
            (item.result.text ? <Lines className="agent-result" text={item.result.text} /> : <div className="agent-prompt-foot">No output</div>)}
        </>
      ) : (
        text && <div className="agent-prompt-text">{secretsInText(text)}</div>
      )}
      <Refs refs={refs} raw={item.kind === "prompt" && CONTEXT.test(item.text) && item.text} onOpenFile={onOpenFile} />
      {(queued || hint || via || item.answer || onUndo) && (
        <div className="agent-prompt-foot">
          {item.answer && <span>With your {item.answer}</span>}
          {via && <span title={`Sent from ${via}, where the reply was asked to be brief`}>via {via}</span>}
          {queued && <span title="Read once the step under way is done">Queued</span>}
          {hint && <span className="agent-prompt-hint">{hint}</span>}
          {onUndo && (
            <button
              className="agent-undo"
              title="Take it back to edit (Esc)"
              onClick={(e) => {
                e.stopPropagation();
                onUndo(item.uuid);
              }}
            >
              Undo
            </button>
          )}
        </div>
      )}
      {((canRewind && item.uuid && !pending) || item.at) && (
        <span className="agent-rewind">
          {item.at && (
            <time className="agent-prompt-time" dateTime={item.at} title={new Date(item.at).toLocaleString()}>
              {clockTime(item.at)}
            </time>
          )}
          {canRewind && item.uuid && !pending && onEdit && (
            <button className="ghost" onClick={() => onEdit(item)} title="Edit: the conversation goes back to before this message, which comes back to change. Files changed since stay as they are.">
              <IconEdit size={12} />
            </button>
          )}
          {canRewind && item.uuid && !pending && (
            <button className="ghost" onClick={() => onRewind({ prompt: item })} title="Rewind to before this message (Esc Esc)">
              <IconUndo size={12} />
            </button>
          )}
        </span>
      )}
    </div>
  );
}

// clockTime is when a message was sent, by the clock; with its day once it isn't today's.
function clockTime(at) {
  const d = new Date(at);
  const time = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return d.toDateString() === new Date().toDateString() ? time : `${d.toLocaleDateString([], { month: "short", day: "numeric" })}, ${time}`;
}

// Refs is what went with a message, a chip each, one opened at a time. raw is
// the message as the agent got it, where the page added context to it.
function Refs({ refs, raw, onOpenFile }) {
  const [shown, setShown] = useState(-1);
  if (!refs.length && !raw) return null;
  const toggle = (i) => () => setShown(i === shown ? -1 : i);
  return (
    <>
      <div className="agent-chips">
        {refs.map((r, i) => (
          <Chip
            key={i}
            kind={r.kind}
            path={r.path}
            lines={r.lines}
            label={r.label}
            title={r.kind === "looking" ? "What you were looking at, as it went with the message" : undefined}
            on={i === shown}
            // Only a file's name went, so there is nothing to show but the file.
            onClick={r.kind === "file" ? onOpenFile && (() => onOpenFile(r.path)) : toggle(i)}
          />
        ))}
        {raw && <Chip label="as sent" title="The whole message as the agent got it, with what dv added" on={shown === refs.length} onClick={toggle(refs.length)} />}
      </div>
      {refs[shown] && <Sent entry={refs[shown]} onOpenFile={onOpenFile} />}
      {raw && shown === refs.length && (
        <div className="agent-sent">
          <pre className="agent-sent-raw">{raw}</pre>
        </div>
      )}
    </>
  );
}

// Answered is what you wrote with an answer to a call, set out as a message of yours.
function Answered({ result: r, onOpenFile }) {
  const { text, refs } = useMemo(() => splitSaid(r.said), [r.said]);
  return (
    <div className="agent-prompt">
      {text && <div className="agent-prompt-text">{text}</div>}
      <Refs refs={refs} onOpenFile={onOpenFile} />
      <div className="agent-prompt-foot">
        <span>With your {r.yes ? "yes" : "no"}</span>
      </div>
    </div>
  );
}

// Sent is what a chip stood for as the message went: code as it was then,
// which the file may no longer hold, or a note or comment in full.
function Sent({ entry, onOpenFile }) {
  if (entry.kind === "code") {
    const read = { path: entry.path, start: parseInt(entry.lines) || 1, content: codeLines(entry.body).join("\n"), inRepo: !!onOpenFile };
    return (
      <div className="agent-sent">
        {entry.from && <div className="agent-sent-from">{entry.from}</div>}
        <ReadLines read={read} onOpenFile={onOpenFile} />
      </div>
    );
  }
  const { quote, words } = unquote(entry.body);
  return (
    <div className="agent-sent">
      {quote.length > 0 && <pre className="quote">{quote.join("\n")}</pre>}
      {words && <div className="agent-sent-words">{words}</div>}
    </div>
  );
}

// Kept as written, line breaks and all, less the blank lines around it.
// A Codex model's reasoning comes as Markdown summaries, each headed in bold.
const Thinking = ({ text }) => <Markdown md={md} text={text.trim()} className="markdown agent-thinking" />;

// How long Shift+Tab waits for another press before the mode it is on is sent.
const MODE_SETTLE_MS = 1000;

// Permission modes as the mode picker names them.
const MODE_NAMES = {
  default: "Ask before edits",
  acceptEdits: "Accept edits",
  plan: "Plan",
  auto: "Auto",
  autoAskEdits: "Auto, ask before edits", // dv's own: auto, with each edit put to you
  bypassPermissions: "Bypass permissions",
  dontAsk: "Don't ask",
  fullAccess: "Full access", // Codex's own config, without its sandbox
};

// On a phone's message box, where both pickers and Send share one line.
const MODE_SHORT = { default: "Ask first", autoAskEdits: "Auto, ask", bypassPermissions: "Bypass" };

const globLines = (text) =>
  text
    .split("\n")
    .map((g) => g.trim())
    .filter(Boolean);

// UnaskedEdits is the files Auto, ask before edits leaves to auto mode, as
// globs. They are the reader's, for every folder, and a session goes by them
// from its next edit, which dv checks as Claude makes it.
function UnaskedEdits() {
  const [text, setText] = usePref("user", "unaskedEdits", "");
  return (
    <label className="unasked">
      <span className="unasked-title">Don't ask about edits to</span>
      <textarea
        value={text}
        rows={4}
        placeholder={"*.md\ndocs/\n**/*_test.go"}
        spellCheck={false}
        autoCapitalize="off"
        autoFocus
        onChange={(e) => setText(e.target.value)}
      />
      <span className="unasked-note">
        One glob a line, from the folder's root, as the file filter reads them. Claude edits these without asking, in every folder, from its next edit.
      </span>
    </label>
  );
}
const EFFORT_SHORT = { minimal: "Min", medium: "Med", xhigh: "XHigh" };

// modeChange words a change of permission mode: plan mode is a place Claude
// goes into and comes out of, the others are switched between.
function modeChange(from, to) {
  const name = MODE_NAMES[to] || to;
  if (to === "plan") return "Entered plan mode";
  if (from === "plan") return `Exited plan mode · ${name}`;
  return `Switched to ${name}`;
}

// ModelChange is a move to another model that nobody picked. With Claude
// Code's notice, as when a model's safeguards declined a message, it says
// why; seen only in the transcript, which model answered from there.
function ModelChange({ item }) {
  const from = prettyModel(item.from);
  const to = prettyModel(item.to);
  if (!item.text) return <div className="agent-mode-line">{`${to} answering from here · was ${from}`}</div>;
  return (
    <div className="agent-model-note">
      <div className="agent-model-head">
        <IconBolt size={12} />
        {to ? `${to} answering · was ${from}` : `${from} declined this message`}
      </div>
      <Markdown md={md} text={item.text} className="markdown agent-model-why" />
    </div>
  );
}

// Compacted is where Claude Code summarised the conversation to free its
// context. What came before stays on the page; Claude has only the summary.
function Compacted({ item }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  const { auto, before, after } = item.compacted;
  return (
    <div className="agent-compacted" ref={ref}>
      <button
        className="agent-compacted-line"
        onClick={() => {
          setOpen(!open);
          toggled(ref.current, !open);
        }}
        disabled={!item.text}
        title={`${auto ? "The context was nearly full, so the conversation was" : "The conversation was"} summarised. The agent carries on from the summary, not from the messages above.`}
      >
        {item.text && (open ? <IconChevronDown size={11} /> : <IconChevron size={11} />)}
        Conversation compacted{auto ? " automatically" : ""}
        {before > 0 && <span className="agent-compacted-tokens">{after > 0 ? `${tokens(before)} → ${tokens(after)}` : tokens(before)}</span>}
      </button>
      {open && <Markdown md={md} text={item.text} className="markdown agent-compacted-text" />}
    </div>
  );
}

// Streaming is a reply as it arrives: its text, or its thinking. What a tool
// call is doing shows in the Activity line under it.
function Streaming({ block, root }) {
  if (block.kind === "text") return <AgentText text={block.text} root={root} streaming />;
  if (block.kind === "thinking" && block.text) return <Thinking text={block.text} />;
  return null;
}

// Activity is what Claude is doing, while it works: an orb whose motion is the
// kind of work, a word or two for it, and how long the turn has gone on since.
// held is a question about a secret the turn waits on, put off from asking.
function Activity({ live, items, root, since, held }) {
  const [state, label] = JSON.parse(
    useDwell(JSON.stringify(held ? ["breathing", "Waiting for you: it is about to send what looks like a secret"] : activityOf(live, items, root)), ACTIVITY_DWELL_MS),
  );
  const parts = (
    <>
      <Fade value={state} className="orb">
        {(s) => <Orb state={s} />}
      </Fade>
      <Fade value={label} className="agent-working-label">
        {(l) => l}
      </Fade>
      {since && <Elapsed from={since} className="agent-working-time" />}
    </>
  );
  return held ? (
    <button className="agent-working held" onClick={() => reviewHeld(held.id)} title="Review what it is about to send">
      {parts}
    </button>
  ) : (
    <div className="agent-working">{parts}</div>
  );
}

// Waiting is the Activity line for a session whose turn is over while work it
// left in the background goes on, which wakes it when done.
function Waiting({ background = [] }) {
  const agents = background.filter((b) => b.agent).length;
  const others = background.length - agents;
  const what = [agents && plural(agents, "background agent"), others && plural(others, "background task")].filter(Boolean).join(" and ");
  const only = background.length === 1 && background[0].description;
  const since = background.map((b) => b.started).filter(Boolean).sort()[0];
  return (
    <div className="agent-working" title={background.map((b) => b.description).filter(Boolean).join("\n")}>
      <span className="orb">
        <Orb state="listening" />
      </span>
      <span className="agent-working-label">{["Waiting on " + what, only].filter(Boolean).join(" · ")}</span>
      {since && <Elapsed from={since} className="agent-working-time" />}
    </div>
  );
}

// Elapsed is the time since from, counting up.
function Elapsed({ from, className }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const ms = now - Date.parse(from);
  return ms >= 0 && <span className={className}>{duration(ms, true)}</span>;
}

// Longer than a fade, so one finishes before the next starts; a run of quick
// calls would otherwise flicker.
const ACTIVITY_DWELL_MS = 1000;
const FADE_MS = 600; // .fade-layer's animation

// Fade crossfades from one value to the next: the orbs themselves only cut.
function Fade({ value, className, children }) {
  const [layers, setLayers] = useState([value]);
  if (layers.at(-1) !== value) setLayers([layers.at(-1), value]);
  useEffect(() => {
    if (layers.length === 1) return;
    const t = setTimeout(() => setLayers((ls) => ls.slice(-1)), FADE_MS);
    return () => clearTimeout(t);
  }, [layers]);
  return (
    <span className={cx("fade", className)}>
      {layers.map((v, i) => (
        <span key={v} className={cx("fade-layer", i < layers.length - 1 && "leaving")}>
          {children(v)}
        </span>
      ))}
    </span>
  );
}

// useDwell follows value, but holds each value it takes for at least ms.
function useDwell(value, ms) {
  const [shown, setShown] = useState(value);
  const since = useRef(Date.now());
  useEffect(() => {
    if (value === shown) return;
    const t = setTimeout(() => {
      since.current = Date.now();
      setShown(value);
    }, since.current + ms - Date.now());
    return () => clearTimeout(t);
  }, [value, shown, ms]);
  return shown;
}

const TOOL_ORBS = {
  Read: "searching", Grep: "searching", Glob: "searching", WebSearch: "searching", WebFetch: "searching",
  Edit: "shaping", Write: "shaping", NotebookEdit: "shaping", ImageGeneration: "shaping",
  Agent: "connecting", Task: "connecting",
};

// activityOf is the orb for what Claude is doing and the words beside it,
// which name the call.
function activityOf(live, items, root) {
  if (live?.shell && !live.shell.error && !live.shell.stopped) return ["working", "Running your command"];
  if (live?.status === "compacting") return ["weaving", "Compacting the conversation"];
  if (live?.status === "starting") return ["breathing", "Starting Antigravity"];
  const block = live?.blocks?.at(-1);
  if (block?.kind === "thinking") return ["solving", "Thinking"];
  if (block?.kind === "text") return ["composing", "Writing"];
  // A call still out, the latest first: its name, and what it is on.
  const call = block?.kind === "tool" ? { tool: block.tool } : items.findLast((it) => it.kind === "tool" && !it.result && !it.dropped);
  if (call) {
    const { name, what } = toolSummary(call.tool, call.input, root);
    return [TOOL_ORBS[call.tool] || "working", [name || call.tool, what].filter(Boolean).join(" · ")];
  }
  // A terminal does not say it is compacting, and dv is not always told; past
  // the point Claude Code compacts at, with no call out, that is what it does.
  const c = live?.context;
  if (c?.compact > 0 && c.used >= c.compact) return ["weaving", "Compacting the conversation"];
  // Nothing streaming and no call out: waiting on the model.
  return ["breathing", "Working"];
}

// toolSummary is the line a tool call is shown as: what it acted on.
function toolSummary(tool, input = {}, root) {
  const rel = (p) => (p && root && p.startsWith(root + "/") ? p.slice(root.length + 1) : p || "");
  const firstLine = (s) => (s || "").split("\n")[0];
  switch (tool) {
    case "Bash":
    case "PowerShell":
      return { what: input.description || firstLine(input.command), mono: !input.description };
    case "Read":
      return { what: rel(input.file_path) + (input.offset ? `:${input.offset}` : ""), mono: true };
    case "Edit":
    case "Write":
    case "NotebookEdit":
      return { what: rel(input.file_path || input.notebook_path), mono: true };
    case "Grep":
      return { what: input.pattern + (input.glob ? `  ${input.glob}` : input.path ? `  ${rel(input.path)}` : ""), mono: true };
    case "Glob":
      return { what: input.pattern, mono: true };
    case "WebFetch":
      return { what: input.url, mono: true };
    case "WebSearch":
      return { what: input.query };
    case "Agent":
    case "Task":
      return { what: input.description || firstLine(input.prompt) };
    case "TodoWrite":
      return { what: "Updated the to-do list" };
    case "AskUserQuestion":
      return { what: input.questions?.[0]?.question || "" };
    case "ExitPlanMode":
      return { what: "Proposed a plan" };
    case "Skill":
      return { what: input.skill || input.command || "" };
    case "ImageGeneration":
      return { name: "Image", what: firstLine(input.prompt) || rel(input.file_path) };
    case "SendMessage":
      return { name: "Message", what: [`to ${input.to}`, input.summary].filter(Boolean).join(" · ") };
  }
  const mcp = /^mcp__(.+?)__(.+)$/.exec(tool);
  if (mcp) return { name: mcp[1], what: mcp[2] };
  return { what: "" };
}

function ToolRow({ item, session, root, busy, running, onOpenFile }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  const input = item.input || {};
  const r = item.result;
  const d = r?.detail;
  const { name, what, mono } = toolSummary(item.tool, input, root);
  const seen = sawImage(item);
  const state = toolState(item, busy, running);
  const command = item.tool === "Bash" || item.tool === "PowerShell";
  // One left in the background ran on after its result, so its time is not known.
  const took = command && r?.took > 0 && !item.task && state !== "background" && duration(r.took);
  const sum = [toolDetail(item.tool, r, item.task, state), took].filter(Boolean).join(" · ");
  const rel = inRepo(input.file_path, root);
  const file = item.tool === "Read" && d?.kind === "text" && rel && { path: rel, line: d.start || 1 };
  const openCall = useContext(OpenCall);
  // A command's output is only kept while it runs; an agent's conversation, for good.
  const peek = openCall && peekable(item);
  const opens = peek === "agent" || (peek === "command" && state === "background");
  return (
    <div className={cx("agent-tool", open && "open", state)} id={"tool-" + item.toolId} ref={ref}>
      <div className="agent-tool-row">
        <button
          className="agent-tool-toggle"
          onClick={() => {
            setOpen(!open);
            toggled(ref.current, !open);
          }}
          title={seen ? (open ? "Show the picture small" : "Show the picture larger") : undefined}
        >
          <span className={cx("agent-tool-state", state)} title={STATES[state]} />
          <span className="agent-tool-name">{seen ? "Viewed" : name || item.tool}</span>
          <span className={cx("agent-tool-what", mono && "mono")}>
            {LRM}
            {secretsInText(what)}
          </span>
          {sum && <span className="agent-tool-sum">{sum}</span>}
          {command && state === "running" && item.at && <Elapsed from={item.at} className="agent-tool-sum" />}
        </button>
        {file && (
          <button className="view-file" onClick={() => onOpenFile(file.path, file.line)} title="The file as it is now, where it was read">
            <IconFile size={12} />
            <span className="btn-label">File</span>
          </button>
        )}
        {opens && (
          <button className="view-file" onClick={() => openCall(item.toolId)} title={peek === "agent" ? "The agent's own conversation" : "The command's output so far, as it comes"}>
            <span className="btn-label">{peek === "agent" ? "Conversation" : "Output"}</span>
          </button>
        )}
      </div>
      {item.tool === "TodoWrite" && <Todos todos={input.todos} />}
      {/* A picture made is what the call is for, so it shows without opening; one
          looked at shows what the agent saw, small enough to read past. */}
      {item.tool === "ImageGeneration" && d?.kind === "image" && !r.isError && (
        <div className="agent-tool-body">
          <ToolImage src={api.agentImageURL(session, item.toolId)} name={what} />
        </div>
      )}
      {seen && <ToolImage src={api.agentImageURL(session, item.toolId)} detail={d} name={what} thumb={!open} />}
      {open &&
        !seen &&
        (item.tool === "ImageGeneration" ? (
          <div className="agent-tool-body">{r?.isError ? <pre className="agent-result error">{r.text}</pre> : <Fields input={input} />}</div>
        ) : d?.kind === "image" && !r.isError ? (
          <ToolImage src={api.agentImageURL(session, item.toolId)} detail={d} name={what} />
        ) : (
          <div className="agent-tool-body">
            <ToolBody item={item} session={session} root={root} onOpenFile={onOpenFile} />
          </div>
        ))}
    </div>
  );
}

// ToolGroup is calls made one after another, once they are done: one line for
// what they did together, which opens on each call's own line. The pictures
// among them stay in sight under it, small.
function ToolGroup({ calls, session, root, busy, running, onOpenFile }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  const failed = calls.filter((c) => c.result?.isError).length;
  const seen = calls.filter(sawImage);
  return (
    <div className={cx("agent-tool", "agent-tools", open && "open")} ref={ref}>
      <div className="agent-tool-row">
        <button
          className="agent-tool-toggle"
          onClick={() => {
            setOpen(!open);
            toggled(ref.current, !open);
          }}
          title={open ? "Fold these calls into one line" : "Show each call"}
        >
          {open ? <IconChevronDown size={11} /> : <IconChevron size={11} />}
          <span className="agent-tool-what">{didTogether(calls)}</span>
          {failed > 0 && <span className="agent-tool-sum failed">{failed} failed</span>}
        </button>
      </div>
      {open ? (
        <div className="agent-tools-list">
          {calls.map((c) => (
            <ToolRow key={c.key} item={c} session={session} root={root} busy={busy} running={running} onOpenFile={onOpenFile} />
          ))}
        </div>
      ) : (
        seen.length > 0 && (
          <div className="agent-image-strip">
            {seen.map((c) => (
              <ToolImage key={c.key} src={api.agentImageURL(session, c.toolId)} detail={c.result.detail} name={toolSummary(c.tool, c.input, root).what} thumb />
            ))}
          </div>
        )
      )}
    </div>
  );
}

// What calls of each kind did, counted: "read 3 files".
const DID = [
  [["Read"], "read", "a file", "files"],
  [["Grep", "Glob", "LS"], "searched for", "a pattern", "patterns"],
  [["Bash", "PowerShell"], "ran", "a command", "commands"],
  [["WebFetch"], "fetched", "a page", "pages"],
  [["WebSearch"], "ran", "a web search", "web searches"],
  [["Agent", "Task"], "ran", "an agent", "agents"],
  [["Skill"], "used", "a skill", "skills"],
  [["ImageGeneration"], "made", "an image", "images"],
];
// One kind for the rest, so they count together.
const DID_OTHER = [[], "used", "a tool", "tools"];
const DID_VIEW = [[], "viewed", "an image", "images"];

function didTogether(calls) {
  const counts = new Map();
  for (const c of calls) {
    const kind = sawImage(c) ? DID_VIEW : DID.find(([tools]) => tools.includes(c.tool)) || DID_OTHER;
    counts.set(kind, (counts.get(kind) || 0) + 1);
  }
  const said = [...counts].map(([[, verb, one, many], n]) => `${verb} ${n === 1 ? one : `${n} ${many}`}`).join(", ");
  return said[0].toUpperCase() + said.slice(1);
}

// sawImage is a file read that was a picture, which the agent saw as one.
const sawImage = (it) => it.tool === "Read" && it.result?.detail?.kind === "image" && !it.result.isError;

// foldable is a call that goes into a run of them: done, and saying no more
// on its own line than the run's does. An edit is its diff, the to-do list
// its list, and a question or a plan is read for itself.
const UNFOLDED = new Set(["TodoWrite", "AskUserQuestion", "ExitPlanMode", "ImageGeneration", "SendMessage"]);
function foldable(it, busy, running) {
  if (it.kind !== "tool" || it.result?.edited || it.result?.said || UNFOLDED.has(it.tool)) return false;
  return ["done", "failed", "stopped"].includes(toolState(it, busy, running));
}

// runsOf finds calls done one after another, which read as one line: by the
// first call's key, the run; and the keys of the calls folded into it. A
// picture looked at folds even alone, as it would among others.
function runsOf(items, busy, running) {
  const byFirst = new Map();
  const folded = new Set();
  let run = [];
  const end = () => {
    if (run.length > 1 || (run.length === 1 && sawImage(run[0]))) {
      byFirst.set(run[0].key, run);
      for (const it of run.slice(1)) folded.add(it.key);
    }
    run = [];
  };
  for (const it of items) {
    if (foldable(it, busy, running)) run.push(it);
    else end();
  }
  end();
  return { byFirst, folded };
}

// peekable is what a call can be opened on: an agent on its conversation, a
// command left in the background on its output.
function peekable(it) {
  if (it.kind !== "tool") return "";
  if (it.tool === "Agent" || it.tool === "Task") return "agent";
  if ((it.tool === "Bash" || it.tool === "PowerShell") && it.result?.detail?.background) return "command";
  return "";
}

const working = (it, busy, running) => ["running", "background"].includes(toolState(it, busy, running));

const STATES = {
  running: "Running",
  background: "Running in the background",
  unfinished: "Never finished",
  failed: "Failed",
  stopped: "Stopped",
  done: "Done",
};

// toolState is what a call's dot says. Work left in the background is not done
// when its result comes, which only says it started, but when Claude Code says
// it ended - or never, once nothing is running it.
function toolState({ result: r, task, dropped }, busy, running) {
  if (!r) return busy && !dropped ? "running" : "unfinished";
  if (r.isError) return "failed";
  if (task) return task.status === "completed" ? "done" : task.status === "failed" ? "failed" : "stopped";
  if (r.detail?.background) return running ? "background" : "unfinished";
  return "done";
}

const plural = (n, one, many = one + "s") => `${n.toLocaleString()} ${n === 1 ? one : many}`;

// toolDetail is the few words after a call that say what came of it.
function toolDetail(tool, r, task, state) {
  const d = r?.detail;
  if (task) {
    const code = /exit code (\d+)/.exec(task.summary || "");
    return code ? `exit ${code[1]}` : task.status;
  }
  if (state === "background") return "in the background";
  if (!d || r.isError) return "";
  switch (tool) {
    case "Read":
      if (d.kind === "image") return d.width ? `${d.width}×${d.height}` : "image";
      if (d.kind !== "text") return d.kind;
      if (d.total > d.lines) return `lines ${d.start}–${d.start + d.lines - 1} of ${d.total.toLocaleString()}`;
      return plural(d.lines || 0, "line");
    case "Grep":
      return d.kind === "content" ? plural(d.lines || 0, "matching line") : plural(d.files ?? 0, "file");
    case "Glob":
      return plural(d.files ?? 0, "file") + (d.more ? "+" : "");
    case "Bash":
    case "PowerShell":
      if (d.interrupted) return "interrupted";
      return d.lines ? plural(d.lines, "line") + " of output" : "no output";
    case "WebFetch":
      return [d.status, d.bytes && `${Math.max(1, Math.round(d.bytes / 1024))} KB`].filter(Boolean).join(" · ");
    case "WebSearch":
      return plural(d.results ?? 0, "result");
  }
  return "";
}

// inRepo is a path relative to the repository, or "" for one outside it.
function inRepo(path, root) {
  return path && root && path.startsWith(root + "/") ? path.slice(root.length + 1) : "";
}

// ToolImage is a picture Claude was shown, under its line once that is opened.
// Until it is in, its place is held by a spinner: .loading also keeps a
// scrolled-up reader's place while it grows.
function ToolImage({ src, detail = {}, name, thumb }) {
  const [shown, setShown] = useState(null); // the src full size, which may be another picture's
  const [state, setState] = useState("loading");
  const phone = useMedia(PHONE_APP);
  const pictures = useContext(Pictures);
  const at = shown ? pictures.findIndex((p) => p.src === shown) : -1;
  const pic = at >= 0 ? pictures[at] : { src: shown, name };
  const prev = pictures[at - 1];
  const next = at >= 0 ? pictures[at + 1] : undefined;
  useEffect(() => {
    if (!shown || phone) return;
    const onKey = (e) => {
      if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      const to = e.key === "ArrowLeft" ? prev : e.key === "ArrowRight" ? next : null;
      if (!to) return;
      e.preventDefault();
      e.stopPropagation();
      setShown(to.src);
    };
    document.addEventListener("keydown", onKey, true);
    // Fetched ahead, so the arrows don't land on an empty frame.
    for (const p of [prev, next]) if (p) new Image().src = p.src;
    return () => document.removeEventListener("keydown", onKey, true);
  }, [shown, phone, prev, next]);
  if (state === "failed") return <div className={cx("agent-image", "failed", thumb && "thumb")}>{thumb ? "Not loaded" : "The picture could not be loaded"}</div>;
  return (
    <>
      <button
        className={cx("agent-image", state === "loading" && "loading", thumb && "thumb")}
        onClick={() => setShown(src)}
        title={thumb && name ? `${name}: see it full size` : "See it full size"}
      >
        <img
          src={src}
          alt=""
          loading="lazy"
          width={detail.width || undefined}
          height={detail.height || undefined}
          onLoad={() => setState("shown")}
          onError={() => setState("failed")}
        />
        {state === "loading" && <span className="spinner" />}
      </button>
      {shown && phone && (
        <Photo
          src={pic.src}
          name={pic.name}
          count={(prev || next) && `${at + 1} of ${pictures.length}`}
          prev={prev?.src}
          next={next?.src}
          onTurn={setShown}
          onClose={() => setShown(null)}
        />
      )}
      {shown && !phone && (
        <Modal wide centred className="image-view" onClose={() => setShown(null)}>
          <div className="viewer-head">
            <span className="path">{pic.name}</span>
            <span className="spacer" />
            {(prev || next) && (
              <>
                <span className="at">
                  {at + 1} of {pictures.length}
                </span>
                <button className="ghost" onClick={() => setShown(prev.src)} disabled={!prev} title="Previous picture (←)">
                  <IconBack size={13} />
                </button>
                <button className="ghost" onClick={() => setShown(next.src)} disabled={!next} title="Next picture (→)">
                  <IconForward size={13} />
                </button>
              </>
            )}
            <button className="ghost" onClick={() => setShown(null)} title="Close (Esc)">
              <IconX size={13} />
            </button>
          </div>
          <div className="image-view-body">
            <img src={pic.src} alt="" />
          </div>
        </Modal>
      )}
    </>
  );
}

// AgentText is a reply's text, with the files it shows drawn where they stand.
function AgentText({ text, root, streaming, onAttach }) {
  const parts = useMemo(() => splitShown(md, text), [text]);
  const className = cx("markdown agent-text", streaming && "streaming");
  const env = { root, dir: useContext(SessionDir) };
  return (
    <div className="agent-reply" ref={copiesAll(text)}>
      {parts.map((p, i) =>
        p.path ? (
          <Shown key={i} file={p} root={root} streaming={streaming} onAttach={onAttach} />
        ) : (
          <Markdown key={i} md={md} env={env} text={p.text} className={className} />
        ),
      )}
    </div>
  );
}

// Shown is a file a reply shows, framed as an edit is, to send back with the
// next message: a picture to open full size, a video or sound to play, a page
// or PDF to use in place or full size. Anything else is a link to it. A page or
// PDF still being written of has only its head, so it loads once, when the
// reply is done.
export function Shown({ file, root, streaming, onAttach }) {
  const dir = useContext(SessionDir);
  const path = absolute(file.path, dir || root);
  const kind = kindOf(file.path);
  const src = api.viewURL(path) + file.rest;
  const name = file.title || file.path.slice(file.path.search(/[^\\/]*$/));
  const [ref, version, missing] = useChanges(kind === "file" ? null : src);
  const [full, setFull] = useState(false);

  if (kind === "file") {
    const rel = inside(path, root);
    return (
      <a
        className={cx("view-file agent-shown-file", rel && "path-link")}
        href={rel ? "/" + rel : src}
        data-path={rel || undefined}
        target={rel ? undefined : "_blank"}
        rel="noopener"
        title={file.path}
      >
        <IconFile size={12} />
        {name}
      </a>
    );
  }
  // Fetched afresh once changed, past what the browser keeps of the last one.
  const fresh = version ? src.replace(/^([^#]*?)(\?[^#]*)?(#.*)?$/, (_, a, q, h) => `${a}${q ? q + "&" : "?"}v=${version}${h || ""}`) : src;
  const big = kind === "page" || kind === "pdf";
  const body = (fill) =>
    missing ? (
      <div className="file-note error">dv cannot find {file.path}</div>
    ) : kind === "page" ? (
      <ShownPage src={src} name={name} version={version} fill={fill} />
    ) : kind === "pdf" ? (
      <PdfView src={fresh} />
    ) : kind === "image" ? (
      <ToolImage key={version} src={fresh} name={name} />
    ) : (
      <Media type={kind + "/"} src={fresh} />
    );
  const open = (
    <a className="view-file" href={src} target="_blank" rel="noopener" title="Open in a new tab">
      <IconOpenOut size={12} />
    </a>
  );
  return (
    <div className={cx("file agent-shown-card", !big && "small")} data-path={file.path} ref={ref}>
      <header className="file-head">
        <FileIcon path={file.path} />
        <h3 className="file-path" title={file.path}>
          <span className="name">{name}</span>
        </h3>
        <span className="spacer" />
        {onAttach && <AttachButton what="this file" onClick={(to) => onAttach({ kind: "file", file: file.path }, to)} />}
        {open}
        {big && (
          <button className="view-file" onClick={() => setFull(true)} title="See it full size">
            <IconMaximize size={12} />
          </button>
        )}
      </header>
      {!(streaming && big) && <div className="file-body agent-shown-body">{body(false)}</div>}
      {full && (
        <Modal wide centred className="viewer page-view" onClose={() => setFull(false)}>
          <div className="viewer-head">
            <span className="path">{name}</span>
            <span className="spacer" />
            {open}
            <button className="ghost" onClick={() => setFull(false)} title="Close (Esc)">
              <IconX size={13} />
            </button>
          </div>
          <div className="page-view-body">{body(true)}</div>
        </Modal>
      )}
    </div>
  );
}

// useChanges counts the times the file at src has changed since it was shown,
// looked at every few seconds while it is on screen, and says whether it is
// missing.
function useChanges(src) {
  const ref = useRef(null);
  const [state, setState] = useState({ version: 0, missing: false });
  useEffect(() => {
    const el = ref.current;
    if (!src || !el) return;
    let seen = null;
    let onScreen = false;
    const look = () =>
      fetch(src, { method: "HEAD", cache: "no-store" })
        .then((r) => (r.ok ? `${r.headers.get("last-modified")} ${r.headers.get("content-length")}` : "missing"))
        // dv out of reach says nothing of the file.
        .catch(() => seen)
        .then((now) => {
          if (now === seen) return;
          const changed = seen !== null;
          seen = now;
          setState((s) => ({ version: s.version + (changed ? 1 : 0), missing: now === "missing" }));
        });
    const io = new IntersectionObserver(([e]) => (onScreen = e.isIntersecting), { root: el.closest(".agent-scroll") });
    io.observe(el);
    look();
    const timer = setInterval(() => onScreen && !document.hidden && look(), 2000);
    return () => {
      io.disconnect();
      clearInterval(timer);
    };
  }, [src]);
  return [ref, state.version, state.missing];
}

const PAGE_MIN = 40; // px: less is a page laid out to the frame, not its content

// ShownPage is a page in the conversation, as tall as its content so that only
// the conversation scrolls - or filling what holds it. It is dv's own, so its
// height is read off it, and a change to the file reloads it in place.
function ShownPage({ src, name, version, fill }) {
  const ref = useRef(null);
  const [height, setHeight] = useState(0);
  // Until measured it is .loading, so a place being restored waits for its
  // real height rather than being pushed by it.
  const [measured, setMeasured] = useState(false);
  const first = useRef(version);
  useEffect(() => {
    if (version !== first.current) ref.current?.contentWindow?.location.reload();
  }, [version]);
  const loaded = () => {
    // For SelectionAsk to hear what is selected in it, a document of its own.
    ref.current?.dispatchEvent(new Event("dv:page", { bubbles: true }));
    const win = ref.current?.contentWindow;
    const doc = ref.current?.contentDocument;
    setMeasured(true);
    if (fill || !win || !doc?.body) return;
    // A page laid out to its window - 100vh and a margin - outgrows the frame
    // again each time the frame grows. Doing so at once by as much as before,
    // it is left the height it has, less what it outgrows it by - the margin,
    // which would only be a scrollbar inside the conversation's. Doing so at
    // once for long, it is just left.
    let gap = 0;
    let fitted = -Infinity;
    let echoes = 0;
    const measure = () => {
      if (echoes < 0) return;
      const content = Math.ceil(Math.max(doc.documentElement.getBoundingClientRect().height, doc.body.scrollHeight));
      // A sideways scrollbar is room the content does not have.
      const want = content + win.innerHeight - doc.documentElement.clientHeight;
      const over = want - win.innerHeight;
      if (Math.abs(over) < 1) return;
      const echo = performance.now() - fitted < 500;
      echoes = echo ? echoes + 1 : 0;
      if (echo && over > 0 && Math.abs(over - gap) < 1) {
        doc.documentElement.style.overflowY = "hidden";
        return void (echoes = -1);
      }
      if (echo && over > 0 && echoes > 30) return void (echoes = -1);
      gap = over;
      fitted = performance.now();
      setHeight(content < PAGE_MIN ? 0 : want);
    };
    measure();
    new win.ResizeObserver(measure).observe(doc.body);
  };
  return (
    <iframe
      ref={ref}
      className={cx(!measured && "loading")}
      src={src}
      title={name}
      loading="lazy"
      onLoad={loaded}
      style={height >= PAGE_MIN ? { height } : undefined}
    />
  );
}

// Tools whose calls say what they did well enough in their line; the rest
// show their arguments when opened.
const SAID = new Set(["Read", "Glob", "WebFetch", "WebSearch", "TodoWrite"]);

// ToolBody is a call opened: its arguments where they add to the line, and
// what it came back with, fetched whole.
function ToolBody({ item, session, root, onOpenFile }) {
  const input = item.input || {};
  const r = item.result;
  const [out, setOut] = useState(null);
  usePathsVersion();
  useEffect(() => {
    if (!r) return;
    let live = true;
    api.agentOutput(session, item.toolId).then(
      (o) => live && setOut(o),
      (e) => live && setOut({ error: e.message }),
    );
    return () => {
      live = false;
    };
  }, [session, item.toolId, !!r]);

  const tool = item.tool;
  if (tool === "AskUserQuestion" && r?.detail?.answers && input.questions) return <AskedAnswers questions={input.questions} detail={r.detail} />;
  return (
    <>
      {tool === "Bash" || tool === "PowerShell" ? (
        <Command text={input.command || ""} lang={tool === "Bash" ? "bash" : "powershell"} />
      ) : tool === "ExitPlanMode" && input.plan ? (
        <Markdown md={md} text={input.plan} className="markdown agent-plan" />
      ) : (tool === "Agent" || tool === "Task") && input.prompt ? (
        <Folded className="agent-folded-prompt">
          <Markdown md={md} text={input.prompt} className="markdown agent-page" />
        </Folded>
      ) : tool === "SendMessage" && typeof input.message === "string" ? (
        <Markdown md={md} text={input.message} className="markdown agent-page" />
      ) : (
        !SAID.has(tool) && <Fields input={input} />
      )}
      {/* A no with words is said under the call instead. */}
      {!(r?.said && !r.yes) && (
        <>
          {r && !out && <div className="file-note loading">Loading...</div>}
          {out?.error && <pre className={cx("agent-result", r.isError && "error")} ref={copiesAll(r.text)}>{linkText(r.text)}</pre>}
          {out && !out.error && <Output tool={tool} input={input} out={out} failed={r.isError} root={root} onOpenFile={onOpenFile} />}
        </>
      )}
    </>
  );
}

// AskedAnswers is a question call once answered, as it was asked: each
// option, the ones picked ticked, then anything written in and the note.
function AskedAnswers({ questions, detail }) {
  return (
    <div className="prompt-answered">
      {questions.map((q) => {
        // Picked labels and written text come joined by ", ", so a label is
        // picked if it is one of the answer's parts; what's left was written.
        let rest = `, ${detail.answers[q.question] || ""}, `;
        const picked = new Set();
        for (const o of q.options || []) {
          if (rest.includes(`, ${o.label}, `)) {
            picked.add(o.label);
            rest = rest.replace(`, ${o.label}, `, ", ");
          }
        }
        const written = rest.slice(2, -2).trim();
        const note = detail.notes?.[q.question];
        return (
          <div key={q.question} className="prompt-answer">
            <div className="prompt-question">
              {q.header && <span className="tag-generated">{q.header}</span>} {q.question}
            </div>
            <div className="prompt-list">
              {(q.options || []).map((o, i) => (
                <div key={o.label} className={cx("palette-row", "prompt-option", "choice", picked.has(o.label) && "picked")}>
                  <span className="badge">{picked.has(o.label) ? "✓" : i + 1}</span>
                  <span className="prompt-choice">
                    <span className="label">{o.label}</span>
                    {o.description && <span className="prompt-choice-desc">{o.description}</span>}
                  </span>
                </div>
              ))}
              {written && (
                <div className="palette-row prompt-option choice picked">
                  <span className="badge">✓</span>
                  <span className="prompt-choice">
                    <span className="label">{written}</span>
                  </span>
                </div>
              )}
              {note && (
                <div className="palette-row prompt-option choice">
                  <span className="badge">⇥</span>
                  <span className="prompt-choice">
                    <span className="label">Note: {note}</span>
                  </span>
                </div>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}

function Fields({ input }) {
  const entries = Object.entries(input);
  if (!entries.length) return null;
  return (
    <dl className="prompt-fields">
      {entries.map(([k, v]) => (
        <div key={k}>
          <dt>{k}</dt>
          <dd>{typeof v === "string" ? v : JSON.stringify(v, null, 2)}</dd>
        </div>
      ))}
    </dl>
  );
}

function Output({ tool, input, out, failed, root, onOpenFile }) {
  if (out.read) return <ReadLines read={out.read} onOpenFile={onOpenFile} />;
  if (out.found) return <FoundList found={out.found} path={inRepo(input.path, root) || input.path} onOpenFile={onOpenFile} />;
  if (out.stdout || out.stderr) {
    return (
      <>
        {out.stdout && <Lines className="agent-result" text={out.stdout} />}
        {out.stderr && <Lines className="agent-result stderr" text={out.stderr} />}
      </>
    );
  }
  // A command left in the background has only Claude Code's word on where its
  // output went.
  if ((tool === "Bash" || tool === "PowerShell") && !out.text) return <div className="file-note">No output.</div>;
  if (out.page) return <Markdown md={md} text={out.page} className="markdown agent-page" />;
  if (out.links) {
    return (
      <ul className="agent-links">
        {out.links.map((l, i) => (
          <li key={i}>
            <a href={l.url} target="_blank" rel="noreferrer noopener">
              {l.title || l.url}
            </a>
            <span className="dim">{hostOf(l.url)}</span>
          </li>
        ))}
      </ul>
    );
  }
  if (!out.text) return null;
  if (!failed && (tool === "Agent" || tool === "Task")) {
    return (
      <Folded>
        <Markdown md={md} text={out.text} className="markdown agent-page" />
      </Folded>
    );
  }
  return <Lines className={cx("agent-result", failed && "error")} text={out.text} />;
}

// showLess folds back what a Show less button sits at the end of. Clicked
// there, at the foot of what may be a long page, the fold would leave the view
// past it, so its top is brought back.
function showLess(e, setAll) {
  const el = e.currentTarget.parentElement;
  setAll(false);
  requestAnimationFrame(() => {
    const scroller = el.closest(".agent-scroll");
    if (scroller && el.getBoundingClientRect().top < scroller.getBoundingClientRect().top) el.scrollIntoView({ block: "start" });
  });
}

// Folded shows the start of a long page, fading out, until asked for the rest,
// which then reads with the conversation instead of scrolling in a box of its own.
function Folded({ className, children }) {
  const ref = useRef(null);
  const [all, setAll] = useState(false);
  const [cut, setCut] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || all) return;
    const measure = () => setCut(el.scrollHeight > el.clientHeight + 1);
    const ro = new ResizeObserver(measure);
    ro.observe(el.firstElementChild || el);
    measure();
    return () => ro.disconnect();
  }, [all]);
  return (
    <div className={cx("agent-folded", className, !all && "folded", cut && !all && "cut")}>
      <div className="agent-folded-body" ref={ref}>
        {children}
      </div>
      {cut && (
        <button className="link agent-more" onClick={(e) => (all ? showLess(e, setAll) : setAll(true))}>
          {all ? "Show less" : "Show all"}
        </button>
      )}
    </div>
  );
}

const hostOf = (url) => {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
};

// Past these, a result opens on its start with a way to the rest: a long
// command's output or a whole file would push the conversation out of reach.
const SHOWN_LINES = 12;
const SHOWN_READ = 200;
const SHOWN_FOUND = 200;

function Lines({ className, text }) {
  const [all, setAll] = useState(false);
  usePathsVersion();
  const lines = text.replace(/\n$/, "").split("\n");
  const long = lines.length > SHOWN_LINES + 3;
  const cut = !all && long;
  return (
    <div className={cx(className, "agent-lines")} ref={copiesAll(text.replace(/\n$/, ""))}>
      <pre>{linkText(cut ? lines.slice(0, SHOWN_LINES).join("\n") : text)}</pre>
      {long && (
        <button className="link agent-more" onClick={(e) => (all ? showLess(e, setAll) : setAll(true))}>
          {all ? "Show less" : `Show all ${lines.length.toLocaleString()} lines`}
        </button>
      )}
    </div>
  );
}

// ReadLines is what a Read was given, highlighted, at its own line numbers.
function ReadLines({ read, onOpenFile }) {
  const [all, setAll] = useState(false);
  const [, force] = useState(0);
  useEffect(() => {
    if (read.lang) ensureLanguage(read.lang, () => force((n) => n + 1));
  }, [read.lang]);
  const lines = useMemo(() => read.content.replace(/\n$/, "").split("\n"), [read.content]);
  const shown = useMemo(() => (all ? lines : lines.slice(0, SHOWN_READ)), [lines, all]);
  const ready = langReady(read.lang);
  const html = useMemo(() => highlightLines("read:" + read.path + ":" + read.start, shown, read.lang), [shown, read.lang, read.path, read.start, ready]);
  return (
    <div className="agent-code" ref={copiesAll(lines.join("\n"))}>
      {html.map((h, i) => {
        const n = read.start + i;
        return (
          <div className="agent-code-line" key={n}>
            {read.inRepo ? (
              <button className="n" onClick={() => onOpenFile(read.path, n)} title="Open the file here">
                {n}
              </button>
            ) : (
              <span className="n">{n}</span>
            )}
            <code dangerouslySetInnerHTML={{ __html: h || "&nbsp;" }} />
          </div>
        );
      })}
      {lines.length > SHOWN_READ && (
        <button className="link agent-more" onClick={(e) => (all ? showLess(e, setAll) : setAll(true))}>
          {all ? "Show less" : `Show all ${lines.length.toLocaleString()} lines`}
        </button>
      )}
    </div>
  );
}

// FoundList is what a search turned up: files, or matching lines under their
// file. A line with no file is in the one the search was given.
function FoundList({ found, path, onOpenFile }) {
  const [all, setAll] = useState(false);
  if (!found.length) return <div className="file-note">Nothing found.</div>;
  const shown = all ? found : found.slice(0, SHOWN_FOUND);
  const groups = [];
  for (const f of shown) {
    const p = f.path || path || "";
    const g = groups[groups.length - 1];
    if (g && g.path === p && f.line) g.lines.push(f);
    else groups.push({ path: p, inRepo: f.path ? f.inRepo : !!path && !path.startsWith("/"), lines: f.line ? [f] : [], text: f.line ? "" : f.text });
  }
  const open = (g, line) => g.inRepo && onOpenFile(g.path, line || 1);
  return (
    <div className="agent-found">
      {groups.map((g, i) =>
        !g.path ? (
          <div className="agent-found-text" key={i}>
            {g.text}
          </div>
        ) : (
          <div className="agent-found-file" key={i}>
            <button className="agent-found-path" disabled={!g.inRepo} onClick={() => open(g, g.lines[0]?.line)}>
              {LRM}
              {g.path}
            </button>
            {g.lines.map((f, j) => (
              <button className="agent-found-line" key={j} disabled={!g.inRepo} onClick={() => open(g, f.line)}>
                <span className="n">{f.line}</span>
                <code>{f.text}</code>
              </button>
            ))}
          </div>
        ),
      )}
      {found.length > SHOWN_FOUND && (
        <button className="link agent-more" onClick={(e) => (all ? showLess(e, setAll) : setAll(true))}>
          {all ? "Show less" : `Show all ${found.length.toLocaleString()}`}
        </button>
      )}
    </div>
  );
}

function Command({ text, lang }) {
  const [, force] = useState(0);
  useEffect(() => {
    ensureLanguage(lang, () => force((n) => n + 1));
  }, [lang]);
  const ready = langReady(lang);
  const html = useMemo(() => highlightLines("agent:" + text, text.split("\n"), lang), [text, lang, ready]);
  return (
    <pre className="prompt-command">
      {html.map((h, n) => (
        <code key={n} dangerouslySetInnerHTML={{ __html: h || "&nbsp;" }} />
      ))}
    </pre>
  );
}

function Todos({ todos }) {
  if (!todos?.length) return null;
  const mark = { completed: "✓", in_progress: "▸", pending: "○" };
  return (
    <ul className="agent-todos">
      {todos.map((t, i) => (
        <li key={i} className={t.status}>
          <span className="agent-todo-mark">{mark[t.status] || "○"}</span>
          {t.status === "in_progress" ? t.activeForm || t.content : t.content}
        </li>
      ))}
    </ul>
  );
}

// EditCard is a change Claude made, as a file in the review: the diff is
// fetched when the card nears the screen, and commented on the way the diff
// is. A comment here remembers the edit it was left on, and goes with the next
// message unless taken out.
function EditCard({ item, session, view, contextLines, wrap, threads, onAttach, onComment, onThreadAction, onSymbol, onOpenFile, onReview, hunksFolded }) {
  const whose = "Claude's edit";
  const e = item.result.edited;
  const ref = useRef(null);
  const [state, setState] = useState(null); // { ed } or { error }
  const [expanded, setExpanded] = useState({});
  const [selection, setSelection] = useState(null);
  const [composing, setComposing] = useState(null);
  const [, force] = useState(0);
  // Its own arrow outranks the view's toggle until the toggle is flipped again.
  const [own, setOwn] = useState(null);
  useEffect(() => setOwn(null), [hunksFolded]);
  const collapsed = own ?? !!hunksFolded;
  const fd = state?.ed?.diff;
  // Only a whole file renders: with just the changed lines kept, it would not read.
  const [preview, setPreview] = useState(false);
  const kind = previewKind(e.path);
  const previewable = kind && fd && !fd.binary && !fd.tooLarge && !state.ed.partial;

  useEffect(() => {
    const el = ref.current;
    if (!el || state) return;
    const io = new IntersectionObserver(
      ([entry]) => {
        if (!entry.isIntersecting) return;
        io.disconnect();
        api
          .agentEdit(session, item.toolId)
          .then((ed) => setState({ ed }))
          .catch((err) => setState({ error: err.message }));
      },
      // The conversation's own scroller as the root: against the window, the
      // scroller clips the card first, and the margin never comes into it.
      { root: el.closest(".agent-scroll"), rootMargin: "600px 0px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [session, item.toolId, state]);

  useEffect(() => {
    if (fd?.lang) ensureLanguage(fd.lang, () => force((n) => n + 1));
  }, [fd?.lang]);

  const expand = useCallback((gid, amount) => {
    setExpanded((x) => ({ ...x, [gid]: grow(x[gid], amount) }));
  }, []);

  const startComment = useCallback(
    (side, start, end, selected, excerpt) => {
      const src = side === "old" ? fd?.oldLines : fd?.newLines;
      setComposing({ path: e.path, side, start, end, quote: src ? src.slice(start - 1, end) : [], selected, excerpt });
      setSelection(null);
    },
    [fd, e.path],
  );

  const attach = useMemo(() => onAttach && ((a, to) => onAttach({ ...a, at: whose }, to)), [onAttach, whose]);
  // Written on an edit of its own, it is for the agent: it goes to the session
  // as a note, leaving nothing in the review, which is for what you keep.
  const comment = useCallback(
    ({ file, side, startLine, endLine, quote, excerpt, body }) => {
      attach?.({ kind: "note", file, side, start: startLine, end: endLine, quote, excerpt, body }, session);
      return null;
    },
    [attach, session],
  );
  useEffect(() => {
    const el = ref.current;
    const onComment = (ev) => startComment(ev.detail.side, ev.detail.line, ev.detail.line);
    const onAttachLine = ({ detail: { side, line } }) => {
      const src = side === "old" ? fd?.oldLines : fd?.newLines;
      if (attach && src) attach({ kind: "lines", file: e.path, side, start: line, end: line, quote: [src[line - 1]] });
    };
    el.addEventListener("dv:comment", onComment);
    el.addEventListener("dv:attach", onAttachLine);
    return () => {
      el.removeEventListener("dv:comment", onComment);
      el.removeEventListener("dv:attach", onAttachLine);
    };
  }, [startComment, attach, fd, e.path]);

  const [dir, name] = splitPath(e.path);
  const [copied, copy] = useCopy(e.path);
  const first = fd?.ops?.find((o) => o.k !== 0);
  return (
    <div className="file agent-edit" id={"tool-" + item.toolId} ref={ref}>
      <header className="file-head">
        <button className="file-collapse" onClick={() => setOwn(!collapsed)} title={collapsed ? "Show the change" : "Fold the change to its file"}>
          {collapsed ? <IconChevron /> : <IconChevronDown />}
        </button>
        <span className={cx("badge", e.created ? "st-A" : "st-M")}>{e.created ? "A" : "M"}</span>
        <FileIcon path={e.path} />
        <h3 className="file-path copy-path" title={`Copy the path, ${e.path}`} onClick={copy}>
          <span className="dir">
            {LRM}
            {dir}
            {LRM}
          </span>
          <span className="name">{name}</span>
          {copied && <span className="copied">copied</span>}
        </h3>
        {!e.inRepo && <span className="tag-generated">outside</span>}
        {state?.ed?.partial && (
          <span className="tag-generated" title="The transcript kept only the changed lines">
            hunks
          </span>
        )}
        <span className="spacer" />
        {threads.length > 0 && <span className="file-comments">{threads.length} comment{threads.length === 1 ? "" : "s"}</span>}
        <span className="stat">
          {e.adds > 0 && <span className="add">+{e.adds}</span>}
          {e.dels > 0 && <span className="del">-{e.dels}</span>}
        </span>
        {previewable && (
          <PreviewToggle
            kind={kind}
            on={preview && !collapsed}
            onChange={(on) => {
              setPreview(on);
              if (on) setOwn(false);
            }}
          />
        )}
        {e.inRepo && onReview && (
          <button className="view-file" onClick={() => onReview(e.path)} title="Review it in Diff, with the rest of what is uncommitted">
            <IconSplit size={12} />
            <span className="btn-label">Diff</span>
          </button>
        )}
        {e.inRepo && (
          <button className="view-file" onClick={() => onOpenFile(e.path, first ? first.ns + 1 : 1)} title="The whole file as it is now">
            <IconFile size={12} />
            <span className="btn-label">File</span>
          </button>
        )}
      </header>
      <div className={cx("file-body", wrap && "wrap")} hidden={collapsed}>
        {!state && <div className="file-note loading">Loading...</div>}
        {state?.error && <div className="file-note error">{state.error}</div>}
        {previewable && preview && kind === "markdown" && (
          <MarkdownDocument
            lines={fd.newLines}
            path={e.path}
            onOpenFile={e.inRepo ? onOpenFile : null}
            threads={threads}
            composing={composing}
            setComposing={setComposing}
            onStartComment={startComment}
            onComment={comment}
            toAgent
            onThreadAction={onThreadAction}
            onAttach={attach}
          />
        )}
        {previewable && preview && kind !== "markdown" && <FilePreview path={e.path} oldLines={fd.status !== "A" && fd.oldLines} newLines={fd.newLines} />}
        {fd && !fd.binary && !fd.tooLarge && !(previewable && preview) && (
          <DiffBody
            fd={fd}
            view={fd.status === "A" ? "unified" : view}
            oneNumber={fd.status === "A" && view === "split"}
            contextLines={contextLines}
            expanded={expanded}
            onExpand={expand}
            threads={threads}
            selection={selection}
            setSelection={setSelection}
            composing={composing}
            setComposing={setComposing}
            onStartComment={startComment}
            onComment={comment}
            onThreadAction={onThreadAction}
            onSymbol={onSymbol}
            onAttach={attach}
            path={e.path}
            wrap={wrap}
            unknown={state.ed.partial}
            toAgent
          />
        )}
      </div>
    </div>
  );
}

// ModelListEditor is which models the picker offers, and in what order: each
// switched on or off and dragged into place, renamed by double-clicking its
// name, one added by the name /model takes, and an added one taken off again.
// models are in the menu's order.
function ModelListEditor({ models, hidden, onHide, onOrder, onRename, onAdd, onDrop }) {
  const [adding, setAdding] = useState("");
  const [renaming, setRenaming] = useState(null);
  const toggling = useRef(null);
  useEffect(() => () => clearTimeout(toggling.current), []);
  const shown = models.filter((m) => !hidden.includes(m.id)).length;
  const { shown: order, dragging, grip, row } = useReorder(
    models.map((m) => m.id),
    onOrder,
  );
  const byId = new Map(models.map((m) => [m.id, m]));
  // A click on a name switches it, once it's clear a second isn't coming to rename it.
  const textClick = (c, on) => (e) => {
    clearTimeout(toggling.current);
    if (!onRename) return onHide(c.id, on);
    if (e.detail > 1) return setRenaming(c.id);
    toggling.current = setTimeout(() => onHide(c.id, on), DOUBLE_CLICK_MS);
  };
  return (
    <div className="model-editor">
      <div className="model-editor-head">
        <span className="model-editor-title">Models on the menu</span>
        <span className="model-editor-count">
          {shown} of {models.length}
        </span>
      </div>
      <div className="model-editor-list">
        {order.map((id) => {
          const c = byId.get(id);
          const on = !hidden.includes(c.id);
          const from = modelSource(c);
          const note = [c.label !== c.own && c.own, c.description].filter(Boolean).join(" · ");
          return (
            <div key={c.id} ref={row(c.id)} className={cx("model-editor-row", !on && "off", dragging === c.id && "dragging")}>
              <button className="ghost model-editor-grip" title="Drag to reorder (↑ ↓)" aria-label={`Move ${c.label}`} {...grip(c.id)}>
                <IconGrip size={12} />
              </button>
              {renaming === c.id ? (
                <ModelRename model={c} onDone={(name) => (setRenaming(null), name !== null && onRename(c.id, name))} />
              ) : (
                <span className="model-editor-text" title={onRename ? "Double-click to rename" : undefined} onClick={textClick(c, on)}>
                  <span className="model-name">
                    {c.label}
                    {c.tag && <span className="model-tag">{c.tag}</span>}
                    {from && <span className="model-tag">{from}</span>}
                  </span>
                  {note && <span className="model-note">{note}</span>}
                </span>
              )}
              {c.added && (
                <button className="ghost model-editor-drop" title="Take it off the list" onClick={() => onDrop(c.id)}>
                  <IconTrash size={12} />
                </button>
              )}
              <Switch on={on} label={c.label} onChange={(show) => onHide(c.id, !show)} />
            </div>
          );
        })}
      </div>
      <label className="model-editor-add">
        <IconPlus size={12} />
        <input
          value={adding}
          placeholder="Add a model, by the name /model takes"
          spellCheck={false}
          onChange={(e) => setAdding(e.target.value)}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key !== "Enter" || !adding.trim()) return;
            onAdd(adding.trim());
            setAdding("");
          }}
        />
      </label>
    </div>
  );
}

const DOUBLE_CLICK_MS = 300;

// ModelRename is a model's name being edited: Enter or leaving it keeps the
// name, Esc does not, and an empty one, or its own, gives it back its own.
function ModelRename({ model, onDone }) {
  const kept = useRef(true);
  const done = (value) => {
    const name = value.trim();
    onDone(kept.current ? (name === model.own ? "" : name) : null);
  };
  return (
    <input
      className="session-rename model-rename"
      autoFocus
      defaultValue={model.label}
      placeholder={model.own}
      spellCheck={false}
      onFocus={(e) => e.target.select()}
      onBlur={(e) => done(e.target.value)}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") e.target.blur();
        else if (e.key === "Escape") {
          kept.current = false;
          e.target.blur();
        }
      }}
    />
  );
}

const HOW = [
  { label: "Restore the conversation", hint: "the code stays as it is", conversation: true, code: false },
  { label: "Restore the code and the conversation", hint: "undo Claude's edits since", conversation: true, code: true },
  { label: "Restore the code", hint: "keep the conversation", conversation: false, code: true },
  { label: "Never mind" },
];

// RewindPicker is the terminal's double Esc: pick a message, then what to take
// back to before it.
function RewindPicker({ prompts, loading, start, running, onClose, onRewind }) {
  const list = useMemo(() => prompts.slice().reverse(), [prompts]);
  const how = HOW;
  const [prompt, setPrompt] = useState(start || null);
  const [sel, setSel] = useState(0);
  const rows = prompt ? how : list;
  const listRef = useRef(null);

  useEffect(() => {
    setSel(0);
    listRef.current?.focus();
  }, [prompt]);

  const choose = (i) => {
    if (!prompt) return setPrompt(list[i]);
    const h = how[i];
    if (!h.conversation && !h.code) return onClose();
    onRewind(prompt, { conversation: h.conversation, code: h.code });
  };

  const onKey = (e) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const d = e.key === "ArrowDown" ? 1 : -1;
      setSel((s) => (s + d + rows.length) % rows.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      choose(sel);
    }
  };

  return (
    <Modal onClose={onClose} onBack={prompt && !start ? () => setPrompt(null) : undefined} className="palette rewind">
      <div className="viewer-head dialog-head">
        <IconUndo size={13} className="spark" />
        <span className="rewind-title">{prompt ? "Rewind to before this message" : "Rewind to before which message?"}</span>
        <span className="spacer" />
        <button className="ghost" onClick={onClose}>
          <IconX size={13} />
        </button>
      </div>
      {prompt && <div className="palette-note rewind-quote">{saidAs(prompt) || (prompt.images ? "(images)" : "(context only)")}</div>}
      {prompt?.compacted && (
        <div className="palette-note">
          From before the conversation was compacted: it comes back as it was then, whole, and Claude Code compacts it again when it no longer fits.
        </div>
      )}
      <div className="rewind-list" tabIndex={-1} ref={listRef} onKeyDown={onKey}>
        {rows.map((r, i) => (
          <button
            key={prompt ? r.label : r.key}
            className={cx("palette-row", i === sel && "on")}
            onMouseMove={() => setSel(i)}
            onClick={() => choose(i)}
          >
            {prompt ? (
              <>
                <span>{r.label}</span>
                {r.hint && <span className="why">{r.hint}</span>}
              </>
            ) : (
              <>
                <span className="rewind-text">{saidAs(r).split("\n")[0] || (r.images ? "(images)" : "(context only)")}</span>
                <span className="why">{r.compacted ? `before compacting · ${relTime(r.at)}` : relTime(r.at)}</span>
              </>
            )}
          </button>
        ))}
        {!prompt && loading && <div className="palette-note">Finding the messages from before the conversation was compacted…</div>}
      </div>
      <div className="palette-foot">
        <span>
          <kbd>↑</kbd> <kbd>↓</kbd> choose · <kbd>Enter</kbd> rewind · <kbd>Esc</kbd> {prompt && !start ? "back" : "close"}
        </span>
        {running === "dv" && <span className="spacer" />}
        {running === "dv" && <span>Anything Claude is doing stops.</span>}
      </div>
    </Modal>
  );
}

// SessionID is enough of the ID to tell sessions apart; a click copies all of
// it, for claude --resume.
function SessionID({ id }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(t);
  }, [copied]);
  return (
    <button
      className={cx("session-id", copied && "copied")}
      title={`Copy the session ID, ${id}`}
      onKeyDown={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation();
        navigator.clipboard.writeText(id).then(() => setCopied(true), () => {});
      }}
    >
      {copied ? "copied" : id.slice(0, 8)}
    </button>
  );
}

// SessionList is the sidebar in Agent mode: sessions open in dv, the last
// written to first, then those open in the repository's other worktrees on the
// hub, then in its other folders, then the rest of the repository's, newest
// first. asking is the set of sessions with a prompt or question waiting on
// the reader; elsewhere, the other folders' activity; repoRoot, the main
// checkout, which tells this repository's worktrees from other folders.
const ROLE_TITLE = { scope: "Scoper", planner: "Planner", "plan-reviewer": "Plan reviewer", builder: "Builder", reviewer: "Reviewer" };
const roleTitle = (b) =>
  b.round ? `${ROLE_TITLE[b.role]}${b.focus && b.focus !== "main" ? ` (${b.focus})` : ""}, round ${b.round}` : ROLE_TITLE[b.role] || b.role;

export function SessionList({
  sessions,
  available,
  asking,
  unseen,
  elsewhere,
  repoRoot,
  activeId,
  added = {},
  board,
  onSelect,
  onNew,
  onNewWorktree,
  onNewTask,
  onClose,
  onRemove,
  onSettle,
  onRename,
  todos,
}) {
  const [filter, setFilter] = useState("");
  const [folded, setFolded] = usePersisted("sessionGroupsFolded", {});
  const foldedFirst = (name) => name === "board" || name === "settled";
  const isFolded = (name) => !q && (folded[name] ?? foldedFirst(name));
  const fold = (name) => setFolded((f) => ({ ...f, [name]: !(f[name] ?? foldedFirst(name)) }));
  // The card is where the session on screen is named, so it is kept in sight.
  const listRef = useRef(null);
  useEffect(() => {
    listRef.current?.querySelector(".session-row.on")?.scrollIntoView({ block: "nearest" });
  }, [activeId]);
  const q = filter.trim().toLowerCase();
  const shown = q ? sessions.filter((s) => `${s.title} ${s.prompt} ${s.id}`.toLowerCase().includes(q)) : sessions;
  const isOpen = (s) => s.open || s.running === "dv";
  // A board ticket's agents keep to a group of their own, out of the way, but
  // for one waiting on the reader and the one on screen.
  const tucked = (s) => !!board?.[s.id] && !asking?.has(s.id) && s.id !== activeId;
  const listed = shown.filter((s) => !tucked(s));
  const byTicket = new Map();
  for (const s of shown.filter(tucked)) {
    const t = board[s.id];
    if (!byTicket.has(t.ticket)) byTicket.set(t.ticket, { title: t.title, rows: [] });
    byTicket.get(t.ticket).rows.push(s);
  }
  const tuckedCount = [...byTicket.values()].reduce((n, g) => n + g.rows.length, 0);
  // As Shift+↑/↓ steps through them.
  const open = listed.filter(isOpen).sort(byLastSent);
  const [recent, settled] = splitSettled(listed.filter((s) => !isOpen(s)), sessions);

  const [away, closeAway] = useOpenIn(elsewhere);
  const awayShown = q ? away.filter(({ f, s }) => `${s.title} ${s.id} ${f.name} ${f.branch || ""}`.toLowerCase().includes(q)) : away;
  const sibling = ({ f }) => !!repoRoot && f.repoRoot === repoRoot;
  const siblings = awayShown.filter(sibling);
  const others = awayShown.filter((a) => !sibling(a));

  // Waiting on you outranks working, which outranks waiting on its background
  // work, then a finish not yet seen.
  const badge = (s, waiting) =>
    waiting ? (
      <span className="session-badge asking">Needs you</span>
    ) : s.busy && !s.waiting ? (
      <span className="session-badge busy">{s.status ? s.status[0].toUpperCase() + s.status.slice(1) : "Working"}</span>
    ) : s.waiting ? (
      <span className="session-badge waiting" title="Its turn is over; what it left running in the background wakes it when done">
        Waiting
      </span>
    ) : (
      unseen?.has(s.id) && <span className="session-unseen" title="Finished while you were in another session" />
    );
  const when = (s, waiting) => (s.running === "terminal" ? "in a terminal" : s.running === "dv" && !s.busy && !waiting ? "running in dv" : relTime(s.updated));

  // Another folder's: opened, it takes the page to that folder. A worktree of
  // this repository is named by its branch, which is what tells them apart.
  const awayRow = (a) => {
    const { f, s, req } = a;
    const where = sibling(a) && f.branch ? f.branch : f.name;
    const go = () => openFolderSession(f.slug, s.id);
    return (
      <div
        key={f.slug + s.id}
        role="button"
        tabIndex={0}
        className={cx("session-row", unseen?.has(s.id) && "unseen")}
        onClick={go}
        onKeyDown={(e) => e.key === "Enter" && go()}
      >
        <div className="session-row-head">
          <span className={cx("session-dot", s.running && "live-" + s.running, s.busy && !s.waiting && "busy", s.waiting && "waiting", req && "asking")} />
          <SessionName title={s.title || "New session"} hint={`${s.title || "New session"}\nIn ${f.name}`} />
          {badge(s, req)}
          <AgentIcon agent={s.agent || "claude"} size={12} className="session-agent-mark" />
          <button
            className="session-close"
            title={closeHint(s.running, s.temporary, s.shared)}
            onClick={(e) => {
              e.stopPropagation();
              closeAway(f, s);
            }}
          >
            <IconX size={11} />
          </button>
        </div>
        {(req || s.last) && <div className="session-last">{req ? `Wants to ${req.headline}` : secretsInText(plainText(s.last))}</div>}
        <div className="session-meta">
          <span>{when(s, req)}</span>
          <span className="spacer" />
          <span className="session-folder" title={f.place || f.name}>
            {sibling(a) && f.branch && <IconBranch size={11} />}
            <span>{where}</span>
          </span>
        </div>
      </div>
    );
  };

  // A card: what the session is, the last thing said in it, and how full it is.
  const row = (s) => {
    const c = s.context;
    const pct = c && Math.min(100, (c.used / c.max) * 100);
    const limit = c && (c.compact || c.max);
    return (
      <div
        key={s.id}
        role="button"
        tabIndex={0}
        className={cx("session-row", s.id === activeId && "on", unseen?.has(s.id) && "unseen")}
        onClick={() => onSelect(s.id)}
        onKeyDown={(e) => e.key === "Enter" && onSelect(s.id)}
      >
        <div className="session-row-head">
          <span className={cx("session-dot", s.running && "live-" + s.running, s.busy && !s.waiting && "busy", s.waiting && "waiting", asking?.has(s.id) && "asking")} />
          <SessionName
            key={s.title}
            title={s.title || s.prompt || "New session"}
            hint={s.title || s.prompt || ""}
            onRename={!heldElsewhere(s) ? (t) => onRename(s.id, t) : null}
          />
          {badge(s, asking?.has(s.id))}
          <AgentIcon agent={s.agent || "claude"} size={12} className="session-agent-mark" />
          {onSettle && !board?.[s.id] && (
            <button
              className="session-close"
              title={s.settled ? "Back to Recent" : `Settle: done with it, into Settled${isOpen(s) ? ", closing it" : ""}. Sending to it brings it back.`}
              onClick={(e) => {
                e.stopPropagation();
                onSettle(s.id, !s.settled);
              }}
            >
              {s.settled ? <IconUndo size={11} /> : <IconCheck size={11} />}
            </button>
          )}
          {onRemove && (
            <button
              className="session-close"
              title={`Remove from the list${isOpen(s) ? ", closing it" : ""}. Its transcript stays for ${RESUME}.`}
              onClick={(e) => {
                e.stopPropagation();
                onRemove(s.id);
              }}
            >
              <IconTrash size={11} />
            </button>
          )}
          {isOpen(s) && (
            <button
              className="session-close"
              title={closeHint(s.running, s.temporary, s.shared)}
              onClick={(e) => {
                e.stopPropagation();
                onClose(s.id);
              }}
            >
              <IconX size={11} />
            </button>
          )}
        </div>
        {s.last && (
          <div className="session-last">
            {s.lastBy === "you" && <span className="session-you">You: </span>}
            {secretsInText(plainText(s.last))}
          </div>
        )}
        <div className="session-meta">
          {/* Waiting on you and working are the head's to say. */}
          <span>{when(s, asking?.has(s.id))}</span>
          <SessionID id={s.id} />
          {s.temporary && (
            <span className="session-temporary" title="Temporary: it leaves the list once closed">
              <IconTemporary size={11} />
            </span>
          )}
          {s.kept && (
            <span className="session-temporary" title="Kept running: not stopped when idle, and started with dv">
              <IconPin size={11} />
            </span>
          )}
          {added[s.id]?.length > 0 && (
            <span className="session-added" title="Added from Diff or Files, to go with the next message">
              {added[s.id].length} added
            </span>
          )}
          <TodoCount n={todos?.[s.id]?.length} />
          <span className="spacer" />
          {/* Said once it is worth a thought: below half, every card would say a small number. */}
          {c && pct >= 50 && (
            <span
              className={cx("session-context", c.used >= limit * 0.9 ? "high" : c.used >= limit * 0.75 && "warn")}
              title={`Context: ${c.used.toLocaleString()} of ${c.max.toLocaleString()} tokens`}
            >
              {Math.round(pct)}% context
            </span>
          )}
        </div>
      </div>
    );
  };

  const groupHead = (name, label, count, unseenIn = 0) => (
    <button className="session-group session-group-toggle" aria-expanded={!isFolded(name)} onClick={() => fold(name)}>
      {isFolded(name) ? <IconChevron size={10} /> : <IconChevronDown size={10} />}
      {label}
      <span className="session-group-count">{count}</span>
      {isFolded(name) && unseenIn > 0 && <span className="session-unseen" title={`${unseenIn} finished since you looked`} />}
    </button>
  );
  // A folded group still shows the session on screen and any waiting on you.
  const kept = (s) => s.id === activeId || asking?.has(s.id);
  const keptAway = (a) => !!a.req;
  const group = (name, label, rows, render, keep) =>
    rows.length > 0 && (
      <>
        {groupHead(name, label, rows.length)}
        {(isFolded(name) ? rows.filter(keep) : rows).map(render)}
      </>
    );

  return (
    <>
      <div className="sidebar-filter">
        <input value={filter} placeholder="Filter by name or ID" onChange={(e) => setFilter(e.target.value)} onKeyDown={(e) => e.stopPropagation()} />
        <button className="ghost" onClick={onNew} title="New session (Alt+N)" disabled={!available}>
          <IconPlus size={13} />
        </button>
        {onNewWorktree && (
          <button className="ghost" onClick={onNewWorktree} title="New session in a worktree" disabled={!available}>
            <IconBranch size={13} />
          </button>
        )}
        {onNewTask && (
          <button className="ghost" onClick={onNewTask} title="New task: a session with no project, in a folder deleted when you close it" disabled={!available}>
            <IconChat size={13} />
          </button>
        )}
      </div>
      <div className="file-list session-list" ref={listRef}>
        {group("open", "Open", open, row, kept)}
        {group("worktrees", "Worktrees", siblings, awayRow, keptAway)}
        {group("others", "Other folders", others, awayRow, keptAway)}
        {group("recent", "Recent", recent, row, kept)}
        {group("settled", "Settled", settled, row, kept)}
        {tuckedCount > 0 && groupHead("board", "Board", tuckedCount, [...byTicket.values()].flatMap((g) => g.rows).filter((s) => unseen?.has(s.id)).length)}
        {!isFolded("board") &&
          [...byTicket].map(([id, g]) => (
            <div key={id} className="session-ticket">
              <div className="session-ticket-head">
                <span className="session-ticket-id">{id}</span> {g.title}
              </div>
              {/* Under its ticket, a session is named by what it does there. */}
              {g.rows.map((s) => row({ ...s, title: roleTitle(board[s.id]) }))}
            </div>
          ))}
        {!available && <div className="empty">The claude CLI is not on your PATH.</div>}
        {available && shown.length === 0 && !(q && awayShown.length) && (
          <div className="empty">{q ? "No sessions match." : "No sessions in this repository yet."}</div>
        )}
      </div>
      <div className="sidebar-foot">
        <span className="dim session-count">
          <span>
            {sessions.length} session{sessions.length === 1 ? "" : "s"}
          </span>
        </span>
      </div>
    </>
  );
}

