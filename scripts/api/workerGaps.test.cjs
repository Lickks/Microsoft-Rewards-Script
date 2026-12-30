const assert = require('node:assert/strict')
const test = require('node:test')

require('../../node_modules/ts-node/register/transpile-only.js')
const BrowserFunc = require('../../src/browser/BrowserFunc.ts').default
const Activities = require('../../src/functions/Activities.ts').default
const { PromotionActivityRunner } = require('../../src/functions/activities/rewards/PromotionActivityRunner.ts')
const { Search } = require('../../src/functions/activities/search/BrowserSearch.ts')
const {
    stages,
    postWaitStages,
    account,
    promotion,
    createActivityBot,
    createFlowBot
} = require('./workerGaps.fixture.cjs')

function questChild(overrides = {}) {
    return {
        offerId: 'pcchild-pending',
        hash: 'offline-hash',
        reportable: true,
        isLocked: false,
        isDisabled: false,
        isCompleted: false,
        ...overrides
    }
}

function setQuests(bot, parents, children) {
    bot.browser.react.snapshotQuestList = () => parents ?? []
    bot.browser.react.snapshotQuestPage = () => children
    bot.browser.react.questRouterStateTree = () => 'offline-router-state'
    if (parents === null) bot.browser.func.getRewardsPageHtml = async () => null
    bot.activities.doClaimReward = new Activities(bot).doClaimReward
}

for (const [initialBalance, balanceAfterClick, expectedClicks] of [
    [100, 110, 1],
    [100, 100, 1],
    [110, 110, 0]
]) {
    test(`unacknowledged URL reward verifies the balance before a browser click (${initialBalance}, ${balanceAfterClick})`, async t => {
        const { bot } = createActivityBot(t)
        const offer = promotion({ title: 'Dashboard offer', destinationUrl: 'https://www.bing.com/search?q=offer' })
        let balance = initialBalance
        bot.nextActions.reportActivity = 'offline-action'
        bot.browser.react.pageRouterStateTree = () => 'offline-router-state'
        bot.browser.func.ensureOffer = async () => ({ reportable: true, hash: 'offline-hash', points: 10 })
        bot.browser.func.reportServerAction.mock.mockImplementation(async () => ({
            status: 200,
            acknowledged: false,
            availablePoints: 100
        }))
        bot.browser.func.getCurrentPoints.mock.mockImplementation(async () => balance)
        bot.browser.func.clickRewardCard = t.mock.fn(async () => {
            balance = balanceAfterClick
            return true
        })
        bot.refreshCurrentRewardsContext = t.mock.fn(async () => true)

        assert.equal(await new Activities(bot).doUrlReward(offer), true)
        assert.equal(bot.browser.func.reportServerAction.mock.callCount(), 1)
        assert.equal(bot.browser.func.clickRewardCard.mock.callCount(), expectedClicks)
        if (expectedClicks) {
            assert.deepEqual(bot.browser.func.clickRewardCard.mock.calls[0].arguments, [
                offer.title,
                offer.destinationUrl
            ])
        }
        assert.equal(bot.refreshCurrentRewardsContext.mock.callCount(), 0)
        assert.equal(bot.userData.currentPoints, balanceAfterClick)
        assert.equal(bot.userData.gainedPoints, balanceAfterClick - 100)
    })
}

for (const [name, items, expected] of [
    ['empty', [], []],
    ['completed', [promotion({ complete: true })], []],
    ['zero-point', [promotion({ pointProgressMax: 0 })], []],
    ['pending', [promotion()], ['offline-offer']],
    ['mixed', [promotion({ complete: true, offerId: 'completed' }), promotion()], ['offline-offer']]
]) {
    for (const method of ['doDailySet', 'doMorePromotions']) {
        test(`${method}: ${name} tasks report execution only when actionable`, async t => {
            const { bot, dashboard } = createActivityBot(t)
            dashboard.dashboard.dailySetPromotions['2026-10-24'] = items
            dashboard.dashboard.morePromotions = items
            const run = t.mock.method(PromotionActivityRunner.prototype, 'run', async () => true)
            const didExecute = await new Activities(bot)[method](dashboard)
            assert.equal(didExecute, expected.length > 0)
            assert.equal(run.mock.callCount(), expected.length > 0 ? 1 : 0)
            if (expected.length)
                assert.deepEqual(
                    run.mock.calls[0].arguments[0].map(item => item.offerId),
                    expected
                )
            assert.equal(bot.http.request.mock.callCount(), 0)
            assert.equal(bot.utils.wait.mock.callCount(), 0)
        })
    }
}

