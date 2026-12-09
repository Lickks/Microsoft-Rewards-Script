'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const { DatabaseSync } = require('node:sqlite')
const { Store } = require('../lib/store')
const { parseLine } = require('../lib/parser')
const { Connections } = require('../lib/connections')
const { migrateServerData } = require('../lib/serverDataMigration')

const email = 'points@example.invalid'
const startedAt = '2026-12-09T10:00:00.000Z'
const first = { id: 1, email, ts: '2026-12-09T10:00:02.000Z', points: 100, gained: 0 }
const second = { id: 2, email, ts: '2026-12-09T10:00:03.000Z', points: 105, gained: 5 }

function event(ts, title, message) {
    return parseLine(`${ts} [10:00:00] [points] [INFO] MAIN [${title}] ${message}`)
}

function startRun(store) {
    store.apply(event(startedAt, 'RUN-START', '启动微软奖励脚本 | v4.3.6 | 账户数: 1 | 集群数: 1'))
    store.apply(
        event('2026-12-09T10:00:01.000Z', 'ACCOUNT-START', `开始处理账户: ${email} | geoLocale: auto | locale: en-US`)
    )
}

test('stores the baseline and changes before completion, and replays each snapshot once', t => {
    const db = new DatabaseSync(':memory:')
    const legacy = new Store({ db })
    const connections = new Connections(db, { legacy: { apiUrl: 'http://localhost:3010', apiToken: '' } })
    const serverId = connections.list()[0].id
    migrateServerData(db, serverId)
    legacy.close()
    let store = new Store({ db, serverId })
    t.after(() => {
        store.close()
        db.close()
    })

    startRun(store)
    store.importPointHistory('source', [first, second])
    assert.equal(store.snapshotAccounts()[0].status, 'running')
    assert.equal(store.snapshotAccounts()[0].lastPoints, 105)
    assert.deepEqual(
        store.accountHistory(email).map(row => row.points),
        [100, 105]
    )
    store.close()

    store = new Store({ db, serverId })
    assert.deepEqual(store.pointHistoryCursor, { source: 'source', id: 2 })
    assert.equal(store.importPointHistory('source', [first, second]), false)
    assert.equal(store.accountHistory(email).length, 2)
})

test('recalculates a stopped run when the remaining snapshots arrive after the exit', t => {
    const store = new Store({ dbFile: ':memory:' })
    t.after(() => store.close())
    startRun(store)
    store.importPointHistory('source', [first])
    store.apply(parseLine('2026-12-09T10:00:05.000Z Run finished (code n/a / signal SIGKILL).'))
    store.importPointHistory('source', [second])

    const account = store.snapshotAccounts()[0]
    const run = store.snapshotRuns()[0]
    assert.equal(account.status, 'stopped')
    assert.equal(account.lastPoints, 105)
    assert.equal(run.status, 'stopped')
    assert.deepEqual([run.oldTotal, run.newTotal, run.totalGained], [100, 105, 5])
})

test('settlement adds only the difference when it arrives before a disconnected dashboard catches up', t => {
    const store = new Store({ dbFile: ':memory:' })
    t.after(() => store.close())
    startRun(store)
    store.apply(
        event(
            '2026-12-09T10:00:05.000Z',
            'ACCOUNT-END',
            `账户完成: ${email} | 获得积分=8 | 原余额=100 | 现余额=108 | 持续秒数=4.0 | snapshotGained=5`
        )
    )
    store.importPointHistory('source', [first, second])
    assert.deepEqual(
        store.accountHistory(email).map(({ points, gained }) => [points, gained]),
        [
            [100, 0],
            [105, 5],
            [108, 3]
        ]
    )
    assert.equal(store.snapshotAccounts()[0].lastPoints, 108)
    assert.equal(store.snapshotAccounts()[0].lastGained, 8)
})
