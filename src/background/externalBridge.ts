import {
  DRIVE_FOLDER_ID_RE,
  PICKER_NONCE_TTL_MS,
  STORAGE_KEYS,
} from '../shared/constants';

export interface PickerNonceRecord {
  nonce: string;
  state: 'awaiting_token' | 'awaiting_result';
  createdAt: number;
  expectedOrigin: string;
  expectedUrlPrefix: string;
}

export type PickerExternalMessage =
  | { type: 'REQUEST_PICKER_TOKEN'; nonce: string }
  | {
      type: 'PICKER_FOLDER_SELECTED';
      nonce: string;
      folderId: string;
      folderName: string;
      driveId?: string | null;
    }
  | { type: 'PICKER_CANCELLED'; nonce: string };

export interface PickerBridgeDeps {
  loadNonces: () => Promise<Record<string, PickerNonceRecord>>;
  saveNonces: (map: Record<string, PickerNonceRecord>) => Promise<void>;
  getAccessToken: () => Promise<string | null>;
  onFolderSelected: (selection: {
    folderId: string;
    folderName: string;
    driveId: string | null;
  }) => Promise<void>;
  nowMs?: () => number;
}

export function generatePickerNonce(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Builds the hosted Picker URL using the URL hash fragment (`#`) so neither `extId`
 * nor `nonce` is ever sent over HTTP to host logs or leaked in `Referer` headers.
 */
export function buildHostedPickerUrl(
  pickerPageUrl: string,
  extensionId: string,
  nonce: string,
  gcpProjectNumber?: string,
  pickerApiKey?: string
): string {
  const base = new URL(pickerPageUrl);
  base.search = '';
  const hashParams = new URLSearchParams({
    extId: extensionId,
    nonce,
  });
  if (gcpProjectNumber) hashParams.set('appId', gcpProjectNumber);
  if (pickerApiKey) hashParams.set('apiKey', pickerApiKey);
  base.hash = hashParams.toString();
  return base.toString();
}

export function isValidDriveId(id: unknown): id is string {
  return typeof id === 'string' && DRIVE_FOLDER_ID_RE.test(id);
}

export function sanitizeFolderName(name: unknown): string {
  if (typeof name !== 'string') return 'Selected Google Drive Folder';
  const cleaned = name.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 255);
  return cleaned || 'Selected Google Drive Folder';
}

export async function createPickerSessionNonce(
  pickerPageUrl: string,
  loadNonces: () => Promise<Record<string, PickerNonceRecord>>,
  saveNonces: (map: Record<string, PickerNonceRecord>) => Promise<void>,
  nowMs = Date.now()
): Promise<PickerNonceRecord> {
  const parsed = new URL(pickerPageUrl);
  const expectedOrigin = parsed.origin;
  const expectedUrlPrefix = `${parsed.origin}${parsed.pathname}`;

  const map = await loadNonces();
  // Prune expired nonces opportunistically
  for (const [k, rec] of Object.entries(map)) {
    if (nowMs - rec.createdAt > PICKER_NONCE_TTL_MS) {
      delete map[k];
    }
  }

  const record: PickerNonceRecord = {
    nonce: generatePickerNonce(),
    state: 'awaiting_token',
    createdAt: nowMs,
    expectedOrigin,
    expectedUrlPrefix,
  };
  map[record.nonce] = record;
  await saveNonces(map);
  return record;
}

/**
 * Strict 2-State Single-Use 5-Minute TTL Nonce Handler for `chrome.runtime.onMessageExternal`.
 * - Verifies exact `sender.origin` AND `sender.url` prefix (prevents other repos on github.io from connecting)
 * - State 1: `REQUEST_PICKER_TOKEN` transitions `awaiting_token -> awaiting_result` (non-replayable)
 * - State 2: `PICKER_FOLDER_SELECTED` validates `folderId`/`driveId` regex and deletes nonce immediately
 */
export async function handleExternalPickerMessage(
  rawMsg: unknown,
  sender: { origin?: string; url?: string },
  deps: PickerBridgeDeps
): Promise<Record<string, unknown>> {
  const now = (deps.nowMs ?? Date.now)();
  if (!rawMsg || typeof rawMsg !== 'object') {
    return { ok: false, error: 'Invalid message payload' };
  }

  const msg = rawMsg as Partial<PickerExternalMessage>;
  if (typeof msg.nonce !== 'string' || !/^[a-f0-9]{64}$/i.test(msg.nonce)) {
    return { ok: false, error: 'Missing or malformed nonce' };
  }

  const nonces = await deps.loadNonces();
  const record = nonces[msg.nonce];
  if (!record) {
    return { ok: false, error: 'Unknown or already consumed nonce' };
  }

  if (now - record.createdAt > PICKER_NONCE_TTL_MS) {
    delete nonces[msg.nonce];
    await deps.saveNonces(nonces);
    return { ok: false, error: 'Picker session expired (5-minute TTL exceeded)' };
  }

  // Verify BOTH exact origin AND exact picker page path prefix
  const senderOrigin = sender.origin ?? (sender.url ? new URL(sender.url).origin : '');
  const senderUrl = sender.url ?? '';
  if (senderOrigin !== record.expectedOrigin || !senderUrl.startsWith(record.expectedUrlPrefix)) {
    return { ok: false, error: 'Sender origin or URL mismatch' };
  }

  if (msg.type === 'REQUEST_PICKER_TOKEN') {
    if (record.state !== 'awaiting_token') {
      return { ok: false, error: 'Nonce already used to request token (replay rejected)' };
    }
    record.state = 'awaiting_result';
    await deps.saveNonces(nonces);

    const accessToken = await deps.getAccessToken();
    if (!accessToken) {
      delete nonces[msg.nonce];
      await deps.saveNonces(nonces);
      return { ok: false, error: 'Google Drive session is not signed in' };
    }
    return { ok: true, accessToken };
  }

  if (msg.type === 'PICKER_CANCELLED') {
    delete nonces[msg.nonce];
    await deps.saveNonces(nonces);
    return { ok: true };
  }

  if (msg.type === 'PICKER_FOLDER_SELECTED') {
    if (record.state !== 'awaiting_result') {
      return { ok: false, error: 'Invalid picker handshake state' };
    }
    delete nonces[msg.nonce];
    await deps.saveNonces(nonces);

    if (!isValidDriveId(msg.folderId)) {
      return { ok: false, error: 'Invalid Google Drive folder ID format' };
    }
    const driveId =
      msg.driveId !== undefined && msg.driveId !== null && msg.driveId !== ''
        ? isValidDriveId(msg.driveId)
          ? msg.driveId
          : null
        : null;
    const folderName = sanitizeFolderName(msg.folderName);

    await deps.onFolderSelected({
      folderId: msg.folderId,
      folderName,
      driveId,
    });
    return { ok: true };
  }

  return { ok: false, error: 'Unsupported external message type' };
}

export async function loadSessionPickerNonces(): Promise<Record<string, PickerNonceRecord>> {
  const res = await chrome.storage.session.get(STORAGE_KEYS.PICKER_NONCES);
  return (res[STORAGE_KEYS.PICKER_NONCES] as Record<string, PickerNonceRecord> | undefined) ?? {};
}

export async function saveSessionPickerNonces(
  map: Record<string, PickerNonceRecord>
): Promise<void> {
  await chrome.storage.session.set({ [STORAGE_KEYS.PICKER_NONCES]: map });
}
