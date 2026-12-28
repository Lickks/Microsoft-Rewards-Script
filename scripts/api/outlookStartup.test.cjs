const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { DatabaseSync } = require('node:sqlite')
const { chromium } = require('patchright')
require('ts-node/register/transpile-only')
const { createBot, account: base } = require('./rewardsPoints.fixture.cjs')
const { resolveAccountLocale } = require('../../src/util/Locale.ts')
const { validateAccounts } = require('../../src/util/Validator.ts')
const Browser = require('../../src/browser/Browser.ts').default
const outlook = require('../../src/browser/Outlook.ts')
const store = require('../../src/util/SessionStore.ts')

const account = {
    ...base,
    slot: 8,
    email: 'User@Outlook.com',
    outlook: true,
    password: '',
    recoveryEmail: '',
    proxy: { url: '', proxyHttp: false, port: 0, username: '', password: '' },
    saveFingerprint: { mobile: false, desktop: true }
}
const mail = 'outlook.live.com'
const cookie = (domain, value) => ({
    domain,
    name: 'sample',
    value,
    path: '/',
    expires: -1,
    httpOnly: true,
    secure: true,
    sameSite: 'Lax'
})
const stored = {
    cookies: [cookie(mail, 'old'), cookie('.live.com', 'not-for-rewards')],
    origins: [{ origin: 'https://' + mail, localStorage: [{ name: 'mail', value: 'old' }] }]
}

function fixture(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'outlook-startup-'))
    t.after(() => {
        store.closeSessionStore()
        fs.rmSync(dir, { recursive: true, force: true })
    })
    const { bot } = createBot(t)
    bot.config.sessionPath = dir
    bot.config.headless = true
    bot.config.proxy = { ignoreCertificateErrors: false }
    bot.utils.stringToNumber = () => 3000
    bot.accountLocale = resolveAccountLocale(account)
    return { bot, dir }
}

test('account validation retains the explicit Outlook opt-in, absent means off', () => {
    assert.equal(validateAccounts([account])[0].outlook, true)
    assert.equal(validateAccounts([{ ...account, outlook: undefined }])[0].outlook, false)
})

for (const [label, enabled, prewarm, tasks, expected] of [
    ['opted out', false, false, true, ['mobile', 'work', 'desktop']],
    ['default', undefined, false, false, ['mobile', 'work']],
    ['normal desktop', true, false, true, ['mobile', 'desktop', 'mail', 'work']],
    ['explicit prewarm', true, true, true, ['mobile', 'desktop', 'mail', 'work', 'desktop']],
    ['no desktop tasks', true, false, false, ['mobile', 'desktop', 'mail', 'work']],
    ['prewarm only', false, true, true, ['mobile', 'desktop', 'work', 'desktop']]
]) {
    test('startup order and one visit per account: ' + label, async t => {
        const { bot } = fixture(t)
        const order = []
        bot.config.prewarmDesktopLogin = prewarm
        bot.config.workers = { doDesktopSearch: tasks }
        const dashboard = bot.browser.func.getDashboardData
        bot.browser.func.getDashboardData = async () => {
            order.push('work')
            return dashboard()
        }
        bot.searchManager.getSearchPoints = async () => ({ doMobile: false, doDesktop: tasks })
        bot.searchManager.searchDesktop = async () => 0
        bot.login.login = async () => order.push(bot.isMobile ? 'mobile' : 'desktop')
        const launch = t.mock.method(bot.browserFactory, 'createBrowser')
        t.mock.method(outlook, 'refreshOutlook', async active => {
            assert.equal(active.isMobile, false)
            order.push('mail')
        })
        await bot.Main({ ...account, outlook: enabled })
        assert.deepEqual(order, expected)
        assert.equal(launch.mock.calls.filter(c => c.arguments[1] === true).length, enabled ? 1 : 0)
    })
}

