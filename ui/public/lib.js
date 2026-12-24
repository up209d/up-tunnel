// Small helpers: building DOM, updating it in place, formatting, talking to the UI server.
//
// Names, paths and browsers all come from outside, so text only ever enters the page as
// text nodes and attributes. Nothing here, or anywhere else in the UI, uses innerHTML.

const ICONS = {
  overview: "M4 13h6V4H4zM14 20h6v-9h-6zM4 20h6v-3H4zM14 7h6V4h-6z",
  devices: "M5 5h14v10H5zM2.5 19h19M9 15v4M15 15v4",
  tunnels: "M4 19v-4a8 8 0 0 1 16 0v4M8.5 19v-3.5a3.5 3.5 0 0 1 7 0V19",
  visitors: "M9 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7zM2.5 20c.4-3.6 3-5.5 6.500-5.5s6.100 1.900 6.500 5.500M16 4.500a3.500 3.500 0 0 1 0 6.200M18 14.800c2 .7 3.200 2.500 3.500 5.200",
  activity: "M3 12h4l3-8 4 16 3-8h4",
  tokens: "M14.500 9.500a4.500 4.500 0 1 0-4.300 4.500L12 15.800h2v2h2v2h4v-3.500l-5.800-5.800zM8.500 8.500h.01",
  settings: "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19 12l2-1.500-2-3.500-2.400 1a7 7 0 0 0-1.800-1L14.500 4h-5l-.3 3a7 7 0 0 0-1.800 1L5 7 3 10.500 5 12l-2 1.500L5 17l2.400-1a7 7 0 0 0 1.800 1l.3 3h5l.3-3a7 7 0 0 0 1.800-1l2.400 1 2-3.500z",
  search: "M10.500 17a6.500 6.500 0 1 0 0-13 6.500 6.500 0 0 0 0 13zM15.500 15.500 20 20",
  sun: "M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM12 2.500v2M12 19.500v2M2.500 12h2M19.500 12h2M5.300 5.300l1.400 1.400M17.300 17.300l1.400 1.400M5.300 18.700l1.400-1.400M17.300 6.700l1.400-1.400",
  moon: "M20 14.500A8.500 8.500 0 0 1 9.500 4 8.500 8.500 0 1 0 20 14.500z",
  auto: "M4 5h16v11H4zM9 20h6M12 16v4",
  palette: "M12 3a9 9 0 1 0 0 18c1.500 0 2-1 1.600-2.200-.5-1.500.4-2.800 2-2.800H18a3 3 0 0 0 3-3c0-5.500-4-10-9-10zM7.500 12h.01M9.500 7.800h.01M14.500 7.500h.01",
  logout: "M14 4H5v16h9M10 12h11M17.500 8.500 21 12l-3.500 3.500",
  check: "M5 12.500 10 17.500 19.500 7",
  pause: "M8.500 5v14M15.500 5v14",
  play: "M7 4.500v15l12-7.500z",
  block: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM5.700 5.700l12.600 12.600",
  off: "M6 12h12",
  refresh: "M20 11a8 8 0 0 0-14.500-3.500L4 9M4 4v5h5M4 13a8 8 0 0 0 14.500 3.500L20 15M20 20v-5h-5",
  copy: "M9 9h11v11H9zM5 15H4V4h11v1",
  alert: "M12 3.500 2.500 20h19zM12 10v4.500M12 17.300h.01",
  bell: "M6 16V10.500a6 6 0 0 1 12 0V16l1.500 2h-15zM10 21h4",
  plus: "M12 5v14M5 12h14",
  trash: "M4 7h16M9 7V4h6v3M6.500 7l1 13h9l1-13",
  edit: "M4 20h4L19.500 8.500l-4-4L4 16zM13.500 6.500l4 4",
  down: "M12 4v14M6 12.500l6 6 6-6",
  up: "M12 20V6M6 11.500l6-6 6 6",
  back: "M19 12H5M11 6l-6 6 6 6",
  server: "M4 4h16v7H4zM4 14h16v6H4zM8 7.500h.01M8 17h.01",
  logo: "M5 18v-3a7 7 0 0 1 14 0v3M9 18v-2.500a3 3 0 0 1 6 0V18",
  table: "M4 5h16v14H4zM4 10h16M10 10v9",
};

const SVG = "http://www.w3.org/2000/svg";

/** h("div.card", { onclick, data: … }, child, [children], null) */
export function h(spec, props, ...children) {
  const [tag, ...classes] = spec.split(".");
  const el = document.createElement(tag || "div");
  if (classes.length) el.className = classes.join(" ");
  return fill(el, props, children);
}

export function s(spec, props, ...children) {
  const [tag, ...classes] = spec.split(".");
  const el = document.createElementNS(SVG, tag);
  if (classes.length) el.setAttribute("class", classes.join(" "));
  return fill(el, props, children);
}

