// Fresh process: spawn cmd.exe exactly as the panel does and report the
// Date.now() window around spawn(). Keeps the child alive until stdin ends.
import { spawn } from "node:child_process";
import path from "node:path";
import { cmdPath } from "./lib.mjs";

const bat = process.argv[2];
const a = Date.now();
const child = spawn(cmdPath, ["/d", "/v:off", "/s", "/c", `""${bat}""`], {
  cwd: path.dirname(bat),
  shell: false,
  windowsHide: true,
  windowsVerbatimArguments: true,
  stdio: ["pipe", "pipe", "pipe"],
});
const b = Date.now();
console.log(JSON.stringify({ pid: child.pid, a, b }));
process.stdin.resume();
process.stdin.on("end", () => {
  child.stdin.end();
  setTimeout(() => process.exit(0), 300);
});
