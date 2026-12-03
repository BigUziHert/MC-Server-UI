import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { crc32 } from "node:zlib";
import { createLaunchpad } from "./launchpad.mjs";
import { createRecycleBin } from "./recycle-bin.mjs";
import { containedSourcePath } from "./import.mjs";
import yauzl from "yauzl";

const safePath = (root, relative = "") =>
  relative ? containedSourcePath(root, relative) : fs.realpath(root);
const hash = (value) => createHash("sha512").update(value).digest("hex");
const gate = () => {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
function zip(entries) {
  const chunks = [],
    central = [];
  let offset = 0;
  for (const [filename, value] of entries) {
    const name = Buffer.from(filename),
      data = Buffer.from(value);
    const local = Buffer.alloc(30),
      row = Buffer.alloc(46);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    row.writeUInt32LE(0x02014b50);
    row.writeUInt16LE(0x314, 4);
    row.writeUInt16LE(20, 6);
    row.writeUInt32LE(crc32(data), 16);
    row.writeUInt32LE(data.length, 20);
    row.writeUInt32LE(data.length, 24);
    row.writeUInt16LE(name.length, 28);
    row.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    row.writeUInt32LE(offset, 42);
    chunks.push(local, name, data);
    central.push(row, name);
    offset += local.length + name.length + data.length;
  }
  const directory = Buffer.concat(central),
    end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, directory, end]);
}
function mod(loader, id, dependencies = [], extra = {}, bundled = []) {
  const nested = bundled.map((contents, index) => [
    `libs/nested-${index}.jar`,
    contents,
  ]);
  if (loader === "fabric" || loader === "quilt") {
    const metadata = {
      schemaVersion: 1,
      id,
      version: "1.0",
      name: id,
      depends: Object.fromEntries(dependencies.map((value) => [value, "*"])),
      ...(nested.length && { jars: nested.map(([file]) => ({ file })) }),
      ...extra,
    };
    return zip([["fabric.mod.json", JSON.stringify(metadata)], ...nested]);
  }
  const declaration = [
    'modLoader="javafml"',
    'loaderVersion="[1,)"',
    'license="MIT"',
    ...(extra.clientSideOnly === undefined
      ? []
      : [`clientSideOnly=${JSON.stringify(extra.clientSideOnly)}`]),
    "[[mods]]",
    `modId="${id}"`,
    `version="${extra.version ?? "1.0"}"`,
    `displayName="${id}"`,
    ...dependencies.flatMap((value) => [
      `[[dependencies.${id}]]`,
      `modId="${value.id ?? value}"`,
      loader === "neoforge"
        ? `type="${value.type ?? "required"}"`
        : `mandatory=${value.mandatory ?? true}`,
      `versionRange="${value.range ?? "[1,)"}"`,
      `side="${value.side ?? "BOTH"}"`,
    ]),
  ].join("\n");
  return zip([
    [
      `META-INF/${loader === "neoforge" ? "neoforge.mods.toml" : "mods.toml"}`,
      declaration,
    ],
    ...(nested.length
      ? [
          [
            "META-INF/jarjar/metadata.json",
            JSON.stringify({ jars: nested.map(([path]) => ({ path })) }),
          ],
          ...nested,
        ]
      : []),
  ]);
}
async function fixture(
  t,
  { loader = "neoforge", files = {}, ...options } = {},
) {
  const temp = await fs.realpath(os.tmpdir());
  const root = await fs.mkdtemp(path.join(temp, "mc-removal-test-"));
  const serverDir = path.join(root, "server"),
    dataDir = path.join(root, "panel");
  await fs.mkdir(path.join(serverDir, "mods"), { recursive: true });
  await fs.mkdir(dataDir);
  for (const [name, contents] of Object.entries(files))
    await fs.writeFile(path.join(serverDir, "mods", name), contents);
  const bin = await createRecycleBin({ serverDir, dataDir, safePath });
  const state = {
    server: {
      status: "offline",
      mode: "live",
      loader,
      gameVersion: "1.21.1",
      world: "world",
    },
    mutations: 0,
    locked: false,
    recycleGate: null,
    recycleFailure: null,
    downloadGate: null,
    network: [],
  };
  const payload = mod(loader, "installed");
  const selection = {
    platform: "fixture",
    type: "mod",
    projectId: "installed",
    versionId: "v1",
    loader,
    gameVersion: "1.21.1",
  };
  const service = await createLaunchpad({
    serverDir,
    dataDir,
    safePath,
    getServer: async () => state.server,
    recycle: async (relative) => {
      if (state.recycleFailure === relative)
        throw Object.assign(new Error("Fixture recycle failure"), {
          code: "EBUSY",
        });
      if (state.recycleGate) {
        state.recycleGate.entered.resolve();
        await state.recycleGate.release.promise;
      }
      return bin.recycle(relative);
    },
    restore: (id) => bin.restore(id),
    withMinecraftMutation: async (work) => {
      if (state.locked)
        throw Object.assign(new Error("Mutation is locked"), { status: 409 });
      state.locked = true;
      state.mutations++;
      try {
        return await work();
      } finally {
        state.locked = false;
      }
    },
    fetch: async (url) => {
      state.network.push(String(url));
      if (String(url) === "https://cdn.modrinth.com/installed.jar") {
        if (state.downloadGate) {
          state.downloadGate.entered.resolve();
          await state.downloadGate.release.promise;
        }
        return new Response(payload);
      }
      if (new URL(url).pathname === "/v2/version_files")
        return Response.json({});
      throw new Error(`Unexpected network access: ${url}`);
    },
    extraProviders: [
      {
        id: "fixture",
        name: "Fixture catalog",
        types: ["mod"],
        available: true,
        downloadHosts: ["cdn.modrinth.com"],
        resolve: async () => ({
          title: "Installed mod",
          versionName: "1.0",
          dependencies: [],
          files: [
            {
              path: "installed.jar",
              size: payload.length,
              hashes: { sha512: hash(payload) },
              url: "https://cdn.modrinth.com/installed.jar",
            },
          ],
        }),
      },
    ],
    ...options,
  });
  t.after(async () => {
    state.recycleGate?.release.resolve();
    state.downloadGate?.release.resolve();
    await service.close();
    assert.equal(path.dirname(root), temp);
    assert.match(path.basename(root), /^mc-removal-test-/);
    await fs.rm(root, { recursive: true, force: true });
  });
  return {
    root,
    serverDir,
    dataDir,
    service,
    bin,
    state,
    selection,
    payload,
    read: (relative) => fs.readFile(path.join(serverDir, relative)),
    write: (relative, bytes) =>
      fs.writeFile(path.join(serverDir, relative), bytes),
    receipts: async () =>
      JSON.parse(
        await fs.readFile(
          path.join(dataDir, "launchpad", "installed.json"),
          "utf8",
        ),
      ),
  };
}
async function finish(service, id) {
  const deadline = performance.now() + 15_000;
  let job;
  do {
    ({ job } = service.job(id));
    if (["completed", "failed"].includes(job.status)) return job;
    await new Promise((resolve) => setTimeout(resolve, 25));
  } while (performance.now() < deadline);
  assert.fail(`Installation fixture did not finish: ${JSON.stringify(job)}`);
}
async function install(f) {
  const plan = await f.service.preview(f.selection);
  const { job } = await f.service.install({
    planId: plan.planId,
    confirmed: true,
  });
  const result = await finish(f.service, job.id);
  assert.equal(result.status, "completed", result.error);
}

