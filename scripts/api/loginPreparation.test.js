import assert from 'node:assert/strict'
import test from 'node:test'
import { LoginPreparation } from './loginPreparation.js'

const accounts = [
    { index: 2, email: 'first@example.invalid', runtime: {} },
    { index: 5, email: 'second@example.invalid', runtime: {} }
]

test('a batch waits for every selected account and respects configuration changes', async () => {
    let revision = 'old'
    const preparation = new LoginPreparation(() => revision)
    preparation.revision = revision
    const browserChecks = []
    preparation.preparePlatform = async (_bot, account, platform) => {
        browserChecks.push([account.index, platform])
        if (account.index === 5 && platform === 'desktop') throw new Error('desktop login failed')
    }
    const bot = { verifyLoginHttp: async () => {}, needsDesktopLogin: () => true }
    preparation.running = true
    assert.throws(() => preparation.assertReady(accounts), { code: 'LOGIN_NOT_READY' })
    await preparation.prepare(bot, accounts)
    assert.deepEqual(browserChecks, [
        [2, 'mobile'],
        [2, 'desktop'],
        [5, 'mobile'],
        [5, 'desktop']
    ])
    assert.equal(preparation.status(2).state, 'ready')
    assert.equal(preparation.status(5).state, 'blocked')
    assert.throws(() => preparation.assertReady(accounts), { code: 'LOGIN_NOT_READY' })
    preparation.assertReady([accounts[0]])
    revision = 'new'
    assert.throws(() => preparation.assertReady([accounts[0]]), { code: 'LOGIN_NOT_READY' })
})

test('independent HTTP failure prevents opening an account browser', async () => {
    const preparation = new LoginPreparation(() => 'current')
    preparation.revision = 'current'
    preparation.preparePlatform = async () => assert.fail('browser must not be opened')
    await preparation.prepare(
        {
            verifyLoginHttp: async () => {
                throw new Error('proxy unreachable')
            }
        },
        [accounts[0]]
    )
    assert.deepEqual(preparation.status(2).network, { http: 'failed' })
    assert.throws(() => preparation.assertReady([accounts[0]]), { code: 'LOGIN_NOT_READY' })
})

test('AI operations are tied to the current challenge and verification gates completion', async () => {
    const preparation = new LoginPreparation(() => 'current')
    let loggedIn = false
    const entered = []
    const context = {
        pages: () => [
            {
                url: () => 'https://login.live.com/',
                keyboard: { insertText: async text => entered.push(text) }
            }
        ]
    }
    const waiting = preparation.waitForAI(context, accounts[0], 'mobile', async () => loggedIn)
    const { id } = preparation.describe()
    try {
        await assert.rejects(preparation.interact('other', { action: 'text', text: 'example' }), {
            code: 'LOGIN_CONFLICT'
        })
        await preparation.interact(id, { action: 'text', text: 'example' })
        assert.deepEqual(entered, ['example'])
        await assert.rejects(preparation.interact(id, { action: 'verify' }), { code: 'LOGIN_CONFLICT' })
        assert.equal(preparation.describe().id, id)
    } finally {
        loggedIn = true
        await preparation.interact(id, { action: 'verify' })
        await waiting
    }
    assert.equal(preparation.describe(), null)
    await assert.rejects(preparation.interact(id, { action: 'text', text: 'stale' }), { code: 'LOGIN_CONFLICT' })
})
