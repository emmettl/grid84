import { test, expect } from './fixtures'

test('the front page keeps heavy routes out of its initial download and can navigate to the atlas', async ({ page }) => {
  const scripts: Array<Promise<number>> = []
  page.on('response', (response) => {
    if (response.request().resourceType() === 'script' && response.url().endsWith('.js')) {
      scripts.push(response.body().then((body) => body.byteLength))
    }
  })
  await page.goto('/#/')
  await expect(page.locator('.front')).toBeVisible()
  // Uncompressed JS: enough headroom for the shell, too little for the map engine.
  expect((await Promise.all(scripts)).reduce((sum, bytes) => sum + bytes, 0)).toBeLessThan(350_000)
  await page.getByRole('navigation', { name: 'Views' }).getByRole('link', { name: 'Atlas', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Orbital standby' })).toBeVisible()
  await expect(page.getByRole('alert')).toBeHidden()
})

test('a failed route download offers reload and leaves navigation available', async ({ page }) => {
  await page.route('**/assets/AccuracyLab-*.js', (route) => route.abort())
  await page.goto('/#/lab/accuracy')
  await expect(page.getByRole('alert')).toContainText('This page could not be loaded')
  await expect(page.getByRole('button', { name: 'Reload the page' })).toBeVisible()
  await page.getByRole('navigation', { name: 'Views' }).getByRole('link', { name: 'Grid/84', exact: true }).click()
  await expect(page.locator('.front')).toBeVisible()
  await expect(page.getByRole('alert')).toBeHidden()
})

test('lazy study variants and chart routes load and retain the right titles', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  for (const route of ['#/study/siop62-alert/2', '#/study/cuba-62/general', '#/study/britain-80/strath']) {
    await page.goto(`/${route}`)
    await expect(page.getByRole('region', { name: 'Study clock' })).toBeVisible()
    await expect(page.getByRole('alert')).toBeHidden()
  }
  await page.goto('/#/lab/accuracy')
  await expect(page.locator('.lab-hud')).toBeVisible()
  await expect(page).toHaveTitle('Grid/84 · Accuracy lab')
  await page.goto('/#/lab/evidence')
  await expect(page.getByRole('region', { name: 'Study clock' })).toBeVisible()
  await expect(page).toHaveTitle('Grid/84 · Evidence lab')
  expect(errors).toEqual([])
})

test('a dense historical grid uses one exposure worker and still computes outcomes', async ({ page, context }) => {
  const { gzipSync } = await import('node:zlib')
  const meta = {
    dataset: 'DENSE POOL SPECIMEN', variable: 'popc', year: 1961,
    width: 360, height: 180, cellSize: 1, west: -180, south: -90,
    encoding: 'float32-le row-major from north-west, gzip',
    totalPopulation: 64_800_000, source: 'Synthetic browser fixture', licence: 'none',
  }
  const binary = gzipSync(Buffer.from(new Float32Array(meta.width * meta.height).fill(1_000).buffer))
  let downloads = 0
  await context.route('**/data/hyde/popc_1961.*', async (route) => {
    if (route.request().url().endsWith('.json')) return route.fulfill({ json: meta })
    downloads++
    return route.fulfill({ contentType: 'application/octet-stream', body: binary })
  })
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.goto('/#/study/siop62-alert/2')
  const outcome = page.getByRole('region', { name: 'Aggregate outcome' })
  await expect(outcome).toContainText('DENSE POOL SPECIMEN 1961')
  expect(downloads).toBe(1)
  await expect.poll(() => page.workers().filter((worker) => worker.url().includes('exposure.worker')).length).toBe(1)
  await page.getByRole('slider', { name: 'Scrub study time' }).press('End')
  await expect.poll(async () => Number(await outcome.getByRole('progressbar').getAttribute('aria-valuenow')), { timeout: 45_000 }).toBeGreaterThan(0)
  // Nothing has gone off when the study opens, so going back there leaves nobody counted, by either method.
  await page.getByRole('slider', { name: 'Scrub study time' }).press('Home')
  await expect(outcome.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '0')
  await expect(outcome.locator('.two-numbers strong').first()).toHaveText('0')
  await expect(outcome).not.toContainText('in the union')
  expect(errors).toEqual([])
})

test('the arcs come back after the browser takes the graphics context away', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.goto('/#/study/siop62-alert/2')
  const canvas = page.locator('canvas.maplibregl-canvas')
  const clock = page.getByRole('region', { name: 'Study clock' })
  await clock.getByRole('button', { name: 'keep' }).click()
  const picture = async () => (await canvas.screenshot({ animations: 'disabled' })).toString('base64')
  // Settle on a held picture that has the flown paths in it.
  const empty = await picture()
  await page.getByRole('slider', { name: 'Scrub study time' }).press('End')
  let before = ''
  await expect.poll(async () => {
    const last = before
    before = await picture()
    return before !== empty && before === last
  }, { timeout: 30_000 }).toBe(true)

  await canvas.evaluate(async (element: HTMLCanvasElement) => {
    const extension = element.getContext('webgl2')!.getExtension('WEBGL_lose_context')!
    const restored = new Promise((resolve) => element.addEventListener('webglcontextrestored', resolve, { once: true }))
    extension.loseContext()
    await new Promise((resolve) => setTimeout(resolve, 300))
    extension.restoreContext()
    await restored
  })
  await expect.poll(async () => (await picture()) === before, { timeout: 30_000 }).toBe(true)

  // The study's clock survived the interruption too.
  await clock.getByRole('button', { name: 'RESET' }).click()
  const time = clock.locator('.clock-time')
  const held = await time.textContent()
  await clock.getByRole('button', { name: 'RUN' }).click()
  await expect(time).not.toHaveText(held!)
  expect(errors).toEqual([])
})