test('more promotions merge both feeds and execute a duplicated pending offer only once', async t => {
    const { bot, dashboard } = createActivityBot(t)
    dashboard.dashboard.morePromotions = [promotion({ complete: true, offerId: 'done' }), promotion()]
    dashboard.dashboard.morePromotionsWithoutPromotionalItems = [promotion(), promotion({ offerId: 'second' })]
    const run = t.mock.method(PromotionActivityRunner.prototype, 'run', async () => true)
    assert.equal(await new Activities(bot).doMorePromotions(dashboard), true)
    assert.deepEqual(
        run.mock.calls[0].arguments[0].map(item => item.offerId),
        ['offline-offer', 'second']
    )
})

test('a completed invocation does not inherit execution from the previous invocation', async t => {
    const { bot, dashboard } = createActivityBot(t)
    const activities = new Activities(bot)
    const run = t.mock.method(PromotionActivityRunner.prototype, 'run', async () => true)
    dashboard.dashboard.morePromotions = [promotion()]
    assert.equal(await activities.doMorePromotions(dashboard), true)
    dashboard.dashboard.morePromotions[0].complete = true
    assert.equal(await activities.doMorePromotions(dashboard), false)
    assert.equal(run.mock.callCount(), 1)
})

for (const [name, attributes, expected] of [
    ['empty', null, false],
    ['completed', { complete: 'True', type: 'sapphire', offerid: 'app-done' }, false],
    ['unsupported', { complete: 'False', type: 'other', offerid: 'app-other' }, false],
    ['missing offer id', { complete: 'False', type: 'sapphire' }, false],
    ['pending', { complete: 'False', type: 'sapphire', offerid: 'app-pending' }, true]
]) {
    test(`app promotions: ${name} tasks return the execution state`, async t => {
        const { bot } = createActivityBot(t)
        const promotions = attributes ? [{ attributes }] : []
        assert.equal(await new Activities(bot).doAppPromotions({ response: { promotions } }), expected)
        assert.equal(bot.activities.doAppReward.mock.callCount(), expected ? 1 : 0)
        assert.equal(bot.utils.wait.mock.callCount(), 0)
    })
}

for (const method of ['doPunchCardsMobile', 'doPunchCardsDesktop']) {
    for (const [name, parents, children, reports, autoClaim, actionAvailable] of [
        ['unavailable', null, [], 0],
        ['empty', [], [], 0],
        ['completed', [promotion({ complete: true })], [questChild()], 0],
        ['zero-point', [promotion({ pointProgressMax: 0 })], [questChild()], 0],
        ['no children', [promotion()], [], 0],
        ['locked', [promotion()], [questChild({ reportable: false, isLocked: true })], 0],
        ['disabled', [promotion()], [questChild({ reportable: false, isDisabled: true })], 0],
        ['child completed', [promotion()], [questChild({ reportable: false, isCompleted: true })], 0],
        ['missing hash', [promotion()], [questChild({ reportable: false, hash: null })], 0],
        ['search quota', [promotion()], [questChild({ offerId: 'pcchild-search-day' })], 0],
        ['manual claim', [promotion()], [questChild({ offerId: 'pcchild-claim' })], 0, false],
        ['missing action', [promotion()], [questChild()], 0, false, false],
        ['claim missing action', [promotion()], [questChild({ offerId: 'pcchild-claim' })], 0, true, false],
        ['pending', [promotion()], [questChild()], 1],
        ['automatic claim', [promotion()], [questChild({ offerId: 'pcchild-claim' })], 1, true],
        ['mixed', [promotion()], [questChild({ reportable: false }), questChild()], 1]
    ]) {
        test(`${method}: ${name} quests execute only when actionable`, async t => {
            const { bot, dashboard } = createActivityBot(t)
            setQuests(bot, parents, children)
            bot.nextActions.reportActivity = actionAvailable === false ? '' : 'offline-action'
            bot.config.autoClaimPunchcardRewards = Boolean(autoClaim)
            assert.equal(
                await new Activities(bot)[method](dashboard),
                method === 'doPunchCardsMobile' ? reports > 0 : undefined
            )
            assert.equal(bot.browser.func.reportServerAction.mock.callCount(), reports)
            assert.deepEqual(
                bot.utils.wait.mock.calls.map(call => call.arguments),
                reports ? [[5000]] : []
            )
            assert.equal(bot.http.request.mock.callCount(), 0)
        })
    }
}

test('an attempted punchcard request still counts as work when its response fails', async t => {
    const { bot, dashboard } = createActivityBot(t)
    setQuests(bot, [promotion()], [questChild()])
    bot.nextActions.reportActivity = 'offline-action'
    bot.browser.func.reportServerAction.mock.mockImplementation(async () => {
        throw new Error('ConnectionReset (10054)')
    })
    assert.equal(await new Activities(bot).doPunchCardsMobile(dashboard), true)
    assert.equal(bot.browser.func.reportServerAction.mock.callCount(), 1)
    assert.deepEqual(
        bot.utils.wait.mock.calls.map(call => call.arguments),
        [[5000]]
    )
})

