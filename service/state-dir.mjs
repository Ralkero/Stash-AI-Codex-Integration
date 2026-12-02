import os from "node:os";
import path from "node:path";

// Where the companion keeps its private state. Windows is unchanged. Elsewhere
// it follows the XDG state directory convention.
export function stateDir(env = process.env, platform = process.platform) {
  if (platform === "win32" || env.LOCALAPPDATA)
    return path.join(env.LOCALAPPDATA || os.homedir(), "StashAICommandCenter");
  return path.join(
    env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state"),
    "stash-ai-command-center",
  );
}
