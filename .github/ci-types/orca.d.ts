declare module 'orca' {
  export interface PluginRequests {}
  export interface PluginPanelEvents {}
  export type PluginRequestInput<K extends keyof PluginRequests> =
    PluginRequests[K] extends { input: infer I } ? I : undefined
  export type PluginRequestOutput<K extends keyof PluginRequests> =
    PluginRequests[K] extends { output: infer O } ? O : unknown
  export type Undeclared<N extends string, T> = N extends keyof T ? never : N
}

declare module 'orca/host' {
  export type JsonValue =
    | string
    | number
    | boolean
    | null
    | JsonValue[]
    | { [key: string]: JsonValue }
  export type Disposable = { dispose(): void }
}

declare module 'orca/worker' {
  import type { Disposable, JsonValue } from 'orca/host'
  import type {
    PluginPanelEvents,
    PluginRequestInput,
    PluginRequestOutput,
    PluginRequests,
    Undeclared
  } from 'orca'

  export type { Disposable, JsonValue }

  export interface OrcaWorkerApi {
    log(message: string): void
    readonly host: {
      has(method: string): boolean
      call(method: string, params?: unknown): Promise<any>
    }
    readonly storage: {
      get(key: string): Promise<JsonValue | null>
      set(key: string, value: JsonValue): Promise<void>
      delete(key: string): Promise<void>
      keys(): Promise<string[]>
    }
    readonly settings: {
      get(): Promise<Record<string, JsonValue>>
      set(key: string, value: JsonValue): Promise<void>
      onDidChange(handler: () => void): Disposable
    }
    readonly secrets: {
      get(key: string): Promise<string | null>
      set(key: string, value: string): Promise<void>
      delete(key: string): Promise<void>
    }
    readonly panels: {
      handle<K extends keyof PluginRequests>(
        name: K,
        handler: (
          input: PluginRequestInput<K>,
          ctx: unknown
        ) => PluginRequestOutput<K> | Promise<PluginRequestOutput<K>>
      ): Disposable
      handle<N extends string>(
        name: Undeclared<N, PluginRequests>,
        handler: (input: JsonValue | undefined, ctx: unknown) => unknown
      ): Disposable
      post<K extends keyof PluginPanelEvents>(name: K, payload: PluginPanelEvents[K]): void
      post<N extends string>(name: Undeclared<N, PluginPanelEvents>, payload?: JsonValue): void
    }
    readonly commands: {
      register(id: string, handler: (...args: any[]) => unknown): Disposable
    }
    readonly events: {
      on(event: string, handler: (payload: any) => void): Disposable
    }
  }
}

declare module 'orca/testing' {
  import type { JsonValue } from 'orca/host'
  import type {
    PluginRequestInput,
    PluginRequestOutput,
    PluginRequests,
    Undeclared
  } from 'orca'
  import type { OrcaWorkerApi } from 'orca/worker'

  export const assert: typeof import('node:assert/strict')
  export function describe(name: string, fn: () => unknown): Promise<void>
  export function test(name: string, fn: () => unknown): Promise<void>

  export interface MockHostRefusal {
    method: string
    code: string
    message: string
  }

  export interface MockHostOptions {
    capabilities?: readonly string[]
    settings?: Record<string, JsonValue>
    storage?: Record<string, JsonValue>
    secrets?: Record<string, string>
    results?: Record<string, unknown>
  }

  export interface MockHost {
    readonly calls: readonly { method: string; params: unknown }[]
    readonly refusals: readonly MockHostRefusal[]
    callsOf(method: string): unknown[]
    respond(method: string, result: unknown): void
    data(): {
      storage: Record<string, unknown>
      settings: Record<string, unknown>
      secrets: Record<string, unknown>
    }
  }

  export interface TestWorker {
    readonly host: MockHost
    readonly logs: readonly string[]
    readonly refusals: readonly MockHostRefusal[]
    readonly posts: readonly { event: string; payload?: unknown; panel?: string }[]
    command(commandId: string, args?: unknown): Promise<unknown>
    request<K extends keyof PluginRequests>(
      name: K,
      input?: PluginRequestInput<K>,
      caller?: { panel?: string }
    ): Promise<PluginRequestOutput<K>>
    request<N extends string>(
      name: Undeclared<N, PluginRequests>,
      input?: JsonValue,
      caller?: { panel?: string }
    ): Promise<unknown>
    emit(event: string, payload: unknown): Promise<void>
    deactivate(): Promise<void>
  }

  export function mockHost(options?: MockHostOptions): MockHost
  export function mountWorker(
    workerModule: { default?: (orca: OrcaWorkerApi) => unknown; deactivate?: () => unknown },
    options?: { host?: MockHost }
  ): Promise<TestWorker>
}