for (const available of [false, true]) {
    test(`doReadToEarn: ${available ? 'attempted zero-gain activity counts as work' : 'missing token skips without work'}`, async t => {
        const { bot } = createActivityBot(t)
        bot.accessToken = available ? 'offline-token' : ''
        assert.equal(await new Activities(bot).doReadToEarn(), available)
        assert.equal(bot.http.request.mock.callCount(), available ? 1 : 0)
    })
}

test('the browser search wait logs every two minutes and stops when the configured delay ends', async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
    const { bot } = createActivityBot(t)
    const searchDelay = 5 * 60_000
    bot.config.searchSettings.searchDelay = { min: searchDelay, max: searchDelay }
    bot.logger.progress = t.mock.fn()
    bot.browser.utils = { ghostClick: async () => {} }
    const page = {
        locator: () => ({ waitFor: async () => {}, fill: async () => {} }),
        evaluate: async () => {},
        keyboard: { press: async () => {}, type: async () => {} }
    }
    let startWait
    const waitStarted = new Promise(resolve => {
        startWait = resolve
    })
    bot.utils.wait.mock.mockImplementation(async duration => {
        if (duration !== searchDelay) return
        startWait()
        await new Promise(resolve => setTimeout(resolve, duration))
    })

    const search = new Search(bot).bingSearch(page, 'offline-query', true, 'SEARCH-BING')
    await waitStarted
    t.mock.timers.tick(119_999)
    assert.equal(bot.logger.progress.mock.callCount(), 0)
    t.mock.timers.tick(1)
    assert.equal(bot.logger.progress.mock.callCount(), 1)
    assert.deepEqual(bot.logger.progress.mock.calls[0].arguments, [true, 'SEARCH-BING', '正在等待下一次搜索'])
    t.mock.timers.tick(120_000)
    assert.equal(bot.logger.progress.mock.callCount(), 2)

    t.mock.timers.tick(60_000)
    await search
    t.mock.timers.tick(120_000)
    assert.equal(bot.logger.progress.mock.callCount(), 2)
})

for (const [label, attributes, remaining] of [
    ['marked complete', { complete: 'True' }, 0],
    ['empty progress', { pointmax: '30', pointprogress: '' }, null],
    ['malformed progress', { pointmax: '30', pointprogress: '30 invalid' }, null],
    ['missing promotion', null, null]
]) {
    test(`App reading quota: ${label}`, async t => {
        const { bot } = createActivityBot(t)
        const promotions = attributes ? [{ attributes: { offerid: 'ENUS_readarticle3_30points', ...attributes } }] : []
        bot.http.request.mock.mockImplementation(async () => ({ data: { response: { promotions } } }))

        assert.equal((await new BrowserFunc(bot).getAppEarnablePoints()).readToEarn, remaining)
    })
}

for (const mode of ['browser', 'full-api']) {
    test(`${mode}: reading resumes from the remaining quota and skips after completion on restart`, async t => {
        let progress = 24
        let balance = 100
        const createRun = () => {
            const { bot, dashboard } = createFlowBot(t, mode)
            dashboard.dashboard.userStatus.availablePoints = balance
            const browser = new BrowserFunc(bot)
            bot.browser.func.getAppEarnablePoints = () => browser.getAppEarnablePoints()
            bot.activities.doReadToEarn = new Activities(bot).doReadToEarn
            bot.http.request.mock.mockImplementation(async request => {
                if (request.method === 'GET') {
                    const attributes = {
                        offerid: 'ENUS_readarticle3_30points',
                        type: 'msnreadearn',
                        pointmax: '30',
                        pointprogress: String(progress)
                    }
                    return { status: 200, data: { response: { promotions: [{ attributes }] } } }
                }
                progress += 3
                balance += 3
                return { status: 200, data: { response: { balance } } }
            })
            return bot
        }
        const resumed = createRun()
        await resumed.Main(account)
        assert.deepEqual(
            resumed.http.request.mock.calls.map(call => call.arguments[0].method),
            ['GET', 'POST', 'POST']
        )
        assert.deepEqual(
            resumed.utils.wait.mock.calls.map(call => call.arguments[0]),
            [1000, 60000]
        )
        assert.equal(progress, 30)

        const restarted = createRun()
        await restarted.Main(account)
        assert.deepEqual(
            restarted.http.request.mock.calls.map(call => call.arguments[0].method),
            ['GET']
        )
        assert.equal(restarted.utils.wait.mock.callCount(), 0)
    })
}

