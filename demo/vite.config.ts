import * as path from 'node:path'
import { defineConfig } from 'vite'
import { ungen_plugin } from '../src/vite'

export default defineConfig({
  root: path.resolve(__dirname),
  plugins: [
    ungen_plugin({
      tsconfig: path.resolve(__dirname, '../tsconfig.json'),
      inspect_files: [path.resolve(__dirname, 'simulation.ts')],
      transform: {
        record_stats: true
      }
    })
  ],
  server: {
    host: '0.0.0.0',
    port: 8800,
    allowedHosts: true
  },
  build: {
    outDir: path.resolve(__dirname, 'dist'),
    emptyOutDir: true
  }
})
