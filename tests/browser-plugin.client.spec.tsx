// @vitest-environment jsdom
/**
 * nextup browser half on a real cordis Context with a minimal
 * SlotRegistry stand-in.
 *
 * Two surfaces are asserted here. The ghost overlay bridge registers at
 * conversation.input.overlay, and the settings card now mounts on the **Plugins
 * page** instead of the Settings tab. The Plugins page renders an installed
 * profile bundle through *two* independent paths, so the card must be
 * registered twice:
 *
 * - `plugins.item` (list slot, `id: 'nextup'`, order 30) is the card in
 *   the Official group's ledger;
 * - `plugins.bundle.config` (KEYED slot, addressed by the bundle's package name
 *   `dsh-nextup`) is the config area of the Installed group's
 *   package card.
 *
 * A profile bundle that is both a `bundles` member and a `dependencies` member
 * is listed as installed, so it gets a package card in the Installed group *in
 * addition to* the Official card. Registering only `plugins.item` yields a
 * package card whose config area never renders (`configured` stays false) — a
 * silent half-migration with no error anywhere. Both registrations are required,
 * and both must share ONE face (`inject: () => face`, built once): a fresh face
 * per surface gives each its own draft table, so an edit made on one surface is
 * invisible on the other and Save writes the stale draft back.
 *
 * The published client bundles bootstrap through `window.__ModuleLoader__`,
 * which jsdom cannot provide. Rather than resolving the whole primitives UI-kit
 * dependency graph, the heavier chain is cut at its module edges: the store
 * engine the plugin builds on, and the settings card (whose only relevance to
 * the registration suite is its place in the Plugins page roster). The card's
 * real `summary` branch is exercised in its own case below, which imports the
 * component past that file-level stub.
 */
import { Context, Service } from '@deepseek-ai/cordis'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'

// The store engine arrives through the browser module table; jsdom has no
// `window.__ModuleLoader__`, so stub the one value import the plugin uses.
vi.mock('@deepseek-ai/dsh-client-store', () => ({
  createSnapshotStore: (init: unknown): SnapshotStore<unknown> => {
    let state = init
    const listeners = new Set<() => void>()
    return {
      getSnapshot: () => state,
      subscribe: (fn) => { listeners.add(fn); return () => { listeners.delete(fn) } },
      update: (mutator) => { mutator(state as never); for (const fn of listeners) fn() },
      set: (next) => { state = next; for (const fn of listeners) fn() },
    }
  },
}))

// The card's registration is what this suite asserts, so the card itself is
// inert here. The real component (and its summary branch) is imported in the
// dedicated `summary` case through `vi.importActual`, so this stub cannot hide
// a broken card from that assertion.
vi.mock('../src/browser/SettingsCard.tsx', () => ({ SettingsCard: () => null }))

import { apply, inject } from '../src/browser/index.ts'

/** Slot-map declaration: which list slot keys are known and their scope. */
type SlotSpec = { kind: 'list' | 'keyed'; scope: 'root' | 'session' }

/** The npm package name `plugins.bundle.config` is addressed by. */
const PACKAGE_NAME = 'dsh-nextup'

/** One registered entry: the options the plugin declared plus its component. */
interface Entry {
  options: { name: string; id?: string; order?: number; key?: string; locale?: string; inject?: () => unknown }
  component: unknown
}

/**
 * Minimal stand-in for the host SlotRegistry surface the plugin uses:
 * `register` records declarations (children) and entries, `inject` runs a
 * callback once a declaration exists, `entries` reads the stored entries, and
 * a disposer drops an entry. The service extends cordis `Service` so calls
 * through `ctx.slots` see the registering fiber (`this.ctx.effect` lands on
 * the plugin's fiber, so unload drops the entries — the HMR contract). State
 * lives in closure: a service proxy would re-resolve instance-field reads.
 */
class SlotRegistryStandin extends Service {
  private readonly _declarations = new Map<string, SlotSpec>()
  private readonly _entriesByKey = new Map<string, Entry[]>()
  private readonly _injectControllers = new Map<string, Array<() => void>>()