for (const loader of ["neoforge", "forge", "fabric", "quilt"]) {
  test(`${loader} removal blocks installed required dependents without any provider request`, async (t) => {
    const library = mod(loader, "library"),
      consumer = mod(loader, "consumer", ["library"]);
    const f = await fixture(t, {
      loader,
      files: { "library.jar": library, "consumer.jar": consumer },
    });
    const result = await f.service.removalPreview({ path: "mods/library.jar" });
    assert.equal(result.blocked, true);
    assert.deepEqual(result.dependents, [
      { path: "mods/consumer.jar", title: "consumer" },
    ]);
    assert.deepEqual(result.warnings, []);
    assert.equal(result.planId, undefined);
    await assert.rejects(
      f.service.remove({ planId: result.planId, confirmed: true }),
      { status: 409 },
    );
    assert.deepEqual(await f.read("mods/library.jar"), library);
    assert.deepEqual(await f.bin.list(), []);
    assert.deepEqual(f.state.network, []);
    assert.equal(f.state.mutations, 0);
  });
}

for (const loader of ["forge", "neoforge"]) {
  for (const clientSideOnly of [false, true]) {
    test(`${loader} removal applies clientSideOnly=${clientSideOnly} using the selected loader`, async (t) => {
      const library = mod(loader, "library");
      const consumer = mod(loader, "consumer", ["library"], { clientSideOnly });
      const f = await fixture(t, {
        loader,
        files: { "library.jar": library, "consumer.jar": consumer },
      });
      const plan = await f.service.removalPreview({ path: "mods/library.jar" });
      const blocked = loader === "neoforge" || !clientSideOnly;
      assert.equal(plan.blocked, blocked);
      assert.deepEqual(
        plan.dependents,
        blocked ? [{ path: "mods/consumer.jar", title: "consumer" }] : [],
      );
      assert.deepEqual(plan.warnings, []);
      assert.equal(plan.requiresAcknowledgement, false);
      if (blocked) {
        assert.equal(plan.planId, undefined);
        await assert.rejects(
          f.service.remove({
            planId: plan.planId,
            confirmed: true,
            acknowledgedUnreadableDependencies: true,
          }),
          { status: 409 },
        );
        assert.deepEqual(await f.read("mods/library.jar"), library);
        assert.deepEqual(await f.bin.list(), []);
        assert.equal(f.state.mutations, 0);
      } else {
        await f.service.remove({ planId: plan.planId, confirmed: true });
        await assert.rejects(f.read("mods/library.jar"), { code: "ENOENT" });
      }
      assert.deepEqual(await f.read("mods/consumer.jar"), consumer);
      assert.deepEqual(f.state.network, []);
    });
  }
}

test("NeoForge clientSideOnly does not hide bundled dependents or bypass unreadable metadata guards", async (t) => {
  const library = mod("neoforge", "library", [], { clientSideOnly: true });
  const consumer = mod(
    "neoforge",
    "consumer_container",
    [],
    {
      clientSideOnly: true,
    },
    [mod("neoforge", "consumer", ["library"], { clientSideOnly: true })],
  );
  const f = await fixture(t, {
    files: {
      "library.jar": library,
      "consumer.jar": consumer,
      "broken.jar": "not a ZIP",
    },
  });
  const blocked = await f.service.removalPreview({ path: "mods/library.jar" });
  assert.equal(blocked.blocked, true);
  assert.deepEqual(blocked.dependents, [
    { path: "mods/consumer.jar", title: "consumer_container" },
  ]);
  assert.equal(blocked.requiresAcknowledgement, true);
  assert.match(blocked.warnings.join("\n"), /broken.jar/);
  assert.equal(blocked.planId, undefined);
  await assert.rejects(
    f.service.remove({
      planId: blocked.planId,
      confirmed: true,
      acknowledgedUnreadableDependencies: true,
    }),
    { status: 409 },
  );
  const removable = await f.service.removalPreview({
    path: "mods/consumer.jar",
  });
  assert.equal(removable.blocked, false);
  assert.equal(removable.requiresAcknowledgement, true);
  await assert.rejects(
    f.service.remove({ planId: removable.planId, confirmed: true }),
    { status: 400 },
  );
  await f.service.remove({
    planId: removable.planId,
    confirmed: true,
    acknowledgedUnreadableDependencies: true,
  });
  await assert.rejects(f.read("mods/consumer.jar"), { code: "ENOENT" });
  assert.deepEqual(await f.read("mods/library.jar"), library);
  assert.equal((await f.read("mods/broken.jar")).toString(), "not a ZIP");
  assert.deepEqual(f.state.network, []);
});

for (const loader of ["neoforge", "forge", "fabric"]) {
  test(`${loader} optional and client-only dependencies do not prevent removal`, async (t) => {
    const files = { "library.jar": mod(loader, "library") };
    if (loader === "fabric") {
      files["optional.jar"] = mod(loader, "optional", [], {
        suggests: { library: "*" },
        recommends: { library: "*" },
      });
      files["client.jar"] = mod(loader, "client", ["library"], {
        environment: "client",
      });
    } else {
      files["optional.jar"] = mod(
        loader,
        "optional",
        [{ id: "library", type: "optional", mandatory: false }],
        { clientSideOnly: loader === "neoforge" },
      );
      files["client.jar"] = mod(
        loader,
        "client",
        [{ id: "library", side: "CLIENT" }],
        { clientSideOnly: loader === "neoforge" },
      );
    }
    const f = await fixture(t, { loader, files });
    const plan = await f.service.removalPreview({ path: "mods/library.jar" });
    assert.equal(plan.blocked, false);
    const result = await f.service.remove({
      planId: plan.planId,
      confirmed: true,
    });
    assert.equal(result.recycled.originalPath, "mods/library.jar");
    await assert.rejects(f.read("mods/library.jar"), { code: "ENOENT" });
    for (const name of ["optional.jar", "client.jar"])
      assert.deepEqual(await f.read(`mods/${name}`), files[name]);
  });
}

