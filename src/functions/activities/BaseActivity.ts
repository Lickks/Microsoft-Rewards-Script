import type { MicrosoftRewardsBot } from '../../index'
import type { ConfigDelay } from '../../interface/Config'

const WAIT_PROGRESS_INTERVAL_MS = 2 * 60 * 1000

export abstract class BaseActivity {
    protected readonly bot: MicrosoftRewardsBot
    private executed = false

    constructor(bot: MicrosoftRewardsBot) {
        this.bot = bot
    }

    protected markExecuted(): void {
        this.executed = true
    }

    protected async waitWithProgress(delay: ConfigDelay, isMobile: boolean, title: string, message: string) {
        const wait = this.bot.utils.wait(this.bot.utils.randomDelay(delay.min, delay.max))
        const timer = setInterval(() => this.bot.logger.progress(isMobile, title, message), WAIT_PROGRESS_INTERVAL_MS)
        try {
            await wait
        } finally {
            clearInterval(timer)
        }
    }

    public didExecute(): boolean {
        return this.executed
    }
}
