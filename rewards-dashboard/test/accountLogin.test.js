import assert from 'node:assert/strict'
import test from 'node:test'

test('manual login stays discoverable before the first run, after expiry and while resuming', async () => {
    const { loginPresentation } = await import('../public/views/accountLogin.js')
    const login = { state: 'pending', automatic: true, unified: true, sessionState: 'first' }
    assert.equal(loginPresentation(login).label, '首次登录')
    assert.equal(loginPresentation(login).action, '手动登录')
    assert.equal(loginPresentation({ ...login, sessionState: 'stored' }).label, '会话已保存')
    assert.equal(loginPresentation({ ...login, sessionState: 'expired' }).action, '重新登录')
    assert.equal(loginPresentation({ ...login, state: 'waiting' }).action, '继续登录')
    assert.equal(loginPresentation({ ...login, state: 'checking' }).highlight, false)
    const unavailable = loginPresentation({ ...login, dashboardAuthRequired: true, setupRequired: 'API_TOKEN' })
    assert.match(unavailable.setupHint, /DASHBOARD_USERNAME、DASHBOARD_PASSWORD、API_TOKEN/)
})

test('login input merges adjacent text without crossing editing actions', async () => {
    const { createLoginCommandQueue } = await import('../public/views/accountLogin.js')
    const sent = []
    const click = Promise.withResolvers()
    const queue = createLoginCommandQueue(async command => {
        sent.push(command)
        if (command.action === 'click') await click.promise
    })
    const actions = [
        queue({ action: 'click', x: 1, y: 2 }),
        queue({ action: 'text', text: 'ab' }),
        queue({ action: 'text', text: 'cd' }),
        queue({ action: 'key', key: 'Backspace' }),
        queue({ action: 'text', text: 'e' }),
        queue({ action: 'key', key: 'Enter' })
    ]
    click.resolve()
    await Promise.all(actions)

    assert.deepEqual(sent, [
        { action: 'click', x: 1, y: 2 },
        { action: 'text', text: 'abcd' },
        { action: 'key', key: 'Backspace' },
        { action: 'text', text: 'e' },
        { action: 'key', key: 'Enter' }
    ])
})

test('login input stays within the API text limit and recovers from a failed request', async () => {
    const { createLoginCommandQueue } = await import('../public/views/accountLogin.js')
    const first = '🎮'.repeat(512)
    const sent = []
    const queue = createLoginCommandQueue(async command => {
        sent.push(command)
        if (command.text === first) throw Error('request failed')
    })

    const failed = assert.rejects(queue({ action: 'text', text: first }), /request failed/)
    await Promise.all([failed, queue({ action: 'text', text: 'next' }), queue({ action: 'verify' })])
    assert.deepEqual(sent, [{ action: 'text', text: first }, { action: 'text', text: 'next' }, { action: 'verify' }])
})

test('standalone App authorization can finish without an interactive page', async t => {
    const { openAccountLogin } = await import('../public/views/accountLogin.js')
    const dialog = {
        addEventListener() {},
        querySelector() {
            return this
        },
        showModal() {
            this.open = true
        },
        close() {
            this.open = false
        }
    }
    const previous = globalThis.document
    globalThis.document = { createElement: () => dialog, body: { append() {} } }
    t.after(() => {
        if (previous) globalThis.document = previous
        else delete globalThis.document
    })
    const client = {
        prepareLogin: t.mock.fn(),
        loginChallenge: async () => ({ preparing: false, challenge: null }),
        accounts: async () => ({ accounts: [{ index: 1, login: { state: 'ready', appAuthorized: true } }] })
    }
    const context = { api: { forServer: () => client }, invalidate() {}, refresh: async () => {}, toast: t.mock.fn() }
    await openAccountLogin({ index: 1 }, 'app', context)
    assert.deepEqual(client.prepareLogin.mock.calls[0].arguments, [{ accountIndex: 1, platform: 'app' }])
    assert.equal(dialog.open, false)
    assert.equal(context.toast.mock.calls[0].arguments[1], 'success')
})
