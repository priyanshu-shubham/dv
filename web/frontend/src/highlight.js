// Syntax highlighting for the diff and file views, and code blocks in what agents say.
//
// highlight.js works on whole documents, but the viewer renders one row per
// line. Highlighting each line in isolation breaks anything spanning lines
// (block comments, template literals), so we highlight the full text once and
// then split the resulting HTML, reopening any spans that were still open at
// the line break. The result is cached per file side.

import { useSyncExternalStore } from "react";
import hljs from "highlight.js/lib/common";
import { secretsAsWords, secretsInHTML, secretWordsInHTML } from "./secrets.js";

// Languages worth having beyond highlight.js's "common" bundle, registered
// lazily so they cost nothing until a file needs them.
const extra = {
  go: () => import("highlight.js/lib/languages/go"),
  rust: () => import("highlight.js/lib/languages/rust"),
  yaml: () => import("highlight.js/lib/languages/yaml"),
  dockerfile: () => import("highlight.js/lib/languages/dockerfile"),
  makefile: () => import("highlight.js/lib/languages/makefile"),
  protobuf: () => import("highlight.js/lib/languages/protobuf"),
  scss: () => import("highlight.js/lib/languages/scss"),
  less: () => import("highlight.js/lib/languages/less"),
  lua: () => import("highlight.js/lib/languages/lua"),
  elixir: () => import("highlight.js/lib/languages/elixir"),
  swift: () => import("highlight.js/lib/languages/swift"),
  dart: () => import("highlight.js/lib/languages/dart"),
  scala: () => import("highlight.js/lib/languages/scala"),
  clojure: () => import("highlight.js/lib/languages/clojure"),
  haskell: () => import("highlight.js/lib/languages/haskell"),
  graphql: () => import("highlight.js/lib/languages/graphql"),
  vim: () => import("highlight.js/lib/languages/vim"),
  zig: () => import("highlight.js/lib/languages/rust"),
  terraform: () => import("highlight.js/lib/languages/ruby"),
  nix: () => import("highlight.js/lib/languages/nix"),
  erlang: () => import("highlight.js/lib/languages/erlang"),
  r: () => import("highlight.js/lib/languages/r"),
  perl: () => import("highlight.js/lib/languages/perl"),
  objectivec: () => import("highlight.js/lib/languages/objectivec"),
};

const loading = new Map();

// ensureLanguage resolves once per language; callers re-render when it settles.
export function ensureLanguage(lang, onReady) {
  if (!lang || hljs.getLanguage(lang)) return true;
  const loader = extra[lang];
  if (!loader) return true; // unknown to us: fall back to plain text
  if (!loading.has(lang)) {
    loading.set(
      lang,
      loader().then((m) => {
        hljs.registerLanguage(lang, m.default);
      }),
    );
  }
  loading.get(lang).then(onReady);
  return false;
}

