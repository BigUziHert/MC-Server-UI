import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { EventEmitter, once } from "node:events";
import { spawn } from "node:child_process";
import { PassThrough, Writable } from "node:stream";
import { createPanel, terminateProcessTree } from "./index.mjs";
import { createWindowsProcessTree } from "./windows-process-tree.mjs";

const json = (body) => ({ method: "POST", body: JSON.stringify(body) });
async function eventually(check) {
  for (let attempt = 0; attempt < 150; attempt++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("Timed out waiting for fixture state");
}

async function fixture(t, options = {}) {
  const root = await fs.mkdtemp(
    path.join(await fs.realpath(os.tmpdir()), "mc-force-stop-"),
  );
  const children = [],
    killers = [],
    commands = [];
  const panel = await createPanel({
    dataDir: root,
    jar: "server.jar",
    // A run.bat launcher instead of Java started directly.
    ...(options.launcher
      ? { launchType: "script", launchScript: "run.bat" }
      : {}),
    useEnvironment: false,
    scheduler: false,
    stopTimeoutMs: 20,
    forceStopTimeoutMs: 200,
    createWindowsProcessTree:
      options.createWindowsProcessTree ??
      ((child, settings) => ({
        terminate: () =>
          terminateProcessTree(child, { ...settings, tree: true }),
      })),
    telemetry: { reset() {}, sample: async () => ({ available: false }) },
    publicAddress: { resolve: async () => null },
    spawnServer: () => {
      const child = new EventEmitter();
      child.pid = 12345 + children.length;
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.stdin = new Writable({
        write(chunk, _encoding, callback) {
          commands.push(chunk.toString().trim());
          if (chunk.toString().trim() === "stop")
            child.stdout.write("[Server thread/INFO]: Stopping server\n");
          callback();
        },
      });
      child.kill = (signal) => {
        assert.equal(signal, "SIGKILL");
        killers.push({ child, signal });
        if (options.failKill) throw new Error("Fixture termination failed");
        return true;
      };
      children.push(child);
      setImmediate(() =>
        child.stdout.write(
          '[Server thread/INFO]: Done (1.0s)! For help, type "help"\n',
        ),
      );
      return child;
    },
    spawnProcess: (executable, args, settings) => {
      assert.match(executable, /System32\\taskkill\.exe$/i);
      assert.deepEqual(args, ["/PID", String(children.at(-1).pid), "/T", "/F"]);
      assert.equal(settings.shell, false);
      assert.equal(settings.windowsHide, true);
      const killer = new EventEmitter();
      killer.kill = () => killer.emit("close", 1);
      killers.push(killer);
      if (options.failKill) setImmediate(() => killer.emit("close", 1));
      return killer;
    },
  });
  await fs.writeFile(path.join(panel.serverDir, "server.jar"), "fixture");
  await fs.writeFile(path.join(panel.serverDir, "eula.txt"), "eula=true\n");
  if (options.launcher)
    await fs.writeFile(
      path.join(panel.serverDir, "run.bat"),
      "@echo off\r\njava -jar server.jar nogui\r\npause\r\n",
    );
  const listener = await new Promise((resolve) => {
    const server = panel.app.listen(0, "127.0.0.1", () => resolve(server));
  });
  const request = async (route, init = {}) => {
    const response = await fetch(
      `http://127.0.0.1:${listener.address().port}${route}`,
      {
        ...init,
        headers: { "Content-Type": "application/json" },
      },
    );
    return { status: response.status, body: await response.json() };
  };
  t.after(async () => {
    for (const child of children) child.emit("close", 0);
    for (const killer of killers) killer.emit?.("close", 0);
    await panel.close();
    listener.closeAllConnections();
    await new Promise((resolve) => listener.close(resolve));
    assert.equal(path.dirname(root), await fs.realpath(os.tmpdir()));
    assert.ok(path.basename(root).startsWith("mc-force-stop-"));
    await fs.rm(root, { recursive: true, force: true });
  });
  const power = (action, extra = {}) =>
    request("/api/server/power", json({ action, ...extra }));
  assert.equal((await power("start")).status, 200);
  await eventually(
    async () => (await request("/api/server")).body.status === "running",
  );
  return { request, power, children, killers, commands };
}

test("force stop requires explicit confirmation and a stopping server", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.power("force-stop")).status, 400);
  assert.equal(
    (await f.power("force-stop", { confirmed: "true" })).status,
    400,
  );
  assert.equal((await f.power("force-stop", { confirmed: true })).status, 409);
  assert.equal(f.killers.length, 0);
});

