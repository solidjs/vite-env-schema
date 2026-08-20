import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import { build, type InlineConfig } from "vite";
import viteEnvSchema from "../src/index.js";

const fixtures = new Set<string>();

afterEach(() => {
  delete process.env.VES_SECRET;
  delete process.env.VITE_VES_LABEL;
  delete (globalThis as { __viteEnvSchemaSource?: unknown }).__viteEnvSchemaSource;
  for (const fixture of fixtures) rmSync(fixture, { recursive: true, force: true });
  fixtures.clear();
});

function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(path.join(tmpdir(), "vite-env-schema-"));
  fixtures.add(root);
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(root, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  return root;
}

function schema(options: { missingClient?: boolean; asyncServer?: boolean } = {}): string {
  const clientValue = options.missingClient ? "VITE_VES_MISSING" : "VITE_VES_LABEL";
  const serverValidate = options.asyncServer
    ? `async value => ({ value })`
    : `value => typeof value === "string" && value.length >= 8
        ? { value }
        : { issues: [{ message: "must contain at least 8 characters" }] }`;
  return `
const string = validate => ({
  "~standard": {
    version: 1,
    vendor: "fixture",
    validate,
  },
});

export default {
  server: {
    VES_SECRET: string(${serverValidate}),
  },
  client: {
    ${clientValue}: string(value => typeof value === "string"
      ? { value }
      : { issues: [{ message: "is required" }] }),
  },
};
`;
}

function baseFiles(extra: Record<string, string> = {}): Record<string, string> {
  return {
    "env.ts": schema(),
    ".env": "VES_SECRET=build-secret-0123456789\nVITE_VES_LABEL=public-label\n",
    ...extra,
  };
}

function config(root: string, entry: string, ssr = false): InlineConfig {
  return {
    root,
    logLevel: "silent",
    plugins: [viteEnvSchema()],
    build: {
      emptyOutDir: true,
      minify: false,
      outDir: ssr ? "dist/server" : "dist/client",
      ...(ssr ? { ssr: entry } : { rollupOptions: { input: entry } }),
    },
  };
}

function output(root: string, directory: string): string {
  return readdirSync(path.join(root, directory), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.m?js$/.test(entry.name))
    .map((entry) => readFileSync(path.join(entry.parentPath, entry.name), "utf8"))
    .join("\n");
}

describe.sequential("vite-env-schema", () => {
  test("builds typed public values without server values", async () => {
    const root = fixture(
      baseFiles({
        "src/client.ts": `
          import { env } from "virtual:env/client";
          document.body.textContent = env.VITE_VES_LABEL;
        `,
      }),
    );

    await build(config(root, "src/client.ts"));
    const client = output(root, "dist/client");
    const types = readFileSync(path.join(root, "vite-env-schema.d.ts"), "utf8");

    expect(client).toContain("public-label");
    expect(client).not.toContain("build-secret-0123456789");
    expect(client).not.toContain("VES_SECRET");
    expect(types).toContain(`declare module "virtual:env/client"`);
    expect(types).toContain(`declare module "virtual:env/server"`);
    expect(types).toContain("function getEnv()");
  });

  test("reads server values from a runtime source", async () => {
    const root = fixture(
      baseFiles({
        "runtime-source.js": `
          export default () => globalThis.__viteEnvSchemaSource;
        `,
        "src/server.ts": `
          import { env, getEnv } from "virtual:env/server";
          export function read() {
            return [env.VES_SECRET, getEnv().VITE_VES_LABEL];
          }
        `,
      }),
    );
    const buildConfig = config(root, "src/server.ts", true);
    buildConfig.plugins = [viteEnvSchema({ server: { source: "./runtime-source.js" } })];

    await build(buildConfig);
    const server = output(root, "dist/server");
    expect(server).not.toContain("build-secret-0123456789");

    (globalThis as { __viteEnvSchemaSource?: unknown }).__viteEnvSchemaSource = {
      VES_SECRET: "runtime-secret-987654321",
    };
    const entry = readdirSync(path.join(root, "dist/server"), {
      recursive: true,
      withFileTypes: true,
    }).find((candidate) => candidate.isFile() && /\.m?js$/.test(candidate.name));
    expect(entry).toBeTruthy();
    const module = await import(
      `${pathToFileURL(path.join(entry!.parentPath, entry!.name))}?t=${Date.now()}`
    );
    expect(module.read()).toEqual(["runtime-secret-987654321", "public-label"]);

    (globalThis as { __viteEnvSchemaSource?: unknown }).__viteEnvSchemaSource = {
      VES_SECRET: "another-runtime-secret-123456789",
    };
    expect(module.read()).toEqual(["another-runtime-secret-123456789", "public-label"]);

    (globalThis as { __viteEnvSchemaSource?: unknown }).__viteEnvSchemaSource = {
      VES_SECRET: "short",
    };
    expect(() => module.read()).toThrow(/VES_SECRET/);
  });

  test("blocks server imports from client builds", async () => {
    const root = fixture(
      baseFiles({
        "src/client.ts": `
          import { env } from "virtual:env/server";
          console.log(env.VES_SECRET);
        `,
      }),
    );

    await expect(build(config(root, "src/client.ts"))).rejects.toThrow(/server-only/);
  });

  test("detects known server values in client chunks", async () => {
    const root = fixture(
      baseFiles({
        "src/client.ts": `
          import { env } from "virtual:env/client";
          console.log(env.VITE_VES_LABEL, "build-secret-0123456789");
        `,
      }),
    );

    await expect(build(config(root, "src/client.ts"))).rejects.toThrow(
      /server values leaked into client chunks/,
    );
  });

  test("fails missing client values and async server validators", async () => {
    const missing = fixture({
      "env.ts": schema({ missingClient: true }),
      ".env": "VES_SECRET=build-secret-0123456789\n",
      "src/client.ts": `import "virtual:env/client";`,
    });
    await expect(build(config(missing, "src/client.ts"))).rejects.toThrow(/VITE_VES_MISSING/);

    const asyncServer = fixture({
      "env.ts": schema({ asyncServer: true }),
      ".env": "VES_SECRET=build-secret-0123456789\nVITE_VES_LABEL=public-label\n",
      "src/server.ts": `import "virtual:env/server";`,
    });
    await expect(build(config(asyncServer, "src/server.ts", true))).rejects.toThrow(
      /async validator/,
    );
  });
});
