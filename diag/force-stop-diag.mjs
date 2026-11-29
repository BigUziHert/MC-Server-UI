// Temporary Windows diagnostics for the intermittent real Force Stop test.
// A: does a process's kernel creation time fall inside the Date.now() window
//    that windows-process-tree.mjs requires around spawn()?
// B: replay the real test scenario and record whether cmd.exe exits before
//    Force Stop, and where the root's creation time falls.
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createPanel } from "../server/index.mjs";
import { createWindowsProcessTree } from "../server/windows-process-tree.mjs";

const EPOCH = 621355968000000000n;
const cmdPath = path.win32.join(
  process.env.SystemRoot || "C:\\Windows",
  "System32",
  "cmd.exe",
);
const psPath = path.win32.join(
  process.env.SystemRoot || "C:\\Windows",
  "System32",
  "WindowsPowerShell",
  "v1.0",
  "powershell.exe",
);
const snapshotScript = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$rows = @(Get-CimInstance Win32_Process -ErrorAction Stop | ForEach-Object {
  if ($_.ProcessId -gt 4) {
    if ($null -eq $_.CreationDate) { throw 'A process creation time is unavailable.' }
    @{ pid = [int]$_.ProcessId; parentPid = [int]$_.ParentProcessId; createdAt = $_.CreationDate.ToUniversalTime().Ticks.ToString(); name = [string]$_.Name }
  }
})
@{ processes = $rows } | ConvertTo-Json -Compress -Depth 4
`;

function powershell(script, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const helper = spawn(
      psPath,
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-EncodedCommand",
        Buffer.from(script, "utf16le").toString("base64"),
      ],
      { shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "",
      stderr = "";
    helper.stdout.on("data", (chunk) => (stdout += chunk));
    helper.stderr.on("data", (chunk) => (stderr += chunk));
    const timer = setTimeout(() => {
      helper.kill();
      reject(new Error("PowerShell timed out"));
    }, timeoutMs);
    helper.once("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(`PowerShell ${code}: ${stderr}`));
      try {
        resolve(JSON.parse(stdout.replace(/^\uFEFF/, "").trim()));
      } catch (cause) {
        reject(cause);
      }
    });
  });
}
const snapshot = async () => (await powershell(snapshotScript)).processes;
const birthMs = (row) => Number(BigInt(row.createdAt) - EPOCH) / 10000;
const fmt = (n) => (Number.isFinite(n) ? n.toFixed(3) : String(n));
const stats = (values) => {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return "n/a";
  const q = (p) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
  return `min ${fmt(sorted[0])} p10 ${fmt(q(0.1))} p50 ${fmt(q(0.5))} p90 ${fmt(q(0.9))} max ${fmt(sorted.at(-1))}`;
};

async function measureWindow(label, count, launch) {
  const samples = [];
  for (let index = 0; index < count; index++) {
    await sleep(Math.floor(Math.random() * 17));
    const spawnedAt = Date.now();
    const p0 = performance.now();
    const child = launch();
    const createdAt = Date.now();
    samples.push({ child, spawnedAt, createdAt, spawnMs: performance.now() - p0 });
  }
  const rows = await snapshot();
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  let below = 0,
    above = 0,
    missing = 0;
  const floor = [],
    ceil = [],
    spawnMs = [];
  for (const sample of samples) {
    const row = byPid.get(sample.child.pid);
    spawnMs.push(sample.spawnMs);
    if (!row) {
      missing++;
      continue;
    }
    const birth = birthMs(row);
    floor.push(birth - sample.spawnedAt);
    ceil.push(sample.createdAt + 1 - birth);
    if (birth < sample.spawnedAt) below++;
    else if (birth >= sample.createdAt + 1) above++;
  }
  console.log(
    `[A] ${label}: ${count} spawns, outside window ${below + above} (before spawnedAt ${below}, at/after createdAt+1ms ${above}), missing ${missing}`,
  );
  console.log(`[A] ${label}: birth - spawnedAt (ms): ${stats(floor)}`);
  console.log(`[A] ${label}: createdAt+1 - birth (ms): ${stats(ceil)}`);
  console.log(`[A] ${label}: spawn() duration (ms): ${stats(spawnMs)}`);
  for (const { child } of samples) {
    try {
      child.stdin?.end();
    } catch {}
  }
  await sleep(500);
  for (const { child } of samples) {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill();
      } catch {}
    }
  }
  return { outside: below + above, below, above, count };
}

async function partA() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "diag-window-"));
  const bat = path.join(dir, "wait.bat");
  await fs.writeFile(bat, "@echo off\r\npause >nul\r\n");
  const viaCmd = () =>
    spawn(cmdPath, ["/d", "/v:off", "/s", "/c", `""${bat}""`], {
      cwd: dir,
      shell: false,
      windowsHide: true,
      windowsVerbatimArguments: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
  const viaNode = () =>
    spawn(process.execPath, ["-e", "process.stdin.resume()"], {
      windowsHide: true,
      stdio: ["pipe", "ignore", "ignore"],
    });
  const results = [];
  results.push(await measureWindow("cmd.exe run like the panel", 60, viaCmd));
  results.push(await measureWindow("node.exe direct", 20, viaNode));
  // Repeat while another process requests 1 ms timer resolution.
  const raiser = spawn(
    psPath,
    [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "Add-Type -Namespace W -Name T -MemberDefinition '[DllImport(\"winmm.dll\")] public static extern uint timeBeginPeriod(uint p);'; [W.T]::timeBeginPeriod(1) | Out-Null; Write-Output ready; Start-Sleep -Seconds 120",
    ],
    { windowsHide: true, stdio: ["ignore", "pipe", "inherit"] },
  );
  await new Promise((resolve) => {
    let text = "";
    raiser.stdout.on("data", (chunk) => {
      text += chunk;
      if (text.includes("ready")) resolve();
    });
    setTimeout(resolve, 20000);
  });
  results.push(
    await measureWindow("cmd.exe while another process holds timeBeginPeriod(1)", 60, viaCmd),
  );
  raiser.kill();
  await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  return results;
}

async function replay(iteration) {
  const root = await fs.mkdtemp(
    path.join(await fs.realpath(os.tmpdir()), "diag-force-stop-real-"),
  );
  const serverDir = path.join(root, "server");
  await fs.mkdir(serverDir);
  await fs.writeFile(path.join(serverDir, "eula.txt"), "eula=true\n");
  await fs.writeFile(
    path.join(serverDir, "run.bat"),
    `@echo off\r\n"${process.execPath}" "%~dp0hung-server.mjs"\r\npause\r\n`,
  );
  await fs.writeFile(
    path.join(serverDir, "hung-server.mjs"),
    `
