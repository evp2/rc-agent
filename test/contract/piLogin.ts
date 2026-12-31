import type { Credential } from "@earendil-works/pi-ai";

/** Pi renews a login with less than five minutes left, and the rest is for the run itself. */
const MUST_LAST_MS = 10 * 60_000;

type Logins = Record<string, Credential>;

/** A renewal during the run would be lost with the run, and may leave the developer's own copy of the login revoked. */
export function lastingLogins(logins: Logins, now = Date.now()): Logins {
  return Object.fromEntries(Object.entries(logins).filter(([, login]) => login.type !== "oauth" || login.expires > now + MUST_LAST_MS));
}

export function renewalDue(logins: Logins, piProviders: string[], now = Date.now()): string | undefined {
  const lasting = lastingLogins(logins, now);
  const due = piProviders.filter((piProvider) => piProvider in logins && !(piProvider in lasting));
  if (due.length === 0) return undefined;
  return `the login stored for ${due.join(" and ")} has expired or is about to, and renewing it here could sign you out -- run \`pi\`, send it a message on that provider so that it renews the login, then run this again`;
}

export function storedLogin(logins: Logins, piProviders: string[], now = Date.now()): { piProvider: string; credential: Credential } | { skip: string } {
  const lasting = lastingLogins(logins, now);
  const piProvider = piProviders.find((name) => name in lasting);
  if (piProvider) return { piProvider, credential: lasting[piProvider] };
  return {
    skip:
      renewalDue(logins, piProviders, now) ??
      "no login stored by `pi`, and an environment variable doesn't count here -- run `pi`, then /login anthropic or github-copilot, to exercise a declared setup",
  };
}
