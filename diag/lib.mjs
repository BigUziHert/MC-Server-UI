import { spawn } from "node:child_process";
import path from "node:path";

export const EPOCH = 621355968000000000n;
export const cmdPath = path.win32.join(
  process.env.SystemRoot || "C:\\Windows",
  "System32",
  "cmd.exe",
);
export const psPath = path.win32.join(
  process.env.SystemRoot || "C:\\Windows",
  "System32",
  "WindowsPowerShell",
  "v1.0",
  "powershell.exe",
);
const snapshotScript = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$rows = @(Get-CimInstance Win32_Process -ErrorAction Stop | ForEach-Object {
  if ($_.ProcessId -gt 4) {
    if ($null -eq $_.CreationDate) { throw 'A process creation time is unavailable.' }
    @{ pid = [int]$_.ProcessId; parentPid = [int]$_.ParentProcessId; createdAt = $_.CreationDate.ToUniversalTime().Ticks.ToString(); name = [string]$_.Name }
  }
})
@{ processes = $rows } | ConvertTo-Json -Compress -Depth 4
`;

export function powershell(script, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const helper = spawn(
      psPath,
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-EncodedCommand",
        Buffer.from(script, "utf16le").toString("base64"),
      ],
      { shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "",
      stderr = "";
    helper.stdout.on("data", (chunk) => (stdout += chunk));
    helper.stderr.on("data", (chunk) => (stderr += chunk));
    const timer = setTimeout(() => {
      helper.kill();
      reject(new Error("PowerShell timed out"));
    }, timeoutMs);
    helper.once("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(`PowerShell ${code}: ${stderr}`));
      try {
        resolve(JSON.parse(stdout.replace(/^\uFEFF/, "").trim()));
      } catch (cause) {
        reject(cause);
      }
    });
  });
}
export const snapshot = async () => (await powershell(snapshotScript)).processes;
export const birthMs = (row) => Number(BigInt(row.createdAt) - EPOCH) / 10000;
export const fmt = (n) => (Number.isFinite(n) ? n.toFixed(3) : String(n));
export const stats = (values) => {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return "n/a";
  const q = (p) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
  return `min ${fmt(sorted[0])} p10 ${fmt(q(0.1))} p50 ${fmt(q(0.5))} p90 ${fmt(q(0.9))} max ${fmt(sorted.at(-1))}`;
};