for (const available of [false, true]) {
    test(`doDailyCheckIn: ${available ? 'attempted zero-gain activity counts as work（状态未确认时抛错，仍计为已干活）' : 'missing token skips without work'}`, async t => {
        const { bot } = createActivityBot(t)
        bot.accessToken = available ? 'offline-token' : ''
        if (available) {
            // 合并后语义（#62）：零收益且签到状态未确认 → 抛错交由上层隔离记录；
            // 请求已发出即已尝试执行（markExecuted），index 层据此保留任务间隔
            await assert.rejects(() => new Activities(bot).doDailyCheckIn(), /签到未确认到账/)
        } else {
            assert.equal(await new Activities(bot).doDailyCheckIn(), false)
        }
        assert.equal(bot.http.request.mock.callCount(), available ? 1 : 0)
    })
}

for (const available of [false, true]) {
    test(`claim bonus: ${available ? 'submitted action counts as work' : 'missing action skips without work'}`, async t => {
        const { bot } = createActivityBot(t)
        if (available) bot.nextActions.reportClaimAllPoints = 'offline-action'
        assert.equal(await new Activities(bot).doClaimBonusPoints(), undefined)
        assert.equal(bot.browser.func.reportServerAction.mock.callCount(), available ? 1 : 0)
    })
}

for (const [name, state, expected] of [
    ['already enabled', { isProtectionOn: true, remainingDays: 3 }, false],
    ['no remaining days', { isProtectionOn: false, remainingDays: 0 }, false],
    ['pending', { isProtectionOn: false, remainingDays: 3 }, true]
]) {
    test(`streak protection: ${name} submits an action only when needed`, async t => {
        const { bot } = createActivityBot(t)
        bot.nextActions.reportSetStreakProtection = 'offline-action'
        bot.reactSnapshot = { streakProtection: state }
        assert.equal(await new Activities(bot).doEnsureStreakProtection(), undefined)
        assert.equal(bot.browser.func.reportServerAction.mock.callCount(), expected ? 1 : 0)
    })
}

for (const reportable of [false, true]) {
    test(`search perk: ${reportable ? 'pending activation counts as work' : 'activated offer skips without work'}`, async t => {
        const { bot, dashboard } = createActivityBot(t)
        dashboard.dashboard.promotionalItem = promotion({ attributes: { searchMultiplier: '2' } })
        bot.nextActions.reportActivity = 'offline-action'
        bot.browser.func.ensureOffer = async () => ({ reportable, hash: 'offline-hash' })
        assert.equal(await new Activities(bot).doActivateSearchPerk(dashboard), reportable)
        assert.equal(bot.browser.func.reportServerAction.mock.callCount(), reportable ? 1 : 0)
    })
}

