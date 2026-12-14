/**
 * Copies the property inspector sources from `ui/` into the plugin folder, where the manifest's
 * `PropertyInspectorPath` ("ui/inspector.html") looks for them. The plugin folder must be
 * self-contained when it is zipped or installed.
 *
 * `ui/` is the source of truth: never edit the copies under
 * `com.ramiro.santandercards.sdPlugin/ui/`.
 */
import fs from "node:fs/promises";
import path from "node:path";

const source = path.resolve("ui");
const target = path.resolve("com.ramiro.santandercards.sdPlugin/ui");

const entries = await fs.readdir(source, { withFileTypes: true });
await fs.mkdir(target, { recursive: true });

const copied = [];
for (const entry of entries) {
  if (!entry.isFile()) {
    continue;
  }
  await fs.copyFile(path.join(source, entry.name), path.join(target, entry.name));
  copied.push(entry.name);
}

console.log(`ui -> ${path.relative(process.cwd(), target)}: ${copied.sort().join(", ")} (${copied.length} archivos)`);
