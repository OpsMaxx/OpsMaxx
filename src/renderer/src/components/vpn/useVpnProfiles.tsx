import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, ChevronRight, Loader2, Pencil, Power, ScrollText, Trash2 } from 'lucide-react'
import { Modal } from '../common/Modal'
import { useApp, useWorkspaceVpns } from '../../store/app'
import { toast, type ToastAction } from '../../store/toast'
import { bytes, clsx } from '../../lib/format'
import { bridgeHas } from '../../lib/bridge'
import { withVaultUnlock } from '../../lib/withVaultUnlock'
import { flushSave } from '../../store/persist'
import { isVpnRunning } from '../../../../shared/vpn'
import { engineForKindIsBundled, engineForKindIsUserSupplied } from '../../../../shared/vpnEngines'
import type {
  FrpProxy,
  ImportableVpnKind,
  NgrokSpec,
  VpnDependent,
  VpnEngineInfo,
  VpnErrorCode,
  VpnKind,
  VpnProfile,
  VpnStatus,
  VpnResult,
  VpnStartResult
} from '../../types'
import {
  HealthChip,
  HealthDot,
  VpnStatusCard,
  frpSummary,
  handshakeLabel,
  vpnHealth
} from './VpnStatusCard'
import { VpnImportModal } from './VpnImportModal'
import { VpnProfileForm, type VpnFormFocus } from './VpnProfileForm'
import { NgrokSetup } from './NgrokSetup'
import { VpnLogDrawer } from './VpnLogDrawer'
import { t as tr, useT } from '../../lib/i18n'
import { englishT, type MessageKey } from '../../../../shared/i18n'

const KIND_LABEL: Record<VpnKind, string> = {
  wireguard: 'WireGuard',
  openvpn: 'OpenVPN',
  frp: 'frp',
  tailscale: 'Tailscale',
  ngrok: 'ngrok'
}

/** The engine path this profile set for itself, for the kinds that have one. */
function ownPath(p: VpnProfile): string | undefined {
  return p.spec.kind === 'openvpn' || p.spec.kind === 'frp' ? p.spec.binaryPath : undefined
}

/** Which probe answers for this profile's row: its own, when it names its own
 *  engine path, otherwise the one shared by its kind. */
function probeKey(p: VpnProfile): string {
  return ownPath(p) ? p.id : p.spec.kind
}

/** The proxies whose exposure the user has not ticked. Start refuses while this
 *  is non-empty — the gate lives in main, but the reason belongs on screen. */
function ungatedProxies(profile: VpnProfile): FrpProxy[] {
  return profile.spec.kind === 'frp'
    ? profile.spec.proxies.filter((p) => !p.acknowledgedExposure)
    : []
}

/**
 * Every public address this profile is currently serving.
 *
 * ngrok assigns a fresh hostname on every run unless the profile reserved a
 * domain, so the URL exists nowhere else -- not in the saved profile, not on a
 * command line, not in a file. It reached the status bus but only ever rendered
 * inside the expanded card, which is one click too far for the one string the
 * whole feature exists to produce.
 */
function publicUrls(status: VpnStatus | undefined): string[] {
  return (status?.stats?.endpoints ?? []).map((e) => e.publicUrl).filter(Boolean)
}

function subtitle(profile: VpnProfile): string {
  const spec = profile.spec
  if (spec.kind === 'wireguard') {
    const peer = spec.peers[0]
    const mode = tr(
      spec.mode === 'userspace'
        ? 'vpn.profiles.subtitleWireguardUserspace'
        : 'vpn.profiles.subtitleWireguardSystem'
    )
    return `${mode}${peer?.endpoint ? ` · ${peer.endpoint}` : ''}`
  }
  if (spec.kind === 'openvpn') {
    const r = spec.remotes?.[0]
    return `OpenVPN${r ? ` · ${r.host}:${r.port}` : ''}`
  }
  if (spec.kind === 'ngrok') {
    return tr('vpn.profiles.subtitleNgrok', { count: spec.tunnels.length })
  }
  if (spec.kind === 'tailscale') {
    // No endpoint to name: the tailnet is a mesh and the daemon owns the
    // connection. What is worth saying is that this app is attached to
    // something it does not run.
    return tr('vpn.profiles.subtitleTailscale')
  }
  return `frp · ${frpSummary(spec)}`
}

/** What the vault loses along with the profile. Naming it is the point: "its
 *  secrets are deleted" does not tell a WireGuard user that the private key
 *  they never wrote down anywhere else is about to stop existing. */
function vaultLoss(profile: VpnProfile): MessageKey {
  const kind = profile.spec.kind
  if (kind === 'wireguard') return 'vpn.profiles.deleteWarnWireguard'
  if (kind === 'openvpn') return 'vpn.profiles.deleteWarnOpenvpn'
  return 'vpn.profiles.deleteWarnOther'
}

const DEPENDENT_KIND: Record<VpnDependent['kind'], MessageKey> = {
  server: 'vpn.profiles.kindServer',
  database: 'vpn.profiles.kindDatabase',
  tunnel: 'vpn.profiles.kindTunnel',
  session: 'vpn.profiles.kindSession',
  cicd: 'vpn.profiles.kindCicd'
}

const OPENVPN_DOWNLOAD = 'https://openvpn.net/community-downloads/'
/** Upstream's releases page, which is where frpc comes from on Linux and
 *  Windows; on macOS homebrew-core's `frpc` formula page, which shows the
 *  `brew install frpc` line. OpsMaxx stopped shipping frpc because antivirus
 *  flags it, so these are the user's own install. */