for (const mode of ['browser', 'full-api']) {
    for (const [name, children, reports, autoClaim, actionAvailable] of [
        ['all children skipped', [questChild({ reportable: false }), questChild({ reportable: false })], 0],
        ['mixed children', [questChild({ reportable: false }), questChild()], 1],
        ['manual claim', [questChild({ offerId: 'pcchild-claim' })], 0, false],
        ['automatic claim', [questChild({ offerId: 'pcchild-claim' })], 1, true],
        ['missing action', [questChild()], 0, false, false]
    ]) {
        test(`${mode}: real punchcards with ${name} preserve only intervals for submitted work`, async t => {
            const { bot, events } = createFlowBot(t, mode)
            setQuests(bot, [promotion()], children)
            bot.nextActions.reportActivity = actionAvailable === false ? '' : 'offline-action'
            bot.config.autoClaimPunchcardRewards = Boolean(autoClaim)
            bot.activities.doPunchCardsMobile = new Activities(bot).doPunchCardsMobile
            await bot.Main(account)
            assert.equal(bot.browser.func.reportServerAction.mock.callCount(), reports)
            assert.deepEqual(
                bot.utils.wait.mock.calls.map(call => call.arguments),
                reports ? [[5000], [60000]] : []
            )
            if (reports) assert.ok(events.findIndex(event => Array.isArray(event) && event[1] === 60000) >= 0)
            assert.equal(bot.http.request.mock.callCount(), 0)
        })
    }

    test(`${mode}: ten skipped stages produce no worker waits`, async t => {
        const { bot, events } = createFlowBot(t, mode)
        await bot.Main(account)
        assert.deepEqual([...events].sort(), [...stages].sort())
        assert.equal(bot.utils.wait.mock.callCount(), 0)
        assert.equal(bot.utils.randomDelay.mock.callCount(), 0)
    })

    for (const stage of stages) {
        const hasWait = postWaitStages.includes(stage) || stage === 'doClaimBonusPoints'
        test(`${mode}: ${stage} preserves its original ${hasWait ? 'single interval' : 'absence of an interval'}`, async t => {
            const { bot, events } = createFlowBot(t, mode, [stage])
            await bot.Main(account)
            assert.deepEqual(
                bot.utils.randomDelay.mock.calls.map(call => call.arguments),
                hasWait ? [[60000, 240000]] : []
            )
            assert.deepEqual(
                bot.utils.wait.mock.calls.map(call => call.arguments),
                hasWait ? [[60000]] : []
            )
            if (hasWait) {
                const offset = stage === 'doClaimBonusPoints' ? -1 : 1
                assert.deepEqual(events[events.indexOf(stage) + offset], ['wait', 60000])
            }
            if (stage === 'doClaimBonusPoints') assert.equal(events.at(-1), stage)
        })
    }

    test(`${mode}: multiple executed stages retain the original number of intervals`, async t => {
        const { bot } = createFlowBot(t, mode, stages)
        await bot.Main(account)
        assert.equal(bot.utils.wait.mock.callCount(), postWaitStages.length + 1)
        assert.deepEqual(
            bot.utils.randomDelay.mock.calls.map(call => call.arguments),
            Array.from({ length: postWaitStages.length + 1 }, () => [60000, 240000])
        )
    })

    test(`${mode}: disabling workers calls no activities and adds no waits`, async t => {
        const { bot, events } = createFlowBot(t, mode, stages)
        bot.config.ensureStreakProtection = false
        for (const name of Object.keys(bot.config.workers)) bot.config.workers[name] = false
        await bot.Main(account)
        assert.deepEqual(events, [])
    })

    for (const completed of [false, true]) {
        test(`${mode}: real ${completed ? 'completed' : 'empty'} promotion workers pass through Main without waiting`, async t => {
            const { bot, dashboard } = createFlowBot(t, mode)
            const real = new Activities(bot)
            for (const method of ['doDailySet', 'doMorePromotions', 'doAppPromotions'])
                bot.activities[method] = real[method]
            if (completed) {
                dashboard.dashboard.dailySetPromotions['2026-10-24'] = [promotion({ complete: true })]
                dashboard.dashboard.morePromotions = [promotion({ complete: true })]
                bot.browser.func.getAppDashboardData = async () => ({
                    response: {
                        promotions: [
                            {
                                attributes: { complete: 'True', type: 'sapphire', offerid: 'completed-app-offer' }
                            }
                        ]
                    }
                })
            }
            await bot.Main(account)
            assert.equal(bot.utils.wait.mock.callCount(), 0)
            assert.equal(bot.http.request.mock.callCount(), 0)
        })
    }

    test(`${mode}: a pending promotion retains its interval through the real activity wrapper`, async t => {
        const { bot, dashboard } = createFlowBot(t, mode)
        dashboard.dashboard.morePromotions = [promotion()]
        bot.activities.doMorePromotions = new Activities(bot).doMorePromotions
        const run = t.mock.method(PromotionActivityRunner.prototype, 'run', async () => true)
        await bot.Main(account)
        assert.equal(run.mock.callCount(), 1)
        assert.deepEqual(
            bot.utils.wait.mock.calls.map(call => call.arguments),
            [[60000]]
        )
    })

    test(`${mode}: a thrown activity does not become a skip or continue to a later stage`, async t => {
        const { bot, events } = createFlowBot(t, mode)
        const failure = new Error('offline activity failure')
        bot.activities.doMorePromotions = async () => {
            throw failure
        }
        await assert.rejects(bot.Main(account), error => error === failure)
        assert.ok(!events.includes('doDailyCheckIn'))
        assert.equal(bot.utils.wait.mock.callCount(), 0)
        assert.ok(bot.browser.func.closeBrowser.mock.callCount() > 0)
    })
}

for (const mode of ['browser', 'full-api']) {
    for (const stage of ['doDailySet', 'doMorePromotions']) {
        test(mode + ': ' + stage + ' skips the interval when all promotions are disabled', async t => {
            const { bot, dashboard } = createFlowBot(t, mode)
            bot.config.activities = { urlReward: false, searchOnBing: false }
            dashboard.dashboard.dailySetPromotions['2026-10-24'] = [promotion()]
            dashboard.dashboard.morePromotions = [promotion()]
            bot.activities[stage] = new Activities(bot)[stage]
            bot.activities.doUrlReward = t.mock.fn(async () => true)
            await bot.Main(account)
            assert.equal(bot.activities.doUrlReward.mock.callCount(), 0)
            assert.equal(bot.browser.func.reportServerAction.mock.callCount(), 0)
            assert.equal(bot.utils.wait.mock.callCount(), 0)
        })
    }
}

