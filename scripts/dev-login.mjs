/**
 * Development-only credential source.
 *
 * The shipped plugin reads the DPAPI blob written by the property inspector. While developing we
 * often need a known credential without re-entering it in Stream Deck, so this script reads
 * `.dev-credentials.json` from the project root. That file is gitignored, never committed, and
 * deleted when the work is done.
 *
 * Usage:
 *   node scripts/dev-login.mjs            # report whether the file is usable, no network
 *   node scripts/dev-login.mjs --refresh  # one real read through the open ego lite session
 */
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const file = path.join(root, ".dev-credentials.json");

if (!fs.existsSync(file)) {
  console.error(`Missing ${file}. It is gitignored; create it with dni, usuario and clave.`);
  process.exit(1);
}

const credentials = JSON.parse(fs.readFileSync(file, "utf8"));
const filled = ["usuario", "clave"].every((key) => typeof credentials[key] === "string" && credentials[key].length > 0);
if (!filled) {
  console.error("Fill usuario and clave in .dev-credentials.json (dni is optional).");
  process.exit(1);
}

console.log(
  `credentials present: usuario ${credentials.usuario.length} chars, clave ${credentials.clave.length} chars, dni ${(credentials.dni ?? "").length} chars`
);

if (!process.argv.includes("--refresh")) {
  console.log("dry run: pass --refresh to read the cards from the open ego lite session");
  process.exit(0);
}

// The plugin's own module, so the run exercises exactly the shipped path minus DPAPI.
// The cards are read inside the Santander tab of ego lite: the bank answers 401 to the same token
// from Node, so nothing here logs in and fetches.
const { readCards } = await import("../com.ramiro.santandercards.sdPlugin/bin/core/session.js");
const { santander } = await import("../com.ramiro.santandercards.sdPlugin/bin/providers/santander.js");

const result = await readCards(santander);
console.log(`reason: ${result.reason}${result.error === null ? "" : ` (${result.error})`}`);
console.log(
  JSON.stringify(
    result.cards.map((card) => ({ label: card.label, closingDate: card.closingDate, dueDate: card.dueDate })),
    null,
    2
  )
);
