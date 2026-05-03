# Notification System — Full Guide

## 1. Big Picture (High-Level Overview)

The notification system ensures users never miss important events in Dyad, even when the app is hidden, minimized, or the user is viewing a different chat. It provides native OS-level notifications for three scenarios:

1. **Chat Completions** — When a chat response finishes in a background chat
2. **Agent Tool Consent** — When the local agent needs approval to use a tool
3. **MCP Tool Consent** — When an MCP (Model Context Protocol) server tool needs approval

### Key Concepts

- **Background Detection**: Notifications trigger when `!document.hasFocus() || isDifferentChat || document.visibilityState === "hidden"`
- **Smart Chat Switching**: Clicking a notification navigates directly to the relevant chat
- **Deduplication**: Tag-based deduplication prevents notification spam
- **Two-Tier System**: Informational notifications (completions) respect user preferences; Urgent notifications (consent) bypass preferences

### Why This Design?

| Notification Type     | Respects Toggle?  | Reason                                                       |
| --------------------- | ----------------- | ------------------------------------------------------------ |
| **Chat Completion**   | ✅ Yes            | Informational — user can check when convenient               |
| **Agent/MCP Consent** | ❌ No (always on) | **Blocking** — agent waits for user input, can't be disabled |

This distinction ensures critical blocking operations always notify, while optional updates respect user preferences.

---

## 2. End-to-End Flow

### Chat Completion Notification Flow

```
┌─────────────────┐     ┌──────────────────┐     ┌─────────────────┐
│   Chat Stream   │────▶│  Stream Completes │────▶│ notifyStreamCompletion()
│   Completes     │     │  (wasCancelled=false)│   │ (lib/notifications.ts)
└─────────────────┘     └──────────────────┘     └────────┬────────┘
                                                          │
                         ┌────────────────────────────────┘
                         │ dispatches CustomEvent
                         ▼
┌─────────────────────────────────────────────────────────────────────┐
│                     NotificationHandler (root.tsx)                   │
│  ┌─────────────────────────────────────────────────────────────────┐│
│  │ 1. Listen: window.addEventListener("dyad-stream-completion")      ││
│  │ 2. Check: notificationsEnabledRef.current && shouldNotify        ││
│  │    - shouldNotify = !hasFocus || isDifferentChat || hidden       ││
│  │ 3. Resolve: appName via resolveChatSummary() + cache/IPC         ││
│  │ 4. Show: new Notification(appName, { body, tag, autoClose })     ││
│  │ 5. On Click: systemClient.focusWindow() + selectChat()         ││
└─────────────────────────────────────────────────────────────────────┘
```

### Consent Request Notification Flow

```
┌─────────────────┐     ┌──────────────────┐     ┌─────────────────┐
│  Agent/MCP Tool │────▶│  Consent Needed  │────▶│  IPC Event      │
│  Invocation     │     │  (consent=ask)   │     │  mcp:consent    │
└─────────────────┘     └──────────────────┘     │  agent:consent  │
                                                  └────────┬────────┘
                                                           │
                                                           ▼
┌─────────────────────────────────────────────────────────────────────┐
│                     NotificationHandler (root.tsx)                   │
│  ┌─────────────────────────────────────────────────────────────────┐│
│  │ 1. Listen: ipc.events.agent.onConsentRequest()                  ││
│  │            ipc.events.mcp.onConsentRequest()                    ││
│  │ 2. Check: shouldNotify = !hasFocus || isDifferentChat           ││
│  │ 3. NO toggle check — consent is always urgent                  ││
│  │ 4. Fallback: If no OS permission → showWarning() in-app         ││
│  │ 5. Show: new Notification(appName, { body, requireInteraction })││
│  │ 6. On Click: systemClient.focusWindow() + selectChat()         ││
└─────────────────────────────────────────────────────────────────────┘
```

### Sequence Diagram

