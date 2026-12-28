const assert = require('node:assert/strict')
const test = require('node:test')
const cluster = require('node:cluster')
const { EventEmitter } = require('node:events')
const { setImmediate: settle } = require('node:timers/promises')
require('ts-node/register/transpile-only')
const { createBot } = require('./rewardsPoints.fixture.cjs')
const { totalRunRounds, RunTotals } = require('../../src/util/RunRounds.ts')
const { WifiManager } = require('../../src/util/WifiManager.ts')
const humanize = require('../../src/util/Humanize.ts')
const Utils = require('../../src/util/Utils.ts').default

function fixture(t, overrides = {}) {
    const previous = process.env
    process.env = { ...previous, WIFI_ENABLED: 'false', RUN_EXTRA_ROUNDS: '2', ...overrides }
    t.after(() => {
        process.env = previous
    })
    const { bot } = createBot(t)
    bot.accounts = Array.from({ length: 8 }, (_, i) => ({ slot: i + 1, email: 'slot' + (i + 1) + '@example.invalid' }))
    bot.config.clusters = 1
    bot.config.webhook = {}
    bot.config.humanize = { enabled: false }
    bot.utils = Object.assign(new Utils(), bot.utils)
    bot.waitBeforeNextAccount = async () => {}
    const exits = t.mock.method(process, 'exit', () => {})
    const mark = t.mock.method(humanize, 'markRunSucceeded', () => {})
    const skip = t.mock.method(humanize, 'shouldSkipRunToday', () => false)
    const summaries = t.mock.method(bot, 'sendPushPlusSummary', async () => {})
    return { bot, exits, mark, skip, summaries }
}

function result(account, round) {
    return {
        ...account,
        initialPoints: round * 10,
        collectedPoints: 10,
        finalPoints: round * 10 + 10,
        duration: 1,
        success: true
    }
}

for (const target of ['8', 'SLOT8@example.invalid']) {
    test('single run selects only ' + target + ' once and leaves global completion alone', async t => {
        const { bot, mark, skip, exits } = fixture(t)
        bot.config.clusters = 3
        const runs = []
        bot.runTasks = async accounts => {
            runs.push(accounts.map(account => account.slot))
            return accounts.map(account => result(account, 1))
        }
        await bot.run(['--single', target])
        assert.deepEqual(runs, [[8]])
        assert.equal(skip.mock.callCount(), 0)
        assert.equal(mark.mock.callCount(), 0)
        assert.equal(exits.mock.calls[0].arguments[0], 0)
    })
}

test('single run rejects missing, unknown or multiple accounts before dispatch', async t => {
    const { bot } = fixture(t)
    for (const args of [[], ['9'], ['1', '2']]) {
        await assert.rejects(bot.run(['--single', ...args]), /账号/)
    }
})

test('RUN_EXTRA_ROUNDS counts additional complete passes and rejects malformed or unsafe settings', () => {
    for (const value of ['', '  ', '0']) assert.equal(totalRunRounds(value), 1)
    assert.equal(totalRunRounds('1'), 2)
    assert.equal(totalRunRounds(' 2 '), 3)
    for (const value of ['-1', '2.5', 'abc', '1e2', '2x', '9007199254740991']) {
        assert.throws(() => totalRunRounds(value), /RUN_EXTRA_ROUNDS/)
    }
})

test('single-process mode waits for each pass and carries an early failure into the final status', async t => {
    const { bot, exits, summaries, mark, skip } = fixture(t)
    let count = 0
    bot.runTasks = async accounts => {
        const round = ++count
        await settle()
        assert.equal(count, round)
        assert.equal(exits.mock.callCount(), 0)
        const stats = accounts.map(account => result(account, round))
        if (round === 1) Object.assign(stats[0], { success: false, error: 'first round' })
        return stats
    }
    await bot.run()
    assert.equal(count, 3)
    assert.equal(skip.mock.callCount(), 1)
    assert.equal(mark.mock.callCount(), 0)
    assert.equal(exits.mock.callCount(), 1)
    assert.equal(exits.mock.calls[0].arguments[0], 1)
    assert.equal(summaries.mock.callCount(), 1)
    const [stats] = summaries.mock.calls[0].arguments
    assert.equal(stats.length, 8)
    assert.deepEqual(stats[0], {
        ...result(bot.accounts[0], 1),
        success: false,
        error: 'first round',
        finalPoints: 40,
        collectedPoints: 30,
        duration: 3
    })
})

