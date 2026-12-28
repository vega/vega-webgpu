/** A box with the right and bottom edge exclusive. */
export interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** The part of a case the panels show, and the scale they show it at. */
export interface Plan {
  x: number;
  y: number;
  w: number;
  h: number;
  scale: number;
  cut: boolean;
  most: boolean;
  part: boolean;
}

export const THRESHOLD: number;

/** How many blocks are over the threshold, and the worst one. */
export interface BlockSummary {
  over: number;
  worst: number;
}

export function pixelsOff(canvas: Uint8Array, webgpu: Uint8Array): number;

export function cutPlan(input: {
  width: number;
  height: number;
  dpr?: number;
  focus?: Box | null;
  weight?: ArrayLike<number> | null;
  columns?: number;
}): Plan;

export function panelFit(columns: number): { w: number; h: number };

export function makePicture(input: {
  canvas: Uint8Array;
  pr: Uint8Array;
  main?: Uint8Array | null;
  mainCanvas?: Uint8Array | null;
  dpr?: number;
  names?: { main?: string; pr?: string };
  threshold?: number;
  quad?: boolean;
}): Promise<{
  png: Uint8Array;
  plan: Plan;
  size: { width: number; height: number };
  refMoved: boolean;
  off: { main: number | null; pr: number };
  blocks: null | { main: BlockSummary | null; pr: BlockSummary };
  changed: number | null;
}>;