const escapeMap = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };
export const escapeHtml = (s) => s.replace(/[&<>"]/g, (c) => escapeMap[c]);

// Files past this size are shown unhighlighted; the cost is a visible pause and
// nobody reads a 20k-line generated file token by token anyway.
const MAX_HIGHLIGHT_LINES = 12000;

const cache = new Map();

// langReady reports whether lang's grammar is registered. Lines highlighted
// before it was are plain text, so callers recompute when this flips.
export const langReady = (lang) => !!lang && !!hljs.getLanguage(lang);

// highlightLines returns one HTML string per line of `lines`.
export function highlightLines(key, lines, lang) {
  const ready = langReady(lang);
  const hit = cache.get(key);
  if (hit && hit.lines === lines && hit.ready === ready) return hit.html;

  let html;
  const plain = () => lines.map((l) => secretsInHTML(escapeHtml(l)));
  if (!ready || lines.length > MAX_HIGHLIGHT_LINES) {
    html = plain();
  } else {
    try {
      let value = hljs.highlight(secretsAsWords(lines.join("\n")), { language: lang, ignoreIllegals: true }).value;
      if (!NO_CALLS.has(lang)) value = markCalls(value);
      html = splitHighlighted(value).map(secretWordsInHTML);
      // A grammar that swallows newlines would desynchronise every row after
      // it, so fall back rather than render a scrambled file.
      if (html.length !== lines.length) html = plain();
    } catch {
      html = plain();
    }
  }
  cache.set(key, { lines, ready, html });
  if (cache.size > 40) cache.delete(cache.keys().next().value);
  return html;
}

// A grammar that arrives after a code block was drawn plain has the block drawn again.
let grammars = 0;
const grammarListeners = new Set();
const grammarLoaded = () => {
  grammars++;
  grammarListeners.forEach((f) => f());
};
export const useGrammarsVersion = () =>
  useSyncExternalStore(
    (f) => (grammarListeners.add(f), () => grammarListeners.delete(f)),
    () => grammars,
  );

const COPY_ICONS =
  '<svg class="copy-icon"viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 3.5a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1"/></svg>' +
  '<svg class="done-icon"viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 8.5l3.5 3.5L13 4.5"/></svg>';

// codeBlocks has md colour its fenced code as the file views do, and give each
// block a copy button, which Markdown's click handler answers.
export function codeBlocks(md) {
  md.set({
    highlight: (code, lang) => {
      if (!lang || !ensureLanguage(lang, grammarLoaded) || !hljs.getLanguage(lang)) return "";
      try {
        const r = hljs.highlight(secretsAsWords(code), { language: lang, ignoreIllegals: true });
        return secretWordsInHTML(NO_CALLS.has(r.language) ? r.value : markCalls(r.value));
      } catch {
        return "";
      }
    },
  });
  const fence = md.renderer.rules.fence;
  // The fence's language heads the block, a strip its copy button sits in.
  md.renderer.rules.fence = (...args) => {
    const [tokens, idx] = args;
    const lang = md.utils.escapeHtml(tokens[idx].info.trim().split(/\s+/)[0] || "");
    return `<div class="code-block"${lang ? ` data-lang="${lang}"` : ""}>${fence(...args)}<button class="ghost code-copy" title="Copy the code">${COPY_ICONS}</button></div>`;
  };
  return md;
}

// Grammars whose text is prose or data, where "word(" is not a call.
const NO_CALLS = new Set(["markdown", "xml", "json", "yaml", "ini"]);
const CALL = /(?<![\w$])([A-Za-z_][\w$]*)(?=\()/g;
// Spans whose bare text is still code, unlike a string's or a comment's.
const CODE_SPAN = /hljs-(subst|function)"/;

// markCalls colours the name in a call, which some grammars do (JavaScript,
// Rust) and others leave as plain text (Go, Python).
function markCalls(html) {
  const open = [];
  return html.replace(/(<span[^>]*>)|(<\/span>)|([^<]+)/g, (all, start, end, text) => {
    if (start) open.push(start);
    else if (end) open.pop();
    else if (!open.length || CODE_SPAN.test(open.at(-1))) return text.replace(CALL, '<span class="hljs-title function_">$1</span>');
    return all;
  });
}

// splitHighlighted breaks highlighted HTML at newlines, closing open spans at
// the end of each line and reopening them at the start of the next.
function splitHighlighted(html) {
  const out = [];
  const open = [];
  let current = "";
  const tagRe = /<\/?span[^>]*>/g;
  let last = 0;
  let m;

  const pushText = (text) => {
    const parts = text.split("\n");
    parts.forEach((part, i) => {
      if (i > 0) {
        out.push(current + "</span>".repeat(open.length));
        current = open.join("");
      }
      current += part;
    });
  };

  while ((m = tagRe.exec(html)) !== null) {
    pushText(html.slice(last, m.index));
    last = tagRe.lastIndex;
    if (m[0][1] === "/") {
      open.pop();
      current += m[0];
    } else {
      open.push(m[0]);
      current += m[0];
    }
  }
  pushText(html.slice(last));
  out.push(current + "</span>".repeat(open.length));
  return out;
}

// applyRanges wraps character ranges of the underlying text in a marker span,
// splicing them into already-highlighted HTML. It only ever wraps inside a
// single text node, so the surrounding tag nesting stays valid.
export function applyRanges(html, ranges, cls) {
  if (!ranges || !ranges.length) return html;
  let out = "";
  let pos = 0; // offset in the plain text the HTML represents
  let ri = 0;
  const tagRe = /<[^>]+>/g;
  const base = cls.split(" ")[0];
  let last = 0;
  let m;

  const emitText = (chunk) => {
    let i = 0;
    while (i < chunk.length) {
      while (ri < ranges.length && ranges[ri][1] <= pos) ri++;
      const r = ranges[ri];
      if (!r || r[0] >= pos + (chunk.length - i)) {
        out += escapeUnescaped(chunk.slice(i));
        pos += chunk.length - i;
        return;
      }
      if (pos < r[0]) {
        const n = r[0] - pos;
        out += escapeUnescaped(chunk.slice(i, i + n));
        i += n;
        pos += n;
        continue;
      }
      const n = Math.min(r[1] - pos, chunk.length - i);
      // A range cut by a syntax token's tag: its pieces are marked on the sides
      // they join, so a highlight rounds only at its own ends.
      const joins = (pos > r[0] ? ` ${base}-l` : "") + (pos + n < r[1] ? ` ${base}-r` : "");
      out += `<span class="${cls}${joins}">` + escapeUnescaped(chunk.slice(i, i + n)) + "</span>";
      i += n;
      pos += n;
    }
  };

  while ((m = tagRe.exec(html)) !== null) {
    emitText(decodeEntities(html.slice(last, m.index)));
    out += m[0];
    last = tagRe.lastIndex;
  }
  emitText(decodeEntities(html.slice(last)));
  return out;
}

// The HTML we splice into is already escaped, so ranges have to be measured
// against the decoded text and re-escaped on the way out.
const entityRe = /&(amp|lt|gt|quot|#x27|#39);/g;
const entities = { amp: "&", lt: "<", gt: ">", quot: '"', "#x27": "'", "#39": "'" };
const decodeEntities = (s) => s.replace(entityRe, (_, e) => entities[e]);
const escapeUnescaped = (s) => escapeHtml(s);
