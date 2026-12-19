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

export async function openAccountLogin(account, platform, context) {
    const client = context.api.forServer(account.serverId)
    const label = platform === 'mobile' ? '移动端' : '桌面端'
    const dialog = document.createElement('dialog')
    dialog.className = 'account-login-dialog'
    dialog.innerHTML = `
        <h2></h2>
        <p role="status">正在打开微软登录页…</p>
        <div class="account-login-screen" hidden>
            <img alt="微软登录页" draggable="false">
            <textarea aria-label="输入到微软浏览器" autocomplete="off" autocapitalize="none" spellcheck="false"></textarea>
        </div>
        <div class="account-login-actions">
            <button type="button" class="btn btn-primary" data-verify disabled>验证登录</button>
            <button type="button" class="btn" data-cancel disabled>取消</button>
        </div>`
    dialog.querySelector('h2').textContent = `${label}登录 · ACCOUNT_${account.index}`
    const status = dialog.querySelector('[role=status]')
    const screen = dialog.querySelector('.account-login-screen')
    const input = screen.querySelector('textarea')
    const image = screen.querySelector('img')
    const verify = dialog.querySelector('[data-verify]')
    const cancel = dialog.querySelector('[data-cancel]')
    let challenge
    let viewport
    let frameId
    let finishing = false
    let tail = Promise.resolve()

    const send = command => {
        const next = tail.then(() => client.interactLogin(challenge.id, command))
        tail = next.catch(() => {})
        return next
    }

    const interact = command => {
        if (!challenge || finishing) return
        void send(command).catch(error => {
            status.textContent = error.message
        })
    }

    const pollFrames = async () => {
        while (dialog.open && challenge) {
            if (!finishing) {
                try {
                    const data = await send({ action: 'frame', previousFrame: frameId })
                    if (data.frame) {
                        frameId = data.frame.id
                        viewport = data.viewport
                        image.src = `data:image/jpeg;base64,${data.frame.image}`
                        screen.hidden = false
                        status.textContent = data.host
                    }
                } catch (error) {
                    if (dialog.open && !finishing) status.textContent = error.message
                    if (error.status === 409) break
                }
            }
            await wait(400)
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
            if (action === 'verify') status.textContent = '正在验证登录…'
            const result = await send({ action })
            dialog.close()
            context.invalidate()
            await context.refresh()
            if (result.verified) context.toast(`${label}网页登录已确认`, 'success')
        } catch (error) {
            if (action === 'cancel' && error.status === 409) dialog.close()
            else status.textContent = error.message
        } finally {
            finishing = false
            verify.disabled = false
            cancel.disabled = false
            screen.inert = false
        }
    }

    dialog.addEventListener(
        'close',
        () => {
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
        if (text) interact({ action: 'text', text })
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
        await client.prepareLogin({ accountIndex: account.index, platform })
        for (let attempt = 0; attempt < 50; attempt++) {
            const state = await client.loginChallenge()
            if (state.challenge) {
                if (state.challenge.accountIndex !== account.index || state.challenge.platform !== platform) {
                    throw new Error('另一个账号正在登录。')
                }
                challenge = state.challenge
                verify.disabled = false
                void pollFrames()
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
        status.textContent = error.message
        cancel.textContent = '关闭'
    } finally {
        cancel.disabled = false
    }
}
