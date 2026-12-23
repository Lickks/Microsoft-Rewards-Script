import assert from 'node:assert/strict'
import test from 'node:test'
import vm from 'node:vm'
import { repairObscuraLoginAnimation } from './obscuraLoginStyles.js'

test('completes each hidden Fluent login form transition only when Obscura dropped its animation', () => {
    const events = []
    const style = { opacity: '1', animationName: '' }
    const route = { dispatchEvent: event => events.push(event) }
    let onMutation
    let frame
    let watchdog
    let now = 0
    vm.runInNewContext(`(${repairObscuraLoginAnimation.toString()})()`, {
        location: { hostname: 'login.live.com' },
        document: {
            querySelector: selector => (selector === '[data-testid="routeAnimationFluent"]' ? route : null)
        },
        getComputedStyle: () => style,
        window: {
            MutationObserver: class {
                constructor(callback) {
                    onMutation = callback
                }

                observe() {}
            },
            requestAnimationFrame: callback => {
                frame = callback
                return 1
            },
            setInterval: callback => {
                watchdog = callback
            }
        },
        Event
    })

    const refresh = (elapsed = 16) => {
        onMutation([{ type: 'childList' }])
        if (!frame) return
        const next = frame
        frame = null
        next((now += elapsed))
    }

    refresh()
    assert.equal(events.length, 0)

    style.opacity = '0'
    style.animationName = 'routeExit'
    refresh()
    assert.equal(events.length, 0)

    style.animationName = ''
    refresh()
    refresh()
    assert.equal(events.length, 1)
    assert.equal(events[0].type, 'animationend')
    assert.equal(events[0].bubbles, true)

    style.opacity = '1'
    refresh()
    style.opacity = '0.4'
    refresh()
    assert.equal(events.length, 1)
    refresh(500)
    assert.equal(events.length, 2)

    style.opacity = '1'
    watchdog()
    refresh()
    refresh(500)
    assert.equal(frame, null)
    style.opacity = '0'
    watchdog()
    watchdog()
    assert.equal(events.length, 3)
})