for (const mode of ['browser', 'full-api']) {
    for (const [name, reportable, actionAvailable, expected] of [
        ['unreportable offers', false, true, []],
        ['missing action', true, false, []],
        ['submitted offers', true, true, [15000, 60000]]
    ]) {
        test(mode + ': real promotion submissions retain only applicable intervals for ' + name, async t => {
            const { bot, dashboard } = createFlowBot(t, mode)
            bot.config.activities = { urlReward: true, searchOnBing: false }
            dashboard.dashboard.morePromotions = [promotion(), promotion({ offerId: 'second' })]
            bot.nextActions.reportActivity = actionAvailable ? 'offline-action' : ''
            bot.browser.func.ensureOffer = async () => ({ reportable, hash: 'offline-hash', points: 10 })
            bot.activities.doMorePromotions = new Activities(bot).doMorePromotions
            bot.activities.doUrlReward = new Activities(bot).doUrlReward
            await bot.Main(account)
            assert.equal(bot.browser.func.reportServerAction.mock.callCount(), expected.length ? 2 : 0)
            assert.deepEqual(
                bot.utils.wait.mock.calls.map(call => call.arguments[0]),
                expected
            )
        })
    }
}

for (const method of ['doDailySet', 'doMorePromotions']) {
    test(method + ': unsupported promotions are skipped without inter-promotion waits', async t => {
        const { bot, dashboard } = createActivityBot(t)
        bot.config.activities = { urlReward: true, searchOnBing: true }
        const items = [
            promotion({ promotionType: 'unsupported' }),
            promotion({ offerId: 'second', promotionType: 'unsupported' })
        ]
        dashboard.dashboard.dailySetPromotions['2026-10-24'] = items
        dashboard.dashboard.morePromotions = items
        assert.equal(await new Activities(bot)[method](dashboard), false)
        assert.equal(bot.utils.wait.mock.callCount(), 0)
        assert.equal(bot.browser.func.reportServerAction.mock.callCount(), 0)
    })
}

for (const apiSearchOnBing of [false, true]) {
    test('SearchOnBing activation reports attempts even when unacknowledged, api=' + apiSearchOnBing, async t => {
        const { bot } = createActivityBot(t)
        bot.config.experimental = { apiSearchOnBing }
        bot.nextActions.reportActivity = 'offline-action'
        bot.browser.func.ensureOffer = async () => ({ hash: 'offline-hash' })
        bot.browser.func.reportServerAction.mock.mockImplementation(async () => ({ status: 200, acknowledged: false }))
        const page = { goto: async () => {} }
        assert.equal(await new Activities(bot).doSearchOnBing(promotion(), page), true)
        assert.equal(bot.browser.func.reportServerAction.mock.callCount(), 1)
        assert.equal(bot.http.request.mock.callCount(), 0)
    })
}

test('flyout browse offers reach More Promotions once and keep the main list status', async t => {
    const { mapFlyoutToDashboard } = require('../../src/browser/FlyoutDashboard.ts')
    const { bot } = createActivityBot(t)
    const browse = promotion({ offerId: 'offline_exploreonbing' })
    const alreadyCompleted = promotion({ offerId: 'completed_exploreonbing', complete: true })
    const dashboard = mapFlyoutToDashboard({
        userInfo: { isRewardsUser: true, profile: {}, balance: 100 },
        flyoutResult: {
            userStatus: { isRewardsUser: true },
            morePromotions: [alreadyCompleted],
            exploreOnBingPromotions: [browse, { ...alreadyCompleted, complete: false }]
        }
    })
    const run = t.mock.method(PromotionActivityRunner.prototype, 'run', async () => true)
    assert.equal(await new Activities(bot).doMorePromotions(dashboard), true)
    assert.deepEqual(
        run.mock.calls[0].arguments[0].map(item => item.offerId),
        [browse.offerId]
    )
})

test('a lower final balance is confirmed before calculating the run gain', async t => {
    const { bot } = createFlowBot(t, 'browser')
    const balances = [90, 105]
    bot.browser.func.getCurrentPoints = async () => balances.shift()
    const result = await bot.Main(account)
    assert.equal(result.collectedPoints, 5)
    assert.equal(balances.length, 0)
})

