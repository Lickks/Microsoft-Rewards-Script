// Run in the built image with both engines installed. Only synthetic data is used.
const assert = require('node:assert/strict')
const { mkdtempSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { chromium } = require('patchright')
const { launchObscura } = require('../../dist/browser/Obscura')
const { saveStorageState, loadSession, closeSessionStore } = require('../../dist/util/SessionStore')

const cookie = { name: 'fixture', path: '/', secure: true, expires: -1, sameSite: 'Lax', httpOnly: false }
const fixture = {
    origins: [{ origin: 'https://auth.example.test', localStorage: [{ name: 'mode', value: 'fixture' }] }],
    cookies: [
        { ...cookie, domain: 'auth.example.test', value: 'host' },
        { ...cookie, domain: '.auth.example.test', value: 'domain' },
        { ...cookie, domain: '.example.test', value: 'parent' },
        { ...cookie, domain: 'auth.example.test', value: 'path', path: '/account' },
        { ...cookie, domain: 'auth.example.test', name: '__Host-test', value: 'private', httpOnly: true },
        {
            ...cookie,
            domain: '.example.test',
            name: 'persistent',
            value: 'saved',
            httpOnly: true,
            sameSite: 'None',
            expires: Math.floor(Date.now() / 1000) + 3600
        }
    ]
}

function sortedCookies(state) {
    return state.cookies
        .map(({ name, value, domain, path, secure, expires, sameSite, httpOnly }) => ({
            name,
            value,
            domain,
            path,
            secure,
            expires,
            sameSite,
            httpOnly
        }))
        .sort((a, b) => a.value.localeCompare(b.value))
}

test('Chromium → Obscura → Obscura → Chromium retains the browser session scope', async t => {
    const dir = mkdtempSync(path.join(tmpdir(), 'rewards-cookie-test-'))
    const email = 'test@example.invalid'
    t.after(() => {
        closeSessionStore()
        rmSync(dir, { recursive: true, force: true })
    })
    saveStorageState(dir, email, true, fixture)
    for (const engine of ['chromium', 'obscura', 'obscura', 'chromium']) {
        const browser = engine === 'chromium' ? await chromium.launch({ headless: true }) : await launchObscura()
        try {
            const { storageState } = loadSession(dir, email, true)
            const context = await browser.newContext({ storageState })
            const page = await context.newPage()
            await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: '<p>fixture</p>' }))
            const visible = async url => {
                await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 5000 })
                return page.evaluate(() =>
                    globalThis.document.cookie
                        .split(';')
                        .map(pair => pair.trim())
                        .filter(Boolean)
                        .sort()
                )
            }
            assert.deepEqual(
                await visible('https://auth.example.test/account'),
                ['fixture=domain', 'fixture=host', 'fixture=parent', 'fixture=path'],
                engine
            )
            assert.deepEqual(
                await visible('https://nested.auth.example.test/'),
                ['fixture=domain', 'fixture=parent'],
                engine
            )
            assert.deepEqual(await visible('https://other.example.test/'), ['fixture=parent'], engine)
            const snapshot = await context.storageState()
            assert.deepEqual(sortedCookies(snapshot), sortedCookies(fixture), engine)
            assert.deepEqual(snapshot.origins, fixture.origins, engine)
            saveStorageState(dir, email, true, snapshot)
            closeSessionStore()
            await page.goto('https://auth.example.test/', { waitUntil: 'domcontentloaded' })
            await page.evaluate(() => {
                globalThis.document.cookie = 'fixture=; Domain=auth.example.test; Path=/; Max-Age=0; Secure'
            })
            assert.deepEqual(await visible('https://auth.example.test/'), ['fixture=host', 'fixture=parent'], engine)
            await context.close()
        } finally {
            await browser.close()
        }
    }
})
