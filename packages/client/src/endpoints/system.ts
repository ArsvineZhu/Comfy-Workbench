import type {
  HealthResponse,
  SettingsMap,
  SettingsSchema,
  SystemFontsResponse,
  SystemInfoResponse,
} from "@comfy-workbench/protocol";
import type { WorkbenchClient } from "../http";

export function createSystemEndpoints(client: WorkbenchClient) {
  return {
    health(signal?: AbortSignal): Promise<HealthResponse> {
      return client.health(signal);
    },

    info(signal?: AbortSignal): Promise<SystemInfoResponse> {
      return client.get<SystemInfoResponse>("/api/system/info", { signal });
    },

    listFonts(signal?: AbortSignal): Promise<SystemFontsResponse> {
      return client.get<SystemFontsResponse>("/api/system/fonts", { signal });
    },

    getSettingsSchema(signal?: AbortSignal): Promise<SettingsSchema> {
      return client.get<SettingsSchema>("/api/settings/schema", { signal });
    },

    getSettings(signal?: AbortSignal): Promise<SettingsMap> {
      return client.get<SettingsMap>("/api/settings", { signal });
    },

    updateSettings(patch: SettingsMap, signal?: AbortSignal): Promise<SettingsMap> {
      return client.put<SettingsMap>("/api/settings", patch, { signal });
    },
  };
}
