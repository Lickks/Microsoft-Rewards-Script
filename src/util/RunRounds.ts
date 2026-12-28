export interface AccountStats {
    slot?: number
    email: string
    initialPoints: number
    finalPoints: number
    collectedPoints: number
    duration: number
    success: boolean
    error?: string
}

export function totalRunRounds(value = process.env.RUN_EXTRA_ROUNDS): number {
    const raw = value?.trim() || '0'
    const total = Number(raw) + 1
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(total)) {
        throw new Error('RUN_EXTRA_ROUNDS 必须是非负整数，例如 0、1 或 2。')
    }
    return total
}

// A failed login can return placeholder zero balances. Keep the first and last reported balances.
function hasBalance(stat: AccountStats): boolean {
    return stat.success || stat.initialPoints !== 0 || stat.finalPoints !== 0
}

export class RunTotals {
    private readonly entries = new Map<number | string, { stat: AccountStats; visits: number; hasBalance: boolean }>()

    addRound(stats: AccountStats[]): void {
        for (const stat of stats) {
            const key = stat.slot ?? stat.email
            const entry = this.entries.get(key)
            if (!entry) {
                this.entries.set(key, { stat: { ...stat }, visits: 1, hasBalance: hasBalance(stat) })
                continue
            }

            entry.visits++
            const total = entry.stat
            if (hasBalance(stat)) {
                if (!entry.hasBalance) total.initialPoints = stat.initialPoints
                total.finalPoints = stat.finalPoints
                entry.hasBalance = true
            }
            total.collectedPoints += stat.collectedPoints
            total.duration += stat.duration
            total.success &&= stat.success
            total.error ??= stat.error
        }
    }

    summary(rounds: number): AccountStats[] {
        return Array.from(this.entries.values(), ({ stat, visits }) => {
            if (visits === rounds) return stat
            return { ...stat, success: false, error: stat.error ?? '只执行了 ' + visits + '/' + rounds + ' 轮' }
        })
    }
}
