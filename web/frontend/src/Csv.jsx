// A CSV or TSV file read as a table, or a change to one as the rows it changed.
import { useMemo, useState } from "react";
import { cx } from "./util.js";

// At first, up to this many rows or this many cells, whichever is fewer: a
// sheet hundreds of columns wide is slow to draw a thousand rows of.
const SHOWN = 1000;
const CELLS = 50000;
const CONTEXT = 3;
// Past this many row pairs, an LCS is too slow to wait for: the changed stretch
// is shown as all of its old rows removed and its new ones added.
const MAX_PAIRS = 4e6;

// separatorFor is a tab for TSV, else whichever of , ; or tab the first line
// has most of: a CSV from a locale writing 1,5 for 1.5 is split on semicolons.
export function separatorFor(tsv, first) {
  if (tsv) return "\t";
  let best = ",";
  let most = 0;
  for (const s of [",", ";", "\t"]) {
    const n = first.split(s).length - 1;
    if (n > most) [best, most] = [s, n];
  }
  return best;
}

// parse reads RFC 4180: a quoted field may hold the separator, "" for a quote,
// and line breaks, so a row is kept with the line it starts on.
export function parseCsv(lines, sep) {
  const text = lines.join("\n");
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  let line = 1;
  let start = 1;
  const end = () => {
    row.push(cell);
    if (row.length > 1 || row[0] !== "") rows.push({ line: start, cells: row });
    row = [];
    cell = "";
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') {
        if (c === "\n") line++;
        cell += c;
      } else if (text[i + 1] === '"') {
        cell += '"';
        i++;
      } else quoted = false;
    } else if (c === '"' && cell === "") quoted = true;
    else if (c === sep) {
      row.push(cell);
      cell = "";
    } else if (c === "\n") {
      end();
      start = ++line;
    } else if (c !== "\r") cell += c;
  }
  if (cell !== "" || row.length) end();
  return rows;
}

const NUMBER = /^[-+]?(\d[\d,_]*)?(\.\d+)?([eE][-+]?\d+)?%?$/;
const isNumber = (s) => s !== "" && /\d/.test(s) && NUMBER.test(s.trim());

// numericColumns are those whose filled cells are nearly all numbers, which
// line up on the right and sort by value.
export function numericColumns(rows, width) {
  return Array.from({ length: width }, (_, c) => {
    let filled = 0;
    let numbers = 0;
    for (const r of rows.slice(0, 500)) {
      const v = r.cells[c];
      if (!v) continue;
      filled++;
      if (isNumber(v)) numbers++;
    }
    return filled > 0 && numbers / filled >= 0.9;
  });
}

const toNumber = (s) => parseFloat(s.replace(/[,_%]/g, ""));

// rowDiff lines up the old rows against the new: each { kind: " " | "-" | "+", row }.
function rowDiff(a, b) {
  const key = (r) => r.cells.join("\u0000");
  let pre = 0;
  while (pre < a.length && pre < b.length && key(a[pre]) === key(b[pre])) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && key(a[a.length - 1 - suf]) === key(b[b.length - 1 - suf])) suf++;
  const ma = a.slice(pre, a.length - suf);
  const mb = b.slice(pre, b.length - suf);
  const out = b.slice(0, pre).map((row) => ({ kind: " ", row }));
  if (ma.length * mb.length > MAX_PAIRS) {
    out.push(...ma.map((row) => ({ kind: "-", row })), ...mb.map((row) => ({ kind: "+", row })));
  } else {
    const ka = ma.map(key);
    const kb = mb.map(key);
    const n = ka.length;
    const m = kb.length;
    const lcs = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--)
      for (let j = m - 1; j >= 0; j--) lcs[i][j] = ka[i] === kb[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    let i = 0;
    let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && ka[i] === kb[j]) {
        out.push({ kind: " ", row: mb[j] });
        i++;
        j++;
      } else if (j >= m || (i < n && lcs[i + 1][j] >= lcs[i][j + 1])) out.push({ kind: "-", row: ma[i++] });
      else out.push({ kind: "+", row: mb[j++] });
    }
  }
  out.push(...b.slice(b.length - suf).map((row) => ({ kind: " ", row })));
  // A row changed in place shows which of its cells did, against the row it replaced.
  for (let k = 0; k < out.length; ) {
    if (out[k].kind !== "-") {
      k++;
      continue;
    }
    let d = k;
    while (d < out.length && out[d].kind === "-") d++;
    let p = d;
    while (p < out.length && out[p].kind === "+") p++;
    for (let x = 0; x < Math.min(d - k, p - d); x++) {
      out[k + x].other = out[d + x].row;
      out[d + x].other = out[k + x].row;
    }
    k = p;
  }
  return out;
}

