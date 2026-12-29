import base from './playwright.config';

export default {
  ...base,
  use: {
    ...base.use,
    baseURL: 'http://127.0.0.1:8152',
    launchOptions: {
      ...base.use?.launchOptions,
      // timestamps without the 100 microsecond rounding
      args: [...(base.use?.launchOptions?.args ?? []), '--enable-webgpu-developer-features'],
    },
  },
  webServer: {
    ...base.webServer,
    command: 'npx http-server -p 8152 -c-1 --silent',
    port: 8152,
    reuseExistingServer: false,
  },
};
