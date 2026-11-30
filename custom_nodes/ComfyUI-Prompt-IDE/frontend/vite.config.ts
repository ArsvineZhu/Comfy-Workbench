import vue from '@vitejs/plugin-vue'
import { defineConfig } from 'vite'

const moduleOutput = {
  chunkFileNames: 'assets/[name]-[hash].mjs',
  assetFileNames: 'assets/[name]-[hash][extname]',
}

export default defineConfig({
  base: './',
  plugins: [vue()],
  build: {
    target: 'es2023',
    outDir: '../web',
    emptyOutDir: true,
    rollupOptions: {
      input: 'src/main.ts',
      external: ['../../scripts/app.js', '../../scripts/api.js', '../../scripts/widgets.js'],
      output: { ...moduleOutput, entryFileNames: 'prompt-ide.js' },
    },
  },
  worker: {
    format: 'es',
    rollupOptions: { output: { ...moduleOutput, entryFileNames: 'assets/[name]-[hash].mjs' } },
  },
})
