import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { OverlayHandle } from "@earendil-works/pi-tui";
import {
  getRefineOverlayOptions,
  RefineOverlayComponent,
  type RefineLayoutMode,
} from "./overlay.ts";
import { createRefineThread, type RefineThread } from "./thread.ts";

interface OverlayRuntime {
  handle?: OverlayHandle;
  component?: RefineOverlayComponent;
  close: () => void;
  closed: boolean;
}

export default function refine(pi: ExtensionAPI) {
  let thread: RefineThread | undefined;
  let overlayRuntime: OverlayRuntime | undefined;
  let openingPromise: Promise<void> | undefined;
  let widthMode: RefineLayoutMode = "window";
  let heightMode: RefineLayoutMode = "window";
  let epoch = 0;
  let lastCtx: ExtensionContext | undefined;

  function syncBackgroundStatus(ctx?: ExtensionContext, appliedMessage?: string): void {
    const activeCtx = ctx ?? lastCtx;
    if (!activeCtx) return;
    if (appliedMessage) {
      activeCtx.ui.setStatus("refine", appliedMessage);
      return;
    }
    if (!thread || thread.disposed) {
      activeCtx.ui.setStatus("refine", undefined);
      return;
    }
    if (overlayRuntime && !overlayRuntime.closed) {
      const focused = overlayRuntime.handle?.isFocused() ?? true;
      activeCtx.ui.setStatus(
        "refine",
        focused ? undefined : "Refine 悬浮中 · Alt+r 切回",
      );
      return;
    }
    const state = thread.busy ? "生成中" : `v${thread.versionNumber}`;
    activeCtx.ui.setStatus("refine", `Refine · ${state} · Alt+r 恢复`);
  }

  function closeOverlay(ctx?: ExtensionContext, appliedMessage?: string): void {
    const runtime = overlayRuntime;
    overlayRuntime = undefined;
    if (runtime && !runtime.closed) {
      runtime.close();
    }
    syncBackgroundStatus(ctx, appliedMessage);
  }

  function resetAll(ctx: ExtensionContext): void {
    epoch += 1;
    closeOverlay(ctx);
    thread?.dispose();
    thread = undefined;
    ctx.ui.setStatus("refine", undefined);
  }

  function bindThreadUpdates(activeThread: RefineThread): void {
    activeThread.onUpdate = () => {
      if (activeThread.disposed) return;
      if (overlayRuntime && !overlayRuntime.closed) {
        overlayRuntime.component?.refresh();
      } else {
        syncBackgroundStatus();
      }
    };
  }

  async function recreateThreadInPlace(ctx: ExtensionContext): Promise<RefineThread | undefined> {
    const currentEpoch = ++epoch;
    const nextThread = await createRefineThread(ctx, pi);
    if (currentEpoch !== epoch) {
      nextThread.dispose();
      return undefined;
    }
    const previous = thread;
    thread = nextThread;
    bindThreadUpdates(nextThread);
    nextThread.notice = "已新建讨论（已同步主会话最新上下文）";
    if (overlayRuntime && !overlayRuntime.closed && overlayRuntime.component) {
      overlayRuntime.component.replaceThread(nextThread);
    }
    previous?.dispose();
    syncBackgroundStatus(ctx);
    return nextThread;
  }

  function openOverlay(ctx: ExtensionContext, activeThread: RefineThread): void {
    if (overlayRuntime && !overlayRuntime.closed) {
      overlayRuntime.handle?.setHidden(false);
      overlayRuntime.handle?.focus();
      if (overlayRuntime.component) {
        overlayRuntime.component.focused = true;
        overlayRuntime.component.refresh();
      }
      syncBackgroundStatus(ctx);
      return;
    }

    const runtime: OverlayRuntime = {
      closed: false,
      close: () => {
        runtime.closed = true;
      },
    };
    overlayRuntime = runtime;

    void ctx.ui
      .custom<void>(
        (tui, theme, keys, done) => {
          const finish = () => {
            if (runtime.closed) return;
            runtime.closed = true;
            if (overlayRuntime === runtime) {
              overlayRuntime = undefined;
            }
            done();
          };
          runtime.close = finish;

          const component = new RefineOverlayComponent(tui, theme, keys, activeThread, {
            getWidthMode: () => widthMode,
            getHeightMode: () => heightMode,
            getOverlayBounds: () => runtime.handle?.getBounds(),
            isMainStale: () => {
              const current = thread;
              return Boolean(current && ctx.sessionManager.getLeafId() !== current.leafId);
            },
            isImagesBlocked: () => {
              const getter = (pi as { getSettings?: () => { images?: { blockImages?: boolean } } })
                .getSettings;
              return typeof getter === "function" && getter().images?.blockImages === true;
            },
            onTerminalInput: (listener) => ctx.ui.onTerminalInput(listener),
            getMainEditorText: () => ctx.ui.getEditorText(),
            applyToMainEditor: (text, versionNumber) => {
              ctx.ui.setEditorText(text);
              closeOverlay(ctx, `Refine v${versionNumber} 已回填 · 未发送`);
            },
            onNewThread: async () => {
              await recreateThreadInPlace(ctx);
            },
            onDismiss: () => {
              closeOverlay(ctx);
            },
            onFocus: () => {
              runtime.handle?.focus();
              component.focused = true;
              component.refresh();
              syncBackgroundStatus(ctx);
            },
            onUnfocus: () => {
              runtime.handle?.unfocus();
              component.focused = false;
              component.refresh();
              syncBackgroundStatus(ctx);
            },
            onToggleWidth: () => {
              const wasFocused = runtime.handle?.isFocused() ?? true;
              widthMode = widthMode === "window" ? "full" : "window";
              closeOverlay(ctx);
              if (thread && !thread.disposed) {
                openOverlay(ctx, thread);
                if (!wasFocused && overlayRuntime?.handle && overlayRuntime.component) {
                  overlayRuntime.handle.unfocus();
                  overlayRuntime.component.focused = false;
                  overlayRuntime.component.refresh();
                  syncBackgroundStatus(ctx);
                }
              }
            },
            onToggleHeight: () => {
              heightMode = heightMode === "window" ? "full" : "window";
              component.refresh();
            },
          });

          runtime.component = component;
          component.focused = runtime.handle?.isFocused() ?? true;
          if (runtime.closed) {
            done();
          }
          return component;
        },
        {
          overlay: true,
          overlayOptions: getRefineOverlayOptions(widthMode),
          onHandle: (handle) => {
            runtime.handle = handle;
            if (runtime.closed) {
              handle.hide();
              return;
            }
            handle.focus();
            if (runtime.component) {
              runtime.component.focused = true;
              runtime.component.refresh();
            }
            syncBackgroundStatus(ctx);
          },
        },
      )
      .catch((error) => {
        if (overlayRuntime === runtime) {
          overlayRuntime = undefined;
        }
        ctx.ui.notify(
          `Refine: ${error instanceof Error ? error.message : String(error)}`,
          "error",
        );
      });
  }

  async function handleOpen(
    ctx: ExtensionContext,
    rawArgs = "",
    fromShortcut = false,
  ): Promise<void> {
    lastCtx = ctx;
    if (ctx.mode !== "tui") {
      ctx.ui.notify("Refine 仅支持 Pi 交互终端", "warning");
      return;
    }

    const args = rawArgs.trim();
    if (args === "--reset") {
      if (!thread) {
        ctx.ui.notify("Refine 当前没有进行中的讨论", "info");
        return;
      }
      const hadOverlay = Boolean(overlayRuntime && !overlayRuntime.closed);
      if (hadOverlay) {
        closeOverlay(ctx);
      }
      const confirmed = await ctx.ui.confirm("清空 Refine？", "丢弃本次讨论及所有草稿");
      if (confirmed) {
        resetAll(ctx);
      } else if (hadOverlay && thread && !thread.disposed) {
        openOverlay(ctx, thread);
      }
      return;
    }

    const forceNew = args === "--new" || args.startsWith("--new ");
    const cleanArgs = forceNew ? args.slice("--new".length).trim() : args;

    // 弹窗已打开时按快捷键，在 Refine 与主会话之间无缝切换焦点，不关闭弹窗。
    if (fromShortcut && overlayRuntime && !overlayRuntime.closed && overlayRuntime.handle) {
      const handle = overlayRuntime.handle;
      const component = overlayRuntime.component;
      handle.setHidden(false);
      if (handle.isFocused()) {
        handle.unfocus();
        if (component) {
          component.focused = false;
          component.refresh();
        }
      } else {
        handle.focus();
        if (component) {
          component.focused = true;
          component.refresh();
        }
      }
      syncBackgroundStatus(ctx);
      return;
    }

    if (openingPromise) {
      await openingPromise;
      return;
    }

    const task = (async () => {
      try {
        const currentEpoch = forceNew ? ++epoch : epoch;
        const isFresh = forceNew || !thread;
        const previous = forceNew ? thread : undefined;
        const activeThread = forceNew
          ? await createRefineThread(ctx, pi)
          : (thread ?? (await createRefineThread(ctx, pi)));
        if (currentEpoch !== epoch) {
          activeThread.dispose();
          return;
        }
        thread = activeThread;
        bindThreadUpdates(activeThread);
        if (forceNew) {
          activeThread.notice = "已新建讨论（已同步主会话最新上下文）";
        }
        if (overlayRuntime && !overlayRuntime.closed && overlayRuntime.component && forceNew) {
          overlayRuntime.component.replaceThread(activeThread);
        }
        previous?.dispose();

        const initialPrompt =
          cleanArgs ||
          (isFresh && fromShortcut && activeThread.initialMainInput.trim()
            ? activeThread.initialMainInput.trim()
            : "");

        openOverlay(ctx, activeThread);

        if (initialPrompt) {
          if (activeThread.busy || activeThread.pendingInput.trim()) {
            const merged = [activeThread.pendingInput.trim(), initialPrompt]
              .filter(Boolean)
              .join("\n");
            if (overlayRuntime?.component) {
              overlayRuntime.component.setPendingInput(merged);
            } else {
              activeThread.pendingInput = merged;
            }
          } else {
            void activeThread.send(initialPrompt);
          }
        }
      } catch (error) {
        ctx.ui.notify(
          `Refine: ${error instanceof Error ? error.message : String(error)}`,
          "error",
        );
      }
    })();

    openingPromise = task;
    try {
      await task;
    } finally {
      if (openingPromise === task) {
        openingPromise = undefined;
      }
    }
  }

  pi.on("session_shutdown", (_, ctx) => resetAll(ctx));
  pi.on("session_tree", (_, ctx) => resetAll(ctx));

  pi.registerCommand("refine", {
    description: "打开 Refine 浮窗讨论提示词 · /refine [内容] · /refine --new [内容] · /refine --reset",
    handler: (args, ctx) => handleOpen(ctx, args, false),
  });

  pi.registerShortcut("alt+r", {
    description: "打开 Refine 浮窗，或在 Refine 与主会话间切焦点",
    handler: (ctx) => handleOpen(ctx, "", true),
  });

  pi.registerShortcut("ctrl+alt+r", {
    description: "打开 Refine 浮窗，或在 Refine 与主会话间切焦点（备用键）",
    handler: (ctx) => handleOpen(ctx, "", true),
  });
}
