/**
 * MercadoPago provider checks.
 *
 * The card data of `https://www.mercadopago.com.ar/home` is embedded in the page HTML, not behind an
 * XHR, and the session lives in persistent cookies instead of a token. Everything here is a fixture
 * taken from the home page, so no browser opens and MercadoPago is never reached:
 *
 *  - the closing date (`Cierra el 27/dic`) with the Argentina year rule and its 60-day rollover;
 *  - the balance in es-AR format (`Total hasta hoy $ 123.456 , 78`), never the available limit;
 *  - the logged-out home (`no-session`, no card) and a home without `Cierra el` (`api-error`, never
 *    a card with an empty date);
 *  - the typed read and the injected `pageReadsSource()` driven against the same fixtures, so the
 *    two copies cannot drift apart;
 *  - the generated collector script: it parses as an ES module, fills no form and embeds no
 *    credential, and its round goes home, reads and finishes in a `finally`.
 *
 * Run `npm run build` first.
 *
 *   node scripts/check-mercadopago.mjs
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = path.resolve(import.meta.dirname, "..");
const binDir = path.join(root, "com.ramiro.santandercards.sdPlugin", "bin");
const bin = (name) => pathToFileURL(path.join(binDir, name)).href;

// Everything the plugin persists lives under LOCALAPPDATA (see core/paths.ts): a throwaway
// directory keeps this check away from the real cache and state.
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "mercadopago-check-"));
process.env.LOCALAPPDATA = tempDir;

const { mercadopago, MERCADOPAGO_LOGIN_URL } = await import(bin("providers/mercadopago.js"));
const { getProvider, listAvailableProviders, listProviders } = await import(bin("providers/registry.js"));
const { collectorScript, runCollector } = await import(bin("core/collector.js"));
const { cacheFileFor } = await import(bin("core/paths.js"));
const { formatThousands } = await import(bin("actions/card-key.js"));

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

// --- fixtures taken from the home page -------------------------------------------------------

/** 12:00 in Argentina. */
const NOW_DEC_2026 = Date.parse("2026-12-13T15:00:00.000Z");
const NOW_JUN_2027 = Date.parse("2027-06-01T15:00:00.000Z");

/** Verbatim shape of the visible home text. */
const HOME_TEXT =
  "Tarjeta de crédito Total hasta hoy $ 123.456 , 78 US$ 0 Cierra el 27/dic Cierra el 27/dic " +
  "Límite disponible $ 1.234.567 , 89 Gestionar en la app";

/** The same closing date inside the preloaded `__NEXT_DATA__` payload, with its escaped slash. */
const HOME_HTML =
  '<script id="__NEXT_DATA__">{"detail":{"text":"Cierra el 27\\/dic",' +
  '"accessibility_text":"Cierra el 27\\/dic","color":"secondary"},' +
  '"units":["credit_card","credit_cards"]}</script>';

const EXPECTED_DEC_2026 = {
  cardId: "mercadopago-credit",
  idHash: "",
  label: "MERCADO PAGO",
  lastFour: "",
  brand: "MP",
  closingDate: "2026-12-27",
  dueDate: "",
  balanceArs: 123456.78,
};

const EMPTY_COUNTS = { credit: 0, fetched: 0 };

/**
 * Every case names its expected typed result. The injected script is compared against the typed
 * one, so the two copies of the algorithm have to agree on all of them.
 */
