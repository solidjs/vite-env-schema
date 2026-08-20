import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { loadEnv, runnerImport, type Plugin, type ResolvedConfig, type ViteDevServer } from "vite";
import type { EnvSchemaDefinition, StandardSchemaIssue, StandardSchemaLike } from "./define.js";

export { defineEnv } from "./define.js";
export type {
  EnvSchemaDefinition,
  StandardSchemaIssue,
  StandardSchemaLike,
  StandardSchemaResult,
  RuntimeEnvironment,
  RuntimeEnvironmentSource,
} from "./define.js";

export const CLIENT_ENV_ID = "virtual:env/client";
export const SERVER_ENV_ID = "virtual:env/server";

const RESOLVED_CLIENT_ENV_ID = `\0${CLIENT_ENV_ID}`;
const RESOLVED_SERVER_ENV_ID = `\0${SERVER_ENV_ID}`;
const DEFAULT_SCHEMA_FILES = ["env.ts", "env.js"];
const DEFAULT_TYPES_FILE = "vite-env-schema.d.ts";

export interface ViteEnvSchemaOptions {
  /** Schema module. Defaults to env.ts or env.js in the Vite root. */
  schema?: string;
  /** Generated declaration path, or false to disable it. */
  types?: string | false;
  server?: {
    /** Module whose default export is a raw env object or a function returning one. */
    source?: string;
  };
}

interface LoadedEnv {
  schema: EnvSchemaDefinition;
  all: Record<string, unknown>;
  client: Record<string, unknown>;
  dependencies: string[];
}

interface ValidationIssue {
  key: string;
  message: string;
  side: "server" | "client";
}

function isStandardSchema(value: unknown): value is StandardSchemaLike {
  return (
    !!value &&
    typeof value === "object" &&
    typeof (value as StandardSchemaLike)["~standard"]?.validate === "function"
  );
}

const FOLDED_KEYS = Symbol.for("vite-env-schema:folded-keys");

function foldedKeys(): Set<string> {
  const holder = globalThis as { [FOLDED_KEYS]?: Set<string> };
  return (holder[FOLDED_KEYS] ??= new Set());
}

function stringEntries(env: NodeJS.ProcessEnv): Record<string, string> {
  const output: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === "string") output[key] = value;
  }
  return output;
}

function issuePath(issue: StandardSchemaIssue): string {
  return (issue.path ?? [])
    .map((segment) =>
      typeof segment === "object" && segment !== null && "key" in segment
        ? String(segment.key)
        : String(segment),
    )
    .join(".");
}

function formatValidationError(
  issues: ValidationIssue[],
  schemaFile: string,
  mode: string,
): string {
  const details = issues.map(({ key, message }) => `  x ${key}: ${message}`).join("\n");
  return (
    `[vite-env-schema] validation failed (${issues.length} issue${issues.length === 1 ? "" : "s"})` +
    `: schema ${schemaFile}, mode ${mode}\n\n${details}\n\n` +
    "Set the variables in the runtime environment or .env files, or adjust the schema."
  );
}

function resolveRuntimeSource(source: string | undefined, root: string): string | undefined {
  if (!source) return undefined;
  if (path.isAbsolute(source)) return source;
  if (source.startsWith(".")) return path.resolve(root, source);
  return source;
}

async function importSchemaModule(
  schemaPath: string,
  root: string,
  mode: string,
): Promise<{ exported: unknown; dependencies: string[] }> {
  const { module, dependencies } = await runnerImport<Record<string, unknown>>(schemaPath, {
    root,
    mode,
  });
  return {
    exported: module?.default,
    dependencies: dependencies
      .map((dependency) => path.resolve(root, dependency))
      .filter((dependency) => existsSync(dependency)),
  };
}