test('a proxy that disables TLS verification never receives an Outlook session', async t => {
    const { bot } = fixture(t)
    bot.config.proxy.ignoreCertificateErrors = true
    const visit = t.mock.method(outlook, 'refreshOutlook')
    const launch = t.mock.method(bot.browserFactory, 'createBrowser')
    await bot.Main({ ...account, proxy: { ...account.proxy, url: 'http://localhost' } })
    assert.equal(visit.mock.callCount(), 0)
    assert.equal(launch.mock.callCount(), 1)
    assert.match(bot.logger.warn.mock.calls[0].arguments[2], /证书验证/)
})

test('an Outlook-only desktop failure closes the failed context and does not suppress later Rewards work', async t => {
    const { bot } = fixture(t)
    bot.config.workers = { doDesktopSearch: true }
    bot.searchManager.getSearchPoints = async () => ({ doMobile: false, doDesktop: true })
    bot.searchManager.searchDesktop = t.mock.fn(async () => 0)
    let attempts = 0
    bot.login.login = async () => {
        if (!bot.isMobile && ++attempts === 1) throw new Error('unavailable')
    }
    const close = t.mock.method(bot.browser.func, 'closeBrowser')
    await bot.Main(account)
    assert.equal(close.mock.calls[0].arguments[2], false)
    assert.equal(attempts, 2)
    assert.equal(bot.searchManager.searchDesktop.mock.callCount(), 1)
})

test('offline startup restores only mailbox data, verifies the active address and closes only Outlook', async t => {
    const { bot, dir } = fixture(t)
    store.saveDesktopOutlook(dir, account.email, stored)
    store.saveDesktopOutlook(dir, 'other@example.com', stored)
    store.saveStorageState(dir, account.email, false, {
        cookies: [cookie('.bing.com', 'rewards'), cookie('.live.com', 'shared')],
        origins: []
    })
    const factory = new Browser(bot)
    factory.userAgentManager.updateFingerprintUserAgent = async fp => fp
    const session = await factory.createBrowser(account, true)
    const { context } = session
    t.after(() => context.browser().close())
    await context.setOffline(true)
    await context.route('**/*', route =>
        route.fulfill({
            contentType: 'text/html',
            body: '<main id="MailList"></main><button id="O365_MeFlexPane_ButtonID" onclick="document.querySelector(\'#mectrl_currentAccount_secondary\').textContent=\'User@Outlook.com\'"></button><div id="mectrl_currentAccount_secondary"></div>'
        })
    )
    const page = await context.newPage()
    await page.goto('https://rewards.bing.com/')
    assert.deepEqual((await context.cookies()).map(c => c.value).sort(), ['old', 'rewards', 'shared'])
    const original = await context.storageState()
    assert.deepEqual(original.origins, stored.origins)
    await context.addCookies([cookie(mail, 'updated')])
    store.saveStorageState(dir, account.email, false, await context.storageState())
    const rewards = store.loadSession(dir, account.email, false).storageState
    assert.equal(
        rewards.cookies.some(c => c.domain === mail),
        false
    )
    assert.deepEqual(rewards.origins, [])
    await outlook.refreshOutlook(bot, session, account, 3500)
    assert.deepEqual(context.pages(), [page])
    assert.equal(bot.logger.warn.mock.callCount(), 0, JSON.stringify(bot.logger.warn.mock.calls.map(c => c.arguments)))
    const saved = store.loadDesktopOutlook(dir, account.email.toLowerCase())
    assert.deepEqual(saved.cookies.map(c => c.value).sort(), ['shared', 'updated'])
    assert.deepEqual(saved.origins, stored.origins)
    assert.deepEqual(store.loadDesktopOutlook(dir, 'other@example.com'), stored)
    const db = new DatabaseSync(path.join(dir, 'outlook.db'), { readOnly: true })
    try {
        const rows = db
            .prepare('SELECT platform, fingerprint FROM sessions WHERE email=?')
            .all(account.email.toLowerCase())
        assert.equal(rows.length, 1)
        assert.equal(rows[0].platform, 'desktop')
        assert.ok(rows[0].fingerprint)
    } finally {
        db.close()
    }
})

