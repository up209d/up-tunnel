import {
  ApiError, api, busy, bytes, confirm, copy, copyButton, counter, dialog, done, duration, h, icon, keep, millis, morph,
  number, percent, rate, reason, time, toast, when,
} from "./lib.js";
import { spark, tableToggle, timeline, trafficChart, trafficLegend } from "./charts.js";

const POLL_MS = 2_000;
const app = document.getElementById("app");
const theming = window.uptunnelTheme;

/** The latest /overview, and what is derived from comparing it with the one before. */
const live = { data: null, at: 0, error: null, rateIn: null, rateOut: null };
let page = null;
let shell = null;
let timer = null;

// ---- shared pieces ----------------------------------------------------------------

const logo = () => h("span.logo", null, icon("logo"));
const devicePath = (d) => `#/device?key=${encodeURIComponent(d.key)}`;
const keyOf = (token, name) => JSON.stringify([token, name]);

function status(kind) {
  const [text, glyph] = {
    online: ["Online"], offline: ["Offline", "off"], blocked: ["Blocked", "block"], paused: ["Paused", "pause"], active: ["Active"],
  }[kind];
  return h(`span.pill.${kind === "active" ? "online" : kind}`, null, glyph ? icon(glyph) : h("i.dot"), text);
}
const deviceStatus = (d) => status(d.blocked ? "blocked" : d.online ? "online" : "offline");
const tunnelStatus = (t) => status(t.paused ? "paused" : "active");

const td = (label, ...children) => h("td", { "data-label": label }, h("div", null, children));
const lead = (...children) => h("td.lead", null, h("div", null, children));
const headRow = (...names) => h("thead", null, h("tr", null, names.map((n) => h("th", { scope: "col" }, n || h("span.sr", null, "Actions")))));
const acts = (...buttons) => h("td.acts", null, h("div.btns", null, buttons));

const small = (label, glyph, onclick, risky) =>
  h(`button.btn.small${risky ? ".risky" : ""}`, { type: "button", onclick }, icon(glyph), label);

const empty = (title, text, action) => h("div.empty", null, logo(), h("h2", null, title), h("p", null, text), action);

const title = (name, text, ...actions) =>
  h("div.head", null, h("div", null, h("h1", null, name), text ? h("p", null, text) : null), actions.length ? h("div.row", null, actions) : null);

function segmented(options, current, pick, label) {
  return h("div.seg", { role: "group", "aria-label": label }, options.map(([value, text, glyph]) =>
    h("button", { type: "button", "aria-pressed": String(value === current), onclick: () => pick(value) }, glyph ? icon(glyph) : null, text)));
}

const address = (t) => h("span.addr", null,
  t.kind === "http"
    ? h("a.name.mono", { href: safeUrl(t.public), target: "_blank", rel: "noopener noreferrer" }, t.public)
    : h("span.name.mono", null, t.public),
  copyButton(t.public, `Copy ${t.public}`));

