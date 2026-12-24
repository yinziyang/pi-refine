"""在隔离的真实 Pi 终端中运行 Refine 端到端测试，需安装 pexpect 与 pyte。"""
import http.server
import json
import os
import pathlib
import shutil
import subprocess
import tempfile
import threading
import time

import pexpect
import pyte

calls = []


class MockModelHandler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        length = int(self.headers["Content-Length"])
        data = json.loads(self.rfile.read(length))
        calls.append(data)
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        n = len(calls)
        if n == 1:
            parts = ["MAIN_OK"]
        elif n == 4:
            parts = ["MAIN_AFTER_APPLY"]
        elif n == 5:
            parts = ["正在慢速生成…", "第二段"]
        elif n == 7:
            parts = [
                "❓ **Q1** - **排查目标**：先聚焦哪个指标？\n"
                "1. OPTION_A\n"
                "2. OPTION_B\n\n"
                "➡️ 推荐：选 1（OPTION_A），与延迟反馈最直接相关。\n\n"
                "---\n\n"
                "❓ **Q2** - **环境范围**：沿用哪个环境？\n"
                "1. ENV_STAGE\n"
                "2. ENV_LOCAL\n\n"
                "➡️ 推荐：选 1（ENV_STAGE），与现有数据一致。"
            ]
        elif n == 9:
            parts = ["正文提到了 <refine-draft> 和 </refine-draft>，请继续说明。"]
        elif n == 10:
            parts = ["没有闭合\n<refine-draft>\n未完成的内容"]
        else:
            parts = [
                "讨论中 **Pi**",
                "\n<refine-draft>\n",
                f"草稿{n} 保留 Merge Train",
                "\n</refine-draft>",
            ]

        try:
            for part in [*parts, None]:
                if n == 5:
                    time.sleep(0.8)
                chunk = {
                    "id": "chatcmpl-test",
                    "model": "mock",
                    "object": "chat.completion.chunk",
                    "created": int(time.time()),
                    "choices": [
                        {
                            "index": 0,
                            "delta": {"role": "assistant", "content": part} if part else {},
                            "finish_reason": None if part else "stop",
                        }
                    ],
                }
                self.wfile.write(("data: " + json.dumps(chunk) + "\n\n").encode())
                self.wfile.flush()
                time.sleep(0.04)
            self.wfile.write(b"data: [DONE]\n\n")
        except OSError:
            pass


server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), MockModelHandler)
threading.Thread(target=server.serve_forever, daemon=True).start()

tmp = tempfile.TemporaryDirectory()
root = pathlib.Path(tmp.name)
(root / "models.json").write_text(
    json.dumps(
        {
            "providers": {
                "localtest": {
                    "baseUrl": f"http://127.0.0.1:{server.server_port}/v1",
                    "api": "openai-completions",
                    "apiKey": "mock",
                    "models": [{"id": "mock"}],
                }
            }
        }
    )
)
(root / "settings.json").write_text('{"quietStartup":true,"lastChangelogVersion":"1.11.0"}')

env = dict(
    HOME=str(root),
    PI_CODING_AGENT_DIR=str(root),
    PATH=os.environ["PATH"],
    TERM="xterm-256color",
    LANG="en_US.UTF-8",
    PI_OFFLINE="1",
    PI_SKIP_VERSION_CHECK="1",
)
cli = shutil.which("pi")
assert cli, "pi must be on PATH"

source = os.environ.get("REFINE_TEST_SOURCE")
args = ["--no-session", "--model", "localtest/mock"]
if source:
    env["GIT_TERMINAL_PROMPT"] = "0"
    env["GIT_CONFIG_GLOBAL"] = "/dev/null"
    env["GIT_CONFIG_NOSYSTEM"] = "1"
    for key in (
        "HTTPS_PROXY",
        "HTTP_PROXY",
        "NO_PROXY",
        "https_proxy",
        "http_proxy",
        "no_proxy",
        "GIT_SSL_CAINFO",
        "SSL_CERT_FILE",
        "NODE_EXTRA_CA_CERTS",
    ):
        if key in os.environ:
            env[key] = os.environ[key]
    subprocess.run([cli, "install", source], env=env, cwd=root, check=True, timeout=90)
    subprocess.run([cli, "list"], env=env, cwd=root, check=True)
else:
    args += ["-e", str(pathlib.Path(__file__).resolve().with_name("index.ts"))]

p = pexpect.spawn(cli, args, cwd=str(root), env=env, dimensions=(38, 140), encoding="utf8", timeout=1)
screen = pyte.Screen(140, 38)
stream = pyte.Stream(screen)


def lines():
    return [line.rstrip() for line in screen.display]


def display():
    return "\n".join(lines())


