import { useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import { useApp, useWorkspaceServers } from '../../store/app'
import { dbConnectConfig } from '../../lib/dbConfig'
import { useFleet } from '../../store/fleet'
import { useFleetStatus } from '../../store/fleetStatus'
import { useVault } from '../../store/vault'
import {
  checkCertificateAlert,
  checkErrorRateAlert,
  checkResourceAlerts,
  checkStateAlert,
  checkUnitAlerts,
  checkVpnCertificateAlert,
  hydrateAlerts,
  noteAlertEvent
} from '../../store/alerts'
import { postureAlertReadings } from '../../../../shared/posture'
import { VPN_ALERT_READINGS } from '../../../../shared/vpn'
import {
  crashloopReading,
  crashloopSubject,
  type CrashPodMinimal,
  type CrashReadState
} from '../../../../shared/k8sCrashloop'
import { bridgeHas, bridgeOn } from '../../lib/bridge'
import { sshHopsFor } from '../../lib/ssh'
import type { FleetTarget } from '../../../../shared/fleet'
import type { Server } from '../../types'
import { sshTargetFor } from '../../lib/ssh'

// Mounted once at the app root, for the same reason ApprovalWatcher is: the
// thing it watches for does not wait until you are looking at the right tab.
//
// Sampling used to be owned by mounted ServerMonitorCards, so leaving the
// monitor stopped it and the estate's state was known only while somebody was
// watching. This component owns none of the sampling — main does — but it is
// what tells main WHICH servers to watch, and what receives the results.

// Servers are described here exactly as a terminal session describes them.
// Secrets are deliberately absent: main resolves them per sweep, so a target
// configured while the vault was locked starts working the moment it is
// unlocked, with no reconfigure.
function toTarget(s: Server): FleetTarget {
  return {
    serverId: s.id,
    serverName: s.name,
    cfg: {
      // SshConnectConfig is the terminal-connect shape, so it carries a
      // sessionId and a window size that a metrics exec has no use for. The
      // foreground metrics hook fills them in the same way; the values are
      // inert here, and inventing a narrower type for one caller would mean
      // metricsSample took two shapes.
      sessionId: `fleet-${s.id}`,
      cols: 80,
      rows: 24,
      serverId: s.id,
      host: s.host,
      port: s.port,
      username: s.username,
      auth: s.auth === 'password' || s.auth === 'agent' ? s.auth : 'key',
      hops: sshHopsFor(s)
    }
  }
}

export function FleetWatcher(): null {
  // Destinations that were alarming last time, so one that recovers can be
  // cleared. Nothing else knows which ids to clear.
  const knownBackupIds = useRef<Set<string>>(new Set())
  const servers = useWorkspaceServers()
  // Read through a ref inside the subscription. The handler is registered once
  // on purpose -- resubscribing on every server edit would drop events during
  // the gap -- but that means a plain closure over `servers` goes stale, and a
  // server added after mount would alert under its raw UUID instead of the
  // name its owner chose.
  const serversRef = useRef(servers)
  // The same trick, for the same reason: the subscription below is never torn
  // down, so a check renamed after mount would otherwise alert under whatever
  // name it had when this component mounted.
  const checks = useApp((s) => s.httpChecks)
  const checksRef = useRef(checks)
  // Refreshed on every commit, before any effect or event can read them. Not
  // in the render body: a render React throws away would leave them pointing
  // at a list that never reached the screen.
  useLayoutEffect(() => {
    serversRef.current = servers
    checksRef.current = checks
  })
  const enabled = useApp((s) => s.settings.fleetSamplingEnabled)
  const intervalMs = useApp((s) => s.settings.fleetSamplingIntervalMs)
  const dbSamplingEnabled = useApp((s) => s.settings.dbSizeSamplingEnabled)
  // The whole list, not the active workspace's. The sampler runs in main and
  // does not change what it is doing because somebody switched tabs — a size
  // series with a hole in it wherever the operator was looking elsewhere would
  // be worse than no series.
  const databases = useApp((s) => s.databases)
  const webhookEnabled = useApp((s) => s.settings.webhookAlertsEnabled)
  const webhookOnResolved = useApp((s) => s.settings.webhookNotifyOnResolved)
  const report = useFleet((s) => s.report)
  const reportError = useFleet((s) => s.reportError)
  const reportFacts = useFleet((s) => s.reportFacts)
  const reportFactsError = useFleet((s) => s.reportFactsError)

  // Demo servers have nothing to sample, and an offline one is a connection
  // attempt per sweep that will not succeed — main reports the failure rather
  // than hiding it, but there is no reason to generate it every interval.
  /**
   * What the sampler is asked to watch.
   *
   * `rdpOnly` is excluded, and it has to be: the sweep is an SSH exec, so a
   * machine that speaks only RDP would fail every sweep, be recorded
   * unreachable, and raise host-unreachable for a host that is perfectly
   * healthy and simply does not run sshd. A monitor that cries about a
   * working machine is worse than one that says nothing about it, and this is
   * the seam where "which halves are real" has to be honoured — the desktop
   * is reachable, the shell was never there to lose.
   */
  const targets = useMemo(
    () => servers.filter((s) => s.demo === false && s.rdpOnly !== true).map(toTarget),
    [servers]
  )

  // Read the durable alert log back before anything is allowed to speak.
  //
  // Everything the alert store remembers — the repeat window, the value last
  // announced, whether the endpoint is holding an alarm from us — used to live
  // only in renderer memory, so a disk that has been at 91% for a month
  // announced itself once per app launch forever. Until this resolves the store
  // updates its chips and says nothing out loud; see hydrateAlerts.
  //
  // Here rather than at module scope because this component is the one thing
  // mounted once at the app root that already owns the alerting path, and a
  // module-scope IPC call would fire in every test that imports the store.
  useEffect(() => {
    void hydrateAlerts()
  }, [])

  // Results arrive whether or not anything is on screen, so the subscription
  // is separate from the configuration below and is never torn down by a
  // settings change.
  useEffect(() => {
    const off = bridgeOn('fleet.onSample', window.opsmaxx?.fleet?.onSample, (e) => {
      // Host facts ride on roughly one sweep in thirty — they are collected
      // hourly, metrics every couple of minutes. Handled BEFORE the `!e.host`
      // return and independently of it, because the two are independent: a
      // sweep can carry facts and an error, and a facts probe can fail on a
      // host whose metrics sample was perfect.
      //
      // Absence is never treated as news. An event with no `facts` means "not
      // collected on this sweep", and clearing on it would make the panel
      // forget the estate every two minutes.
      if (e.facts) reportFacts(e.serverId, e.facts, e.at)
      else if (e.factsError) reportFactsError(e.serverId, e.factsError, e.at)
      if (e.skipped) {
        // Not checked: its VPN is down and only a person may start it. Shown
        // in the panel, never alerted — the host may be perfectly healthy, and
        // a monitor that cries about a working machine is worse than silence.
        reportError(e.serverId, e.skipped, e.at)
        return
      }
      if (!e.host) {
        // Recorded, not dropped. A host refusing SSH for six hours used to be
        // indistinguishable from one that is fine, because this returned here.
        if (e.error) {
          reportError(e.serverId, e.error, e.at)
          // And now said out loud. Recording it made the Fleet Monitor honest;
          // it still reached nobody who was not looking at that screen, which
          // is the failure this whole item exists to end — and a host that will
          // not answer is the one condition under which every OTHER alert for
          // it goes silent, so silence here is silence everywhere.
          //
          // The host's own error text is deliberately not passed as a detail.
          // It is remote output, `summary` is rendered by Slack, and "did not
          // answer" is the whole of what a person needs to act on.
          checkStateAlert(
            e.serverId,
            serversRef.current.find((s) => s.id === e.serverId)?.name ?? e.serverId,
            'host-unreachable',
            true
          )
        }
        // No error and no host is a sweep that did not reach this server at
        // all. Not a failure, not a success — nothing is said, which is the
        // null case rather than a false all-clear.
        return
      }
      // The sampler's own timestamp, not arrival time: a sweep that took 40s
        // to reach this host was taken 40s ago, and search reports the age.
        report(e.serverId, e.host, e.at)
      // Thresholds live in the renderer because that is where the settings
      // and the toast surface are. Before this, they were evaluated inside
      // the monitor's own poll — so an alert could only fire while the user
      // was already looking at the screen that would have shown the problem.
      const name = serversRef.current.find((s) => s.id === e.serverId)?.name ?? e.serverId
      // A sample arrived, so the host answered. Before any threshold is looked
      // at, because "it is reachable again" is true whatever the numbers say.
      checkStateAlert(e.serverId, name, 'host-unreachable', false)
      // `null`, not 0, when df reported nothing: passing a zero would resolve a
      // disk alert on a host that is still full — a false all-clear
      // manufactured out of a measurement failure. diskPct carries that null
      // itself now; this used to ask `diskTotal > 0`, which was the same
      // question asked sideways and which four other call sites forgot.
      checkResourceAlerts(e.serverId, name, {
        // Already null when the probe read no CPU section and no MemTotal, and
        // passed through unchanged. `?? null` covers a sample taken by an older
        // build of main, where the fields are a bare number and cannot be
        // absent — which costs nothing and cannot turn a reading into one.
        cpu: e.host.cpu ?? null,
        ram: e.host.memPct ?? null,
        disk: e.host.diskPct ?? null,
        // Null, not zero, for both. `df -i` is absent on some busybox
        // userlands and btrfs and zfs honestly report no inode table; a
        // container without /proc has no load average. Zero for either would be
        // an empty filesystem and an idle machine.
        inode: e.host.inodePct ?? null,
        load:
          e.host.load1 === null || e.host.load1 === undefined
            ? null
            : e.host.load1 / Math.max(1, e.host.cores)
      })
      // The reason the feature exists. A failed unit does not move a CPU or
      // memory graph, so thresholds would never have caught the case this was
      // built for. `null` stays null: "systemd was not visible" is not "nothing
      // is failing", and flattening it would post a false all-clear.
      checkUnitAlerts(
        e.serverId,
        name,
        e.host.services === null
          ? null
          : e.host.services.filter((u) => u.active === 'failed' || u.sub === 'failed').map((u) => u.name)
      )
    })
    return () => off?.()
  }, [report, reportError, reportFacts, reportFactsError])

  // Seed the facts the sampler ALREADY holds.
  //
  // The subscription above only ever sees the next hourly collection, so
  // without this a freshly started app shows "not collected yet" for an estate
  // main has had facts for since its first sweep — up to an hour of the
  // inventory and of fleet search being wrong about what is known.
  //
  // Keyed on the server set rather than run once, so a server added to the
  // workspace picks up whatever main has for it. Cheap by construction: it is a
  // read of an in-memory map in main, not a connection, and `fleet.facts` is
  // documented as never being a trigger.
  useEffect(() => {
    if (!bridgeHas(window.opsmaxx?.fleet as Record<string, unknown> | undefined, 'facts')) return
    let live = true
    for (const t of targets) {
      void window.opsmaxx?.fleet?.facts(t.serverId).then((r) => {
        if (!live || !r) return
        if (r.facts && r.at !== undefined) reportFacts(t.serverId, r.facts, r.at)
        if (r.error) reportFactsError(t.serverId, r.error, r.errorAt ?? Date.now())
      })
    }
    return () => {
      live = false
    }
  }, [targets, reportFacts, reportFactsError])

  // Backups, on the same app-root cadence as everything else here.
  //
  // A missing backup is not an event anybody receives — a schedule that stopped
  // produces silence, which is exactly what a healthy one produces — so it has
  // to be ASKED FOR on a timer rather than waited for. Hourly is enough: the
  // shortest thing this can catch is a schedule measured in hours, and nothing
  // here gets better for being asked more often.
  useEffect(() => {
    const ask = (): void => {
      const alarms = window.opsmaxx?.backup?.alarms
      if (typeof alarms !== 'function') return
      void alarms().then((list) => {
        for (const a of list ?? []) {
          checkStateAlert(`backup:${a.destinationId}`, a.destinationName, 'backup-failed', true, a.detail)
        }
        // Anything not in the list has a recent, successful, verified backup.
        // Cleared by name so a destination that recovered stops alarming
        // without waiting for anybody to open a panel.
        const bad = new Set((list ?? []).map((a) => `backup:${a.destinationId}`))
        for (const d of knownBackupIds.current) {
          if (!bad.has(d)) checkStateAlert(d, d, 'backup-failed', false)
        }
        knownBackupIds.current = new Set([...(list ?? []).map((a) => `backup:${a.destinationId}`)])
      })
    }
    ask()
    const t = setInterval(ask, 3600_000)
    return () => clearInterval(t)
  }, [])

  // Reconfigure whenever what should be watched changes. Main treats this as
  // the complete desired state, so removing a server here stops sampling it.
  useEffect(() => {
    void window.opsmaxx?.fleet?.configure({ enabled, intervalMs, targets })
  }, [enabled, intervalMs, targets])

  /**
   * The database size sampler, on the same principle and from the same place.
   *
   * It had handlers in main and no bridge and no caller, so it never ran: the
   * size series were empty on every install and nothing reported that the
   * thing writing them was not switched on. The renderer owns the connection
   * list, so it is the only thing that can say what to sample.
   *
   * Sent even when the feature is off. `enabled: false` is a desired state
   * like any other and is what stops a sampler that was running — leaving it
   * unsent would make turning the setting off do nothing until a restart.
   *
   * Interval is not configurable. Main floors it at an hour anyway, and a
   * database's size is not a quantity that rewards asking more often.
   */
  useEffect(() => {
    const db = window.opsmaxx?.db as { samplerConfigure?: (c: unknown) => Promise<unknown> } | undefined
    if (typeof db?.samplerConfigure !== 'function') return
    void db.samplerConfigure({
      enabled: dbSamplingEnabled,
      intervalMs: 3600_000,
      targets: dbSamplingEnabled
        ? databases.map((d) => ({ connectionId: d.id, cfg: dbConnectConfig(d, servers) }))
        : []
    })
  }, [dbSamplingEnabled, databases, servers])

  // A job step that failed.
  //
  // The one alert kind whose signal is already being pushed at the renderer:
  // main emits a progress event on every host transition, so there is nothing
  // to poll and nothing to sample. Registered once, like the sample handler
  // above and for the same reason — resubscribing would drop transitions.
  //
  // `failed` raises and `ok` resolves. Everything else is null: `pending`,
  // `waiting`, `running`, `detached` and `rebooting` are a host that has not
  // answered yet, and `orphaned` is the honest "nobody will ever know how this
  // ended". None of them is a success, so none of them may clear an alert —
  // 19a's rule, applied to a state machine instead of a measurement.
  useEffect(() => {
    // `as unknown` first: JobsBridge is a named interface with no index
    // signature, which is the point of the annotation on it in the preload.
    if (
      !bridgeHas(
        window.opsmaxx?.jobs as unknown as Record<string, unknown> | undefined,
        'onProgress'
      )
    ) {
      return
    }
    // Job titles arrive on the event that changed the JOB, and the events that
    // change a HOST do not repeat them. Held here so the alert can say which
    // job failed rather than quoting a UUID at somebody.
    const titles = new Map<string, string>()
    const off = window.opsmaxx?.jobs?.onProgress((p) => {
      if (p.job) titles.set(p.jobId, p.job.title)
      const host = p.host
      if (!host) return
      const bad = host.state === 'failed' ? true : host.state === 'ok' ? false : null
      checkStateAlert(host.serverId, host.serverName, 'job-failed', bad, titles.get(p.jobId) ?? '')
      if (p.done) titles.delete(p.jobId)
    })
    return () => off?.()
  }, [])

  // A tunnel sitting in error.
  //
  // Polled rather than subscribed because `tunnel.onStatus` is per tunnel id
  // and this component would have to add and drop subscriptions as tunnels come
  // and go — a subscription set that can be wrong is worse than a read that is
  // ten seconds late for a condition measured in minutes.
  //
  // `starting` is null on purpose: a tunnel that has not finished coming up is
  // neither in error nor carrying traffic, and calling it either would announce
  // a failure every time somebody starts one.
  useEffect(() => {
    if (!bridgeHas(window.opsmaxx?.tunnel as Record<string, unknown> | undefined, 'list')) return
    let live = true
    const read = (): void => {
      void window.opsmaxx?.tunnel?.list().then((list) => {
        if (!live || !Array.isArray(list)) return
        const named = useApp.getState().tunnels
        for (const t of list) {
          const bad = t.state === 'error' ? true : t.state === 'active' ? false : null
          if (bad === null) continue
          checkStateAlert(t.id, named.find((n) => n.id === t.id)?.name ?? t.id, 'tunnel-down', bad)
        }
      })
    }
    // The first read waits for hydration, rather than being fired and swallowed.
    // Nothing is said before the durable log is back, so an eager read here
    // would be one poll's worth of silence for no reason — and for the database
    // poll below, that is a minute.
    void hydrateAlerts().then(() => {
      if (live) read()
    })
    const timer = setInterval(read, 10_000)
    return () => {
      live = false
      clearInterval(timer)
    }
  }, [])


  // A VPN in error, and a VPN that is up and silent.
  //
  // Polled over `vpn.list()` on the tunnel poll's cadence and for the tunnel
  // poll's reason: `vpn.onStatus` is per profile id, so a subscription set here
  // would have to be added and dropped as profiles come and go, and a
  // subscription set that can be wrong is worse than a read ten seconds late
  // for a condition measured in minutes.
  //
  // THE STATE MAP IS THE WHOLE FEATURE, and it lives in VPN_ALERT_READINGS so
  // it can be tested exhaustively without a timer. Read it before changing
  // anything here.
  useEffect(() => {
    if (!bridgeHas(window.opsmaxx?.vpn as Record<string, unknown> | undefined, 'list')) return
    let live = true
    const read = (): void => {
      void window.opsmaxx?.vpn?.list().then((list) => {
        if (!live || !Array.isArray(list)) return
        for (const v of list) {
          // The friendly name, from the profile list, for the reason the tunnel
          // poll above does the same: VpnStatus carries an id and no name, and
          // a uuid in an alert is a row nobody can place.
          const name = useApp.getState().vpns.find((p) => p.id === v.id)?.name ?? v.id
          const { down, silent } = VPN_ALERT_READINGS[v.state]
          if (down !== null) checkStateAlert(v.id, name, 'vpn-down', down)
          if (silent !== null) checkStateAlert(v.id, name, 'vpn-degraded', silent)
          // Item 48's second row. The date was read once at import and lives on
          // the spec beside `remotes`, so this costs no vault unlock and no
          // parse -- and it warns BEFORE the connect fails, which was the whole
          // complaint: openvpn's own "certificate has expired" arrives after.
          const profile = useApp.getState().vpns.find((p) => p.id === v.id)
          const spec = profile?.spec
          if (spec?.kind === 'openvpn') {
            checkVpnCertificateAlert(v.id, name, spec.clientCertNotAfter)
          }
        }
      })
    }
    void hydrateAlerts().then(() => {
      if (live) read()
    })
    const timer = setInterval(read, 10_000)
    return () => {
      live = false
      clearInterval(timer)
    }
  }, [])

  // Item 40: pods restarting.
  //
  // Polled from the renderer, not the fleet sampler, and that is the item's own
  // constraint rather than convenience: the sampler is inside the
  // agent-reachable import closure, and `shared/kubernetes` may not enter it.
  // The probe module this uses imports nothing at all for the same reason.
  //
  // KEYED ON THE CLUSTER CONTEXT. A cluster is visible from every server
  // holding a kubeconfig, so a serverId key would raise one crashloop once per
  // such server.
  //
  // The previous sample is held in a ref because the reading is a DELTA: a
  // restart count is not a restart rate, and the first sweep after launch has
  // nothing to compare against and says so.
  const lastPods = useRef<Map<string, CrashPodMinimal[]>>(new Map())
  useEffect(() => {
    if (!bridgeHas(window.opsmaxx?.k8s as Record<string, unknown> | undefined, 'read')) return
    let live = true
    const read = (): void => {
      // Only what the operator asked for. Nothing is polled until they name a
      // server and a context, because nothing else can know which server holds
      // a kubeconfig.
      const watches = useApp.getState().settings.k8sWatch ?? []
      const servers = useApp.getState().servers
      for (const w of watches) {
        const s = servers.find((x) => x.id === w.serverId)
        if (!s) continue
        // sshTargetFor, not the Server. `k8s:read` ends at openChain like the
        // other on-demand reads, and a Server carries its chain as `route`
        // while openChain walks `hops` — so passing the record straight in
        // dropped the bastion and this watcher timed out against exactly the
        // hosts it exists to watch. KubernetesPanel already built the chain for
        // the same reader; the two callers disagreed until now.
        void window.opsmaxx?.k8s
          ?.read(sshTargetFor(s), w.context || undefined)
          .then((probe) => {
            if (!live || !probe) return
            const context = w.context || (probe.ok ? probe.currentContext : null) || ''
            const subject = crashloopSubject(context)
            const state: CrashReadState = !probe.ok
              ? probe.reason === 'forbidden'
                ? 'forbidden'
                : probe.reason === 'unauthorized'
                  ? 'unauthorized'
                  : 'no-cluster'
              : probe.allNamespaces
                ? 'ok'
                : // RBAC limited the list to one namespace, so "nothing is
                  // crashlooping" would be a claim about a fraction of the
                  // cluster stated as a claim about all of it.
                  'one-namespace'
            const pods = probe.ok ? probe.pods : []
            const r = crashloopReading(state, pods, lastPods.current.get(subject) ?? null)
            if (probe.ok) lastPods.current.set(subject, pods)
            if (r.bad !== null) {
              checkStateAlert(subject, context || 'the current context', 'pod-crashloop', r.bad, r.detail)
            }
          })
          .catch(() => {
            // A throw is not an observation that nothing is crashlooping.
          })
      }
    }
    void hydrateAlerts().then(() => {
      if (live) read()
    })
    // Slower than the tunnel and VPN polls: this one shells out to kubectl on
    // a remote server, and a crashloop is measured in minutes.
    const timer = setInterval(read, 120_000)
    return () => {
      live = false
      clearInterval(timer)
    }
  }, [])

  // Item 19b's two deferred kinds: OOM kills and certificate expiry.
  //
  // Read from the posture the background sweep ALREADY HOLDS, exactly as the
  // database poll below reads verdicts item 18 already wrote. `fleet.posture()`
  // is documented as a read of main's cache and never triggers a probe: there
  // is one thing deciding how often a host is asked for its firewall ruleset,
  // and it is the sampler.
  //
  // FIVE MINUTES, not the tunnel poll's ten seconds. The probe behind these
  // runs hourly and the numbers move by one a day, so anything faster is an
  // IPC round trip per host per interval for an answer that cannot have
  // changed. It is still far more often than the probe, so a fresh collection
  // is noticed within a few minutes of landing.
  //
  // What this does NOT do is claim the sampler's coverage. Both kinds are
  // filed under `posture-sweep` in alertCoverage.ts, which says out loud that
  // they need background checking AND the Security posture module, and that
  // with either off nothing reads them — not even while a monitor is on
  // screen. This effect is what makes the rest of that sentence true: with
  // both on, they raise with no screen open.
  useEffect(() => {
    if (!bridgeHas(window.opsmaxx?.fleet as Record<string, unknown> | undefined, 'posture')) {
      return
    }
    let live = true
    const read = (): void => {
      for (const t of targets) {
        void window.opsmaxx?.fleet?.posture(t.serverId).then((r) => {
          if (!live || !r) return
          const name = serversRef.current.find((s) => s.id === t.serverId)?.name ?? t.serverId
          // `r.posture` absent is "never collected", and postureAlertReadings
          // turns that into nulls rather than into clean bills of
          // health. Every other honesty rule in this pair — a ring-buffer zero,
          // a refused /etc/letsencrypt, a certificate that would not parse —
          // is decided in shared/posture.ts for the same reason isDiskCritical
          // lives in hostHealth: the panel and the alert must not hold two
          // opinions.
          const reading = postureAlertReadings(r.posture ?? null)
          checkStateAlert(t.serverId, name, 'oom-kill', reading.oomKills, reading.oomDetail)
          checkCertificateAlert(t.serverId, name, reading.certDays)
          // Rides this same sweep because it is READ on this same sweep: the
          // hourly posture collection counts the journal in the same pass it
          // counts OOM kills, which is why the coverage row can honestly say
          // sixty minutes of counting once an hour leaves no gap.
          checkErrorRateAlert(t.serverId, name, reading.errorPerMinute)
        })
      }
    }
    // Waits for hydration like the two polls below, so nothing speaks before
    // the durable log is back — a certificate that has been inside thirty days
    // for a fortnight must not re-announce itself at every launch.
    void hydrateAlerts().then(() => {
      if (live) read()
    })
    const timer = setInterval(read, 5 * 60_000)
    return () => {
      live = false
      clearInterval(timer)
    }
  }, [targets])

  // Item 18's database verdicts.
  //
  // Read from the history store, where `notableDbEvents` already wrote them
  // with the level decided and the numbers attached. Nothing here recomputes a
  // verdict: an alert that re-derived "is this replication lag bad" could
  // disagree with the screen item 18 renders, which is the trap the disk alert
  // avoided by making `isDiskCritical` the only comparison in the app.
  //
  // A minute, not ten seconds. These rows only appear when a database
  // operations read runs, which happens when somebody opens that page — there
  // is nothing here that moves between polls on its own.
  useEffect(() => {
    if (!bridgeHas(window.opsmaxx?.alerts as Record<string, unknown> | undefined, 'dbEvents')) {
      return
    }
    let live = true
    const read = (): void => {
      void window.opsmaxx?.alerts?.dbEvents().then((rows) => {
        if (!live || !Array.isArray(rows)) return
        const named = useApp.getState().databases
        // Oldest first, so the flap counter sees the occurrences in the order
        // they happened rather than the order they were read back.
        for (const row of [...rows].reverse()) {
          noteAlertEvent(
            row.connectionId,
            named.find((d) => d.id === row.connectionId)?.name ?? row.connectionId,
            row.kind,
            row.question,
            row.at
          )
        }
      })
    }
    void hydrateAlerts().then(() => {
      if (live) read()
    })
    const timer = setInterval(read, 60_000)
    return () => {
      live = false
      clearInterval(timer)
    }
  }, [])

  // Push webhook settings to main on mount, not only when the toggle moves.
  //
  // The service holds them in memory; the persisted copy lives here. Without
  // this effect the only thing that ever told main they were on was the
  // settings switch, so a restart silently disabled a feature whose whole job
  // is noticing failures while nobody is looking at the app.
  useEffect(() => {
    void window.opsmaxx?.webhook?.configure({
      enabled: webhookEnabled,
      notifyOnResolved: webhookOnResolved
    })
  }, [webhookEnabled, webhookOnResolved])

  // Poll the sampler's real state app-wide, not only while Settings is open.
  //
  // This is what makes the status-bar chip possible. Before it, `fleet.status()`
  // was called from exactly one file — the Settings pane — so background
  // checking could be paused for hours and the only place that said so was a
  // screen nobody had reason to open.
  //
  // Ten seconds because these numbers move on the order of a sweep, and a vault
  // unlocked in another window should clear the warning without the user
  // wondering whether it is stuck. Cheap: one IPC call to main, no connection.
  useEffect(() => {
    if (!bridgeHas(window.opsmaxx?.fleet as Record<string, unknown> | undefined, 'status')) return
    let live = true
    const read = (): void => {
      void window.opsmaxx?.fleet?.status().then((s) => {
        if (live && s) useFleetStatus.getState().setStatus(s)
      })
    }
    read()
    const t = setInterval(read, 10_000)

    /**
     * And immediately whenever the vault opens or closes.
     *
     * The ten-second poll alone is what made unlocking feel broken: main
     * resumes the sampler the instant the vault opens and `status()` reports
     * it truthfully from that moment, but nothing in the renderer asked again
     * for up to ten seconds. So every panel went on showing "the vault is
     * locked" with an Unlock button under it, after a successful unlock — the
     * reader has no way to tell that from an unlock that silently failed, and
     * pressing the button again is the natural next move.
     *
     * Subscribing to the flag rather than calling this from the unlock paths
     * covers all of them at once: the modal, the Vault screen, Settings, and a
     * lock that happens on its own when the idle timer expires.
     */
    let last = useVault.getState().unlocked
    const unsubscribe = useVault.subscribe((v) => {
      if (v.unlocked === last) return
      last = v.unlocked
      read()
    })

    return () => {
      live = false
      clearInterval(t)
      unsubscribe()
    }
  }, [])

  /**
   * Service checks, raised here rather than in the panel that shows them.
   *
   * The checks themselves run in main and keep running with no window open;
   * this is the ALERT, which has to live where every other state alert lives.
   * Damping, snoozing, acknowledgement and the all-clear are all owned by the
   * alerts store, and a second copy of that machinery for one kind would drift
   * from the original the first time either was touched.
   *
   * In the panel this would alert only while somebody had the monitor open —
   * which is the exact bug that moving the scheduler out of the panel fixed.
   */
  useEffect(() => {
    return window.opsmaxx?.serviceChecks?.onResult(({ checkId, result }) => {
      // 'slow' is not down. It is worth a colour in the panel and is not worth
      // waking anybody: the service answered, within the timeout, correctly.
      checkStateAlert(
        checkId,
        checksRef.current.find((c) => c.id === checkId)?.name ?? checkId,
        'service-down',
        result.state === 'down',
        result.error ?? ''
      )
    })
  }, [])

  return null
}
