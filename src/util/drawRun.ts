import { needsBackdrop } from './blend.js';

/**
 * Items drawn together in one call, in paint order. A change of blend or of
 * `key` closes the run, since a blend belongs to the pipeline and a key to
 * whatever else the draw shares. So does an item whose blend needs the
 * backdrop, which meets the frame on its own the way canvas composites it.
 */
export class DrawRun<T> {
  private items: T[] = [];
  private blend = 'normal';
  private key: unknown;

  constructor(
    private readonly opaqueBackdrop: boolean,
    private readonly draw: (items: T[], blend: string) => void,
  ) {}

  /**
   * Draws the open run unless an item with this blend and key can join it. A
   * mark that writes what its draw needs as the items come calls this before
   * it writes an item, so what it writes lands in the run the item joins.
   */
  admit(blend: string, key?: unknown): void {
    if (this.items.length > 0 && (blend !== this.blend || key !== this.key)) {
      this.flush();
    }
  }

  add(item: T, blend: string, key?: unknown): void {
    this.admit(blend, key);
    this.blend = blend;
    this.key = key;
    this.items.push(item);
    if (needsBackdrop(blend, this.opaqueBackdrop)) {
      this.flush();
    }
  }

  flush(): void {
    if (this.items.length > 0) {
      const items = this.items;
      this.items = [];
      this.draw(items, this.blend);
    }
  }
}
