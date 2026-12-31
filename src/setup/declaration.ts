import { readFileSync } from "node:fs";
import { isAbsolute, normalize } from "node:path";

import type { SetupProblem } from "../harness/types";
import { unreadable } from "./refusal";

type Json = Record<string, unknown>;

/** The keys and indexes that lead to something in the declaration. */
export type Place = readonly (string | number)[];

export interface Mistake {
  at: Place;
  reason: string;
}

/** The one of `path`, `github` and `git` that is there says what kind of source it is. */
export interface Source {
  path?: string;
  github?: string;
  git?: string;
  ref?: string;
  dir?: string;
}

export type ServerDeclaration =
  | { type: "stdio"; command: string; args?: string[]; env?: Record<string, string> }
  | { type: "http" | "sse"; url: string; headers?: Record<string, string> };

export interface Declaration {
  json: Json;
  mistakes: Mistake[];
}

const KEY = "harnessSetup";
const ITEM_LISTS = ["instructions", "skills", "plugins"] as const;
export type ItemList = (typeof ITEM_LISTS)[number];
const SETTINGS = ["builtInSkills", "builtInMcpServers"] as const;
type Settings = Partial<Record<(typeof SETTINGS)[number], boolean>>;
const SOURCE_KEYS = ["path", "github", "git", "ref", "dir"];

const SERVER_KEYS = {
  stdio: ["type", "command", "args", "env"],
  http: ["type", "url", "headers"],
  sse: ["type", "url", "headers"],
};

const CONNECTOR_SERVER_NAME = "rc-agent";

const SERVER_NAME = /^[A-Za-z0-9_-]+$/;
export const SECRET = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

/** Reads the `harnessSetup` of a config file. Returns why it can't be read at all, or what it says along with every mistake in its shape. */
export function readDeclaration(path: string): Declaration | { unread: string } {
  let text: string;
  let config: unknown;
  try {
    text = readFileSync(path, "utf-8");
    config = JSON.parse(text);
  } catch (e) {
    return { unread: unreadable(e) };
  }
  const json = isObject(config) ? config[KEY] : undefined;
  if (!isObject(json)) return { unread: `'${KEY}' must be an object` };
  const repeated = repeatedKeys(text).filter((at) => at[0] === KEY);
  return { json, mistakes: [...repeated.map((at) => ({ at, reason: "declared twice" })), ...shapeMistakes(json)] };
}

/** As a developer would write it, such as `harnessSetup.skills[0]`. */
export function placeName(at: Place): string {
  return at.map((step, index) => (typeof step === "number" ? `[${step}]` : index === 0 ? step : `.${step}`)).join("");
}

export function asProblem({ at, reason }: Mistake): SetupProblem {
  return { item: placeName(at), reason };
}

/** The well-formed sources of one kind. */
export function sourcesFor(kind: ItemList, declaration: Declaration): { at: Place; source: Source }[] {
  const list = Array.isArray(declaration.json[kind]) ? (declaration.json[kind] as Source[]) : [];
  return list.map((source, index) => ({ at: [KEY, kind, index], source })).filter(({ at }) => isWellFormed(at, declaration));
}

/** The well-formed MCP servers. */
export function serversFor(declaration: Declaration): { at: Place; name: string; server: ServerDeclaration }[] {
  const { mcpServers } = declaration.json;
  return Object.entries(isObject(mcpServers) ? (mcpServers as Record<string, ServerDeclaration>) : {})
    .map(([name, server]) => ({ at: [KEY, "mcpServers", name], name, server }))
    .filter(({ at }) => isWellFormed(at, declaration));
}

/** Only those that are given. */
export function settingsFor({ json }: Declaration): Settings {
  return Object.fromEntries(SETTINGS.filter((name) => name in json).map((name) => [name, json[name]])) as Settings;
}

function isWellFormed(item: Place, { mistakes }: Declaration): boolean {
  return !mistakes.some(({ at }) => item.every((step, index) => at[index] === step));
}

/** `JSON.parse` keeps the last of two members with one name and drops the other without a word. */
function repeatedKeys(json: string): Place[] {
  const repeated: Place[] = [];
  const open: { at: Place; keys?: Set<string>; index: number; key: string }[] = [];
  const here = (): Place => {
    const top = open.at(-1);
    return top ? [...top.at, top.keys ? top.key : top.index] : [];
  };
  for (const [token, isKey] of json.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?|[{}[\],]/g)) {
    const top = open.at(-1);
    if (token === "{" || token === "[") open.push({ at: here(), index: 0, key: "", ...(token === "{" ? { keys: new Set() } : {}) });
    else if (token === "}" || token === "]") open.pop();
    else if (token === "," && top) top.index += 1;
    else if (isKey && top?.keys) {
      top.key = JSON.parse(token.slice(0, -isKey.length)) as string;
      if (top.keys.has(top.key)) repeated.push(here());
      top.keys.add(top.key);
    }
  }
  return repeated;
}