  constructor(ctx: Context) {
    super(ctx, 'slots')
  }

  /** Declare a slot map or register an entry under an existing declaration. */
  register(options: { name: string; children?: Record<string, SlotSpec>; id?: string; order?: number; key?: string; locale?: string; inject?: () => unknown }, component: unknown): () => void {
    const { name } = options
    if (options.children !== undefined) {
      for (const [child, spec] of Object.entries(options.children)) this._declarations.set(child, spec)
      return () => { for (const child of Object.keys(options.children ?? {})) this._declarations.delete(child) }
    }
    const entry: Entry = { options, component }
    const entries = this._entriesByKey.get(name) ?? []
    entries.push(entry)
    this._entriesByKey.set(name, entries)
    // Run controllers waiting for this declaration (e.g. the ghost overlay).
    for (const run of this._injectControllers.get(name) ?? []) run()
    // Bind the entry's lifetime to the registering fiber: unloading the plugin
    // (HMR reload) drops its contributions exactly like the host.
    const ctx = this.ctx
    ctx.effect(() => () => {
      const list = this._entriesByKey.get(name) ?? []
      const index = list.indexOf(entry)
      if (index >= 0) list.splice(index, 1)
    })
    return () => {
      const list = this._entriesByKey.get(name) ?? []
      const index = list.indexOf(entry)
      if (index >= 0) list.splice(index, 1)
    }
  }

  /** Run a callback once a declaration exists; the returned disposer stops it. */
  inject(key: string, callback: () => (() => void) | Iterable<() => void>): () => void {
    let active: (() => void) | Iterable<() => void> | undefined
    let started = false
    let disposed = false
    const start = (): void => {
      // Re-entrancy guard: the callback may itself register into the same
      // slot (the ghost overlay does exactly that), which re-triggers this
      // controller while `active` is still being assigned.
      //
      // Crucially, the callback runs ONLY once its slot has been declared: an
      // undeclared slot is silently skipped, which is why the harness below
      // must declare both new keys before the plugin loads — otherwise the
      // assertions read empty arrays and conclude "not registered".
      if (started || !this._declarations.has(key)) return
      started = true
      active = callback()
    }
    const stop = (): void => {
      if (disposed) return
      disposed = true
      if (active !== undefined) {
        if (typeof active === 'function') active()
        else for (const dispose of active) dispose()
        active = undefined
      }
      const list = this._injectControllers.get(key) ?? []
      const index = list.indexOf(start)
      if (index >= 0) list.splice(index, 1)
    }
    this._injectControllers.set(key, [...(this._injectControllers.get(key) ?? []), start])
    // The contribution's lifetime rides the registering fiber (HMR reload
    // unloads the plugin and drops its entries) exactly like the host's
    // inject controller.
    this.ctx.effect(() => stop)
    start()
    return stop
  }

  /** Stored entries for one key (the rendered surface's read). */
  entries(key: string): readonly Entry[] {
    return this._entriesByKey.get(key) ?? []
  }
}

/** A config-form stub good enough for the card controller's constructor. */
function configFormStub(): {
  getSnapshot: () => { status: string; value: unknown; writable: boolean }
  subscribe: () => () => void
  set: () => Promise<boolean>
  unset: () => Promise<boolean>
} {
  return {
    getSnapshot: () => ({ status: 'ready', value: {}, writable: true }),
    subscribe: () => () => {},
    set: () => Promise.resolve(true),
    unset: () => Promise.resolve(true),
  }
}

/**
 * Boot a ctx with the SlotRegistry stand-in, the two Plugins-page slot
 * declarations, and the locale + configForms services the card's scoped inject
 * requires. Both new slots MUST be declared before the plugin loads (see
 * `SlotRegistryStandin.inject`).
 * @returns the ctx and the plugin fiber.
 */
