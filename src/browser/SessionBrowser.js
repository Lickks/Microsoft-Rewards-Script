// @ts-check
/* eslint-disable @typescript-eslint/no-require-imports -- Shared CommonJS entry point for the CLI and the compiled bot. */
const fs = require('node:fs')
const path = require('node:path')
const { chromium } = require('patchright')
/* eslint-enable @typescript-eslint/no-require-imports */

/**
 * @param {boolean} allowChromeFallback
 * @param {import('patchright').LaunchOptions} options
 * @param {(message: string) => void} warn
 */
async function launchSessionBrowser(allowChromeFallback, options, warn) {
    try {
        return await chromium.launch(options)
    } catch (error) {
        // An unavailable Windows Chromium side-by-side assembly can cause spawn UNKNOWN.
        const root = process.env.ProgramFiles
        if (
            !allowChromeFallback ||
            options.channel ||
            process.platform !== 'win32' ||
            !root ||
            !(error instanceof Error && error.message.includes('spawn UNKNOWN'))
        ) {
            throw error
        }
        const executablePath = path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe')
        if (!fs.existsSync(executablePath)) throw error
        warn('内置 Chromium 无法启动，改用系统 Chrome。仍使用独立的临时浏览器环境。')
        return chromium.launch({ ...options, executablePath })
    }
}

module.exports = { launchSessionBrowser }
