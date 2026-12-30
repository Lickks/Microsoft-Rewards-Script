import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { listStoredSessions } from './sessionStore.js'
import { selectRunAccounts } from './accounts.js'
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
const accountEnv = indexes =>
    Object.fromEntries(indexes.map(index => [`ACCOUNT_${index}_EMAIL`, `account-${index}@example.invalid`]))

test('first Docker login uses stored web session metadata independently of run history', t => {
    const dir = mkdtempSync(join(tmpdir(), 'first-login-'))
    const preparation = new LoginPreparation(
        () => 'current',
        path => listStoredSessions(dir, path).sessions
    )
    const first = { index: 1, email: 'one@example.invalid' }
    const describe = () => {
        preparation.describeAccounts([first], dir)
        return first.login
    }
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    assert.equal(describe().sessionState, 'first')
    const db = new DatabaseSync(join(dir, 'sessions.db'))
    try {
        db.exec(
            'CREATE TABLE sessions (email TEXT, platform TEXT, storage_state TEXT, fingerprint TEXT, updated_at INTEGER)'
        )
        const insert = db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?)')
        insert.run(first.email, 'mobile', null, '{}', Date.now())
        assert.equal(describe().sessionState, 'first')
        insert.run(first.email, 'desktop', JSON.stringify({ cookies: [{ expires: 1 }] }), null, Date.now())
        assert.equal(describe().sessionState, 'expired')
        db.prepare('UPDATE sessions SET storage_state = ? WHERE platform = ?').run(
            JSON.stringify({ cookies: [{ expires: -1, value: 'fixture-value' }] }),
            'mobile'
        )
        assert.equal(describe().sessionState, 'stored')
        assert.equal(JSON.stringify(describe()).includes('fixture-value'), false)
        preparation.revision = 'current'
        preparation.accounts.set(first.index, { state: 'ready' })
        assert.equal(describe().state, 'ready')
        preparation.accounts.set(first.index, { state: 'waiting', platform: 'desktop' })
        assert.equal(describe().state, 'waiting')
    } finally {
        db.close()
    }
})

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
        const selection = selectRunAccounts({}, preparation, accountEnv([2, 5, 8, 11]))
        assert.deepEqual(
            selection.includedAccounts.map(account => account.index),
            [5, 8, 11]
        )
        assert.deepEqual(
            selection.skippedAccounts.map(account => account.index),
            [2]
        )
    } finally {
        ai.resolve()
        await aiFinished.promise
    }
    assert.equal(selectRunAccounts({}, preparation, accountEnv([2, 5, 8, 11])).skippedAccounts, undefined)
    revision = 'new'
    assert.equal(selectRunAccounts({}, preparation, accountEnv([2, 5, 8, 11])).includedAccounts.length, 4)
})

