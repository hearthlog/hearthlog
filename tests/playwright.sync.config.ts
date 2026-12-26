import { defineConfig } from '@playwright/test';

// Exercise the regular OPFS and network paths in an isolated Chromium context.
// A separate Vite mode avoids the development credential and the session-only E2E build.
const port = 5189;
const baseURL = `http://127.0.0.1:${port}`;
export default defineConfig({
    testMatch: '**/*.sync.ts',
    workers: 1,
    timeout: 60_000,
    expect: { timeout: 15_000 },
    use: { baseURL, browserName: 'chromium', serviceWorkers: 'block' },
    webServer: {
        cwd: '../dev',
        command: `pnpm run dev:e2e --mode sync --host 127.0.0.1 --port ${port} --strictPort`,
        env: { VITE_E2E: '0', VITE_LEDGER_SERVICE_URL: '/api/ledger', VITE_LEDGER_ENABLE_REALTIME: 'true', VITE_LEDGER_AUTH_TOKEN: '' },
        url: baseURL,
    },
});
