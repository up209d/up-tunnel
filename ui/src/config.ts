export interface UiConfig {
  host: string;
  port: number;
  password: string;
  /** Exact browser origins that may log in and act. */
  origins: string[];
  adminUrl: string;
  adminToken: string;
}

const MIN_PASSWORD = 12;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): UiConfig {
  const problems: string[] = [];

  const password = env.UI_PASSWORD ?? "";
  if (password.length < MIN_PASSWORD) {
    problems.push(`UI_PASSWORD must be at least ${MIN_PASSWORD} characters (it is ${password ? password.length : "not set"})`);
  }
  const adminToken = env.ADMIN_TOKEN ?? "";
  if (!adminToken) problems.push("ADMIN_TOKEN is not set; use the same value as in server/.env");

  const port = Number(env.UI_PORT || 8083);
  if (!Number.isInteger(port) || port < 0 || port > 65535) problems.push("UI_PORT must be a port number");

  const origins = (env.UI_ORIGIN || `http://localhost:${port}`).split(",").map((s) => s.trim()).filter(Boolean);
  for (const [i, raw] of origins.entries()) {
    try {
      const url = new URL(raw);
      if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error();
      // Browsers send no path and no trailing slash, so neither may matter here.
      origins[i] = url.origin;
    } catch {
      problems.push(`UI_ORIGIN has ${JSON.stringify(raw)}, which is not an address like https://tunnel-ui.example.com`);
    }
  }

  const adminUrl = (env.ADMIN_URL || "http://127.0.0.1:8082").replace(/\/+$/, "");
  if (!URL.canParse(adminUrl)) problems.push("ADMIN_URL is not a valid address");

  if (problems.length > 0) throw new Error(problems.join("; "));
  return { host: env.UI_HOST || "127.0.0.1", port, password, origins, adminUrl, adminToken };
}
