import type { Page } from 'patchright'
import { URLs } from '../../constants/urls'
import type { RewardsFlyoutData } from '../FlyoutDashboard'
import type { DashboardData } from '../../interface/DashboardData'

export const PREPARED_SESSION_REQUIRED = '会话失效或无法确认，请重新准备登录'

async function readSessionResponse<T>(page: Page, url: string): Promise<T | null> {
    const response = await page.request
        .get(url, {
            timeout: 15000,
            headers: { Accept: 'application/json' }
        })
        .catch(() => null)
    if (!response) return null
    try {
        if (!response.ok()) return null
        const expected = new URL(url)
        const actual = new URL(response.url())
        const regionalFlyout =
            url === URLs.bing.rewardsFlyoutUserInfo &&
            actual.origin === 'https://cn.bing.com' &&
            actual.pathname === expected.pathname
        if (actual.origin !== expected.origin && !regionalFlyout) return null
        return (await response.json().catch(() => null)) as T | null
    } finally {
        await response.dispose()
    }
}

export async function hasRewardsSession(page: Page): Promise<boolean> {
    const data = await readSessionResponse<DashboardData>(page, URLs.rewards.userInfoApi)
    const profile = data?.profile ?? data?.dashboard?.userProfile
    const status = data?.dashboard?.userStatus
    if (status?.isRewardsUser && !status.isMuidTrialUser && (profile?.ruid || profile?.attributes?.epuid)) return true

    const flyout = await readSessionResponse<RewardsFlyoutData>(page, URLs.bing.rewardsFlyoutUserInfo)
    const user = flyout?.userInfo
    return Boolean(!flyout?.isError && user?.isRewardsUser && (user.profile?.ruid || user.profile?.attributes?.epuid))
}

export async function verifyAccountProfile(page: Page, email: string): Promise<boolean> {
    const response = await page.goto('https://account.microsoft.com/profile', {
        waitUntil: 'domcontentloaded',
        timeout: 20000
    })
    if (!response?.ok() || new URL(page.url()).hostname !== 'account.microsoft.com') return false
    const escaped = email.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const identity = page.getByText(new RegExp(`^\\s*${escaped}\\s*$`, 'i')).first()
    const visible = await identity.waitFor({ state: 'visible', timeout: 5000 }).then(
        () => true,
        () => false
    )
    return visible && new URL(page.url()).hostname === 'account.microsoft.com'
}
