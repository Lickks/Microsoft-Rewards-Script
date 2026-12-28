/* global window */

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import test from 'node:test'
import { chromium } from 'patchright'

import { openSessionTabs, parseSessionArgs, readBrowserSession } from './browserSession.js'
import { parsePlatforms, runPlatform, withManualBrowser } from './manualLogin.js'
import { parseOutlookArgs, resolveOutlookAccount } from './outlook.js'
import { launchSessionBrowser, personalDbPath, useOutlook, withPersonalMailbox } from './outlookSession.js'
import {
    ensureSessionSchema,
    listSessionRows,
    loadAccountsFromEnv,
    loadSessionRow,
    openSessionDb,
    saveSessionRow,
    selectAccount
} from '../utils.js'

const options = parseOutlookArgs(['User@Outlook.com'])
const mailUrl = 'https://outlook.live.com/mail/0/inbox'

test(
    'Windows interactive fallback is limited to Outlook startup errors',
    { skip: process.platform !== 'win32' },
    async t => {
        const settings = { headless: false, args: ['--mute-audio'] }
        const executablePath = path.join(process.env.ProgramFiles, 'Google', 'Chrome', 'Application', 'chrome.exe')
        const exists = fs.existsSync
        t.mock.method(fs, 'existsSync', file => file === executablePath || exists(file))
        let error = new Error('browserType.launch: spawn UNKNOWN')
        const launch = t.mock.method(chromium, 'launch', async opts => {
            if (!opts.executablePath) throw error
            return opts
        })
        await assert.rejects(launchSessionBrowser(false, settings), /spawn UNKNOWN/)
        assert.equal(launch.mock.callCount(), 1)
        assert.deepEqual(await launchSessionBrowser(true, settings), { ...settings, executablePath })
        error = new Error('unrelated error')
        await assert.rejects(launchSessionBrowser(true, settings), /unrelated error/)
        assert.equal(launch.mock.callCount(), 4)
    }
)

test('sparse account numbers select the configured slot and respect per-account Outlook settings', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'outlook-env-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    t.mock.method(process, 'cwd', () => dir)
    const previousEnv = process.env
    process.env = {}
    t.after(() => {
        process.env = previousEnv
    })
    fs.writeFileSync(
        path.join(dir, '.env'),
        `ACCOUNT_782_EMAIL=first@example.com\nACCOUNT_785_EMAIL=${options.email}\nACCOUNT_785_OUTLOOK=true\n`
    )
    const accounts = loadAccountsFromEnv(dir)
    const chosen = selectAccount(accounts, parseSessionArgs(['785']))
    assert.equal(chosen.outlook, true)
    assert.equal(chosen.email, options.email)
    assert.equal(selectAccount(accounts, parseSessionArgs(['--account', '782'])).outlook, false)
    assert.equal(selectAccount(accounts, parseSessionArgs(['--email', options.email])), chosen)
    assert.equal(resolveOutlookAccount(accounts, parseOutlookArgs(['785', '--fresh'])).email, options.email)
    assert.throws(() => selectAccount(accounts, parseSessionArgs(['784'])), /ACCOUNT_784_EMAIL/)
    for (const args of [['0'], ['--account'], ['--account', '785', options.email], ['785', '--email', options.email]]) {
        assert.throws(() => parseSessionArgs(args))
    }
})

test('standalone Outlook resolves desktop login by slot or address without changing other accounts', () => {
    const accounts = [
        { slot: 2, email: 'other@example.com', outlook: false },
        { slot: 8, email: 'User@Outlook.com', outlook: true, langCode: 'en-US' }
    ]
    const fresh = parseOutlookArgs(['8', '--fresh'])
    assert.deepEqual(fresh, { slot: 8, platform: 'desktop', fresh: true, service: options.service })
    const account = resolveOutlookAccount(accounts, fresh)
    assert.equal(account.email, options.email)
    assert.equal(account.langCode, 'en-US')
    assert.equal(account.outlook, true)
    assert.deepEqual(resolveOutlookAccount(accounts, parseOutlookArgs(['--account', '8'])), account)
    assert.deepEqual(resolveOutlookAccount(accounts, options), account)
    assert.equal(resolveOutlookAccount([], options).email, options.email)
    assert.throws(() => resolveOutlookAccount(accounts, parseOutlookArgs(['7'])), /ACCOUNT_7_EMAIL/)
    assert.throws(() => resolveOutlookAccount([{ slot: 8, email: 'invalid' }], fresh), /邮箱地址/)
    for (const args of [['0'], ['8', '2'], ['--account', '8', options.email], ['8', '--email', options.email]]) {
        assert.throws(() => parseOutlookArgs(args))
    }
})

