import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { constants as fsConstants, readFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { constants as zlibConstants, crc32, inflateSync } from "node:zlib";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { getImageDimensions, matchesKey, type KeyId } from "@earendil-works/pi-tui";

export interface PastedImageData {
  bytes: Buffer;
  mimeType: string;
}

export interface PasteAttachment {
  marker: string;
  bytes: Buffer;
  mimeType: string;
  label: string;
}

export interface ImagePasteSettings {
  shortcut?: KeyId;
  maxImages: number;
  maxBytes: number;
  responseTimeoutMs: number;
  idleTimeoutMs: number;
  totalTimeoutMs: number;
}

export interface OscClipboardOptions {
  write(data: string): void;
  receive(bytes: Buffer, mimeType: string): void;
  acceptChunk?(prefix: Buffer, chunk: Buffer): boolean;
  isPaste?(data: string): boolean;
  fail(message: string): void;
  progress(text?: string): void;
  maxBytes: number;
  responseTimeoutMs: number;
  idleTimeoutMs: number;
  totalTimeoutMs: number;
}

const OSC_PREFIX = "\x1b]5522;";
const ST_END = "\x1b\\";
const MALFORMED_MSG = "剪贴板响应异常";
const MAX_CHUNK_BYTES = 4096;
const MAX_FRAME_CHARS = 8192;
const SUPPORTED_MIMES = new Map<string, (bytes: Buffer) => boolean>([
  ["image/png", isValidPng],
  ["image/jpeg", isValidJpeg],
  ["image/webp", isValidWebp],
]);
const FILE_MIME_MAP = new Map<string, string>([
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webp", "image/webp"],
]);

const ADAM7_PASSES: ReadonlyArray<readonly [number, number, number, number]> = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2],
];

const MAC_CLIPBOARD_JXA = `
function run(argv) {
  ObjC.import('AppKit');
  const board = $.NSPasteboard.generalPasteboard;
  const items = board.pasteboardItems;
  const files = [];
  for (let i = 0; i < items.count; i++) {
    const item = items.objectAtIndex(i);
    if (!item.types.containsObject('public.file-url')) continue;
    if (files.length >= Number(argv[1])) return 'too-many';
    files.push(ObjC.unwrap(item.stringForType('public.file-url')));
  }
  if (files.length) return 'files\\n' + JSON.stringify(files);
  const formats = [
    ['public.png', 'image/png'],
    ['public.jpeg', 'image/jpeg'],
    ['org.webmproject.webp', 'image/webp'],
    ['public.tiff', 'image/png']
  ];
  for (const [type, mime] of formats) {
    if (!board.types.containsObject(type)) continue;
    let data = board.dataForType(type);
    if (type === 'public.tiff') {
      if (data.length > 128 * 1024 * 1024) return 'oversize';
      ObjC.import('ImageIO');
      const source = $.CGImageSourceCreateWithData(data, null);
      const props = ObjC.deepUnwrap($.CGImageSourceCopyPropertiesAtIndex(source, 0, null));
      const w = props.PixelWidth, h = props.PixelHeight;
      if (!(w > 0 && h > 0 && w <= 16384 && h <= 16384 && w * h <= 32 * 1024 * 1024)) return 'pixels';
      const frame = $.CGImageSourceCreateImageAtIndex(source, 0, null);
      const rep = $.NSBitmapImageRep.alloc.initWithCGImage(frame);
      data = rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $.NSDictionary.dictionary);
    }
    if (data.length > Number(argv[0])) return 'oversize';
    const out = $.NSFileHandle.fileHandleWithStandardOutput;
    out.writeData($(mime + '\\n').dataUsingEncoding($.NSUTF8StringEncoding));
    out.writeData(data);
    return;
  }
}`;

class ClipboardError extends Error {}
class MissingCommandError extends ClipboardError {}

function encodeBase64(value: string): string {
  return Buffer.from(value).toString("base64");
}

function parseShortcutKey(value: unknown): KeyId | undefined {
  if (typeof value !== "string") return undefined;
  const parts = value.toLowerCase().split("+");
  const key = parts.pop();
  if (!key || !/^[a-z0-9]$/.test(key) || new Set(parts).size !== parts.length) return undefined;
  if (parts.some((mod) => !["ctrl", "alt", "super", "shift"].includes(mod))) return undefined;
  if (!parts.some((mod) => mod !== "shift")) return undefined;
  return [...parts, key].join("+") as KeyId;
}

