// chart.js: charts in dv's look, for a plugin page that loaded dv.css. Each
// draws into an element, fills its width, and follows the theme, as it is
// SVG coloured by dv's tokens. dvChart.from(el, spec) draws a spec an agent
// can write as JSON: { type: "bar" | "column" | "line" | "donut" | "meter", ... }.
(() => {
  if (window.dvChart) return;
  const NS = "http://www.w3.org/2000/svg";
  // Series colours: the accent first, then the status colours, then grey.
  const SERIES = ["var(--accent)", "var(--add)", "var(--mod)", "var(--merged)", "var(--del)", "var(--fg-3)"];
  const tone = (t, i) => ({ accent: "var(--accent)", add: "var(--add)", good: "var(--add)", del: "var(--del)", bad: "var(--del)", mod: "var(--mod)", warn: "var(--mod)", merged: "var(--merged)", muted: "var(--fg-3)" })[t] || SERIES[i % SERIES.length];
  const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  const fmt = (v, unit = "") => (typeof v === "number" ? (Math.round(v * 10) / 10).toLocaleString() : esc(v)) + esc(unit);

  function el(tag, attrs = {}, kids = []) {
    const e = document.createElementNS(NS, tag);
    // var() only resolves in CSS, not in SVG's presentation attributes.
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null) continue;
      if (String(v).includes("var(")) e.style.setProperty(k, v);
      else e.setAttribute(k, v);
    }
    for (const k of [].concat(kids)) e.append(k);
    return e;
  }
  const text = (s, attrs) => el("text", { fill: "var(--fg-3)", "font-size": 11, "font-family": "var(--font-ui)", ...attrs }, [document.createTextNode(String(s))]);
  const titled = (node, s) => (node.append(el("title", {}, [document.createTextNode(s)])), node);

  function frame(target, title) {
    target.classList.add("dv-chart");
    target.replaceChildren();
    if (title) {
      const h = document.createElement("div");
      h.className = "dv-label dv-chart-title";
      h.textContent = title;
      target.append(h);
    }
    return target;
  }

  // Horizontal bars, a label on the left and the value at the end: what reads
  // best in a narrow panel. data: [{ label, value, tone }]; max fixes the scale.
  function bar(target, { data = [], title, unit = "", max } = {}) {
    frame(target, title);
    const top = max ?? Math.max(0, ...data.map((d) => d.value));
    const list = document.createElement("div");
    list.className = "dv-bars";
    data.forEach((d, i) => {
      const row = document.createElement("div");
      row.className = "dv-bar-row";
      row.title = `${d.label}: ${fmt(d.value, unit)}`;
      row.innerHTML = `<span class="dv-bar-label">${esc(d.label)}</span><span class="dv-bar-track"><span style="width:${top ? Math.max(0, (d.value / top) * 100) : 0}%;background:${tone(d.tone, i)}"></span></span><span class="dv-bar-value">${fmt(d.value, unit)}</span>`;
      list.append(row);
    });
    target.append(list);
  }

  // Columns, or a line, over labelled steps. series: [{ name, values, tone }],
  // or data: [{ label, value }] for one.
  function axes(target, { labels, series, title, unit = "", height = 180, max }, draw) {
    frame(target, title);
    const W = Math.max(240, target.clientWidth || 480);
    const H = height;
    const pad = { l: 34, r: 8, t: 8, b: 22 };
    const top = max ?? niceMax(Math.max(0, ...series.flatMap((s) => s.values)));
    const x0 = pad.l, x1 = W - pad.r, y0 = H - pad.b, y1 = pad.t;
    const y = (v) => y0 - (top ? (v / top) * (y0 - y1) : 0);
    const svg = el("svg", { viewBox: `0 0 ${W} ${H}`, width: "100%", height: H, role: "img", "aria-label": title || "chart" });
    for (const t of [0, 0.5, 1]) {
      const v = top * t;
      svg.append(el("line", { x1: x0, x2: x1, y1: y(v), y2: y(v), stroke: "var(--border-soft)" }));
      svg.append(text(fmt(v, unit), { x: x0 - 6, y: y(v) + 4, "text-anchor": "end" }));
    }
    const step = (x1 - x0) / Math.max(1, labels.length);
    const every = Math.ceil(labels.length / Math.max(1, Math.floor((x1 - x0) / 56)));
    labels.forEach((l, i) => i % every === 0 && svg.append(text(l, { x: x0 + step * (i + 0.5), y: H - 6, "text-anchor": "middle" })));
    draw(svg, { x0, step, y, y0 });
    target.append(svg);
    if (series.length > 1) target.append(legend(series));
  }

  function legend(series) {
    const l = document.createElement("div");
    l.className = "dv-legend";
    l.innerHTML = series.map((s, i) => `<span><i style="background:${tone(s.tone, i)}"></i>${esc(s.name)}</span>`).join("");
    return l;
  }

  const niceMax = (v) => {
    if (v <= 0) return 1;
    const p = 10 ** Math.floor(Math.log10(v));
    return [1, 2, 2.5, 5, 10].map((m) => m * p).find((m) => m >= v);
  };

  const seriesOf = (o) => ({
    labels: o.labels || (o.data || []).map((d) => d.label),
    series: o.series || [{ name: o.title || "", values: (o.data || []).map((d) => d.value), tone: o.tone }],
  });

  function column(target, o = {}) {
    const { labels, series } = seriesOf(o);
    axes(target, { ...o, labels, series }, (svg, { x0, step, y, y0 }) => {
      const w = Math.min(28, (step * 0.7) / series.length);
      series.forEach((s, si) =>
        s.values.forEach((v, i) => {
          const x = x0 + step * (i + 0.5) - (w * series.length) / 2 + w * si;
          svg.append(titled(el("rect", { x, y: y(v), width: Math.max(1, w - 2), height: Math.max(0, y0 - y(v)), rx: 2, fill: tone(s.tone, si) }), `${labels[i]}: ${fmt(v, o.unit)}`));
        }),
      );
    });
  }

  function line(target, o = {}) {
    const { labels, series } = seriesOf(o);
    axes(target, { ...o, labels, series }, (svg, { x0, step, y }) => {
      series.forEach((s, si) => {
        const pts = s.values.map((v, i) => [x0 + step * (i + 0.5), y(v)]);
        const c = tone(s.tone, si);
        if (series.length === 1)
          svg.append(el("path", { d: `M${pts[0][0]},${y(0)} L${pts.map((p) => p.join(",")).join(" L")} L${pts.at(-1)[0]},${y(0)} Z`, fill: c, opacity: 0.12 }));
        svg.append(el("polyline", { points: pts.map((p) => p.join(",")).join(" "), fill: "none", stroke: c, "stroke-width": 2, "stroke-linejoin": "round", "stroke-linecap": "round" }));
        pts.forEach((p, i) => svg.append(titled(el("circle", { cx: p[0], cy: p[1], r: 3, fill: c }), `${labels[i]}: ${fmt(s.values[i], o.unit)}`)));
      });
    });
  }

  // Parts of a whole, with a legend of each part's share.
  function donut(target, { data = [], title, unit = "", center } = {}) {
    frame(target, title);
    const total = data.reduce((a, d) => a + d.value, 0) || 1;
    const R = 52, r = 36, C = 64;
    const svg = el("svg", { viewBox: "0 0 128 128", width: 128, height: 128, role: "img", "aria-label": title || "chart" });
    let a = -Math.PI / 2;
    data.forEach((d, i) => {
      const b = a + (d.value / total) * Math.PI * 2;
      const large = b - a > Math.PI ? 1 : 0;
      const p = (ang, rad) => `${C + rad * Math.cos(ang)},${C + rad * Math.sin(ang)}`;
      const path = data.length === 1
        ? `M${C - R},${C} a${R},${R} 0 1,0 ${R * 2},0 a${R},${R} 0 1,0 -${R * 2},0 M${C - r},${C} a${r},${r} 0 1,1 ${r * 2},0 a${r},${r} 0 1,1 -${r * 2},0`
        : `M${p(a, R)} A${R},${R} 0 ${large} 1 ${p(b, R)} L${p(b, r)} A${r},${r} 0 ${large} 0 ${p(a, r)} Z`;
      svg.append(titled(el("path", { d: path, fill: tone(d.tone, i), "fill-rule": "evenodd", stroke: "var(--bg)", "stroke-width": 1.5 }), `${d.label}: ${fmt(d.value, unit)}`));
      a = b;
    });
    if (center != null) svg.append(text(center, { x: C, y: C + 6, "text-anchor": "middle", "font-size": 18, "font-weight": 600, fill: "var(--fg)" }));
    const wrap = document.createElement("div");
    wrap.className = "dv-donut";
    wrap.append(svg);
    const keys = document.createElement("div");
    keys.className = "dv-legend column";
    keys.innerHTML = data.map((d, i) => `<span><i style="background:${tone(d.tone, i)}"></i>${esc(d.label)}<b>${fmt(d.value, unit)}</b><em>${Math.round((d.value / total) * 100)}%</em></span>`).join("");
    wrap.append(keys);
    target.append(wrap);
  }

  // One value out of a whole, as a score: a ring with the figure in it.
  function meter(target, { value = 0, max = 100, label, title, tone: t } = {}) {
    frame(target, title);
    const share = Math.max(0, Math.min(1, value / max));
    const c = t ? tone(t) : share >= 0.75 ? "var(--add)" : share >= 0.45 ? "var(--mod)" : "var(--del)";
    const R = 40, L = 2 * Math.PI * R;
    const svg = el("svg", { viewBox: "0 0 100 100", width: 100, height: 100, role: "img", "aria-label": `${label || title || "score"}: ${value} of ${max}` }, [
      el("circle", { cx: 50, cy: 50, r: R, fill: "none", stroke: "var(--bg-active)", "stroke-width": 8 }),
      el("circle", { cx: 50, cy: 50, r: R, fill: "none", stroke: c, "stroke-width": 8, "stroke-linecap": "round", "stroke-dasharray": `${L * share} ${L}`, transform: "rotate(-90 50 50)" }),
      text(fmt(value), { x: 50, y: 56, "text-anchor": "middle", "font-size": 20, "font-weight": 600, fill: "var(--fg)" }),
    ]);
    const wrap = document.createElement("div");
    wrap.className = "dv-meter";
    wrap.append(svg);
    if (label) {
      const s = document.createElement("span");
      s.className = "dv-dim dv-small";
      s.textContent = label;
      wrap.append(s);
    }
    target.append(wrap);
  }

  const kinds = { bar, column, line, donut, meter };
  window.dvChart = {
    ...kinds,
    from(target, spec) {
      const draw = kinds[spec?.type];
      if (!draw) {
        frame(target, spec?.title).append(Object.assign(document.createElement("div"), { className: "dv-empty", textContent: `No chart of type "${spec?.type}"` }));
        return;
      }
      draw(target, spec);
    },
  };
})();