const FRP_RELEASES = 'https://github.com/fatedier/frp/releases'
const FRPC_FORMULA = 'https://formulae.brew.sh/formula/frpc'

/**
 * The kinds whose engine a user can install and point a profile at. A kind
 * here gets "Set the path" whenever its engine is missing — pointing at a copy
 * you installed yourself is a valid answer whether or not we ship one — and
 * "Install …" where `engineForKindIsUserSupplied` says the engine is theirs to
 * get. WireGuard is absent: its sidecar is ours, and so is the repair.
 */
const USER_ENGINE: Partial<
  Record<VpnKind, { label: MessageKey; url: (platform: NodeJS.Platform | null) => string }>
> = {
  openvpn: { label: 'vpn.profiles.installOpenvpn', url: () => OPENVPN_DOWNLOAD },
  frp: {
    label: 'vpn.profiles.installFrp',
    url: (platform) => (platform === 'darwin' ? FRPC_FORMULA : FRP_RELEASES)
  }
}

/** "Install OpenVPN" / "Install frp", or undefined where installing is not the
 *  user's job on this platform. Exported for the publish dialog, which starts
 *  an frp profile outside the row and so reports its failure itself. */
export function installAction(kind: VpnKind, platform: NodeJS.Platform | null): ToastAction | undefined {
  const engine = USER_ENGINE[kind]
  if (!engine || !engineForKindIsUserSupplied(kind, platform)) return undefined
  return { label: tr(engine.label), run: () => openExternal(engine.url(platform)) }
}

/** Where a damaged install is repaired from. Reaching for this is not the
 *  user having failed to install something: the engine shipped inside the app
 *  and is not on disk any more, which in practice means antivirus took it. */
const OPSMAXX_DOWNLOAD = 'https://opsmaxx.dev'

/** What a missing *bundled* engine says on the row, in place of the message
 *  main composed.
 *
 *  For WireGuard that message is "The program that runs this tunnel could not
 *  be found." followed, under Details, by `run scripts/build-sidecar.sh` — an
 *  instruction for whoever builds OpsMaxx, in front of somebody whose
 *  antivirus quarantined a file. With a disabled Start and no button beside
 *  it, that row told the user nothing they could act on. (OpenVPN already had
 *  a sentence like this one on macOS and Linux. frp used to get this too, and
 *  no longer can: OpsMaxx does not ship frpc.) */
function bundledEngineMissing(label: string): string {
  return tr('vpn.profiles.bundledMissing', { label })
}

/** Open a page in the user's browser.
 *
 *  `setWindowOpenHandler` in main/index.ts turns every `window.open` into
 *  `shell.openExternal` and denies the window, so this is the route that is
 *  already wired — no new preload method involved. */
function openExternal(url: string): void {
  window.open(url, '_blank', 'noopener,noreferrer')
}

const NO_DETAIL = { detail: '' }
/** Codes whose detail says more than their sentence — see `headline`. */
const DETAIL_IS_HEADLINE: VpnErrorCode[] = ['internal', 'binary-outdated']
/** The sentence main opens a failure with for `code`, without its detail. Main
 *  sends it in English (an agent reads the same result); the catalog holds it
 *  under one key, so the English is what the text is matched against and the
 *  user's language is what is shown. */
const opening = (code: VpnErrorCode): MessageKey => `main.vpn.error.${code}`

/** The first sentence of a message from main.
 *
 *  Every VPN failure is composed as message + detail + hint (see
 *  services/vpn/errors.ts) and only the first of the three says what happened.
 *  The hint is advice, and the advice is a button now; the detail is
 *  diagnostics — the paths an engine was looked for in — which belong under
 *  Details, read by someone who wants them rather than at someone who does
 *  not.
 *
 *  Except for `internal`, whose first sentence says nothing at all. OpenVPN
 *  failing because its management socket path was too long produced the toast
 *  "Something went wrong inside OpsMaxx." and an empty log drawer — a
 *  message with no fact in it, in front of the one detail that explained the
 *  failure. When the sentence is that one, the detail IS the headline.
 *
 *  `binary-outdated` is promoted the same way, for a different reason: its
 *  sentence is true but the detail opens with the one that matters — "frpc
 *  0.61.0 is too old; OpsMaxx needs 0.62.0 or newer" — and a row that says
 *  only "too old" leaves the reader to open Details for the number.
 *
 *  With `code`, a message that opens with that code's sentence is answered with
 *  the sentence in the user's language. */
export function headline(text: string, code?: VpnErrorCode): string {
  const trimmed = text.trim()
  for (const promoted of DETAIL_IS_HEADLINE) {
    for (const said of [englishT(opening(promoted), NO_DETAIL), tr(opening(promoted), NO_DETAIL)]) {
      if (!trimmed.startsWith(said)) continue
      const rest = trimmed.slice(said.length).trim()
      return rest !== '' ? headline(rest) : tr(opening(promoted), NO_DETAIL)
    }
  }
  if (code && trimmed.startsWith(englishT(opening(code), NO_DETAIL))) {
    return tr(opening(code), NO_DETAIL)
  }
  const end = trimmed.indexOf('. ')
  return end === -1 ? trimmed : trimmed.slice(0, end + 1)
}

