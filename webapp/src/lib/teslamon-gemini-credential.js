import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

export const GEMINI_API_KEY_PATTERN = /^[\x21-\x7e]{10,512}$/;

const run = promisify(execFile);
const helper = fileURLToPath(new URL("./teslamon-gemini-credential.py", import.meta.url));
// Use installed interpreters directly. The /usr/bin/python3 developer-tools
// shim can prompt to install tools when they are missing.
const macInterpreters = [
  "/Library/Developer/CommandLineTools/usr/bin/python3",
  "/opt/homebrew/bin/python3",
  "/usr/local/bin/python3",
];

function credentialError(code) {
  return Object.assign(new Error(code), { code });
}

async function readMacGeminiKey() {
  for (const python of macInterpreters) {
    try {
      await access(python, constants.X_OK);
    } catch {
      continue;
    }
    const { stdout } = await run(python, ["-IS", helper, "read-for-relay"], {
      env: {},
      encoding: "utf8",
      maxBuffer: 1024,
      timeout: 2500,
    });
    return stdout;
  }
  throw credentialError("api_key_unavailable");
}

async function loadGeminiKey({
  platform = process.platform,
  env = process.env,
  readMacKey = readMacGeminiKey,
} = {}, envNames) {
  if (platform === "darwin") {
    try {
      const raw = await readMacKey();
      const key = typeof raw === "string" ? raw.replace(/\n$/, "") : "";
      if (GEMINI_API_KEY_PATTERN.test(key)) {
        return { key, source: "file" };
      }
    } catch {
      // The helper and subprocess errors are private to this lookup.
    }
    throw credentialError("api_key_unavailable");
  }

  for (const name of envNames) {
    const key = typeof env?.[name] === "string" ? env[name].trim() : "";
    if (!key) continue;
    if (!GEMINI_API_KEY_PATTERN.test(key)) throw credentialError("api_key_invalid");
    return { key, source: "env" };
  }
  throw credentialError("api_key_unavailable");
}

export function loadGeminiLiveApiKey(options) {
  return loadGeminiKey(options, ["TESLAMON_GEMINI_LIVE_API_KEY"]);
}

export function loadGeminiCommandSttApiKey(options) {
  return loadGeminiKey(options, [
    "TESLAMON_GEMINI_COMMAND_STT_API_KEY",
    "TESLAMON_GEMINI_LIVE_API_KEY",
  ]);
}
