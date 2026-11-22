import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_UPSTREAM_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
export const DEFAULT_MODEL = 'gemini-decision-1';
export const DEFAULT_PROXY_PORT = 4006;
const REFRESH_BUFFER_MS = 5 * 60 * 1000;

export class ConfigValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigValidationError';
  }
}

export interface BridgeConfig {
  readonly proxyPort: number;
  readonly upstreamBaseUrl: string;
  readonly defaultModel: string;
  readonly projectId?: string;
  readonly oauthClientId?: string;
  readonly oauthClientSecret?: string;
  readonly configFile: string;
  readonly oauthTokenPath?: string;
  readonly apiKey?: string;
}

export interface BridgeConfigFile {
  readonly proxyPort?: number | null;
  readonly upstreamBaseUrl?: string | null;
  readonly defaultModel?: string | null;
  readonly projectId?: string | null;
  readonly oauthClientId?: string | null;
  readonly oauthClientSecret?: string | null;
  readonly oauthTokenPath?: string | null;
  readonly apiKey?: string | null;
}

export interface PublicBridgeConfig {
  readonly proxyPort: number;
  readonly upstreamBaseUrl: string;
  readonly defaultModel: string;
  readonly projectId: string | null;
  readonly oauthClientId: string | null;
  readonly oauthTokenPath: string | null;
  readonly hasApiKey: boolean;
  readonly hasOauthClientId: boolean;
  readonly hasOauthClientSecret: boolean;
  readonly configFile: string;
  readonly envBacked: {
    readonly projectId: boolean;
    readonly oauthClientId: boolean;
    readonly oauthClientSecret: boolean;
    readonly oauthTokenPath: boolean;
    readonly apiKey: boolean;
  };
}

export interface AuthWarning {
  readonly code: 'missing_oauth_client_id' | 'expired_oauth_token' | 'missing_credentials';
  readonly severity: 'warning' | 'error';
  readonly message: string;
}

export interface AuthInspection {
  readonly configured: boolean;
  readonly mode: 'oauth' | 'api-key' | 'missing';
  readonly source: string;
  readonly projectId?: string;
  readonly expiresAt: number | null;
  readonly hasRefreshToken: boolean;
  readonly canRefresh: boolean;
  readonly refreshRequired: boolean;
  readonly hasOauthClientId: boolean;
  readonly hasOauthClientSecret: boolean;
  readonly hasApiKey: boolean;
  readonly warning?: AuthWarning;
}

export interface ResolvedAuth {
  readonly headers: Readonly<Record<string, string>>;
  readonly mode: 'oauth' | 'api-key';
  readonly source: string;
  readonly expiresAt: number | null;
}

interface StoredOAuthRecord {
  readonly access: string;
  readonly refresh?: string;
  readonly expires?: number;
}

interface CachedTokenState {
  readonly sourcePath: string;
  readonly access: string;
  readonly refresh?: string;
  readonly expires: number;
}

let memoryTokenCache: CachedTokenState | null = null;
let refreshInFlight: Promise<CachedTokenState> | null = null;

/** Expands leading `~` or `~/` to the current user's home directory. */
export function expandHomePath(inputPath: string, homeDir: string = os.homedir()): string {
  const trimmed = inputPath.trim();
  if (trimmed === '~') return homeDir;
  if (trimmed.startsWith('~/')) return path.join(homeDir, trimmed.slice(2));
  return trimmed;
}

/** Formats paths inside the user's home directory with a leading `~/` prefix. */
export function formatHomePath(targetPath: string, homeDir: string = os.homedir()): string {
  const normalizedHome = homeDir.replace(/\/+$/, '');
  if (targetPath === normalizedHome) return '~';
  if (targetPath.startsWith(`${normalizedHome}/`)) {
    return `~/${targetPath.slice(normalizedHome.length + 1)}`;
  }
  return targetPath;
}

export function resolveConfigFilePath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.BRIDGE_CONFIG_PATH) {
    return expandHomePath(env.BRIDGE_CONFIG_PATH);
  }
  return path.join(os.homedir(), '.config', 'openchamber', 'gemini-decisions-bridge.json');
}

function parsePort(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const parsed = Number.parseInt(raw, 10);
  return Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535 ? parsed : undefined;
}