/** What each remedy actually does, supplied by the component that can do it. */
interface Remedies {
  /** Open this profile's form, optionally standing on the field at fault. */
  profile: (focus?: VpnFormFocus) => void
  log: () => void
  /** Start it again. Also the vault route: `start` prompts for an unlock and
   *  retries on its own, so "unlock" and "try again" are the same call. */
  start: () => void
  vault: () => void
}

/** The one control that ends this failure, or undefined when no control would.
 *
 *  A button that does not actually help is worse than no button: it costs a
 *  click to find out it was useless, and it teaches the user to stop pressing
 *  the next one. So `cert-expired` gets nothing — a new certificate comes from
 *  whoever issued it — and neither does `clock-skew`, `network-unreachable` or
 *  a bundled engine that failed its checksum, all of which are fixed outside
 *  this window. */
function remedyFor(
  code: VpnErrorCode | undefined,
  kind: VpnKind,
  platform: NodeJS.Platform | null,
  r: Remedies
): ToastAction | undefined {
  switch (code) {
    // Not "go and unlock the vault, then come back": `start` asks for the
    // unlock and retries by itself, so this button finishes the job the user
    // originally pressed.
    case 'vault-locked':
      return { label: tr('ui.unlockVault.label'), run: r.start }
    // frp is always the user's install, and OpenVPN is on Windows: there the
    // answer is the download. WireGuard always ships inside OpsMaxx, and
    // OpenVPN does on macOS and Linux — so a missing engine there is a damaged
    // install, and offering a download page would send the reader off to
    // install something they already have. An frpc that is present but too
    // old (`binary-outdated`) gets the same button: a newer one is its fix.
    case 'binary-missing':
    case 'binary-outdated':
      return (
        installAction(kind, platform) ??
        // A damaged install is not unfixable, which is what "no button at all"
        // used to imply. Reinstalling is the actual repair — the same one
        // `binary-untrusted` has always advised — so it is offered rather than
        // left for the user to work out from a build-script name under Details.
        (engineForKindIsBundled(kind, platform)
          ? { label: tr('vpn.profiles.reinstallOpsmaxx'), run: () => openExternal(OPSMAXX_DOWNLOAD) }
          : undefined)
      )
    case 'exposure-unacknowledged':
      return { label: tr('vpn.profiles.openProfile'), run: () => r.profile('proxies') }
    case 'config-invalid':
    case 'config-rejected':
    case 'dns-failure':
    case 'handshake-timeout':
    case 'interface-conflict':
    case 'port-in-use':
    case 'proxy-required':
    case 'server-rejected':
      return { label: tr('vpn.profiles.openProfile'), run: () => r.profile() }
    // Credentials are never in the profile — they are in the vault, handed to
    // the engine over its management socket — so the profile form is the wrong
    // room to send someone whose password was rejected.
    case 'auth-failed':
      return { label: tr('vpn.profiles.openVault'), run: r.vault }
    case 'elevation-declined':
    case 'permission-denied':
      return { label: tr('vpn.profiles.tryAgain'), run: r.start }
    case 'crash-loop':
    case 'internal':
    case 'tls-handshake-failed':
      return { label: tr('vpn.profiles.showLog'), run: r.log }
    default:
      return undefined
  }
}

/** True when the status stream has already toasted this failure.
 *
 *  The subscription below toasts every error a status carries, and start/stop
 *  used to toast the returned error as well — so a single refused start said
 *  the same sentence twice. The stream is the one that always fires, so it
 *  keeps the message and the call sites only speak when it did not. */
function errorSpoken(id: string): boolean {
  return useApp.getState().vpnStatuses[id]?.state === 'error'
}

// `.tab .title` in global.css is these same three lines. `.list-row .r-title`
// never got them, and neither did the wrapper's min-width, so a long endpoint
// in the subtitle pushed Start off the right edge of the row.
const ELLIPSIS: React.CSSProperties = {
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap'
}

/** Everything a profile list needs, minus the words around it. */
export interface VpnProfiles {
  /** One profile as a row: status, controls and whatever is blocking it. */
  row: (profile: VpnProfile) => React.JSX.Element
  /** Every dialog the rows can open. Render it once, anywhere in the view. */
  dialogs: React.JSX.Element
  /** Open the importer for a kind of config file. */
  // ImportableVpnKind: the import flow reads a configuration FILE, and
  // Tailscale has none. Typed here so a future caller is refused at compile
  // time rather than at the parser.
  importProfile: (kind: ImportableVpnKind) => void
  /** Open the profile form — on a stored profile, or on a fresh blank one. */
  editProfile: (profile: VpnProfile) => void
}

/**
 * The machinery behind a list of VPN profiles: status, start/stop, failure
 * reporting, and the dialogs all of that opens.
 *
 * VPN and frp are two destinations in the UI but one subsystem underneath —
 * same IPC surface, same vault interaction, same failure vocabulary — so the
 * behaviour lives here once and `VpnManager` and `FrpManager` only decide which
 * profiles to show and what to call them. Duplicating any of it would mean two
 * places to fix the next time a start can fail in a new way.
 */
