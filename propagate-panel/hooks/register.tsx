import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type {} from '../types'
// The three pure modules are plain JS, tested by node (tests/unit/panel-*.test.mjs); they carry no declaration files.
// @ts-ignore
import { glanceView, readOutcome, resolveStateDir, statusLine, toastPlan, ago } from '../glance-view.mjs'
// @ts-ignore
import { blockLines, surfaceView } from '../surface-view.mjs'
import {
  ackCommand, cacheEntry, cacheKey, cacheVerdict, cmdFor, fillFallback, markSeenCommand, ownKeyOf,
  parseSurface, propagateInstalls, shellFill, supportsMarkSeen, surfaceFailure, SURFACE_TIMEOUT_MS,
// @ts-ignore
} from '../panel-core.mjs'

// The propagate panel (propagate#571). It WRITES NOTHING: its buttons put text in the prompt box (append mode) and
// the person reads and sends it. The pure decisions are in ../glance-view.mjs, ../surface-view.mjs and ../panel-core.mjs,
// tested by `node --test` (tests/unit/panel-*.test.mjs). This file only reads through `$` and draws.
const PANE = 'propagate-panel'
const REFRESH_MS = 60_000
const PANE_LIVE_MS = 3 * REFRESH_MS // a pane drawn this recently counts as open

const tick = atom({ plugin: 'propagate-panel', key: 'tick' } as const, 0)
const open = atom({ plugin: 'propagate-panel', key: 'open' } as const, '')
const snapAtom = atom({ plugin: 'propagate-panel', key: 'snap' } as const, null as unknown)
const copyAtom = atom({ plugin: 'propagate-panel', key: 'copyText' } as const, null as { why: string; text: string } | null)

interface Cli { key: string; version: string; path: string }
interface Snapshot {
  at: number
  stateDir: string | null
  glance: any
  cli: Cli | null
  cliWhy: string | null
  markSeen: boolean
  surface: { ok: boolean; reason?: string; payload?: any; at?: number } | null
}

let lastRenderAt = 0
let loading = false
const helpByCli = new Map<string, boolean>()

const TONE: Record<string, { color?: string; dim?: boolean }> = {
  plain: {}, dim: { dim: true }, warn: { color: 'warning' }, bad: { color: 'error' }, good: { color: 'success' }, unknown: { color: 'warning' },
}

async function readJson($: any, path: string): Promise<any | null> {
  try { return JSON.parse(await $.fs.read(path)) } catch { return null }
}

/** One look at everything that is cheap: the glance file and where propagate lives. Runs nothing. */
async function look($: any, prev: Snapshot | null): Promise<Snapshot> {
  const home = await $.env.get('HOME')
  const cfg = (await $.env.get('CLAUDE_CONFIG_DIR')) || `${home}/.claude`
  const stateDir = resolveStateDir(await $.env.get('PROPAGATE_STATE_DIR'), home, undefined)
  let glance: any
  if (stateDir === null) glance = { kind: 'refused', reason: 'PROPAGATE_STATE_DIR is not an absolute path, so the state directory is unknown' }
  else {
    try { glance = { kind: 'text', text: await $.fs.read(`${stateDir}/glance.json`) } } catch (err) { glance = readOutcome(err) }
  }
  const installed = await readJson($, `${cfg}/plugins/installed_plugins.json`)
  const settings = await readJson($, `${cfg}/settings.json`)
  const ownKey = ownKeyOf(installed, await $.plugin.root)
  let cli: Cli | null = null
  let cliWhy: string | null = null
  const found = propagateInstalls(installed, settings && settings.enabledPlugins, ownKey)
  if (!installed) cliWhy = 'the plugin records could not be read'
  else if (!found.length) cliWhy = 'no enabled propagate install is recorded'
  for (const c of found) {
    if (await $.fs.exists(`${c.root}/cli.mjs`).catch(() => false)) { cli = { key: c.key, version: c.version, path: `${c.root}/cli.mjs` }; break }
  }
  if (!cli && found.length) cliWhy = 'a propagate install is recorded but its cli.mjs is missing'
  return { at: await $.clock.now(), stateDir, glance, cli, cliWhy, markSeen: prev && prev.cli && cli && prev.cli.path === cli.path ? prev.markSeen : false, surface: prev ? prev.surface : null }
}

