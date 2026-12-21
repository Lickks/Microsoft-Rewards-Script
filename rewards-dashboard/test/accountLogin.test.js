import assert from 'node:assert/strict'
import test from 'node:test'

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
