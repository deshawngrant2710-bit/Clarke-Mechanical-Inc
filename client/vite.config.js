import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

export default defineConfig({
  plugins: [react(), tailwindcss()],
  // Stamp every build with the moment it was made, so each phone can show (and report)
  // exactly which version of the app it is running.
  define: { __APP_BUILD__: JSON.stringify(new Date().toISOString()) },
  server: {
    proxy: {
      '/api': 'http://localhost:3001',
      '/uploads': 'http://localhost:3001',
    }
  }
})
