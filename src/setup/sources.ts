import { existsSync, lstatSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { type CacheOptions, fetchRepository, repositoryName, withoutCredentials } from "../repositoryCache";
import type { Source } from "./declaration";
import { expandHome } from "./home";
import { Refusal } from "./refusal";

export interface Located {
  at: string;
  /** What a Skill found here is called if its SKILL.md doesn't say. */
  name: string;
}

export interface LocateOptions extends CacheOptions {
  /** What a relative path starts from. */
  folder: string;
  homeDir?: string;
  /** Kept by repository and commit, so that one that can't be reached is waited for once. */
  fetches: Map<string, Promise<string>>;
}

/** Finds a source on this machine, fetching its repository if need be. `origin` says which repository a path in it came from. */
export async function locate(source: Source, { folder, homeDir, fetches, ...cache }: LocateOptions): Promise<Located & { origin?: (path: string) => string }> {
  const dir = source.dir ?? "";
  const url = source.github === undefined ? source.git : `https://github.com/${source.github}.git`;
  if (url === undefined) {
    const at = resolve(folder, expandHome(source.path!, homeDir), dir);
    return { at, name: basename(at) };
  }
  const sha = source.ref!.toLowerCase();
  const key = `${url}\0${sha}`;
  const fetching = fetches.get(key) ?? fetchRepository(url, sha, cache);
  fetches.set(key, fetching);
  const root = await fetching;
  const realRoot = realpathSync(root);
  const leaving = linkLeaving(join(realRoot, dir), realRoot);
  if (leaving) throw new Refusal(`'${relative(realRoot, leaving)}' is a link that leaves the repository`);
  const at = join(root, dir);
  const origin = `${withoutCredentials(url)} at ${sha}`;
  if (!existsSync(at)) throw new Refusal(`no '${dir}' in ${origin}`);
  return {
    at,
    name: resolve(at) === root ? repositoryName(url) : basename(at),
    origin: (path) => {
      const inside = relative(root, path);
      return inside ? `${inside} in ${origin}` : origin;
    },
  };
}

/** The first link at `path`, or anywhere under it, that leads out of `root`, whether or not anything is there yet. */
function linkLeaving(path: string, root: string, seen = new Set<string>()): string | undefined {
  const real = destination(path);
  const fromRoot = relative(root, real);
  if (fromRoot === ".." || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot)) return path;
  if (seen.has(real)) return undefined;
  seen.add(real);
  if (!lstatSync(real, { throwIfNoEntry: false })?.isDirectory()) return undefined;
  for (const name of readdirSync(real)) {
    const leaving = linkLeaving(join(real, name), root, seen);
    if (leaving) return leaving;
  }
  return undefined;
}

/** `realpathSync` for a path that may end in a link to nothing. */
function destination(path: string): string {
  try {
    return realpathSync(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") return path;
    const folder = destination(dirname(path));
    const isLink = lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink();
    return isLink ? destination(resolve(folder, readlinkSync(path))) : join(folder, basename(path));
  }
}
