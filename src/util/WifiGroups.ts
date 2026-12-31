import { setTimeout as sleep } from 'node:timers/promises'
import type { Account } from '../interface/Account'
import type { WifiManager } from './WifiManager'

export type WifiAccount = Account & { slot: number }

export interface WifiGroup {
    id: number
    name: string
    accounts: WifiAccount[]
    clusters: number
}

export interface WifiPlan {
    groups: WifiGroup[]
    retries: number
    waitSeconds: number
    checkIntervalSeconds: number
    restore: boolean
}

export function parseWifiPlan(accounts: Account[], clusters: number, env = process.env): WifiPlan | null {
    const flag = (key: string, fallback: boolean) => {
        const value = env[key]?.trim().toLowerCase()
        if (!value) return fallback
        if (['1', 'true', 'yes', 'on'].includes(value)) return true
        if (['0', 'false', 'no', 'off'].includes(value)) return false
        throw new Error(`${key} 必须为 true 或 false`)
    }
    if (!flag('WIFI_ENABLED', false)) return null

    const integer = (key: string, fallback: number, min = 1) => {
        const value = env[key]?.trim()
        if (!value) return fallback
        const n = Number(value)
        if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n < min)
            throw new Error(`${key} 必须是大于等于 ${min} 的整数`)
        return n
    }
    const defaultClusters = integer('WIFI_DEFAULT_CLUSTERS', Math.max(1, clusters))
    const ids = new Set<number>()
    for (const key of Object.keys(env)) {
        const match = /^WIFI_(.+)_(NAME|ACCOUNTS|CLUSTERS)$/.exec(key)
        if (!match || key === 'WIFI_DEFAULT_CLUSTERS') continue
        const id = match[1]!
        if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) throw new Error(`${key} 的组号必须为正整数`)
        ids.add(Number(id))
    }
    if (!ids.size) throw new Error('WIFI_ENABLED 已开启，请设置 WIFI_1_NAME 和 WIFI_1_ACCOUNTS')

    const slots = new Map<number, WifiAccount>()
    for (const account of accounts) {
        if (!account.slot || slots.has(account.slot)) throw new Error('账号缺少有效的唯一编号')
        slots.set(account.slot, { ...account, slot: account.slot })
    }
    if (!slots.size) throw new Error('没有有效账号')

    const groups: WifiGroup[] = []
    const assigned = new Map<number, string>()
    for (const id of [...ids].sort((a, b) => a - b)) {
        const prefix = `WIFI_${id}`
        const name = env[`${prefix}_NAME`]?.trim()
        const key = `${prefix}_ACCOUNTS`
        const ranges = env[key]?.trim()
        if (!name || /[\r\n\0]/.test(name)) throw new Error(`请设置有效的 ${prefix}_NAME`)
        if (!ranges) throw new Error(`请设置 ${key}`)
        const limit = integer(`${prefix}_CLUSTERS`, defaultClusters)
        const members: WifiAccount[] = []
        for (const part of ranges.split(',')) {
            const range = /^([1-9]\d*)(?:\s*-\s*([1-9]\d*))?$/.exec(part.trim())
            const start = Number(range?.[1])
            const end = Number(range?.[2] ?? start)
            if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end)
                throw new Error(`${key} 账号范围无效，请使用 1-3,5 这样的格式`)
            // 只匹配存在的编号，避免缺号位移或展开巨大的空区间。
            for (const [slot, account] of slots) {
                if (slot < start || slot > end) continue
                const previous = assigned.get(slot)
                if (previous) throw new Error(`账号 ${slot} 重复分配：${previous} 和 ${key}`)
                assigned.set(slot, key)
                members.push(account)
            }
        }
        members.sort((a, b) => a.slot - b.slot)
        groups.push({ id, name, accounts: members, clusters: Math.min(limit, members.length) })
    }
    const missing = [...slots.keys()].filter(slot => !assigned.has(slot))
    if (missing.length) throw new Error(`以下账号未分配 Wi-Fi 分组：${missing.join(',')}`)
    const waitSeconds = integer('WIFI_WAIT_SECONDS', 10, 0)
    if (waitSeconds * 1000 > 2147483647) throw new Error('WIFI_WAIT_SECONDS 超出计时器范围')
    const checkIntervalSeconds = integer('WIFI_CHECK_INTERVAL_SECONDS', 300)
    if (checkIntervalSeconds * 1000 > 2147483647) throw new Error('WIFI_CHECK_INTERVAL_SECONDS 超出计时器范围')
    return {
        groups,
        waitSeconds,
        checkIntervalSeconds,
        retries: integer('WIFI_RETRY', 3, 0),
        restore: flag('WIFI_RESTORE', true)
    }
}

type Network = Pick<WifiManager, 'prepare' | 'current' | 'switchTo' | 'verify'>
type Log = (message: string, warning?: boolean) => void

function describe(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
}