function shapeMistakes(declaration: Json): Mistake[] {
  const mistakes: Mistake[] = unknownKeys(declaration, [...ITEM_LISTS, "mcpServers", ...SETTINGS], [KEY]);
  const add = (at: Place, reason: string) => mistakes.push({ at, reason });
  for (const setting of SETTINGS.filter((setting) => setting in declaration)) {
    if (typeof declaration[setting] !== "boolean") add([KEY, setting], "must be true or false");
  }
  const { mcpServers } = declaration;
  if (mcpServers !== undefined && !isObject(mcpServers)) add([KEY, "mcpServers"], "must be an object");
  for (const [server, declared] of Object.entries(isObject(mcpServers) ? mcpServers : {})) {
    mistakes.push(...serverMistakes(server, declared, [KEY, "mcpServers", server]));
  }
  for (const kind of ITEM_LISTS) {
    const list = declaration[kind];
    if (list === undefined) continue;
    if (Array.isArray(list)) mistakes.push(...list.flatMap((source, index) => sourceMistakes(source, [KEY, kind, index])));
    else add([KEY, kind], "must be a list");
  }
  for (const at of strayPlaceholders(declaration, [KEY], secretValues(declaration))) {
    add(at, "${...} works only in the values of an MCP server's 'env' and 'headers'");
  }
  return mistakes;
}

function unknownKeys(object: Json, allowed: readonly string[], at: Place): Mistake[] {
  return Object.keys(object)
    .filter((key) => !allowed.includes(key))
    .map((key) => ({ at: [...at, key], reason: "unknown key" }));
}

function serverMistakes(name: string, server: unknown, item: Place): Mistake[] {
  const mistakes: Mistake[] = [];
  const add = (at: Place, reason: string) => mistakes.push({ at, reason });

  // One with a placeholder is reported along with the rest of those.
  if (name.toLowerCase() === CONNECTOR_SERVER_NAME) add(item, `the name '${name}' is taken by the connector's own tools`);
  else if (!SERVER_NAME.test(name) && !name.includes("${")) {
    add(item, `an MCP server can't be named '${name}'; use letters, digits, '-' and '_'`);
  }
  if (!isObject(server)) {
    add(item, "must be an object");
    return mistakes;
  }
  const { type } = server;
  if (type !== "stdio" && type !== "http" && type !== "sse") {
    add([...item, "type"], "must be 'stdio', 'http' or 'sse'");
    return mistakes;
  }
  mistakes.push(...unknownKeys(server, SERVER_KEYS[type], item));
  if (type === "stdio") {
    if (typeof server.command !== "string" || server.command === "") add([...item, "command"], "must be a non-empty string");
    const { args } = server;
    if (args !== undefined && !(Array.isArray(args) && args.every((arg) => typeof arg === "string"))) {
      add([...item, "args"], "must be a list of strings");
    }
  } else if (typeof server.url !== "string" || !(/^https?:\/\//i.test(server.url) && (server.url.includes("${") || URL.canParse(server.url)))) {
    add([...item, "url"], "must be an http or https URL");
  }
  const key = type === "stdio" ? "env" : "headers";
  const values = server[key];
  if (values !== undefined && !isObject(values)) add([...item, key], "must be an object");
  for (const [at, value] of Object.entries(isObject(values) ? values : {})) {
    if (typeof value !== "string") add([...item, key, at], "must be a string");
    else if (value.replace(SECRET, "").includes("${")) add([...item, key, at], "only the plain form ${NAME} is supported");
  }
  return mistakes;
}

function sourceMistakes(source: unknown, item: Place): Mistake[] {
  if (!isObject(source)) return [{ at: item, reason: 'must be an object such as { "path": "..." }' }];
  const mistakes = unknownKeys(source, SOURCE_KEYS, item);
  const add = (at: Place, reason: string) => mistakes.push({ at, reason });
  const kinds = ["path", "github", "git"].filter((key) => key in source);
  if (kinds.length === 0) add(item, "needs a source: path, github or git");
  if (kinds.length > 1) add(item, `has more than one source: ${kinds.join(", ")}`);
  if ("path" in source && "ref" in source) add([...item, "ref"], "a 'path' source has no ref");
  if (("github" in source || "git" in source) && !("ref" in source)) add(item, "needs a ref: a full commit SHA");
  for (const key of SOURCE_KEYS) {
    if (!(key in source)) continue;
    const value = source[key];
    const reason = typeof value !== "string" || value === "" ? "must be a non-empty string" : sourceMistake(source, key, value);
    if (reason) add([...item, key], reason);
  }
  return mistakes;
}

function sourceMistake(source: Json, key: string, value: string): string | undefined {
  if ("path" in source || value.includes("${")) return undefined;
  if (key === "ref" && !/^[0-9a-f]{40}$/i.test(value)) return "must be a full commit SHA, 40 hexadecimal characters";
  if (key === "github" && !/^[\w.-]+\/[\w.-]+$/.test(value)) return "must be 'owner/repo'";
  if (key === "git" && !isAbsolute(value) && !/^[^./~-][^/]*:/.test(value)) return "must be a clone URL or an absolute path";
  if (key === "dir" && (isAbsolute(value) || /^\.\.(?:[\\/]|$)/.test(normalize(value)))) return "must be a path inside the repository";
  return undefined;
}

/** Every MCP server's `env` and `headers`, whose values may hold a placeholder. */
function secretValues({ mcpServers }: Json): Set<unknown> {
  const servers = Object.values(isObject(mcpServers) ? mcpServers : {});
  return new Set(servers.flatMap((server) => (isObject(server) ? [server.env, server.headers] : [])));
}

function strayPlaceholders(value: unknown, at: Place, allowed: Set<unknown>): Place[] {
  if (typeof value === "string") return value.includes("${") ? [at] : [];
  const within = (child: unknown, step: string | number) => (typeof value === "object" && allowed.has(value) ? [] : strayPlaceholders(child, [...at, step], allowed));
  if (Array.isArray(value)) return value.flatMap(within);
  if (!isObject(value)) return [];
  return Object.entries(value).flatMap(([key, child]) => [...(key.includes("${") ? [[...at, key]] : []), ...within(child, key)]);
}

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