test('restored desktop opens Outlook during Rewards login, then verifies the same tab before saving', async t => {
    const { bot, dir } = fixture(t)
    store.saveDesktopOutlook(dir, account.email, stored)
    const browser = await chromium.launch({ headless: true })
    t.after(() => browser.close())
    const context = await browser.newContext({ offline: true })
    await context.addCookies([cookie(mail, 'renewed')])
    let visits = 0
    await context.route('**/*', route => {
        if (route.request().url().startsWith('https://outlook.live.com/mail/')) visits++
        return route.fulfill({
            contentType: 'text/html',
            body: '<main id="MailList"></main><div id="mectrl_currentAccount_secondary">User@Outlook.com</div>'
        })
    })
    bot.browserFactory.createBrowser = async () => ({ context, restoredDesktop: true })
    bot.login.login = async page => {
        await page.goto('https://rewards.bing.com/')
        const tab =
            context.pages().find(other => other !== page) ?? (await context.waitForEvent('page', { timeout: 3000 }))
        await tab.waitForURL('https://outlook.live.com/mail/', { timeout: 3000 })
        assert.deepEqual(store.loadDesktopOutlook(dir, account.email), stored)
    }
    const session = await bot.createDesktopSession(account, true)
    await outlook.refreshOutlook(bot, session, account, 3500)
    assert.equal(visits, 1)
    assert.deepEqual(context.pages(), [bot.mainDesktopPage])
    assert.equal(store.loadDesktopOutlook(dir, account.email).cookies[0].value, 'renewed')
})

test('silent sign-in can open a popup without closing any existing tabs', async t => {
    const { bot, dir } = fixture(t)
    const browser = await chromium.launch({ headless: true })
    t.after(() => browser.close())
    const context = await browser.newContext({ offline: true })
    const rewards = await context.newPage()
    const unrelated = await context.newPage()
    await context.addCookies([cookie('.live.com', 'shared')])
    await context.route('**/*', route => {
        const url = new URL(route.request().url())
        let body = '<script>setTimeout(() => location.replace("https://login.live.com/"), 50)</script>'
        if (url.hostname === 'login.live.com') {
            body = '<script>window.open("https://outlook.live.com/mail/0/inbox")</script>'
        } else if (url.pathname.endsWith('/inbox')) {
            body =
                '<main role="main"></main><button id="O365_MeFlexPane_ButtonID" aria-label="Account (user@outlook.com)"></button><script>document.cookie="mail=ready; path=/; secure"</script>'
        }
        return route.fulfill({ contentType: 'text/html', body })
    })
    await outlook.refreshOutlook(bot, { context }, account, 3500)
    assert.deepEqual(context.pages(), [rewards, unrelated])
    assert.ok(store.loadDesktopOutlook(dir, account.email)?.cookies.some(c => c.value === 'ready'))
})

