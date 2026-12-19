import assert from 'node:assert/strict'
import test from 'node:test'
import { LoginPreparation } from './loginPreparation.js'

const accounts = [2, 5, 8, 11].map(index => ({
    index,
    email: `account-${index}@example.invalid`,
    runtime: {},
    savedPlatforms: new Set(['mobile', 'desktop'])
}))

const createBot = () => ({ verifyLoginHttp: async () => {}, needsDesktopLogin: () => true })

test('checks three accounts concurrently and accepts the ready subset despite an AI login waiting', async () => {
    let revision = 'old'
    const preparation = new LoginPreparation(() => revision)
    preparation.revision = revision
    const reached = []
    const waitForFirstThree = Promise.withResolvers()
    const ai = Promise.withResolvers()
    const aiStarted = Promise.withResolvers()
    const aiFinished = Promise.withResolvers()
    preparation.checkStoredSession = async (_bot, account, platform) => {
        if (platform === 'mobile') {
            reached.push(account.index)
            if (reached.length === 3) waitForFirstThree.resolve()
            await waitForFirstThree.promise
        }
        return account.index !== 2 || platform !== 'desktop'
    }
    const originalQueue = preparation.processLoginQueue.bind(preparation)
    preparation.processLoginQueue = async () => {
        await originalQueue()
        aiFinished.resolve()
    }
    preparation.signIn = async () => {
        aiStarted.resolve()
        await ai.promise
    }

    const allChecked = preparation.prepare(createBot, accounts)
    try {
        await waitForFirstThree.promise
        assert.deepEqual(reached, [2, 5, 8])
        await aiStarted.promise
        await allChecked
        assert.deepEqual(reached, [2, 5, 8, 11])
        assert.equal(preparation.status(2).state, 'needsLogin')
        assert.equal(preparation.status(11).state, 'ready')
        assert.throws(() => preparation.assertReady(accounts), { code: 'LOGIN_NOT_READY' })
        preparation.assertReady(accounts.slice(1))
    } finally {
        ai.resolve()
        await aiFinished.promise
    }
    preparation.assertReady(accounts)
    revision = 'new'
    assert.throws(() => preparation.assertReady(accounts), { code: 'LOGIN_NOT_READY' })
})

test('classifies network errors without sending a saved session to AI login', async () => {
    const preparation = new LoginPreparation(() => 'current')
    preparation.revision = 'current'
    preparation.checkStoredSession = async () => assert.fail('browser must not be opened')
    preparation.signIn = async () => assert.fail('AI login must not be opened')
    await preparation.prepare(
        () => ({
            verifyLoginHttp: async () => {
                throw new Error('proxy unreachable')
            }
        }),
        [accounts[0]]
    )
    assert.deepEqual(preparation.status(2).network, { http: 'failed' })
    assert.equal(preparation.status(2).state, 'blocked')
    assert.equal(preparation.status(2).hasStoredSession, true)
    assert.throws(() => preparation.assertReady([accounts[0]]), { code: 'LOGIN_NOT_READY' })
})

test('explicit re-login opens only the selected platform even with an existing session', async () => {
    for (const platform of ['mobile', 'desktop']) {
        const preparation = new LoginPreparation(() => 'current')
        preparation.revision = 'current'
        preparation.checkStoredSession = async () => assert.fail('explicit re-login must open a fresh session')
        const finished = Promise.withResolvers()
        preparation.onIdle = () => finished.resolve()
        const opened = []
        preparation.signIn = async (_, account, actualPlatform) => {
            opened.push([account.index, actualPlatform])
            return actualPlatform === 'mobile' ? false : undefined
        }
        await preparation.prepare(createBot, [{ ...accounts[0], platform, wasReady: true }])
        await finished.promise
        assert.deepEqual(opened, [[accounts[0].index, platform]])
        assert.equal(preparation.status(accounts[0].index).state, 'ready')
        assert.equal(preparation.status(accounts[0].index).appAuthorized, platform === 'mobile' ? false : undefined)
    }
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
