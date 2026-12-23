import assert from 'node:assert/strict'
import test from 'node:test'
import vm from 'node:vm'
import { submitRewardsCallback } from './obscuraRewardsCallback.js'

test('submits only a blank Microsoft completion page with the exact Rewards OAuth form', () => {
    const scope = {
        loginOrigin: 'https://login.live.com',
        submitPath: '/ppsecure/post.srf',
        callbackOrigin: 'https://rewards.bing.com',
        callbackPath: '/auth/callback'
    }
    const form = {
        method: 'post',
        action: scope.callbackOrigin + scope.callbackPath,
        elements: ['code', 'state'].map(name => ({ tagName: 'INPUT', type: 'hidden', name }))
    }
    const document = { readyState: 'complete', body: { innerText: '' }, forms: [form] }
    const location = new URL(scope.submitPath, scope.loginOrigin)
    let submissions = 0
    class HTMLFormElement {
        submit() {
            assert.equal(this, form)
            submissions++
        }
    }
    const run = () =>
        vm.runInNewContext(`(${submitRewardsCallback.toString()})(scope)`, {
            scope,
            URL,
            document,
            location,
            HTMLFormElement
        })

    document.body.innerText = 'Approve sign-in'
    assert.equal(run(), false)
    document.body.innerText = ''
    form.action = 'https://other.example/auth/callback'
    assert.equal(run(), false)
    form.action = scope.callbackOrigin + scope.callbackPath
    form.elements[0].name = 'error'
    assert.equal(run(), false)
    form.elements[0].name = 'code'
    form.elements[0].type = 'text'
    assert.equal(run(), false)
    form.elements[0].type = 'hidden'
    assert.equal(run(), true)
    assert.equal(submissions, 1)
})
