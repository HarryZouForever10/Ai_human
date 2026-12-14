/* 魔镜女巫语音助手前端。
 *
 * 下行音频：WebRTC——POST /rtc/offer 建连，音频（Opus）走 RTP 轨，
 *           挂隐藏 <audio> 播放（Chrome 对 RTC 音轨的解码只在媒体元素上才启动）。
 * WS /ws：上行麦克风、文字和控制事件；下行转写、状态及非 RTC 模式的音频。
 */

"use strict";

const VOX_JS_VERSION = "20261214g";  // 排障用：Console 里 VOX_JS_VERSION 可验版本
console.log("VOXEMW JS", VOX_JS_VERSION);

const SAMPLE_RATE = 16000;

const els = {
  stage: document.querySelector(".stage"),
  caption: document.getElementById("caption"),
  personaSelect: document.getElementById("persona-select"),
  personaImport: document.getElementById("persona-import"),
  personaFile: document.getElementById("persona-file"),
  transcript: document.getElementById("transcript"),
  micBtn: document.getElementById("mic-btn"),
  voiceMode: document.getElementById("voice-mode"),
  textMode: document.getElementById("text-mode"),
  textPanel: document.getElementById("text-panel"),
  chatList: document.getElementById("chat-list"),
  chatNew: document.getElementById("chat-new"),
  chatDelete: document.getElementById("chat-delete"),
  textForm: document.getElementById("text-form"),
  messageInput: document.getElementById("message-input"),
  sendBtn: document.getElementById("send-btn"),
  avatarStage: document.getElementById("avatar-stage"),
  avatarWindow: document.getElementById("avatar-window"),
  avatarCanvas: document.getElementById("avatar-canvas"),
  avatarPlaceholder: document.getElementById("avatar-placeholder"),
  avatarTools: document.getElementById("avatar-tools"),
  avatarUpload: document.getElementById("avatar-upload"),
  avatarFile: document.getElementById("avatar-file"),
  avatarReset: document.getElementById("avatar-reset"),
  avatarFit: document.getElementById("avatar-fit"),
  avatarAdjust: document.getElementById("avatar-adjust"),
  avatarResize: document.getElementById("avatar-resize"),
  avatarPhotoStatus: document.getElementById("avatar-photo-status"),
};

let ws = null;
let mic = null;
let personas = [];
let defaultPersona = null;
let importedPersonas = [];
const personaStorageKey = "voxemw.imported-personas";
let assistantLine = null; // 正在流式累积的助手文本行
let assistantMessage = null;
let lineGotDeltas = false; // 当前行已收到逐字 delta（新上游 delta+done 双发，done 只收尾不重复上屏）
let rtcEnabled = false;   // vox.status 下发：下行音频走 WebRTC
let pc = null;            // RTCPeerConnection
let sessionReady = false;
let visionEnabled = false;
let textSubmission = null;
let textEventSequence = 0;
const avatarPhoto = { available: false, changing: false };
let acceptedPhoto = null;
let pendingPhoto;
let restorePhoto = false;

const chatStorageKey = "voxemw.chats";
let chats = [];
let activeChat;
let historyConnection = null;


// ---------------------------------------------------------------------------
// PCM 编解码（麦克风上行）
// ---------------------------------------------------------------------------

function floatTo16BitPCM(float32) {
  const int16 = new Int16Array(float32.length);
  for (let i = 0; i < float32.length; i++) {
    const s = Math.max(-1, Math.min(1, float32[i]));
    int16[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return int16;
}

function base64FromInt16(int16) {
  const bytes = new Uint8Array(int16.buffer);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

// RTC 音频输出：挂隐藏 <audio> 元素——Chrome 对 WebRTC 远端音轨只有挂到
// 媒体元素上才开始解码（WebAudio 直通在 Chrome 里是静音，Safari 正常；
// MediaRecorder 能录到是因为录制强制解码。2026-08-23 实测定案）。
// 元素 play() 需用户手势，各按钮点击处兜底补一次。
let rtcAudioEl = null;

function ensureRtcAudio() {
  if (!rtcAudioEl) {
    rtcAudioEl = document.createElement("audio");
    rtcAudioEl.id = "rtc-audio";
    rtcAudioEl.autoplay = true;
    rtcAudioEl.playsInline = true;
    rtcAudioEl.muted = false;
    rtcAudioEl.volume = 1.0;
    rtcAudioEl.style.display = "none";
    document.body.appendChild(rtcAudioEl);
  }
  rtcAudioEl.play().catch(() => {});
  return rtcAudioEl;
}

// ---------------------------------------------------------------------------
// WebRTC 音频：RTP 轨下行，隐藏 <audio> 播放
// ---------------------------------------------------------------------------

async function startRTC() {
  if (pc) return;  // 一次 WS 会话只建一路
  // ICE 配置现取：服务端下发本地 coturn 凭证
  let iceServers = [];
  try {
    iceServers = (await (await fetch("/rtc/ice")).json()).ice_servers || [];
  } catch (_) { /* 取不到就裸 host candidate，LAN 还能用 */ }
  // SSH 隧道场景（页面在 localhost 且有服务端 TURN 下发）：强制 relay——host
  // candidate 是双方各自的私网/环回地址，互指必败；媒体走 coturn TCP 中继。
  // 本机直连（localhost 但无 TURN 下发，如 Mac 本地版）回退 all：loopback
  // host candidate 直连即可，强制 relay 会零候选哑连（2026-08-22 实测踩坑）。
  const isTunnel = ["localhost", "127.0.0.1"].includes(location.hostname);
  const conn = new RTCPeerConnection({
    iceServers,
    iceTransportPolicy: isTunnel && iceServers.length > 0 ? "relay" : "all",
  });
  pc = conn;
  conn.ontrack = (e) => {
    if (e.track.kind === "audio") {
      // 音频挂独立隐藏 <audio>（Chrome 对 RTC 音轨的解码只在媒体元素上才启动）
      const el = ensureRtcAudio();
      el.srcObject = new MediaStream([e.track]);
      el.play().catch(() => {});
    }
  };
  conn.onconnectionstatechange = () => {
    if (["failed", "closed"].includes(conn.connectionState)) {
      // 媒体链路断了（隧道抖动等）：2s 后自动重建，跟 WS 重连一个思路。
      // 用局部变量 conn 判定/操作——全局 pc 可能被重入的新连接占用
      if (pc === conn) {
        pc = null;
      }
      conn.close();
      setTimeout(() => {
        if (ws && ws.readyState === WebSocket.OPEN && rtcEnabled && !pc) {
          startRTC().catch(() => {});
        }
      }, 2000);
    }
  };
  // 显式 recvonly transceiver：Safari 对 createOffer({offerToReceive*}) 老语法
  // 会产出零 m-section 的空 offer（iPad 实测 500），addTransceiver 全浏览器一致
  conn.addTransceiver("audio", { direction: "recvonly" });
  const offer = await conn.createOffer();
  await conn.setLocalDescription(offer);
  // aiortc 不支持 trickle：offer 必须带齐候选。TURN 走 TCP 隧道可能较慢，给足 15s
  await Promise.race([
    new Promise((resolve) => {
      if (conn.iceGatheringState === "complete") return resolve();
      conn.addEventListener("icegatheringstatechange", () => {
        if (conn.iceGatheringState === "complete") resolve();
      });
    }),
    new Promise((resolve) => setTimeout(resolve, 15000)),
  ]);
  if (pc !== conn) { conn.close(); return; }  // 建连期间被断开回收，直接放弃
  const res = await fetch("/rtc/offer", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      sdp: conn.localDescription.sdp,
      type: conn.localDescription.type,
    }),
  });
  if (!res.ok) {
    addLine("sys", `⚠ WebRTC 建连失败（HTTP ${res.status}），刷新重试`);
    if (pc === conn) pc = null;
    conn.close();
    return;
  }
  if (pc !== conn) { conn.close(); return; }
  await conn.setRemoteDescription(await res.json());
  // 排障：12s 后把 ICE 状态+候选回传服务端日志（隧道/TURN 链路黑盒开灯）
  setTimeout(() => {
    if (pc !== conn) return;
    const cands = (conn.localDescription ? conn.localDescription.sdp : "")
      .split("\n")
      .filter((l) => l.includes("candidate:"))
      .map((l) => l.trim().slice(0, 120));
    fetch("/rtc/debug", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        js: VOX_JS_VERSION,
        tunnel: isTunnel,
        iceGatheringState: conn.iceGatheringState,
        iceConnectionState: conn.iceConnectionState,
        connectionState: conn.connectionState,
        candidates: cands,
      }),
    }).catch(() => {});
  }, 12000);
}

