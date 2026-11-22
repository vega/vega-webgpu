import { TO_NDC, UNIT_QUAD, fragmentTail, uniformBlock } from './common.js';
import { GRADIENT_BLOCK } from './gradient.js';

/**
 * Paints an item through the coverage the fill atlas holds for it: one quad
 * over the item's box, each pixel taking its alpha from the winding the
 * coverage pass summed there.
 *
 * The rule is nonzero, which is the only one vega's canvas renderer fills
 * with: the winding is clamped at one whichever way round it runs. An item is
 * composited once, and two items that share an edge each bring their own
 * partial coverage to it, which is the seam canvas leaves there.
 *
 * Clamping a summed winding is exact while a pixel sees one sign of it and at
 * most one turn. Where two contours of an item cross or overlap inside a pixel
 * it is not: the part they share counts twice, and opposite windings cancel.
 * `sampled` is for the fills that cannot rule that out. It reads a page that
 * counts the winding at four sample points, one to a channel, and covers the
 * pixel by how many of them are inside.
 *
 * The box is in whole device pixels, so the quad covers every sample of every
 * pixel it touches and the coverage is read by whole texel at the pixel. An
 * item the atlas holds turned is read with its two axes swapped.
 */
function coverShader(blend: string, gradient: boolean, sampled: boolean): string {
  return `
${uniformBlock()}

${gradient ? GRADIENT_BLOCK : ''}

@group(${gradient ? 2 : 1}) @binding(0) var coverage: texture_2d<f32>;

${TO_NDC}

struct CoverInput {
  // the item's box as x, y, width and height, in logical pixels from the
  // canvas origin, and whole device pixels once scaled
  @location(0) box: vec4<f32>,
  // where the box starts, in device pixels on the canvas and in texels on the page
  @location(1) origin: vec4<f32>,
  @location(2) fill_color: vec4<f32>,
  // 1 where the page holds the box turned, with x down its rows
  @location(3) turned: f32,
}

struct VertexOutput {
  @builtin(position) pos: vec4<f32>,
  @location(0) @interpolate(flat) origin: vec4<f32>,
  @location(1) @interpolate(flat) fill: vec4<f32>,
  @location(2) @interpolate(flat) turned: f32,
}

@vertex
fn main_vertex(@builtin(vertex_index) vertexIndex: u32, in: CoverInput) -> VertexOutput {
    var corners = ${UNIT_QUAD};
    let p = in.box.xy + corners[vertexIndex] * in.box.zw;
    var out: VertexOutput;
    out.pos = vec4<f32>(toNdc(p, uniforms.resolution), 0.0, 1.0);
    out.origin = in.origin;
    out.fill = in.fill_color;
    out.turned = in.turned;
    return out;
}

fn covered(in: VertexOutput) -> f32 {
    let local = in.pos.xy - in.origin.xy;
    let texel = vec2<i32>(in.origin.zw + select(local, local.yx, in.turned > 0.5));
${
  sampled
    ? `    let inside = step(vec4<f32>(0.5), abs(textureLoad(coverage, texel, 0)));
    return (inside.x + inside.y + inside.z + inside.w) / 4.0;`
    : `    return min(abs(textureLoad(coverage, texel, 0).r), 1.0);`
}
}

fn fragmentColor(in: VertexOutput) -> vec4<f32> {
${
  gradient
    ? `    let sample = rampAt(in.pos.xy / dpi() + uniforms.offset);
    return vec4<f32>(sample.rgb, sample.a * in.fill.a * covered(in));`
    : `    return vec4<f32>(in.fill.rgb, in.fill.a * covered(in));`
}
}

${fragmentTail(blend)}
`;
}

/** A fill in the one colour its instance carries. `samples` as the variant reads a sampled page. */
export const fillCoverShader = (blend: string, variant?: string): string =>
  coverShader(blend, false, variant === 'samples');

/** The same from a gradient ramp, where the instance colour carries only the opacity. */
export const fillCoverGradientShader = (blend: string, variant?: string): string =>
  coverShader(blend, true, variant === 'samples');
