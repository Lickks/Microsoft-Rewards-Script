const assert = require('node:assert/strict')
const test = require('node:test')
require('ts-node/register/transpile-only')

const { hasRewardsSession } = require('../../src/browser/auth/PreparedSession.ts')
const { URLs } = require('../../src/constants/urls.ts')

function browserWithFlyout(finalUrl, userInfo) {
    return {
        request: {
            get: async url => ({
                ok: () => true,
                url: () => (url === URLs.rewards.userInfoApi ? 'https://login.live.com/' : finalUrl),
                json: async () => ({ userInfo }),
                dispose: async () => {}
            })
        }
    }
}

const member = { isRewardsUser: true, profile: { ruid: 'fixture' } }

test('accepts the authenticated Bing flyout redirected to the China endpoint', async () => {
    const url = URLs.bing.rewardsFlyoutUserInfo.replace('www.bing.com', 'cn.bing.com')
    assert.equal(await hasRewardsSession(browserWithFlyout(url, member)), true)
})

test('requires a membership response from the expected regional path', async () => {
    const url = URLs.bing.rewardsFlyoutUserInfo.replace('www.bing.com', 'cn.bing.com')
    assert.equal(await hasRewardsSession(browserWithFlyout(url, { ...member, isRewardsUser: false })), false)
    assert.equal(await hasRewardsSession(browserWithFlyout('https://cn.bing.com/', member)), false)
    assert.equal(
        await hasRewardsSession(browserWithFlyout(url.replace('cn.bing.com', 'example.invalid'), member)),
        false
    )
})
