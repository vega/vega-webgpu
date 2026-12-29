import type { GPUVegaCanvasContext } from '../types/context.js';

/** Anything with a `destroy()`. */
type Resource = { destroy(): void };

/**
 * Buffers a frame's draws write, and resources they replace, given back once
 * the frame is submitted. One per renderer, so another view drawing does not
 * age out what a still one holds.
 *
 * A mark writes a buffer per draw and WebGPU frees none of them on its own, so
 * a hovered chart was creating hundreds a frame and holding every one, which
 * reached tens of gigabytes. A frame that draws what the last one drew wants
 * the same buffers again, so a buffer goes back into a pool keyed by its size
 * and its whole usage, and the next draw asking for that pair writes into it
 * rather than creating one. Keyed on the usage as a whole, because a uniform
 * buffer handed to a vertex slot invalidates the frame.
 *
 * Writing into one again is safe: a frame takes its buffers between its await
 * for the device and its submit, with nothing awaited in between, and gives
 * them back when it ends. The next frame's writeBuffer then runs on the queue
 * after the submit that read them. Destroying one is safe after submit as well,
 * since an implementation keeps a buffer alive until the commands using it have
 * run.
 */
export class FrameBuffers {
  /** How many frames have ended, which is what a held entry is stamped with when a frame draws with it. */
  frame = 0;
  private current: Resource[] = [];
  private previous: Resource[] = [];
  private taken: GPUBuffer[] = [];
  private free = new Map<string, GPUBuffer[]>();
  private held = new Set<HeldBuffers<{ buffer: GPUBuffer }>>();
  /** What lasts across frames, for dispose(). Weak, so what a mark replaces or drops can still be collected. */
  private kept = new Set<WeakRef<Resource>>();
  private collected = new FinalizationRegistry<WeakRef<Resource>>(ref => this.kept.delete(ref));

  constructor(readonly device: GPUDevice) {}

  hold<T extends Resource>(resource: T): T {
    this.current.push(resource);
    return resource;
  }

  /** Tracks a resource that lasts across frames, for dispose(). */
  keep<T extends Resource>(resource: T): T {
    const ref = new WeakRef<Resource>(resource);
    this.kept.add(ref);
    this.collected.register(resource, ref);
    return resource;
  }

  /**
   * Destroys everything, since the device may outlive the renderer. Only
   * between frames, so no queued draw still reads any of it. Destroying one
   * that `hold` already let go of again is harmless.
   */
  dispose(): void {
    for (const ref of this.kept) {
      ref.deref()?.destroy();
    }
    for (const resource of [...this.previous, ...this.current, ...this.taken]) {
      resource.destroy();
    }
    for (const unused of this.free.values()) {
      for (const buffer of unused) {
        buffer.destroy();
      }
    }
    this.kept.clear();
    this.previous = [];
    this.current = [];
    this.taken = [];
    this.free.clear();
    this.held.clear();
  }

  /** Sweeps the cache at the end of every frame until it is empty. */
  track(cache: HeldBuffers<{ buffer: GPUBuffer }>): void {
    this.held.add(cache);
  }

  /** A buffer of at least this size and of this usage for the frame, from the pool where one is free. */
  take(label: string, size: number, usage: GPUBufferUsageFlags): GPUBuffer {
    const bucket = bucketSize(size);
    const buffer =
      this.free.get(poolKey(bucket, usage))?.pop() ?? this.device.createBuffer({ label, size: bucket, usage });
    this.taken.push(buffer);
    return buffer;
  }

  /**
   * Pools the buffers the frame took and destroys the pooled ones it did not
   * take, so the pool holds one frame's worth and a chart that stops drawing
   * something lets it go. What was handed to `hold` goes a frame later: a
   * capture and an image that finishes loading both submit again around a
   * frame, so one is only let go once a later frame has been through as well.
   */
  release(): void {
    for (const cache of this.held) {
      if (cache.sweep(this.frame)) {
        this.held.delete(cache);
      }
    }
    this.frame++;
    for (const resource of this.previous) {
      resource.destroy();
    }
    this.previous = this.current;
    this.current = [];
    for (const unused of this.free.values()) {
      for (const buffer of unused) {
        buffer.destroy();
      }
    }
    this.free.clear();
    for (const buffer of this.taken) {
      const key = poolKey(buffer.size, buffer.usage);
      const stack = this.free.get(key);
      if (stack) {
        stack.push(buffer);
      } else {
        this.free.set(key, [buffer]);
      }
    }
    this.taken = [];
  }
}

