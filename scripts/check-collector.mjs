/**
 * Checks the startup collector's contract without touching the bank.
 *
 * Nothing here opens a browser, borrows a token or calls Santander:
 *  - the generated ego-browser script is parsed as an ES module and inspected for the rules that
 *    keep the user's own spaces and session out of the collector's hands;
 *  - the same script is driven in a child Node process with stubbed `createTaskSpace`, `page` and
 *    `page.fetch`, proving the exact bank phrase classifies as `session-busy` and that a successful
 *    round reads the cards inside the page;
 *  - `runCollector()` is driven with a stubbed runner to prove `session-busy` leaves an existing
 *    cache byte for byte untouched and that a read writes the same cache shape `refresh()` writes.
 *
 * Run `npm run build` first.
 *
 *   node scripts/check-collector.mjs
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = path.resolve(import.meta.dirname, "..");
const binDir = path.join(root, "com.ramiro.santandercards.sdPlugin", "bin");
const bin = (name) => pathToFileURL(path.join(binDir, "core", name)).href;

// Everything the plugin persists lives under LOCALAPPDATA (see core/paths.ts): point it at a
// throwaway directory before importing anything that resolves those paths.
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "santander-collector-check-"));
process.env.LOCALAPPDATA = tempDir;

const { collectorScript, collectorMessage, runCollector } = await import(bin("collector.js"));
const { writeCache } = await import(bin("cache.js"));
const { cacheFileFor } = await import(bin("paths.js"));
const { santander } = await import(pathToFileURL(path.join(binDir, "providers", "santander.js")).href);

// The collector writes cache-santander.json, one cache file per bank.
const cacheFile = cacheFileFor("santander");

const credentials = {
  dni: "30000000",
  usuario: "USUARIO_PRUEBA_9f3",
  clave: "CLAVE_PRUEBA_a71c",
};
const script = collectorScript(santander, credentials);

const CREDIT_CARD = {
  id: "c1",
  idHash: "h1",
  lastFourNumbers: "4242",
  brand: "VISA",
  product: "Signature",
  embossedName: "R RAMIREZ",
  isDebit: false,
  enabled: true,
  accountId: "a1",
};
const LIMITS = {
  statementClosingDate: "2026-12-18",
  paymentDueDate: "2027-01-07",
  currentBalance: [
    { currency: "USD", value: 120.5 },
    { currency: "ARS", value: 1234.5 },
  ],
};
const EXPECTED_CARD = {
  cardId: "c1",
  idHash: "h1",
  label: "VISA 4242",
  lastFour: "4242",
  brand: "VISA",
  closingDate: "2026-12-18",
  dueDate: "2027-01-07",
  balanceArs: 1234.5,
};

const scriptFile = path.join(tempDir, "collector.mjs");
fs.writeFileSync(scriptFile, script, "utf8");

let checks = 0;
let failures = 0;

function check(name, fn) {
  try {
    fn();
    checks += 1;
    console.log(`ok ${checks} - ${name}`);
  } catch (error) {
    failures += 1;
    console.error(`FAIL - ${name}\n  ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function checkAsync(name, fn) {
  try {
    await fn();
    checks += 1;
    console.log(`ok ${checks} - ${name}`);
  } catch (error) {
    failures += 1;
    console.error(`FAIL - ${name}\n  ${error instanceof Error ? error.message : String(error)}`);
  }
}

// --- the generated script ---------------------------------------------------------------

console.log("recolector: script de ego-browser");

check("el script generado parsea como módulo ES", () => {
  try {
    execFileSync(process.execPath, ["--check", scriptFile], { stdio: "pipe" });
  } catch (error) {
    throw new Error(String(error.stderr ?? error.message).slice(0, 300));
  }
});

check("crea un espacio propio con nombre único", () => {
  assert.match(script, /createTaskSpace\("santander-collector-" \+ Date\.now\(\)\)/);
});

check("cierra su propio espacio con finish({ keep: [] })", () => {
  assert.match(script, /task\.finish\(\{ keep: \[\] \}\)/);
});

check("nunca toca los espacios del usuario", () => {
  for (const name of ["listTaskSpaces", "claimTaskSpace", "takeOverTaskSpace", "useTaskSpace"]) {
    assert.equal(script.includes(name), false, `el recolector no puede llamar a ${name}`);
  }
});

check("inicia sesión con los campos y el botón medidos", () => {
  assert.equal(script.includes("#datosusuario"), true);
  assert.equal(script.includes("#clave"), true);
  assert.equal(script.includes('loc=role:button[name="Ingresar"]'), true);
  assert.equal(script.includes('loc=role:button[name="Cambiar Usuario"]'), true);
});

check("sólo hace clic en Ingresar y en Cambiar Usuario", () => {
  const clicks = [...script.matchAll(/page\.click\(\s*(['"])(.*?)\1\s*\)/g)].map((match) => match[2]);
  assert.deepEqual(clicks, [
    'loc=role:button[name="Cambiar Usuario"]',
    'loc=role:button[name="Ingresar"]',
  ]);
  assert.equal(/finalizar/i.test(clicks.join(" ")), false, "no acepta la oferta de cerrar otra sesión");
});

check("no incrusta la clave ni el usuario en texto plano (sólo base64)", () => {
  assert.equal(script.includes(credentials.clave), false, "la clave no puede estar en texto plano");
  assert.equal(script.includes(credentials.usuario), false, "el usuario no puede estar en texto plano");
  assert.equal(
    script.includes(Buffer.from(JSON.stringify(credentials), "utf8").toString("base64")),
    true,
    "las credenciales viajan en base64"
  );
});

check("el payload emitido no lleva el token", () => {
  assert.equal(/\btoken\s*:/.test(script), false, "el token no es una propiedad del payload");
  assert.match(script, /emit\(\{ reason: reason, cards: cards, counts: counts, error: error \}\)/);
});

check("clasifica la frase exacta del banco como session-busy", () => {
  assert.equal(script.includes("finalizar la sesión del usuario anterior"), true);
});

check("el mensaje de session-busy no ofrece cerrar la sesión ajena", () => {
  const message = collectorMessage("session-busy", null);
  assert.match(message, /otra sesión de Online Banking abierta/);
  assert.equal(/finaliz/i.test(message), false, "el mensaje no puede invitar a finalizar la sesión");
});

// --- the script against a stubbed ego-browser -------------------------------------------

function harnessSource(fixture) {
  return `import fs from "node:fs";
import { pathToFileURL } from "node:url";

const scriptFile = process.argv[2];
const callsFile = process.argv[3];
const FIXTURE = ${JSON.stringify(fixture)};
const calls = { spaces: [], gotos: [], clicks: [], fills: [], finishes: [], fetches: [] };

function response(status, body) {
  return {
    status: status,
    ok: status >= 200 && status < 300,
    json: async function () { return body; },
    text: async function () { return JSON.stringify(body); },
  };
}

const pageHandle = {
  goto: async function (url) { calls.gotos.push(url); },
  waitForSelector: async function () { return undefined; },
  fill: async function (selector) { calls.fills.push(selector); },
  click: async function (locator) { calls.clicks.push(locator); },
  waitForTimeout: async function () { return undefined; },
  evaluate: async function (fn) {
    const source = String(fn);
    if (source.indexOf("sessionStorage") >= 0) return FIXTURE.token;
    if (source.indexOf("querySelector") >= 0) return FIXTURE.userSelector;
    return FIXTURE.bodyText;
  },
  fetch: async function (target, init) {
    const headers = (init && init.headers) || {};
    calls.fetches.push({ target: target, authorization: headers.Authorization });
    const route = FIXTURE.routes[target];
    if (!route) return response(404, { message: "ruta inesperada" });
    return response(route[0], route[1]);
  },
};

globalThis.createTaskSpace = async function (name) {
  calls.spaces.push(name);
  return {
    page: function () { return pageHandle; },
    finish: async function (options) { calls.finishes.push(options); },
  };
};

await import(pathToFileURL(scriptFile).href);
fs.writeFileSync(callsFile, JSON.stringify(calls), "utf8");
`;
}

let scenario = 0;

function runScript(fixture) {
  scenario += 1;
  const harnessFile = path.join(tempDir, `harness-${scenario}.mjs`);
  const callsFile = path.join(tempDir, `calls-${scenario}.json`);
  fs.writeFileSync(harnessFile, harnessSource(fixture), "utf8");

  let stdout;
  try {
    stdout = execFileSync(process.execPath, [harnessFile, scriptFile, callsFile], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    throw new Error(`la ronda del recolector falló: ${String(error.stderr ?? error.message).slice(0, 500)}`);
  }

  const last = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .pop();
  const calls = JSON.parse(fs.readFileSync(callsFile, "utf8"));
  return { payload: JSON.parse(last), line: last, calls };
}

console.log("\nrecolector: ronda con ego-browser simulado");

const busy = runScript({
  token: null,
  userSelector: null,
  bodyText:
    "Para iniciar esta nueva sesión de Online Banking debés finalizar la sesión del usuario anterior",
  routes: {},
});

check("la frase exacta del banco (con acentos) termina en session-busy", () => {
  assert.equal(busy.payload.reason, "session-busy");
  assert.deepEqual(busy.payload.cards, []);
  assert.deepEqual(busy.payload.counts, { credit: 0, fetched: 0 });
  assert.equal(busy.payload.error, null);
  assert.equal(busy.line.includes("finalizar la sesión del usuario anterior"), false);
});

check("con la sesión ocupada no lee nada y no cierra otra sesión", () => {
  assert.equal(busy.calls.fetches.length, 0);
  assert.deepEqual(busy.calls.clicks, [
    'loc=role:button[name="Cambiar Usuario"]',
    'loc=role:button[name="Ingresar"]',
  ]);
  assert.equal(busy.calls.spaces[0].startsWith("santander-collector-"), true);
  assert.deepEqual(busy.calls.finishes, [{ keep: [] }]);
});

const ok = runScript({
  token: "RAW.JWT.VALUE",
  userSelector: "#datosusuario",
  bodyText: "",
  routes: {
    "/obp-servicios/bff/cards/cards": [200, { cards: [CREDIT_CARD] }],
    "/obp-servicios/bff/cards/cards/c1/limits?idHash=h1": [200, LIMITS],
  },
});

check("con token lee las tarjetas dentro de la página y las mapea", () => {
  assert.equal(ok.payload.reason, "ok");
  assert.deepEqual(ok.payload.cards, [EXPECTED_CARD]);
  assert.deepEqual(ok.payload.counts, { credit: 1, fetched: 1 });
  assert.equal(ok.payload.error, null);
});

check("el token nunca sale de la página", () => {
  assert.equal(ok.line.includes("RAW.JWT.VALUE"), false);
  assert.equal(/\btoken\s*:/.test(ok.line), false);
});

check("navega al login del banco y completa los dos campos", () => {
  assert.deepEqual(ok.calls.gotos, [
    "https://www2.personas.santander.com.ar/obp-webapp/angular/#!/login",
  ]);
  assert.deepEqual(ok.calls.fills, ["#datosusuario", "#clave"]);
  assert.deepEqual(ok.calls.finishes, [{ keep: [] }]);
});

check("las lecturas van con el token crudo a las rutas del banco", () => {
  assert.deepEqual(
    ok.calls.fetches.map((call) => call.target),
    [
      "/obp-servicios/bff/cards/cards",
      "/obp-servicios/bff/cards/cards/c1/limits?idHash=h1",
    ]
  );
  for (const call of ok.calls.fetches) {
    assert.equal(call.authorization, "RAW.JWT.VALUE");
  }
});

// --- the cache contract -----------------------------------------------------------------

console.log("\nrecolector: contrato de la caché con un runner simulado");

const fixedNow = () => new Date("2026-02-01T10:05:00.000Z");

await checkAsync("sin credencial guardada no corre ninguna ronda y no escribe caché", async () => {
  if (fs.existsSync(cacheFile)) {
    fs.rmSync(cacheFile, { force: true });
  }
  const outcome = await runCollector({
    credentials: null,
    run: async () => {
      throw new Error("no debería correr sin credencial");
    },
  });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.reason, "no-credentials");
  assert.equal(fs.existsSync(cacheFile), false);
});

const existingCache = {
  version: 1,
  refreshedAt: "2026-01-02T03:04:05.000Z",
  source: "browser-session",
  cards: [
    {
      cardId: "old",
      idHash: "old",
      label: "VISA 0000",
      lastFour: "0000",
      brand: "VISA",
      closingDate: "2026-01-01",
      dueDate: "2026-01-20",
      balanceArs: null,
    },
  ],
};

await checkAsync("session-busy deja la caché existente intacta", async () => {
  await writeCache("santander", existingCache);
  const before = fs.readFileSync(cacheFile, "utf8");

  const outcome = await runCollector({
    credentials,
    run: async () => ({
      reason: "session-busy",
      cards: [],
      counts: { credit: 0, fetched: 0 },
      error: null,
    }),
    now: fixedNow,
  });

  assert.equal(outcome.ok, false);
  assert.equal(outcome.reason, "session-busy");
  assert.equal(fs.readFileSync(cacheFile, "utf8"), before, "la caché no puede cambiar");
});

await checkAsync("una lectura con tarjetas escribe la forma de caché de refresh()", async () => {
  const outcome = await runCollector({
    credentials,
    run: async () => ({
      reason: "ok",
      cards: [EXPECTED_CARD],
      counts: { credit: 1, fetched: 1 },
      error: null,
    }),
    now: fixedNow,
  });

  assert.equal(outcome.ok, true);
  assert.equal(outcome.reason, "ok");
  assert.equal(outcome.cachePath, cacheFile);

  const written = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
  assert.equal(written.version, 1);
  assert.equal(written.source, "login");
  assert.equal(written.refreshedAt, "2026-02-01T10:05:00.000Z");
  assert.deepEqual(written.cards, [EXPECTED_CARD]);
});

try {
  fs.rmSync(tempDir, { recursive: true, force: true });
} catch {
  // The temp directory is outside the repository; leaving it behind only wastes space.
}

if (failures > 0) {
  console.error(`\n${failures} comprobación(es) del recolector fallaron.`);
  process.exit(1);
}
console.log(`\nTodas las comprobaciones del recolector pasaron (${checks}).`);