async function bootPlugin(): Promise<{ ctx: Context; fiber: { dispose: () => Promise<void> } }> {
  const ctx = new Context()
  await ctx.plugin(SlotRegistryStandin).await()
  ctx.slots.register({
    name: 'root',
    children: {
      'conversation.input.overlay': { kind: 'list', scope: 'session' },
      'conversation.input.right': { kind: 'list', scope: 'session' },
      'conversation.input.dock': { kind: 'list', scope: 'session' },
      'plugins.item': { kind: 'list', scope: 'root' },
      'plugins.bundle.config': { kind: 'keyed', scope: 'root' },
      'settings.section': { kind: 'list', scope: 'root' },
    },
  }, (() => null) as never)
  ctx.provide('locale', {
    register: () => {},
    bind: () => (key: string) => key,
  })
  ctx.provide('configForms', { get: () => configFormStub() })
  const fiber = ctx.plugin({ inject: [...inject], apply })
  await fiber.await()
  return { ctx, fiber }
}

afterEach(cleanup)

describe('ui-nextup browser plugin', () => {
  it('registers the suggestion ghost overlay entry and drops it on unload', async () => {
    const { ctx, fiber } = await bootPlugin()
    expect(ctx.slots.entries('conversation.input.overlay').map(entry => entry.options.id))
      .toEqual(['nextup'])
    expect(ctx.slots.entries('conversation.input.overlay')[0]?.options).toMatchObject({
      id: 'nextup',
      order: 30,
    })
    await fiber.dispose()
    expect(ctx.slots.entries('conversation.input.overlay')).toHaveLength(0)
  })

  it('registers the advisor suggestions dock entry and drops it on unload', async () => {
    const { ctx, fiber } = await bootPlugin()
    expect(ctx.slots.entries('conversation.input.dock').map(entry => entry.options.id))
      .toEqual(['nextup-advisor'])
    expect(ctx.slots.entries('conversation.input.dock')[0]?.options).toMatchObject({
      id: 'nextup-advisor',
      order: 30,
      locale: 'nextup.actions',
    })
    await fiber.dispose()
    expect(ctx.slots.entries('conversation.input.dock')).toHaveLength(0)
  })

  it('registers the package page config and the 0.3 settings section, never the reserved plugins.item seat', async () => {
    const { ctx } = await bootPlugin()
    const items = ctx.slots.entries('plugins.item')
    const bundle = ctx.slots.entries('plugins.bundle.config')
    const sections = ctx.slots.entries('settings.section')
    expect(items).toHaveLength(0)
    expect(bundle).toHaveLength(1)
    expect(sections).toHaveLength(1)
    expect(ctx.slots.entries('settings.plugins.tab')).toHaveLength(0)
  })

  it('addresses plugins.bundle.config by package name and settings.section by entry id', async () => {
    const { ctx } = await bootPlugin()
    const [bundle] = ctx.slots.entries('plugins.bundle.config')
    const [section] = ctx.slots.entries('settings.section')
    expect(bundle?.options.key).toBe(PACKAGE_NAME)
    expect(bundle?.options.id).toBeUndefined()
    expect(section?.options).toMatchObject({ id: 'nextup', order: 30 })
    expect(section?.options.key).toBeUndefined()
    expect(typeof section?.options.label).toBe('function')
  })

  it('shares one injected face across both configuration surfaces so a draft is visible in both', async () => {
    const { ctx } = await bootPlugin()
    const [bundle] = ctx.slots.entries('plugins.bundle.config')
    const [section] = ctx.slots.entries('settings.section')
    expect(bundle?.options.inject?.()).toBe(section?.options.inject?.())
  })

  it('drops both configuration registrations when the plugin fiber unloads', async () => {
    const { ctx, fiber } = await bootPlugin()
    expect(ctx.slots.entries('plugins.bundle.config')).toHaveLength(1)
    expect(ctx.slots.entries('settings.section')).toHaveLength(1)
    await fiber.dispose()
    expect(ctx.slots.entries('plugins.bundle.config')).toHaveLength(0)
    expect(ctx.slots.entries('settings.section')).toHaveLength(0)
  })

  it('renders the summary branch as the description text, without touching the form face', async () => {
    // Import the REAL component past the file-level stub above.
    const actual = await vi.importActual<typeof import('../src/browser/SettingsCard.tsx')>(
      '../src/browser/SettingsCard.tsx',
    )
    const calls: string[] = []
    let hooksRead = 0
    const props = {
      view: 'summary',
      t: (key: string) => { calls.push(key); return `t:${key}` },
      // A form face that records any read: the summary branch must not need it.
      get useNextUpCard(): never {
        hooksRead += 1
        throw new Error('the summary branch must not read the card store')
      },
    } as unknown as Parameters<typeof actual.SettingsCard>[0]

    const view = render(actual.SettingsCard(props) as never)
    const html = view.container.innerHTML
    // No form controls of any kind in the one-line card subtitle.
    expect(html).not.toMatch(/<input|<select|<button|<textarea/)
    expect(html).not.toContain('dsh-sug-footer')
    // It carries the card description, and only that copy.
    expect(view.container.textContent).toBe('t:description')
    expect(calls).toEqual(['description'])
    // The store was never read — an early return placed before the hooks would
    // instead have crashed here, which is the regression this case guards.
    expect(hooksRead).toBe(0)
  })

  it('renders the page view as the real form, so the summary case is not vacuous', async () => {
    // The complement of the case above: proves the same component really does
    // build the form when asked for `view: 'page'`. Without this, a component
    // that rendered nothing at all would satisfy "summary has no controls".
    const actual = await vi.importActual<typeof import('../src/browser/SettingsCard.tsx')>(
      '../src/browser/SettingsCard.tsx',
    )
    const edits: Array<[string, string]> = []
    const face = {
      hooks: {
        nextUpCard: {
          getSnapshot: () => ({
            available: true,
            writable: true,
            dirty: false,
            invalid: false,
            saving: false,
            failed: false,
            provider: { text: '', overridden: false, invalid: false },
            model: { text: '', overridden: false, invalid: false },
            acceptKey: { text: '', overridden: false, invalid: false },
            maxCandidates: { text: '3', overridden: false, invalid: false },
            mode: { text: 'followup', overridden: false, invalid: false },
            providerOptions: [],
            modelOptions: [],
            modelSelectable: false,
          }),
          subscribe: () => () => {},
        },
      },
      edit: (field: string, text: string) => { edits.push([field, text]) },
      resetField: () => {}, save: () => {}, discard: () => {},
    }
    const props = {
      view: 'page',
      t: (key: string) => `t:${key}`,
      ...face,
      useNextUpCard: (selector: (s: unknown) => unknown) => selector(face.hooks.nextUpCard.getSnapshot()),
    } as unknown as Parameters<typeof actual.SettingsCard>[0]

    const view = render(actual.SettingsCard(props) as never)
    const html = view.container.innerHTML
    // The real route fields, keyed by the ids the e2e helper drives.
    expect(html).toContain('nextup-settings-provider')
    expect(html).toContain('nextup-settings-model')
    expect(html).toContain('nextup-settings-accept-key')
    expect(html).toContain('nextup-settings-candidates')
    expect(html).toContain('nextup-settings-mode')
    expect(html).toContain('dsh-sug-footer')
    // The tab panel's list root is gone: the detail page is not a <li> list.
    expect(view.container.querySelector('li')).toBeNull()

    // The shortcut recorder is not a keyboard trap: while idle, Tab navigates
    // normally; recording starts only from the explicit Record button; Escape
    // cancels capture without writing a shortcut.
    const input = view.container.querySelector('#nextup-settings-accept-key') as HTMLInputElement
    fireEvent.keyDown(input, { key: 'Tab', code: 'Tab' })
    expect(edits).toEqual([])
    fireEvent.click(view.getByText('t:record'))
    expect(document.activeElement).toBe(input)
    fireEvent.keyDown(input, { key: 'Escape', code: 'Escape' })
    expect(edits).toEqual([])
    fireEvent.click(view.getByText('t:record'))
    fireEvent.keyDown(input, { key: '/', code: 'Slash', altKey: true })
    expect(edits).toEqual([['acceptKey', 'Alt+Slash']])
  })
})
