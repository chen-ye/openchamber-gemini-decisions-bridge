import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import {
  OPENCHAMBER_SDK_API_VERSION,
  OPENCHAMBER_SDK_CHANNEL,
  type HostTheme,
} from '@openchamber/sdk';
import { GUEST_UI_LOOK_CSS } from '@openchamber/sdk/ui';
import { clearAuthCacheForTests } from '../service/auth.ts';
import { createBridgeServers, type RunningBridgeServers } from '../service/server.ts';

const EXTENSION_ROOT = path.resolve(import.meta.dir, '..');
const SCREENSHOT_DIR = '/tmp/opencode';

const DARK_THEME: HostTheme = {
  mode: 'dark',
  tokens: {
    background: '#16181d',
    elevated: '#1e2128',
    elevatedForeground: '#ebedf2',
    mutedSurface: '#121418',
    foreground: '#e6e9ef',
    muted: '#8f96a6',
    subtle: '#687082',
    border: 'rgba(255, 255, 255, 0.11)',
    hover: 'rgba(255, 255, 255, 0.06)',
    active: 'rgba(255, 255, 255, 0.1)',
    selection: 'rgba(91, 145, 255, 0.2)',
    selectionForeground: '#f0f4ff',
    focus: '#5b91ff',
    primary: '#5b91ff',
    primaryForeground: '#ffffff',
    primaryText: '#7aa7ff',
    success: '#2fb375',
    successText: '#56d196',
    warning: '#e59934',
    warningText: '#f2b35c',
    error: '#e55353',
    errorText: '#f47c7c',
    info: '#4c9aff',
    infoText: '#7ab6ff',
    font: 'Inter, system-ui, -apple-system, sans-serif',
    mono: 'JetBrains Mono, ui-monospace, SFMono-Regular, monospace',
    radius: '8px',
  },
};

const LIGHT_THEME: HostTheme = {
  mode: 'light',
  tokens: {
    background: '#f5f6f8',
    elevated: '#ffffff',
    elevatedForeground: '#181a1f',
    mutedSurface: '#eceef2',
    foreground: '#1c1f26',
    muted: '#636b78',
    subtle: '#858d9c',
    border: 'rgba(15, 23, 42, 0.12)',
    hover: 'rgba(15, 23, 42, 0.05)',
    active: 'rgba(15, 23, 42, 0.09)',
    selection: 'rgba(37, 99, 235, 0.14)',
    selectionForeground: '#1e3a8a',
    focus: '#2563eb',
    primary: '#2563eb',
    primaryForeground: '#ffffff',
    primaryText: '#1d4ed8',
    success: '#16a34a',
    successText: '#15803d',
    warning: '#d97706',
    warningText: '#b45309',
    error: '#dc2626',
    errorText: '#b91c1c',
    info: '#2563eb',
    infoText: '#1d4ed8',
    font: 'Inter, system-ui, -apple-system, sans-serif',
    mono: 'JetBrains Mono, ui-monospace, SFMono-Regular, monospace',
    radius: '8px',
  },
};

function listenEphemeral(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve((server.address() as AddressInfo).port);
    });
  });
}

function buildHostHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Gemini Decisions Host Harness</title>
  <style>
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      width: 100%;
      height: 100%;
      background: #16181d;
    }
    iframe {
      width: 100%;
      height: 100%;
      border: 0;
      display: block;
    }
  </style>
