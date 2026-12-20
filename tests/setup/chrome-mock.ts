/**
 * 内存版 Chrome Extension API Mock 基座
 *
 * 覆盖：
 * - chrome.storage.sync / local / session + storage.onChanged 事件派发
 * - chrome.runtime.id / getURL / getManifest / sendMessage / onMessage / onInstalled
 * - chrome.runtime.connect / onConnect（长连接端口，见 MockPort）
 * - chrome.tabs / chrome.contextMenus / chrome.commands / chrome.permissions
 * - WXT 全局宏 defineBackground（使 background.ts 可在单测中直接导入验证）
 */

import { beforeEach, vi } from 'vitest';

export const TEST_EXTENSION_ID = 'test-xiaohu-translator-id';
export const TEST_EXTENSION_ORIGIN = `chrome-extension://${TEST_EXTENSION_ID}/`;

type StorageAreaName = 'sync' | 'local' | 'session';
type StorageChangeListener = (
  changes: Record<string, chrome.storage.StorageChange>,
  areaName: StorageAreaName,
) => void;
type RuntimeMessageListener = (
  message: unknown,
  sender: chrome.runtime.MessageSender,
  sendResponse: (response?: unknown) => void,
) => boolean | void;
type ConnectListener = (port: chrome.runtime.Port) => void;

function deepClone<T>(value: T): T {
  if (value === undefined) return value;
  return structuredClone(value);
}

/** 最小事件替身：与 chrome 的事件对象一样只暴露 addListener / removeListener */
function createMockEvent<TArgs extends unknown[]>(): {
  addListener: ReturnType<typeof vi.fn>;
  removeListener: ReturnType<typeof vi.fn>;
  hasListeners: () => boolean;
  dispatch: (...args: TArgs) => void;
} {
  const listeners = new Set<(...args: TArgs) => void>();
  return {
    addListener: vi.fn((fn: (...args: TArgs) => void) => listeners.add(fn)),
    removeListener: vi.fn((fn: (...args: TArgs) => void) => listeners.delete(fn)),
    hasListeners: () => listeners.size > 0,
    dispatch: (...args: TArgs) => {
      for (const listener of Array.from(listeners)) listener(...args);
    },
  };
}

/**
 * 最小 chrome.runtime.Port 替身。
 * createPortPair 创建互连的两端：contentEnd 归调用方（内容脚本），backgroundEnd 交给 onConnect 监听器。
 * postMessage 的消息在微任务里送达对端；任意一端 disconnect 后两端都会在微任务里触发 onDisconnect
 */
export class MockPort {
  readonly name: string;
  readonly sender: chrome.runtime.MessageSender | undefined;
  readonly onMessage = createMockEvent<[message: unknown]>();
  readonly onDisconnect = createMockEvent<[]>();
  connected = true;
  /** 本端已经发出的消息，按发送顺序 */
  readonly posted: unknown[] = [];
  private peer: MockPort | null = null;

  constructor(name: string, sender?: chrome.runtime.MessageSender) {
    this.name = name;
    this.sender = sender;
  }

  postMessage(message: unknown): void {
    if (!this.connected) throw new Error('Attempting to use a disconnected port');
    this.posted.push(message);
    this.peer?.receive(message);
  }

  disconnect(): void {
    if (!this.connected) return;
    this.connected = false;
    const peer = this.peer;
    if (peer) peer.connected = false;
    queueMicrotask(() => {
      this.onDisconnect.dispatch();
      peer?.onDisconnect.dispatch();
    });
  }

  /** 对端发来一条消息：由另一端的 postMessage 调用 */
  private receive(message: unknown): void {
    queueMicrotask(() => {
      if (this.connected) this.onMessage.dispatch(message);
    });
  }

  /** 测试辅助：直接当作本端收到了一条消息（模拟对端发来） */
  emitMessage(message: unknown): void {
    if (!this.connected) return;
    this.onMessage.dispatch(message);
  }

