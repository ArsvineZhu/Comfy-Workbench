import schema from "../../../../src/comfy_studio/settings.json";

type Definitions = Record<string, { default: string; choices?: Record<string, boolean> }>;
type Values<T extends Definitions> = {
  [K in keyof T]: T[K] extends { choices: infer C } ? Extract<keyof C, string> : string;
};

export type AppearanceSettings = Values<typeof schema.appearance>;
type ComputeSettings = Values<typeof schema.compute>;
export type StudioSettings = ComputeSettings & AppearanceSettings;

function resolveSettings<T extends Definitions>(definitions: T, input: unknown): Values<T> {
  const values = input !== null && typeof input === "object" ? input as Record<string, unknown> : {};
  return Object.fromEntries(
    Object.entries(definitions).map(([key, definition]) => {
      const raw = values[key];
      const value = typeof raw === "string" ? raw.trim() : undefined;
      const valid = value !== undefined && (definition.choices
        ? Object.hasOwn(definition.choices, value)
        : (value !== "" || definition.default === ""));
      return [key, valid ? value : definition.default];
    }),
  ) as Values<T>;
}

export const selectAppearance = (input: unknown) => resolveSettings(schema.appearance, input);
export const DEFAULT_COMPUTE = resolveSettings(schema.compute, {});
export const GPU_OPTIONS = Object.keys(schema.compute.defaultGpu.choices) as ComputeSettings["defaultGpu"][];
