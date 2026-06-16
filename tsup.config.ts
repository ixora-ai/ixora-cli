import { defineConfig } from "tsup";

export default defineConfig({
  // index.ts -> the `ixora` bin; infra -> the `@ibm/ixora/infra` public library
  // that workspace resource files import to declare infrastructure.
  entry: { index: "src/index.ts", infra: "src/infra/index.ts" },
  format: ["esm"],
  target: "node22",
  clean: true,
  // Emit types only for the public infra library (dist/infra.d.ts) so workspace
  // resource files authored in TS get full type-checking.
  dts: { entry: { infra: "src/infra/index.ts" } },
  // dockerode drags in native/optional deps (ssh2, cpu-features) that must not be
  // bundled; jiti transpiles workspace TS at runtime and resolves itself. Keep both
  // external and let npm install them alongside the published package.
  external: ["dockerode", "jiti"],
  banner: {
    js: "#!/usr/bin/env node",
  },
});