test('offline challenge, mismatched account, incomplete inbox and navigation failure preserve the previous session', async t => {
    const { bot, dir } = fixture(t)
    store.saveDesktopOutlook(dir, account.email, stored)
    const browser = await chromium.launch({ headless: true })
    t.after(() => browser.close())
    const context = await browser.newContext({ offline: true })
    const page = await context.newPage()
    await context.addCookies([cookie(mail, 'unconfirmed')])
    let mode
    await context.route('**/*', route => {
        if (mode === 'offline') return route.abort()
        if (mode === 'challenge') {
            if (route.request().url().startsWith('https://login.live.com/')) {
                return route.fulfill({ contentType: 'text/html', body: '<input type="password">' })
            }
            // A new navigation goes through the offline route again. HTTP redirects bypass the route.
            return route.fulfill({
                contentType: 'text/html',
                body: '<script>setTimeout(() => location.replace("https://login.live.com/"), 30)</script>'
            })
        }
        const address = mode === 'wrong' ? 'someone@example.com' : ''
        return route.fulfill({
            contentType: 'text/html',
            body:
                '<main id="MailList">user@outlook.com</main><div id="mectrl_currentAccount_secondary">' +
                address +
                '</div>'
        })
    })
    for (const [scenario, message] of [
        ['challenge', /验证/],
        ['wrong', /不一致/],
        ['unknown', /超时/],
        ['offline', /失败/]
    ]) {
        mode = scenario
        await outlook.refreshOutlook(bot, { context }, account, scenario === 'unknown' ? 650 : 2500)
        assert.deepEqual(context.pages(), [page])
        assert.deepEqual(store.loadDesktopOutlook(dir, account.email), stored)
        const warning = bot.logger.warn.mock.calls.at(-1).arguments[2]
        assert.match(warning, message)
        assert.match(warning, /outlook -- 8 --fresh/)
    }
})

test('profile title, delayed account menu and conflicting identities', async t => {
    const { bot, dir } = fixture(t)
    const browser = await chromium.launch({ headless: true })
    t.after(() => browser.close())
    const context = await browser.newContext({ offline: true })
    let profile
    await context.route('**/*', route =>
        route.fulfill({
            contentType: 'text/html',
            body:
                '<main id="MailList">other@example.com</main><div id="mectrl_otherAccount">user@outlook.com</div>' +
                profile
        })
    )
    const run = async (html, value) => {
        profile = html
        await context.addCookies([cookie(mail, value)])
        await outlook.refreshOutlook(bot, { context }, account, 3500)
        return store.loadDesktopOutlook(dir, account.email)?.cookies[0].value
    }
    assert.equal(
        await run('<button id="O365_MainLink_Me" title="Profile User@Outlook.com"></button>', 'title'),
        'title'
    )
    const menu = `<header role="banner"><button aria-label="Account manager" onclick="this.setAttribute('aria-expanded','true'); setTimeout(() => document.querySelector('[data-testid=email]').textContent='user@outlook.com', 400)">Profile</button></header>
      <div id="mectrl_currentAccount"><span data-testid="email"></span></div>`
    assert.equal(await run(menu, 'menu'), 'menu')
    const conflict =
        '<button id="mectrl_main_trigger" title="user@outlook.com" aria-label="other@example.com"></button>'
    assert.equal(await run(conflict, 'wrong'), 'menu')
    assert.match(bot.logger.warn.mock.calls.at(-1).arguments[2], /冲突/)
    const logs = ['info', 'debug', 'warn']
        .flatMap(level => bot.logger[level].mock.calls.map(c => c.arguments[2]))
        .join(' ')
    assert.match(logs, /回读验证/)
    assert.doesNotMatch(logs, /user@outlook|other@example/i)
})

test('failed Outlook readback rolls back the database update', t => {
    const { dir } = fixture(t)
    const first = store.saveDesktopOutlook(dir, account.email, stored)
    assert.equal(first.previousCount, 0)
    const db = new DatabaseSync(path.join(dir, 'outlook.db'))
    try {
        db.exec('CREATE TRIGGER wrong_write AFTER UPDATE ON sessions BEGIN UPDATE sessions SET updated_at=0; END')
        assert.throws(
            () => store.saveDesktopOutlook(dir, account.email, { cookies: [cookie(mail, 'bad')], origins: [] }),
            /回读/
        )
        assert.deepEqual(store.loadDesktopOutlook(dir, account.email), stored)
        assert.equal(db.prepare('SELECT updated_at FROM sessions').get().updated_at, first.updatedAt)
    } finally {
        db.close()
    }
})