</head>
<body>
  <iframe id="panel-frame" sandbox="allow-scripts" src="/guest/panel/index.html"></iframe>
  <script>
    const CHANNEL = ${JSON.stringify(OPENCHAMBER_SDK_CHANNEL)};
    const VERSION = ${JSON.stringify(OPENCHAMBER_SDK_API_VERSION)};
    const frame = document.getElementById('panel-frame');
    let currentTheme = ${JSON.stringify(DARK_THEME)};
    window.__hostRecorded = { toasts: [], clipboard: [] };

    const post = (msg) => {
      if (frame.contentWindow) {
        frame.contentWindow.postMessage({ channel: CHANNEL, v: VERSION, ...msg }, '*');
      }
    };

    const makeReady = () => ({
      theme: currentTheme,
      locale: 'en',
      directory: '/tmp/workspace',
      session: { id: 'ses_test', title: 'Test', busy: false },
      surface: 'panel',
      connection: { connected: false, account: '' },
      settings: {},
      item: null,
      features: { popovers: true, statusControls: true },
    });

    window.addEventListener('message', async (ev) => {
      const d = ev.data;
      if (!d || d.channel !== CHANNEL || d.v !== VERSION || ev.source !== frame.contentWindow) return;

      if (d.type === 'hello') {
        post({ type: 'ready', payload: makeReady() });
        return;
      }

      if (d.type === 'service-request') {
        const req = d.payload;
        const qs = req.query ? '?' + new URLSearchParams(req.query).toString() : '';
        const res = await fetch('/proxy' + req.path + qs, {
          method: req.method,
          body: req.body,
        });
        const body = await res.text();
        post({
          type: 'result',
          id: d.id,
          ok: true,
          payload: { status: res.status, body },
        });
        return;
      }

      if (d.type === 'toast') {
        window.__hostRecorded.toasts.push(d.payload);
        post({ type: 'result', id: d.id, ok: true });
        return;
      }

      if (d.type === 'clipboard-write') {
        window.__hostRecorded.clipboard.push(d.payload.text);
        post({ type: 'result', id: d.id, ok: true });
        return;
      }

      post({ type: 'result', id: d.id, ok: true });
    });

    window.__pushTheme = (theme) => {
      currentTheme = theme;
      document.body.style.background = theme.tokens.background;
      post({ type: 'ready', payload: makeReady() });
    };
  </script>