  /** 测试辅助：对端（backgroundEnd 的对端是 contentEnd，反之亦然） */
  get otherEnd(): MockPort | null {
    return this.peer;
  }

  static pair(name: string, sender?: chrome.runtime.MessageSender): { contentEnd: MockPort; backgroundEnd: MockPort } {
    const contentEnd = new MockPort(name);
    const backgroundEnd = new MockPort(name, sender);
    contentEnd.peer = backgroundEnd;
    backgroundEnd.peer = contentEnd;
    return { contentEnd, backgroundEnd };
  }
}

/** 内容脚本发起连接时后台看到的 sender */
const CONTENT_SCRIPT_SENDER: chrome.runtime.MessageSender = {
  id: TEST_EXTENSION_ID,
  tab: { id: 1 } as chrome.tabs.Tab,
  url: 'https://example.com/page',
};

interface MockStorageArea {
  store: Record<string, unknown>;
  get: ReturnType<typeof vi.fn>;
  set: ReturnType<typeof vi.fn>;
  remove: ReturnType<typeof vi.fn>;
  clear: ReturnType<typeof vi.fn>;
}

export interface ChromeMockController {
  areas: Record<StorageAreaName, MockStorageArea>;
  storageChangeListeners: Set<StorageChangeListener>;
  runtimeMessageListeners: Set<RuntimeMessageListener>;
  /** background 通过 runtime.onConnect 注册的监听器 */
  connectListeners: Set<ConnectListener>;
  /** runtime.connect 创建的端口（内容脚本这一端），按创建顺序 */
  createdPorts: MockPort[];
  onInstalledListeners: Set<() => void>;
  tabsRemovedListeners: Set<(tabId: number) => void>;
  contextMenuClickedListeners: Set<
    (info: chrome.contextMenus.OnClickData, tab?: chrome.tabs.Tab) => void
  >;
  commandListeners: Set<(command: string) => void>;
  grantedOrigins: Set<string>;
  reset(): void;
  /** 向已注册的 background onMessage 监听器派发消息并等待异步响应 */
  dispatchRuntimeMessage<T = unknown>(
    message: unknown,
    sender?: Partial<chrome.runtime.MessageSender>,
  ): Promise<T>;
  /** 创建一对互连的端口但不触发 onConnect 监听器；鉴权类用例需要自定义 sender */
  createPortPair(
    name: string,
    sender?: Partial<chrome.runtime.MessageSender>,
  ): { contentEnd: MockPort; backgroundEnd: MockPort };
}

function createStorageArea(
  areaName: StorageAreaName,
  changeListeners: Set<StorageChangeListener>,
): MockStorageArea {
  const area: MockStorageArea = {
    store: {},
    get: vi.fn(async (keys?: string | string[] | Record<string, unknown> | null) => {
      if (keys === null || keys === undefined) {
        return deepClone(area.store);
      }
      if (typeof keys === 'string') {
        return keys in area.store ? { [keys]: deepClone(area.store[keys]) } : {};
      }
      if (Array.isArray(keys)) {
        const out: Record<string, unknown> = {};
        for (const k of keys) {
          if (k in area.store) out[k] = deepClone(area.store[k]);
        }
        return out;
      }
      const out: Record<string, unknown> = {};
      for (const [k, fallback] of Object.entries(keys)) {
        out[k] = k in area.store ? deepClone(area.store[k]) : deepClone(fallback);
      }
      return out;
    }),
    set: vi.fn(async (items: Record<string, unknown>) => {
      const changes: Record<string, chrome.storage.StorageChange> = {};
      for (const [k, v] of Object.entries(items)) {
        const oldValue = k in area.store ? deepClone(area.store[k]) : undefined;
        const newValue = deepClone(v);
        area.store[k] = newValue;
        changes[k] = { oldValue, newValue };
      }
      if (Object.keys(changes).length > 0) {
        for (const listener of changeListeners) {
          listener(changes, areaName);
        }
      }
    }),
    remove: vi.fn(async (keys: string | string[]) => {
      const list = Array.isArray(keys) ? keys : [keys];
      const changes: Record<string, chrome.storage.StorageChange> = {};
      for (const k of list) {
        if (k in area.store) {
          changes[k] = { oldValue: deepClone(area.store[k]), newValue: undefined };
          delete area.store[k];
        }
      }
      if (Object.keys(changes).length > 0) {
        for (const listener of changeListeners) {
          listener(changes, areaName);
        }
      }
    }),
    clear: vi.fn(async () => {
      const changes: Record<string, chrome.storage.StorageChange> = {};
      for (const [k, v] of Object.entries(area.store)) {
        changes[k] = { oldValue: deepClone(v), newValue: undefined };
      }
      area.store = {};
      if (Object.keys(changes).length > 0) {
        for (const listener of changeListeners) {
          listener(changes, areaName);
        }
      }
    }),
  };
  return area;
}