test('only a visible same-origin header frame can supply the current profile', async t => {
    const { bot, dir } = fixture(t)
    const browser = await chromium.launch({ headless: true })
    t.after(() => browser.close())
    const context = await browser.newContext({ offline: true })
    await context.addCookies([cookie(mail, 'header')])
    await context.route('**/*', route => {
        const url = new URL(route.request().url())
        const body =
            url.pathname === '/mail/'
                ? '<header><iframe src="/profile"></iframe></header><main id="MailList"><iframe src="/message"></iframe></main>'
                : url.pathname === '/profile'
                  ? '<span id="name">Account manager user@outlook.com</span><div role="button" aria-labelledby="name">Me</div>'
                  : '<div id="mectrl_currentAccount_secondary">wrong@example.com</div>'
        return route.fulfill({ contentType: 'text/html', body })
    })
    await outlook.refreshOutlook(bot, { context }, account, 3500)
    assert.equal(store.loadDesktopOutlook(dir, account.email)?.cookies[0].value, 'header')
})

test('diagnostics distinguish hidden profile controls without logging page data', async t => {
    const { bot, dir } = fixture(t)
    const browser = await chromium.launch({ headless: true })
    t.after(() => browser.close())
    const context = await browser.newContext({ offline: true })
    await context.route('**/*', route =>
        route.fulfill({
            contentType: 'text/html',
            body: '<header><button hidden id="mectrl_main_trigger" title="private@example.org"></button></header><main id="MailList">user@outlook.com</main>'
        })
    )
    await outlook.refreshOutlook(bot, { context }, account, 3500)
    const logs = bot.logger.debug.mock.calls.map(c => c.arguments[2]).join(' ')
    assert.match(logs, /主页面头像匹配数=1/)
    assert.doesNotMatch(logs, /private@example|user@outlook/)
    assert.equal(store.loadDesktopOutlook(dir, account.email), null)
})

test('Fluent menu → settings → accounts checks only the selected panel and preserves records on ambiguity', async t => {
    const { bot, dir } = fixture(t)
    const browser = await chromium.launch({ headless: true })
    t.after(() => browser.close())
    const context = await browser.newContext({ offline: true })
    const card = email =>
        `<div class="fui-Persona"><span class="fui-Persona__primaryText">${email}</span><span class="fui-Persona__secondaryText">Outlook.com</span></div>`
    let cards
    await context.route('**/*', route =>
        route.fulfill({
            contentType: 'text/html',
            body: `<meta charset="utf-8"><main id="MailList">${card('user@outlook.com')}</main>
        <button aria-haspopup="true"><i class="fui-Icon-font" data-fui-icon="">&#xec72;</i></button>
        <button aria-haspopup="menu" onclick="document.querySelector('[role=menuitem]').hidden=false"><i class="fui-Icon-font" aria-hidden="true" data-fui-icon="">&#xec72;</i></button>
        <div role="menuitem" hidden onclick="document.querySelector('[role=dialog]').hidden=false"><span class="fui-MenuItem__content">设置</span></div>
        <div role="dialog" hidden><button role="tab" aria-selected="false" value="accounts-category"
            onclick="this.setAttribute('aria-selected','true');document.querySelector('section').hidden=false">帐户</button>
        <section hidden>${cards}</section></div>`
        })
    )
    const run = async (html, value) => {
        cards = html
        await context.addCookies([cookie(mail, value)])
        await outlook.refreshOutlook(bot, { context }, account, 4000)
        assert.equal(context.pages().length, 0)
        return store.loadDesktopOutlook(dir, account.email)?.cookies[0].value
    }
    assert.equal(await run(card('User@Outlook.com'), 'confirmed'), 'confirmed')
    assert.equal(await run(card('other@example.com'), 'wrong'), 'confirmed')
    assert.match(bot.logger.warn.mock.calls.at(-1).arguments[2], /不一致/)
    assert.equal(await run(card('user@outlook.com') + card('other@example.com'), 'multiple'), 'confirmed')
    assert.match(bot.logger.warn.mock.calls.at(-1).arguments[2], /多个/)
})
