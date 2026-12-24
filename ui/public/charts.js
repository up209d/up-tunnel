import { bytes, dayOf, duration, h, icon, number, reason, s, time, when } from "./lib.js";

const HOUR = 3_600_000;

function niceMax(v) {
  if (v <= 0) return 1000;
  const p = 10 ** Math.floor(Math.log10(v));
  return [1, 2, 4, 5, 8, 10].map((m) => m * p).find((m) => m >= v);
}

/** Fills the gaps: the server only sends periods that had traffic. */
function dense({ stepMs, from, to, points }) {
  const map = new Map(points.map((p) => [p[0], p]));
  const out = [];
  for (let t = Math.ceil(from / stepMs) * stepMs; t <= to; t += stepMs) out.push(map.get(t) ?? [t, 0, 0, 0]);
  return out;
}

/**
 * Traffic over time, both directions on one axis. Hover, touch or arrow keys read a value;
 * the same numbers are available as a table.
 */
export function trafficChart(history, asTable) {
  const rows = dense(history);
  const span = history.stepMs === HOUR ? (t) => `${dayOf(t)}, ${time(t)}` : (t) => time(t);

  if (asTable) {
    const busy = rows.filter((r) => r[1] || r[2] || r[3]).reverse();
    return h("div.datatable", { tabindex: "0", role: "region", "aria-label": "Traffic as a table" },
      h("table", null,
        h("thead", null, h("tr", null, ["From", "To visitors", "From visitors", "Connections"].map((t, i) => h(i ? "th.right" : "th", { scope: "col" }, t)))),
        h("tbody", null, busy.length
          ? busy.map((r) => h("tr", null, h("td", null, span(r[0])), h("td.right.num", null, bytes(r[2])), h("td.right.num", null, bytes(r[1])), h("td.right.num", null, number(r[3]))))
          : h("tr", null, h("td", { colspan: "4" }, "No traffic in this period.")))));
  }

  const box = h("div.chart", {
    tabindex: "0", role: "img",
    "aria-label": `Traffic chart. ${bytes(sum(rows, 2))} sent to visitors, ${bytes(sum(rows, 1))} received from visitors. Use the arrow keys to read values, or switch to the table.`,
  });
  const H = 250, top = 12, bottom = 26, left = 58;
  let W = 0, x, y, svg, cross, tip, at = -1;

  const draw = () => {
    W = box.clientWidth - 40;
    if (W < 60) return;
    const max = niceMax(Math.max(...rows.map((r) => Math.max(r[1], r[2]))));
    const n = Math.max(1, rows.length - 1);
    x = (i) => left + (i / n) * (W - left - 6);
    y = (v) => H - bottom - (v / max) * (H - top - bottom);
    const path = (k) => rows.map((r, i) => `${i ? "L" : "M"}${x(i).toFixed(1)} ${y(r[k]).toFixed(1)}`).join("");
    const area = (k) => `${path(k)}L${x(n).toFixed(1)} ${y(0)}L${left} ${y(0)}Z`;

    const labels = [];
    const count = W < 520 ? 3 : 6;
    for (let k = 0; k <= count; k++) {
      const i = Math.round((k / count) * n);
      labels.push(s("text", { x: x(i), y: H - 5, "text-anchor": k === 0 ? "start" : k === count ? "end" : "middle" },
        history.stepMs === HOUR ? dayOf(rows[i][0]) : time(rows[i][0])));
    }
    svg = s("svg", { viewBox: `0 0 ${W} ${H}`, "aria-hidden": "true" },
      s("defs", null, [1, 2].map((k) => s("linearGradient", { id: `fade${k}`, x1: 0, y1: 0, x2: 0, y2: 1 },
        s(`stop.stop${k}`, { offset: 0, "stop-opacity": .32 }), s(`stop.stop${k}`, { offset: 1, "stop-opacity": 0 })))),
      [0, .25, .5, .75, 1].map((f) => [
        s("line.gridline", { x1: left, x2: W, y1: y(max * f), y2: y(max * f) }),
        s("text", { x: left - 9, y: y(max * f) + 4, "text-anchor": "end" }, bytes(max * f)),
      ]),
      labels,
      s("path", { d: area(2), fill: "url(#fade1)" }), s("path", { d: area(1), fill: "url(#fade2)" }),
      s("path.line.s2", { d: path(1) }), s("path.line.s1", { d: path(2) }));
    cross = s("g", { visibility: "hidden" }, s("line.cross", { y1: top, y2: H - bottom }), s("circle.pt.pt1", { r: 4.5 }), s("circle.pt.pt2", { r: 4.5 }));
    svg.append(cross);
    tip = h("div.tip", { hidden: true });
    box.replaceChildren(svg, tip);
  };

  const show = (i) => {
    if (!svg) return;
    at = Math.max(0, Math.min(rows.length - 1, i));
    const r = rows[at];
    const [line, p1, p2] = cross.children;
    line.setAttribute("x1", x(at)); line.setAttribute("x2", x(at));
    p1.setAttribute("cx", x(at)); p1.setAttribute("cy", y(r[2]));
    p2.setAttribute("cx", x(at)); p2.setAttribute("cy", y(r[1]));
    cross.setAttribute("visibility", "visible");
    tip.replaceChildren(
      h("div.muted", null, `${span(r[0])} – ${time(r[0] + history.stepMs)}`),
      h("div", null, h("i.key"), h("b.num", null, bytes(r[2])), h("span.muted", null, "to visitors")),
      h("div", null, h("i.key.b"), h("b.num", null, bytes(r[1])), h("span.muted", null, "from visitors")),
      h("div", null, h("b.num", null, number(r[3])), h("span.muted", null, r[3] === 1 ? "connection" : "connections")));
    tip.hidden = false;
    const px = x(at) + 20;
    tip.style.transform = `translate(${px + tip.offsetWidth + 26 > box.clientWidth ? px - tip.offsetWidth - 14 : px + 14}px, 14px)`;
  };
  const hide = () => { at = -1; cross?.setAttribute("visibility", "hidden"); if (tip) tip.hidden = true; };

  box.addEventListener("pointermove", (e) => {
    if (!svg) return;
    const px = e.clientX - svg.getBoundingClientRect().left;
    show(Math.round(((px - left) / (W - left - 6)) * (rows.length - 1)));
  });
  box.addEventListener("pointerleave", hide);
  box.addEventListener("blur", hide);
  box.addEventListener("keydown", (e) => {
    const step = { ArrowLeft: -1, ArrowRight: 1, PageUp: -12, PageDown: 12 }[e.key];
    if (step) show(at === -1 ? rows.length - 1 : at + step);
    else if (e.key === "Home") show(0);
    else if (e.key === "End") show(rows.length - 1);
    else if (e.key === "Escape") hide();
    else return;
    e.preventDefault();
  });
  new ResizeObserver(() => { if (Math.abs(box.clientWidth - 40 - W) > 1) draw(); }).observe(box);
  return box;
}