const safeUrl = (url) => (/^https?:\/\//.test(url) ? url : undefined);

// ---- actions ------------------------------------------------------------------------

const target = (d) => ({ token: d.token, name: d.name });

const reconnect = (d) => confirm({
  title: `Reconnect ${d.name}?`,
  text: "Its connection is dropped and the agent comes back by itself, usually within seconds. Anyone using its tunnels is cut off in the meantime.",
  yes: "Reconnect",
  run: async () => { done(await api("devices/reconnect", target(d)), `${d.name} was asked to reconnect`); poll(); },
});

const block = (d) => confirm({
  title: `Block ${d.name}?`,
  text: [
    "It is disconnected now and refused until you unblock it, even after a server restart.",
    `This blocks the device name. Someone who has the "${d.token}" token could rename the device and connect again. To lock it out completely, revoke the token.`,
  ],
  yes: "Block device", danger: true,
  run: async () => { done(await api("devices/block", target(d)), `${d.name} is blocked`); poll(); },
});

const unblock = (d) => confirm({
  title: `Unblock ${d.name}?`,
  text: "A running agent keeps trying and returns by itself, usually within about a minute.",
  yes: "Unblock",
  run: async () => { done(await api("devices/unblock", target(d)), `${d.name} may connect again`); poll(); },
});

const pause = (t) => confirm({
  title: "Pause this tunnel?",
  text: [
    `${t.public} stops working for visitors, and current connections are cut.`,
    t.kind === "http" ? 'They see a "paused" page. Other tunnels on this device keep working.' : "New connections are closed at once. Other tunnels on this device keep working.",
  ],
  yes: "Pause tunnel", danger: true,
  run: async () => { done(await api("tunnels/pause", { key: t.key }), "Tunnel paused"); poll(); },
});

async function resume(t, button) {
  await busy(button, async () => { done(await api("tunnels/resume", { key: t.key }), "Tunnel resumed"); await poll(); });
}

function deviceActions(d) {
  return [
    d.online ? small("Reconnect", "refresh", () => reconnect(d)) : null,
    d.blocked ? small("Unblock", "check", () => unblock(d)) : small("Block", "block", () => block(d), true),
  ];
}

// ---- pieces used on several pages ------------------------------------------------------

function tunnelTable(tunnels, withDevice = true) {
  return h("div.scroll", null, h("table.stack", null,
    headRow(...["Address", "Status", withDevice && "Device", "Forwards to", "Connections", "Traffic"].filter(Boolean), ""),
    h("tbody", null, tunnels.map((t) => h("tr", { "data-key": t.key },
      lead(address(t), h("div.sub", null, t.kind === "http" ? "Website" : "TCP port", t.localOnly ? [" ", h("span.tag.local", null, "Local only")] : null)),
      h("td", { "data-label": "Status" }, h("div", null, tunnelStatus(t), t.online ? null : h("div.sub", null, "device offline"))),
      withDevice ? td("Device", h("a.name", { href: devicePath({ key: keyOf(t.token, t.device) }) }, t.device)) : null,
      td("Forwards to", h("span.mono", null, t.target)),
      td("Connections", h("span.num", null, `${number(t.openConns)} open`), h("div.sub.num", null, `${number(t.totalConns)} this session`)),
      td("Traffic", spark(t.spark, "Traffic in the last hour"), h("div.sub.num.nowrap", null, `${bytes(t.bytesOut)} out, ${bytes(t.bytesIn)} in`)),
      acts(t.paused
        ? h("button.btn.small", { type: "button", onclick: (e) => resume(t, e.currentTarget) }, icon("play"), "Resume")
        : small("Pause", "pause", () => pause(t), true)))))));
}

const EVENTS = {
  server_started: ["server", "accent", () => "Server started"],
  server_stopped: ["server", "", () => "Server stopped"],
  connected: ["devices", "good", (e) => [deviceLink(e), " connected for the first time"]],
  reconnected: ["devices", "good", (e) => [deviceLink(e), " reconnected", e.detail ? ` ${e.detail}` : ""]],
  disconnected: ["off", "warn", (e) => [deviceLink(e), " went offline"], (e) => reason(e.detail)],
  rejected: ["alert", "bad", (e) => ["Unknown token refused", e.device ? ` from a device calling itself ${e.device}` : ""], (e) => e.detail],
  blocked_attempt: ["block", "warn", (e) => [deviceLink(e), " tried to connect while blocked"]],
  tunnel_refused: ["tunnels", "bad", (e) => ["A tunnel of ", deviceLink(e), " was refused"], (e) => e.detail],
  alert_sent: ["bell", "accent", (e) => ["Alert sent for ", deviceLink(e)], (e) => e.detail],
  alert_failed: ["bell", "bad", (e) => ["Alert for ", deviceLink(e), " could not be delivered"], (e) => e.detail],
  action: ["edit", "accent", (e) => [e.detail[0].toUpperCase() + e.detail.slice(1), e.device ? [": ", deviceLink(e)] : e.token ? `: ${e.token}` : ""], () => "Admin action"],
};
const deviceLink = (e) => h("a.name", { href: devicePath({ key: keyOf(e.token ?? "", e.device ?? "") }) }, e.device ?? "a device");

function feed(events) {
  return h("ul.feed", null, events.map((e) => {
    const [glyph, colour, text, detail] = EVENTS[e.type] ?? ["activity", "", () => e.type];
    return h("li", { "data-key": `e${e.id}` },
      h("span.ic", { class: colour && `c-${colour}` }, icon(glyph)),
      h("div.wrap", null, h("div", null, text(e)), detail?.(e) ? h("div.muted.small", null, detail(e)) : null),
      h("div.muted.small.nowrap", null, e.count > 1 ? h("span.tag", null, `×${number(e.count)}`) : null, " ", h("time", { datetime: new Date(e.at).toISOString() }, when(e.at))));
  }));
}

/** The 24-hour / 30-day traffic card. Reloads once a minute; the live numbers are elsewhere. */
function trafficCard(key) {
  let range = "24h", asTable = false, history = null, loadedAt = 0;
  const box = h("section.card", { "data-keep": true, "data-key": `traffic-${key}` });
  const draw = () => box.replaceChildren(
    h("header", null,
      h("h2", null, "Traffic"),
      history ? trafficLegend(history.points) : null,
      segmented([["24h", "24 hours"], ["30d", "30 days"]], range, (v) => { range = v; load(true); }, "Period"),
      tableToggle(asTable, () => { asTable = !asTable; draw(); })),
    history ? trafficChart(history, asTable) : h("div.skel.tall"));
  const load = async (now) => {
    if (!now && Date.now() - loadedAt < 60_000) return;
    loadedAt = Date.now();
    try {
      history = await api(`history?range=${range}${key ? `&key=${encodeURIComponent(key)}` : ""}`);
      // Redrawing would take the reading away from someone who is looking at it.
      if (now || !box.matches(":hover, :focus-within")) draw();
    } catch { loadedAt = 0; }
  };
  draw();
  load(true);
  return { el: box, refresh: load };
}

// ---- pages ---------------------------------------------------------------------------
//
// A page is { name, render(), tick?() }. render() describes the whole page from `live`;
// tick() loads anything else it needs and runs after every poll.

function overviewPage() {
  const traffic = trafficCard("");
  let events = null;
  return {
    name: "Overview",
    async tick(n) {
      traffic.refresh();
      if (n % 5 === 0) events = (await api("events?limit=8")).events;
    },
    render() {
      const { devices, tunnels, totals, startedAt, now } = live.data;
      const online = devices.filter((d) => d.online).length;
      const paused = tunnels.filter((t) => t.paused).length;
      const attention = devices.filter((d) => !d.online || d.blocked).slice(0, 6);
      return [
        title("Overview"),
        h("div.tiles", null,
          h("a.tile.card", { href: "#/devices" }, h("div.label", null, icon("devices"), "Devices online"),
            h("div.value", null, counter(online), h("small", null, ` of ${devices.length}`)),
            h("div.note", null, devices.length === 0 ? "None seen yet" : online === devices.length ? "Everything is connected" : `${devices.length - online} not connected`)),
          h("a.tile.card", { href: "#/tunnels" }, h("div.label", null, icon("tunnels"), "Tunnels"),
            h("div.value", null, counter(tunnels.length - paused)), h("div.note", null, paused ? `${paused} paused` : "None paused")),
          h("div.tile.card", null, h("div.label", null, icon("visitors"), "Open connections"),
            h("div.value", null, counter(totals.openConns)), h("div.note", null, `${number(totals.conns)} since the server started`)),
          h("div.tile.card", null, h("div.label", null, icon("activity"), "Traffic now"),
            h("div.pair", null,
              h("div", { title: "To visitors" }, h("i.key"), h("span.sr", null, "To visitors"), live.rateOut === null ? "–" : counter(live.rateOut, rate), h("small.muted", null, "out")),
              h("div", { title: "From visitors" }, h("i.key.b"), h("span.sr", null, "From visitors"), live.rateIn === null ? "–" : counter(live.rateIn, rate), h("small.muted", null, "in")))),
          h("div.tile.card", null, h("div.label", null, icon("server"), "Server uptime"),
            h("div.value", null, duration(now - startedAt)), h("div.note", null, `Since ${when(startedAt)}`))),
        keep(traffic.el),
        h("div.grid2", null,
          h("section.card.solid", null, h("header", null, h("h2", null, "Not connected"), h("a.small", { href: "#/devices" }, "All devices")),
            attention.length
              ? h("ul.feed", null, attention.map((d) => h("li", { "data-key": d.key },
                h("span.ic", { class: d.blocked ? "c-bad" : "" }, icon(d.blocked ? "block" : "off")),
                h("div.wrap", null, h("a.name", { href: devicePath(d) }, d.name), h("div.muted.small", null, d.blocked ? "Blocked" : reason(d.lastReason))),
                h("div.muted.small.nowrap", null, d.since ? `${duration(now - d.since)} ago` : "never connected"))))
              : empty(devices.length ? "Everything is connected" : "No devices yet", devices.length ? "Devices that go offline or are blocked appear here." : "Start an agent with one of your tokens and it appears here.")),
          h("section.card.solid", null, h("header", null, h("h2", null, "Recent activity"), h("a.small", { href: "#/activity" }, "All activity")),
            events === null ? h("div.pad", null, h("div.skel")) : feed(events))),
        machineCard(live.data.system),
      ];
    },
  };
}

/** The machine the server runs on. Whatever it could not measure is left out. */
function machineCard(m) {
  if (!m) return null;
  const meter = (label, share, text) => share === null ? null : h("div.field", null,
    h("div.row", null, h("span.label.small", null, label), h("span.muted.small.num.push", null, text)),
    h("div.meter", { role: "img", "aria-label": `${label}: ${text}` }, h("i", { "width%": Math.min(100, share * 100) })));
  return h("section.card.pad.form", { "data-key": "machine" }, h("h2", null, "Server machine"), h("div.cols", null,
    meter("Processor", m.cpu, m.cpu === null ? "" : `${Math.round(m.cpu * 100)}% of ${m.cores} cores`),
    // macOS counts cached files as used, so a high number there is normal.
    meter(m.platform === "darwin" ? "Memory, with cache" : "Memory", m.memUsed / m.memTotal, `${bytes(m.memUsed)} of ${bytes(m.memTotal)}`),
    meter("Disk", m.diskTotal === null ? null : m.diskUsed / m.diskTotal, `${bytes(m.diskUsed ?? 0)} of ${bytes(m.diskTotal ?? 0)}`),
    m.netIn === null ? null : h("div.field", null, h("span.label.small", null, "Network"), h("span.num", null, `${rate(m.netOut)} out, ${rate(m.netIn)} in`))));
}

function devicesPage() {
  let filter = "all";
  let text = "";
  const input = h("input", { type: "search", placeholder: "Filter by name, token or address", "aria-label": "Filter devices", oninput: () => { text = input.value.toLowerCase(); refresh(); } });
  const search = h("div.filters", { "data-keep": true, "data-key": "filter" }, input);
  return {
    name: "Devices",
    render() {
      const { devices, now } = live.data;
      const test = { all: () => true, online: (d) => d.online, offline: (d) => !d.online && !d.blocked, blocked: (d) => d.blocked };
      const shown = devices
        .filter(test[filter])
        .filter((d) => !text || `${d.name} ${d.token} ${d.remoteAddr} ${d.lanIp ?? ""}`.toLowerCase().includes(text))
        .sort((a, b) => b.online - a.online || a.name.localeCompare(b.name));
      const count = (k) => devices.filter(test[k]).length;
      return [
        title("Devices", "Every device the server has seen, including those that are away."),
        h("div.row", null, keep(search),
          segmented([["all", `All ${count("all")}`], ["online", `Online ${count("online")}`], ["offline", `Offline ${count("offline")}`], ["blocked", `Blocked ${count("blocked")}`]], filter, (v) => { filter = v; refresh(); }, "Show")),
        h("section.card.solid", null, shown.length === 0
          ? empty(devices.length ? "No matching devices" : "No devices yet", devices.length ? "Try another filter." : "Start an agent with one of your tokens and it appears here.")
          : h("div.scroll", null, h("table.stack", null,
            headRow("Device and token", "Status", "Available", "Latency", "Address", "Connects", "Traffic", ""),
            h("tbody", null, shown.map((d) => h("tr", { "data-key": d.key },
              lead(h("a.name", { href: devicePath(d) }, d.name), h("div.sub.nowrap", null, d.token)),
              td("Status", deviceStatus(d), h("div.sub.nowrap", null, d.since ? `${d.online ? "for" : "since"} ${d.online ? duration(now - d.since) : when(d.since)}` : "never connected")),
              td("Available", h("div.num.nowrap", null, `${percent(d.day)} in 24h`), h("div.sub.num.nowrap", null, `${percent(d.week)} in 7d`)),
              td("Latency", h("span.num.nowrap", null, d.rttMs === null ? "–" : `${d.rttMs} ms`)),
              td("Address", h("div.mono.nowrap", null, d.remoteAddr || "–"), d.lanIp ? h("div.sub.mono.nowrap", null, `LAN ${d.lanIp}`) : null),
              td("Connects", h("div.num.nowrap", null, `${number(d.connects)} connects`), h("div.sub.num.nowrap", null, `${number(d.disconnects)} drops, ${number(d.reconnects)} back`)),
              td("Traffic", spark(d.spark, "Traffic in the last hour"), h("div.sub.num.nowrap", null, `${bytes(d.bytesOut + d.bytesIn)} total`)),
              acts(deviceActions(d)))))))),
      ];
    },
  };
}

function devicePage(params) {
  const key = params.get("key") ?? "";
  const traffic = trafficCard(key);
  let detail = null, events = [], days = 1, missing = false;
  return {
    name: "Device",
    async tick(n) {
      traffic.refresh();
      if (n % 5 !== 0) return;
      try {
        [detail, { events }] = await Promise.all([api(`device?key=${encodeURIComponent(key)}`), api(`events?limit=30&device=${encodeURIComponent(key)}`)]);
      } catch (err) {
        if (err.status !== 404) throw err;
        missing = true;
      }
    },
    render() {
      const { devices, tunnels, now } = live.data;
      const d = devices.find((x) => x.key === key);
      const back = h("a.small", { href: "#/devices" }, "All devices");
      if (!d) return [back, h("section.card.solid", null, empty("Unknown device", "The server has no record of this device. It may have been removed to save space."))];
      const mine = tunnels.filter((t) => t.token === d.token && t.device === d.name);
      const fact = (name, value) => h("div", null, h("dt", null, name), h("dd.num", null, value));
      const ended = (detail?.sessions ?? []).filter((x) => x[1]).slice(-12).reverse();
      return [
        h("div.head", null,
          h("div", null, back, h("h1", null, d.name), h("div.row", null, deviceStatus(d), h("span.muted", null, d.since ? (d.online ? `for ${duration(now - d.since)}` : `for ${duration(now - d.since)}, since ${when(d.since)}`) : "never connected"))),
          h("div.row", null,
            d.online ? h("button.btn", { type: "button", onclick: () => reconnect(d) }, icon("refresh"), "Reconnect") : null,
            d.blocked
              ? h("button.btn.primary", { type: "button", onclick: () => unblock(d) }, icon("check"), "Unblock")
              : h("button.btn.danger", { type: "button", onclick: () => block(d) }, icon("block"), "Block"))),
        h("section.card.pad", null, h("dl.facts", null,
          fact("Available 24h / 7d", `${percent(d.day)} / ${percent(d.week)}`),
          fact("Latency", d.rttMs === null ? "–" : `${d.rttMs} ms`),
          fact("Connects", number(d.connects)), fact("Disconnects", number(d.disconnects)), fact("Reconnects", number(d.reconnects)),
          fact("After server restarts", number(d.restartReconnects)),
          fact("Public address", d.remoteAddr || "–"), fact("LAN address", d.lanIp ? `${d.lanIp}${d.lanPort ? `:${d.lanPort}` : ""}` : "–"),
          fact("Token", d.token), fact("Agent", d.client || "–"), fact("First seen", when(d.firstSeen)),
          fact("Traffic", `${bytes(d.bytesOut)} out, ${bytes(d.bytesIn)} in`))),
        h("section.card", null,
          h("header", null, h("h2", null, "Online and offline"), segmented([[1, "24 hours"], [7, "7 days"]], days, (v) => { days = v; refresh(); }, "Period")),
          detail ? timeline(detail, days * 86_400_000) : missing ? h("p.pad.muted", null, "This device has not connected yet.") : h("div.pad", null, h("div.skel"))),
        h("section.card.solid", null, h("header", null, h("h2", null, "Tunnels")),
          mine.length ? tunnelTable(mine, false) : h("p.pad.muted", null, d.online ? "This device has no tunnels open." : "Its tunnels appear here when it is online.")),
        keep(traffic.el),
        h("div.grid2", null,
          h("section.card.solid", null, h("header", null, h("h2", null, "Past sessions")),
            ended.length ? h("div.scroll", null, h("table", null, headRow("Started", "Lasted", "Why it ended"),
              h("tbody", null, ended.map(([a, b, why]) => h("tr", { "data-key": `s${a}` }, h("td.nowrap", null, when(a)), h("td.nowrap.num", null, duration(b - a)), h("td", null, reason(why)))))))
              : h("p.pad.muted", null, "No session has ended yet.")),
          h("section.card.solid", null, h("header", null, h("h2", null, "Activity")), events.length ? feed(events.slice(0, 12)) : h("p.pad.muted", null, "Nothing yet."))),
      ];
    },
  };
}

const portText = (p) => (p.from === p.to ? `${p.from}` : `${p.from}–${p.to}`);
const portKey = (p) => `${p.from}-${p.to}`;
const within = (port, list) => list.some((p) => port >= p.from && port <= p.to);
const plural = (n, word) => `${number(n)} ${word}${n === 1 ? "" : "s"}`;

/** "20005, 20010-20019" as [{from, to}, …]. Throws a sentence saying which part is wrong. */
function parsePorts(text, [min, max]) {
  const parts = text.replace(/\s*([-–—]|\bto\b)\s*/gi, "-").split(/[\s,;]+/).filter(Boolean);
  if (!parts.length) throw new Error("Enter at least one port.");
  return parts.map((part) => {
    const [, a, b] = /^(\d+)(?:-(\d+))?$/.exec(part) ?? [];
    if (!a) throw new Error(`"${part}" is not a port or a range.`);
    const [from, to] = [Number(a), Number(b ?? a)].sort((x, y) => x - y);
    if (from < min || to > max) throw new Error(`${portText({ from, to })} is outside ${min}–${max}, the TCP tunnel ports of this server.`);
    return { from, to };
  });
}

/**
 * Ports only the server machine itself may use, as a table that is edited in place. Rows being
 * typed in are kept across renders, so the two-second refresh never takes the text away.
 */
function portsCard() {
  const chosen = new Set();
  let editing = null;
  const listed = () => live.data.tcpPorts.localOnly;
  const users = (list) => live.data.tunnels.filter((t) => t.port && within(t.port, list));

  /** The row for adding, or for changing `entry`. */
  function editor(entry) {
    let failed = false;
    const enter = { onkeydown: (e) => {
      if (e.key === "Enter") { e.preventDefault(); save(); }
      if (e.key === "Escape" && entry) { e.preventDefault(); stop(); }
    } };
    const ports = h("input", { ...enter, "aria-label": entry ? "Ports" : "Ports to block", placeholder: "20005, 20007, 20010-20019", autocomplete: "off", spellcheck: "false",
      value: entry ? portKey(entry).replace(/^(\d+)-\1$/, "$1") : "", oninput: () => { failed = false; sync(); }, onblur: () => { if (ports.value.trim()) check(); } });
    const note = h("input", { ...enter, "aria-label": "Note", placeholder: "Note (optional)", maxlength: "80", autocomplete: "off", value: entry?.note ?? "" });
    const info = h("div.small.info", { role: "status" });
    const say = (text, bad) => { failed = bad; if (info.textContent !== text) info.textContent = text; info.classList.toggle("error", bad); };
    const button = h("button.btn.small.primary", { type: "button", onclick: () => save() }, icon(entry ? "check" : "plus"), entry ? "Save" : "Block");

    const parse = () => parsePorts(ports.value, live.data.tcpPorts.range);
    const check = () => { try { parse(); return true; } catch (err) { say(err.message, true); return false; } };

    /** Says what pressing the button would do. Mistakes wait until the typing stops. */
    function sync() {
      if (failed) return;
      let list;
      try { list = parse(); } catch { return say(entry ? "" : "One port, several, or a range. Separate them with commas.", false); }
      const others = listed().filter((p) => p !== entry && !(entry && portKey(p) === portKey(entry)));
      const all = new Set(list.flatMap((p) => Array.from({ length: p.to - p.from + 1 }, (_, i) => p.from + i)));
      const fresh = [...all].filter((p) => !within(p, others) && !(entry && within(p, [entry])));
      const freed = entry ? Array.from({ length: entry.to - entry.from + 1 }, (_, i) => entry.from + i).filter((p) => !all.has(p) && !within(p, others)) : [];
      const joins = others.filter((o) => list.some((p) => p.from <= o.to && p.to >= o.from));
      const hit = users(list).filter((t) => !t.localOnly);
      say([
        fresh.length ? `Blocks ${fresh.length === 1 ? `port ${fresh[0]}` : plural(fresh.length, "port")}.` : !entry ? "Already blocked." : "",
        freed.length ? `Makes ${freed.length === 1 ? `port ${freed[0]}` : plural(freed.length, "port")} public again.` : "",
        hit.length ? `Closes outside access to ${hit.map((t) => `${t.device} (${t.port})`).join(", ")}.` : "",
        fresh.length && joins.length ? `Joins ${joins.map(portText).join(", ")}.` : "",
      ].filter(Boolean).join(" "), false);
    }

    function stop() {
      editing = null;
      refresh();
      document.querySelector(`tr[data-key="${portKey(entry)}"] .btns button`)?.focus();
    }

    function save() {
      if (!check()) return ports.focus();
      const add = parse().map((p) => ({ ...p, note: note.value.trim() }));
      busy(button, async () => {
        try {
          const res = await api("ports/save", { remove: entry ? [{ from: entry.from, to: entry.to }] : [], add });
          done(res, entry ? "Ports changed" : `Public access to ${add.map(portText).join(", ")} is blocked`);
        } catch (err) { return say(err.message, true); }
        if (entry) editing = null;
        else { ports.value = note.value = ""; failed = false; ports.focus(); }
        await poll();
      });
    }

    const el = h("tr.editing", { "data-keep": true, "data-key": entry ? `edit-${portKey(entry)}` : "add" },
      h("td.pick"), h("td.lead", null, ports), h("td", null, note), h("td.wide", { colspan: "2" }, info),
      acts(button, entry ? h("button.btn.small", { type: "button", onclick: stop }, "Cancel") : null));
    return { el, sync, entry, ports };
  }

  const adder = editor(null);

  const edit = (p) => {
    editing = editor(p);
    refresh();
    editing.ports.focus();
    editing.ports.select();
  };

  const remove = (list) => confirm({
    title: list.length === 1 ? `Allow public access to ${portText(list[0])}?` : `Allow public access to ${list.length} entries?`,
    text: ["Anyone on the internet can connect again, if your firewall lets them through.", users(list).length ? "Tunnels that become public:" : null],
    affected: users(list).map((t) => `${t.device} (${t.port})`),
    yes: "Allow public access", danger: true,
    run: async () => {
      done(await api("ports/save", { remove: list.map(({ from, to }) => ({ from, to })) }), `Public access to ${list.map(portText).join(", ")} is allowed`);
      poll();
    },
  });

  const pick = (key, on) => { if (on) chosen.add(key); else chosen.delete(key); refresh(); };
  const box = (label, checked, onchange) => h("input", { type: "checkbox", "aria-label": label, checked, onchange });

  const row = (p) => {
    const key = portKey(p), used = users([p]);
    return h("tr", { "data-key": key },
      h("td.pick", null, box(`Select ${portText(p)}`, chosen.has(key), (e) => pick(key, e.target.checked))),
      lead(h("span.name.mono", null, portText(p)), p.to > p.from ? h("div.sub", null, plural(p.to - p.from + 1, "port")) : null),
      td("Note", p.note ? h("span.wrap", null, p.note) : h("span.muted", null, "–")),
      td("Used by", used.length
        ? [used.slice(0, 4).map((t) => h("div", null, t.device, h("span.muted", null, ` ${t.port} to ${t.target}`))), used.length > 4 ? h("div.sub", null, `and ${used.length - 4} more`) : null]
        : h("span.muted", null, "No tunnel right now")),
      td("Blocked since", h("span.nowrap", null, when(p.at))),
      acts(small("Edit", "edit", () => edit(p)), small("Remove", "trash", () => remove([p]), true)));
  };

  return () => {
    const { range } = live.data.tcpPorts;
    const list = listed();
    const keys = list.map(portKey);
    for (const key of chosen) if (!keys.includes(key)) chosen.delete(key);
    // Gone when someone else changed the list meanwhile.
    if (editing && !keys.includes(portKey(editing.entry))) editing = null;
    adder.sync();
    editing?.sync();
    const open = live.data.tunnels.filter((t) => t.port && !t.localOnly);
    const suggest = (t) => h("button.btn.small", { type: "button", "data-key": `s${t.key}`, "aria-label": `Add port ${t.port} of ${t.device}`, onclick: () => {
      const text = adder.ports.value.trim().replace(/,$/, "");
      if (!text.split(/[\s,]+/).includes(String(t.port))) adder.ports.value = text ? `${text}, ${t.port}` : String(t.port);
      adder.ports.dispatchEvent(new Event("input"));
      adder.ports.focus();
    } }, icon("plus"), h("span.mono", null, t.port), h("span.muted", null, t.device));

    return h("section.card.solid", { "data-key": "ports" },
      h("header", null, h("h2", null, "Ports blocked from the internet"),
        chosen.size ? small(`Remove selected (${chosen.size})`, "trash", () => remove(list.filter((p) => chosen.has(portKey(p)))), true) : null),
      h("div.pad.ports-intro", null,
        h("p.muted", null, `Only programs on the server itself, such as nginx, can connect to the ports in this list. The rest of ${range[0]}–${range[1]} stays public.`),
        open.length ? h("div.row", null, h("span.muted.small", null, "Public now:"), open.slice(0, 12).map(suggest)) : null),
      h("div.scroll", null, h("table.stack.ports", null,
        h("thead", null, h("tr", null,
          h("th.pick", { scope: "col" }, list.length ? h("input", { type: "checkbox", "aria-label": "Select all", onchange: (e) => {
            for (const key of keys) if (e.target.checked) chosen.add(key); else chosen.delete(key);
            for (const b of e.target.closest("table").querySelectorAll("td.pick input")) b.checked = e.target.checked;
            refresh();
          } }) : null),
          ["Ports", "Note", "Used by", "Blocked since"].map((n) => h("th", { scope: "col" }, n)), h("th", { scope: "col" }, h("span.sr", null, "Actions")))),
        h("tbody", null, keep(adder.el),
          list.map((p) => (editing && portKey(p) === portKey(editing.entry) ? keep(editing.el) : row(p)))))));
  };
}

function tunnelsPage() {
  const ports = portsCard();
  return {
    name: "Tunnels",
    render() {
      const tunnels = [...live.data.tunnels].sort((a, b) => a.public.localeCompare(b.public));
      return [
        title("Tunnels", "Public addresses and where they lead."),
        h("section.card.solid", null, tunnels.length ? tunnelTable(tunnels) : empty("No tunnels open", "Tunnels appear here as soon as a device opens them.")),
        // Missing when the UI was updated before the server.
        live.data.tcpPorts ? ports() : null,
      ];
    },
  };
}

function visitorsPage(params) {
  let tunnel = params.get("tunnel") ?? "", text = "", data = null, rows = [], next = null, options = "";
  const load = async (more) => {
    const q = new URLSearchParams({ limit: "100" });
    if (tunnel) q.set("tunnel", tunnel);
    if (text) q.set("text", text);
    if (more && next) q.set("before", next);
    const asked = `${tunnel} ${text}`;
    const got = await api(`visitors?${q}`);
    if (asked !== `${tunnel} ${text}`) return; // the filter changed while this was loading
    data = got;
    if (more) { rows = [...rows, ...got.visits]; next = got.next; }
    else if (rows.length <= 100) { rows = got.visits; next = got.next; }
    else {
      const known = rows[0]?.id;
      const fresh = got.visits.findIndex((v) => v.id === known);
      rows = [...got.visits.slice(0, fresh === -1 ? 0 : fresh), ...rows];
    }
  };
  let wait;
  const again = () => { rows = []; next = null; return load().then(refresh, fail); };
  const input = h("input", { type: "search", placeholder: "Search IP, path or browser", "aria-label": "Search visitors", oninput: () => { clearTimeout(wait); wait = setTimeout(() => { text = input.value.trim(); again(); }, 250); } });
  const select = h("select", { "aria-label": "Tunnel", onchange: () => { tunnel = select.value; again(); } }, h("option", { value: "" }, "All tunnels"));
  const clear = () => confirm({
    title: "Clear the visitor log?", text: `All ${number(data.total)} entries are deleted for good. New visitors are still recorded.`,
    yes: "Clear log", danger: true, run: async () => { done(await api("visitors/clear", {}), "Visitor log cleared"); await again(); },
  });
  const controls = h("div.filters", { "data-keep": true, "data-key": "filter" }, select, input);
  return {
    name: "Visitors",
    tick: (n) => (n % 2 === 0 ? load() : null),
    render() {
      if (data && options !== data.tunnels.join()) {
        options = data.tunnels.join();
        select.replaceChildren(h("option", { value: "" }, "All tunnels"), ...data.tunnels.map((t) => h("option", { value: t }, t)));
        select.value = tunnel;
      }
      return [
        title("Visitors", data ? `${number(data.total)} recorded. The oldest make way when the log is full.` : "Who used your tunnels.",
          h("button.btn.risky", { type: "button", disabled: !data?.total, onclick: clear }, icon("trash"), "Clear log")),
        data && !data.enabled ? h("div.notice.c-warn", null, icon("alert"), h("div", null, "The visitor log is off, so new visitors are not recorded."), h("a.btn.small", { href: "#/settings" }, "Settings")) : null,
        keep(controls),
        h("section.card.solid", null, !data ? h("div.pad", null, h("div.skel.tall"))
          : rows.length === 0 ? empty(data.total ? "No matching visitors" : "No visitors yet", data.total ? "Try another search." : "Each request is listed when it finishes. Long connections, such as SSH, appear when they close.")
            : h("div.scroll", null, h("table.stack", null,
              headRow("Time", "Visitor", "Request", "Tunnel", "Browser", "Lasted", "Traffic"),
              h("tbody", null, rows.map((v) => h("tr", { "data-key": v.id },
                h("td.lead.nowrap.num", null, when(v.at)),
                td("Visitor", h("span.mono", null, v.ip)),
                td("Request", h("span.mono.wrap", null, v.method ? `${v.method} ${v.path}` : "TCP connection")),
                td("Tunnel", h("span.wrap", null, v.tunnel.replace(/^https?:\/\//, ""))),
                td("Browser", h("span.muted.small.wrap", { title: v.userAgent }, browser(v.userAgent))),
                td("Lasted", h("span.num.nowrap", null, millis(v.durationMs))),
                td("Traffic", h("div.num.nowrap", null, `${bytes(v.bytesOut)} out`), h("div.sub.num.nowrap", null, `${bytes(v.bytesIn)} in`)))))))),
        next ? h("div.row", null, h("button.btn", { type: "button", onclick: (e) => busy(e.currentTarget, () => load(true)).then(refresh) }, "Show older")) : null,
      ];
    },
  };
}

/** A readable guess; the full text stays available on hover. */
function browser(ua) {
  if (!ua) return "–";
  const name = [["Edg/", "Edge"], ["OPR/", "Opera"], ["Firefox/", "Firefox"], ["Chrome/", "Chrome"], ["Safari/", "Safari"]].find(([k]) => ua.includes(k))?.[1];
  const os = [["iPhone", "iPhone"], ["iPad", "iPad"], ["Android", "Android"], ["Windows", "Windows"], ["Mac OS", "macOS"], ["Linux", "Linux"]].find(([k]) => ua.includes(k))?.[1];
  if (/bot|crawl|spider/i.test(ua) || !name) return ua.length > 60 ? `${ua.slice(0, 60)}…` : ua;
  return os ? `${name} on ${os}` : name;
}

function activityPage() {
  let kind = "all", events = null;
  const kinds = {
    all: () => true,
    devices: (e) => ["connected", "reconnected", "disconnected", "tunnel_refused"].includes(e.type),
    security: (e) => ["rejected", "blocked_attempt"].includes(e.type),
    admin: (e) => ["action", "alert_sent", "alert_failed"].includes(e.type),
  };
  return {
    name: "Activity",
    async tick(n) { if (n % 2 === 0) events = (await api("events?limit=1000")).events; },
    render() {
      const shown = events?.filter(kinds[kind]);
      return [
        title("Activity", "The latest 1,000 events. Repeats within ten minutes are combined."),
        h("div.row", null, segmented([["all", "All"], ["devices", "Devices"], ["security", "Refused"], ["admin", "Actions and alerts"]], kind, (v) => { kind = v; refresh(); }, "Show")),
        h("section.card.solid", null, !shown ? h("div.pad", null, h("div.skel.tall")) : shown.length ? feed(shown.slice(0, 300)) : empty("Nothing here yet", "Events of this kind appear as they happen.")),
      ];
    },
  };
}

function tokensPage() {
  let data = null;
  const load = async () => { data = await api("tokens"); };
  const after = async () => { await load(); refresh(); poll(); };

  const limitFields = (t) => {
    const [lo, hi] = data.portRange;
    const f = {
      subdomains: h("input", { id: "f-sub", placeholder: "pi, pi-*", value: (t?.subdomains ?? []).join(", "), autocomplete: "off", spellcheck: "false" }),
      from: h("input", { id: "f-from", inputmode: "numeric", placeholder: String(lo), value: t?.ports?.[0] ?? "" }),
      to: h("input", { id: "f-to", inputmode: "numeric", placeholder: String(hi), value: t?.ports?.[1] ?? "" }),
      max: h("input", { id: "f-max", inputmode: "numeric", placeholder: "32", value: t?.maxTunnels ?? "" }),
    };
    return {
      nodes: [
        h("div.field", null, h("label", { for: "f-sub" }, "Subdomains it may use"), f.subdomains, h("p.hint", null, "Separate with commas. pi-* allows any name starting with pi-. Leave empty for any free name.")),
        h("div.cols", null,
          h("div.field", null, h("label", { for: "f-from" }, "First TCP port"), f.from),
          h("div.field", null, h("label", { for: "f-to" }, "Last TCP port"), f.to),
          h("div.field", null, h("label", { for: "f-max" }, "Most tunnels"), f.max)),
      ],
      read() {
        const from = f.from.value.trim(), to = f.to.value.trim(), max = f.max.value.trim();
        return {
          subdomains: f.subdomains.value.split(",").map((x) => x.trim()).filter(Boolean),
          ports: from || to ? [Number(from || lo), Number(to || hi)] : null,
          maxTunnels: max ? Number(max) : null,
        };
      },
    };
  };

  const add = () => dialog((close) => {
    const name = h("input", { id: "f-name", placeholder: "raspberry-pi", required: true, maxlength: "64", autocomplete: "off", autofocus: true });
    const limits = limitFields();
    const error = h("p.error", { role: "alert" });
    const submit = h("button.btn.primary", { type: "submit" }, "Create token");
    return h("form.body", { onsubmit: (e) => {
      e.preventDefault();
      busy(submit, async () => { const res = await api("tokens/add", { name: name.value, ...limits.read() }); close(); after(); showSecret(res, "Token created"); }, error);
    } },
      h("h2", null, "Add a token"),
      h("div.field", null, h("label", { for: "f-name" }, "Name"), name, h("p.hint", null, "One token per device works best, so you can revoke one without touching the others.")),
      limits.nodes, error,
      h("div.acts", null, h("button.btn", { type: "button", onclick: () => close() }, "Cancel"), submit));
  });

  const edit = (t) => dialog((close) => {
    const limits = limitFields(t);
    const error = h("p.error", { role: "alert" });
    const submit = h("button.btn.primary", { type: "submit" }, "Save limits");
    return h("form.body", { onsubmit: (e) => {
      e.preventDefault();
      busy(submit, async () => { done(await api("tokens/limits", { name: t.name, ...limits.read() }), "Limits saved"); close(); after(); }, error);
    } },
      h("h2", null, `Limits for ${t.name}`),
      h("p.muted", null, "Devices using this token reconnect once so the new limits apply."),
      limits.nodes, error,
      h("div.acts", null, h("button.btn", { type: "button", onclick: () => close() }, "Cancel"), submit));
  });

  const names = (t) => t.devices.filter((d) => d.online).map((d) => d.name);

  const replace = async (t) => {
    let res;
    const ok = await confirm({
      title: `Replace the secret of ${t.name}?`,
      text: ["The old secret stops working at once. Agents using it exit, and stay offline until you put the new secret in their config and start them again.", names(t).length ? "Online now and affected:" : null],
      affected: names(t), yes: "Replace secret", danger: true,
      run: async () => { res = await api("tokens/replace", { name: t.name }); },
    });
    if (ok) { after(); showSecret(res, "New secret"); }
  };

  const revoke = (t) => confirm({
    title: `Revoke ${t.name}?`,
    text: ["The token is removed from tokens.json. Agents using it exit and cannot connect again.", names(t).length ? "Online now and affected:" : null],
    affected: names(t), yes: "Revoke token", danger: true,
    run: async () => { done(await api("tokens/revoke", { name: t.name }), `${t.name} was revoked`); after(); },
  });

  const reload = () => confirm({
    title: "Load your changes from tokens.json?",
    text: ["Devices on removed or replaced tokens are disconnected, and their agents exit. Devices on changed tokens reconnect once."],
    yes: "Load changes",
    run: async () => { done(await api("tokens/reload", {}), "tokens.json loaded"); after(); },
  });

  const showSecret = ({ name, secret }, heading) => dialog((close) => {
    const yaml = `server: wss://YOUR-TUNNEL-SERVER/control\ntoken: ${secret}\nname: ${/^[\w.-]+$/.test(name) ? name : JSON.stringify(name)}\n\ntunnels:\n  - name: web\n    kind: http\n    subdomain: my-app\n    target: 3000\n`;
    return h("div.body", null,
      h("h2", null, heading),
      h("div.notice.c-warn", null, icon("alert"), h("div", null, "Copy it now. For safety it is not shown again.")),
      h("div.field", null, h("span.label", null, `Secret for ${name}`), h("pre.code", null, secret)),
      h("div.field", null, h("span.label", null, "Example up.yaml for the device"), h("pre.code", null, yaml), h("p.hint", null, "Replace YOUR-TUNNEL-SERVER with the address your agents connect to.")),
      h("div.acts", null,
        h("button.btn", { type: "button", onclick: () => copy(yaml, "Example copied") }, icon("copy"), "Copy example"),
        h("button.btn", { type: "button", onclick: () => copy(secret, "Secret copied") }, icon("copy"), "Copy secret"),
        h("button.btn.primary", { type: "button", onclick: () => close() }, "I have saved it")));
  }, { sticky: true });

  const pendingNotice = (p) => {
    const lines = p.diff && [
      ["Added", p.diff.added], ["Removed", p.diff.removed], ["Limits changed", p.diff.changed], ["Secret replaced", p.diff.replaced],
      ["Renamed", p.diff.renamed.map((r) => `${r.from} to ${r.to}`)],
    ].filter(([, list]) => list.length);
    return h(`div.notice.c-${p.error ? "bad" : "warn"}`, null, icon("alert"),
      h("div", null, h("b", null, p.error ? "tokens.json has a problem, so it was not loaded" : "tokens.json was edited and is not loaded yet"),
        p.error ? h("div.small.wrap", null, p.error) : lines.length ? lines.map(([k, list]) => h("div.small.wrap", null, `${k}: ${list.join(", ")}`)) : h("div.small", null, "Only comments or formatting changed.")),
      p.error ? null : h("button.btn.small.primary", { type: "button", onclick: reload }, "Review and load"));
  };

  return {
    name: "Tokens",
    tick: (n) => (n % 3 === 0 ? load() : null),
    render() {
      const locked = !data?.editable || data?.pending.changed;
      return [
        title("Tokens", "What devices use to connect. Kept in tokens.json on the server.",
          h("button.btn.primary", { type: "button", disabled: !data || locked, onclick: add }, icon("plus"), "Add token")),
        data?.pending.changed ? pendingNotice(data.pending) : null,
        data && !data.editable ? h("div.notice.c-warn", null, icon("alert"), h("div", null, "These tokens come from AUTH_TOKENS. Set TOKENS_FILE on the server to manage them here.")) : null,
        h("section.card.solid", null, !data ? h("div.pad", null, h("div.skel.tall"))
          : h("div.scroll", null, h("table.stack", null, headRow("Token", "Devices", "Subdomains", "TCP ports", "Most tunnels", ""),
            h("tbody", null, data.tokens.map((t) => h("tr", { "data-key": t.name },
              lead(h("span.name", null, t.name), t.readOnly ? h("div.sub", null, "From AUTH_TOKENS") : null),
              td("Devices", t.devices.length ? [h("div", null, `${names(t).length} online`), h("div.sub", null, `${t.devices.length} seen`)] : h("span.muted", null, "Not used yet")),
              td("Subdomains", t.subdomains ? h("span.mono.wrap", null, t.subdomains.join(", ")) : "Any"),
              td("TCP ports", h("span.num.nowrap", null, (t.ports ?? data.portRange).join("–"))),
              td("Most tunnels", h("span.num", null, t.maxTunnels ?? 32)),
              acts(t.readOnly || locked ? null : [
                small("Limits", "edit", () => edit(t)), small("Replace secret", "refresh", () => replace(t), true), small("Revoke", "trash", () => revoke(t), true),
              ]))))))),
      ];
    },
  };
}

/** Built once and left alone, so a refresh never touches what someone is typing. */
function settingsPage() {
  const root = h("div.page", { "data-keep": true }, title("Settings"), h("div.skel.tall"));
  const TEMPLATES = {
    General: null,
    Slack: '{\n  "text": "{{device}} is {{event}}. {{reason}}. Offline for {{offlineFor}}."\n}',
    Discord: '{\n  "content": "**{{device}}** is {{event}}. {{reason}}. Offline for {{offlineFor}}."\n}',
  };
  const build = (data) => {
    const a = data.alerts;
    TEMPLATES.General ??= '{\n  "event": "{{event}}",\n  "device": "{{device}}",\n  "token": "{{token}}",\n  "lastSeen": "{{lastSeen}}",\n  "offlineFor": "{{offlineFor}}",\n  "reason": "{{reason}}"\n}';
    const enabled = h("input", { type: "checkbox", role: "switch", checked: a.enabled });
    const url = h("input", { id: "s-url", type: "url", placeholder: "https://hooks.example.com/…", value: a.url, autocomplete: "off", spellcheck: "false" });
    const method = h("select", { id: "s-method" }, ["POST", "PUT", "PATCH", "GET"].map((m) => h("option", { value: m }, m)));
    method.value = a.method;
    const after = h("input", { id: "s-after", type: "number", min: "1", max: "10080", value: String(a.afterMinutes) });
    const body = h("textarea", { id: "s-body", spellcheck: "false", value: a.body });
    const list = h("div");
    const addHeader = (name = "", value = "") => {
      const row = h("div.hdr", null,
        h("input", { placeholder: "Name", "aria-label": "Header name", value: name, spellcheck: "false" }),
        h("input", { placeholder: "Value", "aria-label": "Header value", value, spellcheck: "false", onfocus: (e) => { if (/^•+$/.test(e.target.value)) e.target.select(); } }),
        h("button.btn.icon.risky", { type: "button", "aria-label": "Remove header", onclick: () => row.remove() }, icon("trash")));
      list.append(row);
    };
    a.headers.forEach((x) => addHeader(x.name, x.value));
    const read = () => ({
      enabled: enabled.checked, url: url.value, method: method.value, body: body.value, afterMinutes: Number(after.value),
      headers: [...list.children].map((r) => { const [n, v] = r.querySelectorAll("input"); return { name: n.value, value: v.value }; }),
    });
    const error = h("p.error", { role: "alert" });
    const result = h("p.small", { role: "status" });
    const save = h("button.btn.primary", { type: "submit" }, "Save alerts");
    const log = h("input", { type: "checkbox", role: "switch", checked: data.visitorLog, onchange: async () => {
      try { done(await api("settings/save", { visitorLog: log.checked }), log.checked ? "Visitor log is on" : "Visitor log is off"); }
      catch (err) { log.checked = !log.checked; toast(err.message, "bad"); }
    } });
    const { storage } = data;
    const used = storage.visitors + storage.traffic + storage.devices;
    const part = (label, n) => h("span", null, label, " ", h("b.num", null, bytes(n)));

    root.replaceChildren(title("Settings"),
      h("form.card.pad.form", { onsubmit: (e) => {
        e.preventDefault(); result.textContent = "";
        busy(save, async () => {
          const res = await api("settings/save", { alerts: read() });
          done(res, res.alerts.enabled ? "Alerts are on" : "Saved. Alerts are off");
          list.replaceChildren(); res.alerts.headers.forEach((x) => addHeader(x.name, x.value));
        }, error);
      } },
        h("h2", null, "Offline alerts"),
        h("label.switch", null, enabled, h("span", null, "Send alerts", h("span.hint", null, "One message when a device has been away too long, and one when it is back."))),
        h("div.cols", null,
          h("div.field", null, h("label", { for: "s-after" }, "Alert after (minutes offline)"), after),
          h("div.field", null, h("label", { for: "s-method" }, "Request method"), method)),
        h("div.field", null, h("label", { for: "s-url" }, "Webhook address"), url),
        h("div.field", null, h("span.label", null, "Headers"), list, h("div", null, h("button.btn.small", { type: "button", onclick: () => addHeader() }, icon("plus"), "Add header")), h("p.hint", null, "Saved values are hidden. Leave the dots in place to keep one.")),
        h("div.field", null,
          h("div.row", null, h("label.label", { for: "s-body" }, "Message body"), Object.entries(TEMPLATES).map(([name, text]) => h("button.btn.small", { type: "button", onclick: () => { body.value = text; } }, name))),
          body, h("p.hint", null, "Placeholders: {{event}} (offline or online), {{device}}, {{token}}, {{lastSeen}}, {{offlineFor}}, {{reason}}.")),
        error, result,
        h("div.row", null, save, h("button.btn", { type: "button", onclick: (e) => busy(e.currentTarget, async () => {
          result.textContent = "";
          const r = await api("settings/test", { alerts: { ...read(), enabled: false } });
          result.textContent = r.ok ? `Test delivered: ${r.result}.` : `Test failed: ${r.result}.`;
          result.className = r.ok ? "small" : "small error";
        }, error) }, icon("bell"), "Send test"))),
      h("section.card.pad.form", null,
        h("h2", null, "Visitor log"),
        h("label.switch", null, log, h("span", null, "Record visitors", h("span.hint", null, "Stores IP address, path and browser of everyone who uses a tunnel. The part of an address after ? is never stored.")))),
      h("section.card.pad.form", null,
        h("h2", null, "Storage"),
        storage.problem ? h("div.notice.c-bad", null, icon("alert"), h("div.wrap", null, `Nothing is being saved: ${storage.problem}`)) : null,
        h("div.meter", { role: "img", "aria-label": `${bytes(used)} of ${bytes(storage.max)} used` }, h("i", { "width%": Math.min(100, (used / storage.max) * 100) })),
        h("p", null, h("b.num", null, bytes(used)), ` of ${bytes(storage.max)} used. The oldest records are deleted first.`),
        h("div.legend", null, part("Visitors", storage.visitors), part("Traffic", storage.traffic), part("Devices, activity and settings", storage.devices))),
      h("section.card.pad.form", null, h("h2", null, "Appearance"), themePicker()));
  };
  api("settings").then(build, (err) => { root.replaceChildren(title("Settings"), h("div.notice.c-bad", null, icon("alert"), h("div", null, err.message))); });
  return { name: "Settings", el: root };
}

// ---- theme picker --------------------------------------------------------------------

function themePicker() {
  const box = h("div.form", { "data-keep": true });
  const draw = () => box.replaceChildren(
    h("div.themes", null, theming.themes.map(([id, name]) => h("button", {
      type: "button", "data-theme": id, "aria-pressed": String(theming.theme === id), onclick: () => { theming.set({ theme: id }); dispatchEvent(new Event("uptunnel:theme")); },
    }, h("i"), name))),
    segmented([["light", "Light", "sun"], ["dark", "Dark", "moon"], ["auto", "Auto", "auto"]], theming.mode, (mode) => { theming.set({ mode }); dispatchEvent(new Event("uptunnel:theme")); }, "Brightness"));
  addEventListener("uptunnel:theme", function again() {
    if (!box.isConnected) return removeEventListener("uptunnel:theme", again);
    const focused = [...box.querySelectorAll("button")].indexOf(document.activeElement);
    draw();
    box.querySelectorAll("button")[focused]?.focus();
  });
  draw();
  return box;
}

function themeMenu() {
  const menu = h("div.menu", { "data-keep": true });
  const close = () => { menu.querySelector(".panel")?.remove(); button.setAttribute("aria-expanded", "false"); };
  const button = h("button.btn.icon", { type: "button", "aria-label": "Theme", title: "Theme", "aria-expanded": "false", onclick: () => {
    if (menu.querySelector(".panel")) return close();
    menu.append(h("div.panel", null, themePicker()));
    button.setAttribute("aria-expanded", "true");
  } }, icon("palette"));
  menu.append(button);
  document.addEventListener("pointerdown", (e) => { if (!menu.contains(e.target)) close(); });
  menu.addEventListener("keydown", (e) => { if (e.key === "Escape") { close(); button.focus(); } });
  return menu;
}

// ---- quick search ---------------------------------------------------------------------

function palette() {
  if (document.querySelector("dialog[open]") || !live.data) return;
  dialog((close) => {
    const all = [
      ...NAV.map(([path, name, glyph]) => ({ name, kind: "Page", glyph, path: `#/${path}` })),
      ...live.data.devices.map((d) => ({ name: d.name, kind: d.blocked ? "Blocked device" : d.online ? "Device, online" : "Device, offline", glyph: "devices", path: devicePath(d) })),
      ...live.data.tunnels.map((t) => ({ name: t.public, kind: `Tunnel of ${t.device}`, glyph: "tunnels", path: devicePath({ key: keyOf(t.token, t.device) }) })),
    ];
    let shown = [], at = 0;
    const list = h("ul", { id: "found", role: "listbox", "aria-label": "Results" });
    const go = (x) => { if (x) { close(); location.hash = x.path; } };
    const draw = () => {
      list.replaceChildren(...shown.map((x, i) => h("li", { role: "option", id: `r${i}`, "aria-selected": String(i === at), onclick: () => go(x) }, icon(x.glyph), h("span.wrap", null, x.name), h("span.muted", null, x.kind))));
      if (!shown.length) list.append(h("li.muted", null, "Nothing found"));
      input.setAttribute("aria-activedescendant", shown.length ? `r${at}` : "");
      list.children[at]?.scrollIntoView({ block: "nearest" });
    };
    const find = () => { const q = input.value.toLowerCase().trim(); shown = all.filter((x) => x.name.toLowerCase().includes(q)).slice(0, 30); at = 0; draw(); };
    const input = h("input", { type: "text", placeholder: "Go to a device, tunnel or page", role: "combobox", "aria-expanded": "true", "aria-controls": "found", "aria-label": "Search", autofocus: true, oninput: find,
      onkeydown: (e) => {
        if (e.key === "ArrowDown") at = Math.min(shown.length - 1, at + 1);
        else if (e.key === "ArrowUp") at = Math.max(0, at - 1);
        else if (e.key === "Enter") return go(shown[at]);
        else return;
        e.preventDefault(); draw();
      } });
    find();
    return h("div", null, input, list);
  }, { className: "palette" });
}

addEventListener("keydown", (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") { e.preventDefault(); palette(); }
});

// ---- shell, routing, polling -------------------------------------------------------------

const NAV = [
  ["", "Overview", "overview"], ["devices", "Devices", "devices"], ["tunnels", "Tunnels", "tunnels"], ["visitors", "Visitors", "visitors"],
  ["activity", "Activity", "activity"], ["tokens", "Tokens", "tokens"], ["settings", "Settings", "settings"],
];
const PAGES = {
  "": overviewPage, devices: devicesPage, device: devicePage, tunnels: tunnelsPage, visitors: visitorsPage,
  activity: activityPage, tokens: tokensPage, settings: settingsPage,
};

const route = () => {
  const [path, query] = location.hash.replace(/^#\/?/, "").split("?");
  return { path: Object.hasOwn(PAGES, path) ? path : "", params: new URLSearchParams(query) };
};

function buildShell() {
  const nav = h("nav", { "aria-label": "Pages" });
  const main = h("div", { id: "content", tabindex: "-1" });
  const alerts = h("div");
  const mac = /Mac|iPhone|iPad/.test(navigator.platform);
  app.replaceChildren(h("div.shell", null,
    h("aside.side", null, h("a.brand", { href: "#/" }, logo(), "uptunnel"), nav, h("div.foot.muted.small", null)),
    h("main.main", null,
      h("div.top", null,
        h("button.btn.search", { type: "button", onclick: palette }, icon("search"), "Search", h("kbd", null, mac ? "⌘K" : "Ctrl K")),
        h("span.grow"), themeMenu(),
        h("button.btn.icon", { type: "button", "aria-label": "Log out", title: "Log out", onclick: async () => { try { await api("logout", {}); } catch { /* the login page follows either way */ } login(); } }, icon("logout"))),
      alerts, main)));
  shell = { nav, main, alerts, foot: app.querySelector(".foot") };
}

let current = null;

function open() {
  const { path, params } = route();
  const id = location.hash;
  if (current === id && page) return;
  current = id;
  page = PAGES[path](params);
  page.ticks = 0;
  document.title = `${page.name} · uptunnel`;
  shell.main.replaceChildren(page.el ?? h("div.page", null, h("div.skel"), h("div.skel.tall")));
  scrollTo(0, 0);
  refresh();
  if (live.data) tick();
}

/** Redraws everything from what is known now. */
function refresh() {
  if (!shell) return;
  const { path } = route();
  const nav = h("nav", { "aria-label": "Pages" }, NAV.map(([id, name, glyph]) => h("a", {
    href: `#/${id}`, "aria-current": id === path || (id === "devices" && path === "device") ? "page" : undefined,
  }, icon(glyph), h("span", null, name), id === "tokens" && live.data?.tokensPending ? h("span.badge", { title: "tokens.json was edited" }, "!") : null)));
  morph(shell.nav, nav);

  app.classList.toggle("stale", live.error !== null);
  const notices = h("div", null,
    live.error ? h("div.notice.c-bad", { role: "alert" }, icon("alert"), h("div", null, h("b", null, live.error.code === "server_unreachable" ? "Server unreachable" : "No live data"), h("div.small", null, live.error.message, live.data ? ` You are seeing data from ${time(live.at)}.` : ""))) : null,
    live.data?.storageProblem ? h("div.notice.c-bad", null, icon("alert"), h("div", null, h("b", null, "The server cannot save its data"), h("div.small.wrap", null, `History, blocks and pauses are lost when it restarts. ${live.data.storageProblem}`))) : null);
  if (notices.children.length) { notices.className = "form"; notices.append(h("span")); }
  morph(shell.alerts, notices);
  shell.foot.textContent = live.data ? live.data.httpDomain : "";

  if (!page || page.el || !live.data) return;
  const next = h("div.page", null, page.render());
  morph(shell.main.firstElementChild, next);
}

async function tick() {
  const p = page;
  if (!p?.tick) return;
  try {
    await p.tick(p.ticks++);
  } catch (err) {
    fail(err);
  }
  if (p === page) refresh();
}

function fail(err) {
  if (!(err instanceof ApiError)) throw err;
  if (err.code !== "login_required") live.error = err;
}

async function poll() {
  clearTimeout(timer);
  if (!shell) return;
  try {
    const data = await api("overview");
    const prev = live.data;
    const sec = prev ? (data.now - prev.now) / 1000 : 0;
    // A restart sets the totals back to zero, so the two cannot be compared.
    if (prev && prev.startedAt === data.startedAt && sec > 0.5 && sec < 30) {
      live.rateIn = Math.max(0, data.totals.bytesIn - prev.totals.bytesIn) / sec;
      live.rateOut = Math.max(0, data.totals.bytesOut - prev.totals.bytesOut) / sec;
    }
    Object.assign(live, { data, at: Date.now(), error: null });
  } catch (err) {
    fail(err);
  }
  if (!shell) return;
  refresh();
  if (!live.error) await tick();
  clearTimeout(timer);
  if (!document.hidden && shell) timer = setTimeout(poll, POLL_MS);
}

document.addEventListener("visibilitychange", () => { if (!document.hidden && shell) poll(); });
addEventListener("hashchange", () => { if (shell) open(); });
addEventListener("uptunnel:login", () => { if (shell) login("Your session ended. Log in again."); });

function login(message) {
  clearTimeout(timer);
  shell = page = current = null;
  live.data = live.error = null;
  document.querySelectorAll("dialog").forEach((d) => d.remove());
  document.title = "Log in · uptunnel";
  const password = h("input", { id: "password", type: "password", autocomplete: "current-password", required: true, autofocus: true });
  const error = h("p.error", { role: "alert" }, message ?? "");
  const button = h("button.btn.primary", { type: "submit" }, "Log in");
  let countdown;
  const wait = (sec) => {
    clearInterval(countdown);
    button.disabled = true;
    const show = () => {
      if (sec <= 0) { clearInterval(countdown); button.disabled = false; error.textContent = ""; return; }
      error.textContent = `Too many wrong passwords. Try again in ${duration(sec-- * 1000)}.`;
    };
    show();
    countdown = setInterval(show, 1000);
  };
  app.replaceChildren(h("main.login", null, h("form.card", { onsubmit: async (e) => {
    e.preventDefault();
    let pause = 0;
    await busy(button, async () => {
      try {
        await api("login", { password: password.value });
        start();
      } catch (err) {
        password.select();
        if (err.code === "too_many_attempts") pause = err.body.retryAfterSec;
        throw err;
      }
    }, error);
    if (pause) wait(pause);
  } },
    logo(), h("div", null, h("h1", null, "Welcome back"), h("p.muted", null, "Log in to manage your tunnels.")),
    h("div.field", null, h("label", { for: "password" }, "Password"), password), error, button)));
  password.focus();
}

function start() {
  buildShell();
  open();
  poll();
}

api("session").then(({ loggedIn }) => (loggedIn ? start() : login()), (err) => login(err.message));