async function connect(
    network: Network,
    name: string,
    plan: WifiPlan,
    log: Log,
    finished: () => boolean
): Promise<string | undefined> {
    for (let attempt = 0; ; attempt++) {
        let waited = false
        try {
            const current = await network.current()
            if (finished()) return
            if (current !== name) {
                log(`${current === null ? 'Wi-Fi 已断开' : '当前 Wi-Fi 与目标不符'}，正在连接 ${name}`, true)
                try {
                    await network.switchTo(name)
                } catch (error) {
                    if (!plan.waitSeconds) throw error
                    log(`切换命令报错：${describe(error)}`, true)
                }
                if (plan.waitSeconds) {
                    log(`等待 ${plan.waitSeconds} 秒后检查 ${name} 是否已连接`)
                    await sleep(plan.waitSeconds * 1000)
                    waited = true
                    if (finished()) return
                }
            }
            await network.verify(name)
            return
        } catch (error) {
            if (finished()) return
            const reason = describe(error)
            log(`${name} 第 ${attempt + 1}/${plan.retries + 1} 次连接或检查失败：${reason}`, true)
            if (attempt >= plan.retries) return reason
            const delay = waited ? 1 : Math.max(1, plan.waitSeconds)
            log(`${delay} 秒后重试，将先检查是否已连接 ${name}`, true)
            await sleep(delay * 1000)
            if (finished()) return
        }
    }
}

export interface WifiResult {
    account: WifiAccount
    success: boolean
    skipped?: boolean
    error?: string
}

export async function runWifiGroups(
    plan: WifiPlan,
    network: Network,
    execute: (account: WifiAccount) => Promise<boolean>,
    log: Log
): Promise<{ results: WifiResult[]; restoreError?: string }> {
    const groups = plan.groups.filter(group => group.accounts.length)
    for (const group of plan.groups) {
        const slots = group.accounts.map(account => account.slot).join(',')
        log(`第 ${group.id} 组 | ${group.name} | 账号 ${slots || '为空，略过'} | 并发 ${group.clusters}`)
    }
    const original = await network.prepare(groups.map(group => group.name))
    const results: WifiResult[] = []
    let restoreError: string | undefined
    try {
        for (const group of groups) {
            const { accounts, clusters, name, id } = group
            log(`准备运行第 ${id} 组，检查 Wi-Fi：${name}`)
            const start = results.length
            const active = new Set<Promise<void>>()
            const launch = async (account: WifiAccount) => {
                try {
                    results.push({ account, success: await execute(account) })
                } catch (error) {
                    results.push({ account, success: false, error: describe(error) })
                    log(`账号 ${account.slot} 执行失败：${describe(error)}`, true)
                }
            }
            let cursor = 0
            const finished = () => cursor === accounts.length && active.size === 0
            // 定时器和任务完成事件只唤醒主循环，网络检查、重连和派发串行执行。
            let wake: ((event: 'timer' | 'worker') => void) | undefined
            let timer: NodeJS.Timeout | undefined
            try {
                let reason = await connect(network, name, plan, log, finished)
                if (!reason) {
                    log(`第 ${id} 组网络检查通过，开始执行，每 ${plan.checkIntervalSeconds} 秒检查 Wi-Fi`)
                    timer = setInterval(() => wake?.('timer'), plan.checkIntervalSeconds * 1000)
                }
                while (!finished()) {
                    if (reason !== undefined && cursor < accounts.length) {
                        const pending = accounts.slice(cursor)
                        const slots = pending.map(account => account.slot).join(',')
                        const error = `第 ${id} 组 ${name}，跳过账号 ${slots}：${reason}`
                        log(error, true)
                        for (const account of pending) results.push({ account, success: false, skipped: true, error })
                        cursor = accounts.length
                        if (finished()) break
                    }
                    while (active.size < clusters && cursor < accounts.length) {
                        const task = launch(accounts[cursor++]!).finally(() => {
                            active.delete(task)
                            wake?.('worker')
                        })
                        active.add(task)
                    }
                    const event = await new Promise<'timer' | 'worker'>(resolve => {
                        wake = resolve
                    })
                    wake = undefined
                    if (finished() || (event === 'worker' && cursor === accounts.length)) continue
                    reason = await connect(network, name, plan, log, finished)
                    if (event === 'timer' && !finished()) {
                        if (reason === undefined) log(`第 ${id} 组定时检查通过，已连接 ${name}`)
                        else log(`第 ${id} 组定时检查失败：${reason}，运行中的账号仍会定时检查`, true)
                    }
                }
            } finally {
                clearInterval(timer)
                await Promise.all(active)
            }
            const batch = results.slice(start)
            const succeeded = batch.filter(result => result.success).length
            const skipped = batch.filter(result => result.skipped).length
            log(`第 ${id} 组结束 | 成功 ${succeeded} | 失败 ${batch.length - succeeded - skipped} | 跳过 ${skipped}`)
        }
    } finally {
        if (plan.restore) {
            try {
                if ((await network.current()) !== original) await network.switchTo(original)
                log('已恢复原无线连接状态')
            } catch (error) {
                restoreError = `恢复原网络失败：${describe(error)}`
                log(restoreError, true)
            }
        }
    }
    return { results, restoreError }
}
