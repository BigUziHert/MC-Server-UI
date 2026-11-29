// Temporary: replay the cut-rollback test scenario many times (meant to run
// beside the full unit suite as load) and record every filesystem call with
// its error code, to see which operation differs when the outcome is wrong.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { copyServerFiles } from "../server/file-transfer.mjs";
import { safePath } from "../server/index.mjs";

const iterations = Number(process.argv[2] ?? 400);
const root = await fs.realpath(
  await fs.mkdtemp(path.join(os.tmpdir(), "diag-cut-load-")),
);
const errorCounts = {};
const stats = { compared: 0, numberInoEqual: 0, bigInoEqual: 0, birthEqual: 0, maxSequence: 0 };
const outcomes = {};
let printed = 0;
for (let iteration = 0; iteration < iterations; iteration++) {
  const conflictingRestore = iteration % 2 === 1;
  const sourceDir = path.join(root, `s${iteration}`);
  await fs.mkdir(path.join(sourceDir, "destination"), { recursive: true });
  for (const name of ["a.txt", "b.txt"])
    await fs.writeFile(path.join(sourceDir, name), name);
  const destination = path.join(sourceDir, "destination", "a.txt");
  const calls = [];
  const short = (value) =>
    typeof value === "string" ? path.relative(sourceDir, value) || "." : typeof value;
  const record = (name, args, promise) =>
    promise.then(
      (value) => {
        calls.push(`${name}(${args.map(short).join(",")}) ok`);
        return value;
      },
      (cause) => {
        calls.push(`${name}(${args.map(short).join(",")}) ${cause.code ?? cause.message}`);
        if (cause.code && cause.code !== "ENOENT" && cause.code !== "EEXIST")
          errorCounts[`${name}:${cause.code}`] =
            (errorCounts[`${name}:${cause.code}`] ?? 0) + 1;
        throw cause;
      },
    );
  let targetChecks = 0;
  let createdIds, claimedIds;
  const ids = async (target, stat) => {
    const big = await fs.lstat(target, { bigint: true });
    return { number: Number(stat.ino), big: big.ino, sequence: Number(big.ino >> 48n), birth: Number(stat.birthtimeMs), bigBirth: big.birthtimeNs };
  };
  const hooks = {
    link: async (from, to) => {
      if (from === path.join(sourceDir, "b.txt")) throw new Error("publication failed");
      await record("realLink", [from, to], fs.link(from, to));
    },
    lstat: async (target, options) => {
      const stat = await record("realLstat", [target], fs.lstat(target, options));
      if (target === destination && targetChecks === 0) createdIds = await ids(target, stat);
      if (target.includes(".mc-panel-move-") && path.basename(target) === "source" && !claimedIds)
        claimedIds = await ids(target, stat);
      if (target === destination && ++targetChecks === 2) {
        await record("hookUnlink", [destination], fs.unlink(destination));
        await record(
          "hookWrite",
          [destination],
          fs.writeFile(destination, "replacement destination"),
        );
      }
      return stat;
    },
    rename: async (from, to) => {
      await record("realRename", [from, to], fs.rename(from, to));
      if (from === destination && conflictingRestore)
        await record(
          "hookWriteNewer",
          [destination],
          fs.writeFile(destination, "newer destination"),
        );
    },
  };
  const fileSystem = { ...fs, ...hooks };
  for (const name of ["mkdtemp", "rmdir", "unlink", "realpath", "mkdir", "readdir"])
    fileSystem[name] = (...args) => record(name, args, fs[name](...args));
  let message;
  try {
    await copyServerFiles({
      sourceDir,
      serverDir: sourceDir,
      safePath,
      mode: "move",
      paths: ["a.txt", "b.txt"],
      destinationPath: "destination",
      fileSystem,
    });
    message = "resolved";
  } catch (cause) {
    message = cause.message;
  }
  if (conflictingRestore && createdIds && claimedIds) {
    stats.compared++;
    if (claimedIds.number === createdIds.number) stats.numberInoEqual++;
    if (claimedIds.big === createdIds.big) stats.bigInoEqual++;
    if (claimedIds.birth === createdIds.birth) stats.birthEqual++;
    stats.maxSequence = Math.max(stats.maxSequence, createdIds.sequence, claimedIds.sequence);
  }
  const ok = (conflictingRestore ? /Destination data was retained/ : /publication failed/).test(message);
  const kind = `${conflictingRestore ? "conflict" : "plain"}:${ok ? "ok" : "UNEXPECTED"}`;
  outcomes[kind] = (outcomes[kind] ?? 0) + 1;
  if (!ok && printed++ < 5) {
    console.log(`[load] #${iteration} ${kind} message=${JSON.stringify(message.slice(0, 160))}`);
    console.log(`[load]   created ${JSON.stringify(createdIds, (k, v) => typeof v === "bigint" ? String(v) : v)}`);
    console.log(`[load]   claimed ${JSON.stringify(claimedIds, (k, v) => typeof v === "bigint" ? String(v) : v)}`);
  }
  await fs.rm(sourceDir, { recursive: true, force: true }).catch(() => {});
}
console.log(`[load] outcomes ${JSON.stringify(outcomes)} identity ${JSON.stringify(stats)}`);
console.log(`[load] non-ENOENT/EEXIST errors by call ${JSON.stringify(errorCounts)}`);
await fs.rm(root, { recursive: true, force: true }).catch(() => {});
