import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  STATE_DIR,
  WORKSPACE_DIR,
  INTERNAL_PORT,
  GATEWAY_TOKEN,
  GATEWAY_TARGET,
  isConfigured,
  configPath,
} from "./config.js";
import { ensurePersistentLinks, runCmd, sleep, deepSet, redactSecrets, replaceFile } from "./utils.js";
import { migrationAction, snapshotState, SNAPSHOT_DIR } from "./upgrade.js";

let proc: ChildProcess | null = null;
let starting: Promise<void> | null = null;
// Set true only while stop()/restart() is intentionally tearing the gateway
// down, so the crash watchdog doesn't fight a deliberate shutdown.
let stopping = false;
let restartTimer: ReturnType<typeof setTimeout> | null = null;
let consecutiveCrashes = 0;

export function isRunning(): boolean {
  return proc !== null && proc.exitCode === null;
}

// Auto-restart the gateway after an unexpected exit, with exponential backoff.
// Without this, a crash leaves the bot silently down (Telegram polling stops)
// until the next proxied HTTP request happens to call ensure().
function scheduleRestart(): void {
  if (restartTimer || starting || stopping) return;
  consecutiveCrashes++;
  const delay = Math.min(30_000, 1000 * 2 ** Math.min(consecutiveCrashes - 1, 5));
  console.warn(
    `[gateway] unexpected exit — auto-restart in ${delay}ms (crash #${consecutiveCrashes})`,
  );
  restartTimer = setTimeout(() => {
    restartTimer = null;
    if (isRunning() || stopping || !isConfigured()) return;
    // Route through ensure() so a concurrent proxied-request start is deduped
    // via the shared `starting` promise instead of double-spawning.
    ensure().catch((err) => console.error("[gateway] auto-restart failed:", err));
  }, delay);
}

