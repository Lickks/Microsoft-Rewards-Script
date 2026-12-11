const assert = require('node:assert/strict')
const test = require('node:test')
require('../../node_modules/ts-node/register/transpile-only.js')
const BrowserFunc = require('../../src/browser/BrowserFunc.ts').default
const { SearchManager } = require('../../src/functions/activities/search/SearchManager.ts')
const { mapFlyoutToDashboard } = require('../../src/browser/FlyoutDashboard.ts')
const { createBot, account } = require('./rewardsPoints.fixture.cjs')

for (const [name, counters, desktop, mobile] of [
    ['missing mobile counter', { pcSearch: [{ pointProgress: 60, pointProgressMax: 60 }] }, 0, null],
    ['empty counters', { pcSearch: [], mobileSearch: [] }, null, null],
    [
        'explicit zero quota',
        {
            pcSearch: [{ pointProgress: 50, pointProgressMax: 60 }],
            mobileSearch: [{ pointProgress: 0, pointProgressMax: 0 }]
        },
        10,
        0
    ],
    ['invalid progress', { pcSearch: [{ pointProgress: NaN, pointProgressMax: 60 }] }, null, null],
    ['invalid maximum', { pcSearch: [{ pointProgress: 5, pointProgressMax: NaN }] }, null, null],
    ['over-completed counter', { pcSearch: [{ pointProgress: 65, pointProgressMax: 60 }] }, 0, null],
    [
        'partial counters on both platforms',
        {
            pcSearch: [{ pointProgress: 10, pointProgressMax: 60 }],
            mobileSearch: [{ pointProgress: 5, pointProgressMax: 30 }]
        },
        50,
        25
    ]
]) {
    test(`${name} preserves the distinction between unknown and zero remaining points`, async t => {
        const { bot, dashboard } = createBot(t)
        dashboard.dashboard.userStatus.counters = counters
        const points = await new BrowserFunc(bot).getBrowserEarnablePoints(dashboard)
        assert.equal(points.desktopSearchPoints, desktop)
        assert.equal(points.mobileSearchPoints, mobile)
        assert.equal(points.totalEarnablePoints, desktop === null || mobile === null ? null : desktop + mobile)
        assert.equal(bot.http.request.mock.callCount(), 0)
    })
}

test('a partial flyout response does not make a missing mobile counter complete', async t => {
    const { bot } = createBot(t)
    const data = mapFlyoutToDashboard({
        userInfo: { isRewardsUser: true, balance: 100, profile: { attributes: { country: 'CN' } } },
        flyoutResult: {
            userStatus: {
                isRewardsUser: true,
                availablePoints: 100,
                counters: { PCSearch: [{ pointProgress: 60, pointProgressMax: 60 }] }
            }
        }
    })
    const points = await new BrowserFunc(bot).getBrowserEarnablePoints(data)
    assert.equal(points.desktopSearchPoints, 0)
    assert.equal(points.mobileSearchPoints, null)
})

test('search planning describes an absent quota separately from a completed quota', async t => {
    const { bot, dashboard } = createBot(t)
    bot.config.workers.doMobileSearch = true
    bot.config.workers.doDesktopSearch = true
    dashboard.dashboard.userStatus.counters = {
        pcSearch: [{ pointProgress: 60, pointProgressMax: 60 }],
        mobileSearch: []
    }
    const plan = await new SearchManager(bot).getSearchPoints()
    assert.equal(plan.doMobile, false)
    assert.equal(plan.doDesktop, false)
    const message = bot.logger.info.mock.calls.at(-1).arguments[2]
    assert.match(message, /移动端: skip \(quota not provided\)/)
    assert.match(message, /桌面端: skip \(complete, 60\/60\)/)
})