```mermaid
sequenceDiagram
    participant User
    participant BrowserWindow
    participant Renderer as Renderer Process
    participant Main as Main Process
    participant IPC as IPC Handlers

    %% Chat Completion Flow
    Note over Main: Chat stream completes
    Main->>Renderer: notifyStreamCompletion(chatId, title)
    Renderer->>Renderer: dispatch CustomEvent("dyad-stream-completion")
    Renderer->>Renderer: Check: notificationsEnabled? + focus/visibility
    alt Should Notify
        Renderer->>Renderer: resolveChatSummary(chatId)
        Renderer->>Renderer: new Notification(appName, {body, tag})
        User->>Renderer: Click Notification
        Renderer->>Main: systemClient.focusWindow()
        Main->>BrowserWindow: window.show() + window.focus()
        Renderer->>Renderer: selectChat({chatId, appId})
    end

    %% Consent Flow
    Note over Main: Agent tool needs consent
    Main->>Renderer: ipc.events.agent.onConsentRequest(payload)
    Renderer->>Renderer: Check: shouldNotify (no toggle check)
    alt OS Permission Granted
        Renderer->>Renderer: new Notification(appName, {body, requireInteraction: true})
        User->>Renderer: Click Notification
        Renderer->>Main: systemClient.focusWindow()
        Renderer->>Renderer: selectChat({chatId, appId})
    else OS Permission Denied
        Renderer->>Renderer: showWarning("Tool needs your approval...")
    end
```

---

## 3. Architecture & Design Decisions

### State Management Strategy

| Component                      | Strategy                                           | Purpose                                            |
| ------------------------------ | -------------------------------------------------- | -------------------------------------------------- |
| **Chat/App Resolution**        | TanStack Query cache + IPC fallback                | Fast local lookup, resilient to cold cache         |
| **Notification Deduplication** | `Map<string, Notification>` + `Map<string, Timer>` | Track active notifications and auto-close timers   |
| **Settings Access**            | `useRef` pattern for `notificationsEnabled`        | Avoid stale closures in long-lived event listeners |
| **Current Chat Tracking**      | `useRef` for `selectedChatId`                      | Same reason — refs don't trigger re-renders        |

### Why Cache-First + IPC Fallback?

```typescript
// chatUtils.ts
export async function resolveChatSummary(chatId, queryClient, options) {
  // 1. Try cache first (fast, no IPC)
  for (const [, cachedChats] of queryClient.getQueriesData(...)) {
    const found = cachedChats.find(c => c.id === chatId);
    if (found) return found;
  }

  // 2. Cache miss → single IPC call (not getChats(undefined)!)
  if (!options.cacheOnly) {
    const chat = await ipc.chat.getChat(chatId); // O(1), not O(n)
    return chat ? {...} : null;
  }
}
```

- **Performance**: Avoids fetching ALL chats when cache is cold
- **Resilience**: Works even after app restart (cache is cold, IPC fills it)
- **Consistency**: Uses same data source as rest of app

### Notification Detection Logic

```typescript
// root.tsx
const isDifferentChat =
  selectedChatIdRef.current !== null && // ← NEW: Null check prevents false positives
  selectedChatIdRef.current !== chatId;

const shouldNotify =
  !document.hasFocus() || // Window not focused
  isDifferentChat || // User in different chat
  document.visibilityState === "hidden"; // Tab not visible (multi-monitor)
```

**Why `visibilityState === "hidden"`?**

- User has Dyad visible on second monitor
- `hasFocus()` returns false (different monitor has focus)
- But user can SEE the chat, so notification is annoying
- `visibilityState === "visible"` means tab is visible, skip notification

### Auto-Close vs Persistent

```typescript
// Chat completions: auto-close after 10 seconds
showNativeNotification({ autoClose: true }); // 10s timer

// Consent requests: persistent until user acts
showNativeNotification({ requireInteraction: true }); // No auto-close
```

---

## 4. Code-Level Changes

### 4.1 New Files

| File                       | Purpose                                            |
| -------------------------- | -------------------------------------------------- |
| `src/lib/notifications.ts` | Simple dispatcher for completion events            |
| `src/lib/chatUtils.ts`     | Cache-first resolution utilities for chat/app data |

### 4.2 Modified Files

#### `src/routes/root.tsx`

**Changes**: Added `NotificationHandler` component

```typescript
// Before: No centralized notification handling
// After: Unified handler for all notification types

function NotificationHandler() {
  const notificationsEnabledRef = useRef(notificationsEnabled);
  const autoCloseTimersRef = useRef(new Map<string, Timer>());
  const notificationsRef = useRef(new Map<string, Notification>());

  // Three listeners:
  // 1. window.addEventListener("dyad-stream-completion") — Chat completions
  // 2. ipc.events.agent.onConsentRequest() — Agent consent
  // 3. ipc.events.mcp.onConsentRequest() — MCP consent
}
```

