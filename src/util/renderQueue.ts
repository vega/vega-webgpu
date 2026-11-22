import type { ClipRect } from '../types/context.js';
import { layerMode } from './blend.js';
import { uploadBuffer } from './bufferManager.js';
import { GeometryBatch } from './geometryBatch.js';
import type { GpuTimer } from './gpuTimer.js';
import type { VertexBufferManager } from './vertexManager.js';

export type DrawCounts = [vertexCount: number, instanceCount?: number, firstVertex?: number, firstInstance?: number];

export interface QueueElement {
  pipeline: GPURenderPipeline;
  drawCounts: DrawCounts;
  vertexBuffers: GPUBuffer[];
  bindGroups: GPUBindGroup[];
  clip?: ClipRect;
  /**
   * Drawn somewhere other than the frame. A run of these breaks the frame's
   * pass, fills a cleared target, and the composite that follows reads it back.
   * `mask` is coverage alone (shaders/maskComposite.ts) and `layer` is the
   * mark's own colour over a copy of the frame (shaders/blendComposite.ts).
   */
  pass?: 'mask' | 'layer';
  /** Where a mask run draws, for a clip path that needs a target of its own. */
  maskView?: GPUTextureView;
  /** Where that run resolves to, where it is multisampled. */
  maskResolve?: GPUTextureView;
}

/**
 * Passes of their own in the middle of the frame, which the frame's pass is
 * broken for the way it is for a run that draws off the frame.
 */
interface QueuedPasses {
  encode: (encoder: GPUCommandEncoder) => void;
}

type Queued = QueueElement | QueuedPasses;

function isPasses(q: Queued): q is QueuedPasses {
  return 'encode' in q;
}

/** Where a frame draws, beyond its own attachment. */
export interface FrameTargets {
  /** What the frame resolves into, which a backdrop copy reads. */
  target: GPUTexture;
  maskView: GPUTextureView;
  /** Multisampled when the frame is, in which case `layerResolve` follows it. */
  layerView: GPUTextureView;
  layerResolve: GPUTextureView | null;
  backdrop: GPUTexture;
}

export interface RenderBatchInfo {
  device: GPUDevice;
  vertexManager: VertexBufferManager;
  pipeline: GPURenderPipeline;
  clip?: ClipRect;
  bindGroups: GPUBindGroup[];
  /** Vertices per instance. Defaults to a quad. */
  vertexCount?: number;
}

/** Builds the draw that folds a layer back into the frame. */
export type Compositor = (blend: string, clip: ClipRect | undefined) => QueueElement;

/**
 * Collects draw calls for one frame and submits them in a single command
 * buffer. Each WebGPURenderer instance owns its own queue, so multiple
 * views on a page do not interfere with each other.
 */
export class RenderQueue {
  private queue: Queued[] = [];
  private batch = new GeometryBatch();
  private batchInfo: RenderBatchInfo | null = null;
  private offFrame = false;
  private compositor: Compositor | null = null;

  /** Starts a frame, with the compositor its layered draws fold back through. */
  startFrame(compositor: Compositor): void {
    this.queue = [];
    this.batch = new GeometryBatch();
    this.batchInfo = null;
    this.offFrame = false;
    this.compositor = compositor;
  }

  /** Whether anything this frame draws somewhere other than the frame itself. */
  drawsOffFrame(): boolean {
    // an open batch only joins the queue when it closes, and it may be a layer
    this.flushBatch();
    return this.offFrame;
  }

  enqueue(element: QueueElement): void {
    // A direct draw comes after everything the open batch has collected, and
    // the batch is only appended when it flushes, so it has to close first.
    // Closing only on a different pipeline let a draw that shares one jump in
    // front of it, and markPipeline keys on the layout rather than the label,
    // so every mark's outline pipeline is the same object as a line's batch.
    // Runs still merge across marks: setupBatch keeps an open batch whose
    // target matches, which is where that happens.
    if (this.batchInfo !== null) {
      this.flushBatch();
    }
    // A mode the blend state cannot express draws into a layer and is folded in
    // straight after, so each draw meets the frame on its own the way canvas
    // composites a fill and then a stroke.
    const blend = layerMode(element.pipeline);
    if (blend !== undefined && this.compositor) {
      this.offFrame = true;
      this.queue.push({ ...element, pass: 'layer' });
      this.queue.push(this.compositor(blend, element.clip));
      return;
    }
    if (element.pass) {
      this.offFrame = true;
    }
    this.queue.push(element);
  }

