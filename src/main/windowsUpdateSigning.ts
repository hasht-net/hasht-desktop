import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { parseUpdateInfo } from "electron-updater/out/providers/Provider";

const execFileAsync = promisify(execFile);

export function readWindowsPublishers(config: string): string[] {
  const { publisherName } = parseUpdateInfo(readFileSync(config, "utf8"), "app-update.yml", pathToFileURL(config)) as {
    publisherName?: unknown;
  };
  const names = Array.isArray(publisherName) ? publisherName : [publisherName];
  if (!names.length || names.some((name) => typeof name !== "string" || !/^\w+=.+/.test(name))) {
    throw new Error("No trusted Windows publisher subject in app-update.yml");
  }
  return names;
}

export async function verifyWindowsInstaller(publishers: string[], file: string): Promise<void> {
  if (!process.env.SystemRoot) throw new Error("Cannot locate Windows Authenticode verifier");
  const powershell = join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const { stdout } = await execFileAsync(powershell, [
    "-NoProfile", "-NonInteractive", "-Command",
    "[Console]::OutputEncoding = [Text.Encoding]::UTF8; " +
    "$ErrorActionPreference = 'Stop'; " +
    "$s = Get-AuthenticodeSignature -LiteralPath $env:HASHT_UPDATE_FILE; " +
    "if ($s.Status -ne 'Valid') { exit 1 }; $s.SignerCertificate.Subject",
  ], {
    env: { ...process.env, HASHT_UPDATE_FILE: resolve(file) },
    timeout: 20_000,
    windowsHide: true,
  });
  if (!publishers.includes(stdout.trim())) throw new Error("Windows update is not signed by the Hasht publisher");
}
