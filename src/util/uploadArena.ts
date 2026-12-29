/**
 * Dawn sends a writeBuffer under 4 MiB through its staging ring, which costs
 * about three times what a larger one does per byte: 16 marks of 1.6 MiB took
 * 10.4 ms, the same 25.6 MiB in one write 1.9 ms, 3.2 MiB 0.9 ms and 4 MiB
 * 0.1 to 0.2 ms. So a frame of 1 to 4 MiB goes up as 4 MiB, the tail past what
 * the draws use is never read.
 */
const FAST_WRITE = 4 * 1024 * 1024;
const PAD_FROM = 1024 * 1024;
const MIN_CAPACITY = 64 * 1024;
/** Frames a buffer four times larger than the frame needs is kept before it shrinks. */
const SHRINK_AFTER = 120;

/** The frame a slice belongs to, given its buffer once the frame is uploaded. */
interface ArenaFrame {
  buffer: GPUBuffer | null;
  staged: boolean;
}

/** A stretch of the frame's upload, which a draw binds with its offset and size. */
export class ArenaSlice {
  constructor(
    private readonly frame: ArenaFrame,
    readonly offset: number,
    readonly size: number,
  ) {}

  get buffer(): GPUBuffer {
    const buffer = this.frame.buffer;
    if (!buffer) {
      throw new Error('[vega-webgpu] A draw read the frame upload before it was written.');
    }
    return buffer;
  }
}

/** Where a draw's vertex buffer comes from: a buffer of its own, or a stretch of the frame's upload. */
export type VertexSource = GPUBuffer | ArenaSlice;

/**
 * Every vertex and instance row a frame draws from, gathered into one scratch
 * and uploaded with one writeBuffer into one buffer when the frame is submitted.
 *
 * A writeBuffer per mark kept every mark under Dawn's 4 MiB cut, see
 * FAST_WRITE. Buffers held across frames stay out, they are written once and
 * drawn from again.
 *
 * The buffer is written again every frame. writeBuffer is ordered on the queue,
 * so the next frame's write lands after the submit that read this one's.
 */
export class UploadArena {
  private staging = new ArrayBuffer(0);
  private bytes = new Uint8Array(0);
  /** Where the next stretch starts, always a multiple of 4 since writeBuffer copies words. */
  private tail = 0;
  /** Where the reserved rows start, or -1 when none are out. */
  private reserved = -1;
  private reservedEnd = 0;
  private frame: ArenaFrame = { buffer: null, staged: false };
  private buffer: GPUBuffer | null = null;
  private oversized = 0;
  private readonly limit: number;

  constructor(
    private readonly device: GPUDevice,
    private readonly retire: (buffer: GPUBuffer) => void,
  ) {
    this.limit = device.limits.maxBufferSize;
  }

  /**
   * Room for `length` floats at the end of the upload, for a builder to write
   * its rows straight into. Handed to `stage` as they are, they are not copied
   * again. Anything staged before that goes behind them. A builder that wrote
   * none leaves no gap, the next reservation starts at the same place.
   */
  reserve(length: number): Float32Array {
    const offset = this.tail;
    const end = offset + length * 4;
    if (end > this.limit || this.frame.buffer) {
      return new Float32Array(length);
    }
    this.grow(end);
    this.reserved = offset;
    this.reservedEnd = end;
    return new Float32Array(this.staging, offset, length);
  }

  /**
   * The data as a stretch of this frame's upload, copied in unless it is the
   * reserved rows, or null when it does not fit: past the largest buffer the
   * device allows, or after the frame was uploaded.
   */
  stage(data: Float32Array | Uint32Array | Uint16Array): ArenaSlice | null {
    const size = data.byteLength;
    const inPlace =
      data.buffer === this.staging && data.byteOffset === this.reserved && data.byteOffset + size <= this.reservedEnd;
    let offset = this.reserved;
    if (!inPlace) {
      offset = this.next();
      if (offset + size > this.limit || this.frame.buffer) {
        return null;
      }
      this.grow(offset + size);
      this.bytes.set(new Uint8Array(data.buffer, data.byteOffset, size), offset);
    }
    this.reserved = -1;
    this.reservedEnd = 0;
    this.tail = (offset + size + 3) & ~3;
    this.frame.staged = true;
    return new ArenaSlice(this.frame, offset, size);
  }

  /** Uploads what the frame staged, once, before its draws are encoded. */
  flush(): void {
    const frame = this.frame;
    if (!frame.staged || frame.buffer) {
      return;
    }
    let size = this.tail;
    if (size >= PAD_FROM && size < FAST_WRITE) {
      size = Math.min(FAST_WRITE, this.limit);
    }
    this.grow(size);
    const wanted = capacityFor(size);
    this.oversized = this.buffer && this.buffer.size >= wanted * 4 ? this.oversized + 1 : 0;
    if (!this.buffer || this.buffer.size < size || this.oversized > SHRINK_AFTER) {
      if (this.buffer) {
        this.retire(this.buffer);
      }
      this.buffer = this.device.createBuffer({
        label: 'Frame Upload',
        size: Math.min(wanted, this.limit),
        usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
      });
      this.oversized = 0;
      // the scratch follows, so a chart that got smaller lets go of both
      if (this.staging.byteLength >= wanted * 4) {
        this.resize(wanted);
      }
    }
    if (size > 0) {
      this.device.queue.writeBuffer(this.buffer, 0, this.staging, 0, size);
    }
    frame.buffer = this.buffer;
  }

  /** Starts the next frame's upload. A slice of the last one keeps the buffer it was given. */
  reset(): void {
    this.frame = { buffer: null, staged: false };
    this.tail = 0;
    this.reserved = -1;
    this.reservedEnd = 0;
  }

  /** Where the next stretch goes, behind any reserved rows. */
  private next(): number {
    return Math.max(this.tail, (this.reservedEnd + 3) & ~3);
  }

  private grow(end: number): void {
    if (end > this.staging.byteLength) {
      this.resize(capacityFor(end));
    }
  }

  /** Reserved rows still point into the old scratch, so `stage` copies them over from there. */
  private resize(capacity: number): void {
    const staging = new ArrayBuffer(capacity);
    const bytes = new Uint8Array(staging);
    bytes.set(this.bytes.subarray(0, Math.min(this.tail, capacity)));
    this.staging = staging;
    this.bytes = bytes;
    this.reserved = -1;
    this.reservedEnd = 0;
  }
}

function capacityFor(size: number): number {
  let capacity = MIN_CAPACITY;
  while (capacity < size) {
    capacity *= 2;
  }
  return capacity;
}