function fill(el, props, children) {
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith("on")) listen(el, k.slice(2), v);
    else if (k === "value") el.value = v;
    else if (k === "checked") el.checked = true;
    else if (k === "class") el.setAttribute("class", `${el.getAttribute("class") ?? ""} ${v}`.trim());
    else if (k === "width%") el.style.width = `${v}%`;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat(3)) if (c !== null && c !== undefined && c !== false) el.append(c);
  return el;
}

// Handlers live on the element rather than in closures, so morph() can hand an existing
// element the new render's handlers.
function listen(el, type, fn) {
  el._on ??= {};
  if (!(type in el._on)) el.addEventListener(type, (e) => el._on[type]?.(e));
  el._on[type] = fn;
}

export function icon(name) {
  return s("svg.i", { viewBox: "0 0 24 24", "aria-hidden": "true" }, s("path", { d: ICONS[name] }));
}

/** Makes `from` look like `to` while keeping its nodes, so focus, hover and scroll survive a refresh. */
export function morph(from, to) {
  if (from.nodeType !== to.nodeType || from.nodeName !== to.nodeName || from.dataset?.key !== to.dataset?.key) {
    from.replaceWith(to);
    return;
  }
  // A chart or an input looks after itself; `to` is only a stand-in for it. See keep().
  if (from.dataset?.keep !== undefined && to.dataset?.keep !== undefined) return;
  if (from.nodeType === Node.TEXT_NODE) {
    if (from.data !== to.data) from.data = to.data;
    return;
  }
  for (const { name } of [...from.attributes]) if (!to.hasAttribute(name)) from.removeAttribute(name);
  for (const { name, value } of [...to.attributes]) {
    if (from.getAttribute(name) === value) continue;
    // The content security policy forbids writing the attribute, but not the property.
    if (name === "style") from.style.cssText = value;
    else from.setAttribute(name, value);
  }
  for (const type of new Set([...Object.keys(from._on ?? {}), ...Object.keys(to._on ?? {})])) {
    if (to._on?.[type]) listen(from, type, to._on[type]);
    else from._on[type] = null;
  }
  if (to._count !== undefined) {
    countTo(from, to._count, to._format);
    return;
  }
  const keyed = new Map();
  for (const c of from.children) if (c.dataset?.key) keyed.set(c.dataset.key, c);
  let at = from.firstChild;
  for (const want of [...to.childNodes]) {
    const match = want.dataset?.key ? keyed.get(want.dataset.key) : null;
    if (match && match !== at) from.insertBefore(match, at);
    const have = match ?? at;
    if (!have || (!match && have.dataset?.key)) {
      from.insertBefore(want, at);
      continue;
    }
    at = have.nextSibling;
    morph(have, want);
  }
  while (at) {
    const next = at.nextSibling;
    at.remove();
    at = next;
  }
}

/**
 * For an element that lives across renders. Putting the real one in the new tree would take
 * it out of the page, and with it the focus, so an empty copy marks its place instead.
 */
export const keep = (el) => (el.isConnected ? el.cloneNode(false) : el);

const still = matchMedia("(prefers-reduced-motion: reduce)");

/** A number that rolls to its next value instead of jumping. */
export function counter(value, format = String) {
  const el = h("span.num", null, format(value));
  el._count = value;
  el._format = format;
  return el;
}

function countTo(el, target, format) {
  const from = el._count ?? target;
  el._count = target;
  el._format = format;
  cancelAnimationFrame(el._frame);
  if (from === target || still.matches || document.hidden) {
    el.textContent = format(target);
    return;
  }
  const whole = Number.isInteger(from) && Number.isInteger(target);
  const start = performance.now();
  const step = (now) => {
    const t = Math.min(1, (now - start) / 600);
    const v = from + (target - from) * (1 - (1 - t) ** 3);
    el.textContent = format(whole ? Math.round(v) : v);
    if (t < 1) el._frame = requestAnimationFrame(step);
  };
  el._frame = requestAnimationFrame(step);
}

// ---- formatting ----------------------------------------------------------------

export function bytes(n) {
  if (n < 1000) return `${Math.round(n)} B`;
  const units = ["kB", "MB", "GB", "TB"];
  let i = -1;
  do { n /= 1000; i++; } while (n >= 999.5 && i < units.length - 1);
  return `${n < 10 ? n.toFixed(1) : Math.round(n)} ${units[i]}`;
}
export const rate = (n) => `${bytes(n)}/s`;
export const number = (n) => Math.round(n).toLocaleString("en");

