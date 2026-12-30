import { existsSync, readFileSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { parseEnv } from 'node:util'

export function nextStart(value, now = new Date()) {
    const time = value?.trim()
    if (!time) return now
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) {
        throw new Error('RUN_START_TIME 请填写 24 小时制 HH:mm（例如 08:30），或留空立即执行。')
    }
    const [hour, minute] = time.split(':').map(Number)
    if (now.getHours() === hour && now.getMinutes() === minute) return now
    const target = new Date(now)
    target.setHours(hour, minute, 0, 0)
    if (target < now) target.setDate(target.getDate() + 1)
    return target
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
    const value =
        process.env.RUN_START_TIME ?? (existsSync('.env') ? parseEnv(readFileSync('.env', 'utf8')).RUN_START_TIME : undefined)
    const target = nextStart(value).getTime()
    if (target > Date.now()) {
        console.log(`计划于 ${new Date(target).toLocaleString('zh-CN')} 启动，请保持终端运行。按 Ctrl+C 取消。`)
        while (Date.now() < target) await sleep(Math.min(30000, target - Date.now()))
    }
}
