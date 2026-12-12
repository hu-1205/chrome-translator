/**
 * 内存版 Chrome Extension API Mock 基座
 *
 * 覆盖：
 * - chrome.storage.sync / local / session + storage.onChanged 事件派发
 * - chrome.runtime.id / getURL / getManifest / sendMessage / onMessage / onInstalled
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

function deepClone<T>(value: T): T {
  if (value === undefined) return value;
  return structuredClone(value);
}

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