function assertSchemaShape(
  exported: unknown,
  schemaFile: string,
  prefixes: string[],
): EnvSchemaDefinition {
  if (!exported || typeof exported !== "object") {
    throw new Error(
      `[vite-env-schema] ${schemaFile} must default-export { server?, client? } maps of Standard Schema validators.`,
    );
  }

  const schema = exported as Record<string, unknown>;
  for (const key of Object.keys(schema)) {
    if (key !== "server" && key !== "client") {
      throw new Error(`[vite-env-schema] unknown key "${key}" in ${schemaFile}.`);
    }
  }

  for (const side of ["server", "client"] as const) {
    const entries = schema[side];
    if (entries === undefined) continue;
    if (!entries || typeof entries !== "object") {
      throw new Error(`[vite-env-schema] ${side} in ${schemaFile} must be an object.`);
    }
    for (const [key, validator] of Object.entries(entries)) {
      if (!isStandardSchema(validator)) {
        throw new Error(
          `[vite-env-schema] ${side}.${key} in ${schemaFile} is not a Standard Schema validator.`,
        );
      }
    }
  }

  const definition = schema as EnvSchemaDefinition;
  for (const key of Object.keys(definition.client ?? {})) {
    if (!prefixes.some((prefix) => key.startsWith(prefix))) {
      throw new Error(
        `[vite-env-schema] client variable "${key}" must use the public prefix ` +
          `${prefixes.map((prefix) => `"${prefix}"`).join(" or ")}.`,
      );
    }
    if (definition.server && key in definition.server) {
      throw new Error(`[vite-env-schema] "${key}" is defined in both server and client.`);
    }
  }

  for (const key of Object.keys(definition.server ?? {})) {
    const prefix = prefixes.find((candidate) => key.startsWith(candidate));
    if (prefix) {
      throw new Error(
        `[vite-env-schema] server variable "${key}" uses the public prefix "${prefix}" and would be exposed by Vite.`,
      );
    }
  }

  return definition;
}

function generatedTypes(
  schema: EnvSchemaDefinition,
  schemaPath: string,
  declarationPath: string,
): string {
  let schemaImport = path
    .relative(path.dirname(declarationPath), schemaPath)
    .split(path.sep)
    .join("/")
    .replace(/\.[mc]?[jt]s$/, "");
  if (!schemaImport.startsWith(".")) schemaImport = `./${schemaImport}`;

  const field = (side: "server" | "client", key: string) =>
    `    readonly ${JSON.stringify(key)}: __Output<NonNullable<__Schema[${JSON.stringify(side)}]>[${JSON.stringify(key)}]>;`;
  const clientFields = Object.keys(schema.client ?? {}).map((key) => field("client", key));
  const serverFields = [
    ...Object.keys(schema.server ?? {}).map((key) => field("server", key)),
    ...clientFields,
  ];

  const prelude = [
    `  type __Schema = typeof import(${JSON.stringify(schemaImport)})["default"];`,
    `  type __Output<T> = T extends { "~standard": { types?: { output: infer Output } } }`,
    `    ? Output`,
    `    : string;`,
  ];
  const object = (fields: string[]) => [`  interface Environment {`, ...fields, `  }`];

  return [
    `// Generated by vite-env-schema. Do not edit.`,
    `declare module ${JSON.stringify(CLIENT_ENV_ID)} {`,
    ...prelude,
    ...object(clientFields),
    `  const env: Readonly<Environment>;`,
    `  export { env };`,
    `  export default env;`,
    `}`,
    ``,
    `declare module ${JSON.stringify(SERVER_ENV_ID)} {`,
    ...prelude,
    ...object(serverFields),
    `  const env: Readonly<Environment>;`,
    `  function getEnv(): Readonly<Environment>;`,
    `  export { env, getEnv };`,
    `  export default env;`,
    `}`,
    ``,
  ].join("\n");
}

function writeTypes(
  schema: EnvSchemaDefinition,
  schemaPath: string,
  typesOption: string | false | undefined,
  root: string,
): void {
  if (typesOption === false) return;
  const declarationPath = typesOption
    ? path.resolve(root, typesOption)
    : path.join(path.dirname(schemaPath), DEFAULT_TYPES_FILE);
  const content = generatedTypes(schema, schemaPath, declarationPath);
  try {
    if (existsSync(declarationPath) && readFileSync(declarationPath, "utf8") === content) return;
    mkdirSync(path.dirname(declarationPath), { recursive: true });
    writeFileSync(declarationPath, content);
  } catch (error) {
    const message = error instanceof Error ? `: ${error.message}` : "";
    console.warn(`[vite-env-schema] could not write ${declarationPath}${message}`);
  }
}

function clientModule(values: Record<string, unknown>) {
  return {
    code:
      `// Generated by vite-env-schema.\n` +
      `export const env = Object.freeze(${JSON.stringify(values)});\n` +
      `export default env;`,
    moduleType: "js" as const,
  };
}

function runtimeSourceCode(source: string | undefined): string[] {
  if (!source) return [`const __readSource = () => process.env;`];
  return [
    `import __runtimeSource from ${JSON.stringify(source)};`,
    `const __readSource = typeof __runtimeSource === "function"`,
    `  ? __runtimeSource`,
    `  : () => __runtimeSource;`,
  ];
}

