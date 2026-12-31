import { mkdirSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";

import type { HarnessSetup } from "./types";

/** Empties the setup's generated folder and links each declared Skill, under its own name, into the folder `at` in it. */
export function layOutSkills({ generatedDir, skills }: HarnessSetup, ...at: string[]): string {
  emptyGenerated({ generatedDir });
  const folder = join(generatedDir, ...at);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  for (const { name, path } of skills) symlinkSync(path, join(folder, name), "junction");
  return folder;
}

export function emptyGenerated({ generatedDir }: Pick<HarnessSetup, "generatedDir">): void {
  rmSync(generatedDir, { recursive: true, force: true });
}
