import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  // base relativa: os assets precisam resolver tanto em
  // /checkout/cs_... quanto em /pagflux-embed/checkout/cs_... . Com base
  // absoluta ('/'), o proxy teria que reescrever cada caminho no HTML.
  base: './',
  build: { outDir: '../api/public', emptyOutDir: true },
});
