/**
 * Startup collector entry point. Run with plain `node`, normally from the Scheduled Task that
 * `scripts/install-startup.mjs` registers at logon.
 *
 * Usage: `node bin/collector.js [--provider santander]`, defaulting to the registry's default
 * provider. It prints exactly one JSON line (`{ ok, provider, reason, cards, counts, error,
 * cachePath }`) and exits 0 only when that provider's cache was written. The token and the password
 * never reach this output.
 *
 * An unknown provider is a usage error: the same single line with `reason: "unknown-provider"`,
 * exit 1, and neither the cache nor `state.json` is touched, because no round ever started.
 */

import { runCollector, unknownProviderMessage } from "./core/collector.js";
import { cacheFileFor } from "./core/paths.js";
import { emptyCounts } from "./core/santander.js";
import { DEFAULT_PROVIDER_ID, getProvider } from "./providers/registry.js";

/** `--provider santander`, `--provider=santander`, or the registry's default. */
function providerArgument(argv: readonly string[]): string {
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index] ?? "";
    if (argument === "--provider") {
      return argv[index + 1] ?? "";
    }
    if (argument.startsWith("--provider=")) {
      return argument.slice("--provider=".length);
    }
  }
  return DEFAULT_PROVIDER_ID;
}

const requested = providerArgument(process.argv.slice(2));
const provider = getProvider(requested);

if (provider === undefined) {
  // No round starts, so there is no cache path to report and nothing to record.
  console.log(
    JSON.stringify({
      ok: false,
      provider: requested,
      reason: "unknown-provider",
      cards: [],
      counts: emptyCounts(),
      error: unknownProviderMessage(requested),
      cachePath: null,
    })
  );
  process.exitCode = 1;
} else {
  try {
    const outcome = await runCollector({ providerId: provider.id });
    console.log(JSON.stringify(outcome));
    process.exitCode = outcome.ok ? 0 : 1;
  } catch {
    // A failure here is a disk or environment problem, not a bank answer; keep the one-line
    // contract without echoing anything the error might carry.
    console.log(
      JSON.stringify({
        ok: false,
        provider: provider.id,
        reason: "ego-error",
        cards: [],
        counts: emptyCounts(),
        error: "El recolector no pudo terminar.",
        cachePath: cacheFileFor(provider.id),
      })
    );
    process.exitCode = 1;
  }
}
