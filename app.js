/* Avante Dash — 아반떼 AD(2019)용 테슬라 스타일 대시보드
 * 데이터 소스 우선순위: OBD(ELM327 BLE) > GPS > 시뮬레이션
 */
'use strict';
const $ = id => document.getElementById(id);

/* ---------- 저장소 (실패해도 동작) ---------- */
const store = {
  get(k, d) { try { const v = localStorage.getItem('ad.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('ad.' + k, JSON.stringify(v)); } catch {} }
};

/* ---------- 상태 ---------- */
const S = {
  speed: 0, rpm: 0, coolant: null, volt: null, thr: null, load: null, iat: null, map: null, maf: null,
  speedSrc: '—', lat: null, lon: null, heading: 0,
  obd: false, gps: false, sim: false,
  trip: store.get('trip', { dist: 0, time: 0, fuel: 0 }),
  instKmL: null, braking: false, lastSpeed: 0,
  disp: store.get('disp', 1.598),
  fuelCal: store.get('fuelCal', 1.0)   // 주유량 비교로 맞추는 연비 보정계수
};
const log = msg => { const el = $('log'); el.textContent = (new Date().toLocaleTimeString() + ' ' + msg + '\n' + el.textContent).slice(0, 4000); };

/* ---------- 연료 계산 ----------
 * MAF 있으면 사용, 없으면 MAP/IAT 기반 speed-density 추정 (감마 1.6 MPi는 MAP 센서 방식) */
function fuelLph() {
  let maf = S.maf;
  if (maf == null && S.map != null && S.iat != null && S.rpm > 0) {
    const VE = 0.85, R = 8.314, M = 28.97;
    const imap = S.rpm * S.map / (S.iat + 273.15) / 120; // kPa·rev/K·s
    maf = imap * VE * S.disp * M / R;                    // g/s
  }
  if (maf == null) return null;
  // 감속 연료차단(퓨얼컷): 스로틀 닫힘 + 1500rpm 이상 + 주행 중이면 연료 0
  if (S.thr != null && S.thr < 16 && S.rpm > 1500 && S.speed > 20 && S.braking) return 0;
  return maf * 3600 / (14.7 * 745) * S.fuelCal; // g/s → L/h (AFR 14.7, 밀도 745g/L) × 보정계수
}

/* ---------- 지도 ---------- */
let map, me, follow = true, tileLayer;
const TILE = { osm: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png' };
function initMap() {
  if (typeof L === 'undefined') { $('map-fallback').classList.remove('hidden'); return; }
  const start = store.get('lastpos', [37.5259, 126.9244]); // 여의도
  map = L.map('map', { zoomControl: false, attributionControl: true }).setView(start, 16);
  setTiles(store.get('dark', true));
  const icon = L.divIcon({
    className: 'me-icon', iconSize: [34, 34], iconAnchor: [17, 17],
    html: '<svg viewBox="0 0 34 34"><circle cx="17" cy="17" r="15" fill="rgba(62,139,255,.25)"/><path d="M17 5 L26 27 L17 22 L8 27Z" fill="#3e8bff" stroke="#fff" stroke-width="2" stroke-linejoin="round"/></svg>'
  });
  me = L.marker(start, { icon, interactive: false }).addTo(map);
  map.on('dragstart', () => { follow = false; $('recenter').classList.remove('follow'); });
  $('recenter').classList.add('follow');
  $('recenter').onclick = () => { follow = true; $('recenter').classList.add('follow'); if (S.lat != null) map.setView([S.lat, S.lon], Math.max(map.getZoom(), 16)); };
}
function setTiles(dark) {
  if (!map) return;
  if (tileLayer) map.removeLayer(tileLayer);
  tileLayer = L.tileLayer(TILE.osm, {
    maxZoom: 19, attribution: '&copy; OpenStreetMap'
  }).addTo(map);
  $('map').classList.toggle('night', dark);
}
function updatePos(lat, lon, heading) {
  S.lat = lat; S.lon = lon; if (heading != null && !isNaN(heading)) S.heading = heading;
  if (!map) return;
  me.setLatLng([lat, lon]);
  const svg = me.getElement() && me.getElement().querySelector('svg');
  if (svg) svg.style.transform = `rotate(${S.heading}deg)`;
  if (follow) map.panTo([lat, lon], { animate: true, duration: 0.5 });
}

/* ---------- GPS ---------- */
let gpsWatch = null, lastSave = 0;
function startGps() {
  if (!('geolocation' in navigator)) { log('GPS 미지원'); return; }
  if (gpsWatch != null) return;
  $('chip-gps').className = 'chip wait';
  gpsWatch = navigator.geolocation.watchPosition(p => {
    S.gps = true; $('chip-gps').className = 'chip on';
    if (S.sim) return;
    updatePos(p.coords.latitude, p.coords.longitude, p.coords.heading);
    if (!S.obd && p.coords.speed != null) { S.speed = p.coords.speed * 3.6; S.speedSrc = 'GPS'; }
    if (Date.now() - lastSave > 30000) { lastSave = Date.now(); store.set('lastpos', [S.lat, S.lon]); }
  }, e => { $('chip-gps').className = 'chip off'; log('GPS 오류: ' + e.message); },
  { enableHighAccuracy: true, maximumAge: 1000, timeout: 15000 });
  $('btn-gps').textContent = '켜짐';
  store.set('gps', true);
}

/* ---------- OBD-II (ELM327 over BLE, Web Bluetooth) ---------- */
// 흔한 BLE OBD 동글 서비스 UUID 목록
const OBD_SERVICES = [
  0xfff0, 0xffe0, 0x18f0, 0xffb0,
  'e7810a71-73ae-499d-8c15-faa9aef0c3f2',
  '0000fff0-0000-1000-8000-00805f9b34fb'
];
const OBD = {
  dev: null, tx: null, rx: null, buf: '', waiter: null, unsupported: new Set(), running: false,
  async connect() {
    if (!navigator.bluetooth) { alert('이 브라우저는 Web Bluetooth를 지원하지 않습니다.\n안드로이드 Chrome에서 HTTPS 주소로 열어주세요.'); return; }
    try {
      $('chip-obd').className = 'chip wait';
      this.dev = await navigator.bluetooth.requestDevice({ acceptAllDevices: true, optionalServices: OBD_SERVICES });
      this.dev.addEventListener('gattserverdisconnected', () => this.onDisconnect());
      log('연결 중: ' + (this.dev.name || this.dev.id));
      const gatt = await this.dev.gatt.connect();
      const services = await gatt.getPrimaryServices();
      for (const s of services) {
        for (const c of await s.getCharacteristics()) {
          const p = c.properties;
          if (!this.rx && (p.notify || p.indicate)) this.rx = c;
          if (!this.tx && (p.write || p.writeWithoutResponse)) this.tx = c;
        }
        if (this.rx && this.tx) { log('서비스 ' + s.uuid); break; }
      }
      if (!this.rx || !this.tx) throw new Error('시리얼 특성을 찾지 못함 (지원되지 않는 동글)');
      await this.attach(this.rx, this.tx);
      await this.init();
      this.poll();
    } catch (e) {
      log('OBD 실패: ' + e.message); $('chip-obd').className = 'chip off';
    }
  },
  // BLE 특성 연결 (테스트에서는 가상 동글을 여기에 연결)
  async attach(rx, tx) {
    this.rx = rx; this.tx = tx; this.buf = '';
    await rx.startNotifications();
    rx.addEventListener('characteristicvaluechanged', e => {
      this.buf += new TextDecoder().decode(e.target.value);
      if (this.buf.includes('>') && this.waiter) { const r = this.buf; this.buf = ''; const w = this.waiter; this.waiter = null; w(r); }
    });
  },
  async init() {
    this.unsupported.clear(); this.multiOk = null;
    for (const c of ['ATZ', 'ATE0', 'ATL0', 'ATS0', 'ATH0', 'ATAT2', 'ATSP0']) log(c + ' → ' + (await this.cmd(c, 3000)).trim());
    log('0100 → ' + (await this.cmd('0100', 6000)).trim()); // 프로토콜 자동탐색
    const dp = (await this.cmd('ATDPN')).replace(/[\s>]/g, '');
    log('프로토콜 ' + dp);
    // CAN(6~9)이면 엔진 ECU(7E0)에만 질의 → 변속기 ECU 중복응답 제거, 응답 빨라짐
    if (/[6-9]$/.test(dp)) { log('ATSH7E0 → ' + (await this.cmd('ATSH7E0')).trim()); this.can = true; }
    S.obd = true; $('chip-obd').className = 'chip on'; $('btn-obd').textContent = '연결됨';
    if (S.sim) setSim(false);
  },
  onDisconnect() { S.obd = false; this.running = false; this.rx = this.tx = null; $('chip-obd').className = 'chip off'; $('btn-obd').textContent = '연결'; log('OBD 연결 끊김'); },
  cmd(c, timeout = 1500) {
    return new Promise(async res => {
      const t = setTimeout(() => { this.waiter = null; this.buf = ''; res(''); }, timeout);
      this.waiter = r => { clearTimeout(t); res(r); };
      const data = new TextEncoder().encode(c + '\r');
      for (let i = 0; i < data.length; i += 20) {
        const chunk = data.slice(i, i + 20);
        try {
          if (this.tx.properties.writeWithoutResponse) await this.tx.writeValueWithoutResponse(chunk);
          else await this.tx.writeValue(chunk);
        } catch (e) { clearTimeout(t); this.waiter = null; res(''); return; }
      }
    });
  },
  async pid(p) {
    if (this.unsupported.has(p)) return null;
    const r = (await this.cmd('01' + p)).replace(/[\s>]/g, '').toUpperCase();
    if (/NODATA|ERROR|UNABLE|\?/.test(r)) { this.unsupported.add(p); log('미지원 PID ' + p); return null; }
    const i = r.indexOf('41' + p);
    if (i < 0) return null;
    const hex = r.slice(i + 4).match(/../g) || [];
    return hex.map(h => parseInt(h, 16));
  },
  // 멀티 PID 요청 (CAN 전용): "010D0C11" 한 번에 최대 6개 → 왕복 횟수 1/3
  async multi(pids) {
    const raw = (await this.cmd('01' + pids.join(''))).toUpperCase();
    const s = raw.split(/[\r\n]+/).map(l => l.replace(/[\s>]/g, ''))
      .filter(l => l && !/^[0-9A-F]{3}$/.test(l) && !/SEARCHING/.test(l))   // ISO-TP 길이 헤더 제거
      .map(l => l.replace(/^[0-9A-F]:/, '')).join('');                      // "0:", "1:" 프레임 번호 제거
    if (/NODATA|ERROR|UNABLE|STOPPED|\?/.test(s)) return null;
    const i = s.indexOf('41'); if (i < 0) return null;
    const by = s.slice(i + 2).match(/../g) || [], out = {};
    for (let k = 0; k < by.length;) {
      const p = by[k++], n = PID_LEN[p]; if (!n) break;
      if (k + n > by.length) break;
      out[p] = by.slice(k, k + n).map(h => parseInt(h, 16)); k += n;
    }
    return out;
  },
  stats: { cycles: 0, t0: 0 },
  async poll() {
    this.running = true; this.stats = { cycles: 0, t0: performance.now() };
    const slow = ['05', '0F', '42', '0B', '10', '04'];
    let k = 0;
    while (this.running && S.obd) {
      let ok = false;
      if (this.can && this.multiOk !== false) {
        const r = await this.multi(['0D', '0C', '11']);
        if (r && r['0D'] && r['0C']) { for (const p in r) applyPid(p, r[p]); ok = true; this.multiOk = true; }
        else if (this.multiOk == null) { this.multiOk = false; log('멀티 PID 미지원 → 단일 요청 모드'); }
      }
      if (!ok) for (const p of ['0D', '0C', '11']) { const b = await this.pid(p); if (b) applyPid(p, b); }
      const p = slow[k++ % slow.length];
      const b = await this.pid(p);
      if (b) applyPid(p, b);
      else if (p === '42' && this.unsupported.has('42')) { const v = parseFloat(await this.cmd('ATRV')); if (!isNaN(v)) S.volt = v; }
      this.stats.cycles++;
    }
  }
};
const PID_LEN = { '04': 1, '05': 1, '0B': 1, '0C': 2, '0D': 1, '0F': 1, '10': 2, '11': 1, '42': 2 };
function applyPid(p, b) {
  switch (p) {
    case '0D': S.speed = b[0]; S.speedSrc = 'OBD'; break;
    case '0C': S.rpm = (b[0] * 256 + b[1]) / 4; break;
    case '11': S.thr = b[0] * 100 / 255; break;
    case '05': S.coolant = b[0] - 40; break;
    case '0F': S.iat = b[0] - 40; break;
    case '42': S.volt = (b[0] * 256 + b[1]) / 1000; break;
    case '0B': S.map = b[0]; break;
    case '10': S.maf = (b[0] * 256 + b[1]) / 100; break;
    case '04': S.load = b[0] * 100 / 255; break;
  }
}

/* ---------- 시뮬레이션 (가상 주행) ---------- */
// 여의도 순환 경로
const ROUTE = [[37.5259,126.9244],[37.5289,126.9196],[37.5320,126.9150],[37.5336,126.9178],[37.5318,126.9262],
  [37.5290,126.9330],[37.5248,126.9345],[37.5212,126.9310],[37.5205,126.9262],[37.5230,126.9235],[37.5259,126.9244]];
const SIM = { t: 0, target: 0, nextChange: 0, seg: 0, segPos: 0, coolant: 38, gear: 1 };
const GEAR_RATIO = [0, 3.97, 2.13, 1.36, 1.03, 0.84, 0.69], FINAL = 4.06, TIRE_M = 1.98; // 6단 자동 근사
function distM(a, b) { const R = 6371000, r = Math.PI / 180; const dLat = (b[0] - a[0]) * r, dLon = (b[1] - a[1]) * r;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * r) * Math.cos(b[0] * r) * Math.sin(dLon / 2) ** 2; return 2 * R * Math.asin(Math.sqrt(x)); }
function bearing(a, b) { const r = Math.PI / 180; const y = Math.sin((b[1] - a[1]) * r) * Math.cos(b[0] * r);
  const x = Math.cos(a[0] * r) * Math.sin(b[0] * r) - Math.sin(a[0] * r) * Math.cos(b[0] * r) * Math.cos((b[1] - a[1]) * r); return (Math.atan2(y, x) / r + 360) % 360; }
function simStep(dt) {
  SIM.t += dt;
  if (SIM.t > SIM.nextChange) {
    const opts = [0, 30, 50, 60, 60, 70, 80];
    SIM.target = opts[Math.floor(Math.random() * opts.length)];
    SIM.nextChange = SIM.t + (SIM.target === 0 ? 6 : 10 + Math.random() * 10);
  }
  const diff = SIM.target - S.speed;
  const acc = Math.max(-9, Math.min(5.5, diff * 0.6)); // km/h/s
  S.speed = Math.max(0, S.speed + acc * dt);
  // 기어/rpm
  const spdMs = S.speed / 3.6;
  const up = [0, 18, 34, 52, 68, 84, 999];
  while (SIM.gear < 6 && S.speed > up[SIM.gear]) SIM.gear++;
  while (SIM.gear > 1 && S.speed < up[SIM.gear - 1] - 8) SIM.gear--;
  const wheelRpm = spdMs / TIRE_M * 60;
  S.rpm = Math.max(720 + Math.random() * 30, wheelRpm * GEAR_RATIO[SIM.gear] * FINAL * (acc > 1 ? 1.08 : 1));
  S.thr = acc < -1 ? 11 : Math.max(12, Math.min(85, 11 + Math.max(acc, 0) * 9 + S.speed * 0.09));
  S.load = Math.max(18, Math.min(95, S.thr * 0.9 + 8));
  SIM.coolant = Math.min(91, SIM.coolant + dt * 0.8); S.coolant = SIM.coolant + Math.random() * 0.4;
  S.volt = 14.1 + Math.random() * 0.2; S.iat = 28 + Math.random(); S.map = 21 + S.thr * 0.75; S.maf = null;
  S.speedSrc = 'SIM';
  // 위치 이동
  let move = spdMs * dt;
  while (move > 0) {
    const a = ROUTE[SIM.seg], b = ROUTE[(SIM.seg + 1) % ROUTE.length];
    const L = distM(a, b), rem = L - SIM.segPos;
    if (move < rem) { SIM.segPos += move; move = 0; }
    else { move -= rem; SIM.seg = (SIM.seg + 1) % (ROUTE.length - 1); SIM.segPos = 0; }
  }
  const a = ROUTE[SIM.seg], b = ROUTE[SIM.seg + 1], f = SIM.segPos / distM(a, b);
  updatePos(a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, bearing(a, b));
}
function setSim(on) {
  S.sim = on; $('sw-sim').checked = on; $('chip-sim').classList.toggle('hidden', !on);
  if (!on) { S.speed = 0; S.rpm = 0; S.speedSrc = '—'; }
  store.set('sim', on);
}

/* ---------- 카메라 ---------- */
let camStream = null;
// ?vid=영상주소 → 카메라 대신 영상 파일로 테스트 (블랙박스·충돌경고 가상 테스트용)
const TEST_VID = new URLSearchParams(location.search).get('vid');
// 카메라 스트림 하나를 카메라 화면·블랙박스·충돌경고가 같이 씀
async function acquireCam(deviceId) {
  const cur = camStream && camStream.active && camStream.getVideoTracks()[0].getSettings().deviceId;
  if (cur && (!deviceId || cur === deviceId)) return camStream;
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw new Error('이 환경에서는 카메라를 쓸 수 없습니다 (HTTPS 필요)');
  if (camStream) camStream.getTracks().forEach(t => t.stop());
  const v = deviceId ? { deviceId: { exact: deviceId } } : { facingMode: 'environment' };
  camStream = await navigator.mediaDevices.getUserMedia({ video: { ...v, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false });
  window.dispatchEvent(new Event('camchange'));
  return camStream;
}
async function openCam(deviceId) {
  const msg = $('cam-msg');
  msg.textContent = '카메라 연결 중…';
  if (TEST_VID) { const v = $('video'); if (!v.src) { v.crossOrigin = 'anonymous'; v.loop = true; v.src = TEST_VID; } v.play().catch(() => {}); msg.textContent = ''; return; }
  try {
    await acquireCam(deviceId);
    $('video').srcObject = camStream; msg.textContent = '';
    const devs = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'videoinput');
    const sel = $('cam-select'); const cur = camStream.getVideoTracks()[0].getSettings().deviceId;
    sel.innerHTML = devs.map((d, i) => `<option value="${d.deviceId}" ${d.deviceId === cur ? 'selected' : ''}>${d.label || '카메라 ' + (i + 1)}</option>`).join('');
    store.set('cam', cur);
  } catch (e) {
    msg.textContent = '카메라를 열 수 없습니다: ' + e.message + '\n\n※ 순정/AHD 후방카메라는 헤드유닛이 후진 기어에서 자동으로 띄웁니다.\n이 화면은 USB(UVC) 카메라용입니다.';
  }
}
// 화면만 닫음. 블랙박스/충돌경고가 켜져 있으면 카메라는 계속 동작
function closeCam() {
  $('video').srcObject = null;
  if (window.Vision && Vision.busy()) return;
  if (camStream) camStream.getTracks().forEach(t => t.stop()); camStream = null;
}

/* ---------- 화면 전환 ---------- */
function show(view) {
  $('cam').classList.toggle('hidden', view !== 'cam');
  $('settings').classList.toggle('hidden', view !== 'settings');
  document.querySelectorAll('#dock [data-act]').forEach(b => b.classList.toggle('on', b.dataset.act === view));
  if (view === 'cam') openCam(store.get('cam', null)); else closeCam();
  if (view === 'map' && map) setTimeout(() => map.invalidateSize(), 50);
}

/* ---------- 렌더 ---------- */
const fmt = (v, d = 0) => v == null || isNaN(v) ? '--' : v.toFixed(d);
function render() {
  $('speed').textContent = Math.round(S.speed);
  $('speed-src').textContent = S.speedSrc;
  $('rpm').textContent = Math.round(S.rpm);
  const rp = Math.min(100, S.rpm / 7000 * 100);
  $('rpmfill').style.width = rp + '%'; $('rpmfill').classList.toggle('hot', S.rpm > 5800);
  $('g-coolant').textContent = fmt(S.coolant);
  $('g-volt').textContent = fmt(S.volt, 1);
  $('g-thr').textContent = fmt(S.thr);
  $('g-load').textContent = fmt(S.load);
  $('d-iat').textContent = fmt(S.iat);
  $('g-inst').textContent = S.instKmL == null ? '--' : (S.instKmL > 50 ? '50+' : S.instKmL.toFixed(1));
  $('g-avg').textContent = S.trip.fuel > 0.01 ? (S.trip.dist / S.trip.fuel).toFixed(1) : '--';
  $('t-dist').textContent = S.trip.dist.toFixed(1);
  $('t-fuel').textContent = S.trip.fuel.toFixed(2);
  const m = Math.floor(S.trip.time / 60); $('t-time').textContent = Math.floor(m / 60) + ':' + String(m % 60).padStart(2, '0');
  // 기어 표시 (OBD 표준 PID에 변속 위치가 없어 속도 기반 추정: 정차=P/N 구분 불가 → 정차 시 N)
  const live = S.obd || S.sim || S.gps;
  const g = !live ? 'P' : S.speed > 1 ? 'D' : (S.rpm > 0 ? 'N' : 'P');
  document.querySelectorAll('#gearrow span').forEach(s => s.classList.toggle('on', s.dataset.g === g));
  $('car').classList.toggle('braking', S.braking);
  // 경고
  const w = [];
  const cc = $('g-coolant').parentElement, vc = $('g-volt').parentElement;
  cc.classList.toggle('bad', S.coolant > 108); cc.classList.toggle('warnc', S.coolant > 100 && S.coolant <= 108);
  vc.classList.toggle('bad', S.volt != null && (S.volt < 11.8 || S.volt > 15.2));
  if (S.coolant > 108) w.push('⚠ 냉각수 과열');
  if (S.volt != null && S.volt < 11.8) w.push('⚠ 배터리 전압 낮음');
  if (S.rpm > 6300) w.push('⚠ 고회전');
  $('warn').textContent = w.join('  '); $('warn').classList.toggle('hidden', !w.length);
}

/* ---------- 메인 루프 ---------- */
let last = performance.now(), tSave = 0;
function tick(now) {
  const dt = Math.min(0.5, (now - last) / 1000); last = now;
  if (S.sim) simStep(dt);
  S.braking = S.speed < S.lastSpeed - 3 * dt * 1; S.lastSpeed = S.speed;
  // 트립 적산
  const lph = fuelLph();
  if (S.speed > 0.5 || S.rpm > 300) {
    S.trip.dist += S.speed / 3600 * dt; S.trip.time += dt;
    if (lph != null) S.trip.fuel += lph / 3600 * dt;
  }
  S.instKmL = lph != null && lph > 0.05 && S.speed > 3 ? S.speed / lph : null;
  render();
  if (now - tSave > 5000) { tSave = now; store.set('trip', S.trip); }
  setTimeout(() => requestAnimationFrame(tick), 100); // 10Hz
}

function clock() { const d = new Date(); $('clock').textContent = d.getHours() + ':' + String(d.getMinutes()).padStart(2, '0'); }

/* ---------- 초기화 ---------- */
function init() {
  initMap(); clock(); setInterval(clock, 10000);
  document.querySelectorAll('#dock [data-act]').forEach(b => b.onclick = () => show(b.dataset.act));
  $('set-close').onclick = () => show('map');
  $('cam-close').onclick = () => show('map');
  $('cam-select').onchange = e => openCam(e.target.value);
  $('cam-mirror').onclick = () => $('video').classList.toggle('mirror');
  $('cam-guide').onclick = () => $('guides').classList.toggle('hidden');
  $('btn-obd').onclick = () => OBD.connect();
  $('btn-gps').onclick = startGps;
  $('sw-sim').onchange = e => setSim(e.target.checked);
  $('sw-dark').checked = store.get('dark', true);
  $('sw-dark').onchange = e => { store.set('dark', e.target.checked); setTiles(e.target.checked); };
  $('in-disp').value = S.disp;
  $('in-disp').onchange = e => { S.disp = parseFloat(e.target.value) || 1.598; store.set('disp', S.disp); };
  $('btn-fs').onclick = () => { const el = document.documentElement; (el.requestFullscreen || el.webkitRequestFullscreen || (() => {})).call(el); };
  $('cal-now').textContent = S.fuelCal.toFixed(2);
  $('btn-cal').onclick = () => {
    const real = parseFloat($('in-fuel').value);
    if (!(real > 0) || S.trip.fuel < 1) { alert('트립 연료 사용량이 1L 이상 쌓인 뒤 실제 주유량을 입력하세요.'); return; }
    S.fuelCal = Math.max(0.5, Math.min(2, S.fuelCal * real / S.trip.fuel));
    store.set('fuelCal', S.fuelCal); $('cal-now').textContent = S.fuelCal.toFixed(2);
    log('연비 보정계수 ' + S.fuelCal.toFixed(3));
  };
  $('t-reset').onclick =() => { S.trip = { dist: 0, time: 0, fuel: 0 }; store.set('trip', S.trip); };
  // 브라우저(PC)에서 intent 링크는 동작 안 함 → 안내
  if (!/Android/i.test(navigator.userAgent)) document.querySelectorAll('#dock a').forEach(a => a.onclick = e => { e.preventDefault(); alert('안드로이드 헤드유닛에서 해당 앱을 실행합니다.'); });
  const params = new URLSearchParams(location.search);
  if (params.has('sim') || store.get('sim', false)) setSim(true);
  if (store.get('gps', false)) startGps();
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
  if ('wakeLock' in navigator) { const lock = () => navigator.wakeLock.request('screen').catch(() => {}); lock(); document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && lock()); }
  requestAnimationFrame(tick);
  log('Avante Dash 시작');
}
init();
