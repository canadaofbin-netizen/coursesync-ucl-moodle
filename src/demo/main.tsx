import React, { useEffect, useRef, useState } from 'react';
import ReactDOM from 'react-dom/client';
import { installDemoChromeMock, type VirtualFileEntry } from './mockChrome';
import { PopupApp } from '../ui/popup/PopupApp';
import { OptionsApp } from '../ui/options/OptionsApp';
import '../ui/styles.css';

const EDGE_STORE_URL =
  'https://microsoftedge.microsoft.com/addons/detail/coursesync-for-ucl-moodle/gnglnkmoiheahjhdnfiljgdplmpnlmla';

let scrollToOptions: () => void = () => {};
const demo = installDemoChromeMock(() => scrollToOptions());

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const DemoPlayground: React.FC = () => {
  const optionsRef = useRef<HTMLDivElement | null>(null);
  const [files, setFiles] = useState<VirtualFileEntry[]>(demo.getVirtualFiles());
  const [preset, setPreset] = useState(demo.getConfig().namingPreset);

  useEffect(() => {
    scrollToOptions = () => {
      optionsRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    };
    return demo.subscribe(() => {
      setFiles(demo.getVirtualFiles());
      setPreset(demo.getConfig().namingPreset);
    });
  }, []);

  return (
    <div style={{ minHeight: '100vh', background: '#f1f5f9', color: '#0f172a' }}>
      <header
        style={{
          background: '#ffffff',
          borderBottom: '1px solid #e2e8f0',
          padding: '12px 20px',
          position: 'sticky',
          top: 0,
          zIndex: 40,
        }}
      >
        <div
          style={{
            maxWidth: 1360,
            margin: '0 auto',
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
          }}
        >
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <strong style={{ fontSize: 15 }}>CourseSync for UCL Moodle — Interactive Live Demo</strong>
              <span className="badge badge-running">v0.1.1 • Light Mode</span>
            </div>
            <div style={{ fontSize: 12, color: '#64748b', marginTop: 2 }}>
              Real extension Popup &amp; Settings UI running in-browser with simulated UCL 26/27 modules (no install or login required).
            </div>
          </div>

          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
            <button className="btn btn-primary btn-sm" onClick={() => demo.setScenario('sync_now')}>
              Run Demo Sync
            </button>
            <button className="btn btn-outline btn-sm" onClick={() => demo.setScenario('day0')}>
              Day-0 State
            </button>
            <button className="btn btn-outline btn-sm" onClick={() => demo.setScenario('needs_login')}>
              Moodle Login Expired
            </button>
            <button className="btn btn-outline btn-sm" onClick={() => demo.setScenario('needs_verification')}>
              Cloudflare Check
            </button>
            <a
              href={EDGE_STORE_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="btn btn-outline btn-sm"
              style={{ textDecoration: 'none' }}
            >
              Microsoft Edge Store ↗
            </a>
          </div>
        </div>
      </header>

      <div className="demo-grid">
        <div style={{ width: '100%', maxWidth: 396, margin: '0 auto' }}>
          <div
            style={{
              fontSize: 11.5,
              fontWeight: 600,
              color: '#475569',
              textTransform: 'uppercase',
              letterSpacing: '0.04em',
              marginBottom: 8,
            }}
          >
            1. Toolbar Popup Preview (380px)
          </div>
          <div
            style={{
              width: 380,
              maxWidth: '100%',
              background: '#f8fafc',
              border: '1px solid #cbd5e1',
              borderRadius: 12,
              overflow: 'hidden',
              boxShadow: '0 12px 28px rgba(15, 23, 42, 0.08)',
            }}
          >
            <PopupApp />
          </div>

          <div
            className="card"
            style={{
              marginTop: 16,
              width: 380,
              maxWidth: '100%',
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <strong style={{ fontSize: 13 }}>Simulated Synced Folder Output</strong>
              <span className="badge badge-idle">
                {preset === 'ucl_strict' ? 'UCL Strict Mode' : 'Clean Mirror'}
              </span>
            </div>
            <p className="muted" style={{ fontSize: 11.5, margin: '4px 0 10px' }}>
              Click <strong>Sync Now</strong> above (or toggle Naming Preset in Settings → Organization &amp; Ally) to inspect exact organized paths:
            </p>
            {files.length === 0 ? (
              <div
                style={{
                  padding: '14px 12px',
                  background: '#f8fafc',
                  border: '1px dashed #cbd5e1',
                  borderRadius: 8,
                  fontSize: 12,
                  color: '#64748b',
                  textAlign: 'center',
                }}
              >
                No files synced yet — click <strong>Sync Now</strong> or <strong>Run Demo Sync</strong>.
              </div>
            ) : (
              <div
                style={{
                  maxHeight: 280,
                  overflowY: 'auto',
                  background: '#f8fafc',
                  border: '1px solid #e2e8f0',
                  borderRadius: 8,
                  padding: '8px 10px',
                  fontSize: 11.5,
                  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                }}
              >
                {files.map((f) => (
                  <div
                    key={f.path}
                    style={{
                      padding: '4px 0',
                      borderBottom: '1px solid #f1f5f9',
                      wordBreak: 'break-all',
                    }}
                  >
                    <span style={{ color: f.kind === 'ally_pdf' ? '#1d4ed8' : f.kind === 'candidate_copy' ? '#059669' : '#0f172a' }}>
                      {f.path}
                    </span>{' '}
                    <span style={{ color: '#64748b' }}>({formatSize(f.bytes)})</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        <div ref={optionsRef} style={{ minWidth: 0 }}>
          <div
            style={{
              fontSize: 11.5,
              fontWeight: 600,
              color: '#475569',
              textTransform: 'uppercase',
              letterSpacing: '0.04em',
              marginBottom: 8,
            }}
          >
            2. Full Settings Page Preview (All 5 Tabs Interactive)
          </div>
          <div
            style={{
              background: '#f8fafc',
              border: '1px solid #cbd5e1',
              borderRadius: 12,
              overflow: 'hidden',
              boxShadow: '0 12px 28px rgba(15, 23, 42, 0.06)',
            }}
          >
            <OptionsApp />
          </div>
        </div>
      </div>
    </div>
  );
};

ReactDOM.createRoot(document.getElementById('demo-root')!).render(
  <React.StrictMode>
    <DemoPlayground />
  </React.StrictMode>
);
