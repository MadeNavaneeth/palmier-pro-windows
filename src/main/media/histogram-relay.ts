import { samplePreviewHistogram } from '../../shared/preview/histogram';
import {
  isPreviewFrameStamp, samePreviewFrameStamp,
  type PreviewFrameStamp, type PreviewHistogramEvent,
} from '../../shared/preview/histogram-wire';

export interface HistogramSubscriber {
  readonly id: number;
  isDestroyed(): boolean;
  receive(event: PreviewHistogramEvent): void;
}
interface HistogramRelayOptions {
  isProducer(id: number): boolean;
  isMember(id: number): boolean;
  isCurrent(owner: number, stamp: PreviewFrameStamp): boolean;
  /** Read only a trusted published key from the existing render cache. */
  readPixels(cacheKey: string, cacheEntryId: number): Uint8Array | Uint8ClampedArray | undefined;
}
interface PublishedFrame {
  readonly owner: number;
  readonly stamp: PreviewFrameStamp;
  readonly cacheKey: string;
  /** Private compositor insertion identity, never part of renderer wire data. */
  readonly cacheEntryId: number;
}

/** A session has one preview producer and can have docked/detached scope consumers. */
export class HistogramRelay {
  private published: PublishedFrame | null = null;
  private painted: PublishedFrame | null = null;
  private memo: Exclude<PreviewHistogramEvent, null> | undefined;
  private highestPublished = 0;
  private clearedThrough = 0;
  private closed = false;
  private readonly subscribers = new Map<number, HistogramSubscriber>();

  constructor(private readonly options: HistogramRelayOptions) {}

  /** A frame reaching the renderer is not yet a frame the renderer painted. */
  notePublished(owner: number, stamp: PreviewFrameStamp, cacheKey: string, cacheEntryId: number): boolean {
    if (this.closed || !this.options.isProducer(owner) || !this.options.isMember(owner)
      || !isPreviewFrameStamp(stamp) || stamp.generation <= this.highestPublished
      || !Number.isSafeInteger(cacheEntryId) || cacheEntryId <= 0
      || !this.options.isCurrent(owner, stamp)) return false;
    this.highestPublished = stamp.generation;
    this.published = { owner, stamp: Object.freeze({ ...stamp }), cacheKey, cacheEntryId };
    // Do not leave previous bars around while the new pixels await paint.
    this.dropPainted();
    return true;
  }

  /** Only the primary producer can acknowledge the exact current published stamp. */
  reportPainted(owner: number, stamp: unknown): boolean {
    const frame = this.published;
    if (this.closed || !this.options.isProducer(owner) || !this.options.isMember(owner)
      || !frame || frame.owner !== owner || !isPreviewFrameStamp(stamp)
      || !samePreviewFrameStamp(stamp, frame.stamp)
      || stamp.generation <= this.clearedThrough
      || !this.options.isCurrent(owner, frame.stamp)) return false;
    if (this.painted === frame) return true;
    this.painted = frame;
    this.memo = undefined;
    this.prune();
    // No cache lookup or histogram computation until an actual consumer exists.
    if (this.subscribers.size > 0) this.emit(this.snapshot());
    return true;
  }

  /** A play/resizing/teardown clear must not erase a newer acknowledged paint. */
  clearThrough(owner: number, generation: unknown): boolean {
    if (this.closed || !this.options.isProducer(owner) || !this.options.isMember(owner)
      || typeof generation !== 'number' || !Number.isSafeInteger(generation)
      || generation < 0 || generation > this.highestPublished) return false;
    this.clearedThrough = Math.max(this.clearedThrough, generation);
    if (this.painted && this.painted.stamp.generation <= this.clearedThrough) this.dropPainted();
    return true;
  }

  /** Call whenever the actual compositor replaces its project/gate. */
  invalidate(): void {
    this.published = null;
    this.clearedThrough = this.highestPublished;
    this.dropPainted();
  }

  subscribe(subscriber: HistogramSubscriber): boolean {
    if (this.closed || subscriber.isDestroyed() || !this.options.isMember(subscriber.id)) return false;
    this.prune();
    this.subscribers.set(subscriber.id, subscriber);
    this.deliver(subscriber, this.snapshot());
    return this.subscribers.get(subscriber.id) === subscriber;
  }

  unsubscribe(id: number): void { this.subscribers.delete(id); }

  dispose(): void {
    this.closed = true;
    this.published = null;
    this.painted = null;
    this.memo = undefined;
    this.subscribers.clear();
  }

  private snapshot(): PreviewHistogramEvent {
    const frame = this.painted;
    if (!frame || frame !== this.published || !this.options.isProducer(frame.owner)
      || !this.options.isMember(frame.owner) || !this.options.isCurrent(frame.owner, frame.stamp)) return null;
    if (this.memo === undefined) {
      // The same key may now refer to different pixels. The private insertion
      // identity must match, and scopes must never interrupt preview on failure.
      let bins: Exclude<PreviewHistogramEvent, null>['bins'] = null;
      try {
        const pixels = this.options.readPixels(frame.cacheKey, frame.cacheEntryId);
        const { width, height } = frame.stamp;
        bins = pixels ? samplePreviewHistogram(pixels, width, height) : null;
      } catch { /* unavailable scope for this accepted stamp */ }
      this.memo = { stamp: frame.stamp, bins };
    }
    return this.memo;
  }

  private dropPainted(): void {
    const hadPainted = this.painted !== null;
    this.painted = null;
    this.memo = undefined;
    if (hadPainted) this.emit(null);
  }

  private prune(): void {
    for (const [id, subscriber] of this.subscribers) {
      if (subscriber.isDestroyed() || !this.options.isMember(id)) this.subscribers.delete(id);
    }
  }

  private deliver(subscriber: HistogramSubscriber, value: PreviewHistogramEvent): void {
    // A panel may close between predicate and send; scopes must never break preview.
    try { subscriber.receive(value); }
    catch { this.subscribers.delete(subscriber.id); }
  }

  private emit(value: PreviewHistogramEvent): void {
    this.prune();
    for (const subscriber of this.subscribers.values()) this.deliver(subscriber, value);
  }
}
