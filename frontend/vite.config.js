import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { readFileSync } from 'node:fs'

const runtime = JSON.parse(readFileSync(new URL('../scripts/runtime.json', import.meta.url), 'utf8'))
const server = {
  host: runtime.frontend.host,
  port: runtime.frontend.port,
  strictPort: true,
}
const proxy = {
  '/api': {
    target: `http://${runtime.api.host}:${runtime.api.port}`,
    changeOrigin: false,
    ws: true,
  },
}
const trayShutdownPlugin = {
  name: 'karna-local-tray-shutdown',
  configurePreviewServer(previewServer) {
    const controlToken = process.env.KARNA_LOCAL_CONTROL_TOKEN || ''
    previewServer.middlewares.use((request, response, next) => {
      if (request.method !== 'POST' || request.url !== '/__karna/shutdown') return next()
      const remote = request.socket.remoteAddress || ''
      if (!controlToken || !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote) || request.headers['x-karna-local-token'] !== controlToken) {
        response.statusCode = 404
        response.end()
        return
      }
      response.statusCode = 200
      response.setHeader('Content-Type', 'application/json')
      response.end('{"status":"shutting_down"}')
      response.once('finish', () => { void previewServer.close() })
    })
  },
}

// The SPA always talks to /api. Vite proxies that to FastAPI locally, which
// keeps session cookies first-party and avoids CORS in development.
export default defineConfig({
  plugins: [react(), trayShutdownPlugin],
  server: { ...server, proxy },
  preview: { ...server, proxy },
})
