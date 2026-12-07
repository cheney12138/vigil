import type { AgentFootprintResolver } from '../types.js';
import { resolveDefaultSessionTargets } from './generic-fallback.js';

export const piFootprintResolver: AgentFootprintResolver = {
  id: 'pi',
  agentTypes: ['pi', 'multica'],
  resolveTargets(input) {
    return resolveDefaultSessionTargets(input);
  },
};
