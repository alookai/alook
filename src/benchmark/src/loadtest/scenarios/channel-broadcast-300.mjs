import { setTimeout as sleep } from 'node:timers/promises'
import { api, connectReceiver } from '../../client.mjs'
import { COMMUNITY_CONTRACT_VERSION } from '../../community-contract.mjs'
import { distribution } from '../../telemetry/stats.mjs'
import { loginLoadtestAccount, mapWithConcurrency } from '../auth.mjs'
import { buildStaticSessionAccounts, verifyStaticSession } from '../static-session.mjs'
import { findSeededTarget, seedLoadtest } from '../seed.mjs'
import { launchBrowserProbes } from '../browser-probes.mjs'
import {
  DEFAULT_BUCKET_SEC,
  parseServerTiming,
  sanitizeError,
  summarizeBrowserAttribution,
} from '../attribution.mjs'

export const channelBroadcast300Scenario = {
  id: 'channel-broadcast-300',
  version: 1,
  description: 'Sustained channel message fan-out with N-probes WS subscribers and Playwright browser probes',
  defaults: {
    users: 300,
    durationSec: 60,
    ratePerSec: 1,
    browserProbes: 2,
    payloadBytes: 128,
    drainMs: 5000,
    timeoutMs: 15000,
    loginConcurrency: 10,
    wsConcurrency: 25,
    bucketSec: DEFAULT_BUCKET_SEC,
    snapshotIntervalSec: 15,
  },

  validate(config) {
    if (!Number.isInteger(config.users) || config.users < 2 || config.users > 1000) {
      throw new Error('users must be an integer between 2 and 1000')
    }
    if (!Number.isFinite(config.durationSec) || config.durationSec < 1 || config.durationSec > 3600) {
      throw new Error('durationSec must be between 1 and 3600')
    }
    if (!Number.isFinite(config.ratePerSec) || config.ratePerSec <= 0 || config.ratePerSec > 100) {
      throw new Error('ratePerSec must be > 0 and <= 100')
    }
    if (!Number.isInteger(config.browserProbes) || config.browserProbes < 0 || config.browserProbes >= config.users) {
      throw new Error('browserProbes must be an integer >= 0 and < users')
    }
    if (!Number.isInteger(config.payloadBytes) || config.payloadBytes < 32 || config.payloadBytes > 16384) {
      throw new Error('payloadBytes must be an integer between 32 and 16384')
    }
    if (!Number.isInteger(config.drainMs) || config.drainMs < 100 || config.drainMs > 120000) {
      throw new Error('drainMs must be an integer between 100 and 120000')
    }
    if (!Number.isInteger(config.timeoutMs) || config.timeoutMs < 1000 || config.timeoutMs > 120000) {
      throw new Error('timeoutMs must be an integer between 1000 and 120000')
    }
    if (!Number.isInteger(config.loginConcurrency) || config.loginConcurrency < 1 || config.loginConcurrency > 50) {
      throw new Error('loginConcurrency must be an integer between 1 and 50')
    }
    if (!Number.isInteger(config.wsConcurrency) || config.wsConcurrency < 1 || config.wsConcurrency > 100) {
      throw new Error('wsConcurrency must be an integer between 1 and 100')
    }
    if (!Number.isFinite(config.bucketSec) || config.bucketSec < 1 || config.bucketSec > 600) {
      throw new Error('bucketSec must be between 1 and 600')
    }
    if (!Number.isFinite(config.snapshotIntervalSec) || config.snapshotIntervalSec < 1 || config.snapshotIntervalSec > 600) {
      throw new Error('snapshotIntervalSec must be between 1 and 600')
    }
  },

  async run({ config, password, staticConfig, runId }) {
    if (config.seedIfMissing) {
      await seedLoadtest({
        baseUrl: config.baseUrl,
        authMode: config.authMode,
        password,
        ...(staticConfig
          ? {
              sessionSeed: staticConfig.sessionSeed,
              stagingBetterAuthSecret: staticConfig.betterAuthSecret,
            }
          : {}),
        users: config.users,
        serverName: config.serverName,
        channelName: config.channelName,
        concurrency: config.loginConcurrency,
        timeoutMs: config.timeoutMs,
        emailPrefix: config.emailPrefix,
        emailDomain: config.emailDomain,
      })
    }

    const loginStarted = performance.now()
    let accounts
    let loginFailed = 0
    if (config.authMode === 'static-session') {
      accounts = buildStaticSessionAccounts({
        baseUrl: config.baseUrl,
        users: config.users,
        sessionSeed: staticConfig.sessionSeed,
        betterAuthSecret: staticConfig.betterAuthSecret,
        emailPrefix: config.emailPrefix,
        emailDomain: config.emailDomain,
      })
      await verifyStaticSession(config.baseUrl, accounts[0], config.timeoutMs)
    } else {
      const indices = Array.from({ length: config.users }, (_, idx) => idx)
      const loginResults = await mapWithConcurrency(indices, config.loginConcurrency, idx =>
        loginLoadtestAccount(config.baseUrl, idx, password, {
          emailPrefix: config.emailPrefix,
          emailDomain: config.emailDomain,
          timeoutMs: config.timeoutMs,
        }),
      )
      accounts = loginResults.filter(item => item.ok)
      loginFailed = loginResults.length - accounts.length
    }
    const loginMs = performance.now() - loginStarted
    if (accounts.length < 2) {
      throw new Error(`Fresh authentication succeeded for only ${accounts.length}/${config.users} accounts; run seed-loadtest first or pass --seed-if-missing`)
    }

    const owner = accounts[0]
    let serverId = config.serverId ?? null
    let channelId = config.channelId ?? null
    if (!serverId || !channelId) {
      const discovered = await findSeededTarget(config.baseUrl, owner, {
        serverName: config.serverName,
        channelName: config.channelName,
        timeoutMs: config.timeoutMs,
      })
      serverId ??= discovered.serverId
      channelId ??= discovered.channelId
    }
    if (!serverId || !channelId) {
      throw new Error(`Target server "${config.serverName}" / channel "${config.channelName}" not found; run seed-loadtest first or pass --seed-if-missing`)
    }

    const probeCount = Math.min(config.browserProbes, accounts.length - 1)
    const probeAccounts = accounts.slice(0, probeCount)
    const wsAccounts = accounts.slice(probeCount)
    const markerPrefix = `lt:${runId.slice(0, 8)}:`

    const wsArrivalsById = new Map()
    const wsArrivalsByNonce = new Map()
    const browserWsById = new Map()
    const browserWsByNonce = new Map()
    const browserDomBySeq = new Map()

    function recordArrival(map, key, entry) {
      let list = map.get(key)
      if (!list) {
        list = []
        map.set(key, list)
      }
      list.push(entry)
    }

    const wsConfig = {
      baseUrl: config.baseUrl,
      wsUrl: config.wsUrl,
      timeoutMs: config.timeoutMs,
      communityContractVersion: COMMUNITY_CONTRACT_VERSION,
    }

    const wsConnectStarted = performance.now()
    const wsConnectResults = await mapWithConcurrency(wsAccounts, config.wsConcurrency, async (account, receiverIdx) => {
      try {
        const socket = await connectReceiver(wsConfig, account, receiverIdx, event => {
          if (event.channelId !== channelId) return
          const arrival = { receiver: receiverIdx, at: event.at, frameBytes: event.frameBytes }
          if (event.messageId) recordArrival(wsArrivalsById, event.messageId, arrival)
          if (event.clientNonce) recordArrival(wsArrivalsByNonce, event.clientNonce, arrival)
        })
        return { ok: true, receiverIdx, account, socket }
      } catch (error) {
        return { ok: false, receiverIdx, account, error: error instanceof Error ? error.message : String(error) }
      }
    })
    const wsConnectMs = performance.now() - wsConnectStarted
    const connectedWs = wsConnectResults.filter(item => item.ok)
    const wsConnectFailed = wsConnectResults.length - connectedWs.length
    if (connectedWs.length === 0) {
      const sampleError = wsConnectResults.find(item => !item.ok && item.error)?.error
      throw new Error(
        `Zero WS subscribers connected (0/${wsAccounts.length})${sampleError ? `: ${sampleError}` : ''}`,
      )
    }

    let browserPool = null
    let browserConnectMs = 0
    const messages = []
    let unexpectedDrops = 0
    let protocolErrors = 0
    let browserSummary
    let sendWindowStartedMs = 0
    let sendWindowFinishedMs = 0

    try {
      const browserConnectStarted = performance.now()
      browserPool = await launchBrowserProbes({
        baseUrl: config.baseUrl,
        serverId,
        channelId,
        accounts: probeAccounts,
        markerPrefix,
        timeoutMs: config.timeoutMs,
        headless: config.headless !== false,
        executablePath: config.executablePath,
        selectors: config.browserSelectors,
        onWsMessage: event => {
          const arrival = { probe: event.probe, at: event.at }
          if (event.messageId) recordArrival(browserWsById, event.messageId, arrival)
          if (event.clientNonce) recordArrival(browserWsByNonce, event.clientNonce, arrival)
        },
      })
      browserConnectMs = performance.now() - browserConnectStarted

      const totalMessages = Math.max(1, Math.round(config.durationSec * config.ratePerSec))
      const intervalMs = 1000 / config.ratePerSec
      const senders = wsAccounts
      const inFlight = new Set()

      if (browserPool.probes.length > 0) {
        await browserPool.collectSnapshot('start', 0)
      }

      sendWindowStartedMs = performance.now()

      const drainTimer = browserPool.probes.length > 0
        ? setInterval(() => {
            void browserPool.drain(false).then(entries => {
              for (const entry of entries) recordArrival(browserDomBySeq, entry.seq, entry)
            })
          }, 1000)
        : null

      let snapshotInFlight = false
      let pendingSnapshot = null
      const snapshotTimer = browserPool.probes.length > 0
        ? setInterval(() => {
            if (snapshotInFlight) return
            snapshotInFlight = true
            const elapsedSec = Math.max(0, (performance.now() - sendWindowStartedMs) / 1000)
            pendingSnapshot = browserPool.collectSnapshot('tick', elapsedSec)
              .catch(() => {})
              .finally(() => {
                snapshotInFlight = false
              })
          }, Math.round(config.snapshotIntervalSec * 1000))
        : null

      try {
        for (let seq = 0; seq < totalMessages; seq++) {
          const scheduledAt = sendWindowStartedMs + seq * intervalMs
          const waitMs = scheduledAt - performance.now()
          if (waitMs > 1) await sleep(waitMs)

          const sender = senders[seq % senders.length]
          const nonce = `${runId}-${seq}`
          const prefix = `${markerPrefix}${seq}:`
          const content = prefix.length >= config.payloadBytes
            ? prefix
            : prefix + 'x'.repeat(config.payloadBytes - prefix.length)
          const startedMs = performance.now()
          const elapsedSec = Math.round(Math.max(0, (startedMs - sendWindowStartedMs) / 1000) * 1000) / 1000
          const record = {
            seq,
            nonce,
            senderIndex: sender.index,
            startedMs,
            elapsedSec,
            finishedMs: null,
            ackMs: null,
            status: null,
            ok: false,
            messageId: null,
            error: null,
            serverTiming: null,
            requestBodyBytes: Buffer.byteLength(JSON.stringify({ content, nonce })),
            responseBodyBytes: null,
          }
          messages.push(record)

          const task = (async () => {
            try {
              const response = await api(
                config.baseUrl,
                sender,
                `/api/community/channels/${encodeURIComponent(channelId)}/messages`,
                {
                  method: 'POST',
                  body: { content, nonce },
                  timeoutMs: config.timeoutMs,
                  communityContractVersion: COMMUNITY_CONTRACT_VERSION,
                },
              )
              record.status = response.status
              record.ackMs = response.wallMs
              record.responseBodyBytes = response.responseBodyBytes
              record.serverTiming = parseServerTiming(response.serverTimingHeader)
              record.messageId = typeof response.data?.message?.id === 'string' ? response.data.message.id : null
              if (response.ok && !response.parseError && !response.protocolError && record.messageId) {
                record.ok = true
              } else {
                record.error = sanitizeError(
                  response.protocolError
                    ? 'protocol-mismatch'
                    : response.parseError
                      ? 'invalid-json'
                      : response.status === 429
                        ? 'rate-limited'
                        : `http-${response.status}`,
                )
              }
            } catch (error) {
              record.ackMs = performance.now() - startedMs
              record.error = sanitizeError(error?.name === 'TimeoutError' ? 'send-timeout' : 'send-transport-error')
            } finally {
              record.finishedMs = performance.now()
            }
          })()

          inFlight.add(task)
          task.finally(() => inFlight.delete(task))
        }

        await Promise.allSettled(Array.from(inFlight))
        sendWindowFinishedMs = performance.now()

        const expectedWsTotal = connectedWs.length
        const expectedBrowserTotal = browserPool.probes.length
        const drainDeadline = performance.now() + config.drainMs

        while (performance.now() < drainDeadline) {
          if (expectedBrowserTotal > 0) {
            const entries = await browserPool.drain(false)
            for (const entry of entries) recordArrival(browserDomBySeq, entry.seq, entry)
          }

          const allObserved = messages.every(msg => {
            if (!msg.ok || !msg.messageId) return true
            const wsList = wsArrivalsById.get(msg.messageId) ?? wsArrivalsByNonce.get(msg.nonce) ?? []
            const uniqueWs = new Set(wsList.map(item => item.receiver))
            if (uniqueWs.size < expectedWsTotal) return false
            if (expectedBrowserTotal > 0) {
              const domList = browserDomBySeq.get(msg.seq) ?? []
              const uniqueDom = new Set(domList.map(item => item.probe))
              if (uniqueDom.size < expectedBrowserTotal) return false
            }
            return true
          })
          if (allObserved) break
          await sleep(50)
        }

        if (browserPool.probes.length > 0) {
          const finalEntries = await browserPool.drain(true)
          for (const entry of finalEntries) recordArrival(browserDomBySeq, entry.seq, entry)
        }
      } finally {
        if (drainTimer) clearInterval(drainTimer)
        if (snapshotTimer) clearInterval(snapshotTimer)
      }

      if (pendingSnapshot) {
        await pendingSnapshot.catch(() => {})
      }

      let browserAttribution = summarizeBrowserAttribution([])
      if (browserPool.probes.length > 0) {
        const finalElapsedSec = Math.max(0, (performance.now() - sendWindowStartedMs) / 1000)
        await browserPool.collectSnapshot('end', finalElapsedSec)
        browserAttribution = await browserPool.collectAttribution()
      }

      const wsStates = connectedWs.map(item => item.socket.state())
      unexpectedDrops = wsStates.filter(state => state.closed).length
      protocolErrors = wsStates.reduce((sum, state) => sum + state.protocolErrors, 0)

      browserSummary = {
        targetProbes: probeCount,
        connectedProbes: browserPool.probes.length,
        connectFailed: browserPool.failedCount,
        wsDrops: browserPool.probes.reduce((sum, item) => sum + item.state.wsDrops, 0),
        pageErrors: browserPool.probes.reduce((sum, item) => sum + item.state.pageErrors, 0),
        consoleErrors: browserPool.probes.reduce((sum, item) => sum + item.state.consoleErrors, 0),
        clocks: browserPool.probes.map(item => ({ probe: item.state.probe, ...item.clock })),
        attribution: browserAttribution,
      }
    } finally {
      for (const item of connectedWs) item.socket.close()
      await browserPool?.close()
    }

    const probeClockRoundTrip = new Map(browserPool.probes.map(item => [item.state.probe, item.clock.roundTripMs]))
    const activeReceiverIndices = connectedWs.map(item => item.receiverIdx)
    const activeProbeIndices = browserPool.probes.map(item => item.state.probe)

    const enrichedMessages = messages.map(msg => {
      const deadline = (msg.finishedMs ?? msg.startedMs) + config.drainMs
      const wsEvents = msg.messageId
        ? (wsArrivalsById.get(msg.messageId) ?? wsArrivalsByNonce.get(msg.nonce) ?? [])
        : (wsArrivalsByNonce.get(msg.nonce) ?? [])
      const wsByReceiver = new Map()
      for (const event of wsEvents) {
        let list = wsByReceiver.get(event.receiver)
        if (!list) { list = []; wsByReceiver.set(event.receiver, list) }
        list.push(event)
      }

      const wsLatenciesMs = []
      let wsDelivered = 0
      let wsDropped = 0
      let wsDuplicates = 0
      let wsLate = 0

      if (msg.ok && msg.messageId) {
        for (const receiverIdx of activeReceiverIndices) {
          const events = wsByReceiver.get(receiverIdx) ?? []
          const accepted = events.filter(event => event.at >= msg.startedMs - 5 && event.at <= deadline)
          const late = events.filter(event => event.at > deadline).length
          wsLate += late
          if (accepted.length > 0) {
            wsDelivered++
            wsLatenciesMs.push(Math.max(0, accepted[0].at - msg.startedMs))
            wsDuplicates += Math.max(0, accepted.length - 1)
          } else {
            wsDropped++
          }
        }
      }

      const domEvents = browserDomBySeq.get(msg.seq) ?? []
      const domByProbe = new Map()
      for (const entry of domEvents) {
        if (!domByProbe.has(entry.probe)) domByProbe.set(entry.probe, entry)
      }

      const browserWsEvents = msg.messageId
        ? (browserWsById.get(msg.messageId) ?? browserWsByNonce.get(msg.nonce) ?? [])
        : (browserWsByNonce.get(msg.nonce) ?? [])
      const browserWsByProbe = new Map()
      for (const entry of browserWsEvents) {
        if (!browserWsByProbe.has(entry.probe)) browserWsByProbe.set(entry.probe, entry)
      }

      const visibleLatenciesMs = []
      const nextFrameLatenciesMs = []
      const wsBrowserLatenciesMs = []
      const wsToDomLatenciesMs = []
      const domToNextFrameLatenciesMs = []
      let browserDelivered = 0
      let browserDropped = 0

      if (msg.ok && msg.messageId) {
        for (const probeIdx of activeProbeIndices) {
          const domEntry = domByProbe.get(probeIdx)
          const wsEntry = browserWsByProbe.get(probeIdx)
          const roundTrip = probeClockRoundTrip.get(probeIdx) ?? 10
          const domAccepted = Boolean(domEntry && domEntry.visibleNodeMs >= msg.startedMs - roundTrip - 50)
          const wsAccepted = Boolean(wsEntry && wsEntry.at >= msg.startedMs - 5)

          if (domAccepted) {
            browserDelivered++
            visibleLatenciesMs.push(Math.max(0, domEntry.visibleNodeMs - msg.startedMs))
            if (domEntry.nextFrameNodeMs !== null) {
              nextFrameLatenciesMs.push(Math.max(0, domEntry.nextFrameNodeMs - msg.startedMs))
              domToNextFrameLatenciesMs.push(Math.max(0, domEntry.nextFrameNodeMs - domEntry.visibleNodeMs))
            }
            if (wsAccepted && domEntry.visibleNodeMs >= wsEntry.at - roundTrip - 50) {
              wsToDomLatenciesMs.push(Math.max(0, domEntry.visibleNodeMs - wsEntry.at))
            }
          } else {
            browserDropped++
          }

          if (wsAccepted) {
            wsBrowserLatenciesMs.push(Math.max(0, wsEntry.at - msg.startedMs))
          }
        }
      }

      return {
        seq: msg.seq,
        elapsedSec: msg.elapsedSec,
        messageId: msg.messageId,
        senderIndex: msg.senderIndex,
        status: msg.status,
        ok: msg.ok,
        error: msg.error,
        ackMs: msg.ackMs,
        serverTiming: msg.serverTiming,
        requestBodyBytes: msg.requestBodyBytes,
        responseBodyBytes: msg.responseBodyBytes,
        ws: {
          delivered: wsDelivered,
          dropped: wsDropped,
          duplicates: wsDuplicates,
          late: wsLate,
          receiveMs: distribution(wsLatenciesMs),
          latenciesMs: wsLatenciesMs,
        },
        browser: {
          delivered: browserDelivered,
          dropped: browserDropped,
          visibleMs: distribution(visibleLatenciesMs),
          nextFrameMs: distribution(nextFrameLatenciesMs),
          wsReceiveMs: distribution(wsBrowserLatenciesMs),
          wsToDomMs: distribution(wsToDomLatenciesMs),
          domToNextFrameMs: distribution(domToNextFrameLatenciesMs),
          visibleLatenciesMs,
          nextFrameLatenciesMs,
          wsLatenciesMs: wsBrowserLatenciesMs,
          wsToDomLatenciesMs,
          domToNextFrameLatenciesMs,
        },
      }
    })

    return {
      serverId,
      channelId,
      elapsedMs: Math.max(1, sendWindowFinishedMs - sendWindowStartedMs),
      browserVersion: browserPool.browserVersion,
      setup: {
        loginMs,
        loginSucceeded: accounts.length,
        loginFailed,
        wsConnectMs,
        wsConnected: connectedWs.length,
        wsFailed: wsConnectFailed,
        browserConnectMs,
        browserConnected: browserPool.probes.length,
        browserFailed: browserPool.failedCount,
      },
      wsSummary: {
        targetSubscribers: wsAccounts.length,
        connectedSubscribers: connectedWs.length,
        connectFailed: wsConnectFailed,
        unexpectedDrops,
        protocolErrors,
      },
      browserSummary,
      messages: enrichedMessages,
    }
  },
}
