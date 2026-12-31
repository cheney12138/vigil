import { isSyntheticKeepaliveFact } from './cache-warmth.js';
import type { FactEvent, LifecycleState } from './types.js';

/**
 * Session vital-signs state machine (pure, deterministic).
 *
 * Transitions:
 *   user_prompt                          -> thinking
 *   action_started                       -> executing_tool
 *   action_finished                      -> thinking
 *   compaction                           -> compacting
 *   assistant_note (stopReason='stop'|'end_turn') -> idle
 *   assistant_note (stopReason='error'|'aborted'|'cancelled'|'canceled'|'interrupted'|'timeout') -> aborted
 *   lifecycle                            -> event.state (authoritative)
 *
 * Anything else (session_meta, branch_switched, assistant_note without a
 * terminal stopReason) leaves the current state untouched: the FSM only reacts
 * to facts that carry liveness meaning.
 */
export function classifyExternalTaskTerminalStatus(
  status?: string,
  statusCategory?: string,
): 'completed' | 'cancelled' | undefined {
  const cat = statusCategory?.trim().toLowerCase();
  const st = status?.trim().toLowerCase();
  if (cat === 'canceled' || cat === 'cancelled' || st === 'canceled' || st === 'cancelled') {
    return 'cancelled';
  }
  if (
    cat === 'completed' ||
    st === 'done' ||
    st === 'completed' ||
    st === 'closed' ||
    st === 'resolved'
  ) {
    return 'completed';
  }
  return undefined;
}

export class LifecycleFSM {
  private state: LifecycleState = 'idle';

  getState(): LifecycleState {
    return this.state;
  }

  reset(): void {
    this.state = 'idle';
  }

  apply(event: FactEvent): LifecycleState {
    if (isSyntheticKeepaliveFact(event)) {
      return this.state;
    }
    switch (event.kind) {
      case 'user_prompt': {
        this.state = 'thinking';
        return this.state;
      }
      case 'action_started': {
        this.state = 'executing_tool';
        return this.state;
      }
      case 'action_finished': {
        this.state = 'thinking';
        return this.state;
      }
      case 'compaction': {
        this.state = 'compacting';
        return this.state;
      }
      case 'assistant_note': {
        const stopReason = event.stopReason?.trim().toLowerCase();
        if (stopReason === 'stop' || stopReason === 'end_turn') {
          this.state = 'idle';
        } else if (
          stopReason === 'error' ||
          stopReason === 'aborted' ||
          stopReason === 'cancelled' ||
          stopReason === 'canceled' ||
          stopReason === 'interrupted' ||
          stopReason === 'timeout'
        ) {
          this.state = 'aborted';
        }
        return this.state;
      }
      case 'lifecycle': {
        this.state = event.state;
        return this.state;
      }
      default: {
        return this.state;
      }
    }
  }
}
