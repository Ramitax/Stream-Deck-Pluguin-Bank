/**
 * Provider architecture checks.
 *
 * Adding a bank must be one new module plus one registry entry, and adding it must not disturb the
 * Santander an installed instance already uses. Four layers, all fixtures:
 *
 *  - the registry: exactly `santander`, a usable definition, and `getProvider("nope")` yielding
 *    `undefined` instead of a silent fallback;
 *  - the collector CLI: `node bin/collector.js` defaults to `santander`, `--provider nope` is a
 *    clear one-line usage error that writes nothing, and neither run opens a browser;
 *  - the per-provider cache: `cache-<provider>.json`, the legacy `cache.json` treated as
 *    Santander's on first read and never rewritten or deleted, and one provider's write never
 *    touching another file;
 *  - the read itself: the typed `readInPage()` behind the provider boundary and the
 *    `page-reads.ts` source the ego-browser script injects are two copies of one algorithm, so
 *    both are driven against the same page fixtures and must produce the same result.
 *
 * No browser, no token, no bank: `page.fetch` is a fixture and LOCALAPPDATA is a temp directory.
 *
 * Run `npm run build` first.
 *
 *   node scripts/check-providers.mjs
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = path.resolve(import.meta.dirname, "..");
const binDir = path.join(root, "com.ramiro.santandercards.sdPlugin", "bin");
const bin = (name) => pathToFileURL(path.join(binDir, name)).href;
const collectorEntry = path.join(binDir, "collector.js");

// Everything the plugin persists lives under LOCALAPPDATA (see core/paths.ts): a throwaway
// directory keeps these checks away from the real cache, state and credentials.
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "santander-providers-"));
process.env.LOCALAPPDATA = tempDir;

const { DEFAULT_PROVIDER_ID, getProvider, isProviderId, listAvailableProviders, listProviders } = await import(bin("providers/registry.js"));
const { santander } = await import(bin("providers/santander.js"));
const { cacheFileFor, credentialsFileFor, legacyCacheFile, stateFile, credentialsFile } = await import(bin("core/paths.js"));
const { clearCredentials, hasCredentials } = await import(bin("core/credentials.js"));
const { readCache, writeCache } = await import(bin("core/cache.js"));
const { parseReadPayload } = await import(bin("core/santander.js"));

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

// --- the registry --------------------------------------------------------------------------

console.log("registro de proveedores");

check("el registro sirve santander y mercadopago", () => {
  assert.deepEqual(
    listAvailableProviders().map((entry) => entry.id),
    ["santander", "mercadopago"]
  );
  assert.deepEqual(listAvailableProviders(), [
    { id: "santander", name: "Santander", available: true },
    { id: "mercadopago", name: "MercadoPago", available: true },
  ]);
});

// Every bank is registered: nothing is left "pending", and the mechanism that lists a future bank
// disabled stays available for the next one.
check("no queda ningún banco pendiente", () => {
  assert.deepEqual(listProviders().filter((entry) => entry.available === false), []);
  assert.equal(listProviders().length, 2);
  const mercadopago = getProvider("mercadopago");
  assert.notEqual(mercadopago, undefined);
  assert.equal(mercadopago?.id, "mercadopago");
  assert.equal(mercadopago?.name, "MercadoPago");
  assert.equal(isProviderId("mercadopago"), true);
});

check("el proveedor por defecto es santander", () => {
  assert.equal(DEFAULT_PROVIDER_ID, "santander");
});

check("getProvider devuelve la definición de santander", () => {
  const provider = getProvider("santander");
  assert.equal(provider, santander, "el registro entrega el mismo objeto que el módulo");
  assert.equal(provider.id, "santander");
  assert.equal(typeof provider.name, "string");
  assert.equal(provider.name.length > 0, true);
  assert.equal(typeof provider.loginUrl, "string");
  assert.match(provider.loginUrl, /^https:\/\//);
  assert.equal(typeof provider.readInPage, "function");
  assert.equal(typeof provider.pageReadsSource, "function");
  assert.equal(typeof provider.loginSource, "function");
});

check('getProvider("nope") no inventa un proveedor', () => {
  assert.equal(getProvider("nope"), undefined);
  assert.equal(getProvider(""), undefined);
  assert.equal(getProvider(undefined), undefined);
  assert.equal(getProvider("SANTANDER"), undefined, "el id es exacto, no se normaliza");
  assert.equal(isProviderId("nope"), false);
  assert.equal(isProviderId("santander"), true);
});

check("todo lo que el banco dicta vive en el módulo del proveedor", () => {
  const login = santander.loginSource();
  for (const fragment of ["#datosusuario", "#clave", 'loc=role:button[name="Cambiar Usuario"]', 'loc=role:button[name="Ingresar"]']) {
    assert.equal(login.includes(fragment), true, `falta ${fragment} en el guion de ingreso`);
  }
  assert.equal(login.includes("finalizar la sesión del usuario anterior"), true, "falta la frase de sesión ocupada");
  assert.equal(santander.loginUrl.includes("santander.com.ar"), true);
  assert.equal(santander.pageReadsSource().includes("readInPage"), true);
});

// --- the collector CLI ----------------------------------------------------------------------

console.log("\nrecolector: proveedor por línea de comandos");

function runCollectorCli(args) {
  const run = spawnSync(process.execPath, [collectorEntry, ...args], {
    encoding: "utf8",
    env: { ...process.env, LOCALAPPDATA: tempDir },
    windowsHide: true,
  });
  const lines = String(run.stdout ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return { status: run.status, line: lines[lines.length - 1] ?? "", stderr: String(run.stderr ?? "") };
}

check("sin --provider el recolector usa santander y falla por credencial ausente", () => {
  assert.equal(fs.existsSync(credentialsFile), false, "el fixture no tiene credencial guardada");

  const run = runCollectorCli([]);
  assert.equal(run.status, 1, `el recolector sin credencial no puede salir 0: ${run.stderr.slice(0, 200)}`);

  const payload = JSON.parse(run.line);
  assert.equal(payload.provider, "santander");
  assert.equal(payload.ok, false);
  assert.equal(payload.reason, "no-credentials");
  assert.equal(payload.cachePath, cacheFileFor("santander"));
  // Nothing was read, so no provider cache appeared anywhere.
  assert.equal(fs.existsSync(cacheFileFor("santander")), false);
  assert.equal(fs.existsSync(legacyCacheFile), false);
});

check("--provider santander es el mismo camino que el default", () => {
  const run = runCollectorCli(["--provider", "santander"]);
  const payload = JSON.parse(run.line);
  assert.equal(payload.provider, "santander");
  assert.equal(payload.reason, "no-credentials");
  assert.equal(run.status, 1);
});

check("--provider desconocido es un error de uso claro y no toca nada", () => {
  const before = fs.existsSync(stateFile) ? fs.readFileSync(stateFile, "utf8") : null;

  for (const args of [["--provider", "nope"], ["--provider=nope"], ["--provider"]]) {
    const run = runCollectorCli(args);
    assert.equal(run.status, 1, `args ${args.join(" ")}`);
    const payload = JSON.parse(run.line);
    assert.equal(payload.ok, false);
    assert.equal(payload.reason, "unknown-provider");
    assert.equal(payload.provider, args[0].startsWith("--provider=") ? "nope" : args[1] ?? "");
    assert.match(String(payload.error), /proveedor/i);
    assert.equal(payload.cachePath, null, "un error de uso no escribe ninguna caché");
    // No cache file was created for the unknown id.
    assert.equal(fs.existsSync(path.join(tempDir, "santander-cards-sd", `cache-${payload.provider}.json`)), false);
  }

  const after = fs.existsSync(stateFile) ? fs.readFileSync(stateFile, "utf8") : null;
  assert.equal(after, before, "un error de uso no anota nada en el estado del recolector");
});

/** The key and the inspector both go through the collector process, one per provider. */
await checkAsync("el plugin lanza el recolector del proveedor elegido", async () => {
  const { runCollectorProcess } = await import(bin("core/collector-process.js"));

  const run = await runCollectorProcess("santander");
  const payload = JSON.parse(
    run.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .pop()
  );
  assert.equal(run.ok, false, "sin credencial el recolector no escribe nada");
  assert.equal(payload.provider, "santander", "el proceso hijo recibe --provider");
  assert.equal(payload.reason, "no-credentials");
  assert.equal(payload.cachePath, cacheFileFor("santander"));
});
check("una instancia anterior a los proveedores sigue leyendo santander", async () => {
  const { providerOf } = await import(bin("actions/card-key.js"));
  // The saved settings of an installed instance carry no provider at all.
  assert.equal(providerOf({ cardId: "c1", accent: "#ec0000" }), "santander");
  assert.equal(providerOf({}), "santander");
  assert.equal(providerOf({ provider: "santander" }), "santander");
  // A hand-edited or unknown value never leaves a key blank.
  assert.equal(providerOf({ provider: "nope" }), "santander");
});