test("a hung graceful save stays protected until force stop, which cancels restart and deduplicates requests", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.power("restart")).status, 200);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(f.commands, ["stop"]);
  assert.equal(f.killers.length, 0);
  assert.equal((await f.request("/api/server")).body.status, "stopping");
  const first = f.power("force-stop", { confirmed: true });
  await eventually(() => f.killers.length === 1);
  const second = f.power("force-stop", { confirmed: true });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(f.killers.length, 1);
  assert.equal((await f.power("start")).status, 409);
  f.children[0].emit("close", 1);
  if (process.platform === "win32") {
    assert.equal((await f.request("/api/server")).body.status, "stopping");
    assert.equal((await f.power("start")).status, 409);
    f.killers[0].emit("close", 0);
  }
  assert.equal((await first).status, 200);
  assert.equal((await second).status, 200);
  assert.equal((await f.request("/api/server")).body.status, "offline");
  assert.equal(f.children.length, 1);
  assert.equal((await f.power("force-stop", { confirmed: true })).status, 409);
  const audit = (await f.request("/api/audit")).body.entries;
  assert.equal(
    audit.filter((entry) => entry.action === "Server force stopped").length,
    1,
  );
  assert.equal((await f.power("start")).status, 200);
  assert.equal(f.children.length, 2);
});

test("failed termination stays stopping, reports failure, and allows a fresh explicit retry", async (t) => {
  const options = { failKill: true };
  const f = await fixture(t, options);
  await f.power("stop");
  const failed = await f.power("force-stop", { confirmed: true });
  assert.equal(failed.status, 503);
  assert.match(failed.body.error, /still stopping\. Try Force Stop again/);
  assert.doesNotMatch(failed.body.error, /taskkill|Fixture termination/);
  assert.equal((await f.request("/api/server")).body.status, "stopping");
  assert.equal((await f.power("start")).status, 409);
  options.failKill = false;
  const retry = f.power("force-stop", { confirmed: true });
  await eventually(() => f.killers.length === 2);
  f.killers[1].emit?.("close", 0);
  f.children[0].emit("close", 1);
  assert.equal((await retry).status, 200);
  assert.equal((await f.request("/api/server")).body.status, "offline");
  const audit = (await f.request("/api/audit")).body.entries;
  assert.ok(audit.some((entry) => entry.action === "Server force stop failed"));
});

test("a successful killer does not report offline before the child exits", async (t) => {
  const f = await fixture(t);
  await f.power("stop");
  const pending = f.power("force-stop", { confirmed: true });
  await eventually(() => f.killers.length === 1);
  f.killers[0].emit?.("close", 0);
  const timedOut = await pending;
  assert.equal(timedOut.status, 503);
  assert.match(timedOut.body.error, /still stopping\. Try Force Stop again/);
  assert.equal((await f.request("/api/server")).body.status, "stopping");
  assert.equal((await f.power("start")).status, 409);
  f.children[0].emit("close", 1);
  assert.equal((await f.request("/api/server")).body.status, "offline");
});

