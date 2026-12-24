"""Run in an isolated Pi CLI with a local SSE model. Requires pexpect and pyte."""
import http.server,json,threading,os,time,pexpect,pyte,tempfile,pathlib,shutil
calls=[]
class Model(http.server.BaseHTTPRequestHandler):
 def log_message(self,*a):pass
 def do_POST(self):
  data=json.loads(self.rfile.read(int(self.headers["Content-Length"])))
  calls.append(data)
  self.send_response(200);self.send_header("Content-Type","text/event-stream");self.end_headers()
  n=len(calls)
  try:
   for part in (["MAIN_OK"] if n==1 else ["正文提到了 <refine-draft> 和 </refine-draft>，请继续说明。"] if n==9 else ["没有闭合\n<refine-draft>\n未完成的内容"] if n==10 else ["选择方向\n1. OPTION_A\n2. OPTION_B"] if n==7 else ["讨论中 **Pi**", "\n<refine-draft>\n",f"草稿{n} 保留 Merge Train","\n</refine-draft>"])+[None]:
    if n==5: time.sleep(.7)
    chunk={"id":"chatcmpl-test","model":"mock","object":"chat.completion.chunk","created":int(time.time()),"choices":[{"index":0,"delta":{"role":"assistant","content":part} if part else {},"finish_reason":None if part else "stop"}]}
    self.wfile.write(("data: "+json.dumps(chunk)+"\n\n").encode());self.wfile.flush();time.sleep(.05)
   self.wfile.write(b"data: [DONE]\n\n")
  except OSError:pass
server=http.server.ThreadingHTTPServer(("127.0.0.1",0),Model)
threading.Thread(target=server.serve_forever,daemon=True).start()
tmp=tempfile.TemporaryDirectory()
root=pathlib.Path(tmp.name)
(root/"models.json").write_text(json.dumps({"providers":{"localtest":{"baseUrl":f"http://127.0.0.1:{server.server_port}/v1","api":"openai-completions","apiKey":"mock","models":[{"id":"mock"}]}}}))
(root/"settings.json").write_text('{"quietStartup":true,"lastChangelogVersion":"1.11.0"}')
env=dict(HOME=str(root),PI_CODING_AGENT_DIR=str(root),PATH=os.environ["PATH"],TERM="xterm-256color",LANG="en_US.UTF-8",PI_OFFLINE="1",PI_SKIP_VERSION_CHECK="1")
cli=shutil.which("pi")
assert cli,"pi must be on PATH"
source=os.environ.get("REFINE_TEST_SOURCE")
args=["--no-session","--model","localtest/mock"]
if source:
 import subprocess
 env["GIT_TERMINAL_PROMPT"]="0"
 env["GIT_CONFIG_GLOBAL"]="/dev/null"
 env["GIT_CONFIG_NOSYSTEM"]="1"
 for k in ("HTTPS_PROXY","HTTP_PROXY","NO_PROXY","https_proxy","http_proxy","no_proxy","GIT_SSL_CAINFO","SSL_CERT_FILE","NODE_EXTRA_CA_CERTS"):
  if k in os.environ:env[k]=os.environ[k]
 subprocess.run([cli,"install",source],env=env,cwd=root,check=True,timeout=90)
 subprocess.run([cli,"list"],env=env,cwd=root,check=True)
else:
 args+=["-e",str(pathlib.Path(__file__).resolve().with_name("index.ts"))]
p=pexpect.spawn(cli,args,cwd=str(root),env=env,dimensions=(38,140),encoding="utf8",timeout=1)
screen=pyte.Screen(140,38);stream=pyte.Stream(screen)
def display():return "\n".join(l.rstrip() for l in screen.display)
def pump(d=.35):
 end=time.time()+d
 while time.time()<end:
  try: stream.feed(p.read_nonblocking(60000,.05))
  except pexpect.TIMEOUT: pass
  except pexpect.EOF:raise RuntimeError("Pi exited")
