const assert = require('node:assert/strict')
const test = require('node:test')
require('ts-node/register/transpile-only')
const { cookiesForUrl, mergeResponseCookies } = require('../../src/browser/Cookies.ts')

const origin = 'https://login.example.test/account'
const nested = 'https://sub.login.example.test/account'
const values = (jar, url) => cookiesForUrl(jar, url).map(cookie => cookie.value)

test('host-only, domain and path variants survive updates and expire independently', () => {
    const jar = mergeResponseCookies([], origin, [
        'sid=host; Path=/; Secure; HttpOnly',
        'sid=domain; Domain=LOGIN.EXAMPLE.TEST; Path=/; Secure',
        'sid=path; Path=/account; Secure'
    ])
    assert.deepEqual(values(jar, origin), ['path', 'host', 'domain'])
    assert.deepEqual(values(jar, nested), ['domain'])
    assert.deepEqual(values(jar, origin + 'ing'), ['host', 'domain'])
    assert.deepEqual(values(jar, 'http://login.example.test/'), [])
    assert.deepEqual(values(jar, 'https://otherlogin.example.test/'), [])
    const changed = mergeResponseCookies(jar, origin, 'sid=next; Domain=.login.example.test; Path=/')
    assert.deepEqual(values(changed, nested), ['next'])
    const deleted = mergeResponseCookies(changed, origin, 'sid=; Domain=login.example.test; Max-Age=0; Path=/')
    assert.deepEqual(values(deleted, origin), ['path', 'host'])
    assert.deepEqual(values(deleted, nested), [])
})

test('legacy undotted domains stay host-only and unrelated response domains are rejected', () => {
    const jar = [{ name: 'sid', value: 'legacy', path: '/', domain: 'login.example.test', expires: -1 }]
    assert.deepEqual(values(jar, nested), [])
    assert.equal(
        mergeResponseCookies(jar, origin, [
            'sid=invalid; Domain=elsewhere.test',
            'sid=invalid; Domain=test',
            '__Host-id=invalid; Domain=login.example.test; Secure; Path=/'
        ]),
        jar
    )
    const combined = 'sid=host; Max-Age=60; Expires=Thu, 01 Jan 1970 00:00:00 GMT, sid=shared; Domain=example.test'
    assert.deepEqual(values(mergeResponseCookies(jar, origin, combined), origin), ['host', 'shared'])
})
