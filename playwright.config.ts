// playwright.config.ts
import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  // Escaneo desde la raíz del repo
  testDir: '.',

  // Acepta ambas carpetas y sufijos comunes
  testMatch: [
    'test/**/*.spec.ts',
    'test/**/*.e2e.ts',
    'tests/**/*.spec.ts',
    'tests/**/*.e2e.ts',
    // Si todavía querés correr los ejemplos, dejá la línea de abajo:
    'tests-examples/**/*.spec.ts',
  ],

  // Para NO correr los ejemplos, descomentá esta línea:
  // testIgnore: ['tests-examples/**'],

  reporter: 'html',
  use: {
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
    video: 'off',
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    // Agregá firefox/webkit si los usás
  ],
});
