import { useEffect, useState } from 'react'
import { useApp } from './store/app'
import { RevokedScreen } from './components/addy/RevokedScreen'
import { AgentApprovalWatcher } from './components/sshAgent/AgentApprovalWatcher'
import { ConflictChooser } from './components/addy/ConflictChooser'
import type { AddyRevocation } from '../../preload'
import { startBackupRunWatch } from './store/backupRuns'
import { startAddyLinkWatch } from './store/addy'
import { clsx } from './lib/format'
import { deferredView } from './lib/deferredView'
import { initPersistence } from './store/persist'
import { applyLanguage } from './lib/i18n'
import { startVaultLockWatch } from './store/vault'
import { useHotkeys } from './hooks/useHotkeys'
import { TitleBar } from './components/layout/TitleBar'
import { ActivityBar } from './components/layout/ActivityBar'
import { Sidebar } from './components/layout/Sidebar'
import { StatusBar } from './components/layout/StatusBar'
import { WorkspacePanel } from './components/panel/WorkspacePanel'
import { AddDatabaseModal } from './components/databases/AddDatabaseModal'
import { ApprovalWatcher } from './components/ai/ApprovalWatcher'
import { AgentConfigWatcher } from './components/ai/AgentConfigWatcher'
import { FleetWatcher } from './components/monitor/FleetWatcher'
import { VaultUnlockModal } from './components/vault/VaultUnlockModal'
import { VaultWaitingPrompt } from './components/vault/VaultWaitingPrompt'
import { OnboardingTour } from './components/onboarding/OnboardingTour'
import { SetupCard } from './components/onboarding/SetupCard'
import { FeatureTipCard } from './components/onboarding/FeatureTipCard'
import { CliPairingBanner } from './components/ai/CliPairingBanner'
import { CommandPalette } from './components/palette/CommandPalette'
import { AddServerModal } from './components/connections/AddServerModal'
import { RouteEditor } from './components/connections/RouteEditor'
import { SshConfigImport } from './components/connections/SshConfigImport'
import { ReportBugModal } from './components/common/ReportBugModal'
import { SshPrompt } from './components/connections/SshPrompt'
import { VpnPromptModal } from './components/vpn/VpnPromptModal'
import { WorkspaceManager } from './components/workspace/WorkspaceManager'
import { WorkspaceUnlock } from './components/workspace/WorkspaceUnlock'
import { Toasts } from './components/common/Toasts'

const monitorView = deferredView(() =>
  import('./components/monitor/FleetMonitor').then((m) => m.FleetMonitor)
)
const databasesView = deferredView(() =>
  import('./components/databases/DatabaseView').then((m) => m.DatabaseWorkspace)
)
const tunnelsView = deferredView(() =>
  import('./components/tunnels/TunnelsView').then((m) => m.TunnelsView)
)
const httpView = deferredView(() =>
  import('./components/http/HttpWorkbench').then((m) => m.HttpWorkbench)
)
const vaultView = deferredView(() =>
  import('./components/vault/VaultView').then((m) => m.VaultView)
)
const aiView = deferredView(() => import('./components/ai/AiPanel').then((m) => m.AiPanel))
const settingsView = deferredView(() =>
  import('./components/settings/Settings').then((m) => m.Settings)
)
const FleetMonitor = monitorView.View
const DatabaseWorkspace = databasesView.View
const TunnelsView = tunnelsView.View
const HttpWorkbench = httpView.View
const VaultView = vaultView.View
const AiPanel = aiView.View
const Settings = settingsView.View
const DEFERRED_VIEWS = [monitorView, databasesView, tunnelsView, httpView, vaultView, aiView, settingsView]

