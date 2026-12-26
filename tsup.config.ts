import { defineConfig } from "tsup";

export default defineConfig({
  entry: [
    "src/index.ts",
    "src/immutable-assets.ts",
    "src/immutable-json-packets.ts",
    "src/private-json-records.ts",
  ],
  dts: true,
  sourcemap: true,
  clean: true,
  format: ["esm", "cjs"],
  target: "es2022",
});
