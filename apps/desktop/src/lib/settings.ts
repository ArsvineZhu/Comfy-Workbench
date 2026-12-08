import schema from "../../../../config/settings.json";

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
export const selectCompute = (input: unknown) => resolveSettings(schema.compute, input);
export const DEFAULT_COMPUTE = resolveSettings(schema.compute, {});
export const ACCENT_OPTIONS = Object.keys(schema.appearance.accent.choices) as AppearanceSettings["accent"][];
export const FONT_OPTIONS = {
  ui: Object.keys(schema.appearance.uiFont.choices) as AppearanceSettings["uiFont"][],
  mono: Object.keys(schema.appearance.monoFont.choices) as AppearanceSettings["monoFont"][],
  tag: Object.keys(schema.appearance.tagFont.choices) as AppearanceSettings["tagFont"][],
  monoSize: Object.keys(schema.appearance.monoFontSize.choices) as AppearanceSettings["monoFontSize"][],
  tagSize: Object.keys(schema.appearance.tagFontSize.choices) as AppearanceSettings["tagFontSize"][],
};
export const GPU_OPTIONS = Object.keys(schema.compute.defaultGpu.choices) as ComputeSettings["defaultGpu"][];
