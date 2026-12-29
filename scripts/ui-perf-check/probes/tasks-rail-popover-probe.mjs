import { communityHeaders } from './dataset-seeder.mjs'
import { createLiveBotFixture, runRailMeterPopoverProbe } from './overlay-and-route-probes.mjs'

async function resolveChannelRefAndSeq(owner, dataset) {
  const serverId = dataset?.serverA?.id
  const largeCh = dataset?.serverA?.largeCh
  if (!serverId || !largeCh) {
    throw new Error('Expected dataset.serverA.id and dataset.serverA.largeCh for tasks_rail_popover fixture')
  }
  let serverName = dataset.serverA.name ?? null
  let serverDisc = dataset.serverA.discriminator ?? null
  if (!serverName || !serverDisc) {
    const srvRes = await owner.req('GET', '/api/community/servers')
    const srv = (srvRes?.servers ?? []).find(s => s.id === serverId)
    serverName = srv?.name ?? null
    serverDisc = srv?.discriminator ?? null
  }
  if (!serverName || !serverDisc) {
    throw new Error(`Unable to resolve server name/discriminator for ${serverId}`)
  }
  const chRes = await owner.req('GET', `/api/community/servers/${encodeURIComponent(serverId)}/channels`)
  const chName = (chRes?.channels ?? []).find(c => c.id === largeCh)?.name ?? 'perf-large'
  const msgRes = await owner.req('GET', `/api/community/channels/${encodeURIComponent(largeCh)}/messages?limit=10`)
  const targetMsg = (msgRes?.messages ?? []).find(m => Number.isFinite(Number(m?.seq)))
  if (!targetMsg) throw new Error(`No message with numeric seq in channel ${largeCh} for bot task fixture`)
  return { serverId, channelRef: `/${serverName}#${serverDisc}/${chName}`, seq: Number(targetMsg.seq) }
}

export async function createLiveBotTaskFixture({
  baseUrl,
  dataset,
  fetchFn = globalThis.fetch,
  ...rest
}) {
  const botFetch = (path, method, token, body) => fetchFn(`${baseUrl}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...communityHeaders(baseUrl) },
    body: JSON.stringify(body),
  })
  return createLiveBotFixture({
    ...rest,
    baseUrl,
    fetchFn,
    hostname: 'perf-tasks-host',
    botName: 'PerfTasksBot',
    failClosed: true,
    onBotReady: async ({ owner, botId, credential }) => {
      const enrollRes = await botFetch('/api/community/daemon/enroll-agent', 'POST', credential, { agentId: botId })
      if (!enrollRes.ok) throw new Error(`Enroll agent failed (${enrollRes.status}) for tasks_rail_popover fixture`)
      const runnerKey = (await enrollRes.json())?.runnerKey ?? null
      if (!runnerKey) throw new Error('Enroll agent did not return runnerKey for tasks_rail_popover fixture')

      const target = await resolveChannelRefAndSeq(owner, dataset)
      const inv = await owner.req(
        'POST',
        `/api/community/servers/${encodeURIComponent(target.serverId)}/invites`,
        { maxUses: 5 },
      )
      const code = inv?.invite?.token ?? inv?.token ?? inv?.invite?.code ?? inv?.code
      if (!code) throw new Error('Server invite did not return code for tasks_rail_popover fixture')
      const joinRes = await botFetch(`/api/community/invites/${encodeURIComponent(code)}/join`, 'POST', runnerKey, {})
      if (!joinRes.ok) throw new Error(`Bot invite join failed (${joinRes.status}) for tasks_rail_popover fixture`)

      const markBody = {
        channel: target.channelRef,
        seq: target.seq,
        property: { type: 'mark', value: true, note: 'PerfCheck live bot task' },
      }
      const markRes = await botFetch('/api/community/messages/resolve/properties', 'PUT', runnerKey, markBody)
      if (!markRes.ok) throw new Error(`Bot mark creation failed (${markRes.status}) for tasks_rail_popover fixture`)

      return {
        channelRef: target.channelRef,
        seq: target.seq,
        cleanup: () => botFetch('/api/community/messages/resolve/properties', 'DELETE', runnerKey, {
          channel: target.channelRef,
          seq: target.seq,
          property: { type: 'mark', value: true },
        }),
      }
    },
  })
}

export async function runTasksRailPopoverProbe({
  baseUrl,
  dataset,
  replaceMachineId = null,
  setupBotTaskFn = createLiveBotTaskFixture,
  ...rest
}) {
  const fixture = await setupBotTaskFn({ baseUrl, dataset, replaceMachineId })
  if (!fixture) {
    throw new Error('Expected live bot task fixture for tasks_rail_popover probe (fail-closed)')
  }
  await runRailMeterPopoverProbe({
    ...rest,
    fixture,
    surface: 'tasks_rail_popover',
    scenario: 'tasks_rail_popover_toggle',
    leakCycleName: 'tasks_rail_popover_open_close',
    triggerSelector: '[data-testid="community-server-rail-tasks"]',
    popoverSelector: '[data-testid="community-server-rail-tasks-popover"]',
    bodySelector: '[data-testid="bot-tasks-overview"]',
    closeSelector: '[data-testid="community-server-rail-tasks-close"]',
  })
}