  /**
   * Queues passes that have to run between two draws of the frame: the fill
   * atlas, filled again where a frame placed more than its pages hold. They
   * break the frame's pass and need none of the targets a mask or a layer
   * draws into, so they do not count as drawing off the frame.
   */
  enqueuePasses(encode: (encoder: GPUCommandEncoder) => void): void {
    this.flushBatch();
    this.queue.push({ encode });
  }

  /**
   * Starts collecting instances that share one pipeline (e.g. the segments
   * of many line marks) so they can be issued as a single draw call.
   * A subsequent draw with a different pipeline flushes the batch, keeping
   * the paint order of the scenegraph intact.
   */
  setupBatch(info: RenderBatchInfo): void {
    if (this.batchInfo !== null && sameBatchTarget(this.batchInfo, info)) {
      return;
    }
    this.flushBatch();
    this.batchInfo = info;
  }

  /** Adds one mark's instances to the open batch. */
  queueBatchInstance(values: ArrayLike<number>): void {
    this.batch.push(values);
  }

  private flushBatch(): void {
    const info = this.batchInfo;
    this.batchInfo = null;
    const values = this.batch.flush();
    if (info === null || values === null) {
      return;
    }
    const data = uploadBuffer(
      info.device,
      'RenderBatch Instance Buffer',
      values,
      GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    );
    const instanceCount = values.length / info.vertexManager.getInstanceLength();

    this.enqueue({
      pipeline: info.pipeline,
      drawCounts: [info.vertexCount ?? 6, instanceCount],
      vertexBuffers: [data],
      bindGroups: info.bindGroups,
      clip: info.clip,
    });
  }

  /**
   * Encodes all queued draws into render passes and submits them.
   * Scissor rects are clamped to the attachment size. WebGPU validation
   * rejects scissor rects that extend beyond the render target.
   *
   * `before` encodes what the frame reads and does not draw itself, which is
   * the fill atlas, ahead of the frame's first pass. It is handed the stamp
   * the frame's time starts at and says whether one of its passes took it, so
   * the time measured covers those passes too.
   */
  submit(
    device: GPUDevice,
    renderPassDescriptor: GPURenderPassDescriptor,
    attachmentSize: [width: number, height: number],
    timer?: GpuTimer | null,
    targets?: FrameTargets | null,
    before?: (encoder: GPUCommandEncoder, stamp?: GPURenderPassTimestampWrites) => boolean,
  ): void {
    this.flushBatch();
    const queue = this.queue;
    this.queue = [];
    const commandEncoder = device.createCommandEncoder({ label: 'RenderQueue Encoder' });
    let descriptor = renderPassDescriptor;
    const stamps = descriptor.timestampWrites;
    const start = stamps && {
      querySet: stamps.querySet,
      beginningOfPassWriteIndex: stamps.beginningOfPassWriteIndex,
    };
    if (before?.(commandEncoder, start) && stamps) {
      descriptor = {
        ...descriptor,
        timestampWrites: { querySet: stamps.querySet, endOfPassWriteIndex: stamps.endOfPassWriteIndex },
      };
    }
    const offFrame = queue.some(q => !isPasses(q) && q.pass !== undefined);
    if ((targets && offFrame) || queue.some(isPasses)) {
      encodeSplit(commandEncoder, descriptor, queue, attachmentSize, targets ?? null);
    } else {
      // All draws share one render pass: the attachment is loaded/cleared and
      // resolved exactly once per frame. Draw order = scenegraph paint order.
      const passEncoder = commandEncoder.beginRenderPass(descriptor);
      const state = freshPass();
      for (const q of queue) {
        if (!isPasses(q)) {
          encodeDraw(passEncoder, q, attachmentSize, state);
        }
      }
      passEncoder.end();
    }
    timer?.resolve(commandEncoder);
    device.queue.submit([commandEncoder.finish()]);
    timer?.sample();
  }
}

