// One instrumented replay of the real Force Stop test in a fresh process.
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createPanel } from "../server/index.mjs";
import { createWindowsProcessTree } from "../server/windows-process-tree.mjs";
import { snapshot, birthMs } from "./lib.mjs";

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


const result = await replay(Number(process.argv[2] ?? 1));
console.log(`[RESULT] ${JSON.stringify(result)}`);
process.exit(0);