function readRawConfigFile(configFile: string): Record<string, unknown> {
  try {
    if (fs.existsSync(configFile)) {
      const parsed: unknown = JSON.parse(fs.readFileSync(configFile, 'utf-8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { ...(parsed as Record<string, unknown>) };
      }
    }
  } catch (err) {
    console.warn('[gemini-decisions-bridge] Failed to parse config file:', err);
  }
  return {};
}

function readTrimmedString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

const STRING_CONFIG_KEYS = [
  'upstreamBaseUrl',
  'defaultModel',
  'projectId',
  'oauthClientId',
  'oauthClientSecret',
  'oauthTokenPath',
  'apiKey',
] as const;

const ALLOWED_CONFIG_KEYS = new Set<string>(['proxyPort', ...STRING_CONFIG_KEYS]);

/** Validates and normalizes incoming `POST /config` payloads at the HTTP boundary. */
export function parseBridgeConfigUpdates(raw: unknown): BridgeConfigFile {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ConfigValidationError('Configuration update body must be a JSON object.');
  }

  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_CONFIG_KEYS.has(key)) {
      throw new ConfigValidationError(`Unknown configuration field "${key}".`);
    }
  }

  const result: Record<string, string | number | null> = {};

  if ('proxyPort' in obj && obj.proxyPort !== undefined) {
    if (obj.proxyPort === null) {
      result.proxyPort = null;
    } else if (typeof obj.proxyPort === 'number' && Number.isInteger(obj.proxyPort) && obj.proxyPort >= 1 && obj.proxyPort <= 65535) {
      result.proxyPort = obj.proxyPort;
    } else {
      throw new ConfigValidationError('proxyPort must be an integer between 1 and 65535, or null.');
    }
  }

  for (const key of STRING_CONFIG_KEYS) {
    if (!(key in obj) || obj[key] === undefined) continue;
    const val = obj[key];
    if (val === null) {
      result[key] = null;
      continue;
    }
    if (typeof val !== 'string') {
      throw new ConfigValidationError(`${key} must be a string or null.`);
    }
    const trimmed = val.trim();
    if (trimmed.length === 0) {
      result[key] = null;
      continue;
    }
    if (key === 'upstreamBaseUrl') {
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(trimmed);
      } catch {
        throw new ConfigValidationError('upstreamBaseUrl must be a valid HTTP or HTTPS URL.');
      }
      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        throw new ConfigValidationError('upstreamBaseUrl must use http:// or https://.');
      }
      result[key] = trimmed.replace(/\/+$/, '');
      continue;
    }
    result[key] = trimmed;
  }

  return result as BridgeConfigFile;
}

/** Loads bridge settings from disk and environment variables without exposing secrets. */
export function getBridgeConfig(env: NodeJS.ProcessEnv = process.env): BridgeConfig {
  const configFile = resolveConfigFilePath(env);
  const fileConfig = readRawConfigFile(configFile);

  const proxyPort =
    (typeof fileConfig.proxyPort === 'number' && Number.isInteger(fileConfig.proxyPort)
      ? fileConfig.proxyPort
      : undefined) ??
    parsePort(env.BRIDGE_PORT) ??
    parsePort(env.GEMINI_DECISIONS_PROXY_PORT) ??
    DEFAULT_PROXY_PORT;

  const upstreamBaseUrl = (
    readTrimmedString(fileConfig.upstreamBaseUrl) ||
    readTrimmedString(env.GEMINI_DECISIONS_UPSTREAM_URL) ||
    DEFAULT_UPSTREAM_BASE_URL
  ).replace(/\/+$/, '');

  const defaultModel = readTrimmedString(fileConfig.defaultModel) || readTrimmedString(env.GEMINI_DECISIONS_MODEL) || DEFAULT_MODEL;
  const projectId = readTrimmedString(fileConfig.projectId) || readTrimmedString(env.GOOGLE_PROJECT_ID);
  const oauthClientId = readTrimmedString(fileConfig.oauthClientId) || readTrimmedString(env.GOOGLE_CLIENT_ID);
  const oauthClientSecret = readTrimmedString(fileConfig.oauthClientSecret) || readTrimmedString(env.GOOGLE_CLIENT_SECRET);
  const rawTokenPath = readTrimmedString(fileConfig.oauthTokenPath) || readTrimmedString(env.GOOGLE_TOKEN_PATH);
  const oauthTokenPath = rawTokenPath ? expandHomePath(rawTokenPath) : undefined;
  const apiKey =
    readTrimmedString(fileConfig.apiKey) ||
    readTrimmedString(env.GEMINI_API_KEY) ||
    readTrimmedString(env.GOOGLE_GENERATIVE_AI_API_KEY);

  return {
    proxyPort,
    upstreamBaseUrl,
    defaultModel,
    ...(projectId ? { projectId } : {}),
    ...(oauthClientId ? { oauthClientId } : {}),
    ...(oauthClientSecret ? { oauthClientSecret } : {}),
    configFile,
    ...(oauthTokenPath ? { oauthTokenPath } : {}),
    ...(apiKey ? { apiKey } : {}),
  };
}

