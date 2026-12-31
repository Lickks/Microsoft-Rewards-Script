const assert = require('node:assert/strict')
const cluster = require('node:cluster')
const { EventEmitter } = require('node:events')
const test = require('node:test')
const { setTimeout: sleep, setImmediate: settle } = require('node:timers/promises')
require('../../node_modules/ts-node/register/transpile-only.js')
const { parseWifiPlan, runWifiGroups } = require('../../src/util/WifiGroups.ts')
const { WifiManager } = require('../../src/util/WifiManager.ts')
const { createBot } = require('./rewardsPoints.fixture.cjs')

const accounts = [1, 2, 3, 4, 5, 6].map(slot => ({ slot, email: `user${slot}@example.invalid` }))
const env = {
    WIFI_ENABLED: 'true',
    WIFI_2_NAME: '热点 B',
    WIFI_2_ACCOUNTS: '4-6',
    WIFI_2_CLUSTERS: '1',
    WIFI_1_NAME: '家庭 A',
    WIFI_1_ACCOUNTS: '1-3',
    WIFI_DEFAULT_CLUSTERS: '2',
    WIFI_WAIT_SECONDS: '0',
    WIFI_RETRY: '0'
}
const plan = overrides => parseWifiPlan(accounts, 3, { ...env, ...overrides })
const noop = () => {}

function fakeNetwork(original = '原网络') {
    return {
        name: original,
        switches: [],
        prepare: async () => original,
        async current() {
            return this.name
        },
        async switchTo(name) {
            this.switches.push(name)
            this.name = name
        },
        async verify(name) {
            if (name !== this.name) throw new Error('已掉线')
        }
    }
}

test('a delayed connection can succeed after a switch command error on the last attempt', async () => {
    const net = fakeNetwork()
    const start = performance.now()
    net.switchTo = async name => {
        if (name === env.WIFI_1_NAME) throw new Error('netsh failed')
        net.name = name
    }
    const current = net.current.bind(net)
    net.current = async () => {
        if (performance.now() - start >= 900 && net.name === '原网络') net.name = env.WIFI_1_NAME
        return current()
    }
    net.verify = async name => assert.equal(await net.current(), name)
    const opts = plan({ WIFI_WAIT_SECONDS: '1', WIFI_RESTORE: 'false' })
    opts.groups = opts.groups.slice(0, 1)
    const { results } = await runWifiGroups(opts, net, async () => true, noop)
    assert.equal(results.filter(r => r.success).length, 3)
})

test('temporary interface errors wait before retrying and never reconnect an already connected network', async () => {
    const net = fakeNetwork(env.WIFI_1_NAME)
    let checks = 0
    net.current = async () => {
        if (++checks === 1) throw new Error('interface busy')
        return net.name
    }
    const opts = plan({ WIFI_WAIT_SECONDS: '2', WIFI_RETRY: '1', WIFI_RESTORE: 'false' })
    opts.groups = opts.groups.slice(0, 1)
    const start = performance.now()
    const { results } = await runWifiGroups(opts, net, async () => true, noop)
    assert.ok(performance.now() - start >= 1900)
    assert.deepEqual(net.switches, [])
    assert.equal(results.filter(r => r.success).length, 3)
})

test('disabled mode ignores group configuration', () => {
    assert.equal(parseWifiPlan(accounts, 3, { WIFI_1_NAME: 'x' }), null)
    assert.equal(plan({ WIFI_ENABLED: 'false', WIFI_1_ACCOUNTS: ',' }), null)
})

