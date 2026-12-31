import { homedir } from "node:os";
import { join } from "node:path";

export function expandHome(path: string, homeDir = homedir()): string {
  return path === "~" || path.startsWith("~/") ? join(homeDir, path.slice(1)) : path;
}
