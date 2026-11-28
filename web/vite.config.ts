import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// Same paths as web/nginx.conf, so `npm run dev` talks to the compose services without CORS.
const strip = (prefix: string, target: string) => ({ target, changeOrigin: true, rewrite: (p: string) => p.slice(prefix.length) })

export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      '/api/workflow': strip('/api/workflow', 'http://localhost:4001'),
      '/api/certificate': strip('/api/certificate', 'http://localhost:4002'),
      '/api/verification': strip('/api/verification', 'http://localhost:4004'),
    },
  },
})