async function waitReady(self: ChildProcess, timeoutMs = 20_000): Promise<boolean> {
  const start = Date.now();
  while (proc === self && Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${GATEWAY_TARGET}/`, { method: "GET" });
      // A 4xx (e.g. 401 auth-required) still means the listener is up and
      // routing. Only a missing response or 5xx means "not ready yet".
      if (res.status > 0 && res.status < 500) return true;
    } catch {}
    await sleep(300);
  }
  return false;
}

async function ensureConfig(): Promise<void> {
  // Read the existing config up front so every SnapClaw-required setting can be
  // applied in ONE in-memory read-modify-write below, then written once. This
  // used to be ~15 separate `openclaw config set` subprocesses on every boot —
  // each a full CLI cold-start, which is slow on Railway's constrained CPU.
  // Bail (don't write) if the config is unreadable so we never clobber it.
  let cfg: Record<string, unknown>;
  try {
    cfg = JSON.parse(fs.readFileSync(configPath(), "utf8")) as Record<string, unknown>;
  } catch (err) {
    console.warn(
      `[gateway] ensureConfig: config unreadable, skipping (${(err as Error).message})`,
    );
    return;
  }

  // Collect all known origins for the Control UI
  const origins = new Set(["http://localhost:3000"]);
  for (const envVar of [
    "RAILWAY_PUBLIC_DOMAIN",
    "RAILWAY_PRIVATE_DOMAIN",
    "RAILWAY_STATIC_URL",
    "PUBLIC_DOMAIN",
  ]) {
    const val = process.env[envVar]?.trim();
    if (val) {
      // Handle both "domain.com" and "https://domain.com" formats
      origins.add(val.startsWith("http") ? val : `https://${val}`);
    }
  }

  // Enable browser plugin with Playwright's bundled Chromium.
  // Scan PLAYWRIGHT_BROWSERS_PATH for the installed Chromium directory.
  // Playwright >=1.5x ships full chrome under chromium-<rev>/chrome-linux64/,
  // older revs use chrome-linux/, and a parallel headless-shell distribution
  // lives under chromium_headless_shell-<rev>/. Try in that order.
  const browsersDir = process.env.PLAYWRIGHT_BROWSERS_PATH || "/home/node/.cache/ms-playwright";
  let chromiumPath: string | undefined;
  let chromiumScanLog: string;
  try {
    const entries = fs.readdirSync(browsersDir);
    const chromiumDirs = entries.filter((d) => d.startsWith("chromium-") || d.startsWith("chromium_headless_shell-"));
    chromiumScanLog = `${browsersDir} entries=${JSON.stringify(entries)}`;
    for (const dir of chromiumDirs) {
      for (const [sub, bin] of [
        ["chrome-linux64", "chrome"],
        ["chrome-linux", "chrome"],
        ["chrome-linux", "headless_shell"],
      ] as const) {
        const candidate = `${browsersDir}/${dir}/${sub}/${bin}`;
        if (fs.existsSync(candidate)) { chromiumPath = candidate; break; }
      }
      if (chromiumPath) break;
    }
  } catch (err) {
    chromiumScanLog = `${browsersDir} readdir failed: ${(err as Error).message}`;
  }
  console.log(`[gateway] chromium scan: ${chromiumScanLog}`);
  if (chromiumPath) {
    // Verify the binary is actually executable. If --version exits non-zero,
    // the launch will fail later with no explanation; surface it now.
    const probe = spawnSync(chromiumPath, ["--version", "--no-sandbox"], {
      timeout: 10_000, stdio: ["ignore", "pipe", "pipe"],
    });
    if (probe.status === 0) {
      console.log(`[gateway] chromium ok: ${chromiumPath} (${probe.stdout.toString().trim()})`);
    } else {
      console.error(
        `[gateway] chromium probe FAILED: ${chromiumPath} status=${probe.status} signal=${probe.signal}\n` +
        `  stderr: ${probe.stderr.toString().trim()}\n` +
        `  stdout: ${probe.stdout.toString().trim()}`,
      );
    }
  } else {
    console.error(`[gateway] no Chromium binary found under ${browsersDir} — browser tool will fail`);
  }

  const browserConfig: Record<string, unknown> = {
    enabled: true,
    headless: true,
    noSandbox: true,
    defaultProfile: "openclaw",
    snapshotDefaults: { mode: "efficient" },
    extraArgs: [
      "--disable-dev-shm-usage",
      "--disable-gpu",
      "--disable-setuid-sandbox",
      "--no-zygote",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
    ],
  };
  if (chromiumPath) browserConfig.executablePath = chromiumPath;

  // --- Apply every SnapClaw-required setting in one in-memory pass ---
  // The comments explain *why* each value is forced; the values themselves are
  // the canonical JSON types OpenClaw expects (booleans/arrays/objects), which
  // also fixes a latent inconsistency where some of these were previously set
  // as the bare string "true" via a non-`--json` `config set`.

  deepSet(cfg, "gateway.mode", "local");
  deepSet(cfg, "agents.defaults.workspace", WORKSPACE_DIR);
  deepSet(cfg, "gateway.controlUi.allowedOrigins", [...origins]);
  deepSet(cfg, "browser", browserConfig);

  // Use the `full` profile: unrestricted tool access. SnapClaw is a
  // single-operator personal agent, and the narrower profiles (coding,
  // messaging) each omit tools we need (coding lacks browser+message;
  // messaging lacks fs+runtime). Clear `allow` AND `alsoAllow` so leftover
  // values from prior configs don't override the profile — `tools.allow`
  // replaces the profile's list entirely (per OpenClaw docs), so a
  // lingering `["browser"]` would silently strip fs/exec/message tools.
  deepSet(cfg, "tools.profile", "full");
  deepSet(cfg, "tools.allow", []);
  deepSet(cfg, "tools.alsoAllow", []);

  // Trust loopback proxy so Railway-forwarded requests are treated as local.
  deepSet(cfg, "gateway.trustedProxies", ["127.0.0.1", "::1"]);

  // Sync gateway tokens.
  deepSet(cfg, "gateway.auth.mode", "token");
  deepSet(cfg, "gateway.auth.token", GATEWAY_TOKEN);
  deepSet(cfg, "gateway.remote.token", GATEWAY_TOKEN);

  // plugins.allow MUST stay empty. v0.9.2 set this to `["codex"]` to silence
  // a "plugins.allow is empty; non-bundled plugins may auto-load" warning,
  // but OpenClaw treats plugins.allow as an exclusive allowlist — setting it
  // to `["codex"]` blocked every bundled plugin including telegram, browser,
  // memory-core, etc. The bot stopped polling Telegram entirely, so messages
  // to the bot silently disappeared. Reset to [] on every boot so existing
  // deployments that picked up the bad config self-heal on the next restart.
  deepSet(cfg, "plugins.allow", []);

  // Disable Bonjour: Railway has no LAN to advertise to, and the bundled
  // Bonjour plugin (default-enabled in OpenClaw 2026.4.24+) crashes the
  // gateway with "CIAO ANNOUNCEMENT CANCELLED" unhandled rejections when
  // mDNS multicast fails. Must run on every boot, not just onboarding,
  // so existing deploys pick up the disable on upgrade.
  deepSet(cfg, "plugins.entries.bonjour.enabled", false);

  // The daytime agent's tool allowlist (ops/brain-access) strips Codex's native
  // hosted search, so its searches go through the managed `web_search` tool,
  // which needs a provider. "codex" is Codex Hosted Search: a bounded Codex
  // worker on the gateway using the existing ChatGPT sign-in, no API key, and
  // nothing for the sandbox user to read. Default only: a provider set by hand
  // (e.g. "brave" with BRAVE_API_KEY) is kept.
  const webSearch = (cfg.tools as { web?: { search?: { provider?: unknown } } } | undefined)?.web?.search;
  if (webSearch?.provider === undefined) {
    deepSet(cfg, "tools.web.search.provider", "codex");
  }

  const memory = cfg.memory as { search?: { provider?: unknown } | null } | undefined;
  if (memory?.search?.provider === undefined) {
    deepSet(cfg, "memory.search.provider", "none");
  }
  deepSet(cfg, "update.checkOnStart", false);

  // Clean up onboard boilerplate (previously done in applyPostSetupConfig).
  try {
    fs.unlinkSync(`${WORKSPACE_DIR}/BOOTSTRAP.md`);
  } catch {}

  try {
    replaceFile(configPath(), JSON.stringify(cfg, null, 2));
  } catch (err) {
    console.error(
      `[gateway] ensureConfig: failed to write config (${(err as Error).message})`,
    );
  }
}

