import type { EventLevel, ProviderEvent } from '@zkinfer/core';

type Listener = (event: ProviderEvent) => void;

const COLORS: Record<EventLevel, string> = { info: '\x1b[37m', success: '\x1b[32m', warn: '\x1b[33m', error: '\x1b[31m' };

/**
 * In-process event bus with a replay buffer, fanned out to SSE clients.
 * (Swap for Redis Streams / NATS when running several gateway replicas.)
 */
export class EventHub {
  private seq = 0;
  private buffer: ProviderEvent[] = [];
  private listeners = new Set<Listener>();

  constructor(private readonly capacity = 1000) {}

  emit(
    type: string,
    level: EventLevel,
    message: string,
    extra: { jobId?: string; data?: Record<string, unknown> } = {},
  ): ProviderEvent {
    const event: ProviderEvent = { id: ++this.seq, ts: Date.now(), type, level, message, ...extra };
    this.buffer.push(event);
    if (this.buffer.length > this.capacity) this.buffer.splice(0, this.buffer.length - this.capacity);
    const tag = extra.jobId ? ` ${extra.jobId}` : '';
    console.log(`${COLORS[level]}${tag ? tag.trim() + ' ' : ''}${message}\x1b[0m`);
    for (const l of this.listeners) {
      try {
        l(event);
      } catch {
        /* a broken SSE client must not break the pipeline */
      }
    }
    return event;
  }

  recent(limit = 200): ProviderEvent[] {
    return this.buffer.slice(-limit);
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}