test(
  "Windows tree failure after wrapper exit keeps retries available until the tree is verified stopped",
  { skip: process.platform !== "win32" },
  async (t) => {
    let verifiedStopped = false;
    const f = await fixture(t, {
      createWindowsProcessTree: (child, settings) => ({
        terminate: () =>
          verifiedStopped
            ? Promise.resolve()
            : terminateProcessTree(child, { ...settings, tree: true }),
      }),
    });
    await f.power("restart");
    const pending = f.power("force-stop", { confirmed: true });
    await eventually(() => f.killers.length === 1);
    f.children[0].emit("close", 1);
    f.killers[0].emit("close", 1);
    const failed = await pending;
    assert.equal(failed.status, 503);
    assert.match(
      failed.body.error,
      /some server processes may still be stopping/,
    );
    assert.match(failed.body.error, /Try Force Stop again/);
    assert.doesNotMatch(failed.body.error, /taskkill/);
    assert.equal((await f.request("/api/server")).body.status, "stopping");
    assert.equal((await f.power("start")).status, 409);
    assert.equal(f.children.length, 1);
    verifiedStopped = true;
    assert.equal(
      (await f.power("force-stop", { confirmed: true })).status,
      200,
    );
    assert.equal((await f.request("/api/server")).body.status, "offline");
    assert.equal(
      f.killers.length,
      1,
      "Do not target the exited root PID again",
    );
    assert.equal(f.children.length, 1, "Force Stop cancels a queued restart");
    assert.equal((await f.power("start")).status, 200);
    assert.equal(f.children.length, 2);
  },
);

for (const remainingExitsNaturally of [false, true]) {
  test(
    `Windows retry ${remainingExitsNaturally ? "verifies natural exit" : "stops surviving descendants"} after a failed kill and later launcher exit`,
    { skip: process.platform !== "win32" },
    async (t) => {
      let rows = [];
      let failKill = true;
      const targeted = [];
      const f = await fixture(t, {
        createWindowsProcessTree: (child, { startedAt }) => {
          const createdAt = String(
            621355968000000000n + BigInt(startedAt) * 10000n,
          );
          rows = [
            { pid: child.pid, parentPid: 1, createdAt },
            {
              pid: child.pid + 100,
              parentPid: child.pid,
              createdAt: String(BigInt(createdAt) + 10000n),
            },
          ];
          return createWindowsProcessTree(child, {
            startedAt,
            readSnapshot: async () => rows,
            killProcesses: async (owned) => {
              targeted.push(owned.map((row) => row.pid));
              if (failKill) throw new Error("Fixture access denied");
              rows = [];
            },
          });
        },
      });
      await f.power("restart");
      const failure = await f.power("force-stop", { confirmed: true });
      assert.equal(failure.status, 503);
      assert.equal((await f.power("start")).status, 409);
      const child = f.children[0];
      rows = rows.filter((row) => row.pid !== child.pid);
      child.emit("exit", 0);
      child.emit("close", 0);
      assert.equal((await f.request("/api/server")).body.status, "stopping");
      failKill = false;
      if (remainingExitsNaturally) rows = [];
      const attemptsBeforeRetry = targeted.length;
      const retried = await f.power("force-stop", { confirmed: true });
      assert.equal(retried.status, 200, JSON.stringify(retried));
      assert.equal((await f.request("/api/server")).body.status, "offline");
      assert.equal(f.children.length, 1);
      assert.equal(f.killers.length, 0, "Never use the dead launcher PID");
      if (remainingExitsNaturally)
        assert.equal(targeted.length, attemptsBeforeRetry);
      else assert.deepEqual(targeted.at(-1), [child.pid + 100]);
    },
  );
}

test(
  "Windows records the tree before Force Stop only for launchers",
  { skip: process.platform !== "win32" },
  async (t) => {
    for (const launcher of [false, true]) {
      let snapshots = 0;
      const f = await fixture(t, {
        launcher,
        createWindowsProcessTree: (child, settings) =>
          createWindowsProcessTree(child, {
            ...settings,
            readSnapshot: async () => {
              snapshots++;
              return [];
            },
          }),
      });
      if (launcher) await eventually(() => snapshots >= 2);
      const beforeStop = snapshots;
      assert.equal((await f.power("stop")).status, 200);
      await new Promise((resolve) => setTimeout(resolve, 20));
      if (launcher) assert.ok(snapshots > beforeStop, "a stop refreshes it");
      // Java started directly is the server process itself.
      else assert.equal(snapshots, 0);
    }
  },
);

