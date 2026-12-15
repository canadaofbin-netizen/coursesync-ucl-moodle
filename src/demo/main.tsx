import React, { useEffect, useRef } from 'react';
import ReactDOM from 'react-dom/client';
import { installDemoChromeMock } from './mockChrome';
import { PopupApp } from '../ui/popup/PopupApp';
import { OptionsApp } from '../ui/options/OptionsApp';
import '../ui/styles.css';

const CHROME_STORE_URL =
  'https://chromewebstore.google.com/detail/coursesync-for-ucl-moodle/hdkdmgioloffoldbloohehfjdjbdghoo';
const EDGE_STORE_URL =
  'https://microsoftedge.microsoft.com/addons/detail/coursesync-for-ucl-moodle/gnglnkmoiheahjhdnfiljgdplmpnlmla';

let scrollToOptions: () => void = () => {};
const demo = installDemoChromeMock(() => scrollToOptions(), { initialScenario: 'day0' });

const DemoPlayground: React.FC = () => {
  const optionsRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    scrollToOptions = () => {
      optionsRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    };
  }, []);

  return (
    <div style={{ minHeight: '100vh', background: '#f6f7f8', color: '#18181b' }}>
      <header
        className="demo-topbar"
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
            <button className="btn btn-primary btn-sm" onClick={() => demo.setScenario('day0')}>
              Setup wizard (Step 1)
            </button>
            <button className="btn btn-sm" onClick={() => demo.setScenario('sync_now')}>
              Run sync
            </button>
            <button
              className="btn btn-sm"
              style={{ borderColor: '#fde68a', background: '#fffbeb', color: '#92400e' }}
              onClick={() => demo.setScenario('needs_login')}
            >
              Login expired
            </button>
            <button
              className="btn btn-sm"
              style={{ borderColor: '#c7d2fe', background: '#eef2ff', color: '#3730a3' }}
              onClick={() => demo.setScenario('needs_verification')}
            >
              Verification prompt
            </button>
            <a
              href={CHROME_STORE_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="btn btn-sm"
              style={{ textDecoration: 'none' }}
            >
              Chrome Web Store ↗
            </a>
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
