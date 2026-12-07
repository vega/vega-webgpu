/** Floats in the first block, which doubles up to MAX_BLOCK as blocks fill. */
const FIRST_BLOCK = 1024;
const MAX_BLOCK = 1 << 16;

/**
 * Hands out views into a few shared blocks, for values held across frames in
 * many small pieces. A typed array of its own per piece is an ArrayBuffer per
 * piece, and making a few thousand of those was a good part of the first frame
 * of a chart with that many curves.
 *
 * A block is only ever appended to, and the garbage collector frees it once
 * no piece in it is held any more. One piece still held keeps its whole block,
 * which is at most MAX_BLOCK values.
 */
export class FloatBlocks<T extends Float32Array | Float64Array> {
  private block: T;
  private used = 0;

  constructor(private readonly create: (length: number) => T) {
    this.block = create(FIRST_BLOCK);
  }

  /** A view of `length` values, zeroed. */
  take(length: number): T {
    if (length > MAX_BLOCK) {
      return this.create(length);
    }
    if (this.used + length > this.block.length) {
      this.block = this.create(Math.min(Math.max(this.block.length * 2, length), MAX_BLOCK));
      this.used = 0;
    }
    const start = this.used;
    this.used += length;
    return this.block.subarray(start, this.used) as T;
  }
}