test('keeps slot numbers across gaps, sorts groups, supports mixed ranges and clamps concurrency', () => {
    const { groups } = parseWifiPlan([accounts[5], accounts[0], accounts[2]], 3, {
        ...env,
        WIFI_1_ACCOUNTS: '3,1-2',
        WIFI_2_CLUSTERS: '8',
        WIFI_9_NAME: '空组',
        WIFI_9_ACCOUNTS: '7-9'
    })
    assert.deepEqual(
        groups.map(g => [g.id, g.clusters, g.accounts.map(a => a.slot)]),
        [
            [1, 2, [1, 3]],
            [2, 1, [6]],
            [9, 0, []]
        ]
    )
    assert.equal(plan({ WIFI_DEFAULT_CLUSTERS: undefined }).groups[0].clusters, 3)
    assert.equal(plan({ WIFI_1_CLUSTERS: '1' }).groups[0].clusters, 1)
    assert.equal(plan().checkIntervalSeconds, 300)
    assert.equal(plan({ WIFI_CHECK_INTERVAL_SECONDS: '120' }).checkIntervalSeconds, 120)
})

test('bad configuration fails before connecting', () => {
    for (const overrides of [
        { WIFI_ENABLED: 'maybe' },
        { WIFI_1_NAME: '' },
        { WIFI_1_ACCOUNTS: '1-2' },
        { WIFI_1_ACCOUNTS: '1-4' },
        { WIFI_1_ACCOUNTS: '1-3,2' },
        { WIFI_1_ACCOUNTS: '3-1' },
        { WIFI_1_ACCOUNTS: '1-3,' },
        { WIFI_1_CLUSTERS: '0' },
        { WIFI_DEFAULT_CLUSTERS: '2x' },
        { WIFI_1_ACCOUNTS: '1.5' },
        { WIFI_RETRY: '-1' },
        { WIFI_WAIT_SECONDS: '1.5' },
        { WIFI_CHECK_INTERVAL_SECONDS: '0' },
        { WIFI_CHECK_INTERVAL_SECONDS: '2147484' },
        { WIFI_0_NAME: 'A' },
        { WIFI_9_CLUSTERS: '2' },
        { WIFI_RESTORE: 'sometimes' }
    ])
        assert.throws(() => plan(overrides), undefined, JSON.stringify(overrides))
    assert.throws(() => parseWifiPlan(accounts, 1, { WIFI_ENABLED: 'true' }), /WIFI_1_NAME/)
})

test('Windows reads profile names (not SSIDs), checks saved profiles and passes names as single arguments', async () => {
    const name = '家庭 A & B:2'
    const calls = []
    const manager = new WifiManager(
        async (...args) => {
            calls.push(args)
            if (args[0] === 'connect') throw new Error('模拟连接失败')
            if (args[1] === 'profiles') return `所有用户配置文件 : ${name}\r\n`
            return `名称 : WLAN 2\r\n状态 : 已连接\r\nSSID : other\r\n配置文件 : ${name}\r\n`
        },
        async () => {}
    )
    assert.equal(await manager.prepare([name]), name)
    await assert.rejects(manager.prepare(['other']), /找不到/)
    await assert.rejects(manager.switchTo(name), /模拟连接失败/)
    assert.deepEqual(calls.at(-1), ['connect', `name=${name}`, 'interface=WLAN 2'])
    assert.equal(await new WifiManager(async () => 'Name : WLAN\nState : disconnected').current(), null)
    await assert.rejects(new WifiManager(async () => 'Name : A\nName : B').current(), /唯一/)
})

test('each group drains before switching, refills available slots and restores the original connection', async () => {
    const net = fakeNetwork()
    const events = []
    let active = 0
    const switchTo = net.switchTo.bind(net)
    net.switchTo = async name => {
        events.push([name, active])
        await switchTo(name)
    }
    const { results } = await runWifiGroups(
        plan(),
        net,
        async ({ slot }) => {
            events.push([slot, ++active])
            await sleep(slot === 1 ? 35 : 1)
            active--
            if (slot === 4) throw new Error('worker failed')
            return true
        },
        noop
    )
    assert.deepEqual(events, [
        ['家庭 A', 0],
        [1, 1],
        [2, 2],
        [3, 2],
        ['热点 B', 0],
        [4, 1],
        [5, 1],
        [6, 1],
        ['原网络', 0]
    ])
    assert.equal(results.length, 6)
    assert.equal(results.filter(r => r.success).length, 5)
})

