import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import test from 'node:test'
import { LoginPreparation, openRewardsVerificationPage } from './loginPreparation.js'

test('reports Rewards verification navigation failures without revealing the login URL', async () => {
    const page = {
        url: () => 'https://login.live.com/oauth20_authorize.srf?state=private',
        goto: async () => ({ ok: () => true })
    }
    await assert.rejects(openRewardsVerificationPage(page), {
        code: 'LOGIN_CONFLICT',
        message: 'Rewards 核验被转到微软登录页（login.live.com）。请等原窗口完成登录后再验证。'
    })
    page.goto = async () => ({ ok: () => false, status: () => 503 })
    await assert.rejects(openRewardsVerificationPage(page), { message: /HTTP 503/ })
    page.goto = async () => {
        throw Object.assign(new Error('navigation timeout with private URL'), { name: 'TimeoutError' })
    }
    await assert.rejects(openRewardsVerificationPage(page), {
        message: 'Rewards 核验页面加载超时（login.live.com）。请稍后再点「验证登录」。'
    })
    page.url = () => 'https://rewards.bing.com/earn'
    page.goto = async () => ({ ok: () => true })
    await openRewardsVerificationPage(page)
})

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
    let verificationError
    const entered = []
    const context = {
        pages: () => [
            {
                url: () => 'https://login.live.com/',
                keyboard: { insertText: async text => entered.push(text) }
            }
        ]
    }
    const waiting = preparation.waitForAI(context, accounts[0], 'mobile', async () => {
        if (verificationError) throw verificationError
        return loggedIn
    })
    const { id } = preparation.describe()
    try {
        await assert.rejects(preparation.interact('other', { action: 'text', text: 'example' }), {
            code: 'LOGIN_CONFLICT'
        })
        await preparation.interact(id, { action: 'text', text: 'example' })
        assert.deepEqual(entered, ['example'])
        await assert.rejects(preparation.interact(id, { action: 'verify' }), { code: 'LOGIN_CONFLICT' })
        verificationError = Object.assign(new Error('任务浏览器未能确认 Rewards 会员会话，请重试。'), {
            code: 'LOGIN_CONFLICT'
        })
        await assert.rejects(preparation.interact(id, { action: 'verify' }), verificationError)
        assert.equal(preparation.describe().id, id)
    } finally {
        verificationError = undefined
        loggedIn = true
        await preparation.interact(id, { action: 'verify' })
        await waiting
    }
    assert.equal(preparation.describe(), null)
    await assert.rejects(preparation.interact(id, { action: 'text', text: 'stale' }), { code: 'LOGIN_CONFLICT' })
})

test('manual login pushes the latest frame without holding up clicks and reports sign-in request failures', async () => {
    const preparation = new LoginPreparation(() => 'current')
    const client = new EventEmitter()
    const commands = []
    client.send = async (method, args) => commands.push([method, args])
    client.detach = async () => commands.push(['detach'])
    const context = new EventEmitter()
    const clicks = []
    const focusChecks = []
    const page = Object.assign(new EventEmitter(), {
        url: () => 'https://login.live.com/',
        viewportSize: () => ({ width: 400, height: 800 }),
        mouse: { click: async (...coordinates) => clicks.push(coordinates) },
        evaluate: async (_callback, position) => focusChecks.push(position)
    })
    context.pages = () => [page]
    context.newCDPSession = async () => client

    const waiting = preparation.waitForAI(context, accounts[0], 'mobile', async () => true, true)
    const challenge = preparation.getChallenge(preparation.describe().id)
    const { liveView } = await preparation.openLiveView(challenge)
    try {
        const firstFrame = once(liveView, 'frame')
        client.emit('Page.screencastFrame', { data: 'outdated-image', sessionId: 1 })
        client.emit('Page.screencastFrame', { data: 'latest-image', sessionId: 2 })
        await preparation.interact(challenge.id, { action: 'click', x: 50, y: 60 })
        assert.deepEqual(clicks, [[50, 60]])
        assert.deepEqual(focusChecks, [{ x: 50, y: 60 }])
        assert.equal(liveView.frame, null)
        assert.deepEqual(await firstFrame, [
            {
                host: 'login.live.com',
                viewport: { width: 400, height: 800 },
                frame: { image: 'latest-image', id: 1 }
            }
        ])
        assert.deepEqual(
            commands.filter(([method]) => method === 'Page.screencastFrameAck').map(([, value]) => value.sessionId),
            [1, 2]
        )

        const network = []
        liveView.on('network', state => network.push(state))
        const request = {
            method: () => 'POST',
            url: () => 'https://login.live.com/GetCredentialType.srf?secret=fixture',
            frame: () => ({ page: () => page }),
            failure: () => ({ errorText: 'net::ERR_CONNECTION_RESET' })
        }
        context.emit('request', { ...request, url: () => 'https://login.live.com/telemetry' })
        context.emit('request', request)
        context.emit('requestfailed', request)
        assert.deepEqual(network, [
            { host: 'login.live.com', state: 'pending' },
            {
                host: 'login.live.com',
                state: 'failed',
                elapsedMs: network[1]?.elapsedMs,
                error: 'net::ERR_CONNECTION_RESET'
            }
        ])
        assert.ok(Number.isInteger(network[1].elapsedMs))
    } finally {
        await preparation.interact(challenge.id, { action: 'verify' })
        await waiting
    }
    assert.equal(context.listenerCount('request'), 0)
    assert.deepEqual(commands.at(-1), ['detach'])
})