def wait(s,d=6):
 end=time.time()+d
 while time.time()<end:
  pump(.12)
  if s in display():print("OK",s,flush=True);return
 raise AssertionError(s)
def send(s):
 p.send(s);pump(.28)
def enter(s):
 send(s);send("\r")
F2="\x1bOQ";F6="\x1b[17~";F8="\x1b[19~"
try:
 wait("128k",30);pump(.5);enter("CONTEXT_MARK");wait("MAIN_OK")
 enter("/refine 评估流程");wait("草稿2")
 assert "CONTEXT_MARK" in str(calls[1]["messages"]) and "评估流程" in str(calls[1]["messages"])
 assert not calls[1].get("tools") and "提示词讨论助手" in str(calls[1]["messages"])
 enter("补充要求，中文标点。P95");wait("草稿3")
 # Wide layout: every row of the preview must start on the same terminal cell.
 edge=int(screen.columns*0.52)
 assert "你" in display() and "Pi" in display()
 for y in range(1,screen.lines-4):
  assert screen.buffer[y][edge].bg==screen.buffer[1][edge].bg, (y,edge)
  assert screen.buffer[y][edge-1].bg!=screen.buffer[y][edge].bg, (y,edge)
 assert "─" not in display()
 assert "评估流程" in str(calls[2]["messages"])
 send("pending");send(F2);wait("pending");send("\t");wait("草稿3");send("\t")
 send("\x1b");wait("恢复");send(F8);wait("pending")
 send(F6);wait("已回填");wait("草稿3");pump(.4);assert len(calls)==3
 send("\r");pump(.3);assert len(calls)==4 and "评估流程" not in str(calls[3]["messages"])
 wait("草稿4")
 assert not calls[3].get("tools") or "refine" not in str(calls[3].get("tools"))
 send("ORIGINAL_INPUT");send(F8);wait("pending");send(F6);wait("主输入框非空")
 send("\r");send("\x1b");wait("ORIGINAL_INPUT");assert len(calls)==4
 send(F8);wait("pending");send("\r");wait("生成中");send("\x1b");wait("草稿未变")
 assert len(calls)==5
 send(F2);pump(.3);wait("草稿3")
 p.setwinsize(24,80);screen.resize(24,80);pump(.5);send("\t");wait("草稿3")
 send("\x1b");wait("ORIGINAL_INPUT")
 send("\x15");enter("/refine --reset");wait("清空 Refine");send("\r");pump(.4)
 enter("/refine");wait("Tab 看草稿");pump(.6);send("\t");wait("草稿6");assert "评估流程" not in str(calls[5]["messages"])
 send("\x1bOS");wait("编辑草稿");send(" MANUAL");send("\r");wait("MANUAL")
 send("\x1b[18~");wait("恢复版本");send("\x1b[B");send("\r");wait("v3");wait("草稿6")
 send(F6);wait("已回填");assert "MANUAL" not in display()
 send("\x15");enter("/refine --reset");wait("清空 Refine");send("\r")
 send("UNSENT_MARK");send(F8);wait("OPTION_A");pump(.6)
 assert "UNSENT_MARK" in str(calls[6]["messages"]) and not calls[6].get("tools")
 send("\x1b[15~");wait("选择后可继续编辑");send("\x1b[B");send("\r")
 assert len(calls)==7
 send("\r");pump(.7);assert "OPTION_B" in str(calls[7]["messages"][-1])
 send("\t");wait("草稿8")
 send("\x1b");wait("UNSENT_MARK")
 send(F8);send("\t");enter("解释格式");wait("请继续说明");wait("F3 可采用最近回复")
 send("\t");wait("草稿8")
 send("\t");enter("继续");wait("未完成的内容");wait("F3 可采用最近回复")
 send("\t");wait("草稿8")
 print("PASS: main session isolation, no auto-send, conflict, abort, resize, reset")
except Exception:
 print(display(),len(calls));raise
finally:
 p.close(force=True);server.shutdown();tmp.cleanup()
