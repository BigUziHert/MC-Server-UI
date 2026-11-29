// Temporary Windows diagnostics for the flaky cut-rollback test.
// 1. Does NTFS name tunneling give a same-named replacement the old birthtime?
// 2. Does Number(stat.ino) collide for different files (BigInt ino differs)?
// 3. How often does the exact test scenario misidentify the replacement?
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { copyServerFiles } from "../server/file-transfer.mjs";
import { safePath } from "../server/index.mjs";

const root = await fs.realpath(
  await fs.mkdtemp(path.join(os.tmpdir(), "diag-fs-identity-")),
);
console.log(
  `node ${process.version} ${os.type()} ${os.release()} tmp=${os.tmpdir()} root=${root}`,
);

// 1. Tunneling: delete-then-create and rename-away-then-create.
{
  const dir = path.join(root, "tunnel");
  await fs.mkdir(dir);
  let sameBirthDelete = 0,
    sameBirthRename = 0,
    sameNumberIno = 0,
    sameBigIno = 0;
  const runs = 40;
  for (let index = 0; index < runs; index++) {
    const file = path.join(dir, `x${index}.txt`);
    await fs.writeFile(file, "original");
    const before = await fs.lstat(file);
    const beforeBig = await fs.lstat(file, { bigint: true });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await fs.unlink(file);
    await fs.writeFile(file, "replacement destination");
    const after = await fs.lstat(file);
    const afterBig = await fs.lstat(file, { bigint: true });
    if (after.birthtimeMs === before.birthtimeMs) sameBirthDelete++;
    if (after.ino === before.ino) sameNumberIno++;
    if (afterBig.ino === beforeBig.ino) sameBigIno++;
    const moved = path.join(dir, `moved${index}.txt`);
    await fs.rename(file, moved);
    await fs.writeFile(file, "newer destination");
    const third = await fs.lstat(file);
    if (third.birthtimeMs === after.birthtimeMs) sameBirthRename++;
  }
  console.log(
    `[tunnel] ${runs} runs: replacement kept old birthtime after delete ${sameBirthDelete}, after rename-away ${sameBirthRename}; Number ino equal ${sameNumberIno}; BigInt ino equal ${sameBigIno}`,
  );
}

// 2. Number ino precision across many fresh files.
{
  const dir = path.join(root, "inos");
  await fs.mkdir(dir);
  const numbers = new Map(),
    bigs = new Set();
  let maxBig = 0n,
    aboveSafe = 0,
    collisions = 0;
  const count = 600;
  for (let index = 0; index < count; index++) {
    const file = path.join(dir, `f${index}`);
    await fs.writeFile(file, String(index));
    const big = (await fs.lstat(file, { bigint: true })).ino;
    const number = (await fs.lstat(file)).ino;
    if (big > maxBig) maxBig = big;
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) aboveSafe++;
    if (numbers.has(number) && numbers.get(number) !== big) collisions++;
    numbers.set(number, big);
    bigs.add(big);
    // Free some records so later files can reuse them, as test cleanup does.
    if (index % 3 === 2) await fs.unlink(path.join(dir, `f${index - 1}`));
  }
  console.log(
    `[ino] ${count} files: BigInt inos above 2^53 ${aboveSafe}; max ${maxBig} (sequence ${maxBig >> 48n}); distinct BigInt ${bigs.size}; Number collisions with different BigInt ${collisions}`,
  );
  const sample = [...bigs].slice(0, 6).map((value) => `${value}/${value >> 48n}:${value & 0xffffffffffffn}`);
  console.log(`[ino] sample id/sequence:record ${sample.join(" ")}`);
}

// 3. The exact test scenario, repeated, with identity details on failure.
let unexpected = 0;
const outcomes = {};
for (let iteration = 0; iteration < 120; iteration++) {
  const conflictingRestore = iteration % 2 === 1;
  const sourceDir = path.join(root, `scenario-${iteration}`);
  await fs.mkdir(path.join(sourceDir, "destination"), { recursive: true });
  for (const name of ["a.txt", "b.txt"])
    await fs.writeFile(path.join(sourceDir, name), name);
  const destination = path.join(sourceDir, "destination", "a.txt");
  let targetChecks = 0,
    retained,
    createdBig,
    heldStats;
  let message;
  try {
    await copyServerFiles({
      sourceDir,
      serverDir: sourceDir,
      safePath,
      mode: "move",
      paths: ["a.txt", "b.txt"],
      destinationPath: "destination",
      fileSystem: {
        ...fs,
        link: async (from, to) => {
          if (from === path.join(sourceDir, "b.txt"))
            throw new Error("publication failed");
          await fs.link(from, to);
        },
        lstat: async (target) => {
          const stat = await fs.lstat(target);
          if (target === destination && ++targetChecks === 1)
            createdBig = await fs.lstat(target, { bigint: true });
          if (target === destination && targetChecks === 2) {
            await fs.unlink(destination);
            await fs.writeFile(destination, "replacement destination");
          }
          if (retained && target === retained)
            heldStats = {
              number: stat,
              big: await fs.lstat(target, { bigint: true }),
            };
          return stat;
        },
        rename: async (from, to) => {
          await fs.rename(from, to);
          if (from === destination) retained = to;
          if (from === destination && conflictingRestore)
            await fs.writeFile(destination, "newer destination");
        },
      },
    });
    message = "resolved";
  } catch (cause) {
    message = cause.message;
  }
  const expected = conflictingRestore
    ? /Destination data was retained/
    : /publication failed/;
  const ok = expected.test(message);
  const kind = `${conflictingRestore ? "conflict" : "plain"}:${ok ? "ok" : "UNEXPECTED"}`;
  outcomes[kind] = (outcomes[kind] ?? 0) + 1;
  if (!ok) {
    unexpected++;
    const destinationNow = await fs
      .readFile(destination, "utf8")
      .catch((error) => error.code);
    console.log(
      `[scenario] #${iteration} ${kind} message=${JSON.stringify(message.slice(0, 120))} destination=${JSON.stringify(destinationNow)}`,
    );
    if (heldStats && createdBig)
      console.log(
        `[scenario]   held ino Number ${heldStats.number.ino} BigInt ${heldStats.big.ino} birth ${heldStats.number.birthtimeMs} | created ino BigInt ${createdBig.ino} birth ${Number(createdBig.birthtimeMs)}`,
      );
  }
}
console.log(`[scenario] outcomes ${JSON.stringify(outcomes)} unexpected=${unexpected}`);
await fs.rm(root, { recursive: true, force: true });