/** Returns a secret-safe configuration snapshot with environment provenance flags. */
export function getPublicBridgeConfig(env: NodeJS.ProcessEnv = process.env): PublicBridgeConfig {
  const config = getBridgeConfig(env);
  const fileConfig = readRawConfigFile(config.configFile);

  return {
    proxyPort: config.proxyPort,
    upstreamBaseUrl: config.upstreamBaseUrl,
    defaultModel: config.defaultModel,
    projectId: config.projectId ?? null,
    oauthClientId: config.oauthClientId ?? null,
    oauthTokenPath: config.oauthTokenPath ? formatHomePath(config.oauthTokenPath) : null,
    hasApiKey: Boolean(config.apiKey),
    hasOauthClientId: Boolean(config.oauthClientId),
    hasOauthClientSecret: Boolean(config.oauthClientSecret),
    configFile: formatHomePath(config.configFile),
    envBacked: {
      projectId: !readTrimmedString(fileConfig.projectId) && Boolean(readTrimmedString(env.GOOGLE_PROJECT_ID)),
      oauthClientId: !readTrimmedString(fileConfig.oauthClientId) && Boolean(readTrimmedString(env.GOOGLE_CLIENT_ID)),
      oauthClientSecret:
        !readTrimmedString(fileConfig.oauthClientSecret) && Boolean(readTrimmedString(env.GOOGLE_CLIENT_SECRET)),
      oauthTokenPath: !readTrimmedString(fileConfig.oauthTokenPath) && Boolean(readTrimmedString(env.GOOGLE_TOKEN_PATH)),
      apiKey:
        !readTrimmedString(fileConfig.apiKey) &&
        Boolean(readTrimmedString(env.GEMINI_API_KEY) || readTrimmedString(env.GOOGLE_GENERATIVE_AI_API_KEY)),
    },
  };
}