**Key Code**:

```typescript
const handleConsentRequest = useCallback(async (params) => {
  const isDifferentChat =
    id > 0 &&
    selectedChatIdRef.current !== null &&  // ← Null check fix
    selectedChatIdRef.current !== id;

  // NO notificationsEnabled check — consent is always urgent
  if (!shouldNotify) return;

  // Always show in-app warning if OS permission denied
  if (currentPermission !== "granted") {
    showWarning(`"${toolName}" needs your approval...`);
    return;
  }

  // Show OS notification with requireInteraction: true
  showNativeNotification({ requireInteraction: true });
}, [...]);
```

#### `src/hooks/useStreamChat.ts`

**Changes**: Simplified notification trigger

```typescript
// Before: Inline notification logic with cache lookups
// After: Single line dispatch
if (!response.wasCancelled) {
  notifyStreamCompletion(chatId, response.chatSummary);
}
```

#### `src/ipc/handlers/window_handlers.ts`

**Changes**: Added `focusWindow` handler

```typescript
createTypedHandler(systemContracts.focusWindow, async (event) => {
  const window = BrowserWindow.fromWebContents(event.sender);
  if (window.isMinimized()) window.restore();
  window.show(); // Ensures visible on macOS
  window.focus();
});
```

#### `src/ipc/types/system.ts`

**Changes**: Added `focusWindow` contract

```typescript
focusWindow: defineContract({
  channel: "window:focus",
  input: z.void(),
  output: z.void(),
}),
```

### 4.3 Core Logic Explained

#### Deduplication by Tag

```typescript
// Before creating new notification, close existing one with same tag
notificationsRef.current.get(tag)?.close();
const existingTimer = autoCloseTimersRef.current.get(tag);
if (existingTimer) clearTimeout(existingTimer);

const notification = new Notification(title, { body, tag });
notificationsRef.current.set(tag, notification);
```

**Why**: Prevents stacking 10 notifications for the same chat completion.

#### Cleanup on Close

```typescript
const cleanup = () => {
  notificationsRef.current.delete(tag);
  autoCloseTimersRef.current.delete(tag);
};

notification.onclose = cleanup;
notification.onclick = async () => {
  // ... navigate ...
  cleanup();
};
```

**Why**: Prevents memory leaks and orphaned timers.

---

## 5. Key Functions & Snippets

### `notifyStreamCompletion()` — Dispatcher

```typescript
// src/lib/notifications.ts
export function notifyStreamCompletion(chatId: number, title?: string) {
  window.dispatchEvent(
    new CustomEvent("dyad-stream-completion", {
      detail: { chatId, title },
    }),
  );
}
```

**Why CustomEvent?**

- Decouples stream completion from notification logic
- Allows multiple listeners (notifications, analytics, etc.)
- Works across React component boundaries

### `showNativeNotification()` — Renderer

```typescript
const showNativeNotification = useCallback(
  async (params) => {
    const { chatId, title, body, tag, requireInteraction, autoClose } = params;

    // Deduplication
    notificationsRef.current.get(tag)?.close();
    clearTimeout(autoCloseTimersRef.current.get(tag));

    const notification = new Notification(title, {
      body,
      tag,
      requireInteraction,
    });
    notificationsRef.current.set(tag, notification);

    if (autoClose) {
      const timer = setTimeout(() => {
        notification.close();
        cleanup();
      }, AUTO_CLOSE_MS); // 10_000
      autoCloseTimersRef.current.set(tag, timer);
    }

    notification.onclick = async () => {
      systemClient.focusWindow();
      window.focus();
      if (chatId > 0) {
        const appId = await resolveAppIdForChat(chatId, queryClient);
        if (appId) selectChatRef.current({ chatId, appId });
      }
      notification.close();
    };
  },
  [queryClient],
);
```

### `resolveChatSummary()` — Cache + IPC