import { createInterface } from 'node:readline';
import { writeFileSync } from 'node:fs';
writeFileSync('server.pid', String(process.pid));
setInterval(() => {}, 1000);
console.log('[Server thread/INFO]: Done (1.0s)! For help, type "help"');
createInterface({ input: process.stdin }).on('line', (line) => {
  if (line.trim() === 'stop') console.log('[Server thread/INFO]: Stopping server');
});
`,
  );
  const info = { iteration, snapshots: [] };
  let child;
  const panel = await createPanel({
    dataDir: path.join(root, "panel"),
    serverDir,
    mode: "live",
    existingServerDir: true,
    launchType: "script",
    launchScript: "run.bat",
    useEnvironment: false,
    scheduler: false,
    stopTimeoutMs: 20,
    forceStopTimeoutMs: 20000,
    telemetry: { reset() {}, sample: async () => ({ available: false }) },
    publicAddress: { resolve: async () => null },
    spawnServer: (...args) => {
      child = spawn(...args);
      return child;
    },
    createWindowsProcessTree: (tracked, settings) => {
      info.startedAt = settings.startedAt;
      info.trackerCreatedAt = Date.now();
      info.rootPid = tracked.pid;
      tracked.once("exit", (code, signal) => {
        info.exitAt = Date.now();
        info.exit = [code, signal];
      });
      tracked.once("close", () => (info.closeAt = Date.now()));
      return createWindowsProcessTree(tracked, {
        ...settings,
        readSnapshot: async () => {
          const startedAt = Date.now();
          const exitedBefore = info.exitAt !== undefined;
          const rows = await snapshot();
          const rootRow = rows.find((row) => row.pid === tracked.pid);
          info.snapshots.push({
            startedAt,
            finishedAt: Date.now(),
            exitedBefore,
            exitedAfter: info.exitAt !== undefined,
            root: rootRow
              ? {
                  name: rootRow.name,
                  birthMinusStartedAt: birthMs(rootRow) - info.startedAt,
                  trackerCreatedAtPlus1MinusBirth:
                    info.trackerCreatedAt + 1 - birthMs(rootRow),
                }
              : null,
            children: rows
              .filter((row) => row.parentPid === tracked.pid)
              .map((row) => `${row.name}:${row.pid}`),
          });
          return rows.map(({ name, ...row }) => row);
        },
      });
    },
  });
  const listener = await new Promise((resolve) => {
    const server = panel.app.listen(0, "127.0.0.1", () => resolve(server));
  });
  const request = async (route, init = {}) => {
    const response = await fetch(
      `http://127.0.0.1:${listener.address().port}${route}`,
      { ...init, headers: { "Content-Type": "application/json" } },
    );
    return { status: response.status, body: await response.json() };
  };
  const post = (body) =>
    request("/api/server/power", { method: "POST", body: JSON.stringify(body) });
  let serverPid;
  try {
    if ((await post({ action: "start" })).status !== 200) throw new Error("start failed");
    for (let attempt = 0; attempt < 300; attempt++) {
      if ((await request("/api/server")).body.status === "running") break;
      await sleep(10);
    }
    serverPid = Number(await fs.readFile(path.join(serverDir, "server.pid"), "utf8"));
    await post({ action: "stop" });
    await sleep(80);
    info.statusBeforeForce = (await request("/api/server")).body.status;
    info.exitBeforeForce = info.exitAt !== undefined;
    const independent = await snapshot();
    const serverRow = independent.find((row) => row.pid === serverPid);
    info.independent = {
      rootAlive: independent.some((row) => row.pid === info.rootPid),
      serverParentIsRoot: serverRow?.parentPid === info.rootPid,
      serverParent: serverRow?.parentPid,
    };
    info.forceStops = [];
    const forceStart = Date.now();
    for (let attempt = 1; attempt <= 3; attempt++) {
      const forced = await post({ action: "force-stop", confirmed: true });
      info.forceStops.push(forced.status);
      if (forced.status !== 503) break;
    }
    info.exitRelativeToForceStart =
      info.exitAt === undefined ? null : info.exitAt - forceStart;
    info.panelLog = (await request("/api/console")).body.lines
      .map((line) => line.message)
      .filter((message) => message.startsWith("[Panel]"));
  } finally {
    try {
      if (serverPid) process.kill(serverPid);
    } catch {}
    try {
      if (child && child.exitCode === null) child.kill();
    } catch {}
    listener.closeAllConnections();
    await Promise.all([
      panel.close().catch(() => {}),
      new Promise((resolve) => listener.close(resolve)),
    ]);
    await fs.rm(root, { recursive: true, force: true }).catch(() => {});
  }
  const verdict = info.forceStops.at(-1) === 200 ? "PASS" : "FAIL";
  console.log(
    `[B] #${iteration} ${verdict} forceStops=${JSON.stringify(info.forceStops)} cmdExitBeforeForceStop=${info.exitBeforeForce} exit=${JSON.stringify(info.exit)} exitRelForce=${info.exitRelativeToForceStart} status=${info.statusBeforeForce} independent=${JSON.stringify(info.independent)} spawnWindowMs=${info.trackerCreatedAt - info.startedAt}`,
  );
  for (const [index, item] of info.snapshots.entries())
    console.log(`[B] #${iteration}   snapshot ${index + 1}: ${JSON.stringify(item)}`);
  if (verdict === "FAIL") console.log(`[B] #${iteration}   panel: ${info.panelLog.join(" | ")}`);
  return { verdict, exitBeforeForce: info.exitBeforeForce, root: info.snapshots[0]?.root };
}

console.log(
  `node ${process.version} on ${os.type()} ${os.release()} with ${os.availableParallelism()} CPUs`,
);
const a = await partA();
const b = [];
for (let iteration = 1; iteration <= 12; iteration++) b.push(await replay(iteration));
console.log(`[SUMMARY] A ${JSON.stringify(a)}`);
console.log(
  `[SUMMARY] B pass=${b.filter((r) => r.verdict === "PASS").length} fail=${b.filter((r) => r.verdict === "FAIL").length} cmdExitedBeforeForceStop=${b.filter((r) => r.exitBeforeForce).length}`,
);
process.exit(0);
