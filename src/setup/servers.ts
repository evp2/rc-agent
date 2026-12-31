import { accessSync, constants, statSync } from "node:fs";
import { delimiter, resolve } from "node:path";

import type { DeclaredMcpServer } from "../harness/types";
import { type Mistake, type Place, placeName, SECRET, type ServerDeclaration } from "./declaration";
import { expandHome } from "./home";

export interface ServerPlace {
  /** What a relative program path starts from. */
  folder: string;
  homeDir?: string;
  /** Where secrets and programs are looked up. */
  env: NodeJS.ProcessEnv;
}

export interface BuiltServers {
  mcpServers: DeclaredMcpServer[];
  secrets: string[];
  mistakes: Mistake[];
}

/** Expands secrets and finds programs, keeping the first of any servers that share a name. */
export function buildServers(declared: { at: Place; name: string; server: ServerDeclaration }[], { folder, homeDir, env }: ServerPlace): BuiltServers {
  const mistakes: Mistake[] = [];
  const secrets = new Set<string>();
  const expand = (at: Place, values: Record<string, string> = {}): Record<string, string> =>
    Object.fromEntries(
      Object.entries(values).map(([key, value]) => {
        const expanded = value.replace(SECRET, (_, name: string) => {
          const secret = env[name];
          if (secret) secrets.add(secret);
          else mistakes.push({ at: [...at, key], reason: `${name} is not set in the connector's environment` });
          return secret ?? "";
        });
        return [key, expanded];
      }),
    );

  const byName = new Map<string, { at: Place; server: DeclaredMcpServer }>();
  for (const { at, name, server } of declared) {
    const earlier = byName.get(name.toLowerCase());
    if (earlier) {
      mistakes.push({ at, reason: `an MCP server named '${name}' is already declared by ${placeName(earlier.at)}` });
      continue;
    }
    if (server.type === "stdio") {
      const expanded = expand([...at, "env"], server.env);
      const command = findProgram(server.command, folder, env.PATH, homeDir);
      if ("missing" in command) mistakes.push({ at, reason: `program not found: ${command.missing}` });
      byName.set(name.toLowerCase(), {
        at,
        server: { name, type: "stdio", command: "found" in command ? command.found : server.command, args: server.args ?? [], env: expanded },
      });
    } else {
      const headers = expand([...at, "headers"], server.headers);
      for (const [key, value] of Object.entries(headers)) {
        if (!isHeaderValue(value)) {
          mistakes.push({ at: [...at, "headers", key], reason: "can't be sent as a header; look for a line break or other control character" });
        }
      }
      byName.set(name.toLowerCase(), { at, server: { name, type: server.type, url: server.url, headers } });
    }
  }
  return { mcpServers: [...byName.values()].map(({ server }) => server), secrets: [...secrets], mistakes };
}

/** A bare name is looked up on PATH; anything with a slash is a path from the declaration's folder. */
function findProgram(command: string, folder: string, searchPath = "", homeDir?: string): { found: string } | { missing: string } {
  if (command.includes("/")) {
    const path = resolve(folder, expandHome(command, homeDir));
    return isProgram(path) ? { found: path } : { missing: path };
  }
  const found = searchPath
    .split(delimiter)
    .filter(Boolean)
    .map((dir) => resolve(dir, command))
    .find(isProgram);
  return found ? { found } : { missing: command };
}

function isProgram(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function isHeaderValue(value: string): boolean {
  try {
    new Headers({ value });
    return !/[\r\n]/.test(value);
  } catch {
    return false;
  }
}
