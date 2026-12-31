import { FetchError } from "../repositoryCache";

/** Why one declared item can't be used. */
export class Refusal extends Error {}

export function unreadable(e: unknown): string {
  return `can't be read: ${(e as Error).message}`;
}

export function reasonFor(e: unknown): string {
  return e instanceof Refusal || e instanceof FetchError ? e.message : unreadable(e);
}
