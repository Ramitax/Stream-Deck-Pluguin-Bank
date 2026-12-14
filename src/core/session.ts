/**
 * Reading a provider's cards from the tab already open in ego lite.
 *
 * The bank rejects reads made outside the browser. The borrowed JWT is valid and about 1.1 kB long,
 * and it answers 401 from Node with or without a browser User-Agent and Referer, while the very
 * same token answers 200 from `page.fetch()` inside the page. One `ego-browser` round therefore
 * borrows `sessionStorage.jwt` and does both reads with `page.fetch()`, on the page's origin and
 * with its cookies. The token never leaves the page: the round emits the mapped cards only.
 *
 * Nothing here knows which bank it is talking to: the login URL, the host, the in-page read and the
 * payload shapes all arrive as a `ProviderDefinition`. What stays is provider-agnostic plumbing:
 * spawning ego-browser, combining its output, reading the last JSON line and deciding whether a
 * token is still fresh.
 *
 * The round never navigates, never clicks, never logs in and never calls `finish()`. That space
 * belongs to the user, and finishing it is what silently emptied their browser once.
 */

import { spawn } from "node:child_process";
import { createReadStream } from "node:fs";
import os from "node:os";
import path from "node:path";

import { emptyCounts, parseReadPayload } from "./santander.js";
import type { ProviderDefinition, ReadResult } from "./types.js";
const PROBE_TIMEOUT_MS = 60_000;
/** Borrowing plus up to six sequential 15 s reads, with ego lite's startup on top. */
const READ_TIMEOUT_MS = 150_000;

export interface EgoRun {
  ok: boolean;
  notFound: boolean;
  code: number | null;
  stdout: string;
  stderr: string;
}

interface Candidate {
  command: string;
  /** A bare command name only resolves through PATH with a shell on Windows. */
  shell: boolean;
}

function egoCandidates(): Candidate[] {
  const candidates: Candidate[] = [];
  const fromEnv = process.env.EGO_BROWSER_EXE;
  if (fromEnv && fromEnv.length > 0) {
    candidates.push({ command: fromEnv, shell: false });
  }
  candidates.push({
    // The per-user ego lite install, resolved from this machine's profile: a literal path here
    // would ship somebody's Windows user name in the repository.
    command: path.join(os.homedir(), ".local", "share", "ego", "active_version_dir", "ego-browser.exe"),
    shell: false,
  });
  candidates.push({
    command: "C:\\Program Files\\Citro Labs\\ego lite\\Application\\Current\\ego-browser.exe",
    shell: false,
  });
  candidates.push({ command: "ego-browser", shell: true });
  return candidates;
}

function spawnOnce(candidate: Candidate, script: string | { file: string }, timeoutMs: number): Promise<EgoRun> {
  return new Promise((resolve) => {
    const child = spawn(candidate.command, ["nodejs"], {
      shell: candidate.shell,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let settled = false;

    const finish = (run: EgoRun): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(run);
    };

    const timer = setTimeout(() => {
      child.kill();
      finish({ ok: false, notFound: false, code: null, stdout, stderr: `${stderr}\ntimeout` });
    }, timeoutMs);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    // Writing to a binary that does not exist can emit EPIPE here; the "error" event reports it.
    child.stdin.on("error", () => undefined);
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });

    child.once("error", (error: NodeJS.ErrnoException) => {
      finish({
        ok: false,
        notFound: error.code === "ENOENT",
        code: null,
        stdout,
        stderr: `${stderr}\n${error.message}`,
      });
    });
    child.once("close", (code) => {
      finish({ ok: code === 0, notFound: false, code, stdout, stderr });
    });

    if (typeof script === "string") {
      child.stdin.end(script);
    } else {
      createReadStream(script.file).on("error", (error) => {
        finish({ ok: false, notFound: false, code: null, stdout, stderr: `${stderr}\n${error.message}` });
      }).pipe(child.stdin);
    }
  });
}

/**
 * Runs a script with `ego-browser nodejs`, trying the known binaries in order. `script` is either
 * the source (piped through stdin) or a file (redirected into stdin).
 */
export async function runEgo(
  script: string | { file: string },
  timeoutMs = PROBE_TIMEOUT_MS
): Promise<EgoRun> {
  let lastRun: EgoRun | null = null;
  for (const candidate of egoCandidates()) {
    const run = await spawnOnce(candidate, script, timeoutMs);
    if (run.notFound) {
      lastRun = run;
      continue;
    }
    return run;
  }
  return (
    lastRun ?? { ok: false, notFound: true, code: null, stdout: "", stderr: "ego-browser not found" }
  );
}

/**
 * Combined child output.
 *
 * ego-browser routes everything a script writes, including `console.log` and
 * `process.stdout.write`, to the CLI's stderr and leaves stdout empty. Reading only stdout silently
 * found no payload at all, so both streams are searched as one.
 */
export function runOutput(run: EgoRun): string {
  return `${run.stdout}
${run.stderr}`;
}

/** Last line that parses as a JSON object; the script below emits it as its final line. */
export function lastJsonLine(output: string): Record<string, unknown> | null {
  const lines = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index];
    if (!line.startsWith("{") || !line.endsWith("}")) {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Not JSON: keep looking further up.
    }
  }
  return null;
}

/**
 * Whether a JWT still has usable life. The bank hands out hours-long tokens, so a token read from a
 * tab that has been open since yesterday is a dead session that would waste a round trip.
 */