test("removing a consumer retains its shared dependencies, other mods and configuration", async (t) => {
  const files = {
    "library.jar": mod("neoforge", "library"),
    "consumer.jar": mod("neoforge", "consumer", ["library"]),
    "other.jar": mod("neoforge", "other", ["library"]),
  };
  const events = [];
  const f = await fixture(t, {
    files,
    audit: async (...event) => events.push(event),
  });
  await fs.mkdir(path.join(f.serverDir, "config"));
  await f.write("config/consumer.toml", "keep configuration\n");
  const plan = await f.service.removalPreview({ path: "mods/consumer.jar" });
  assert.equal(plan.blocked, false);
  assert.deepEqual(
    plan.files.map((value) => value.path),
    ["mods/consumer.jar"],
  );
  assert.deepEqual(events, []);
  await f.service.remove({ planId: plan.planId, confirmed: true });
  assert.deepEqual(events, [
    ["Mod deleted", "mods/consumer.jar moved to Recycle Bin."],
  ]);
  for (const name of ["library.jar", "other.jar"])
    assert.deepEqual(await f.read(`mods/${name}`), files[name]);
  assert.equal(
    (await f.read("config/consumer.toml")).toString(),
    "keep configuration\n",
  );
  assert.equal((await f.bin.list()).length, 1);
});

for (const requiresSelected of [false, true]) {
  test(`removal inspects large library wrappers and mixed-case metadata while ${requiresSelected ? "protecting a required mod" : "allowing an unrelated mod to be removed"}`, async (t) => {
    const metadata = [
      'modLoader="javafml"',
      'loaderVersion="[1,)"',
      "[[mods]]",
      'modId="bundled_consumer"',
      'version="1.0"',
      'displayName="Bundled Consumer"',
      "[[dependencies.bundled_consumer]]",
      `modId="${requiresSelected ? "selected" : "minecraft"}"`,
      'type="REQUIRED"',
      'side="BOTH"',
    ].join("\n");
    const child = zip([
      ["META-INF/neoforge.mods.toml", metadata],
      ["assets/large-resource.bin", Buffer.alloc(17 * 1024 ** 2, 7)],
    ]);
    const wrapper = zip([
      [
        "META-INF/MANIFEST.MF",
        "Manifest-Version: 1.0\r\nFMLModType: LIBRARY\r\n\r\n",
      ],
      [
        "META-INF/jarjar/metadata.json",
        JSON.stringify({ jars: [{ path: "META-INF/jarjar/consumer.jar" }] }),
      ],
      ["META-INF/jarjar/consumer.jar", child],
      ["assets/example/Texture.png", "upper-case resource"],
      ["assets/example/texture.png", "lower-case resource"],
      ...Array.from({ length: 10010 }, (_, index) => [
        `assets/example/${index}.json`,
        "{}",
      ]),
    ]);
    const selected = mod("neoforge", "selected");
    const f = await fixture(t, {
      files: { "selected.jar": selected, "large-wrapper.jar": wrapper },
    });
    const plan = await f.service.removalPreview({ path: "mods/selected.jar" });
    assert.deepEqual(plan.warnings, []);
    assert.equal(plan.blocked, requiresSelected);
    assert.deepEqual(
      plan.dependents.map((value) => value.path),
      requiresSelected ? ["mods/large-wrapper.jar"] : [],
    );
    if (requiresSelected) {
      assert.equal(plan.planId, undefined);
      assert.deepEqual(await f.read("mods/selected.jar"), selected);
      assert.deepEqual(await f.bin.list(), []);
    } else {
      await f.service.remove({ planId: plan.planId, confirmed: true });
      await assert.rejects(f.read("mods/selected.jar"), { code: "ENOENT" });
      assert.deepEqual(
        (await f.bin.list()).map((entry) => entry.originalPath),
        ["mods/selected.jar"],
      );
    }
    assert.deepEqual(await f.read("mods/large-wrapper.jar"), wrapper);
    assert.deepEqual(f.state.network, []);
  });
}

test("bundled mod IDs and dependencies protect their containing JARs", async (t) => {
  const container = (id, nested) =>
    zip([
      [
        "fabric.mod.json",
        JSON.stringify({
          schemaVersion: 1,
          id,
          version: "1.0",
          jars: [{ file: "libs/nested.jar" }],
        }),
      ],
      ["libs/nested.jar", nested],
    ]);
  const library = container(
    "library_container",
    mod("fabric", "library", [], { provides: ["library_alias"] }),
  );
  const consumer = container(
    "consumer_container",
    mod("fabric", "consumer", ["library_alias"]),
  );
  const f = await fixture(t, {
    loader: "fabric",
    files: { "library.jar": library, "consumer.jar": consumer },
  });
  const blocked = await f.service.removalPreview({ path: "mods/library.jar" });
  assert.equal(blocked.blocked, true);
  assert.deepEqual(
    blocked.dependents.map((value) => value.path),
    ["mods/consumer.jar"],
  );
  assert.deepEqual(blocked.warnings, []);
  const removable = await f.service.removalPreview({
    path: "mods/consumer.jar",
  });
  assert.equal(removable.blocked, false);
  await f.service.remove({ planId: removable.planId, confirmed: true });
  assert.deepEqual(await f.read("mods/library.jar"), library);
});

test("native Quilt metadata protects qualified aliases while optional and client dependencies stay removable", async (t) => {
  const quilt = (id, extra = {}) =>
    zip([
      [
        "quilt.mod.json",
        JSON.stringify({
          schema_version: 1,
          quilt_loader: {
            group: "test",
            id,
            version: "1.0",
            metadata: { name: id },
            ...extra,
          },
        }),
      ],
    ]);
  const f = await fixture(t, {
    loader: "quilt",
    files: {
      "library.jar": quilt("library", {
        provides: [{ id: "library_alias", version: "1.0" }],
      }),
      "consumer.jar": quilt("consumer", {
        depends: [{ id: "test:library_alias", versions: "*" }],
      }),
      "optional.jar": quilt("optional", {
        depends: [{ id: "library_alias", optional: true }],
      }),
      "client.jar": quilt("client", {
        depends: [{ id: "library_alias", environment: "client" }],
      }),
    },
  });
  const blocked = await f.service.removalPreview({ path: "mods/library.jar" });
  assert.equal(blocked.blocked, true);
  assert.deepEqual(
    blocked.dependents.map((value) => value.path),
    ["mods/consumer.jar"],
  );
  assert.deepEqual(blocked.warnings, []);
  const consumerPlan = await f.service.removalPreview({
    path: "mods/consumer.jar",
  });
  await f.service.remove({ planId: consumerPlan.planId, confirmed: true });
  assert.equal(
    (await f.service.removalPreview({ path: "mods/library.jar" })).blocked,
    false,
  );
});

