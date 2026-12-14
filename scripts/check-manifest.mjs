/**
 * Guards the manifest contract: `@elgato/streamdeck` refuses to connect when
 * "Software.MinimumVersion" is below the version its default settings behaviour requires, and the
 * property inspector then waits forever because the plugin process never exists.
 *
 * Run: node scripts/check-manifest.mjs
 */
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const pluginDir = path.join(root, "com.ramiro.santandercards.sdPlugin");
const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, "manifest.json"), "utf8"));

let failures = 0;
function check(name, condition, detail) {
  if (condition) {
    console.log(`  ok   ${name}`);
  } else {
    failures += 1;
    console.error(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

// Mirrors REQUIRED_SOFTWARE_VERSION in the SDK's settings validation.
const REQUIRED_MINIMUM = "7.1";
const semver = (value) => String(value).split(".").map((part) => Number.parseInt(part, 10) || 0);
const atLeast = (actual, minimum) => {
  const [aMajor, aMinor] = semver(actual);
  const [mMajor, mMinor] = semver(minimum);
  return aMajor > mMajor || (aMajor === mMajor && aMinor >= mMinor);
};

console.log("manifest checks");
check(
  "Software.MinimumVersion is at least 7.1",
  atLeast(manifest.Software?.MinimumVersion ?? "0.0", REQUIRED_MINIMUM),
  `got "${manifest.Software?.MinimumVersion}"`
);
check("SDKVersion is 2", manifest.SDKVersion === 2, `got ${manifest.SDKVersion}`);
check("CodePath points into bin/", String(manifest.CodePath).startsWith("bin/"), manifest.CodePath);
check(
  "PropertyInspectorPath points into ui/",
  String(manifest.PropertyInspectorPath).startsWith("ui/"),
  manifest.PropertyInspectorPath
);

const action = (manifest.Actions ?? [])[0];
check("one action is declared", (manifest.Actions ?? []).length === 1);
check("action UUID is stable", action?.UUID === "com.ramiro.santandercards.key", action?.UUID);
check("action is keypad only", JSON.stringify(action?.Controllers) === '["Keypad"]');

for (const relative of ["bin/plugin.js", "ui/inspector.html", "imgs/key-default.png"]) {
  check(`${relative} exists`, fs.existsSync(path.join(pluginDir, relative)), "run npm run build");
}

// The plugin folder must declare ESM, otherwise Node loads bin/plugin.js as CommonJS and
// every SDK import throws at runtime.
const pluginPackagePath = path.join(pluginDir, "package.json");
const pluginPackage = fs.existsSync(pluginPackagePath)
  ? JSON.parse(fs.readFileSync(pluginPackagePath, "utf8"))
  : null;
check("plugin package.json declares type=module", pluginPackage?.type === "module");
check(
  "sdk is resolvable from the plugin folder",
  fs.existsSync(path.join(pluginDir, "node_modules", "@elgato", "streamdeck", "package.json")),
  "run npm install inside the plugin folder"
);

if (failures > 0) {
  console.error(`\n${failures} manifest check(s) failed.`);
  process.exit(1);
}
console.log("\nall manifest checks passed");
