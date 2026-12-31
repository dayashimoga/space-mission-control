(() => {
  'use strict';

  const $ = s => document.querySelector(s);
  const G0 = 9.80665;

  const VEHICLES = {
    heavy:  { name: 'Heavy Lift',     isp: 350,  m0: 720, mf: 100 },
    ion:    { name: 'Deep Space Ion', isp: 1400, m0: 230, mf: 100 },
    lander: { name: 'Lunar Lander',   isp: 310,  m0: 400, mf: 100 }
  };
  const TARGETS = {
    Moon:   { r: 29,  reqDv: 4100,  color: 0xcbd5e1, size: 1.2 },
    Mars:   { r: 42,  reqDv: 5800,  color: 0xe06040, size: 2.0 },
    Europa: { r: 62,  reqDv: 8900,  color: 0xd9a066, size: 3.6 },
    Titan:  { r: 84,  reqDv: 10600, color: 0xeab308, size: 3.2 }
  };
  const PHASES = [
    'PRE-FLIGHT', 'T-10s IGNITION', 'LIFTOFF', 'MAX-Q', 'MECO',
    'STAGE SEP', 'PARKING ORBIT', 'TRANS-PLANETARY BURN', 'ORBIT INSERTION'
  ];
  const ANOMALIES = [
    { title: 'SOLAR FLARE', desc: 'Coronal radiation spike inbound!', action: 'Engage Shielding' },
    { title: 'THRUSTER MALFUNCTION', desc: 'Primary gimbal pressure drop!', action: 'Switch to Backup Thruster' },
    { title: 'COMMS BLACKOUT', desc: 'Carrier signal drifting off-axis!', action: 'Re-Align Dish' }
  ];

  let targetKey = 'Mars';
  let vehicleKey = 'heavy';
  let camMode = 'free';
  let timeWarp = 1;
  let running = false;
  let missionT = -10; // seconds
  let hull = 100;
  let fuel = 100;
  let muted = false;
  let solarDeployed = false;
  let rcsOn = true;
  let dishLocked = true;
  let activeAnomaly = null;
  let anomalyTimer = 0;
  let nextAnomalyAt = 24;
  let toastTimer = null;

  // Sparkline ring buffers (120 samples)
  const ring = { alt: [], vel: [], g: [], q: [] };
  function pushRing(key, v) {
    ring[key].push(v);
    if (ring[key].length > 120) ring[key].shift();
  }
  function drawSpark(id, arr, color) {
    const c = $(id); if (!c) return;
    const ctx = c.getContext('2d');
    const w = c.width, h = c.height;
    ctx.clearRect(0, 0, w, h);
    if (arr.length < 2) return;
    const max = Math.max(1e-3, ...arr);
    ctx.strokeStyle = color; ctx.lineWidth = 1.6;
    ctx.beginPath();
    arr.forEach((v, i) => {
      const x = (i / (arr.length - 1)) * w;
      const y = h - 3 - (v / max) * (h - 6);
      i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
    });
    ctx.stroke();
  }

  function showToast(msg) {
    const el = $('#quToast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2000);
  }

  // --- Synthesized Web Audio (Mission Beeps & Engine Rumble) ---
  let audioCtx = null;
  function beep(freq = 880, dur = 0.08, type = 'sine') {
    if (muted) return;
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!audioCtx) audioCtx = new AC();
      const osc = audioCtx.createOscillator();
      const g = audioCtx.createGain();
      osc.type = type; osc.frequency.value = freq;
      g.gain.setValueAtTime(0.06, audioCtx.currentTime);
      g.gain.exponentialRampToValueAtTime(0.0001, audioCtx.currentTime + dur);
      osc.connect(g); g.connect(audioCtx.destination);
      osc.start(); osc.stop(audioCtx.currentTime + dur);
    } catch {}
  }

  // --- Delta-V Calculation ---
  function updateDvPlanner() {
    const v = VEHICLES[vehicleKey];
    const t = TARGETS[targetKey];
    const avail = v.isp * G0 * Math.log(v.m0 / v.mf);
    const go = avail >= t.reqDv;
    $('#goBadge').textContent = go ? 'GO' : 'NO-GO';
    $('#goBadge').className = `go-badge ${go ? 'go' : 'nogo'}`;
    $('#dvReadout').innerHTML = `
      <div>Available &Delta;v: <strong style="color:#6ee7b7">${Math.round(avail).toLocaleString()} m/s</strong></div>
      <div>Required &Delta;v: <strong style="color:#fcd34d">${t.reqDv.toLocaleString()} m/s</strong></div>
      <div>Margin: <strong style="color:${go ? '#38bdf8' : '#fca5a5'}">${Math.round(avail - t.reqDv).toLocaleString()} m/s</strong></div>
    `;
    buildHohmannOrbit();
  }

  // --- Three.js Procedural Solar System + Custom GLSL Shaders ---
  const canvas = $('#spaceCanvas');
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(50, window.innerWidth / window.innerHeight, 0.1, 1500);
  camera.position.set(0, 56, 98);
  camera.lookAt(0, 0, 0);

  // Deep-space Starfield (3500 vertices on radius=500 sphere)
  {
    const count = 3500;
    const pos = new Float32Array(count * 3);
    const col = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
      const u = Math.random(), v = Math.random();
      const th = 2 * Math.PI * u, ph = Math.acos(2 * v - 1);
      const r = 460 + Math.random() * 80;
      pos[i*3] = r * Math.sin(ph) * Math.cos(th);
      pos[i*3+1] = r * Math.cos(ph);
      pos[i*3+2] = r * Math.sin(ph) * Math.sin(th);
      const tint = 0.7 + Math.random() * 0.3;
      col[i*3] = tint; col[i*3+1] = tint * (0.9 + Math.random() * 0.1); col[i*3+2] = 1.0;
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
    scene.add(new THREE.Points(geo, new THREE.PointsMaterial({ size: 1.4, vertexColors: true, transparent: true, opacity: 0.85 })));
  }

  scene.add(new THREE.AmbientLight(0x334155, 1.1));
  const sunLight = new THREE.PointLight(0xfff4d6, 2.4, 400);
  scene.add(sunLight);

  // Custom GLSL Turbulent Solar Plasma Shader
  const sunUniforms = { uTime: { value: 0 } };
  const sunMat = new THREE.ShaderMaterial({
    uniforms: sunUniforms,
    vertexShader: `
      varying vec3 vPos;
      varying vec3 vNormal;
      void main() {
        vPos = position;
        vNormal = normalize(normalMatrix * normal);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      uniform float uTime;
      varying vec3 vPos;
      varying vec3 vNormal;
      float hash(vec3 p) { return fract(sin(dot(p, vec3(127.1, 311.7, 74.7))) * 43758.5453); }
      float noise(vec3 p) {
        vec3 i = floor(p), f = fract(p);
        f = f * f * (3.0 - 2.0 * f);
        return mix(
          mix(mix(hash(i), hash(i+vec3(1,0,0)), f.x), mix(hash(i+vec3(0,1,0)), hash(i+vec3(1,1,0)), f.x), f.y),
          mix(mix(hash(i+vec3(0,0,1)), hash(i+vec3(1,0,1)), f.x), mix(hash(i+vec3(0,1,1)), hash(i+vec3(1,1,1)), f.x), f.y), f.z
        );
      }
      void main() {
        float n = noise(vPos * 0.45 + vec3(uTime * 0.35, -uTime * 0.2, uTime * 0.15))
                + 0.5 * noise(vPos * 1.1 - vec3(uTime * 0.5));
        vec3 col = mix(vec3(0.95, 0.28, 0.04), vec3(1.0, 0.88, 0.32), clamp(n * 0.72, 0.0, 1.0));
        gl_FragColor = vec4(col, 1.0);
      }
    `
  });
  const sunMesh = new THREE.Mesh(new THREE.SphereGeometry(8.5, 48, 48), sunMat);
  scene.add(sunMesh);

  // Fresnel Solar Corona Glow
  const coronaMat = new THREE.ShaderMaterial({
    transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.BackSide,
    vertexShader: `varying vec3 vN; varying vec3 vV; void main(){ vec4 mv = modelViewMatrix * vec4(position,1.0); vN = normalize(normalMatrix*normal); vV = normalize(-mv.xyz); gl_Position = projectionMatrix * mv; }`,
    fragmentShader: `varying vec3 vN; varying vec3 vV; void main(){ float rim = pow(clamp(1.0 - abs(dot(vN, vV)), 0.0, 1.0), 2.5); gl_FragColor = vec4(1.0, 0.55, 0.12, rim * 0.75); }`
  });
  scene.add(new THREE.Mesh(new THREE.SphereGeometry(11.5, 36, 36), coronaMat));

  // Fresnel Atmosphere helper
  function addAtmosphere(mesh, hexCol, radius) {
    const c = new THREE.Color(hexCol);
    const mat = new THREE.ShaderMaterial({
      transparent: true, blending: THREE.AdditiveBlending, depthWrite: false,
      uniforms: { uCol: { value: c } },
      vertexShader: `varying vec3 vN; varying vec3 vV; void main(){ vec4 mv = modelViewMatrix * vec4(position,1.0); vN = normalize(normalMatrix*normal); vV = normalize(-mv.xyz); gl_Position = projectionMatrix * mv; }`,
      fragmentShader: `uniform vec3 uCol; varying vec3 vN; varying vec3 vV; void main(){ float f = pow(1.0 - max(dot(vN, vV), 0.0), 3.0); gl_FragColor = vec4(uCol, f * 0.85); }`
    });
    mesh.add(new THREE.Mesh(new THREE.SphereGeometry(radius * 1.14, 28, 28), mat));
  }

  // Planets & Orbital Rings
  const bodyDefs = [
    { name: 'Venus',  r: 17, size: 1.6, color: 0xf59e0b, speed: 0.24, atmo: 0xfbbf24 },
    { name: 'Earth',  r: 26, size: 2.2, color: 0x2563eb, speed: 0.16, atmo: 0x38bdf8 },
    { name: 'Moon',   r: 29, size: 0.7, color: 0xcbd5e1, speed: 0.16, targetable: true },
    { name: 'Mars',   r: 42, size: 1.8, color: 0xdc4b30, speed: 0.11, atmo: 0xf97316, targetable: true },
    { name: 'Europa', r: 62, size: 3.4, color: 0xd9a066, speed: 0.06, targetable: true },
    { name: 'Titan',  r: 84, size: 3.0, color: 0xeab308, speed: 0.04, rings: true, targetable: true }
  ];

  const bodies = [];
  const labelWrap = $('#planetLabels');
  bodyDefs.forEach((b, idx) => {
    const mesh = new THREE.Mesh(
      new THREE.SphereGeometry(b.size, 28, 28),
      new THREE.MeshStandardMaterial({ color: b.color, roughness: 0.65, metalness: 0.1 })
    );
    if (b.atmo) addAtmosphere(mesh, b.atmo, b.size);
    if (b.rings) {
      const ringGeo = new THREE.RingGeometry(b.size * 1.4, b.size * 2.3, 48);
      const ringMat = new THREE.MeshBasicMaterial({ color: 0xfde68a, side: THREE.DoubleSide, transparent: true, opacity: 0.45 });
      const rMesh = new THREE.Mesh(ringGeo, ringMat);
      rMesh.rotation.x = Math.PI / 2.4;
      mesh.add(rMesh);
    }
    scene.add(mesh);

    // Elliptical Orbital Path Ring
    const pts = [];
    for (let i = 0; i < 96; i++) {
      const a = (i / 96) * Math.PI * 2;
      pts.push(new THREE.Vector3(Math.cos(a) * b.r, 0, Math.sin(a) * b.r));
    }
    const orbitLine = new THREE.LineLoop(
      new THREE.BufferGeometry().setFromPoints(pts),
      new THREE.LineBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.18 })
    );
    scene.add(orbitLine);

    const tag = document.createElement('button');
    tag.className = 'planet-tag';
    tag.textContent = b.name.toUpperCase();
    tag.addEventListener('click', () => {
      if (TARGETS[b.name]) {
        targetKey = b.name;
        $('#targetSel').value = b.name;
        updateDvPlanner();
        beep(660, 0.06);
        showToast(`Targeted ${b.name}`);
      }
    });
    labelWrap.appendChild(tag);
    bodies.push({ ...b, mesh, tag, angle: idx * 1.15 });
  });

  // Hohmann Transfer Dashed Line
  let hohmannLine = null;
  function buildHohmannOrbit() {
    if (hohmannLine) scene.remove(hohmannLine);
    const r1 = 26, r2 = TARGETS[targetKey].r;
    const a = (r1 + r2) / 2;
    const e = Math.abs(r2 - r1) / (r1 + r2);
    const pts = [];
    for (let i = 0; i <= 64; i++) {
      const th = (i / 64) * Math.PI;
      const rad = (a * (1 - e * e)) / (1 + e * Math.cos(th));
      pts.push(new THREE.Vector3(Math.cos(th) * rad, 0.3, Math.sin(th) * rad));
    }
    const geo = new THREE.BufferGeometry().setFromPoints(pts);
    const mat = new THREE.LineDashedMaterial({ color: 0x22d3ee, dashSize: 1.4, gapSize: 0.8 });
    hohmannLine = new THREE.Line(geo, mat);
    hohmannLine.computeLineDistances();
    scene.add(hohmannLine);
  }

  // Procedural Multi-Stage Rocket + Solar Wings + Exhaust Plume
  const rocketGroup = new THREE.Group();
  const stage1 = new THREE.Mesh(
    new THREE.CylinderGeometry(0.45, 0.55, 2.4, 16),
    new THREE.MeshStandardMaterial({ color: 0xe2e8f0, metalness: 0.4, roughness: 0.4 })
  );
  stage1.position.y = -1.2;
  const stage2 = new THREE.Mesh(
    new THREE.ConeGeometry(0.45, 1.8, 16),
    new THREE.MeshStandardMaterial({ color: 0x38bdf8, metalness: 0.3, roughness: 0.3 })
  );
  stage2.position.y = 0.9;
  const wingGeo = new THREE.BoxGeometry(2.6, 0.06, 0.55);
  const wingMat = new THREE.MeshStandardMaterial({ color: 0x2563eb, emissive: 0x1d4ed8, emissiveIntensity: 0.5 });
  const solarWings = new THREE.Mesh(wingGeo, wingMat);
  solarWings.position.y = 0.3;
  solarWings.scale.x = 0.01;
  rocketGroup.add(stage1, stage2, solarWings);
  rocketGroup.position.set(26, 0.6, 0);
  scene.add(rocketGroup);

  // Additive Exhaust Plume Pool
  const plumeCount = 90;
  const plumePos = new Float32Array(plumeCount * 3);
  const plumeGeo = new THREE.BufferGeometry();
  plumeGeo.setAttribute('position', new THREE.BufferAttribute(plumePos, 3));
  const plumePts = new THREE.Points(plumeGeo, new THREE.PointsMaterial({ color: 0xf59e0b, size: 0.9, transparent: true, opacity: 0.85, blending: THREE.AdditiveBlending }));
  rocketGroup.add(plumePts);

  // --- Sequencer & Anomalies ---
  function triggerAnomaly() {
    if (activeAnomaly) return;
    activeAnomaly = ANOMALIES[Math.floor(Math.random() * ANOMALIES.length)];
    anomalyTimer = 15;
    $('#anomalyTitle').textContent = `ANOMALY: ${activeAnomaly.title}`;
    $('#anomalyDesc').textContent = activeAnomaly.desc;
    $('#anomalyFixBtn').textContent = activeAnomaly.action;
    $('#anomalyCountdown').textContent = '15s';
    $('#anomalyBanner').classList.add('active');
    beep(320, 0.25, 'sawtooth');
  }
  $('#anomalyFixBtn').addEventListener('click', () => {
    if (!activeAnomaly) return;
    showToast(`Resolved: ${activeAnomaly.title}`);
    activeAnomaly = null;
    $('#anomalyBanner').classList.remove('active');
    beep(920, 0.1);
  });

  function resetMission() {
    running = false;
    missionT = -10;
    fuel = 100;
    hull = 100;
    activeAnomaly = null;
    $('#anomalyBanner').classList.remove('active');
    stage1.visible = true;
    stage1.position.set(0, -1.2, 0);
    rocketGroup.position.set(26, 0.6, 0);
    $('#phasePill').textContent = PHASES[0];
    $('#metClock').textContent = 'T -00:00:10';
    $('#hullVal').textContent = '100%';
    $('#fuelLbl').textContent = 'FUEL 100%';
    $('#launchBtn').textContent = 'INITIATE LAUNCH';
  }

  // --- Main Render Loop ---
  let lastTs = performance.now();
  function animate(now) {
    requestAnimationFrame(animate);
    const rawDt = Math.min(0.05, (now - lastTs) / 1000);
    lastTs = now;
    const simDt = rawDt * Math.min(timeWarp, 250);
    sunUniforms.uTime.value += rawDt;

    bodies.forEach(b => {
      b.angle += b.speed * rawDt * Math.min(timeWarp, 40) * 0.25;
      b.mesh.position.set(Math.cos(b.angle) * b.r, 0, Math.sin(b.angle) * b.r);
      b.mesh.rotation.y += rawDt * 0.5;
      const proj = b.mesh.position.clone().project(camera);
      if (proj.z < 1) {
        b.tag.style.display = 'block';
        b.tag.style.left = `${(proj.x * 0.5 + 0.5) * window.innerWidth}px`;
        b.tag.style.top = `${(-proj.y * 0.5 + 0.5) * window.innerHeight}px`;
        b.tag.classList.toggle('targeted', b.name === targetKey);
      } else b.tag.style.display = 'none';
    });

    // Smooth solar wing animation
    solarWings.scale.x += ((solarDeployed ? 1 : 0.01) - solarWings.scale.x) * 0.1;

    if (running) {
      missionT += rawDt * (timeWarp >= 100 ? 6 : timeWarp >= 10 ? 2.5 : 1);
      const absT = Math.abs(Math.floor(missionT));
      const mm = String(Math.floor(absT / 60)).padStart(2, '0');
      const ss = String(absT % 60).padStart(2, '0');
      $('#metClock').textContent = `T ${missionT < 0 ? '-' : '+'}00:${mm}:${ss}`;

      let phaseIdx = 0;
      if (missionT < 0) phaseIdx = 1;
      else if (missionT < 12) phaseIdx = 2;
      else if (missionT < 22) phaseIdx = 3;
      else if (missionT < 30) phaseIdx = 4;
      else if (missionT < 36) phaseIdx = 5;
      else if (missionT < 48) phaseIdx = 6;
      else if (missionT < 75) phaseIdx = 7;
      else phaseIdx = 8;
      $('#phasePill').textContent = PHASES[phaseIdx];

      // Stage 1 detachment at STAGE SEP
      if (phaseIdx >= 5) {
        stage1.position.y -= rawDt * 1.4;
        if (stage1.position.y < -12) stage1.visible = false;
      }

      // Move rocket along Hohmann ellipse during flight
      const prog = Math.max(0, Math.min(1, missionT / 80));
      const r1 = 26, r2 = TARGETS[targetKey].r;
      const a = (r1 + r2) / 2, e = Math.abs(r2 - r1) / (r1 + r2);
      const th = prog * Math.PI;
      const rad = (a * (1 - e * e)) / (1 + e * Math.cos(th));
      rocketGroup.position.set(Math.cos(th) * rad, 0.8 + Math.sin(prog * Math.PI) * 3, Math.sin(th) * rad);
      rocketGroup.rotation.z = -th - Math.PI / 2;

      // Exhaust plume active during burns
      const burning = (missionT >= -2 && phaseIdx <= 4) || phaseIdx === 7;
      plumePts.visible = burning;
      if (burning) {
        fuel = Math.max(0, fuel - rawDt * 1.1);
        for (let i = 0; i < plumeCount; i++) {
          plumePos[i*3] = (Math.random() - 0.5) * 0.45;
          plumePos[i*3+1] = -2.2 - Math.random() * 2.8;
          plumePos[i*3+2] = (Math.random() - 0.5) * 0.45;
        }
        plumeGeo.attributes.position.needsUpdate = true;
      }

      // Telemetry computation
      const alt = Math.max(0, prog * (r2 - r1) * 14000);
      const vel = missionT < 0 ? 0 : Math.min(11.4, (missionT / 35) * 7.8 + (phaseIdx >= 7 ? 3.2 : 0));
      const gForce = burning ? (1.2 + Math.min(3.8, missionT * 0.12)) : 0.05;
      const maxQ = (missionT > 0 && missionT < 28) ? Math.sin((missionT / 28) * Math.PI) * 34 : 0;

      $('#altVal').textContent = `${alt.toFixed(1)} km`;
      $('#velVal').textContent = `${vel.toFixed(2)} km/s`;
      $('#gVal').textContent = `${gForce.toFixed(2)} G`;
      $('#qVal').textContent = `${maxQ.toFixed(1)} kPa`;
      $('#fuelLbl').textContent = `FUEL ${Math.round(fuel)}%`;

      pushRing('alt', alt); pushRing('vel', vel); pushRing('g', gForce); pushRing('q', maxQ);
      drawSpark('#spAlt', ring.alt, '#22d3ee');
      drawSpark('#spVel', ring.vel, '#10b981');
      drawSpark('#spG', ring.g, '#f59e0b');
      drawSpark('#spQ', ring.q, '#a78bfa');

      if (missionT > nextAnomalyAt && phaseIdx < 8) {
        nextAnomalyAt += 32;
        triggerAnomaly();
      }
      if (activeAnomaly) {
        anomalyTimer -= rawDt;
        $('#anomalyCountdown').textContent = `${Math.max(0, Math.ceil(anomalyTimer))}s`;
        if (anomalyTimer <= 0) {
          hull = Math.max(0, hull - 25);
          $('#hullVal').textContent = `${hull}%`;
          showToast(`Hull damage! Integrity ${hull}%`);
          activeAnomaly = null;
          $('#anomalyBanner').classList.remove('active');
        }
      }
    } else {
      plumePts.visible = false;
    }

    // Camera modes
    if (camMode === 'rocket') {
      camera.position.lerp(rocketGroup.position.clone().add(new THREE.Vector3(10, 8, 12)), 0.06);
      camera.lookAt(rocketGroup.position);
    } else if (camMode === 'cinematic') {
      const ca = now * 0.00018;
      camera.position.set(Math.cos(ca) * 95, 38 + Math.sin(ca * 2) * 14, Math.sin(ca) * 95);
      camera.lookAt(0, 0, 0);
    } else {
      camera.position.lerp(new THREE.Vector3(0, 56, 98), 0.04);
      camera.lookAt(0, 0, 0);
    }

    renderer.render(scene, camera);
  }

  function resize() {
    renderer.setSize(window.innerWidth, window.innerHeight, false);
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
  }
  window.addEventListener('resize', resize);
  resize();

  // --- Wiring ---
  $('#targetSel').addEventListener('change', e => { targetKey = e.target.value; updateDvPlanner(); });
  $('#vehicleSel').addEventListener('change', e => { vehicleKey = e.target.value; updateDvPlanner(); });
  $('#launchBtn').addEventListener('click', () => {
    if (!running) {
      running = true;
      missionT = -10;
      nextAnomalyAt = 22;
      $('#launchBtn').textContent = 'MISSION IN PROGRESS';
      $('#missionLog').textContent = `Launch sequence initiated for ${targetKey} using ${VEHICLES[vehicleKey].name}.`;
      beep(880, 0.12);
    }
  });
  $('#abortBtn').addEventListener('click', () => { resetMission(); showToast('Mission aborted — reset to pad'); beep(260, 0.2); });
  $('#muteBtn').addEventListener('click', () => { muted = !muted; $('#muteLbl').textContent = muted ? 'SFX OFF' : 'SFX ON'; });

  $('#sysRcs').addEventListener('click', () => { rcsOn = !rcsOn; $('#sysRcs').classList.toggle('on', rcsOn); $('#sysRcs').lastElementChild.textContent = rcsOn ? 'ON' : 'OFF'; beep(620, 0.05); });
  $('#sysSolar').addEventListener('click', () => { solarDeployed = !solarDeployed; $('#sysSolar').classList.toggle('on', solarDeployed); $('#sysSolar').lastElementChild.textContent = solarDeployed ? 'DEPLOYED' : 'STOWED'; beep(740, 0.06); });
  $('#sysDish').addEventListener('click', () => { dishLocked = !dishLocked; $('#sysDish').classList.toggle('on', dishLocked); $('#sysDish').lastElementChild.textContent = dishLocked ? 'LOCKED' : 'STANDBY'; beep(540, 0.05); });

  document.querySelectorAll('[data-cam]').forEach(b => b.addEventListener('click', () => {
    camMode = b.dataset.cam;
    document.querySelectorAll('[data-cam]').forEach(x => x.classList.toggle('active', x === b));
  }));
  document.querySelectorAll('[data-warp]').forEach(b => b.addEventListener('click', () => {
    timeWarp = +b.dataset.warp;
    document.querySelectorAll('[data-warp]').forEach(x => x.classList.toggle('active', x === b));
  }));

  $('#switcherBtn').addEventListener('click', e => { e.stopPropagation(); $('#switcherMenu').classList.toggle('open'); });
  document.addEventListener('click', () => $('#switcherMenu').classList.remove('open'));

  updateDvPlanner();
  requestAnimationFrame(animate);
})();