/**
 * Bind groups and the buffers behind them, held across frames by the values
 * they carry, for as long as frames keep drawing with them.
 *
 * An entry that neither the frame just ended nor the one before drew with goes,
 * its buffer through `hold`. A fixed cap either kept the entries of values no
 * frame draws any more, which is every one after a resize or under a moving
 * gradient, or made a chart with more distinct values than the cap create and
 * drop them in turn every frame. One frame that draws nothing, or gives up part
 * way, does not empty it.
 */
export class HeldBuffers<V extends { buffer: GPUBuffer }> {
  private readonly entries = new Map<string, { value: V; frame: number }>();

  constructor(private readonly pool: FrameBuffers) {}

  get(key: string): V | undefined {
    const entry = this.entries.get(key);
    if (!entry) {
      return undefined;
    }
    entry.frame = this.pool.frame;
    return entry.value;
  }

  set(key: string, value: V): void {
    const old = this.entries.get(key);
    if (old && old.value.buffer !== value.buffer) {
      this.pool.hold(old.value.buffer);
    }
    this.entries.set(key, { value, frame: this.pool.frame });
    this.pool.track(this);
  }

  /** Lets go of what the last two frames did not draw with, and says whether that emptied it. */
  sweep(frame: number): boolean {
    for (const [key, entry] of this.entries) {
      if (entry.frame < frame - 1) {
        this.entries.delete(key);
        this.pool.hold(entry.value.buffer);
      }
    }
    return this.entries.size === 0;
  }
}

function poolKey(size: number, usage: GPUBufferUsageFlags): string {
  return `${size}|${usage}`;
}

/**
 * The size a frame buffer is made at, the next of four steps per power of two.
 * Animated data whose counts change every frame never asked for a size the
 * pool had, so it made and destroyed its buffers every frame. A buffer is at
 * most a quarter larger than what is written into it, and a draw reads only
 * as many vertices as it counts.
 */
function bucketSize(size: number): number {
  const step = 2 ** Math.max(2, Math.floor(Math.log2(size)) - 2);
  return Math.ceil(size / step) * step;
}

/** The renderer's frame buffers, on its canvas context, made again when the device changes. */
export function frameBuffers(ctx: GPUVegaCanvasContext, device: GPUDevice): FrameBuffers {
  if (ctx._frameBuffers?.device !== device) {
    ctx._frameBuffers = new FrameBuffers(device);
  }
  return ctx._frameBuffers;
}

/**
 * Uploads through the queue rather than mappedAtCreation. A mapped range
 * costs one JS ArrayBuffer per buffer and a frame creates a buffer per mark,
 * which exhausts that allocation on a memory-constrained runner: every
 * create then throws "size (32) is too large for the implementation".
 *
 * `lasting` keeps the buffer out of the frame pool, for the few that are held
 * across frames rather than written again. The pool still tracks it for dispose().
 */
export function uploadBuffer(
  pool: FrameBuffers,
  label: string,
  data: Uint16Array | Uint32Array | Float32Array,
  usage: GPUBufferUsageFlags,
  lasting = false,
): GPUBuffer {
  const device = pool.device;
  const size = (data.byteLength + 3) & ~3;
  const buffer = lasting ? pool.keep(device.createBuffer({ label, size, usage })) : pool.take(label, size, usage);
  const bytes = new Uint8Array(data.buffer as ArrayBuffer, data.byteOffset, data.byteLength);
  // writeBuffer copies whole words, so an unaligned tail needs padding
  let src = bytes;
  if (size !== data.byteLength) {
    src = new Uint8Array(size);
    src.set(bytes);
  }
  device.queue.writeBuffer(buffer, 0, src, 0, size);
  return buffer;
}

/**
 * A mark's vertex and instance buffers, labelled with the mark's name. The
 * uniform block they draw with is the context's draw state, see drawState.ts.
 */
export class BufferManager {
  constructor(
    private readonly pool: FrameBuffers,
    private readonly bufferName: string,
  ) {}

  createGeometryBuffer(data: Float32Array, lasting = false): GPUBuffer {
    return uploadBuffer(
      this.pool,
      `${this.bufferName} Geometry Buffer`,
      data,
      GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
      lasting,
    );
  }

  createInstanceBuffer(data: Float32Array): GPUBuffer {
    return uploadBuffer(
      this.pool,
      `${this.bufferName} Instance Buffer`,
      data,
      GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    );
  }
}