function stopRTC() {
  if (!pc) return;
  pc.close();
  pc = null;
}

// ---------------------------------------------------------------------------
// 麦克风（AudioWorklet 采集，16kHz mono）
// ---------------------------------------------------------------------------

const WORKLET_SRC = `
class PCMCapture extends AudioWorkletProcessor {
  process(inputs) {
    const input = inputs[0];
    if (input && input[0] && input[0].length > 0) {
      this.port.postMessage(input[0].slice(0));
    }
    return true;
  }
}
registerProcessor("pcm-capture", PCMCapture);
`;

async function startMic() {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
  });
  if (els.textMode.checked) {
    stream.getTracks().forEach((track) => track.stop());
    return;
  }
  const ctx = new AudioContext({ sampleRate: SAMPLE_RATE });
  const workletUrl = URL.createObjectURL(new Blob([WORKLET_SRC], { type: "application/javascript" }));
  try {
    await ctx.audioWorklet.addModule(workletUrl);
  } catch (error) {
    stream.getTracks().forEach((track) => track.stop());
    void ctx.close();
    throw error;
  } finally {
    URL.revokeObjectURL(workletUrl);
  }
  if (els.textMode.checked) {
    stream.getTracks().forEach((track) => track.stop());
    void ctx.close();
    return;
  }
  const source = ctx.createMediaStreamSource(stream);
  const node = new AudioWorkletNode(ctx, "pcm-capture");
  node.port.onmessage = (e) => {
    if (mic?.node === node && !els.textMode.checked && !avatarPhoto.changing &&
        sessionReady && ws?.readyState === WebSocket.OPEN) {
      const int16 = floatTo16BitPCM(e.data);
      ws.send(JSON.stringify({ type: "input_audio_buffer.append", audio: base64FromInt16(int16) }));
    }
  };
  source.connect(node);
  const gain = ctx.createGain();
  gain.gain.value = 0;
  node.connect(gain);
  gain.connect(ctx.destination);
  mic = { ctx, stream, node };
  // iOS WKWebView 会在播放间隙把音频会话挂起，麦克风轨道被系统 mute/end，
  // 页面看起来正常但上行再没声音（聊几轮就「自动不聊」的元凶，2026-08-24 日志实锤：
  // 管线 listening re-enabled 后再没收到任何音频）。挂上监听，自动重启麦克风。
  const track = stream.getAudioTracks()[0];
  if (track) {
    track.onended = () => restartMic("ended");
    track.onmute = () => {
      // 临时静音可能只是路由切换，给 3s 自愈窗口，没恢复就重启
      setTimeout(() => {
        if (mic && track.muted) restartMic("muted");
      }, 3000);
    };
  }
}

async function restartMic(reason) {
  if (!mic || micStarting) return;  // 用户主动停的/正在启动，不动
  addLine("sys", `⚠ 麦克风被系统挂起（${reason}），自动重启`);
  stopMic();
  try {
    await startMic();
  } catch (e) {
    addLine("sys", `⚠ 麦克风重启失败: ${e.message}`);
  } finally {
    updateControls();
  }
}

function stopMic() {
  if (!mic) return;
  mic.node.disconnect();
  mic.stream.getTracks().forEach((t) => t.stop());
  mic.ctx.close();
  mic = null;
}