/** `surface --json`, at most every five minutes across every session (the shared cache), never while no pane is drawn. */
async function loadSurface($: any, snap: Snapshot): Promise<Snapshot['surface']> {
  if (!snap.cli || snap.stateDir === null) return { ok: false, reason: `propagate not found: ${snap.cliWhy ?? 'no state directory'}` }
  const key = cacheKey(snap.stateDir)
  const now = await $.clock.now()
  const held = await $.store.get(key, { isVersioned: true })
  if (cacheVerdict(held.value, now) === 'fresh') return { ok: true, payload: held.value.payload, at: held.value.at }
  let run
  try {
    run = await $.process.run(['node', snap.cli.path, 'surface', '--json'], { timeoutMs: SURFACE_TIMEOUT_MS, env: { PROPAGATE_STATE_DIR: snap.stateDir } })
  } catch (err) { return surfaceFailure(err) }
  const got = parseSurface(run)
  if (!got.ok) return { ok: false, reason: got.reason }
  const entry = cacheEntry(got.payload, now)
  if (entry) await $.store.set(key, entry, { ifVersion: held.version }).catch(() => undefined)
  return { ok: true, payload: got.payload, at: now }
}

async function markSeenSupported($: any, cli: Cli): Promise<boolean> {
  if (helpByCli.has(cli.path)) return helpByCli.get(cli.path)!
  let ok = false
  try {
    const r = await $.process.run(['node', cli.path, 'help', 'surface'], { timeoutMs: 15_000 })
    ok = r.exitCode === 0 && supportsMarkSeen(r.stdout)
  } catch { ok = false }
  helpByCli.set(cli.path, ok)
  return ok
}

async function refresh($: any, withSurface: boolean) {
  const prev = (await read($, snapAtom)) as Snapshot | null
  let snap = await look($, prev)
  if (withSurface) {
    snap = { ...snap, surface: await loadSurface($, snap) }
    if (snap.cli) snap = { ...snap, markSeen: await markSeenSupported($, snap.cli) }
  }
  await update($, snapAtom, () => snap as unknown)
  const view = glanceView(snap.glance, snap.at, { cmd: cmdFor(snap.cli && snap.cli.path) })
  $.ui.status(statusLine(view))
  if (view.state === 'ok' && snap.stateDir) await toastNew($, snap.stateDir, view.needsYouIds, view.needsYou)
}

/** One toast per needs-you item across every session: the ids already toasted live in the shared store (N7). */
async function toastNew($: any, stateDir: string, ids: string[], n: number) {
  const key = `toasted:${stateDir}`
  const held = await $.store.get(key, { isVersioned: true })
  const plan = toastPlan(ids, held.value)
  if (!plan.fresh.length) { if (JSON.stringify(plan.next) !== JSON.stringify(held.value ?? [])) await $.store.set(key, plan.next, { ifVersion: held.version }).catch(() => undefined); return }
  const { isSet } = await $.store.set(key, plan.next, { ifVersion: held.version }).catch(() => ({ isSet: false }))
  if (isSet) $.ui.toast(`propagate: ${n} ${n === 1 ? 'thing needs' : 'things need'} you. /propagate-now`, { key: 'propagate-needs-you' })
}

