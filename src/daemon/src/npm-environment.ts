export function stripEnvVarCaseInsensitive(
  env: NodeJS.ProcessEnv,
  name: string,
): NodeJS.ProcessEnv {
  const upper = name.toUpperCase();
  return Object.fromEntries(
    Object.entries(env).filter(([key]) => key.toUpperCase() !== upper),
  );
}

export function consumeEnvVarCaseInsensitive(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const upper = name.toUpperCase();
  let value: string | undefined;
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === upper) {
      const trimmed = env[key]?.trim();
      if (!value && trimmed) value = trimmed;
      delete env[key];
    }
  }
  return value;
}

export function withoutNpmExecPackage(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(([key]) => {
      const lower = key.toLowerCase();
      return lower !== "npm_config_package" && lower !== "alook_machine_key";
    }),
  );
}
