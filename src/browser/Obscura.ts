import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'patchright'

interface BrowserProxy {
    server: string
    username?: string
    password?: string
}

export async function launchObscura(proxy?: BrowserProxy) {
    let proxyUrl: URL | undefined
    if (proxy) {
        proxyUrl = new URL(proxy.server)
        if (proxyUrl.protocol === 'socks4:') {
            throw new Error('Obscura 不支持 SOCKS4 代理，请选择 Chromium 或更换代理协议。')
        }
        if (proxy.username && proxy.password) {
            proxyUrl.username = proxy.username
            proxyUrl.password = proxy.password
        }
    }

    const directory = await mkdtemp(join(tmpdir(), 'rewards-obscura-'))
    const readyFile = join(directory, 'ready.json')
    const token = randomBytes(32).toString('hex')
    const executable = process.env.OBSCURA_EXECUTABLE || 'obscura'
    const env = Object.fromEntries(
        Object.entries(process.env).filter(([key]) =>
            /^(OBSCURA_|PATH$|SYSTEMROOT$|WINDIR$|HOME$|USERPROFILE$|TEMP$|TMP$|TMPDIR$|LANG$|LC_|TZ$|SSL_CERT_)/i.test(
                key
            )
        )
    )
    const args = ['serve', '--host', '127.0.0.1', '--port', '0', '--ready-file', readyFile]
    const defaultFontDir = '/usr/share/fonts/truetype/wqy'
    const fontDir = process.env.OBSCURA_FONT_DIR || (existsSync(defaultFontDir) ? defaultFontDir : undefined)
    if (fontDir) args.push('--font-dir', fontDir)

    const child = spawn(executable, args, {
        env: { ...env, OBSCURA_PROXY: proxyUrl?.href, OBSCURA_CDP_TOKEN: token },
        stdio: 'ignore',
        windowsHide: true
    })

    const stop = () => {
        if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    }
    process.once('exit', stop)
    child.once('close', () => process.removeListener('exit', stop))

    let spawnError: NodeJS.ErrnoException | undefined
    child.once('error', error => {
        spawnError = error
    })

    try {
        const deadline = Date.now() + 10000
        while (Date.now() < deadline) {
            if (spawnError?.code === 'ENOENT') {
                throw new Error('找不到 Obscura。请更新 Docker 镜像，或安装 Obscura 并设置 OBSCURA_EXECUTABLE。')
            }
            if (spawnError || child.exitCode !== null || child.signalCode !== null) {
                throw new Error(`Obscura 启动失败（${spawnError?.code ?? child.exitCode ?? child.signalCode}）。`)
            }
            const ready = await readFile(readyFile, 'utf8').catch((error: NodeJS.ErrnoException) => {
                if (error.code !== 'ENOENT') throw error
            })
            if (ready) {
                const { port } = JSON.parse(ready)
                const browser = await chromium.connectOverCDP(`ws://127.0.0.1:${port}`, {
                    headers: { Authorization: `Bearer ${token}` },
                    timeout: Math.max(1, deadline - Date.now())
                })
                browser.once('disconnected', stop)
                return browser
            }
            await delay(50)
        }
        throw new Error('Obscura 启动超时。')
    } catch (error) {
        stop()
        throw error
    } finally {
        await rm(directory, { recursive: true, force: true })
    }
}
