/**
 * Built-artifact smoke test for the hand-written web client factory. Stateful
 * React stub (useState/useRef via a hook store, cursor reset per render).
 * Verifies factory/wiring, optimistic switch, debounced preset commit, and the
 * staged custom detail: stable 1-day default, Confirm guarded when clean,
 * commits idleHours+sweepHours when dirty, gray-not-disabled inactive buttons.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'

const code = readFileSync(new URL('../../src/client.js', import.meta.url), 'utf8')
const NS = 'dsh-scratch-space'
const wait = (ms: number) => new Promise(r => setTimeout(r, ms))

let hookStore: any[] = []
let hookCursor = 0
const ReactStub = {
  createElement: (type: unknown, props: unknown, ...children: unknown[]) => {
    const p: Record<string, unknown> = { ...(props as Record<string, unknown> || {}) }
    if (children.length === 1) p.children = children[0]
    else if (children.length > 1) p.children = children
    return { type, props: p, children }
  },
  useState: (init: unknown) => {
    const i = hookCursor++
    if (hookStore[i] === undefined) hookStore[i] = typeof init === 'function' ? (init as () => unknown)() : init
    const set = (v: unknown) => { hookStore[i] = typeof v === 'function' ? (v as (x: unknown) => unknown)(hookStore[i]) : v }
    return [hookStore[i], set]
  },
  useRef: (init: unknown) => { const i = hookCursor++; if (hookStore[i] === undefined) hookStore[i] = { current: init }; return hookStore[i] },
  useEffect: (fn: () => unknown) => { fn() },
}
const primitivesStub = {
  Switch: (props: any) => ReactStub.createElement('button', { role: 'switch', 'aria-checked': props.checked, 'aria-label': props.label, disabled: props.disabled, onClick: () => props.onChange(!props.checked) }, props.label),
  Button: (props: any) => ReactStub.createElement('button', { disabled: props.disabled, onClick: props.onClick, 'data-variant': props.variant }, props.children),
  SegmentedControl: (props: any) => ReactStub.createElement('div', { role: 'radiogroup', 'aria-label': props.label, disabled: props.disabled },
    ...(props.options || []).map((o: any) => ReactStub.createElement('button', { role: 'radio', 'aria-checked': props.value === o.value, 'data-value': o.value, disabled: props.disabled, onClick: () => props.onChange(o.value) }, o.label))),
}
function loadRegistration(): any {
  let reg: unknown
  new Function('window', code)({ __ModuleLoader__: { load: (r: unknown) => { reg = r } } })
  return reg
}
function loadExports() {
  const reg = loadRegistration()
  const requireStub = (name: string) => {
    if (name === 'react') return ReactStub
    if (name === '@deepseek-ai/dsh-client-ui-primitives') return primitivesStub
    throw new Error('unexpected require: ' + name)
  }
  return { reg, exports: reg.factory(requireStub) as { apply: (ctx: unknown) => void; inject: string[] } }
}
function render(node: any): any {
  if (!node || typeof node !== 'object') return node
  if (typeof node.type === 'function') return render(node.type(node.props))
  return { type: node.type, props: node.props, children: (node.children || []).map(render) }
}
function collect(node: any, acc: any[] = []): any[] {
  if (!node || typeof node !== 'object') return acc
  if (typeof node.type === 'string') acc.push(node)
  for (const k of node.children || []) collect(k, acc)
  return acc
}
function setup(value: Record<string, unknown>, options: { set?: (field: string, value: unknown) => Promise<boolean> } = {}) {
  hookStore = []
  const { exports } = loadExports()
  const calls: { set: unknown[][]; unset: unknown[][] } = { set: [], unset: [] }
  let current = { autoCleanup: true, idleHours: 24, sweepHours: 24, ...value }
  const listeners = new Set<() => void>()
  const emit = (patch: Record<string, unknown>) => {
    current = { ...current, ...patch }
    for (const listener of listeners) listener()
  }
  const form = {
    getSnapshot: () => ({ status: 'ready', value: { ...current }, user: {}, revision: 1, writable: true }),
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    set: (f: string, v: unknown) => {
      calls.set.push([f, v])
      return options.set === undefined ? Promise.resolve(true) : options.set(f, v)
    },
    unset: (f: string) => { calls.unset.push([f]); return Promise.resolve(true) },
  }
  let captured: any
  const ctx = {
    locale: { bind: () => (k: string) => k, register: () => () => {} },
    configForms: { get: () => form, whileServed: (_ns: string[], reg: () => () => void) => reg() },
    slots: { inject: (_k: string, cb: () => unknown) => cb(), register: (_o: any, comp: any) => { captured = comp; return () => {} } },
    effect: (fn: () => unknown) => { fn() },
  }
  exports.apply(ctx)
  const draw = () => { hookCursor = 0; return collect(render(captured({ form, t: (k: string) => k }))) }
  return { els: draw(), calls, redraw: draw, emit }
}
const byText = (els: any[], text: string) => els.filter(e => e.type === 'button' && (e.children || []).includes(text))
const segOf = (els: any[], label: string) => els.find(e => e.props.role === 'radiogroup' && e.props['aria-label'] === label)

describe('client factory', () => {
  it('registers under the row-id namespace with the cordis inject list', () => {
    const { reg, exports } = loadExports()
    expect(reg.id).toBe(NS)
    expect(exports.inject).toEqual(['slots', 'configForms', 'locale'])
  })
  it('apply wires locale, config form, and the settings.section slot', () => {
    const { exports } = loadExports()
    const registered: string[] = []
    let captured: any
    const form = { getSnapshot: () => ({ status: 'ready', value: {}, user: {}, revision: 1, writable: true }), subscribe: () => () => {} }
    const ctx = {
      locale: { bind: () => (k: string) => k, register: (_ns: string, id: string) => { registered.push(id); return () => {} } },
      configForms: { get: (ns: string) => { expect(ns).toBe(NS); return form }, whileServed: (ns: string[], reg: () => () => void) => { expect(ns).toEqual([NS]); return reg() } },
      slots: { inject: (key: string, cb: () => unknown) => { expect(key).toBe('settings.section'); return cb() }, register: (opts: any, comp: any) => { captured = { opts, comp }; return () => {} } },
      effect: (fn: () => unknown) => { fn() },
    }
    exports.apply(ctx)
    expect(registered).toEqual(['en', 'zh'])
    expect(captured.opts.id).toBe(NS)
  })
})

describe('settings section', () => {
  it('preset mode shows switch + retention segmented, no custom details', () => {
    const { els } = setup({ idleHours: 24 })
    expect(els.filter(e => e.props.role === 'switch')).toHaveLength(1)
    expect(segOf(els, 'retention')).toBeTruthy()
    expect(byText(els, 'confirm')).toHaveLength(0)
  })
  it('switch click commits the toggled value (optimistic)', () => {
    const { els, calls } = setup({ idleHours: 24 })
    els.find(e => e.props.role === 'switch').props.onClick()
    expect(calls.set).toEqual([['autoCleanup', false]])
  })
  it('preset commit is debounced (rapid clicks do not stack)', async () => {
    const { els, calls } = setup({ idleHours: 24 })
    collect(segOf(els, 'retention')).find(e => e.props['data-value'] === 'day3').props.onClick()
    expect(calls.set).toEqual([])
    await wait(220)
    expect(calls.set).toEqual([['idleHours', 72]])
  })
  it('coalesces preset writes and holds the last clicked value while the queue drains', async () => {
    const pending: { field: string; value: unknown; resolve: (ok: boolean) => void }[] = []
    const { els, calls, redraw, emit } = setup({ idleHours: 24 }, {
      set: (field, value) => new Promise<boolean>(resolve => { pending.push({ field, value, resolve }) }),
    })
    collect(segOf(els, 'retention')).find(e => e.props['data-value'] === 'day3').props.onClick()
    await wait(220)
    expect(calls.set).toEqual([['idleHours', 72]])
    collect(segOf(redraw(), 'retention')).find(e => e.props['data-value'] === 'day7').props.onClick()
    await wait(220)
    expect(calls.set).toEqual([['idleHours', 72]])
    let visible = collect(segOf(redraw(), 'retention'))
    expect(visible.find(e => e.props['data-value'] === 'day7').props['aria-checked']).toBe(true)
    emit({ idleHours: 72 })
    pending[0]!.resolve(true)
    await wait(0)
    expect(calls.set).toEqual([['idleHours', 72], ['idleHours', 168]])
    visible = collect(segOf(redraw(), 'retention'))
    expect(visible.find(e => e.props['data-value'] === 'day7').props['aria-checked']).toBe(true)
    emit({ idleHours: 168 })
    pending[1]!.resolve(true)
    await wait(0)
    visible = collect(segOf(redraw(), 'retention'))
    expect(visible.find(e => e.props['data-value'] === 'day7').props['aria-checked']).toBe(true)
  })
  it('custom Confirm is guarded when clean (stable 1-day default matches)', () => {
    const { els, calls, redraw } = setup({ idleHours: 24 })
    collect(segOf(els, 'retention')).find(e => e.props['data-value'] === 'custom').props.onClick()
    const els2 = redraw()
    const confirm = byText(els2, 'confirm')[0]
    expect(confirm).toBeTruthy()
    confirm.props.onClick()
    expect(calls.set).toEqual([])
  })
  it('custom Confirm commits idleHours+sweepHours when dirty', () => {
    const { els, calls, redraw } = setup({ idleHours: 48 })
    const input = els.find(e => e.type === 'input' && e.props['aria-label'] === 'retentionCustom')
    input.props.onChange({ currentTarget: { value: '3' } })
    const confirm = byText(redraw(), 'confirm')[0]
    confirm.props.onClick()
    expect(calls.set).toEqual([['idleHours', 72], ['sweepHours', 24]])
  })
  it('disables retention segmented when autoCleanup is off', () => {
    const { els } = setup({ idleHours: 48, autoCleanup: false })
    expect(segOf(els, 'retention').props.disabled).toBe(true)
  })
  it('Cancel discards unsaved edits back to the saved value (no commit)', () => {
    const { els, calls, redraw } = setup({ idleHours: 48 })
    els.find(e => e.type === 'input' && e.props['aria-label'] === 'retentionCustom').props.onChange({ currentTarget: { value: '3' } })
    const els2 = redraw()
    byText(els2, 'cancel')[0].props.onClick()
    expect(calls.set).toEqual([])
    const els3 = redraw()
    expect(els3.find(e => e.type === 'input' && e.props['aria-label'] === 'retentionCustom').props.value).toBe('2')
  })
  it('day unit is integer-only and round-trips without decimals', () => {
    const { els, redraw } = setup({ idleHours: 27 })
    const unitOf = (list: any[]) => list.filter(e => e.props.role === 'radiogroup' && e.props['aria-label'] !== 'retention')[0]
    collect(unitOf(els)).find(e => e.props['data-value'] === 'd').props.onClick()
    const els2 = redraw()
    expect(els2.find(e => e.type === 'input' && e.props['aria-label'] === 'retentionCustom').props.value).toBe('1')
    collect(unitOf(els2)).find(e => e.props['data-value'] === 'h').props.onClick()
    const els3 = redraw()
    expect(els3.find(e => e.type === 'input' && e.props['aria-label'] === 'retentionCustom').props.value).toBe('24')
  })
})
