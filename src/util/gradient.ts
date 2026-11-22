import type { GPUVegaCanvasContext } from '../types/context.js';
import type { SceneGradient } from '../types/scene.js';
import { getMarkResources } from '../marks/util.js';
import { bufferPool, uploadBuffer } from './bufferManager.js';
import { cssColor } from './color.js';
import { LruMap } from './lru.js';
import { groupLayout, linearSampler, viewOf } from './webgpu.js';

/** Texels in a baked gradient stop ramp. */
const RAMP_SIZE = 256;

/** Gradient bind groups held across frames, which is a few per gradient a chart has. */
const MAX_GRADIENT_GROUPS = 1024;

export interface GradientResources {
  device: GPUDevice;
  /** Stop ramps keyed by gradient id (or serialized stops). */
  ramps: Map<string, GPUTexture>;
  /** The params buffer and bind group of a gradient over one box, by ramp and params. */
  groups: LruMap<string, { buffer: GPUBuffer; group: GPUBindGroup }>;
}

export function getGradientResources(device: GPUDevice, ctx: GPUVegaCanvasContext): GradientResources {
  return getMarkResources(ctx, '__gradient', device, undefined, () => ({
    device,
    ramps: new Map(),
    // a draw queued this frame may still read an evicted one, so the pool frees it later
    groups: new LruMap(MAX_GRADIENT_GROUPS, ({ buffer }) => bufferPool(device).hold(buffer)),
  }));
}

function rampKey(gradient: SceneGradient): string {
  return gradient.id ?? `${gradient.gradient}:${JSON.stringify(gradient.stops ?? [])}`;
}

/** Bakes the gradient's color stops into a RAMP_SIZE x 1 texture. */
function getStopRamp(res: GradientResources, gradient: SceneGradient): GPUTexture {
  const key = rampKey(gradient);
  const cached = res.ramps.get(key);
  if (cached) {
    return cached;
  }

  const stops = (gradient.stops ?? [])
    .map(s => {
      const c = cssColor(s.color);
      return {
        offset: Math.min(Math.max(s.offset, 0), 1),
        r: c ? c[0] : 0,
        g: c ? c[1] : 0,
        b: c ? c[2] : 0,
        a: c ? c[3] : 1,
      };
    })
    .sort((a, b) => a.offset - b.offset);
  if (stops.length === 0) {
    stops.push({ offset: 0, r: 0, g: 0, b: 0, a: 1 });
  }

  const data = new Uint8Array(RAMP_SIZE * 4);
  for (let i = 0; i < RAMP_SIZE; i++) {
    const t = (i + 0.5) / RAMP_SIZE;
    let lo = stops[0];
    let hi = stops[stops.length - 1];
    for (let s = 0; s < stops.length - 1; s++) {
      if (t >= stops[s].offset && t <= stops[s + 1].offset) {
        lo = stops[s];
        hi = stops[s + 1];
        break;
      }
    }
    const span = hi.offset - lo.offset;
    const f = span > 0 ? Math.min(Math.max((t - lo.offset) / span, 0), 1) : 0;
    data[i * 4] = Math.round(lo.r + (hi.r - lo.r) * f);
    data[i * 4 + 1] = Math.round(lo.g + (hi.g - lo.g) * f);
    data[i * 4 + 2] = Math.round(lo.b + (hi.b - lo.b) * f);
    data[i * 4 + 3] = Math.round((lo.a + (hi.a - lo.a) * f) * 255);
  }

  const texture = res.device.createTexture({
    label: 'Gradient Stop Ramp',
    size: [RAMP_SIZE, 1, 1],
    format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  res.device.queue.writeTexture({ texture }, data, { bytesPerRow: RAMP_SIZE * 4 }, [RAMP_SIZE, 1, 1]);

  res.ramps.set(key, texture);
  return texture;
}

/**
 * Gradient parameters as consumed by the gradient shaders:
 * coords = [x1, y1, x2, y2], bounds = [x, y, w, h] mapping positions into
 * the normalized gradient space, misc = [kind, r1, r2, 0].
 * A radial runs between the circles (x1, y1, r1) and (x2, y2, r2), as canvas does.
 */
function gradientParams(
  gradient: SceneGradient,
  bounds: [x: number, y: number, w: number, h: number],
): Float32Array<ArrayBuffer> {
  const radial = gradient.gradient === 'radial';
  const x1 = gradient.x1 ?? (radial ? 0.5 : 0);
  const y1 = gradient.y1 ?? (radial ? 0.5 : 0);
  const x2 = gradient.x2 ?? (radial ? 0.5 : 1);
  const y2 = gradient.y2 ?? (radial ? 0.5 : 0);
  const r1 = gradient.r1 ?? 0;
  const r2 = gradient.r2 ?? 0.5;
  return Float32Array.from([x1, y1, x2, y2, ...bounds, radial ? 2 : 1, r1, r2, 0]);
}

/**
 * The gradient bind group for a ramp over one box: its params, its ramp and
 * the sampler. Held by the ramp and the params, so an item that has not moved
 * draws with the group it had the frame before, where every gradient draw used
 * to make a buffer and a bind group, every frame.
 */
export function createGradientBindGroup(
  res: GradientResources,
  gradient: SceneGradient,
  bounds: [x: number, y: number, w: number, h: number],
): GPUBindGroup {
  const params = gradientParams(gradient, bounds);
  const key = `${rampKey(gradient)}|${params.join(',')}`;
  const held = res.groups.get(key);
  if (held) {
    return held.group;
  }
  // held across frames by value, so it cannot come from the frame pool
  const buffer = uploadBuffer(
    res.device,
    'Gradient Params',
    params,
    GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    true,
  );
  const group = res.device.createBindGroup({
    label: 'Gradient Bind Group',
    layout: groupLayout(res.device, 'gradient'),
    entries: [
      { binding: 0, resource: linearSampler(res.device) },
      { binding: 1, resource: viewOf(getStopRamp(res, gradient)) },
      { binding: 2, resource: { buffer } },
    ],
  });
  res.groups.set(key, { buffer, group });
  return group;
}
