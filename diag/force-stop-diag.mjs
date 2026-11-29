// Temporary Windows diagnostics (round 2): fresh processes, like node --test.
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { powershell, snapshot, birthMs, stats, fmt } from "./lib.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const timerScript = `
$ErrorActionPreference = 'Stop'
Add-Type -Namespace W -Name N -MemberDefinition '[DllImport("ntdll.dll")] public static extern int NtQueryTimerResolution(out uint coarsest, out uint finest, out uint current);'
$coarsest = 0; $finest = 0; $current = 0
[W.N]::NtQueryTimerResolution([ref]$coarsest, [ref]$finest, [ref]$current) | Out-Null
@{ coarsestMs = $coarsest / 10000; finestMs = $finest / 10000; currentMs = $current / 10000 } | ConvertTo-Json -Compress
`;
const timer = async (label) =>
  console.log(`[T] ${label}: ${JSON.stringify(await powershell(timerScript))}`);

async function probes(count) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "diag-probe-"));
  const bat = path.join(dir, "wait.bat");
  await fs.writeFile(bat, "@echo off\r\npause >nul\r\n");
  const running = [];
  for (let index = 0; index < count; index++) {
    const probe = spawn(process.execPath, [path.join(here, "probe-window.mjs"), bat], {
      windowsHide: true,
      stdio: ["pipe", "pipe", "inherit"],
    });
    const lines = readline.createInterface({ input: probe.stdout });
    const [line] = await once(lines, "line");
    running.push({ probe, ...JSON.parse(line) });
    await sleep(Math.floor(Math.random() * 40));
  }
  const rows = new Map((await snapshot()).map((row) => [row.pid, row]));
  const floor = [],
    ceil = [],
    fractions = [];
  let below = 0,
    above = 0,
    missing = 0;
  for (const item of running) {
    const row = rows.get(item.pid);
    if (!row) {
      missing++;
      continue;
    }
    const birth = birthMs(row);
    floor.push(birth - item.a);
    ceil.push(item.b + 1 - birth);
    fractions.push(Number(BigInt(row.createdAt) % 10000n));
    if (birth < item.a) below++;
    else if (birth >= item.b + 1) above++;
  }
  console.log(
    `[P] ${count} fresh processes: outside window ${below + above} (before spawnedAt ${below}, at/after createdAt+1ms ${above}), missing ${missing}`,
  );
  console.log(`[P] birth - spawnedAt (ms): ${stats(floor)}`);
  console.log(`[P] createdAt+1 - birth (ms): ${stats(ceil)}`);
  console.log(`[P] sub-ms tick fractions of creation times: ${fractions.slice(0, 16).join(",")}`);
  for (const { probe } of running) probe.stdin.end();
  await sleep(1000);
  for (const { probe } of running) if (probe.exitCode === null) probe.kill();
  return { count, below, above, missing };
}

async function run(executable, args, label) {
  const child = spawn(executable, args, {
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  const [code] = await once(child, "close");
  return { code, output, label };
}

console.log(
  `node ${process.version} on ${os.type()} ${os.release()} with ${os.availableParallelism()} CPUs`,
);
await timer("start");
const p = [];
for (let round = 1; round <= 2; round++) p.push(await probes(40));
await timer("after probes");

const replays = [];
for (let iteration = 1; iteration <= 20; iteration++) {
  const result = await run(process.execPath, [path.join(here, "replay-once.mjs"), String(iteration)], "replay");
  const lines = result.output.split(/\r?\n/);
  for (const line of lines.filter((line) => line.startsWith("[B]"))) console.log(line);
  const last = lines.find((line) => line.startsWith("[RESULT]"));
  replays.push(last ? JSON.parse(last.slice(9)) : { verdict: `CRASH ${result.code}` });
}

const realTests = [];
for (let iteration = 1; iteration <= 10; iteration++) {
  const result = await run(
    process.execPath,
    [
      "--test",
      "--test-timeout=60000",
      "--test-reporter=spec",
      "--test-name-pattern=real Windows Force Stop",
      path.join(here, "..", "server", "force-stop.test.mjs"),
    ],
    "real test",
  );
  realTests.push(result.code);
  if (result.code !== 0)
    console.log(
      `[S] #${iteration} failed:\n${result.output
        .split(/\r?\n/)
        .filter((line) => /Panel|503|✖|Error/.test(line))
        .slice(0, 30)
        .join("\n")}`,
    );
}
await timer("end");
console.log(`[SUMMARY] P ${JSON.stringify(p)}`);
console.log(
  `[SUMMARY] R pass=${replays.filter((r) => r.verdict === "PASS").length} fail=${replays.filter((r) => r.verdict === "FAIL").length} other=${replays.filter((r) => !["PASS", "FAIL"].includes(r.verdict)).length} cmdExitedBeforeForceStop=${replays.filter((r) => r.exitBeforeForce).length} rootOutsideWindow=${replays.filter((r) => r.root && (r.root.birthMinusStartedAt < 0 || r.root.trackerCreatedAtPlus1MinusBirth <= 0)).length}`,
);
console.log(
  `[SUMMARY] S real test exit codes ${JSON.stringify(realTests)} failures=${realTests.filter((code) => code !== 0).length}`,
);
console.log(`[SUMMARY] fmt check ${fmt(1.23456)}`);
process.exit(0);
