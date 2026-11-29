import { TO_NDC, UNIT_QUAD, fragmentTail, uniformBlock } from './common.js';
import { COVERAGE_AT } from './fillCoverage.js';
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
 * The page holds the area the edges sum to and the winding at four sample
 * points, and coverageAt picks between them, see shaders/fillCoverage.ts.
 * `samplesOnly` reads the samples alone, for a mark made of contours that
 * overlap everywhere, which a trail is. Near its outline a pixel can take
 * the edges of dozens of them without a sample seeing more than one, and the
 * summed area then covers it more than once over.
 *
 * The box is in whole device pixels, so the quad covers every sample of every
 * pixel it touches and the coverage is read by whole texel at the pixel. An
 * item the atlas holds turned is read with its two axes swapped.
 */
function coverShader(blend: string, gradient: boolean, samplesOnly: boolean): string {
  return `
${uniformBlock()}

${gradient ? GRADIENT_BLOCK : ''}

@group(${gradient ? 2 : 1}) @binding(0) var coverage: texture_2d<f32>;
@group(${gradient ? 2 : 1}) @binding(1) var coverageSamples: texture_2d<f32>;

${COVERAGE_AT}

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
  samplesOnly
    ? `    let inside = step(vec4<f32>(0.5), abs(textureLoad(coverageSamples, texel, 0)));
    return dot(inside, vec4<f32>(0.25));`
    : `    return coverageAt(textureLoad(coverage, texel, 0).r, textureLoad(coverageSamples, texel, 0));`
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

/** A fill in the one colour its instance carries. `samples` as the variant reads the samples alone. */
export const fillCoverShader = (blend: string, variant?: string): string =>
  coverShader(blend, false, variant === 'samples');

/** The same from a gradient ramp, where the instance colour carries only the opacity. */
export const fillCoverGradientShader = (blend: string, variant?: string): string =>
  coverShader(blend, true, variant === 'samples');
