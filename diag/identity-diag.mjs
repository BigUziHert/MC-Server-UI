// Temporary Windows filesystem identity diagnostics. Not for dev.
// Usage: node diag/identity-diag.mjs <directory>...
// For each directory (NTFS temp, NTFS workspace, ReFS, FAT32, exFAT volumes):
//  - file ID distribution (sentinels 0 and -1, IDs above 2^53, Number collisions)
//  - name tunneling for files and directories (delete, rename away, rename in)
//  - the backup restore rename sequence (root -> previous, staged -> root)
//  - ID stability across rename, delete and re-create, and open handles
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const EXACT = { bigint: true };
const big = (target) => fs.lstat(target, EXACT);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const show = (value) =>
  JSON.stringify(value, (_key, item) =>
    typeof item === "bigint" ? item.toString() : item,
  );
const SAFE = BigInt(Number.MAX_SAFE_INTEGER);

console.log(`node ${process.version} ${os.type()} ${os.release()}`);

for (const base of process.argv.slice(2)) {
  let root;
  try {
    root = await fs.mkdtemp(path.join(base, "idiag-"));
  } catch (cause) {
    console.log(`[${base}] cannot create a work folder: ${cause.code} ${cause.message}`);
    continue;
  }
  const tag = `[${base}]`;
  const run = async (name, work) => {
    let outcome;
    try {
      outcome = await work(path.join(root, name));
    } catch (cause) {
      outcome = `ERROR ${cause.code ?? ""} ${cause.message}`;
    }
    console.log(`${tag} ${name}: ${typeof outcome === "string" ? outcome : show(outcome)}`);
  };

  await run("ids", async (dir) => {
    const exact = new Map(),
      numbers = new Map();
    let total = 0,
      minusOne = 0,
      zero = 0,
      aboveSafe = 0,
      exactDuplicates = 0,
      numberCollisions = 0;
    const record = async (target, kind) => {
      const stat = await big(target);
      const number = (await fs.lstat(target)).ino;
      total++;
      if (stat.ino === -1n) minusOne++;
      if (stat.ino === 0n) zero++;
      if (stat.ino > SAFE) aboveSafe++;
      if (exact.has(stat.ino)) exactDuplicates++;
      exact.set(stat.ino, `${kind}:${path.relative(dir, target)}`);
      if (numbers.has(number) && numbers.get(number) !== stat.ino)
        numberCollisions++;
      numbers.set(number, stat.ino);
    };
    await fs.mkdir(dir);
    await record(dir, "dir");
    for (let outer = 0; outer < 4; outer++) {
      const parent = path.join(dir, `d${outer}`);
      const nested = path.join(parent, `e${outer}`);
      await fs.mkdir(nested, { recursive: true });
      await record(parent, "dir");
      await record(nested, "dir");
      for (let index = 0; index < 30; index++) {
        for (const folder of [parent, nested]) {
          const file = path.join(folder, `f${index}.txt`);
          await fs.writeFile(file, String(index));
          await record(file, "file");
        }
      }
    }
    const sample = [...exact.entries()]
      .slice(0, 8)
      .map(([ino, name]) => `${name}=${ino}(top16 ${BigInt.asUintN(64, ino) >> 48n})`);
    return {
      total,
      minusOne,
      zero,
      aboveSafe,
      distinct: exact.size,
      exactDuplicates,
      numberCollisions,
      sample,
    };
  });

  // A file created under a name that was just removed.
  await run("tunnel-file-delete-create", async (dir) => {
    await fs.mkdir(dir);
    let same = 0;
    const runs = 8;
    for (let index = 0; index < runs; index++) {
      const file = path.join(dir, `x${index}`);
      await fs.writeFile(file, "original");
      const before = await big(file);
      await sleep(40);
      await fs.unlink(file);
      await fs.writeFile(file, "replacement");
      if ((await big(file)).birthtimeNs === before.birthtimeNs) same++;
    }
    return `kept old birthtime ${same}/${runs}`;
  });

  // A different, older file renamed into a name that was just removed.
  await run("tunnel-file-rename-in", async (dir) => {
    await fs.mkdir(dir);
    let same = 0,
      own = 0;
    const runs = 8;
    for (let index = 0; index < runs; index++) {
      const other = path.join(dir, `other${index}`);
      await fs.writeFile(other, "other");
      const otherBefore = await big(other);
      await sleep(40);
      const file = path.join(dir, `x${index}`);
      await fs.writeFile(file, "original");
      const before = await big(file);
      await fs.rename(file, path.join(dir, `away${index}`));
      await fs.rename(other, file);
      const after = await big(file);
      if (after.birthtimeNs === before.birthtimeNs) same++;
      if (after.birthtimeNs === otherBefore.birthtimeNs) own++;
    }
    return `took removed name's birthtime ${same}/${runs}, kept its own ${own}/${runs}`;
  });

  await run("tunnel-dir-rmdir-mkdir", async (dir) => {
    await fs.mkdir(dir);
    let same = 0;
    const runs = 8;
    for (let index = 0; index < runs; index++) {
      const folder = path.join(dir, `x${index}`);
      await fs.mkdir(folder);
      const before = await big(folder);
      await sleep(40);
      await fs.rmdir(folder);
      await fs.mkdir(folder);
      if ((await big(folder)).birthtimeNs === before.birthtimeNs) same++;
    }
    return `kept old birthtime ${same}/${runs}`;
  });

  // The backup restore sequence: root -> workspace/previous, then
  // workspace/restored -> root. Does the restored folder keep its own
  // creation time, or take the original root's?
  await run("restore-rename-sequence", async (dir) => {
    await fs.mkdir(dir);
    let tunneled = 0,
      own = 0,
      idKept = 0;
    const runs = 8;
    for (let index = 0; index < runs; index++) {
      const rootDir = path.join(dir, `server${index}`);
      await fs.mkdir(rootDir);
      await fs.writeFile(path.join(rootDir, "level.dat"), "live");
      const original = await big(rootDir);
      await sleep(40);
      const workspace = path.join(dir, `.server${index}-restore-x`);
      const staged = path.join(workspace, "restored");
      await fs.mkdir(staged, { recursive: true });
      await fs.writeFile(path.join(staged, "level.dat"), "saved");
      const stagedBefore = await big(staged);
      await fs.rename(rootDir, path.join(workspace, "previous"));
      await fs.rename(staged, rootDir);
      const after = await big(rootDir);
      if (after.birthtimeNs === original.birthtimeNs) tunneled++;
      if (after.birthtimeNs === stagedBefore.birthtimeNs) own++;
      if (after.ino === stagedBefore.ino && after.dev === stagedBefore.dev) idKept++;
    }
    return `restored root took original birthtime ${tunneled}/${runs}, kept its own ${own}/${runs}, kept its ID ${idKept}/${runs}`;
  });

  // Does a file keep its ID across rename, and does a re-created file reuse it?
  await run("id-stability", async (dir) => {
    await fs.mkdir(path.join(dir, "sub"), { recursive: true });
    const file = path.join(dir, "x");
    await fs.writeFile(file, "a");
    const first = await big(file);
    await fs.rename(file, path.join(dir, "y"));
    const renamed = await big(path.join(dir, "y"));
    await fs.rename(path.join(dir, "y"), path.join(dir, "sub", "y"));
    const moved = await big(path.join(dir, "sub", "y"));
    const fresh = path.join(dir, "z");
    await fs.writeFile(fresh, "z");
    const zBefore = await big(fresh);
    await fs.unlink(fresh);
    await fs.writeFile(fresh, "z2");
    const zAfter = await big(fresh);
    return {
      sameAfterRenameInFolder: renamed.ino === first.ino,
      sameAfterMoveToSubfolder: moved.ino === first.ino,
      recreatedReusesId: zAfter.ino === zBefore.ino,
      recreatedKeepsBirth: zAfter.birthtimeNs === zBefore.birthtimeNs,
      ids: [first.ino, renamed.ino, moved.ino, zBefore.ino, zAfter.ino],
    };
  });

  // An open file renamed away and replaced at its old name.
  await run("open-rename-away-replace", async (dir) => {
    await fs.mkdir(dir);
    const file = path.join(dir, "x");
    const handle = await fs.open(file, "wx");
    try {
      const created = await handle.stat(EXACT);
      await handle.writeFile("partial");
      await fs.rename(file, path.join(dir, "moved"));
      const handleAfterRename = await handle.stat(EXACT);
      await fs.writeFile(file, "replacement");
      const replacement = await big(file);
      const moved = await big(path.join(dir, "moved"));
      return {
        handleIdChangedByRename: handleAfterRename.ino !== created.ino,
        replacementHasCreatedId: replacement.ino === created.ino,
        replacementHasCreatedBirth: replacement.birthtimeNs === created.birthtimeNs,
        replacementMatchesHandleNow:
          replacement.ino === handleAfterRename.ino &&
          replacement.birthtimeNs === handleAfterRename.birthtimeNs,
        movedMatchesHandleNow: moved.ino === handleAfterRename.ino,
      };
    } finally {
      await handle.close();
    }
  });

  // An open file deleted by name, then a new file created at that name.
  await run("open-unlink-recreate", async (dir) => {
    await fs.mkdir(dir);
    const file = path.join(dir, "x");
    const handle = await fs.open(file, "wx");
    let unlinked, recreated, handleStat;
    try {
      const created = await handle.stat(EXACT);
      try {
        await fs.unlink(file);
        unlinked = "ok";
      } catch (cause) {
        unlinked = cause.code;
      }
      try {
        await fs.writeFile(file, "replacement", { flag: "wx" });
        const replacement = await big(file);
        recreated = `ok sameId=${replacement.ino === created.ino} sameBirth=${replacement.birthtimeNs === created.birthtimeNs}`;
      } catch (cause) {
        recreated = cause.code;
      }
      try {
        handleStat = `nlink=${(await handle.stat(EXACT)).nlink}`;
      } catch (cause) {
        handleStat = cause.code;
      }
    } finally {
      await handle.close();
    }
    const after = await fs.readFile(file, "utf8").catch((cause) => cause.code);
    return { unlinked, recreated, handleStat, afterClose: after };
  });

  // Hard links: supported, and do they change the birth time?
  await run("hard-link", async (dir) => {
    await fs.mkdir(dir);
    const file = path.join(dir, "x");
    await fs.writeFile(file, "a");
    const before = await big(file);
    await fs.link(file, path.join(dir, "y"));
    const after = await big(file);
    return {
      birthChanged: after.birthtimeNs !== before.birthtimeNs,
      ctimeChanged: after.ctimeNs !== before.ctimeNs,
      nlink: after.nlink,
    };
  });

  await fs.rm(root, { recursive: true, force: true }).catch((cause) =>
    console.log(`${tag} cleanup failed: ${cause.code}`),
  );
}
