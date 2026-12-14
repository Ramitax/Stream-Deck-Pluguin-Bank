/**
 * Spawns the startup collector from inside the plugin.
 *
 * The inspector's "Actualizar" button and a key tap both need fresh dates, but neither may borrow a
 * bank session any more. All the plugin does is run `bin/collector.js --provider <id>` and re-read
 * that provider's cache when it finishes. The spawn is asynchronous with a 180 s cap, so the Stream
 * Deck main thread and the inspector keep working while ego lite opens.
 *
 * One run per provider at a time: a key tap and the inspector asking together share the same child,
 * which avoids two logins racing for the bank's single session slot. Two banks are two children,
 * because they are two sessions.
 */

import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import type { ProviderId } from "./types.js";

const COLLECTOR_TIMEOUT_MS = 180_000;
/** `bin/core/collector-process.js` -> `bin/collector.js`. */
const collectorFile = fileURLToPath(new URL("../collector.js", import.meta.url));

export interface CollectorRun {
  /** True when the child exited 0, which the collector only does after writing the cache. */
  ok: boolean;
  code: number | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
}

function spawnCollector(provider: ProviderId): Promise<CollectorRun> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [collectorFile, "--provider", provider], {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let settled = false;

    const finish = (run: CollectorRun): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(run);
    };

    const timer = setTimeout(() => {
      child.kill();
      finish({ ok: false, code: null, timedOut: true, stdout, stderr });
    }, COLLECTOR_TIMEOUT_MS);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });

    child.once("error", (error: NodeJS.ErrnoException) => {
      finish({ ok: false, code: null, timedOut: false, stdout, stderr: `${stderr}\n${error.message}` });
    });
    child.once("close", (code) => {
      finish({ ok: code === 0, code, timedOut: false, stdout, stderr });
    });
  });
}

const inFlight = new Map<ProviderId, Promise<CollectorRun>>();

/** Runs (or joins) the collector process currently alive for `provider`. Never rejects. */
export function runCollectorProcess(provider: ProviderId): Promise<CollectorRun> {
  const existing = inFlight.get(provider);
  if (existing !== undefined) {
    return existing;
  }

  const run = spawnCollector(provider);
  inFlight.set(provider, run);
  void run.finally(() => {
    if (inFlight.get(provider) === run) {
      inFlight.delete(provider);
    }
  });
  return run;
}
