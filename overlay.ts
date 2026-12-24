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
  type KeybindingsManager,
  type OverlayBounds,
  type OverlayOptions,
  type TUI,
  type TuiInputListener,
  type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import {
  createOscClipboard,
  formatAttachmentLabel,
  isSshSession,
  readImagePasteSettings,
  readLocalClipboardImages,
  type ImagePasteSettings,
} from "./image-paste.ts";
import {
  cleanTerminalText,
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
  getOverlayBounds: () => OverlayBounds | undefined;
  isMainStale: () => boolean;
  isImagesBlocked: () => boolean;
  onTerminalInput: (listener: TuiInputListener) => () => void;
  getMainEditorText: () => string;
  applyToMainEditor: (text: string, versionNumber: number) => void;
  onNewThread: () => Promise<void>;
  onDismiss: () => void;
  onFocus: () => void;
  onUnfocus: () => void;
  onToggleWidth: () => void;
  onToggleHeight: () => void;
}

type HitAction =
  | { kind: "pane"; pane: 0 | 1 }
  | { kind: "apply" }
  | { kind: "newThread" }
  | { kind: "pasteImage" }
  | { kind: "removeImage"; marker: string }
  | { kind: "clearImages" }
  | { kind: "edit" }
  | { kind: "capture" }
  | { kind: "versions" }
  | { kind: "unfocus" }
  | { kind: "toggleWidth" }
  | { kind: "toggleHeight" }
  | { kind: "dismiss" }
  | { kind: "saveEdit" }
  | { kind: "cancelSubMode" }
  | { kind: "confirmSubMode" }
  | { kind: "selectVersion"; index: number }
  | { kind: "confirmNewChoice"; choice: 0 | 1 }
  | { kind: "applyConfirmChoice"; choice: number };

interface HitTarget {
  row: number;
  startX: number;
  endX: number;
  action: HitAction;
}

interface ActionChip {
  label: string;
  shortcut?: string;
  action: HitAction;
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
 * 按可用宽度拼接底部可点击操作项，同步返回每项相对于起始列的显示范围，避免超出宽度折行。
 */
function buildClickableChipBar(
  chips: ActionChip[],
  maxWidth: number,
  formatChip: (chip: ActionChip) => string,
  separator: string,
): { text: string; spans: Array<{ startOffset: number; endOffset: number; action: HitAction }> } {
  const sepWidth = visibleWidth(separator);
  const parts: string[] = [];
  const spans: Array<{ startOffset: number; endOffset: number; action: HitAction }> = [];
  let used = 0;

  for (const chip of chips) {
    const rendered = formatChip(chip);
    const chipWidth = visibleWidth(rendered);
    const prefixWidth = parts.length === 0 ? 0 : sepWidth;
    if (used + prefixWidth + chipWidth > maxWidth) break;
    const startOffset = used + prefixWidth;
    parts.push(rendered);
    spans.push({
      startOffset,
      endOffset: startOffset + chipWidth,
      action: chip.action,
    });
    used = startOffset + chipWidth;
  }

  return { text: parts.join(separator), spans };
}

/**
 * Refine 的非阻塞浮动弹窗组件，内置双栏/单栏讨论与草稿视图、内联编辑、版本恢复与安全回填确认。
 */
export class RefineOverlayComponent extends Container implements Focusable {
  private readonly tui: TUI;
  private readonly theme: ExtensionContext["ui"]["theme"];
  private readonly keybindings: KeybindingsManager;
  private thread: RefineThread;
  private readonly callbacks: RefineOverlayCallbacks;
  private readonly chatEditor: Editor;
  private readonly draftEditor: Editor;
  private readonly managesMouseReporting: boolean;
  private readonly pasteSettings: ImagePasteSettings;
  private readonly sshSession: boolean;
  private readonly oscClipboard: ReturnType<typeof createOscClipboard>;
  private readonly offTerminalInput: () => void;

