import { defineConfig } from "rolldown";
import { dts } from "rolldown-plugin-dts";

export default defineConfig([
  {
    input: { index: "src/index.ts", define: "src/define.ts" },
    external: (id) => id === "vite" || id.startsWith("node:"),
    platform: "node",
    output: {
      cleanDir: true,
      dir: "dist",
      entryFileNames: "[name].js",
      format: "esm",
      sourcemap: true,
    },
  },
  {
    input: { index: "src/index.ts", define: "src/define.ts" },
    external: (id) => id === "vite" || id.startsWith("node:"),
    platform: "node",
    output: {
      dir: "dist",
      format: "esm",
    },
    plugins: [dts({ emitDtsOnly: true })],
  },
]);
