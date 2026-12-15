/**
 * Suggested-next-prompt surface plugin, browser half: a conversation.input.overlay
 * bridge entry that renders the host's STORED suggestion as light placeholder
 * text INSIDE the composer textarea, plus the plugin's configuration card on the
 * WebUI **Plugins** page (provider/model for the suggestion route).
 *
 * The value arrives over this plugin's own `connection.rpc` channel — the host
 * stores each suggestion in its own storage domain and serves it there. It is
 * deliberately NOT a session projection: a projection advances only on a
 * committed session event, and writing a plugin-private event type is what made
 * sessions unreadable on cold read (issue #4). Accepting a suggestion rides the
 * standard kit's `inputActions.setDraft`.
 *
 * The overlay and configuration registrations use the `dsh >= 0.2.0` shape: a
 * slot's `inject` callback resolves the face the entry needs, and the standard
 * session props (`useSession`, `useInput`, `inputActions`, `sessionId`) arrive
 * on the component rather than through a package-level client runtime module.
 * The RPC face is package state, not session kit, so it is resolved once here
 * and passed down as the `face` prop.
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
// Type-only: declares the two Plugins-page seats this plugin registers into
// (`plugins.item`, `plugins.bundle.config`). They come from the plugin-manager
// client bundle at runtime, so this plugin transcribes them rather than
// depending on it — see the file for why.
import type {} from './plugins-page-slots.d.ts'
// Type-only: pulls the ui-conversation SlotMap merge (the input.overlay entry).
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
// Type-only: the ctx.configForms service merge, plus the ctx.slots merge the
// renderer supplies.
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
// Type-only: the ctx.locale Context merge.
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-connection'
import { GhostSuggestion } from './GhostSuggestion.tsx'
import { AdvisorSuggestions } from './AdvisorSuggestions.tsx'
import { SuggestionActions } from './SuggestionActions.tsx'
import { ACTIONS_NS, actionEn, actionZh } from './action-locales.ts'
import type { GhostSuggestionProps } from './GhostSuggestion.tsx'
import { SettingsCard } from './SettingsCard.tsx'
import { NextUpCardController, NEXTUP_NS } from './settings-controller.ts'
import type {
  DeepSeekCatalog, PiAiProviderCatalog, NextUpSettings,
} from './settings-controller.ts'
import { en, zh } from './settings-locales.ts'

// Re-export the shared pure types so the package's `./client` outlet keeps
// exposing the `nextUp` projection declaration to client consumers
// (single-package: browser code lives in-package and reaches types directly).
export type * from '../types.ts'

export { GhostSuggestion } from './GhostSuggestion.tsx'
export { SettingsCard } from './SettingsCard.tsx'
export { NEXTUP_NS } from './settings-controller.ts'

/** Locale namespace of the settings card copy. */
const NS = 'nextup.settings'

/**
 * This package's name, which is the key its own bundle configuration registers
 * under.
 *
 * `plugins.bundle.config` is a **keyed** slot addressed by the *package* name,
 * not by the settings namespace: the page computes `configured` as
 * `ledger.bundles.has(pkg.name)`, so a namespace key (or an `id`, which a keyed
 * slot does not read at all) registers without erroring and then never matches
 * — the configuration section silently never renders.
 *
 * Spelled as a literal rather than imported from `package.json`: the client
 * bundle is a browser artifact, and pulling the manifest in would either inline
 * the whole file or need a bundler-specific JSON import. The value cannot drift
 * without the page losing the section outright, which is exactly what
 * tests/slot-contract.client.spec.tsx and scripts/verify-client-bundle.mjs
 * assert against.
 */
const PACKAGE_NAME = 'dsh-nextup'

/**
 * The per-bundle configuration seat, a root-scoped **keyed** slot.
 *
 * Declared by the Plugins page, keyed by the bundle's npm package name. This is
 * the installed package detail page's configuration area; `plugins.item` is
 * reserved for official settings pages and must not be claimed by a third-party
 * bundle.
 */
const BUNDLE_CONFIG = 'plugins.bundle.config'

/**
 * The dsh 0.3 seat for this plugin's configuration page.
 *
 * dsh 0.3 replaced the Plugins page's `plugins.item` / `plugins.bundle.config`
 * pair with one settings section per package: a `settings.section` entry is
 * rendered as a page in the Settings panel *and* on the Plugins page's bundle
 * row, so the same registration covers both surfaces the old two seats split
 * between them. Registered alongside the legacy seats so one build serves both
 * hosts: a host that never declares a slot never runs its inject callback, so
 * the unmatched pair stays inert instead of failing.
 */
