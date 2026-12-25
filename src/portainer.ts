import axios from 'axios'
import type {AxiosInstance, InternalAxiosRequestConfig} from 'axios'
import {CustomError} from 'ts-custom-error'

interface LoginResponse {
  jwt: string
}

interface Swarm {
  id: string
}

interface ResourceControl {
  id: number
}

export interface Stack {
  id: number
  name: string
  resourceControl: ResourceControl
}

// Состояния стека в Portainer (поле Status в ответе GET /stacks/{id}).
export const STACK_STATUS = {
  active: 1,
  inactive: 2,
  deploying: 3,
  error: 4
}

export interface StackState {
  id: number
  // Числовой Status как есть: в будущем могут появиться новые значения.
  status: number
  // Текст ошибки из последней записи DeploymentStatus (есть с Portainer 2.41+).
  errorMessage?: string
  // В истории текущего выката есть ошибка (Status 4), даже если сейчас Status
  // уже другой. Историю Portainer начинает заново с каждым выкатом.
  hasError?: boolean
}

export interface InputStack {
  endpointId: number
  name: string
  stack: string
  vars: {[key: string]: string}
}

export interface PatchStack {
  id: number
  endpointId: number
  stack: string
  vars: {[key: string]: string}
  prune: boolean
  pull: boolean
}

export interface InputResourceControl {
  id: number
  administratorsOnly?: boolean
  public?: boolean
  teams?: number[]
  users?: number[]
}

export interface Team {
  id: number
  name: string
}

export class PortainerError extends CustomError {
  constructor(
    public status: number,
    public message: string,
    public details: string
  ) {
    super(message)
  }
}

export class PortainerClient {
  private readonly client: AxiosInstance
  private token?: string

  constructor(url: URL) {
    if (url.pathname !== '/api/') {
      url.pathname = '/api/'
    }

    this.client = axios.create({
      baseURL: url.toString(),
      timeout: 120000,
      // Адрес Portainer могут задать через http://, а сервер переведёт на https.
      // axios с 1.22 при смене протокола снимает токен, и выкат получал бы 401.
      // Возвращаем его, только когда имя сервера то же и новый адрес — https.
      beforeRedirect: (options, _response, request) => {
        const from = new URL(request.url)
        if (
          this.token &&
          from.protocol === 'http:' &&
          options.protocol === 'https:' &&
          options.hostname === from.hostname
        ) {
          options.headers['Authorization'] = `Bearer ${this.token}`
        }
      }
    })

    this.client.interceptors.request.use(
      (config: InternalAxiosRequestConfig): InternalAxiosRequestConfig => {
        if (this.token) {
          config.headers = config.headers || {}
          config.headers['Authorization'] = `Bearer ${this.token}`
        }

        return config
      }
    )

    this.client.interceptors.response.use(
      response => response,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      async (error: any) => {
        // Ответа нет вовсе (обрыв, таймаут, закрытый порт): статус 0.
        if (!error.response) {
          return Promise.reject(
            new PortainerError(
              0,
              `нет ответа от Portainer: ${error.message}`,
              ''
            )
          )
        }

        // Тело ответа не всегда JSON с полем message (например, страница
        // ошибки прокси), поэтому читаем его осторожно.
        const data = error.response.data
        const message =
          data && typeof data === 'object' && data.message
            ? String(data.message)
            : `HTTP ${error.response.status}`
        const details =
          data && typeof data === 'object' && data.details
            ? String(data.details)
            : ''

        return Promise.reject(
          new PortainerError(error.response.status, message, details)
        )
      }
    )
  }

  get isAuthorized(): boolean {
    return Boolean(this.token)
  }

  async getSwarm(endpointId: number): Promise<Swarm> {
    const {data} = await this.client.get(
      `/endpoints/${endpointId}/docker/swarm`
    )

    return {
      id: data.ID
    }
  }

