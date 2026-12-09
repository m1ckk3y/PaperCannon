import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  server: {
    // Loopback by default: the dev server proxies /api to the backend, so
    // binding 0.0.0.0 exposed the whole dashboard (and the API) to the LAN with
    // Vite's DNS-rebinding protection disabled. Opt in explicitly for LAN use:
    // ARBITRAGE_FRONTEND_HOST=0.0.0.0 npm run dev
    host: process.env.ARBITRAGE_FRONTEND_HOST || '127.0.0.1',
    port: Number(process.env.ARBITRAGE_FRONTEND_PORT || 5173),
    // Only disable Vite's Host-header check when the user opted into LAN
    // binding; otherwise a DNS-rebinding page could reach the API proxy.
    allowedHosts: process.env.ARBITRAGE_FRONTEND_HOST ? true : undefined,
    proxy: {
      // Forward API calls to the FastAPI backend during development,
      // so the frontend can use a same-origin `/api` path. The proxy runs
      // server-side, so the backend may stay bound to loopback.
      '/api': {
        target: 'http://127.0.0.1:8000',
        changeOrigin: true,
      },
      '/health': {
        target: 'http://127.0.0.1:8000',
        changeOrigin: true,
      },
    },
  },
})