```typescript
export async function resolveChatSummary(chatId, queryClient, options) {
  // 1. Cache search (fast)
  const caches = queryClient.getQueriesData<ChatSummary[]>({
    queryKey: queryKeys.chats.all,
  });
  for (const [, chats] of caches) {
    const found = chats?.find((c) => c.id === chatId);
    if (found) return found;
  }

  // 2. Cache miss → single IPC call
  if (!options.cacheOnly) {
    const chat = await ipc.chat.getChat(chatId);
    return chat
      ? {
          id: chat.id,
          appId: chat.appId,
          title: chat.title,
          createdAt: new Date(),
          chatMode: chat.chatMode,
        }
      : null;
  }

  return null;
}
```

---

## 6. Edge Cases Handled

| Edge Case                          | Handling                                                                       |
| ---------------------------------- | ------------------------------------------------------------------------------ |
| **Same chat, different monitor**   | `visibilityState === "hidden"` prevents notification when tab is visible       |
| **No chat selected (null)**        | `selectedChatIdRef.current !== null` prevents false "different chat" detection |
| **Global MCP tools (no chatId)**   | `chatId = 0` sentinel value, notification shows "Dyad" or server name          |
| **Cache cold after restart**       | IPC fallback in `resolveChatSummary` ensures navigation works                  |
| **Notification permission denied** | In-app `showWarning()` fallback for consent requests                           |
| **Rapid updates**                  | Tag-based deduplication closes previous notification                           |
| **User revokes OS permission**     | `completionPermissionPromptedRef` reset on `permission === "denied"`           |
| **Stale closures**                 | `useRef` pattern for `notificationsEnabled` and `selectedChatId`               |

---

## 7. How to Extend This Feature

### Adding a New Notification Type

1. **Define the trigger** (IPC event or CustomEvent):

```typescript
// In your feature file
export function notifyDeploymentComplete(appId: number, url: string) {
  window.dispatchEvent(
    new CustomEvent("dyad-deployment-complete", { detail: { appId, url } }),
  );
}
```

2. **Add listener in `NotificationHandler`**:

```typescript
// src/routes/root.tsx
useEffect(() => {
  const handler = async (event: CustomEvent) => {
    const { appId, url } = event.detail;
    if (!notificationsEnabledRef.current) return;

    const appName = await resolveAppNameForAppId(appId, queryClient);
    showNativeNotification({
      chatId: 0, // No chat context
      title: appName,
      body: `Deployed to ${url}`,
      tag: `dyad-deploy-${appId}`,
      autoClose: true,
    });
  };

  window.addEventListener("dyad-deployment-complete" as any, handler);
  return () =>
    window.removeEventListener("dyad-deployment-complete" as any, handler);
}, [queryClient, showNativeNotification]);
```

### Adding a New Consent Type

1. **Create IPC event contract** (similar to MCP/agent events)
2. **Emit from main process** when consent needed
3. **Add listener in `NotificationHandler`**:

```typescript
useEffect(() => {
  const unsubscribe = ipc.events.yourFeature.onConsentRequest(
    async (payload) => {
      handleConsentRequest({
        chatId: payload.chatId,
        toolName: payload.actionName,
        sourceLabel: "Your Feature",
        tagPrefix: "dyad-your-feature-consent",
      }).catch(console.error);
    },
  );
  return () => unsubscribe();
}, [handleConsentRequest]);
```

### Best Practices

1. **Always use `handleConsentRequest` for blocking operations** — it handles permission checks, fallbacks, and navigation
2. **Always use `showNativeNotification` for OS notifications** — it handles deduplication, timers, and cleanup
3. **Use `resolveAppIdForChat` for navigation** — it handles cache + IPC fallback
4. **Add `.catch(console.error)` to async IPC listeners** — prevents swallowed errors
5. **Use tags for deduplication** — format: `dyad-{type}-{id}`

---

## 8. Summary

The notification system provides a unified, robust mechanism for alerting users to important events:

- **Three notification types**: Chat completions (informational), Agent/MCP consent (urgent)
- **Smart triggering**: Respects focus, visibility, and current chat context
- **Reliable navigation**: Cache-first resolution with IPC fallback works even after restart
- **Clean architecture**: Single `NotificationHandler` component, reusable utilities
- **Edge case handling**: Null checks, deduplication, permission fallbacks, stale closure prevention

**Key Files**:

- `src/routes/root.tsx` — Main handler component
- `src/lib/notifications.ts` — Event dispatcher
- `src/lib/chatUtils.ts` — Cache + IPC resolution utilities
- `src/ipc/handlers/window_handlers.ts` — Window focus/restore