for (const loader of ["neoforge", "forge", "fabric", "quilt"]) {
  for (const provider of ["standalone", "bundled", "consumer"]) {
    test(`${loader} removal permits shared bundled libraries supplied by another ${provider} JAR`, async (t) => {
      const lithostitched = mod(loader, "lithostitched"),
        sablecompanion = mod(loader, "sablecompanion");
      const files = {
        "create_submarine.jar": mod(loader, "create_submarine", [], {}, [
          lithostitched,
          sablecompanion,
        ]),
        "ctov.jar": mod(
          loader,
          "ctov",
          ["lithostitched"],
          {},
          provider === "consumer" ? [lithostitched] : [],
        ),
        "terralith.jar": mod(loader, "terralith", ["lithostitched"]),
        "createpropulsion.jar": mod(
          loader,
          "createpropulsion",
          ["sablecompanion"],
          {},
          provider === "consumer" ? [sablecompanion] : [],
        ),
      };
      if (provider === "standalone") {
        files["lithostitched.jar"] = lithostitched;
        files["sablecompanion.jar"] = sablecompanion;
      } else if (provider === "bundled") {
        files["other_bundle.jar"] = mod(loader, "other_bundle", [], {}, [
          lithostitched,
          sablecompanion,
        ]);
      }
      const f = await fixture(t, { loader, files });
      const plan = await f.service.removalPreview({
        path: "mods/create_submarine.jar",
      });
      assert.equal(plan.blocked, false);
      assert.deepEqual(plan.dependents, []);
      assert.deepEqual(plan.warnings, []);
      await f.service.remove({ planId: plan.planId, confirmed: true });
      await assert.rejects(f.read("mods/create_submarine.jar"), {
        code: "ENOENT",
      });
      for (const [name, contents] of Object.entries(files))
        if (name !== "create_submarine.jar")
          assert.deepEqual(await f.read(`mods/${name}`), contents);
      assert.deepEqual(
        (await f.bin.list()).map((entry) => entry.originalPath),
        ["mods/create_submarine.jar"],
      );
      assert.deepEqual(f.state.network, []);
    });
  }

  test(`${loader} alternate shared libraries do not hide unique bundled or direct required dependencies`, async (t) => {
    const lithostitched = mod(loader, "lithostitched");
    const selected = mod(loader, "create_submarine", [], {}, [
      lithostitched,
      mod(loader, "sablecompanion"),
    ]);
    const f = await fixture(t, {
      loader,
      files: {
        "create_submarine.jar": selected,
        "lithostitched.jar": lithostitched,
        "ctov.jar": mod(loader, "ctov", ["lithostitched"]),
        "terralith.jar": mod(loader, "terralith", ["lithostitched"]),
        "createpropulsion.jar": mod(loader, "createpropulsion", [
          "sablecompanion",
        ]),
        "submarine_addon.jar": mod(loader, "submarine_addon", [
          "create_submarine",
        ]),
      },
    });
    const plan = await f.service.removalPreview({
      path: "mods/create_submarine.jar",
    });
    assert.equal(plan.blocked, true);
    assert.deepEqual(
      plan.dependents.map((entry) => entry.path),
      ["mods/createpropulsion.jar", "mods/submarine_addon.jar"],
    );
    assert.deepEqual(plan.warnings, []);
    assert.equal(plan.planId, undefined);
    assert.deepEqual(await f.read("mods/create_submarine.jar"), selected);
    assert.deepEqual(await f.bin.list(), []);
  });
}

for (const loader of ["fabric", "quilt"]) {
  test(`${loader} remaining provided aliases satisfy shared bundled requirements`, async (t) => {
    const library =
      loader === "quilt"
        ? zip([
            [
              "quilt.mod.json",
              JSON.stringify({
                schema_version: 1,
                quilt_loader: {
                  group: "test",
                  id: "library",
                  version: "1.0",
                  provides: [{ id: "library_alias", version: "1.0" }],
                },
              }),
            ],
          ])
        : mod(loader, "library", [], { provides: ["library_alias"] });
    const f = await fixture(t, {
      loader,
      files: {
        "selected.jar": mod(loader, "selected", [], {}, [library]),
        "library.jar": library,
        "consumer.jar": mod(loader, "consumer", ["library_alias"]),
      },
    });
    const plan = await f.service.removalPreview({ path: "mods/selected.jar" });
    assert.equal(plan.blocked, false);
    assert.deepEqual(plan.dependents, []);
    assert.deepEqual(plan.warnings, []);
    await f.service.remove({ planId: plan.planId, confirmed: true });
    const soleProvider = await f.service.removalPreview({
      path: "mods/library.jar",
    });
    assert.equal(soleProvider.blocked, true);
    assert.deepEqual(
      soleProvider.dependents.map((entry) => entry.path),
      ["mods/consumer.jar"],
    );
  });
}

test("unreadable and client-only bundles cannot satisfy a server dependency during removal", async (t) => {
  const library = mod("fabric", "library");
  const f = await fixture(t, {
    loader: "fabric",
    files: {
      "selected.jar": mod("fabric", "selected", [], {}, [library]),
      "consumer.jar": mod("fabric", "consumer", ["library"]),
      // Inspection discovers the library ID before hitting invalid metadata.
      "unreadable.jar": mod("fabric", "library", [], { depends: [] }),
      "client.jar": mod("fabric", "client", [], { environment: "client" }, [
        library,
      ]),
    },
  });
  const plan = await f.service.removalPreview({ path: "mods/selected.jar" });
  assert.equal(plan.blocked, true);
  assert.deepEqual(
    plan.dependents.map((entry) => entry.path),
    ["mods/consumer.jar"],
  );
  assert.equal(plan.warnings.length, 1);
  assert.match(plan.warnings[0], /unreadable\.jar/);
  assert.equal(plan.planId, undefined);
  assert.deepEqual(await f.bin.list(), []);
});

