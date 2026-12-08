import type { WorkbenchClient } from "../http";
import { createAssetsEndpoints, type UpdateAssetTagPayload } from "./assets";
import { createAuthEndpoints } from "./auth";
import { createComputeEndpoints } from "./compute";
import { createDictionaryEndpoints, type DictionarySearchParams } from "./dictionary";
import { createGenerationEndpoints } from "./generation";
import { createJobsEndpoints } from "./jobs";
import { createModelsEndpoints } from "./models";
import { createSystemEndpoints } from "./system";
import {
  createTrainingEndpoints,
  type CreateLoraProjectPayload,
  type UpdateLoraProjectItemPayload,
} from "./training";
import {
  createVisionEndpoints,
  type RecomputePalettePayload,
  type VisionAnalyzePayload,
} from "./vision";
import { createWorkflowsEndpoints } from "./workflows";

export {
  createAssetsEndpoints,
  createAuthEndpoints,
  createComputeEndpoints,
  createDictionaryEndpoints,
  createGenerationEndpoints,
  createJobsEndpoints,
  createModelsEndpoints,
  createSystemEndpoints,
  createTrainingEndpoints,
  createVisionEndpoints,
  createWorkflowsEndpoints,
  type CreateLoraProjectPayload,
  type DictionarySearchParams,
  type RecomputePalettePayload,
  type UpdateAssetTagPayload,
  type UpdateLoraProjectItemPayload,
  type VisionAnalyzePayload,
};

export interface WorkbenchApi {
  readonly client: WorkbenchClient;
  readonly system: ReturnType<typeof createSystemEndpoints>;
  readonly auth: ReturnType<typeof createAuthEndpoints>;
  readonly dictionary: ReturnType<typeof createDictionaryEndpoints>;
  readonly workflows: ReturnType<typeof createWorkflowsEndpoints>;
  readonly generation: ReturnType<typeof createGenerationEndpoints>;
  readonly assets: ReturnType<typeof createAssetsEndpoints>;
  readonly vision: ReturnType<typeof createVisionEndpoints>;
  readonly models: ReturnType<typeof createModelsEndpoints>;
  readonly compute: ReturnType<typeof createComputeEndpoints>;
  readonly training: ReturnType<typeof createTrainingEndpoints>;
  readonly jobs: ReturnType<typeof createJobsEndpoints>;
}

export function createWorkbenchApi(client: WorkbenchClient): WorkbenchApi {
  return {
    client,
    system: createSystemEndpoints(client),
    auth: createAuthEndpoints(client),
    dictionary: createDictionaryEndpoints(client),
    workflows: createWorkflowsEndpoints(client),
    generation: createGenerationEndpoints(client),
    assets: createAssetsEndpoints(client),
    vision: createVisionEndpoints(client),
    models: createModelsEndpoints(client),
    compute: createComputeEndpoints(client),
    training: createTrainingEndpoints(client),
    jobs: createJobsEndpoints(client),
  };
}