// ---------------------------------------------------------------------------
// WS 音频下行（无 RTC 场景：SSH 隧道 / AutoDL 等 TCP-only 链路，WebRTC 的 UDP
// 媒体过不去）。response.output_audio.delta 的 base64 PCM16 16k 直接进
// WebAudio 队列无缝续播；打断（speech_started）本地清队，与服务端 flush 同步。
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 视觉（魔镜女巫的眼睛）：摄像头帧定时上传，DeepSeek 调 look_at_camera 时
// 服务端取最新帧喂 MiniCPM-V。640px JPEG q0.7 ≈ 40KB / 1.5s，带宽可忽略。
// 摄像头视频供抓帧使用，降级时保留语音和文字对话。
// ---------------------------------------------------------------------------
const visionCam = { stream: null, video: null, canvas: null, timer: null, starting: false };

async function startVisionCam() {
  if (visionCam.stream || visionCam.starting) return;
  visionCam.starting = true;
  try {
    visionCam.stream = await navigator.mediaDevices.getUserMedia({
      video: { width: 640, height: 640, facingMode: "user" },
    });
  } catch (e) {
    addLine("sys", `⚠ 摄像头不可用（${e.message}），「看看」功能关闭`);
    return;
  } finally {
    visionCam.starting = false;
  }
  const video = document.getElementById("camera-capture");
  video.srcObject = visionCam.stream;
  await video.play().catch(() => {});
  visionCam.video = video;
  visionCam.canvas = document.createElement("canvas");
  visionCam.timer = setInterval(() => {
    if (!visionCam.video || visionCam.video.readyState < 2) return;
    const v = visionCam.video;
    const s = Math.min(v.videoWidth, v.videoHeight);
    visionCam.canvas.width = 640;
    visionCam.canvas.height = 640;
    const c = visionCam.canvas.getContext("2d");
    c.drawImage(v, (v.videoWidth - s) / 2, (v.videoHeight - s) / 2, s, s, 0, 0, 640, 640);
    const b64 = visionCam.canvas.toDataURL("image/jpeg", 0.7).split(",")[1];
    fetch("/vision/frame", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ frame: b64 }),
    }).catch(() => {});
  }, 1500);
}

// 数字人视频帧渲染：JPEG 帧到达即画（V1 架构：渲染端已按 25fps 滴灌，
// 不需要前端排程——一个时钟走天下，简单才不出错）。
const avatarContext = els.avatarCanvas.getContext("2d");
let avatarGeneration = 0;
let avatarView = "auto";
let avatarRect = null;
let avatarAdjusting = false;
let avatarPointer = null;

function placeAvatarWindow(left, top, width) {
  const areaWidth = els.avatarStage.clientWidth;
  const areaHeight = els.avatarStage.clientHeight;
  const ratio = els.avatarCanvas.width / els.avatarCanvas.height;
  const maxWidth = Math.min(areaWidth, areaHeight * ratio);
  width = Math.min(maxWidth, Math.max(width, 96));
  const height = width / ratio;
  left = Math.max(0, Math.min(left, areaWidth - width));
  top = Math.max(0, Math.min(top, areaHeight - height));
  avatarRect = { left, top, width, height };
  for (const [property, value] of Object.entries(avatarRect)) {
    els.avatarWindow.style.setProperty(`--avatar-${property}`, `${value}px`);
  }
}

function adjustAvatarWindow(rect, dx, dy, resize) {
  if (!resize) {
    placeAvatarWindow(rect.left + dx, rect.top + dy, rect.width);
    return;
  }
  const ratio = els.avatarCanvas.width / els.avatarCanvas.height;
  // 把鼠标位移投影到画面的对角线，拖动横向或纵向都能调整大小。
  const delta = (dx + dy / ratio) / (1 + 1 / ratio ** 2);
  const maxWidth = Math.min(els.avatarStage.clientWidth - rect.left,
                            (els.avatarStage.clientHeight - rect.top) * ratio);
  placeAvatarWindow(rect.left, rect.top, Math.min(rect.width + delta, maxWidth));
}

function setAvatarAdjusting(active) {
  avatarAdjusting = active;
  if (!active && avatarPointer) {
    const { id } = avatarPointer;
    avatarPointer = null;
    if (els.avatarWindow.hasPointerCapture(id)) els.avatarWindow.releasePointerCapture(id);
  }
  els.avatarStage.classList.toggle("avatar-adjusting", active);
  els.avatarResize.hidden = !active;
  els.avatarWindow.tabIndex = active ? 0 : -1;
  els.avatarAdjust.textContent = active ? "完成调整" : "调整画面";
}

function updateAvatarLayout() {
  const { avatarStage, avatarCanvas, stage } = els;
  const viewportScale = stage.clientWidth / stage.clientHeight;
  const imageScale = avatarCanvas.width / avatarCanvas.height;
  const matchesViewport = Math.abs(imageScale / viewportScale - 1) <= 0.02;
  const filled = !avatarRect && !avatarCanvas.hidden &&
    (avatarView === "fill" || (avatarView === "auto" && matchesViewport));
  avatarStage.classList.toggle("avatar-filled", filled);
  avatarStage.classList.toggle("avatar-custom", !!avatarRect);
  els.avatarFit.hidden = avatarCanvas.hidden;
  els.avatarAdjust.hidden = avatarCanvas.hidden;
  els.avatarFit.textContent = filled || avatarRect ? "还原画面" : "放大画面";
  if (avatarRect) placeAvatarWindow(avatarRect.left, avatarRect.top, avatarRect.width);
}

function drawAvatarFrame(blob) {
  if (!avatarContext) return;
  const generation = avatarGeneration;
  const canvas = els.avatarCanvas;
  createImageBitmap(blob).then((bmp) => {
    if (generation === avatarGeneration) {
      const sizeChanged = canvas.width !== bmp.width || canvas.height !== bmp.height;
      if (sizeChanged) {
        canvas.width = bmp.width;
        canvas.height = bmp.height;
      }
      avatarContext.drawImage(bmp, 0, 0);
      if (canvas.hidden || sizeChanged) {
        canvas.hidden = false;
        els.avatarPlaceholder.hidden = true;
        updateAvatarLayout();
      }
    }
    bmp.close();
  }).catch(() => {});
}

