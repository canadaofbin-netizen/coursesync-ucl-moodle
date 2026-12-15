import { DRIVE_SCOPE, STORAGE_KEYS, resolveFetch } from '../shared/constants';
import type { SyncConfig } from '../shared/types';

export interface StoredWebAuthToken {
  accessToken: string;
  expiresAt: number;
}

export interface ConnectedGoogleUser {
  emailAddress: string | null;
  displayName: string | null;
}

function generateRandomHex(bytesLen = 32): string {
  const bytes = new Uint8Array(bytesLen);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

async function loadWebAuthToken(): Promise<StoredWebAuthToken | null> {
  const res = await chrome.storage.session.get(STORAGE_KEYS.WEB_AUTH_TOKEN);
  const tok = res[STORAGE_KEYS.WEB_AUTH_TOKEN] as StoredWebAuthToken | undefined;
  if (!tok || !tok.accessToken) return null;
  if (Date.now() >= tok.expiresAt - 60_000) return null;
  return tok;
}

async function saveWebAuthToken(token: StoredWebAuthToken): Promise<void> {
  await chrome.storage.session.set({ [STORAGE_KEYS.WEB_AUTH_TOKEN]: token });
}

async function clearWebAuthToken(): Promise<void> {
  await chrome.storage.session.remove(STORAGE_KEYS.WEB_AUTH_TOKEN);
}

/**
 * Checks whether native Google Chrome `chrome.identity.getAuthToken` is usable
 * (i.e. declared in manifest `oauth2` and supported by the host browser).
 */
function hasManifestOAuth2(): boolean {
  try {
    const manifest = chrome.runtime.getManifest() as chrome.runtime.ManifestV3 & {
      oauth2?: { client_id?: string };
    };
    return Boolean(manifest.oauth2?.client_id && !manifest.oauth2.client_id.startsWith('__'));
  } catch {
    return false;
  }
}

async function tryNativeChromeAuthToken(
  interactive: boolean
): Promise<{ token: string | null; fallbackAllowed: boolean }> {
  if (!chrome.identity?.getAuthToken || !hasManifestOAuth2()) {
    return { token: null, fallbackAllowed: true };
  }
  try {
    const result = await chrome.identity.getAuthToken({ interactive });
    const token = typeof result === 'string' ? result : result?.token;
    return { token: token ?? null, fallbackAllowed: false };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // If the user explicitly clicked Cancel in Chrome's sign-in dialog, stop immediately
    if (/user did not approve|cancell?ed/i.test(msg)) {
      if (!interactive) return { token: null, fallbackAllowed: false };
      throw err;
    }
    // On Edge, Brave, Naver Whale, or Chrome with browser sign-in disabled, fall back cleanly to launchWebAuthFlow
    return { token: null, fallbackAllowed: true };
  }
}

/**
 * Cross-browser fallback for Edge, Brave, Naver Whale, and Chromium forks using
 * `chrome.identity.launchWebAuthFlow` (`response_type=token` + cryptographic `state` nonce,
 * zero client secret bundled). Uses `login_hint` for silent `prompt=none` attempts.
 */
async function launchWebAuthFallback(
  config: SyncConfig,
  interactive: boolean
): Promise<string | null> {
  const cached = await loadWebAuthToken();
  if (cached) return cached.accessToken;

  if (!chrome.identity?.launchWebAuthFlow) {
    return null;
  }

  const webClientId = config.googleWebClientId.trim();
  if (!webClientId) {
    if (!interactive) return null;
    throw new Error(
      'Google Web OAuth Client ID is not configured in this build. Use a store build or set VITE_GOOGLE_WEB_OAUTH_CLIENT_ID in .env.local.'
    );
  }

  const redirectUri = chrome.identity.getRedirectURL();
  const stateNonce = generateRandomHex(24);
  const params = new URLSearchParams({
    client_id: webClientId,
    response_type: 'token',
    redirect_uri: redirectUri,
    scope: DRIVE_SCOPE,
    state: stateNonce,
    include_granted_scopes: 'true',
  });

  if (!interactive) {
    params.set('prompt', 'none');
    if (config.googleConnectedEmail) {
      params.set('login_hint', config.googleConnectedEmail);
    }
  } else if (config.googleConnectedEmail) {
    params.set('login_hint', config.googleConnectedEmail);
  }

  const authUrl = `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;

  try {
    const redirectResponse = await chrome.identity.launchWebAuthFlow({
      url: authUrl,
      interactive,
    });
    if (!redirectResponse) return null;

    const hashPart = new URL(redirectResponse).hash.replace(/^#/, '');
    const hashParams = new URLSearchParams(hashPart);
    const returnedState = hashParams.get('state');
    if (!returnedState || returnedState !== stateNonce) {
      throw new Error('OAuth state nonce mismatch — aborting sign-in for security.');
    }

    const accessToken = hashParams.get('access_token');
    const expiresInSec = Number(hashParams.get('expires_in') ?? '3600');
    if (!accessToken) return null;

    await saveWebAuthToken({
      accessToken,
      expiresAt: Date.now() + Math.max(60, expiresInSec) * 1000,
    });
    return accessToken;
  } catch (err) {
    if (!interactive) return null;
    throw err;
  }
}

/**
 * Acquires a Google Drive `drive.file` access token strictly inside the Service Worker.
 * Tries native Chrome `getAuthToken` first, falling back to `launchWebAuthFlow` on Edge/Brave/Whale.
 */
export async function getGoogleAccessToken(
  config: SyncConfig,
  interactive: boolean
): Promise<string | null> {
  const native = await tryNativeChromeAuthToken(interactive);
  if (native.token) return native.token;
  if (!native.fallbackAllowed) return null;
  return launchWebAuthFallback(config, interactive);
}

/**
 * Invalidates a stale or revoked access token (e.g. after HTTP 401 from Drive API).
 */
export async function invalidateGoogleAccessToken(staleToken: string): Promise<void> {
  await clearWebAuthToken();
  if (chrome.identity?.removeCachedAuthToken && staleToken) {
    await new Promise<void>((resolve) => {
      chrome.identity.removeCachedAuthToken({ token: staleToken }, () => resolve());
    }).catch(() => {});
  }
}

/**
 * Fetches connected Google account name & email using `drive.file` alone (zero extra scopes!)
 * via `GET https://www.googleapis.com/drive/v3/about?fields=user(displayName,emailAddress)`.
 */
export async function fetchConnectedGoogleUser(
  accessToken: string,
  fetchImpl?: typeof fetch
): Promise<ConnectedGoogleUser> {
  const safeFetch = resolveFetch(fetchImpl);
  const resp = await safeFetch(
    'https://www.googleapis.com/drive/v3/about?fields=user(displayName,emailAddress)',
    {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
      },
    }
  );
  if (!resp.ok) {
    return { emailAddress: null, displayName: null };
  }
  const data = (await resp.json()) as {
    user?: { displayName?: string; emailAddress?: string };
  };
  return {
    displayName: data.user?.displayName ?? null,
    emailAddress: data.user?.emailAddress ?? null,
  };
}

/**
 * Disconnects Google Drive cleanly and revokes the access token server-side using a
 * CORS-safelisted `no-cors` POST (requires zero extra `host_permissions` and never puts
 * the token in URL query logs).
 */
export async function disconnectAndRevokeGoogleAuth(
  config: SyncConfig,
  fetchImpl?: typeof fetch
): Promise<void> {
  const safeFetch = resolveFetch(fetchImpl);
  let tokenToRevoke: string | null = null;
  try {
    tokenToRevoke = await getGoogleAccessToken(config, false);
  } catch {
    tokenToRevoke = null;
  }

  await clearWebAuthToken();

  if (tokenToRevoke && chrome.identity?.removeCachedAuthToken) {
    await new Promise<void>((resolve) => {
      chrome.identity.removeCachedAuthToken({ token: tokenToRevoke! }, () => resolve());
    }).catch(() => {});
  }

  if (chrome.identity?.clearAllCachedAuthTokens) {
    await new Promise<void>((resolve) => {
      chrome.identity.clearAllCachedAuthTokens(() => resolve());
    }).catch(() => {});
  }

  if (tokenToRevoke) {
    try {
      await safeFetch('https://oauth2.googleapis.com/revoke', {
        method: 'POST',
        mode: 'no-cors',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token: tokenToRevoke }),
      });
    } catch {
      // Best-effort server-side revocation
    }
  }
}
