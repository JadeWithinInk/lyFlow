import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import { ArtifactStore } from './artifacts.ts';
import { registerBatchTools } from './batch-tools.ts';
import { registerCatalogTools } from './catalog-tools.ts';
import type { Config } from './config.ts';
import { EvaluationStore } from './evaluations.ts';
import { registerExperimentTools } from './experiments.ts';
import { registerGraphTools } from './graph-tools.ts';
import type { LyFlowHttp } from './http.ts';
import { registerInspectionTools } from './inspect.ts';
import { registerRunTools } from './run-tools.ts';
import { registerVisualizationTools } from './visualizations.ts';

export function registerTools(server: McpServer, config: Config, http: LyFlowHttp): void {
  const artifacts = new ArtifactStore(config.workDir);
  const evaluations = new EvaluationStore(config, artifacts);
  registerExperimentTools(server, evaluations);
  registerVisualizationTools(server, config, http, evaluations);
  registerInspectionTools(server, config, http, artifacts);
  registerCatalogTools(server, http, artifacts);
  registerRunTools(server, config, http, artifacts);
  registerBatchTools(server, config, evaluations);
  registerGraphTools(server, config);
}