function clearAvatarPending() {
  avatarGeneration++;
}

function resetAvatarFrame() {
  clearAvatarPending();
  els.avatarCanvas.hidden = true;
  avatarContext?.clearRect(0, 0, els.avatarCanvas.width, els.avatarCanvas.height);
  els.avatarPlaceholder.hidden = false;
  avatarView = "auto";
  avatarRect = null;
  setAvatarAdjusting(false);
  updateAvatarLayout();
}

function readPhoto(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.split(",", 2)[1]);
    reader.onerror = () => reject(new Error("无法读取照片，请重新选择"));
    reader.readAsDataURL(file);
  });
}

async function changeAvatarPhoto(file) {
  if (els.avatarUpload.disabled) {
    showFeedback(els.avatarPhotoStatus, "请等当前操作结束后再切换照片");
    return;
  }
  if (file && (!file.size || file.size > 8 * 1024 * 1024)) {
    showFeedback(els.avatarPhotoStatus, "请选择不超过 8 MB 的人物照片");
    return;
  }
  const connection = ws;
  avatarPhoto.changing = true;
  showFeedback(els.avatarPhotoStatus, "正在加载人物形象…", true);
  updateControls();
  try {
    const image = file ? await readPhoto(file) : null;
    if (ws !== connection) return;
    if (connection.readyState !== WebSocket.OPEN || !avatarPhoto.available) {
      throw new Error("渲染服务尚未连接，请重试");
    }
    pendingPhoto = image;
    connection.send(JSON.stringify({ type: "vox.avatar.set_photo", image }));
  } catch (error) {
    if (ws !== connection) return;
    avatarPhoto.changing = false;
    pendingPhoto = undefined;
    showFeedback(els.avatarPhotoStatus, error.message);
    updateControls();
  }
}

const wsPlayer = {
  ctx: null,
  nextStart: 0,        // AudioContext 时间轴上下一块的起播时刻
  sources: new Set(),  // 已排程未播完的源（打断时批量 stop）
  leadSec: 0,          // 新回复播放压后（数字人渲染滞后对齐，vox.status 下发）
  _needLead: true,     // 每条回复的首块才加 lead（句间卡顿不重加）
  ensure() {
    if (!this.ctx) this.ctx = new AudioContext();
    if (this.ctx.state === "suspended") this.ctx.resume().catch(() => {});
    return this.ctx;
  },
  feed(base64) {
    const ctx = this.ensure();
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    const int16 = new Int16Array(bytes.buffer);
    const f32 = new Float32Array(int16.length);
    for (let i = 0; i < int16.length; i++) f32[i] = int16[i] / 32768;
    const buf = ctx.createBuffer(1, f32.length, 16000);  // source 播放时自动重采样到 ctx 率
    buf.copyToChannel(f32, 0);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(ctx.destination);
    // 新回复首块加 lead（数字人渲染固有滞后 ~1.2s 的对齐量）；
    // 队列续播/句间小卡只加 30ms jitter 余量
    const firstOfResponse = this._needLead;
    const base = firstOfResponse ? ctx.currentTime + 0.03 + this.leadSec
                                 : ctx.currentTime + 0.03;
    this._needLead = false;
    const t = Math.max(base, this.nextStart);
    // V1：渲染端 paced 滴灌已对齐，前端无需记录音频轴原点
    src.start(t);
    this.nextStart = t + buf.duration;
    this.sources.add(src);
    src.onended = () => this.sources.delete(src);
  },
  flush() {
    for (const s of this.sources) {
      try { s.stop(); } catch (_) { /* 已停的忽略 */ }
    }
    this.sources.clear();
    this.nextStart = 0;
    this._needLead = true;  // 打断后的新回复重新计 lead
  },
  remainingMs() {
    if (!this.ctx || !this.nextStart) return 0;
    return Math.max(0, (this.nextStart - this.ctx.currentTime) * 1000);
  },
};

// ---------------------------------------------------------------------------
// 转写区
// ---------------------------------------------------------------------------

const feedbackTimers = new WeakMap();

function showFeedback(element, message, persistent = false) {
  clearTimeout(feedbackTimers.get(element));
  element.textContent = message;
  if (message && !persistent) {
    feedbackTimers.set(element, setTimeout(() => { element.textContent = ""; }, 4500));
  }
}

function newChat(personaId = activeChat?.personaId) {
  const chat = {
    id: Date.now().toString(36) + "-" + Math.random().toString(36).slice(2),
    personaId, messages: [], draft: "",
  };
  chats.unshift(chat);
  return chat;
}

function saveChats() {
  try {
    localStorage.setItem(chatStorageKey, JSON.stringify({ chats, active: activeChat.id }));
  } catch (error) {
    console.warn("VoxEMW 对话记录无法保存", error);
  }
}

function updateChatList() {
  els.chatList.replaceChildren(...chats.map((chat) => {
    const first = chat.messages.find((message) => message.role === "user")?.text;
    return new Option(first?.trim().slice(0, 32) || "新对话", chat.id);
  }));
  els.chatList.value = activeChat.id;
  els.chatDelete.disabled = chats.length === 1 && !activeChat.messages.length && !activeChat.draft;
}

function loadChats() {
  let saved;
  try {
    saved = JSON.parse(localStorage.getItem(chatStorageKey));
  } catch (error) {
    console.warn("VoxEMW 对话记录无法读取", error);
  }
  chats = Array.isArray(saved?.chats) ? saved.chats : [];
  activeChat = chats.find((chat) => chat.id === saved?.active) || chats[0] || newChat();
  renderChat();
}

function renderChat() {
  els.transcript.replaceChildren();
  for (const { role, text } of activeChat.messages) renderLine(role, text);
  els.messageInput.value = activeChat.draft;
  updateChatList();
  els.personaSelect.value = selectedPersona()?.id ?? "";
}

