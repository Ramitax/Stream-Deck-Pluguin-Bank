/**
 * Installs this plugin into the Stream Deck plugin directory as a directory junction.
 *
 * A junction (not a copy) keeps the installed plugin identical to the working tree, so
 * `npm run build` is the only step between an edit and a Stream Deck restart. Junctions
 * need no administrator rights on Windows.
 *
 * Usage: npm run install-plugin
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const PLUGIN_ID = "com.ramiro.santandercards.sdPlugin";
const projectRoot = path.resolve(import.meta.dirname, "..");
const source = path.join(projectRoot, PLUGIN_ID);

const appData = process.env.APPDATA;
if (!appData) {
  console.error("APPDATA is not set; this installer targets Windows.");
  process.exit(1);
}

const target = path.join(appData, "Elgato", "StreamDeck", "Plugins", PLUGIN_ID);

if (!fs.existsSync(path.join(source, "manifest.json"))) {
  console.error(`Missing ${PLUGIN_ID}/manifest.json. Run "npm run build" first.`);
  process.exit(1);
}

if (fs.existsSync(target)) {
  const stat = fs.lstatSync(target);
  if (stat.isSymbolicLink() || stat.isDirectory()) {
    console.log(`Replacing existing install at:\n  ${target}`);
    fs.rmSync(target, { recursive: true, force: true });
  }
}

fs.mkdirSync(path.dirname(target), { recursive: true });
execFileSync("cmd", ["/c", "mklink", "/J", target, source], { stdio: "inherit" });

console.log(`\nInstalled:\n  ${target}\n  -> ${source}\n\nRestart Stream Deck to pick it up.`);
