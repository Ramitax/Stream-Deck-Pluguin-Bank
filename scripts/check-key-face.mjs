/**
 * Checks the key face: the per-instance accent and the thousands amount.
 *
 * Run: node scripts/check-key-face.mjs
 */
import fs from "node:fs";
import path from "node:path";

import { formatThousands } from "../com.ramiro.santandercards.sdPlugin/bin/actions/card-key.js";

const root = path.resolve(import.meta.dirname, "..");
const sourcePath = path.join(root, "com.ramiro.santandercards.sdPlugin", "bin", "actions", "card-key.js");
const source = fs.readFileSync(sourcePath, "utf8");

let failures = 0;
function check(name, condition, detail) {
  if (condition) {
    console.log(`  ok   ${name}`);
  } else {
    failures += 1;
    console.error(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

console.log("amount checks");
check("222485 becomes 222 k", formatThousands(222485) === "222 k", formatThousands(222485));
check("5020 becomes 5 k", formatThousands(5020) === "5 k", formatThousands(5020));
check("1500 rounds to 2 k", formatThousands(1500) === "2 k", formatThousands(1500));
check("zero stays 0 k", formatThousands(0) === "0 k", formatThousands(0));
check("below half a thousand says <1 k", formatThousands(100) === "<1 k", formatThousands(100));
check("just below a thousand rounds up to 1 k", formatThousands(999) === "1 k", formatThousands(999));
check("a missing balance says —", formatThousands(null) === "—", formatThousands(null));

console.log("\naccent checks");
// The frame must take the colour from the instance settings, never from a constant.
check(
  "the top border uses the accent parameter",
  /height="7" rx="3\.5" fill="\$\{accent\}"/.test(source),
  "frame still hardcodes a colour"
);
check("the accent is validated as #rrggbb", /#\[0-9a-fA-F\]\{6\}/.test(source));
check("there is a default accent", /#ec0000/.test(source));
check("both settings are written together", /accent: settingsAccent/.test(fs.readFileSync(path.join(root, "ui", "inspector.js"), "utf8")));
check(
  "the inspector offers more than one colour",
  (fs.readFileSync(path.join(root, "ui", "inspector.html"), "utf8").match(/class="swatch"/g) ?? []).length >= 4
);

if (failures > 0) {
  console.error(`\n${failures} key face check(s) failed.`);
  process.exit(1);
}
console.log("\nall key face checks passed");