function renderLine(cls, text) {
  if (cls === "sys") showFeedback(els.caption, text);
  const div = document.createElement("div");
  div.className = `line ${cls}`;
  if (cls === "sys") {
    div.appendChild(document.createTextNode(text));
  } else {
    const bubble = document.createElement("div");
    bubble.className = "bubble";
    bubble.textContent = text;
    div.appendChild(bubble);
  }
  els.transcript.appendChild(div);
  els.transcript.scrollTop = els.transcript.scrollHeight;
  // 返回气泡（sys 行返回行本身），流式 delta 往里追加
  return div.querySelector(".bubble") || div;
}

function addLine(cls, text) {
  if (cls === "user") {
    activeChat.messages.push({ role: cls, text });
    saveChats();
    updateChatList();
  }
  return renderLine(cls, text);
}

function appendAssistantDelta(delta) {
  if (!assistantLine) {
    assistantLine = renderLine("assistant", "");
    assistantMessage = { role: "assistant", text: "" };
    activeChat.messages.push(assistantMessage);
  }
  assistantMessage.text += delta;
  assistantLine.appendChild(document.createTextNode(delta));
  els.transcript.scrollTop = els.transcript.scrollHeight;
}

function selectChat(chat) {
  if (chat === activeChat) return;
  const previous = ws;
  ws = null;
  previous?.close();
  wsConnected = false;
  sessionReady = false;
  stopMic();
  textSubmission = null;
  clearTimeout(pbGuard);
  wsPlayer.flush();
  stopRTC();
  clearAvatarPending();
  assistantLine = null;
  lineGotDeltas = false;
  avatarPhoto.available = false;
  avatarPhoto.changing = false;
  pendingPhoto = undefined;
  restorePhoto = acceptedPhoto !== null;
  activeChat = chat;
  saveChats();
  renderChat();
  setAvatarState("idle");
  connect();
}

// ---------------------------------------------------------------------------
// 根据麦克风和对话状态更新可用的操作。
// ---------------------------------------------------------------------------

let avatarState = "idle"; // idle | listening | thinking | speaking
let wsConnected = false;
let pbGuard = null;     // vox.playback_done 的 45s 兜底定时器

function updateControls() {
  els.micBtn.disabled = micStarting;
  els.micBtn.classList.toggle("live", !!mic);
  if (micStarting) els.micBtn.textContent = wantMic ? "正在连接…" : "正在开启…";
  else els.micBtn.textContent = mic ? "关闭麦克风" : "开启麦克风";
  els.sendBtn.disabled = !!textSubmission || avatarState !== "idle" || avatarPhoto.changing ||
    !els.messageInput.value.trim();
  els.avatarUpload.disabled = !avatarPhoto.available || avatarPhoto.changing || !!textSubmission ||
    avatarState !== "idle";
  els.avatarReset.disabled = els.avatarUpload.disabled;
}

function setAvatarState(state) {
  avatarState = state;
  updateControls();
}

// ---------------------------------------------------------------------------
// Realtime 事件处理
// ---------------------------------------------------------------------------

const realtimeHandlers = {
  "response.created"(event) {
    if (textSubmission && event.response?.metadata?.vox_text_event === textSubmission.eventId) {
      addLine("user", textSubmission.text);
      if (els.messageInput.value.trim() === textSubmission.text) {
        els.messageInput.value = "";
        activeChat.draft = "";
        saveChats();
      }
      textSubmission = null;
    }
    if (els.textMode.checked && avatarState === "idle") setAvatarState("thinking");
  },
  "input_audio_buffer.speech_started"() {
    // 用户开口（打断）：服务端 flush 音频队列，本地同步清 WS 播放队列+帧排程
    wsPlayer.flush();
    clearAvatarPending();
    assistantLine = null;
    setAvatarState("listening");
  },
  "input_audio_buffer.speech_stopped"() {
    // 用户说完：到助手首个音频 delta 之前是「思考」窗口
    if (avatarState === "listening") setAvatarState("thinking");
  },
  "conversation.item.input_audio_transcription.completed"(event) {
    const text = (event.transcript || "").trim();
    if (text) addLine("user", text);
  },
  "response.output_audio_transcript.delta"(event) {
    if (event.delta) {
      lineGotDeltas = true;
      appendAssistantDelta(event.delta);
    }
  },
  "response.output_text.delta"(event) {
    if (event.delta) {
      lineGotDeltas = true;
      appendAssistantDelta(event.delta);
    }
  },
  "response.output_audio_transcript.done"(event) {
    // delta 流过的行 done 只收尾；没 delta 的老协议才在 done 里补整段
    if (event.transcript && !lineGotDeltas) {
      appendAssistantDelta(event.transcript);
    }
    assistantLine = null;
    lineGotDeltas = false;
  },
  "response.output_text.done"() {
    assistantLine = null;
    lineGotDeltas = false;
  },
  "response.output_audio.delta"(event) {
    // RTC 模式：事件被服务端剥了音频体（音频走 RTC 音轨），事件本身标志「开口」；
    // WS 音频模式：delta 带 base64 PCM，直接进 WebAudio 队列。
    if (!rtcEnabled && event.delta) wsPlayer.feed(event.delta);
    if (avatarState === "listening" || avatarState === "thinking") setAvatarState("speaking");
  },
  "response.audio.delta"(event) {
    if (!rtcEnabled && event.delta) wsPlayer.feed(event.delta);
    if (avatarState === "listening" || avatarState === "thinking") setAvatarState("speaking");
  },
  "response.done"(event) {
    assistantLine = null;
    lineGotDeltas = false;
    saveChats();
    wsPlayer._needLead = true;  // 下条回复首块重新计 lead
    const awaitingVision = visionEnabled && event.response?.status === "completed" &&
      event.response.output?.some((item) => item.type === "function_call" && item.name === "look_at_camera");
    if (els.textMode.checked && awaitingVision && avatarState === "thinking") return;
    if (avatarState === "thinking") setAvatarState("idle");  // 无音频回复的兜底
    // 「说话中」的收尾：RTC 模式等服务端 vox.playback_done（生成完 ≠ 播完）；
    // WS 音频模式服务端不知道本地队列，按本地剩余时长自行收尾（45s 兜底防挂死）
    if (avatarState === "speaking") {
      clearTimeout(pbGuard);
      const wait = rtcEnabled ? 45000 : Math.min(wsPlayer.remainingMs() + 200, 45000);
      pbGuard = setTimeout(() => {
        if (avatarState === "speaking") setAvatarState("idle");
      }, wait);
    }
  },
  "vox.playback_done"() {
    // 服务端：回复音频真正播完了（仅 RTC 模式可信；WS 音频模式它在生成完即触发，
    // 本地队列还在播，忽略之，收尾交给 response.done 的本地计时）
    if (!rtcEnabled) return;
    clearTimeout(pbGuard);
    if (avatarState === "speaking") setAvatarState("idle");
  },
  "vox.avatar.photo"(event) {
    const wasChanging = avatarPhoto.changing;
    avatarPhoto.available = !!event.available;
    avatarPhoto.changing = !!event.changing;
    els.avatarTools.hidden = !event.available;
    els.avatarReset.hidden = !event.custom;
    if (restorePhoto && event.available && !event.changing && !event.error && pendingPhoto === undefined) {
      pendingPhoto = acceptedPhoto;
      avatarPhoto.changing = true;
      ws.send(JSON.stringify({ type: "vox.avatar.set_photo", image: pendingPhoto }));
      updateControls();
      return;
    }
    if (event.error) {
      if (restorePhoto && event.available) {
        acceptedPhoto = null;
        restorePhoto = false;
        resetAvatarFrame();
      }
      pendingPhoto = undefined;
      showFeedback(els.avatarPhotoStatus, event.error);
    } else if (event.changing) {
      showFeedback(els.avatarPhotoStatus, "正在加载人物形象…", true);
    } else if (wasChanging) {
      if (pendingPhoto !== undefined) acceptedPhoto = pendingPhoto;
      pendingPhoto = undefined;
      if (restorePhoto) {
        restorePhoto = false;
      } else {
        resetAvatarFrame();
        showFeedback(els.avatarPhotoStatus, event.custom ? "已切换人物形象" : "已重置头像");
      }
    }
    updateControls();
    sendPendingText();
  },
  "response.function_call_arguments.done"(event) {
    if (event.name === "look_at_camera") addLine("sys", "正在查看摄像头画面…");
  },
  error(event) {
    if (textSubmission && textSubmission.eventId === event.error?.event_id) {
      textSubmission = null;
      setAvatarState("idle");
    } else if (els.textMode.checked && !textSubmission && avatarState === "thinking") {
      setAvatarState("idle");
    }
    addLine("sys", `⚠ ${(event.error && event.error.message) || "未知错误"}`);
  },
};

