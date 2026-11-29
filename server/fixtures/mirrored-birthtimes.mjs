// Runs a Cut and Paste in <directory> while every stat reports its change time
// as its birth time, as libuv does on Linux without statx. A hard link then
// changes that "birth time". Usage: node mirrored-birthtimes.mjs <directory>
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";

const mirror = (stat) => {
  if (typeof stat?.ino === "bigint")
    Object.assign(stat, {
      birthtimeNs: stat.ctimeNs,
      birthtimeMs: stat.ctimeMs,
    });
  else if (stat) stat.birthtimeMs = stat.ctimeMs;
  return stat;
};
for (const name of ["lstat", "stat"]) {
  const promised = fs.promises[name];
  fs.promises[name] = async (...args) => mirror(await promised(...args));
  const sync = fs[`${name}Sync`];
  fs[`${name}Sync`] = (...args) => mirror(sync(...args));
}
const probe = await fs.promises.open(process.execPath, "r");
const handles = Object.getPrototypeOf(probe);
await probe.close();
const handleStat = handles.stat;
handles.stat = async function (...args) {
  return mirror(await handleStat.apply(this, args));
};
syncBuiltinESMExports();

const { birthtimeTracksCtime } = await import("../file-identity.mjs");
const { copyServerFiles } = await import("../file-transfer.mjs");
const { safePath } = await import("../index.mjs");

const [root] = process.argv.slice(2);
await fs.promises.mkdir(path.join(root, "destination"));
await fs.promises.writeFile(path.join(root, "level.dat"), "world");
// Let the clock pass the file's creation so the link visibly changes ctime.
await new Promise((resolve) => setTimeout(resolve, 50));
await copyServerFiles({
  sourceDir: root,
  serverDir: root,
  safePath,
  mode: "move",
  paths: ["level.dat"],
  destinationPath: "destination",
});
console.log(
  JSON.stringify({
    detected: birthtimeTracksCtime(),
    moved: await fs.promises.readFile(
      path.join(root, "destination", "level.dat"),
      "utf8",
    ),
  }),
);