test('a missing mobile search perk is checked again before desktop searches', async t => {
    const { bot, events } = createFlowBot(t, 'browser')
    bot.config.workers.doDesktopSearch = true
    bot.searchManager.getSearchPoints = async () => ({ doMobile: false, doDesktop: false, desktopKnown: false })
    bot.searchManager.searchDesktop = t.mock.fn(async () => {
        events.push('desktop search')
        return 0
    })
    bot.activities.doActivateSearchPerk = t.mock.fn(async () => {
        events.push(bot.isMobile ? 'mobile perk' : 'desktop perk')
        return !bot.isMobile
    })

    await bot.Main(account)
    assert.deepEqual(
        events.filter(event => typeof event === 'string' && /perk|desktop search/.test(event)),
        ['mobile perk', 'desktop perk', 'desktop search']
    )
})

test('Microsoft account picker blocks Rewards login but only warns during Bing verification', async t => {
    const { Login } = require('../../src/browser/auth/Login.ts')
    const { bot } = createFlowBot(t, 'browser')
    const login = new Login(bot)
    const page = { goto: async () => {}, url: () => 'https://login.live.com/', isClosed: () => false }
    login.detectCurrentState = async () => 'SIGN_IN_METHOD_PICKER'
    login.checkSelector = async () => false
    const options = [
        { label: 'Test user test@example.com 打开 Test user 的菜单', signature: '' },
        { label: '使用其他帐户登录 使用其他帐户登录', signature: '' }
    ]
    login.getSignInMethodOptions = async () => options
    const logMethods = t.mock.method(login, 'logAvailableSignInMethods')
    for (const label of [options[1].label, 'Use another account', 'Sign in with a different account']) {
        options[1].label = label
        await assert.rejects(login.handleState('SIGN_IN_METHOD_PICKER', page, account), /选择账号.*重新登录/)
        await login.verifyBingSession(page, account)
    }
    assert.equal(bot.logger.warn.mock.callCount(), 3)
    for (const {
        arguments: [, tag, message]
    } of bot.logger.warn.mock.calls) {
        assert.equal(tag, 'LOGIN-BING')
        assert.match(message, /选择账号.*验证未完成/)
    }
    assert.equal(logMethods.mock.callCount(), 0)

    options[1].label = '使用其他方式登录'
    assert.equal(await login.handleState('SIGN_IN_METHOD_PICKER', page, account), false)
})

test('Docker runs the full Rewards and Bing login before requesting App access on Obscura', async t => {
    const { Login } = require('../../src/browser/auth/Login.ts')
    const { URLs, REWARDS_BASE_URL } = require('../../src/constants/urls.ts')
    const session = require('../../src/util/SessionStore.ts')
    const { bot } = createFlowBot(t, 'browser')
    const steps = []
    const previous = process.env.REWARDS_PREPARED_LOGIN
    process.env.REWARDS_PREPARED_LOGIN = 'true'
    t.after(() => {
        if (previous === undefined) delete process.env.REWARDS_PREPARED_LOGIN
        else process.env.REWARDS_PREPARED_LOGIN = previous
    })
    bot.config.browserChannel = 'obscura'
    bot.browser.utils = {
        reloadBadPage: async () => {},
        disableFido: async () => {},
        tryDismissAllMessages: async () => {}
    }
    bot.browser.func.bootstrap = async () => steps.push('rewards-context')
    t.mock.method(session, 'saveStorageState', () => steps.push('save'))
    bot.login = new Login(bot)
    bot.login.detectCurrentState = async () => 'LOGGED_IN'
    let current
    const context = {
        newPage: async () => page,
        cookies: async () => [],
        storageState: async () => ({ cookies: [], origins: [] })
    }
    const page = {
        context: () => context,
        url: () => current,
        goto: async url => {
            steps.push(url)
            current = url
        },
        isClosed: () => false,
        waitForSelector: async () => ({}),
        request: {
            get: async url => {
                steps.push('app')
                const callback = new URL(URLs.auth.oauthRedirect)
                callback.searchParams.set('state', new URL(url).searchParams.get('state'))
                callback.searchParams.set('code', 'fixture')
                return { url: () => callback.href, status: () => 200 }
            }
        }
    }
    bot.browserFactory.createBrowser = async () => ({ context, fingerprint: {} })
    bot.http.request = async () => ({ data: { access_token: 'offline-token' } })
    await bot.Main(account)
    const webLogin = [URLs.rewards.userLogin, REWARDS_BASE_URL, URLs.auth.bingSignIn, 'rewards-context', 'save']
    assert.deepEqual(steps, [...webLogin, 'app', ...webLogin])
    assert.equal(bot.accessToken, 'offline-token')
})

test('Obscura authorizes app activities in its restored mobile browser', async t => {
    const { bot } = createFlowBot(t, 'browser')
    bot.config.browserChannel = 'obscura'
    const authorize = t.mock.method(bot.login, 'getAppAccessToken')
    const result = await bot.Main(account)
    assert.deepEqual(authorize.mock.calls[0].arguments, [bot.mainMobilePage, account.email])
    assert.ok(bot.browserFactory.createBrowser.mock.calls.every(call => call.arguments.length === 1))
    assert.equal(result.error, undefined)
})