  async login(user: string, pass: string): Promise<void> {
    const response = await this.client.post<LoginResponse>('/auth', {
      username: user,
      password: pass
    })

    this.token = response.data.jwt
  }

  async getTeams(): Promise<Team[]> {
    const response = await this.client.get('/teams')

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return response.data.map((item: any) => {
      return {
        id: item.Id,
        name: item.Name
      }
    })
  }

  async getStacks(swarmId: string): Promise<Stack[]> {
    const response = await this.client.get('/stacks', {
      params: {
        filters: JSON.stringify({
          SwarmID: swarmId
        })
      }
    })

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return response.data.map((item: any) => ({
      id: item.Id,
      name: item.Name,
      resourceControl: {
        id: item.ResourceControl.Id
      }
    }))
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async setResourceControl(input: InputResourceControl): Promise<any> {
    const response = await this.client.put(`/resource_controls/${input.id}`, {
      AdministratorsOnly: input.administratorsOnly || false,
      Public: input.public || false,
      Teams: input.teams || [],
      Users: input.users || []
    })

    return response.data
  }

  async updateStack(patch: PatchStack): Promise<void> {
    const env = Object.entries(patch.vars).map(([k, v]) => ({
      name: k,
      value: v
    }))

    try {
      await this.client.put(
        `/stacks/${patch.id}`,
        {
          StackFileContent: patch.stack,
          Env: env,
          Prune: patch.prune,
          PullImage: patch.pull
        },
        {
          params: {
            endpointId: patch.endpointId
          }
        }
      )
    } catch (error) {
      // Portainer 2.41+ выкатывает стек в фоне и пока выкат идёт отвечает
      // на повторное обновление кодом 409.
      if (error instanceof PortainerError && error.status === 409) {
        throw new PortainerError(
          409,
          `Portainer отказал в обновлении стека (409 Conflict): ${error.message}. ` +
            'Обычно это значит, что предыдущий выкат этого стека ещё идёт ' +
            '(Status=3): дождитесь его окончания и запустите выкат заново',
          error.details
        )
      }

      throw error
    }
  }

  // Текущее состояние стека. Ответ GET /stacks/{id} читаем осторожно: в
  // Portainer 2.39 поля DeploymentStatus ещё нет.
  async getStackState(id: number, timeoutMs?: number): Promise<StackState> {
    const {data} = await this.client.get(`/stacks/${id}`, {
      timeout: timeoutMs
    })

    if (!data || typeof data.Status !== 'number') {
      throw new PortainerError(
        200,
        `в ответе Portainer на GET /stacks/${id} нет числового поля Status`,
        ''
      )
    }

    const history: {Status?: number; Message?: string}[] = Array.isArray(
      data.DeploymentStatus
    )
      ? data.DeploymentStatus
      : []

    // Сначала сообщение последней записи, иначе последнее непустое.
    const last = history[history.length - 1]
    let errorMessage = last && last.Message ? String(last.Message) : undefined
    if (!errorMessage) {
      for (let i = history.length - 1; i >= 0; i--) {
        if (history[i].Message) {
          errorMessage = String(history[i].Message)
          break
        }
      }
    }

    const hasError = history.some(item => item.Status === STACK_STATUS.error)

    return {id, status: data.Status, errorMessage, hasError}
  }

  async createStack(input: InputStack): Promise<Stack> {
    const swarm = await this.getSwarm(input.endpointId)

    const env = Object.entries(input.vars).map(([k, v]) => ({
      name: k,
      value: v
    }))

    const response = await this.client.post(
      '/stacks/create/swarm/string',
      {
        Name: input.name,
        SwarmID: swarm.id,
        StackFileContent: input.stack,
        Env: env,
        fromAppTemplate: false
      },
      {
        params: {
          endpointId: input.endpointId
        }
      }
    )

    return {
      id: response.data.Id,
      name: response.data.Name,
      resourceControl: {
        id: response.data.ResourceControl.Id
      }
    }
  }
}