for (const desktopAvailable of [true, false]) {
    test(`Main logs ${desktopAvailable ? 'confirmed desktop completion' : 'missing desktop data'} accurately`, async t => {
        const { bot } = createBot(t)
        bot.browser.func.getBrowserEarnablePoints = async () => ({
            desktopSearchPoints: desktopAvailable ? 0 : null,
            mobileSearchPoints: null
        })
        await bot.Main(account)
        const message = bot.logger.info.mock.calls.find(call => call.arguments[1] === 'POINTS').arguments[2]
        assert.match(message, /移动端: 未提供/)
        assert.ok(message.includes(`浏览器: ${desktopAvailable ? '0' : '未提供'}`))
        assert.equal(bot.http.request.mock.callCount(), 0)
    })
}

test('an explicit zero allowance remains a confirmed quota in the search plan', async t => {
    const { bot, dashboard } = createBot(t)
    bot.config.workers = { doMobileSearch: true, doDesktopSearch: true }
    dashboard.dashboard.userStatus.counters = {
        pcSearch: [{ pointProgress: 0, pointProgressMax: 0 }],
        mobileSearch: [{ pointProgress: 0, pointProgressMax: 0 }]
    }
    const points = await new BrowserFunc(bot).getBrowserEarnablePoints(dashboard)
    const plan = await new SearchManager(bot).getSearchPoints()
    const message = bot.logger.info.mock.calls.at(-1).arguments[2]
    assert.equal(points.desktopSearchPoints, 0)
    assert.equal(points.mobileSearchPoints, 0)
    assert.equal(plan.doDesktop, false)
    assert.equal(plan.doMobile, false)
    assert.doesNotMatch(message, /quota not provided/)
    assert.match(message, /complete, 0\/0/)
})

test('invalid search progress stays unknown in both display and planning', async t => {
    const { bot, dashboard } = createBot(t)
    bot.config.workers = { doDesktopSearch: true }
    dashboard.dashboard.userStatus.counters = {
        pcSearch: [{ pointProgress: NaN, pointProgressMax: 60 }]
    }
    const points = await new BrowserFunc(bot).getBrowserEarnablePoints(dashboard)
    const plan = await new SearchManager(bot).getSearchPoints()
    assert.equal(points.desktopSearchPoints, null)
    assert.equal(plan.doDesktop, false)
    assert.equal(plan.desktopMissing, 0)
    assert.match(bot.logger.info.mock.calls.at(-1).arguments[2], /quota not provided/)
})

test('valid desktop and Edge counters retain their combined remaining allowance', async t => {
    const { bot, dashboard } = createBot(t)
    bot.config.workers = { doMobileSearch: true, doDesktopSearch: true }
    dashboard.dashboard.userStatus.counters = {
        pcSearch: [
            { pointProgress: 10, pointProgressMax: 60 },
            { pointProgress: 0, pointProgressMax: 20, name: 'daily_edge_bonus' }
        ],
        mobileSearch: [{ pointProgress: 20, pointProgressMax: 30 }]
    }
    const points = await new BrowserFunc(bot).getBrowserEarnablePoints(dashboard)
    const plan = await new SearchManager(bot).getSearchPoints()
    assert.equal(points.desktopSearchPoints, 70)
    assert.equal(points.mobileSearchPoints, 10)
    assert.equal(plan.desktopMissing, 70)
    assert.equal(plan.mobileMissing, 10)
    assert.equal(plan.doDesktop, true)
    assert.equal(plan.doMobile, true)
})

for (const [mobile, browser, expected] of [
    ['未提供', '0', { mobile: null, browser: 0, app: 0 }],
    ['0', '未提供', { mobile: 0, browser: null, app: 0 }],
    ['0', '0', { mobile: 0, browser: 0, app: 0 }]
]) {
    test('log parser retains known and unknown browser quotas: ' + mobile + '/' + browser, async () => {
        const { createRunState, parseLogLine, applyLogToRunState, summarizeRunState } = await import('./logParser.js')
        const state = createRunState()
        const entry = parseLogLine(
            '[2026/10/24 13:00:00] [test] [INFO] MAIN [POINTS] 今日可赚取 | 移动端: ' +
                mobile +
                ' | 浏览器: ' +
                browser +
                ' | App: 0 | test@example.invalid | locale: zh-CN'
        )
        applyLogToRunState(state, entry)
        assert.deepEqual(summarizeRunState(state).accounts[0]?.earnable, expected)
    })
}

