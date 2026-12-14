/**
 * Checks the ego-browser login script the plugin generates, without touching the bank.
 *
 * The script is assembled as a template string, so a mistake in it is invisible to `tsc` and
 * only shows up as a paid login attempt. This check parses it and asserts the contract the
 * plugin's runtime depends on.
 *
 * Run: node scripts/check-login-script.mjs
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { loginScript } from "../com.ramiro.santandercards.sdPlugin/bin/core/login.js";
import { isTokenFresh, lastJsonLine, runOutput } from "../com.ramiro.santandercards.sdPlugin/bin/core/session.js";
import { santander } from "../com.ramiro.santandercards.sdPlugin/bin/providers/santander.js";

const root = path.resolve(import.meta.dirname, "..");
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "santander-check-"));
const scriptFile = path.join(tempDir, "login.mjs");

const credentials = { dni: "30000000", usuario: "USUARIO_PRUEBA", clave: "CLAVE_PRUEBA_123" };
const script = loginScript(santander, credentials);
fs.writeFileSync(scriptFile, script, "utf8");

let failures = 0;
function check(name, condition, detail) {
  if (condition) {
    console.log(`  ok   ${name}`);
  } else {
    failures += 1;
    console.error(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

console.log("login script checks");

try {
  execFileSync(process.execPath, ["--check", scriptFile], { stdio: "pipe" });
  check("generated script parses as an ES module", true);
} catch (error) {
  check("generated script parses as an ES module", false, String(error.stderr ?? error).slice(0, 200));
}

// The login form: user field, password field, "Ingresar" button, and the "Cambiar Usuario" anchor
// that reveals the user field when one is remembered.
check("fills the user field", script.includes("#datosusuario"));
check("fills the password field", script.includes("#clave"));
check("opens the full form when a user is remembered", script.includes("Cambiar Usuario"));
check("submits through the Ingresar button", script.includes('loc=role:button[name="Ingresar"]'));

// Bare `text=Ingresar` is a substring match and also matches "¿Necesitás ayuda para ingresar?",
// so the click throws with an ambiguous locator and no credentials are ever sent.
check("does not use the ambiguous text=Ingresar locator", !/text=Ingresar/.test(script));
check(
  "opens the full form through a precise locator",
  script.includes('loc=role:button[name="Cambiar Usuario"]')
);

// ego-browser writes everything the script emits to stderr, so reading only stdout finds no
// payload at all.
const fakeRun = { ok: true, notFound: false, code: 0, stdout: "", stderr: 'noise\n{"token":"abc","error":null}' };
check("combines stdout and stderr", runOutput(fakeRun).includes('"token":"abc"') && runOutput(fakeRun).includes("noise"));
check(
  "finds a payload that only landed on stderr",
  lastJsonLine(runOutput(fakeRun))?.token === "abc"
);

// The old #input_0/1/2 ids are not on the current form.
check("does not rely on the removed #input_* ids", !script.includes("#input_0"));

// The task handle must exist before it is used, or the round throws.
const taskDeclaration = script.indexOf("const task = await createTaskSpace");
const taskUsage = script.indexOf("task.page(");
check(
  "declares the task space before using it",
  taskDeclaration !== -1 && taskUsage > taskDeclaration,
  taskDeclaration === -1 ? "no createTaskSpace assignment" : "task.page used before assignment"
);

// A unique space name keeps a failed attempt from blocking the next one.
check("uses a unique space name per attempt", /createTaskSpace\("santander-cards-login-" \+ Date\.now\(\)\)/.test(script));

// Credentials travel base64-encoded only: the plaintext must never appear in the temp file.
check("does not embed the plain password", !script.includes(credentials.clave));
check("does not embed the plain user", !script.includes(credentials.usuario));
check(
  "embeds the credentials base64-encoded",
  script.includes(Buffer.from(JSON.stringify(credentials), "utf8").toString("base64"))
);

// The plugin surfaces these to the user; an empty payload makes a failure opaque.
check("emits the failure hint", script.includes("hint: pageHint"));
check("waits for the session token", script.includes("sessionStorage"));

console.log("\ntoken freshness checks");
const b64 = (value) => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
const jwtWithExp = (offsetSeconds) => `header.${b64({ exp: Math.floor(Date.now() / 1000) + offsetSeconds })}.sig`;
check("a token that expired yesterday is not borrowed", !isTokenFresh(jwtWithExp(-86_400)));
check("a token with 30 s left is not borrowed", !isTokenFresh(jwtWithExp(30)));
check("a token with an hour left is kept", isTokenFresh(jwtWithExp(3_600)));
check("a value that is not a JWT goes to the server", isTokenFresh("not-a-jwt"));

fs.rmSync(tempDir, { recursive: true, force: true });

if (failures > 0) {
  console.error(`\n${failures} login script check(s) failed.`);
  process.exit(1);
}
console.log("\nall login script checks passed");
void root;
