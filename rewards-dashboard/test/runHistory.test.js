'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const { DatabaseSync } = require('node:sqlite')
const { Connections } = require('../lib/connections')
const { parseLine } = require('../lib/parser')
const { migrateServerData } = require('../lib/serverDataMigration')
const { Store } = require('../lib/store')

const startTs = '2026-12-28T02:02:00.000Z'
const settledTs = '2026-12-28T08:09:00.000Z'
const summaryTs = '2026-12-28T08:10:00.000Z'

function emit(store, ts, title, message) {
    store.apply(parseLine(`${ts} [10:00:00] [test] [INFO] MAIN [${title}] ${message}`))
}

function settleRun(store) {
    emit(store, startTs, 'RUN-START', '启动微软奖励脚本 | v4.3.6 | 账户数: 6 | 集群数: 1')
    for (let i = 0; i < 6; i++) {
        emit(
            store,
            `2026-12-28T08:0${4 + i}:00.000Z`,
            'ACCOUNT-END',
            `账户完成: account${i}@example.invalid | 获得积分=${i === 0 ? 541 : 0} | 原余额=${i === 0 ? 58666 : 0} | 现余额=${i === 0 ? 59207 : 0} | 持续秒数=1.0`
        )
    }
    store._settleOpenRun()
}

test('a delayed final summary updates the persisted run even after the dashboard restarts', t => {
    const db = new DatabaseSync(':memory:')
    let store = new Store({ db })
    t.after(() => {
        store.close()
        db.close()
    })
    settleRun(store)
    assert.equal(store.snapshotRuns()[0].endTs, settledTs)
    store.close()
    store = new Store({ db })

    emit(
        store,
        summaryTs,
        'RUN-END',
        '账户处理结束，存在失败活动 | 处理账户数=6 | 获得积分=542 | 原余额=58666 | 现余额=59208 | 运行分钟数=368.0'
    )

    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM runs').get().n, 1)
    const [run] = store.snapshotRuns()
    assert.equal(run.startTs, startTs)
    assert.equal(run.endTs, summaryTs)
    assert.equal(run.version, '4.3.6')
    assert.equal(run.totalAccounts, 6)
    assert.equal(run.accountsProcessed, 6)
    assert.equal(run.outcome, 'partial')
    assert.equal(run.totalGained, 542)
    assert.equal(run.newTotal, 59208)
})

test('historical duplicate summaries are folded before pagination and scoped to the server', t => {
    const db = new DatabaseSync(':memory:')
    const legacy = new Store({ db })
    const connections = new Connections(db, { legacy: { apiUrl: 'http://localhost:3010', apiToken: '' } })
    const serverId = connections.list()[0].id
    migrateServerData(db, serverId)
    legacy.close()
    const store = new Store({ db, serverId })
    const otherStore = new Store({ db, serverId: 'other' })
    t.after(() => {
        store.close()
        otherStore.close()
        db.close()
    })
    settleRun(store)
    store.stmts.insertOrphanRunEnd.run(summaryTs, summaryTs, 6, 541, 58666, 59207, 368, 'partial')
    const unrelatedTs = '2026-12-28T08:11:00.000Z'
    store.stmts.insertOrphanRunEnd.run(unrelatedTs, unrelatedTs, 6, 541, 58666, 59207, 1, 'completed')
    otherStore.stmts.insertOrphanRunEnd.run(summaryTs, summaryTs, 6, 541, 58666, 59207, 368, 'partial')

    assert.equal(store.snapshotRuns(1)[0].id, unrelatedTs)
    const [merged] = store.snapshotRuns(1, 1)
    assert.equal(merged.startTs, startTs)
    assert.equal(merged.version, '4.3.6')
    assert.equal(merged.endTs, summaryTs)
    assert.equal(merged.runtimeMin, 368)
    assert.equal(merged.outcome, 'partial')
    assert.equal(merged.totalGained, 541)
    assert.equal(merged.newTotal, 59207)
    assert.deepEqual(store.snapshotRuns(1, 2), [])
    assert.equal(otherStore.snapshotRuns()[0].id, summaryTs)
    assert.equal(otherStore.snapshotRuns()[0].version, null)
})