function handleTextMessage(data) {
  let event;
  try {
    event = JSON.parse(data);
  } catch {
    return;
  }
  if (event.type === "vox.status") {
    const persona = selectedPersona();
    if (!sessionReady && persona && event.persona !== persona.id) {
      ws.send(JSON.stringify({ type: "vox.persona", id: persona.id, instructions: persona.instructions }));
      return;
    }
    sessionReady = true;
    rtcEnabled = !!(event.rtc && event.rtc.enabled);
    if (rtcEnabled) {
      startRTC().catch((e) =>
        addLine("sys", `⚠ WebRTC 建连异常: ${e.message}`)
      );
    }
    // 数字人：设置音频播放 lead（唇形对齐），首帧到达后显示视频画布。
    wsPlayer.leadSec = (event.avatar?.audio_lead_ms || 0) / 1000;
    if (restorePhoto && !event.avatar?.enabled) {
      restorePhoto = false;
      resetAvatarFrame();
    }
    visionEnabled = !!event.vision?.enabled;
    if (visionEnabled && mic) startVisionCam();
    if (historyConnection !== ws) {
      historyConnection = ws;
      for (const { role, text } of activeChat.messages) {
        if (!text.trim()) continue;
        const content = [{ type: role === "user" ? "input_text" : "output_text", text }];
        ws.send(JSON.stringify({ type: "conversation.item.create", item: { type: "message", role, content } }));
      }
    }
    sendPendingText();
    updateControls();
    return;
  }
  const handler = realtimeHandlers[event.type];
  if (handler) handler(event);
}

// ---------------------------------------------------------------------------
// 调试角标（URL 加 ?debug=1 开启）：WebRTC 原生统计（抖动/丢包/码率）
// ---------------------------------------------------------------------------

if (new URLSearchParams(location.search).has("debug")) {
  const dbg = document.createElement("div");
  dbg.style.cssText =
    "position:fixed;right:8px;bottom:8px;background:#000c;color:#0f0;" +
    "font:12px monospace;padding:6px 10px;border-radius:6px;z-index:99;white-space:pre";
  document.body.appendChild(dbg);
  setInterval(async () => {
    let text = "";
    if (!pc) { dbg.textContent = "RTC 未建连"; return; }
    const stats = await pc.getStats();
    stats.forEach((r) => {
      if (r.type === "inbound-rtp" && r.kind === "audio") {
        text +=
          `音频: ${((r.bytesReceived || 0) / 131072).toFixed(1)}Mb 丢包:${r.packetsLost || 0}\n` +
          `抖动: ${((r.jitter || 0) * 1000).toFixed(0)}ms 连接: ${pc.connectionState}`;
      }
    });
    dbg.textContent = text || "RTC 统计等待中";
  }, 1000);
}

// ---------------------------------------------------------------------------
// 连接与人设
// ---------------------------------------------------------------------------

function selectedPersona() {
  return personas.find((persona) => persona.id === (activeChat.personaId || defaultPersona)) ||
    personas.find((persona) => persona.id === defaultPersona);
}

function updatePersonaOptions() {
  els.personaSelect.replaceChildren(...personas.map((persona) => new Option(persona.label || persona.name, persona.id)));
  els.personaSelect.value = selectedPersona()?.id ?? "";
}