function serverModule(
  loaded: LoadedEnv,
  schemaPath: string,
  schemaFile: string,
  runtimeSource: string | undefined,
) {
  const serverKeys = Object.keys(loaded.schema.server ?? {});
  if (!serverKeys.length) {
    return {
      code: [
        `// Generated by vite-env-schema.`,
        `export const env = Object.freeze(${JSON.stringify(loaded.client)});`,
        `export const getEnv = () => env;`,
        `export default env;`,
      ].join("\n"),
      moduleType: "js" as const,
    };
  }

  return {
    code: [
      `// Generated by vite-env-schema.`,
      `import __schema from ${JSON.stringify(schemaPath)};`,
      ...runtimeSourceCode(runtimeSource),
      `const __client = ${JSON.stringify(loaded.client)};`,
      `const __cache = new WeakMap();`,
      `function __formatPath(path) {`,
      `  return (path || []).map(part => {`,
      `    return part && typeof part === "object" && "key" in part ? String(part.key) : String(part);`,
      `  }).join(".");`,
      `}`,
      `export function getEnv() {`,
      `  const raw = __readSource();`,
      `  if (!raw || typeof raw !== "object" || typeof raw.then === "function") {`,
      `    throw new Error("[vite-env-schema] the server source must return an environment object synchronously.");`,
      `  }`,
      `  const cached = __cache.get(raw);`,
      `  if (cached) return cached;`,
      `  const output = { ...__client };`,
      `  const issues = [];`,
      `  for (const key of ${JSON.stringify(serverKeys)}) {`,
      `    const result = __schema.server[key]["~standard"].validate(raw[key]);`,
      `    if (result && typeof result.then === "function") {`,
      `      issues.push({ key, message: "async validators are not supported for server variables" });`,
      `    } else if (result.issues && result.issues.length) {`,
      `      for (const issue of result.issues) {`,
      `        const at = __formatPath(issue.path);`,
      `        issues.push({ key: at ? key + "." + at : key, message: issue.message });`,
      `      }`,
      `    } else {`,
      `      output[key] = result.value;`,
      `    }`,
      `  }`,
      `  if (issues.length) {`,
      `    const details = issues.map(issue => "  x " + issue.key + ": " + issue.message).join("\\n");`,
      `    throw new Error(`,
      `      "[vite-env-schema] server validation failed (" + issues.length + " issue" +`,
      `      (issues.length === 1 ? "" : "s") + "): schema " + ${JSON.stringify(schemaFile)} +`,
      `      "\\n\\n" + details,`,
      `    );`,
      `  }`,
      `  const validated = Object.freeze(output);`,
      `  __cache.set(raw, validated);`,
      `  return validated;`,
      `}`,
      `const target = Object.create(null);`,
      `export const env = new Proxy(target, {`,
      `  get(_target, key) { return getEnv()[key]; },`,
      `  has(_target, key) { return key in getEnv(); },`,
      `  ownKeys() { return Reflect.ownKeys(getEnv()); },`,
      `  getOwnPropertyDescriptor(_target, key) {`,
      `    const current = getEnv();`,
      `    if (!(key in current)) return undefined;`,
      `    return { configurable: true, enumerable: true, value: current[key], writable: false };`,
      `  },`,
      `  set() { return false; },`,
      `});`,
      `export default env;`,
    ].join("\n"),
    moduleType: "js" as const,
  };
}

