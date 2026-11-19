import { defineConfig } from "tsup";

export default defineConfig({
  entry: { index: "src/index.ts" },
  format: ["esm"],
  target: "node22",
  clean: true,
  // The modules every command loads at startup go into the bundle: one file
  // to read and compile instead of ~130 resolved and loaded one by one.
  // Packages loaded on first use (prompts, execa, the TUI) stay external.
  noExternal: [
    "@worksofadam/agentos-sdk",
    "chalk",
    "cli-truncate",
    "commander",
    "string-width",
    "strip-ansi",
    "wrap-ansi",
    "yaml",
  ],
  banner: {
    // Bundled CommonJS (commander, yaml) calls require(): give ESM one.
    js: '#!/usr/bin/env node\nimport { createRequire as __ixoraCreateRequire } from "node:module";\nconst require = __ixoraCreateRequire(import.meta.url);',
  },
});
