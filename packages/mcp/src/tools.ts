import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import { ArtifactStore } from './artifacts.js';
import { registerBatchTools } from './batch-tools.js';
import { registerCatalogTools } from './catalog-tools.js';
import type { Config } from './config.js';
import { EvaluationStore } from './evaluations.js';
import { registerExperimentTools } from './experiments.js';
import { registerGraphTools } from './graph-tools.js';
import { LyFlowHttp } from './http.js';
import { registerInspectionTools } from './inspect.js';
import { registerRunTools } from './run-tools.js';
import { registerVisualizationTools } from './visualizations.js';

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