test(
  "Windows Force Stop ends a server process whose launcher exited first",
  { skip: process.platform !== "win32" },
  async (t) => {
    let rows = [];
    let snapshots = 0;
    const targeted = [];
    const f = await fixture(t, {
      launcher: true,
      createWindowsProcessTree: (child, { startedAt }) => {
        const createdAt = String(
          621355968000000000n + BigInt(startedAt) * 10000n,
        );
        rows = [
          { pid: child.pid, parentPid: 1, createdAt },
          {
            pid: child.pid + 100,
            parentPid: child.pid,
            createdAt: String(BigInt(createdAt) + 10000n),
          },
        ];
        return createWindowsProcessTree(child, {
          startedAt,
          readSnapshot: async () => {
            snapshots++;
            return rows;
          },
          killProcesses: async (owned) => {
            targeted.push(owned.map((row) => row.pid));
            rows = [];
            // The server process held the launcher's output pipes open.
            setImmediate(() => child.emit("close", 1));
          },
        });
      },
    });
    // The panel recorded the tree at start and once the server was running.
    await eventually(() => snapshots >= 2);
    assert.equal((await f.power("stop")).status, 200);
    const child = f.children[0];
    rows = rows.filter((row) => row.pid !== child.pid);
    child.emit("exit", 1);
    assert.equal((await f.request("/api/server")).body.status, "stopping");
    const forced = await f.power("force-stop", { confirmed: true });
    assert.equal(forced.status, 200, JSON.stringify(forced));
    assert.deepEqual(targeted, [[child.pid + 100]]);
    assert.equal(f.killers.length, 0, "Never use the exited launcher PID");
    assert.equal((await f.request("/api/server")).body.status, "offline");
  },
);

test("a hung taskkill helper times out without targeting unrelated processes", async () => {
  const helper = new EventEmitter();
  let helperStopped = false;
  helper.kill = () => {
    helperStopped = true;
    helper.emit("close", 0);
  };
  await assert.rejects(
    terminateProcessTree(
      { pid: 12345 },
      {
        tree: true,
        platform: "win32",
        timeoutMs: 10,
        spawnProcess: (_executable, args) => {
          assert.deepEqual(args, ["/PID", "12345", "/T", "/F"]);
          return helper;
        },
      },
    ),
    /Timed out stopping/,
  );
  assert.equal(helperStopped, true);
});

async function until(check, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) assert.fail("Timed out waiting for the server");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