export const sum = (rows, k) => rows.reduce((n, r) => n + r[k], 0);

export const trafficLegend = (points) =>
  h("div.legend", null,
    h("span", null, h("i.key"), "To visitors ", h("b.num", null, bytes(sum(points, 2)))),
    h("span", null, h("i.key.b"), "From visitors ", h("b.num", null, bytes(sum(points, 1)))));

/** The last hour in a table row. */
export function spark(values, label) {
  const max = Math.max(...values, 1);
  const pts = values.map((v, i) => `${((i / (values.length - 1)) * 84).toFixed(1)} ${(24 - (v / max) * 21).toFixed(1)}`);
  if (pts.length === 0) return h("span.muted", null, "–");
  return s("svg.spark", { viewBox: "0 0 84 26", role: "img", "aria-label": label },
    s("path.area", { d: `M${pts.join("L")}L84 26L0 26Z` }), s("path", { d: `M${pts.join("L")}` }));
}

/** When a device was online. Time the server was down is drawn apart: nobody knows what the device did. */
export function timeline({ sessions, serverSpans }, windowMs) {
  const to = Date.now();
  const first = sessions[0]?.[0] ?? to;
  const from = Math.max(to - windowMs, Math.min(first, to - 10 * 60_000));
  const pos = (t) => ((Math.max(from, Math.min(to, t)) - from) / (to - from)) * 1000;
  const rect = (cls, a, b, title, min = 0) =>
    pos(b) - pos(a) <= 0 && !min ? null
      : s(`rect.${cls}`, { x: pos(a).toFixed(2), y: 0, height: 34, width: Math.max(min, pos(b) - pos(a)).toFixed(2) }, s("title", null, title));
  const down = [];
  serverSpans.forEach(([start], i) => {
    const before = i === 0 ? from : serverSpans[i - 1][1];
    if (start > before && start > from) down.push(rect("down", before, start, `Server was down: ${when(before)} to ${when(start)}`));
  });
  const shown = sessions.filter(([, end]) => !end || end > from);
  return h("div.timeline", null,
    s("svg", { viewBox: "0 0 1000 34", preserveAspectRatio: "none", role: "img", "aria-label": `Online ${shown.length} times since ${when(from)}. The list below has the details.` },
      s("rect.bgr", { width: 1000, height: 34 }), down,
      shown.map(([a, b, why]) => rect("on", a, b || to, `Online ${when(a)} to ${b ? `${when(b)}. ${reason(why)}` : "now"} (${duration((b || to) - a)})`, 1.5))),
    h("div.ends.muted.small", null, h("span", null, when(from)), h("span", null, "Now")),
    h("div.legend", null,
      h("span", null, h("i.swatch"), "Online"), h("span", null, h("i.swatch.off"), "Offline"), h("span", null, h("i.swatch.down"), "Server was down")));
}

export const tableToggle = (asTable, toggle) =>
  h("button.btn.small.icon", { type: "button", "aria-pressed": String(asTable), "aria-label": asTable ? "Show as chart" : "Show as table", title: asTable ? "Show as chart" : "Show as table", onclick: toggle }, icon(asTable ? "activity" : "table"));