const SCENARIOS = {
  "home medido": {
    snapshot: { text: HOME_TEXT, html: HOME_HTML },
    nowMs: NOW_DEC_2026,
    expected: { reason: "ok", cards: [EXPECTED_DEC_2026], counts: { credit: 1, fetched: 1 }, error: null },
  },
  "el límite disponible no es el saldo": {
    snapshot: {
      text: "Tarjeta de crédito Cierra el 27/dic Límite disponible $ 1.234.567 , 89",
      html: "",
    },
    nowMs: NOW_DEC_2026,
    expected: {
      reason: "ok",
      cards: [{ ...EXPECTED_DEC_2026, balanceArs: null }],
      counts: { credit: 1, fetched: 1 },
      error: null,
    },
  },
  "saldo sin espacios alrededor de la coma": {
    snapshot: {
      text: "Tarjeta de crédito Total hasta hoy $ 123.456,78 Cierra el 27/dic",
      html: "",
    },
    nowMs: NOW_DEC_2026,
    expected: { reason: "ok", cards: [EXPECTED_DEC_2026], counts: { credit: 1, fetched: 1 }, error: null },
  },
  "la fecha de cierre sale del HTML cuando el texto no la trae": {
    snapshot: {
      text: "Tarjeta de crédito Total hasta hoy $ 123.456 , 78 US$ 0",
      html: HOME_HTML,
    },
    nowMs: NOW_DEC_2026,
    expected: { reason: "ok", cards: [EXPECTED_DEC_2026], counts: { credit: 1, fetched: 1 }, error: null },
  },
  "más de 60 días en el pasado avanza al año siguiente": {
    snapshot: {
      text: "Tarjeta de crédito Total hasta hoy $ 123.456 , 78 Cierra el 27/dic",
      html: "",
    },
    nowMs: NOW_JUN_2027,
    expected: {
      reason: "ok",
      cards: [{ ...EXPECTED_DEC_2026, closingDate: "2027-12-27" }],
      counts: { credit: 1, fetched: 1 },
      error: null,
    },
  },
  "un cierre de enero mirado en junio avanza de año": {
    snapshot: {
      text: "Tarjeta de crédito Total hasta hoy $ 123.456 , 78 Cierra el 27/ene",
      html: "",
    },
    nowMs: NOW_JUN_2027,
    expected: {
      reason: "ok",
      cards: [{ ...EXPECTED_DEC_2026, closingDate: "2028-01-27" }],
      counts: { credit: 1, fetched: 1 },
      error: null,
    },
  },
  "home deslogueado": {
    snapshot: { text: "Ingresar Iniciar sesión", html: "" },
    nowMs: NOW_DEC_2026,
    expected: { reason: "no-session", cards: [], counts: EMPTY_COUNTS, error: null },
  },
  "home sin Cierra el": {
    snapshot: { text: "Tarjeta de crédito Total hasta hoy $ 123.456 , 78", html: "" },
    nowMs: NOW_DEC_2026,
    expected: { reason: "api-error", cards: [], counts: EMPTY_COUNTS, error: "no se pudo leer la fecha de cierre en la página" },
  },
};

/** A page double for the typed reader. MercadoPago is never fetched by XHR. */
function typedPage(snapshot) {
  return {
    async evaluate() {
      return snapshot;
    },
    async fetch() {
      throw new Error("MercadoPago no se lee por red: los datos están en el HTML");
    },
  };
}

