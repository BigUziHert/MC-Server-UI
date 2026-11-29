// Temporary diagnostics: replay real backup restores on each given volume root.
// Not for dev. Usage: node diag/restore-volumes.mjs <root>...
import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { createBackupArchive } from "../server/backup-archive.mjs";
import {
  reconcileInterruptedRestores,
  restoreBackupArchive,
} from "../server/backup-restore.mjs";
import { EXACT, sameFile } from "../server/file-identity.mjs";

const crashFixture = fileURLToPath(
  new URL("../server/fixtures/backup-crash.mjs", import.meta.url),
);
let failures = 0;
const report = (root, scenario, ok, detail = {}) => {
  if (!ok) failures++;
  console.log(
    JSON.stringify({ root, scenario, ok: Boolean(ok), ...detail }, (_, v) =>
      typeof v === "bigint" ? String(v) : v,
    ),
  );
};

async function setup(root) {
  const base = path.join(root, `mc-restore-diag-${randomUUID().slice(0, 8)}`);
  const dataDir = path.join(base, "data");
  const serverDir = path.join(dataDir, "server");
  const archive = path.join(base, "backup.tar.gz");
  await fs.mkdir(serverDir, { recursive: true });
  await fs.writeFile(path.join(serverDir, "server.jar"), "fixture jar");
  await fs.writeFile(path.join(serverDir, "world.dat"), "backup world");
  await createBackupArchive(serverDir, archive);
  await fs.writeFile(path.join(serverDir, "world.dat"), "current world");
  return { base, dataDir, serverDir, archive };
}
const world = (serverDir) =>
  fs.readFile(path.join(serverDir, "world.dat"), "utf8");
const leftovers = async ({ dataDir, serverDir }) => [
  ...(await fs.readdir(dataDir)).filter((name) => name.includes("-restore-")),
  ...(await fs.readdir(serverDir)).filter((name) =>
    name.startsWith(".mc-server-ui-restore-"),
  ),
];

async function scenario(root, name, run) {
  let context;
  try {
    context = await setup(root);
    await run(context);
  } catch (cause) {
    report(root, name, false, { error: cause.stack ?? String(cause) });
  } finally {
    if (context)
      await fs
        .rm(context.base, { recursive: true, force: true, maxRetries: 6 })
        .catch(() => {});
  }
}

for (const root of process.argv.slice(2)) {
  await scenario(root, "move-changes-folder-id", async ({ base }) => {
    const a = path.join(base, "a");
    await fs.mkdir(path.join(a, "folder"), { recursive: true });
    const before = await fs.lstat(path.join(a, "folder"), EXACT);
    await fs.rename(path.join(a, "folder"), path.join(base, "folder"));
    const after = await fs.lstat(path.join(base, "folder"), EXACT);
    // Informational only: which branch the restore will take here.
    report(root, "move-changes-folder-id", true, {
      keepsId: sameFile(after, before),
      before: before.ino,
      after: after.ino,
    });
  });

  await scenario(root, "restore-and-adopt", async (context) => {
    const before = await fs.lstat(context.serverDir, EXACT);
    const result = await restoreBackupArchive(
      context.serverDir,
      context.archive,
    );
    const live = await fs.lstat(context.serverDir, EXACT);
    // This is the check recycleBin.adoptServerRoot() makes.
    const adopted = sameFile(live, result.restoredRoot);
    report(
      root,
      "restore-and-adopt",
      adopted &&
        result.warning === null &&
        (await world(context.serverDir)) === "backup world" &&
        (await leftovers(context)).length === 0,
      {
        adopted,
        warning: result.warning,
        originalId: before.ino,
        liveId: live.ino,
        restoredRoot: result.restoredRoot,
        leftovers: await leftovers(context),
      },
    );
  });

  await scenario(root, "failed-replacement-rolls-back", async (context) => {
    const rename = fs.rename.bind(fs);
    fs.rename = async (source, target) => {
      if (path.basename(source) === "restored" && target === context.serverDir)
        throw Object.assign(new Error("Diagnostic replacement denied"), {
          code: "EPERM",
        });
      return rename(source, target);
    };
    let message;
    try {
      await restoreBackupArchive(context.serverDir, context.archive);
    } catch (cause) {
      message = cause.message;
    } finally {
      fs.rename = rename;
    }
    report(
      root,
      "failed-replacement-rolls-back",
      /original files were restored/.test(message ?? "") &&
        (await world(context.serverDir)) === "current world" &&
        (await leftovers(context)).length === 0,
      { message },
    );
  });

  for (const boundary of [
    "before-first",
    "after-first",
    "before-second",
    "after-second",
    "cleanup",
  ])
    await scenario(root, `crash-${boundary}`, async (context) => {
      const child = spawn(
        process.execPath,
        [
          crashFixture,
          `restore-${boundary}`,
          context.dataDir,
          context.serverDir,
          context.archive,
        ],
        { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
      );
      let output = "";
      child.stdout.on("data", (chunk) => (output += chunk));
      child.stderr.on("data", (chunk) => (output += chunk));
      const code = await new Promise((resolve) => child.once("close", resolve));
      let recovered, error;
      try {
        recovered = await reconcileInterruptedRestores(context.serverDir);
      } catch (cause) {
        error = cause.message;
      }
      const expected = ["after-second", "cleanup"].includes(boundary)
        ? "backup world"
        : "current world";
      const contents = await world(context.serverDir).catch(
        (cause) => cause.code,
      );
      report(
        root,
        `crash-${boundary}`,
        code === 71 &&
          !error &&
          contents === expected &&
          (await leftovers(context)).length === 0,
        { code, output, recovered, error, contents },
      );
    });
}
console.log(`failures: ${failures}`);
process.exit(failures ? 1 : 0);