export function isTokenFresh(token: string, minimumRemainingMs = 120_000): boolean {
  const parts = token.split(".");
  if (parts.length !== 3) {
    // Not a JWT: let the server decide rather than guessing.
    return true;
  }
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as { exp?: number };
    if (typeof payload.exp !== "number") {
      return true;
    }
    return payload.exp * 1000 - Date.now() > minimumRemainingMs;
  } catch {
    return true;
  }
}

/**
 * Cards read from the provider's API inside the page. One round: find the bank tab, borrow its JWT
 * and, with the same token inside the same page, read the cards and their limits.
 */
export async function readCards(provider: ProviderDefinition): Promise<ReadResult> {
  return runRound(sessionScript(provider, true), READ_TIMEOUT_MS);
}

/**
 * Whether a fresh session of that provider is open in ego lite. Same round without the reads: the
 * property inspector asks this on open, and opening the inspector must not call the bank.
 */
export async function detectSession(provider: ProviderDefinition): Promise<boolean> {
  return (await runRound(sessionScript(provider, false), PROBE_TIMEOUT_MS)).reason === "ok";
}

async function runRound(script: string, timeoutMs: number): Promise<ReadResult> {
  const run = await runEgo(script, timeoutMs);
  const payload = run.ok ? lastJsonLine(runOutput(run)) : null;
  if (payload === null) {
    // Either ego lite could not be spawned, or the script died before emitting its line.
    return { reason: "ego-error", cards: [], counts: emptyCounts(), error: null };
  }
  return parseReadPayload(payload);
}

/**
 * The source ego-browser runs, exported so `scripts/check-mapping.mjs` can drive it against a
 * stubbed page. With `withReads` false it stops after the session check and reads nothing.
 */
export function sessionScript(provider: ProviderDefinition, withReads: boolean): string {
  // The host is the only thing the tab search needs, and it comes from the provider's login URL.
  const host = new URL(provider.loginUrl).host;
  // A bank whose session lives in cookies (MercadoPago) has no token to borrow: the read runs with
  // the tab's own session and decides for itself whether it is logged in.
  const needsToken = provider.requiresCredentials !== false;

  const header = needsToken
    ? `// Reads sessionStorage.jwt from the tab and, when asked, the cards.
// The reads run inside the page: the bank answers 401 to the same request made from Node.
// It never navigates, never clicks, never logs in and never finishes the space: that space is the
// user's.`
    : `// Reads the cards from the page that is already open.
// This bank keeps its session in cookies, so there is no token to ask for.
// It never navigates, never clicks, never logs in and never finishes the space: that space is the
// user's.`;

  const initialReason = needsToken ? "no-token" : "no-session";

  const readStep = needsToken
    ? `      const value = await page.evaluate(function () {
        return sessionStorage.getItem("jwt");
      });
      if (!value) continue;
      if (!isFresh(value)) {
        reason = "stale";
        break;
      }
      if (!WITH_READS) {
        reason = "ok";
        break;
      }
      const read = await readInPage(page, String(value));`
    : `      if (!WITH_READS) {
        reason = "ok";
        break;
      }
      const read = await readInPage(page, null);`;

  return `${header}
const HOST = "${host}";
${provider.pageReadsSource()}
const WITH_READS = ${withReads ? "true" : "false"};

function emit(value) {
  process.stdout.write(JSON.stringify(value) + "\\n");
}

function spaceName(space) {
  if (typeof space === "string") return space;
  if (!space) return null;
  // An unnamed space has id 0, which is falsy: "|| null" used to drop it, and that is exactly
  // the space the user is browsing in.
  if (space.name) return String(space.name);
  if (space.id === 0 || space.id) return String(space.id);
  return null;
}

function isFresh(value) {
  try {
    const claims = JSON.parse(Buffer.from(String(value).split(".")[1], "base64url").toString("utf8"));
    if (typeof claims.exp !== "number") return true;
    return claims.exp * 1000 - Date.now() > 120000;
  } catch (error) {
    return true;
  }
}

let reason = "no-tab";
let cards = [];
let counts = { credit: 0, fetched: 0 };
let error = null;

try {
  const spaces = (await listTaskSpaces()) || [];
  for (const space of spaces) {
    const name = spaceName(space);
    if (name === null) continue;
    let owner = null;
    try {
      owner =
        space.ownership === "user"
          ? await claimTaskSpace(name)
          : space.ownership === "agentDelegatedToUser"
            ? await takeOverTaskSpace(name)
            : await useTaskSpace(name);
    } catch (spaceError) {
      continue;
    }
    let tabs = [];
    try {
      tabs = (await owner.tabs()) || [];
    } catch (tabError) {
      continue;
    }
    const tab = tabs.find(function (entry) {
      return entry && typeof entry.url === "string" && entry.url.indexOf(HOST) >= 0;
    });
    if (!tab) continue;
    reason = "${initialReason}";
    try {
      // tab.label is the Page handle. tab.id is a CDP target id and page() rejects it, which is
      // why every borrow used to fail silently.
      const page = owner.page(tab.label || "p1");
${readStep}
      reason = read.reason;
      cards = read.cards;
      counts = read.counts;
      error = read.error;
      break;
    } catch (pageError) {
      reason = "api-error";
      error = "read-failed";
      break;
    }
  }
} catch (listError) {
  reason = "no-token";
}

// The token is always null here: it never leaves the page, so no caller can log or cache it.
emit({ reason: reason, token: null, cards: cards, counts: counts, error: error });`;
}
