/** A case as the bot reads it out of a manifest. */
export interface Case {
  name: string;
  kind: 'spec' | 'fixture';
  file: string;
  width: number | null;
  height: number | null;
  diff: number | null;
  tile: number | null;
  mean: number | null;
  bias: number | null;
  flat: number | null;
  flatSample: number;
  quad: number | null;
  ink: number | null;
  skip?: true;
  budgets: Record<string, number | null>;
}

/** A run's cases by file, and the hash of each of its pngs by name. */
export interface Run {
  cases: Map<string, Case>;
  images: Record<string, string>;
}

export interface Row {
  before: Case;
  after: Case;
  canvasMoved: boolean;
  verdict: 'closer' | 'further' | 'mixed' | 'same';
  failed: boolean;
}

export interface Comparison {
  changed: Row[];
  canvasOnly: Row[];
  added: Case[];
  removed: Case[];
  common: number;
  canvasMoved: number;
  most: boolean;
}

export interface MainRun {
  sha: string;
  from: 'pages' | 'ci' | 'newest';
  wanted: string;
  url: string | null;
}

export interface CiRun {
  id: number;
  url: string;
  head: string;
  images?: { 1?: string; 2?: string };
}

export interface IssueComment {
  user?: { login?: string; type?: string };
  body?: string;
  created_at: string;
}

export const GALLERY: string;
export const RUNS: string;
export const COMMENT_MARK: string;
export function pictureMark(user: number | null | undefined): string;
export function limitMark(user: number | null | undefined): string;
export const PICTURES_PER_DAY: number;
export const PICTURE_SIZE: { w: number; h: number };
export const BOT_LOGIN: string;

export function hashOf(bytes: Uint8Array): string;
export function isName(s: unknown): boolean;
export function cleanCases(manifest: unknown): Map<string, Case>;
export function readRunDir(
  dir: string,
): (Run & { sha: string | null; dpr: number; png(name: string): Uint8Array }) | null;
export function verdict(before: Partial<Case>, after: Partial<Case>): Row['verdict'];
export function compareRuns(main: Run, pr: Run): Comparison;
export function nothingDiffers(cmp: Comparison): boolean;
export function caseLabel(c: Case, cases: Map<string, Case>): string;
export function findCase(cases: Map<string, Case>, name: string): Case | null;
export function nearCases(cases: Map<string, Case>, name: string): string[];
export function mainNote(main: MainRun, dpr?: number): string;
export function commentBody(input: {
  run: CiRun;
  main?: MainRun;
  cmp: Comparison | null;
  prCases?: Map<string, Case>;
  px?: Map<string, { before: number | null; after: number | null }>;
}): string;
export const THRESHOLD: number;

/** A `/picture` command that reads. */
export interface PictureCommand {
  name: string;
  dpr: number;
  threshold: number;
  quad: boolean;
  error?: never;
}

export function parsePicture(body: unknown): null | { error: string; name?: never } | PictureCommand;
export function pictureCommand(cmd: PictureCommand): string;
export const ROWS: number;
export const KEEP_DAYS: number;
export function trusted(comment: { author_association?: string } | null | undefined): boolean;
export function picturePath(pr: number, bytes: Uint8Array, now?: number): string;
export function pictureKept(path: string, now?: number): boolean;
export const BRANCH_BYTES: number;
export function keptPictures<T extends { path: string; size?: number }>(files: T[], size: number, now?: number): T[];
export function codeText(text: unknown): string;
export function pictureBudget(
  comments: IssueComment[],
  user: number | null | undefined,
  now?: number,
): { used: number; left: number; allowed: boolean; notify: boolean };
export function limitBody(): string;