/** Merges and persists non-empty configuration updates to the user's config file. */
export function updateBridgeConfigFile(
  updates: BridgeConfigFile,
  env: NodeJS.ProcessEnv = process.env,
): BridgeConfig {
  const configFile = resolveConfigFilePath(env);
  const existing = readRawConfigFile(configFile);

  const merged: Record<string, unknown> = { ...existing };
  for (const [key, value] of Object.entries(updates)) {
    if (value === undefined) continue;
    if (value === null || value === '') {
      delete merged[key];
    } else {
      merged[key] = typeof value === 'string' ? value.trim() : value;
    }
  }

  fs.mkdirSync(path.dirname(configFile), { recursive: true });
  const tmpFile = `${configFile}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpFile, `${JSON.stringify(merged, null, 2)}\n`, { encoding: 'utf-8', mode: 0o600 });
  fs.renameSync(tmpFile, configFile);

  return getBridgeConfig(env);
}

function candidateOAuthPaths(config: BridgeConfig, env: NodeJS.ProcessEnv): string[] {
  const home = os.homedir();
  const xdgData = env.XDG_DATA_HOME ? expandHomePath(env.XDG_DATA_HOME, home) : path.join(home, '.local', 'share');
  const xdgConfig = env.XDG_CONFIG_HOME ? expandHomePath(env.XDG_CONFIG_HOME, home) : path.join(home, '.config');

  const rawCandidates = [
    config.oauthTokenPath,
    env.OPENCODE_AUTH_PATH ? expandHomePath(env.OPENCODE_AUTH_PATH, home) : undefined,
    path.join(xdgData, 'opencode', 'auth.json'),
    path.join(xdgConfig, 'opencode', 'auth.json'),
    path.join(home, '.local', 'share', 'opencode', 'auth.json'),
    path.join(home, '.config', 'opencode', 'auth.json'),
    path.join(home, '.config', 'litellm', 'google-oauth-tokens.json'),
  ].filter((entry): entry is string => Boolean(entry));

  return Array.from(new Set(rawCandidates));
}

function extractOAuthRecord(parsed: unknown): {
  record: StoredOAuthRecord;
  nestedKey: 'google' | 'google-oauth' | null;
} | null {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;

  for (const key of ['google', 'google-oauth'] as const) {
    const candidate = obj[key];
    if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
      const rec = candidate as Record<string, unknown>;
      if (typeof rec.access === 'string' && rec.access.length > 0 && (rec.type === 'oauth' || rec.type === undefined)) {
        return {
          nestedKey: key,
          record: {
            access: rec.access,
            ...(typeof rec.refresh === 'string' && rec.refresh.length > 0 ? { refresh: rec.refresh } : {}),
            ...(typeof rec.expires === 'number' ? { expires: rec.expires } : {}),
          },
        };
      }
    }
  }

  if (typeof obj.access === 'string' && obj.access.length > 0) {
    return {
      nestedKey: null,
      record: {
        access: obj.access,
        ...(typeof obj.refresh === 'string' && obj.refresh.length > 0 ? { refresh: obj.refresh } : {}),
        ...(typeof obj.expires === 'number' ? { expires: obj.expires } : {}),
      },
    };
  }

  return null;
}

function persistRefreshedToken(
  authPath: string,
  nestedKey: 'google' | 'google-oauth' | null,
  updated: CachedTokenState,
): void {
  try {
    if (!fs.existsSync(authPath)) return;
    const raw = fs.readFileSync(authPath, 'utf-8');
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;

    const root = { ...(parsed as Record<string, unknown>) };
    if (nestedKey) {
      const existingProvider =
        root[nestedKey] && typeof root[nestedKey] === 'object' && !Array.isArray(root[nestedKey])
          ? (root[nestedKey] as Record<string, unknown>)
          : { type: 'oauth' };
      root[nestedKey] = {
        ...existingProvider,
        type: 'oauth',
        access: updated.access,
        ...(updated.refresh ? { refresh: updated.refresh } : {}),
        expires: updated.expires,
      };
    } else {
      root.access = updated.access;
      if (updated.refresh) root.refresh = updated.refresh;
      root.expires = updated.expires;
    }

    const tmpFile = `${authPath}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmpFile, `${JSON.stringify(root, null, 2)}\n`, { encoding: 'utf-8', mode: 0o600 });
    fs.renameSync(tmpFile, authPath);
  } catch (err) {
    console.warn('[gemini-decisions-bridge] Could not persist refreshed OAuth token to disk; keeping in memory:', err);
  }
}

async function refreshGoogleOAuthToken(
  refreshToken: string,
  sourcePath: string,
  nestedKey: 'google' | 'google-oauth' | null,
  config: BridgeConfig,
  env: NodeJS.ProcessEnv,
  fetchImpl: typeof fetch,
): Promise<CachedTokenState> {
  if (refreshInFlight) {
    return refreshInFlight;
  }

  const tokenUrl = env.GOOGLE_OAUTH_TOKEN_URL || 'https://oauth2.googleapis.com/token';
  const clientId = config.oauthClientId || env.GOOGLE_CLIENT_ID;
  const clientSecret = config.oauthClientSecret || env.GOOGLE_CLIENT_SECRET;

  if (!clientId) {
    throw new Error(
      'Cannot refresh Google OAuth token: GOOGLE_CLIENT_ID (or oauthClientId in config) is not configured. Set GOOGLE_CLIENT_ID (and GOOGLE_CLIENT_SECRET if applicable) or configure an API key (GEMINI_API_KEY / apiKey).',
    );
  }

  const task = (async (): Promise<CachedTokenState> => {
    const bodyParams: Record<string, string> = {
      client_id: clientId,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    };
    if (clientSecret) {
      bodyParams.client_secret = clientSecret;
    }
    const body = new URLSearchParams(bodyParams);

    const response = await fetchImpl(tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      throw new Error(`Google OAuth token refresh failed (${response.status}): ${errText.slice(0, 200)}`);
    }

    const data = (await response.json()) as Record<string, unknown>;
    if (typeof data.access_token !== 'string' || data.access_token.length === 0) {
      throw new Error('Google OAuth token refresh response did not contain access_token');
    }

    const expiresInSec = typeof data.expires_in === 'number' ? data.expires_in : 3600;
    const nextState: CachedTokenState = {
      sourcePath,
      access: data.access_token,
      refresh: typeof data.refresh_token === 'string' && data.refresh_token.length > 0 ? data.refresh_token : refreshToken,
      expires: Date.now() + expiresInSec * 1000,
    };

    memoryTokenCache = nextState;
    persistRefreshedToken(sourcePath, nestedKey, nextState);
    return nextState;
  })();

  refreshInFlight = task;
  try {
    return await task;
  } finally {
    refreshInFlight = null;
  }
}

