import { test } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const OUT = process.env.REEMBED_OUT ?? 'C:/Users/kalian.danzer/AppData/Local/Temp/claude/s/046474528512/scratchpad/reembed-results';
const SPECS = (process.env.PROFILE_SPECS ?? 'jobs').split(',');
const BUILDS = (process.env.PROFILE_BUILDS ?? 'main,pr52').split(',');
const REPS = Number(process.env.PROFILE_REPS ?? 10);
mkdirSync(OUT, { recursive: true });

interface Node {
  id: number;
  callFrame: { functionName: string; url: string; lineNumber: number };
  children?: number[];
}

/** Functions whose time includes what they call, counted once per stack. */
const WATCH = [
  'drawGlyph',
  'glyphMetrics',
  'getSlot',
  'labelOf',
  'flush',
  'uploadImage',
  'measureText',
  'fillText',
  'copyExternalImageToTexture',
  'enqueueFills',
  'triangulate',
  'earcut',
  'render',
  'renderAsync',
  'runAsync',
  'evaluate',
  'parse',
  'requestDevice',
  'createRenderPipeline',
  'createShaderModule',
  'createBindGroup',
  'createBuffer',
  'writeBuffer',
  'submit',
];

for (const build of BUILDS) {
  for (const spec of SPECS) {
    test(`profile ${build} ${spec}`, async ({ page }) => {
      test.setTimeout(0);
      await page.goto(`/side.html?build=${build}&renderer=webgpu`);
      await page.waitForFunction(() => (window as unknown as { ready?: boolean }).ready === true);
      const rebuild = (n: number) =>
        page.evaluate(
          async ({ spec, n }) => {
            const w = window as unknown as { api: { set(o: unknown): void; rebuild(): Promise<{ ms: number; ran: number; empty: number }> } };
            w.api.set({ spec, count: 1 });
            const out = [];
            for (let i = 0; i < n; i++) out.push(await w.api.rebuild());
            return out;
          },
          { spec, n },
        );
      await rebuild(3);
      const cdp = await page.context().newCDPSession(page);
      await cdp.send('Profiler.enable');
      await cdp.send('Profiler.setSamplingInterval', { interval: 100 });
      await cdp.send('Profiler.start');
      const runs = await rebuild(REPS);
      const { profile } = (await cdp.send('Profiler.stop')) as {
        profile: { nodes: Node[]; samples: number[]; timeDeltas: number[]; startTime: number; endTime: number };
      };

      const byId = new Map(profile.nodes.map(n => [n.id, n]));
      const selfUs = new Map<number, number>();
      profile.samples.forEach((id, i) => selfUs.set(id, (selfUs.get(id) ?? 0) + (profile.timeDeltas[i + 1] ?? 0)));
      const file = (url: string) => (url ? url.split('/').pop()! : '(native)');
      const self = new Map<string, number>();
      const byFile = new Map<string, number>();
      const incl = new Map<string, number>();
      const total = (id: number): number => {
        const n = byId.get(id)!;
        return (selfUs.get(id) ?? 0) + (n.children ?? []).reduce((a, c) => a + total(c), 0);
      };
      const walk = (id: number, onStack: Set<string>) => {
        const n = byId.get(id)!;
        const name = n.callFrame.functionName || '(anonymous)';
        const key = `${name} ${file(n.callFrame.url)}:${n.callFrame.lineNumber + 1}`;
        const us = selfUs.get(id) ?? 0;
        self.set(key, (self.get(key) ?? 0) + us);
        const f = name.startsWith('(') ? name : file(n.callFrame.url);
        byFile.set(f, (byFile.get(f) ?? 0) + us);
        let added = false;
        if (WATCH.includes(name) && !onStack.has(name)) {
          incl.set(name, (incl.get(name) ?? 0) + total(id));
          onStack.add(name);
          added = true;
        }
        for (const c of n.children ?? []) walk(c, onStack);
        if (added) onStack.delete(name);
      };
      walk(profile.nodes[0].id, new Set());
      const ms = (m: Map<string, number>) =>
        [...m.entries()]
          .sort((a, b) => b[1] - a[1])
          .map(([k, v]) => [k, +(v / 1000 / REPS).toFixed(2)] as const);
      const result = {
        build,
        spec,
        reps: REPS,
        perRebuild: {
          ms: runs.map(r => +r.ms.toFixed(1)),
          ran: runs.map(r => +r.ran.toFixed(1)),
          empty: runs.map(r => r.empty),
        },
        msPerRebuildByFile: ms(byFile).slice(0, 12),
        msPerRebuildInclusive: ms(incl),
        msPerRebuildSelfTop: ms(self).slice(0, 30),
      };
      writeFileSync(join(OUT, `profile-${build}-${spec}.json`), JSON.stringify(result, null, 1));
      console.log(`PROFILE ${build} ${spec} ms ${result.perRebuild.ms.join(' ')}`);
      console.log(`  by file ${JSON.stringify(result.msPerRebuildByFile)}`);
      console.log(`  inclusive ${JSON.stringify(result.msPerRebuildInclusive)}`);
      console.log(`  self top ${JSON.stringify(result.msPerRebuildSelfTop.slice(0, 15))}`);
    });
  }
}
