/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { spawn } from "node:child_process";
import { statSync } from "node:fs";
import { isIP, type AddressInfo } from "node:net";
import { win32 } from "node:path";

export function consoleBrowserUrl(address: Pick<AddressInfo, "address" | "port"> | string | null): string | undefined {
  if (!address || typeof address === "string") return;
  const { port } = address;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return;
  let host = address.address;
  const family = isIP(host);
  // Browsers do not support IPv6 zone identifiers in HTTP URLs.
  if (!family || host.includes("%")) return;
  if (host === "0.0.0.0") host = "127.0.0.1";
  if (host === "::") host = "::1";
  if (family === 6) host = `[${host}]`;
  return `http://${host}:${port}/`;
}

type Launch = (command: string, args: string[], env: NodeJS.ProcessEnv) => Promise<boolean>;

const launchBrowser: Launch = (command, args, env) => new Promise(resolve => {
  const child = spawn(command, args, { env, stdio: "ignore", windowsHide: true });
  child.once("error", () => resolve(false));
  child.once("exit", code => resolve(code === 0));
  child.unref();
});

interface BrowserOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  launch?: Launch;
  hasMacDesktop?: () => boolean;
}

function hasMacDesktop() {
  const consoleUid = statSync("/dev/console").uid;
  return consoleUid > 0 && consoleUid === process.getuid?.();
}

// A background desktop app may have no SESSIONNAME or TTY. Check the actual window
// station and session in the Windows helper before dispatching the URL to its handler.
const windowsOpen = [
  "if (-not [Environment]::UserInteractive -or [Diagnostics.Process]::GetCurrentProcess().SessionId -eq 0) { exit 1 }",
  "Start-Process -ErrorAction Stop -FilePath $env:WHALELIFE_CONSOLE_URL",
].join("\n");

/** Best-effort desktop action. The host can continue serving while the OS handles it. */
export async function openConsoleBrowser(url: string, options: BrowserOptions = {}): Promise<boolean> {
  try {
    const { platform = process.platform, env = process.env, launch = launchBrowser } = options;
    if (env.NODE_TEST_CONTEXT || (env.CI && !/^(0|false)$/i.test(env.CI)) ||
        env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY) return false;
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" || parsed.username || parsed.password || parsed.pathname !== "/" ||
        parsed.search || parsed.hash || !isIP(parsed.hostname.replace(/^\[|\]$/g, ""))) return false;
    if (platform === "win32") {
      if (env.SESSIONNAME?.toLowerCase() === "services") return false;
      const powershell = win32.join(env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      return await launch(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", windowsOpen], {
        ...env, WHALELIFE_CONSOLE_URL: parsed.href,
      });
    }
    if (platform === "darwin" && (options.hasMacDesktop ?? hasMacDesktop)())
      return await launch("/usr/bin/open", [parsed.href], env);
    if (platform === "linux" && (env.DISPLAY || env.WAYLAND_DISPLAY))
      return await launch("xdg-open", [parsed.href], env);
    return false;
  } catch {
    return false;
  }
}
