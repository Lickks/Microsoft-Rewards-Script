const fs = require('node:fs')

const bundle = require.resolve('patchright-core/lib/coreBundle')
const source = fs.readFileSync(bundle, 'utf8')
const attach = '        this._page.frameManager.frameAttached(frameId, parentFrameId);'
const guard = [
    '        const existingFrame = this._page.frameManager.frame(frameId);',
    '        // Obscura can announce a child that is already present in the initial frame tree.',
    '        if (parentFrameId && existingFrame?.parentFrame()?._id === parentFrameId) return;',
    attach
].join('\n')

if (!source.includes(guard)) {
    if (source.split(attach).length !== 2) {
        throw new Error('Cannot locate the Patchright Chromium frame attachment handler')
    }
    fs.writeFileSync(bundle, source.replace(attach, guard))
}
