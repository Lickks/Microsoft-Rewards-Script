const assert = require('node:assert/strict')
const test = require('node:test')
require('ts-node/register/transpile-only')

const { hasBingRewardsData, hasRewardsSession } = require('../../src/browser/auth/PreparedSession.ts')
const { URLs } = require('../../src/constants/urls.ts')
const ReactFunc = require('../../src/browser/ReactFunc.ts').default

test('accepts only a signed-in Rewards member with the exact email in the account menu', () => {
    const react = new ReactFunc({ logger: { debug() {}, warn() {}, error() {} } })
    const email = 'member@example.invalid'
    const payload = (signedIn, level, actualEmail) => {
        const chunks = [
            JSON.stringify({ isSignedIn: signedIn }),
            JSON.stringify({ level, pointsProgress: 1, pointsRemaining: 2 }),
            JSON.stringify([
                { name: 'HeaderProfileFlyout_Logout' },
                { className: 'pii truncate', children: actualEmail },
                { name: 'Header_ManageAccountLink' },
                { children: email }
            ])
        ].join('\n')
        return `<script>self.__next_f.push([1,${JSON.stringify(chunks)}])</script>`
    }
    assert.equal(react.rewardsDashboardIdentity(payload(true, 1, email.toUpperCase()), email), 'match')
    assert.equal(react.rewardsDashboardIdentity(payload(true, 1, 'different@example.invalid'), email), 'mismatch')
    assert.equal(react.rewardsDashboardIdentity(payload(false, 1, email), email), 'unavailable')
    assert.equal(react.rewardsDashboardIdentity(payload(true, 0, email), email), 'unavailable')
})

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

test('Bing continuation requires the member payload and a real balance from the flyout endpoint', async () => {
    let userInfo = member
    let userStatus = { isRewardsUser: true, availablePoints: 0 }
    let url = URLs.bing.rewardsFlyoutUserInfo.replace('www.bing.com', 'cn.bing.com')
    const page = {
        goto: async () => ({
            ok: () => true,
            url: () => url,
            json: async () => ({ userInfo, flyoutResult: { userStatus } })
        })
    }
    assert.equal(await hasBingRewardsData(page), true)
    userInfo = { ...member, isRewardsUser: false }
    assert.equal(await hasBingRewardsData(page), false)
    userInfo = member
    userStatus = { isRewardsUser: true }
    assert.equal(await hasBingRewardsData(page), false)
    userStatus.availablePoints = 5
    url = 'https://cn.bing.com/'
    assert.equal(await hasBingRewardsData(page), false)
})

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

for (const channel of ['obscura', 'chromium']) {
    test(`verifies ${channel} manual login through a separate page in the same browser context`, async () => {
        const browser = browserWithFlyout(
            URLs.bing.rewardsFlyoutUserInfo.replace('www.bing.com', 'cn.bing.com'),
            member
        )
        const visited = []
        let closed = false
        const page = {
            get request() {
                throw new Error('Manual verification must use browser navigation')
            },
            context: () => ({
                newPage: async () => ({
                    goto: async url => {
                        visited.push(url)
                        return browser.request.get(url)
                    },
                    close: async () => {
                        closed = true
                    }
                })
            })
        }
        assert.equal(await hasRewardsSession(page, channel, channel === 'chromium' ? true : undefined), true)
        assert.deepEqual(visited, [URLs.rewards.userInfoApi, URLs.bing.rewardsFlyoutUserInfo])
        assert.equal(closed, true)
    })
}
