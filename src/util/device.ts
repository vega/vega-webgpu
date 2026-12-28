import { adapterOptions } from './webgpu.js';

/**
 * The page's GPU device. Asking for one takes tens of milliseconds, and a view
 * that asked for its own left its container empty for a few frames.
 */

/** What a device's loss is reported to. */
export type LossWatcher = (info: GPUDeviceLostInfo) => void;

interface Watched {
  /** Weak, so the device does not keep a dropped renderer alive. */
  watchers: Set<WeakRef<LossWatcher>>;
  /** For a watcher that arrives after the loss. */
  lost: GPUDeviceLostInfo | null;
}

const watched = new WeakMap<GPUDevice, Watched>();

let pending: Promise<GPUDevice> | null = null;
let current: GPUDevice | null = null;

/** A device of its own, rejecting when there is no WebGPU or adapter. */
export async function requestDevice(): Promise<GPUDevice> {
  if (typeof navigator === 'undefined' || !navigator.gpu) {
    throw new Error('[vega-webgpu] WebGPU is not supported in this environment.');
  }
  const adapter = await navigator.gpu.requestAdapter(adapterOptions());
  if (!adapter) {
    throw new Error('[vega-webgpu] No suitable GPU adapter found.');
  }
  const device = await adapter.requestDevice({
    // timestamps measure gpu time without stalling the frame, where offered
    requiredFeatures: adapter.features.has('timestamp-query') ? ['timestamp-query'] : [],
    // a device gets the 8192 default unless it asks for what the adapter has
    requiredLimits: { maxTextureDimension2D: adapter.limits.maxTextureDimension2D },
  });
  watch(device);
  return device;
}

/** The page's device, asked for once and kept until it is lost. No renderer destroys it. */
export function pageDevice(): Promise<GPUDevice> {
  if (pending) {
    return pending;
  }
  const request = requestDevice();
  pending = request;
  request.then(
    device => {
      // lost before it arrived
      if (watched.get(device)?.lost) {
        pending = null;
      } else {
        current = device;
      }
    },
    () => {
      // not kept, so a later view asks again
      pending = null;
    },
  );
  return request;
}

/**
 * Whether WebGPU here has an adapter, checked without asking for a device. The
 * 'webgpu' renderer draws nothing without one, so pick 'canvas' then.
 */
export async function webgpuAvailable(): Promise<boolean> {
  if (typeof navigator === 'undefined' || !navigator.gpu) {
    return false;
  }
  return (await navigator.gpu.requestAdapter(adapterOptions()).catch(() => null)) !== null;
}

/**
 * The device the views with `shareDevice` on (the default) draw with, or null
 * without WebGPU or an adapter. A view with it off has its own. Calling it
 * before the first view saves that view the wait. Do not destroy it.
 */
export async function sharedDevice(): Promise<GPUDevice | null> {
  try {
    return await pageDevice();
  } catch {
    return null;
  }
}

/** Reports the device's loss to `watcher`, held weakly, until the returned function is called. */
export function watchLoss(device: GPUDevice, watcher: LossWatcher): () => void {
  const entry = watch(device);
  const lost = entry.lost;
  if (lost) {
    queueMicrotask(() => watcher(lost));
    return () => {};
  }
  // a renderer dropped without finalize() leaves its ref behind
  for (const old of entry.watchers) {
    if (!old.deref()) {
      entry.watchers.delete(old);
    }
  }
  const ref = new WeakRef(watcher);
  entry.watchers.add(ref);
  return () => {
    entry.watchers.delete(ref);
  };
}

/** The device's watchers, with the one loss handler that tells them all. */
function watch(device: GPUDevice): Watched {
  const known = watched.get(device);
  if (known) {
    return known;
  }
  const entry: Watched = { watchers: new Set(), lost: null };
  watched.set(device, entry);
  device.lost.then(info => {
    entry.lost = info;
    // forgotten first, so a renderer that asks again from its handler gets a new one
    if (current === device) {
      current = null;
      pending = null;
    }
    const watchers = [...entry.watchers];
    entry.watchers.clear();
    for (const ref of watchers) {
      ref.deref()?.(info);
    }
  });
  return entry;
}