for (const { name, ranges, versions, blocked, splitConsumers = false } of [
  {
    name: "an older alternate below the required version",
    ranges: ["[2,)"],
    versions: ["1.0"],
    blocked: true,
  },
  {
    name: "an older alternate within the required range",
    ranges: ["[1,)"],
    versions: ["1.0"],
    blocked: false,
  },
  {
    name: "alternates that satisfy different constraints separately",
    ranges: ["[1,2]", "[2,3]"],
    versions: ["1.0", "3.0"],
    blocked: true,
  },
  {
    name: "one alternate that satisfies all constraints",
    ranges: ["[1,2]", "[2,3]"],
    versions: ["1.0", "2.0", "3.0"],
    blocked: false,
  },
  {
    name: "separate consumers that cannot share any surviving version",
    ranges: ["[1,2]", "[2,3]"],
    versions: ["1.0", "3.0"],
    blocked: true,
    splitConsumers: true,
  },
  {
    name: "separate consumers that can share one surviving version",
    ranges: ["[1,2]", "[2,3]"],
    versions: ["1.0", "2.0", "3.0"],
    blocked: false,
    splitConsumers: true,
  },
]) {
  test(`NeoForge shared library removal checks ${name}`, async (t) => {
    const selected = mod("neoforge", "selected", [], {}, [
      mod("neoforge", "library", [], { version: "2.0" }),
    ]);
    const consumers = splitConsumers
      ? Object.fromEntries(
          ranges.map((range, index) => [
            `consumer-${index}.jar`,
            mod("neoforge", `consumer_${index}`, [{ id: "library", range }]),
          ]),
        )
      : {
          "consumer.jar": mod(
            "neoforge",
            "consumer",
            ranges.map((range) => ({ id: "library", range })),
          ),
        };
    const files = {
      "selected.jar": selected,
      ...consumers,
      ...Object.fromEntries(
        versions.map((version, index) => [
          `alternate-${index}.jar`,
          mod("neoforge", "library", [], { version }),
        ]),
      ),
    };
    const f = await fixture(t, { files });
    const plan = await f.service.removalPreview({ path: "mods/selected.jar" });
    assert.equal(plan.blocked, blocked);
    assert.deepEqual(
      plan.dependents.map((entry) => entry.path),
      blocked ? Object.keys(consumers).map((name) => `mods/${name}`) : [],
    );
    assert.deepEqual(plan.warnings, []);
    if (blocked) {
      assert.equal(plan.planId, undefined);
      assert.deepEqual(await f.read("mods/selected.jar"), selected);
    } else {
      await f.service.remove({ planId: plan.planId, confirmed: true });
      await assert.rejects(f.read("mods/selected.jar"), { code: "ENOENT" });
    }
    for (const [filename, contents] of Object.entries(files))
      if (filename !== "selected.jar")
        assert.deepEqual(await f.read(`mods/${filename}`), contents);
    assert.deepEqual(f.state.network, []);
  });
}

for (const loader of ["forge", "neoforge"]) {
  for (const version of ["1.0", "2.0"]) {
    test(`${loader} shared library removal respects optional compatibility constraints with surviving version ${version}`, async (t) => {
      const files = {
        "selected.jar": mod(loader, "selected", [], {}, [
          mod(loader, "library", [], { version: "2.0" }),
        ]),
        "alternate.jar": mod(loader, "library", [], { version }),
        "required.jar": mod(loader, "required_consumer", [
          { id: "library", range: "[1,)" },
        ]),
        "optional.jar": mod(loader, "optional_consumer", [
          {
            id: "library",
            range: "[2,)",
            type: "optional",
            mandatory: false,
          },
        ]),
      };
      const f = await fixture(t, { loader, files });
      const plan = await f.service.removalPreview({
        path: "mods/selected.jar",
      });
      const blocked = version === "1.0";
      assert.equal(plan.blocked, blocked);
      assert.deepEqual(
        plan.dependents.map((entry) => entry.path),
        blocked ? ["mods/required.jar"] : [],
      );
      assert.deepEqual(plan.warnings, []);
      if (blocked) {
        assert.equal(plan.planId, undefined);
        assert.deepEqual(
          await f.read("mods/selected.jar"),
          files["selected.jar"],
        );
        assert.deepEqual(await f.bin.list(), []);
      } else {
        await f.service.remove({ planId: plan.planId, confirmed: true });
        await assert.rejects(f.read("mods/selected.jar"), { code: "ENOENT" });
      }
      for (const [name, contents] of Object.entries(files))
        if (name !== "selected.jar")
          assert.deepEqual(await f.read(`mods/${name}`), contents);
      assert.deepEqual(f.state.network, []);
    });
  }
}

test("retaining one lower version cannot hide a higher bundled version needed by a Fabric consumer", async (t) => {
  const lower = mod("fabric", "library", [], { version: "1.0" });
  const selected = mod("fabric", "selected", [], {}, [
    lower,
    mod("fabric", "library", [], { version: "2.0" }),
  ]);
  const f = await fixture(t, {
    loader: "fabric",
    files: {
      "selected.jar": selected,
      "alternate.jar": lower,
      "consumer.jar": mod("fabric", "consumer", [], {
        depends: { library: ">=2.0" },
      }),
    },
  });
  const plan = await f.service.removalPreview({ path: "mods/selected.jar" });
  assert.equal(plan.blocked, true);
  assert.deepEqual(
    plan.dependents.map((entry) => entry.path),
    ["mods/consumer.jar"],
  );
  assert.deepEqual(plan.warnings, []);
  assert.equal(plan.planId, undefined);
  assert.deepEqual(await f.read("mods/selected.jar"), selected);
});

