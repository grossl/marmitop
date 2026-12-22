// Installs the app for the current Windows user (FR-258, ADR-051): a copy in
// %LOCALAPPDATA%, a startup entry, a Start menu shortcut, and an uninstall entry.
// Everything is under HKCU and the user's folders, so no administrator rights.

import { spawn } from "node:child_process";
import { copyFileSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

import { APP_NAME, APP_VERSION } from "../app/constants";

const RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const UNINSTALL_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\MarmitopImpressora";
const RUN_VALUE = "MarmitopImpressora";

export function installedExe(dataDir: string): string {
  return join(dataDir, "app", "Marmitop-Impressora.exe");
}

export function isInstalledCopy(dataDir: string, execPath = process.execPath): boolean {
  return execPath.toLowerCase() === installedExe(dataDir).toLowerCase();
}

function shortcutPath(): string {
  return join(process.env.APPDATA ?? "", "Microsoft", "Windows", "Start Menu", "Programs", `${APP_NAME}.lnk`);
}

function reg(...args: string[]): boolean {
  return Bun.spawnSync(["reg", ...args], { stdout: "ignore", stderr: "ignore", windowsHide: true }).exitCode === 0;
}

export function startDetached(exe: string, args: string[] = []): void {
  spawn(exe, args, { detached: true, stdio: "ignore", windowsHide: true }).unref();
}

/** Copies this file into place and registers it. The caller stops a running copy first. */
export function install(dataDir: string): string {
  const exe = installedExe(dataDir);
  mkdirSync(dirname(exe), { recursive: true });
  const fresh = `${exe}.new`;
  copyFileSync(process.execPath, fresh);
  renameSync(fresh, exe);
  if (!reg("add", RUN_KEY, "/v", RUN_VALUE, "/t", "REG_SZ", "/d", `"${exe}" --background`, "/f")) {
    throw new Error("The startup entry was not saved.");
  }
  for (const [name, value] of [
    ["DisplayName", APP_NAME],
    ["DisplayVersion", APP_VERSION],
    ["Publisher", "Marmitop"],
    ["DisplayIcon", exe],
    ["UninstallString", `"${exe}" uninstall`],
  ] as const) {
    reg("add", UNINSTALL_KEY, "/v", name, "/t", "REG_SZ", "/d", value, "/f");
  }
  // Best effort: without the shortcut the app still starts with Windows.
  Bun.spawnSync(
    [
      "powershell",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "$s=(New-Object -ComObject WScript.Shell).CreateShortcut($env:MT_LNK);$s.TargetPath=$env:MT_EXE;$s.Save()",
    ],
    {
      env: { ...process.env, MT_LNK: shortcutPath(), MT_EXE: exe },
      stdout: "ignore",
      stderr: "ignore",
      windowsHide: true,
    },
  );
  return exe;
}

/** Removes the entries, then the app's folder once this process has ended. */
export function uninstall(dataDir: string): void {
  reg("delete", RUN_KEY, "/v", RUN_VALUE, "/f");
  reg("delete", UNINSTALL_KEY, "/f");
  rmSync(shortcutPath(), { force: true });
  // A running .exe cannot delete itself, so a hidden PowerShell does it after this process ends.
  // It is started by a second one: PowerShell does not run without a console (`detached`), and a
  // direct child ends with its parent. The folder goes through the environment, never as code.
  const remove =
    "1..10 | ForEach-Object { Start-Sleep 1; Remove-Item -LiteralPath $env:MT_DIR -Recurse -Force -ErrorAction SilentlyContinue }";
  Bun.spawnSync(
    [
      "powershell",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `Start-Process powershell -WindowStyle Hidden -WorkingDirectory $env:TEMP -ArgumentList '-NoProfile','-NonInteractive','-Command','${remove}'`,
    ],
    { env: { ...process.env, MT_DIR: dataDir }, stdout: "ignore", stderr: "ignore", windowsHide: true },
  );
}