// withGaps keeps the changed rows and a few around each, folding the rest into
// a count of rows left out.
function withGaps(rows) {
  const keep = new Uint8Array(rows.length);
  rows.forEach((r, i) => {
    if (r.kind === " ") return;
    for (let k = Math.max(0, i - CONTEXT); k <= Math.min(rows.length - 1, i + CONTEXT); k++) keep[k] = 1;
  });
  const out = [];
  let skipped = 0;
  rows.forEach((r, i) => {
    if (keep[i]) {
      if (skipped) out.push({ gap: skipped });
      skipped = 0;
      out.push(r);
    } else skipped++;
  });
  if (skipped) out.push({ gap: skipped });
  return out;
}

// CsvPreview is a file's rows as a table under its first row as the header;
// given both sides of a change, the rows it added, removed and changed.
export function CsvPreview({ path, oldLines, newLines }) {
  const both = !!(oldLines && newLines);
  const lines = newLines || oldLines;
  const sep = separatorFor(/\.tsv$/i.test(path), lines[0] || "");
  const [sort, setSort] = useState(null);
  const [all, setAll] = useState(false);

  const table = useMemo(() => {
    const [head, ...body] = parseCsv(lines, sep);
    const old = both ? parseCsv(oldLines, sep).slice(1) : null;
    const width = Math.max(head?.cells.length || 0, ...body.map((r) => r.cells.length), ...(old || []).map((r) => r.cells.length));
    return { head, body, old, width, numeric: numericColumns(body, width) };
  }, [lines, oldLines, both, sep]);
  const { head, body, old, width, numeric } = table;

  const rows = useMemo(() => {
    if (old) return withGaps(rowDiff(old, body));
    let out = body.map((row) => ({ kind: " ", row }));
    if (sort) {
      const { col, dir } = sort;
      const by = numeric[col]
        ? (a, b) => (toNumber(a.row.cells[col] || "") || 0) - (toNumber(b.row.cells[col] || "") || 0)
        : (a, b) => (a.row.cells[col] || "").localeCompare(b.row.cells[col] || "", undefined, { numeric: true });
      out = [...out].sort((a, b) => dir * by(a, b));
    }
    return out;
  }, [old, body, sort, numeric]);

  // In a sheet too wide to see whole, where to scroll to for what changed.
  const changedCols = useMemo(() => {
    const set = new Set();
    for (const r of rows) if (r.other) for (let c = 0; c < width; c++) if ((r.row.cells[c] ?? "") !== (r.other.cells[c] ?? "")) set.add(c);
    return set;
  }, [rows, width]);

  if (!head) return <div className="file-note">No rows.</div>;
  const limit = Math.max(50, Math.min(SHOWN, Math.floor(CELLS / Math.max(width, 1))));
  const shown = all ? rows : rows.slice(0, limit);
  const cols = Array.from({ length: width }, (_, c) => c);
  const flip = (col) => setSort((s) => (s?.col !== col ? { col, dir: 1 } : s.dir === 1 ? { col, dir: -1 } : null));

  return (
    <div className="csv-preview">
      <div className="csv-scroll">
        <table className="csv-table">
          <thead>
            <tr>
              <th className="csv-ln" />
              {cols.map((c) => (
                <th
                  key={c}
                  className={cx(numeric[c] && "num", !old && "sortable", changedCols.has(c) && "changed")}
                  onClick={old ? undefined : () => flip(c)}
                  title={old ? head.cells[c] : `Sort by ${head.cells[c] || `column ${c + 1}`}`}
                >
                  {head.cells[c]}
                  {sort?.col === c && <span className="csv-sort">{sort.dir === 1 ? "↑" : "↓"}</span>}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {shown.map((r, i) =>
              r.gap ? (
                <tr key={"g" + i} className="csv-gap">
                  <td colSpan={width + 1}>
                    <span>
                      {r.gap} unchanged row{r.gap === 1 ? "" : "s"}
                    </span>
                  </td>
                </tr>
              ) : (
                <tr key={r.kind + r.row.line + ":" + i} className={cx(r.kind === "+" && "csv-add", r.kind === "-" && "csv-del")}>
                  <td className="csv-ln">{r.kind === " " ? r.row.line : r.kind}</td>
                  {cols.map((c) => {
                    const v = r.row.cells[c] ?? "";
                    const changed = r.other && (r.other.cells[c] ?? "") !== v;
                    return (
                      <td key={c} className={cx(numeric[c] && "num", changed && "changed")} title={v.length > 40 ? v : undefined}>
                        {v}
                      </td>
                    );
                  })}
                </tr>
              ),
            )}
          </tbody>
        </table>
      </div>
      {shown.length < rows.length && (
        <div className="file-note skipped">
          <span>
            {shown.length} of {rows.length} rows shown.
          </span>
          <button onClick={() => setAll(true)}>Show all</button>
        </div>
      )}
    </div>
  );
}
