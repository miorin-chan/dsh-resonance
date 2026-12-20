import assert from 'node:assert/strict'
import { mkdir, realpath, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { byLabel, bySel, byText, click, pointerAway, sendDraft, type Pilot } from '@miorin/dsh-plugin-shots'

const canvas = bySel('.dsh-resonance-canvas')
const resonanceTab = (label: string) => `[...document.querySelectorAll('button, [role="tab"]')].find(el => {
  const r = el.getBoundingClientRect()
  return el.textContent.trim() === ${JSON.stringify(label)} && r.width > 0 && r.height > 0
}) ?? null`
const note = (n: number) => bySel(`.rc-annotation-node[data-annotation-code="A${n}"] .rc-node-header`)

const pilot: Pilot = {
  locales: ['zh', 'en'],
  async seed({ workspace }) {
    // The runner reuses the disposable workspace across themes but Resonance persists there.
    const root = await realpath(workspace)
    const file = join(root, '.dsh', 'resonance', 'workbench.json')
    await mkdir(dirname(file), { recursive: true })
    assert.equal(await realpath(dirname(file)), dirname(file))
    await writeFile(file, JSON.stringify({ version: 1, record: {
      nextMaterialSeq: 1, nextAnnotationSeq: 1, materials: [], annotations: [], submissions: [],
    } }), { flag: 'wx' })
    return async () => {
      assert.equal(await realpath(file), file)
      await unlink(file)
    }
  },
  scenes: [{
    id: 'main',
    async capture(page, context) {
      // Navigation resets the emulated viewport; keep the wide shot at the shared 1000 CSS px width.
      await page.session.send('Emulation.setDeviceMetricsOverride', {
        width: 1000, height: 900, deviceScaleFactor: 1, mobile: false,
      })
      await page.eval('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))')
      const notes = context.locale === 'zh'
        ? ['发布前核对：确认尺寸、间距与暗色对比度。', '读者优先：让一张图只解释一个关键操作。']
        : ['Pre-release check: confirm sizing, spacing, and dark-theme contrast.',
            'Reader first: let each image explain one key action.']
      const resonanceOption = `[...document.querySelectorAll('button, [role="option"], [role="menuitem"], [role="menuitemradio"]')].find(el => {
        const r = el.getBoundingClientRect()
        return r.width > 0 && r.height > 0 && el.textContent.includes(${JSON.stringify(context.pick('共鸣模式', 'Resonance'))})
      }) ?? null`
      const presetButton = byText(context.pick('标准模式', 'Standard mode'), 'button')
      await click(page, presetButton, 'agent preset chooser')
      // A click right after the viewport override can land before hydration settles; reopen if needed.
      const menuOpened = await page.eval(`new Promise(resolve => {
        const deadline = Date.now() + 1500
        const tick = () => {
          if (Boolean(${resonanceOption})) resolve(true)
          else if (Date.now() > deadline) resolve(false)
          else setTimeout(tick, 50)
        }
        tick()
      })`)
      if (menuOpened !== true) {
        await click(page, presetButton, 'agent preset chooser')
        await page.waitFor(`Boolean(${resonanceOption})`, 5000)
      }
      await click(page, resonanceOption, 'Resonance preset')
      await sendDraft(page, notes[0])
      await click(page, resonanceTab(context.pick('共鸣', 'Resonance')), 'Resonance conversation tab')
      await page.waitFor(`Boolean(${canvas}) && (${note(1)})?.closest('.rc-annotation-node')?.innerText.includes(${JSON.stringify(notes[0])})`)
      await sendDraft(page, notes[1])
      await page.waitFor(`(${note(2)})?.closest('.rc-annotation-node')?.innerText.includes(${JSON.stringify(notes[1])})`)
      await click(page, byLabel(context.pick('适应画布', 'Fit canvas')), 'fit annotations into the canvas')
      await click(page, byLabel(context.pick('选择', 'Select'), '.rc-hud-bar button'), 'select annotations')
      await click(page, note(1), 'select A1')
      await click(page, note(2), 'select A2')
      await pointerAway(page)
      const witness = await page.waitFor(`(() => {
        const section = ${canvas}
        const dock = section?.querySelector('.rc-selection-summary')
        if (!dock) return false
        const bounds = section.getBoundingClientRect()
        const dockTop = dock.getBoundingClientRect().top
        const cards = [...section.querySelectorAll('.rc-annotation-node')].map(card => {
          const rect = card.getBoundingClientRect()
          return { code: card.dataset.annotationCode, author: card.dataset.author,
            text: card.querySelector('.rc-node-body')?.innerText.trim(), selected: card.hasAttribute('data-selected'),
            inView: rect.width > 0 && rect.height > 0 && rect.left >= bounds.left && rect.right <= bounds.right
              && rect.top >= bounds.top && rect.bottom <= dockTop }
        })
        const actions = [...section.querySelectorAll('.rc-selection-actions button')].map(b => b.innerText.trim()).filter(Boolean)
        const total = section.querySelector('.rc-hud-left .rc-hud-count')?.innerText
        if (total !== '2' || !cards.every(card => card.selected && card.inView && card.author === 'user')
          || JSON.stringify(cards.map(card => card.text)) !== ${JSON.stringify(JSON.stringify(notes))}
          || !actions.includes(${JSON.stringify(context.pick('呼唤模型', 'Summon model'))}) || !dock.innerText.includes('A1, A2')) return false
        return { title: section.getAttribute('aria-label'), total, selection: dock.innerText.trim(), cards, actions }
      })()`)
      assert.ok(witness)
      return { finder: canvas, padding: 0, witness }
    },
  }],
}

export default pilot