test('missing App authorization skips App activities without failing a completed web run', async t => {
    const { bot } = createFlowBot(t, 'browser')
    bot.config.browserChannel = 'obscura'
    bot.login.getAppAccessToken = async () => ''
    bot.browser.func.getAppDashboardData = t.mock.fn()
    bot.browser.func.getCurrentPoints = async () => 103
    const result = await bot.Main(account)
    assert.equal(bot.browser.func.getAppDashboardData.mock.callCount(), 0)
    for (const name of ['doDailyCheckIn', 'doAppPromotions', 'doReadToEarn']) {
        assert.equal(bot.activities[name].mock.callCount(), 0)
    }
    assert.equal(result.collectedPoints, 3)
    assert.equal(result.error, undefined)
})

test('a search failure is reported even when App authorization is unavailable', async t => {
    const { bot } = createFlowBot(t, 'browser')
    bot.config.browserChannel = 'obscura'
    bot.login.getAppAccessToken = async () => ''
    bot.config.workers.doDesktopSearch = true
    bot.searchManager.getSearchPoints = async () => ({ doMobile: false, doDesktop: true, desktopKnown: true })
    bot.searchManager.searchDesktop = async (_, onIncomplete) => {
        onIncomplete('桌面端搜索中止')
        return 3
    }
    bot.browser.func.getCurrentPoints = async () => 103
    const result = await bot.Main(account)
    assert.equal(result.collectedPoints, 3)
    assert.equal(result.error, '桌面端搜索中止')
})

test('Obscura restores the search page before submitting a query after a destroyed execution context', async t => {
    const { Search } = require('../../src/functions/activities/search/BrowserSearch.ts')
    const { bot } = createActivityBot(t)
    bot.config.browserChannel = 'obscura'
    bot.browser.utils = { tryDismissAllMessages: t.mock.fn(async () => {}) }
    const page = {
        evaluate: async () => {
            throw new Error('page.evaluate: Execution context was destroyed, most likely because of a navigation.')
        },
        goto: t.mock.fn(async () => {})
    }
    await new Search(bot).prepareSearchPage(page)
    assert.equal(page.goto.mock.callCount(), 1)
    assert.deepEqual(page.goto.mock.calls[0].arguments[1], { waitUntil: 'domcontentloaded' })
    assert.equal(bot.browser.utils.tryDismissAllMessages.mock.callCount(), 1)

    bot.config.browserChannel = 'chromium'
    await assert.rejects(new Search(bot).prepareSearchPage(page), /Execution context was destroyed/)
    assert.equal(page.goto.mock.callCount(), 1)
})

for (const gained of [0, 6]) {
    test(`unconfirmed final balance preserves ${gained} points recorded before settlement`, async t => {
        const { AccountPointHistory } = require('../../src/util/PointHistory.ts')
        const { bot, dashboard } = createFlowBot(t, 'browser')
        delete bot.recordPointBalance
        bot.config.clusters = 3
        bot.utils.getEmailUsername = email => email.split('@')[0]
        dashboard.dashboard.userStatus.availablePoints = 374
        t.mock.method(AccountPointHistory.prototype, 'record', function (points) {
            this.initial ??= points
            this.latest = points
            this.persisted = points
        })
        bot.browser.func.getDashboardData = async () => {
            bot.recordPointBalance(374)
            return dashboard
        }
        bot.activities.doMorePromotions = async () => {
            bot.recordPointBalance(374 + gained)
            return false
        }
        bot.browser.func.getCurrentPoints = async () => {
            throw new Error('账号标识不一致')
        }

        const [result] = await bot.runTasks([{ ...account, proxy: {} }], Date.now())
        assert.equal(result.collectedPoints, gained, result.error)
        assert.equal(result.finalPoints, 374 + gained, result.error)
        assert.equal(result.success, false)
        const summary = bot.logger.info.mock.calls.find(call => call.arguments[1] === 'ACCOUNT-END')
        if (gained === 0) {
            assert.equal(summary, undefined)
        } else {
            const { parseLine } = require('../../rewards-dashboard/lib/parser.js')
            const parsed = parseLine(
                `2026-12-11T02:55:24.000Z [12/11/2026, 10:55:24 AM] [offline] [INFO] MAIN [ACCOUNT-END] ${summary.arguments[2]}`
            )
            assert.equal(parsed.accountStatus, 'partial')
            assert.equal(parsed.gained, 6)
            assert.match(parsed.error, /最终余额未确认/)
        }
    })
}
