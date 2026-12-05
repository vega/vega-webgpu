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
}

export const THRESHOLD: number;

export function pixelsOff(canvas: Uint8Array, webgpu: Uint8Array): number;

export function cutPlan(input: {
  width: number;
  height: number;
  dpr?: number;
  focus?: Box | null;
  weight?: ArrayLike<number> | null;
}): Plan;

export function makePicture(input: {
  canvas: Uint8Array;
  pr: Uint8Array;
  main?: Uint8Array | null;
  mainCanvas?: Uint8Array | null;
  dpr?: number;
  names?: { main?: string; pr?: string };
}): Promise<{
  png: Uint8Array;
  plan: Plan;
  size: { width: number; height: number };
  refMoved: boolean;
  off: { main: number | null; pr: number };
  changed: number | null;
}>;
