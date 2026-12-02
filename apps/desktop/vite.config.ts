import { fileURLToPath, URL } from 'node:url'
import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'

export default defineConfig({
  plugins: [vue()],
  resolve: {
    alias: {
      '@prompt-ide-ui': fileURLToPath(new URL('../../custom_nodes/ComfyUI-Prompt-IDE/frontend/src/ui', import.meta.url)),
    },
  },
  build: { outDir: 'dist', emptyOutDir: true },
})
