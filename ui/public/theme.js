// Loaded before the first paint, so the page never flashes the wrong colours.
(() => {
  const root = document.documentElement;
  const dark = matchMedia("(prefers-color-scheme: dark)");
  const read = (key, fallback) => {
    try { return localStorage.getItem(key) || fallback; } catch { return fallback; }
  };
  const write = (key, value) => {
    try { localStorage.setItem(key, value); } catch { /* private window: lasts until reload */ }
  };
  const state = { theme: read("uptunnel.theme", "aurora"), mode: read("uptunnel.mode", "auto") };
  const apply = () => {
    root.dataset.theme = state.theme;
    root.dataset.mode = state.mode === "auto" ? (dark.matches ? "dark" : "light") : state.mode;
    root.style.colorScheme = root.dataset.mode;
  };
  apply();
  dark.addEventListener("change", apply);
  window.uptunnelTheme = {
    // Add a theme: one line here, one block of colours in themes.css.
    themes: [["aurora", "Aurora"], ["ocean", "Ocean"], ["sunset", "Sunset"], ["forest", "Forest"], ["rose", "Rose"], ["mono", "Mono"]],
    get theme() { return state.theme; },
    get mode() { return state.mode; },
    set(change) {
      Object.assign(state, change);
      write("uptunnel.theme", state.theme);
      write("uptunnel.mode", state.mode);
      apply();
    },
  };
})();
