// CSV and TSV code blocks, wherever Markdown is, shown as the table they are,
// their code a click away as a Mermaid diagram's is. Drawn over React's HTML,
// so drawn again whenever it is replaced.
import { numericColumns, parseCsv, separatorFor } from "./Csv.jsx";
import { TOGGLE } from "./diagrams.js";

// Past this many cells a block is left as code, which draws at once.
const MAX_CELLS = 50000;

// drawTables draws the finished CSV and TSV blocks under root. One still being
// written would be redrawn with every word.
export function drawTables(root) {
  if (!root || root.closest(".streaming")) return;
  for (const code of root.querySelectorAll("pre > code:is(.language-csv, .language-tsv)")) {
    const pre = code.parentElement;
    if (pre.parentElement.classList.contains("csv-block")) continue;
    const lines = code.textContent.replace(/\n$/, "").split("\n");
    const rows = parseCsv(lines, separatorFor(code.classList.contains("language-tsv"), lines[0]));
    const width = rows.reduce((w, r) => Math.max(w, r.cells.length), 0);
    if (width < 2 || rows.length * width > MAX_CELLS) continue;
    const box = document.createElement("div");
    box.className = "csv-block";
    if (pre.dataset.src) {
      box.dataset.src = pre.dataset.src;
      delete pre.dataset.src;
    }
    pre.before(box);
    box.append(table(rows, width), pre, toggle(box));
  }
}

function el(tag, className, text) {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text !== undefined) e.textContent = text;
  return e;
}

// table is the rows under the first as the header, drawn as the file preview's are.
function table([head, ...body], width) {
  const numeric = numericColumns(body, width);
  const row = (tag, cells, n) => {
    const tr = el("tr");
    tr.append(el(tag, "csv-ln", n));
    for (let c = 0; c < width; c++) {
      const v = cells[c] ?? "";
      const cell = el(tag, numeric[c] ? "num" : "", v);
      if (v.length > 40) cell.title = v;
      tr.append(cell);
    }
    return tr;
  };
  const thead = el("thead");
  thead.append(row("th", head.cells, ""));
  const tbody = el("tbody");
  body.forEach((r, i) => tbody.append(row("td", r.cells, String(i + 1))));
  const t = el("table", "csv-table");
  t.append(thead, tbody);
  const scroll = el("div", "csv-scroll");
  scroll.append(t);
  return scroll;
}

function toggle(box) {
  const button = el("button", "ghost mermaid-toggle");
  button.innerHTML = TOGGLE;
  const label = () => (button.title = box.classList.contains("source") ? "Show the table" : "Show the source");
  button.addEventListener("click", (e) => {
    e.stopPropagation();
    box.classList.toggle("source");
    label();
  });
  label();
  return button;
}