test('paired restore keeps Rewards sign-in and only adds mailbox-specific state', () => {
    const shared = { domain: '.live.com', value: 'shared' }
    const mail = { domain: 'outlook.live.com', value: 'mail' }
    const origin = { origin: 'https://outlook.live.com' }
    const base = { cookies: [shared], origins: [] }
    const extra = {
        cookies: [mail, { domain: '.live.com', value: 'other' }, { domain: '.bing.com' }],
        origins: [origin, { origin: 'https://login.live.com' }]
    }
    assert.deepEqual(withPersonalMailbox(base, extra), { cookies: [shared, mail], origins: [origin] })
    assert.deepEqual(base, { cookies: [shared], origins: [] })
})

test('legacy mobile Outlook data is ignored even when desktop Rewards is missing', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'outlook-legacy-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    const dbPath = path.join(dir, 'sessions.db')
    const mailPath = personalDbPath(dbPath)
    const { email } = options
    const state = { cookies: [{ domain: '.bing.com', name: 'rewards' }], origins: [] }
    const oldMail = { cookies: [{ domain: 'outlook.live.com', name: 'legacy' }], origins: [] }
    for (const [filename, data] of [
        [dbPath, state],
        [mailPath, oldMail]
    ]) {
        const db = openSessionDb(filename)
        try {
            ensureSessionSchema(db)
            saveSessionRow(db, email, 'mobile', data, null)
        } finally {
            db.close()
        }
    }
    const platforms = ['desktop', 'mobile']
    for (const request of [{ paired: true }, { outlook: true }]) {
        const mobile = readBrowserSession(dbPath, email, platforms, request)
        assert.equal(mobile.platform, 'mobile')
        assert.equal(mobile.openOutlook, false)
        assert.deepEqual(mobile.storageState, state)
    }
    const db = openSessionDb(dbPath)
    try {
        saveSessionRow(db, email, 'desktop', state, null)
    } finally {
        db.close()
    }
    const desktop = readBrowserSession(dbPath, email, platforms, { paired: true })
    assert.equal(desktop.platform, 'desktop')
    assert.equal(desktop.openOutlook, true)
    assert.deepEqual(desktop.storageState, state)
    assert.equal(readBrowserSession(dbPath, email, platforms).openOutlook, false)
    const mailDb = openSessionDb(mailPath, { readonly: true })
    try {
        assert.deepEqual(loadSessionRow(mailDb, email, 'mobile').storageState, oldMail)
    } finally {
        mailDb.close()
    }
})

test(
    'offline --platform both saves Rewards twice but opens and saves Outlook only on desktop',
    { timeout: 30000 },
    async t => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'outlook-pair-'))
        t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
        const dbPath = path.join(dir, 'sessions.db')
        const account = {
            email: 'User@Outlook.com',
            outlook: true,
            proxy: {},
            langCode: 'en-US',
            geoLocale: 'auto',
            saveFingerprint: { mobile: true, desktop: true }
        }
        const launch = chromium.launch.bind(chromium)
        const mailVisits = []
        t.mock.method(chromium, 'launch', async opts => {
            const browser = await launch({ ...opts, headless: true })
            const create = browser.newContext.bind(browser)
            t.mock.method(browser, 'newContext', async settings => {
                const context = await create({ ...settings, offline: true })
                await context.route('**/*', route => {
                    const url = new URL(route.request().url())
                    if (url.hostname === 'rewards.bing.com') {
                        return route.fulfill({
                            contentType: 'text/html',
                            body: '<script>history.replaceState(null,"","/");document.cookie="rewards=yes; path=/"</script>'
                        })
                    }
                    if (url.hostname === 'outlook.live.com') {
                        if (route.request().isNavigationRequest()) {
                            mailVisits.push({ mobile: !!settings.isMobile, pages: context.pages().length })
                        }
                        return route.fulfill({
                            contentType: 'text/html',
                            body: '<script>document.cookie="mail=yes; path=/";localStorage.setItem("test","ok")</script>'
                        })
                    }
                    return route.abort()
                })
                return context
            })
            return browser
        })
        const input = Readable.from(['\n'])
        for (const platform of parsePlatforms('both')) {
            await runPlatform({ account, dbPath, platform, config: { globalTimeout: '10s' } }, input)
            if (platform === 'mobile') {
                assert.equal(input.readableDidRead, false)
                assert.equal(fs.existsSync(personalDbPath(dbPath)), false)
                assert.deepEqual(mailVisits, [])
                assert.ok(readBrowserSession(dbPath, account.email, ['mobile']).storageState)
            }
        }
        assert.deepEqual(mailVisits, [{ mobile: false, pages: 2 }])
        const rewards = openSessionDb(dbPath, { readonly: true })
        const outlook = openSessionDb(personalDbPath(dbPath), { readonly: true })
        try {
            const desktop = loadSessionRow(rewards, account.email, 'desktop')
            const mail = loadSessionRow(outlook, account.email.toLowerCase(), 'desktop')
            assert.equal(loadSessionRow(outlook, account.email.toLowerCase(), 'mobile'), null)
            assert.deepEqual(mail.fingerprint, desktop.fingerprint)
            assert.deepEqual(
                desktop.storageState.cookies.map(c => c.name),
                ['rewards']
            )
            assert.deepEqual(
                mail.storageState.cookies.map(c => c.name),
                ['mail']
            )
        } finally {
            rewards.close()
            outlook.close()
        }
        const platforms = ['desktop', 'mobile']
        const paired = readBrowserSession(dbPath, account.email, platforms, { paired: true })
        assert.equal(paired.platform, 'desktop')
        assert.equal(paired.openOutlook, true)
        assert.deepEqual(
            paired.storageState.cookies.map(c => c.name),
            ['rewards', 'mail']
        )
        assert.equal(
            paired.storageState.origins.find(o => o.origin === 'https://outlook.live.com').localStorage[0].value,
            'ok'
        )
        assert.equal(readBrowserSession(dbPath, account.email, platforms).platform, 'desktop')
        const mobile = readBrowserSession(dbPath, account.email, ['mobile'], { paired: true })
        assert.equal(mobile.openOutlook, false)
        assert.deepEqual(
            mobile.storageState.cookies.map(c => c.name),
            ['rewards']
        )
        assert.equal(readBrowserSession(dbPath, 'other@example.com', platforms, { paired: true }), undefined)
    }
)

