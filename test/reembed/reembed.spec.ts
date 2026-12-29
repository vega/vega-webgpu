import { test, type Page } from '@playwright/test';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = 'C:/Users/kalian.danzer/AppData/Local/Temp/claude/s/046474528512/scratchpad';
const OUT = process.env.REEMBED_OUT ?? join(ROOT, 'reembed-results');
const SPECS =
  process.env.REEMBED_SPECS?.split(',') ??
  readdirSync(join(ROOT, 'reembed/test/specs-valid'))
    .filter(f => f.endsWith('.vg.json'))
    .map(f => f.replace('.vg.json', ''));
const REPS = Number(process.env.REEMBED_REPS ?? 8);
const COUNT = Number(process.env.REEMBED_COUNT ?? 1);
const SIDES = (process.env.REEMBED_SIDES ?? 'main:webgpu,pr52:webgpu,pr52:canvas').split(',');
const TREND = Number(process.env.REEMBED_TREND ?? 0);
const DPR = process.env.RENDER_DPR ?? '1';
mkdirSync(OUT, { recursive: true });

async function open(page: Page, build: string, renderer: string, finalize = 'deneb') {
  await page.goto(`/side.html?build=${build}&renderer=${renderer}&finalize=${finalize}`);
  await page.waitForFunction(() => (window as unknown as { ready?: boolean }).ready === true, null, { timeout: 30_000 });
}

function watchErrors(page: Page) {
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(String(e).slice(0, 300)));
  page.on('console', m => {
    if (m.type() === 'error' || m.type() === 'warning') errors.push(`${m.type()}: ${m.text().slice(0, 300)}`);
  });
  return errors;
}

/**
 * The first build on a fresh page, then REPS rebuilds of the same spec, one page
 * per spec. The sides take turns per spec, so a busy machine hits them alike.
 */
test('rebuild', async ({ page }) => {
  test.setTimeout(0);
  const errors = watchErrors(page);
  const all: Record<string, Record<string, unknown>> = Object.fromEntries(SIDES.map(s => [s, {}]));
  for (const spec of SPECS) {
    for (const side of SIDES) {
      const [build, renderer] = side.split(':');
      const results = all[side];
      errors.length = 0;
      await open(page, build, renderer);
      const out = await Promise.race([
        page.evaluate(
          async ({ spec, reps, count }) => {
            const w = window as unknown as {
              api: { set(o: unknown): void; rebuild(): Promise<unknown> };
              gpuStats: unknown;
            };
            w.api.set({ spec, count });
            const runs = [];
            try {
              for (let i = 0; i <= reps; i++) runs.push(await w.api.rebuild());
            } catch (e) {
              return { runs, gpu: w.gpuStats, failed: String(e) };
            }
            return { runs, gpu: w.gpuStats };
          },
          { spec, reps: REPS, count: COUNT },
        ).catch(e => ({ failed: String(e).slice(0, 300) })),
        new Promise(res => setTimeout(() => res({ failed: 'timeout 60s' }), 60_000)),
      ]);
      results[spec] = { ...(out as object), errors: [...new Set(errors)].slice(0, 5) };
      const o = out as { runs?: { empty: number; ms: number }[]; failed?: string };
      const warm = (o.runs ?? []).slice(1);
      console.log(
        `${build}:${renderer} ${spec} cold ${o.runs?.[0]?.ms.toFixed(0)} ms/${o.runs?.[0]?.empty} | warm ms ${warm.map(r => r.ms.toFixed(0)).join(' ')} | empty ${warm.map(r => r.empty).join('')}${o.failed ? ' FAILED ' + o.failed : ''}`,
      );
    }
    for (const side of SIDES) {
      writeFileSync(join(OUT, `${side.replace(':', '-')}-n${COUNT}-dpr${DPR}.json`), JSON.stringify(all[side], null, 1));
    }
  }
});

/** Many rebuilds on one page: does a rebuild get slower, does memory grow, with and without the renderer's finalize. */
if (TREND > 0) {
  for (const build of ['main', 'pr52']) {
    for (const finalize of ['deneb', 'full']) {
      test(`trend ${build} ${finalize}`, async ({ page }) => {
        test.setTimeout(0);
        const errors = watchErrors(page);
        const results: Record<string, unknown> = {};
        for (const spec of SPECS) {
          errors.length = 0;
          await open(page, build, 'webgpu', finalize);
          const out = await page.evaluate(
            async ({ spec, reps, count }) => {
              const w = window as unknown as {
                api: { set(o: unknown): void; rebuild(): Promise<{ ms: number; empty: number }> };
                gpuStats: unknown;
                gc?: () => void;
              };
              w.api.set({ spec, count });
              const ms: number[] = [];
              const empty: number[] = [];
              const heap: number[] = [];
              const live: number[] = [];
              const liveNoGc: number[] = [];
              const mem = (w as unknown as { gpuMem: { created: number; destroyed: number; collected: number } }).gpuMem;
              const mb = (x: number) => Math.round(x / 1e5) / 10;
              for (let i = 0; i <= reps; i++) {
                const r = await w.api.rebuild();
                ms.push(+r.ms.toFixed(1));
                empty.push(r.empty);
                if (i % 10 === 0) {
                  // what a page holds before the collector runs, then after it
                  liveNoGc.push(mb(mem.created - mem.destroyed - mem.collected));
                  w.gc?.();
                  await new Promise(res => setTimeout(res, 100));
                  heap.push(mb((performance as unknown as { memory: { usedJSHeapSize: number } }).memory.usedJSHeapSize));
                  live.push(mb(mem.created - mem.destroyed - mem.collected));
                }
              }
              return { ms, empty, heapMB: heap, gpuLiveMB: live, gpuLiveBeforeGcMB: liveNoGc, gpu: w.gpuStats };
            },
            { spec, reps: TREND, count: COUNT },
          );
          results[spec] = { ...out, errors: [...new Set(errors)].slice(0, 5) };
          const q = (a: number[]) => {
            const b = [...a].sort((x, y) => x - y);
            return b[Math.floor(b.length / 2)].toFixed(0);
          };
          const n = out.ms.length;
          console.log(
            `trend ${build}:${finalize} ${spec} median ms first 10 ${q(out.ms.slice(1, 11))} last 10 ${q(out.ms.slice(n - 10))} | heap MB ${out.heapMB.join(' ')} | gpu live MB before gc ${out.gpuLiveBeforeGcMB.join(' ')} after gc ${out.gpuLiveMB.join(' ')} | ${JSON.stringify(out.gpu)}`,
          );
        }
        writeFileSync(join(OUT, `trend-${build}-${finalize}-n${COUNT}-dpr${DPR}.json`), JSON.stringify(results, null, 1));
      });
    }
  }
}
