import { expect, test } from '@playwright/test';

// Check the two rendered variants, not a frozen copy of the weekly prose.
for (const [path, width] of [['/portfolio', 1280], ['/portfolio/backend', 390]] as const) {
  test(`weekly portfolio preserves the backend profile at ${path}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 850 });
    const response = await page.goto(path);
    expect(response?.headers()['x-robots-tag']).toMatch(/noindex/i);
    await expect(page.locator('meta[name="robots"]')).toHaveAttribute('content', /noindex.*nofollow/i);
    await expect(page.locator('.occupation')).toContainText('백엔드 개발자');
    const hero = page.locator('.hero');
    for (const text of ['TypeScript', 'NestJS', '성적산출']) {
      await expect(hero).toContainText(text);
    }
    await expect(hero.locator('a[href="#side"]')).toBeVisible();
    await expect(hero.locator('a[href="#performance"]')).toContainText(/로컬|local/i);
    await expect(hero.locator('a[href="#integration"]')).toContainText('운영');
    await expect(page.locator('#experience')).toContainText(/컴패스팀[\s\S]*논술채점파트/);
    await expect(page.locator('#experience')).toContainText('답안지');
    await expect(page.locator('#education')).toContainText('SQLD');
    await expect(page.locator('#delivery .result')).toContainText(/시스템\s*부서/);
    await expect(page.locator('#delivery .result')).toContainText(/공유|동료|전파/);
    await expect(page.locator('#side .delivery-map')).toContainText('Argo CD');
    const side = await page.locator('#side').innerText();
    expect(side).toMatch(/p95/i);
    expect(side).toMatch(/초당|RPS/i);
    expect(side).toMatch(/시간|분간/);
    expect(await page.content()).not.toMatch(/01[016789][- ]?\d{3,4}[- ]?\d{4}\b|SQLD-\d{6,}/);

    for (const id of ['score-system', 'performance', 'integration', 'admissions', 'delivery']) {
      const article = page.locator('article#' + id);
      const summary = article.locator('.result');
      await expect(summary).toBeVisible();
      expect((await summary.innerText()).trim().length, id + ' summary').toBeLessThanOrEqual(220);
      const details = article.locator('details.technical');
      const body = details.locator('.case-body');
      await expect(body).toBeHidden();
      await details.locator('summary').click();
      await expect(body).toBeVisible();
      await details.locator('summary').click();
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  });
}
