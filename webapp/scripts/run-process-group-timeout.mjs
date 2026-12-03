import { spawn } from "node:child_process";

const [timeoutText, script, ...args] = process.argv.slice(2);
const timeoutMs = Number(timeoutText);
if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || !script) {
  throw new Error("Usage: run-process-group-timeout.mjs <timeout-ms> <script> [args...]");
}

const child = spawn(process.execPath, [script, ...args], {
  stdio: "inherit",
  detached: process.platform !== "win32",
});
let stopping = false;
let stopCode = 1;
let stopReason = "worker-exit";
let killTimer;
let timeoutTimer;

const signalGroup = (signal) => {
  if (child.pid == null) return false;
  try {
    if (process.platform === "win32") child.kill(signal);
    else process.kill(-child.pid, signal);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    throw error;
  }
};

const stop = (reason, exitCode) => {
  if (stopping) return;
  stopping = true;
  stopReason = reason;
  stopCode = exitCode;
  clearTimeout(timeoutTimer);

  const signal = reason === "timeout" ? "SIGTERM" : reason === "interrupt" && exitCode === 130 ? "SIGINT" : "SIGTERM";
  const groupExists = signalGroup(signal);
  if (!groupExists && reason === "worker-exit") {
    process.exitCode = stopCode;
    return;
  }

  killTimer = setTimeout(() => {
    signalGroup("SIGKILL");
    killTimer = undefined;
    if (stopReason === "timeout") {
      console.error(`${script} exceeded ${timeoutMs} ms and its process group was stopped`);
    } else if (stopReason === "interrupt") {
      console.error(`${script} received ${stopCode === 130 ? "SIGINT" : "SIGTERM"} and its process group was stopped`);
    }
    process.exitCode = stopCode;
  }, reason === "worker-exit" ? 500 : 2_000);
};

timeoutTimer = setTimeout(() => stop("timeout", 124), timeoutMs);
process.once("SIGINT", () => stop("interrupt", 130));
process.once("SIGTERM", () => stop("interrupt", 143));

child.once("error", (error) => {
  clearTimeout(timeoutTimer);
  console.error(`Could not start ${script}: ${error.message}`);
  process.exitCode = 1;
});

child.once("exit", (code, signal) => {
  if (!stopping) {
    stop("worker-exit", signal ? 1 : code ?? 1);
  } else if (!killTimer) {
    process.exitCode = stopCode;
  }
});
