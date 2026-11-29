import { UNIT_QUAD } from './common.js';

/**
 * Signed area coverage of one contour edge, added into a page of the fill
 * atlas.
 *
 * A fill is the winding number of its contours, and the winding at a point is
 * the sum over the edges crossing the ray from it to the right, each counted
 * by the way it runs. So an edge adds to every pixel on its left, over the
 * rows it spans: the quad runs from the left side of the item's box to the
 * edge, and the fragment stage gives each pixel the part of it that is left of
 * the edge, times the height of the edge inside the row. Summed over a closed
 * contour that is the area of the pixel the shape covers, which is what canvas
 * fills with, where a triangulated fill had four samples to count.
 *
 * The target holds 16 bit floats, which add exactly only on a coarse grid. A
 * pixel far left of the edges on its row takes plus and minus the height of
 * each one, and outside the shape those have to cancel to exactly nothing, so
 * y is snapped to 1/256 of a pixel before anything is measured against it. A
 * height is then a multiple of 1/256, and so is a sum of them, for as long as
 * it stays under 8. Past that a 16 bit float steps by 1/128.
 *
 * Summed area is the nonzero fill only while a pixel sees one sign of winding
 * and no more than one turn of it. Two contours that each cover part of a
 * pixel count the part they share twice, and two wound opposite ways cancel
 * there: an area whose upper and lower lines cross came out with a clear line
 * down every vertical edge where they did. So the same pass also counts the
 * winding at four sample points, one to a channel of a second target, and
 * the cover reads that where the samples show what the sum cannot hold. A
 * 16 bit float counts exactly to 2048 and stays there, which is still inside.
 *
 * Winding can only change inside a pixel the contour passes through, and
 * everywhere else the summed area is the winding itself and exact. So the
 * area target also counts the edges that pass through each pixel, and the
 * cover reads the samples only where that count is not zero, which is the
 * outline of a fill rather than all of it.
 *
 * The rows an edge spans are the page's rows. An item whose edges run mostly
 * up and down is put on the page turned, so its tall edges lie along the rows
 * and their quads stay short. See FillShape.
 */