test('a run skipped by the existing daily check starts no rounds', async t => {
    const { bot, exits, summaries, mark, skip } = fixture(t)
    skip.mock.mockImplementation(() => true)
    bot.runTasks = assert.fail
    await bot.run()
    assert.equal(exits.mock.calls[0].arguments[0], 0)
    assert.equal(mark.mock.callCount(), 0)
    assert.equal(summaries.mock.callCount(), 0)
})

test('partial skips and login failures keep the last known balance, preserving slot isolation', () => {
    const totals = new RunTotals()
    const a = { slot: 1, email: 'test@example.invalid' }
    const b = { ...a, slot: 2 }
    const failed = { ...a, success: false, initialPoints: 0, finalPoints: 0, duration: 2, collectedPoints: 0 }
    totals.addRound([failed, result(b, 1)])
    totals.addRound([result(a, 2)])
    totals.addRound([failed, result(b, 3)])
    const [first, second] = totals.summary(3)
    assert.equal(first.initialPoints, 20)
    assert.equal(first.finalPoints, 30)
    assert.equal(first.success, false)
    assert.equal(second.collectedPoints, 20)
    assert.equal(second.success, false)
    assert.match(second.error, /2\/3/)
})

for (const mode of ['wifi', 'shared', 'chunks']) {
    test(mode + ' mode finishes all 8 accounts before the next round and sends one summary', async t => {
        const { bot, exits, summaries, mark } = fixture(
            t,
            mode === 'wifi'
                ? {
                      WIFI_ENABLED: 'true',
                      WIFI_WAIT_SECONDS: '0',
                      WIFI_RESTORE: 'true',
                      WIFI_1_NAME: 'first',
                      WIFI_1_ACCOUNTS: '1-6',
                      WIFI_1_CLUSTERS: '3',
                      WIFI_2_NAME: 'second',
                      WIFI_2_ACCOUNTS: '7-12',
                      WIFI_2_CLUSTERS: '2'
                  }
                : {}
        )
        bot.config.clusters = 3
        bot.config.sharedAccountQueue = mode === 'shared'
        const networks = []
        let current = 'original'
        t.mock.method(WifiManager.prototype, 'prepare', async () => current)
        t.mock.method(WifiManager.prototype, 'current', async () => current)
        t.mock.method(WifiManager.prototype, 'switchTo', async name => {
            networks.push(name)
            current = name
        })
        t.mock.method(WifiManager.prototype, 'verify', async name => assert.equal(current, name))

        const starts = []
        const ends = []
        const previousExits = cluster.listenerCount('exit')
        let pid = 0
        t.mock.method(cluster, 'fork', () => {
            const worker = new EventEmitter()
            worker.process = { pid: ++pid }
            worker.send = ({ chunk }) => {
                const round = Math.floor(starts.length / 8) + 1
                for (const account of chunk)
                    starts.push({ slot: account.slot, finished: ends.length, network: current })
                setImmediate(() => {
                    worker.emit('message', { __stats: chunk.map(account => result(account, round)) })
                    setImmediate(() => {
                        ends.push(...chunk)
                        worker.emit('exit', 0)
                        worker.emit('exit', 0)
                    })
                })
            }
            return worker
        })
        await bot.run()
        assert.equal(starts.length, 24)
        assert.equal(ends.length, 24)
        for (const start of [0, 8, 16]) {
            const round = starts.slice(start, start + 8)
            assert.equal(round[0].finished, start)
            assert.deepEqual(round.map(s => s.slot).sort(), [1, 2, 3, 4, 5, 6, 7, 8])
            if (mode === 'wifi') {
                assert.deepEqual(
                    round.map(s => s.network),
                    [...Array(6).fill('first'), 'second', 'second']
                )
                assert.equal(round[6].finished, start + 6)
            }
        }
        if (mode === 'wifi') assert.deepEqual(networks, Array(3).fill(['first', 'second', 'original']).flat())
        assert.equal(cluster.listenerCount('exit'), previousExits)
        assert.equal(exits.mock.callCount(), 1)
        assert.equal(exits.mock.calls[0].arguments[0], 0)
        assert.equal(mark.mock.callCount(), 1)
        assert.equal(summaries.mock.callCount(), 1)
        const summary = bot.buildSummaryMessage(...summaries.mock.calls[0].arguments)
        assert.match(summary, /执行轮数: 3/)
        assert.match(summary, /账户数: 8/)
        assert.match(summary, /总收集积分: \+240/)
        assert.match(summary, /原始总计: 80 → 新总计: 320/)
    })
}