async function importPersona(file) {
  if (!file) return;
  els.personaImport.disabled = true;
  try {
    if (!file.size || file.size > 256 * 1024) throw new Error("请选择不超过 256 KB 的 Markdown 人设文件");
    const response = await fetch("/api/personas/parse", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: file.name.replace(/\.(md|markdown)$/i, ""), markdown: await file.text() }),
    });
    const parsed = await response.json();
    if (!response.ok) throw new Error(parsed.error || "无法读取人物配置");
    const id = Array.from(crypto.getRandomValues(new Uint8Array(16)),
                          (byte) => byte.toString(16).padStart(2, "0")).join("");
    const persona = { ...parsed, id: `local-${id}` };
    const next = [...importedPersonas, persona];
    localStorage.setItem(personaStorageKey, JSON.stringify(next));
    importedPersonas = next;
    personas.push(persona);
    updatePersonaOptions();
    selectChat(newChat(persona.id));
    showFeedback(els.caption, `已导入 ${persona.name}`);
  } catch (error) {
    showFeedback(els.caption, `导入人物失败：${error.message}`);
  } finally {
    els.personaImport.disabled = false;
  }
}

// ---------------------------------------------------------------------------
// 前台自愈：iOS WKWebView 切后台/锁屏会被挂起，回前台时 ws/RTC/麦克风可能都死了。
// 回前台那一刻统一巡检，哪个死了重启哪个（麦克风走 restartMic 的 mute/end 监听，
// 这里补 ws + RTC 两条路）
// ---------------------------------------------------------------------------

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible") return;
  if (!wsConnected || !ws || ws.readyState !== WebSocket.OPEN) {
    connect();  // ws 死了：重连（vox.status 到了会触发 RTC 重建）
    return;
  }
  if (mic && rtcEnabled && !pc) {
    startRTC().catch(() => {});  // ws 活着但 RTC 死了（consent expired 之类）：重建
  }
});

function connect() {
  if (ws?.readyState === WebSocket.OPEN || ws?.readyState === WebSocket.CONNECTING) return;
  const proto = location.protocol === "https:" ? "wss" : "ws";
  // ?alead=毫秒：新回复音频压后量（云时代等数字人渲染的遗产，默认 0，调试用）
  const q = new URLSearchParams(location.search);
  const qs = q.get("alead") ? `?alead=${encodeURIComponent(q.get("alead"))}` : "";
  const connection = new WebSocket(`${proto}://${location.host}/ws${qs}`);
  ws = connection;
  sessionReady = false;
  connection.onopen = () => {
    if (ws !== connection) return;
    wsConnected = true;
    // RTC 建连等 vox.status 到了启动
    if (wantMic) {
      // 断线时点按钮发起的重连：连上后接着自动开麦
      wantMic = false;
      micStarting = false;
      els.micBtn.onclick();
    }
    updateControls();
  };
  connection.onclose = () => {
    if (ws !== connection) return;
    wsConnected = false;
    sessionReady = false;
    if (wantMic) {
      wantMic = false;
      micStarting = false;
      showFeedback(els.caption, "连接中断，请重新开启麦克风");
    }
    avatarPhoto.available = false;
    avatarPhoto.changing = false;
    pendingPhoto = undefined;
    restorePhoto = acceptedPhoto !== null;
    els.avatarTools.hidden = true;
    showFeedback(els.avatarPhotoStatus, "");
    resetAvatarFrame();
    if (textSubmission) {
      textSubmission = null;
      addLine("sys", "连接中断，可以重新发送草稿");
    }
    clearTimeout(pbGuard);
    wsPlayer.flush();
    assistantLine = null;
    lineGotDeltas = false;
    setAvatarState("idle");
    stopRTC();
    // 对话中断后 3s 自动重连；没开麦的页面则等用户点按钮（防两台设备互踢死循环）
    setTimeout(() => {
      if (mic) connect();
    }, 3000);
  };
  connection.onerror = () => {
    if (ws !== connection) return;
    wsConnected = false;
    updateControls();
  };
  connection.onmessage = (msg) => {
    if (ws !== connection) return;
    if (typeof msg.data === "string") {
      handleTextMessage(msg.data);
    } else if (msg.data instanceof Blob) {
      drawAvatarFrame(msg.data);  // 数字人 JPEG 帧（SoulX 渲染服务）
    }
  };
}

async function init() {
  const res = await fetch("/api/personas");
  const data = await res.json();
  try {
    const saved = JSON.parse(localStorage.getItem(personaStorageKey));
    if (Array.isArray(saved)) importedPersonas = saved;
  } catch (error) {
    console.warn("VoxEMW 人物配置无法读取", error);
  }
  defaultPersona = data.default;
  personas = [...data.list, ...importedPersonas];
  updatePersonaOptions();
  els.personaSelect.disabled = false;
  els.personaImport.disabled = false;
  setAvatarState("idle");
  connect();
}

let micStarting = false;  // 启动流程进行中（防首次慢启动时误触连点）
let wantMic = false;      // 断线时点按钮 = 重连并自动开麦（onopen 里兑现）

function unlockReplyAudio() {
  if (!sessionReady || rtcEnabled) ensureRtcAudio();
  if ((!sessionReady || !rtcEnabled) && typeof AudioContext !== "undefined") wsPlayer.ensure();
}

function stopVoiceInput() {
  stopMic();
  if (avatarState === "listening") setAvatarState("idle");
  else updateControls();
}

function updateInputMode() {
  const textMode = els.textMode.checked;
  els.stage.classList.toggle("text-mode", textMode);
  els.textPanel.hidden = !textMode;
  if (textMode) {
    if (wantMic) {
      wantMic = false;
      micStarting = false;
    }
    stopVoiceInput();
    els.transcript.scrollTop = els.transcript.scrollHeight;
  }
}

function sendPendingText() {
  if (!textSubmission || textSubmission.sent || !sessionReady || restorePhoto ||
      ws?.readyState !== WebSocket.OPEN) return;
  const { text, eventId } = textSubmission;
  // 将文字和生成请求放在同一事件，服务端拒绝忙碌请求时也不会留下未处理的聊天记录。
  ws.send(JSON.stringify({
    type: "response.create",
    event_id: eventId,
    response: {
      metadata: { vox_text_event: eventId },
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text }] }],
    },
  }));
  textSubmission.sent = true;
  setAvatarState("thinking");
}

