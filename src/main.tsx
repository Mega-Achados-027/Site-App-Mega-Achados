import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import {ErrorBoundary} from './components/ErrorBoundary.tsx';
import {AuthProvider} from './contexts/AuthContext.tsx';
import {WhatsappAdminProvider} from './contexts/WhatsappAdminContext.tsx';
import './index.css';

import {registerSW} from 'virtual:pwa-register';

if (typeof window !== 'undefined' && 'serviceWorker' in navigator) {
  let reloadedForSw = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (reloadedForSw) return;
    try {
      if (sessionStorage.getItem('megaachados_sw_reloaded') === '1') return;
      sessionStorage.setItem('megaachados_sw_reloaded', '1');
    } catch {
      // Ignore storage errors
    }
    reloadedForSw = true;
    window.location.reload();
  });

  const isJsContentType = (ct: string | null) =>
    /(?:javascript|ecmascript)/i.test(ct || '');

  void (async () => {
    try {
      const registrations = await navigator.serviceWorker.getRegistrations();
      for (const reg of registrations) {
        const scriptUrl =
          reg.active?.scriptURL || reg.waiting?.scriptURL || reg.installing?.scriptURL || '';
        if (import.meta.env.PROD && scriptUrl.includes('dev-sw.js')) {
          await reg.unregister().catch(() => {});
          continue;
        }
        if (!scriptUrl) continue;
        try {
          const probe = await fetch(scriptUrl, {cache: 'no-store'});
          if (probe.ok && isJsContentType(probe.headers.get('content-type'))) {
            await reg.update().catch(() => {});
          }
        } catch {
          // Ignore transient network errors when checking SW script
        }
      }

      const targetSwUrl = import.meta.env.DEV ? '/dev-sw.js?dev-sw' : '/sw.js';
      const swProbe = await fetch(targetSwUrl, {cache: 'no-store'});
      if (swProbe.ok && isJsContentType(swProbe.headers.get('content-type'))) {
        registerSW({
          immediate: true,
          onRegisterError() {
            // Ignore transient SW registration failures in restricted/preview contexts
          },
        });
      }
    } catch {
      // Ignore SW lookup issues in restricted browser contexts
    }
  })();
}

createRoot(document.getElementById('root')!).render(
  <ErrorBoundary>
    <AuthProvider>
      <WhatsappAdminProvider>
        <App />
      </WhatsappAdminProvider>
    </AuthProvider>
  </ErrorBoundary>,
);
