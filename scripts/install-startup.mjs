/**
 * Registers the startup collector as a Windows Scheduled Task.
 *
 * The collector is the only component that logs in and reads the bank, so it is the only thing that
 * runs at logon. The Stream Deck plugin then just reads the cache it leaves behind.
 *
 * Usage:
 *   node scripts/install-startup.mjs            # create/update the task (no admin rights)
 *   node scripts/install-startup.mjs --status   # report whether it exists and its last result
 *   node scripts/install-startup.mjs --remove   # delete the task
 *
 * The task is imported from XML through `schtasks.exe` so it can be marked hidden and so its
 * principal is the current user with least privilege. `--status` never writes anything and never
 * creates the task: creating it stays the user's decision.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TASK_NAME = "SantanderCardsCollector";
const projectRoot = path.resolve(import.meta.dirname, "..");
const collectorPath = path.join(
  projectRoot,
  "com.ramiro.santandercards.sdPlugin",
  "bin",
  "collector.js"
);
const nodePath = process.execPath;
/** Deterministic so `--status` can report the exact command without writing it. */
const xmlPath = path.join(os.tmpdir(), "santander-cards-collector-task.xml");

function isWindows() {
  return process.platform === "win32";
}

/** `DOMINIO\usuario`, the form schtasks expects in the task principal. */
function currentUser() {
  const domain = process.env.USERDOMAIN;
  const user = os.userInfo().username;
  return domain && domain.length > 0 ? `${domain}\\${user}` : user;
}

function escapeXml(value) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * The task XML: logon trigger for the current user, least privilege, hidden, no battery/network
 * preconditions (the dates are just as valid on battery), one instance at a time. The 15 s delay
 * gives the network and ego lite a moment after the desktop appears.
 */
function taskXml() {
  const user = escapeXml(currentUser());
  const command = escapeXml(nodePath);
  const args = escapeXml(`"${collectorPath}"`);
  const workingDirectory = escapeXml(path.dirname(collectorPath));

  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>Recolecta las fechas de las tarjetas Santander al iniciar sesión y escribe la caché del plugin.</Description>
    <URI>\\${TASK_NAME}</URI>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>${user}</UserId>
      <Delay>PT15S</Delay>
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>${user}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>false</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings>
      <StopOnIdleEnd>false</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>true</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT5M</ExecutionTimeLimit>
    <Priority>7</Priority>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${command}</Command>
      <Arguments>${args}</Arguments>
      <WorkingDirectory>${workingDirectory}</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
`;
}

function createArgs() {
  return ["/Create", "/TN", TASK_NAME, "/XML", xmlPath, "/F"];
}

function queryArgs() {
  return ["/Query", "/TN", TASK_NAME, "/FO", "LIST", "/V"];
}

function removeArgs() {
  return ["/Delete", "/TN", TASK_NAME, "/F"];
}

function quote(value) {
  return /[\s"]/.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value;
}

/** The exact command line the script builds, for the report. */
function commandLine(args) {
  return ["schtasks.exe", ...args].map(quote).join(" ");
}

function runSchtasks(args) {
  return execFileSync("schtasks.exe", args, {
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function normalize(value) {
  return value
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .trim();
}

/**
 * Reads a field out of `schtasks /FO LIST /V`. Labels are localized (Spanish Windows says
 * "Último resultado"), so matching is accent-insensitive and ASCII-only fragments are used.
 */
function fieldValue(output, labels) {
  for (const line of output.split(/\r?\n/)) {
    const separator = line.indexOf(":");
    if (separator === -1) {
      continue;
    }
    const label = normalize(line.slice(0, separator));
    if (labels.some((candidate) => label.includes(candidate))) {
      return line.slice(separator + 1).trim();
    }
  }
  return null;
}

function reportAbsent() {
  console.log(`La tarea programada "${TASK_NAME}" no existe. No se creó nada.`);
  console.log(`Comando de alta (no ejecutado): ${commandLine(createArgs())}`);
}

function status() {
  let output;
  try {
    output = runSchtasks(queryArgs());
  } catch {
    // schtasks exits non-zero when the task is not registered; that is an answer, not a crash.
    reportAbsent();
    return 0;
  }

  const state = fieldValue(output, ["status", "estado"]);
  const lastResult = fieldValue(output, ["last result", "resultado"]);
  console.log(`La tarea programada "${TASK_NAME}" existe.`);
  console.log(`Estado: ${state ?? "(no se pudo leer)"}`);
  console.log(`Último resultado: ${lastResult ?? "(no se pudo leer)"}`);
  console.log(`Comando de alta: ${commandLine(createArgs())}`);
  return 0;
}

function create() {
  if (!fs.existsSync(collectorPath)) {
    console.error(`Falta ${collectorPath}. Corré "npm run build" antes de instalar.`);
    return 1;
  }

  console.log(`Comando: ${commandLine(createArgs())}`);
  const xml = taskXml();

  try {
    // schtasks exports/imports this XML as UTF-16 LE with a BOM.
    fs.writeFileSync(xmlPath, `\uFEFF${xml}`, "utf16le");
    runSchtasks(createArgs());
  } catch (error) {
    const detail = `${error.stderr ?? ""} ${error.stdout ?? ""} ${error.message ?? ""}`.trim();
    console.error(`No se pudo crear la tarea: ${detail.slice(0, 400)}`);
    return 1;
  } finally {
    try {
      fs.rmSync(xmlPath, { force: true });
    } catch {
      // A leftover temp file is harmless; the task is already registered or the attempt failed.
    }
  }

  console.log(`Tarea creada: "${TASK_NAME}" corre al iniciar sesión, oculta, sin privilegios de administrador.`);
  console.log(`Ejecuta: "${nodePath}" "${collectorPath}"`);
  return 0;
}

function remove() {
  console.log(`Comando: ${commandLine(removeArgs())}`);
  try {
    runSchtasks(removeArgs());
  } catch (error) {
    const detail = `${error.stderr ?? ""} ${error.stdout ?? ""} ${error.message ?? ""}`.trim();
    if (/no se encuentra|not find|cannot find|no existe|does not exist/i.test(detail)) {
      reportAbsent();
      return 0;
    }
    console.error(`No se pudo borrar la tarea: ${detail.slice(0, 400)}`);
    return 1;
  }
  console.log(`Tarea borrada: "${TASK_NAME}".`);
  return 0;
}

if (!isWindows()) {
  console.error("Este instalador sólo funciona en Windows.");
  process.exit(1);
}

const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  console.log("Uso: node scripts/install-startup.mjs [--status | --remove]");
  process.exit(0);
}
if (args.includes("--status")) {
  process.exit(status());
}
if (args.includes("--remove")) {
  process.exit(remove());
}

process.exit(create());