export const fillCoverageShader = (): string => `
struct Page {
  size: vec2<f32>,
}

@group(0) @binding(0) var<uniform> page: Page;

struct EdgeInput {
  // both ends, in texels of the page
  @location(0) edge: vec4<f32>,
  // the item's box on the page, as left, top, right and bottom
  @location(1) box: vec4<f32>,
}

struct VertexOutput {
  @builtin(position) pos: vec4<f32>,
  @location(0) @interpolate(flat) edge: vec4<f32>,
}

fn snapRow(y: f32) -> f32 {
    return round(y * 256.0) / 256.0;
}

@vertex
fn main_vertex(@builtin(vertex_index) vertexIndex: u32, in: EdgeInput) -> VertexOutput {
    var corners = ${UNIT_QUAD};
    let corner = corners[vertexIndex];
    let y0 = snapRow(in.edge.y);
    let y1 = snapRow(in.edge.w);
    let top = max(floor(min(y0, y1)), in.box.y);
    let bottom = max(min(ceil(max(y0, y1)), in.box.w), top);
    let left = in.box.x;
    let right = max(min(ceil(max(in.edge.x, in.edge.z)), in.box.z), left);
    let p = vec2<f32>(mix(left, right, corner.x), mix(top, bottom, corner.y));
    var out: VertexOutput;
    out.pos = vec4<f32>(p.x / page.size.x * 2.0 - 1.0, 1.0 - p.y / page.size.y * 2.0, 0.0, 1.0);
    out.edge = vec4<f32>(in.edge.x, y0, in.edge.z, y1);
    return out;
}

// the integral of clamp(t, 0, 1) from minus infinity to t
fn clampedIntegral(t: f32) -> f32 {
    if t <= 0.0 {
        return 0.0;
    }
    if t >= 1.0 {
        return t - 0.5;
    }
    return 0.5 * t * t;
}

// How much of a pixel is left of an edge that crosses it from lo to hi, both
// measured from the pixel's left side: the mean of clamp(t, 0, 1) between them.
fn leftOf(lo: f32, hi: f32) -> f32 {
    // exactly one, so that a pixel clear of the edge takes its whole height
    if lo >= 1.0 {
        return 1.0;
    }
    if hi <= 0.0 {
        return 0.0;
    }
    let width = hi - lo;
    if width < 1e-4 {
        return clamp(0.5 * (lo + hi), 0.0, 1.0);
    }
    return (clampedIntegral(hi) - clampedIntegral(lo)) / width;
}

// 1 where a sample point of the pixel is level with the edge and left of it
fn sampleLeftOf(a: vec2<f32>, b: vec2<f32>, slope: f32, point: vec2<f32>) -> f32 {
    if point.y < a.y || point.y >= b.y {
        return 0.0;
    }
    return select(0.0, 1.0, point.x < a.x + slope * (point.y - a.y));
}

struct Coverage {
    // the signed area of the pixel left of the edge, in the row it spans, and
    // whether the edge passes through the pixel
    @location(0) area: vec4<f32>,
    // the winding the edge adds at each of four sample points
    @location(1) samples: vec4<f32>,
}

@fragment
fn main_fragment(in: VertexOutput) -> Coverage {
    let pixel = floor(in.pos.xy);
    var a = in.edge.xy;
    var b = in.edge.zw;
    var winding = 1.0;
    if a.y > b.y {
        let swap = a;
        a = b;
        b = swap;
        winding = -1.0;
    }
    let ya = max(a.y, pixel.y);
    let yb = min(b.y, pixel.y + 1.0);
    let height = yb - ya;
    // a sample point is level with the edge only where some of it is in the row
    if height <= 0.0 {
        // A level edge changes no winding, but it still passes through the
        // pixels of its row, and those are not one winding throughout. A
        // shape the atlas holds turned has its upright edges level.
        let level = a.y == b.y && a.y >= pixel.y && a.y < pixel.y + 1.0;
        if !level || max(a.x, b.x) <= pixel.x || min(a.x, b.x) >= pixel.x + 1.0 {
            discard;
        }
        var out: Coverage;
        out.area = vec4<f32>(0.0, 1.0, 0.0, 0.0);
        out.samples = vec4<f32>(0.0);
        return out;
    }
    let slope = (b.x - a.x) / (b.y - a.y);
    let xa = a.x + slope * (ya - a.y) - pixel.x;
    let xb = a.x + slope * (yb - a.y) - pixel.x;
    var out: Coverage;
    let lo = min(xa, xb);
    let hi = max(xa, xb);
    out.area = vec4<f32>(winding * height * leftOf(lo, hi), select(0.0, 1.0, lo < 1.0 && hi > 0.0), 0.0, 0.0);
    // eighths of a pixel, the pattern four sample antialiasing uses
    out.samples = winding * vec4<f32>(
        sampleLeftOf(a, b, slope, pixel + vec2<f32>(0.375, 0.125)),
        sampleLeftOf(a, b, slope, pixel + vec2<f32>(0.875, 0.375)),
        sampleLeftOf(a, b, slope, pixel + vec2<f32>(0.125, 0.625)),
        sampleLeftOf(a, b, slope, pixel + vec2<f32>(0.625, 0.875)),
    );
    return out;
}
`;

/**
 * How much of a pixel a fill covers, from what the coverage pass keeps for it:
 * the area its edges sum to, and the winding at four sample points. Only for a
 * pixel an edge passes through, see COVERAGE_READ.
 *
 * The area is exact and is what canvas fills with, as long as the pixel sees
 * one sign of winding and at most one turn. A sample wound more than once, or
 * samples wound both ways, say it does not, and there the samples are what is
 * right: each one inside or outside whatever overlaps there, in quarter steps.
 * A crossing small enough to miss every sample keeps the area, which is off by
 * less than the sample spacing would show.
 */
export const COVERAGE_AT = `fn coverageAt(area: f32, samples: vec4<f32>) -> f32 {
    let most = max(max(samples.x, samples.y), max(samples.z, samples.w));
    let least = min(min(samples.x, samples.y), min(samples.z, samples.w));
    if most > 1.5 || least < -1.5 || (most > 0.5 && least < -0.5) {
        let inside = step(vec4<f32>(0.5), abs(samples));
        return dot(inside, vec4<f32>(0.25));
    }
    return min(abs(area), 1.0);
}`;

/**
 * Reads a fill's coverage off a page. `coverage` and `coverageSamples` are
 * the two textures of the page, and `texel` where the pixel is on it. The
 * samples are read only where an edge passes through the pixel, since
 * everywhere else the area is exact and they are four times its size.
 */
export const COVERAGE_READ = `${COVERAGE_AT}

fn coverageRead(texel: vec2<i32>) -> f32 {
    let area = textureLoad(coverage, texel, 0).rg;
    if area.y < 0.5 {
        return min(abs(area.x), 1.0);
    }
    return coverageAt(area.x, textureLoad(coverageSamples, texel, 0));
}`;
