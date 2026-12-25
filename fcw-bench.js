/* FCW 시나리오 벤치 — vision.js의 makeFCW()를 그대로 구동
 * 기준: 미국 NHTSA NCAP 전방충돌경고(FCW) 시험
 *   정지 앞차(LVS) 72.4km/h → 경고 시 TTC ≥ 2.1s
 *   저속 앞차(LVM) 72.4 vs 32.2km/h → TTC ≥ 2.0s
 *   감속 앞차(LVD) 둘 다 72.4km/h, 30m, 앞차 0.3g 제동 → TTC ≥ 2.4s
 * 검출기 모델: EfficientDet-Lite0 입력(320px) 기준 박스 폭 6px 미만 미검출, 16px 이상 95% 검출,
 *             박스 가장자리 ±1px(입력 해상도) + 3% 크기 잡음. 크롭(소실점 30%)·전체 화면 번갈아 추론.
 */
'use strict';
function fcwBench({ infHz = 15, runs = 30, seed = 1, tune = {}, cropFrac = 0.2, fov = 90 } = {}) {
  let s = seed; const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647;
  const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd());
  const W = 1280, H = 720, cfg = { fov, camH: 1.25, horizon: 0.5, autoHorizon: false };
  const f = W / 2 / Math.tan(cfg.fov * Math.PI / 360);
  const crop = (() => { const sz = Math.round(Math.min(W * cropFrac, H)); let y = Math.round(cfg.horizon * H - sz * 0.45); return { x: (W - sz) / 2, y, w: sz, h: sz }; })();

  function detect(objs, isCrop) {
    const sc = isCrop ? 320 / crop.w : 320 / W, out = [];
    for (const o of objs) {
      if (o.d <= 0.5) continue;
      const w = f * o.wr / o.d, h = w * 0.85, cxp = W / 2 + o.lat * f / o.d, yb = H * cfg.horizon + f * cfg.camH / o.d;
      const box = { x: cxp - w / 2, y: yb - h, w, h };
      if (isCrop && (box.x < crop.x + 2 || box.y < crop.y + 2 || box.x + w > crop.x + crop.w - 2 || box.y + h > crop.y + crop.h - 2)) continue;
      if (box.x + w < 0 || box.x > W || yb > H * 1.3) continue;
      const wm = w * sc, p = Math.max(0, Math.min(1, (wm - 6) / 10)) * 0.95;
      if (rnd() > p) continue;
      const e = 1 / sc, m = 1 + 0.03 * gauss();
      const x1 = box.x + gauss() * e, x2 = box.x + w * m + gauss() * e, y1 = box.y + gauss() * e, y2 = box.y + h * m + gauss() * e;
      out.push({ x: x1, y: y1, w: x2 - x1, h: y2 - y1, cls: o.cls || 'car', score: 0.5 + 0.4 * rnd(), px: (x2 - x1) * sc });
    }
    return out;
  }
  // 한 시나리오 실행: step(t) → {v (내 차 m/s), objs:[{d,lat,wr}]}, 종료조건 포함
  function run(scn) {
    const F = Object.assign(makeFCW(), tune); F.reset();
    let t = 0, phase = 0, recent = [], first1 = null, first2 = null, falseN = 0, depart = null, lastLvl = 0;
    const dt = 1 / infHz;
    while (t < scn.T) {
      const st = scn.state(t);
      if (st.collide) break;
      const isCrop = phase++ % 3 !== 2;
      const r = F.update(detect(st.objs, isCrop), t, st.v * 3.6, W, H, cfg);
      if (r.level >= 1 && lastLvl === 0) { if (first1 == null) first1 = { t, ttcTrue: st.ttcTrue, tImpact: st.tImpact, d: st.objs[0] && st.objs[0].d, est: r.ttc, estD: r.d, why: r.why }; falseN++; }
      if (r.level === 2 && first2 == null) first2 = { t, ttcTrue: st.ttcTrue, tImpact: st.tImpact };
      if (r.depart && depart == null) depart = t;
      lastLvl = r.level; t += dt * (0.9 + 0.2 * rnd()); // 추론 간격 흔들림
    }
    return { first1, first2, alerts: falseN, depart };
  }
  const V0 = 72.4 / 3.6;
  const scenarios = {
    LVS: { T: 12, need: 2.1, state: t => { const d = 150 - V0 * t; return { v: V0, objs: [{ d, lat: 0, wr: 1.8 }], ttcTrue: d / V0, tImpact: d / V0, collide: d < 0.5 }; } },
    LVM: { T: 20, need: 2.0, state: t => { const vl = 32.2 / 3.6, d = 150 - (V0 - vl) * t; return { v: V0, objs: [{ d, lat: 0, wr: 1.8 }], ttcTrue: d / (V0 - vl), tImpact: d / (V0 - vl), collide: d < 0.5 }; } },
    LVD: { T: 12, need: 2.4, state: t => {
      const a = 0.3 * 9.81, tb = 1.0, ts = tb + V0 / a;                      // 앞차 1초 뒤 0.3g 제동, ts에 정지
      const xl = t < tb ? V0 * t : t < ts ? V0 * tb + V0 * (t - tb) - a * (t - tb) ** 2 / 2 : V0 * tb + V0 * V0 / (2 * a);
      const vl = t < tb ? V0 : t < ts ? V0 - a * (t - tb) : 0;
      const d = 30 + xl - V0 * t, vr = V0 - vl;
      // 실제 충돌까지 남은 시간(앞차 계속 감속 가정) 수치 계산
      let tt = t, dd = d; while (dd > 0 && tt < t + 20) { tt += 0.01; const xl2 = tt < ts ? V0 * tb + V0 * (tt - tb) - a * (tt - tb) ** 2 / 2 : V0 * tb + V0 * V0 / (2 * a); dd = 30 + xl2 - V0 * tt; }
      return { v: V0, objs: [{ d, lat: 0, wr: 1.8 }], ttcTrue: vr > 0.01 ? d / vr : Infinity, tImpact: tt - t, collide: d < 0.5 };
    } },
    // 끼어들기: 옆 차로 50km/h 차가 1~3초에 내 차로로 들어옴 (내 차 72km/h, 진입 시 약 16m·TTC 2.6초) → 경고 기대
    CUTIN: { T: 8, state: t => { const vl = 50 / 3.6, d = 30 - (V0 - vl) * t; const lat = t < 1 ? 3.5 : t < 3 ? 3.5 * (1 - (t - 1) / 2) : 0;
      return { v: V0, objs: [{ d: Math.max(d, 0.4), lat, wr: 1.8 }], ttcTrue: d / (V0 - vl), tImpact: d / (V0 - vl), collide: d < 0.5 }; } },
    'FA-follow': { T: 30, fa: true, state: t => ({ v: V0, objs: [{ d: 30 + 1.5 * Math.sin(t / 3), lat: 0.3 * Math.sin(t / 5), wr: 1.8 }] }) },        // 1.5초 차간 정상 추종(거리 ±1.5m 출렁임)
    'FA-adjacent': { T: 8, fa: true, state: t => ({ v: V0, objs: [{ d: 150 - V0 * t, lat: 3.6, wr: 1.8 }] }) },                                      // 옆 차로 정차 차량 통과
    'FA-truck': { T: 30, fa: true, state: t => ({ v: 25, objs: [{ d: 40 + 3 * Math.sin(t / 4), lat: 0, wr: 2.5, cls: 'truck' }] }) },              // 90km/h 트럭 추종
    'TP-tailgate': { T: 10, state: t => ({ v: V0, objs: [{ d: 11, lat: 0, wr: 1.8 }] }) },                                                               // 0.55초 차간 바짝 붙음
    'DEPART': { T: 12, state: t => { const tm = 4; const d = 6 + (t > tm ? 0.75 * (t - tm) ** 2 : 0); return { v: 0, objs: [{ d, lat: 0, wr: 1.8 }] }; } } // 정차 중 앞차 1.5m/s² 출발
  };
  const res = {};
  for (const [name, scn] of Object.entries(scenarios)) {
    const rs = []; for (let i = 0; i < runs; i++) rs.push(run(scn));
    if (scn.fa) { const fa = rs.reduce((a, r) => a + r.alerts, 0); res[name] = { falseAlerts: fa, minutes: +(runs * scn.T / 60).toFixed(1), perHour: +(fa / (runs * scn.T / 3600)).toFixed(2) }; continue; }
    if (name === 'DEPART') { const ds = rs.filter(r => r.depart != null).map(r => r.depart - 4); res[name] = { detected: ds.length + '/' + runs, meanDelay: +(ds.reduce((a, b) => a + b, 0) / ds.length).toFixed(2), maxDelay: +Math.max(...ds).toFixed(2) }; continue; }
    const hit = rs.filter(r => r.first1);
    const ttcs = hit.map(r => r.first1.ttcTrue), imp = hit.map(r => r.first1.tImpact), l2 = rs.filter(r => r.first2).map(r => r.first2.tImpact);
    const avg = a => a.length ? +(a.reduce((x, y) => x + y, 0) / a.length).toFixed(2) : null, mn = a => a.length ? +Math.min(...a).toFixed(2) : null;
    res[name] = { detected: hit.length + '/' + runs, ttcAtAlertMean: avg(ttcs), ttcAtAlertMin: mn(ttcs), impactAfterAlertMean: avg(imp), impactAfterAlertMin: mn(imp), level2ImpactMean: avg(l2), need: scn.need,
      pass: scn.need ? hit.length === runs && mn(name === 'LVD' ? imp : ttcs) >= scn.need : hit.length === runs,
      alertDistMean: avg(hit.map(r => r.first1.d)), why: hit[0] && hit[0].first1.why };
  }
  return res;
}