export function duration(ms) {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  const hours = Math.floor(min / 60);
  if (hours < 24) return `${hours}h ${min % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}
export const millis = (ms) => (ms < 1000 ? `${Math.round(ms)} ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)}s` : duration(ms));

const clock = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
const clockSec = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
const day = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short" });
export const time = (t) => clock.format(t);
export function when(t) {
  return new Date(t).toDateString() === new Date().toDateString() ? clockSec.format(t) : `${day.format(t)}, ${clock.format(t)}`;
}
export const dayOf = (t) => day.format(t);
export const percent = (x) => (x === null ? "–" : x === 1 ? "100%" : `${(Math.floor(x * 1000) / 10).toFixed(1)}%`);

const REASONS = {
  agent_stopped: "The agent was stopped",
  connection_lost: "The connection was lost",
  heartbeat_lost: "It stopped answering",
  replaced: "Replaced by a newer session",
  reconnect_requested: "Reconnect requested here",
  blocked: "Blocked here",
  token_revoked: "Its token was revoked or replaced",
  token_changed: "Its token limits changed",
  server_stopped: "The server restarted",
};
export const reason = (r) => REASONS[r] ?? "Unknown";

// ---- talking to the server ---------------------------------------------------------

export class ApiError extends Error {
  constructor(status, body) {
    super(body?.message ?? "Something went wrong.");
    this.status = status;
    this.code = body?.error ?? "unknown";
    this.body = body;
  }
}

export async function api(path, body) {
  let res;
  try {
    res = await fetch(`/api/${path}`, body === undefined ? undefined : {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, { error: "ui_unreachable", message: "This page cannot reach the UI. Check your connection." });
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const err = new ApiError(res.status, data);
    if (err.code === "login_required") dispatchEvent(new Event("uptunnel:login"));
    throw err;
  }
  return data;
}

// ---- toasts, dialogs, copy ------------------------------------------------------------

export function toast(message, kind = "good") {
  const el = h(`div.toast.c-${kind}`, null, icon(kind === "good" ? "check" : "alert"), h("span.wrap", null, message));
  const area = document.getElementById("toasts");
  area.append(el);
  // Re-opened each time so it lands above any dialog that opened since.
  if (area.showPopover) {
    if (area.matches(":popover-open")) area.hidePopover();
    area.showPopover();
  }
  setTimeout(() => el.remove(), kind === "good" ? 3500 : 8000);
}

export async function copy(text, what = "Copied") {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // Plain http on another machine has no clipboard API.
    const area = h("textarea", { "aria-hidden": "true" }, text);
    (document.querySelector("dialog[open]") ?? document.body).append(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    if (!ok) return toast("Your browser did not allow copying. Select the text instead.", "bad");
  }
  toast(what);
}

export const copyButton = (text, label) =>
  h("button.copy", { type: "button", "aria-label": label, title: label, onclick: () => copy(text) }, icon("copy"));

/** Opens a dialog. `build(close)` returns its contents; the promise gives what close() was given. */
export function dialog(build, { sticky = false, className = "" } = {}) {
  return new Promise((resolve) => {
    let result;
    const el = h(`dialog${className && `.${className}`}`, {
      onclose: () => { el.remove(); resolve(result); },
      oncancel: (e) => { if (sticky) e.preventDefault(); },
      onclick: (e) => { if (e.target === el && !sticky) el.close(); },
    });
    el.append(build((value) => { result = value; el.close(); }));
    const title = el.querySelector("h2");
    if (title) { title.id = "dialog-title"; el.setAttribute("aria-labelledby", "dialog-title"); }
    document.body.append(el);
    el.showModal();
  });
}

/** Runs `job` with the button showing it is busy; errors land in `error` or a toast. */
export async function busy(button, job, error) {
  button.classList.add("busy");
  button.disabled = true;
  if (error) error.textContent = "";
  try {
    return await job();
  } catch (err) {
    if (error) error.textContent = err.message;
    else toast(err.message, "bad");
  } finally {
    button.classList.remove("busy");
    button.disabled = false;
  }
}

/** Asks first. `run` does the work, so a failure is shown while the question is still open. */
export function confirm({ title, text, affected, yes, danger, run }) {
  return dialog((close) => {
    const error = h("p.error", { role: "alert" });
    return h("div.body", null,
      h("h2", null, title),
      [text].flat().filter(Boolean).map((t) => h("p.muted", null, t)),
      affected?.length ? h("div.affected", null, affected.map((a) => h("span.tag", null, a))) : null,
      error,
      h("div.acts", null,
        h("button.btn", { type: "button", onclick: () => close(false) }, "Cancel"),
        h(`button.btn.${danger ? "danger" : "primary"}`, {
          type: "button",
          onclick: (e) => busy(e.currentTarget, async () => { await run(); close(true); }, error),
        }, yes)));
  });
}

/** After an action: say so, and warn when it will not survive a restart. */
export function done(res, message) {
  if (res?.saved === false) toast(`${message}, but it could not be saved to disk and will be lost on restart.`, "warn");
  else toast(message);
}