test('default retries make four attempts, skip only the failed group, and allow restoration to be disabled', async () => {
    const net = fakeNetwork('家庭 A')
    let attempts = 0
    net.verify = async name => {
        if (name === '家庭 A') {
            attempts++
            throw new Error('探测失败')
        }
    }
    const ran = []
    const { results } = await runWifiGroups(
        plan({ WIFI_RETRY: undefined, WIFI_RESTORE: 'false' }),
        net,
        async a => {
            ran.push(a.slot)
            return true
        },
        noop
    )
    assert.equal(attempts, 4)
    assert.deepEqual(ran, [4, 5, 6])
    assert.deepEqual(net.switches, ['热点 B'])
    assert.deepEqual(
        results.filter(r => r.skipped).map(r => r.account.slot),
        [1, 2, 3]
    )
})

test('loss of connection repairs the current group before refill without replaying active accounts', async () => {
    const net = fakeNetwork('家庭 A')
    const events = []
    const switchTo = net.switchTo.bind(net)
    net.switchTo = async name => {
        events.push(name)
        await switchTo(name)
    }
    await runWifiGroups(
        plan({ WIFI_RESTORE: 'false' }),
        net,
        async ({ slot }) => {
            events.push(slot)
            if (slot === 1) net.name = null
            if (slot === 2) {
                await sleep(10)
                events.push('drained')
            }
            return true
        },
        noop
    )
    assert.deepEqual(events, [1, 2, '家庭 A', 3, 'drained', '热点 B', 4, 5, 6])
})

test('checks at five minute intervals during the final batch and stops after restoration', async t => {
    t.mock.timers.enable({ apis: ['setInterval'] })
    const opts = plan({ WIFI_1_CLUSTERS: '3', WIFI_2_CLUSTERS: '3' })
    const net = fakeNetwork('家庭 A')
    const first = Promise.withResolvers()
    const last = Promise.withResolvers()
    const seen = []
    const logs = []
    const run = runWifiGroups(
        opts,
        net,
        ({ slot }) => {
            seen.push(slot)
            return slot <= 3 ? first.promise : last.promise
        },
        message => logs.push(message)
    )
    await settle()
    net.name = 'wrong'
    t.mock.timers.tick(299999)
    await settle()
    assert.deepEqual(net.switches, [])
    t.mock.timers.tick(1)
    await settle()
    assert.deepEqual(net.switches, ['家庭 A'])
    t.mock.timers.tick(300000)
    await settle()
    assert.deepEqual(net.switches, ['家庭 A'])
    assert.equal(logs.filter(message => message.includes('定时检查通过')).length, 2)
    first.resolve(true)
    await settle()
    net.name = null
    t.mock.timers.tick(300000)
    await settle()
    assert.deepEqual(net.switches, ['家庭 A', '热点 B', '热点 B'])
    last.resolve(true)
    await run
    t.mock.timers.tick(300000)
    await settle()
    assert.deepEqual(net.switches, ['家庭 A', '热点 B', '热点 B', '家庭 A'])
    assert.deepEqual(seen, [1, 2, 3, 4, 5, 6])
})

test('in-flight repair blocks refill and cannot overlap another check', async t => {
    t.mock.timers.enable({ apis: ['setInterval'] })
    const opts = plan({ WIFI_CHECK_INTERVAL_SECONDS: '10' })
    const net = fakeNetwork('家庭 A')
    const worker = Promise.withResolvers()
    const repair = Promise.withResolvers()
    const seen = []
    const switchTo = net.switchTo.bind(net)
    let attempts = 0
    net.switchTo = async name => {
        if (name === '家庭 A') {
            attempts++
            await repair.promise
        }
        await switchTo(name)
    }
    const run = runWifiGroups(
        opts,
        net,
        async ({ slot }) => {
            seen.push(slot)
            return slot <= 2 ? worker.promise : true
        },
        noop
    )
    await settle()
    net.name = null
    t.mock.timers.tick(10000)
    await settle()
    worker.resolve(true)
    await settle()
    t.mock.timers.tick(10000)
    await settle()
    assert.equal(attempts, 1)
    assert.deepEqual(seen, [1, 2])
    repair.resolve()
    await run
    assert.deepEqual(seen, [1, 2, 3, 4, 5, 6])
})