// The connections panel stays mounted whatever the active view is: unmounting
// it would tear down every live terminal, so switching to Databases and back
// would drop running processes. Other views are cheap and mount on demand.
//
// The HTTP client is the second exception, for the same reason wearing a
// different hat. Drafts survive in store/http, but an open WebSocket, a request
// in flight, the editors' undo history and caret, and a scrolled response do
// not: they belong to the mounted workbench, and unmounting on the way to
// Terminals and back would throw them away.
function MainArea(): React.JSX.Element {
  const activity = useApp((s) => s.activity)
  const onConnections = activity === 'connections'
  const onHttp = activity === 'http'
  // Not mounted until first visited: the HTTP client is one of the largest
  // things in the renderer, and someone who never opens it should not pay to
  // build it.
  // State, not a ref: it decides what renders, and a ref React cannot see change.
  const [httpVisited, setHttpVisited] = useState(onHttp)
  if (onHttp && !httpVisited) setHttpVisited(true)
  // The monitor tree is the third exception, and it earns it the most.
  //
  // It is not one screen. Docker, Kubernetes, CI/CD and local processes are
  // separate activity-bar destinations whose panels are all mounted inside it
  // — see PROMOTED_MODULE_IDS — so unmounting on the way to a terminal threw
  // away every one of them at once. Reported as Docker and Kubernetes losing
  // the host that had just been read: the container list came back empty and
  // Refresh was the only way to get it back.
  //
  // Losing a read was the visible half. A log tail stops its remote command on
  // unmount and a broadcast holds a live fan-out in component state, and
  // FleetMonitor's own comment already says that a split which unmounted
  // either would kill a tail or strand a run — it just said it about the rail
  // split, which is one level below where the unmounting was happening.
  //
  // Mounted on first visit, like the HTTP client, not at startup: someone who
  // never opens the monitor should not build it. The estate polling is not
  // what this keeps alive — that lives in FleetWatcher at the app root and has
  // always run whatever is on screen.
  const onMonitor = activity === 'monitor'
  const [monitorVisited, setMonitorVisited] = useState(onMonitor)
  if (onMonitor && !monitorVisited) setMonitorVisited(true)

  return (
    <>
      <div className={clsx('main-host', !onConnections && 'hidden')} aria-hidden={!onConnections}>
        <WorkspacePanel />
      </div>
      {monitorVisited && <FleetMonitor hidden={!onMonitor} />}
      {activity === 'databases' && <DatabaseWorkspace />}
      {/* One view, three tabs: SSH tunnels, VPN and frp reverse proxies. They
          are all "make a remote thing reachable from here", and splitting them
          across two activity icons would only make the user guess which one
          holds the thing they set up yesterday — so TunnelsView keeps them
          behind a single icon and switches between them in place. */}
      {activity === 'tunnels' && <TunnelsView />}
      {httpVisited && (
        <div className={clsx('main-host', !onHttp && 'hidden')} aria-hidden={!onHttp}>
          <HttpWorkbench />
        </div>
      )}
      {activity === 'vault' && <VaultView />}
      {activity === 'ai' && <AiPanel />}
      {activity === 'settings' && <Settings />}
    </>
  )
}

