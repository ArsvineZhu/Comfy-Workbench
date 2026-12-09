import type { WorkbenchClient } from "../http";
import { createAssetsEndpoints } from "./assets";
import { createAuthEndpoints } from "./auth";
import { createComputeEndpoints } from "./compute";
import { createDictionaryEndpoints, type DictionarySearchParams } from "./dictionary";
import { createGenerationEndpoints } from "./generation";
import { createJobsEndpoints } from "./jobs";
import { createModelsEndpoints } from "./models";
import { createStudioIntelligenceEndpoints } from "./studioIntelligence";
import {
  createStudioMediaEndpoints,
  type DeleteStudioMediaQuery,
  type StudioMediaImagesQuery,
} from "./studioMedia";
import { createSystemEndpoints } from "./system";
import { createTrainingEndpoints, type CreateLoraProjectInput } from "./training";
import { createVisionEndpoints } from "./vision";
import { createWorkflowsEndpoints, type UpdateCollectionOptions } from "./workflows";

export {
  createAssetsEndpoints,
  createAuthEndpoints,
  createComputeEndpoints,
  createDictionaryEndpoints,
  createGenerationEndpoints,
  createJobsEndpoints,
  createModelsEndpoints,
  createStudioIntelligenceEndpoints,
  createStudioMediaEndpoints,
  createSystemEndpoints,
  createTrainingEndpoints,
  createVisionEndpoints,
  createWorkflowsEndpoints,
  type CreateLoraProjectInput,
  type DeleteStudioMediaQuery,
  type DictionarySearchParams,
  type StudioMediaImagesQuery,
  type UpdateCollectionOptions,
};

export interface WorkbenchApi {
  readonly client: WorkbenchClient;
  readonly system: ReturnType<typeof createSystemEndpoints>;
  readonly auth: ReturnType<typeof createAuthEndpoints>;
  readonly dictionary: ReturnType<typeof createDictionaryEndpoints>;
  readonly workflows: ReturnType<typeof createWorkflowsEndpoints>;
  readonly generation: ReturnType<typeof createGenerationEndpoints>;
  readonly studioIntelligence: ReturnType<typeof createStudioIntelligenceEndpoints>;
  readonly studioMedia: ReturnType<typeof createStudioMediaEndpoints>;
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
    studioIntelligence: createStudioIntelligenceEndpoints(client),
    studioMedia: createStudioMediaEndpoints(client),
    assets: createAssetsEndpoints(client),
    vision: createVisionEndpoints(client),
    models: createModelsEndpoints(client),
    compute: createComputeEndpoints(client),
    training: createTrainingEndpoints(client),
    jobs: createJobsEndpoints(client),
  };
}