test("Create Submarine removal accepts retained Lithostitched and SableCompanion versions matching installed consumers", async (t) => {
  const files = {
    "create_submarine.jar": mod("neoforge", "create_submarine", [], {}, [
      mod("neoforge", "lithostitched", [], { version: "1.4.8" }),
      mod("neoforge", "sablecompanion", [], { version: "1.6.0" }),
    ]),
    "lithostitched.jar": mod("neoforge", "lithostitched", [], {
      version: "1.8.0",
    }),
    "sablecompanion.jar": mod("neoforge", "sablecompanion", [], {
      version: "1.4.2",
    }),
    "ctov.jar": mod("neoforge", "ctov", [
      { id: "lithostitched", range: "[1.5,)" },
    ]),
    "terralith.jar": mod("neoforge", "terralith", [
      { id: "lithostitched", range: "[1.7.7,)" },
    ]),
    "createpropulsion.jar": mod("neoforge", "createpropulsion", [
      { id: "sablecompanion", range: "*" },
    ]),
  };
  const f = await fixture(t, { files });
  const plan = await f.service.removalPreview({
    path: "mods/create_submarine.jar",
  });
  assert.equal(plan.blocked, false);
  assert.deepEqual(plan.dependents, []);
  assert.deepEqual(plan.warnings, []);
  await f.service.remove({ planId: plan.planId, confirmed: true });
  await assert.rejects(f.read("mods/create_submarine.jar"), {
    code: "ENOENT",
  });
  for (const [name, contents] of Object.entries(files))
    if (name !== "create_submarine.jar")
      assert.deepEqual(await f.read(`mods/${name}`), contents);
  assert.deepEqual(f.state.network, []);
});

for (const change of ["add", "replace", "remove"]) {
  test(`${change} of another mod invalidates an earlier removal review`, async (t) => {
    const selected = mod("neoforge", "selected");
    const f = await fixture(t, {
      files: {
        "selected.jar": selected,
        "other.jar": mod("neoforge", "other"),
      },
    });
    const plan = await f.service.removalPreview({ path: "mods/selected.jar" });
    if (change === "add")
      await f.write("mods/added.jar", mod("neoforge", "added", ["selected"]));
    if (change === "replace")
      await f.write("mods/other.jar", mod("neoforge", "other", ["selected"]));
    if (change === "remove")
      await fs.unlink(path.join(f.serverDir, "mods", "other.jar"));
    await assert.rejects(
      f.service.remove({ planId: plan.planId, confirmed: true }),
      /Installed content changed/,
    );
    assert.deepEqual(await f.read("mods/selected.jar"), selected);
    assert.deepEqual(await f.bin.list(), []);
  });
}

test("removal requires a stable supported server, an exact confirmation and a current review", async (t) => {
  const f = await fixture(t, {
    files: { "selected.jar": mod("neoforge", "selected") },
  });
  f.state.server.status = "running";
  const plan = await f.service.removalPreview({ path: "mods/selected.jar" });
  for (const confirmed of [undefined, false, "true", 1])
    await assert.rejects(f.service.remove({ planId: plan.planId, confirmed }), {
      status: 400,
    });
  for (const status of ["starting", "stopping"]) {
    f.state.server.status = status;
    await assert.rejects(
      f.service.remove({ planId: plan.planId, confirmed: true }),
      { status: 409 },
    );
  }
  f.state.server.status = "running";
  f.state.server.loader = "fabric";
  await assert.rejects(
    f.service.remove({ planId: plan.planId, confirmed: true }),
    /server changed/,
  );
  f.state.server.loader = "paper";
  await assert.rejects(
    f.service.removalPreview({ path: "mods/selected.jar" }),
    { status: 400 },
  );
  assert.deepEqual(await f.bin.list(), []);
});

test("removal paths stay in root-level mod JARs and unreadable declarations require acknowledgement", async (t) => {
  const selected = mod("neoforge", "selected");
  const f = await fixture(t, { files: { "selected.jar": selected } });
  for (const value of [
    undefined,
    "../selected.jar",
    "plugins/selected.jar",
    "mods/sub/selected.jar",
    "mods\\selected.jar",
    "mods/selected.jar/other",
    "mods/selected.txt",
    "mods/../selected.jar",
  ])
    await assert.rejects(f.service.removalPreview({ path: value }), {
      status: 400,
    });
  await assert.rejects(f.service.removalPreview({ path: "mods/missing.jar" }), {
    status: 404,
  });
  await f.write("mods/unreadable.jar", "not a ZIP");
  const result = await f.service.removalPreview({ path: "mods/selected.jar" });
  assert.equal(result.blocked, false);
  assert.equal(result.requiresAcknowledgement, true);
  assert.ok(result.planId);
  assert.match(result.warnings.join("\n"), /unreadable.jar/);
  assert.deepEqual(await f.read("mods/selected.jar"), selected);
  await assert.rejects(
    f.service.remove({ planId: result.planId, confirmed: true }),
    { status: 400 },
  );
  await f.service.remove({
    planId: result.planId,
    confirmed: true,
    acknowledgedUnreadableDependencies: true,
  });
  await assert.rejects(f.read("mods/selected.jar"), { code: "ENOENT" });
  const unreadable = await f.service.removalPreview({
    path: "mods/unreadable.jar",
  });
  assert.equal(unreadable.requiresAcknowledgement, true);
  await assert.rejects(
    f.service.remove({ planId: unreadable.planId, confirmed: true }),
    { status: 400 },
  );
  await f.service.remove({
    planId: unreadable.planId,
    confirmed: true,
    acknowledgedUnreadableDependencies: true,
  });
});

test("removal drops the install receipt and restoration recovers cached identity by content hash offline", async (t) => {
  const f = await fixture(t);
  await install(f);
  const [receipt] = await f.receipts();
  assert.equal(receipt.path, "mods/installed.jar");
  const networkBefore = [...f.state.network];
  const plan = await f.service.removalPreview({ path: receipt.path });
  const result = await f.service.remove({
    planId: plan.planId,
    confirmed: true,
  });
  assert.deepEqual(await f.receipts(), []);
  assert.deepEqual(
    (await f.service.installed({ type: "mod", local: true })).items,
    [],
  );
  await f.bin.restore(result.recycled.id);
  const restored = await f.service.installed({ type: "mod", local: true });
  assert.equal(restored.items[0].platform, "fixture");
  assert.equal(restored.items[0].versionId, "v1");
  assert.equal(restored.items[0].sha512, hash(f.payload));
  assert.deepEqual(await f.read(receipt.path), f.payload);
  assert.deepEqual(f.state.network, networkBefore);
});

test("receipt persistence failure restores the original mod and retains its saved receipt", async (t) => {
  const f = await fixture(t);
  await install(f);
  const originalReceipts = await f.receipts();
  const plan = await f.service.removalPreview({ path: "mods/installed.jar" });
  const rename = fs.rename;
  t.mock.method(fs, "rename", async (from, to) => {
    if (String(to) === path.join(f.dataDir, "launchpad", "installed.json"))
      throw new Error("Fixture receipt write failure");
    return rename(from, to);
  });
  await assert.rejects(
    f.service.remove({ planId: plan.planId, confirmed: true }),
    /original file was restored/,
  );
  assert.deepEqual(await f.read("mods/installed.jar"), f.payload);
  assert.deepEqual(await f.receipts(), originalReceipts);
  assert.deepEqual(await f.bin.list(), []);
});

