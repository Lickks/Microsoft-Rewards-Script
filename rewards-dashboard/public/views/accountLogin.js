/* global document */

const forwardedKeys = new Set([
    'Enter',
    'Tab',
    'Backspace',
    'Delete',
    'Escape',
    'ArrowLeft',
    'ArrowRight',
    'ArrowUp',
    'ArrowDown',
    'Home',
    'End'
])
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const TEXT_BATCH_MS = 40
const MAX_TEXT_LENGTH = 1024

export function createLoginCommandQueue(send) {
    let tail = Promise.resolve()
    let textBatch

    const enqueue = operation => {
        const next = tail.then(operation)
        tail = next.catch(() => {})
        return next
    }

    return command => {
        if (command.action !== 'text') {
            textBatch = undefined
            return enqueue(() => send(command))
        }
        if (textBatch && textBatch.text.length + command.text.length <= MAX_TEXT_LENGTH) {
            textBatch.text += command.text
            return textBatch.done
        }

        const batch = { text: command.text }
        textBatch = batch
        batch.done = enqueue(async () => {
            if (textBatch === batch) await wait(TEXT_BATCH_MS)
            if (textBatch === batch) textBatch = undefined
            return send({ action: 'text', text: batch.text })
        })
        return batch.done
    }
}

function networkText({ host, state, status, error, elapsedMs }) {
    if (state === 'pending') return '微软正在处理登录请求…'
    const seconds = (elapsedMs / 1000).toFixed(1)
    if (state === 'slow') return `微软登录请求已等待 ${seconds} 秒。`
    if (state === 'received') return `微软已响应（${seconds} 秒），请查看页面。`
    const reason = status ? `HTTP ${status}` : error || '连接中断'
    return `微软登录请求失败（${host}，${reason}，${seconds} 秒）。请在微软页面重试。`
}

