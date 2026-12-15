// Google Drive folder picker for CourseSync (loaded by picker.html; kept external so the
// page CSP needs no 'unsafe-inline' for scripts).
'use strict';
(function () {
  // Production GCP Project Number (public identifier); API key passed via #hash from CourseSync Settings
  const DEFAULT_GCP_PROJECT_NUMBER = '293867263851';
  const DEFAULT_PICKER_API_KEY = '';

  const statusEl = document.getElementById('status');
  const errorEl = document.getElementById('error');
  const closeBtn = document.getElementById('closeBtn');
  closeBtn.addEventListener('click', () => window.close());

  let accessToken = null;
  let activeExtId = null;
  let activeNonce = null;

  function fail(msg) {
    accessToken = null;
    statusEl.textContent = 'Folder selection could not complete.';
    errorEl.textContent = msg;
    errorEl.style.display = 'block';
    closeBtn.style.display = 'inline-block';
  }

  window.addEventListener('beforeunload', () => {
    accessToken = null;
  });

  // Parse parameters strictly from URL #hash fragment (never sent to HTTP logs or Referer)
  const rawHash = window.location.hash.replace(/^#/, '');
  // Wipe fragment from address bar & history immediately
  try {
    window.history.replaceState(null, '', window.location.pathname);
  } catch (_) {}

  const params = new URLSearchParams(rawHash);
  const extId = params.get('extId') || '';
  const nonce = params.get('nonce') || '';
  const appId = params.get('appId') || DEFAULT_GCP_PROJECT_NUMBER;
  const apiKey = params.get('apiKey') || DEFAULT_PICKER_API_KEY;

  if (!/^[a-p]{32}$/.test(extId) || !/^[a-f0-9]{64}$/i.test(nonce)) {
    fail('Invalid or missing extension handshake parameters. Launch Picker from CourseSync Settings.');
    return;
  }
  if (!appId || !apiKey) {
    fail(
      'Missing Google Picker configuration. Close this window and click Use "UCL_Moodle_Sync" (or Create UCL_Moodle_Sync) instead.'
    );
    return;
  }
  if (!window.chrome || !chrome.runtime || typeof chrome.runtime.sendMessage !== 'function') {
    fail('This page must be opened from Google Chrome or a Chromium browser with CourseSync installed.');
    return;
  }

  activeExtId = extId;
  activeNonce = nonce;

  function sendToExtension(payload) {
    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage(activeExtId, payload, (response) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        resolve(response);
      });
    });
  }

  function waitForGapi(timeoutMs) {
    return new Promise((resolve, reject) => {
      const start = Date.now();
      (function poll() {
        if (window.gapi && typeof window.gapi.load === 'function') {
          resolve(window.gapi);
          return;
        }
        if (Date.now() - start > timeoutMs) {
          reject(new Error('Timed out loading Google Picker API script.'));
          return;
        }
        setTimeout(poll, 100);
      })();
    });
  }

  async function run() {
    try {
      // Step 1: Exchange single-use nonce for in-memory OAuth access token via externally_connectable IPC
      const tokenRes = await sendToExtension({
        type: 'REQUEST_PICKER_TOKEN',
        nonce: activeNonce,
      });
      if (!tokenRes || !tokenRes.ok || !tokenRes.accessToken) {
        throw new Error((tokenRes && tokenRes.error) || 'Extension declined Picker token handshake.');
      }
      accessToken = tokenRes.accessToken;

      statusEl.textContent = 'Opening Google Drive Folder Picker...';
      const gapi = await waitForGapi(10000);

      gapi.load('picker', {
        callback: () => {
          try {
            const foldersView = new google.picker.DocsView(google.picker.ViewId.FOLDERS)
              .setIncludeFolders(true)
              .setMimeTypes('application/vnd.google-apps.folder')
              .setSelectFolderEnabled(true)
              .setEnableDrives(true);

            const picker = new google.picker.PickerBuilder()
              .enableFeature(google.picker.Feature.SUPPORT_DRIVES)
              .setTitle('Select Destination Folder for CourseSync')
              .addView(foldersView)
              .setAppId(appId)
              .setDeveloperKey(apiKey)
              .setOAuthToken(accessToken)
              .setOrigin(window.location.origin)
              .setCallback(async (data) => {
                const action = data && data[google.picker.Response.ACTION];
                if (action === google.picker.Action.PICKED) {
                  const doc =
                    data[google.picker.Response.DOCUMENTS] &&
                    data[google.picker.Response.DOCUMENTS][0];
                  accessToken = null;
                  if (!doc) {
                    fail('No folder was returned by Google Picker.');
                    return;
                  }
                  const folderId = doc[google.picker.Document.ID];
                  const folderName = doc[google.picker.Document.NAME] || 'Google Drive Folder';
                  // `driveId` is not a documented Picker DocumentObject field; pass it only if it
                  // looks like a Drive ID. The extension also learns the shared drive ID from the
                  // folder's Drive metadata, so null here is safe.
                  const rawDriveId = typeof doc.driveId === 'string' ? doc.driveId : '';
                  const driveId = /^[A-Za-z0-9_-]{10,}$/.test(rawDriveId) ? rawDriveId : null;

                  const selRes = await sendToExtension({
                    type: 'PICKER_FOLDER_SELECTED',
                    nonce: activeNonce,
                    folderId,
                    folderName,
                    driveId,
                  });
                  if (!selRes || !selRes.ok) {
                    fail((selRes && selRes.error) || 'Failed to save selected folder to extension.');
                    return;
                  }
                  statusEl.textContent = `Selected "${folderName}". Returning to CourseSync...`;
                  setTimeout(() => window.close(), 400);
                } else if (action === google.picker.Action.CANCEL) {
                  accessToken = null;
                  await sendToExtension({
                    type: 'PICKER_CANCELLED',
                    nonce: activeNonce,
                  }).catch(() => {});
                  window.close();
                }
              })
              .build();

            picker.setVisible(true);
          } catch (err) {
            fail(err instanceof Error ? err.message : String(err));
          }
        },
      });
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err));
    }
  }

  void run();
})();
