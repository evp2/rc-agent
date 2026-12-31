import * as esbuild from "esbuild";
import { chmodSync } from "node:fs";
import { execSync } from "node:child_process";

// package.json's version is never bumped, so it can't tell two builds apart.
// The git SHA this was built from is the only signal that actually answers
// "which code is this connector running" -- e.g. for spotting a connector
// that's alive but still on an older build. "unknown" only if this ever runs
// outside a git checkout.
let connectorVersion = "unknown";
try {
  connectorVersion = execSync("git rev-parse --short HEAD", { encoding: "utf8" }).trim();
} catch {
  // leave "unknown"
}

await esbuild.build({
  entryPoints: {
    index: "src/cli/index.ts",
    main: "src/cli/main.ts",
    guardrailExtension: "src/harness/pi/guardrailExtension.ts",
  },
  bundle: true,
  platform: "node",
  // package.json declares "type": "module", so dist/index.js is loaded as ESM.
  // esbuild's platform:node default is cjs, which would fail at startup.
  format: "esm",
  target: "node22",
  outdir: "dist",
  // Keep native/platform-specific packages external -- they must be installed
  // alongside the connector via npm install.
  // Pi loads its Bedrock SDK through a path esbuild can't follow. @smithy/core is external so the
  // bundle shares Pi's copy and its credential file cache; a bundled copy would refresh a different one.
  external: [
    "./main.js",
    "@anthropic-ai/claude-agent-sdk",
    "@earendil-works/pi-ai",
    "@earendil-works/pi-coding-agent",
    "@github/copilot-sdk",
    "@microsoft/copilot-sdk",
    "@modelcontextprotocol/sdk",
    "@smithy/core",
    "qrcode-terminal",
    "yaml",
  ],
  banner: { js: "#!/usr/bin/env node" },
  define: { __CONNECTOR_VERSION__: JSON.stringify(connectorVersion) },
});

chmodSync("dist/index.js", 0o755);
chmodSync("dist/main.js", 0o755);