test('conflicting flyout balances do not enter balance history or strict balance reads', async t => {
    const { bot } = createBot(t)
    const browser = new BrowserFunc(bot)
    bot.recordPointBalance = t.mock.fn()
    t.mock.method(browser, 'applyResponseCookies', async () => {})
    t.mock.method(bot.http, 'request', async () => ({
        headers: {},
        data: {
            userInfo: { isRewardsUser: true, profile: { ruid: 'account' }, balance: 39778 },
            flyoutResult: { userStatus: { isRewardsUser: true, availablePoints: 39761 } }
        }
    }))

    await browser.getFlyoutDashboardData([], {}, false)
    await assert.rejects(browser.getFlyoutDashboardData([], {}, true), /两个余额字段不一致/)
    assert.equal(bot.recordPointBalance.mock.callCount(), 0)
})

test('a missing or smaller search quota cannot look like newly earned points', t => {
    const { SearchProgress } = require('../../src/functions/activities/search/SearchProgress.ts')
    const { bot } = createBot(t)
    const progress = new SearchProgress(bot)
    const quota = (earned, max) =>
        progress.calculateQuotas({ pcSearch: [{ pointProgress: earned, pointProgressMax: max }] })
    assert.equal(progress.measureGain(quota(0, 100), quota(0, 15), false), 0)
    assert.equal(progress.measureGain(quota(0, 15), progress.calculateQuotas({}), false), 0)
    assert.equal(progress.measureGain(quota(0, 15), quota(3, 15), false), 3)
})

test('dashboard identity diagnostics correlate mismatches without exposing raw profile IDs', t => {
    const { bot, dashboard } = createBot(t)
    const browser = new BrowserFunc(bot)
    const firstId = 'first-profile-identifier'
    const secondId = 'second-profile-identifier'
    browser.verifyDashboardProfile({ ...dashboard, profile: { ruid: firstId } }, '移动端主接口')

    for (const source of ['桌面端主接口', '桌面端 flyout']) {
        assert.throws(
            () => browser.verifyDashboardProfile({ ...dashboard, profile: { ruid: secondId } }, source),
            /账号标识与本轮登录账号不一致/
        )
    }
    const messages = bot.logger.warn.mock.calls.map(call => call.arguments[2])
    assert.equal(messages.length, 2)
    assert.match(messages[0], /首次来源=移动端主接口.*本次来源=桌面端主接口/)
    assert.match(messages[1], /首次来源=移动端主接口.*本次来源=桌面端 flyout/)
    const fingerprints = message => [...message.matchAll(/指纹=([a-f\d]{16})/g)].map(match => match[1])
    assert.equal(fingerprints(messages[0]).length, 2)
    assert.notEqual(...fingerprints(messages[0]))
    assert.deepEqual(fingerprints(messages[0]), fingerprints(messages[1]))
    assert.ok(messages.every(message => !message.includes(firstId) && !message.includes(secondId)))
})

test('stable epuid accepts ruid rotation, while conflicts and unverified legacy IDs are rejected', t => {
    const { bot, dashboard } = createBot(t)
    const browser = new BrowserFunc(bot)
    const response = (ruid, epuid) => ({
        ...dashboard,
        profile: { ruid, attributes: { epuid } }
    })
    const verify = (ruid, epuid) => browser.verifyDashboardProfile(response(ruid, epuid), '移动端 flyout')

    verify('before-rewards-page', 'account-a')
    verify('after-rewards-page', 'account-a')
    verify('after-rewards-page')
    assert.throws(() => verify('after-rewards-page', 'account-b'), /账号标识/)
    assert.throws(() => verify('unverified-legacy-id'), /账号标识/)
    verify('after-rewards-page', 'account-a')

    browser.resetDashboardContext()
    verify('legacy-id')
    assert.throws(() => verify('other-legacy-id'), /账号标识/)
    verify('legacy-id', 'account-b')
    verify('new-ruid', 'account-b')
})
