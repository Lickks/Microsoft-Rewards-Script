import type { APIResponse, Page, Response } from 'patchright'
import { URLs } from '../../constants/urls'
import type { RewardsFlyoutData } from '../FlyoutDashboard'
import type { DashboardData } from '../../interface/DashboardData'
import type ReactFunc from '../ReactFunc'

export const PREPARED_SESSION_REQUIRED = '会话失效或无法确认，请重新准备登录'

export async function verifyRewardsDashboardIdentity(page: Page, react: ReactFunc, email: string) {
    const response = await page
        .goto(URLs.rewards.dashboard, { waitUntil: 'domcontentloaded', timeout: 12000 })
        .catch(() => null)
    if (!response?.ok() || response.url() !== URLs.rewards.dashboard) return 'unavailable'
    return react.rewardsDashboardIdentity(await response.text().catch(() => ''), email)
}

async function readSessionResponse<T>(response: APIResponse | Response | null, url: string): Promise<T | null> {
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
        if ('dispose' in response) await response.dispose()
    }
}

export async function getBingRewardsProfile(page: Page) {
    const url = URLs.bing.rewardsFlyoutUserInfo
    const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 12000 }).catch(() => null)
    if (!response || new URL(response.url()).pathname !== new URL(url).pathname) return null
    const data = await readSessionResponse<RewardsFlyoutData>(response, url)
    const user = data?.userInfo
    const status = data?.flyoutResult?.userStatus
    const balance = status?.availablePoints ?? user?.balance
    const verified =
        !data?.isError &&
        user?.isRewardsUser &&
        status?.isRewardsUser &&
        (user.profile?.ruid || user.profile?.attributes?.epuid) &&
        typeof balance === 'number' &&
        Number.isSafeInteger(balance) &&
        balance >= 0
    return verified ? { ruid: user.profile?.ruid, epuid: user.profile?.attributes?.epuid } : null
}

export async function hasBingRewardsData(page: Page): Promise<boolean> {
    return Boolean(await getBingRewardsProfile(page))
}

export async function hasRewardsSession(
    page: Page,
    browserChannel?: string,
    useBrowserPage = browserChannel === 'obscura'
): Promise<boolean> {
    const probe = useBrowserPage ? await page.context().newPage() : null
    async function read<T>(url: string): Promise<T | null> {
        const request = probe
            ? probe.goto(url, { waitUntil: 'domcontentloaded', timeout: 15000 })
            : page.request.get(url, { timeout: 15000, headers: { Accept: 'application/json' } })
        return readSessionResponse<T>(await request.catch(() => null), url)
    }

    try {
        const data = await read<DashboardData>(URLs.rewards.userInfoApi)
        const profile = data?.profile ?? data?.dashboard?.userProfile
        const status = data?.dashboard?.userStatus
        if (status?.isRewardsUser && !status.isMuidTrialUser && (profile?.ruid || profile?.attributes?.epuid))
            return true

        const flyout = await read<RewardsFlyoutData>(URLs.bing.rewardsFlyoutUserInfo)
        const user = flyout?.userInfo
        return Boolean(
            !flyout?.isError && user?.isRewardsUser && (user.profile?.ruid || user.profile?.attributes?.epuid)
        )
    } finally {
        await probe?.close().catch(() => {})
    }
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
