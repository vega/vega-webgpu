import { UploadArena, type VertexSource } from './uploadArena.js';

/**
 * Buffers a frame's draws write, and resources they replace, given back once
 * the frame is submitted.
 *
 * A mark wrote a buffer per draw and WebGPU frees none of them on its own, so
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
class FrameBuffers {
  /** How many frames have ended, which is what a held entry is stamped with when a frame draws with it. */
  frame = 0;
  /** The frame's vertex and instance rows, uploaded together at submit. */
  readonly arena: UploadArena;
  private current: { destroy(): void }[] = [];
  private previous: { destroy(): void }[] = [];
  private taken: GPUBuffer[] = [];
  private free = new Map<string, GPUBuffer[]>();
  private held = new Set<HeldBuffers<{ buffer: GPUBuffer }>>();

  constructor(device: GPUDevice) {
    this.arena = new UploadArena(device, buffer => this.hold(buffer));
  }

  hold<T extends { destroy(): void }>(resource: T): T {
    this.current.push(resource);
    return resource;
  }

  /** Sweeps the cache at the end of every frame until it is empty. */
  track(cache: HeldBuffers<{ buffer: GPUBuffer }>): void {
    this.held.add(cache);
  }

  /** A buffer of at least this size and of this usage for the frame, from the pool where one is free. */
  take(device: GPUDevice, label: string, size: number, usage: GPUBufferUsageFlags): GPUBuffer {
    const bucket = bucketSize(size);
    const buffer = this.free.get(poolKey(bucket, usage))?.pop() ?? device.createBuffer({ label, size: bucket, usage });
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
    this.arena.reset();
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

const pools = new WeakMap<GPUDevice, FrameBuffers>();

/**
 * Lets go of a device's pool and the held caches it sweeps. The canvas context
 * keeps the device it was configured with, so a pool left keyed by it would
 * keep all of them as long as the canvas lives. Their buffers go with the device.
 */
export function forgetPool(device: GPUDevice): void {
  pools.delete(device);
}

/** The frame's buffers for a device, which die with it. */
export function bufferPool(device: GPUDevice): FrameBuffers {
  let pool = pools.get(device);
  if (!pool) {
    pool = new FrameBuffers(device);
    pools.set(device, pool);
  }
  return pool;
}

/**
 * Uploads through the queue rather than mappedAtCreation. A mapped range
 * costs one JS ArrayBuffer per buffer and a frame creates a buffer per mark,
 * which exhausts that allocation on a memory-constrained runner: every
 * create then throws "size (32) is too large for the implementation".
 *
 * `lasting` keeps the buffer out of the frame pool, for the few that are held
 * across frames rather than written again.
 */
export function uploadBuffer(
  device: GPUDevice,
  label: string,
  data: Uint16Array | Uint32Array | Float32Array,
  usage: GPUBufferUsageFlags,
  lasting = false,
): GPUBuffer {
  const size = (data.byteLength + 3) & ~3;
  const buffer = lasting
    ? device.createBuffer({ label, size, usage })
    : bufferPool(device).take(device, label, size, usage);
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
 * Vertex rows for this frame's draws, as a stretch of the frame's upload, or
 * in a buffer of their own where the upload has no room for them.
 */
export function uploadVertices(device: GPUDevice, label: string, data: Float32Array): VertexSource {
  return (
    bufferPool(device).arena.stage(data) ??
    uploadBuffer(device, label, data, GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST)
  );
}

/**
 * A mark's vertex and instance buffers, labelled with the mark's name. The
 * uniform block they draw with is the context's draw state, see drawState.ts.
 */
export class BufferManager {
  constructor(
    private readonly device: GPUDevice,
    private readonly bufferName: string,
  ) {}

  createGeometryBuffer(data: Float32Array, lasting: true): GPUBuffer;
  createGeometryBuffer(data: Float32Array, lasting?: false): VertexSource;
  createGeometryBuffer(data: Float32Array, lasting = false): VertexSource {
    const label = `${this.bufferName} Geometry Buffer`;
    if (lasting) {
      return uploadBuffer(this.device, label, data, GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST, true);
    }
    return uploadVertices(this.device, label, data);
  }

  createInstanceBuffer(data: Float32Array): VertexSource {
    return uploadVertices(this.device, `${this.bufferName} Instance Buffer`, data);
  }

  /**
   * Room for `length` floats of instance rows, written straight into the
   * frame's upload, so `createInstanceBuffer` takes them without a copy. They
   * are good until the next call, and anything uploaded in between costs them
   * that copy again.
   */
  instanceRows(length: number): Float32Array {
    return bufferPool(this.device).arena.reserve(length);
  }
}
