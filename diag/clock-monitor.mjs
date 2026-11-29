// Long-lived monitor: how far does this process's Date.now() drift from the
// kernel's process creation clock while the unit test suite runs?
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { cmdPath, snapshot, birthMs, fmt } from "./lib.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const durationMs = Number(process.argv[2] ?? 300000);
const dir = await fs.mkdtemp(path.join(os.tmpdir(), "diag-monitor-"));
const bat = path.join(dir, "wait.bat");
await fs.writeFile(bat, "@echo off\r\npause >nul\r\n");
const began = Date.now();
const launch = () => {
  const spawnedAt = Date.now();
  const child = spawn(cmdPath, ["/d", "/v:off", "/s", "/c", `""${bat}""`], {
    cwd: dir,
    shell: false,
    windowsHide: true,
    windowsVerbatimArguments: true,
    stdio: ["pipe", "ignore", "ignore"],
  });
  return { child, pid: child.pid, a: spawnedAt, b: Date.now() };
};
const fresh = async () => {
  const probe = spawn(process.execPath, [path.join(here, "probe-window.mjs"), bat], {
    windowsHide: true,
    stdio: ["pipe", "pipe", "ignore"],
  });
  const [line] = await once(readline.createInterface({ input: probe.stdout }), "line");
  return { probe, ...JSON.parse(line) };
};
let totals = { samples: 0, outside: 0, freshSamples: 0, freshOutside: 0 };
while (Date.now() - began < durationMs) {
  const own = [];
  const freshProbes = [];
  try {
    for (let index = 0; index < 8; index++) {
      own.push(launch());
      await sleep(200 + Math.floor(Math.random() * 60));
    }
    freshProbes.push(await fresh());
    const rows = new Map((await snapshot()).map((row) => [row.pid, row]));
    const measure = (items) => {
      const floor = [],
        ceil = [];
      let outside = 0;
      for (const item of items) {
        const row = rows.get(item.pid);
        if (!row) continue;
        const birth = birthMs(row);
        floor.push(birth - item.a);
        ceil.push(item.b + 1 - birth);
        if (birth < item.a || birth >= item.b + 1) outside++;
      }
      return { floor, ceil, outside };
    };
    const mine = measure(own);
    const theirs = measure(freshProbes);
    totals.samples += mine.floor.length;
    totals.outside += mine.outside;
    totals.freshSamples += theirs.floor.length;
    totals.freshOutside += theirs.outside;
    const range = (values) =>
      values.length ? `${fmt(Math.min(...values))}..${fmt(Math.max(...values))}` : "n/a";
    console.log(
      `[M] +${((Date.now() - began) / 1000).toFixed(1)}s own floor ${range(mine.floor)} ceil ${range(mine.ceil)} outside ${mine.outside}/${mine.floor.length} | fresh floor ${range(theirs.floor)} ceil ${range(theirs.ceil)} outside ${theirs.outside}/${theirs.floor.length}`,
    );
  } catch (cause) {
    console.log(`[M] +${((Date.now() - began) / 1000).toFixed(1)}s error ${cause.message}`);
  } finally {
    for (const { child } of own) {
      try {
        child.stdin.end();
      } catch {}
    }
    for (const { probe } of freshProbes) {
      try {
        probe.stdin.end();
      } catch {}
    }
  }
}
console.log(`[M] totals ${JSON.stringify(totals)}`);
process.exit(0);