test('starts five ready accounts and reports the skipped account using its original slot', () => {
    const sourceEnv = { ...accountEnv([1, 2, 3, 4, 5, 6]), ACCOUNT_6_GEO_LOCALE: 'auto' }
    const preparation = new LoginPreparation(() => 'current')
    preparation.revision = 'current'
    for (const index of [1, 2, 4, 5, 6]) preparation.accounts.set(index, { state: 'ready' })
    preparation.accounts.set(3, { state: 'needsLogin' })

    const selection = selectRunAccounts({}, preparation, sourceEnv)
    assert.deepEqual(
        selection.includedAccounts.map(account => account.index),
        [1, 2, 4, 5, 6]
    )
    assert.deepEqual(selection.skippedAccounts, [{ index: 3, state: 'needsLogin', reason: '正在准备手动登录' }])
    assert.match(selection.skippedAccountsNote, /ACCOUNT_3：正在准备手动登录/)
    assert.equal(selection.env.ACCOUNT_3_EMAIL, sourceEnv.ACCOUNT_4_EMAIL)
    assert.equal(selection.env.ACCOUNT_5_EMAIL, sourceEnv.ACCOUNT_6_EMAIL)
    assert.equal(selection.env.ACCOUNT_5_GEO_LOCALE, 'auto')
    assert.equal(selection.env.ACCOUNT_6_EMAIL, '')

    const excluded = selectRunAccounts({ excludedAccountIndexes: [1, 6] }, preparation, sourceEnv)
    assert.deepEqual(
        excluded.excludedAccounts.map(account => account.index),
        [1, 6]
    )
    assert.deepEqual(
        excluded.includedAccounts.map(account => account.index),
        [2, 4, 5]
    )
    assert.throws(() => selectRunAccounts({ accountIndex: 3 }, preparation, sourceEnv), { code: 'LOGIN_NOT_READY' })
    assert.throws(() => selectRunAccounts({ excludedAccountIndexes: [1, 2, 4, 5, 6] }, preparation, sourceEnv), {
        code: 'LOGIN_NOT_READY'
    })
    assert.equal(
        selectRunAccounts({ accountIndex: 4 }, preparation, sourceEnv).env.ACCOUNT_1_EMAIL,
        sourceEnv.ACCOUNT_4_EMAIL
    )
    assert.equal(selectRunAccounts({}, null, sourceEnv).includedAccounts.length, 6)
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
    assert.equal(selectRunAccounts({}, preparation, accountEnv([2])).includedAccounts.length, 1)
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

test('unified login reuses a verified desktop and checks only the selected account', async () => {
    for (const desktopReady of [true, false]) {
        const done = Promise.withResolvers()
        const preparation = new LoginPreparation(
            () => 'current',
            undefined,
            () => done.resolve()
        )
        preparation.revision = 'current'
        const opened = []
        preparation.checkStoredSession = async (_, account, platform) => {
            assert.equal(account.index, 2)
            assert.equal(platform, 'desktop')
            return desktopReady
        }
        preparation.signIn = async (_, account, platform) => {
            opened.push([account.index, platform])
            return platform === 'mobile' ? true : undefined
        }
        await preparation.prepare(createBot, [{ ...accounts[0], platform: 'unified' }])
        await done.promise
        assert.deepEqual(
            opened,
            desktopReady
                ? [[2, 'mobile']]
                : [
                      [2, 'mobile'],
                      [2, 'desktop']
                  ]
        )
        assert.equal(preparation.status(2).state, 'ready')
        assert.equal(preparation.status(2).appAuthorized, true)
        assert.equal(preparation.status(5).state, 'pending')
    }
})

test('a pending mobile login can continue to App verification without exposing the redirect', async () => {
    const preparation = new LoginPreparation(() => 'current')
    let arrived = false
    const done = preparation.waitForAI(
        {},
        accounts[0],
        'mobile',
        async () => arrived,
        false,
        () => arrived
    )
    const { id, canVerify } = preparation.describe()
    assert.equal(canVerify, false)
    arrived = true
    assert.equal(preparation.describe().canVerify, true)
    await preparation.interact(id, { action: 'verify', unified: true })
    assert.equal(await done, true)
    assert.equal(preparation.describe(), null)
})

test('a cancelled or expired App challenge preserves web readiness and subsequent authorization can succeed', async () => {
    const preparation = new LoginPreparation(() => 'current')
    preparation.revision = 'current'
    const account = { ...accounts[0], platform: 'app', wasReady: true, appAuthorized: false }
    for (const result of ['cancel', 'timeout', 'verify']) {
        const done = Promise.withResolvers()
        preparation.onIdle = () => done.resolve()
        preparation.signIn = async (_bot, target, platform) => {
            assert.equal(platform, 'app')
            await preparation.waitForAI({}, target, platform, async () => true)
            return true
        }
        await preparation.prepare(createBot, [account])
        const { id } = preparation.describe()
        if (result === 'timeout') preparation.getChallenge(id).finish(new Error('登录等待超时'))
        else await preparation.interact(id, { action: result })
        await done.promise
        assert.equal(preparation.status(account.index).state, 'ready')
        assert.equal(preparation.status(account.index).appAuthorized, result === 'verify')
        assert.equal(preparation.describe(), null)
    }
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

test('App authorization checks web membership first and saves only a reusable session', async t => {
    const { default: store } = await import('../../dist/util/SessionStore.js')
    const save = t.mock.method(store, 'saveStorageState', () => {})
    const member = { isRewardsUser: true, profile: { ruid: 'fixture' } }
    const verified = { cookies: [], origins: [] }
    for (const mode of ['app', 'unified', 'expired', 'manual', 'mismatch']) {
        save.mock.resetCalls()
        const preparation = new LoginPreparation(() => 'current')
        preparation.revision = 'current'
        const account = { ...accounts[0], platform: mode === 'unified' ? 'unified' : 'app' }
        preparation.accounts.set(account.index, { state: 'ready' })
        const steps = []
        const context = { storageState: async () => ({}), newPage: async () => page }
        let current
        const page = {
            viewportSize: () => null,
            context: () => context,
            close: async () => {},
            url: () => current,
            goto: async url => {
                current = url
                return {
                    url: () => url,
                    ok: () => true,
                    text: async () => '',
                    json: async () => {
                        steps.push('bing')
                        return { userInfo: member, flyoutResult: { userStatus: { ...member, availablePoints: 0 } } }
                    }
                }
            }
        }
        const bot = {
            config: { sessionPath: 'fixture' },
            needsAppActivities: () => true,
            openLoginPage: async () => page,
            browser: {
                react: {
                    rewardsDashboardIdentity: () => {
                        steps.push('rewards')
                        return mode === 'expired' && steps.length === 1 ? 'unavailable' : 'match'
                    }
                },
                func: { closeBrowser: async () => {} }
            },
            verifyMobileAppLogin: async () => {
                steps.push('silent')
                return mode !== 'manual'
            },
            verifyAppSession: async () => {
                steps.push('restart')
                if (mode === 'mismatch') throw new Error('wrong member')
                return verified
            }
        }
        preparation.navigateLogin = async () => {}
        preparation.waitForAI = async (_, target, platform, verify) => {
            steps.push(platform)
            if (platform === 'app') {
                await assert.rejects(
                    verify(() => true),
                    /尚未收到/
                )
                throw new Error('cancelled')
            }
            return verify(() => true)
        }
        const result = preparation.signIn(bot, account, mode === 'unified' ? 'mobile' : 'app')
        const expected = mode === 'expired' ? ['rewards', 'mobile', 'rewards'] : ['rewards']
        expected.push('bing', 'silent', mode === 'manual' ? 'app' : 'restart')
        if (mode === 'manual' || mode === 'mismatch') {
            await assert.rejects(result, mode === 'manual' ? /cancelled/ : /核验或保存失败/)
            assert.equal(save.mock.callCount(), 0)
        } else {
            assert.equal(await result, true)
            assert.deepEqual(
                save.mock.calls.map(call => call.arguments),
                [['fixture', account.email, true, verified]]
            )
        }
        assert.deepEqual(steps, expected)
    }
})
