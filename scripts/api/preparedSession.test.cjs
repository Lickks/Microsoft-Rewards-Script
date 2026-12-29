const assert = require('node:assert/strict')
const test = require('node:test')
require('ts-node/register/transpile-only')

const { hasBingRewardsData, hasRewardsSession } = require('../../src/browser/auth/PreparedSession.ts')
const { URLs } = require('../../src/constants/urls.ts')
const ReactFunc = require('../../src/browser/ReactFunc.ts').default
const { MobileAccessLogin } = require('../../src/browser/auth/methods/MobileAccessLogin.ts')
const { MicrosoftRewardsBot } = require('../../src/index.ts')

test('interactive App authorization requires the original state and the Microsoft callback', async () => {
    let current
    const page = {
        goto: async url => {
            current = url
        },
        url: () => current
    }
    const hasCallback = await new MobileAccessLogin({}, page).openInteractive('member@example.invalid')
    assert.equal(hasCallback(), false)
    const state = new URL(current).searchParams.get('state')
    assert.ok(state)
    current = URLs.auth.oauthRedirect + '?state=other&code=test'
    assert.equal(hasCallback(), false)
    current = 'https://example.invalid/oauth20_desktop.srf?state=' + state + '&code=test'
    assert.equal(hasCallback(), false)
    current = URLs.auth.oauthRedirect + '?state=' + state + '&error=access_denied'
    assert.equal(hasCallback(), false)
    current = URLs.auth.oauthRedirect + '?state=' + state + '&code=test'
    assert.equal(hasCallback(), true)
})

test('App verification opens the candidate session separately and requires matching web and App members', async t => {
    const bot = new MicrosoftRewardsBot({ browserChannel: 'obscura', clusters: 1 })
    const account = { email: 'member@example.invalid', proxy: { url: '' } }
    const candidate = { cookies: [], origins: [] }
    const verified = { cookies: [], origins: [] }
    const context = { storageState: t.mock.fn(async () => verified) }
    const page = {
        context: () => context,
        goto: async url => ({
            url: () => url,
            ok: () => true,
            text: async () => 'dashboard',
            json: async () => ({
                userInfo: member,
                flyoutResult: { userStatus: { isRewardsUser: true, availablePoints: 0 } }
            })
        })
    }
    bot.openLoginPage = t.mock.fn(async () => page)
    bot.browser.func.closeBrowser = t.mock.fn(async () => {})
    bot.browser.react.rewardsDashboardIdentity = () => 'match'
    bot.login.getAppAccessToken = async () => ''
    await assert.rejects(bot.verifyAppSession(account, candidate), /暂时无法复用/)
    bot.login.getAppAccessToken = async () => 'test'
    bot.browser.func.getAppDashboardData = async () => ({ response: { profile: { ruid: 'other' } } })
    await assert.rejects(bot.verifyAppSession(account, candidate), /同一会员/)
    assert.equal(context.storageState.mock.callCount(), 0)
    bot.browser.func.getAppDashboardData = async () => ({ response: { profile: member.profile } })
    assert.equal(await bot.verifyAppSession(account, candidate), verified)
    assert.equal(bot.accessToken, '')
    assert.deepEqual(bot.openLoginPage.mock.calls[0].arguments, [account, true, false, candidate])
    assert.equal(bot.browser.func.closeBrowser.mock.callCount(), 3)
    assert.ok(bot.browser.func.closeBrowser.mock.calls.every(call => call.arguments[2] === false))
})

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
