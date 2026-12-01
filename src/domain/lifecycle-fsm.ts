import type { FactEvent, LifecycleState } from './types.js';

/**
 * Session vital-signs state machine (pure, deterministic).
 *
 * Transitions:
 *   user_prompt                          -> thinking
 *   action_started                       -> executing_tool
 *   action_finished                      -> thinking
 *   compaction                           -> compacting
 *   assistant_note (stopReason='stop')   -> idle
 *   assistant_note (stopReason='error'|'aborted') -> aborted
 *   lifecycle                            -> event.state (authoritative)
 *
 * Anything else (session_meta, branch_switched, assistant_note without a
 * terminal stopReason) leaves the current state untouched: the FSM only reacts
 * to facts that carry liveness meaning.
 */
export class LifecycleFSM {
  private state: LifecycleState = 'idle';

  getState(): LifecycleState {
    return this.state;
  }

  reset(): void {
    this.state = 'idle';
  }

  apply(event: FactEvent): LifecycleState {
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
        const stopReason = event.stopReason;
        if (stopReason === 'stop' || stopReason === 'end_turn') {
          this.state = 'idle';
        } else if (stopReason === 'error' || stopReason === 'aborted') {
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