export default function App(): React.JSX.Element {
  useHotkeys()
  /**
   * Resolved before anything else renders.
   *
   * `undefined` means "not asked yet" and is deliberately distinct from `null`,
   * which means "asked, and this device is fine". Rendering the app while the
   * answer is unknown would show a sidebar full of server names for however
   * many milliseconds the IPC round trip takes, on precisely the machine that
   * is not supposed to see them again.
   */
  // No bridge at all (a build without one, or a test harness) is not a
  // revocation. Failing towards blocked here would brick every such build.
  const [revocation, setRevocation] = useState<AddyRevocation | null | undefined>(() =>
    window.opsmaxx?.addy ? undefined : null
  )
  useEffect(() => {
    const bridge = window.opsmaxx?.addy
    if (!bridge) return
    // And listen, because a device can be removed while this window is open:
    // main wipes it there and then, and without this the app carries on
    // looking normal over a deleted estate until somebody relaunches — which
    // for a machine left running on a desk is never.
    const stop = bridge.onRevoked?.((t) => setRevocation(t as never))

    void bridge.revocation().then(
      (r) => setRevocation(r?.cleared ? null : r),
      () => setRevocation(null)
    )
    return stop
  }, [])
  const theme = useApp((s) => s.theme)
  const modal = useApp((s) => s.modal)
  const paletteOpen = useApp((s) => s.paletteOpen)

  useEffect(() => {
    void initPersistence()
  }, [])

  // After the first paint, not before it: that is the whole point of keeping
  // them out of the startup bundle. See deferredView.
  useEffect(() => {
    // With a ceiling: restoring several terminals can keep the renderer busy
    // long enough that idle never comes before the first click.
    const id = requestIdleCallback(() => DEFERRED_VIEWS.forEach((v) => void v.preload()), {
      timeout: 2000
    })
    return () => cancelIdleCallback(id)
  }, [])

  // App level, not inside the Vault view. Whatever is on screen when the vault
  // secures or locks, the decrypted entries this renderer is holding have to
  // go — see startVaultLockWatch for what leaving them behind meant.
  useEffect(() => startVaultLockWatch(), [])
  // App level, not panel level: a six-hourly backup almost never lands while
  // somebody is looking at the Backup page, and a run nobody heard about leaves
  // the warning up. See startBackupRunWatch.
  useEffect(() => startBackupRunWatch(), [])
  // App level for the same reason: an `opsmaxx://` link can arrive whatever is
  // on screen, and the setup flow it fills may not be mounted. See
  // startAddyLinkWatch.
  useEffect(() => startAddyLinkWatch(), [])

  // The first frame's language came from main (bootLocale); this follows the
  // setting from then on, including the saved value arriving on load.
  const language = useApp((s) => s.settings.language)
  useEffect(() => {
    void applyLanguage(language)
  }, [language])

  // Density is a root attribute so it can tighten every surface from CSS
  // rather than threading a prop through every component.
  const compact = useApp((s) => s.settings.compactDensity)
  useEffect(() => {
    document.documentElement.toggleAttribute('data-compact', compact)
  }, [compact])

  useEffect(() => {
    const apply = (mode: string): void => {
      if (mode === 'opsmaxx' || mode === 'opsmaxx-light') {
        document.documentElement.setAttribute('data-theme', mode)
        return
      }
      const dark =
        mode === 'dark' ||
        (mode === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches)
      document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light')
    }
    apply(theme)
    // To the OS the OpsMaxx themes are plain dark and light: native menus,
    // scrollbars and the title bar follow `nativeTheme`, which only knows
    // dark, light and system.
    window.opsmaxx?.theme.set(
      theme === 'opsmaxx' ? 'dark' : theme === 'opsmaxx-light' ? 'light' : theme
    )
  }, [theme])

  // Nothing at all rather than a flash of the app. The window is already
  // showing the shell's background at this point, and this resolves in one IPC
  // round trip.
  if (revocation === undefined) return <div className="app" />

  if (revocation) {
    return (
      <RevokedScreen
        state={revocation}
        onClear={async () => {
          await window.opsmaxx?.addy.clearRevocation()
          setRevocation(null)
        }}
        onRetry={async () => {
          // Re-runs the deletion and takes back whatever it reports, so a
          // second failure shows its own reason rather than the first one's.
          const next = await window.opsmaxx?.addy.retryWipe?.()
          if (next) setRevocation(next as never)
        }}
      />
    )
  }

  return (
    <div className="app">
      <TitleBar />
      <div className="app-body">
        <ActivityBar />
        <Sidebar />
        <MainArea />
      </div>
      <StatusBar />

      {paletteOpen && <CommandPalette />}
      {modal === 'add-server' && <AddServerModal />}
      {modal === 'route-editor' && <RouteEditor />}
      {modal === 'workspaces' && <WorkspaceManager />}
      {modal === 'add-database' && <AddDatabaseModal />}
      {modal === 'import-ssh' && <SshConfigImport />}
      {modal === 'report-bug' && <ReportBugModal />}
      {/* Not a `modal` kind: the unlock prompt can appear over any view. */}
      <WorkspaceUnlock />
      {/* Can appear during any connection attempt, including SFTP and metrics. */}
      <SshPrompt />
      {/* Global, like SshPrompt: a VPN started from the Tunnels view can ask for
          an OTP long after the user has moved on to a terminal. */}
      <VpnPromptModal />
      {/* Surfaces an AI approval request no matter which tab is active. */}
      <ApprovalWatcher />
      {/* And an SSH agent signature request, for a stronger reason: the thing
          asking is almost never OpsMaxx. It is `git push` in a terminal, or
          ansible, or a script, so the user is looking at something else
          entirely. */}
      <AgentApprovalWatcher />
      {/* Two devices changed the same thing. Neither copy was thrown away and
          somebody has to choose, so it appears wherever they are. */}
      <ConflictChooser />
      <AgentConfigWatcher />
      <FleetWatcher />
      <VaultUnlockModal />
      {/* After FleetWatcher, and that order is load-bearing: this asks the
          sampler how many targets a shut vault is blocking, and FleetWatcher
          is what tells the sampler what to watch. Mount effects run in tree
          order, so the configure call is on its way before the question. */}
      <VaultWaitingPrompt />
      <SetupCard />
      <OnboardingTour />
      <FeatureTipCard />
      <CliPairingBanner />
      <Toasts />
    </div>
  )
}