test('open-session accepts a single account and only opens Outlook on request', () => {
    assert.deepEqual(parseSessionArgs([options.email]), {
        email: options.email,
        platforms: ['desktop', 'mobile'],
        outlook: false
    })
    assert.equal(parseSessionArgs([options.email, '--outlook']).outlook, true)
    assert.deepEqual(parseSessionArgs(['--outlook', '--email', options.email, '--platform', 'mobile']), {
        email: options.email,
        platforms: ['mobile'],
        outlook: true
    })
    assert.throws(() => parseSessionArgs(['--outlook']))
    assert.throws(() => parseSessionArgs([options.email, '--outlook=false']))
    assert.throws(() => parseSessionArgs([options.email, '--outlook', 'someone@example.com']))
})

test('offline Rewards and Outlook open as tabs of one context, even if one navigation fails', async t => {
    const browser = await chromium.launch({ headless: true })
    t.after(() => browser.close())
    const context = await browser.newContext({ offline: true })
    let failRewards = false
    await context.route('**/*', route => {
        if (failRewards && route.request().url().startsWith('https://rewards.bing.com/')) return route.abort()
        return route.fulfill({ contentType: 'text/html', body: '<main>Offline</main>' })
    })
    await openSessionTabs(context, false)
    assert.deepEqual(
        context.pages().map(page => page.url()),
        ['https://rewards.bing.com/']
    )
    await context.pages()[0].close()

    await openSessionTabs(context, true)
    assert.equal(browser.contexts().length, 1)
    assert.deepEqual(
        context.pages().map(page => page.url()),
        ['https://rewards.bing.com/', 'https://outlook.live.com/mail/']
    )
    const [rewards, outlook] = context.pages()
    await outlook.close()
    assert.equal(rewards.isClosed(), false)
    await rewards.close()

    failRewards = true
    await openSessionTabs(context, true)
    assert.equal(context.pages().length, 2)
    assert.equal(context.pages()[1].url(), 'https://outlook.live.com/mail/')
})

test('personal and work mailboxes use different files from Rewards', () => {
    assert.equal(options.email, 'user@outlook.com')
    assert.equal(options.service.file, 'outlook.db')
    assert.equal(options.platform, 'desktop')
    const work = parseOutlookArgs(['--work', '--email', options.email, '--platform', 'desktop', '--fresh'])
    assert.equal(work.service.file, 'outlook-work.db')
    assert.equal(work.fresh, true)
    assert.equal(work.platform, 'desktop')
    assert.throws(() => parseOutlookArgs(['--platform', 'mobile', options.email]), /桌面端/)
    assert.throws(() => parseOutlookArgs(['--work', options.email, '--platform', 'mobile']), /桌面端/)
    assert.throws(() => parseOutlookArgs(['--platform', 'both', options.email]))
    assert.throws(() => parseOutlookArgs(['--fresh']))
    assert.throws(() => parseOutlookArgs([options.email, '--unknown']))
})

