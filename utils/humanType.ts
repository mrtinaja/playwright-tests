// utils/humanType.ts
import { Page } from '@playwright/test';

export async function humanType(page: Page, selector: string, text: string) {
  const input = page.locator(selector);
  await input.click(); // asegurar foco
  
  for (const char of text) {
    await page.keyboard.type(char, { delay: 80 + Math.floor(Math.random() * 120) });
  }
}
