# GPU fills, a guided tour

Branch `perf/fill-speedups` (cc90b4e), local only. The links open in the worktree `gpu-fills-74c683`.

## The idea

**Before (main):** a filled path, arc, area, shape or trail is traced into polyline contours on the CPU and triangulated with tess2 (`triangulate-contours`, nonzero). The triangles go into the frame's 4x MSAA target, and the edge antialiasing comes from MSAA: 4 samples, so 5 levels of coverage per pixel.

**Now:** the CPU only hands over the edges of the contours. A pass ahead of the frame draws each edge as a quad into a texture, the fill atlas, and adds up per pixel the signed area left of that edge. Summed over a closed contour this is exactly the part of the pixel the shape covers, which is what canvas fills with. The frame then draws one quad per item that reads its box in the atlas and uses that value as alpha.

Summed area is only right while a pixel sees one direction of winding at most once. Where contours cross or overlap it is not, so the same pass also counts the winding at 4 sample points, and the cover shader switches to those in exactly the pixels where it matters.

Still triangulated: symbols with a path of their own, and clip paths.

## Stops, in reading order

### 1. Where a mark hands over its fill

[itemShape.ts:111](C:/Users/kalian.danzer/worktrees/vega-webgpu/gpu-fills-74c683/src/marks/itemShape.ts#L111) is used by path, arc and area. Instead of `vertexData(geometry.fillTriangles, ...)` (the main version: [itemShape.ts on main](https://github.com/vega/vega-webgpu/blob/c70aee4/src/marks/itemShape.ts#L116-L135)), an item now becomes a `Fill`: a shape, where it sits, and a colour. Solid fills still batch in paint order through `DrawRun`, and gradients flush and go alone.

The others are [oneShape.ts:73](C:/Users/kalian.danzer/worktrees/vega-webgpu/gpu-fills-74c683/src/marks/oneShape.ts#L73) (area, trail, one shape per mark) and [shape.ts:179](C:/Users/kalian.danzer/worktrees/vega-webgpu/gpu-fills-74c683/src/marks/shape.ts#L179) and [shape.ts:263](C:/Users/kalian.danzer/worktrees/vega-webgpu/gpu-fills-74c683/src/marks/shape.ts#L263) (the shape mark, maps).

### 2. What a fill is drawn from

In [fillShape.ts:13](C:/Users/kalian.danzer/worktrees/vega-webgpu/gpu-fills-74c683/src/path/fillShape.ts#L13), a `FillShape` is a `Float64Array` of edges, its bounds and a `turned` flag.

- [fillShape.ts:36](C:/Users/kalian.danzer/worktrees/vega-webgpu/gpu-fills-74c683/src/path/fillShape.ts#L36): kept in a WeakMap beside the traced path, so an unchanged item hands back the same array. The atlas relies on that identity (stop 5).
- [fillShape.ts:82](C:/Users/kalian.danzer/worktrees/vega-webgpu/gpu-fills-74c683/src/path/fillShape.ts#L82) `edgesOf`: closes open contours the way a fill does and skips non-finite points like canvas does. It writes into scratch first and copies out once.
- [fillShape.ts:155](C:/Users/kalian.danzer/worktrees/vega-webgpu/gpu-fills-74c683/src/path/fillShape.ts#L155) `cheaperTurned`: whether the shape goes onto the page rotated 90°. An edge costs its height times its distance from the box's left side, so a wave with thousands of tall edges is much cheaper turned.

The `Float64Array` matters because zoomed maps have coordinates in the millions.

### 3. Tracing without strings

In [contourSink.ts:30](C:/Users/kalian.danzer/worktrees/vega-webgpu/gpu-fills-74c683/src/path/contourSink.ts#L30), `ContourSink` stands in for a canvas context. vega's path renderer and d3 geo generators draw straight into it, so a map is no longer written out as an SVG string and parsed back. See [shape.ts:522](C:/Users/kalian.danzer/worktrees/vega-webgpu/gpu-fills-74c683/src/marks/shape.ts#L522) `tracedShape`. Straight runs keep their exact corners, where the old flattener turned every lineTo into a cubic.

### 4. Queueing the fills of a run

[fill.ts:40](C:/Users/kalian.danzer/worktrees/vega-webgpu/gpu-fills-74c683/src/marks/fill.ts#L40) `enqueueFills` is the whole loop:

- `atlas.add` gives each item a box on a page and hands its edges to the coverage pass.
- `atlas.writeCover` writes one instance row (13 floats) for the frame draw.
- `flush` runs whenever the page or batch changes. It is one instanced draw of 6 vertices times `count`, reading that page's bind group.

### 5. The fill atlas

[fillAtlas.ts](C:/Users/kalian.danzer/worktrees/vega-webgpu/gpu-fills-74c683/src/util/fillAtlas.ts) is the biggest piece.

- [fillAtlas.ts:17-28](C:/Users/kalian.danzer/worktrees/vega-webgpu/gpu-fills-74c683/src/util/fillAtlas.ts#L17): a page is at least 1024 and at least the canvas, with at most 8 pages per batch. FAR is the float32 safety margin.
- [fillAtlas.ts:247](C:/Users/kalian.danzer/worktrees/vega-webgpu/gpu-fills-74c683/src/util/fillAtlas.ts#L247) `begin`: a size change releases everything. A page nothing was placed on last frame is released.
- [fillAtlas.ts:285](C:/Users/kalian.danzer/worktrees/vega-webgpu/gpu-fills-74c683/src/util/fillAtlas.ts#L285) `add`: the box in device pixels, cut to the clip (`clampClip` from #57), decides turned or upright, finds a place, then either reuses or writes the edges.
- [fillAtlas.ts:153](C:/Users/kalian.danzer/worktrees/vega-webgpu/gpu-fills-74c683/src/util/fillAtlas.ts#L153) `reuse` / [:170](C:/Users/kalian.danzer/worktrees/vega-webgpu/gpu-fills-74c683/src/util/fillAtlas.ts#L170) `record`: if the k-th placement on a page is the same array at the same values as last frame, its edges are already in the buffer and are stepped over. A page with nothing dirty is neither uploaded nor drawn, see [:433](C:/Users/kalian.danzer/worktrees/vega-webgpu/gpu-fills-74c683/src/util/fillAtlas.ts#L433). This is why a settled re-render costs almost nothing.
- [fillAtlas.ts:121](C:/Users/kalian.danzer/worktrees/vega-webgpu/gpu-fills-74c683/src/util/fillAtlas.ts#L121) `fit`: shelf packing, with heights in classes of 1.5x ([:31](C:/Users/kalian.danzer/worktrees/vega-webgpu/gpu-fills-74c683/src/util/fillAtlas.ts#L31)) and one last odd-sized row at the bottom.
- [fillAtlas.ts:509](C:/Users/kalian.danzer/worktrees/vega-webgpu/gpu-fills-74c683/src/util/fillAtlas.ts#L509) `place`: when 8 pages are full, the batch counter goes up and packing restarts on page 0. A later batch is drawn by a pass in the middle of the frame (stop 8).
- [fillAtlas.ts:423](C:/Users/kalian.danzer/worktrees/vega-webgpu/gpu-fills-74c683/src/util/fillAtlas.ts#L423) `encode`: one render pass per page, clearing both targets and drawing all edge quads.
- [fillAtlas.ts:615](C:/Users/kalian.danzer/worktrees/vega-webgpu/gpu-fills-74c683/src/util/fillAtlas.ts#L615) `writeEdges` and [:663](C:/Users/kalian.danzer/worktrees/vega-webgpu/gpu-fills-74c683/src/util/fillAtlas.ts#L663) `writeCutEdge`: when a clip cuts an item, edges above, below or left of its box are dropped, since they cannot change anything inside it. Edges far outside are cut on the CPU in doubles before they become float32.

### 6. The coverage shader, the core of it

[fillCoverage.ts:3-41](C:/Users/kalian.danzer/worktrees/vega-webgpu/gpu-fills-74c683/src/shaders/fillCoverage.ts#L3) is the theory in prose. It is worth reading in full.

- Vertex [fillCoverage.ts:66](C:/Users/kalian.danzer/worktrees/vega-webgpu/gpu-fills-74c683/src/shaders/fillCoverage.ts#L66): the quad runs from the left side of the item's box to the edge, over the rows the edge spans. y is snapped to 1/256 px, so the 16-bit float sums cancel to exactly 0 outside the shape.
- Fragment [fillCoverage.ts:127](C:/Users/kalian.danzer/worktrees/vega-webgpu/gpu-fills-74c683/src/shaders/fillCoverage.ts#L127) writes:
  - `area.x`: winding × height in this row × the part of the pixel left of the edge (`leftOf`, the integral at [:95](C:/Users/kalian.danzer/worktrees/vega-webgpu/gpu-fills-74c683/src/shaders/fillCoverage.ts#L95))
  - `area.y`: 1 if the edge actually passes through this pixel
  - `samples`: the winding at 4 sample points, the same pattern 4x MSAA uses
- Level edges ([:143](C:/Users/kalian.danzer/worktrees/vega-webgpu/gpu-fills-74c683/src/shaders/fillCoverage.ts#L143)) change no winding, but still mark their pixels as "edge passes through". That matters for turned shapes.
- The pipeline adds instead of overwriting, with `SUM` blend into `rg16float` and `rgba16float`: [util.ts:452](C:/Users/kalian.danzer/worktrees/vega-webgpu/gpu-fills-74c683/src/marks/util.ts#L452) and [util.ts:740](C:/Users/kalian.danzer/worktrees/vega-webgpu/gpu-fills-74c683/src/marks/util.ts#L740).

### 7. Area or samples

[fillCoverage.ts:185](C:/Users/kalian.danzer/worktrees/vega-webgpu/gpu-fills-74c683/src/shaders/fillCoverage.ts#L185) `coverageAt` uses the exact area, unless the samples show winding of 2 or more or both signs. In that case it counts inside samples in quarter steps. [fillCoverage.ts:203](C:/Users/kalian.danzer/worktrees/vega-webgpu/gpu-fills-74c683/src/shaders/fillCoverage.ts#L203) `coverageRead` only loads the samples where an edge passes through (cc90b4e). Everywhere else the area is already exact.

### 8. The cover pass and the frame wiring

- [fillCover.ts:26](C:/Users/kalian.danzer/worktrees/vega-webgpu/gpu-fills-74c683/src/shaders/fillCover.ts#L26): one quad per item over its box, with a texel read, the axes swapped if turned, and a gradient ramp if needed. `samplesOnly` is for the trail, whose contours overlap everywhere.
- [WebGPURenderer.ts:509](C:/Users/kalian.danzer/worktrees/vega-webgpu/gpu-fills-74c683/src/WebGPURenderer.ts#L509): `beginFills` at frame start.
- [WebGPURenderer.ts:584](C:/Users/kalian.danzer/worktrees/vega-webgpu/gpu-fills-74c683/src/WebGPURenderer.ts#L584): the first batch's coverage passes are encoded before the frame pass, and they also take the GPU timestamp.
- [renderQueue.ts:128](C:/Users/kalian.danzer/worktrees/vega-webgpu/gpu-fills-74c683/src/util/renderQueue.ts#L128) `enqueuePasses`: a later batch's refill sits between two draws of the frame.

### 9. Tests

- [fills.spec.ts](C:/Users/kalian.danzer/worktrees/vega-webgpu/gpu-fills-74c683/test/render/fills.spec.ts): the atlas itself (pages, reuse, batches)
- new scenes in [test/render/scenes](C:/Users/kalian.danzer/worktrees/vega-webgpu/gpu-fills-74c683/test/render/scenes): `fill-winding`, `fill-crossing`, `fill-clipped`, `fill-atlas-pages`, `area-swing`, `area-swing-wide`, `trail-dense`, `shape-stroke-order`

## Worth a second look

- **Memory:** one page is 12 bytes per pixel (`rg16float` plus `rgba16float`), and it is never smaller than the canvas. At 1800x1170 that is about 25 MB a page, and a frame may use up to 8. A page with nothing on it last frame is freed again.
- **f16 precision:** sums are exact below 8 and step by 1/128 above. The comment at [fillCoverage.ts:16](C:/Users/kalian.danzer/worktrees/vega-webgpu/gpu-fills-74c683/src/shaders/fillCoverage.ts#L16) argues why that is enough.
- **Crossing smaller than the sample spacing:** this keeps the summed area and can be slightly off ([fillCoverage.ts:182](C:/Users/kalian.danzer/worktrees/vega-webgpu/gpu-fills-74c683/src/shaders/fillCoverage.ts#L182)).
- **The throw in `place`** ([fillAtlas.ts:512](C:/Users/kalian.danzer/worktrees/vega-webgpu/gpu-fills-74c683/src/util/fillAtlas.ts#L512)) should be unreachable, because a page is at least the canvas, a box is cut to the canvas, and `turned` is checked against the page size at [:329](C:/Users/kalian.danzer/worktrees/vega-webgpu/gpu-fills-74c683/src/util/fillAtlas.ts#L329).
