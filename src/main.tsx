import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource/space-grotesk/400.css';
import '@fontsource/space-grotesk/500.css';
import '@fontsource/space-grotesk/600.css';
import '@fontsource/space-grotesk/700.css';
import './index.css';
import App from './App.tsx';
import { QuickDrawer } from './components/QuickDrawer.tsx';
import { initDesktopBridge } from './lib/desktop-bridge';

if (typeof window !== 'undefined') {
  window.addEventListener('contextmenu', (e) => {
    e.preventDefault();
  });
}

const isDrawerView =
  typeof window !== 'undefined' &&
  new URLSearchParams(window.location.search).get('view') === 'drawer';

void initDesktopBridge().then(() => {
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      {isDrawerView ? <QuickDrawer /> : <App />}
    </StrictMode>,
  );
});