/** Resets in-memory OAuth token cache for isolated tests. */
export function clearAuthCacheForTests(): void {
  memoryTokenCache = null;
  refreshInFlight = null;
}

function resolveEffectiveTokenState(
  authPath: string,
  record: StoredOAuthRecord,
): { access: string; refresh?: string; expires?: number } {
  const cached =
    memoryTokenCache &&
    memoryTokenCache.sourcePath === authPath &&
    memoryTokenCache.expires > (record.expires ?? 0)
      ? memoryTokenCache
      : null;

  return {
    access: cached?.access ?? record.access,
    refresh: cached?.refresh ?? record.refresh,
    expires: cached?.expires ?? record.expires,
  };
}

/** Inspects credential readiness without exposing secrets or mutating tokens. */
export function inspectAuthStatus(
  config: BridgeConfig,
  env: NodeJS.ProcessEnv = process.env,
): AuthInspection {
  const hasOauthClientId = Boolean(config.oauthClientId);
  const hasOauthClientSecret = Boolean(config.oauthClientSecret);
  const hasApiKey = Boolean(config.apiKey);

  if (config.apiKey) {
    return {
      configured: true,
      mode: 'api-key',
      source: env.GEMINI_API_KEY || env.GOOGLE_GENERATIVE_AI_API_KEY ? 'environment' : formatHomePath(config.configFile),
      ...(config.projectId ? { projectId: config.projectId } : {}),
      expiresAt: null,
      hasRefreshToken: false,
      canRefresh: false,
      refreshRequired: false,
      hasOauthClientId,
      hasOauthClientSecret,
      hasApiKey,
    };
  }

  for (const authPath of candidateOAuthPaths(config, env)) {
    try {
      if (!fs.existsSync(authPath)) continue;
      const extracted = extractOAuthRecord(JSON.parse(fs.readFileSync(authPath, 'utf-8')));
      if (extracted) {
        const effective = resolveEffectiveTokenState(authPath, extracted.record);
        const expiresAt = effective.expires ?? null;
        const hasRefreshToken = Boolean(effective.refresh);
        const canRefresh = hasRefreshToken && hasOauthClientId;
        const refreshRequired =
          hasRefreshToken && expiresAt !== null && Date.now() >= expiresAt - REFRESH_BUFFER_MS;

        let warning: AuthWarning | undefined;
        if (hasRefreshToken && !hasOauthClientId) {
          warning = refreshRequired
            ? {
                code: 'missing_oauth_client_id',
                severity: 'error',
                message:
                  'OAuth token needs refresh, but oauthClientId is unset. Configure in Gemini Decisions panel.',
              }
            : {
                code: 'missing_oauth_client_id',
                severity: 'warning',
                message:
                  'Missing oauthClientId: OAuth refresh will fail on expiry. Configure in Gemini Decisions panel.',
              };
        } else if (!hasRefreshToken && expiresAt !== null && Date.now() >= expiresAt) {
          warning = {
            code: 'expired_oauth_token',
            severity: 'error',
            message: 'OAuth access token is expired and has no refresh token.',
          };
        }

        return {
          configured: true,
          mode: 'oauth',
          source: formatHomePath(authPath),
          ...(config.projectId ? { projectId: config.projectId } : {}),
          expiresAt,
          hasRefreshToken,
          canRefresh,
          refreshRequired,
          hasOauthClientId,
          hasOauthClientSecret,
          hasApiKey,
          ...(warning ? { warning } : {}),
        };
      }
    } catch {
      // Check next candidate
    }
  }

  if (env.GOOGLE_OAUTH_ACCESS_TOKEN) {
    return {
      configured: true,
      mode: 'oauth',
      source: 'GOOGLE_OAUTH_ACCESS_TOKEN',
      ...(config.projectId ? { projectId: config.projectId } : {}),
      expiresAt: null,
      hasRefreshToken: false,
      canRefresh: false,
      refreshRequired: false,
      hasOauthClientId,
      hasOauthClientSecret,
      hasApiKey,
    };
  }

  return {
    configured: false,
    mode: 'missing',
    source: formatHomePath(config.oauthTokenPath ?? path.join(os.homedir(), '.local', 'share', 'opencode', 'auth.json')),
    ...(config.projectId ? { projectId: config.projectId } : {}),
    expiresAt: null,
    hasRefreshToken: false,
    canRefresh: false,
    refreshRequired: false,
    hasOauthClientId,
    hasOauthClientSecret,
    hasApiKey,
    warning: {
      code: 'missing_credentials',
      severity: 'error',
      message: 'No OAuth credentials or API key found. Configure in Gemini Decisions panel.',
    },
  };
}