function fakePage(url, address = options.email) {
    const page = Object.assign(new EventEmitter(), {
        goto: async () => {},
        isClosed: () => false,
        url: () => url,
        locator: () => ({ allTextContents: async () => [address] }),
        context: () => ({
            pages: () => [page],
            storageState: async () => ({
                cookies: [{ domain: '.live.com' }, { domain: 'other.example' }],
                origins: [{ origin: 'https://outlook.live.com' }, { origin: 'https://other.example' }]
            })
        })
    })
    return page
}

test('rejects login pages, wrong service, unrelated sites, wrong email and empty sessions', async () => {
    const empty = fakePage(mailUrl)
    empty.context = () => ({ pages: () => [empty], storageState: async () => ({ cookies: [], origins: [] }) })
    for (const page of [
        fakePage('https://login.live.com/'),
        fakePage('https://outlook.live.com/owa/'),
        fakePage('https://outlook.office.com/mail/'),
        fakePage('https://outlook.live.com.example.org/mail/'),
        fakePage('http://outlook.live.com/mail/'),
        fakePage(mailUrl, 'different@example.com'),
        empty
    ]) {
        await useOutlook({ page, save: assert.fail }, options, Readable.from(['\n']))
    }
})

test('sign-in can open a work mailbox in a second tab, but ambiguous tabs do not save', async () => {
    const work = parseOutlookArgs([options.email, '--work'])
    const page = fakePage('https://login.microsoftonline.com/')
    const context = page.context()
    const mailbox = fakePage('https://outlook.cloud.microsoft/mail/inbox')
    const tabs = [page, mailbox]
    page.context = () => ({ ...context, pages: () => tabs })
    const saves = []
    await useOutlook({ page, save: state => saves.push(state) }, work, Readable.from(['\n']))
    assert.equal(saves.length, 1)
    tabs.push(fakePage('https://outlook.office.com/mail/'))
    await useOutlook({ page, save: assert.fail }, work, Readable.from(['\n']))
})

test('a closed window without confirmation never saves', async () => {
    const page = fakePage(mailUrl)
    const input = new PassThrough()
    const done = useOutlook({ page, save: assert.fail }, options, input)
    setImmediate(() => page.emit('close'))
    await done
    assert.equal(page.listenerCount('close'), 0)
})

test('confirmation includes only mailbox and sign-in data', async () => {
    const page = fakePage(mailUrl)
    const saves = []
    await useOutlook({ page, save: state => saves.push(state) }, options, Readable.from(['\r\n']))
    assert.deepEqual(saves, [{ cookies: [{ domain: '.live.com' }], origins: [{ origin: 'https://outlook.live.com' }] }])
})

test('offline Chromium and SQLite round trip, including fresh cancellation', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'outlook-test-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    const dbPath = path.join(dir, options.service.file)
    const account = {
        email: options.email,
        proxy: {},
        langCode: 'en-US',
        geoLocale: 'auto',
        saveFingerprint: { desktop: true }
    }
    const args = { ...options, account, config: { globalTimeout: '10s' }, dbPath }
    const launch = chromium.launch.bind(chromium)
    t.mock.method(chromium, 'launch', opts => launch({ ...opts, headless: true }))
    const origin = new URL(mailUrl).origin
    const run = (fresh, fn) =>
        withManualBrowser({ ...args, fresh }, async session => {
            const context = session.page.context()
            await context.setOffline(true)
            await context.route('**/*', route => route.fulfill({ contentType: 'text/html', body: '<main>Test</main>' }))
            await fn(session, context)
        })

    await run(false, async (session, context) => {
        await context.addCookies([{ name: 'test', value: 'offline', url: origin }])
        await session.page.goto(mailUrl)
        await session.page.evaluate(() => window.localStorage.setItem('example', 'value'))
        await useOutlook(session, options, Readable.from(['\n']))
    })
    const db = openSessionDb(dbPath, { readonly: true })
    try {
        assert.equal(listSessionRows(db).length, 1)
        assert.ok(loadSessionRow(db, options.email, 'desktop').fingerprint)
        assert.equal(loadSessionRow(db, options.email, 'mobile'), null)
        assert.equal(loadSessionRow(db, 'someone@example.com', 'desktop'), null)
    } finally {
        db.close()
    }
    await run(true, async (session, context) => {
        assert.deepEqual(await context.cookies(), [])
        await useOutlook(session, options, Readable.from([]))
    })
    await run(false, async (session, context) => {
        assert.equal((await context.cookies(origin)).find(cookie => cookie.name === 'test')?.value, 'offline')
        await session.page.goto(mailUrl)
        assert.equal(await session.page.evaluate(() => window.localStorage.getItem('example')), 'value')
    })
})
