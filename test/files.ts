import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** Writes a file and the folders above it, an object as JSON, and returns its path. */
export function putFile(path: string, content: string | object): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content));
  return path;
}

/** Writes a program that runs the connector's command line from its TypeScript source. */
export function putCli(path: string): string {
  const main = new URL("../src/cli/main.ts", import.meta.url).href;
  return putFile(
    path,
    `import { register } from ${JSON.stringify(import.meta.resolve("tsx/esm/api"))};\nregister();\nawait import(${JSON.stringify(main)});\n`,
  );
}
