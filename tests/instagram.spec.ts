import { test, expect } from '@playwright/test';
import { humanType } from './../utils/humanType';

test('Login Instagram', async ({ page }) => {
  await page.goto('https://www.instagram.com/accounts/login/', { waitUntil: 'domcontentloaded' });

  // Esperar que aparezca el form
  await page.waitForSelector('input[name="username"]', { timeout: 15000 });

  // Usar tipeo humano en usuario y pass
  await humanType(page, 'input[name="username"]', process.env.INSTA_USER || '');
  await humanType(page, 'input[name="password"]', process.env.INSTA_PASS || '');

  // Esperar a que el botón se habilite
  const loginBtn = page.locator('button[type="submit"]');
  await expect(loginBtn).toBeEnabled({ timeout: 10000 });

  // Click login
  await loginBtn.click();

  // Esperar redirección
  await page.waitForTimeout(3000);
});
