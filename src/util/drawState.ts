import { bufferPool, uploadBuffer } from './bufferManager.js';
import { LruMap } from './lru.js';
import { createUniformBindGroup } from './webgpu.js';

// A scene has few distinct group offsets, so this collapses to a handful.
const MAX_UNIFORM_CACHE = 128;

/**
 * The shared uniform block as the shaders read it: resolution, group offset,
 * the rounded clip's box and radii, the clip mask flag and the device pixel
 * ratio, padded to a whole number of vec4s.
 */
const UNIFORM_FLOATS = 20;
const OFFSET = 2;
const CLIP_BOX = 4;
const CLIP_RADII = 8;
const CLIP_MASK = 12;
const DPI = 16;

/** A buffer holding one set of uniforms, and the bind groups made with it, by clip mask. */
interface HeldUniforms {
  buffer: GPUBuffer;
  groups: WeakMap<GPUTextureView, GPUBindGroup>;
}

/** The rounded clip a draw is held to, in device pixels. */
export interface ClipRound {
  box: readonly number[];
  radii: readonly number[];
}

/**
 * The uniform block the marks draw with, as it stands for the mark being drawn,
 * and the group 0 bind groups made from it.
 *
 * One per context and device. getMarkResources sets it before every mark draws,
 * and a draw takes `bindGroup` where it used to make a uniform buffer and a bind
 * group of its own. The buffers are kept by their values and the bind groups by
 * buffer and clip mask, so a frame that draws what the last one drew makes
 * neither. Every mark pipeline shares the group 0 layout, so one group serves
 * every pipeline, and a batch that only merges draws with the same group object
 * merges across marks and across frames.
 *
 * The clip mask is part of the key as much as the buffer is. The uniform block
 * only says whether a mask is bound, so two marks in one group that each carry
 * a clip path of their own have the same uniforms, and keyed by those alone
 * the second was drawn cut by the first one's coverage.
 *
 * Kept by value rather than rewritten in place, because the render queue
 * defers every draw to the end of the frame: one buffer rewritten per group
 * would hand every draw the last group's offset.
 */
export class DrawState {
  private readonly values = new Float32Array(UNIFORM_FLOATS);
  /** The values as the cache keys them, until a setter changes one. */
  private key: string | null = null;
  private readonly held: LruMap<string, HeldUniforms>;

  constructor(readonly device: GPUDevice) {
    this.values[DPI] = 1;
    // a draw queued this frame may still read an evicted one, so the pool frees it later
    this.held = new LruMap(MAX_UNIFORM_CACHE, ({ buffer }) => bufferPool(device).hold(buffer));
  }

  /** The group 0 bind group for the uniforms as they stand and the clip mask in force. */
  bindGroup(clipMask: GPUTextureView): GPUBindGroup {
    const key = (this.key ??= this.values.join(','));
    let held = this.held.get(key);
    if (!held) {
      held = {
        buffer: uploadBuffer(
          this.device,
          'Uniforms',
          this.values,
          GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
          true,
        ),
        groups: new WeakMap(),
      };
      this.held.set(key, held);
    }
    let group = held.groups.get(clipMask);
    if (!group) {
      group = createUniformBindGroup('Mark', this.device, held.buffer, clipMask);
      held.groups.set(clipMask, group);
    }
    return group;
  }

  setResolution([width, height]: readonly [width: number, height: number]): void {
    this.set(0, width);
    this.set(1, height);
  }

  setOffset(x: number, y: number): void {
    this.set(OFFSET, x);
    this.set(OFFSET + 1, y);
  }

  setDpi(dpi: number): void {
    this.set(DPI, dpi || 1);
  }

  /**
   * The rounded clip every draw is held to. A scissor rect is exact for a plain
   * box and already carries every clip in the chain, so the shader is only told
   * about the box whose corners it has to cut.
   */
  setClipRound(round?: ClipRound): void {
    for (let i = 0; i < 4; i++) {
      this.set(CLIP_BOX + i, round?.box[i] ?? 0);
      this.set(CLIP_RADII + i, round?.radii[i] ?? 0);
    }
  }

  /**
   * Whether a clip path's coverage mask is bound and should be read. The mask
   * itself is a texture binding, and this is what tells the shader to look at
   * it rather than at the placeholder bound when there is no path clip.
   */
  setClipMask(on: boolean): void {
    this.set(CLIP_MASK, on ? 1 : 0);
  }

  private set(index: number, value: number): void {
    const stored = Math.fround(value);
    if (this.values[index] !== stored) {
      this.values[index] = stored;
      this.key = null;
    }
  }
}