const SETTINGS_SECTION = 'settings.section'

/** Registration order of the official-plugins card among the contributed cards. */
const ITEM_ORDER = 30

/** Required services for the suggestion ghost bridge (the slot registry only). */
export const inject = ['slots']

/**
 * Client plugin body: the GhostSuggestion overlay bridge entry, plus the
 * nextup configuration card when the WebUI Plugins surface is composed.
 * The card is an enhancement over the core ghost bridge, so it mounts on a
 * scoped inject rather than the top-level dependency list — a deployment
 * without the WebUI settings surface still gets ghost suggestions.
 *
 * The card reads and writes the entry's config form through `ctx.configForms`
 * (provided by ui-settings), which is named in the scoped inject: without it the
 * scoped child never runs and the ghost bridge is unaffected.
 * @param ctx - client root context.
 */
export function apply(ctx: ClientContext): void {
  // The overlay reads the stored suggestion from the host over the plugin's own
  // `/api` route, so it needs no face resolved here: a plain `fetch` reaches it,
  // and the component takes only the standard slot props.
  ctx.slots.inject('conversation.input.overlay', () => ctx.slots.register({
    name: 'conversation.input.overlay',
    id: 'nextup',
    order: 30,
  }, (props: GhostSuggestionProps) => GhostSuggestion(props)))

  // Public compact-controls seat: touch acceptance and on-demand generation do
  // not depend on the optional plugin-settings service or an Android bridge.
  ctx.inject(['locale'], (localeCtx) => {
    localeCtx.effect(
      () => localeCtx.locale.register(ACTIONS_NS, { zh: actionZh, en: actionEn }),
      'ui-nextup: composer action dictionary',
    )
    localeCtx.slots.inject('conversation.input.right', () => localeCtx.slots.register({
      name: 'conversation.input.right',
      id: 'nextup-actions',
      order: 30,
      locale: ACTIONS_NS,
    }, SuggestionActions))
    localeCtx.slots.inject('conversation.input.dock', () => localeCtx.slots.register({
      name: 'conversation.input.dock',
      id: 'nextup-advisor',
      order: 30,
      locale: ACTIONS_NS,
    }, AdvisorSuggestions))
  })

  ctx.inject(['configForms', 'locale'], (settingsCtx) => {
    settingsCtx.effect(
      () => settingsCtx.locale.register(NS, { zh, en }),
      'ui-nextup: settings card dictionary',
    )
    // Bound once here: registration-time text (the card label thunk) and the
    // card's injected face share one translate, so copy freshness rides the
    // locale revision.
    const t = settingsCtx.locale.bind(NS)

    const settings = new NextUpCardController(
      settingsCtx.configForms.get<NextUpSettings>(NEXTUP_NS),
      settingsCtx.configForms.get<PiAiProviderCatalog>('llm-pi-ai'),
      settingsCtx.configForms.get<DeepSeekCatalog>('llm-deepseek'),
    )
    // Unload the card's form observers with this fiber (HMR reload must not
    // leave the controller wired into the shared forms).
    settingsCtx.effect(() => () => { settings.dispose() }, 'ui-nextup: settings card form observers')

    // ONE face for BOTH surfaces. The renderer calls a registration's `inject`
    // once per surface, so `() => settings.inject()` would hand each surface its
    // own copy of the staged-edit table: an edit made on one page would be
    // invisible on the other, and saving from the stale page would write its own
    // empty draft — a silent "I did change that" bug the browser never reports.
    // Binding once makes the draft and the revision-fenced write shared.
    const face = settings.inject()

    // Keyed by package name, and asked for `view: 'page'` only: the package page
    // renders one configuration section, with no summary render to answer.
    settingsCtx.slots.inject(BUNDLE_CONFIG, () => settingsCtx.slots.register({
      name: BUNDLE_CONFIG,
      key: PACKAGE_NAME,
      locale: NS,
      inject: () => face,
    }, SettingsCard))

    // dsh 0.3: a package's bundle row and the Settings panel both show its
    // `settings.section` entry. Registered with the same face as the package
    // page config so an edit staged on either surface is the one thing both show.
    settingsCtx.slots.inject(SETTINGS_SECTION, () => settingsCtx.slots.register({
      name: SETTINGS_SECTION,
      id: NEXTUP_NS,
      order: ITEM_ORDER,
      label: () => t('title'),
      locale: NS,
      inject: () => face,
    }, SettingsCard))
  })
}
