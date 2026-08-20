export interface StandardSchemaIssue {
  message: string;
  path?: ReadonlyArray<PropertyKey | { key: PropertyKey }>;
}

export interface StandardSchemaResult<Output = unknown> {
  value?: Output;
  issues?: ReadonlyArray<StandardSchemaIssue>;
}

export interface StandardSchemaLike<Output = unknown> {
  "~standard": {
    version: number;
    vendor?: string;
    validate: (
      value: unknown,
    ) => StandardSchemaResult<Output> | Promise<StandardSchemaResult<Output>>;
    types?: { output: Output };
  };
}

export interface EnvSchemaDefinition {
  server?: Record<string, StandardSchemaLike>;
  client?: Record<string, StandardSchemaLike>;
}

export type RuntimeEnvironment = Record<string, unknown>;
export type RuntimeEnvironmentSource = RuntimeEnvironment | (() => RuntimeEnvironment);

export function defineEnv<const Definition extends EnvSchemaDefinition>(
  definition: Definition,
): Definition {
  return definition;
}