  private _focused = true;
  private disposed = false;
  private creatingNewThread = false;
  private pasteStatus = "";
  private localPasteAbort: AbortController | undefined;
  private possibleDuplicateMarkers = new Set<string>();
  private activePane: 0 | 1 = 0;
  private scrollOffsets: [number, number] = [0, 0];
  private lastDualPane = false;
  private lastLeftPaneWidth = 0;
  private hitTargets: HitTarget[] = [];
  private pendingSgrPress: { col: number; row: number } | null = null;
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
    keybindings: KeybindingsManager,
    thread: RefineThread,
    callbacks: RefineOverlayCallbacks,
  ) {
    super();
    this.tui = tui;
    this.theme = theme;
    this.keybindings = keybindings;
    this.thread = thread;
    this.callbacks = callbacks;
    this.managesMouseReporting = tui.mode !== "fullscreen";
    this.pasteSettings = readImagePasteSettings();
    this.sshSession = isSshSession();

    const editorTheme = {
      borderColor: (s: string) => theme.fg("borderMuted", s),
      selectList: getSelectListTheme(),
    };
    this.chatEditor = new Editor(tui, editorTheme, { paddingX: 0 });
    this.chatEditor.setText(thread.pendingInput);
    this.chatEditor.onSubmit = (value) => {
      this.handleChatSubmit(value);
    };

    this.draftEditor = new Editor(tui, editorTheme, { paddingX: 0 });
    this.draftEditor.disableSubmit = true;

    this.oscClipboard = createOscClipboard({
      ...this.pasteSettings,
      isPaste: (data) => this.matchesPasteImageKey(data),
      acceptChunk: (prefix, chunk) => {
        if (!prefix.length) {
          this.possibleDuplicateMarkers = new Set(this.thread.pendingImages.map((img) => img.marker));
        }
        const size = prefix.length + chunk.length;
        let remaining = this.pasteSettings.maxBytes;
        for (const item of this.thread.pendingImages) {
          remaining -= item.bytes.length;
          if (!item.bytes.subarray(prefix.length, size).equals(chunk)) {
            this.possibleDuplicateMarkers.delete(item.marker);
          }
        }
        return (
          size <= remaining ||
          this.thread.pendingImages.some((item) => this.possibleDuplicateMarkers.has(item.marker))
        );
      },
      write: (data) => this.tui.terminal?.write?.(data),
      progress: (text) => {
        this.pasteStatus = text ?? "";
        this.tui.requestRender();
      },
      fail: (message) => {
        this.pasteStatus = "";
        this.thread.notice = message;
        this.tui.requestRender();
      },
      receive: (bytes, mimeType) => {
        this.pasteStatus = "";
        this.receivePastedImage(bytes, mimeType);
      },
    });
    this.offTerminalInput = this.sshSession
      ? this.callbacks.onTerminalInput(this.oscClipboard.onTerminalInput)
      : () => {};

    if (this.managesMouseReporting) {
      this.tui.terminal?.write?.("\x1b[?1000h\x1b[?1006h");
    }
    this.syncEditorFocus();
  }

  private get pasteBusy(): boolean {
    return Boolean(this.localPasteAbort) || this.oscClipboard.busy;
  }

  private matchesPasteImageKey(data: string): boolean {
    if (this.pasteSettings.shortcut) {
      return matchesKey(data, this.pasteSettings.shortcut);
    }
    return this.keybindings.matches(data, "app.clipboard.pasteImage");
  }

  private cancelImagePaste(): void {
    this.oscClipboard.cancel();
    this.localPasteAbort?.abort();
    this.localPasteAbort = undefined;
    if (this.pasteStatus) {
      this.pasteStatus = "";
      this.tui.requestRender();
    }
  }

  private reconcileAttachments(sourceText?: string): void {
    if (!this.thread.pendingImages.length) return;
    const text = sourceText ?? this.chatEditor.getExpandedText();
    this.thread.pendingImages = this.thread.pendingImages.filter((item) => {
      const first = text.indexOf(item.marker);
      if (first === -1) return false;
      if (first !== text.lastIndexOf(item.marker)) {
        this.thread.notice = "图片占位符重复，已解除绑定，请重新粘贴";
        return false;
      }
      return true;
    });
  }

  private receivePastedImage(bytes: Buffer, mimeType: string): void {
    this.reconcileAttachments();
    if (this.thread.pendingImages.some((item) => item.bytes.equals(bytes))) {
      this.thread.notice = "该图片已添加";
      this.tui.requestRender();
      return;
    }
    const totalBytes = this.thread.pendingImages.reduce((sum, item) => sum + item.bytes.length, bytes.length);
    if (
      this.thread.pendingImages.length >= this.pasteSettings.maxImages ||
      totalBytes > this.pasteSettings.maxBytes
    ) {
      this.thread.notice = "已超出单条消息的图片数量或容量上限";
      this.tui.requestRender();
      return;
    }
    const currentText = this.chatEditor.getExpandedText();
    let marker: string;
    do {
      this.thread.imageSerial += 1;
      marker = `[Image #${this.thread.imageSerial}]`;
    } while (currentText.includes(marker));

    const insertAtCursor = (this.chatEditor as { insertTextAtCursor?: (text: string) => void })
      .insertTextAtCursor;
    if (typeof insertAtCursor === "function") {
      insertAtCursor.call(this.chatEditor, marker);
    } else {
      this.chatEditor.setText(currentText ? `${currentText} ${marker}` : marker);
    }
    if (!this.chatEditor.getExpandedText().includes(marker)) {
      this.thread.notice = "当前输入框无法插入图片占位符";
      this.tui.requestRender();
      return;
    }

    const label = formatAttachmentLabel(marker, bytes, mimeType);
    this.thread.pendingImages.push({ marker, bytes, mimeType, label });
    this.thread.pendingInput = this.chatEditor.getExpandedText();
    this.thread.notice = `已添加图片 ${label}`;
    this.tui.requestRender();
  }