def pump(duration=0.35):
    end = time.time() + duration
    while time.time() < end:
        try:
            stream.feed(p.read_nonblocking(60000, 0.05))
        except pexpect.TIMEOUT:
            pass
        except pexpect.EOF:
            raise RuntimeError("Pi exited unexpectedly")


def wait(text, timeout=8):
    end = time.time() + timeout
    while time.time() < end:
        pump(0.12)
        if text in display():
            print("OK", text, flush=True)
            return
    raise AssertionError(f"Timed out waiting for: {text!r}")


def send(data, delay=0.28):
    p.send(data)
    pump(delay)


def enter(text):
    send(text)
    send("\r")


ALT_R = "\x1br"
ALT_N = "\x1bn"
ALT_A = "\x1ba"
ALT_E = "\x1be"
ALT_C = "\x1bc"
ALT_V = "\x1bv"
ALT_W = "\x1bw"
ALT_H = "\x1bh"
ALT_S = "\x1bs"
CTRL_S = "\x13"

try:
    # 1. 主会话准备上下文
    wait("128k", 30)
    pump(0.5)
    enter("CONTEXT_MARK")
    wait("MAIN_OK")

    # 2. 打开浮动弹窗并验证不挡住主会话、双栏边框对齐
    enter("/refine 评估流程")
    wait("草稿2")
    frame_lines = lines()
    top_rows = [i for i, l in enumerate(frame_lines) if "┌" in l and "┐" in l]
    bottom_rows = [i for i, l in enumerate(frame_lines) if "└" in l and "┘" in l]
    assert top_rows and bottom_rows, "未检测到带边框的浮动弹窗"
    top_y, bottom_y = top_rows[0], bottom_rows[-1]
    left_x = frame_lines[top_y].index("┌")
    right_x = frame_lines[top_y].index("┐")
    assert left_x > 0 and right_x < screen.columns - 1, (left_x, right_x)
    assert bottom_y < screen.lines - 2, f"浮窗占满高度遮挡底部主会话: {bottom_y}/{screen.lines}"
    assert "128k" in "\n".join(frame_lines[bottom_y + 1 :]), "底部主会话状态栏被遮挡"
    assert "● 讨论" in display() and "○ 草稿 v1" in display()
    assert "CONTEXT_MARK" in str(calls[1]["messages"]) and "评估流程" in str(calls[1]["messages"])
    assert not calls[1].get("tools") and "提示词讨论助手" in str(calls[1]["messages"])
    assert "决策树" in str(calls[1]["messages"]) and "追问态与出稿态严格互斥" in str(calls[1]["messages"])
    assert "开头小结" in str(calls[1]["messages"]) and "结尾收尾提示" in str(calls[1]["messages"])
    assert "nothing left silently assumed" in str(calls[1]["messages"])
    assert "用户本次补充" not in str(calls[1]["messages"])

    # 3. 多轮讨论与中文宽字符边框对齐检查
    enter("补充要求，中文标点。P95")
    wait("草稿3")
    frame_lines = lines()
    for y in range(top_y + 1, bottom_y):
        row = screen.buffer[y]
        assert row[left_x].data in ("│", "├"), (y, left_x, row[left_x].data)
        assert row[right_x].data in ("│", "┤"), (y, right_x, row[right_x].data)
    assert "评估流程" in str(calls[2]["messages"])

    # 4. 非阻塞焦点切换：Alt+r 切到主会话输入，不关弹窗，再切回 Refine
    send("pending")
    send(ALT_R)
    wait("主会话聚焦")
    send("MAIN_TYPED")
    wait("MAIN_TYPED")
    send(ALT_R)
    wait("pending")
    assert "主会话聚焦" not in display()

    # 5. 切宽（去侧边线方便复制）与切高
    send(ALT_W)
    pump(0.3)
    assert "┌" not in display() and "pending" in display()
    send(ALT_W)
    wait("┌")
    send(ALT_H)
    pump(0.25)
    send(ALT_H)
    pump(0.25)

    # 6. 窄屏自动单栏 + Tab 切栏
    p.setwinsize(24, 80)
    screen.resize(24, 80)
    pump(0.5)
    wait("Tab 看草稿")
    send("\t")
    wait("草稿3")
    send("\t")
    p.setwinsize(38, 140)
    screen.resize(38, 140)
    pump(0.5)

    # 7. Esc 收起与 Alt+r 恢复
    send("\x1b")
    wait("Alt+r 恢复")
    send(ALT_R)
    wait("pending")

    # 8. 安全回填：主输入框非空冲突保护（默认取消）+ 替换原文（不自动发送）
    send(ALT_A)
    wait("主输入框非空")
    send("\r")  # 默认选 1. 取消
    pump(0.3)
    assert "MAIN_TYPED" in display() and len(calls) == 3
    send(ALT_A)
    wait("主输入框非空")
    send("2")  # 选 2. 替换主输入框原文
    wait("已回填")
    wait("草稿3")
    pump(0.3)
    assert len(calls) == 3, "回填不应自动发送给主会话"

    # 主会话发送已回填的草稿
    send("\r")
    wait("MAIN_AFTER_APPLY")
    assert len(calls) == 4 and "评估流程" not in str(calls[3]["messages"])

    # 9. 流式生成中按 Esc 中止，草稿未变
    send(ALT_R)
    wait("pending")
    send("\r")
    wait("生成中")
    send("\x1b")
    wait("草稿未变")
    assert len(calls) == 5

    # 10. 收起后重置，测试无参数 /refine 不擅自发起模型调用
    send("\x1b")
    wait("Alt+r 恢复")
    enter("/refine --reset")
    wait("清空 Refine")
    send("\r")
    pump(0.4)

    enter("/refine")
    wait("不会执行工具")
    pump(0.6)
    assert len(calls) == 5, "无参数打开 /refine 不应自动调用模型"

    # 11. 弹窗内嵌多行草稿编辑（Alt+e、Enter 换行、Ctrl+s 保存）
    send(ALT_E)
    wait("编辑草稿")
    send("MANUAL_L1")
    send("\r")
    send("MANUAL_L2")
    send(CTRL_S)
    wait("已保存草稿 v1")
    wait("MANUAL_L1")
    wait("MANUAL_L2")

    # 再讨论一轮产生 v2，然后用 Alt+v 在弹窗内预览并恢复 v1 为 v3
    enter("继续完善")
    wait("草稿6")
    send(ALT_V)
    wait("历史草稿")
    send("\x1b[B")  # 下移选 v1
    wait("MANUAL_L1")
    send("\r")
    wait("已恢复 v1 为 v3")

    # 12. 重置后验证 Alt+r 首次带入未发送主输入 + 多轮追问无多余提示，直接回复继续讨论
    send("\x1b")
    enter("/refine --reset")
    wait("清空 Refine")
    send("\r")
    pump(0.4)

    send("UNSENT_MARK")
    send(ALT_R)
    wait("OPTION_A")
    wait("ENV_LOCAL")
    pump(0.35)
    assert "UNSENT_MARK" in str(calls[6]["messages"]) and not calls[6].get("tools")
    assert "发现推荐/选项" not in display() and "发现本轮问题" not in display()
    assert "Alt+p" not in display()
    enter("Q1 选 OPTION_B，Q2 同意")
    wait("草稿8")
    assert "OPTION_B" in str(calls[7]["messages"][-1])

    # 13. 标签容错与 Alt+c 采用最近回复进草稿编辑器
    enter("解释格式")
    wait("正文提到了")
    pump(0.35)
    assert "草稿8" in display()
    assert "继续讨论 · Alt+c" not in display()
    enter("继续")
    wait("未完成的内容")
    pump(0.35)
    assert "草稿8" in display()

    # 过期草稿回填二次确认 + 追加到主输入框末尾
    send(ALT_A)
    wait("本轮未更新草稿")
    send("2")
    wait("主输入框非空")
    send("3")
    wait("已回填")
    wait("UNSENT_MARK")
    wait("草稿8")

    # 恢复弹窗，验证 Alt+c 采用最近回复及 / 或 ! 命令前缀拦截
    send(ALT_R)
    wait("未完成的内容")
    send(ALT_C)
    wait("采用最近回复为草稿")
    send(ALT_S)
    wait("已保存草稿")

    send(ALT_E)
    wait("编辑草稿")
    # 移回首行行首插入 / 前缀，验证回填命令前缀拦截
    send("\x1b[A\x1b[A\x01")
    send("/danger ")
    send(CTRL_S)
    wait("已保存草稿")
    send(ALT_A)
    wait("可能触发命令")

    # 14. 浮窗内 Alt+n 新建讨论（取消与确认），并验证已同步最新主会话快照
    send(ALT_N)
    wait("新建讨论")
    send("\x1b")
    wait("未完成的内容")
    send(ALT_N)
    wait("新建讨论")
    send("\r")
    wait("已新建讨论")
    enter("全新话题")
    wait("草稿11")
    assert "MAIN_AFTER_APPLY" in str(calls[10]["messages"])
    assert "UNSENT_MARK" not in str(calls[10]["messages"])

    # 15. /refine --new 直接从主会话新建讨论
    send("\x1b")
    wait("Alt+r 恢复")
    send("\x15")
    enter("/refine --new 直接开启新话题")
    wait("草稿12")
    assert "全新话题" not in str(calls[11]["messages"])

    print("PASS: floating overlay, non-blocking focus, Alt+n new thread, grilling recommendations, inline panels, safety guards")
except Exception:
    print("=== SCREEN DUMP ===")
    print(display())
    print("=== CALL COUNT ===", len(calls))
    raise
finally:
    p.close(force=True)
    server.shutdown()
    tmp.cleanup()
