import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export function inRepository(cwd: string): boolean {
  return foldersUp(cwd).some(isWorktreeRoot);
}

/** From `cwd` up to the folder holding `.git`, or `cwd` alone outside a repository. */
export function foldersToWorktreeRoot(cwd: string): string[] {
  const folders = foldersUp(cwd);
  return folders.slice(0, folders.findIndex(isWorktreeRoot) + 1 || 1);
}

/** `cwd` and every folder above it, nearest first. */
export function foldersUp(cwd: string): string[] {
  const folders = [resolve(cwd)];
  while (dirname(folders.at(-1)!) !== folders.at(-1)) folders.push(dirname(folders.at(-1)!));
  return folders;
}

function isWorktreeRoot(folder: string): boolean {
  return existsSync(join(folder, ".git"));
}