export function createChromeMock(): ChromeMockController {
  const storageChangeListeners = new Set<StorageChangeListener>();
  const runtimeMessageListeners = new Set<RuntimeMessageListener>();
  const connectListeners = new Set<ConnectListener>();
  const createdPorts: MockPort[] = [];
  const onInstalledListeners = new Set<() => void>();
  const tabsRemovedListeners = new Set<(tabId: number) => void>();
  const contextMenuClickedListeners = new Set<
    (info: chrome.contextMenus.OnClickData, tab?: chrome.tabs.Tab) => void
  >();
  const commandListeners = new Set<(command: string) => void>();
  const grantedOrigins = new Set<string>();

  const areas: Record<StorageAreaName, MockStorageArea> = {
    sync: createStorageArea('sync', storageChangeListeners),
    local: createStorageArea('local', storageChangeListeners),
    session: createStorageArea('session', storageChangeListeners),
  };

  const controller: ChromeMockController = {
    areas,
    storageChangeListeners,
    runtimeMessageListeners,
    connectListeners,
    createdPorts,
    onInstalledListeners,
    tabsRemovedListeners,
    contextMenuClickedListeners,
    commandListeners,
    grantedOrigins,
    reset() {
      areas.sync.store = {};
      areas.local.store = {};
      areas.session.store = {};
      areas.sync.get.mockClear();
      areas.sync.set.mockClear();
      areas.local.get.mockClear();
      areas.local.set.mockClear();
      areas.session.get.mockClear();
      areas.session.set.mockClear();
      storageChangeListeners.clear();
      grantedOrigins.clear();
      createdPorts.length = 0;
    },
    dispatchRuntimeMessage<T = unknown>(
      message: unknown,
      sender: Partial<chrome.runtime.MessageSender> = {},
    ): Promise<T> {
      const fullSender: chrome.runtime.MessageSender = {
        id: TEST_EXTENSION_ID,
        ...sender,
      };
      return new Promise<T>((resolve, reject) => {
        let handled = false;
        for (const listener of runtimeMessageListeners) {
          const keepOpen = listener(message, fullSender, (resp) => {
            handled = true;
            resolve(resp as T);
          });
          if (keepOpen === true) {
            handled = true;
          }
        }
        if (!handled) {
          reject(new Error('No runtime.onMessage listener handled the message'));
        }
      });
    },
    createPortPair(
      name: string,
      sender: Partial<chrome.runtime.MessageSender> = {},
    ): { contentEnd: MockPort; backgroundEnd: MockPort } {
      return MockPort.pair(name, { ...CONTENT_SCRIPT_SENDER, ...sender });
    },
  };

  const chromeMock = {
    storage: {
      sync: areas.sync,
      local: areas.local,
      session: areas.session,
      onChanged: {
        addListener: vi.fn((fn: StorageChangeListener) => storageChangeListeners.add(fn)),
        removeListener: vi.fn((fn: StorageChangeListener) => storageChangeListeners.delete(fn)),
      },
    },
    runtime: {
      id: TEST_EXTENSION_ID,
      getURL: vi.fn((path = '') => `${TEST_EXTENSION_ORIGIN}${path.replace(/^\/+/, '')}`),
      getManifest: vi.fn(() => ({ version: '0.1.0', name: '小胡翻译' })),
      openOptionsPage: vi.fn(async () => undefined),
      sendMessage: vi.fn(async (message: unknown) => {
        if (runtimeMessageListeners.size > 0) {
          return controller.dispatchRuntimeMessage(message);
        }
        return { ok: true, data: null };
      }),
      onMessage: {
        addListener: vi.fn((fn: RuntimeMessageListener) => runtimeMessageListeners.add(fn)),
        removeListener: vi.fn((fn: RuntimeMessageListener) => runtimeMessageListeners.delete(fn)),
      },
      // 长连接：与真实行为一致，后台没有任何 onConnect 监听器时端口立即断开
      connect: vi.fn(({ name = '' }: { name?: string } = {}): chrome.runtime.Port => {
        const pair = controller.createPortPair(name);
        createdPorts.push(pair.contentEnd);
        if (connectListeners.size === 0) {
          queueMicrotask(() => pair.contentEnd.disconnect());
          return pair.contentEnd as unknown as chrome.runtime.Port;
        }
        for (const listener of Array.from(connectListeners)) {
          listener(pair.backgroundEnd as unknown as chrome.runtime.Port);
        }
        return pair.contentEnd as unknown as chrome.runtime.Port;
      }),
      onConnect: {
        addListener: vi.fn((fn: ConnectListener) => connectListeners.add(fn)),
        removeListener: vi.fn((fn: ConnectListener) => connectListeners.delete(fn)),
      },
      onInstalled: {
        addListener: vi.fn((fn: () => void) => onInstalledListeners.add(fn)),
        removeListener: vi.fn((fn: () => void) => onInstalledListeners.delete(fn)),
      },
    },
    tabs: {
      query: vi.fn(async () => []),
      create: vi.fn(async () => ({ id: 99 })),
      sendMessage: vi.fn(async () => ({ ok: true })),
      onRemoved: {
        addListener: vi.fn((fn: (tabId: number) => void) => tabsRemovedListeners.add(fn)),
        removeListener: vi.fn((fn: (tabId: number) => void) => tabsRemovedListeners.delete(fn)),
      },
      onUpdated: createMockEvent<[tabId: number, changeInfo: chrome.tabs.TabChangeInfo, tab: chrome.tabs.Tab]>(),
    },
    contextMenus: {
      removeAll: vi.fn(async () => undefined),
      create: vi.fn(() => 'menu-id'),
      onClicked: {
        addListener: vi.fn(
          (fn: (info: chrome.contextMenus.OnClickData, tab?: chrome.tabs.Tab) => void) =>
            contextMenuClickedListeners.add(fn),
        ),
      },
    },
    commands: {
      onCommand: {
        addListener: vi.fn((fn: (command: string) => void) => commandListeners.add(fn)),
      },
    },
    permissions: {
      contains: vi.fn(async ({ origins = [] }: { origins?: string[] }) =>
        origins.every((o) => grantedOrigins.has(o)),
      ),
      request: vi.fn(async ({ origins = [] }: { origins?: string[] }) => {
        for (const o of origins) grantedOrigins.add(o);
        return true;
      }),
    },
  };

  Object.defineProperty(globalThis, 'chrome', {
    value: chromeMock,
    writable: true,
    configurable: true,
  });

  // 兼容 WXT defineBackground 自动导入全局函数
  Object.defineProperty(globalThis, 'defineBackground', {
    value: (main: () => void) => {
      main();
      return main;
    },
    writable: true,
    configurable: true,
  });

  return controller;
}

export const chromeMock = createChromeMock();

beforeEach(() => {
  chromeMock.reset();
});
