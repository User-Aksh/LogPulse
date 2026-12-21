import { defineConfig } from 'vite';

export default defineConfig({
  server: {
    proxy: {
      '/logs': 'http://localhost:3000',
      '/auth': 'http://localhost:3000',
      '/health': 'http://localhost:3000',
    },
  },
});
