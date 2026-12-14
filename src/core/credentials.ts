/**
 * Credential storage: one DPAPI blob per bank.
 *
 * The bank password never touches the disk in clear text. Each provider's JSON blob is encrypted
 * with Windows DPAPI (`ProtectedData`, scope `CurrentUser`) through PowerShell, and only that
 * base64 blob is written to `credentials-<provider>.bin`. The plaintext reaches PowerShell through
 * an environment variable of the child process, never through its argv, which every process can
 * read.
 *
 * An older installation has a single `credentials.bin`. It is still read as Santander's credential
 * until `credentials-santander.bin` exists, and the next save writes the new file without deleting
 * the old one. Because every bank has its own file, a blob that cannot be decrypted (a different
 * Windows user, a corrupt file) only affects that bank.
 *
 * Nothing here logs the blob, returns it, or exposes it to the property inspector.
 */

import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import { credentialsFile, credentialsFileFor, ensureDataDir } from "./paths.js";
import type { Credentials, ProviderId } from "./types.js";

/** The provider the single legacy blob belongs to. */
const LEGACY_PROVIDER_ID: ProviderId = "santander";

const ENV_PLAINTEXT = "SANTANDER_CREDS_PLAINTEXT";
const ENV_BLOB = "SANTANDER_CREDS_BLOB";

// `Add-Type -AssemblyName System.Security` is required for DPAPI on Windows PowerShell 5.1, and
// `$ErrorActionPreference = 'Stop'` makes a failure a non-zero exit instead of a silent no-op.
const PROTECT_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "Add-Type -AssemblyName System.Security",
  `$plain = [Environment]::GetEnvironmentVariable('${ENV_PLAINTEXT}','Process')`,
  "$bytes = [System.Text.Encoding]::UTF8.GetBytes($plain)",
  "$scope = [System.Security.Cryptography.DataProtectionScope]::CurrentUser",
  "$protected = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $null, $scope)",
  "[Console]::Out.Write([Convert]::ToBase64String($protected))",
].join("; ");

const UNPROTECT_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "Add-Type -AssemblyName System.Security",
  `$blob = [Environment]::GetEnvironmentVariable('${ENV_BLOB}','Process')`,
  "$encrypted = [Convert]::FromBase64String($blob)",
  "$scope = [System.Security.Cryptography.DataProtectionScope]::CurrentUser",
  "$bytes = [System.Security.Cryptography.ProtectedData]::Unprotect($encrypted, $null, $scope)",
  "[Console]::Out.Write([System.Text.Encoding]::UTF8.GetString($bytes))",
].join("; ");

interface PowerShellResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runPowerShell(script: string, extraEnv: Record<string, string>): Promise<PowerShellResult> {
  return new Promise((resolve, reject) => {
    const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
      env: { ...process.env, ...extraEnv },
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function isWindows(): boolean {
  return process.platform === "win32";
}

function isCredentials(value: unknown): value is Credentials {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    typeof record.dni === "string" && typeof record.usuario === "string" && typeof record.clave === "string"
  );
}

/**
 * The files `provider` may live in, most specific first: its own blob, then the single legacy blob
 * for Santander, and only while its own file is missing. A cleared provider file is empty but exists,
 * so clearing never falls back to an older blob.
 */
function candidateFiles(provider: ProviderId): string[] {
  const files = [credentialsFileFor(provider)];
  if (provider === LEGACY_PROVIDER_ID) {
    files.push(credentialsFile);
  }
  return files;
}

/** The stored blob for `provider`, or `null` when no file exists or the file cannot be read. */
async function readBlob(provider: ProviderId): Promise<string | null> {
  for (const file of candidateFiles(provider)) {
    try {
      return (await fs.readFile(file, "utf8")).trim();
    } catch {
      // Missing or unreadable: try the next candidate, if this provider has one.
    }
  }
  return null;
}

/** The file that currently holds `provider`'s blob, or `null` when there is none. */
async function existingBlobFile(provider: ProviderId): Promise<string | null> {
  for (const file of candidateFiles(provider)) {
    try {
      await fs.stat(file);
      return file;
    } catch {
      // Missing: try the next candidate, if this provider has one.
    }
  }
  return null;
}

/** Encrypts and stores one bank's credentials. Throws a short Spanish message on failure. */
export async function saveCredentials(provider: ProviderId, credentials: Credentials): Promise<void> {
  if (!isWindows()) {
    throw new Error("Las credenciales cifradas solo están disponibles en Windows.");
  }

  const result = await runPowerShell(PROTECT_SCRIPT, {
    [ENV_PLAINTEXT]: JSON.stringify(credentials),
  });
  const blob = result.stdout.trim();
  if (result.code !== 0 || blob.length === 0) {
    throw new Error("No se pudo cifrar la credencial con DPAPI.");
  }

  await ensureDataDir();
  await fs.writeFile(credentialsFileFor(provider), blob, "utf8");
}

/** Decrypts one bank's stored credentials; `null` when they are missing or cannot be decrypted. */
export async function loadCredentials(provider: ProviderId): Promise<Credentials | null> {
  if (!isWindows()) {
    return null;
  }

  const blob = await readBlob(provider);
  if (blob === null || blob.length === 0) {
    return null;
  }

  let result: PowerShellResult;
  try {
    result = await runPowerShell(UNPROTECT_SCRIPT, { [ENV_BLOB]: blob });
  } catch {
    return null;
  }
  if (result.code !== 0 || result.stdout.trim().length === 0) {
    return null;
  }

  try {
    const parsed: unknown = JSON.parse(result.stdout);
    return isCredentials(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Cheap check for the property inspector: no decryption needed. */
export async function hasCredentials(provider: ProviderId): Promise<boolean> {
  const file = await existingBlobFile(provider);
  if (file === null) {
    return false;
  }
  try {
    const stats = await fs.stat(file);
    return stats.size > 0;
  } catch {
    return false;
  }
}

/**
 * Removes one bank's credential by emptying its own file (an empty blob is treated as "no
 * credentials" by {@see loadCredentials}). Another bank's file is never touched, and an empty
 * Santander file means the legacy blob is no longer read.
 */
export async function clearCredentials(provider: ProviderId): Promise<void> {
  await ensureDataDir();
  await fs.writeFile(credentialsFileFor(provider), "", "utf8");
}
