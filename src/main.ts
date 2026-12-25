import * as core from '@actions/core'
import * as config from './config'
import {PortainerClient} from './portainer'
import {waitForStackDeployment} from './wait-for-stack'
import {wait} from './wait'

// Запрос, который так и не завершился (например, прокси молча закрыл соединение),
// не держит процесс: Node вышел бы с кодом 0, и шаг выглядел бы успешным.
let finished = false
process.on('exit', () => {
  if (!finished) {
    core.setFailed('действие оборвалось: Portainer так и не ответил')
  }
})

async function run(): Promise<void> {
  try {
    const cfg = config.parse()
    // Пароль Portainer в журнал не выводим, даже в отладочный.
    core.debug(
      `parsed config: ${JSON.stringify({
        ...cfg,
        portainer: {...cfg.portainer, password: '***'}
      })}`
    )

    core.startGroup('Auth')
    const portainer = new PortainerClient(cfg.portainer.url)
    try {
      await portainer.login(cfg.portainer.username, cfg.portainer.password)
    } catch (error) {
      if (error.response) {
        core.debug(`Response status: ${error.response.status}`)
        core.debug(`Response text: ${error.response.data}`)
      } else if (error.request) {
        core.debug(`No response from server: ${error.request}`)
      } else {
        core.debug(`Error message: ${error.message}`)
      }

      throw error
    }
    core.endGroup()

    core.startGroup('Get State')
    core.info(`get current swarm id of endpoint #${cfg.portainer.endpoint}`)
    const swarm = await portainer.getSwarm(cfg.portainer.endpoint)

    core.info(`get stacks of swarm cluster ${swarm.id}`)
    const stacks = await portainer.getStacks(swarm.id)

    core.debug(`found stacks ${JSON.stringify(stacks)}`)

    let stack = stacks.find(item => item.name === cfg.stack.name)
    core.endGroup()

    if (stack) {
      core.startGroup(`Update existing stack (id: ${stack.id})`)

      await portainer.updateStack({
        id: stack.id,
        endpointId: cfg.portainer.endpoint,
        stack: cfg.stack.file,
        vars: cfg.stack.vars || {},
        prune: cfg.stack.updatePrune,
        pull: cfg.stack.pullImage
      })

      core.endGroup()
    } else {
      core.startGroup('Create new stack')

      stack = await portainer.createStack({
        endpointId: cfg.portainer.endpoint,
        name: cfg.stack.name,
        stack: cfg.stack.file,
        vars: cfg.stack.vars || {}
      })

      core.endGroup()
    }

    // С Portainer 2.41 запрос на выкат отвечает сразу, а сам выкат идёт в
    // фоне: ждём итога, иначе зелёный результат ничего не значит.
    core.startGroup(`Wait for deployment result (stack id: ${stack.id})`)

    await waitForStackDeployment(
      portainer,
      stack.id,
      {timeoutMs: cfg.waitTimeoutMs, stackName: cfg.stack.name},
      {
        sleep: wait,
        now: () => Date.now(),
        info: message => core.info(message),
        warning: message => core.warning(message)
      }
    )

    core.endGroup()

    core.setOutput('stack-id', stack.id)

    if (cfg.teams && cfg.teams.length > 0) {
      core.startGroup('Set Permissions')

      const teams = await portainer.getTeams()

      // create index of team name -> id
      const teamsByName = teams.reduce<{[key: string]: number}>((idx, val) => {
        idx[val.name] = val.id
        return idx
      }, {})

      // get team ids
      const teamIds = (cfg.teams || []).map(team => {
        const teamId = teamsByName[team]

        if (!teamId) {
          throw new Error(`team ${team} not found`)
        }

        return teamId
      })

      core.info(`allow access for teams: ${teamIds.join(',')}`)

      await portainer.setResourceControl({
        id: stack.resourceControl.id,
        teams: teamIds
      })

      core.endGroup()
    }
  } catch (error) {
    core.setFailed(error.message)
  }
  finished = true
}

run()