  private removeAttachment(marker: string): void {
    const before = this.thread.pendingImages.length;
    this.thread.pendingImages = this.thread.pendingImages.filter((item) => item.marker !== marker);
    if (this.thread.pendingImages.length === before) return;
    const text = this.chatEditor.getExpandedText();
    const cleaned = text.replace(marker, "").replace(/\s{2,}/g, " ");
    this.chatEditor.setText(cleaned);
    this.thread.pendingInput = cleaned;
    this.thread.notice = "";
    this.tui.requestRender();
  }

  private clearAllAttachments(): void {
    if (!this.thread.pendingImages.length) return;
    let text = this.chatEditor.getExpandedText();
    for (const item of this.thread.pendingImages) {
      text = text.replace(item.marker, "");
    }
    text = text.replace(/\s{2,}/g, " ").trim();
    this.thread.pendingImages = [];
    this.chatEditor.setText(text);
    this.thread.pendingInput = text;
    this.thread.notice = "已清空待发送图片";
    this.tui.requestRender();
  }

  private async requestPasteImage(): Promise<void> {
    if (this.mode.kind !== "chat" || this.thread.busy) return;
    if (this.sshSession) {
      this.oscClipboard.request();
      return;
    }
    if (this.localPasteAbort) return;
    const controller = new AbortController();
    this.localPasteAbort = controller;
    this.pasteStatus = "读取本机图片 · Esc 取消";
    this.tui.requestRender();
    const timer = setTimeout(() => {
      if (this.localPasteAbort === controller) {
        this.cancelImagePaste();
        this.thread.notice = "读取本机图片超时";
        this.tui.requestRender();
      }
    }, this.pasteSettings.totalTimeoutMs);

    try {
      const pictures = await readLocalClipboardImages(
        this.pasteSettings.maxBytes,
        this.pasteSettings.maxImages,
        controller.signal,
      );
      if (controller.signal.aborted || this.disposed) return;
      this.reconcileAttachments();
      const unique = this.thread.pendingImages.map((item) => item.bytes);
      for (const pic of pictures) {
        if (!unique.some((existing) => existing.equals(pic.bytes))) {
          unique.push(pic.bytes);
        }
      }
      const total = unique.reduce((sum, buf) => sum + buf.length, 0);
      if (unique.length > this.pasteSettings.maxImages || total > this.pasteSettings.maxBytes) {
        this.thread.notice = "已超出单条消息的图片数量或容量上限，本次未添加图片";
        this.tui.requestRender();
        return;
      }
      for (const pic of pictures) {
        this.receivePastedImage(pic.bytes, pic.mimeType);
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        this.thread.notice =
          error instanceof Error ? error.message : "读取本机图片失败";
        this.tui.requestRender();
      }
    } finally {
      clearTimeout(timer);
      if (this.localPasteAbort === controller) {
        this.localPasteAbort = undefined;
        this.pasteStatus = "";
        this.tui.requestRender();
      }
    }
  }

  private handleChatSubmit(value: string): void {
    const restoreOnReject = (message: string) => {
      this.chatEditor.setText(value);
      this.thread.pendingInput = value;
      this.thread.notice = message;
      this.tui.requestRender();
    };
    if (this.pasteBusy) {
      restoreOnReject("图片接收中，请稍候或按 Esc 取消");
      return;
    }
    if (this.thread.busy) {
      restoreOnReject("上一轮仍在生成，请稍候");
      return;
    }
    // Editor.submitValue 会先清空缓冲区再触发 onSubmit，这里必须基于提交前的 value 核对附件占位符。
    this.reconcileAttachments(value);
    const trimmed = value.trim();
    const attachments = [...this.thread.pendingImages];
    if (!trimmed && attachments.length === 0) return;

    if (attachments.length > 0) {
      if (this.callbacks.isImagesBlocked()) {
        restoreOnReject("Pi 已禁用图片输入，请先移除附件");
        return;
      }
      if (!this.thread.modelSupportsImage()) {
        restoreOnReject("当前模型不支持图片，请切换视觉模型或移除附件");
        return;
      }
      const maxImages = this.thread.maxModelImages();
      if (attachments.length > maxImages) {
        restoreOnReject(`当前模型最多接收 ${maxImages} 张图片，请减少附件`);
        return;
      }
    }

    if (trimmed) {
      this.chatEditor.addToHistory(trimmed);
    }
    this.chatEditor.setText("");
    this.thread.pendingInput = "";
    this.thread.pendingImages = [];
    this.activePane = 0;
    this.scrollOffsets[0] = 0;
    void this.thread.send(trimmed, attachments);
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
    this.cancelImagePaste();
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
    this.cancelImagePaste();
    this.offTerminalInput();
    this.persistPendingInput();
    if (this.managesMouseReporting) {
      this.tui.terminal?.write?.("\x1b[?1000l\x1b[?1006l");
    }
  }

