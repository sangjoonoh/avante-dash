/* Avante Dash — 블랙박스(DVR) + 전방 충돌 경고(FCW)
 * app.js 다음에 로드. app.js의 S, $, store, log, camStream, acquireCam, TEST_VID 사용.
 *
 * FCW 파이프라인
 *  1) 객체 인식: MediaPipe EfficientDet-Lite0 (브라우저 WASM/WebGL, 인터넷 없이도 캐시 후 동작)
 *     - 소실점 주변 정사각 크롭(먼 앞차, 2회) + 전체 화면(가까운 차·끼어들기, 1회)을 번갈아 추론
 *  2) 거리: 차 폭(차종별 실제 폭) 기반 + 지면 기하(카메라 높이·수평선) 기반 융합
 *  3) 내 차로 판정: 횡방향 거리 |lat| < 1.3 m
 *  4) 추적: 칼만 필터 [거리, 상대속도, 상대가속도], 측정 분산은 검출 해상도로 가중
 *  5) TTC: 등속 TTC와 가속 포함 TTC(ETTC) 중 작은 값
 *  6) 경고: TTC<3.0s 1단계(주의), TTC<1.6s 2단계(충돌 경고), 차간시간<0.6s 주의, 정차 중 앞차 출발 알림
 */
'use strict';

/* ---------- 설정 ---------- */
const VQ = new URLSearchParams(location.search);
const VC = {
  fov: store.get('fov', 90),            // 카메라 수평 화각(°)
  camH: store.get('camH', 1.25),        // 카메라 설치 높이(m) — 아반떼 룸미러 뒤 ≈ 1.2~1.3
  horizon: store.get('horizon', 0.5),   // 수평선(소실점) 높이, 화면 비율 0~1
  autoHorizon: store.get('autoHorizon', true),
  capMB: store.get('dvrCap', 1500),     // 블랙박스 순환 용량(잠금 영상 제외)
  segSec: +VQ.get('seg') || 60,         // 영상 1개 길이(초)
  fps: 15, bitrate: 2500000, cropFrac: 0.2
};