export async function openAccountLogin(account, platform, context) {
    const client = context.api.forServer(account.serverId)
    const app = platform === 'app'
    const label = platform === 'mobile' ? '移动端' : '桌面端'
    const dialog = document.createElement('dialog')
    dialog.className = 'account-login-dialog'
    dialog.innerHTML = `
        <h2></h2>
        <p data-page>正在打开微软登录页…</p>
        <p data-status role="status" hidden></p>
        <p data-network role="status" hidden></p>
        <div class="account-login-screen" hidden>
            <img alt="微软登录页" draggable="false">
            <textarea aria-label="输入到微软浏览器" autocomplete="off" autocapitalize="none" spellcheck="false"></textarea>
        </div>
        <div class="account-login-actions">
            <button type="button" class="btn btn-primary" data-verify disabled>验证登录</button>
            <button type="button" class="btn" data-cancel disabled>取消</button>
        </div>`
    dialog.querySelector('h2').textContent = `${app ? 'App 授权' : label + '登录'} · ACCOUNT_${account.index}`
    const page = dialog.querySelector('[data-page]')
    const status = dialog.querySelector('[data-status]')
    const network = dialog.querySelector('[data-network]')
    const screen = dialog.querySelector('.account-login-screen')
    const input = screen.querySelector('textarea')
    const image = screen.querySelector('img')
    const verify = dialog.querySelector('[data-verify]')
    if (app) verify.textContent = '验证授权'
    const cancel = dialog.querySelector('[data-cancel]')
    let challenge
    let viewport
    let source
    let connected = false
    let finishing = false
    const send = createLoginCommandQueue(command => client.interactLogin(challenge.id, command))

    const setStatus = message => {
        status.textContent = message
        status.hidden = !message
    }

    const interact = command => {
        if (!connected || finishing) return
        const acknowledge = command.action === 'click' || command.key === 'Enter'
        if (acknowledge) setStatus('正在发送操作…')
        void send(command)
            .then(() => {
                if (acknowledge && !finishing && dialog.open) setStatus('操作已发送到微软页面。')
            })
            .catch(error => {
                if (!finishing && dialog.open) setStatus(error.message)
            })
    }

    const connect = () => {
        source = client.openLoginStream(challenge.id)
        source.addEventListener('frame', event => {
            const data = JSON.parse(event.data)
            connected = true
            viewport = data.viewport
            image.src = `data:image/jpeg;base64,${data.frame.image}`
            page.textContent = app ? `${data.host} · 完成微软确认后，点击「验证授权」。` : data.host
            screen.hidden = false
            screen.inert = finishing
            verify.disabled = finishing
        })
        source.addEventListener('network', event => {
            network.textContent = networkText(JSON.parse(event.data))
            network.hidden = false
        })
        const disconnect = message => {
            connected = false
            screen.inert = true
            verify.disabled = true
            page.textContent = message
        }
        source.addEventListener('unavailable', () => disconnect('无法显示当前登录页面，请重新打开登录。'))
        source.addEventListener('ended', () => {
            source.close()
            disconnect('登录窗口已结束，请重新打开登录。')
        })
        source.onerror = () => {
            if (source.readyState === globalThis.EventSource.CLOSED) {
                disconnect('无法连接登录画面，请重新打开登录。')
            } else {
                disconnect('正在重新连接登录画面…')
            }
        }
    }

    const finish = async action => {
        if (!challenge) return dialog.close()
        if (finishing) return
        finishing = true
        verify.disabled = true
        cancel.disabled = true
        screen.inert = true
        try {
            if (action === 'verify') setStatus(app ? '正在新窗口验证 App 授权能否复用…' : '正在验证登录…')
            const result = await send({ action })
            dialog.close()
            context.invalidate()
            await context.refresh()
            if (result.verified)
                context.toast(app ? 'App 已授权，新窗口验证通过。' : `${label}网页登录已确认`, 'success')
        } catch (error) {
            if (action === 'cancel' && error.status === 409) dialog.close()
            else setStatus(error.message)
        } finally {
            finishing = false
            verify.disabled = !connected
            cancel.disabled = false
            screen.inert = !connected
        }
    }

    dialog.addEventListener(
        'close',
        () => {
            source?.close()
            input.value = ''
            image.removeAttribute('src')
            dialog.remove()
        },
        { once: true }
    )
    dialog.addEventListener('cancel', event => {
        event.preventDefault()
        if (!cancel.disabled) void finish('cancel')
    })
    cancel.addEventListener('click', () => void finish('cancel'))
    verify.addEventListener('click', () => void finish('verify'))

    image.addEventListener('click', event => {
        if (!viewport || finishing) return
        input.focus({ preventScroll: true })
        const rect = image.getBoundingClientRect()
        const x = Math.floor(((event.clientX - rect.left) / rect.width) * viewport.width)
        const y = Math.floor(((event.clientY - rect.top) / rect.height) * viewport.height)
        interact({ action: 'click', x, y })
    })
    screen.addEventListener(
        'wheel',
        event => {
            if (screen.hidden || finishing) return
            event.preventDefault()
            const scale = event.deltaMode === 1 ? 16 : 1
            interact({ action: 'wheel', deltaY: Math.max(-1500, Math.min(1500, Math.round(event.deltaY * scale))) })
        },
        { passive: false }
    )
    const forwardText = () => {
        const text = input.value
        input.value = ''
        for (const part of text.match(/.{1,512}/gsu) ?? []) interact({ action: 'text', text: part })
    }
    input.addEventListener('input', event => {
        if (!event.isComposing) forwardText()
    })
    input.addEventListener('compositionend', forwardText)
    input.addEventListener('keydown', event => {
        if (event.isComposing) return
        const selectAll = (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a'
        if (!selectAll && !forwardedKeys.has(event.key)) return
        event.preventDefault()
        const key = selectAll ? 'Control+a' : event.key === 'Tab' && event.shiftKey ? 'Shift+Tab' : event.key
        interact({ action: 'key', key })
    })

    document.body.append(dialog)
    dialog.showModal()
    try {
        const resume = app && account.login?.state === 'waiting' && account.login.platform === 'app'
        if (!resume) await client.prepareLogin({ accountIndex: account.index, platform })
        for (let attempt = 0; attempt < 50; attempt++) {
            const state = await client.loginChallenge()
            if (state.challenge) {
                if (state.challenge.accountIndex !== account.index || state.challenge.platform !== platform) {
                    throw new Error('另一个账号正在登录。')
                }
                challenge = state.challenge
                connect()
                return
            }
            if (!state.preparing) {
                const accountState = (await client.accounts()).accounts?.find(a => a.index === account.index)
                throw new Error(accountState?.login?.reason || '微软登录页未打开，请重试。')
            }
            await wait(1000)
        }
        throw new Error('等待微软登录页超时，请稍后重试。')
    } catch (error) {
        page.textContent = error.message
        cancel.textContent = '关闭'
    } finally {
        cancel.disabled = false
    }
}
