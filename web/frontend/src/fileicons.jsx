// A file's language as its mark, in grey: the list stays one colour, and the
// mark is told by its shape. The marks are simple-icons' (CC0).
import {
  siAstro, siC, siClojure, siCmake, siCplusplus, siCss, siDart, siDocker, siDotnet, siElixir, siElm, siErlang, siGit, siGnubash, siGo,
  siGradle, siGraphql, siHaskell, siHtml5, siJavascript, siJson, siJulia, siJupyter, siKotlin, siLatex, siLua, siMake, siMarkdown, siNim,
  siNixos, siNpm, siOcaml, siOpenjdk, siPhp, siPrisma, siPython, siR, siRuby, siRust, siSass, siScala, siSolidity, siSqlite, siSvelte,
  siSvg, siSwift, siTerraform, siToml, siTypescript, siVim, siVuedotjs, siYaml, siZig,
} from "simple-icons";
import { FILE_PATH, IconFile, IconImage } from "./icons.jsx";

const BY_EXT = {
  ts: siTypescript, mts: siTypescript, cts: siTypescript, tsx: siTypescript,
  js: siJavascript, mjs: siJavascript, cjs: siJavascript, jsx: siJavascript,
  go: siGo, py: siPython, pyi: siPython, rs: siRust, rb: siRuby, java: siOpenjdk, kt: siKotlin, kts: siKotlin, swift: siSwift,
  c: siC, h: siC, cc: siCplusplus, cpp: siCplusplus, cxx: siCplusplus, hpp: siCplusplus, hh: siCplusplus, cs: siDotnet, fs: siDotnet,
  php: siPhp, lua: siLua, dart: siDart, ex: siElixir, exs: siElixir, hs: siHaskell, scala: siScala, zig: siZig, nix: siNixos,
  jl: siJulia, r: siR, erl: siErlang, clj: siClojure, cljs: siClojure, ml: siOcaml, nim: siNim, elm: siElm, sol: siSolidity,
  md: siMarkdown, mdx: siMarkdown, json: siJson, jsonc: siJson, yaml: siYaml, yml: siYaml, toml: siToml, tex: siLatex,
  html: siHtml5, htm: siHtml5, css: siCss, scss: siSass, sass: siSass, vue: siVuedotjs, svelte: siSvelte, astro: siAstro,
  sh: siGnubash, bash: siGnubash, zsh: siGnubash, graphql: siGraphql, gql: siGraphql, svg: siSvg, tf: siTerraform,
  prisma: siPrisma, ipynb: siJupyter, sqlite: siSqlite, db: siSqlite, gradle: siGradle, vim: siVim,
};

const BY_NAME = {
  makefile: siMake, gnumakefile: siMake, "cmakelists.txt": siCmake, "go.mod": siGo, "go.sum": siGo, "go.work": siGo,
  "package.json": siNpm, "package-lock.json": siNpm, ".npmrc": siNpm,
  ".gitignore": siGit, ".gitattributes": siGit, ".gitmodules": siGit, ".vimrc": siVim,
};

const IMAGES = new Set(["png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "ico", "heic"]);

// Marks far wider than tall, which the margin would shrink to a sliver.
const WIDE = new Set([siGo, siMarkdown, siYaml, siLatex]);

function markOf(path) {
  const base = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  const ext = base.lastIndexOf(".") > 0 ? base.slice(base.lastIndexOf(".") + 1) : "";
  const mark = BY_NAME[base] || (base.startsWith("dockerfile") || ext === "dockerfile" ? siDocker : BY_EXT[ext]);
  return { mark, ext };
}

// A mark fills its whole square where dv's glyphs keep a margin; the wider
// viewBox brings it to their size.
const viewBoxOf = (mark) => (WIDE.has(mark) ? "0 0 24 24" : "-2.5 -2.5 29 29");

export function FileIcon({ path, size = 14, className }) {
  const { mark, ext } = markOf(path);
  const cls = className ? "file-icon " + className : "file-icon";
  if (mark) {
    return (
      <svg className={cls} viewBox={viewBoxOf(mark)} width={size} height={size} fill="currentColor" aria-hidden="true">
        <path d={mark.path} />
      </svg>
    );
  }
  const Icon = IMAGES.has(ext) ? IconImage : IconFile;
  return <Icon size={size} className={cls} />;
}

// fileIconHTML is FileIcon as markup, for text Markdown renders to a string.
export function fileIconHTML(path, size = 12) {
  const { mark } = markOf(path);
  const head = `<svg class="file-icon" width="${size}" height="${size}" aria-hidden="true"`;
  return mark
    ? `${head} viewBox="${viewBoxOf(mark)}" fill="currentColor"><path d="${mark.path}"/></svg>`
    : `${head} viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="${Math.max(1.5, 21 / size)}" stroke-linecap="round" stroke-linejoin="round"><path d="${FILE_PATH}"/></svg>`;
}
