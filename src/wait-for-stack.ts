import {PortainerError, StackState, STACK_STATUS} from './portainer'

// Ожидание итога выката стека.
//
// Portainer до 2.40 включительно выкатывает стек прямо внутри запроса
// PUT /stacks/{id} (и POST /stacks/create/swarm/string): ответ приходит, когда
// выкат закончен, и состояние стека уже Active (1), а при ошибке запрос сам
// падает. С 2.41 выкат идёт в фоне: запрос отвечает 200 сразу, у стека Status 3
// (выкатывается), а потом 1 (готов) или 4 (ошибка, текст в последней записи
// DeploymentStatus). Поэтому после запроса мы опрашиваем GET /stacks/{id}.
// Со старой версией первый же опрос видит 1 и ожидание заканчивается сразу.

export const DEFAULT_WAIT_TIMEOUT_MINUTES = 15
export const POLL_INTERVAL_MS = 10000

// Сколько опросов подряд может не получиться (обрыв, 5xx), прежде чем сдаться.
// Перезапуск Portainer посреди выката переводит зависший выкат в ошибку, так
// что дальше всё равно будет красный результат, но с понятным текстом.
const MAX_CONSECUTIVE_POLL_ERRORS = 12

// Предел длины текста ошибки Portainer в сообщении (бывают длинные выводы docker).
const MAX_ERROR_TEXT = 2000

export interface StackReader {
  getStackState(id: number, timeoutMs?: number): Promise<StackState>
}

export interface WaitOptions {
  timeoutMs: number
  intervalMs?: number
  stackName?: string
}

export interface WaitDeps {
  sleep(ms: number): Promise<unknown>
  now(): number
  info(message: string): void
  warning(message: string): void
}

function describe(stackId: number, stackName?: string): string {
  return stackName ? `${stackName} (id: ${stackId})` : `id: ${stackId}`
}

function truncate(text: string): string {
  return text.length > MAX_ERROR_TEXT
    ? `${text.slice(0, MAX_ERROR_TEXT)}… (обрезано)`
    : text
}

// Ошибка опроса, после которой имеет смысл повторить: нет ответа, перегрузка,
// ошибка сервера. Отказ в доступе, «не найден» и подобное — нет.
function isTransient(error: unknown): boolean {
  if (!(error instanceof PortainerError)) {
    return false
  }

  return (
    error.status === 0 ||
    error.status === 408 ||
    error.status === 429 ||
    error.status >= 500
  )
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export async function waitForStackDeployment(
  reader: StackReader,
  stackId: number,
  opts: WaitOptions,
  deps: WaitDeps
): Promise<void> {
  const intervalMs = opts.intervalMs || POLL_INTERVAL_MS
  const name = describe(stackId, opts.stackName)
  const startedAt = deps.now()
  const deadline = startedAt + opts.timeoutMs
  const timeoutMinutes = Math.round((opts.timeoutMs / 60000) * 10) / 10

  let polls = 0
  let pollErrors = 0
  let lastPollError = ''

  for (;;) {
    polls++
    let state: StackState | undefined

    try {
      // Один опрос не должен занимать больше 30 с и выходить за срок ожидания.
      const remaining = Math.max(deadline - deps.now(), 1000)
      state = await reader.getStackState(stackId, Math.min(30000, remaining))
      pollErrors = 0
    } catch (error) {
      if (!isTransient(error)) {
        throw new Error(
          `не удалось узнать состояние стека ${name}: ${errorText(error)}`
        )
      }

      pollErrors++
      lastPollError = errorText(error)

      if (pollErrors > MAX_CONSECUTIVE_POLL_ERRORS) {
        throw new Error(
          `Portainer не отвечает на запросы состояния стека ${name} ` +
            `(${pollErrors} раз подряд, последняя ошибка: ${lastPollError}). ` +
            'Выкат мог завершиться: проверьте стек в интерфейсе Portainer'
        )
      }

      deps.warning(
        `не удалось прочитать состояние стека ${name}: ${lastPollError}; ` +
          `повторим через ${Math.round(intervalMs / 1000)} с`
      )
    }

    if (state) {
      switch (state.status) {
        case STACK_STATUS.active:
          // Раз в минуту Portainer 2.45 переводит стек с ошибкой обратно в 1,
          // если его сервисы работают, а работать могут и старые: выкат упал,
          // не дойдя до них. Между двумя опросами мы такую ошибку не увидим,
          // но в истории выката она остаётся.
          if (state.hasError) {
            throw new Error(
              `выкат стека ${name} закончился ошибкой, хотя сейчас стек работает ` +
                `(Status=1; возможно, на прежних сервисах): ${
                  state.errorMessage
                    ? truncate(state.errorMessage)
                    : 'текста ошибки в ответе нет, смотрите журнал Portainer'
                }`
            )
          }

          deps.info(
            `стек ${name} выкачен (Status=1, ожидание ${Math.round(
              (deps.now() - startedAt) / 1000
            )} с)`
          )
          return

        case STACK_STATUS.error:
          throw new Error(
            `Portainer не смог выкатить стек ${name} (Status=4): ${
              state.errorMessage
                ? truncate(state.errorMessage)
                : 'текста ошибки в ответе нет, смотрите журнал Portainer'
            }`
          )

        case STACK_STATUS.inactive:
          // После обновления Portainer всегда оставляет стек работающим (в
          // 2.39 ставит Status=1 безусловно, в 2.45 — 3, а по итогу 1). Если
          // всё же пришёл 2, стек остановили, и результат не то, что мы
          // просили выкатить.
          throw new Error(
            `после выката стек ${name} остановлен (Status=2), ожидали Status=1 — ` +
              'проверьте стек в интерфейсе Portainer'
          )

        case STACK_STATUS.deploying: {
          if (polls === 1 || polls % 6 === 0) {
            deps.info(
              `стек ${name} выкатывается (Status=3), прошло ${Math.round(
                (deps.now() - startedAt) / 1000
              )} с, ждём до ${timeoutMinutes} мин`
            )
          }
          break
        }

        default:
          throw new Error(
            `неизвестное состояние стека ${name}: Status=${state.status}`
          )
      }
    }

    const left = deadline - deps.now()
    if (left <= 0) {
      const last = state
        ? `последний Status=${state.status}`
        : `последняя ошибка опроса: ${lastPollError}`

      throw new Error(
        `выкат стека ${name} не завершился за ${timeoutMinutes} мин (${last}). ` +
          'Portainer продолжает выкат в фоне: проверьте стек в его интерфейсе. ' +
          'Если Status=3 не меняется и дальше, выкат завис: Portainer нужно перезапустить. ' +
          'Срок ожидания задаёт параметр wait-timeout-minutes'
      )
    }

    await deps.sleep(Math.min(intervalMs, left))
  }
}