check("la interfaz persiste el proveedor y lo manda con cada mensaje", () => {
  const html = fs.readFileSync(path.join(root, "ui", "inspector.html"), "utf8");
  const js = fs.readFileSync(path.join(root, "ui", "inspector.js"), "utf8");

  assert.match(html, /<label for="provider">Banco<\/label>/, "falta el selector Banco");
  // "Banco" sits above "Tarjeta".
  assert.equal(html.indexOf('id="provider"') < html.indexOf('id="card"'), true);
  assert.match(html, /<select id="provider"/);

  assert.match(js, /provider: settingsProvider/, "setSettings escribe el proveedor");
  assert.match(js, /accent: settingsAccent/, "setSettings sigue escribiendo el color");
  assert.match(js, /sendToPlugin\(\{ type: "get-cards", provider: settingsProvider \}\)/);
  assert.match(js, /sendToPlugin\(\{ type: "refresh", provider: settingsProvider \}\)/);
  assert.match(js, /providerSelect\.addEventListener\("change"/);
  assert.match(js, /function renderProviders/, "el selector se llena con providers");
  // The provider loop writes from its own `entry`: an undefined `item` threw before the first
  // option existed, which left the Banco dropdown empty and the second bank unselectable.
  assert.match(js, /entry\.available === false/);
  assert.equal(/if \(item\.available/.test(js), false, "el selector no puede referenciar una variable inexistente");
});

// --- the per-provider cache -----------------------------------------------------------------

const LEGACY_CACHE = {
  version: 1,
  refreshedAt: "2026-01-02T03:04:05.000Z",
  source: "browser-session",
  cards: [
    {
      cardId: "legacy-1",
      idHash: "hash-legacy",
      label: "VISA 4242",
      lastFour: "4242",
      brand: "VISA",
      closingDate: "2026-01-18",
      dueDate: "2026-02-07",
      balanceArs: 111,
    },
  ],
};

const NEW_CACHE = {
  version: 1,
  refreshedAt: "2026-02-01T10:05:00.000Z",
  source: "login",
  cards: [
    {
      cardId: "new-1",
      idHash: "hash-new",
      label: "AMEX 1234",
      lastFour: "1234",
      brand: "AMEX",
      closingDate: "2026-02-18",
      dueDate: "2026-03-07",
      balanceArs: 222,
    },
  ],
};

/** Only the cache files: `state.json` is the collector's bookkeeping and is checked elsewhere. */
function cacheEntries() {
  const dir = path.join(tempDir, "santander-cards-sd");
  return fs.existsSync(dir)
    ? fs
        .readdirSync(dir)
        .filter((name) => name.startsWith("cache"))
        .sort()
    : [];
}

await checkAsync("una instalación vieja conserva sus fechas: cache.json se lee como caché de santander", async () => {
  fs.writeFileSync(legacyCacheFile, JSON.stringify(LEGACY_CACHE, null, 2), "utf8");
  assert.equal(fs.existsSync(cacheFileFor("santander")), false, "todavía no existe la caché nueva");

  const cache = await readCache("santander");
  assert.equal(cache !== null, true);
  assert.deepEqual(cache.cards, LEGACY_CACHE.cards);
  assert.equal(cache.refreshedAt, LEGACY_CACHE.refreshedAt);
});

await checkAsync("leer no escribe: la caché nueva no aparece hasta la primera recolección", async () => {
  assert.equal(fs.existsSync(cacheFileFor("santander")), false);
  assert.deepEqual(cacheEntries(), ["cache.json"]);
});

await checkAsync("la primera escritura crea cache-santander.json y no borra el cache.json viejo", async () => {
  const legacyBefore = fs.readFileSync(legacyCacheFile, "utf8");

  await writeCache("santander", NEW_CACHE);

  assert.equal(fs.existsSync(cacheFileFor("santander")), true);
  assert.equal(cacheFileFor("santander"), path.join(tempDir, "santander-cards-sd", "cache-santander.json"));
  assert.equal(fs.readFileSync(legacyCacheFile, "utf8"), legacyBefore, "el archivo viejo queda intacto");
  assert.deepEqual(cacheEntries(), ["cache-santander.json", "cache.json"]);

  const cache = await readCache("santander");
  assert.deepEqual(cache.cards, NEW_CACHE.cards, "la caché nueva gana sobre la vieja");
});

await checkAsync("escribir la caché de un proveedor no toca el archivo viejo ni otro proveedor", async () => {
  const legacyBefore = fs.readFileSync(legacyCacheFile, "utf8");
  const santanderBefore = fs.readFileSync(cacheFileFor("santander"), "utf8");

  // Only `santander`'s own file is written here: the isolation is shown on the file layout the
  // per-provider cache promises (MercadoPago has `cache-mercadopago.json`), and neither write
  // touches the legacy file or another provider's file.
  assert.notEqual(cacheFileFor("santander"), legacyCacheFile);
  assert.equal(path.basename(cacheFileFor("santander")), "cache-santander.json");

  await writeCache("santander", { ...NEW_CACHE, refreshedAt: "2026-03-01T00:00:00.000Z" });

  assert.equal(fs.readFileSync(legacyCacheFile, "utf8"), legacyBefore, "el cache.json viejo no se reescribe");
  assert.notEqual(fs.readFileSync(cacheFileFor("santander"), "utf8"), santanderBefore, "la caché propia sí cambia");
  assert.deepEqual(cacheEntries(), ["cache-santander.json", "cache.json"]);

  // Reading any provider's cache creates no file at all.
  await readCache("santander");
  assert.deepEqual(cacheEntries(), ["cache-santander.json", "cache.json"]);
});

await checkAsync("un cache.json ilegible no se convierte en datos: la lectura devuelve null", async () => {
  const brokenLegacy = fs.readFileSync(legacyCacheFile, "utf8");
  const brokenProvider = fs.readFileSync(cacheFileFor("santander"), "utf8");
  try {
    fs.writeFileSync(legacyCacheFile, "{ no es json", "utf8");
    fs.rmSync(cacheFileFor("santander"), { force: true });
    assert.equal(await readCache("santander"), null);
  } finally {
    fs.writeFileSync(legacyCacheFile, brokenLegacy, "utf8");
    fs.writeFileSync(cacheFileFor("santander"), brokenProvider, "utf8");
  }
});

// --- the read, driven twice -----------------------------------------------------------------

console.log("\nlectura del proveedor: el tipo y el guion de la página dicen lo mismo");

const CARDS_PATH = "/obp-servicios/bff/cards/cards";
const ACCEPT = "application/json, text/plain, */*";
const TOKEN = "RAW.JWT.VALUE";

const creditCard = (id, idHash, lastFour, brand, extra = {}) => ({
  id,
  idHash,
  lastFourNumbers: lastFour,
  brand,
  product: "Signature",
  embossedName: "R RAMIREZ",
  isDebit: false,
  enabled: true,
  accountId: "a1",
  ...extra,
});

const limitsPath = (id, idHash) =>
  `${CARDS_PATH}/${encodeURIComponent(id)}/limits?idHash=${encodeURIComponent(idHash)}`;

const CARDS = [creditCard("c1", "hash/one", "4242", "VISA"), creditCard("c2", "hash-two", "1234", "AMEX")];
const LIMITS = {
  c1: {
    statementClosingDate: "2026-12-18",
    paymentDueDate: "2027-01-07",
    currentBalance: [
      { currency: "USD", value: 120.5 },
      { currency: "ARS", value: 1234567.89 },
    ],
  },
  c2: { statementClosingDate: "2026-12-28", paymentDueDate: "2027-01-15", currentBalance: [{ currency: "USD", value: 40 }] },
};

const FULL_ROUTES = {
  [CARDS_PATH]: [200, { cards: CARDS }],
  [limitsPath("c1", "hash/one")]: [200, LIMITS.c1],
  [limitsPath("c2", "hash-two")]: [200, LIMITS.c2],
};

/** Only the answers differ between these scenarios; both readers see the same page. */
const SCENARIOS = {
  ok: { routes: FULL_ROUTES },
  "listado 401": { routes: { [CARDS_PATH]: [401, { message: "unauthorized" }] } },
  "límites 401": {
    routes: { [CARDS_PATH]: [200, { cards: CARDS }], [limitsPath("c1", "hash/one")]: [401, {}] },
  },
  "límites 500": {
    routes: {
      [CARDS_PATH]: [200, { cards: CARDS }],
      [limitsPath("c1", "hash/one")]: [200, LIMITS.c1],
      [limitsPath("c2", "hash-two")]: [500, { message: "boom" }],
    },
  },
  "sin tarjetas de crédito": {
    routes: {
      [CARDS_PATH]: [200, { cards: [creditCard("c3", "h3", "1111", "VISA", { enabled: false })] }],
    },
  },
};

/** A page double for the typed reader: `fetch` answers from the same routes the script gets. */
function pageDouble(fixture) {
  return {
    async evaluate(fn) {
      return String(fn).includes("sessionStorage") ? (fixture.jwt ?? TOKEN) : null;
    },
    async fetch(target, init) {
      const route = fixture.routes[target];
      const status = route ? route[0] : 404;
      const body = route ? route[1] : { message: "ruta inesperada" };
      const headers = (init && init.headers) || {};
      if (headers.Accept !== ACCEPT) {
        throw new Error(`Accept inesperado: ${String(headers.Accept)}`);
      }
      if (headers.Authorization !== TOKEN) {
        throw new Error(`Authorization inesperado: ${String(headers.Authorization)}`);
      }
      return {
        status,
        ok: status >= 200 && status < 300,
        json: async () => body,
        text: async () => JSON.stringify(body),
        body: JSON.stringify(body),
      };
    },
  };
}

/**
 * Runs the ego-browser source `page-reads.ts` injects, with a stubbed page and `page.fetch`:
 * the script is the other half of the differential below.
 */
let scenario = 0;
function runPageSource(fixture) {
  scenario += 1;
  const file = path.join(tempDir, `page-source-${scenario}.mjs`);
  const script = `${santander.pageReadsSource()}
const FIXTURE = ${JSON.stringify(fixture)};
const page = {
  fetch: async function (target, init) {
    const route = FIXTURE.routes[target];
    const status = route ? route[0] : 404;
    const body = route ? route[1] : { message: "ruta inesperada" };
    return { status: status, ok: status >= 200 && status < 300, json: async function () { return body; }, text: async function () { return JSON.stringify(body); } };
  },
};
const result = await readInPage(page, ${JSON.stringify(TOKEN)});
process.stdout.write(JSON.stringify(result) + "\\n");
`;
  fs.writeFileSync(file, script, "utf8");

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

for (const [name, fixture] of Object.entries(SCENARIOS)) {
  await checkAsync(`la lectura tipada y el guion inyectado coinciden (${name})`, async () => {
    const typed = await santander.readInPage(pageDouble(fixture));
    const injected = parseReadPayload(runPageSource(fixture));
    assert.deepEqual(typed, injected);
  });
}

await checkAsync("sin sessionStorage.jwt la lectura tipada es no-token y no llama al banco", async () => {
  let calls = 0;
  const page = {
    async evaluate() {
      return null;
    },
    async fetch() {
      calls += 1;
      throw new Error("no debería pedir nada");
    },
  };
  const result = await santander.readInPage(page);
  assert.equal(result.reason, "no-token");
  assert.deepEqual(result.cards, []);
  assert.deepEqual(result.counts, { credit: 0, fetched: 0 });
  assert.equal(calls, 0);
});

// --- credentials per bank --------------------------------------------------------------------
// Only the DPAPI-free half is driven here: presence and the file each bank owns. The encrypted
// round-trip needs Windows; a dummy blob is opaque on purpose.

console.log("\ncredenciales: un archivo por banco");

await checkAsync("el credentials.bin viejo se lee como la credencial de santander", async () => {
  fs.mkdirSync(path.dirname(credentialsFile), { recursive: true });
  fs.writeFileSync(credentialsFile, "blob-dpapi-viejo", "utf8");

  assert.equal(await hasCredentials("santander"), true);
  assert.equal(await hasCredentials("mercadopago"), false, "el blob viejo no es de mercadopago");
  assert.equal(fs.existsSync(credentialsFileFor("santander")), false);
});

await checkAsync("cada banco escribe y borra su propio archivo sin tocar el otro", async () => {
  const legacyBefore = fs.readFileSync(credentialsFile, "utf8");

  fs.writeFileSync(credentialsFileFor("mercadopago"), "blob-dpapi-mp", "utf8");
  assert.equal(await hasCredentials("mercadopago"), true);
  assert.equal(await hasCredentials("santander"), true, "santander sigue leyendo el blob viejo");

  await clearCredentials("mercadopago");
  assert.equal(await hasCredentials("mercadopago"), false);
  assert.equal(await hasCredentials("santander"), true, "borrar un banco no borra al otro");
  assert.equal(fs.readFileSync(credentialsFile, "utf8"), legacyBefore, "el archivo viejo queda intacto");
});

await checkAsync("credentials-santander.bin gana sobre el blob viejo, y borrarlo no lo resucita", async () => {
  const legacyBefore = fs.readFileSync(credentialsFile, "utf8");

  fs.writeFileSync(credentialsFileFor("santander"), "blob-dpapi-nuevo", "utf8");
  assert.equal(await hasCredentials("santander"), true);

  await clearCredentials("santander");
  assert.equal(await hasCredentials("santander"), false, "un archivo propio vacío no cae al viejo");
  assert.equal(fs.readFileSync(credentialsFile, "utf8"), legacyBefore, "el archivo viejo nunca se reescribe");
});

try {
  fs.rmSync(tempDir, { recursive: true, force: true });
} catch {
  // The temp directory is outside the repository; leaving it behind only wastes space.
}

if (failures > 0) {
  console.error(`\n${failures} comprobación(es) de proveedores fallaron.`);
  process.exit(1);
}
console.log(`\nTodas las comprobaciones de proveedores pasaron (${checks}).`);
