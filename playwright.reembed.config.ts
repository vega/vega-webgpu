import base from './playwright.config';

const dir = 'C:/Users/kalian.danzer/AppData/Local/Temp/claude/s/046474528512/scratchpad/reembed';

export default {
  ...base,
  testDir: './test/reembed',
  reporter: [['list']],
  retries: 0,
  use: {
    ...base.use,
    baseURL: 'http://127.0.0.1:5579',
    launchOptions: {
      ...base.use?.launchOptions,
      args: [...(base.use?.launchOptions?.args ?? []), '--enable-precise-memory-info', '--js-flags=--expose-gc'],
    },
  },
  webServer: {
    command: `npx http-server "${dir}" -p 5579 -c-1 --silent`,
    port: 5579,
    reuseExistingServer: false,
  },
};