/**
 * 判断当前进程是否处于 SSH 远程终端会话中。
 */
export function isSshSession(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.SSH_TTY || env.SSH_CONNECTION || env.SSH_CLIENT);
}

/**
 * 读取 Pi 全局配置中的 remotePaste 参数，缺失时沿用安全默认值。
 */
export function readImagePasteSettings(): ImagePasteSettings {
  let raw: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(readFileSync(join(getAgentDir(), "settings.json"), "utf8")) as {
      remotePaste?: unknown;
    };
    if (parsed.remotePaste && typeof parsed.remotePaste === "object" && !Array.isArray(parsed.remotePaste)) {
      raw = parsed.remotePaste as Record<string, unknown>;
    }
  } catch {
    // 配置文件不存在或解析异常时退回内置安全默认值，不阻断 Refine 打开。
  }
  const positive = (name: string, fallback: number) => {
    const value = raw[name];
    return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 2_147_483_647
      ? value
      : fallback;
  };
  return {
    shortcut: parseShortcutKey(raw.shortcut),
    maxImages: positive("maxImages", 10),
    maxBytes: positive("maxBytes", 30 * 1024 * 1024),
    responseTimeoutMs: positive("responseTimeoutMs", 30_000),
    idleTimeoutMs: positive("idleTimeoutMs", 10_000),
    totalTimeoutMs: positive("totalTimeoutMs", 120_000),
  };
}

