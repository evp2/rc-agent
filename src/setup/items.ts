import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { isMap, isScalar, type Node, parseDocument, type Scalar } from "yaml";

import type { DeclaredSkill, HarnessSetup } from "../harness/types";
import { Refusal } from "./refusal";
import type { Located } from "./sources";

const RESERVED_SKILL_NAMES = ["clear", "compact", "model", "effort", "session", "name", "reload", "export"];

/** What a Skill or plugin may be called, since each becomes a folder. */
export const ITEM_NAME = /^[A-Za-z0-9_][\w.-]*$/;

export function requireFolder(path: string): void {
  const stats = statSync(path, { throwIfNoEntry: false });
  if (!stats) throw new Refusal(`folder not found: ${path}`);
  if (!stats.isDirectory()) throw new Refusal(`not a folder: ${path}`);
}

export function findSkill({ at: folder, name: defaultName }: Located): DeclaredSkill {
  requireFolder(folder);
  accessSync(folder, constants.R_OK);
  const file = join(folder, "SKILL.md");
  if (!statSync(file, { throwIfNoEntry: false })) throw new Refusal(`no SKILL.md in ${folder}`);
  const name = frontmatterName(readFileSync(file, "utf-8")) ?? defaultName;
  if (!ITEM_NAME.test(name)) throw new Refusal(`a Skill can't be named '${name.replaceAll("\n", "\\n")}'; use letters, digits, '-', '_' and '.'`);
  if (RESERVED_SKILL_NAMES.includes(name.toLowerCase())) throw new Refusal(`the name '${name}' is taken by a Local command`);
  return { name, path: folder };
}

export function findInstructions({ at: file }: Located): HarnessSetup["instructions"][number] {
  const stats = statSync(file, { throwIfNoEntry: false });
  if (!stats) throw new Refusal(`file not found: ${file}`);
  if (!stats.isFile()) throw new Refusal(`not a file: ${file}`);
  accessSync(file, constants.R_OK);
  return { path: file };
}

export function splitFrontmatter(text: string): { frontmatter: string; body: string } {
  const [whole, frontmatter] = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text) ?? ["", ""];
  return { frontmatter, body: text.slice(whole.length) };
}

export function frontmatterHas(text: string, field: string): boolean {
  return splitFrontmatter(text).frontmatter.split(/\r?\n/).some((line) => line.startsWith(`${field}:`));
}

export function frontmatterName(text: string): string | undefined {
  return frontmatterText(text, "name");
}

/** A field's value as every Harness reads it, which may take up several lines. Absent if it isn't text. */
export function frontmatterText(text: string, field: string): string | undefined {
  const value = pairIn(asHarnessesRead(splitFrontmatter(text).frontmatter), field)?.value;
  return isScalar(value) && typeof value.value === "string" && value.value !== "" ? value.value : undefined;
}

export function withFrontmatterName(frontmatter: string, name: string): string {
  const read = asHarnessesRead(frontmatter);
  const pair = pairIn(read, "name");
  const field = `name: ${JSON.stringify(name)}`;
  if (!pair) return `${/^ *(?=\S)/m.exec(read)?.[0] ?? ""}${field}\n${read}`;
  const end = pair.value?.range?.[1] ?? pair.key.range![1];
  const lineEnd = /\s*$/.exec(read.slice(0, end))![0];
  return read.slice(0, pair.key.range![0]) + field + lineEnd + read.slice(end);
}

function pairIn(frontmatter: string, field: string): { key: Scalar; value: Node | null } | undefined {
  const { contents } = parse(frontmatter);
  const pair = isMap(contents) ? contents.items.findLast(({ key }) => isScalar(key) && key.value === field) : undefined;
  return pair as { key: Scalar; value: Node | null } | undefined;
}

function parse(frontmatter: string) {
  return parseDocument(frontmatter, { prettyErrors: false, uniqueKeys: false });
}

/** Claude puts quotes around a value that isn't YAML, such as in `description: Use when: always`. */
function asHarnessesRead(frontmatter: string): string {
  const isYaml = (text: string) => parse(text).errors.length === 0;
  if (isYaml(frontmatter)) return frontmatter;
  return indentQuotedLines(frontmatter).replace(/^([\w-]+):[ \t]+(.*\S)/gm, (line, key: string, value: string) => {
    const continues = /^(["'])(?!.*\1)/.test(value);
    return continues || isYaml(line) ? line : `${key}: ${JSON.stringify(value)}`;
  });
}

/** Copilot lets a quoted value carry on at the start of a line, which YAML doesn't. */
export function indentQuotedLines(frontmatter: string): string {
  return frontmatter.replace(/^[\w-]+:[ \t]+(?:"(?:[^"\\]|\\[^])*"|'(?:[^']|'')*')(?=[ \t]*(?:\r?\n|$))/gm, (value) => value.replaceAll("\n", "\n "));
}