/* ---------- FCW 순수 로직 (DOM 없음 → bench에서 그대로 사용) ---------- */
const CLS_W = { car: 1.8, truck: 2.5, bus: 2.55, motorcycle: 0.8, bicycle: 0.6, person: 0.5 };
function iou(a, b) {
  const x1 = Math.max(a.x, b.x), y1 = Math.max(a.y, b.y), x2 = Math.min(a.x + a.w, b.x + b.w), y2 = Math.min(a.y + a.h, b.y + b.h);
  const i = Math.max(0, x2 - x1) * Math.max(0, y2 - y1); return i / (a.w * a.h + b.w * b.h - i || 1);
}
function makeFCW() {
  return {
    trk: null, level: 0, raw: 0, rawN: 0, holdT: 0, stopT: null, stopD: null, departFired: false, hz: [],
    reset() { this.trk = null; this.level = 0; this.raw = 0; this.rawN = 0; this.stopT = null; this.stopD = null; this.departFired = false; },
    focal(W, cfg) { return W / 2 / Math.tan(cfg.fov * Math.PI / 360); },
    geom(b, W, H, cfg) {
      const f = this.focal(W, cfg);
      const dW = f * CLS_W[b.cls] / b.w;
      const dy = b.y + b.h - cfg.horizon * H;
      const dG = dy > 3 ? f * cfg.camH / dy : Infinity;
      let d = dW;
      if (isFinite(dG) && Math.abs(dG - dW) / dW < 0.35) d = 0.6 * dW + 0.4 * dG;
      const lat = (b.x + b.w / 2 - W / 2) * d / f;
      return { d, dW, dG, lat };
    },
    // 수평선 자동 보정: 승용차 폭 거리와 지면 거리가 같아지는 수평선 높이의 중앙값
    learnHorizon(b, W, H, cfg) {
      if (b.cls !== 'car' || b.score < 0.6 || b.w < W * 0.04 || b.w > W * 0.4) return;
      const dW = this.focal(W, cfg) * CLS_W.car / b.w;
      const yh = (b.y + b.h - this.focal(W, cfg) * cfg.camH / dW) / H;
      if (yh > 0.25 && yh < 0.75) { this.hz.push(yh); if (this.hz.length > 200) this.hz.shift(); }
      if (this.hz.length >= 30 && this.hz.length % 10 === 0) {
        const s = [...this.hz].sort((a, c) => a - c); cfg.horizon = s[s.length >> 1];
      }
    },
    // dets: [{x,y,w,h,cls,score}] 원본 영상 픽셀 좌표, t: 초, vKmh: 내 차 속도
    update(dets, t, vKmh, W, H, cfg) {
      const cands = [];
      for (const b of dets) {
        if (!CLS_W[b.cls] || b.score < 0.35) continue;
        if (cfg.autoHorizon) this.learnHorizon(b, W, H, cfg);
        const g = this.geom(b, W, H, cfg);
        // 옆모습 차량(가로/세로 > 2.0: 주차·교차 차량)은 앞차가 아님 — 폭 1.8m 가정이 깨져 거리가 크게 틀림
        if (b.w / b.h > 2.0) continue;
        // 사람·자전거는 세로로 긴 박스. 정사각형에 가까우면 먼 차를 저해상도에서 잘못 분류한 것 (폭 0.5m 가정 → 거리 1/3로 오판)
        if ((b.cls === 'person' || b.cls === 'bicycle') && b.w / b.h > 0.8) continue;
        if (Math.abs(g.lat) < 1.3 && g.d < 90 && b.y + b.h > cfg.horizon * H - 2) cands.push({ b, ...g });
      }
      // 기존 추적 대상과 연결: ① 박스 겹침(IoU) ② 칼만 예측 거리 ±4σ & 횡위치 ±1m → 없으면 가장 가까운 후보
      const Rof = c => (c.d * Math.hypot(0.03, 1.5 / (c.b.px || c.b.w / 4))) ** 2;   // 측정 분산: 입력 해상도 ±1.5px + 크기 3%
      let pick = null, k0 = this.trk;
      if (k0 && t - k0.t > this.TMO) k0 = this.trk = null;
      if (k0) {
        // 같은 종류(차량류↔사람류)만 연결: 차를 '사람'으로 잘못 본 박스가 추적을 오염시키지 않게
        const grp = c => (c === 'person' || c === 'bicycle') ? 'p' : 'v', same = cands.filter(c => grp(c.b.cls) === grp(k0.cls));
        let best = 0.15; for (const c of same) { const u = iou(c.b, k0.b); if (u > best) { best = u; pick = c; } }
        if (!pick) {
          const dt = t - k0.t, dp = k0.x[0] + k0.x[1] * dt, lp = k0.hist.length ? k0.hist[k0.hist.length - 1][1] : 0;
          let bestG = Infinity;
          for (const c of same) { const sg = Math.sqrt(k0.P[0][0] + 2 * dt * k0.P[0][1] + dt * dt * k0.P[1][1] + Rof(c)), gz = Math.abs(c.d - dp) / sg;
            if (gz < 4 && Math.abs(c.lat - lp) < 1.0 && gz < bestG) { bestG = gz; pick = c; } }
        }
      }
      const fresh = !pick;
      // 추적 중인 대상과 겹치는 다른 종류 박스로는 새 추적을 시작하지 않음
      // 추적 중이면 이번에 못 찾아도 예측으로 유지하고, 더 가까운 차(끼어들기)가 나타날 때만 교체
      let free = k0 ? cands.filter(c => iou(c.b, k0.b) < 0.3) : cands;
      if (k0) { const dp = k0.x[0] + k0.x[1] * (t - k0.t); free = free.filter(c => c.d < dp - 3); }
      if (!pick && free.length) pick = free.reduce((a, c) => c.d < a.d ? c : a);
      if (pick) {
        const R = Rof(pick);
        let k = this.trk;
        if (fresh || !k) k = this.trk = this.kfInit(pick, t, R);
        else if (!this.kfStep(k, pick.d, R, t)) {
          // 최근 1초에 이상치 3번 → 추적이 틀렸다고 보고 새로 시작
          k.outs = (k.outs || []).filter(x => t - x < 1); k.outs.push(t);
          if (k.outs.length >= 3) k = this.trk = this.kfInit(pick, t, R);
        }
        k.b = pick.b; k.n++;
        k.hist.push([t, pick.lat]); while (k.hist.length && t - k.hist[0][0] > 1.0) k.hist.shift();
      }
      return this.decide(t, vKmh);
    },
    /* 칼만 필터: 상태 [거리 d, 상대속도 v=ḋ, 상대가속도 a], 등가속 + 백색 저크 모델 */
    // 튜닝값 (fcw-bench.js 시나리오로 결정): 저크 잡음, 1·2단계 TTC, 초기 속도 불확실성, 속도 신뢰 한계, 추적 유지시간, 가속 반영 기준
    QJ: 3, T1: 3.0, T2: 1.6, SV0: 20, SVMAX: 4, TMO: 1.2, AG: 0.5,
    kfInit(pick, t, R) {
      // 새 대상의 상대속도는 모름 → 큰 분산(σ=this.SV0 m/s)으로 시작해 측정이 빨리 결정하게 함
      return { x: [pick.d, 0, 0], P: [[R, 0, 0], [0, this.SV0 ** 2, 0], [0, 0, 4]], t, t0: t, b: pick.b, cls: pick.b.cls, n: 0, hist: [], get d() { return this.x[0]; } };
    },
    kfStep(k, z, R, t) {
      const dt = Math.max(0.01, t - k.t), [d, v, a] = k.x, P = k.P, q = this.QJ;
      // 예측
      const F = [[1, dt, dt * dt / 2], [0, 1, dt], [0, 0, 1]];
      const xp = [d + v * dt + a * dt * dt / 2, v + a * dt, a * 0.98];
      const FP = F.map(r => [0, 1, 2].map(j => r[0] * P[0][j] + r[1] * P[1][j] + r[2] * P[2][j]));
      const Pp = FP.map(r => [0, 1, 2].map(j => r[0] * F[j][0] + r[1] * F[j][1] + r[2] * F[j][2]));
      const d2 = dt * dt, d3 = d2 * dt, d4 = d3 * dt, d5 = d4 * dt;
      const Q = [[d5 / 20, d4 / 8, d3 / 6], [d4 / 8, d3 / 3, d2 / 2], [d3 / 6, d2 / 2, dt]];
      for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) Pp[i][j] += q * Q[i][j];
      // 이상치 게이트 (4σ)
      const S = Pp[0][0] + R, y = z - xp[0];
      if (y * y > 16 * S) { k.x = xp; k.P = Pp; k.t = t; return false; }
      const K = [Pp[0][0] / S, Pp[1][0] / S, Pp[2][0] / S];
      k.x = [xp[0] + K[0] * y, xp[1] + K[1] * y, xp[2] + K[2] * y];
      k.P = Pp.map((r, i) => r.map((p, j) => p - K[i] * Pp[0][j]));
      k.t = t; return true;
    },
    // TTC: 등속 가정 + 상대가속도가 확실할 때(|a| > 2σ) 가속 포함 해(Enhanced TTC) 중 작은 값
    ttc() {
      const k = this.trk; if (!k) return Infinity;
      const [d, v, a] = k.x, sv = Math.sqrt(k.P[1][1]), sa = Math.sqrt(k.P[2][2]);
      if (sv > this.SVMAX) return Infinity;                  // 상대속도가 아직 불확실
      let t1 = v < -0.3 ? d / -v : Infinity;
      if (a < -this.AG * sa && a < -0.3) {
        const disc = v * v - 2 * a * d;
        if (disc >= 0) { const r = [(-v - Math.sqrt(disc)) / a, (-v + Math.sqrt(disc)) / a].filter(x => x > 0); if (r.length) t1 = Math.min(t1, ...r); }
      }
      return t1;
    },
    decide(t, vKmh) {
      const v = vKmh / 3.6, k = this.trk;
      let lvl = 0, ttc = Infinity, hw = null, why = '';
      if (k && k.n >= 4 && t - k.t < 0.4) {
        ttc = this.ttc();
        // 물리적으로 불가능한 접근속도(내 속도+5m/s 초과) 무시
        if (isFinite(ttc) && v > 0.5 && -k.x[1] > v + 5) ttc = Infinity;
        hw = v > 1 ? k.d / v : null;
        // 횡방향으로 빠르게 움직이는 대상(교차 차량, 내 차 회전 중) → 추돌 상황 아님
        const h = k.hist, span = t - k.t0;
        const hs = h.length > 1 ? h[h.length - 1][0] - h[0][0] : 0;
        const latRate = hs > 0.3 ? Math.abs(h[h.length - 1][1] - h[0][1]) / hs : 0;
        if (latRate > 1.2) ttc = Infinity;
        if (vKmh >= 10 && span >= 0.5) {
          if (ttc < this.T2 && k.d < 50) { lvl = 2; why = 'ttc'; }
          else if (ttc < this.T1) { lvl = 1; why = 'ttc'; }
          else if (hw != null && hw < 0.6 && vKmh > 30) { lvl = 1; why = 'headway'; }
        }
      }
      // 디바운스: 같은 단계 2회 연속이면 올림, 내릴 때는 0.8초 유지
      if (lvl === this.raw) this.rawN++; else { this.raw = lvl; this.rawN = 1; }
      if (lvl > this.level && this.rawN >= 2) { this.level = lvl; this.holdT = t; }
      else if (lvl >= this.level && lvl > 0) this.holdT = t;
      else if (lvl < this.level && t - this.holdT > 0.8) this.level = lvl;
      // 앞차 출발 알림: 2초 이상 정차 + 15m 안의 앞차가 3m 이상 멀어지면 1회
      let depart = false;
      if (vKmh < 1) {
        if (this.stopT == null) { this.stopT = t; this.departFired = false; this.stopD = null; }
        if (k && t - this.stopT > 2 && k.d < 15) {
          if (this.stopD == null) this.stopD = k.d;
          this.stopD = Math.min(this.stopD, k.d);
          if (!this.departFired && k.d > this.stopD + 3) { depart = true; this.departFired = true; }
        }
      } else { this.stopT = null; this.stopD = null; }
      return { level: this.level, ttc, d: k ? k.d : null, hw, why, depart, lead: k ? k.b : null };
    }
  };
}