function isValidPngRows(buf: Buffer, compressed: Buffer): boolean {
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  const depth = buf[24];
  const color = buf[25];
  const interlace = buf[28];
  const channels = [1, 0, 3, 1, 2, 0, 4][color];
  if (
    !channels ||
    ![1, 2, 4, 8, 16].includes(depth) ||
    (color === 3 && depth === 16) ||
    (depth < 8 && color !== 0 && color !== 3) ||
    buf[26] ||
    buf[27] ||
    interlace > 1
  ) {
    return false;
  }
  if (width * height > 40_000_000) return false;
  const passes = interlace ? ADAM7_PASSES : ([[0, 0, 1, 1]] as const);
  const rows: Array<{ stride: number; count: number }> = [];
  let expected = 0;
  for (const [x, y, dx, dy] of passes) {
    if (x >= width || y >= height) continue;
    const stride = 1 + Math.ceil((Math.ceil((width - x) / dx) * channels * depth) / 8);
    const count = Math.ceil((height - y) / dy);
    rows.push({ stride, count });
    expected += stride * count;
  }
  if (expected > 160 * 1024 * 1024) return false;
  try {
    const raw = inflateSync(compressed, {
      chunkSize: Math.max(zlibConstants.Z_MIN_CHUNK, expected + 1),
      maxOutputLength: expected,
    });
    if (raw.length !== expected) return false;
    let offset = 0;
    for (const { stride, count } of rows) {
      for (let i = 0; i < count; i++, offset += stride) {
        if (raw[offset] > 4) return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

function isValidPng(buf: Buffer): boolean {
  if (buf.length < 33 || buf.toString("hex", 0, 8) !== "89504e470d0a1a0a") return false;
  let compressed: Buffer | undefined;
  let length = 0;
  for (let i = 8; i + 12 <= buf.length; ) {
    const size = buf.readUInt32BE(i);
    const kind = buf.toString("latin1", i + 4, i + 8);
    const end = i + 8 + size;
    if (end + 4 > buf.length || crc32(buf.subarray(i + 4, end)) !== buf.readUInt32BE(end)) {
      return false;
    }
    if ((i === 8) !== (kind === "IHDR")) return false;
    if (
      kind === "IHDR" &&
      (size !== 13 || !buf.readUInt32BE(i + 8) || !buf.readUInt32BE(i + 12))
    ) {
      return false;
    }
    if (kind === "IDAT" && size) {
      compressed ??= Buffer.allocUnsafe(buf.length - i);
      length += buf.copy(compressed, length, i + 8, end);
    }
    if (kind === "IEND") {
      if (!compressed || size || end + 4 !== buf.length) return false;
      return isValidPngRows(buf, compressed.subarray(0, length));
    }
    i = end + 4;
  }
  return false;
}

function isValidJpeg(buf: Buffer): boolean {
  if (buf.length < 4 || buf.readUInt16BE(0) !== 0xffd8 || buf.readUInt16BE(buf.length - 2) !== 0xffd9) {
    return false;
  }
  let frame = false;
  for (let i = 2; i + 4 <= buf.length; ) {
    if (buf[i++] !== 0xff) return false;
    while (buf[i] === 0xff) i++;
    const marker = buf[i++];
    if (i + 2 > buf.length) return false;
    const size = buf.readUInt16BE(i);
    if (size < 2 || i + size > buf.length) return false;
    if (marker >= 0xc0 && marker <= 0xc2) {
      frame =
        size >= 11 &&
        size === 8 + 3 * buf[i + 7] &&
        Boolean(buf.readUInt16BE(i + 3)) &&
        Boolean(buf.readUInt16BE(i + 5));
    }
    if (marker === 0xda) {
      return frame && size >= 8 && size === 6 + 2 * buf[i + 2] && i + size < buf.length - 2;
    }
    i += size;
  }
  return false;
}

function isValidWebp(buf: Buffer): boolean {
  if (
    buf.length < 16 ||
    buf.toString("latin1", 0, 4) !== "RIFF" ||
    buf.toString("latin1", 8, 12) !== "WEBP" ||
    buf.readUInt32LE(4) !== buf.length - 8
  ) {
    return false;
  }
  let frame = false;
  for (let i = 12; i < buf.length; ) {
    if (i + 8 > buf.length) return false;
    const kind = buf.toString("latin1", i, i + 4);
    const size = buf.readUInt32LE(i + 4);
    const start = i + 8;
    i = start + size + (size % 2);
    if (i > buf.length) return false;
    if (kind === "VP8L") frame = size > 5 && buf[start] === 0x2f && buf[start + 4] < 32;
    if (kind === "VP8 ") frame = size > 10 && buf.readUIntBE(start + 3, 3) === 0x9d012a;
  }
  return frame;
}

/**
 * 严格校验二进制图片内容与声明的 MIME 类型是否匹配且结构完整。
 */
export function isSupportedImage(bytes: Buffer, mimeType: string): boolean {
  return SUPPORTED_MIMES.get(mimeType)?.(bytes) ?? false;
}

/**
 * 为已附加图片生成简短可读标签，例如 `#1 PNG 1280×720`。
 */
export function formatAttachmentLabel(marker: string, bytes: Buffer, mimeType: string): string {
  const num = /#(\d+)/.exec(marker)?.[1] ?? "?";
  const format = mimeType.replace(/^image\//, "").toUpperCase();
  const dims = getImageDimensions(bytes.toString("base64"), mimeType);
  return dims ? `#${num} ${format} ${dims.widthPx}×${dims.heightPx}` : `#${num} ${format}`;
}

/**
 * 创建面向 SSH 远程会话的 Kitty OSC 5522 剪贴板读取器。
 * 仅在当前读取活跃或隔离残留回包时消费终端输入，避免与主会话剪贴板扩展冲突。
 */
export function createOscClipboard(options: OscClipboardOptions) {
  let active:
    | { id: string; mime: string; ready: boolean; buffer: Buffer; size: number }
    | undefined;
  let timer: NodeJS.Timeout | undefined;
  let deadline: NodeJS.Timeout | undefined;
  let escapeTimer: NodeJS.Timeout | undefined;
  let partial = "";
  let draining = false;
  let previousEsc = false;

  function arm(waiting = false) {
    clearTimeout(timer);
    timer = waiting
      ? setTimeout(() => fail("剪贴板响应超时，终端可能不支持图片粘贴"), options.responseTimeoutMs)
      : setTimeout(() => fail("图片传输空闲超时"), options.idleTimeoutMs);
  }

  function startRead(mime: string) {
    const id = randomBytes(12).toString("hex");
    active = { id, mime, ready: false, buffer: Buffer.alloc(0), size: 0 };
    arm(true);
    options.progress("等待剪贴板授权 · Esc 取消");
    try {
      options.write(`${OSC_PREFIX}type=read:id=${id};${encodeBase64(mime)}${ST_END}`);
    } catch {
      fail("无法向终端请求剪贴板");
    }
  }

  function cancel() {
    clearTimeout(timer);
    clearTimeout(deadline);
    clearTimeout(escapeTimer);
    if (partial.startsWith(OSC_PREFIX)) {
      partial = "";
      draining = true;
    }
    active = undefined;
  }

  function fail(message: string) {
    cancel();
    options.fail(draining ? `${message}，残留回包已隔离，请再次粘贴图片恢复输入` : message);
  }

  function handlePacket(body: string) {
    const rx = active;
    if (!rx) return;
    const [header, payload = "", extra] = body.split(";");
    const pairs = header.split(":");
    if (!pairs.includes(`id=${rx.id}`)) return;
    const fields = new Map<string, string>();
    for (const pair of pairs) {
      const idx = pair.indexOf("=");
      const name = pair.slice(0, idx);
      if (idx < 1 || fields.has(name)) return fail(MALFORMED_MSG);
      fields.set(name, pair.slice(idx + 1));
    }
    const status = fields.get("status");
    if (fields.get("type") !== "read" || extra !== undefined || (status !== "DATA" && payload)) {
      return fail(MALFORMED_MSG);
    }
    if (status === "EPERM") return fail("剪贴板授权被拒绝");
    if (status === "EBUSY") return fail("终端剪贴板正忙");
    if (status === "ENOSYS") return fail("终端不支持图片粘贴");
    if (!rx.ready) {
      if (status !== "OK") return fail(MALFORMED_MSG);
      rx.ready = true;
      arm();
      return options.progress("接收图片中 · Esc 取消");
    }
    if (status === "DATA") {
      if (fields.get("mime") !== encodeBase64(rx.mime)) return fail(MALFORMED_MSG);
      const chunk = Buffer.from(payload, "base64");
      if (chunk.length > MAX_CHUNK_BYTES || chunk.toString("base64") !== payload) {
        return fail(MALFORMED_MSG);
      }
      if (!chunk.length && rx.mime !== ".") return fail("剪贴板图片为空");
      const limit = rx.mime === "." ? MAX_CHUNK_BYTES : options.maxBytes;
      const nextSize = rx.size + chunk.length;
      if (nextSize > limit) return fail(rx.mime === "." ? MALFORMED_MSG : "图片超过容量上限");
      if (
        rx.mime !== "." &&
        options.acceptChunk?.(rx.buffer.subarray(0, rx.size), chunk) === false
      ) {
        return fail("图片超过容量上限");
      }
      if (nextSize > rx.buffer.length) {
        const grown = Buffer.allocUnsafe(Math.min(limit, Math.max(nextSize, rx.buffer.length * 2)));
        rx.buffer.copy(grown, 0, 0, rx.size);
        rx.buffer = grown;
      }
      chunk.copy(rx.buffer, rx.size);
      if (rx.mime !== "." && nextSize >>> 20 !== rx.size >>> 20) {
        options.progress(`已接收 ${nextSize >>> 20} MiB · Esc 取消`);
      }
      rx.size = nextSize;
      arm();
      return;
    }
    if (status !== "DONE") return fail(MALFORMED_MSG);
    const bytes = rx.buffer.subarray(0, rx.size);
    if (rx.mime === ".") {
      const listing = bytes.toString().split(/\s+/);
      const mime = [...SUPPORTED_MIMES.keys()].find((type) => listing.includes(type));
      if (!mime) return fail("剪贴板没有支持的图片");
      return startRead(mime);
    }
    if (!bytes.length) return fail("剪贴板图片为空");
    if (!isSupportedImage(bytes, rx.mime)) return fail("图片损坏或格式不符");
    cancel();
    options.receive(rx.size === rx.buffer.length ? bytes : Buffer.from(bytes), rx.mime);
  }

  function onTerminalInput(data: string): { consume: true } | { data: string } | undefined {
    // 仅在 Refine 自身处于活跃请求、正在拼帧或排空残留时介入，不拦截主会话的远程粘贴回包。
    if (!active && !partial && !draining) {
      previousEsc = data.endsWith("\x1b");
      return undefined;
    }

    const splitStart = previousEsc && data === "]";
    const splitEnd = previousEsc && data === "\\";
    previousEsc = data.endsWith("\x1b");
    const end = data.endsWith(ST_END) || splitEnd ? 2 : data.endsWith("\x07") ? 1 : 0;

    if (splitStart || data.startsWith("\x1b]")) {
      if (!active) clearTimeout(timer);
      clearTimeout(escapeTimer);
      partial = "";
      draining = false;
      if (splitStart) data = "\x1b]";
    } else if (!partial && !draining) {
      return undefined;
    } else if (data === "\x1b" && (draining || partial.length >= OSC_PREFIX.length)) {
      clearTimeout(escapeTimer);
      if (active) escapeTimer = setTimeout(() => fail("已取消图片粘贴"), 100);
    } else if (draining && !end && (options.isPaste?.(data) || /[^A-Za-z0-9+:;=/]/.test(data))) {
      return undefined;
    } else if (data.charCodeAt(0) < 32 && (matchesKey(data, "ctrl+c") || matchesKey(data, "escape"))) {
      return undefined;
    }

    if (!draining) {
      const next = partial + data;
      if (partial.length < OSC_PREFIX.length && !next.startsWith(OSC_PREFIX) && !OSC_PREFIX.startsWith(next)) {
        const digits = partial.slice(2);
        partial = "";
        return digits ? { data: digits + data } : undefined;
      }
      if (next.length > MAX_FRAME_CHARS) {
        partial = "";
        draining = !end;
        if (active && next.slice(0, MAX_FRAME_CHARS).includes(`id=${active.id}`)) {
          fail(MALFORMED_MSG);
        }
      } else if (end) {
        partial = "";
        handlePacket(next.slice(OSC_PREFIX.length, -end));
      } else {
        if (!active && partial.length < OSC_PREFIX.length && next.startsWith(OSC_PREFIX)) {
          timer = setTimeout(() => fail("收到不完整的终端回包"), options.idleTimeoutMs);
        }
        partial = next;
      }
    }

    if (end) {
      if (!active) clearTimeout(timer);
      clearTimeout(escapeTimer);
      partial = "";
      draining = false;
    }
    return { consume: true };
  }

  return {
    get busy() {
      return Boolean(active);
    },
    request() {
      if (active) return;
      deadline = setTimeout(() => fail("图片粘贴总超时"), options.totalTimeoutMs);
      startRead(".");
    },
    cancel,
    onTerminalInput,
  };
}

/**
 * 读取本机桌面剪贴板中的图片或复制的图片文件（支持 macOS 与 Linux Wayland/X11）。
 */
export async function readLocalClipboardImages(
  maxBytes: number,
  maxImages: number,
  signal: AbortSignal,
): Promise<PastedImageData[]> {
  try {
    if (signal.aborted) throw new ClipboardError("已取消读取剪贴板");
    if (!Number.isSafeInteger(maxImages) || maxImages < 1) throw new ClipboardError("图片超过数量上限");
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new ClipboardError("图片超过容量上限");
    const images = await readLocalPlatform(maxBytes, maxImages, signal);
    if (signal.aborted) throw new ClipboardError("已取消读取剪贴板");
    if (!images.length) throw new ClipboardError("剪贴板没有支持的图片");
    for (const { bytes, mimeType } of images) {
      if (bytes.length > maxBytes) throw new ClipboardError("图片超过容量上限");
      if (!isSupportedImage(bytes, mimeType)) throw new ClipboardError("图片损坏或格式不符");
    }
    return images;
  } catch (error) {
    if (error instanceof ClipboardError) throw error;
    throw new Error("无法读取剪贴板或图片文件，请检查权限");
  }
}

async function readLocalPlatform(
  maxBytes: number,
  maxImages: number,
  signal: AbortSignal,
): Promise<PastedImageData[]> {
  const timeoutMs = 30_000;

  function runCommand(file: string, args: string[], limit: number): Promise<Buffer> {
    return new Promise<Buffer>((resolve, reject) => {
      if (signal.aborted) return reject(new ClipboardError("已取消读取剪贴板"));
      const child = spawn(file, args, { stdio: ["ignore", "pipe", "ignore"] });
      const chunks: Buffer[] = [];
      let size = 0;
      let err: Error | undefined;
      function stop(message: string) {
        if (err) return;
        err = new ClipboardError(message);
        child.stdout.destroy();
        child.kill("SIGKILL");
      }
      const onAbort = () => stop("已取消读取剪贴板");
      const timer = setTimeout(() => stop("读取系统剪贴板超时"), timeoutMs);
      signal.addEventListener("abort", onAbort, { once: true });
      child.stdout.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > limit) return stop("图片超过容量上限");
        chunks.push(chunk);
      });
      child.stdout.on("error", () => stop("无法读取系统剪贴板，请检查工具及授权"));
      child.on("error", (cause: NodeJS.ErrnoException) => {
        if (cause.code === "ENOENT") {
          err ??= new MissingCommandError(`缺少剪贴板工具 ${file}`);
        } else {
          stop("无法读取系统剪贴板，请检查工具及授权");
        }
      });
      child.once("close", (code) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        if (err || code !== 0) {
          reject(err ?? new ClipboardError("无法读取系统剪贴板，请检查工具及授权"));
        } else {
          resolve(Buffer.concat(chunks, size));
        }
      });
    });
  }

  async function readFileUrls(urls: string[]): Promise<PastedImageData[]> {
    if (urls.length > maxImages) throw new ClipboardError("图片超过数量上限");
    const images: PastedImageData[] = [];
    let remaining = maxBytes;
    for (const url of urls) {
      if (signal.aborted) throw new ClipboardError("已取消读取剪贴板");
      if (typeof url !== "string" || !/^file:\/\/(?:localhost)?\/[^?#\s]+$/u.test(url)) {
        throw new ClipboardError("仅支持本地文件引用");
      }
      const filePath = fileURLToPath(url);
      const mimeType = FILE_MIME_MAP.get(extname(filePath).toLowerCase());
      if (!mimeType) throw new ClipboardError("复制的文件不是支持的图片");
      const handle = await open(
        filePath,
        fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
      );
      try {
        const stat = await handle.stat();
        if (!stat.isFile()) throw new ClipboardError("复制的不是普通文件");
        if (stat.size > remaining) throw new ClipboardError("图片超过容量上限");
        const bytes = Buffer.allocUnsafe(stat.size);
        let offset = 0;
        while (offset < bytes.length) {
          if (signal.aborted) throw new ClipboardError("已取消读取剪贴板");
          const { bytesRead } = await handle.read(
            bytes,
            offset,
            Math.min(bytes.length - offset, 64 * 1024),
          );
          if (!bytesRead) throw new ClipboardError("读取图片文件不完整");
          offset += bytesRead;
        }
        remaining -= bytes.length;
        images.push({ bytes, mimeType });
      } finally {
        await handle.close();
      }
    }
    return images;
  }

  async function readLinux(wayland: boolean): Promise<PastedImageData[]> {
    const readType = (type: string, limit: number) =>
      wayland
        ? runCommand("wl-paste", type ? ["--type", type, "--no-newline"] : ["--list-types"], limit)
        : runCommand("xclip", ["-selection", "clipboard", "-t", type || "TARGETS", "-o"], limit);
    const types = (await readType("", 65536)).toString().split(/\r?\n/);
    const copiedFiles = "x-special/gnome-copied-files";
    if (types.includes(copiedFiles)) {
      const [action, ...urls] = (await readType(copiedFiles, 65536))
        .toString()
        .trimEnd()
        .split(/\r?\n/);
      if (action !== "copy" || !urls.length) throw new ClipboardError("剪贴板没有支持的图片");
      return readFileUrls(urls);
    }
    const mimeType = ["image/png", "image/jpeg", "image/webp"].find((type) => types.includes(type));
    if (!mimeType) throw new ClipboardError("剪贴板没有支持的图片");
    const bytes = await readType(mimeType, maxBytes);
    return [{ bytes, mimeType }];
  }

  if (process.platform === "darwin") {
    const args = ["-l", "JavaScript", "-e", MAC_CLIPBOARD_JXA, String(maxBytes), String(maxImages)];
    const result = await runCommand("/usr/bin/osascript", args, Math.max(maxBytes + 32, 65536));
    const sep = result.indexOf(10);
    const mimeType = result.toString("utf8", 0, sep);
    if (mimeType === "oversize") throw new ClipboardError("图片超过容量上限");
    if (mimeType === "too-many") throw new ClipboardError("图片超过数量上限");
    if (mimeType === "pixels") throw new ClipboardError("剪贴板位图像素超过上限或尺寸无效");
    if (mimeType === "files") {
      return readFileUrls(JSON.parse(result.toString("utf8", sep + 1)) as string[]);
    }
    if (!mimeType.startsWith("image/")) throw new ClipboardError("剪贴板没有支持的图片");
    return [{ bytes: result.subarray(sep + 1), mimeType }];
  }

  if (process.platform === "linux") {
    if (process.env.WAYLAND_DISPLAY) {
      try {
        return await readLinux(true);
      } catch (error) {
        if (!(error instanceof MissingCommandError) || !process.env.DISPLAY) throw error;
      }
    }
    if (process.env.DISPLAY) return readLinux(false);
  }

  throw new ClipboardError("未检测到支持的桌面剪贴板");
}