/**
 * The same draws, with each run of off-frame elements lifted into a pass of its
 * own. The frame's pass is broken either side of the run and resumed with a
 * load, so the only difference the frame sees is that the composite following
 * the run reads a finished target.
 *
 * A mask run needs nothing of the frame, so the pass before it can skip its
 * MSAA resolve. A layer run reads the frame underneath the mark, so the pass
 * before that one has to resolve before the copy. The timer keeps its two
 * stamps across the whole set, and a pass carrying neither is rejected.
 *
 * Passes queued whole are a run of their own that encodes itself, and like a
 * mask they need nothing of the frame. They need none of `targets` either,
 * which is only there when something draws into a mask or a layer.
 */
function encodeSplit(
  encoder: GPUCommandEncoder,
  descriptor: GPURenderPassDescriptor,
  queue: Queued[],
  attachmentSize: [width: number, height: number],
  targets: FrameTargets | null,
): void {
  const attachment = [...descriptor.colorAttachments][0] as GPURenderPassColorAttachment;
  const stamps = descriptor.timestampWrites;
  const segments: Segment[] = [];
  for (const q of queue) {
    if (isPasses(q)) {
      segments.push({ kind: 'passes', items: [], encode: q.encode });
      continue;
    }
    const kind = q.pass ?? 'frame';
    const last = segments[segments.length - 1];
    // A run draws into one target, so two masks with different ones cannot
    // share a pass however adjacent they are.
    if (last && last.kind === kind && last.items[0].maskView === q.maskView) {
      last.items.push(q);
    } else {
      segments.push({ kind, items: [q] });
    }
  }
  const runs = segments.filter(seg => seg.kind !== 'frame');
  const frames = runs.length + 1;

  const beginFrame = (index: number): GPURenderPassEncoder => {
    const colour: GPURenderPassColorAttachment = { ...attachment };
    if (index > 0) {
      colour.loadOp = 'load';
      colour.storeOp = 'store';
    }
    if (index < frames - 1 && runs[index]?.kind !== 'layer') {
      colour.resolveTarget = undefined;
    }
    const pass: GPURenderPassDescriptor = { ...descriptor, colorAttachments: [colour], timestampWrites: undefined };
    if (stamps && (index === 0 || index === frames - 1)) {
      const writes: GPURenderPassTimestampWrites = { querySet: stamps.querySet };
      if (index === 0) {
        writes.beginningOfPassWriteIndex = stamps.beginningOfPassWriteIndex;
      }
      if (index === frames - 1) {
        writes.endOfPassWriteIndex = stamps.endOfPassWriteIndex;
      }
      // the start may already be on a pass that ran ahead of the frame
      if (writes.beginningOfPassWriteIndex !== undefined || writes.endOfPassWriteIndex !== undefined) {
        pass.timestampWrites = writes;
      }
    }
    return encoder.beginRenderPass(pass);
  };

  const beginRun = (kind: 'mask' | 'layer', view?: GPUTextureView, resolve?: GPUTextureView): GPURenderPassEncoder => {
    if (!targets) {
      throw new Error('[vega-webgpu] A draw off the frame has no target to draw into.');
    }
    if (kind === 'mask') {
      return encoder.beginRenderPass({
        label: 'Coverage Mask',
        colorAttachments: [
          {
            view: view ?? targets.maskView,
            resolveTarget: resolve,
            clearValue: { r: 0, g: 0, b: 0, a: 0 },
            loadOp: 'clear',
            storeOp: 'store',
          },
        ],
      });
    }
    encoder.copyTextureToTexture({ texture: targets.target }, { texture: targets.backdrop }, [
      attachmentSize[0],
      attachmentSize[1],
      1,
    ]);
    return encoder.beginRenderPass({
      label: 'Blend Layer',
      colorAttachments: [
        {
          view: targets.layerView,
          resolveTarget: targets.layerResolve ?? undefined,
          clearValue: { r: 0, g: 0, b: 0, a: 0 },
          loadOp: 'clear',
          storeOp: 'store',
        },
      ],
    });
  };

  let index = 0;
  let passEncoder = beginFrame(0);
  let state = freshPass();
  for (const segment of segments) {
    if (segment.kind === 'frame') {
      for (const q of segment.items) {
        encodeDraw(passEncoder, q, attachmentSize, state);
      }
      continue;
    }
    passEncoder.end();
    if (segment.kind === 'passes') {
      segment.encode?.(encoder);
    } else {
      const runPass = beginRun(segment.kind, segment.items[0].maskView, segment.items[0].maskResolve);
      const runState = freshPass();
      for (const q of segment.items) {
        encodeDraw(runPass, q, attachmentSize, runState);
      }
      runPass.end();
    }
    index++;
    passEncoder = beginFrame(index);
    state = freshPass();
  }
  passEncoder.end();
}

