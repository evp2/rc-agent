import { dirname } from "node:path";

import { agentName, type DeclaredAgent, type DeclaredSkill, type Harness, type HarnessKind, type HarnessSetup, type SetupProblem } from "./harness/types";
import type { CacheOptions } from "./repositoryCache";
import { asProblem, type ItemList, type Mistake, type Place, placeName, readDeclaration, serversFor, settingsFor, sourcesFor } from "./setup/declaration";
import { findInstructions, findSkill } from "./setup/items";
import { type FoundPlugin, findPlugin } from "./setup/plugins";
import { reasonFor, Refusal } from "./setup/refusal";
import { buildServers } from "./setup/servers";
import { type Located, locate } from "./setup/sources";

/** A Harness that takes none gets only the Skills of a plugin. */
const TAKES_SUBAGENTS: Record<HarnessKind, boolean> = { claude: true, copilot: true, pi: false };

export interface BuildInput {
  /** The config file whose `harnessSetup` is built. Relative paths in it start from its folder. */
  path: string;
  harness: HarnessKind;
  generatedDir: string;
  /** Where fetched repositories are kept, for every Harness and worktree. */
  cacheDir: string;
  homeDir?: string;
  /** Where secrets and programs are looked up, and what `git` runs with. */
  env?: NodeJS.ProcessEnv;
  fetchTimeoutMs?: number;
  onFetch?: CacheOptions["onFetch"];
}

export type BuildResult =
  /** `origins` says which repository each fetched path came from. */
  | { setup: HarnessSetup; origins: Map<string, string> }
  | { problems: SetupProblem[] };

export class HarnessSetupError extends Error {
  constructor(readonly problems: SetupProblem[]) {
    super(`The Harness setup can't be used:\n${problems.map((p) => `  - ${p.item}: ${p.reason}`).join("\n")}`);
    this.name = "HarnessSetupError";
  }
}

export async function refuseUnsupported(harness: Harness, setup: HarnessSetup | undefined): Promise<void> {
  const problems = setup ? await harness.checkSetup(setup) : [];
  if (problems.length > 0) {
    throw new HarnessSetupError(problems.map(({ item, reason }) => ({ item, reason: maskSecrets(setup?.secrets ?? [], reason) })));
  }
}

/** Longest first, so that a secret containing another is masked whole. */
export function maskSecrets(secrets: string[], text: string): string {
  return [...secrets].sort((a, b) => b.length - a.length).reduce((masked, secret) => masked.replaceAll(secret, "***"), text);
}

export async function buildHarnessSetup(input: BuildInput): Promise<BuildResult> {
  const { path, harness, generatedDir, cacheDir, homeDir, env = process.env, fetchTimeoutMs, onFetch } = input;
  const fetches = new Map<string, Promise<string>>();
  const declaration = readDeclaration(path);
  if ("unread" in declaration) return { problems: [{ item: path, reason: declaration.unread }] };

  const folder = dirname(path);
  const mistakes: Mistake[] = [...declaration.mistakes];
  const origins = new Map<string, string>();

  /** Calls `take` on what each well-formed source of one kind leads to. `recordOrigin` notes the repository a path came from, if any. */
  const each = async (kind: ItemList, take: (located: Located, at: Place, recordOrigin: (path: string) => void) => void): Promise<void> => {
    for (const { at, source } of sourcesFor(kind, declaration)) {
      try {
        const located = await locate(source, { folder, homeDir, fetches, cacheDir, env: input.env, timeoutMs: fetchTimeoutMs, onFetch });
        take(located, at, (path) => located.origin && origins.set(path, located.origin(path)));
      } catch (e) {
        mistakes.push({ at, reason: reasonFor(e) });
      }
    }
  };

  const skills = new Unique<DeclaredSkill>(({ name }) => `a Skill named '${name}'`);
  const instructions = new Unique<HarnessSetup["instructions"][number]>(() => "the same file", ({ path }) => path);
  const plugins = new Unique<FoundPlugin>(({ name }) => `a plugin named '${name}'`);
  const agents = new Unique<DeclaredAgent>((agent) => `a subagent named '${agentName(agent)}'`);
  await each("skills", (located, at, recordOrigin) => {
    recordOrigin(located.at);
    skills.add(at, findSkill(located));
  });
  await each("plugins", (located, at, recordOrigin) => {
    const plugin = findPlugin(located, { withAgents: TAKES_SUBAGENTS[harness] });
    mistakes.push(...plugin.problems.map((reason) => ({ at, reason })));
    plugins.add(at, plugin);
    for (const { path } of [...plugin.skills, ...plugin.agents]) recordOrigin(path);
    const clashes = [...plugin.skills.map((skill) => skills.claim(at, skill)), ...plugin.agents.map((agent) => agents.claim(at, agent))];
    mistakes.push(...clashes.flatMap((reason) => (reason ? [{ at, reason }] : [])));
  });
  await each("instructions", (located, at, recordOrigin) => {
    recordOrigin(located.at);
    instructions.add(at, findInstructions(located));
  });
  const { mcpServers, secrets, mistakes: serverMistakes } = buildServers(serversFor(declaration), { folder, homeDir, env });
  mistakes.push(...serverMistakes);

  if (mistakes.length > 0) return { problems: mistakes.map(asProblem) };
  return { setup: { skills: skills.all, agents: agents.all, instructions: instructions.all, mcpServers, secrets, generatedDir, ...settingsFor(declaration) }, origins };
}

/** Keeps the first of any items that share a name, and says which came first. */
class Unique<T> {
  private readonly byKey = new Map<string, { at: Place; item: T }>();

  /** By default, case and the way an accent is encoded make no difference, because some file systems can't hold both. */
  constructor(private readonly label: (item: T) => string, private readonly key = (item: T) => label(item).normalize("NFC").toLowerCase()) {}

  get all(): T[] {
    return [...this.byKey.values()].map(({ item }) => item);
  }

  /** Returns what is wrong, if the name is taken. */
  claim(at: Place, item: T): string | undefined {
    const earlier = this.byKey.get(this.key(item));
    if (earlier) return `${this.label(item)} is already declared by ${placeName(earlier.at)}`;
    this.byKey.set(this.key(item), { at, item });
    return undefined;
  }

  add(at: Place, item: T): void {
    const reason = this.claim(at, item);
    if (reason) throw new Refusal(reason);
  }
}