</body>
</html>`;
}

describe('Gemini Decisions Panel Browser Verification (Playwright)', () => {
  let tempDir: string;
  let authPath: string;
  let configPath: string;
  let upstreamServer: http.Server;
  let harnessServer: http.Server;
  let bridge: RunningBridgeServers | null = null;
  let upstreamHeaders: http.IncomingHttpHeaders[] = [];

  beforeEach(async () => {
    clearAuthCacheForTests();
    upstreamHeaders = [];
    fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-decisions-pw-'));
    authPath = path.join(tempDir, 'auth.json');
    configPath = path.join(tempDir, 'gemini-decisions-bridge.json');

    // Valid OAuth token (>5m left) with refresh token, but no oauthClientId configured yet
    fs.writeFileSync(
      authPath,
      JSON.stringify({
        google: {
          type: 'oauth',
          access: 'ya29.valid-initial',
          refresh: '1//refresh-pw',
          expires: Date.now() + 45 * 60_000,
        },
      }),
    );

    upstreamServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        upstreamHeaders.push(req.headers);
        if (req.url === '/token' && req.method === 'POST') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ access_token: 'ya29.refreshed-pw', expires_in: 3600 }));
          return;
        }
        if (req.url === '/v1beta/decisions' && req.method === 'POST') {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf-8')) as {
            questions: Record<string, { type: string; criteria?: Record<string, string> | string[] }>;
          };
          const answers: Record<string, unknown> = {};
          for (const [key, q] of Object.entries(parsed.questions)) {
            if (q.type === 'noul') {
              answers[key] = { type: 'noul', noul: 0.96, confidence: 0.96 };
            } else if (q.type === 'choice' && q.criteria && !Array.isArray(q.criteria)) {
              const keys = Object.keys(q.criteria);
              const probs: Record<string, number> = {};
              keys.forEach((k, idx) => {
                probs[k] = idx === 0 ? 0.95 : 0.05 / Math.max(1, keys.length - 1);
              });
              answers[key] = {
                type: 'choice',
                choice: keys[0] ?? 'blue',
                confidence: 0.95,
                probabilities: probs,
              };
            } else if (q.type === 'score' && Array.isArray(q.criteria)) {
              const scoreCriteria = q.criteria;
              const legend: Record<string, string> = {};
              const probs: Record<string, number> = {};
              scoreCriteria.forEach((desc, idx) => {
                legend[String(idx)] = desc;
                probs[String(idx)] = idx === 2 ? 0.85 : 0.15 / Math.max(1, scoreCriteria.length - 1);
              });
              answers[key] = { type: 'score', score: 2.1, confidence: 0.85, probabilities: probs, legend };
            }
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              answers,
              usage: { total_input_tokens: 142, total_output_tokens: 0, total_tokens: 142 },
            }),
          );
          return;
        }
        res.writeHead(404).end('{}');
      });
    });

    const upstreamPort = await listenEphemeral(upstreamServer);
    const serviceToken = 'pw-service-token';

    bridge = await createBridgeServers({
      proxyPortOverride: 0,
      servicePortOverride: 0,
      env: {
        OPENCODE_AUTH_PATH: authPath,
        BRIDGE_CONFIG_PATH: configPath,
        GEMINI_DECISIONS_UPSTREAM_URL: `http://127.0.0.1:${upstreamPort}/v1beta`,
        GOOGLE_OAUTH_TOKEN_URL: `http://127.0.0.1:${upstreamPort}/token`,
        OPENCHAMBER_SERVICE_TOKEN: serviceToken,
      },
    });

    const panelHtmlRaw = fs.readFileSync(path.join(EXTENSION_ROOT, 'panel/index.html'), 'utf8');
    const panelHtmlWithLook = panelHtmlRaw.replace(
      '</head>',
      `<style data-openchamber-guest-styles>${GUEST_UI_LOOK_CSS}</style></head>`,
    );
    const panelJsRaw = fs.readFileSync(path.join(EXTENSION_ROOT, 'panel/main.js'), 'utf8');

    harnessServer = http.createServer(async (req, res) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (u.pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(buildHostHtml());
        return;
      }
      if (u.pathname === '/guest/panel/index.html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(panelHtmlWithLook);
        return;
      }
      if (u.pathname === '/guest/panel/main.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' }).end(panelJsRaw);
        return;
      }
      if (u.pathname.startsWith('/proxy/')) {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', async () => {
          const rawBody = Buffer.concat(chunks).toString('utf-8');
          const upstream = await fetch(`http://127.0.0.1:${bridge!.servicePort}${u.pathname.slice('/proxy'.length)}${u.search}`, {
            method: req.method,
            headers: { Authorization: `Bearer ${serviceToken}` },
            ...(rawBody ? { body: rawBody } : {}),
          });
          res.writeHead(upstream.status, { 'Content-Type': 'application/json' }).end(await upstream.text());
        });
        return;
      }
      res.writeHead(404).end('Not found');
    });
  });

  afterEach(async () => {
    if (bridge) {
      await bridge.close();
      bridge = null;
    }
    await new Promise<void>((r) => harnessServer.close(() => r()));
    await new Promise<void>((r) => upstreamServer.close(() => r()));
    clearAuthCacheForTests();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('shows proactive missing-oauthClientId warning, lets user configure OAuth and API key in panel, and renders cleanly across viewports', async () => {
    const harnessPort = await listenEphemeral(harnessServer);
    const browser = await chromium.launch({ headless: true });

    try {
      const page = await browser.newPage({ viewport: { width: 420, height: 820 } });
      const errors: string[] = [];
      page.on('console', (msg) => {
        if (msg.type() === 'error') errors.push(msg.text());
      });
      page.on('pageerror', (err) => {
        errors.push(err.message);
      });

      await page.goto(`http://127.0.0.1:${harnessPort}/`, { waitUntil: 'networkidle' });
      const frame = page.frameLocator('#panel-frame');

      // 1. Proactive warning banner appears on Playground tab before any request is sent
      const bannerTitle = frame.locator('.oc-sdk-banner-title');
      await bannerTitle.waitFor({ state: 'visible', timeout: 5_000 });
      expect(await bannerTitle.textContent()).toBe('OAuth Client ID not configured');
      expect(await frame.locator('.gd-title-group .oc-sdk-badge').getAttribute('data-tone')).toBe('warning');

      await page.waitForTimeout(100);
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'gemini-decisions-panel-warning-dark.png') });

      // 2. Click Configure -> jumps to Connect tab and focuses OAuth Client ID input
      await frame.locator('.oc-sdk-banner').getByRole('button', { name: 'Configure' }).click();
      const clientIdInput = frame.getByLabel('OAuth Client ID');
      await clientIdInput.waitFor({ state: 'visible', timeout: 3_000 });
      await page.waitForTimeout(80);
      expect(await clientIdInput.evaluate((el) => document.activeElement === el)).toBe(true);

      await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'gemini-decisions-panel-config-dark.png') });

      // 3. Fill OAuth Client ID, Client Secret, and GCP Project ID, then Save & Test
      await clientIdInput.fill('pw-client-id.apps.googleusercontent.com');
      await frame.getByLabel('OAuth Client Secret').fill('GOCSPX-pw-secret');
      await frame.getByLabel('GCP Project ID').fill('pw-gcp-project');
      await frame.getByRole('button', { name: 'Save & Test' }).click();

      // Warning banner clears and header badge becomes success
      await frame.locator('.oc-sdk-banner').waitFor({ state: 'hidden', timeout: 5_000 });
      expect(await frame.locator('.gd-title-group .oc-sdk-badge').getAttribute('data-tone')).toBe('success');
      expect(await frame.locator('.gd-title-group .oc-sdk-badge').textContent()).toBe('OAuth');
      await frame.getByRole('button', { name: 'Clear secret' }).waitFor({ state: 'visible', timeout: 3_000 });

      const diskConfig = JSON.parse(fs.readFileSync(configPath, 'utf-8')) as Record<string, unknown>;
      expect(diskConfig).toEqual({
        oauthClientId: 'pw-client-id.apps.googleusercontent.com',
        oauthClientSecret: 'GOCSPX-pw-secret',
        projectId: 'pw-gcp-project',
      });
      expect(upstreamHeaders[0]?.['x-goog-user-project']).toBe('pw-gcp-project');

      // 4. Switch to Status tab -> verify Token Refresh = Ready and Recent Decisions populated
      await frame.getByRole('tab', { name: /Status/ }).click();
      await frame.locator('.gd-stat', { hasText: 'Token Refresh' }).waitFor({ state: 'visible', timeout: 3_000 });
      expect(await frame.locator('.gd-stat', { hasText: 'Token Refresh' }).locator('.gd-stat-value').textContent()).toBe('Ready');
      expect(await frame.locator('.gd-trace-row').count()).toBe(1);

      await page.waitForTimeout(80);
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'gemini-decisions-panel-status-dark.png') });

      // 5. Switch to Mobile Light (360px), configure API Key mode, verify zero overflow and API key header
      await page.setViewportSize({ width: 360, height: 780 });
      await page.evaluate((light) => {
        (window as unknown as { __pushTheme: (t: unknown) => void }).__pushTheme(light);
      }, LIGHT_THEME);

      await frame.getByRole('tab', { name: 'Connect' }).click();
      await frame.getByRole('tab', { name: 'Gemini API Key' }).click();
      await frame.getByLabel('Gemini API Key').fill('AIza-pw-test-key');
      await frame.getByRole('button', { name: 'Save', exact: true }).click();

      await frame.getByRole('button', { name: 'Clear API key' }).waitFor({ state: 'visible', timeout: 3_000 });
      expect(await frame.locator('.gd-title-group .oc-sdk-badge').textContent()).toBe('API Key');
      expect(await frame.locator('.gd-title-group .oc-sdk-badge').getAttribute('data-tone')).toBe('success');

      const mobileOverflow = await frame.locator('#root').evaluate((el) => el.scrollWidth > el.clientWidth);
      expect(mobileOverflow).toBe(false);

      await page.waitForTimeout(80);
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'gemini-decisions-panel-apikey-mobile-light.png') });

      // Evaluate from Playground tab using the saved API key
      await frame.getByRole('tab', { name: 'Playground' }).click();
      await frame.getByRole('button', { name: 'Evaluate' }).click();
      await frame.locator('.gd-answer-key').first().waitFor({ state: 'visible', timeout: 5_000 });
      const latestReqHeaders = upstreamHeaders[upstreamHeaders.length - 1];
      expect(latestReqHeaders?.['x-goog-api-key']).toBe('AIza-pw-test-key');

      // Clear API key -> switches back to OAuth and returns healthy OAuth (since client ID was saved earlier)
      await frame.getByRole('tab', { name: 'Connect' }).click();
      await frame.getByRole('tab', { name: 'Gemini API Key' }).click();
      await frame.getByRole('button', { name: 'Clear API key' }).click();
      await frame.locator('.gd-title-group .oc-sdk-badge', { hasText: 'OAuth' }).waitFor({ state: 'visible', timeout: 3_000 });

      expect(errors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 30_000);
});