/** A stretch of the queue that shares a pass, or encodes passes of its own. */
interface Segment {
  kind: 'frame' | 'mask' | 'layer' | 'passes';
  items: QueueElement[];
  encode?: (encoder: GPUCommandEncoder) => void;
}

/** What a pass has set, so a draw that repeats it does not set it again. */
interface PassState {
  pipeline: GPURenderPipeline | null;
  /** The scissor rect in force, undefined while it covers the whole attachment. */
  scissor: ClipRect | undefined;
}

const freshPass = (): PassState => ({ pipeline: null, scissor: undefined });

/** Encodes one draw, setting the scissor rect and the pipeline only where they change. */
function encodeDraw(
  passEncoder: GPURenderPassEncoder,
  q: QueueElement,
  attachmentSize: [width: number, height: number],
  state: PassState,
): void {
  let clip: ClipRect | undefined;
  if (q.clip) {
    const clamped = clampClip(q.clip, attachmentSize);
    if (clamped === null) {
      return; // clipped to nothing
    }
    clip = clamped;
  }
  if (!sameClip(clip, state.scissor)) {
    // scissor state persists within the pass, so a draw with no clip restores full coverage
    const [x, y, w, h] = clip ?? [0, 0, attachmentSize[0], attachmentSize[1]];
    passEncoder.setScissorRect(x, y, w, h);
    state.scissor = clip;
  }
  if (q.pipeline !== state.pipeline) {
    passEncoder.setPipeline(q.pipeline);
    state.pipeline = q.pipeline;
  }
  for (let i = 0; i < q.vertexBuffers.length; i++) {
    passEncoder.setVertexBuffer(i, q.vertexBuffers[i]);
  }
  for (let i = 0; i < q.bindGroups.length; i++) {
    passEncoder.setBindGroup(i, q.bindGroups[i]);
  }
  passEncoder.draw(q.drawCounts[0], q.drawCounts[1] ?? 1, q.drawCounts[2] ?? 0, q.drawCounts[3] ?? 0);
}

/**
 * Instances may only share a draw when the pipeline, the scissor rect and the
 * bind groups all match. Matching on the pipeline alone merged marks from
 * differently clipped groups into one draw carrying the first mark's clip.
 */
function sameBatchTarget(a: RenderBatchInfo, b: RenderBatchInfo): boolean {
  if (a.pipeline !== b.pipeline || a.vertexCount !== b.vertexCount) {
    return false;
  }
  if (!sameClip(a.clip, b.clip)) {
    return false;
  }
  return a.bindGroups.length === b.bindGroups.length && a.bindGroups.every((g, i) => g === b.bindGroups[i]);
}

function sameClip(a: ClipRect | undefined, b: ClipRect | undefined): boolean {
  if (a === b) {
    return true;
  }
  if (a === undefined || b === undefined) {
    return false;
  }
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3];
}

/**
 * The clip as whole device pixels, clamped to the attachment, or null when it
 * collapses to nothing.
 *
 * Every pixel the clip touches is kept, the way canvas keeps a partly covered
 * pixel at a clip edge. The far edge is rounded from the near one plus the
 * extent, since flooring the extent on its own drops the last row of a group
 * at a fractional offset, and a child filling the group shows it as a gap.
 */
export function clampClip(clip: ClipRect, size: [number, number]): ClipRect | null {
  // an empty intersection would otherwise round up to a pixel
  if (clip[2] <= 0 || clip[3] <= 0) {
    return null;
  }
  const x = Math.min(Math.max(Math.floor(clip[0]), 0), size[0]);
  const y = Math.min(Math.max(Math.floor(clip[1]), 0), size[1]);
  const x2 = Math.min(Math.max(Math.ceil(clip[0] + clip[2]), x), size[0]);
  const y2 = Math.min(Math.max(Math.ceil(clip[1] + clip[3]), y), size[1]);
  const w = x2 - x;
  const h = y2 - y;
  if (w <= 0 || h <= 0) {
    return null;
  }
  return [x, y, w, h];
}
