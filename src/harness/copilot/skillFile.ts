import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { type Document, isAlias, isMap, isScalar, isSeq, type Node, parseDocument, Scalar, visit } from "yaml";

import { indentQuotedLines } from "../../setup/items";

const MAX_BYTES = 1024 * 1024;
const MAX_NAME = 64;
const MAX_DESCRIPTION = 1024;
const NAME = /^[A-Za-z0-9][\w. -]*$/;

const FRONTMATTER = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)(?:(?<=\n)|\r?\n)---[ \t]*(?:\r?\n|$)/;
const CONTROL = /[\0-\x08\x0B\x0C\x0E-\x1F\x7F-\x84\x86-\x9F\uFFFE\uFFFF]/;

const BOOLEAN = /^(?:true|True|TRUE|false|False|FALSE)$/;
const NULL = /^(?:~|null|Null|NULL|)$/;
const NUMBER = /^[-+]?(?:0x[\da-fA-F]+|0o[0-7]+|0b[01]+|\.(?:inf|Inf|INF)|(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)$|^\.(?:nan|NaN|NAN)$/;
const LEADING_ZERO = /^[-+]?0\d+$/;

/** Why Copilot would drop a declared Skill, by the rules of its pinned runtime, which drops one without a word. */
export function skillFileProblem({ name, path }: { name: string; path: string }): string | undefined {
  const file = join(path, "SKILL.md");
  if (statSync(file).size > MAX_BYTES) return "its SKILL.md is over 1 MiB";
  const text = readFileSync(file, "utf-8");
  const read = readFrontmatter(text);
  if ("problem" in read) return read.problem;
  const { document, field } = read;
  if (!field) return nameProblem(name);

  const declaredName = field("name");
  const description = field("description");
  const tools = field("allowed-tools");
  const hint = field("argument-hint");
  if (declaredName && !isText(declaredName)) return "its 'name' must be text";
  if (description && !isText(description)) return "its 'description' must be text; put it in quotes";
  if (description && isScalar(description) && String(description.value).length > MAX_DESCRIPTION) {
    return `its 'description' is over ${MAX_DESCRIPTION} characters`;
  }
  if (hint && !isText(hint) && !isNull(hint)) return "its 'argument-hint' must be text; put it in quotes";
  if (tools && !isText(tools) && !(isSeq(tools) && tools.items.every((item) => isText(resolved(item as Node, document))))) {
    return "its 'allowed-tools' must be text or a list of texts";
  }
  for (const key of ["user-invocable", "disable-model-invocation"]) {
    const flag = field(key);
    if (flag && !isPlain(flag, BOOLEAN)) return `its '${key}' must be true or false`;
  }
  return nameProblem(declaredName && isScalar(declaredName) ? String(declaredName.value) : name);
}

/** Why Copilot would drop a declared subagent definition, as far as its description and YAML go. */
export function agentFileProblem(path: string): string | undefined {
  const read = readFrontmatter(readFileSync(path, "utf-8"));
  if ("problem" in read) return read.problem;
  const description = read.field?.("description");
  return description && isText(description) ? undefined : "its 'description' must be text; put it in quotes";
}

type Frontmatter = { document: Document; /** Absent if it isn't a list of fields. */ field?: (key: string) => Node | undefined };

function readFrontmatter(text: string): Frontmatter | { problem: string } {
  const frontmatter = FRONTMATTER.exec(text)?.[1];
  if (frontmatter === undefined) return { problem: "it has no frontmatter between two '---' lines" };
  if (CONTROL.test(frontmatter)) return { problem: "its frontmatter has a control character" };

  // Every plain value stays text, because Copilot's YAML tells numbers from text in its own way.
  const document = parseDocument(asCopilotReads(frontmatter), { schema: "failsafe", prettyErrors: false });
  const mistake = document.errors[0]?.message ?? unresolvedAlias(document);
  if (mistake) return { problem: `its frontmatter isn't valid YAML: ${mistake}` };
  const fields = document.contents;
  if (!isMap(fields)) return { document };
  return {
    document,
    field: (key) => {
      const pair = fields.items.find((item) => isScalar(item.key) && item.key.value === key);
      return pair && resolved((pair.value ?? new Scalar("")) as Node, document);
    },
  };
}

/** Copilot ends a line in more ways than this parser. */
function asCopilotReads(frontmatter: string): string {
  return indentQuotedLines(frontmatter.replace(/[\x85\u2028\u2029]/g, "\n"));
}

function nameProblem(name: string): string | undefined {
  if (name.length > MAX_NAME) return `its name is over ${MAX_NAME} characters`;
  return NAME.test(name) ? undefined : "its name must start with a letter or digit, and hold only letters, digits, '-', '_', '.' and spaces";
}

function unresolvedAlias(document: Document): string | undefined {
  let missing: string | undefined;
  visit(document, {
    Alias: (_, alias) => {
      if (alias.resolve(document)) return undefined;
      missing = `no anchor for *${alias.source}`;
      return visit.BREAK;
    },
  });
  return missing;
}

function resolved(node: Node, document: Document): Node {
  return isAlias(node) ? (node.resolve(document) ?? node) : node;
}

function isPlain(node: Node, pattern: RegExp): boolean {
  return isScalar(node) && (node.type === undefined || node.type === Scalar.PLAIN) && !node.tag && pattern.test(String(node.value));
}

function isNull(node: Node): boolean {
  return isPlain(node, NULL);
}

function isText(node: Node): boolean {
  if (!isScalar(node)) return false;
  if (/^tag:yaml\.org,2002:(?:int|float|bool|null)$/.test(node.tag ?? "")) return false;
  const isNumber = isPlain(node, NUMBER) && !isPlain(node, LEADING_ZERO);
  return !isNumber && !isPlain(node, BOOLEAN) && !isNull(node);
}