export function viteEnvSchema(options: ViteEnvSchemaOptions = {}): Plugin {
  let root = process.cwd();
  let config: ResolvedConfig;
  let schemaPath = "";
  let schemaFile = options.schema ?? "env.ts";
  let runtimeSource: string | undefined;
  let isBuild = false;
  let isPreview = false;
  let loadedPromise: Promise<LoadedEnv> | undefined;
  let loggedDevError = false;

  function resolveFiles(): void {
    if (options.schema) {
      schemaPath = path.isAbsolute(options.schema)
        ? options.schema
        : path.resolve(root, options.schema);
      schemaFile = path.relative(root, schemaPath).split(path.sep).join("/");
      if (!existsSync(schemaPath)) {
        throw new Error(`[vite-env-schema] schema does not exist: ${options.schema}`);
      }
    } else {
      const candidate = DEFAULT_SCHEMA_FILES.find((file) => existsSync(path.resolve(root, file)));
      if (!candidate) {
        throw new Error(
          `[vite-env-schema] no schema found. Add ${DEFAULT_SCHEMA_FILES.join(" or ")} to the Vite root, or set the schema option.`,
        );
      }
      schemaFile = candidate;
      schemaPath = path.resolve(root, candidate);
    }
    runtimeSource = resolveRuntimeSource(options.server?.source, root);
  }

  function prefixes(): string[] {
    const value = config?.envPrefix ?? "VITE_";
    return Array.isArray(value) ? value : [value];
  }

  function foldEnvironment(): Record<string, string> {
    const envDirOption = (config as { envDir?: string | false }).envDir;
    const envDir = envDirOption === false ? undefined : config.envDir || root;
    const folded = foldedKeys();
    for (const key of folded) delete process.env[key];
    folded.clear();
    const fileEnv = envDir ? loadEnv(config.mode, envDir, "") : {};
    for (const [key, value] of Object.entries(fileEnv)) {
      if (!(key in process.env)) {
        process.env[key] = value;
        folded.add(key);
      }
    }
    return { ...fileEnv, ...stringEntries(process.env) };
  }

  async function loadAndValidate(): Promise<LoadedEnv> {
    let imported: Awaited<ReturnType<typeof importSchemaModule>>;
    try {
      imported = await importSchemaModule(schemaPath, root, config.mode);
    } catch (error) {
      const reason = error instanceof Error ? ` ${error.message}` : "";
      throw new Error(`[vite-env-schema] could not load ${schemaFile}.${reason}`);
    }

    const schema = assertSchemaShape(imported.exported, schemaFile, prefixes());
    writeTypes(schema, schemaPath, options.types, root);
    const raw = foldEnvironment();
    const all: Record<string, unknown> = {};
    const issues: ValidationIssue[] = [];

    for (const side of ["server", "client"] as const) {
      for (const [key, validator] of Object.entries(schema[side] ?? {})) {
        let result = validator["~standard"].validate(raw[key]);
        if (result instanceof Promise) {
          if (side === "server") {
            throw new Error(
              `[vite-env-schema] server variable "${key}" uses an async validator. Server validation must be synchronous.`,
            );
          }
          result = await result;
        }
        if (result.issues?.length) {
          for (const issue of result.issues) {
            const at = issuePath(issue);
            issues.push({
              key: at ? `${key}.${at}` : key,
              message: issue.message,
              side,
            });
          }
        } else {
          all[key] = result.value;
        }
      }
    }

    if (issues.length) {
      const hardIssues = issues.filter(
        (issue) => issue.side === "client" || (!isBuild && !runtimeSource),
      );
      if (hardIssues.length) {
        throw new Error(formatValidationError(hardIssues, schemaFile, config.mode));
      }
      if (isBuild) {
        config.logger.warn(
          `\n[vite-env-schema] server validation deferred to runtime:\n` +
            issues
              .filter((issue) => issue.side === "server")
              .map(({ key, message }) => `  ! ${key}: ${message}`)
              .join("\n") +
            "\n",
        );
      }
    }

    const client: Record<string, unknown> = {};
    for (const key of Object.keys(schema.client ?? {})) client[key] = all[key];
    return { schema, all, client, dependencies: imported.dependencies };
  }

  function ensureLoaded(): Promise<LoadedEnv> {
    return (loadedPromise ??= loadAndValidate());
  }

  function isServerContext(
    context: { environment?: { config?: { consumer?: string } } },
    hookOptions?: { ssr?: boolean },
  ): boolean {
    const consumer = context.environment?.config?.consumer;
    return consumer ? consumer === "server" : !!hookOptions?.ssr;
  }

  function serverOnlyError(importer?: string): string {
    return (
      `[vite-env-schema] ${SERVER_ENV_ID} is server-only and was imported from the client graph` +
      (importer ? ` by ${importer}` : "") +
      `. Use ${CLIENT_ENV_ID} for public values.`
    );
  }

  return {
    name: "vite-env-schema",
    enforce: "pre",

    config(userConfig, environment) {
      root = path.resolve(userConfig.root || process.cwd());
      isPreview = !!environment.isPreview;
      resolveFiles();
    },

    configResolved(resolved) {
      config = resolved;
      root = resolved.root;
      isBuild = resolved.command === "build";
      if (!isPreview) ensureLoaded().catch(() => {});
    },

    async buildStart() {
      if (isPreview) return;
      try {
        await ensureLoaded();
      } catch (error) {
        if (isBuild) throw error;
        if (!loggedDevError) {
          loggedDevError = true;
          config.logger.error(`\n${error instanceof Error ? error.message : String(error)}\n`);
        }
      }
    },

    resolveId(source, importer, hookOptions) {
      if (source === CLIENT_ENV_ID) return RESOLVED_CLIENT_ENV_ID;
      if (source !== SERVER_ENV_ID) return null;
      const scanning = (hookOptions as { scan?: boolean } | undefined)?.scan;
      if (!scanning && !isServerContext(this, hookOptions)) {
        this.error(serverOnlyError(importer));
      }
      return RESOLVED_SERVER_ENV_ID;
    },

    async load(id, hookOptions) {
      if (id !== RESOLVED_CLIENT_ENV_ID && id !== RESOLVED_SERVER_ENV_ID) return null;
      const loaded = await ensureLoaded();
      if (id === RESOLVED_SERVER_ENV_ID) {
        if (!isServerContext(this, hookOptions)) this.error(serverOnlyError());
        return serverModule(loaded, schemaPath, schemaFile, runtimeSource);
      }
      return clientModule(loaded.client);
    },

    configureServer(server: ViteDevServer) {
      if (isPreview) return;
      const envDirOption = (config as { envDir?: string | false }).envDir;
      const envDir = envDirOption === false ? undefined : config.envDir || root;
      const watched = new Set<string>([
        schemaPath,
        ...(runtimeSource && path.isAbsolute(runtimeSource) ? [runtimeSource] : []),
        ...(envDir
          ? [".env", ".env.local", `.env.${config.mode}`, `.env.${config.mode}.local`].map((file) =>
              path.join(envDir, file),
            )
          : []),
      ]);
      server.watcher.add([...watched]);
      ensureLoaded()
        .then(({ dependencies }) => {
          for (const dependency of dependencies) watched.add(dependency);
          server.watcher.add(dependencies);
        })
        .catch(() => {});

      let debounce: ReturnType<typeof setTimeout> | undefined;
      const reload = (file: string) => {
        if (!watched.has(file)) return;
        clearTimeout(debounce);
        debounce = setTimeout(async () => {
          loadedPromise = undefined;
          loggedDevError = false;
          try {
            const { dependencies } = await ensureLoaded();
            for (const dependency of dependencies) watched.add(dependency);
            server.watcher.add(dependencies);
          } catch (error) {
            loggedDevError = true;
            config.logger.error(`\n${error instanceof Error ? error.message : String(error)}\n`);
          }

          for (const environment of Object.values(server.environments ?? {})) {
            const graph = environment.moduleGraph;
            for (const id of [RESOLVED_CLIENT_ENV_ID, RESOLVED_SERVER_ENV_ID]) {
              const module = graph.getModuleById(id);
              if (module) graph.invalidateModule(module);
            }
          }
          server.hot.send({ type: "full-reload" });
        }, 100);
      };
      server.watcher.on("change", reload);
      server.watcher.on("add", reload);
      server.watcher.on("unlink", reload);
    },

    async generateBundle(_outputOptions, bundle) {
      if (!isBuild || isServerContext(this, { ssr: !!config.build.ssr })) return;
      const loaded = await ensureLoaded().catch(() => undefined);
      if (!loaded) return;

      const clientValues = new Set(Object.values(loaded.client));
      const secrets = Object.entries(loaded.all).filter(
        (entry): entry is [string, string] =>
          !(entry[0] in loaded.client) &&
          typeof entry[1] === "string" &&
          entry[1].length >= 8 &&
          !clientValues.has(entry[1]),
      );
      const leaks: string[] = [];
      for (const [fileName, output] of Object.entries(bundle)) {
        if (output.type !== "chunk") continue;
        if (
          output.moduleIds.length > 0 &&
          output.moduleIds.every((id) => /[\\/]node_modules[\\/]/.test(id))
        ) {
          continue;
        }
        for (const [key, value] of secrets) {
          const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          if (new RegExp(`(["'\\"])${escaped}\\1`).test(output.code)) {
            leaks.push(`${key} in ${fileName}`);
          }
        }
      }
      if (leaks.length) {
        this.error(
          `[vite-env-schema] server values leaked into client chunks:\n` +
            leaks.map((leak) => `  x ${leak}`).join("\n"),
        );
      }
    },
  };
}

export default viteEnvSchema;