export function useVpnProfiles(): VpnProfiles {
  const t = useT()
  const profiles = useWorkspaceVpns()
  const vpnStatuses = useApp((s) => s.vpnStatuses)
  const setVpnStatus = useApp((s) => s.setVpnStatus)
  const removeVpnProfile = useApp((s) => s.removeVpnProfile)
  const setActivity = useApp((s) => s.setActivity)

  const [busy, setBusy] = useState<Record<string, boolean>>({})
  const [expanded, setExpanded] = useState<string | null>(null)
  // ImportableVpnKind, not VpnKind: Tailscale has no configuration file, so the
  // compiler refuses to route it here rather than the user reaching a parser
  // whose only possible answer is "that file was wrong".
  const [importing, setImporting] = useState<ImportableVpnKind | null>(null)
  // Carries where to stand as well as what to edit: a failure that knows the
  // port is taken can open the form on the port.
  const [editing, setEditing] = useState<{ profile: VpnProfile; focus?: VpnFormFocus } | null>(null)
  const [logsFor, setLogsFor] = useState<VpnProfile | null>(null)
  const [confirmStop, setConfirmStop] = useState<{
    profile: VpnProfile
    dependents: VpnDependent[]
  } | null>(null)
  const [confirmDelete, setConfirmDelete] = useState<{
    profile: VpnProfile
    dependents: VpnDependent[]
    attached: { id: string; kind: VpnDependent['kind']; name: string }[]
  } | null>(null)
  // Keyed by `probeKey`: the kind, or the profile for one with its own path.
  const [engines, setEngines] = useState<Record<string, VpnEngineInfo>>({})
  // Feeds `engineForKindIsUserSupplied`, which decides whether a missing engine is the
  // user's to install or a damaged install of ours. Null until the round trip
  // lands, and that shared helper treats null as "not the user's".
  const [platform, setPlatform] = useState<NodeJS.Platform | null>(null)
  useEffect(() => {
    let live = true
    void window.opsmaxx?.platform().then((p) => {
      if (live) setPlatform(p)
    })
    return () => {
      live = false
    }
  }, [])

  // `start` reports its failures through `report`, and several of `report`'s
  // buttons start. They genuinely refer to each other, so one of the two is
  // read through a ref — which is also what lets the status subscription below
  // stay keyed on the profile ids alone.
  const reportRef = useRef<(id: string, error: string, code?: VpnErrorCode) => void>(() => {})

  // Starts the user pulled the plug on. A cancelled start still resolves with a
  // failure, and reporting that as one is how cancelling would earn a red toast
  // on top of the one the Cancel button already produced.
  const cancelledStarts = useRef<Set<string>>(new Set())

  // Subscribe to status for every profile in the workspace — including the ones
  // the visible tab is not listing. The sidebar shows a health dot for all
  // three sections at once, so narrowing this to the current tab's profiles is
  // exactly how the other two would go stale the moment you switched.
  //
  // Keyed on the ids rather than the profile objects, for the same reason
  // TunnelManager.tsx:36-51 is: a status arrives up to once a second per
  // profile, and depending on the list itself would tear down and rebuild every
  // subscription on each one. The name is resolved when an error actually
  // fires, which keeps renames out of this dependency too.
  const vpnIds = profiles.map((p) => p.id).join(',')
  useEffect(() => {
    const ids = vpnIds ? vpnIds.split(',') : []
    if (!bridgeHas(window.opsmaxx?.vpn as Record<string, unknown> | undefined, 'onStatus')) return
    const offs = ids.map((id) =>
      window.opsmaxx?.vpn.onStatus(id, (s) => {
        setVpnStatus(id, s)
        if (s.state === 'error' && s.error) reportRef.current(id, s.error, s.errorCode)
      })
    )
    return () => offs.forEach((off) => off?.())
  }, [vpnIds, setVpnStatus])

  // Reconcile with what is actually running. This view unmounts whenever the
  // user switches activity, and a tunnel started before that is still up.
  useEffect(() => {
    if (!bridgeHas(window.opsmaxx?.vpn as Record<string, unknown> | undefined, 'list')) return
    void window.opsmaxx?.vpn.list().then((list) => {
      if (!list) return
      list.forEach((s) => setVpnStatus(s.id, s))
    })
  }, [setVpnStatus])

  // Probe once per kind actually in use, and once per profile that names its
  // own engine path. A missing OpenVPN binary is the kind of thing that should
  // be visible before Start is pressed, not after — and a profile pointed at
  // a copy of its own must be judged by that copy: frp on Windows searches
  // nowhere, so a kind-wide probe would keep Start disabled forever after the
  // user had set a perfectly good path.
  //
  // The path is part of the key, so editing it re-probes; focus re-probes too,
  // so installing frpc in a terminal enables Start when the user comes back.
  const probes = useMemo(
    () =>
      [...new Set(profiles.map((p) => `${probeKey(p)}\u0000${p.spec.kind}\u0000${ownPath(p) ?? ''}`))].join(
        '\u0001'
      ),
    [profiles]
  )
  const [focusTick, setFocusTick] = useState(0)
  useEffect(() => {
    const onFocus = (): void => setFocusTick((n) => n + 1)
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [])
  useEffect(() => {
    if (!probes) return
    if (!bridgeHas(window.opsmaxx?.vpn as Record<string, unknown> | undefined, 'probe')) return
    let live = true
    for (const entry of probes.split('\u0001')) {
      const [key, kind, path] = entry.split('\u0000') as [string, VpnKind, string]
      // Main reads the profile from its own store rather than taking a path
      // from here, so an edit has to have been written before it is asked.
      const ready = path ? Promise.resolve().then(flushSave).catch(() => undefined) : Promise.resolve()
      void ready
        .then(() => window.opsmaxx?.vpn.probe(kind, path ? key : undefined))
        .then((info) => {
          if (live && info) setEngines((e) => ({ ...e, [key]: info }))
        })
    }
    return () => {
      live = false
    }
  }, [probes, focusTick])

  const start = useCallback(async (p: VpnProfile): Promise<void> => {
    setBusy((b) => ({ ...b, [p.id]: true }))
    // docs/VPN.md promises that starting against a locked vault asks to unlock
    // it. The vault reports that as a code on a *resolved* result rather than as
    // a rejection, which withVaultUnlock now recognises too — so this is the
    // same one-shot prompt-and-retry every other surface in the app gets, from
    // one definition of what "locked" looks like. Declining hands back the
    // failed result rather than throwing, which is what the tail below expects.
    //
    // withVaultUnlock rethrows anything that is not a lock error, and the IPC
    // itself can reject. Without the finally, setBusy(false) was skipped: the
    // row kept its spinner forever, and because status.state was never
    // 'starting' the Cancel button was not offered either — leaving a profile
    // that could be neither started nor stopped until the component unmounted.
    let r: VpnStartResult | undefined
    try {
      r = await withVaultUnlock(tr('vpn.profiles.unlockReason', { name: p.name }), () =>
        Promise.resolve(window.opsmaxx?.vpn.start(p.id))
      )
    } catch (err) {
      // Same suppression the resolved-failure tail below applies: Cancel and
      // the status stream have each already said what happened.
      const wasCancelled = cancelledStarts.current.delete(p.id)
      if (!wasCancelled && !errorSpoken(p.id)) {
        reportRef.current(p.id, err instanceof Error ? err.message : String(err))
      }
      return
    } finally {
      setBusy((b) => ({ ...b, [p.id]: false }))
    }
    const cancelled = cancelledStarts.current.delete(p.id)
    if (r?.ok) {
      const first = r.listeners?.[0]
      toast(
        first
          ? tr('vpn.profiles.upListening', {
              name: p.name,
              address: `${first.bindHost}:${first.bindPort}`
            })
          : tr('vpn.profiles.up', { name: p.name }),
        'ok'
      )
      return
    }
    // Cancel has already said what happened, and so has the status stream when
    // it carried the error. Either way this failure is spoken for.
    if (cancelled || errorSpoken(p.id)) return
    reportRef.current(p.id, r?.error ?? tr('vpn.profiles.startFailed'), r?.errorCode)
  }, [])

  // The single place a VPN failure becomes something on screen — the status
  // stream, start and stop all come through here, so one failure cannot get two
  // different phrasings depending on which of them noticed it first. One line
  // and one button: the rest of what main said stays under the row, behind
  // Details, and in the log.
  const report = (id: string, error: string, code?: VpnErrorCode): void => {
    const p = useApp.getState().vpns.find((v) => v.id === id)
    const action = p
      ? remedyFor(code, p.spec.kind, platform, {
          profile: (focus) => setEditing({ profile: p, focus }),
          log: () => setLogsFor(p),
          start: () => void start(p),
          vault: () => setActivity('vault')
        })
      : undefined
    toast(
      tr('vpn.profiles.errorToast', {
        name: p?.name ?? tr('vpn.profiles.unnamed'),
        message: headline(error, code)
      }),
      'error',
      action
    )
  }
  // After each commit, not during render. A layout effect, so it is in place
  // before the status subscription above first runs.
  useLayoutEffect(() => {
    reportRef.current = report
  })

  const stop = useCallback(async (p: VpnProfile, cancelling = false): Promise<void> => {
    setBusy((b) => ({ ...b, [p.id]: true }))
    // Same reason as start: a rejected stop used to strand the row on its
    // spinner with no way back.
    let r: VpnResult | undefined
    try {
      r = await window.opsmaxx?.vpn.stop(p.id)
    } catch (err) {
      if (!errorSpoken(p.id)) {
        reportRef.current(p.id, err instanceof Error ? err.message : String(err))
      }
      return
    } finally {
      setBusy((b) => ({ ...b, [p.id]: false }))
    }
    if (r?.ok) {
      toast(
        tr(cancelling ? 'vpn.profiles.cancelled' : 'vpn.profiles.stopped', { name: p.name })
      )
      return
    }
    // An engine that refuses to die used to produce a red dot, an error toast
    // and "X stopped", all at once, because the old preload signature threw the
    // result away. It reports one now, so this can say what actually happened.
    if (errorSpoken(p.id)) return
    reportRef.current(
      p.id,
      r?.error ?? tr(cancelling ? 'vpn.profiles.cancelFailed' : 'vpn.profiles.stopFailed'),
      r?.errorCode
    )
  }, [])

  // A start can sit in TLS negotiation, an elevation prompt or an OTP
  // round-trip for the better part of a minute. vpnStop already serialises
  // against an in-flight start, so the way out is the control that is already
  // there rather than a disabled spinner and the Force Quit menu.
  const cancel = useCallback(
    async (p: VpnProfile): Promise<void> => {
      cancelledStarts.current.add(p.id)
      await stop(p, true)
    },
    [stop]
  )

  const requestStop = useCallback(
    async (p: VpnProfile) => {
      // Ask before pulling the transport out from under anything riding on it.
      // A stored definition can be restarted; a live session cannot, which is
      // what makes this destructive rather than merely inconvenient.
      const ns = window.opsmaxx?.vpn as Record<string, unknown> | undefined
      const deps = bridgeHas(ns, 'dependents') ? await window.opsmaxx?.vpn.dependents(p.id) : []
      const live = (deps ?? []).filter((d) => d.live)
      if (live.length > 0) {
        setConfirmStop({ profile: p, dependents: live })
        return
      }
      await stop(p)
    },
    [stop]
  )

  const toggle = useCallback(
    async (p: VpnProfile) => {
      const state = vpnStatuses[p.id]?.state
      if (state && isVpnRunning(state)) {
        await requestStop(p)
        return
      }
      await start(p)
    },
    [vpnStatuses, requestStop, start]
  )

  // Deleting a profile deletes its key material from the vault, closes whatever
  // is riding on it and rewrites every saved connection that named it. All
  // three used to happen on one click of a trash icon, and the only account of
  // any of it was a toast after the fact. Everything the dialog needs is
  // gathered before the delete, because the same store action detaches them.
  const requestRemove = useCallback(async (p: VpnProfile): Promise<void> => {
    const ns = window.opsmaxx?.vpn as Record<string, unknown> | undefined
    const deps = bridgeHas(ns, 'dependents') ? await window.opsmaxx?.vpn.dependents(p.id) : []
    const st = useApp.getState()
    const attached = [
      ...st.servers
        .filter((sv) => sv.vpnProfileId === p.id)
        .map((sv) => ({ id: sv.id, kind: 'server' as const, name: sv.name })),
      ...st.databases
        .filter((d) => d.vpnProfileId === p.id)
        .map((d) => ({ id: d.id, kind: 'database' as const, name: d.name }))
    ]
    setConfirmDelete({ profile: p, dependents: (deps ?? []).filter((d) => d.live), attached })
  }, [])

  const remove = useCallback(
    async (p: VpnProfile): Promise<void> => {
      // The stop result was discarded, and it does report {ok: false} when the
      // engine will not die. Deleting anyway dropped the profile, its status and
      // its vault key material while the tunnel kept its routes — under a
      // "deleted" toast, with nothing left on screen able to stop it. So a
      // failed stop cancels the delete instead: the profile is still there, and
      // so is the Stop button.
      let r: VpnResult | undefined
      try {
        r = await window.opsmaxx?.vpn.stop(p.id)
      } catch (err) {
        r = { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
      if (r && !r.ok) {
        reportRef.current(
          p.id,
          r.error ?? tr('vpn.profiles.notDeleted', { name: p.name }),
          r.errorCode
        )
        return
      }
      removeVpnProfile(p.id)
      toast(tr('vpn.profiles.deleted', { name: p.name }))
    },
    [removeVpnProfile]
  )

  const row = (p: VpnProfile): React.JSX.Element => {
    const status = vpnStatuses[p.id]
    const health = vpnHealth(status)
    const running = !!status && isVpnRunning(status.state)
    const ungated = ungatedProxies(p)
    const engine = engines[probeKey(p)]
    const open = expanded === p.id
    const gated = !running && ungated.length > 0
    const engineMissing = engine?.available === false
    const install = engineMissing ? installAction(p.spec.kind, platform) : undefined
    // main explains where it looked, what to install and why it will not look
    // anywhere else. All true, none of it needed before the user has decided
    // what to do — so the row shows the first sentence and the buttons, and
    // keeps the rest one click away.
    const engineProblem = engineForKindIsBundled(p.spec.kind, platform)
      ? bundledEngineMissing(KIND_LABEL[p.spec.kind])
      : headline(
          engine?.reason ?? t('vpn.profiles.notAvailable', { label: KIND_LABEL[p.spec.kind] })
        )
    const sub = subtitle(p)
    // Mid-start, and slow enough to be worth escaping from.
    const cancellable =
      !!busy[p.id] && (status?.state === 'starting' || status?.state === 'authenticating')

    return (
      <div key={p.id} className="col" style={{ gap: 0 }}>
        <div className="list-row">
          <HealthDot health={health} />
          <button
            className="row"
            // The card behind this row is the reason to look at the pane at
            // all, and it used to be a bare cursor:pointer div — no chevron, no
            // hover, no way to reach it from the keyboard.
            style={{ gap: 8, minWidth: 0, flex: '0 1 auto', textAlign: 'left' }}
            aria-expanded={open}
            title={open ? t('vpn.profiles.hideDetails') : t('vpn.profiles.showDetails')}
            onClick={() => setExpanded(open ? null : p.id)}
          >
            <ChevronRight
              size={14}
              className={clsx('chev', open && 'open')}
              style={{
                flex: 'none',
                color: 'var(--text-faint)',
                transition: 'transform .12s',
                transform: open ? 'rotate(90deg)' : undefined
              }}
            />
            <div style={{ minWidth: 0 }}>
              <div className="r-title" style={ELLIPSIS} title={p.name}>
                {p.name}
              </div>
              <div className="r-sub" style={ELLIPSIS} title={sub}>
                {sub}
              </div>
              {/* The reason, on the row that shows the state.
                  A badge reading "Error" with the cause one expand away is a
                  state the user cannot act on: it names a problem and withholds
                  the only part that would let them fix it. The card behind the
                  chevron has carried `status.error` all along, which is exactly
                  the wrong place for it -- nobody expands a row to find out why
                  something they can already see is broken. */}
              {status?.error && !running && (
                <div
                  className="r-sub warn selectable"
                  style={ELLIPSIS}
                  title={
                    status.errorCode
                      ? `${status.error} (${status.errorCode})`
                      : status.error
                  }
                >
                  {status.error}
                </div>
              )}
              {/* And the URL, on the row, for the same reason in reverse: it is
                  the entire point of an ngrok or frp profile, it is assigned
                  fresh on every run, and it existed only inside the expanded
                  card. */}
              {running && publicUrls(status).length > 0 && (
                <div className="r-sub mono selectable" style={ELLIPSIS}>
                  {publicUrls(status).join('  ')}
                </div>
              )}
            </div>
          </button>
          <span className="spacer" />
          <div className="r-stat mono" style={{ alignItems: 'center' }}>
            {p.spec.kind === 'wireguard' && running && (
              <span>{handshakeLabel(status?.stats?.lastHandshakeSec)}</span>
            )}
            {running && status?.stats && (
              <span>
                ↓ {bytes(status.stats.rxBytes)} ↑ {bytes(status.stats.txBytes)}
              </span>
            )}
          </div>
          <HealthChip health={health} />
          <button
            className={clsx('btn sm', running || cancellable ? 'danger' : 'primary')}
            disabled={(busy[p.id] && !cancellable) || gated || (!running && engineMissing)}
            title={
              cancellable
                ? t('vpn.profiles.cancelTitle')
                : gated
                  ? t('vpn.profiles.gatedTitle')
                  : engineMissing
                    ? engineProblem
                    : undefined
            }
            onClick={() => void (cancellable ? cancel(p) : toggle(p))}
          >
            {busy[p.id] ? <Loader2 size={13} className="spin" /> : <Power size={13} />}
            {cancellable
              ? t('common.cancel')
              : running
                ? t('vpn.profiles.stop')
                : t('vpn.profiles.start')}
          </button>
          <button
            className="icon-btn sm"
            title={t('vpn.profiles.editProfile')}
            onClick={() => setEditing({ profile: p })}
          >
            <Pencil size={14} />
          </button>
          <button className="icon-btn sm" title={t('vpn.profiles.showLog')} onClick={() => setLogsFor(p)}>
            <ScrollText size={14} />
          </button>
          <button
            className="icon-btn sm"
            title={t('vpn.profiles.deleteProfile')}
            onClick={() => void requestRemove(p)}
          >
            <Trash2 size={14} />
          </button>
        </div>

        {engineMissing && (
          <div className="col" style={{ gap: 6, padding: '6px 16px' }}>
            <div className="row" style={{ gap: 6, color: 'var(--danger)', fontSize: 11 }}>
              <AlertTriangle size={12} style={{ flexShrink: 0 }} />
              <span className="grow">{engineProblem}</span>
              {/* See `USER_ENGINE`: "Set the path" for every kind listed there,
                  "Install …" only where the engine is the user's to get. */}
              {USER_ENGINE[p.spec.kind] && (
                <>
                  {install && (
                    <button className="btn sm primary" onClick={install.run}>
                      {install.label}
                    </button>
                  )}
                  <button
                    className="btn sm"
                    onClick={() => setEditing({ profile: p, focus: 'binaryPath' })}
                  >
                    {t('vpn.profiles.setPath')}
                  </button>
                </>
              )}
              {/* The engine came with the app, so the repair is getting the app
                  again. A WireGuard user whose sidecar was quarantined had a
                  disabled Start, a build-script name and no control at all. */}
              {engineForKindIsBundled(p.spec.kind, platform) && (
                <button className="btn sm primary" onClick={() => openExternal(OPSMAXX_DOWNLOAD)}>
                  {t('vpn.profiles.reinstallOpsmaxx')}
                </button>
              )}
            </div>
            {engine?.reason && engine.reason !== engineProblem && (
              <details className="disclosure">
                <summary className="disclosure-head">{t('vpn.profiles.details')}</summary>
                <div className="disclosure-body">
                  <span className="faint" style={{ fontSize: 11 }}>
                    {engine.reason}
                  </span>
                </div>
              </details>
            )}
          </div>
        )}

        {/* ANOTHER CLIENT ALREADY HAS A TUNNEL UP.
            Outside the engine-missing block deliberately: this matters most
            when the engine IS available, because that is when Start is
            enabled and the collision actually happens — two clients fighting
            over the same TUN device and the default route. main computes
            these on every resolve and nothing rendered them, so they were
            being worked out and thrown away. */}
        {!engineMissing && (engine?.advisories?.length ?? 0) > 0 && (
          <div className="vpn-advisory">
            <AlertTriangle size={13} className="faint" style={{ flexShrink: 0 }} />
            <span className="faint">{engine?.advisories?.join(' ')}</span>
          </div>
        )}

        {gated && (
          // Naming the proxies is the point. "Acknowledge exposure to continue"
          // just sends the user hunting for the checkbox they missed — and so,
          // very nearly, did the sentence that used to describe the journey to
          // it instead of offering the button.
          <div
            className="row"
            style={{ gap: 6, padding: '6px 16px', color: 'var(--warn)', fontSize: 11 }}
          >
            <AlertTriangle size={12} style={{ flexShrink: 0 }} />
            <span className="grow">
              {t(ungated.length === 1 ? 'vpn.profiles.gatedOne' : 'vpn.profiles.gatedMany', {
                names: ungated.map((x) => x.name).join(', ')
              })}
            </span>
            <button
              className="btn sm primary"
              onClick={() => setEditing({ profile: p, focus: 'proxies' })}
            >
              {ungated.length === 1 ? t('vpn.profiles.confirmIt') : t('vpn.profiles.confirmThem')}
            </button>
          </div>
        )}

        {open && (
          <div style={{ padding: '8px 0 0' }}>
            <VpnStatusCard profile={p} status={status} />
          </div>
        )}
      </div>
    )
  }

  const dialogs = (
    <>
      {importing && <VpnImportModal kind={importing} onClose={() => setImporting(null)} />}
      {/* ngrok edits its own form. VpnProfileForm branches on kind and has no
          ngrok branch, so routing an ngrok profile there showed a form with none
          of its fields — and an authtoken with no way to rotate it. */}
      {editing && editing.profile.spec.kind === 'ngrok' && (
        <NgrokSetup
          existing={editing.profile as VpnProfile & { spec: NgrokSpec }}
          onClose={() => setEditing(null)}
          onDone={() => setEditing(null)}
        />
      )}
      {editing && editing.profile.spec.kind !== 'ngrok' && (
        <VpnProfileForm
          profile={editing.profile}
          focus={editing.focus}
          onClose={() => setEditing(null)}
        />
      )}
      {logsFor && (
        <VpnLogDrawer
          profileId={logsFor.id}
          profileName={logsFor.name}
          onClose={() => setLogsFor(null)}
        />
      )}
      {confirmStop && (
        <Modal
          title={t('vpn.profiles.stopTitle')}
          subtitle={confirmStop.profile.name}
          onClose={() => setConfirmStop(null)}
        >
          <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div className="row" style={{ gap: 8, color: 'var(--warn)' }}>
              <AlertTriangle size={16} />
              <span style={{ fontSize: 13 }}>
                {t('vpn.profiles.sessionsUsing', { count: confirmStop.dependents.length })}
              </span>
            </div>
            <div className="col" style={{ gap: 2 }}>
              {confirmStop.dependents.map((d) => (
                <span key={`${d.kind}-${d.id}`} className="muted" style={{ fontSize: 12 }}>
                  {d.name} <span className="faint">({t(DEPENDENT_KIND[d.kind])})</span>
                </span>
              ))}
            </div>
            <span className="faint" style={{ fontSize: 11 }}>
              {t('vpn.profiles.stopNote')}
            </span>
            <div className="row" style={{ gap: 8 }}>
              <span className="grow" />
              <button className="btn sm" onClick={() => setConfirmStop(null)}>
                {t('vpn.profiles.keepRunning')}
              </button>
              <button
                className="btn danger outline sm"
                onClick={() => {
                  const p = confirmStop.profile
                  setConfirmStop(null)
                  void stop(p)
                }}
              >
                {t('vpn.profiles.stopAnyway')}
              </button>
            </div>
          </div>
        </Modal>
      )}
      {confirmDelete && (
        <Modal
          title={t('vpn.profiles.deleteTitle')}
          subtitle={confirmDelete.profile.name}
          onClose={() => setConfirmDelete(null)}
        >
          <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div className="row" style={{ gap: 8, color: 'var(--danger)' }}>
              <AlertTriangle size={16} />
              <span style={{ fontSize: 13 }}>
                {t(vaultLoss(confirmDelete.profile), { name: confirmDelete.profile.name })}
              </span>
            </div>

            {confirmDelete.dependents.length > 0 && (
              <div className="col" style={{ gap: 2 }}>
                <span className="field-label">
                  {t('vpn.profiles.liveSessions', { count: confirmDelete.dependents.length })}
                </span>
                {confirmDelete.dependents.map((d) => (
                  <span key={`${d.kind}-${d.id}`} className="muted" style={{ fontSize: 12 }}>
                    {d.name} <span className="faint">({t(DEPENDENT_KIND[d.kind])})</span>
                  </span>
                ))}
              </div>
            )}

            {confirmDelete.attached.length > 0 && (
              // Rewriting a saved connection on the user's behalf is the right
              // thing to do here; doing it silently is not, and afterwards is
              // too late to object.
              <div className="col" style={{ gap: 2 }}>
                <span className="field-label">
                  {t('vpn.profiles.attached', { count: confirmDelete.attached.length })}
                </span>
                {confirmDelete.attached.map((a) => (
                  <span key={`${a.kind}-${a.id}`} className="muted" style={{ fontSize: 12 }}>
                    {a.name} <span className="faint">({t(DEPENDENT_KIND[a.kind])})</span>
                  </span>
                ))}
              </div>
            )}

            <span className="faint" style={{ fontSize: 11 }}>
              {t('vpn.profiles.deleteNote')}
            </span>
            <div className="row" style={{ gap: 8 }}>
              <span className="grow" />
              <button className="btn sm" onClick={() => setConfirmDelete(null)}>
                {t('vpn.profiles.keepIt')}
              </button>
              <button
                className="btn danger outline sm"
                onClick={() => {
                  const p = confirmDelete.profile
                  setConfirmDelete(null)
                  void remove(p)
                }}
              >
                <Trash2 size={14} /> {t('vpn.profiles.deleteConfirm')}
              </button>
            </div>
          </div>
        </Modal>
      )}
    </>
  )

  return {
    row,
    dialogs,
    importProfile: setImporting,
    editProfile: (profile) => setEditing({ profile })
  }
}
