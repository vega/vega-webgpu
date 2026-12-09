import { uploadBuffer } from './bufferManager.js';

/**
 * Copies row `i` of `rows` over row `slots[i]` of `target`. Both counts come
 * from the bindings, which are sized to the data, since the frame pool hands
 * out buffers up to a quarter larger.
 */
const SCATTER_SOURCE = /* wgsl */ `
@group(0) @binding(0) var<storage, read_write> held: array<u32>;
@group(0) @binding(1) var<storage, read> rows: array<u32>;
@group(0) @binding(2) var<storage, read> slots: array<u32>;

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let count = arrayLength(&slots);
  if (id.x >= count) {
    return;
  }
  let stride = arrayLength(&rows) / count;
  let src = id.x * stride;
  let dst = slots[id.x] * stride;
  for (var j = 0u; j < stride; j++) {
    held[dst + j] = rows[src + j];
  }
}
`;

const WORKGROUP = 64;
const pipelines = new WeakMap<GPUDevice, GPUComputePipeline>();

function pipelineFor(device: GPUDevice): GPUComputePipeline {
  let pipeline = pipelines.get(device);
  if (!pipeline) {
    pipeline = device.createComputePipeline({
      label: 'Scatter Rows',
      layout: 'auto',
      compute: {
        module: device.createShaderModule({ label: 'Scatter Rows', code: SCATTER_SOURCE }),
        entryPoint: 'main',
      },
    });
    pipelines.set(device, pipeline);
  }
  return pipeline;
}

/** Rows one dispatch can take, within the device's workgroup count. */
export function maxScatterRows(device: GPUDevice): number {
  return device.limits.maxComputeWorkgroupsPerDimension * WORKGROUP;
}

/**
 * Writes `rows` into the rows of a held buffer that `slots` names, on the GPU.
 *
 * The rows a change touches are scattered over the whole buffer, a brush
 * recolours points all through a mark, so one writeBuffer over their span
 * costs as much as writing all of it. Uploading the rows with their slots and
 * copying them into place on the GPU costs what changed.
 *
 * Submitted at once rather than with the frame, so the held buffer has the rows
 * whether or not that frame gets as far as its own submit. The queue runs it
 * after the frame before, which drew from the buffer, and before this one.
 */
export function scatterRows(device: GPUDevice, target: GPUBuffer, slots: Uint32Array, rows: Float32Array): void {
  const usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
  const pipeline = pipelineFor(device);
  const group = device.createBindGroup({
    label: 'Scatter Rows',
    layout: pipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: target } },
      { binding: 1, resource: { buffer: uploadBuffer(device, 'Scatter Rows', rows, usage), size: rows.byteLength } },
      { binding: 2, resource: { buffer: uploadBuffer(device, 'Scatter Slots', slots, usage), size: slots.byteLength } },
    ],
  });
  const encoder = device.createCommandEncoder({ label: 'Scatter Rows' });
  const pass = encoder.beginComputePass({ label: 'Scatter Rows' });
  pass.setPipeline(pipeline);
  pass.setBindGroup(0, group);
  pass.dispatchWorkgroups(Math.ceil(slots.length / WORKGROUP));
  pass.end();
  device.queue.submit([encoder.finish()]);
}