  /**
   * 处理全屏 Pi 派发的归一化鼠标事件，消费滚轮防止滚透主会话，并响应单次左键点击热区。
   */
  override handleMouse(event: TuiMouseEvent): ReturnType<Container["handleMouse"]> {
    if (event.type === "wheel") {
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

    if (event.type === "click" && event.button === "left" && (event.clickCount ?? 1) === 1) {
      const hit = this.handleLocalClick(event.x, event.y);
      if (hit) {
        const focusOverlay = hit.kind !== "unfocus" && hit.kind !== "dismiss" && hit.kind !== "apply";
        if (focusOverlay && !this._focused) {
          this.callbacks.onFocus();
        }
        return {
          handled: true,
          focus: focusOverlay,
          target: {
            component: this,
            originX: event.screenX - event.x,
            originY: event.screenY - event.y,
            width: event.width,
            height: event.height,
          },
        };
      }
      if (!this._focused) {
        this.callbacks.onFocus();
        return {
          handled: true,
          focus: true,
          target: {
            component: this,
            originX: event.screenX - event.x,
            originY: event.screenY - event.y,
            width: event.width,
            height: event.height,
          },
        };
      }
    }

    return undefined;
  }

  private resolveWheelPane(localX: number): 0 | 1 {
    if (!this.lastDualPane) return this.activePane;
    const borderOffset = this.borderless ? 0 : 1;
    return localX > borderOffset + this.lastLeftPaneWidth ? 1 : 0;
  }

  private parseSgrMouse(
    data: string,
  ): { button: number; col: number; row: number; pressed: boolean } | null {
    const match = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])$/.exec(data);
    if (!match) return null;
    return {
      button: Number(match[1]),
      col: Number(match[2]),
      row: Number(match[3]),
      pressed: match[4] === "M",
    };
  }

  private handleSgrMouseInput(data: string): boolean {
    const mouse = this.parseSgrMouse(data);
    if (!mouse) return false;
    if ((mouse.button & 64) === 64) {
      if (this.mode.kind === "chat") {
        this.scrollPane(this.activePane, (mouse.button & 1) === 0 ? 3 : -3);
      }
      return true;
    }
    // 仅响应无修饰键的左键单击，拖动释放时忽略以免干扰终端拖选文本。
    const isPlainLeft = (mouse.button & 3) === 0 && (mouse.button & 28) === 0;
    if (!isPlainLeft) return true;
    if (mouse.pressed) {
      this.pendingSgrPress = { col: mouse.col, row: mouse.row };
      return true;
    }
    const press = this.pendingSgrPress;
    this.pendingSgrPress = null;
    if (!press || press.col !== mouse.col || press.row !== mouse.row) {
      return true;
    }
    const bounds = this.callbacks.getOverlayBounds();
    if (!bounds) return true;
    const localX = mouse.col - 1 - bounds.col;
    const localY = mouse.row - 1 - bounds.row;
    if (localX < 0 || localY < 0 || localX >= bounds.width || localY >= bounds.height) {
      return true;
    }
    this.handleLocalClick(localX, localY);
    return true;
  }

  private handleLocalClick(localX: number, localY: number): HitAction | null {
    const matched = this.hitTargets.find(
      (target) => target.row === localY && localX >= target.startX && localX < target.endX,
    );
    if (!matched) return null;
    this.executeHitAction(matched.action);
    return matched.action;
  }

  private executeHitAction(action: HitAction): void {
    switch (action.kind) {
      case "pane":
        if (this.mode.kind === "chat") {
          this.activePane = action.pane;
          this.tui.requestRender();
        }
        return;
      case "apply":
        if (!this.thread.busy && this.mode.kind === "chat") {
          this.startApplyFlow();
        }
        return;
      case "newThread":
        if (this.mode.kind === "chat") {
          this.startNewThreadFlow();
        }
        return;
      case "pasteImage":
        if (this.mode.kind === "chat" && !this.thread.busy) {
          void this.requestPasteImage();
        }
        return;
      case "removeImage":
        if (this.mode.kind === "chat") {
          this.removeAttachment(action.marker);
        }
        return;
      case "clearImages":
        if (this.mode.kind === "chat") {
          this.clearAllAttachments();
        }
        return;
      case "edit":
        if (!this.thread.busy && this.mode.kind === "chat") {
          this.openDraftEditor("编辑草稿", this.thread.draft);
        }
        return;
      case "capture":
        if (!this.thread.busy && this.mode.kind === "chat") {
          if (!this.thread.lastAssistantChat) {
            this.thread.notice = "暂无可采用的助手回复";
            this.tui.requestRender();
            return;
          }
          this.openDraftEditor("采用最近回复为草稿", this.thread.lastAssistantChat);
        }
        return;
      case "versions":
        if (!this.thread.busy && this.mode.kind === "chat") {
          if (!this.thread.versions.length) {
            this.thread.notice = "暂无历史草稿版本";
            this.tui.requestRender();
            return;
          }
          this.mode = { kind: "versions", selectedIndex: 0 };
          this.syncEditorFocus();
          this.tui.requestRender();
        }
        return;
      case "unfocus":
        this.persistPendingInput();
        this.callbacks.onUnfocus();
        return;
      case "toggleWidth":
        if (this.mode.kind === "chat") {
          this.persistPendingInput();
          this.callbacks.onToggleWidth();
        }
        return;
      case "toggleHeight":
        this.callbacks.onToggleHeight();
        return;
      case "dismiss":
        if (this.thread.busy) {
          this.thread.abort();
        } else {
          this.persistPendingInput();
          this.callbacks.onDismiss();
        }
        return;
      case "saveEdit":
        if (this.mode.kind === "edit") {
          this.saveDraftEditor();
        }
        return;
      case "cancelSubMode":
        if (this.mode.kind !== "chat") {
          this.mode = { kind: "chat" };
          this.syncEditorFocus();
          this.tui.requestRender();
        }
        return;
      case "confirmSubMode":
        if (this.mode.kind === "versions") {
          this.restoreSelectedVersion();
        } else if (this.mode.kind === "confirmNew") {
          if (this.mode.selectedIndex === 0) {
            this.triggerNewThread();
          } else {
            this.mode = { kind: "chat" };
            this.syncEditorFocus();
            this.tui.requestRender();
          }
        } else if (this.mode.kind === "applyConfirm") {
          this.executeApplyConfirmChoice(this.mode.selectedIndex);
        }
        return;
      case "selectVersion":
        if (this.mode.kind === "versions") {
          if (this.mode.selectedIndex === action.index) {
            this.restoreSelectedVersion();
          } else {
            this.mode.selectedIndex = action.index;
            this.tui.requestRender();
          }
        }
        return;
      case "confirmNewChoice":
        if (this.mode.kind === "confirmNew") {
          if (action.choice === 0) {
            this.triggerNewThread();
          } else {
            this.mode = { kind: "chat" };
            this.syncEditorFocus();
            this.tui.requestRender();
          }
        }
        return;
      case "applyConfirmChoice":
        if (this.mode.kind === "applyConfirm") {
          this.executeApplyConfirmChoice(action.choice);
        }
        return;
    }
  }

  private scrollPane(pane: 0 | 1, deltaFromBottom: number): void {
    this.scrollOffsets[pane] = Math.max(0, this.scrollOffsets[pane] + deltaFromBottom);
    this.tui.requestRender();
  }

  override handleInput(data: string): void {
    if (this.handleSgrMouseInput(data)) {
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
    if (this.matchesPasteImageKey(data)) {
      void this.requestPasteImage();
      return;
    }
    if (
      this.sshSession &&
      this.pasteSettings.shortcut &&
      this.keybindings.matches(data, "app.clipboard.pasteImage")
    ) {
      return;
    }

    if (matchesKey(data, Key.escape)) {
      if (this.pasteBusy) {
        this.cancelImagePaste();
      } else if (this.thread.busy) {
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

    this.chatEditor.disableSubmit = this.thread.busy || this.pasteBusy;
    this.chatEditor.handleInput(data);
    this.thread.pendingInput = this.chatEditor.getExpandedText();
    this.reconcileAttachments();
  }

  private openDraftEditor(title: string, initialText: string): void {
    this.persistPendingInput();
    this.draftEditor.setText(initialText);
    this.mode = { kind: "edit", title };
    this.syncEditorFocus();
    this.tui.requestRender();
  }

  private saveDraftEditor(): void {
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
  }

  private handleEditModeInput(data: string): void {
    if (matchesKey(data, Key.escape)) {
      this.mode = { kind: "chat" };
      this.syncEditorFocus();
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, Key.ctrl("s")) || matchesKey(data, Key.alt("s"))) {
      this.saveDraftEditor();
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

  private restoreSelectedVersion(): void {
    if (this.mode.kind !== "versions") return;
    const count = this.thread.versions.length;
    if (count === 0) return;
    const versionIndex = count - 1 - this.mode.selectedIndex;
    this.thread.restoreVersion(versionIndex);
    this.activePane = 1;
    this.scrollOffsets[1] = 0;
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
      this.restoreSelectedVersion();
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

  private renderHeader(innerWidth: number, row: number, registerHit: (row: number, start: number, width: number, action: HitAction) => void): string {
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

    const winButtons: Array<{ label: string; action: HitAction }> = [
      { label: this.callbacks.getWidthMode() === "full" ? "[窗]" : "[宽]", action: { kind: "toggleWidth" } },
      { label: this.callbacks.getHeightMode() === "full" ? "[缩]" : "[高]", action: { kind: "toggleHeight" } },
      { label: "[×]", action: { kind: "dismiss" } },
    ];
    const buttonsText = winButtons.map((btn) => this.theme.fg("dim", btn.label)).join(" ");
    const modelPart = this.thread.modelId ? `${this.theme.fg("dim", this.thread.modelId)}  ` : "";
    const fullRight = `${modelPart}${buttonsText} `;
    const compactRight = `${buttonsText} `;

    const leftWidth = visibleWidth(left);
    let chosenRight = "";
    let includeModel = false;
    if (leftWidth + visibleWidth(fullRight) + 2 <= innerWidth) {
      chosenRight = fullRight;
      includeModel = Boolean(modelPart);
    } else if (leftWidth + visibleWidth(compactRight) + 2 <= innerWidth) {
      chosenRight = compactRight;
    }

    if (chosenRight) {
      const rightStart = innerWidth - visibleWidth(chosenRight);
      let cursor = rightStart + (includeModel ? visibleWidth(modelPart) : 0);
      for (const btn of winButtons) {
        const w = visibleWidth(btn.label);
        registerHit(row, cursor, w, btn.action);
        cursor += w + 1;
      }
      return fitWidth(left, rightStart) + chosenRight;
    }

    return fitWidth(left, innerWidth);
  }

  private renderChatBody(
    innerWidth: number,
    bodyHeight: number,
    subHeaderRow: number,
    registerHit: (row: number, start: number, width: number, action: HitAction) => void,
  ): {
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
      const rightActionLabel = this.thread.draft ? "[编辑]" : "[采用]";
      const rightActionKind: HitAction = this.thread.draft ? { kind: "edit" } : { kind: "capture" };
      const rightScrollPrefix =
        rightPane.hiddenAbove || rightPane.hiddenBelow
          ? `↑${rightPane.hiddenAbove} ↓${rightPane.hiddenBelow} `
          : "";
      const rightMeta = this.theme.fg("dim", `${rightScrollPrefix}${rightActionLabel} `);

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

      registerHit(subHeaderRow, 1, visibleWidth(leftLabel) - 1, { kind: "pane", pane: 0 });
      const rightStartX = leftWidth + 1;
      registerHit(subHeaderRow, rightStartX + 1, visibleWidth(rightLabel) - 1, { kind: "pane", pane: 1 });
      if (visibleWidth(rightLabel) + visibleWidth(rightMeta) + 2 <= rightWidth) {
        const btnStart = rightStartX + rightWidth - visibleWidth(rightActionLabel) - 1;
        registerHit(subHeaderRow, btnStart, visibleWidth(rightActionLabel), rightActionKind);
      }

      const subHeader =
        alignPair(leftLabel, leftScroll, leftWidth) +
        divider +
        alignPair(rightLabel, rightMeta, rightWidth);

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
    const chatTabWidth = visibleWidth(chatTab);
    const draftTabWidth = visibleWidth(draftTab);
    registerHit(subHeaderRow, 1, chatTabWidth, { kind: "pane", pane: 0 });
    registerHit(subHeaderRow, 1 + chatTabWidth + 1, draftTabWidth, { kind: "pane", pane: 1 });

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
      this.theme.fg("dim", "Enter 换行 · Ctrl+s 保存 · Esc 取消 "),
      innerWidth,
    );
    const raw = this.draftEditor.render(Math.max(1, innerWidth - 2)).slice(1, -1);
    const sliced = sliceEditorLines(raw, bodyHeight);
    const rows = Array.from({ length: bodyHeight }, (_, idx) =>
      " " + fitWidth(sliced[idx] ?? "", Math.max(1, innerWidth - 2)) + " ",
    );
    return { subHeader, rows };
  }

  private renderVersionsBody(
    innerWidth: number,
    bodyHeight: number,
    selectedIndex: number,
    bodyStartRow: number,
    registerHit: (row: number, start: number, width: number, action: HitAction) => void,
  ): { subHeader: string; rows: string[] } {
    const versions = this.thread.versions;
    const total = versions.length;
    const selectedVersionIndex = Math.max(0, total - 1 - selectedIndex);
    const selectedText = versions[selectedVersionIndex] ?? "";
    const subHeader = alignPair(
      " " + this.theme.fg("accent", this.theme.bold(`历史草稿（共 ${total} 版，恢复保留历史）`)),
      this.theme.fg("dim", "点击或 ↑↓ 预览 · 再次点击/Enter 恢复 "),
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
          if (idx < bodyHeight) {
            registerHit(bodyStartRow + idx, 1, Math.max(1, leftWidth - 2), {
              kind: "selectVersion",
              index: idx,
            });
          }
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
      const rowOffset = visibleList.length;
      if (rowOffset < bodyHeight) {
        registerHit(bodyStartRow + rowOffset, 1, Math.max(1, innerWidth - 2), {
          kind: "selectVersion",
          index: i,
        });
      }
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
    bodyStartRow: number,
    registerHit: (row: number, start: number, width: number, action: HitAction) => void,
  ): { subHeader: string; rows: string[] } {
    this.lastDualPane = false;
    const subHeader = alignPair(
      " " + this.theme.fg("warning", this.theme.bold("新建讨论")),
      this.theme.fg("dim", "点击选项或 ↑↓/Enter 确认 · Esc 取消 "),
      innerWidth,
    );
    const options = [
      "1. 确认新建讨论（清空当前讨论与草稿，刷新主会话最新快照）",
      "2. 取消，保留当前讨论",
    ];
    options.forEach((_, idx) => {
      const rowIndex = 2 + idx;
      if (rowIndex < bodyHeight) {
        registerHit(bodyStartRow + rowIndex, 1, Math.max(1, innerWidth - 2), {
          kind: "confirmNewChoice",
          choice: idx === 0 ? 0 : 1,
        });
      }
    });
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
    bodyStartRow: number,
    registerHit: (row: number, start: number, width: number, action: HitAction) => void,
  ): { subHeader: string; rows: string[] } {
    this.lastDualPane = false;
    const isStale = stage === "stale";
    const subHeader = alignPair(
      " " + this.theme.fg("warning", this.theme.bold(isStale ? "本轮未更新草稿" : "主输入框非空")),
      this.theme.fg("dim", "点击选项或 ↑↓/1-3 选择 · Esc 取消 "),
      innerWidth,
    );
    const options = isStale
      ? ["1. 取消，留在 Refine", "2. 仍回填当前草稿"]
      : ["1. 取消（保护主输入框原文）", "2. 替换主输入框原文", "3. 追加到主输入框末尾"];

    options.forEach((_, idx) => {
      const rowIndex = 2 + idx;
      if (rowIndex < bodyHeight) {
        registerHit(bodyStartRow + rowIndex, 1, Math.max(1, innerWidth - 2), {
          kind: "applyConfirmChoice",
          choice: idx,
        });
      }
    });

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
      return "当前焦点在主会话 · 按 Alt+r 或点击浮窗返回 Refine";
    }
    if (this.mode.kind === "edit") {
      return "正在编辑草稿 · 保存后会生成新版本，仍需回填到主输入框";
    }
    if (this.mode.kind === "versions") {
      return "点击任意版本实时预览全文，再次点击或点下方 [恢复] 设为最新版";
    }
    if (this.mode.kind === "confirmNew") {
      return "确认后将立即清空旧讨论并重新读取主会话最新上下文";
    }
    if (this.mode.kind === "applyConfirm") {
      return "回填只写入主输入框，不会自动发送给主 Agent";
    }
    if (this.pasteStatus) {
      return this.pasteStatus;
    }
    if (this.thread.busy) {
      return "正在生成回复… 生成期间可继续打字，点 [停止] 或按 Esc 中止";
    }
    if (this.thread.notice) {
      return this.thread.notice;
    }
    if (this.callbacks.isMainStale()) {
      return "主对话已有新消息 · 点下方 [新建] 或按 Alt+n 基于最新上下文新建讨论";
    }
    return "就绪 · Enter 发送讨论，可直接点击下方操作按钮或使用快捷键";
  }

  private renderActionBar(
    innerWidth: number,
    row: number,
    registerHit: (row: number, start: number, width: number, action: HitAction) => void,
  ): string {
    let chips: ActionChip[];
    if (this.mode.kind === "edit") {
      chips = [
        { label: "[保存]", shortcut: "Ctrl+s", action: { kind: "saveEdit" } },
        { label: "[取消]", shortcut: "Esc", action: { kind: "cancelSubMode" } },
      ];
    } else if (this.mode.kind === "versions") {
      chips = [
        { label: "[恢复]", shortcut: "Enter", action: { kind: "confirmSubMode" } },
        { label: "[返回]", shortcut: "Esc", action: { kind: "cancelSubMode" } },
        { label: "[切焦点]", shortcut: "Alt+r", action: { kind: "unfocus" } },
      ];
    } else if (this.mode.kind === "confirmNew" || this.mode.kind === "applyConfirm") {
      chips = [
        { label: "[确认]", shortcut: "Enter", action: { kind: "confirmSubMode" } },
        { label: "[取消]", shortcut: "Esc", action: { kind: "cancelSubMode" } },
      ];
    } else {
      chips = [
        { label: "[回填]", shortcut: "Alt+a", action: { kind: "apply" } },
        { label: "[贴图]", shortcut: this.pasteSettings.shortcut ?? "Ctrl+v", action: { kind: "pasteImage" } },
        { label: "[新建]", shortcut: "Alt+n", action: { kind: "newThread" } },
        { label: "[编辑]", shortcut: "Alt+e", action: { kind: "edit" } },
        { label: "[历史]", shortcut: "Alt+v", action: { kind: "versions" } },
        { label: "[采用]", shortcut: "Alt+c", action: { kind: "capture" } },
        { label: "[切焦点]", shortcut: "Alt+r", action: { kind: "unfocus" } },
        { label: this.thread.busy ? "[停止]" : "[收起]", shortcut: "Esc", action: { kind: "dismiss" } },
      ];
    }

    const compact = innerWidth < 104;
    const formatChip = (chip: ActionChip) => {
      const btn = this.theme.fg("accent", chip.label);
      if (compact || !chip.shortcut) return btn;
      return `${btn} ${this.theme.fg("dim", chip.shortcut)}`;
    };

    const bar = buildClickableChipBar(
      chips,
      Math.max(1, innerWidth - 2),
      formatChip,
      this.theme.fg("dim", " · "),
    );
    for (const span of bar.spans) {
      registerHit(row, 1 + span.startOffset, span.endOffset - span.startOffset, span.action);
    }
    return " " + bar.text;
  }

  private renderAttachmentsBar(
    innerWidth: number,
    row: number,
    registerHit: (row: number, start: number, width: number, action: HitAction) => void,
  ): string {
    const prefix = " " + this.theme.fg("dim", "图片: ");
    const prefixWidth = visibleWidth(prefix);
    const chips: ActionChip[] = [
      ...this.thread.pendingImages.map((item) => ({
        label: `[${item.label} ×]`,
        action: { kind: "removeImage", marker: item.marker } as HitAction,
      })),
      { label: "[清空]", action: { kind: "clearImages" } as HitAction },
    ];
    const bar = buildClickableChipBar(
      chips,
      Math.max(1, innerWidth - prefixWidth - 1),
      (chip) =>
        chip.action.kind === "clearImages"
          ? this.theme.fg("warning", chip.label)
          : this.theme.bg("userMessageBg", this.theme.fg("accent", chip.label)),
      " ",
    );
    for (const span of bar.spans) {
      registerHit(row, prefixWidth + span.startOffset, span.endOffset - span.startOffset, span.action);
    }
    return prefix + bar.text;
  }

  override render(width: number): string[] {
    const dialogWidth = Math.max(24, width);
    const borderColumns = this.borderless ? 0 : 2;
    const innerWidth = Math.max(22, dialogWidth - borderColumns);
    const borderOffset = this.borderless ? 0 : 1;

    const dialogHeight = getRefineDialogRows(
      this.callbacks.getHeightMode(),
      this.tui.terminal?.rows ?? process.stdout.rows,
    );
    if (dialogWidth < 34 || dialogHeight < 10) {
      this.hitTargets = [];
      return [
        fitWidth(this.theme.fg("warning", "Refine · 请放大终端 · Esc 收起"), dialogWidth),
      ];
    }

    const nextHits: HitTarget[] = [];
    const registerHit = (row: number, innerStart: number, spanWidth: number, action: HitAction) => {
      if (spanWidth <= 0) return;
      nextHits.push({
        row,
        startX: borderOffset + innerStart,
        endX: borderOffset + innerStart + spanWidth,
        action,
      });
    };

    const showChatInput = this.mode.kind === "chat";
    const showAttachments = showChatInput && this.thread.pendingImages.length > 0;
    const editorLines = showChatInput
      ? sliceEditorLines(
          this.chatEditor.render(Math.max(1, innerWidth - 4)).slice(1, -1),
          MAX_CHAT_EDITOR_LINES,
        )
      : [];

    // 固定外壳行：顶边框(0) + 标题(1) + 次标题(2) + 分隔线(3) + 主体(4..4+H-1) + 分隔线 + 状态行 + 附件行(可选) + 输入区 + 操作栏 + 底边框。
    const fixedRows = 8 + editorLines.length + (showAttachments ? 1 : 0);
    const bodyHeight = Math.max(MIN_BODY_ROWS, dialogHeight - fixedRows);
    const headerRow = 1;
    const subHeaderRow = 2;
    const bodyStartRow = 4;

    const headerLine = this.renderHeader(innerWidth, headerRow, registerHit);

    let bodyResult: { subHeader: string; rows: string[] };
    if (this.mode.kind === "edit") {
      bodyResult = this.renderEditBody(innerWidth, bodyHeight, this.mode.title);
    } else if (this.mode.kind === "versions") {
      bodyResult = this.renderVersionsBody(
        innerWidth,
        bodyHeight,
        this.mode.selectedIndex,
        bodyStartRow,
        registerHit,
      );
    } else if (this.mode.kind === "confirmNew") {
      bodyResult = this.renderConfirmNewBody(
        innerWidth,
        bodyHeight,
        this.mode.selectedIndex,
        bodyStartRow,
        registerHit,
      );
    } else if (this.mode.kind === "applyConfirm") {
      bodyResult = this.renderApplyConfirmBody(
        innerWidth,
        bodyHeight,
        this.mode.stage,
        this.mode.beforeMainText,
        this.mode.selectedIndex,
        bodyStartRow,
        registerHit,
      );
    } else {
      bodyResult = this.renderChatBody(innerWidth, bodyHeight, subHeaderRow, registerHit);
    }

    const lines: string[] = [
      this.topBorder(innerWidth),
      this.frameLine(headerLine, innerWidth),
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

    if (showAttachments) {
      const attachRow = lines.length;
      lines.push(
        this.frameLine(this.renderAttachmentsBar(innerWidth, attachRow, registerHit), innerWidth),
      );
    }

    if (showChatInput) {
      const promptPrefix = this._focused
        ? this.theme.fg("accent", " > ")
        : this.theme.fg("dim", " > ");
      editorLines.forEach((line, idx) => {
        const prefix = idx === 0 ? promptPrefix : "   ";
        lines.push(this.frameLine(prefix + line, innerWidth));
      });
    }

    const actionBarRow = lines.length;
    lines.push(this.frameLine(this.renderActionBar(innerWidth, actionBarRow, registerHit), innerWidth));
    lines.push(this.bottomBorder(innerWidth));

    this.hitTargets = nextHits;

    return lines.map((line) =>
      visibleWidth(line) > dialogWidth ? truncateToWidth(line, dialogWidth, "") : line,
    );
  }
}
