import type { AgentFootprintResolver } from '../types.js';
import { resolveDefaultSessionTargets } from './generic-fallback.js';

export const codexFootprintResolver: AgentFootprintResolver = {
  id: 'codex',
  agentTypes: ['codex'],
  resolveTargets(input) {
    return resolveDefaultSessionTargets(input);
  },
};