function clearStaleBrowserLocks(): void {
  // OpenClaw stores Chromium user-data dirs at:
  //   $OPENCLAW_STATE_DIR/browser/<profile>/user-data/Singleton{Lock,Cookie,Socket}
  // On Railway every redeploy is a fresh container with a new PID space, but
  // the persistent volume keeps old Singleton* files pointing at PIDs that
  // no longer exist. Chromium then sits in retry/timeout limbo on first
  // launch. OpenClaw 2026.4.24 has stale-lock recovery, but it kicks in
  // only after the first attempt times out — past the agent's tool budget.
  // Clear them here so the first launch is clean.
  const browserRoot = `${STATE_DIR}/browser`;
  let cleared = 0;
  try {
    for (const profile of fs.readdirSync(browserRoot)) {
      const userDataDir = `${browserRoot}/${profile}/user-data`;
      for (const basename of ["SingletonLock", "SingletonCookie", "SingletonSocket"]) {
        const p = `${userDataDir}/${basename}`;
        try {
          fs.rmSync(p, { force: true });
          if (fs.existsSync(p) === false) cleared++;
        } catch {}
      }
    }
  } catch {
    // browserRoot doesn't exist yet (fresh deploy) — nothing to clear
    return;
  }
  if (cleared > 0) console.log(`[gateway] cleared ${cleared} stale Chromium Singleton lock(s)`);
}

const VERSION_MARKER = path.join(STATE_DIR, "openclaw-version");

// Returns false when the volume was migrated by a newer OpenClaw than the one
// installed: running the older doctor over newer state, or starting an older
// gateway on it, can damage it. The pre-migration snapshot is the way back
// (docs/UPGRADE-RECOVERY.md). Brain (/mcp, Obsidian Sync) does not need the
// gateway, so refusing here does not take Brain down.
async function migrateState(): Promise<boolean> {
  const v = await runCmd("openclaw", ["--version"], 10_000);
  const current = v.code === 0 ? v.output.trim() : "";
  let marker: string | null = null;
  try {
    marker = fs.readFileSync(VERSION_MARKER, "utf8");
  } catch {}
  const action = migrationAction(marker, current);
  if (action === "none") return true;
  if (action === "downgrade") {
    console.error(
      `[gateway] REFUSING TO START: the volume was migrated by ${marker?.trim()} but ${current} is installed. ` +
        `Restore the pre-migration snapshot from ${STATE_DIR}/${SNAPSHOT_DIR} or redeploy the newer OpenClaw (docs/UPGRADE-RECOVERY.md).`,
    );
    return false;
  }

  const snapshot = snapshotState(STATE_DIR, marker, current);
  console.log(
    snapshot
      ? `[gateway] pre-migration snapshot: ${snapshot}`
      : "[gateway] WARNING: no pre-migration snapshot; rolling back after this migration will not be possible",
  );
  console.log(`[gateway] ${current} — running state migration (doctor --fix)`);
  const r = await runCmd("openclaw", ["doctor", "--fix", "--non-interactive"], 300_000);
  if (r.code !== 0) {
    console.warn(`[gateway] doctor --fix exited ${r.code}:\n${redactSecrets(r.output)}`);
    return true;
  }
  try {
    fs.writeFileSync(VERSION_MARKER, current, "utf8");
  } catch {}
  console.log("[gateway] state migration complete");
  return true;
}

