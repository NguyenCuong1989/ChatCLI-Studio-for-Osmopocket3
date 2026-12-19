/**
 * CHAT-CLI Durable Event Bus
 *
 * IMPORT RULE: Events -> Store only.
 * Invariants:
 *  - Every durable event MUST go through Store.appendEvent() (monotonic seq).
 *  - notify() ONLY runs AFTER COMMIT.
 *  - model.delta is ephemeral (seq = null, never persisted, never replayed).
 *  - tool.output is coalesced up to 100ms or 8KB before durable publish.
 *  - subscribe() handoff: RegisterBuffer -> Snapshot(W) -> Replay(from_seq, W] -> FlushBuffer(seq > W) -> Live.
 */
import type {
  DurableEvent,
  DurableEventType,
  EphemeralEvent,
  EventDraft,
  StudioEvent,
} from './contracts.ts';
import type { ChatCLIStore } from './store.ts';

const VALID_DURABLE_TYPES = new Set<DurableEventType>([
  'turn.created',
  'turn.running',
  'turn.completed',
  'turn.failed',
  'turn.aborted',
  'model.response',
  'tool.started',
  'tool.output',
  'tool.completed',
  'plan.updated',
  'attachment.created',
]);

type EventListener = (event: StudioEvent) => void;

interface OutputBucket {
  session_id: string;
  turn_id: string;
  call_id: string;
  channel: 'stdout' | 'stderr';
  chunks: string[];
  bytes: number;
  timer: number | null;
}

const COALESCE_MS = 100;
const COALESCE_BYTES = 8 * 1024;

export class ChatCLIEventBus {
  private store: ChatCLIStore;
  private subscribers = new Map<string, Set<EventListener>>();
  private outputBuckets = new Map<string, OutputBucket>();

  constructor(store: ChatCLIStore) {
    this.store = store;
  }

  /** Validate EventDraft strictly before persisting. */
  validateDraft(draft: EventDraft): void {
    if (!VALID_DURABLE_TYPES.has(draft.type)) {
      throw new Error(`Invalid durable event type: ${draft.type}`);
    }
    if (!draft.session_id || !draft.turn_id) {
      throw new Error(`EventDraft requires session_id and turn_id (${draft.type})`);
    }
    if (!draft.payload || typeof draft.payload !== 'object') {
      throw new Error(`EventDraft payload must be an object (${draft.type})`);
    }
    if (draft.type === 'plan.updated') {
      const p = draft.payload as Record<string, unknown>;
      if (!Array.isArray(p.tasks) || !p.plan_id) {
        throw new Error('plan.updated must carry a FULL Plan snapshot with plan_id and tasks[]');
      }
    }
  }

  /** Single door for publishing a standalone durable event. */
  publish(draft: EventDraft): DurableEvent {
    this.validateDraft(draft);
    const event = this.store.appendEvent(draft);
    this.notifyCommitted(event);
    return event;
  }

  /** Notify live subscribers strictly AFTER a DB transaction has committed. */
  notifyCommitted(events: DurableEvent | DurableEvent[]): void {
    const list = Array.isArray(events) ? events : [events];
    for (const ev of list) {
      this.dispatchToSubscribers(ev.session_id, ev);
    }
  }

  /** Ephemeral live-only streaming delta (no seq, no persist, no replay). */
  emitDelta(session_id: string, turn_id: string, delta: string): void {
    if (!delta) return;
    const ev: EphemeralEvent = {
      seq: null,
      type: 'model.delta',
      session_id,
      turn_id,
      payload: { delta },
      timestamp: new Date().toISOString(),
    };
    this.dispatchToSubscribers(session_id, ev);
  }

  /**
   * Coalesced durable tool output (stdout / stderr):
   * buffers up to 100ms or 8KB before calling publish().
   */
  publishToolOutput(
    session_id: string,
    turn_id: string,
    call_id: string,
    channel: 'stdout' | 'stderr',
    chunk: string
  ): void {
    if (!chunk) return;
    const key = `${turn_id}:${call_id}:${channel}`;
    let bucket = this.outputBuckets.get(key);
    if (!bucket) {
      bucket = {
        session_id,
        turn_id,
        call_id,
        channel,
        chunks: [],
        bytes: 0,
        timer: null,
      };
      this.outputBuckets.set(key, bucket);
    }
    bucket.chunks.push(chunk);
    bucket.bytes += chunk.length;

    if (bucket.bytes >= COALESCE_BYTES) {
      this.flushBucket(key);
    } else if (bucket.timer === null) {
      bucket.timer = window.setTimeout(() => this.flushBucket(key), COALESCE_MS);
    }
  }

  flushToolOutputs(turn_id: string): void {
    for (const [key, bucket] of this.outputBuckets.entries()) {
      if (bucket.turn_id === turn_id) {
        this.flushBucket(key);
      }
    }
  }

  private flushBucket(key: string): void {
    const bucket = this.outputBuckets.get(key);
    if (!bucket) return;
    if (bucket.timer !== null) {
      window.clearTimeout(bucket.timer);
      bucket.timer = null;
    }
    this.outputBuckets.delete(key);
    const data = bucket.chunks.join('');
    if (!data) return;
    this.publish({
      type: 'tool.output',
      session_id: bucket.session_id,
      turn_id: bucket.turn_id,
      payload: {
        call_id: bucket.call_id,
        channel: bucket.channel,
        chunk: data,
      },
    });
  }

  /**
   * Gap-free, duplicate-free handoff:
   *  1. RegisterBuffer
   *  2. Snapshot watermark W
   *  3. Replay(from_seq, W]
   *  4. FlushBuffer(seq > W)
   *  5. Live streaming
   */
  subscribe(
    session_id: string,
    from_seq: number,
    onEvent: EventListener
  ): () => void {
    let replaying = true;
    const buffer: StudioEvent[] = [];

    const wrapper: EventListener = (ev) => {
      if (replaying) {
        buffer.push(ev);
      } else {
        onEvent(ev);
      }
    };

    let set = this.subscribers.get(session_id);
    if (!set) {
      set = new Set();
      this.subscribers.set(session_id, set);
    }
    set.add(wrapper);

    // 2. Capture watermark W
    const watermark = this.store.getLatestSeq(session_id);

    // 3. Replay durable suffix (from_seq, W]
    const replay = this.store.replayEvents(session_id, from_seq);
    for (const ev of replay) {
      if (ev.seq <= watermark) {
        onEvent(ev);
      }
    }

    // 4. Flush buffered events strictly > watermark (preserving ephemeral deltas)
    replaying = false;
    for (const ev of buffer) {
      if (ev.seq === null || ev.seq > watermark) {
        onEvent(ev);
      }
    }

    return () => {
      const current = this.subscribers.get(session_id);
      if (current) {
        current.delete(wrapper);
        if (current.size === 0) this.subscribers.delete(session_id);
      }
    };
  }

  private dispatchToSubscribers(session_id: string, event: StudioEvent): void {
    const set = this.subscribers.get(session_id);
    if (!set) return;
    for (const listener of Array.from(set)) {
      listener(event);
    }
  }

  dispose(): void {
    for (const key of Array.from(this.outputBuckets.keys())) {
      this.flushBucket(key);
    }
    this.subscribers.clear();
  }
}
