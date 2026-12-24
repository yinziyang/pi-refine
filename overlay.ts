import {
  getSelectListTheme,
  UserMessageComponent,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  Container,
  CURSOR_MARKER,
  Editor,
  Key,
  matchesKey,
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Focusable,
  type OverlayOptions,
  type TUI,
  type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import {
  cleanTerminalText,
  extractNumberedOptions,
  type RefineThread,
} from "./thread.ts";

export type RefineLayoutMode = "window" | "full";

const TOP_MARGIN_ROWS = 1;
const MIN_BODY_ROWS = 4;
const MAX_CHAT_EDITOR_LINES = 4;
const DUAL_PANE_MIN_INNER_WIDTH = 84;

const HEIGHT_PRESETS: Record<
  RefineLayoutMode,
  { percent: number; floor: number; max?: number; reservedRows: number }
> = {
  // 默认浮窗最多占 32 行，并在顶部与底部为主会话保留可见空间。
  window: { percent: 78, floor: 16, max: 32, reservedRows: TOP_MARGIN_ROWS + 2 },
  full: { percent: 100, floor: 12, reservedRows: TOP_MARGIN_ROWS },
};

/**
 * 计算当前布局模式下 Refine 浮窗应占用的终端总行数。
 */
export function getRefineDialogRows(
  mode: RefineLayoutMode,
  terminalRows?: number,
): number {
  const rows =
    typeof terminalRows === "number" && Number.isFinite(terminalRows) && terminalRows > 0
      ? Math.floor(terminalRows)
      : 30;
  const preset = HEIGHT_PRESETS[mode];
  const ceiling = Math.max(10, rows - preset.reservedRows);
  const limit = preset.max === undefined ? ceiling : Math.min(ceiling, preset.max);
  const requested = Math.floor((rows * preset.percent) / 100);
  return Math.min(limit, Math.max(Math.min(preset.floor, limit), requested));
}

/**
 * 构造 Pi Overlay 定位配置，默认顶部居中悬浮并启用非捕获模式以支持切回主会话。
 */
export function getRefineOverlayOptions(widthMode: RefineLayoutMode): OverlayOptions {
  const base: OverlayOptions = {
    minWidth: 68,
    maxHeight: "100%",
    anchor: "top-center",
    nonCapturing: true,
  };
  if (widthMode === "full") {
    return { ...base, width: "100%", margin: { top: TOP_MARGIN_ROWS } };
  }
  return {
    ...base,
    width: "78%",
    margin: { top: TOP_MARGIN_ROWS, left: 2, right: 2 },
  };
}

type OverlaySubMode =
  | { kind: "chat" }
  | { kind: "edit"; title: string }
  | { kind: "pick"; options: string[]; selectedIndex: number }
  | { kind: "versions"; selectedIndex: number }
  | { kind: "confirmNew"; selectedIndex: number }
  | {
      kind: "applyConfirm";
      stage: "stale" | "conflict";
      beforeMainText: string;
      selectedIndex: number;
    };

export interface RefineOverlayCallbacks {
  getWidthMode: () => RefineLayoutMode;
  getHeightMode: () => RefineLayoutMode;
  isMainStale: () => boolean;
  getMainEditorText: () => string;
  applyToMainEditor: (text: string, versionNumber: number) => void;
  onNewThread: () => Promise<void>;
  onDismiss: () => void;
  onUnfocus: () => void;
  onToggleWidth: () => void;
  onToggleHeight: () => void;
}

/**
 * 按精确终端显示宽度裁剪并右侧补齐空格，保留 ANSI 样式序列与零宽光标标记。
 */
function fitWidth(line: string, width: number): string {
  if (width <= 0) return "";
  const clipped = truncateToWidth(line, width, "");
  return clipped + " ".repeat(Math.max(0, width - visibleWidth(clipped)));
}

/**
 * 将左对齐与右对齐两段文案拼到指定显示宽度内，宽度不足时自动省略右侧附加信息。
 */
function alignPair(left: string, right: string, width: number): string {
  if (width <= 0) return "";
  const rightWidth = visibleWidth(right);
  if (right && visibleWidth(left) + rightWidth + 2 <= width) {
    return fitWidth(left, width - rightWidth) + right;
  }
  return fitWidth(left, width);
}

/**
 * 在最大显示行数内截取围绕硬件光标的编辑器视口，保证多行输入时光标始终可见。
 */
function sliceEditorLines(lines: string[], maxLines: number): string[] {
  if (lines.length === 0) return [""];
  if (lines.length <= maxLines) return lines;
  const cursorIndex = lines.findIndex((line) => line.includes(CURSOR_MARKER));
  const anchor = cursorIndex >= 0 ? cursorIndex : lines.length - 1;
  const start = Math.max(0, Math.min(anchor - maxLines + 1, lines.length - maxLines));
  return lines.slice(start, start + maxLines);
}

/**
 * 按可用宽度拼接底部按键提示，从高优先级项开始放入，避免超出宽度时折行或生硬截断。
 */
function buildResponsiveHints(items: string[], maxWidth: number): string {
  const sep = " · ";
  const picked: string[] = [];
  let used = 0;
  for (const item of items) {
    const itemWidth = visibleWidth(item);
    const added = picked.length === 0 ? itemWidth : visibleWidth(sep) + itemWidth;
    if (used + added > maxWidth) break;
    picked.push(item);
    used += added;
  }
  return picked.join(sep);
}

/**
 * Refine 的非阻塞浮动弹窗组件，内置双栏/单栏讨论与草稿视图、内联编辑、版本恢复与安全回填确认。
 */
export class RefineOverlayComponent extends Container implements Focusable {
  private readonly tui: TUI;
  private readonly theme: ExtensionContext["ui"]["theme"];
  private thread: RefineThread;
  private readonly callbacks: RefineOverlayCallbacks;
  private readonly chatEditor: Editor;
  private readonly draftEditor: Editor;
  private readonly managesMouseReporting: boolean;

  private _focused = true;
  private disposed = false;
  private creatingNewThread = false;
  private activePane: 0 | 1 = 0;
  private scrollOffsets: [number, number] = [0, 0];
  private lastDualPane = false;
  private lastLeftPaneWidth = 0;
  private mode: OverlaySubMode = { kind: "chat" };

  get focused(): boolean {
    return this._focused;
  }

  set focused(value: boolean) {
    this._focused = value;
    this.syncEditorFocus();
  }

  constructor(
    tui: TUI,
    theme: ExtensionContext["ui"]["theme"],
    thread: RefineThread,
    callbacks: RefineOverlayCallbacks,
  ) {
    super();
    this.tui = tui;
    this.theme = theme;
    this.thread = thread;
    this.callbacks = callbacks;
    this.managesMouseReporting = tui.mode !== "fullscreen";

    const editorTheme = {
      borderColor: (s: string) => theme.fg("borderMuted", s),
      selectList: getSelectListTheme(),
    };
    this.chatEditor = new Editor(tui, editorTheme, { paddingX: 0 });
    this.chatEditor.setText(thread.pendingInput);
    this.chatEditor.onSubmit = (value) => {
      const trimmed = value.trim();
      if (!trimmed || this.thread.busy) return;
      this.chatEditor.addToHistory(trimmed);
      this.chatEditor.setText("");
      this.thread.pendingInput = "";
      this.activePane = 0;
      this.scrollOffsets[0] = 0;
      void this.thread.send(trimmed);
    };

    this.draftEditor = new Editor(tui, editorTheme, { paddingX: 0 });
    this.draftEditor.disableSubmit = true;

    if (this.managesMouseReporting) {
      this.tui.terminal?.write?.("\x1b[?1000h\x1b[?1006h");
    }
    this.syncEditorFocus();
  }

  private get borderless(): boolean {
    return this.callbacks.getWidthMode() === "full";
  }

  private syncEditorFocus(): void {
    const editingDraft = this.mode.kind === "edit";
    this.chatEditor.focused = this._focused && this.mode.kind === "chat";
    this.draftEditor.focused = this._focused && editingDraft;
  }

  /**
   * 同步输入框中的未发送文字回线程状态，供切换窗口宽度或收起恢复时保留草稿。
   */
  persistPendingInput(): void {
    this.thread.pendingInput = this.chatEditor.getExpandedText();
  }

  /**
   * 向讨论输入框写入或追加文本并请求重绘。
   */
  setPendingInput(text: string): void {
    this.thread.pendingInput = text;
    this.chatEditor.setText(text);
    this.tui.requestRender();
  }

  /**
   * 原地切换到新的讨论会话，不关闭浮窗并重置输入框、滚动位置与子视图状态。
   */
  replaceThread(nextThread: RefineThread): void {
    this.thread = nextThread;
    this.creatingNewThread = false;
    this.activePane = 0;
    this.scrollOffsets = [0, 0];
    this.mode = { kind: "chat" };
    this.chatEditor.setText(nextThread.pendingInput);
    this.draftEditor.setText("");
    this.syncEditorFocus();
    this.tui.requestRender();
  }

  /**
   * 主动触发组件重绘。
   */
  refresh(): void {
    this.syncEditorFocus();
    this.tui.requestRender();
  }

  override invalidate(): void {
    super.invalidate();
    this.chatEditor.invalidate();
    this.draftEditor.invalidate();
    for (const row of this.thread.rows) {
      row.invalidate();
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.persistPendingInput();
    if (this.managesMouseReporting) {
      this.tui.terminal?.write?.("\x1b[?1000l\x1b[?1006l");
    }
  }

  /**
   * 处理全屏 Pi 派发的归一化鼠标滚轮事件，消费事件避免滚透底层主会话。
   */
  override handleMouse(event: TuiMouseEvent): ReturnType<Container["handleMouse"]> {
    if (event.type !== "wheel") return undefined;
    if (this.mode.kind === "chat" && event.wheelDelta) {
      const targetPane = this.resolveWheelPane(event.x);
      // wheelDelta < 0 表示向上滚动历史，对应距底部的偏移量增大。
      this.scrollPane(targetPane, -event.wheelDelta);
    }
    return {
      handled: true,
      target: {
        component: this,
        originX: event.screenX - event.x,
        originY: event.screenY - event.y,
        width: event.width,
        height: event.height,
      },
    };
  }

  private resolveWheelPane(localX: number): 0 | 1 {
    if (!this.lastDualPane) return this.activePane;
    const borderOffset = this.borderless ? 0 : 1;
    return localX > borderOffset + this.lastLeftPaneWidth ? 1 : 0;
  }

  private parseSgrWheelDelta(data: string): number | null {
    const match = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])$/.exec(data);
    if (!match) return null;
    const button = Number(match[1]);
    if ((button & 64) !== 64) return null;
    return (button & 1) === 0 ? 3 : -3;
  }

  private scrollPane(pane: 0 | 1, deltaFromBottom: number): void {
    this.scrollOffsets[pane] = Math.max(0, this.scrollOffsets[pane] + deltaFromBottom);
    this.tui.requestRender();
  }

  override handleInput(data: string): void {
    const wheelDelta = this.parseSgrWheelDelta(data);
    if (wheelDelta !== null) {
      if (this.mode.kind === "chat") {
        this.scrollPane(this.activePane, wheelDelta);
      }
      return;
    }

    if (matchesKey(data, Key.alt("r")) || matchesKey(data, Key.ctrlAlt("r"))) {
      this.persistPendingInput();
      this.callbacks.onUnfocus();
      return;
    }
    if (matchesKey(data, Key.alt("w"))) {
      // 切换宽度需要重建 Overlay，子视图中暂不切换以避免丢失草稿编辑状态。
      if (this.mode.kind === "chat") {
        this.persistPendingInput();
        this.callbacks.onToggleWidth();
      }
      return;
    }
    if (matchesKey(data, Key.alt("h"))) {
      this.callbacks.onToggleHeight();
      return;
    }

    if (this.mode.kind === "edit") {
      this.handleEditModeInput(data);
      return;
    }
    if (this.mode.kind === "pick") {
      this.handlePickModeInput(data);
      return;
    }
    if (this.mode.kind === "versions") {
      this.handleVersionsModeInput(data);
      return;
    }
    if (this.mode.kind === "confirmNew") {
      this.handleConfirmNewInput(data);
      return;
    }
    if (this.mode.kind === "applyConfirm") {
      this.handleApplyConfirmInput(data);
      return;
    }

    this.handleChatModeInput(data);
  }

  private handleChatModeInput(data: string): void {
    if (matchesKey(data, Key.escape)) {
      if (this.thread.busy) {
        this.thread.abort();
      } else {
        this.persistPendingInput();
        this.callbacks.onDismiss();
      }
      return;
    }

    if (matchesKey(data, Key.tab)) {
      this.activePane = this.activePane === 0 ? 1 : 0;
      this.tui.requestRender();
      return;
    }

    if (matchesKey(data, Key.pageUp)) {
      this.scrollPane(this.activePane, 6);
      return;
    }
    if (matchesKey(data, Key.pageDown)) {
      this.scrollPane(this.activePane, -6);
      return;
    }
    if (matchesKey(data, Key.ctrl("up"))) {
      this.scrollPane(this.activePane, 2);
      return;
    }
    if (matchesKey(data, Key.ctrl("down"))) {
      this.scrollPane(this.activePane, -2);
      return;
    }
    if (!this.chatEditor.getText().trim()) {
      if (matchesKey(data, Key.up)) {
        this.scrollPane(this.activePane, 1);
        return;
      }
      if (matchesKey(data, Key.down)) {
        this.scrollPane(this.activePane, -1);
        return;
      }
    }

    if (matchesKey(data, Key.alt("n"))) {
      this.startNewThreadFlow();
      return;
    }

    if (!this.thread.busy) {
      if (matchesKey(data, Key.alt("a"))) {
        this.startApplyFlow();
        return;
      }
      if (matchesKey(data, Key.alt("e"))) {
        this.openDraftEditor("编辑草稿", this.thread.draft);
        return;
      }
      if (matchesKey(data, Key.alt("c"))) {
        if (!this.thread.lastAssistantChat) {
          this.thread.notice = "暂无可采用的助手回复";
          this.tui.requestRender();
          return;
        }
        this.openDraftEditor("采用最近回复为草稿", this.thread.lastAssistantChat);
        return;
      }
      if (matchesKey(data, Key.alt("p"))) {
        const options = extractNumberedOptions(this.thread.lastAssistantChat);
        if (!options.length) {
          this.thread.notice = "当前没有编号选项，直接输入即可";
          this.tui.requestRender();
          return;
        }
        this.mode = { kind: "pick", options, selectedIndex: 0 };
        this.syncEditorFocus();
        this.tui.requestRender();
        return;
      }
      if (matchesKey(data, Key.alt("v"))) {
        if (!this.thread.versions.length) {
          this.thread.notice = "暂无历史草稿版本";
          this.tui.requestRender();
          return;
        }
        this.mode = { kind: "versions", selectedIndex: 0 };
        this.syncEditorFocus();
        this.tui.requestRender();
        return;
      }
    }

    this.chatEditor.disableSubmit = this.thread.busy;
    this.chatEditor.handleInput(data);
    this.thread.pendingInput = this.chatEditor.getExpandedText();
  }

  private openDraftEditor(title: string, initialText: string): void {
    this.persistPendingInput();
    this.draftEditor.setText(initialText);
    this.mode = { kind: "edit", title };
    this.syncEditorFocus();
    this.tui.requestRender();
  }

  private handleEditModeInput(data: string): void {
    if (matchesKey(data, Key.escape)) {
      this.mode = { kind: "chat" };
      this.syncEditorFocus();
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, Key.ctrl("s")) || matchesKey(data, Key.alt("s"))) {
      const edited = this.draftEditor.getExpandedText();
      if (!edited.trim()) {
        this.thread.notice = "草稿内容为空，未保存";
      } else {
        this.thread.saveDraft(edited, true);
        this.thread.notice = `已保存草稿 v${this.thread.versionNumber} · 按 Alt+a 回填到主输入框`;
        this.activePane = 1;
        this.scrollOffsets[1] = 0;
      }
      this.mode = { kind: "chat" };
      this.syncEditorFocus();
      this.tui.requestRender();
      return;
    }
    // 草稿编辑模式下按 Enter 直接插入换行，避免编写多段提示词时误提交退出。
    if (matchesKey(data, Key.enter)) {
      this.draftEditor.handleInput("\x1b[13;2~");
      this.tui.requestRender();
      return;
    }
    this.draftEditor.handleInput(data);
  }

  private handlePickModeInput(data: string): void {
    if (this.mode.kind !== "pick") return;
    const { options } = this.mode;
    if (matchesKey(data, Key.escape)) {
      this.mode = { kind: "chat" };
      this.syncEditorFocus();
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, Key.up) || data === "k") {
      this.mode.selectedIndex = (this.mode.selectedIndex - 1 + options.length) % options.length;
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, Key.down) || data === "j") {
      this.mode.selectedIndex = (this.mode.selectedIndex + 1) % options.length;
      this.tui.requestRender();
      return;
    }
    if (/^[1-8]$/.test(data)) {
      const idx = Number(data) - 1;
      if (idx < options.length) {
        this.applyPickedOption(options[idx]);
      }
      return;
    }
    if (matchesKey(data, Key.enter)) {
      this.applyPickedOption(options[this.mode.selectedIndex]);
    }
  }

  private applyPickedOption(choice: string): void {
    const merged = [this.chatEditor.getExpandedText().trim(), choice].filter(Boolean).join("\n");
    this.chatEditor.setText(merged);
    this.thread.pendingInput = merged;
    this.thread.notice = "已填入输入框，可继续补充后按 Enter 发送";
    this.mode = { kind: "chat" };
    this.syncEditorFocus();
    this.tui.requestRender();
  }

  private handleVersionsModeInput(data: string): void {
    if (this.mode.kind !== "versions") return;
    const count = this.thread.versions.length;
    if (matchesKey(data, Key.escape) || count === 0) {
      this.mode = { kind: "chat" };
      this.syncEditorFocus();
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, Key.up) || data === "k") {
      this.mode.selectedIndex = (this.mode.selectedIndex - 1 + count) % count;
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, Key.down) || data === "j") {
      this.mode.selectedIndex = (this.mode.selectedIndex + 1) % count;
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, Key.enter)) {
      const versionIndex = count - 1 - this.mode.selectedIndex;
      this.thread.restoreVersion(versionIndex);
      this.activePane = 1;
      this.scrollOffsets[1] = 0;
      this.mode = { kind: "chat" };
      this.syncEditorFocus();
      this.tui.requestRender();
    }
  }

  private startNewThreadFlow(): void {
    if (this.creatingNewThread) return;
    const isEmpty =
      !this.thread.busy &&
      this.thread.rows.length === 0 &&
      this.thread.versions.length === 0 &&
      !this.chatEditor.getExpandedText().trim();
    if (isEmpty) {
      if (this.callbacks.isMainStale()) {
        this.triggerNewThread();
      } else {
        this.thread.notice = "当前已是最新空白讨论";
        this.tui.requestRender();
      }
      return;
    }
    this.persistPendingInput();
    this.mode = { kind: "confirmNew", selectedIndex: 0 };
    this.syncEditorFocus();
    this.tui.requestRender();
  }

  private triggerNewThread(): void {
    if (this.creatingNewThread) return;
    this.creatingNewThread = true;
    this.mode = { kind: "chat" };
    this.thread.notice = "正在基于最新主会话上下文新建讨论…";
    this.syncEditorFocus();
    this.tui.requestRender();
    void this.callbacks
      .onNewThread()
      .catch((error) => {
        this.thread.notice = `新建讨论失败：${cleanTerminalText(error instanceof Error ? error.message : String(error))}`;
      })
      .finally(() => {
        this.creatingNewThread = false;
        this.tui.requestRender();
      });
  }

  private handleConfirmNewInput(data: string): void {
    if (this.mode.kind !== "confirmNew") return;
    if (matchesKey(data, Key.escape)) {
      this.mode = { kind: "chat" };
      this.syncEditorFocus();
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, Key.up) || data === "k" || matchesKey(data, Key.down) || data === "j") {
      this.mode.selectedIndex = this.mode.selectedIndex === 0 ? 1 : 0;
      this.tui.requestRender();
      return;
    }
    if (data === "1") {
      this.triggerNewThread();
      return;
    }
    if (data === "2") {
      this.mode = { kind: "chat" };
      this.syncEditorFocus();
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, Key.enter)) {
      if (this.mode.selectedIndex === 0) {
        this.triggerNewThread();
      } else {
        this.mode = { kind: "chat" };
        this.syncEditorFocus();
        this.tui.requestRender();
      }
    }
  }

  private startApplyFlow(): void {
    const draft = this.thread.draft;
    if (!draft) {
      this.thread.notice = "暂无草稿 · 按 Alt+c 采用回复或 Alt+e 手动编辑";
      this.tui.requestRender();
      return;
    }
    if (/^[!/]/.test(draft)) {
      this.thread.notice = "草稿以 / 或 ! 开头可能触发命令，请先按 Alt+e 改为普通文字";
      this.tui.requestRender();
      return;
    }
    const beforeMainText = this.callbacks.getMainEditorText();
    if (this.thread.staleDraft) {
      this.mode = {
        kind: "applyConfirm",
        stage: "stale",
        beforeMainText,
        selectedIndex: 0,
      };
      this.syncEditorFocus();
      this.tui.requestRender();
      return;
    }
    this.continueApplyAfterStaleCheck(beforeMainText);
  }

  private continueApplyAfterStaleCheck(beforeMainText: string): void {
    const draft = this.thread.draft;
    if (beforeMainText.trim() && beforeMainText !== draft) {
      this.mode = {
        kind: "applyConfirm",
        stage: "conflict",
        beforeMainText,
        selectedIndex: 0,
      };
      this.syncEditorFocus();
      this.tui.requestRender();
      return;
    }
    this.commitDraftToMainEditor(draft, beforeMainText);
  }

  private handleApplyConfirmInput(data: string): void {
    if (this.mode.kind !== "applyConfirm") return;
    if (matchesKey(data, Key.escape)) {
      this.mode = { kind: "chat" };
      this.syncEditorFocus();
      this.tui.requestRender();
      return;
    }
    const optionCount = this.mode.stage === "stale" ? 2 : 3;
    if (matchesKey(data, Key.up) || data === "k") {
      this.mode.selectedIndex = (this.mode.selectedIndex - 1 + optionCount) % optionCount;
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, Key.down) || data === "j") {
      this.mode.selectedIndex = (this.mode.selectedIndex + 1) % optionCount;
      this.tui.requestRender();
      return;
    }
    if (/^[1-3]$/.test(data)) {
      const idx = Number(data) - 1;
      if (idx < optionCount) {
        this.executeApplyConfirmChoice(idx);
      }
      return;
    }
    if (matchesKey(data, Key.enter)) {
      this.executeApplyConfirmChoice(this.mode.selectedIndex);
    }
  }

  private executeApplyConfirmChoice(choiceIndex: number): void {
    if (this.mode.kind !== "applyConfirm") return;
    const { stage, beforeMainText } = this.mode;
    if (stage === "stale") {
      if (choiceIndex === 1) {
        this.continueApplyAfterStaleCheck(beforeMainText);
      } else {
        this.mode = { kind: "chat" };
        this.syncEditorFocus();
        this.tui.requestRender();
      }
      return;
    }

    const draft = this.thread.draft;
    if (choiceIndex === 0) {
      this.mode = { kind: "chat" };
      this.syncEditorFocus();
      this.tui.requestRender();
      return;
    }
    const nextText = choiceIndex === 2 ? `${beforeMainText}\n${draft}` : draft;
    this.commitDraftToMainEditor(nextText, beforeMainText);
  }

  private commitDraftToMainEditor(nextText: string, expectedBefore: string): void {
    if (/^[!/]/.test(nextText.trimStart())) {
      this.thread.notice = "请先移除主输入框中的 / 或 ! 命令前缀";
      this.mode = { kind: "chat" };
      this.syncEditorFocus();
      this.tui.requestRender();
      return;
    }
    if (this.thread.disposed || this.callbacks.getMainEditorText() !== expectedBefore) {
      this.thread.notice = "主输入框内容已变化，请重新按 Alt+a 回填";
      this.mode = { kind: "chat" };
      this.syncEditorFocus();
      this.tui.requestRender();
      return;
    }
    this.persistPendingInput();
    this.mode = { kind: "chat" };
    this.syncEditorFocus();
    this.callbacks.applyToMainEditor(nextText, this.thread.versionNumber);
  }

  private borderColor(text: string): string {
    return this.theme.fg(this._focused ? "border" : "borderMuted", text);
  }

  private frameLine(content: string, innerWidth: number): string {
    const body = fitWidth(content, innerWidth);
    if (this.borderless) return body;
    return `${this.borderColor("│")}${body}${this.borderColor("│")}`;
  }

  private topBorder(innerWidth: number): string {
    if (this.borderless) return this.borderColor("─".repeat(innerWidth));
    return this.borderColor(`┌${"─".repeat(innerWidth)}┐`);
  }

  private bottomBorder(innerWidth: number): string {
    if (this.borderless) return this.borderColor("─".repeat(innerWidth));
    return this.borderColor(`└${"─".repeat(innerWidth)}┘`);
  }

  private ruleLine(innerWidth: number): string {
    if (this.borderless) return this.borderColor("─".repeat(innerWidth));
    return this.borderColor(`├${"─".repeat(innerWidth)}┤`);
  }

  private renderTranscriptLines(contentWidth: number): string[] {
    if (this.thread.rows.length === 0) {
      return [
        this.theme.fg("dim", "在下方直接描述你想整理的目标，Enter 发给 Refine 讨论。"),
        this.theme.fg("dim", "不会执行工具或改动文件，草稿满意后再按 Alt+a 回填主输入框。"),
      ];
    }
    const userBadge = this.theme.bg(
      "userMessageBg",
      this.theme.fg("accent", this.theme.bold(" 你 ")),
    );
    const assistantBadge = this.theme.bg(
      "customMessageBg",
      this.theme.fg("success", this.theme.bold(" Pi ")),
    );
    return this.thread.rows.flatMap((row, index) => {
      const isUser = row instanceof UserMessageComponent;
      // 去除 Pi 消息组件的外部壳层提示符标记，避免污染浮窗内排版。
      const rendered = row
        .render(contentWidth)
        .map((line) => line.replace(/\x1b\]133;[ABC]\x07/g, ""));
      const isBlank = (line: string) => !stripTerminalSequences(line).trim();
      while (rendered.length && isBlank(rendered[0])) rendered.shift();
      while (rendered.length && isBlank(rendered[rendered.length - 1])) rendered.pop();
      return [...(index > 0 ? [""] : []), isUser ? userBadge : assistantBadge, ...rendered];
    });
  }

  private renderDraftLines(contentWidth: number): string[] {
    if (!this.thread.draft) {
      return [
        this.theme.fg("dim", "尚无草稿。"),
        "",
        this.theme.fg("dim", "继续讨论自动整理，或按 Alt+c 采用最近回复、Alt+e 手动编写。"),
      ];
    }
    return wrapTextWithAnsi(this.thread.draft, contentWidth);
  }

  private sliceScrollablePane(
    allLines: string[],
    paneIndex: 0 | 1,
    width: number,
    height: number,
  ): { lines: string[]; hiddenAbove: number; hiddenBelow: number } {
    const maxOffset = Math.max(0, allLines.length - height);
    const offset = (this.scrollOffsets[paneIndex] = Math.min(
      this.scrollOffsets[paneIndex],
      maxOffset,
    ));
    const end = allLines.length - offset;
    const start = Math.max(0, end - height);
    const visible = allLines.slice(start, end);
    const padded = Array.from({ length: height }, (_, idx) =>
      " " + fitWidth(visible[idx] ?? "", Math.max(1, width - 2)) + " ",
    );
    return {
      lines: padded,
      hiddenAbove: start,
      hiddenBelow: offset,
    };
  }

  private renderHeader(innerWidth: number): string {
    const title = this.theme.fg("accent", this.theme.bold("Refine"));
    const badges: string[] = [];
    if (this.thread.versionNumber > 0) {
      badges.push(
        this.theme.fg(
          this.thread.staleDraft ? "warning" : "success",
          `v${this.thread.versionNumber}${this.thread.staleDraft ? " 待更新" : ""}`,
        ),
      );
    }
    if (this.thread.busy) {
      badges.push(this.theme.fg("warning", "生成中 · Esc 停止"));
    } else if (!this._focused) {
      badges.push(this.theme.fg("warning", "主会话聚焦"));
    } else if (this.callbacks.isMainStale()) {
      badges.push(this.theme.fg("warning", "主对话已变化 · Alt+n 新建"));
    }
    const left = " " + [title, ...badges].join(this.theme.fg("dim", " · "));
    const rightText = this.thread.modelId ? `${this.thread.modelId} ` : "";
    return alignPair(left, this.theme.fg("dim", rightText), innerWidth);
  }

  private renderChatBody(innerWidth: number, bodyHeight: number): {
    subHeader: string;
    rows: string[];
  } {
    const dual = innerWidth >= DUAL_PANE_MIN_INNER_WIDTH;
    this.lastDualPane = dual;
    const leftWidth = dual ? Math.floor((innerWidth - 1) * 0.54) : innerWidth;
    const rightWidth = dual ? innerWidth - 1 - leftWidth : innerWidth;
    this.lastLeftPaneWidth = leftWidth;

    const chatLines = this.renderTranscriptLines(Math.max(1, leftWidth - 2));
    const draftLines = this.renderDraftLines(Math.max(1, rightWidth - 2));

    if (dual) {
      const leftPane = this.sliceScrollablePane(chatLines, 0, leftWidth, bodyHeight);
      const rightPane = this.sliceScrollablePane(draftLines, 1, rightWidth, bodyHeight);
      const divider = this.theme.fg("borderMuted", "│");

      const leftScroll =
        leftPane.hiddenAbove || leftPane.hiddenBelow
          ? this.theme.fg("dim", `↑${leftPane.hiddenAbove} ↓${leftPane.hiddenBelow} `)
          : "";
      const rightScroll =
        rightPane.hiddenAbove || rightPane.hiddenBelow
          ? this.theme.fg("dim", `↑${rightPane.hiddenAbove} ↓${rightPane.hiddenBelow} `)
          : this.theme.fg("dim", this.thread.draft ? "Alt+e 编辑 " : "Alt+c 采用 ");

      const leftLabel =
        " " +
        (this.activePane === 0
          ? this.theme.fg("accent", this.theme.bold("● 讨论"))
          : this.theme.fg("dim", "○ 讨论"));
      const draftTitle = this.thread.versionNumber
        ? `草稿 v${this.thread.versionNumber}`
        : "草稿";
      const rightLabel =
        " " +
        (this.activePane === 1
          ? this.theme.fg("accent", this.theme.bold(`● ${draftTitle}`))
          : this.theme.fg("dim", `○ ${draftTitle}`));

      const subHeader =
        alignPair(leftLabel, leftScroll, leftWidth) +
        divider +
        alignPair(rightLabel, rightScroll, rightWidth);

      const rows = Array.from(
        { length: bodyHeight },
        (_, idx) => leftPane.lines[idx] + divider + rightPane.lines[idx],
      );
      return { subHeader, rows };
    }

    const activeSlice =
      this.activePane === 0
        ? this.sliceScrollablePane(chatLines, 0, innerWidth, bodyHeight)
        : this.sliceScrollablePane(draftLines, 1, innerWidth, bodyHeight);
    const chatTab =
      this.activePane === 0
        ? this.theme.bg("userMessageBg", this.theme.fg("accent", this.theme.bold(" 讨论 ")))
        : this.theme.fg("dim", " 讨论 ");
    const draftLabel = this.thread.versionNumber ? ` 草稿 v${this.thread.versionNumber} ` : " 草稿 ";
    const draftTab =
      this.activePane === 1
        ? this.theme.bg("customMessageBg", this.theme.fg("accent", this.theme.bold(draftLabel)))
        : this.theme.fg("dim", draftLabel);
    const scrollInfo =
      activeSlice.hiddenAbove || activeSlice.hiddenBelow
        ? `↑${activeSlice.hiddenAbove} ↓${activeSlice.hiddenBelow} · `
        : "";
    const rightHint = this.theme.fg(
      "dim",
      `${scrollInfo}${this.activePane === 0 ? "Tab 看草稿 " : "Tab 看讨论 "}`,
    );
    const subHeader = alignPair(` ${chatTab} ${draftTab}`, rightHint, innerWidth);
    return { subHeader, rows: activeSlice.lines };
  }

  private renderEditBody(
    innerWidth: number,
    bodyHeight: number,
    title: string,
  ): { subHeader: string; rows: string[] } {
    this.lastDualPane = false;
    const subHeader = alignPair(
      " " + this.theme.fg("accent", this.theme.bold(title)),
      this.theme.fg("dim", "Enter 换行 · Ctrl+s / Alt+s 保存 · Esc 取消 "),
      innerWidth,
    );
    const raw = this.draftEditor.render(Math.max(1, innerWidth - 2)).slice(1, -1);
    const sliced = sliceEditorLines(raw, bodyHeight);
    const rows = Array.from({ length: bodyHeight }, (_, idx) =>
      " " + fitWidth(sliced[idx] ?? "", Math.max(1, innerWidth - 2)) + " ",
    );
    return { subHeader, rows };
  }

  private renderPickBody(
    innerWidth: number,
    bodyHeight: number,
    options: string[],
    selectedIndex: number,
  ): { subHeader: string; rows: string[] } {
    this.lastDualPane = false;
    const subHeader = alignPair(
      " " + this.theme.fg("accent", this.theme.bold("选择编号选项")),
      this.theme.fg("dim", "↑↓ 选择 · Enter 填入输入框 · Esc 返回 "),
      innerWidth,
    );
    const listLines: string[] = [];
    options.forEach((option, idx) => {
      const selected = idx === selectedIndex;
      const prefix = selected ? this.theme.fg("accent", "▸ ") : "  ";
      const wrapped = wrapTextWithAnsi(cleanTerminalText(option), Math.max(1, innerWidth - 6));
      wrapped.forEach((line, lineIdx) => {
        const text = selected ? this.theme.fg("accent", this.theme.bold(line)) : line;
        listLines.push((lineIdx === 0 ? prefix : "  ") + text);
      });
    });
    const rows = Array.from({ length: bodyHeight }, (_, idx) =>
      " " + fitWidth(listLines[idx] ?? "", Math.max(1, innerWidth - 2)) + " ",
    );
    return { subHeader, rows };
  }

  private renderVersionsBody(
    innerWidth: number,
    bodyHeight: number,
    selectedIndex: number,
  ): { subHeader: string; rows: string[] } {
    const versions = this.thread.versions;
    const total = versions.length;
    const selectedVersionIndex = Math.max(0, total - 1 - selectedIndex);
    const selectedText = versions[selectedVersionIndex] ?? "";
    const subHeader = alignPair(
      " " + this.theme.fg("accent", this.theme.bold(`历史草稿（共 ${total} 版，恢复保留历史）`)),
      this.theme.fg("dim", "↑↓ 预览 · Enter 恢复 · Esc 返回 "),
      innerWidth,
    );

    const dual = innerWidth >= DUAL_PANE_MIN_INNER_WIDTH;
    this.lastDualPane = dual;
    if (dual) {
      const leftWidth = Math.floor((innerWidth - 1) * 0.42);
      const rightWidth = innerWidth - 1 - leftWidth;
      const divider = this.theme.fg("borderMuted", "│");
      const listLines = versions
        .map((content, idx) => ({ version: idx + 1, content }))
        .reverse()
        .map((item, idx) => {
          const selected = idx === selectedIndex;
          const summary = item.content.replace(/\s+/g, " ");
          const label = `${selected ? "▸ " : "  "}v${item.version}  ${summary}`;
          return selected
            ? this.theme.fg("accent", this.theme.bold(label))
            : this.theme.fg("dim", label);
        });
      const previewHeader = this.theme.fg(
        "accent",
        this.theme.bold(`v${selectedVersionIndex + 1} 完整预览`),
      );
      const previewLines = [
        previewHeader,
        "",
        ...wrapTextWithAnsi(selectedText, Math.max(1, rightWidth - 2)),
      ];
      const rows = Array.from({ length: bodyHeight }, (_, idx) => {
        const left = " " + fitWidth(listLines[idx] ?? "", Math.max(1, leftWidth - 2)) + " ";
        const right = " " + fitWidth(previewLines[idx] ?? "", Math.max(1, rightWidth - 2)) + " ";
        return left + divider + right;
      });
      return { subHeader, rows };
    }

    const listBudget = Math.min(Math.max(2, total), Math.max(2, Math.floor(bodyHeight * 0.45)));
    const listStart = Math.max(0, Math.min(selectedIndex - listBudget + 1, total - listBudget));
    const visibleList: string[] = [];
    for (let i = listStart; i < Math.min(total, listStart + listBudget); i++) {
      const versionNum = total - i;
      const summary = (versions[versionNum - 1] ?? "").replace(/\s+/g, " ");
      const selected = i === selectedIndex;
      const line = `${selected ? "▸ " : "  "}v${versionNum}  ${summary}`;
      visibleList.push(
        selected ? this.theme.fg("accent", this.theme.bold(line)) : this.theme.fg("dim", line),
      );
    }
    const previewLines = [
      this.theme.fg("borderMuted", "─".repeat(Math.max(1, innerWidth - 2))),
      ...wrapTextWithAnsi(selectedText, Math.max(1, innerWidth - 2)),
    ];
    const combined = [...visibleList, ...previewLines];
    const rows = Array.from({ length: bodyHeight }, (_, idx) =>
      " " + fitWidth(combined[idx] ?? "", Math.max(1, innerWidth - 2)) + " ",
    );
    return { subHeader, rows };
  }

  private renderConfirmNewBody(
    innerWidth: number,
    bodyHeight: number,
    selectedIndex: number,
  ): { subHeader: string; rows: string[] } {
    this.lastDualPane = false;
    const subHeader = alignPair(
      " " + this.theme.fg("warning", this.theme.bold("新建讨论")),
      this.theme.fg("dim", "↑↓ 或 1-2 选择 · Enter 确认 · Esc 取消 "),
      innerWidth,
    );
    const options = [
      "1. 确认新建讨论（清空当前讨论与草稿，刷新主会话最新快照）",
      "2. 取消，保留当前讨论",
    ];
    const contentLines: string[] = [
      this.theme.fg("dim", "将丢弃当前 Refine 中的对话与草稿版本，并基于主会话最新上下文重新开始："),
      "",
      ...options.map((opt, idx) =>
        idx === selectedIndex
          ? this.theme.fg("accent", this.theme.bold(`▸ ${opt}`))
          : `  ${opt}`,
      ),
    ];
    const rows = Array.from({ length: bodyHeight }, (_, idx) =>
      " " + fitWidth(contentLines[idx] ?? "", Math.max(1, innerWidth - 2)) + " ",
    );
    return { subHeader, rows };
  }

  private renderApplyConfirmBody(
    innerWidth: number,
    bodyHeight: number,
    stage: "stale" | "conflict",
    beforeMainText: string,
    selectedIndex: number,
  ): { subHeader: string; rows: string[] } {
    this.lastDualPane = false;
    const isStale = stage === "stale";
    const subHeader = alignPair(
      " " + this.theme.fg("warning", this.theme.bold(isStale ? "本轮未更新草稿" : "主输入框非空")),
      this.theme.fg("dim", "↑↓ 或 1-3 选择 · Enter 确认 · Esc 取消 "),
      innerWidth,
    );
    const options = isStale
      ? ["1. 取消，留在 Refine", "2. 仍回填当前草稿"]
      : ["1. 取消（保护主输入框原文）", "2. 替换主输入框原文", "3. 追加到主输入框末尾"];

    const contentLines: string[] = [
      this.theme.fg(
        "dim",
        isStale
          ? `最新一轮讨论尚未产生新草稿，是否回填草稿 v${this.thread.versionNumber}？`
          : "主输入框已有其他文字，请选择回填方式（回填后不会自动发送）：",
      ),
      "",
      ...options.map((opt, idx) =>
        idx === selectedIndex
          ? this.theme.fg("accent", this.theme.bold(`▸ ${opt}`))
          : `  ${opt}`,
      ),
      "",
      this.theme.fg("dim", "即将回填的草稿："),
      ...wrapTextWithAnsi(this.thread.draft, Math.max(1, innerWidth - 2)).slice(0, 6),
    ];
    if (!isStale) {
      contentLines.push(
        "",
        this.theme.fg("dim", "主输入框现有内容："),
        ...wrapTextWithAnsi(cleanTerminalText(beforeMainText), Math.max(1, innerWidth - 2)).slice(
          0,
          4,
        ),
      );
    }

    const rows = Array.from({ length: bodyHeight }, (_, idx) =>
      " " + fitWidth(contentLines[idx] ?? "", Math.max(1, innerWidth - 2)) + " ",
    );
    return { subHeader, rows };
  }

  private renderStatusText(): string {
    if (!this._focused) {
      return "当前焦点在主会话 · 按 Alt+r 返回 Refine，或直接操作主会话";
    }
    if (this.mode.kind === "edit") {
      return "正在编辑草稿 · 保存后会生成新版本，仍需按 Alt+a 回填主输入框";
    }
    if (this.mode.kind === "pick") {
      return "选中后将填入讨论输入框，可继续补充后再发送";
    }
    if (this.mode.kind === "versions") {
      return "选择任意历史版本可实时预览全文，Enter 恢复为最新版";
    }
    if (this.mode.kind === "confirmNew") {
      return "确认后将立即清空旧讨论并重新读取主会话最新上下文";
    }
    if (this.mode.kind === "applyConfirm") {
      return "回填只写入主输入框，不会自动发送给主 Agent";
    }
    if (this.thread.busy) {
      return "正在生成回复… 生成期间可继续打字，Esc 停止本轮";
    }
    if (this.thread.notice) {
      return this.thread.notice;
    }
    if (this.callbacks.isMainStale()) {
      return "主对话已有新消息 · 按 Alt+n 基于最新上下文新建讨论，或继续当前话题";
    }
    return "就绪 · Enter 发送讨论，Alt+n 新建讨论，Alt+r 切回主会话（不关弹窗）";
  }

  private renderHintsLine(innerWidth: number): string {
    let items: string[];
    if (this.mode.kind === "edit") {
      items = ["Ctrl+s / Alt+s 保存", "Enter 换行", "Esc 取消"];
    } else if (
      this.mode.kind === "pick" ||
      this.mode.kind === "versions" ||
      this.mode.kind === "confirmNew" ||
      this.mode.kind === "applyConfirm"
    ) {
      items = ["↑↓ 选择", "Enter 确认", "Esc 返回", "Alt+r 切焦点"];
    } else {
      items = [
        "Enter 发送",
        "Alt+a 回填",
        "Alt+n 新建",
        "Tab 切栏",
        "Alt+r 切焦点",
        "Esc 收起",
        "Alt+e 编辑",
        "Alt+v 历史",
        "Alt+p 选选项",
        "Alt+c 采用",
        "Alt+w/h 尺寸",
      ];
    }
    return " " + this.theme.fg("dim", buildResponsiveHints(items, Math.max(1, innerWidth - 2)));
  }

  override render(width: number): string[] {
    const dialogWidth = Math.max(24, width);
    const borderColumns = this.borderless ? 0 : 2;
    const innerWidth = Math.max(22, dialogWidth - borderColumns);

    const dialogHeight = getRefineDialogRows(
      this.callbacks.getHeightMode(),
      this.tui.terminal?.rows ?? process.stdout.rows,
    );
    if (dialogWidth < 34 || dialogHeight < 10) {
      return [
        fitWidth(this.theme.fg("warning", "Refine · 请放大终端 · Esc 收起"), dialogWidth),
      ];
    }

    const showChatInput = this.mode.kind === "chat";
    const editorLines = showChatInput
      ? sliceEditorLines(
          this.chatEditor.render(Math.max(1, innerWidth - 4)).slice(1, -1),
          MAX_CHAT_EDITOR_LINES,
        )
      : [];

    // 固定外壳行：顶边框 + 标题 + 次标题 + 分隔线 + 分隔线 + 状态行 + 输入区(仅聊天态) + 提示行 + 底边框。
    const fixedRows = 8 + editorLines.length;
    const bodyHeight = Math.max(MIN_BODY_ROWS, dialogHeight - fixedRows);

    let bodyResult: { subHeader: string; rows: string[] };
    if (this.mode.kind === "edit") {
      bodyResult = this.renderEditBody(innerWidth, bodyHeight, this.mode.title);
    } else if (this.mode.kind === "pick") {
      bodyResult = this.renderPickBody(
        innerWidth,
        bodyHeight,
        this.mode.options,
        this.mode.selectedIndex,
      );
    } else if (this.mode.kind === "versions") {
      bodyResult = this.renderVersionsBody(innerWidth, bodyHeight, this.mode.selectedIndex);
    } else if (this.mode.kind === "confirmNew") {
      bodyResult = this.renderConfirmNewBody(innerWidth, bodyHeight, this.mode.selectedIndex);
    } else if (this.mode.kind === "applyConfirm") {
      bodyResult = this.renderApplyConfirmBody(
        innerWidth,
        bodyHeight,
        this.mode.stage,
        this.mode.beforeMainText,
        this.mode.selectedIndex,
      );
    } else {
      bodyResult = this.renderChatBody(innerWidth, bodyHeight);
    }

    const lines: string[] = [
      this.topBorder(innerWidth),
      this.frameLine(this.renderHeader(innerWidth), innerWidth),
      this.frameLine(bodyResult.subHeader, innerWidth),
      this.ruleLine(innerWidth),
    ];

    for (const row of bodyResult.rows) {
      lines.push(this.frameLine(row, innerWidth));
    }

    lines.push(this.ruleLine(innerWidth));
    lines.push(
      this.frameLine(
        " " + this.theme.fg(this._focused ? "warning" : "dim", this.renderStatusText()),
        innerWidth,
      ),
    );

    if (showChatInput) {
      const promptPrefix = this._focused
        ? this.theme.fg("accent", " > ")
        : this.theme.fg("dim", " > ");
      editorLines.forEach((line, idx) => {
        const prefix = idx === 0 ? promptPrefix : "   ";
        lines.push(this.frameLine(prefix + line, innerWidth));
      });
    }

    lines.push(this.frameLine(this.renderHintsLine(innerWidth), innerWidth));
    lines.push(this.bottomBorder(innerWidth));

    return lines.map((line) =>
      visibleWidth(line) > dialogWidth ? truncateToWidth(line, dialogWidth, "") : line,
    );
  }
}