class VersionRefusedError extends Error {}

// Single guarded entry point: concurrent callers (a proxied request via
// ensure(), a restart(), the crash watchdog) all share one in-flight start
// instead of double-spawning the gateway.
export async function start(): Promise<void> {
  if (isRunning()) return;
  if (starting) return starting;
  let refused = false;
  starting = startInternal()
    .catch((err) => {
      refused = err instanceof VersionRefusedError;
      throw err;
    })
    .finally(() => {
      starting = null;
      // An exit during the start was ignored by scheduleRestart(): pick it up here.
      // A version refusal stays down, retrying cannot fix it.
      if (!proc && !stopping && !refused && isConfigured()) scheduleRestart();
    });
  return starting;
}

async function startInternal(): Promise<void> {
  if (isRunning()) return;
  if (!isConfigured()) throw new Error("Not configured");

  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.mkdirSync(WORKSPACE_DIR, { recursive: true });

  ensurePersistentLinks();
  clearStaleBrowserLocks();

  if (!(await migrateState())) {
    throw new VersionRefusedError("OpenClaw is older than the version that migrated this volume");
  }

  // Auto-fix config issues (e.g. plugin schema changes across openclaw versions)
  try {
    const cfg = JSON.parse(fs.readFileSync(configPath(), "utf8"));
    const plugins = cfg?.plugins?.entries;
    if (plugins) {
      let modified = false;
      // Fix memory-lancedb missing required 'embedding' property
      if (plugins["memory-lancedb"]) {
        const lancedb = plugins["memory-lancedb"] as Record<string, unknown>;
        const lancedbConfig = (lancedb.config ?? {}) as Record<string, unknown>;
        if (!lancedbConfig.embedding) {
          console.log("[gateway] removing memory-lancedb plugin (missing required embedding config)");
          delete plugins["memory-lancedb"];
          modified = true;
        }
      }
      if (modified) {
        replaceFile(configPath(), JSON.stringify(cfg, null, 2));
        console.log("[gateway] config repaired");
      }
    }
  } catch (err) {
    console.warn("[gateway] config auto-fix failed:", err);
  }
  await ensureConfig();

  proc = spawn(
    "openclaw",
    [
      "gateway",
      "run",
      "--force",
      "--bind",
      "loopback",
      "--port",
      String(INTERNAL_PORT),
      "--auth",
      "token",
    ],
    {
      stdio: "inherit",
      env: {
        ...process.env,
        OPENCLAW_STATE_DIR: STATE_DIR,
        OPENCLAW_WORKSPACE_DIR: WORKSPACE_DIR,
      },
    },
  );

  // Capture this spawn so a late exit event from an old process can't null out
  // a newer one that a fast restart has already put in place.
  const self = proc;
  proc.on("exit", (code, signal) => {
    console.log(`[gateway] exited code=${code} signal=${signal}`);
    if (proc === self) proc = null;
    if (stopping || !isConfigured()) return;
    scheduleRestart();
  });

  proc.on("error", (err) => {
    console.error(`[gateway] error: ${err}`);
    if (proc === self) proc = null;
  });

  const ready = await waitReady(self);
  if (ready) {
    consecutiveCrashes = 0; // healthy boot resets the backoff
  } else {
    console.warn("[gateway] did not become ready in time");
  }
}

export async function stop(): Promise<void> {
  // Mark intentional shutdown so the exit handler doesn't schedule a restart,
  // and cancel any restart the watchdog already queued.
  stopping = true;
  if (restartTimer) {
    clearTimeout(restartTimer);
    restartTimer = null;
  }
  if (!proc) {
    stopping = false;
    return;
  }
  const p = proc;
  const inFlight = starting;
  proc = null;
  p.kill("SIGTERM");
  // Wait for the gateway (and its Chrome children) to exit gracefully
  await new Promise<void>((resolve) => {
    const timeout = setTimeout(() => {
      p.kill("SIGKILL");
      resolve();
    }, 10_000);
    p.on("exit", () => {
      clearTimeout(timeout);
      resolve();
    });
  });
  // Killing a gateway that was still booting ends its start(); let that settle,
  // or the next start() would join it and report a dead gateway as started.
  await inFlight?.catch(() => {});
  stopping = false;
}

export async function restart(): Promise<void> {
  await stop();
  await start();
}

export async function ensure(): Promise<void> {
  if (isRunning()) return;
  if (!isConfigured()) return;
  return start();
}