/* ---------- 이하 브라우저 전용 ---------- */
if (typeof document !== 'undefined') (() => {
  const fcw = makeFCW();
  const V = window.Vision = { fcw, cfg: VC, dvrOn: false, fcwOn: false, stats: { inf: 0, infMs: 0, frames: 0, dets: 0, delegate: '-' }, last: null };

  /* 영상 소스: 숨김 video (화면 전환과 무관하게 계속 재생) */
  const src = document.createElement('video');
  Object.assign(src, { muted: true, playsInline: true, loop: true, crossOrigin: 'anonymous' });
  src.style.cssText = 'position:fixed;left:0;bottom:0;width:2px;height:2px;opacity:.01;pointer-events:none;z-index:-1';
  document.body.appendChild(src);
  const comp = document.createElement('canvas'), cx = comp.getContext('2d');           // 녹화용 합성 프레임
  const ov = document.createElement('canvas'), ox = ov.getContext('2d');               // 인식 박스 표시용
  const det = document.createElement('canvas'), dx = det.getContext('2d', { willReadFrequently: false });
  comp.id = 'vis-comp'; ov.id = 'vis-ov';
  $('vis').append(comp, ov);

  V.busy = () => V.dvrOn || V.fcwOn;
  async function startSource() {
    if (TEST_VID) { if (!src.src) src.src = TEST_VID; }
    else { const s = await acquireCam(store.get('cam', null)); if (src.srcObject !== s) src.srcObject = s; }
    await src.play();
    for (let i = 0; i < 50 && !src.videoWidth; i++) await new Promise(r => setTimeout(r, 100));
    const sc = Math.min(1, 1280 / src.videoWidth);
    comp.width = ov.width = Math.round(src.videoWidth * sc); comp.height = ov.height = Math.round(src.videoHeight * sc);
  }
  window.addEventListener('camchange', () => { if (V.busy() && !TEST_VID) src.srcObject = camStream; });

  /* ---------- 경고음 ---------- */
  let ac = null;
  const unlock = () => { try { ac = ac || new (window.AudioContext || window.webkitAudioContext)(); ac.resume(); } catch {} };
  document.addEventListener('pointerdown', unlock, { capture: true });
  function beep(freq, dur, n = 1, gap = 0.08, vol = 0.35) {
    if (!ac) return;
    for (let i = 0; i < n; i++) {
      const o = ac.createOscillator(), g = ac.createGain(), t0 = ac.currentTime + i * (dur + gap);
      o.type = 'square'; o.frequency.value = freq; g.gain.setValueAtTime(vol, t0); g.gain.exponentialRampToValueAtTime(0.001, t0 + dur);
      o.connect(g).connect(ac.destination); o.start(t0); o.stop(t0 + dur + 0.02);
    }
  }
  V.beep = beep;

  /* ---------- 객체 인식 모델 ---------- */
  const MP = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.5.0';
  const MODEL = { GPU: 'https://storage.googleapis.com/mediapipe-models/object_detector/efficientdet_lite0/float16/1/efficientdet_lite0.tflite',
                  CPU: 'https://storage.googleapis.com/mediapipe-models/object_detector/efficientdet_lite0/int8/1/efficientdet_lite0.tflite' };
  let detector = null, loading = null;
  V.loadModel = (pref = VQ.get('delegate') || 'GPU') => loading = loading || (async () => {
    const { ObjectDetector, FilesetResolver } = await import(MP + '/vision_bundle.mjs');
    const fs = await FilesetResolver.forVisionTasks(MP + '/wasm');
    const opts = d => ({ baseOptions: { modelAssetPath: MODEL[d], delegate: d }, runningMode: 'VIDEO', scoreThreshold: 0.3, maxResults: 12,
      categoryAllowlist: Object.keys(CLS_W) });
    for (const d of pref === 'CPU' ? ['CPU'] : ['GPU', 'CPU']) {
      try { detector = await ObjectDetector.createFromOptions(fs, opts(d)); V.stats.delegate = d; log('객체인식 모델 로드 (' + d + ')'); return detector; }
      catch (e) { log('모델 ' + d + ' 실패: ' + e.message); }
    }
    throw new Error('객체인식 모델을 불러오지 못했습니다');
  })();

  // 크롭 영역: 소실점 중심 정사각형(가로 20%) — 먼 차를 1.25배 확대해 검출 거리 확보 (6m~ 앞차 커버)
  function cropRect(W, H) {
    const s = Math.round(Math.min(W * VC.cropFrac, H)); let y = Math.round(VC.horizon * H - s * 0.45);
    y = Math.max(0, Math.min(H - s, y)); return { x: Math.round((W - s) / 2), y, w: s, h: s };
  }
  let phase = 0, lastTs = 0;
  function runDetect(W, H) {
    const r = phase++ % 3 !== 2 ? cropRect(W, H) : { x: 0, y: 0, w: W, h: H };   // 크롭 2 : 전체 1
    const sc = Math.min(1, 512 / r.w); det.width = Math.round(r.w * sc); det.height = Math.round(r.h * sc);
    dx.drawImage(src, r.x * src.videoWidth / W, r.y * src.videoHeight / H, r.w * src.videoWidth / W, r.h * src.videoHeight / H, 0, 0, det.width, det.height);
    let ts = performance.now(); if (ts <= lastTs) ts = lastTs + 1; lastTs = ts;
    const t0 = performance.now(); const res = detector.detectForVideo(det, ts); const ms = performance.now() - t0;
    V.stats.inf++; V.stats.infMs += ms;
    const out = [];
    for (const d of res.detections || []) {
      const bb = d.boundingBox, c = d.categories[0];
      const b = { x: r.x + bb.originX / sc, y: r.y + bb.originY / sc, w: bb.width / sc, h: bb.height / sc, cls: c.categoryName, score: c.score, crop: r.w < W,
        px: bb.width * 320 / Math.max(det.width, det.height) };   // 모델 입력(320px) 기준 폭 → 측정 정밀도
      // 크롭 경계에 걸린 박스는 잘린 것 → 버림 (전체 화면 추론이 담당)
      if (b.crop && (bb.originX < 2 || bb.originY < 2 || bb.originX + bb.width > det.width - 2 || bb.originY + bb.height > det.height - 2)) continue;
      out.push(b);
    }
    return { out, crop: r.w < W ? r : null, ms };
  }
  // 화면 표시용 크롭/전체 결과 병합 (최근 3회분, 겹치면 해상도 높은 쪽 = 보통 크롭)
  let recent = [];
  function merged(newOut, t) {
    recent = recent.filter(e => t - e.t < 0.3); recent.push({ t, out: newOut });
    const all = recent.flatMap(e => e.out).sort((a, b) => b.px - a.px), keep = [];
    for (const b of all) if (!keep.some(k => iou(k, b) > 0.4)) keep.push(b);
    return keep;
  }

  /* ---------- 블랙박스 저장소 (IndexedDB: clips 메타 + chunks 조각) ---------- */
  const DB = {
    db: null,
    open() {
      return this.db ? Promise.resolve(this.db) : new Promise((res, rej) => {
        const q = indexedDB.open('avante-dvr', 1);
        q.onupgradeneeded = () => { q.result.createObjectStore('clips', { keyPath: 'id' }); q.result.createObjectStore('chunks'); };
        q.onsuccess = () => res(this.db = q.result); q.onerror = () => rej(q.error);
      });
    },
    async tx(stores, mode, fn) {
      const db = await this.open();
      return new Promise((res, rej) => { const t = db.transaction(stores, mode); let out; t.oncomplete = () => res(out); t.onerror = () => rej(t.error); out = fn(t); });
    },
    putClip(c) { return this.tx(['clips'], 'readwrite', t => { t.objectStore('clips').put(c); }); },
    putChunk(id, i, blob, meta) { return this.tx(['clips', 'chunks'], 'readwrite', t => { t.objectStore('chunks').put(blob, [id, i]); t.objectStore('clips').put(meta); }); },
    async clips() { const db = await this.open(); return new Promise(res => { const q = db.transaction('clips').objectStore('clips').getAll(); q.onsuccess = () => res(q.result.sort((a, b) => b.id - a.id)); }); },
    async blob(c) {
      const db = await this.open();
      const parts = await new Promise(res => { const q = db.transaction('chunks').objectStore('chunks').getAll(IDBKeyRange.bound([c.id, 0], [c.id, Infinity])); q.onsuccess = () => res(q.result); });
      return new Blob(parts, { type: c.mime });
    },
    del(id) { return this.tx(['clips', 'chunks'], 'readwrite', t => { t.objectStore('clips').delete(id); t.objectStore('chunks').delete(IDBKeyRange.bound([id, 0], [id, Infinity])); }); }
  };
  V.DB = DB;

  /* ---------- 블랙박스 녹화 ---------- */
  const DVR = V.DVR = {
    rec: null, timer: null, prev: null, lockNext: false, mime: '', stream: null,
    pickMime() {
      for (const m of ['video/mp4;codecs=avc1.42E01F', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'])
        if (window.MediaRecorder && MediaRecorder.isTypeSupported(m)) return m;
      return '';
    },
    start() {
      this.mime = this.pickMime();
      if (!this.mime) { log('이 브라우저는 영상 녹화를 지원하지 않습니다'); return false; }
      this.stream = comp.captureStream(VC.fps);
      this.newSeg(); this.timer = setInterval(() => this.newSeg(), VC.segSec * 1000);
      if (navigator.storage && navigator.storage.persist) navigator.storage.persist().then(ok => log('저장공간 영구보존 ' + (ok ? '허용' : '미허용')));
      log('블랙박스 녹화 시작 (' + this.mime.split(';')[0] + ', ' + VC.segSec + '초 단위)');
      return true;
    },
    stop() { clearInterval(this.timer); this.timer = null; if (this.rec) this.rec.r.stop(); this.rec = null; if (this.stream) this.stream.getTracks().forEach(t => t.stop()); log('블랙박스 녹화 중지'); },
    newSeg() {
      // MP4는 키프레임마다 조각이 나오므로 키프레임 간격을 2초로 (지원 브라우저만 적용, 아니면 무시됨)
      const r = new MediaRecorder(this.stream, { mimeType: this.mime, videoBitsPerSecond: VC.bitrate, videoKeyFrameIntervalDuration: 2000 });
      const meta = { id: Date.now(), start: Date.now(), end: Date.now(), bytes: 0, mime: this.mime.split(';')[0], locked: this.lockNext, events: [], maxSpeed: 0, done: false, n: 0 };
      this.lockNext = false;
      const rec = { r, meta };
      // 2초마다 조각 저장 → 전원이 갑자기 꺼져도 최대 2초만 손실
      r.ondataavailable = e => { if (!e.data.size) return; meta.end = Date.now(); meta.bytes += e.data.size; DB.putChunk(meta.id, meta.n++, e.data, { ...meta }).catch(err => log('저장 실패: ' + err.message)); };
      r.onstop = () => setTimeout(() => { meta.done = true; DB.putClip({ ...meta }).then(() => this.cleanup()); }, 300);
      r.start(2000);
      const old = this.rec; this.prev = old ? old.meta : null; this.rec = rec;
      if (old) old.r.stop();                  // 새 녹화를 먼저 시작하고 이전 것을 멈춤 → 끊김 없음
    },
    // 이벤트: 현재 영상 잠금 + 시작 15초 이내면 이전 영상, 끝 15초 이내면 다음 영상도 잠금
    event(type) {
      if (!this.rec) return;
      const m = this.rec.meta, now = Date.now();
      m.locked = true; m.events.push({ t: now, type, speed: Math.round(S.speed) }); DB.putClip({ ...m });
      if (this.prev && now - m.start < 15000) { this.prev.locked = true; DB.putClip({ ...this.prev, done: true }); }
      if (m.start + VC.segSec * 1000 - now < 15000) this.lockNext = true;
      log('이벤트 저장: ' + ({ fcw: '충돌경고', brake: '급제동', manual: '수동' }[type] || type));
      flashRec();
    },
    // 순환 삭제: 잠기지 않은 영상 총량이 capMB를 넘으면 오래된 것부터
    async cleanup() {
      const cs = (await DB.clips()).filter(c => !c.locked && c.done).sort((a, b) => a.id - b.id);
      let total = cs.reduce((s, c) => s + c.bytes, 0);
      for (const c of cs) { if (total <= VC.capMB * 1048576) break; await DB.del(c.id); total -= c.bytes; }
      updateUsage();
    }
  };

  /* ---------- 프레임 루프 (15fps): 합성·녹화 + 인식 ---------- */
  let loopT = null, spdHist = [], lastLevel = 0, detBusy = false, alertTimer = null;
  function overlayText(W, H) {
    const d = new Date(), p = n => String(n).padStart(2, '0');
    const ts = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
    const gps = S.lat != null ? `${S.lat.toFixed(5)}, ${S.lon.toFixed(5)}` : 'GPS --';
    const fs = Math.max(14, Math.round(H / 34));
    cx.fillStyle = 'rgba(0,0,0,.55)'; cx.fillRect(0, H - fs * 1.7, W, fs * 1.7);
    cx.font = `600 ${fs}px sans-serif`; cx.textBaseline = 'middle'; cx.fillStyle = '#fff';
    cx.fillText(`${ts}   ${Math.round(S.speed)} km/h ${S.speedSrc}   ${gps}`, fs * 0.6, H - fs * 0.85);
    cx.textAlign = 'right'; cx.fillStyle = V.last && V.last.level === 2 ? '#ff4d4f' : '#ccc';
    cx.fillText((V.last && V.last.level === 2 ? '⚠ 충돌경고  ' : '') + 'AVANTE AD', W - fs * 0.6, H - fs * 0.85); cx.textAlign = 'left';
  }
  function drawBoxes(W, H, dets, crop, r) {
    ox.clearRect(0, 0, W, H);
    if (!V.fcwOn) return;
    ox.lineWidth = Math.max(2, W / 400); ox.font = `600 ${Math.max(13, W / 70)}px sans-serif`;
    // 수평선·내 차로 표시
    const hy = VC.horizon * H; ox.strokeStyle = 'rgba(62,139,255,.35)'; ox.setLineDash([8, 8]);
    ox.beginPath(); ox.moveTo(0, hy); ox.lineTo(W, hy); ox.stroke();
    const f = fcw.focal(W, VC), lane = d => [W / 2 - 1.3 * f / d, W / 2 + 1.3 * f / d, hy + f * VC.camH / d];
    const [a1, b1, y1] = lane(6), [a2, b2, y2] = lane(60);
    ox.beginPath(); ox.moveTo(a1, Math.min(H, y1)); ox.lineTo(a2, y2); ox.moveTo(b1, Math.min(H, y1)); ox.lineTo(b2, y2); ox.stroke();
    if (crop) { ox.strokeStyle = 'rgba(255,255,255,.15)'; ox.strokeRect(crop.x, crop.y, crop.w, crop.h); }
    ox.setLineDash([]);
    for (const b of dets) {
      const lead = r.lead && iou(b, r.lead) > 0.6;
      ox.strokeStyle = lead ? (r.level === 2 ? '#ff4d4f' : r.level === 1 ? '#ffb020' : '#2ecc71') : 'rgba(255,255,255,.55)';
      ox.strokeRect(b.x, b.y, b.w, b.h);
      if (lead) {
        const txt = `${r.d.toFixed(0)}m` + (isFinite(r.ttc) ? `  TTC ${r.ttc.toFixed(1)}s` : '');
        ox.fillStyle = ox.strokeStyle; ox.fillRect(b.x, b.y - 22, ox.measureText(txt).width + 10, 22);
        ox.fillStyle = '#000'; ox.fillText(txt, b.x + 5, b.y - 6);
      }
    }
  }
  function frame() {
    if (!src.videoWidth || src.readyState < 2) return;
    const W = comp.width, H = comp.height, t = performance.now() / 1000;
    cx.drawImage(src, 0, 0, W, H); overlayText(W, H); V.stats.frames++;
    // 급제동 감지 (0.5초 동안 −0.4g 이상): OBD/GPS 속도
    spdHist.push([t, S.speed]); while (spdHist.length && t - spdHist[0][0] > 0.5) spdHist.shift();
    if (V.dvrOn && spdHist.length > 3) { const dv = (spdHist[0][1] - S.speed) / 3.6, dt = t - spdHist[0][0]; if (dt > 0.3 && dv / dt > 3.9 && S.speed > 5) { DVR.event('brake'); spdHist = []; } }
    if (V.fcwOn && detector && !detBusy) {
      detBusy = true;
      try {
        const { out, crop } = runDetect(W, H), dets = merged(out, t);
        V.stats.dets += dets.length;
        const r = V.last = fcw.update(out, t, S.speed, W, H, VC);   // 추적은 이번 추론 결과만(측정 시각 정확), 표시는 병합본
        drawBoxes(W, H, dets, crop, r); onFcw(r);
      } catch (e) { log('인식 오류: ' + e.message); }
      detBusy = false;
    }
  }
  function onFcw(r) {
    const el = $('fcw-alert'), lead = $('lead');
    if (r.level !== lastLevel) {
      el.className = r.level === 2 ? 'fcw-alert l2' : r.level === 1 ? 'fcw-alert l1' : 'fcw-alert hidden';
      clearInterval(alertTimer);
      if (r.level === 2) { beep(1400, 0.09, 3, 0.05, 0.5); alertTimer = setInterval(() => beep(1400, 0.09, 3, 0.05, 0.5), 600); if (V.dvrOn) DVR.event('fcw'); }
      else if (r.level === 1) beep(880, 0.15, 2);
      lastLevel = r.level;
    }
    if (r.level) $('fcw-text').textContent = r.level === 2 ? '앞차 충돌 주의!' : r.why === 'headway' ? '차간거리 주의' : '앞차 접근';
    if (r.level) $('fcw-sub').textContent = r.d != null ? `${r.d.toFixed(0)} m` + (isFinite(r.ttc) ? ` · ${r.ttc.toFixed(1)}초` : '') : '';
    if (r.depart) { beep(660, 0.12, 1); setTimeout(() => beep(990, 0.18, 1), 160); toast('앞차가 출발했습니다'); }
    // 왼쪽 패널: 앞차 표시
    if (r.d != null && r.d < 60) {
      lead.classList.remove('hidden'); lead.className = 'lead' + (r.level === 2 ? ' l2' : r.level === 1 ? ' l1' : '');
      $('lead-d').textContent = r.d.toFixed(0) + ' m'; lead.style.setProperty('--gap', Math.min(1, r.d / 40));
      lead.parentElement.classList.add('haslead');
    } else { lead.classList.add('hidden'); lead.parentElement.classList.remove('haslead'); }
  }
  function toast(msg) { const t = $('toast'); t.textContent = msg; t.classList.remove('hidden'); clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.add('hidden'), 3000); }
  V.toast = toast;
  function flashRec() { const c = $('chip-rec'); c.classList.add('evt'); setTimeout(() => c.classList.remove('evt'), 3000); }

  async function ensureLoop() {
    if (V.busy()) {
      if (!loopT) { await startSource(); loopT = setInterval(frame, 1000 / VC.fps); }
    } else if (loopT) {
      clearInterval(loopT); loopT = null; src.pause(); if (!TEST_VID) src.srcObject = null;
      ox.clearRect(0, 0, ov.width, ov.height); $('lead').classList.add('hidden'); $('lead').parentElement.classList.remove('haslead'); $('fcw-alert').className = 'fcw-alert hidden'; clearInterval(alertTimer);
      if ($('cam').classList.contains('hidden')) closeCam();
    }
    $('cam').classList.toggle('vis', V.busy());
  }
  V.setDvr = async on => {
    try {
      V.dvrOn = on; store.set('dvrOn', on); $('sw-dvr').checked = on;
      if (on) { await ensureLoop(); if (!DVR.start()) throw new Error('녹화 미지원'); }
      else { DVR.stop(); await ensureLoop(); }
      $('chip-rec').classList.toggle('hidden', !on);
    } catch (e) { log('블랙박스 실패: ' + e.message); V.dvrOn = false; $('sw-dvr').checked = false; $('chip-rec').classList.add('hidden'); store.set('dvrOn', false); toast('카메라를 열 수 없어 녹화를 시작하지 못했습니다'); }
  };
  V.setFcw = async on => {
    V.fcwOn = on; store.set('fcwOn', on); $('sw-fcw').checked = on;
    $('chip-fcw').classList.toggle('hidden', !on); $('chip-fcw').className = on ? 'chip wait' : 'chip off hidden';
    try {
      if (on) { await ensureLoop(); await V.loadModel(); fcw.reset(); $('chip-fcw').className = 'chip on'; }
      else await ensureLoop();
    } catch (e) { log('충돌경고 실패: ' + e.message); V.fcwOn = false; $('sw-fcw').checked = false; $('chip-fcw').className = 'chip off hidden'; store.set('fcwOn', false); toast('충돌경고를 켜지 못했습니다: ' + e.message); ensureLoop(); }
  };

  /* ---------- 녹화 목록 ---------- */
  async function updateUsage() {
    const cs = await DB.clips(); const mb = cs.reduce((s, c) => s + c.bytes, 0) / 1048576, lk = cs.filter(c => c.locked).length;
    $('dvr-usage').textContent = `${cs.length}개 · ${mb.toFixed(0)} MB (잠금 ${lk}개)`;
  }
  V.updateUsage = updateUsage;
  const fmtT = ms => { const d = new Date(ms), p = n => String(n).padStart(2, '0'); return `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`; };
  let playUrl = null;
  async function showClips() {
    const cs = await DB.clips(), ul = $('clip-list');
    $('clips').classList.remove('hidden');
    ul.innerHTML = cs.length ? '' : '<li class="empty">저장된 영상이 없습니다</li>';
    for (const c of cs) {
      const li = document.createElement('li');
      const ev = c.events.map(e => ({ fcw: '충돌경고', brake: '급제동', manual: '수동' }[e.type])).join(', ');
      li.innerHTML = `<div><b>${c.locked ? '🔒 ' : ''}${fmtT(c.start)}</b><small>${Math.round((c.end - c.start) / 1000)}초 · ${(c.bytes / 1048576).toFixed(1)} MB${ev ? ' · ' + ev : ''}${c.done ? '' : ' · 녹화중/복구됨'}</small></div>
        <span><button data-a="play">재생</button><button data-a="save">저장</button><button data-a="lock">${c.locked ? '잠금해제' : '잠금'}</button><button data-a="del" class="del">삭제</button></span>`;
      li.onclick = async e => {
        const a = e.target.dataset.a; if (!a) return;
        if (a === 'play') { const b = await DB.blob(c); if (playUrl) URL.revokeObjectURL(playUrl); playUrl = URL.createObjectURL(b); $('player').src = playUrl; $('player-wrap').classList.remove('hidden'); $('player').play(); }
        if (a === 'save') { const b = await DB.blob(c); const u = URL.createObjectURL(b); const x = document.createElement('a'); x.href = u; x.download = 'avante_' + fmtT(c.start).replace(/[/: ]/g, '') + (c.mime.includes('mp4') ? '.mp4' : '.webm'); x.click(); setTimeout(() => URL.revokeObjectURL(u), 10000); }
        if (a === 'lock') { c.locked = !c.locked; await DB.putClip(c); showClips(); }
        if (a === 'del') { if (confirm('이 영상을 삭제할까요? 되돌릴 수 없습니다.')) { await DB.del(c.id); showClips(); } }
        updateUsage();
      };
      ul.appendChild(li);
    }
  }
  V.showClips = showClips;

  /* ---------- UI 연결 ---------- */
  $('sw-dvr').onchange = e => V.setDvr(e.target.checked);
  $('sw-fcw').onchange = e => V.setFcw(e.target.checked);
  $('btn-evt').onclick = () => { if (V.dvrOn) DVR.event('manual'); else toast('블랙박스가 꺼져 있습니다'); };
  $('btn-clips').onclick = showClips; $('btn-clips2').onclick = showClips;
  $('clips-close').onclick = () => { $('clips').classList.add('hidden'); $('player').pause(); $('player-wrap').classList.add('hidden'); };
  $('player-close').onclick = () => { $('player').pause(); $('player-wrap').classList.add('hidden'); };
  $('in-fov').value = VC.fov; $('in-fov').onchange = e => { VC.fov = +e.target.value || 90; store.set('fov', VC.fov); };
  $('in-camh').value = VC.camH; $('in-camh').onchange = e => { VC.camH = +e.target.value || 1.25; store.set('camH', VC.camH); };
  $('in-cap').value = VC.capMB; $('in-cap').onchange = e => { VC.capMB = Math.max(200, +e.target.value || 1500); store.set('dvrCap', VC.capMB); DVR.cleanup(); };
  // 수평선 수동 보정: 카메라 화면을 탭한 높이
  $('btn-hz').onclick = () => { show('cam'); toast('카메라 화면에서 도로 끝(소실점) 높이를 탭하세요'); V.hzPick = true; };
  $('vis').addEventListener('click', e => {
    if (!V.hzPick) return; V.hzPick = false;
    const r = ov.getBoundingClientRect(), sc = Math.min(r.width / ov.width, r.height / ov.height), offY = (r.height - ov.height * sc) / 2;
    VC.horizon = Math.max(0.2, Math.min(0.8, (e.clientY - r.top - offY) / sc / ov.height)); VC.autoHorizon = false;
    store.set('horizon', VC.horizon); store.set('autoHorizon', false); toast('수평선 보정 완료 (' + (VC.horizon * 100).toFixed(0) + '%)');
  });
  setInterval(() => { if (VC.autoHorizon && fcw.hz.length >= 30) store.set('horizon', VC.horizon); }, 30000);
  updateUsage();
  // 이전 설정 복원 (카메라 권한은 이미 허용된 경우에만 자동 시작됨)
  if (store.get('dvrOn', false) || VQ.has('dvr')) V.setDvr(true);
  if (store.get('fcwOn', false) || VQ.has('fcw')) V.setFcw(true);
})();

if (typeof module !== 'undefined') module.exports = { makeFCW, CLS_W, iou };
