import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { createLaunchpad } from "./launchpad.mjs";
import { createLaunchpadRecovery } from "./launchpad-transaction.mjs";
import { containedSourcePath } from "./import.mjs";
import { fileIdCollision } from "./fixtures/file-id-collision.mjs";
const safePath = (root, name = "") =>
  name ? containedSourcePath(root, name) : fs.realpath(root);
const hash = (value) => createHash("sha512").update(value).digest("hex");
async function fixture(t) {
  const temporary = await fs.realpath(os.tmpdir());
  const root = await fs.mkdtemp(path.join(temporary, "launchpad-crash-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const serverDir = path.join(root, "server"),
    dataDir = path.join(root, "panel");
  await fs.mkdir(path.join(serverDir, "plugins"), { recursive: true });
  await fs.mkdir(dataDir);
  await fs.writeFile(
    path.join(serverDir, "plugins/audit.jar"),
    "old plugin contents",
  );
  await fs.writeFile(
    path.join(serverDir, "plugins/second.jar"),
    "old second plugin",
  );
  const boot = () =>
    createLaunchpad({
      serverDir,
      dataDir,
      safePath,
      getServer: async () => ({
        status: "offline",
        gameVersion: "1.21.1",
        loader: "paper",
      }),
      withMinecraftMutation: async (work) => work(),
      fetch: async () => Response.json([]),
    });
  return { root, serverDir, dataDir, boot };
}
for (const cut of [
  "before-recycle",
  "after-recycle",
  "after-output",
  "after-receipts",
  "partial-output",
  "committed",
])
  test(`restart reconciles content installation after ${cut}`, async (t) => {
    const f = await fixture(t);
    const worker = fileURLToPath(
      new URL("./fixtures/launchpad-crash.mjs", import.meta.url),
    );
    const child = spawnSync(process.execPath, [worker, f.root, cut], {
      encoding: "utf8",
      timeout: 12000,
      windowsHide: true,
    });
    assert.equal(child.status, 86, child.stdout + child.stderr);
    let service = await f.boot();
    const config = await service.config();
    if (cut === "partial-output") {
      assert.equal(service.isRecoveryRequired(), true);
      assert.equal(config.job.recoveryRequired, true);
      assert.equal(
        await fs.readFile(path.join(f.serverDir, "plugins/audit.jar"), "utf8"),
        "new ",
      );
      await assert.rejects(
        service.dismissJob(config.job.id),
        /Resolve installation recovery/,
      );
      // User repairs the conflicting destination; recovery verifies all bytes.
      await fs.writeFile(
        path.join(f.serverDir, "plugins/audit.jar"),
        "old plugin contents",
      );
      assert.equal((await service.resolveRecovery()).ok, true);
    } else {
      assert.equal(service.isRecoveryRequired(), false);
      assert.equal(
        config.job.status,
        cut === "committed" ? "completed" : "failed",
      );
    }
    assert.equal(
      await fs.readFile(path.join(f.serverDir, "plugins/audit.jar"), "utf8"),
      cut === "committed" ? "new plugin contents" : "old plugin contents",
    );
    assert.equal(
      await fs.readFile(path.join(f.serverDir, "plugins/second.jar"), "utf8"),
      cut === "committed" ? "new plugin contents" : "old second plugin",
    );
    await service.close();
    service = await f.boot();
    assert.equal(
      service.isRecoveryRequired(),
      false,
      "repeated recovery is idempotent",
    );
    await service.close();
  });

test("whole-root recovery restores settings, receipts and empty directories while preserving unknown files", async (t) => {
  const f = await fixture(t);
  await fs.mkdir(path.join(f.dataDir, "launchpad"));
  await fs.mkdir(path.join(f.serverDir, "empty-world"));
  let configuration = { jar: "old.jar" };
  const options = {
    privatePath: (name) => safePath(path.join(f.dataDir, "launchpad"), name),
    serverDir: f.serverDir,
    safePath,
    getConfiguration: () => configuration,
    applyConfiguration: async (value) => {
      configuration = value;
    },
  };
  const journal = await createLaunchpadRecovery(options);
  await journal.begin({
    job: { id: "fixture" },
    planId: "fixture",
    wholeRoot: true,
    files: [{ path: "runtime.jar", sha512: hash("new runtime") }],
    receipts: [{ pack: true }],
    configuration,
  });
  await assert.rejects(
    createLaunchpadRecovery(options),
    /Another panel process/,
  );
  await fs.rm(path.join(f.serverDir, "plugins"), { recursive: true });
  await fs.rmdir(path.join(f.serverDir, "empty-world"));
  await fs.writeFile(path.join(f.serverDir, "runtime.jar"), "new runtime");
  await fs.writeFile(path.join(f.serverDir, "external.txt"), "keep this");
  configuration = { jar: "new.jar" };
  await assert.rejects(journal.reconcile(), /externally added file/);
  assert.equal(
    await fs.readFile(path.join(f.serverDir, "external.txt"), "utf8"),
    "keep this",
  );
  await fs.unlink(path.join(f.serverDir, "external.txt"));
  const result = await journal.reconcile();
  assert.deepEqual(result.record.receipts, [{ pack: true }]);
  assert.deepEqual(configuration, { jar: "old.jar" });
  assert.ok(
    (await fs.stat(path.join(f.serverDir, "empty-world"))).isDirectory(),
  );
  await journal.clear();
});

test("recovery cleanup removes only the reviewed stage, including one recorded with Number values", async (t) => {
  const f = await fixture(t);
  const launchpad = path.join(f.dataDir, "launchpad");
  await fs.mkdir(launchpad);
  const options = {
    privatePath: (name) => safePath(launchpad, name),
    serverDir: f.serverDir,
    safePath,
  };
  const planId = randomUUID();
  const stage = path.join(launchpad, planId);
  const pinned = path.join(stage, "pinned");
  const prepare = async (contents) => {
    await fs.mkdir(stage);
    await fs.writeFile(pinned, contents);
  };
  const begin = (journal) =>
    journal.begin({
      job: { id: "fixture" },
      planId,
      files: [],
      originals: [],
      receipts: [],
    });
  await prepare("reviewed download");
  let journal = await createLaunchpadRecovery(options);
  await begin(journal);
  await journal.clear();
  await assert.rejects(fs.stat(stage), { code: "ENOENT" });

  // A folder now at the stage path, whose Windows ID rounds to the stage's
  // Number ID and which has its creation time, is not the reviewed stage.
  await prepare("reviewed download");
  const collision = fileIdCollision();
  collision.original((await fs.lstat(stage, { bigint: true })).ino);
  t.mock.method(fs, "lstat", collision.wrap(fs.lstat));
  journal = await createLaunchpadRecovery(options);
  await begin(journal);
  await fs.rename(stage, path.join(launchpad, "moved-stage"));
  await prepare("another folder");
  collision.replacement((await fs.lstat(stage, { bigint: true })).ino);
  await journal.clear();
  t.mock.restoreAll();
  assert.equal(await fs.readFile(pinned, "utf8"), "another folder");
  await fs.rm(stage, { recursive: true });

  // Records written by earlier versions hold Number values.
  await prepare("reviewed download");
  const number = await fs.lstat(stage);
  await fs.writeFile(
    path.join(launchpad, "transaction.json"),
    JSON.stringify({
      version: 1,
      ownerPid: process.pid,
      state: "prepared",
      job: { id: "fixture" },
      planId,
      directory: `recovery-${randomUUID()}`,
      originals: [],
      directories: [],
      files: [],
      receipts: [],
      wholeRoot: false,
      stageIdentity: {
        ino: number.ino,
        dev: number.dev,
        birthtimeMs: number.birthtimeMs,
      },
    }),
  );
  journal = await createLaunchpadRecovery(options);
  await journal.clear();
  await assert.rejects(fs.stat(stage), { code: "ENOENT" });
});