/** Runs the source `pageReadsSource()` injects, with a stubbed page and a pinned clock. */
function runInjectedRead(scenario, snapshot, nowMs) {
  const file = path.join(tempDir, `read-${scenario}.mjs`);
  const source = `${mercadopago.pageReadsSource()}
const SNAPSHOT = ${JSON.stringify(snapshot)};
const page = {
  evaluate: async function () { return SNAPSHOT; },
};
const result = await readInPage(page, null, ${nowMs});
process.stdout.write(JSON.stringify(result) + "\\n");
`;
  fs.writeFileSync(file, source, "utf8");

  let stdout;
  try {
    stdout = execFileSync(process.execPath, [file], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (error) {
    throw new Error(`la lectura inyectada falló: ${String(error.stderr ?? error.message).slice(0, 400)}`);
  }
  const line = stdout
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .pop();
  return JSON.parse(line);
}

// --- the provider definition ----------------------------------------------------------------

console.log("proveedor mercadopago");

check("el registro sirve mercadopago junto a santander", () => {
  assert.deepEqual(
    listAvailableProviders().map((entry) => entry.id),
    ["santander", "mercadopago"]
  );
  assert.deepEqual(listProviders().filter((entry) => entry.available === false), [], "no queda ningún banco pendiente");
  assert.equal(listProviders().length, 2);
});

check("getProvider devuelve la definición de mercadopago", () => {
  const provider = getProvider("mercadopago");
  assert.equal(provider, mercadopago, "el registro entrega el mismo objeto que el módulo");
  assert.equal(provider.id, "mercadopago");
  assert.equal(provider.name, "MercadoPago");
  assert.equal(provider.loginUrl, "https://www.mercadopago.com.ar/home");
  assert.equal(provider.loginUrl, MERCADOPAGO_LOGIN_URL);
  assert.equal(provider.requiresCredentials, false);
  assert.equal(typeof provider.readInPage, "function");
  assert.equal(typeof provider.pageReadsSource, "function");
  assert.equal(typeof provider.loginSource, "function");
  assert.equal(typeof provider.collectorBodySource, "function");
});

check("santander sigue pidiendo credencial y mercadopago no", async () => {
  const { santander } = await import(bin("providers/santander.js"));
  assert.equal(santander.requiresCredentials, true);
  assert.equal(mercadopago.requiresCredentials, false);
});

// --- the read, driven twice -----------------------------------------------------------------

console.log("\nlectura de la home: el tipo y el guion de la página dicen lo mismo");

for (const [name, fixture] of Object.entries(SCENARIOS)) {
  await checkAsync(`la lectura tipada y el guion inyectado coinciden (${name})`, async () => {
    const typed = await mercadopago.readInPage(typedPage(fixture.snapshot), new Date(fixture.nowMs));
    const injected = runInjectedRead(Object.keys(SCENARIOS).indexOf(name) + 1, fixture.snapshot, fixture.nowMs);
    assert.deepEqual(typed, injected, "las dos copias de la lectura no coinciden");
    assert.deepEqual(typed, fixture.expected);
  });
}

check("una fecha de cierre vacía nunca llega a una tarjeta", () => {
  assert.equal(SCENARIOS["home sin Cierra el"].expected.cards.length, 0);
  assert.equal(
    Object.values(SCENARIOS)
      .flatMap((fixture) => fixture.expected.cards)
      .some((card) => typeof card.closingDate !== "string" || card.closingDate.length === 0),
    false,
    "ninguna tarjeta puede salir sin fecha de cierre"
  );
});

// --- the generated collector script ---------------------------------------------------------

console.log("\nrecolector: guion de ego-browser para mercadopago");

const collector = collectorScript(mercadopago, null);
const collectorFile = path.join(tempDir, "mercadopago-collector.mjs");
fs.writeFileSync(collectorFile, collector, "utf8");

check("el guion generado parsea como módulo ES", () => {
  try {
    execFileSync(process.execPath, ["--check", collectorFile], { stdio: "pipe" });
  } catch (error) {
    throw new Error(String(error.stderr ?? error.message).slice(0, 300));
  }
});

check("no completa ningún formulario ni toca una credencial", () => {
  assert.equal(/\bfill\s*\(/.test(collector), false, "mercadopago nunca completa un campo");
  assert.equal(/\bclick\s*\(/.test(collector), false, "mercadopago nunca hace clic en un formulario");
  assert.equal(/CREDENTIALS/.test(collector), false, "el guion no lleva credenciales");
  assert.equal(collector.includes("#clave"), false);
  assert.equal(collector.includes("#datosusuario"), false);
});

check("abre la home, lee y cierra su espacio en un finally", () => {
  assert.match(collector, /createTaskSpace\("mercadopago-collector-" \+ Date\.now\(\)\)/);
  assert.match(collector, /await page\.goto\(LOGIN_URL\);/);
  assert.match(collector, /await waitForHome\(page\);/);
  assert.match(collector, /readInPage\(page, null\)/);
  assert.match(collector, /task\.finish\(\{ keep: \[\] \}\)/);
  assert.match(collector, /const LOGIN_URL = "https:\/\/www\.mercadopago\.com\.ar\/home";/);
});

/**
 * Runs the generated script with a stubbed `createTaskSpace` and `page`: the home text arrives as
 * the page's visible text and payload, and nothing else is allowed to happen.
 */
function collectorHarnessSource(fixture) {
  return `import fs from "node:fs";
import { pathToFileURL } from "node:url";

const scriptFile = process.argv[2];
const callsFile = process.argv[3];
const FIXTURE = ${JSON.stringify(fixture)};
const calls = { spaces: [], gotos: [], fills: [], clicks: [], finishes: [], evaluates: [] };

function pageHandle() {
  return {
    goto: async function (url) { calls.gotos.push(url); },
    waitForTimeout: async function () { return undefined; },
    waitForSelector: async function () { throw new Error("MercadoPago no tiene formulario"); },
    fill: async function (selector) { calls.fills.push(selector); },
    click: async function (locator) { calls.clicks.push(locator); },
    evaluate: async function (fn) {
      const source = String(fn);
      calls.evaluates.push(source.indexOf("querySelectorAll") >= 0 ? "snapshot" : "text");
      if (source.indexOf("querySelectorAll") >= 0) return FIXTURE.snapshot;
      return FIXTURE.snapshot.text;
    },
    fetch: async function () { throw new Error("MercadoPago no se lee por red"); },
  };
}

globalThis.createTaskSpace = async function (name) {
  calls.spaces.push(name);
  return {
    page: function () { return pageHandle(); },
    finish: async function (options) { calls.finishes.push(options); },
  };
};

await import(pathToFileURL(scriptFile).href);
fs.writeFileSync(callsFile, JSON.stringify(calls), "utf8");
`;
}

function runCollectorScript(fixture, index) {
  const harnessFile = path.join(tempDir, `collector-harness-${index}.mjs`);
  const callsFile = path.join(tempDir, `collector-calls-${index}.json`);
  fs.writeFileSync(harnessFile, collectorHarnessSource(fixture), "utf8");

  let stdout;
  try {
    stdout = execFileSync(process.execPath, [harnessFile, collectorFile, callsFile], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    throw new Error(`la ronda de mercadopago falló: ${String(error.stderr ?? error.message).slice(0, 500)}`);
  }
  const line = stdout
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .pop();
  return { payload: JSON.parse(line), calls: JSON.parse(fs.readFileSync(callsFile, "utf8")) };
}

// A pinned clock is not injectable into the generated script, so this fixture only asserts the
// round's shape; the year rule is covered by the differential above.
const round = runCollectorScript({ snapshot: { text: HOME_TEXT, html: HOME_HTML } }, 1);

check("la ronda navega a la home, lee la tarjeta y no completa nada", () => {
  assert.equal(round.payload.reason, "ok");
  assert.equal(round.payload.cards.length, 1);
  assert.equal(round.payload.cards[0].closingDate.slice(5), "12-27");
  assert.equal(round.payload.cards[0].balanceArs, 123456.78);
  assert.equal(round.payload.cards[0].dueDate, "");
  assert.deepEqual(round.payload.counts, { credit: 1, fetched: 1 });
  assert.deepEqual(round.calls.gotos, ["https://www.mercadopago.com.ar/home"]);
  assert.deepEqual(round.calls.fills, []);
  assert.deepEqual(round.calls.clicks, []);
  assert.equal(round.calls.spaces[0].startsWith("mercadopago-collector-"), true);
  assert.deepEqual(round.calls.finishes, [{ keep: [] }]);
});

const loggedOutRound = runCollectorScript({ snapshot: { text: "Ingresar Iniciar sesión", html: "" } }, 2);

check("una home deslogueada termina en no-session y cierra su espacio", () => {
  assert.equal(loggedOutRound.payload.reason, "no-session");
  assert.deepEqual(loggedOutRound.payload.cards, []);
  assert.deepEqual(loggedOutRound.calls.finishes, [{ keep: [] }]);
});

const brokenRound = runCollectorScript(
  { snapshot: { text: "Tarjeta de crédito Total hasta hoy $ 123.456 , 78", html: "" } },
  3
);

check("sin Cierra el el recolector falla cerrado y no escribe una tarjeta vacía", () => {
  assert.equal(brokenRound.payload.reason, "api-error");
  assert.deepEqual(brokenRound.payload.cards, []);
  assert.equal(typeof brokenRound.payload.error, "string");
  assert.equal(brokenRound.payload.error.length > 0, true);
});

// --- the collector without credentials -------------------------------------------------------

console.log("\nrecolector: mercadopago no pide credencial");

const mercadopagoCache = cacheFileFor("mercadopago");

await checkAsync("sin credencial guardada la ronda de mercadopago corre igual y escribe su caché", async () => {
  assert.equal(fs.existsSync(path.join(tempDir, "santander-cards-sd", "credentials.bin")), false);
  const outcome = await runCollector({
    providerId: "mercadopago",
    run: async () => ({ reason: "ok", cards: [EXPECTED_DEC_2026], counts: { credit: 1, fetched: 1 }, error: null }),
    now: () => new Date("2026-12-13T15:00:00.000Z"),
  });

  assert.equal(outcome.ok, true);
  assert.equal(outcome.provider, "mercadopago");
  assert.equal(outcome.reason, "ok");
  assert.equal(outcome.cachePath, mercadopagoCache);

  const written = JSON.parse(fs.readFileSync(mercadopagoCache, "utf8"));
  assert.equal(written.source, "login");
  assert.deepEqual(written.cards, [EXPECTED_DEC_2026]);
});

await checkAsync("santander sigue pidiendo credencial: sin ella no corre ninguna ronda", async () => {
  const outcome = await runCollector({
    providerId: "santander",
    run: async () => {
      throw new Error("no debería correr sin credencial");
    },
  });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.reason, "no-credentials");
});

// --- the face does not change ----------------------------------------------------------------

console.log("\nla tecla no cambia: C y M con datos, V con una raya");

check("un saldo nulo se sigue mostrando como raya", () => {
  assert.equal(formatThousands(null), "—");
});

check("una fecha vacía se sigue mostrando como raya", () => {
  const keySource = fs.readFileSync(path.join(binDir, "actions", "card-key.js"), "utf8");
  assert.match(keySource, /return match === null \? "—" :/, "shortDate ya no cae en la raya");
});

try {
  fs.rmSync(tempDir, { recursive: true, force: true });
} catch {
  // The temp directory is outside the repository; leaving it behind only wastes space.
}

if (failures > 0) {
  console.error(`\n${failures} comprobación(es) de MercadoPago fallaron.`);
  process.exit(1);
}
console.log(`\nTodas las comprobaciones de MercadoPago pasaron (${checks}).`);