test("removal and installation serialize in both directions and shutdown drains accepted removal", async (t) => {
  const f = await fixture(t, {
    files: { "selected.jar": mod("neoforge", "selected") },
  });
  const installPlan = await f.service.preview(f.selection);
  const removePlan = await f.service.removalPreview({
    path: "mods/selected.jar",
  });
  f.state.recycleGate = { entered: gate(), release: gate() };
  const removing = f.service.remove({
    planId: removePlan.planId,
    confirmed: true,
  });
  await f.state.recycleGate.entered.promise;
  await assert.rejects(
    f.service.install({ planId: installPlan.planId, confirmed: true }),
    { status: 409 },
  );
  await assert.rejects(
    f.service.removalPreview({ path: "mods/selected.jar" }),
    { status: 409 },
  );
  await assert.rejects(
    f.service.remove({ planId: removePlan.planId, confirmed: true }),
    { status: 409 },
  );
  f.state.recycleGate.release.resolve();
  await removing;
  f.state.recycleGate = null;
  const currentInstallPlan = await f.service.preview(f.selection);
  f.state.downloadGate = { entered: gate(), release: gate() };
  const { job } = await f.service.install({
    planId: currentInstallPlan.planId,
    confirmed: true,
  });
  await f.state.downloadGate.entered.promise;
  await assert.rejects(
    f.service.removalPreview({ path: "mods/installed.jar" }),
    { status: 409 },
  );
  f.state.downloadGate.release.resolve();
  assert.equal((await finish(f.service, job.id)).status, "completed");
  const next = await f.service.removalPreview({ path: "mods/installed.jar" });
  f.state.recycleGate = { entered: gate(), release: gate() };
  const accepted = f.service.remove({ planId: next.planId, confirmed: true });
  await f.state.recycleGate.entered.promise;
  let closed = false;
  const closing = f.service.close().then(() => {
    closed = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(closed, false);
  f.state.recycleGate.release.resolve();
  await accepted;
  await closing;
  assert.equal(closed, true);
  await assert.rejects(f.read("mods/installed.jar"), { code: "ENOENT" });
});

test("removal plans and recovery data belong only to their selected server", async (t) => {
  const first = await fixture(t, {
    files: { "same.jar": mod("neoforge", "first") },
  });
  const secondBytes = mod("neoforge", "second");
  const second = await fixture(t, { files: { "same.jar": secondBytes } });
  const plan = await first.service.removalPreview({ path: "mods/same.jar" });
  await assert.rejects(
    second.service.remove({ planId: plan.planId, confirmed: true }),
    { status: 409 },
  );
  await first.service.remove({ planId: plan.planId, confirmed: true });
  await assert.rejects(first.read("mods/same.jar"), { code: "ENOENT" });
  assert.deepEqual(await second.read("mods/same.jar"), secondBytes);
  assert.equal((await first.bin.list()).length, 1);
  assert.deepEqual(await second.bin.list(), []);
});

test("plugins and datapacks can be reviewed and removed without scanning mod dependencies", async (t) => {
  const events = [];
  const f = await fixture(t, {
    loader: "paper",
    files: { "unreadable.jar": "not a jar" },
    audit: async (...event) => events.push(event),
  });
  for (const [type, relative] of [
    ["plugin", "plugins/example.jar"],
    ["datapack", "world/datapacks/example.zip"],
  ]) {
    await fs.mkdir(path.dirname(path.join(f.serverDir, relative)), {
      recursive: true,
    });
    await f.write(relative, "installed package");
    await assert.rejects(
      f.service.removalPreview({ type, path: "mods/wrong.jar" }),
      { message: `Choose an installed ${type} to remove.` },
    );
    const plan = await f.service.removalPreview({ type, path: relative });
    assert.equal(plan.blocked, false);
    assert.deepEqual(plan.warnings, []);
    const result = await f.service.remove({
      planId: plan.planId,
      confirmed: true,
    });
    assert.equal(result.path, relative);
    await assert.rejects(f.read(relative), { code: "ENOENT" });
    assert.equal(
      events.at(-1)[0],
      `${type === "plugin" ? "Plugin" : "Datapack"} deleted`,
    );
    await assert.rejects(f.service.removalPreview({ type, path: relative }), {
      message: `This installed ${type} no longer exists. Refresh installed ${type}s.`,
    });
  }
  assert.equal((await f.read("mods/unreadable.jar")).toString(), "not a jar");
});

test("removal reuses metadata while fresh selected hashes and other file stamps guard confirmation", async (t) => {
  const f = await fixture(t, {
    files: {
      "selected.jar": mod("neoforge", "selected"),
      "other.jar": mod("neoforge", "other"),
    },
  });
  const open = yauzl.open;
  let parses = 0;
  t.mock.method(yauzl, "open", (...args) => {
    parses++;
    return open(...args);
  });
  await f.service.removalPreview({ path: "mods/selected.jar" });
  assert.equal(parses, 2);
  const next = await f.service.removalPreview({ path: "mods/selected.jar" });
  assert.equal(
    parses,
    2,
    "unchanged archives do not need another metadata parse",
  );
  const future = new Date(Date.now() + 2000);
  await fs.utimes(path.join(f.serverDir, "mods", "other.jar"), future, future);
  await assert.rejects(
    f.service.remove({ planId: next.planId, confirmed: true }),
    /changed after this review/,
  );
  await f.service.removalPreview({ path: "mods/selected.jar" });
  assert.equal(parses, 3, "only changed metadata is parsed again");
});

test("cancelled removal plans cannot mutate files", async (t) => {
  const f = await fixture(t, {
    files: { "example.jar": mod("neoforge", "example") },
  });
  const plan = await f.service.removalPreview({ path: "mods/example.jar" });
  assert.deepEqual(f.service.cancelRemovalPreview(plan.planId), { ok: true });
  await assert.rejects(
    f.service.remove({ planId: plan.planId, confirmed: true }),
    /expired/,
  );
  assert.ok(await f.read("mods/example.jar"));
});

test("a batch removal may take a library together with every mod that requires it", async (t) => {
  const files = {
    "library.jar": mod("neoforge", "library"),
    "consumer.jar": mod("neoforge", "consumer", ["library"]),
    "other.jar": mod("neoforge", "other"),
  };
  const events = [];
  const f = await fixture(t, {
    files,
    audit: async (...event) => events.push(event),
  });
  const plan = await f.service.removalPreview({
    paths: ["mods/library.jar", "mods/consumer.jar"],
  });
  assert.equal(plan.blocked, false);
  assert.equal(plan.title, "2 mods");
  assert.deepEqual(
    plan.files.map((value) => value.path),
    ["mods/library.jar", "mods/consumer.jar"],
  );
  assert.deepEqual(plan.dependents, []);
  const result = await f.service.remove({
    planId: plan.planId,
    confirmed: true,
  });
  assert.deepEqual(result.paths, ["mods/library.jar", "mods/consumer.jar"]);
  assert.equal(result.recycled.length, 2);
  for (const name of ["library.jar", "consumer.jar"])
    await assert.rejects(f.read(`mods/${name}`), { code: "ENOENT" });
  assert.deepEqual(await f.read("mods/other.jar"), files["other.jar"]);
  assert.equal((await f.bin.list()).length, 2);
  assert.deepEqual(events, [
    ["Mod deleted", "mods/library.jar moved to Recycle Bin."],
    ["Mod deleted", "mods/consumer.jar moved to Recycle Bin."],
  ]);
  assert.deepEqual(f.state.network, []);
});

test("a batch removal is blocked by a required dependent left outside the batch", async (t) => {
  const files = {
    "library.jar": mod("neoforge", "library"),
    "consumer.jar": mod("neoforge", "consumer", ["library"]),
    "other.jar": mod("neoforge", "other"),
  };
  const f = await fixture(t, { files });
  const plan = await f.service.removalPreview({
    paths: ["mods/library.jar", "mods/other.jar"],
  });
  assert.equal(plan.blocked, true);
  assert.equal(plan.planId, undefined);
  assert.deepEqual(plan.dependents, [
    { path: "mods/consumer.jar", title: "consumer" },
  ]);
  for (const [name, bytes] of Object.entries(files))
    assert.deepEqual(await f.read(`mods/${name}`), bytes);
  assert.deepEqual(await f.bin.list(), []);
});

test("batch removal reviews reject empty, duplicate, oversized and unsafe selections", async (t) => {
  const f = await fixture(t, {
    files: { "one.jar": mod("neoforge", "one") },
  });
  for (const paths of [
    [],
    ["mods/one.jar", "mods/one.jar"],
    Array.from({ length: 101 }, (_, index) => `mods/m${index}.jar`),
    "mods/one.jar",
  ])
    await assert.rejects(f.service.removalPreview({ paths }), {
      status: 400,
    });
  for (const paths of [
    ["mods/one.jar", "../one.jar"],
    ["mods/one.jar", 7],
  ])
    await assert.rejects(f.service.removalPreview({ paths }), {
      status: 400,
    });
  await assert.rejects(
    f.service.removalPreview({ paths: ["mods/one.jar", "mods/missing.jar"] }),
    { status: 404 },
  );
  assert.deepEqual(await f.bin.list(), []);
});

test("a failed file in a batch removal restores the files already moved", async (t) => {
  const files = {
    "first.jar": mod("neoforge", "first"),
    "second.jar": mod("neoforge", "second"),
    "third.jar": mod("neoforge", "third"),
  };
  const events = [];
  const f = await fixture(t, {
    files,
    audit: async (...event) => events.push(event),
  });
  const plan = await f.service.removalPreview({
    paths: ["mods/first.jar", "mods/second.jar", "mods/third.jar"],
  });
  f.state.recycleFailure = "mods/third.jar";
  await assert.rejects(
    f.service.remove({ planId: plan.planId, confirmed: true }),
  );
  for (const [name, bytes] of Object.entries(files))
    assert.deepEqual(await f.read(`mods/${name}`), bytes);
  assert.deepEqual(await f.bin.list(), []);
  assert.deepEqual(events, []);
});

test("receipt persistence failure restores every file in a batch removal", async (t) => {
  const f = await fixture(t, {
    files: { "other.jar": mod("neoforge", "other") },
  });
  await install(f);
  const originalReceipts = await f.receipts();
  const plan = await f.service.removalPreview({
    paths: ["mods/installed.jar", "mods/other.jar"],
  });
  const rename = fs.rename;
  t.mock.method(fs, "rename", async (from, to) => {
    if (String(to) === path.join(f.dataDir, "launchpad", "installed.json"))
      throw new Error("Fixture receipt write failure");
    return rename(from, to);
  });
  await assert.rejects(
    f.service.remove({ planId: plan.planId, confirmed: true }),
    /original files were restored/,
  );
  assert.deepEqual(await f.read("mods/installed.jar"), f.payload);
  assert.ok((await f.read("mods/other.jar")).length > 0);
  assert.deepEqual(await f.receipts(), originalReceipts);
  assert.deepEqual(await f.bin.list(), []);
});

test("a batch removal stays blocked while a kept mod needs a dependent added to the batch", async (t) => {
  const files = {
    "library.jar": mod("neoforge", "library"),
    "consumer.jar": mod("neoforge", "consumer", ["library"]),
    "addon.jar": mod("neoforge", "addon", ["consumer"]),
    "kept.jar": mod("neoforge", "kept", ["library"]),
    "unrelated.jar": mod("neoforge", "unrelated"),
  };
  const f = await fixture(t, { files });
  // Every mod that needs the library is listed at once.
  const first = await f.service.removalPreview({
    paths: ["mods/library.jar", "mods/unrelated.jar"],
  });
  assert.equal(first.blocked, true);
  assert.deepEqual(first.dependents.map((item) => item.path).sort(), [
    "mods/consumer.jar",
    "mods/kept.jar",
  ]);
  // Adding only one dependent still leaves the other mod, and the mod that
  // needs the added dependent, blocking the batch.
  const second = await f.service.removalPreview({
    paths: ["mods/library.jar", "mods/unrelated.jar", "mods/consumer.jar"],
  });
  assert.equal(second.blocked, true);
  assert.deepEqual(second.dependents.map((item) => item.path).sort(), [
    "mods/addon.jar",
    "mods/kept.jar",
  ]);
  // Removing a consumer never pulls in, or removes, what it depends on.
  const consumerOnly = await f.service.removalPreview({
    paths: ["mods/consumer.jar", "mods/addon.jar"],
  });
  assert.equal(consumerOnly.blocked, false);
  assert.deepEqual(
    consumerOnly.files.map((item) => item.path),
    ["mods/consumer.jar", "mods/addon.jar"],
  );
  for (const [name, bytes] of Object.entries(files))
    assert.deepEqual(await f.read(`mods/${name}`), bytes);
});
