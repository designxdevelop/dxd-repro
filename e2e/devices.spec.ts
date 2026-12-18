import { expect } from '@playwright/test'
import { randomUUID, X509Certificate } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { request } from 'node:https'
import { join } from 'node:path'
import { repository, screenshot, test } from './workspace.ts'

// Use the certificate from the disposable server as the only trusted TLS root.
function phone(origin: string, ca: Buffer, path: string, secret: string, clip?: Buffer) {
  return new Promise<{ status: number; data: Record<string, string> }>((resolve, reject) => {
    const req = request(origin + path, {
      ca, method: 'POST', headers: {
        Authorization: 'Bearer ' + secret,
        'Content-Type': 'video/mp4', 'Content-Length': clip?.length ?? 0,
        'X-Repro-Meta': Buffer.from(JSON.stringify({
          title: 'Device cart issue', notes: 'Recorded on a phone', markers: [{ atMs: 8100, text: 'See this total' }],
        })).toString('base64'),
      },
    }, response => {
      let content = ''
      response.setEncoding('utf8')
      response.on('data', part => { content += part })
      response.on('end', () => resolve({ status: response.statusCode!, data: JSON.parse(content) }))
    })
    req.on('error', reject)
    req.end(clip)
  })
}

test('pair from the browser, deliver one phone clip into its repo and revoke access', async ({ page, setup }) => {
  await page.goto(setup.origin)
  await repository(page, setup.repo)
  await page.goto(setup.origin + '/setup/devices?project=Storefront')
  const modal = page.getByRole('dialog')
  await expect(modal).toHaveAccessibleName('Phones & tablets')
  await expect(modal.getByRole('combobox', { name: 'On upload' })).toHaveValue('draft')
  await modal.getByRole('textbox', { name: 'Device name' }).fill('Lab phone')
  await modal.getByRole('combobox', { name: 'On upload' }).selectOption('codex')
  await expect(modal.getByText(/Each upload starts/)).toBeVisible()
  await screenshot(page, 'pair-setup')
  const result = page.waitForResponse(setup.origin + '/api/devices')
  await modal.getByRole('button', { name: 'Allow Codex & create code' }).click()
  const { link } = await (await result).json()
  const url = new URL(link)
  const origin = url.searchParams.get('origin')!
  const ca = await readFile(join(setup.root, 'data', 'capture-tls.pem'))
  expect(new X509Certificate(ca).fingerprint256.replaceAll(':', '').toLowerCase()).toEqual(url.searchParams.get('pin'))
  await expect(modal.getByRole('button', { name: 'Copy pairing link' })).toBeVisible()
  const res = await phone(origin, ca, '/capture/pair', url.searchParams.get('code')!)
  expect(res.status).toBe(201)
  expect(res.data).toMatchObject({ destination: 'codex', project: 'Storefront', apply: false })
  await expect(modal.getByText('Phone paired')).toBeVisible()
  await modal.getByRole('button', { name: 'Done' }).click()
  await expect(page).toHaveURL(setup.origin + '/')
  const id = randomUUID()
  const body = await readFile('public/example.mp4')
  const receipt = await phone(origin, ca, '/capture/recordings/' + id, res.data.token, body)
  expect(receipt.status).toBe(202)
  await expect.poll(async () => (await setup.read()).recordings[0]?.run?.state, { timeout: 15000 }).toBe('review')
  expect((await setup.read()).recordings[0]).toMatchObject({
    project: 'Storefront', notes: 'Recorded on a phone', id: receipt.data.id, markers: [{ atMs: 8100, text: 'See this total' }],
  })
  expect((await readFile(join(setup.root, 'calls.jsonl'), 'utf8')).trim().split('\n')).toHaveLength(1)
  await page.getByRole('button', { name: 'Settings' }).click()
  await modal.getByRole('button', { name: /Open Wi-Fi phone pairing/ }).click()
  await modal.getByRole('button', { name: 'Revoke Lab phone' }).click()
  await page.getByRole('button', { name: 'Revoke access' }).click()
  await expect(modal.getByText('Lab phone')).toHaveCount(0)
  expect((await setup.read()).devices).toHaveLength(0)
})