test('failed repair skips pending accounts but continues monitoring running ones', async t => {
    t.mock.timers.enable({ apis: ['setInterval'] })
    const opts = plan()
    const net = fakeNetwork('家庭 A')
    const worker = Promise.withResolvers()
    const switchTo = net.switchTo.bind(net)
    let failed = false
    net.switchTo = async name => {
        if (!failed) {
            failed = true
            throw new Error('offline')
        }
        await switchTo(name)
    }
    const run = runWifiGroups(opts, net, async ({ slot }) => (slot <= 2 ? worker.promise : true), noop)
    await settle()
    net.name = null
    t.mock.timers.tick(300000)
    await settle()
    assert.equal(net.name, null)
    t.mock.timers.tick(300000)
    await settle()
    assert.equal(net.name, '家庭 A')
    worker.resolve(true)
    const { results } = await run
    assert.deepEqual(
        results.filter(r => r.skipped).map(r => r.account.slot),
        [3]
    )
    assert.equal(results.filter(r => r.success).length, 5)
})

test('failed preflight launches nothing, while restoration errors preserve completed results', async () => {
    const net = fakeNetwork(null)
    const opts = plan()
    await assert.rejects(
        runWifiGroups(
            opts,
            {
                prepare: async () => {
                    throw new Error('missing')
                }
            },
            assert.fail,
            noop
        ),
        /missing/
    )
    const switchTo = net.switchTo.bind(net)
    net.switchTo = async name => {
        if (name === null) throw new Error('disconnect failed')
        await switchTo(name)
    }
    const result = await runWifiGroups(opts, net, async () => true, noop)
    assert.equal(result.results.length, 6)
    assert.match(result.restoreError, /disconnect failed/)
})

test('primary collects worker exits, skipped accounts and points into one summary even when base clusters is 1', async t => {
    const { bot } = createBot(t)
    bot.config.clusters = 1
    bot.config.webhook = {}
    bot.config.humanize = { enabled: false }
    bot.accounts = accounts
    const net = fakeNetwork('家庭 A')
    net.verify = async name => {
        if (name === '热点 B') throw new Error('不可用')
    }
    for (const key of ['current', 'prepare', 'switchTo', 'verify'])
        t.mock.method(WifiManager.prototype, key, net[key].bind(net))
    const launched = []
    t.mock.method(cluster, 'fork', () => {
        const worker = new EventEmitter()
        worker.process = { pid: 1 }
        worker.send = ({ chunk: [account] }) => {
            launched.push(account.slot)
            setImmediate(() => {
                if (account.slot !== 2)
                    worker.emit('message', {
                        __stats: [
                            {
                                email: account.email,
                                initialPoints: 10,
                                collectedPoints: 5,
                                finalPoints: 15,
                                success: true,
                                duration: 1
                            }
                        ]
                    })
                worker.emit('exit', account.slot === 2 ? 1 : 0)
            })
        }
        return worker
    })
    const exit = t.mock.method(process, 'exit', () => {})
    const summaries = []
    bot.sendPushPlusSummary = async (...args) => summaries.push(bot.buildSummaryMessage(...args))
    const previous = process.env
    process.env = { ...previous, ...env }
    t.after(() => {
        process.env = previous
    })
    await bot.run()
    assert.deepEqual(launched, [1, 2, 3])
    assert.equal(exit.mock.callCount(), 1)
    assert.equal(exit.mock.calls[0].arguments[0], 1)
    assert.equal(summaries.length, 1)
    assert.match(summaries[0], /成功=2 \| 失败=1 \| 跳过=3/)
    assert.match(summaries[0], /总收集积分: \+10/)
    assert.match(summaries[0], /热点 B，跳过账号 4,5,6：不可用/)
    assert.equal(bot.logger.info.mock.calls.filter(c => c.arguments[1] === 'RUN-END').length, 1)
})