/** Resolves upstream authentication headers, refreshing expired OAuth tokens when needed. */
export async function resolveUpstreamAuthHeaders(
  config: BridgeConfig,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<ResolvedAuth> {
  if (config.apiKey) {
    return {
      headers: { 'x-goog-api-key': config.apiKey },
      mode: 'api-key',
      source: env.GEMINI_API_KEY || env.GOOGLE_GENERATIVE_AI_API_KEY ? 'environment' : formatHomePath(config.configFile),
      expiresAt: null,
    };
  }

  for (const authPath of candidateOAuthPaths(config, env)) {
    let extracted: ReturnType<typeof extractOAuthRecord> = null;
    try {
      if (!fs.existsSync(authPath)) continue;
      extracted = extractOAuthRecord(JSON.parse(fs.readFileSync(authPath, 'utf-8')));
    } catch {
      continue;
    }
    if (!extracted) continue;

    const effective = resolveEffectiveTokenState(authPath, extracted.record);
    const currentAccess = effective.access;
    const currentRefresh = effective.refresh;
    const currentExpires = effective.expires;

    if (currentRefresh && currentExpires !== undefined && Date.now() >= currentExpires - REFRESH_BUFFER_MS) {
      const refreshed = await refreshGoogleOAuthToken(
        currentRefresh,
        authPath,
        extracted.nestedKey,
        config,
        env,
        fetchImpl,
      );
      return {
        headers: {
          Authorization: `Bearer ${refreshed.access}`,
          ...(config.projectId ? { 'x-goog-user-project': config.projectId } : {}),
        },
        mode: 'oauth',
        source: formatHomePath(authPath),
        expiresAt: refreshed.expires,
      };
    }

    return {
      headers: {
        Authorization: `Bearer ${currentAccess}`,
        ...(config.projectId ? { 'x-goog-user-project': config.projectId } : {}),
      },
      mode: 'oauth',
      source: formatHomePath(authPath),
      expiresAt: currentExpires ?? null,
    };
  }

  if (env.GOOGLE_OAUTH_ACCESS_TOKEN) {
    return {
      headers: {
        Authorization: `Bearer ${env.GOOGLE_OAUTH_ACCESS_TOKEN}`,
        ...(config.projectId ? { 'x-goog-user-project': config.projectId } : {}),
      },
      mode: 'oauth',
      source: 'GOOGLE_OAUTH_ACCESS_TOKEN',
      expiresAt: null,
    };
  }

  throw new Error(
    'No Google OAuth credentials found in ~/.local/share/opencode/auth.json (run OpenCode Google OAuth login or set apiKey in ~/.config/openchamber/gemini-decisions-bridge.json).',
  );
}
