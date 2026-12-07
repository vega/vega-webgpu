/**
 * Buffers a frame's draws write, and resources they replace, given back once
 * the frame is submitted.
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
class FrameBuffers {
  private current: { destroy(): void }[] = [];
  private previous: { destroy(): void }[] = [];
  private taken: GPUBuffer[] = [];
  private free = new Map<string, GPUBuffer[]>();

  hold<T extends { destroy(): void }>(resource: T): T {
    this.current.push(resource);
    return resource;
  }

  /** A buffer of this size and usage for the frame, from the pool where one is free. */
  take(device: GPUDevice, label: string, size: number, usage: GPUBufferUsageFlags): GPUBuffer {
    const buffer = this.free.get(poolKey(size, usage))?.pop() ?? device.createBuffer({ label, size, usage });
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

function poolKey(size: number, usage: GPUBufferUsageFlags): string {
  return `${size}|${usage}`;
}

const pools = new WeakMap<GPUDevice, FrameBuffers>();

/** The frame's buffers for a device, which die with it. */
export function bufferPool(device: GPUDevice): FrameBuffers {
  let pool = pools.get(device);
  if (!pool) {
    pool = new FrameBuffers();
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
 * A mark's vertex and instance buffers, labelled with the mark's name. The
 * uniform block they draw with is the context's draw state, see drawState.ts.
 */
export class BufferManager {
  constructor(
    private readonly device: GPUDevice,
    private readonly bufferName: string,
  ) {}

  createGeometryBuffer(data: Float32Array, lasting = false): GPUBuffer {
    return uploadBuffer(
      this.device,
      `${this.bufferName} Geometry Buffer`,
      data,
      GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
      lasting,
    );
  }

  createInstanceBuffer(data: Float32Array): GPUBuffer {
    return uploadBuffer(
      this.device,
      `${this.bufferName} Instance Buffer`,
      data,
      GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    );
  }
}
