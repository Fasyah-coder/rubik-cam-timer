/* Rubik Timer — Hands-Free (deteksi berbasis kamera, ruang HSV) */
(function () {
  const video = document.getElementById('video');
  const overlay = document.getElementById('overlay');
  const ctx = overlay.getContext('2d');

  const elStatus = document.getElementById('status');
  const elTime = document.getElementById('time');
  const elBest = document.getElementById('best');
  const elHistory = document.getElementById('history-list');
  const btnCam = document.getElementById('btn-cam');
  const btnCalibrate = document.getElementById('btn-calibrate');
  const btnReset = document.getElementById('btn-reset');
  const slTol = document.getElementById('tol-color');
  const slBg = document.getElementById('tol-bg');
  const lblTol = document.getElementById('val-tol');
  const lblBg = document.getElementById('val-bg');
  const errBanner = document.getElementById('camera-error');
  const errDetail = document.getElementById('cam-error-detail');
  const btnSwitchCam = document.getElementById('btn-switch-cam');
  const camRow = document.getElementById('cam-row');
  const camSelect = document.getElementById('cam-select');

  let stream = null;
  let W = 640, H = 480;
  let cameras = [];
  let currentDeviceId = null;
  let currentFacing = null; // 'environment' | 'user' | null
  let cell = 36;
  const tmp = document.createElement('canvas');
  let tctx = null;
  let scanPoints = [];
  let faceGrid = {};
  let tableColor = null;
  let runningTable = null;

  let state = 'IDLE';
  let readyT0 = null;
  let solvedT0 = null;
  let runStart = null;
  let runElapsed = 0;
  let running = false;
  let times = JSON.parse(localStorage.getItem('rubik-times') || '[]');
  let rafId = null;
  let audioCtx = null;

  const FACES = ['TOP', 'LEFT', 'RIGHT'];

  /* ---------- warna ---------- */
  function rgbToHsv(r, g, b) {
    r /= 255; g /= 255; b /= 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b);
    let h = 0, s = 0, v = max;
    const d = max - min;
    if (max !== 0) s = d / max;
    if (d !== 0) {
      switch (max) {
        case r: h = (g - b) / d + (g < b ? 6 : 0); break;
        case g: h = (b - r) / d + 2; break;
        case b: h = (r - g) / d + 4; break;
      }
      h *= 60;
    }
    return { h: h < 0 ? h + 360 : h, s: s * 100, v: v * 100 };
  }

  function hsvDist(a, b) {
    let dh = Math.abs(a.h - b.h);
    if (dh > 180) dh = 360 - dh;
    return Math.sqrt(dh * dh + (a.s - b.s) ** 2 + (a.v - b.v) ** 2);
  }

  function lerp(a, b, t) { return a + (b - a) * t; }
  function blendAngle(a, b, t) {
    let d = ((b - a + 540) % 360) - 180;
    return (a + d * t + 360) % 360;
  }

  function avgHsv(arr) {
    if (!arr.length) return { h: 0, s: 0, v: 0 };
    let sh = 0, ch = 0, ss = 0, sv = 0;
    for (const c of arr) {
      const a = c.h * Math.PI / 180;
      sh += Math.sin(a); ch += Math.cos(a);
      ss += c.s; sv += c.v;
    }
    let h = Math.atan2(sh, ch) * 180 / Math.PI;
    if (h < 0) h += 360;
    return { h, s: ss / arr.length, v: sv / arr.length };
  }

  function hsvToRgb(h, s, v) {
    s /= 100; v /= 100;
    const c = v * s, x = c * (1 - Math.abs((h / 60) % 2 - 1)), m = v - c;
    let r = 0, g = 0, b = 0;
    if (h < 60) { r = c; g = x; }
    else if (h < 120) { r = x; g = c; }
    else if (h < 180) { g = c; b = x; }
    else if (h < 240) { g = x; b = c; }
    else if (h < 300) { r = x; b = c; }
    else { r = c; b = x; }
    r = Math.round((r + m) * 255); g = Math.round((g + m) * 255); b = Math.round((b + m) * 255);
    return `rgb(${r},${g},${b})`;
  }

  /* ---------- kamera ---------- */
  async function listCameras() {
    cameras = [];
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return [];
    const devices = await navigator.mediaDevices.enumerateDevices();
    devices.forEach(d => {
      if (d.kind === 'videoinput') cameras.push(d);
    });
    camSelect.innerHTML = '';
    cameras.forEach((c, i) => {
      const o = document.createElement('option');
      o.value = c.deviceId || '';
      o.textContent = c.label || `Kamera ${i + 1}`;
      camSelect.appendChild(o);
    });
    camRow.style.display = cameras.length > 1 ? 'flex' : 'none';
    btnSwitchCam.style.display = cameras.length > 1 ? 'inline-flex' : 'none';
    return cameras;
  }

  function updateCameraUI() {
    const label = currentFacing === 'environment'
      ? 'Kamera Belakang'
      : currentFacing === 'user'
        ? 'Kamera Depan'
        : 'Kamera';
    btnSwitchCam.textContent = `Ganti Kamera — ${label}`;
    // Mirror HANYA untuk kamera depan (selfie), matikan untuk kamera belakang
    video.style.transform = currentFacing === 'user' ? 'scaleX(-1)' : 'scaleX(1)';
  }

  async function startCamera(deviceId = null) {
    // Stop stream lama jika ada
    if (stream) {
      stream.getTracks().forEach(t => t.stop());
      stream = null;
    }
    errBanner.style.display = 'none';
    errDetail.style.display = 'none';
    errDetail.textContent = '';

    // Pertama kali dibuka (deviceId null): prioritas kamera belakang, tapi tidak memberatkan
    const constraints = {
      video: {
        deviceId: deviceId ? { exact: deviceId } : undefined,
        facingMode: deviceId ? undefined : { ideal: 'environment' },
        width: { ideal: 1280 },
        height: { ideal: 720 }
      }
    };

    let lastErr = null;
    try {
      stream = await navigator.mediaDevices.getUserMedia(constraints);
    } catch (e) {
      lastErr = e;
      // Fallback ke constraint umum jika facingMode tidak didukung / tidak ada kamera sesuai
      if (e.name === 'OverconstrainedError' || e.name === 'NotFoundError' || e.name === 'TypeError') {
        try {
          stream = await navigator.mediaDevices.getUserMedia({ video: true });
        } catch (e2) {
          lastErr = e2;
        }
      }
    }

    if (!stream || lastErr) {
      errBanner.style.display = 'block';
      btnCam.style.display = 'inline-flex';
      errDetail.textContent = lastErr
        ? `${lastErr.name}: ${lastErr.message}`
        : 'Kamera tidak tersedia.';
      errDetail.style.display = 'block';
      await listCameras();
      updateCameraUI();
      return;
    }

    currentDeviceId = deviceId;
    video.srcObject = stream;
    btnCam.style.display = 'none';
    await new Promise(resolve => {
      if (video.readyState >= 2) return resolve();
      video.onloadedmetadata = resolve;
    });

    // Deteksi facing aktual dari track yang aktif (lebih andal dari teks label)
    const track = stream.getVideoTracks()[0];
    if (track) {
      const s = track.getSettings();
      currentDeviceId = s.deviceId || currentDeviceId || null;
      currentFacing = s.facingMode || null;
    }
    if (!currentFacing) {
      currentFacing = deviceId ? 'user' : 'environment';
    }

    W = video.videoWidth || 640;
    H = video.videoHeight || 480;
    tmp.width = W; tmp.height = H;
    tctx = tmp.getContext('2d');
    overlay.width = W; overlay.height = H;
    document.querySelector('.camera-wrap').style.aspectRatio = W + '/' + H;
    cell = Math.min(W, H) * 0.075;
    buildGuide();
    errBanner.style.display = 'none';
    await listCameras();
    updateCameraUI();
    rafId = requestAnimationFrame(loop);
  }

  async function switchCamera() {
    await listCameras();
    if (cameras.length < 2) return;
    const idx = cameras.findIndex(c => c.deviceId === currentDeviceId);
    const next = cameras[(idx + 1) % cameras.length];
    await startCamera(next.deviceId);
    camSelect.value = next.deviceId || '';
  }

  /* ---------- panduan isometik (3 sisi x 3x3 = 27 titik) ---------- */
  function buildGuide() {
    scanPoints = []; faceGrid = {};
    const cx = W / 2, cy = H / 2 - H * 0.04;
    const c30 = Math.cos(Math.PI / 6), s30 = Math.sin(Math.PI / 6);
    const origins = {
      TOP: { x: cx, y: cy - 2.7 * cell },
      LEFT: { x: cx - 2.0 * cell, y: cy + 1.0 * cell },
      RIGHT: { x: cx + 2.0 * cell, y: cy + 1.0 * cell }
    };
    FACES.forEach((f) => {
      const o = origins[f];
      const grid = [];
      for (let u = 0; u < 3; u++) {
        grid[u] = [];
        for (let v = 0; v < 3; v++) {
          const pu = u - 1, pv = v - 1;
          const p = {
            x: o.x + (pu - pv) * cell * c30,
            y: o.y + (pu + pv) * cell * s30,
            face: f, u, v
          };
          scanPoints.push(p);
          grid[u][v] = p;
        }
      }
      faceGrid[f] = grid;
    });
  }

  /* ---------- sampling warna di 27 titik ---------- */
  function sampleAll() {
    const out = [];
    const r = Math.max(3, cell * 0.22);
    for (const p of scanPoints) {
      const ix = Math.round(p.x), iy = Math.round(p.y);
      const l = Math.max(0, ix - r), t = Math.max(0, iy - r);
      const rr = Math.min(W, ix + r + 1), b = Math.min(H, iy + r + 1);
      const id = tctx.getImageData(l, t, rr - l, b - t).data;
      let rs = 0, gs = 0, bs = 0, n = 0;
      for (let i = 0; i < id.length; i += 4) {
        if (id[i + 3] < 128) continue;
        rs += id[i]; gs += id[i + 1]; bs += id[i + 2]; n++;
      }
      if (!n) continue;
      out.push({ p, hsv: rgbToHsv(rs / n, gs / n, bs / n) });
    }
    return out;
  }

  function maxPairwise(arr) {
    let mx = 0;
    for (let i = 0; i < arr.length; i++)
      for (let j = i + 1; j < arr.length; j++)
        mx = Math.max(mx, hsvDist(arr[i], arr[j]));
    return mx;
  }

  /* ---------- timer ---------- */
  function getTime() {
    if (!running) return runElapsed;
    return runElapsed + (performance.now() - runStart);
  }
  function fmt(t) {
    t = Math.max(0, t);
    const ms = Math.floor(t % 1000);
    const s = Math.floor((t / 1000) % 60);
    const m = Math.floor((t / 60000) % 60);
    return `${m}:${String(s).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
  }
  function record() {
    const t = getTime();
    times.unshift({ t, d: new Date().toLocaleString('id-ID') });
    if (times.length > 50) times.length = 50;
    localStorage.setItem('rubik-times', JSON.stringify(times));
    renderHistory(); renderBest();
  }
  function renderBest() {
    if (!times.length) { elBest.textContent = 'Terbaik: —'; return; }
    const best = Math.min(...times.map(x => x.t));
    elBest.textContent = 'Terbaik: ' + fmt(best);
  }
  function renderHistory() {
    elHistory.innerHTML = times.map((x, i) =>
      `<li><span>#${i + 1}</span><span>${fmt(x.t)}</span></li>`
    ).join('');
  }
  function resetTimer() {
    state = 'IDLE'; running = false; runStart = null; runElapsed = 0;
    readyT0 = null; solvedT0 = null;
    updateStatus();
  }

  /* ---------- UI status ---------- */
  function updateStatus() {
    const cfg = {
      IDLE: ['IDLE', 'Meja kosong — kalibrasi'],
      READY: ['READY', 'SIAP'],
      RUNNING: ['RUNNING', 'Timer berjalan'],
      SOLVED: ['SOLVED', 'Terpecahkan']
    };
    const [big, small] = cfg[state];
    elStatus.textContent = big + ' — ' + small;
    elStatus.className = 'status ' + state.toLowerCase();
  }

  const GLOW = {
    IDLE: 'rgba(255,255,255,0.04)',
    READY: 'rgba(0,255,0,0.14)',
    RUNNING: 'rgba(10,132,255,0.12)',
    SOLVED: 'rgba(0,180,0,0.16)'
  };

  /* ---------- suara ---------- */
  function beep(freq, dur) {
    try {
      if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      const o = audioCtx.createOscillator();
      const g = audioCtx.createGain();
      o.type = 'sine';
      o.frequency.value = freq;
      g.gain.setValueAtTime(0.08, audioCtx.currentTime);
      g.gain.exponentialRampToValueAtTime(0.0005, audioCtx.currentTime + dur);
      o.connect(g); g.connect(audioCtx.destination);
      o.start();
      o.stop(audioCtx.currentTime + dur);
    } catch (e) { /* audio tidak penting */ }
  }

  /* ---------- loop utama ---------- */
  function loop() {
    if (video.readyState >= 2 && tctx) {
      tctx.drawImage(video, 0, 0, W, H);
      const data = sampleAll();
      evaluate(data);
      render(data);
    }
    rafId = requestAnimationFrame(loop);
  }

  function evaluate(data) {
    const now = performance.now();
    const tol = parseFloat(slTol.value, 10);
    const bg = parseFloat(slBg.value, 10);

    const byFace = {}; FACES.forEach(f => byFace[f] = []);
    data.forEach(d => byFace[d.p.face].push(d.hsv));
    const mean = {}; FACES.forEach(f => mean[f] = avgHsv(byFace[f]));

    let distTable = 0, nt = 0;
    data.forEach(d => { if (tableColor) { distTable += hsvDist(d.hsv, tableColor); nt++; } });
    distTable = nt ? distTable / nt : 0;
    const cubePresent = tableColor ? distTable > bg : false;

    const uniform = {};
    FACES.forEach(f => uniform[f] = maxPairwise(byFace[f]) < tol);
    const dTL = hsvDist(mean.TOP, mean.LEFT);
    const dTR = hsvDist(mean.TOP, mean.RIGHT);
    const dLR = hsvDist(mean.LEFT, mean.RIGHT);
    const solved = uniform.TOP && uniform.LEFT && uniform.RIGHT &&
                   dTL > tol && dTR > tol && dLR > tol;

    // adaptasi latar meja saat kamera menangkap meja kosong
    if (!cubePresent && tableColor) {
      const cur = avgHsv(data.map(d => d.hsv));
      if (!runningTable) runningTable = { h: cur.h, s: cur.s, v: cur.v };
      runningTable.h = blendAngle(runningTable.h, cur.h, 0.03);
      runningTable.s = lerp(runningTable.s, cur.s, 0.03);
      runningTable.v = lerp(runningTable.v, cur.v, 0.03);
      tableColor = { h: runningTable.h, s: runningTable.s, v: runningTable.v };
    }

    switch (state) {
      case 'IDLE':
        if (!tableColor && data.length) {
          const all = data.map(d => d.hsv);
          if (maxPairwise(all) < 25) tableColor = runningTable = avgHsv(all);
        }
        if (!cubePresent) { readyT0 = null; solvedT0 = null; }
        else if (solved) { state = 'SOLVED'; solvedT0 = now; }
        else {
          if (readyT0 === null) readyT0 = now;
          if (now - readyT0 >= 1000) { state = 'READY'; beep(900, 0.12); }
        }
        break;
      case 'READY':
        if (!cubePresent) {
          state = 'RUNNING'; runStart = now; runElapsed = 0; running = true;
          readyT0 = null;
        } else if (solved) {
          state = 'SOLVED'; solvedT0 = now; running = false;
        }
        break;
      case 'RUNNING':
        if (!cubePresent) { /* timer tetap berjalan */ }
        else if (solved) {
          if (solvedT0 === null) solvedT0 = now;
          if (now - solvedT0 >= 400) {
            state = 'SOLVED'; running = false; record(); beep(700, 0.25);
          }
        } else { solvedT0 = null; }
        break;
      case 'SOLVED':
        if (!cubePresent) {
          state = 'RUNNING'; runStart = now; runElapsed = 0; running = true;
          solvedT0 = null;
        }
        break;
    }
    updateStatus();
  }

  function render(data) {
    ctx.clearRect(0, 0, W, H);
    ctx.lineWidth = 2;
    ctx.strokeStyle = 'rgba(255,255,255,0.22)';

    FACES.forEach(f => {
      const g = faceGrid[f];
      const corner = [g[0][0], g[2][0], g[2][2], g[0][2]];
      ctx.beginPath();
      ctx.moveTo(corner[0].x, corner[0].y);
      corner.forEach(c => ctx.lineTo(c.x, c.y));
      ctx.closePath();
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(g[0][1].x, g[0][1].y); ctx.lineTo(g[2][1].x, g[2][1].y);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(g[1][0].x, g[1][0].y); ctx.lineTo(g[1][2].x, g[1][2].y);
      ctx.stroke();
    });

    ctx.fillStyle = GLOW[state];
    ctx.beginPath();
    ctx.arc(W / 2, H / 2 - H * 0.04, cell * 2.4, 0, Math.PI * 2);
    ctx.fill();

    data.forEach(d => {
      const isRun = state === 'RUNNING';
      ctx.fillStyle = isRun ? 'rgba(120,160,255,0.5)' : hsvToRgb(d.hsv.h, d.hsv.s, d.hsv.v);
      ctx.globalAlpha = isRun ? 0.5 : 0.85;
      ctx.beginPath();
      ctx.arc(d.p.x, d.p.y, cell * 0.3, 0, Math.PI * 2);
      ctx.fill();
    });
    ctx.globalAlpha = 1;

    elTime.textContent = fmt(getTime());
  }

  /* ---------- kontrol ---------- */
  btnCam.addEventListener('click', () => startCamera(null));
  btnSwitchCam.addEventListener('click', switchCamera);
  camSelect.addEventListener('change', () => {
    startCamera(camSelect.value || null);
  });
  btnCalibrate.addEventListener('click', () => {
    const data = sampleAll();
    if (!data.length) { alert('Arahkan kamera ke meja kosong terlebih dahulu.'); return; }
    tableColor = runningTable = avgHsv(data.map(d => d.hsv));
  });
  btnReset.addEventListener('click', resetTimer);
  slTol.addEventListener('input', () => { lblTol.textContent = slTol.value; });
  slBg.addEventListener('input', () => { lblBg.textContent = slBg.value; });
  window.addEventListener('keydown', e => {
    if (e.code === 'Space') { e.preventDefault(); resetTimer(); }
  });

  renderBest();
  renderHistory();
  startCamera(null);
})();
