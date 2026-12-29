/**
 * Instance rows written one item at a time, for a run that only learns how
 * long it is when it closes. The floats and the words are two views of the same
 * bytes, so a row can mix float32 attributes with packed ones. The rows reach
 * the GPU as bytes through writeBuffer, which leaves a packed word alone even
 * where it reads as a NaN float.
 */
export class InstanceRows {
  floats = new Float32Array(0);
  words = new Uint32Array(0);
  private length = 0;

  /**
   * Starts over with room for `words` words, so `next` never has to grow the
   * arrays while a mark writes. The arrays stay for the next frame, which mostly
   * wants the same room again.
   */
  begin(words: number): void {
    this.length = 0;
    if (this.words.length < words) {
      const buffer = new ArrayBuffer(words * 4);
      this.words = new Uint32Array(buffer);
      this.floats = new Float32Array(buffer);
    }
  }

  /** Where the next row of `stride` words starts. */
  next(stride: number): number {
    const at = this.length;
    this.length = at + stride;
    return at;
  }

  /** The rows written since the last take, to be uploaded before the next row is written. */
  take(): Float32Array {
    const rows = this.floats.subarray(0, this.length);
    this.length = 0;
    return rows;
  }
}
