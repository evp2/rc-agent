# rc-agent

When asked to make sure the connector is installed and working, run
[Verify an install](docs/verify-install.md) step by step. It is done only
when every box in its "Summary of pass criteria" checklist is ticked.

## Harnesses

Before adding a Harness or changing an Adapter under `src/harness/`, read the
[Harness contract](docs/harness-contract.md).

## Bumping SDK versions

The Claude, Copilot and Pi SDKs are pinned, and each has a contract test under
`test/contract/` that runs the adapter against the real pinned package. After a
bump, run `npm run test:contract` with a live credential for the SDK you
bumped. No workflow runs the Claude and Pi ones, so run those yourself.

Copilot has two SDKs, both pinned. `@github/copilot-sdk` (v1) drives CLIs that
speak protocol 3 and `@microsoft/copilot-sdk` (v2) those that speak protocol 4,
which start at CLI 1.0.113. The connector tries v1 first and moves to v2 when
the CLI turns out to be newer. The tests choose the same way, so the CLI on the
PATH decides which SDK they cover: after bumping either SDK, run them on a CLI
from each side. The "Copilot contract" workflow does that. It is started by hand,
because each run spends Copilot quota, and signs in with the
`COPILOT_CONTRACT_TOKEN` secret.

For Pi (`@earendil-works/pi-agent-core`, `pi-ai` and `pi-coding-agent`,
bumped together), `pi.contract.ts` needs `ANTHROPIC_API_KEY`, a `pi` login for
anthropic or github-copilot, or AWS credentials for Bedrock. Without one it
skips, which is not a pass. It runs in a throwaway Pi home, so it never writes
to `~/.pi`. It leaves out a stored login that expires within ten minutes, because
renewing it there could sign you out.

To check only that a declared Harness setup still signs in, run:

```bash
node --import tsx --test --test-name-pattern="declared" test/contract/*.contract.ts
```

It runs one Turn per Harness on the login that `claude login`, `copilot login` or
`pi` stored. An API key or token in the environment doesn't count, apart from
`COPILOT_CONTRACT_TOKEN`, and a Harness with no login skips and says why. On
Copilot it also checks that the built-in GitHub server stays out, and that it
does start without a declaration.

Run `npm run test:setup` after a bump too. It checks what a declared Harness
setup gives each Harness on the real SDK runtime, with a local fake model, so it
needs no credential. Only one Copilot test skips, unless it runs on the CLI.

For Copilot it runs on v1's bundled runtime, while the connector normally
drives the installed `copilot` CLI, which updates on its own. After a CLI update
as well as after an SDK bump, run the suite on the CLI too:

```bash
COPILOT_SETUP_CLI="$(which copilot)" node --import tsx --test test/setup/copilot.setup.ts
```

It uses a throwaway home there as well, so it never touches `~/.copilot`. Only
this run checks Copilot's built-in Skills, because the bundled runtime has none.
