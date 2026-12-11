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

  useEffect(() => {
    scrollToOptions = () => {
      optionsRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    };
    return demo.subscribe(() => {
      setFiles(demo.getVirtualFiles());
    });
  }, []);

  return (
    <div style={{ minHeight: '100vh', background: '#f6f7f8', color: '#18181b' }}>
      <header
        style={{
          background: '#ffffff',
          borderBottom: '1px solid #e4e4e7',
          padding: '10px 20px',
          position: 'sticky',
          top: 0,
          zIndex: 40,
        }}
      >
        <div
          style={{
            maxWidth: 1280,
            margin: '0 auto',
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
          }}
        >
          <div className="row" style={{ gap: 10 }}>
            <strong style={{ fontSize: 14 }}>CourseSync Preview</strong>
            <span className="muted">Simulated UCL Moodle environment</span>
          </div>

          <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
            <button className="btn btn-primary btn-sm" onClick={() => demo.setScenario('sync_now')}>
              Run sync
            </button>
            <button className="btn btn-sm" onClick={() => demo.setScenario('day0')}>
              Empty state
            </button>
            <button className="btn btn-sm" onClick={() => demo.setScenario('needs_login')}>
              Login expired
            </button>
            <button className="btn btn-sm" onClick={() => demo.setScenario('needs_verification')}>
              Verification prompt
            </button>
            <a
              href={EDGE_STORE_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="btn btn-sm"
              style={{ textDecoration: 'none' }}
            >
              Edge Add-ons ↗
            </a>
          </div>
        </div>
      </header>

      <div className="demo-grid" style={{ maxWidth: 1280 }}>
        <div style={{ width: '100%', maxWidth: 362, margin: '0 auto' }}>
          <div className="muted" style={{ marginBottom: 6 }}>
            Popup
          </div>
          <div
            style={{
              width: 360,
              maxWidth: '100%',
              background: '#ffffff',
              border: '1px solid #e4e4e7',
              borderRadius: 6,
              overflow: 'hidden',
              boxShadow: '0 4px 12px rgba(0, 0, 0, 0.04)',
            }}
          >
            <PopupApp />
          </div>

          <div
            className="card"
            style={{
              marginTop: 14,
              width: 360,
              maxWidth: '100%',
            }}
          >
            <div className="row-between" style={{ marginBottom: 6 }}>
              <strong style={{ fontSize: 12.5 }}>Output folder preview</strong>
              <span className="muted tnum">{files.length} files</span>
            </div>
            {files.length === 0 ? (
              <div className="muted" style={{ padding: '8px 0' }}>
                Click <strong>Sync Now</strong> to preview organized file paths.
              </div>
            ) : (
              <div
                style={{
                  maxHeight: 260,
                  overflowY: 'auto',
                  borderTop: '1px solid #e4e4e7',
                  paddingTop: 6,
                  fontSize: 11.5,
                  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                }}
              >
                {files.map((f) => (
                  <div
                    key={f.path}
                    style={{
                      padding: '4px 0',
                      borderBottom: '1px solid #f4f4f5',
                      wordBreak: 'break-all',
                    }}
                  >
                    <span>{f.path}</span>{' '}
                    <span className="muted">({formatSize(f.bytes)})</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        <div ref={optionsRef} style={{ minWidth: 0 }}>
          <div className="muted" style={{ marginBottom: 6 }}>
            Settings
          </div>
          <div
            style={{
              background: '#f6f7f8',
              border: '1px solid #e4e4e7',
              borderRadius: 6,
              overflow: 'hidden',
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