async function fill($: any, text: string) {
  const r = await $.prompt.fill({ text, mode: 'append' })
  const miss = fillFallback(r, text)
  if (miss) {
    await update($, copyAtom, () => miss)
    const c = await $.ui.copy({ text }).catch(() => ({ isCopied: false }))
    $.ui.toast(c.isCopied ? 'The prompt box was busy: copied instead.' : `The prompt box would not take it (${miss.why}). The text is in the pane.`)
  } else {
    await update($, copyAtom, () => null)
    $.ui.toast('Added to the prompt box. Read it, then send.')
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'propagate-now', description: "Show propagate's status in a pane" })
    const beat = async () => {
      try { await refresh($, Date.now() - lastRenderAt < PANE_LIVE_MS) } catch (err) { $.ui.status('propagate: could not check') }
      await update($, tick, n => n + 1)
    }
    $.clock.every(REFRESH_MS, () => void beat())
    void beat()
    return next(e)
  })

  on('command.run', { command: 'propagate-now' }, async $ => {
    lastRenderAt = Date.now()
    const r = await $.ui.open({ id: PANE, title: 'Propagate' })
    void refresh($, true).then(() => update($, tick, n => n + 1))
    return { text: r.isPlaced ? 'Propagate pane opened.' : `The pane is waiting: ${r.reason}` }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    await read($, tick)
    const shown = await read($, open)
    const copy = await read($, copyAtom)
    lastRenderAt = Date.now()
    let snap = (await read($, snapAtom)) as Snapshot | null
    // The pane can draw before the first timer beat: look now (cheap, runs nothing) rather than draw nothing.
    if (!snap) snap = await look($, null)
    if (!snap.surface && !loading) {
      loading = true
      void refresh($, true).then(() => update($, tick, n => n + 1)).finally(() => { loading = false })
    }
    const now = await $.clock.now()
    const cmd = cmdFor(snap.cli && snap.cli.path)
    const view = glanceView(snap.glance, now, { cmd })
    const sview = snap.surface && snap.surface.ok ? surfaceView(snap.surface.payload, now) : null
    const sections = sview ? blockLines(sview) : []

    return (
      <Box flexDirection="column" gap={1}>
        <Text dimColor wrap="truncate-end">
          {snap.cli ? `propagate ${snap.cli.version} (${snap.cli.key}) · ${snap.cli.path}` : `propagate not found: ${snap.cliWhy ?? 'unknown'}`}
        </Text>
        <Text dimColor wrap="truncate-end">{`state: ${snap.stateDir ?? 'unknown'}`}</Text>

        <Text bold color={view.state === 'ok' ? (view.groups.length ? 'error' : 'success') : 'warning'}>{view.headline}</Text>
        {view.detail ? <Text>{view.detail}</Text> : null}
        {view.state === 'ok' || view.state === 'stale' ? <Text dimColor>{`Checked ${ago(now - Date.parse(view.generatedAt))}${view.acked ? ` · ${view.acked} acknowledged` : ''}`}</Text> : null}
        {view.state !== 'ok' ? <Text dimColor>This does not mean all is well. Run: {cmd('glance')}</Text> : null}

        {view.groups.map((g: any) => (
          <Box flexDirection="column">
            <Text color={g.level === 'needs_you' ? 'error' : 'warning'}>{`● ${g.title}`}</Text>
            <Box gap={1}>
              <Button key={`ask:${g.key}`} onPress={() => fill($, g.prompt)}>Ask Claude</Button>
              <Button key={`open:${g.key}`} dimColor onPress={() => update($, open, k => (k === g.key ? '' : g.key))}>{shown === g.key ? 'Hide' : 'Details'}</Button>
            </Box>
            {shown === g.key ? g.shown.map((i: any) => (
              <Box gap={1}>
                <Text dimColor wrap="truncate-end">{`  ${i.subject}: ${i.what}`}</Text>
                {g.level === 'needs_you' ? <Button key={`ack:${i.id}`} dimColor onPress={() => fill($, shellFill(ackCommand(cmd, i.id)))}>Acknowledge</Button> : null}
              </Box>
            )) : null}
            {shown === g.key && g.more ? <Text dimColor>{`  and ${g.more} more`}</Text> : null}
          </Box>
        ))}
        {view.state === 'ok' ? <Text color="success">{`✓ ${view.working} other things are working`}</Text> : null}

        {snap.surface && !snap.surface.ok ? <Text color="warning">{`Could not check the queue: ${snap.surface.reason}`}</Text> : null}
        {!snap.surface ? <Text dimColor>Reading the queue…</Text> : null}
        {sections.map((b: any) => (
          <Box flexDirection="column">
            <Text bold dimColor>{b.title}</Text>
            {b.lines.map((l: any) => <Text color={TONE[l.tone]?.color} dimColor={TONE[l.tone]?.dim} wrap="truncate-end">{`  ${l.text}`}</Text>)}
            {b.key === 'queue' ? <Button key="ask:queue" dimColor onPress={() => fill($, `Run \`${cmd('queue')}\` and walk me through the edges to judge, oldest first. Change nothing before I approve.`)}>Ask Claude to walk the queue</Button> : null}
            {b.rows ? b.rows.map((r: any) => (
              <Button key={`why:${r.id}`} dimColor onPress={() => fill($, `Run \`${cmd(`why ${r.id}`)}\` for edge ${r.id} (${r.title}). Show me the evidence and propose a disposition with a dry run first. Change nothing before I approve.`)}>{`Look at ${r.title}`}</Button>
            )) : null}
          </Box>
        ))}
        {sview && snap.markSeen ? (() => {
          const c = markSeenCommand(cmd, sview.generatedAt)
          return c ? <Button key="mark-seen" onPress={() => fill($, shellFill(c))}>Mark seen</Button> : null
        })() : null}

        {copy ? (
          <Box flexDirection="column">
            <Text color="warning">{`The prompt box did not take this (${copy.why}). Copy it:`}</Text>
            <Text>{copy.text}</Text>
          </Box>
        ) : null}
      </Box>
    )
  })
}