// Starts run.bat with a Node stand-in for Minecraft that announces shutdown
// on "stop" but never exits, like a server hung while saving its world.
async function startHungBatchServer(t) {
  const root = await fs.mkdtemp(
    path.join(await fs.realpath(os.tmpdir()), "mc-force-stop-real-"),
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
  const unrelated = spawn(
    process.execPath,
    ["-e", "setInterval(() => {}, 1000)"],
    { windowsHide: true, stdio: "ignore" },
  );
  let child;
  let observations = 0;
  let serverPid;
  let serverStopped = false;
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
    // Process-tree enumeration is slower on a busy Windows desktop than the
    // mocked timeout checks above. Keep this integration deadline bounded.
    forceStopTimeoutMs: 20000,
    telemetry: { reset() {}, sample: async () => ({ available: false }) },
    publicAddress: { resolve: async () => null },
    spawnServer: (...args) => {
      child = spawn(...args);
      return child;
    },
    // The real tracker, counting finished observations so a test can wait
    // until the panel has recorded the tree.
    createWindowsProcessTree: (tracked, settings) => {
      const tree = createWindowsProcessTree(tracked, settings);
      return {
        ...tree,
        observe: () =>
          tree.observe().then(() => {
            observations++;
          }),
      };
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
  const power = (action, extra = {}) =>
    request("/api/server/power", json({ action, ...extra }));
  const panelLog = async () =>
    (await request("/api/console")).body.lines
      .map((line) => line.message)
      .filter((message) => message.startsWith("[Panel]"))
      .join("\n");
  t.after(async () => {
    let terminationError;
    let treeStopped = false;
    try {
      if (child && child.exitCode === null && child.signalCode === null) {
        await terminateProcessTree(child, { tree: true, timeoutMs: 20000 });
        treeStopped = true;
      }
    } catch (cause) {
      terminationError = cause;
      child.kill();
    }
    try {
      // A failed taskkill, or a launcher that exited first, must not leak the
      // deliberately hung server process. Use its PID only while the test has
      // not seen it end, since Windows may then give the PID to another process.
      if (serverPid && !serverStopped && !treeStopped) {
        try {
          process.kill(serverPid);
        } catch (error) {
          if (error.code !== "ESRCH") throw error;
        }
      }
    } finally {
      unrelated.kill();
      listener.closeAllConnections();
      await Promise.all([
        panel.close(),
        new Promise((resolve) => listener.close(resolve)),
      ]);
    }
    assert.equal(path.dirname(root), await fs.realpath(os.tmpdir()));
    assert.ok(path.basename(root).startsWith("mc-force-stop-real-"));
    await fs.rm(root, { recursive: true, force: true });
    if (terminationError) throw terminationError;
  });
  assert.equal((await power("start")).status, 200);
  await eventually(
    async () => (await request("/api/server")).body.status === "running",
  );
  serverPid = Number(
    await fs.readFile(path.join(serverDir, "server.pid"), "utf8"),
  );
  return {
    request,
    power,
    serverPid,
    launcher: () => child,
    observations: () => observations,
    async stopGracefully() {
      assert.equal((await power("stop")).status, 200);
      await new Promise((resolve) => setTimeout(resolve, 80));
      assert.equal((await request("/api/server")).body.status, "stopping");
      assert.doesNotThrow(() => process.kill(serverPid, 0));
    },
    async forceStop() {
      // A 503 means this attempt could not confirm the tree stopped (for
      // example a process was still exiting during the check on a busy
      // runner) and asks for another Force Stop. Retry as a user would, and
      // record the panel's reason so a repeated failure shows its cause.
      let forced;
      for (let attempt = 1; attempt <= 3; attempt++) {
        forced = await power("force-stop", { confirmed: true });
        if (forced.status !== 503) break;
        t.diagnostic(
          `Force Stop attempt ${attempt} returned 503:\n${await panelLog()}`,
        );
      }
      const log = await panelLog();
      assert.equal(forced.status, 200, `${JSON.stringify(forced)}\n${log}`);
      assert.equal(forced.body.status, "offline");
      // The panel recorded the launcher while it was alive, so its identity is
      // never in doubt, even when Windows and Node clocks disagree.
      assert.doesNotMatch(log, /before its process tree could be identified/);
      assert.throws(() => process.kill(serverPid, 0), { code: "ESRCH" });
      serverStopped = true;
      assert.doesNotThrow(() => process.kill(unrelated.pid, 0));
    },
  };
}

test(
  "real Windows Force Stop ends a hung saving batch tree and leaves unrelated processes running",
  { skip: process.platform !== "win32", timeout: 90000 },
  async (t) => {
    const server = await startHungBatchServer(t);
    await server.stopGracefully();
    await server.forceStop();
  },
);

test(
  "real Windows Force Stop ends the server process after its batch launcher exits first",
  { skip: process.platform !== "win32", timeout: 90000 },
  async (t) => {
    const server = await startHungBatchServer(t);
    // The panel records the tree at start and once the server is running.
    await until(() => server.observations() >= 2);
    await server.stopGracefully();
    // The launcher exits while its server process is still saving: end only
    // cmd.exe, as closing it in Task Manager would. The server process keeps
    // the launcher's output pipes open, so the panel sees exit but not close.
    const launcher = server.launcher();
    const exited = once(launcher, "exit");
    launcher.kill();
    await exited;
    assert.doesNotThrow(() => process.kill(server.serverPid, 0));
    assert.equal((await server.request("/api/server")).body.status, "stopping");
    await server.forceStop();
  },
);
