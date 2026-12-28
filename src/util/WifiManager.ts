import { isUtf8 } from 'node:buffer'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'

const execute = promisify(execFile)

async function netsh(...args: string[]): Promise<string> {
    if (process.platform !== 'win32') throw new Error('Wi-Fi 分组仅支持 Windows 本机运行')
    const file = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'netsh.exe')
    const { stdout } = await execute(file, ['wlan', ...args], {
        windowsHide: true,
        timeout: 10000,
        encoding: 'buffer'
    })
    return new TextDecoder(isUtf8(stdout) ? 'utf-8' : 'gb18030').decode(stdout)
}

function fields(output: string, label: RegExp): string[] {
    const result: string[] = []
    for (const line of output.split(/\r?\n/)) {
        const match = /^\s*([^:：]+?)\s*[:：]\s*(.+?)\s*$/.exec(line)
        if (match && label.test(match[1]!)) result.push(match[2]!)
    }
    return result
}

async function checkInternet(): Promise<void> {
    const response = await fetch('https://www.bing.com/', {
        method: 'HEAD',
        redirect: 'manual',
        signal: AbortSignal.timeout(8000)
    })
    if (response.status < 200 || response.status >= 400) throw new Error(`网络检查失败 HTTP ${response.status}`)
}

export class WifiManager {
    private adapter?: string

    constructor(
        private readonly command = netsh,
        private readonly probe = checkInternet
    ) {}

    async current(): Promise<string | null> {
        const output = await this.command('show', 'interfaces')
        const names = fields(output, /^(Name|名称|名稱)$/i)
        if (names.length !== 1 || (this.adapter && names[0] !== this.adapter))
            throw new Error('无法确定唯一的无线接口，请检查 netsh wlan show interfaces、系统语言和位置权限')
        this.adapter = names[0]
        const state = fields(output, /^(State|状态|狀態)$/i)[0]
        if (state && /^(disconnected|已断开连接|已断开|已中斷連線|已斷線)$/i.test(state)) return null
        const profile = fields(output, /^(Profile|配置文件|設定檔)$/i)[0]
        if (!profile || !state || !/^(connected|已连接|已連線)$/i.test(state))
            throw new Error('无法确认当前无线连接状态或配置文件')
        return profile
    }

    async prepare(names: string[]): Promise<string | null> {
        const original = await this.current()
        const output = await this.command('show', 'profiles', `interface=${this.adapter}`)
        const profiles = fields(output, /^(?:.*\bProfile|.*配置文件|.*設定檔)$/i)
        const missing = [...new Set(names)].filter(name => !profiles.includes(name))
        if (missing.length) throw new Error(`找不到已保存的 Wi-Fi 配置文件：${missing.join('、')}`)
        return original
    }

    async switchTo(name: string | null): Promise<void> {
        if (!this.adapter) throw new Error('尚未确认无线接口')
        const adapter = `interface=${this.adapter}`
        if (name === null) await this.command('disconnect', adapter)
        else await this.command('connect', `name=${name}`, adapter)

        // netsh 返回时无线连接可能仍在建立中。
        for (let i = 0; i < 15; i++) {
            await sleep(1000)
            try {
                if ((await this.current()) === name) return
            } catch (error) {
                if (i === 14) throw error
            }
        }
        throw new Error('等待无线连接状态变化超时')
    }

    async verify(name: string): Promise<void> {
        await this.probe()
        if ((await this.current()) !== name) throw new Error('目标 Wi-Fi 未连接或已改变')
    }
}
