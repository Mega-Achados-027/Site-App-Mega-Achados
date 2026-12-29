import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import fs from 'fs';
import path from 'path';
import {defineConfig} from 'vite';
import {VitePWA} from 'vite-plugin-pwa';

export default defineConfig(() => {
  return {
    plugins: [
      react(),
      tailwindcss(),
      VitePWA({
        registerType: 'autoUpdate',
        injectRegister: false,
        includeAssets: ['apple-touch-icon.png', 'pwa-192x192.png', 'pwa-512x512.png', 'pwa-maskable-512x512.png', 'icon.svg'],
        manifest: {
          id: '/',
          name: 'Mega Achados 027 — Bot de Promoções',
          short_name: 'Mega 027',
          description: 'Ofertas todos os dias: monitoramento de preços em tempo real com alertas no WhatsApp, notificações push e conversão automática de links de afiliados.',
          theme_color: '#09090B',
          background_color: '#07070A',
          display: 'standalone',
          start_url: '/',
          scope: '/',
          lang: 'pt-BR',
          icons: [
            {
              src: '/pwa-192x192.png',
              sizes: '192x192',
              type: 'image/png',
              purpose: 'any',
            },
            {
              src: '/pwa-512x512.png',
              sizes: '512x512',
              type: 'image/png',
              purpose: 'any',
            },
            {
              src: '/pwa-maskable-512x512.png',
              sizes: '512x512',
              type: 'image/png',
              purpose: 'maskable',
            },
          ],
        },
        workbox: {
          skipWaiting: true,
          clientsClaim: true,
          cleanupOutdatedCaches: true,
          maximumFileSizeToCacheInBytes: 512 * 1024,
          globPatterns: [
            'index.html',
            'assets/*.css',
            'manifest.webmanifest',
            'pwa-*.png',
            'apple-touch-icon.png',
            'icon.svg',
          ],
          globIgnores: [
            'assets/aistudio/**',
            'downloads/**',
            'favicon.png',
            '**/vendor-charts*.js',
            '**/app-bot-automation*.js',
            '**/app-comparison-views*.js',
          ],
          navigateFallbackDenylist: [/^\/api\//, /^\/ws/, /^\/__\//, /^\/health$/],
          runtimeCaching: [
            {
              urlPattern: /^https:\/\/fonts\.googleapis\.com\/.*/i,
              handler: 'CacheFirst',
              options: {
                cacheName: 'google-fonts-cache',
                expiration: {
                  maxEntries: 10,
                  maxAgeSeconds: 60 * 60 * 24 * 365,
                },
                cacheableResponse: {
                  statuses: [0, 200],
                },
              },
            },
            {
              urlPattern: /^https:\/\/fonts\.gstatic\.com\/.*/i,
              handler: 'CacheFirst',
              options: {
                cacheName: 'gstatic-fonts-cache',
                expiration: {
                  maxEntries: 10,
                  maxAgeSeconds: 60 * 60 * 24 * 365,
                },
                cacheableResponse: {
                  statuses: [0, 200],
                },
              },
            },
            {
              urlPattern:
                /^https:\/\/(lh3\.googleusercontent\.com|images-api\.mercadolibre\.com)\/.*/i,
              handler: 'StaleWhileRevalidate',
              options: {
                cacheName: 'product-images-cache',
                expiration: {
                  maxEntries: 200,
                  maxAgeSeconds: 60 * 60 * 24 * 7, // 7 days
                },
                cacheableResponse: {
                  statuses: [0, 200],
                },
              },
            },
          ],
        },
        devOptions: {
          enabled: true,
          type: 'module',
        },
      }),
      // Copies src/assets into dist/ so root-relative URLs like
      // "/src/assets/images/..." (e.g. generate_image output) still resolve
      // in production builds. Do not remove.
      {
        name: 'copy-unbundled-src-assets',
        apply: 'build',
        closeBundle(error?: Error): void {
          if (error) {
            return;
          }
          const distDir = path.resolve(import.meta.dirname, 'dist');
          const srcAssets = path.resolve(import.meta.dirname, 'src/assets');
          const distAssets = path.resolve(distDir, 'src/assets');
          if (fs.existsSync(distDir) && fs.existsSync(srcAssets)) {
            fs.cpSync(srcAssets, distAssets, {recursive: true, force: true});
          }
        },
      },
    ],
    resolve: {
      alias: {
        '@': path.resolve(import.meta.dirname, '.'),
      },
    },
    build: {
      chunkSizeWarningLimit: 600,
      modulePreload: {
        polyfill: true,
        resolveDependencies: (_filename, deps) =>
          deps.filter(
            (dep) =>
              !/(?:vendor-charts|app-bot-automation|app-comparison-views)/.test(dep),
          ),
      },
      rolldownOptions: {
        output: {
          codeSplitting: {
            groups: [
              {
                name: 'vendor-react',
                test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/,
                priority: 50,
              },
              {
                name: 'vendor-firestore',
                test: /node_modules[\\/]@firebase[\\/]firestore/,
                priority: 45,
              },
              {
                name: 'vendor-firebase',
                test: /node_modules[\\/](@firebase|firebase)[\\/]/,
                priority: 40,
              },
              {
                name: 'vendor-charts',
                test: /node_modules[\\/](recharts|d3-|victory-vendor|internmap|decimal\.js-light)[\\/]/,
                priority: 35,
              },
              {
                name: 'vendor-ui',
                test: /node_modules[\\/]lucide-react[\\/]/,
                priority: 30,
              },
              {
                name: 'vendor',
                test: /node_modules[\\/]/,
                priority: 20,
              },
              {
                name: 'app-bot-automation',
                test: /src[\\/]components[\\/](BotAutomationView|AdminWhatsAppDirectQrPanel|AdminWhatsAppForwarderView|AdminWhatsAppGroupMirrorPanel|AdminWhatsAppChannelMirrorPanel|AdminMercadoLivreConnector|WhatsAppWebhookTutorialPanel|WhatsAppConnectionHealthMonitor|MessagePerformanceMonitor|BotSyncStatusMonitor|AdminManualDealPublisherPanel)/,
                priority: 15,
              },
              {
                name: 'app-comparison-views',
                test: /src[\\/]components[\\/](TravelFlightsView|CustomerLinkCompareView|QuickCompareView|SavingsReportView|PriceHistoryPanel)/,
                priority: 12,
              },
            ],
          },
        },
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
