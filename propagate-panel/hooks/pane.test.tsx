import { expect, test } from 'claude-code/testing'

// Manual engine check (propagate#571): `claude plugin test propagate-panel`. It is NOT part of `npm test`; the suite's
// globs do not reach this folder. The pure decisions are tested by node in tests/unit/panel-*.test.mjs.
const NOW = Date.parse('2026-12-22T10:00:00Z')
const PANE = {
  plugin: 'propagate-panel', component: 'Pane', requestId: 'propagate-panel', surface: 'terminal',
  props: { title: 'Propagate', isFocused: false, bodyColumns: 80, placement: 'dock', scroll: { offset: 0, bodyRows: 30 }, view: {} },
} as const
const item = (signal: string, verdict: string, what = 'x') => ({ id: `${signal}:1`, signal, verdict, subject: signal, what, owner: 'you', fix: { text: 'fix', command: null } })
const glance = (items: unknown[]) => JSON.stringify({ schema_version: 1, generatedAt: '2026-12-22T09:55:00Z', stale_after_s: 21600, verdict: 'broken', items })
const world = (on: any, glanceText: string | null) => {
  on('env.get', (_: any, e: any) => ({ value: e.name === 'HOME' ? '/h' : undefined }))
  on('clock.now', () => ({ value: NOW }))
  on('fs.exists', () => ({ value: false }))
  on('store.get', () => ({ value: null, version: 0 }))
  on('store.set', () => ({ value: { isSet: true, version: 1 } }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('fs.read', (_: any, e: any) => {
    if (String(e.path).endsWith('glance.json')) return glanceText === null ? { deny: 'ENOENT: no such file' } : { value: glanceText }
    return { deny: 'ENOENT: no such file' }
  })
}

test('needs-you is listed before broken, and a missing propagate is said', async ($, on) => {
  world(on, glance([item('jobs', 'broken'), item('doctor', 'needs_you', 'token expires soon')]))
  const ui = await $.ui.mount(PANE)
  expect(Boolean(await ui.find({ type: 'Text', text: /1 thing needs you/ }))).toBe(true)
  expect(Boolean(await ui.find({ type: 'Text', text: /propagate not found/ }))).toBe(true)
  await ui.unmount()
})

test('an absent glance is not set up, never all clear', async ($, on) => {
  world(on, null)
  const ui = await $.ui.mount(PANE)
  expect(Boolean(await ui.find({ type: 'Text', text: /Not set up/ }))).toBe(true)
  expect(Boolean(await ui.find({ type: 'Text', text: /Nothing is broken/ }))).toBe(false)
  await ui.unmount()
})