els.voiceMode.addEventListener("change", updateInputMode);
els.textMode.addEventListener("change", updateInputMode);
els.personaSelect.addEventListener("change", () => {
  const id = els.personaSelect.value;
  if (id && id !== selectedPersona()?.id) selectChat(newChat(id));
});
els.personaImport.addEventListener("click", () => els.personaFile.click());
els.personaFile.addEventListener("change", () => {
  const file = els.personaFile.files[0];
  els.personaFile.value = "";
  void importPersona(file);
});
els.chatNew.addEventListener("click", () => selectChat(newChat()));
els.chatList.addEventListener("change", () => selectChat(chats.find((chat) => chat.id === els.chatList.value)));
els.chatDelete.addEventListener("click", () => {
  if (!window.confirm("删除当前对话及其记录？")) return;
  const index = chats.indexOf(activeChat);
  chats.splice(index, 1);
  selectChat(chats[index] || chats[index - 1] || newChat());
});
window.addEventListener("pagehide", saveChats);
els.avatarUpload.addEventListener("click", () => els.avatarFile.click());
els.avatarFile.addEventListener("change", () => {
  const file = els.avatarFile.files[0];
  els.avatarFile.value = "";
  if (file) void changeAvatarPhoto(file);
});
els.avatarReset.addEventListener("click", () => { void changeAvatarPhoto(null); });
els.avatarFit.addEventListener("click", () => {
  avatarView = avatarRect || els.avatarStage.classList.contains("avatar-filled") ? "fit" : "fill";
  avatarRect = null;
  setAvatarAdjusting(false);
  updateAvatarLayout();
});
els.avatarAdjust.addEventListener("click", () => {
  const active = !avatarAdjusting;
  if (active && !avatarRect) {
    els.avatarStage.classList.remove("avatar-filled");
    const areaWidth = els.avatarStage.clientWidth;
    const areaHeight = els.avatarStage.clientHeight;
    const ratio = els.avatarCanvas.width / els.avatarCanvas.height;
    const width = Math.min(areaWidth, areaHeight * ratio) * 0.8;
    placeAvatarWindow((areaWidth - width) / 2, (areaHeight - width / ratio) / 2, width);
  }
  setAvatarAdjusting(active);
  updateAvatarLayout();
  if (active) {
    els.avatarWindow.focus({ preventScroll: true });
    showFeedback(els.avatarPhotoStatus, "拖动画面移动位置，拖右下角调整大小");
  }
});
els.avatarWindow.addEventListener("pointerdown", (event) => {
  if (!avatarAdjusting || avatarPointer || event.button !== 0) return;
  avatarPointer = {
    id: event.pointerId,
    x: event.clientX,
    y: event.clientY,
    rect: avatarRect,
    resize: event.target === els.avatarResize,
  };
  els.avatarWindow.setPointerCapture(event.pointerId);
  event.preventDefault();
});
els.avatarWindow.addEventListener("pointermove", (event) => {
  if (event.pointerId !== avatarPointer?.id) return;
  const { rect, x, y, resize } = avatarPointer;
  adjustAvatarWindow(rect, event.clientX - x, event.clientY - y, resize);
});
els.avatarWindow.addEventListener("lostpointercapture", (event) => {
  if (event.pointerId === avatarPointer?.id) avatarPointer = null;
});
els.avatarWindow.addEventListener("keydown", (event) => {
  if (!avatarAdjusting) return;
  if (event.key === "Escape") {
    els.avatarAdjust.click();
    els.avatarAdjust.focus();
    return;
  }
  const direction = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key];
  if (!direction) return;
  event.preventDefault();
  adjustAvatarWindow(avatarRect, direction[0] * 16, direction[1] * 16, event.target === els.avatarResize);
});
const avatarObserver = new ResizeObserver(updateAvatarLayout);
avatarObserver.observe(els.stage);
avatarObserver.observe(els.avatarStage);
els.messageInput.addEventListener("input", () => {
  activeChat.draft = els.messageInput.value;
  els.chatDelete.disabled = chats.length === 1 && !activeChat.messages.length && !activeChat.draft;
  updateControls();
});
els.messageInput.addEventListener("keydown", (event) => {
  // 中文输入法的 Enter 用于确认候选，候选提交后再允许发送。
  if (event.key !== "Enter" || event.shiftKey || event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  if (!els.sendBtn.disabled) els.textForm.requestSubmit();
});
els.textForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const text = els.messageInput.value.trim();
  if (!els.textMode.checked || !text || els.sendBtn.disabled) return;
  unlockReplyAudio();
  textSubmission = { text, eventId: `vox-text-${++textEventSequence}`, sent: false };
  if (sessionReady) sendPendingText();
  else connect();
  updateControls();
});

els.micBtn.onclick = async () => {
  if (micStarting || els.textMode.checked) return;
  if (mic) {
    stopVoiceInput();
    return;
  }
  if (!window.isSecureContext) {
    addLine("sys", "麦克风需要可信的 HTTPS 页面，请使用局域网 HTTPS 地址");
    return;
  }
  if (!navigator.mediaDevices?.getUserMedia) {
    addLine("sys", "当前浏览器无法访问麦克风，请检查浏览器权限或使用 Chrome、Edge");
    return;
  }
  unlockReplyAudio();
  micStarting = true;
  if (!wsConnected || !ws || ws.readyState !== WebSocket.OPEN) {
    // 断线状态：按钮就是重连入口（比如被另一台设备顶掉会话后）
    wantMic = true;
    updateControls();
    connect();
    return;
  }
  updateControls();
  try {
    await startMic();
    if (mic && visionEnabled) startVisionCam();
  } catch (e) {
    const reason = {
      NotAllowedError: "请在地址栏的网站权限中允许麦克风，并检查系统的麦克风隐私权限",
      NotFoundError: "没有检测到麦克风，请检查设备连接和系统输入设置",
      NotReadableError: "麦克风无法读取，请检查设备是否被其他应用占用",
    }[e.name];
    addLine("sys", reason || `麦克风不可用（${e.message}）`);
  } finally {
    micStarting = false;
    updateControls();
  }
};

loadChats();
updateInputMode();
init();
