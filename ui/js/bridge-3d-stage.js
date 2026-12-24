import { escapeHtml } from './formatters.js';
import {
  classifySeismicEvent,
  classifyTsunamiSurge,
  computeLiveDroughtStress
} from './geophysical-telemetry.js';
import { computeActivityStatus } from './stream-store.js';

// Deterministic shared 3D value noise (matched 1:1 with GPU 2048x1024 bake shader)
function fract(x) {
  return x - Math.floor(x);
}
function hash3(x, y, z) {
  return fract(Math.sin(x * 127.1 + y * 311.7 + z * 74.7) * 43758.5453123);
}
function noise3(x, y, z) {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const iz = Math.floor(z);
  const fx = x - ix;
  const fy = y - iy;
  const fz = z - iz;
  const ux = fx * fx * (3 - 2 * fx);
  const uy = fy * fy * (3 - 2 * fy);
  const uz = fz * fz * (3 - 2 * fz);
  const n000 = hash3(ix, iy, iz);
  const n100 = hash3(ix + 1, iy, iz);
  const n010 = hash3(ix, iy + 1, iz);
  const n110 = hash3(ix + 1, iy + 1, iz);
  const n001 = hash3(ix, iy, iz + 1);
  const n101 = hash3(ix + 1, iy, iz + 1);
  const n011 = hash3(ix, iy + 1, iz + 1);
  const n111 = hash3(ix + 1, iy + 1, iz + 1);
  const nx00 = n000 + (n100 - n000) * ux;
  const nx10 = n010 + (n110 - n010) * ux;
  const nx01 = n001 + (n101 - n001) * ux;
  const nx11 = n011 + (n111 - n011) * ux;
  return (nx00 + (nx10 - nx00) * uy) * (1 - uz) + (nx01 + (nx11 - nx01) * uy) * uz;
}
function fbm6(x, y, z) {
  let v = 0;
  let amp = 0.5;
  let freq = 1.0;
  for (let i = 0; i < 6; i++) {
    v += amp * noise3(x * freq, y * freq, z * freq);
    freq *= 2.04;
    amp *= 0.49;
  }
  return v;
}
function stableHash(str) {
  let h = 2166136261;
  const s = String(str || '');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) / 4294967296;
}
function makeSeededRand(seed) {
  let state = (Math.floor(seed * 1e9) ^ 0x9e3779b9) >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function evalPlanetElevationJS(dir, continents, seedOffset) {
  const warp = fbm6(dir.x * 2.5 + seedOffset * 5.0, dir.y * 2.5, dir.z * 2.5) - 0.5;
  let bestContScore = -999;
  for (const cont of continents) {
    const d = dir.dot(cont.center);
    const sc = d + cont.weight * 0.28 + warp * 0.32;
    if (sc > bestContScore) bestContScore = sc;
  }
  const ridge = fbm6(dir.x * 5.8 + 3.1 + seedOffset, dir.y * 5.8 - 1.4, dir.z * 5.8 + 2.2);
  const fine = noise3(dir.x * 16.0 + 7.2, dir.y * 16.0 - 4.1, dir.z * 16.0 + 1.8);
  return bestContScore * 0.68 + ridge * 0.34 + fine * 0.08;
}

const BAKE_VS = `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }
`;

const BAKE_FS = `
  precision highp float;
  varying vec2 vUv;
  uniform float uSeed;
  uniform int uContCount;
  uniform vec4 uContData[8];
  uniform float uContBiome[8];
  uniform int uCountryCount;
  uniform sampler2D uCountryTex;
  uniform float uMinElev;
  uniform float uElevSpan;

  float hash3(vec3 p) {
    return fract(sin(p.x * 127.1 + p.y * 311.7 + p.z * 74.7) * 43758.5453123);
  }
  float noise3(vec3 p) {
    vec3 i = floor(p);
    vec3 f = fract(p);
    vec3 u = f * f * (3.0 - 2.0 * f);
    float n000 = hash3(i + vec3(0,0,0)), n100 = hash3(i + vec3(1,0,0));
    float n010 = hash3(i + vec3(0,1,0)), n110 = hash3(i + vec3(1,1,0));
    float n001 = hash3(i + vec3(0,0,1)), n101 = hash3(i + vec3(1,0,1));
    float n011 = hash3(i + vec3(0,1,1)), n111 = hash3(i + vec3(1,1,1));
    float nx00 = mix(n000, n100, u.x), nx10 = mix(n010, n110, u.x);
    float nx01 = mix(n001, n101, u.x), nx11 = mix(n011, n111, u.x);
    return mix(mix(nx00, nx10, u.y), mix(nx01, nx11, u.y), u.z);
  }
  float fbm6(vec3 p) {
    float v = 0.0, amp = 0.50, freq = 1.0;
    for (int i = 0; i < 6; i++) {
      v += amp * noise3(p * freq);
      freq *= 2.04;
      amp *= 0.49;
    }
    return v;
  }

  void main() {
    float phi = vUv.x * 6.28318530718;
    float theta = (1.0 - vUv.y) * 3.14159265359;
    vec3 dir = normalize(vec3(-cos(phi) * sin(theta), cos(theta), sin(phi) * sin(theta)));

    float warp = fbm6(vec3(dir.x * 2.5 + uSeed * 5.0, dir.y * 2.5, dir.z * 2.5)) - 0.5;
    float bestContScore = -999.0;
    int bestContIdx = 0;
    for (int i = 0; i < 8; i++) {
      if (i >= uContCount) break;
      vec4 cd = uContData[i];
      float sc = dot(dir, cd.xyz) + cd.w * 0.28 + warp * 0.32;
      if (sc > bestContScore) {
        bestContScore = sc;
        bestContIdx = i;
      }
    }

    float ridge = fbm6(vec3(dir.x * 5.8 + 3.1 + uSeed, dir.y * 5.8 - 1.4, dir.z * 5.8 + 2.2));
    float fine = noise3(vec3(dir.x * 16.0 + 7.2, dir.y * 16.0 - 4.1, dir.z * 16.0 + 1.8));
    float rawElev = bestContScore * 0.68 + ridge * 0.34 + fine * 0.08;
    float normElev = clamp((rawElev - uMinElev) / max(0.0001, uElevSpan), 0.0, 1.0);

    float bWarp = (noise3(dir * 9.5 + uSeed) - 0.5) * 0.032;
    float bestD = -999.0;
    float secondD = -999.0;
    for (int j = 0; j < 192; j++) {
      if (j >= uCountryCount) break;
      float u = (float(j) + 0.5) / 256.0;
      vec4 c0 = texture2D(uCountryTex, vec2(u, 0.25));
      vec4 c1 = texture2D(uCountryTex, vec2(u, 0.75));
      float sameCont = abs(c1.x - float(bestContIdx)) < 0.2 ? 0.14 : -0.25;
      float sc = dot(dir, c0.xyz) + sameCont + c0.w * 0.032 + bWarp;
      if (sc > bestD) {
        secondD = bestD;
        bestD = sc;
      } else if (sc > secondD) {
        secondD = sc;
      }
    }
    float seam = abs(bestD - secondD);
    float border = 1.0 - smoothstep(0.00018, 0.00095, seam);

    float biomeVal = 0.2;
    for (int i = 0; i < 8; i++) {
      if (i == bestContIdx) biomeVal = uContBiome[i];
    }

    gl_FragColor = vec4(normElev, border, biomeVal, clamp(ridge, 0.0, 1.0));
  }
`;

function probeWebGLSupport() {
  try {
    const testCanvas = document.createElement('canvas');
    const gl = testCanvas.getContext('webgl2', { failIfMajorPerformanceCaveat: false }) ||
      testCanvas.getContext('webgl', { failIfMajorPerformanceCaveat: false });
    if (!gl) return false;
    const ext = gl.getExtension('WEBGL_lose_context');
    if (ext) ext.loseContext();
    return true;
  } catch {
    return false;
  }
}

/**
 * Production Three.js r188 Studio-PBR 3-Mode Telemetry Stage:
 * - Mode 1 (`planets`): Biosphere Planets (2048x1024 GPU-baked relief, 70% water -> Drought, Earthquakes, Tsunamis, Consumer Satellites, Sculpted Agent People, Custom GLSL Shader Points)
 * - Mode 2 (`neural`): Neural Mesh (Hybrid 1+4 — Clearcoat PBR orbs, Curved 3D Bezier conduits, Directional shader packets, Proximity filaments)
 * - Mode 3 (`decks`): Spatial Decks (Hybrid 1+2 — Beveled obsidian-glass RoundedBox towers, Category bays, Sweeping Bezier arcs, Bridge Gyro Nexus)
 * - Automatic headless/no-WebGL graceful fallback to classic 2D `KarenStreamCanvas`.
 */
export class Bridge3DStage {
  constructor(mountEl, fallbackCanvasEl, labelLayerEl, store, callbacks = {}) {
    this.mountEl = mountEl;
    this.fallbackCanvasEl = fallbackCanvasEl;
    this.labelLayerEl = labelLayerEl;
    this.store = store;
    this.callbacks = callbacks;

    this.mode = 'planets'; // 'planets' | 'neural' | 'decks' | '2d'
    this.webglReady = false;
    this.fallbackMode = false;
    this.running = false;
    this.rafId = null;

    this.T = null; // loaded Three.js runtime bundle
    this.scene = null;
    this.camera = null;
    this.renderer = null;
    this.controls = null;
    this.composer = null;
    this.bloomPass = null;
    this.skyUniforms = null;
    this.starField = null;
    this.starMat = null;

    this.planetSceneGroup = null;
    this.neuralSceneGroup = null;
    this.deckSceneGroup = null;

    this.planetSystems = [];
    this.countryMetaByStreamId = new Map();
    this.planetArrivalPulses = [];
    this.neuralNodePosByStreamId = new Map();
    this.neuralOrbByStreamId = new Map();
    this.neuralOrbMeshes = [];
    this.neuralPackets = [];
    this.deckPosByStreamId = new Map();
    this.deckTowerByStreamId = new Map();
    this.deckMonolithMeshes = [];
    this.deckArcPackets = [];
    this._disposables = [];

    this.topologySig = '';
    this.lastFocusedRepoId = null;
    this.effectiveStress = 0;
    this.smoothedStress = 0;
    this.hydrology = { stress: 0, waterPct: 70, landPct: 30, level: 'GREEN', drivers: ['nominal'] };
    this.quakeActive = null; // { streamId, streamName, tenantId, eventType, reason, summary, magnitude, epicenter, startTime, duration }
    this.tsunamiActive = null; // { streamId, streamName, tenantId, eventType, reason, summary, intensity, epicenter, startTime, duration }
    this.geoHydrated = false;
    this.lastGeoBridgeSeq = 0;
    this.lastLiveEventSeq = 0;
    this.liveEventPulseCount = 0;
    this.lastChainByStream = new Map();
    this.recentArrivalsByStream = new Map();
    this.fpsText = 'THREE · -- fps';

    this.camAnim = {
      active: false,
      startPos: null,
      endPos: null,
      startTarget: null,
      endTarget: null,
      t: 1,
      duration: 0.9
    };
  }

  async init() {
    if (!this.mountEl || !probeWebGLSupport()) {
      this._activate2DFallback();
      return false;
    }

    try {
      const runtimeUrl = new URL('../vendor/three-runtime.js', import.meta.url).href;
      this.T = await import(runtimeUrl);
    } catch {
      this._activate2DFallback();
      return false;
    }

    try {
      this._initThreeScene();
      this.webglReady = true;
      this.fallbackMode = false;
      this._syncLayerVisibility();
      this.syncFromStore(Date.now());
      this.flyOverview(false);
      this.start();
      return true;
    } catch {
      this._activate2DFallback();
      return false;
    }
  }

  _activate2DFallback() {
    this.fallbackMode = true;
    this.webglReady = false;
    this._syncLayerVisibility();
    this.callbacks.onFallback2D?.();
  }

  _syncLayerVisibility() {
    const show3D = this.webglReady && this.mode !== '2d';
    if (this.mountEl) this.mountEl.hidden = !show3D;
    if (this.labelLayerEl) this.labelLayerEl.hidden = !show3D;
    if (this.fallbackCanvasEl) this.fallbackCanvasEl.hidden = show3D;
    this.callbacks.onModeChanged?.({
      mode: show3D ? this.mode : '2d',
      webglReady: this.webglReady
    });
  }

  _initThreeScene() {
    const {
      THREE,
      OrbitControls,
      EffectComposer,
      RenderPass,
      UnrealBloomPass,
      OutputPass
    } = this.T;

    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(42, 1.6, 0.1, 1800);
    this.camera.position.set(0.5, 11.5, 57);

    this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.08;
    this.renderer.domElement.className = 'bridge-3d-webgl-canvas';
    this.mountEl.innerHTML = '';
    this.mountEl.appendChild(this.renderer.domElement);

    // Custom dark architectural studio PMREM IBL
    const pmrem = new THREE.PMREMGenerator(this.renderer);
    pmrem.compileEquirectangularShader();
    const envScene = new THREE.Scene();
    envScene.background = new THREE.Color(0x0b1019);
    const addBox = (w, h, color, x, y, z) => {
      const m = new THREE.Mesh(
        new THREE.PlaneGeometry(w, h),
        new THREE.MeshBasicMaterial({ color, side: THREE.DoubleSide })
      );
      m.position.set(x, y, z);
      m.lookAt(0, 0, 0);
      envScene.add(m);
    };
    addBox(24, 14, new THREE.Color(2.8, 2.75, 2.65), 10, 16, 10);
    addBox(22, 8, new THREE.Color(1.0, 1.55, 2.4), -18, 6, -12);
    addBox(26, 10, new THREE.Color(0.85, 0.95, 1.15), 0, -14, 14);
    addBox(2, 24, new THREE.Color(2.2, 2.4, 2.7), 16, 4, -14);
    const envRT = pmrem.fromScene(envScene, 0.04);
    pmrem.dispose();
    this.scene.environment = envRT.texture;
    this.scene.environmentIntensity = 0.92;

    this.SUN_DIR = new THREE.Vector3(0.72, 0.48, 0.50).normalize();
    const keyLight = new THREE.DirectionalLight(0xfff9f2, 2.15);
    keyLight.position.copy(this.SUN_DIR).multiplyScalar(90);
    this.scene.add(keyLight);

    const rimLight = new THREE.DirectionalLight(0x6b9ad4, 0.85);
    rimLight.position.set(-68, 18, -54);
    this.scene.add(rimLight);
    this.scene.add(new THREE.HemisphereLight(0x8bb0d8, 0x0f1624, 0.42));

    // Radial studio sky-dome gradient
    this.skyUniforms = {
      uTopCol: { value: new THREE.Color(0x05080d) },
      uMidCol: { value: new THREE.Color(0x0c1320) },
      uBotCol: { value: new THREE.Color(0x06090f) }
    };
    const skyDome = new THREE.Mesh(
      new THREE.SphereGeometry(680, 32, 24),
      new THREE.ShaderMaterial({
        uniforms: this.skyUniforms,
        side: THREE.BackSide,
        depthWrite: false,
        vertexShader: `
          varying vec3 vDir;
          void main() {
            vDir = normalize(position);
            gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
          }
        `,
        fragmentShader: `
          uniform vec3 uTopCol;
          uniform vec3 uMidCol;
          uniform vec3 uBotCol;
          varying vec3 vDir;
          void main() {
            float h = vDir.y;
            vec3 col = h >= 0.0
              ? mix(uMidCol, uTopCol, pow(h, 0.65))
              : mix(uMidCol, uBotCol, pow(-h, 0.65));
            float pool = pow(max(0.0, dot(normalize(vDir), normalize(vec3(0.0, 0.12, -1.0)))), 5.0);
            col += vec3(0.03, 0.055, 0.095) * pool;
            gl_FragColor = vec4(col, 1.0);
          }
        `
      })
    );
    this.scene.add(skyDome);

    // Subtle spatial reference dust
    const rand = makeSeededRand(0.421337);
    const starCount = 460;
    const starPos = new Float32Array(starCount * 3);
    const starCol = new Float32Array(starCount * 3);
    for (let i = 0; i < starCount; i++) {
      const r = 280 + rand() * 320;
      const th = rand() * Math.PI * 2;
      const ph = Math.acos(2 * rand() - 1);
      starPos[i * 3] = r * Math.sin(ph) * Math.cos(th);
      starPos[i * 3 + 1] = r * Math.cos(ph);
      starPos[i * 3 + 2] = r * Math.sin(ph) * Math.sin(th);
      const b = 0.35 + rand() * 0.45;
      starCol[i * 3] = b * 0.86;
      starCol[i * 3 + 1] = b * 0.90;
      starCol[i * 3 + 2] = b * 0.98;
    }
    const starGeo = new THREE.BufferGeometry();
    starGeo.setAttribute('position', new THREE.BufferAttribute(starPos, 3));
    starGeo.setAttribute('color', new THREE.BufferAttribute(starCol, 3));
    this.starMat = new THREE.PointsMaterial({ size: 0.75, vertexColors: true, transparent: true, opacity: 0.16, depthWrite: false });
    this.starField = new THREE.Points(starGeo, this.starMat);
    this.scene.add(this.starField);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.065;
    this.controls.rotateSpeed = 0.72;
    this.controls.zoomSpeed = 0.95;
    this.controls.minDistance = 8;
    this.controls.maxDistance = 260;
    this.controls.addEventListener('start', () => {
      this.camAnim.active = false;
    });

    this.composer = new EffectComposer(this.renderer);
    this.composer.addPass(new RenderPass(this.scene, this.camera));
    this.bloomPass = new UnrealBloomPass(new THREE.Vector2(800, 500), 0.14, 0.28, 1.12);
    this.composer.addPass(this.bloomPass);
    this.composer.addPass(new OutputPass());

    this.camAnim.startPos = new THREE.Vector3();
    this.camAnim.endPos = new THREE.Vector3();
    this.camAnim.startTarget = new THREE.Vector3();
    this.camAnim.endTarget = new THREE.Vector3();

    this.planetSceneGroup = new THREE.Group();
    this.neuralSceneGroup = new THREE.Group();
    this.deckSceneGroup = new THREE.Group();
    this.neuralSceneGroup.visible = false;
    this.deckSceneGroup.visible = false;
    this.scene.add(this.planetSceneGroup, this.neuralSceneGroup, this.deckSceneGroup);

    // Reusable solar array texture, sculpted humanoid geometry, & live arrival pulse ring
    this._solarTex = this._createSolarPanelTexture();
    this._personGeo = this._buildSculptedAgentGeometry();
    this._pulseRingGeo = new THREE.RingGeometry(0.18, 0.30, 32);
    this._pulseRingGeo.rotateX(-Math.PI / 2);

    this.syncTheme();
    this._bindPointerPicking();
    this.resize();
    if (typeof ResizeObserver === 'function') {
      this._ro = new ResizeObserver(() => this.resize());
      this._ro.observe(this.mountEl);
    }
  }

  _fibonacciSphereDir(index, total, jitterSeed = 0) {
    const { THREE } = this.T;
    const golden = Math.PI * (3 - Math.sqrt(5));
    const y = 1 - ((index + 0.5) / Math.max(1, total)) * 2;
    const rad = Math.sqrt(Math.max(0, 1 - y * y));
    const theta = golden * index + jitterSeed;
    return new THREE.Vector3(Math.cos(theta) * rad, y, Math.sin(theta) * rad).normalize();
  }

  _buildSculptedAgentGeometry() {
    const { THREE } = this.T;
    const pts = [
      new THREE.Vector2(0.001, 0.0),
      new THREE.Vector2(0.18, 0.0),
      new THREE.Vector2(0.18, 0.03),
      new THREE.Vector2(0.09, 0.05),
      new THREE.Vector2(0.085, 0.28),
      new THREE.Vector2(0.135, 0.44),
      new THREE.Vector2(0.125, 0.50),
      new THREE.Vector2(0.048, 0.54),
      new THREE.Vector2(0.095, 0.62),
      new THREE.Vector2(0.092, 0.68),
      new THREE.Vector2(0.045, 0.74),
      new THREE.Vector2(0.001, 0.755)
    ];
    const geo = new THREE.LatheGeometry(pts, 18);
    geo.computeVertexNormals();
    return geo;
  }

  _createSolarPanelTexture() {
    const { THREE } = this.T;
    const cv = document.createElement('canvas');
    cv.width = 128;
    cv.height = 64;
    const ctx = cv.getContext('2d');
    if (ctx) {
      ctx.fillStyle = '#0e223d';
      ctx.fillRect(0, 0, 128, 64);
      ctx.strokeStyle = '#3b6ea5';
      ctx.lineWidth = 1.5;
      for (let x = 0; x <= 128; x += 16) {
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, 64);
        ctx.stroke();
      }
      for (let y = 0; y <= 64; y += 16) {
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(128, y);
        ctx.stroke();
      }
    }
    const tex = new THREE.CanvasTexture(cv);
    tex.anisotropy = 4;
    return tex;
  }

  _buildAerospaceSatellite(accentHex) {
    const { THREE } = this.T;
    const g = new THREE.Group();
    const bus = new THREE.Mesh(
      new THREE.CylinderGeometry(0.24, 0.24, 0.44, 6),
      new THREE.MeshPhysicalMaterial({ color: 0xcbd5e1, metalness: 0.85, roughness: 0.22, clearcoat: 0.4 })
    );
    const foil = new THREE.Mesh(
      new THREE.CylinderGeometry(0.255, 0.255, 0.14, 6),
      new THREE.MeshStandardMaterial({ color: 0xc99c4e, metalness: 0.9, roughness: 0.28 })
    );
    const boom = new THREE.Mesh(
      new THREE.CylinderGeometry(0.025, 0.025, 2.05, 8),
      new THREE.MeshStandardMaterial({ color: 0x94a3b8, metalness: 0.8, roughness: 0.3 })
    );
    boom.rotation.z = Math.PI / 2;
    const wingMat = new THREE.MeshPhysicalMaterial({
      map: this._solarTex,
      color: 0x6ea8e0,
      metalness: 0.55,
      roughness: 0.2,
      clearcoat: 0.9
    });
    const leftWing = new THREE.Mesh(new THREE.BoxGeometry(0.76, 0.025, 0.36), wingMat);
    leftWing.position.x = -0.66;
    const rightWing = leftWing.clone();
    rightWing.position.x = 0.66;
    const dish = new THREE.Mesh(
      new THREE.ConeGeometry(0.14, 0.12, 12, 1, true),
      new THREE.MeshStandardMaterial({ color: 0xe2e8f0, metalness: 0.7, roughness: 0.25, side: THREE.DoubleSide })
    );
    dish.position.z = 0.28;
    dish.rotation.x = -Math.PI / 2;
    const beacon = new THREE.Mesh(
      new THREE.SphereGeometry(0.075, 10, 10),
      new THREE.MeshBasicMaterial({ color: accentHex })
    );
    beacon.position.y = 0.28;
    g.add(bus, foil, boom, leftWing, rightWing, dish, beacon);
    return g;
  }

  _bakePlanetMapTexture(continents, allCountries, seedOffset, minElev, elevSpan) {
    const { THREE } = this.T;
    const rt = new THREE.WebGLRenderTarget(2048, 1024, {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      wrapS: THREE.RepeatWrapping,
      wrapT: THREE.ClampToEdgeWrapping,
      type: THREE.UnsignedByteType,
      depthBuffer: false,
      stencilBuffer: false
    });
    this._disposables.push(rt);

    const cData = new Float32Array(256 * 2 * 4);
    for (let j = 0; j < allCountries.length && j < 192; j++) {
      const c = allCountries[j];
      const row0 = j * 4;
      cData[row0] = c.dir.x;
      cData[row0 + 1] = c.dir.y;
      cData[row0 + 2] = c.dir.z;
      cData[row0 + 3] = c.weight;
      cData[(256 + j) * 4] = c.contIdx;
    }
    const cTex = new THREE.DataTexture(cData, 256, 2, THREE.RGBAFormat, THREE.FloatType);
    cTex.minFilter = THREE.NearestFilter;
    cTex.magFilter = THREE.NearestFilter;
    cTex.needsUpdate = true;

    const contVecs = Array.from({ length: 8 }, (_, idx) => {
      const c = continents[idx];
      return c ? new THREE.Vector4(c.center.x, c.center.y, c.center.z, c.weight) : new THREE.Vector4(0, 1, 0, 0);
    });
    const contBiomes = Array.from({ length: 8 }, (_, idx) => (continents[idx] ? continents[idx].biomeIdx : 0.2));

    const bakeScene = new THREE.Scene();
    const bakeCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    const quad = new THREE.Mesh(
      new THREE.PlaneGeometry(2, 2),
      new THREE.ShaderMaterial({
        vertexShader: BAKE_VS,
        fragmentShader: BAKE_FS,
        uniforms: {
          uSeed: { value: seedOffset },
          uContCount: { value: continents.length },
          uContData: { value: contVecs },
          uContBiome: { value: contBiomes },
          uCountryCount: { value: Math.min(192, allCountries.length) },
          uCountryTex: { value: cTex },
          uMinElev: { value: minElev },
          uElevSpan: { value: elevSpan }
        }
      })
    );
    bakeScene.add(quad);

    const prevTarget = this.renderer.getRenderTarget();
    this.renderer.setRenderTarget(rt);
    this.renderer.render(bakeScene, bakeCam);
    this.renderer.setRenderTarget(prevTarget);

    quad.geometry.dispose();
    quad.material.dispose();
    cTex.dispose();
    return rt.texture;
  }

  _clearDynamicScenes() {
    const clearGroup = (grp) => {
      while (grp && grp.children.length > 0) {
        grp.remove(grp.children[0]);
      }
    };
    clearGroup(this.planetSceneGroup);
    clearGroup(this.neuralSceneGroup);
    clearGroup(this.deckSceneGroup);
    for (const d of this._disposables) {
      try {
        d.dispose?.();
      } catch {
        // ignore
      }
    }
    this._disposables = [];
    this.planetSystems = [];
    this.countryMetaByStreamId.clear();
    for (const p of this.planetArrivalPulses) {
      try {
        p.mat?.dispose?.();
      } catch {
        // ignore
      }
    }
    this.planetArrivalPulses = [];
    this.neuralNodePosByStreamId.clear();
    this.neuralOrbByStreamId.clear();
    this.neuralOrbMeshes = [];
    this.neuralPackets = [];
    this.deckPosByStreamId.clear();
    this.deckTowerByStreamId.clear();
    this.deckMonolithMeshes = [];
    this.deckArcPackets = [];
  }

  _collectDataset(nowMs) {
    const view = typeof this.store.getCachedView === 'function'
      ? this.store.getCachedView(nowMs)
      : this.store.computeView(nowMs);
    const streams = view?.visibleStreams || [];
    const tenantsMap = new Map();
    const groupsMap = new Map();

    for (const s of streams) {
      const m = s.windowMetrics || s.displayMetrics || {};
      const status = computeActivityStatus(s.displayMetrics?.lastActivityAt || m.lastActivityAt, nowMs);
      const tId = s.tenantId || 'default-tenant';
      if (!tenantsMap.has(tId)) {
        tenantsMap.set(tId, {
          id: tId,
          name: s.tenantName || tId,
          streams: [],
          groups: new Map(),
          totalBytes: 0,
          totalEvents: 0
        });
      }
      const t = tenantsMap.get(tId);
      const entry = {
        id: s.repoId,
        name: s.name || s.repoId,
        tenantId: tId,
        tenantName: t.name,
        groupId: s.groupId || 'default-group',
        groupName: s.groupName || 'General',
        status,
        events: Math.max(1, m.totalEvents || s.displayMetrics?.totalEvents || 0),
        bytes: Math.max(1024, m.totalBytes || s.displayMetrics?.totalBytes || 0),
        epm: Number(m.eventsPerMinute || 0),
        activeAgents: Math.max(
          s.displayMetrics?.activeAgentsCount || 0,
          m.activeTasksCount || 0,
          status === 'hot' ? 2 : status === 'active' ? 1 : 0
        ),
        consumers: Math.max(1, Object.keys(m.harnesses || {}).length),
        chainIntegrity: m.chainIntegrity || 'verified',
        raw: s
      };
      t.streams.push(entry);
      t.totalBytes += entry.bytes;
      t.totalEvents += entry.events;

      if (!t.groups.has(entry.groupId)) {
        t.groups.set(entry.groupId, {
          id: entry.groupId,
          name: entry.groupName,
          tenantId: tId,
          streams: [],
          events: 0,
          hue: Math.round(stableHash(entry.groupId) * 240 + 140) % 360,
          biomeIdx: 0.12 + stableHash(entry.groupId + ':b') * 0.78
        });
      }
      const g = t.groups.get(entry.groupId);
      g.streams.push(entry);
      g.events += entry.events;
      groupsMap.set(entry.groupId, g);
    }

    const tenants = Array.from(tenantsMap.values()).sort((a, b) => b.totalEvents - a.totalEvents || a.name.localeCompare(b.name));
    const groups = Array.from(groupsMap.values()).sort((a, b) => b.events - a.events || a.name.localeCompare(b.name));
    const allStreams = tenants.flatMap((t) => t.streams);
    return { view, tenants, groups, allStreams };
  }

  syncFromStore(nowMs = Date.now(), transportMetrics = null) {
    const dataset = this._collectDataset(nowMs);
    this._latestDataset = dataset;

    // Rebuild 3D geometry only when structural membership changes (tenants/groups/streams)
    // Live event arrivals update meshes, heights, labels, and arrival pulses in-place at 60fps
    if (this.webglReady) {
      const sig = dataset.tenants
        .map((t) => `${t.id}:${t.streams.map((s) => `${s.id}:${s.groupId}`).join(',')}`)
        .join('|');
      if (sig !== this.topologySig) {
        this.topologySig = sig;
        this._rebuildAllScenes(dataset, transportMetrics);
      } else {
        this._syncLiveVisuals(dataset);
      }

      // Sync camera flight when store.focusedRepoId changes (e.g., from bottom grid click!)
      const focusId = this.store.focusedRepoId || null;
      if (focusId !== this.lastFocusedRepoId) {
        this.lastFocusedRepoId = focusId;
        if (focusId) this._flyToStream(focusId);
        else this.flyOverview(true);
      }
    }

    // Pure live event-driven geophysics (Drought, Earthquake, Tsunami) & live arrival pulses
    this._evaluateLiveGeophysics(dataset, transportMetrics, nowMs);
  }

  _syncLiveVisuals(dataset) {
    if (!this.webglReady || !dataset) return;
    const { THREE } = this.T;
    const entryById = new Map(dataset.allStreams.map((s) => [s.id, s]));

    // 1. Refresh Biosphere country metadata live (labels, status, active agents, epm)
    for (const ps of this.planetSystems) {
      for (const c of ps.allCountries) {
        const fresh = entryById.get(c.stream.id);
        if (fresh) c.stream = fresh;
      }
    }

    // 2. Refresh Neural Mesh orb target scales & status colors smoothly
    for (const [streamId, rec] of this.neuralOrbByStreamId.entries()) {
      const s = entryById.get(streamId);
      if (!s) continue;
      rec.targetScale = s.status === 'hot' ? 1.06 : s.status === 'active' ? 0.74 : 0.48;
      rec.baseEmissive = s.status === 'hot' ? 0.16 : s.status === 'active' ? 0.06 : 0.02;
      const hex = s.status === 'hot' ? 0x26a67b : s.status === 'active' ? 0x4b87d6 : s.status === 'idle' ? 0xc88d3c : 0x3b485b;
      rec.mat.color.setHex(hex);
      rec.mat.emissive.setHex(hex);
    }

    // 3. Refresh Spatial Decks tower target heights & illuminated status crowns smoothly
    for (const [streamId, rec] of this.deckTowerByStreamId.entries()) {
      const s = entryById.get(streamId);
      if (!s) continue;
      rec.targetH = Math.min(8.8, 1.15 + Math.log10(1 + s.events) * 1.42 + s.epm * 0.13);
      rec.baseEmissive = s.status === 'hot' ? 0.44 : s.status === 'active' ? 0.24 : 0.06;
      const hex = s.status === 'hot' ? 0x26a67b : s.status === 'active' ? 0x4b87d6 : s.status === 'idle' ? 0xc88d3c : 0x46556b;
      rec.capMat.color.setHex(hex);
      rec.capMat.emissive.setHex(hex);
      if (this.deckPosByStreamId.has(streamId)) {
        this.deckPosByStreamId.get(streamId).set(rec.wx, 0.72 + rec.targetH + 0.24, rec.wz);
      }
    }
  }

  _triggerArrivalPulse(stream, ev, seq) {
    this.liveEventPulseCount += 1;
    if (seq > this.lastLiveEventSeq) this.lastLiveEventSeq = seq;
    if (!this.webglReady) return;
    const { THREE } = this.T;

    // Pulse Neural Mesh orb
    const orbRec = this.neuralOrbByStreamId.get(stream.id);
    if (orbRec) orbRec.pulseAmp = 1.0;

    // Pulse Spatial Deck tower crown
    const deckRec = this.deckTowerByStreamId.get(stream.id);
    if (deckRec) deckRec.pulseAmp = 1.0;

    // Spawn expanding surface beacon ring on Biosphere Planet
    const meta = this.countryMetaByStreamId.get(stream.id);
    if (meta && meta.planetRoot && this._pulseRingGeo) {
      if (this.planetArrivalPulses.length >= 24) {
        const oldest = this.planetArrivalPulses.shift();
        oldest.mesh.parent?.remove(oldest.mesh);
        oldest.mat.dispose();
      }
      const isFault = ev?.type === 'exec.crashed' || ev?.type === 'exec.failed' || ev?.type === 'attempt.failed';
      const isChat = ev?.category === 'chat' || ev?.category === 'memory';
      const hex = isFault ? 0xe05555 : isChat ? 0x5ea2ff : 0x38ba8b;
      const mat = new THREE.MeshBasicMaterial({
        color: hex,
        side: THREE.DoubleSide,
        transparent: true,
        opacity: 0.92,
        depthWrite: false
      });
      const mesh = new THREE.Mesh(this._pulseRingGeo, mat);
      const upVec = new THREE.Vector3(0, 1, 0);
      mesh.position.copy(meta.dir).multiplyScalar((meta.surfaceR || meta.baseRadius * 1.02) + 0.08);
      mesh.quaternion.setFromUnitVectors(upVec, meta.dir);
      meta.planetRoot.add(mesh);
      this.planetArrivalPulses.push({
        mesh,
        mat,
        startTime: performance.now() / 1000,
        duration: 1.7
      });
    }
  }

  _evaluateLiveGeophysics(dataset, transportMetrics, nowMs) {
    const perfNowSec = performance.now() / 1000;

    // Clear expired geophysical wave states
    if (this.quakeActive && perfNowSec - this.quakeActive.startTime >= this.quakeActive.duration) {
      this.quakeActive = null;
    }
    if (this.tsunamiActive && perfNowSec - this.tsunamiActive.startTime >= this.tsunamiActive.duration) {
      this.tsunamiActive = null;
    }

    // 1. Live Drought Hydrology (strictly from server lag, write queue, dropped frames, p95 latency, & stream degradation)
    this.hydrology = computeLiveDroughtStress({
      transportMetrics,
      totals: dataset.view?.totals,
      visibleStreams: dataset.allStreams
    });
    this.effectiveStress = this.hydrology.stress;
    if (!this.webglReady) {
      this.smoothedStress = this.effectiveStress;
    }

    // 2. Scan incoming live stream events for Earthquake (crashes/failures/issues/fractures) & Tsunami (bursts/waves)
    let maxSeqSeen = this.lastGeoBridgeSeq;
    const freshEvents = [];
    for (const s of dataset.allStreams) {
      const events = s.raw?.liveEvents || s.raw?.displayEvents || [];
      for (const ev of events) {
        const seq = Number(ev?.bridgeSeq || 0);
        if (seq > maxSeqSeen) maxSeqSeen = seq;
        if (this.geoHydrated && seq > this.lastGeoBridgeSeq) {
          freshEvents.push({ stream: s, ev, seq });
        }
      }

      // Detect newly fractured SHA-256 chain integrity on any stream
      const prevChain = this.lastChainByStream.get(s.id);
      const curChain = s.chainIntegrity || 'verified';
      this.lastChainByStream.set(s.id, curChain);
      if (
        (curChain === 'gap_detected' || curChain === 'hash_mismatch') &&
        prevChain !== curChain
      ) {
        this._activateEarthquake(s, {
          eventType: curChain,
          magnitude: 1.0,
          severity: 'critical',
          reason: curChain,
          summary: `Chain integrity ${curChain}`
        });
      }
    }

    if (!this.geoHydrated) {
      if (dataset.allStreams.length > 0) {
        this.geoHydrated = true;
        this.lastGeoBridgeSeq = maxSeqSeen;
      }
    } else if (freshEvents.length > 0) {
      freshEvents.sort((a, b) => a.seq - b.seq);
      this.lastGeoBridgeSeq = maxSeqSeen;

      for (const { stream, ev, seq } of freshEvents) {
        const arr = this.recentArrivalsByStream.get(stream.id) || [];
        arr.push(nowMs);
        while (arr.length > 0 && nowMs - arr[0] > 6_000) arr.shift();
        this.recentArrivalsByStream.set(stream.id, arr);

        this._triggerArrivalPulse(stream, ev, seq);

        const seismic = classifySeismicEvent(ev);
        if (seismic) {
          this._activateEarthquake(stream, seismic);
        }

        const surge = classifyTsunamiSurge(ev, arr, nowMs);
        if (surge) {
          this._activateTsunami(stream, surge);
        }
      }
    }

    this.callbacks.onGeophysicsUpdate?.(this.getGeophysicalState());
  }

  _activateEarthquake(stream, seismic) {
    const meta = this.countryMetaByStreamId.get(stream.id);
    this.quakeActive = {
      streamId: stream.id,
      streamName: stream.name,
      tenantId: meta?.tenantId || stream.tenantId,
      eventType: seismic.eventType,
      reason: seismic.reason,
      summary: seismic.summary,
      magnitude: seismic.magnitude,
      epicenter: meta?.dir ? meta.dir.clone() : null,
      startTime: performance.now() / 1000,
      duration: 10.0
    };
  }

  _activateTsunami(stream, surge) {
    const meta = this.countryMetaByStreamId.get(stream.id);
    this.tsunamiActive = {
      streamId: stream.id,
      streamName: stream.name,
      tenantId: meta?.tenantId || stream.tenantId,
      eventType: surge.eventType,
      reason: surge.reason,
      summary: surge.summary,
      intensity: surge.intensity,
      epicenter: meta?.dir ? meta.dir.clone() : null,
      startTime: performance.now() / 1000,
      duration: 9.0
    };
  }

  _rebuildAllScenes(dataset, transportMetrics) {
    this._clearDynamicScenes();
    if (dataset.allStreams.length === 0) return;
    this._buildPlanetsScene(dataset, transportMetrics);
    this._buildNeuralScene(dataset);
    this._buildDecksScene(dataset);
  }

  _buildPlanetsScene(dataset, transportMetrics) {
    const { THREE } = this.T;
    const tenants = dataset.tenants.slice(0, 6);
    const serverClients = Math.max(2, Number(transportMetrics?.serverActiveClients || 1) * 3);

    tenants.forEach((tenant, tIdx) => {
      const totalBytes = Math.max(1, tenant.totalBytes);
      const totalEvents = Math.max(1, tenant.totalEvents);
      const baseRadius = tenants.length === 1
        ? 10.6
        : Math.min(11.4, 7.6 + Math.log10(1 + totalBytes / 1e6) * 1.2);

      const root = new THREE.Group();
      if (tenants.length === 1) {
        root.position.set(0, 0.2, 0);
      } else if (tenants.length === 2) {
        root.position.set(tIdx === 0 ? -14.2 : 14.8, 0.4, tIdx === 0 ? 0.5 : -2.5);
      } else {
        const ang = (tIdx / tenants.length) * Math.PI * 2 - Math.PI / 2;
        const spread = 16 + tenants.length * 2.2;
        root.position.set(Math.cos(ang) * spread, 0.2, Math.sin(ang) * spread * 0.65);
      }
      this.planetSceneGroup.add(root);

      const tGroups = Array.from(tenant.groups.values()).slice(0, 8);
      const continents = tGroups.map((grp, gIdx) => {
        const weight = Math.max(0.14, grp.events / totalEvents);
        const center = this._fibonacciSphereDir(gIdx, Math.max(1, tGroups.length), tIdx * 1.7 + 0.65);
        const tangent = new THREE.Vector3(0, 1, 0).cross(center);
        if (tangent.lengthSq() < 0.01) tangent.set(1, 0, 0);
        tangent.normalize();
        const bitangent = center.clone().cross(tangent).normalize();

        const countries = grp.streams.map((s, sIdx) => {
          const sShare = Math.sqrt(Math.max(0.05, s.events / Math.max(1, grp.events)));
          const ring = sIdx === 0 ? 0 : Math.floor(Math.sqrt(sIdx));
          const ang = sIdx * 2.39996;
          const spread = Math.min(0.42, ring * 0.12 + (sIdx === 0 ? 0 : 0.075));
          const dir = center
            .clone()
            .addScaledVector(tangent, Math.cos(ang) * spread)
            .addScaledVector(bitangent, Math.sin(ang) * spread)
            .normalize();
          return { stream: s, dir, weight: sShare, contIdx: gIdx, landSamples: [] };
        });
        return { grp, center, weight, biomeIdx: grp.biomeIdx, countries };
      });

      const allCountries = continents.flatMap((c) => c.countries);
      const sampleCount = 3072;
      const sampleDirs = [];
      const sampleElevs = new Float32Array(sampleCount);
      const sampleContIdx = new Uint8Array(sampleCount);

      for (let i = 0; i < sampleCount; i++) {
        const d = this._fibonacciSphereDir(i, sampleCount, tIdx * 0.37);
        sampleDirs.push(d);
        sampleElevs[i] = evalPlanetElevationJS(d, continents, tIdx);
        let bestCi = 0;
        let bestSc = -999;
        for (let ci = 0; ci < continents.length; ci++) {
          const sc = d.dot(continents[ci].center) + continents[ci].weight * 0.28;
          if (sc > bestSc) {
            bestSc = sc;
            bestCi = ci;
          }
        }
        sampleContIdx[i] = bestCi;
      }

      const sortedElev = Float32Array.from(sampleElevs).sort();
      const minElev = sortedElev[0];
      const maxElev = sortedElev[sortedElev.length - 1];
      const elevSpan = Math.max(0.001, maxElev - minElev);
      const healthySeaNorm = (sortedElev[Math.floor(sampleCount * 0.70)] - minElev) / elevSpan;
      const droughtSeaNorm = (sortedElev[Math.floor(sampleCount * 0.15)] - minElev) / elevSpan;

      for (let i = 0; i < sampleCount; i++) {
        const normE = (sampleElevs[i] - minElev) / elevSpan;
        if (normE <= healthySeaNorm + 0.024) continue;
        const d = sampleDirs[i];
        const ci = sampleContIdx[i];
        let bestC = null;
        let bestDot = -999;
        for (const c of allCountries) {
          const bonus = c.contIdx === ci ? 0.14 : -0.25;
          const sc = d.dot(c.dir) + bonus + c.weight * 0.032;
          if (sc > bestDot) {
            bestDot = sc;
            bestC = c;
          }
        }
        if (bestC && bestC.landSamples.length < 36) {
          const surfaceR = baseRadius * (1.0 + Math.max(0, normE - healthySeaNorm) * 0.048);
          bestC.landSamples.push({ dir: d.clone(), radius: surfaceR });
        }
      }

      const planetMapTex = this._bakePlanetMapTexture(continents, allCountries, tIdx, minElev, elevSpan);
      const planetGeo = new THREE.SphereGeometry(baseRadius, 128, 96);
      this._disposables.push(planetGeo);

      const planetUniforms = {
        uMap: { value: planetMapTex },
        uTime: { value: 0 },
        uSeaLevel: { value: healthySeaNorm },
        uStress: { value: this.effectiveStress },
        uSunDir: { value: this.SUN_DIR.clone() },
        uFocusDir: { value: new THREE.Vector3(0, 1, 0) },
        uHasFocus: { value: 0 },
        uQuakeDir: { value: new THREE.Vector3(0, 1, 0) },
        uQuakeAmp: { value: 0 },
        uQuakePhase: { value: 0 },
        uTsunamiDir: { value: new THREE.Vector3(1, 0, 0) },
        uTsunamiProg: { value: -1.0 },
        uTexel: { value: new THREE.Vector2(1 / 2048, 1 / 1024) }
      };

      const planetMat = new THREE.ShaderMaterial({
        uniforms: planetUniforms,
        vertexShader: `
          uniform sampler2D uMap;
          uniform float uTime;
          uniform float uSeaLevel;
          uniform vec3 uQuakeDir;
          uniform float uQuakeAmp;
          uniform vec3 uTsunamiDir;
          uniform float uTsunamiProg;
          varying vec2 vUv;
          varying vec3 vUnitDir;
          varying vec3 vWorldPos;
          varying vec3 vWorldNormal;
          varying float vTsunamiCrest;
          void main() {
            vUv = uv;
            vec3 n = normalize(position);
            vUnitDir = n;
            vec4 m = texture2D(uMap, uv);
            float elev = m.r;
            float aboveSea = max(0.0, elev - uSeaLevel);
            float radialLift = aboveSea * 0.44;
            float qAng = acos(clamp(dot(n, normalize(uQuakeDir)), -1.0, 1.0));
            float qProx = exp(-pow(qAng / 0.24, 2.0)) * uQuakeAmp;
            if (qProx > 0.002 && elev >= uSeaLevel - 0.01) {
              radialLift += sin(uTime * 48.0 + position.x * 6.0 + position.y * 8.0) * 0.09 * qProx;
            }
            float crest = 0.0;
            if (uTsunamiProg >= 0.0 && uTsunamiProg <= 1.0 && elev < uSeaLevel + 0.015) {
              float tAng = acos(clamp(dot(n, normalize(uTsunamiDir)), -1.0, 1.0));
              float waveFront = 0.14 + uTsunamiProg * 1.48;
              float mainWave = exp(-pow((tAng - waveFront) / 0.055, 2.0));
              float trailWave = 0.45 * exp(-pow((tAng - (waveFront - 0.13)) / 0.045, 2.0));
              float env = min(1.0, uTsunamiProg * 5.0) * sin(uTsunamiProg * 2.8 + 0.34);
              crest = (mainWave + trailWave) * env;
              radialLift += crest * 0.42;
            }
            vTsunamiCrest = crest;
            vec3 displaced = position + n * radialLift;
            vec4 wp = modelMatrix * vec4(displaced, 1.0);
            vWorldPos = wp.xyz;
            vWorldNormal = normalize(mat3(modelMatrix) * n);
            gl_Position = projectionMatrix * viewMatrix * wp;
          }
        `,
        fragmentShader: `
          precision highp float;
          uniform sampler2D uMap;
          uniform float uTime;
          uniform float uSeaLevel;
          uniform float uStress;
          uniform vec3 uSunDir;
          uniform vec3 uFocusDir;
          uniform float uHasFocus;
          uniform vec3 uQuakeDir;
          uniform float uQuakeAmp;
          uniform float uQuakePhase;
          uniform vec3 uTsunamiDir;
          uniform float uTsunamiProg;
          uniform vec2 uTexel;
          varying vec2 vUv;
          varying vec3 vUnitDir;
          varying vec3 vWorldPos;
          varying vec3 vWorldNormal;
          varying float vTsunamiCrest;
          void main() {
            vec4 m = texture2D(uMap, vUv);
            float elev = m.r;
            float border = m.g;
            float biome = m.b;
            float ridge = m.a;
            float eL = texture2D(uMap, vUv - vec2(uTexel.x * 1.5, 0.0)).r;
            float eR = texture2D(uMap, vUv + vec2(uTexel.x * 1.5, 0.0)).r;
            float eD = texture2D(uMap, vUv - vec2(0.0, uTexel.y * 1.5)).r;
            float eU = texture2D(uMap, vUv + vec2(0.0, uTexel.y * 1.5)).r;

            vec3 N = normalize(vWorldNormal);
            vec3 upRef = abs(N.y) < 0.99 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0);
            vec3 T = normalize(cross(upRef, N));
            vec3 B = normalize(cross(N, T));
            vec3 V = normalize(cameraPosition - vWorldPos);
            vec3 L = normalize(uSunDir);
            float fresnel = pow(1.0 - max(0.0, dot(N, V)), 3.2);
            float sunDot = dot(N, L);
            float twilight = smoothstep(-0.22, 0.18, sunDot);
            float aboveSea = elev - uSeaLevel;
            vec3 col;

            if (aboveSea < 0.0) {
              float depth = clamp(-aboveSea / max(0.08, uSeaLevel), 0.0, 1.0);
              float w1 = sin(vUnitDir.x * 65.0 + uTime * 1.4) * cos(vUnitDir.z * 58.0 - uTime * 1.1);
              float w2 = sin(vUnitDir.y * 82.0 - uTime * 0.9) * cos(vUnitDir.x * 74.0 + uTime * 1.3);
              vec3 Nwater = normalize(N + T * (w1 * 0.022) + B * (w2 * 0.022));
              vec3 abyss = mix(vec3(0.025, 0.068, 0.135), vec3(0.048, 0.072, 0.095), uStress * 0.72);
              vec3 midSea = mix(vec3(0.055, 0.145, 0.265), vec3(0.105, 0.135, 0.155), uStress * 0.72);
              vec3 shelf = mix(vec3(0.115, 0.285, 0.410), vec3(0.245, 0.215, 0.155), uStress * 0.80);
              vec3 baseOcean = mix(shelf, midSea, smoothstep(0.0, 0.18, depth));
              baseOcean = mix(baseOcean, abyss, smoothstep(0.16, 0.78, depth));

              float lonGrid = abs(fract(vUv.x * 24.0) - 0.5);
              float latGrid = abs(fract(vUv.y * 12.0) - 0.5);
              float grat = 1.0 - smoothstep(0.008, 0.022, min(lonGrid, latGrid));
              baseOcean += vec3(0.055, 0.105, 0.165) * grat * 0.36;

              float diff = max(0.0, dot(Nwater, L));
              vec3 H = normalize(L + V);
              float spec = pow(max(0.0, dot(Nwater, H)), 96.0);
              float specBroad = pow(max(0.0, dot(Nwater, H)), 18.0);
              vec3 nightOcean = baseOcean * vec3(0.24, 0.30, 0.44);
              vec3 dayOcean = baseOcean * (0.34 + 0.92 * diff);
              col = mix(nightOcean, dayOcean, twilight);
              col += vec3(0.75, 0.86, 0.98) * spec * 0.58 * twilight;
              col += vec3(0.22, 0.40, 0.62) * specBroad * 0.14 * twilight;
              col += mix(vec3(0.16, 0.34, 0.56), vec3(0.38, 0.28, 0.16), uStress) * fresnel * 0.48;

              float surf = 1.0 - smoothstep(0.0, 0.011, -aboveSea);
              col = mix(col, mix(vec3(0.38, 0.58, 0.74), vec3(0.46, 0.38, 0.28), uStress), surf * 0.42);

              if (uTsunamiProg >= 0.0 && uTsunamiProg <= 1.0) {
                float tAng = acos(clamp(dot(vUnitDir, normalize(uTsunamiDir)), -1.0, 1.0));
                float waveFront = 0.14 + uTsunamiProg * 1.48;
                float env = min(1.0, uTsunamiProg * 5.0) * sin(uTsunamiProg * 2.8 + 0.34);
                float foam1 = exp(-pow((tAng - waveFront) / 0.032, 2.0)) * env;
                float foam2 = exp(-pow((tAng - (waveFront - 0.10)) / 0.024, 2.0)) * env * 0.62;
                float foam3 = exp(-pow((tAng - (waveFront - 0.19)) / 0.020, 2.0)) * env * 0.35;
                float swell = clamp(foam1 + foam2 + foam3 + vTsunamiCrest * 0.65, 0.0, 1.0);
                col = mix(col, vec3(0.68, 0.88, 0.99), swell * 0.92);
              }
            } else {
              vec3 Nland = normalize(N - T * ((eR - eL) * 8.5) - B * ((eU - eD) * 8.5));
              float diff = max(0.0, dot(Nland, L));
              float alt = clamp(aboveSea / 0.44, 0.0, 1.0);

              vec3 biomeA = vec3(0.075, 0.190, 0.155);
              vec3 biomeB = vec3(0.095, 0.172, 0.205);
              vec3 biomeC = vec3(0.128, 0.215, 0.162);
              vec3 lushBase = mix(mix(biomeA, biomeB, smoothstep(0.1, 0.55, biome)), biomeC, smoothstep(0.5, 0.92, biome));

              vec3 saltFlat = vec3(0.35, 0.29, 0.21);
              vec3 aridSand = vec3(0.45, 0.32, 0.19);
              vec3 aridRock = vec3(0.32, 0.21, 0.14);
              vec3 dryBase = mix(saltFlat, mix(aridSand, aridRock, ridge), smoothstep(0.0, 0.35, alt));

              vec3 plateau = mix(lushBase, dryBase, clamp(uStress * 1.05, 0.0, 1.0));
              vec3 mountain = mix(vec3(0.18, 0.24, 0.28), vec3(0.42, 0.32, 0.23), uStress);
              vec3 peak = mix(vec3(0.32, 0.39, 0.45), vec3(0.48, 0.38, 0.28), uStress);
              vec3 landCol = mix(plateau, mountain, smoothstep(0.46, 0.84, alt));
              landCol = mix(landCol, peak, smoothstep(0.86, 0.99, alt));

              float coast = 1.0 - smoothstep(0.0, 0.012, aboveSea);
              landCol = mix(landCol, mix(vec3(0.19, 0.30, 0.28), vec3(0.50, 0.40, 0.28), uStress), coast * 0.52);

              float contourPhase = abs(fract(aboveSea * 32.0) - 0.5);
              float contourLine = 1.0 - smoothstep(0.012, 0.045, contourPhase);
              landCol += vec3(0.06, 0.09, 0.11) * contourLine * 0.26;

              vec3 borderTint = mix(vec3(0.46, 0.58, 0.70), vec3(0.72, 0.52, 0.34), uStress);
              landCol = mix(landCol, borderTint, border * 0.34);

              if (uHasFocus > 0.5) {
                float fAng = acos(clamp(dot(vUnitDir, normalize(uFocusDir)), -1.0, 1.0));
                float fFill = 1.0 - smoothstep(0.11, 0.20, fAng);
                float fRing = exp(-pow((fAng - 0.165) / 0.0055, 2.0));
                landCol += vec3(0.04, 0.09, 0.16) * fFill + vec3(0.30, 0.56, 0.88) * fRing * 0.48;
              }

              vec3 nightLand = landCol * vec3(0.24, 0.28, 0.38);
              vec3 dayLand = landCol * (0.34 + 0.96 * diff);
              col = mix(nightLand, dayLand, twilight);
              col += mix(vec3(0.14, 0.26, 0.42), vec3(0.38, 0.26, 0.15), uStress) * fresnel * 0.28;
            }

            if (uQuakeAmp > 0.005) {
              float qAng = acos(clamp(dot(vUnitDir, normalize(uQuakeDir)), -1.0, 1.0));
              float p1 = fract(uQuakePhase);
              float p2 = fract(uQuakePhase + 0.5);
              float r1 = 0.04 + p1 * 0.40;
              float r2 = 0.04 + p2 * 0.40;
              float ring1 = exp(-pow((qAng - r1) / 0.014, 2.0)) * (1.0 - p1);
              float ring2 = exp(-pow((qAng - r2) / 0.012, 2.0)) * (1.0 - p2) * 0.80;
              float core = exp(-pow(qAng / 0.065, 2.0)) * (0.68 + 0.32 * sin(uTime * 16.0));
              float fault = border * exp(-pow(qAng / 0.30, 2.0)) * 2.2;
              float qSum = clamp((ring1 * 1.15 + ring2 + core * 0.65 + fault) * uQuakeAmp, 0.0, 1.0);
              col = mix(col, vec3(0.92, 0.24, 0.22), qSum * 0.92);
            }

            gl_FragColor = vec4(col, 1.0);
          }
        `
      });
      this._disposables.push(planetMat);

      const planetMesh = new THREE.Mesh(planetGeo, planetMat);
      planetMesh.userData = { kind: 'planet-terrain', tenantId: tenant.id, allCountries };
      root.add(planetMesh);

      // Drifting wispy cloud shell
      const cloudUniforms = { uTime: { value: 0 }, uStress: { value: this.effectiveStress }, uSunDir: { value: this.SUN_DIR.clone() } };
      const cloudMat = new THREE.ShaderMaterial({
        uniforms: cloudUniforms,
        transparent: true,
        depthWrite: false,
        vertexShader: `
          varying vec3 vDir;
          varying vec3 vWorldNormal;
          void main() {
            vDir = normalize(position);
            vWorldNormal = normalize(mat3(modelMatrix) * normal);
            gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
          }
        `,
        fragmentShader: `
          precision highp float;
          uniform float uTime;
          uniform float uStress;
          uniform vec3 uSunDir;
          varying vec3 vDir;
          varying vec3 vWorldNormal;
          float hash3(vec3 p) { return fract(sin(p.x*127.1 + p.y*311.7 + p.z*74.7) * 43758.5453); }
          float noise3(vec3 p) {
            vec3 i = floor(p), f = fract(p);
            vec3 u = f*f*(3.0-2.0*f);
            float a = mix(mix(hash3(i), hash3(i+vec3(1,0,0)), u.x), mix(hash3(i+vec3(0,1,0)), hash3(i+vec3(1,1,0)), u.x), u.y);
            float b = mix(mix(hash3(i+vec3(0,0,1)), hash3(i+vec3(1,0,1)), u.x), mix(hash3(i+vec3(0,1,1)), hash3(i+vec3(1,1,1)), u.x), u.y);
            return mix(a, b, u.z);
          }
          void main() {
            vec3 p = vDir * 3.8 + vec3(uTime * 0.014, 0.0, -uTime * 0.008);
            float n = noise3(p) * 0.55 + noise3(p * 2.15 + 4.2) * 0.30 + noise3(p * 4.4 - 2.1) * 0.15;
            float wisp = smoothstep(0.62, 0.84, n);
            float lit = smoothstep(-0.25, 0.55, dot(normalize(vWorldNormal), normalize(uSunDir)));
            float droughtFade = max(0.04, 1.0 - uStress * 0.90);
            vec3 col = mix(vec3(0.32, 0.42, 0.56), vec3(0.84, 0.90, 0.96), lit);
            gl_FragColor = vec4(col, wisp * 0.15 * droughtFade * (0.32 + 0.68 * lit));
          }
        `
      });
      const cloudGeo = new THREE.SphereGeometry(baseRadius * 1.028, 64, 48);
      this._disposables.push(cloudGeo, cloudMat);
      const cloudMesh = new THREE.Mesh(cloudGeo, cloudMat);
      root.add(cloudMesh);

      // Sun-weighted Rayleigh atmospheric limb halo
      const atmoUniforms = { uStress: { value: this.effectiveStress }, uAlert: { value: 0 }, uSunDir: { value: this.SUN_DIR.clone() } };
      const atmoMat = new THREE.ShaderMaterial({
        uniforms: atmoUniforms,
        transparent: true,
        blending: THREE.AdditiveBlending,
        side: THREE.BackSide,
        depthWrite: false,
        vertexShader: `
          varying vec3 vNormalW;
          varying vec3 vViewDirW;
          void main() {
            vec4 wp = modelMatrix * vec4(position, 1.0);
            vNormalW = normalize(mat3(modelMatrix) * normal);
            vViewDirW = normalize(cameraPosition - wp.xyz);
            gl_Position = projectionMatrix * viewMatrix * wp;
          }
        `,
        fragmentShader: `
          uniform float uStress;
          uniform float uAlert;
          uniform vec3 uSunDir;
          varying vec3 vNormalW;
          varying vec3 vViewDirW;
          void main() {
            float rim = pow(clamp(0.62 + dot(normalize(vNormalW), normalize(vViewDirW)), 0.0, 1.0), 4.2);
            float sunSide = smoothstep(-0.35, 0.65, dot(normalize(vNormalW), normalize(uSunDir)));
            vec3 healthy = vec3(0.28, 0.56, 0.92);
            vec3 drought = vec3(0.76, 0.48, 0.24);
            vec3 alert = vec3(0.88, 0.30, 0.28);
            vec3 col = mix(healthy, drought, uStress);
            col = mix(col, alert, uAlert * 0.65);
            gl_FragColor = vec4(col, rim * (0.14 + 0.46 * sunSide));
          }
        `
      });
      const atmoGeo = new THREE.SphereGeometry(baseRadius * 1.072, 64, 48);
      this._disposables.push(atmoGeo, atmoMat);
      root.add(new THREE.Mesh(atmoGeo, atmoMat));

      // Custom GLSL Shader Data Points + Subtle Surface Anchor Spires on Dry Landmasses
      const rand = makeSeededRand(stableHash(tenant.id) + 0.17);
      const ptPositions = [];
      const ptColors = [];
      const ptSizes = [];
      const ptPhases = [];
      const ptDirs = [];
      const spirePos = [];
      const spireCol = [];
      const peopleRecords = [];

      for (const ctry of allCountries) {
        const s = ctry.stream;
        const anchor = ctry.landSamples.length > 0 ? ctry.landSamples[0] : { dir: ctry.dir, radius: baseRadius * 1.015 };
        const landDir = anchor.dir.clone();
        ctry.landDir = landDir;
        this.countryMetaByStreamId.set(s.id, {
          tenantId: tenant.id,
          planetRoot: root,
          dir: landDir,
          baseRadius,
          surfaceR: anchor.radius
        });

        if (s.status === 'hot' || s.status === 'active') {
          const spireH = s.status === 'hot' ? 0.55 + Math.min(1.1, s.epm * 0.03) : 0.32;
          const baseP = landDir.clone().multiplyScalar(anchor.radius + 0.02);
          const tipP = landDir.clone().multiplyScalar(anchor.radius + spireH);
          spirePos.push(baseP.x, baseP.y, baseP.z, tipP.x, tipP.y, tipP.z);
          const sc = new THREE.Color(s.status === 'hot' ? 0x5ea2ff : 0x3bbf8e);
          spireCol.push(sc.r * 0.4, sc.g * 0.4, sc.b * 0.4, sc.r, sc.g, sc.b);
        }

        const tang = new THREE.Vector3(0, 1, 0).cross(landDir);
        if (tang.lengthSq() < 0.01) tang.set(1, 0, 0);
        tang.normalize();
        const bitang = landDir.clone().cross(tang).normalize();

        const count = Math.min(64, Math.max(10, Math.round(8 + Math.log10(1 + s.events) * 14)));
        for (let k = 0; k < count; k++) {
          let pDir;
          let lift;
          if (ctry.landSamples.length > 0) {
            const samp = ctry.landSamples[k % ctry.landSamples.length];
            pDir = samp.dir
              .clone()
              .addScaledVector(tang, (rand() - 0.5) * 0.022)
              .addScaledVector(bitang, (rand() - 0.5) * 0.022)
              .normalize();
            lift = samp.radius + 0.07 + rand() * 0.09;
          } else {
            const a = rand() * Math.PI * 2;
            const rs = Math.sqrt(rand()) * 0.08;
            pDir = landDir.clone().addScaledVector(tang, Math.cos(a) * rs).addScaledVector(bitang, Math.sin(a) * rs).normalize();
            lift = baseRadius * 1.022;
          }
          ptPositions.push(pDir.x * lift, pDir.y * lift, pDir.z * lift);
          ptDirs.push(pDir.x, pDir.y, pDir.z);
          const bucket = rand();
          const col = new THREE.Color();
          if (bucket < 0.36) col.setHex(0x6ba6f5);
          else if (bucket < 0.66) col.setHex(0xe5b869);
          else if (bucket < 0.88) col.setHex(0x38ba8b);
          else col.setHex(0xe06666);
          ptColors.push(col.r, col.g, col.b);
          ptSizes.push((s.status === 'hot' ? 2.4 : s.status === 'active' ? 1.85 : 1.3) * (0.75 + rand() * 0.45));
          ptPhases.push(rand() * 6.283);
        }

        const nAgents = Math.min(6, s.activeAgents);
        for (let a = 0; a < nAgents; a++) {
          let pDir;
          let rSurface;
          if (ctry.landSamples.length > 0) {
            const samp = ctry.landSamples[(a * 4) % ctry.landSamples.length];
            pDir = samp.dir.clone();
            rSurface = samp.radius;
          } else {
            const ang = (a / Math.max(1, nAgents)) * Math.PI * 2;
            const spread = nAgents === 1 ? 0 : 0.05;
            pDir = landDir.clone().addScaledVector(tang, Math.cos(ang) * spread).addScaledVector(bitang, Math.sin(ang) * spread).normalize();
            rSurface = baseRadius * 1.015;
          }
          const agentColor = a % 3 === 0 ? 0xe8edf5 : a % 3 === 1 ? 0x6ea4e8 : 0xdfb164;
          peopleRecords.push({ dir: pDir, radius: rSurface, color: new THREE.Color(agentColor) });
        }
      }

      if (spirePos.length > 0) {
        const spGeo = new THREE.BufferGeometry();
        spGeo.setAttribute('position', new THREE.Float32BufferAttribute(spirePos, 3));
        spGeo.setAttribute('color', new THREE.Float32BufferAttribute(spireCol, 3));
        const spMat = new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.72 });
        this._disposables.push(spGeo, spMat);
        root.add(new THREE.LineSegments(spGeo, spMat));
      }

      const shaderPtsGeo = new THREE.BufferGeometry();
      shaderPtsGeo.setAttribute('position', new THREE.Float32BufferAttribute(ptPositions, 3));
      shaderPtsGeo.setAttribute('aColor', new THREE.Float32BufferAttribute(ptColors, 3));
      shaderPtsGeo.setAttribute('aSize', new THREE.Float32BufferAttribute(ptSizes, 1));
      shaderPtsGeo.setAttribute('aPhase', new THREE.Float32BufferAttribute(ptPhases, 1));
      shaderPtsGeo.setAttribute('aDir', new THREE.Float32BufferAttribute(ptDirs, 3));
      const shaderPtsUniforms = {
        uTime: { value: 0 },
        uPixelRatio: { value: Math.min(window.devicePixelRatio || 1, 2) },
        uQuakeDir: { value: new THREE.Vector3(0, 1, 0) },
        uQuakeAmp: { value: 0 }
      };
      const shaderPtsMat = new THREE.ShaderMaterial({
        uniforms: shaderPtsUniforms,
        transparent: true,
        depthWrite: false,
        vertexShader: `
          attribute vec3 aColor;
          attribute float aSize;
          attribute float aPhase;
          attribute vec3 aDir;
          uniform float uTime;
          uniform float uPixelRatio;
          uniform vec3 uQuakeDir;
          uniform float uQuakeAmp;
          varying vec3 vColor;
          varying float vAlpha;
          void main() {
            float pulse = 0.78 + 0.22 * sin(uTime * 2.4 + aPhase);
            vColor = aColor;
            vAlpha = 0.72 + 0.26 * pulse;
            vec3 pos = position;
            float q = smoothstep(0.80, 0.99, dot(normalize(aDir), normalize(uQuakeDir))) * uQuakeAmp;
            if (q > 0.01) {
              pos += normalize(aDir) * (0.28 * q * abs(sin(uTime * 22.0 + aPhase)));
              vColor = mix(vColor, vec3(0.95, 0.34, 0.32), q);
            }
            vec4 mv = modelViewMatrix * vec4(pos, 1.0);
            gl_PointSize = clamp(aSize * (0.9 + 0.16 * pulse) * uPixelRatio * (58.0 / max(12.0, -mv.z)), 2.0, 7.2);
            gl_Position = projectionMatrix * mv;
          }
        `,
        fragmentShader: `
          varying vec3 vColor;
          varying float vAlpha;
          void main() {
            float d = length(gl_PointCoord - vec2(0.5));
            if (d > 0.5) discard;
            float core = smoothstep(0.28, 0.08, d);
            float halo = smoothstep(0.50, 0.16, d) * 0.55;
            vec3 finalCol = mix(vColor, vec3(1.0, 0.98, 0.94), core * 0.45);
            gl_FragColor = vec4(finalCol, clamp(core + halo, 0.0, 1.0) * vAlpha);
          }
        `
      });
      this._disposables.push(shaderPtsGeo, shaderPtsMat);
      root.add(new THREE.Points(shaderPtsGeo, shaderPtsMat));

      if (peopleRecords.length > 0) {
        const personMat = new THREE.MeshPhysicalMaterial({
          color: 0xffffff,
          roughness: 0.24,
          metalness: 0.42,
          clearcoat: 0.85,
          clearcoatRoughness: 0.16
        });
        const peopleInstanced = new THREE.InstancedMesh(this._personGeo, personMat, peopleRecords.length);
        const ringGeo = new THREE.RingGeometry(0.19, 0.24, 24);
        ringGeo.rotateX(-Math.PI / 2);
        const ringMat = new THREE.MeshBasicMaterial({ color: 0x7ab2f5, side: THREE.DoubleSide, transparent: true, opacity: 0.55 });
        const baseRings = new THREE.InstancedMesh(ringGeo, ringMat, peopleRecords.length);
        this._disposables.push(personMat, ringGeo, ringMat);

        const upVec = new THREE.Vector3(0, 1, 0);
        const dummy = new THREE.Object3D();
        peopleRecords.forEach((rec, idx) => {
          dummy.position.copy(rec.dir).multiplyScalar(rec.radius + 0.01);
          dummy.quaternion.setFromUnitVectors(upVec, rec.dir);
          dummy.scale.setScalar(1.08);
          dummy.updateMatrix();
          peopleInstanced.setMatrixAt(idx, dummy.matrix);
          peopleInstanced.setColorAt(idx, rec.color);

          dummy.position.copy(rec.dir).multiplyScalar(rec.radius + 0.03);
          dummy.updateMatrix();
          baseRings.setMatrixAt(idx, dummy.matrix);
        });
        peopleInstanced.instanceMatrix.needsUpdate = true;
        if (peopleInstanced.instanceColor) peopleInstanced.instanceColor.needsUpdate = true;
        baseRings.instanceMatrix.needsUpdate = true;
        root.add(peopleInstanced, baseRings);
      }

      // Consumer Satellites
      const consumerCount = Math.min(10, Math.max(2, Math.round(serverClients * (tenant.streams.length / Math.max(1, dataset.allStreams.length))) + 1));
      const satellites = [];
      const satOrbitGroup = new THREE.Group();
      root.add(satOrbitGroup);
      const hotCountries = allCountries.filter((c) => c.stream.status === 'hot' || c.stream.status === 'active');

      for (let sIdx = 0; sIdx < consumerCount; sIdx++) {
        const orbitR = baseRadius * (1.32 + (sIdx % 3) * 0.13);
        const incX = (sIdx % 4) * 0.34 - 0.48;
        const incZ = ((sIdx + 1) % 3) * 0.38 - 0.36;
        const accent = sIdx % 2 === 0 ? 0x6ea8f0 : 0x38ba8b;
        const ringPts = [];
        for (let k = 0; k <= 96; k++) {
          const th = (k / 96) * Math.PI * 2;
          ringPts.push(new THREE.Vector3(Math.cos(th) * orbitR, 0, Math.sin(th) * orbitR));
        }
        const ringGeo = new THREE.BufferGeometry().setFromPoints(ringPts);
        const ringMat = new THREE.LineBasicMaterial({ color: accent, transparent: true, opacity: 0.12 });
        this._disposables.push(ringGeo, ringMat);
        const orbitPlane = new THREE.Group();
        orbitPlane.rotation.set(incX, sIdx * 0.72, incZ);
        orbitPlane.add(new THREE.Line(ringGeo, ringMat));

        const satMesh = this._buildAerospaceSatellite(accent);
        orbitPlane.add(satMesh);
        satOrbitGroup.add(orbitPlane);

        const targetCtry = hotCountries[sIdx % Math.max(1, hotCountries.length)] || allCountries[0];
        const beamGeo = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3()]);
        const beamMat = new THREE.LineBasicMaterial({ color: accent, transparent: true, opacity: 0.24 });
        this._disposables.push(beamGeo, beamMat);
        const beamLine = new THREE.Line(beamGeo, beamMat);
        root.add(beamLine);

        satellites.push({
          mesh: satMesh,
          orbitPlane,
          orbitR,
          angle: (sIdx / Math.max(1, consumerCount)) * Math.PI * 2,
          speed: 0.14 + (sIdx % 3) * 0.045,
          targetDir: (targetCtry.landDir || targetCtry.dir).clone(),
          beamLine
        });
      }

      this.planetSystems.push({
        tenant,
        consumerCount,
        root,
        baseRadius,
        healthySeaNorm,
        droughtSeaNorm,
        planetMesh,
        planetUniforms,
        cloudMesh,
        cloudUniforms,
        atmoUniforms,
        shaderPtsUniforms,
        satellites,
        allCountries
      });
    });
  }

  _buildNeuralScene(dataset) {
    const { THREE } = this.T;
    const rand = makeSeededRand(0.8842);

    const floorRings = new THREE.Group();
    floorRings.position.y = -24;
    for (const r of [12, 24, 36]) {
      const pts = [];
      for (let k = 0; k <= 96; k++) {
        const a = (k / 96) * Math.PI * 2;
        pts.push(new THREE.Vector3(Math.cos(a) * r, 0, Math.sin(a) * r));
      }
      const g = new THREE.BufferGeometry().setFromPoints(pts);
      const m = new THREE.LineBasicMaterial({ color: 0x3b5270, transparent: true, opacity: 0.16 });
      this._disposables.push(g, m);
      floorRings.add(new THREE.Line(g, m));
    }
    this.neuralSceneGroup.add(floorRings);

    const coreGroup = new THREE.Group();
    const coreSphere = new THREE.Mesh(
      new THREE.SphereGeometry(2.1, 32, 24),
      new THREE.MeshPhysicalMaterial({ color: 0x3a6cb0, metalness: 0.35, roughness: 0.12, clearcoat: 1.0, clearcoatRoughness: 0.08 })
    );
    const gyro1 = new THREE.Mesh(
      new THREE.TorusGeometry(3.0, 0.06, 12, 64),
      new THREE.MeshStandardMaterial({ color: 0x94b8db, metalness: 0.85, roughness: 0.22 })
    );
    const gyro2 = gyro1.clone();
    gyro2.rotation.x = Math.PI / 2.4;
    gyro2.rotation.y = Math.PI / 4;
    coreGroup.add(coreSphere, gyro1, gyro2);
    this.neuralSceneGroup.add(coreGroup);
    this.neuralSceneGroup.userData.core = coreGroup;

    const catHubs = new Map();
    const hubRingGeo = new THREE.TorusGeometry(1.75, 0.045, 10, 48);
    this._disposables.push(hubRingGeo);

    dataset.groups.forEach((grp, idx) => {
      const dir = this._fibonacciSphereDir(idx, Math.max(1, dataset.groups.length), 0.42);
      const pos = dir.multiplyScalar(17.5 + (idx % 2) * 4.5);
      catHubs.set(grp.id, pos);
      const hub = new THREE.Mesh(
        new THREE.SphereGeometry(1.18, 24, 18),
        new THREE.MeshPhysicalMaterial({
          color: new THREE.Color().setHSL(grp.hue / 360, 0.36, 0.44),
          metalness: 0.52,
          roughness: 0.18,
          clearcoat: 0.9
        })
      );
      hub.position.copy(pos);
      const hRing = new THREE.Mesh(hubRingGeo, new THREE.MeshStandardMaterial({ color: 0x94a3b8, metalness: 0.8, roughness: 0.25 }));
      hRing.position.copy(pos);
      hRing.lookAt(0, 0, 0);
      this.neuralSceneGroup.add(hub, hRing);

      const mid = pos.clone().multiplyScalar(0.5).add(new THREE.Vector3(0, 3.2, 0));
      const curve = new THREE.QuadraticBezierCurve3(new THREE.Vector3(0, 0, 0), mid, pos);
      const cGeo = new THREE.BufferGeometry().setFromPoints(curve.getPoints(28));
      const cMat = new THREE.LineBasicMaterial({ color: 0x4e7ab0, transparent: true, opacity: 0.34 });
      this._disposables.push(cGeo, cMat);
      this.neuralSceneGroup.add(new THREE.Line(cGeo, cMat));
      this.neuralPackets.push({ curve, t: rand(), speed: 0.22, color: new THREE.Color(0x8ec0f8) });
    });

    const allNodePositions = [];
    const curveEdgePos = [];
    const curveEdgeCol = [];
    const sphereGeo = new THREE.SphereGeometry(1, 24, 18);
    this._disposables.push(sphereGeo);

    dataset.allStreams.forEach((s, idx) => {
      const hub = catHubs.get(s.groupId) || new THREE.Vector3(0, 0, 0);
      const localDir = this._fibonacciSphereDir(idx, 16, idx * 0.72);
      const dist = s.status === 'hot' ? 4.4 + rand() * 3.0 : 7.0 + rand() * 6.5;
      const pos = hub.clone().addScaledVector(localDir, dist);
      this.neuralNodePosByStreamId.set(s.id, pos);
      allNodePositions.push({ pos, stream: s });

      const hex = s.status === 'hot' ? 0x26a67b : s.status === 'active' ? 0x4b87d6 : s.status === 'idle' ? 0xc88d3c : 0x3b485b;
      const col = new THREE.Color(hex);
      const mat = new THREE.MeshPhysicalMaterial({
        color: col,
        emissive: col,
        emissiveIntensity: s.status === 'hot' ? 0.14 : 0.03,
        roughness: 0.16,
        metalness: 0.28,
        clearcoat: 1.0,
        clearcoatRoughness: 0.12
      });
      this._disposables.push(mat);
      const r = s.status === 'hot' ? 1.06 : s.status === 'active' ? 0.74 : 0.48;
      const orb = new THREE.Mesh(sphereGeo, mat);
      orb.position.copy(pos);
      orb.scale.setScalar(r);
      orb.userData = { kind: 'neural-stream', streamId: s.id };
      this.neuralSceneGroup.add(orb);
      this.neuralOrbMeshes.push(orb);
      this.neuralOrbByStreamId.set(s.id, {
        orb,
        mat,
        currentScale: r,
        targetScale: r,
        baseEmissive: s.status === 'hot' ? 0.14 : 0.03,
        pulseAmp: 0
      });

      const mid = pos.clone().lerp(hub, 0.5).addScaledVector(pos.clone().normalize(), 1.4);
      const c = new THREE.QuadraticBezierCurve3(pos, mid, hub);
      const pts = c.getPoints(12);
      for (let k = 0; k < pts.length - 1; k++) {
        curveEdgePos.push(pts[k].x, pts[k].y, pts[k].z, pts[k + 1].x, pts[k + 1].y, pts[k + 1].z);
        curveEdgeCol.push(col.r * 0.42, col.g * 0.42, col.b * 0.42, 0.34, 0.44, 0.56);
      }
      if (s.status === 'hot' || s.status === 'active') {
        const pCount = s.status === 'hot' ? 2 : 1;
        for (let k = 0; k < pCount; k++) {
          this.neuralPackets.push({ curve: c, t: rand(), speed: 0.20 + Math.min(0.6, s.epm / 60), color: new THREE.Color(0xe2eeff) });
        }
      }
    });

    for (let i = 0; i < allNodePositions.length; i++) {
      let links = 0;
      for (let j = i + 1; j < allNodePositions.length && links < 3; j++) {
        const d = allNodePositions[i].pos.distanceTo(allNodePositions[j].pos);
        if (d < 8.4) {
          links++;
          const fade = (1 - d / 8.4) * 0.55;
          curveEdgePos.push(
            allNodePositions[i].pos.x, allNodePositions[i].pos.y, allNodePositions[i].pos.z,
            allNodePositions[j].pos.x, allNodePositions[j].pos.y, allNodePositions[j].pos.z
          );
          curveEdgeCol.push(0.32 * fade, 0.44 * fade, 0.60 * fade, 0.32 * fade, 0.44 * fade, 0.60 * fade);
        }
      }
    }

    const lineGeo = new THREE.BufferGeometry();
    lineGeo.setAttribute('position', new THREE.Float32BufferAttribute(curveEdgePos, 3));
    lineGeo.setAttribute('color', new THREE.Float32BufferAttribute(curveEdgeCol, 3));
    const lineMat = new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.46 });
    this._disposables.push(lineGeo, lineMat);
    this.neuralSceneGroup.add(new THREE.LineSegments(lineGeo, lineMat));

    const pkPos = new Float32Array(Math.max(1, this.neuralPackets.length) * 3);
    const pkCol = new Float32Array(Math.max(1, this.neuralPackets.length) * 3);
    this.neuralPackets.forEach((pk, idx) => {
      pkCol[idx * 3] = pk.color.r;
      pkCol[idx * 3 + 1] = pk.color.g;
      pkCol[idx * 3 + 2] = pk.color.b;
    });
    const pkGeo = new THREE.BufferGeometry();
    pkGeo.setAttribute('position', new THREE.BufferAttribute(pkPos, 3));
    pkGeo.setAttribute('aColor', new THREE.BufferAttribute(pkCol, 3));
    const pkMat = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      vertexShader: `
        attribute vec3 aColor;
        varying vec3 vColor;
        void main() {
          vColor = aColor;
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          gl_PointSize = clamp(240.0 / max(14.0, -mv.z), 3.0, 9.0);
          gl_Position = projectionMatrix * mv;
        }
      `,
      fragmentShader: `
        varying vec3 vColor;
        void main() {
          float d = length(gl_PointCoord - vec2(0.5));
          if (d > 0.5) discard;
          gl_FragColor = vec4(vColor, smoothstep(0.5, 0.08, d) * 0.92);
        }
      `
    });
    this._disposables.push(pkGeo, pkMat);
    const packetPoints = new THREE.Points(pkGeo, pkMat);
    this.neuralSceneGroup.add(packetPoints);
    this.neuralSceneGroup.userData.packetPoints = packetPoints;
  }

  _buildDecksScene(dataset) {
    const { THREE, RoundedBoxGeometry } = this.T;
    const rand = makeSeededRand(0.31415);

    const gridHelper = new THREE.GridHelper(140, 35, 0x1e2b3d, 0x111824);
    gridHelper.position.y = -0.28;
    this.deckSceneGroup.add(gridHelper);

    const nexusPos = new THREE.Vector3(0, 18.5, 0);
    const nexusGroup = new THREE.Group();
    nexusGroup.position.copy(nexusPos);
    nexusGroup.add(
      new THREE.Mesh(
        new THREE.OctahedronGeometry(1.65, 0),
        new THREE.MeshPhysicalMaterial({ color: 0x5c96e0, metalness: 0.65, roughness: 0.16, clearcoat: 1.0 })
      )
    );
    const nRing = new THREE.Mesh(
      new THREE.TorusGeometry(2.6, 0.06, 12, 64),
      new THREE.MeshStandardMaterial({ color: 0x94a8c4, metalness: 0.85, roughness: 0.22 })
    );
    nRing.rotation.x = Math.PI / 2.2;
    nexusGroup.add(nRing);
    this.deckSceneGroup.add(nexusGroup);
    this.deckSceneGroup.userData.nexus = nexusGroup;

    const bodyGeo = new RoundedBoxGeometry(1.46, 1, 1.46, 3, 0.14);
    const capGeo = new RoundedBoxGeometry(1.50, 0.22, 1.50, 2, 0.07);
    const plinthGeo = new RoundedBoxGeometry(1.66, 0.14, 1.66, 2, 0.05);
    const obsidianMat = new THREE.MeshPhysicalMaterial({
      color: 0x182233,
      metalness: 0.58,
      roughness: 0.24,
      clearcoat: 0.85,
      clearcoatRoughness: 0.14
    });
    const plinthMat = new THREE.MeshStandardMaterial({ color: 0x222f42, metalness: 0.65, roughness: 0.35 });
    this._disposables.push(bodyGeo, capGeo, plinthGeo, obsidianMat, plinthMat);

    // Dynamically tile Category bays across Tenant decks cleanly at any scale (1..N tenants)
    const groups = dataset.groups;
    const bayCols = Math.max(1, Math.min(4, Math.ceil(Math.sqrt(groups.length))));
    const bayRows = Math.max(1, Math.ceil(groups.length / bayCols));
    const spacingX = 19.5;
    const spacingZ = 18.5;

    const slabW = bayCols * spacingX + 4;
    const slabD = bayRows * spacingZ + 4;
    const mainSlab = new THREE.Mesh(
      new RoundedBoxGeometry(slabW, 0.56, slabD, 3, 0.18),
      new THREE.MeshPhysicalMaterial({ color: 0x0f1622, metalness: 0.45, roughness: 0.34, clearcoat: 0.5 })
    );
    this.deckSceneGroup.add(mainSlab);
    this.deckSceneGroup.add(
      new THREE.LineSegments(
        new THREE.EdgesGeometry(new THREE.BoxGeometry(slabW + 0.08, 0.58, slabD + 0.08)),
        new THREE.LineBasicMaterial({ color: 0x3b587a, transparent: true, opacity: 0.55 })
      )
    );

    groups.forEach((grp, gIdx) => {
      const colIdx = gIdx % bayCols;
      const rowIdx = Math.floor(gIdx / bayCols);
      const bx = (colIdx - (bayCols - 1) / 2) * spacingX;
      const bz = (rowIdx - (bayRows - 1) / 2) * spacingZ;

      const bayPad = new THREE.Mesh(
        new RoundedBoxGeometry(16.6, 0.32, 15.6, 2, 0.10),
        new THREE.MeshPhysicalMaterial({ color: 0x141d2c, roughness: 0.38, metalness: 0.35, clearcoat: 0.35 })
      );
      bayPad.position.set(bx, 0.42, bz);
      this.deckSceneGroup.add(bayPad);
      const bayEdge = new THREE.LineSegments(
        new THREE.EdgesGeometry(new THREE.BoxGeometry(16.64, 0.34, 15.64)),
        new THREE.LineBasicMaterial({ color: new THREE.Color().setHSL(grp.hue / 360, 0.34, 0.46), transparent: true, opacity: 0.52 })
      );
      bayEdge.position.copy(bayPad.position);
      this.deckSceneGroup.add(bayEdge);

      const bayStreams = [...grp.streams].sort((a, b) => b.epm - a.epm || b.events - a.events);
      const visibleBayStreams = bayStreams.slice(0, 64);
      const sCols = Math.max(2, Math.min(8, Math.ceil(Math.sqrt(visibleBayStreams.length))));
      const sRows = Math.max(1, Math.ceil(visibleBayStreams.length / sCols));
      const stepX = Math.min(3.5, 14.4 / Math.max(1, sCols));
      const stepZ = Math.min(3.5, 13.4 / Math.max(1, sRows));
      const towerScaleXZ = Math.min(1, stepX / 2.2);
      visibleBayStreams.forEach((s, idx) => {
        const cx = (idx % sCols) - (sCols - 1) / 2;
        const cz = Math.floor(idx / sCols) - (sRows - 1) / 2;
        const wx = bx + cx * stepX;
        const wz = bz + cz * stepZ;
        const h = Math.min(8.8, 1.15 + Math.log10(1 + s.events) * 1.42 + s.epm * 0.13);

        const accentHex = s.status === 'hot' ? 0x26a67b : s.status === 'active' ? 0x4b87d6 : s.status === 'idle' ? 0xc88d3c : 0x46556b;
        const accentCol = new THREE.Color(accentHex);

        const plinth = new THREE.Mesh(plinthGeo, plinthMat);
        plinth.scale.set(towerScaleXZ, 1, towerScaleXZ);
        plinth.position.set(wx, 0.65, wz);
        this.deckSceneGroup.add(plinth);

        const monolith = new THREE.Mesh(bodyGeo, obsidianMat);
        monolith.scale.set(towerScaleXZ, h, towerScaleXZ);
        monolith.position.set(wx, 0.72 + h * 0.5, wz);
        monolith.userData = { kind: 'deck-stream', streamId: s.id };
        this.deckSceneGroup.add(monolith);
        this.deckMonolithMeshes.push(monolith);

        const baseEmissive = s.status === 'hot' ? 0.42 : s.status === 'active' ? 0.22 : 0.06;
        const capMat = new THREE.MeshPhysicalMaterial({
          color: accentCol,
          emissive: accentCol,
          emissiveIntensity: baseEmissive,
          roughness: 0.2,
          metalness: 0.3,
          clearcoat: 1.0
        });
        this._disposables.push(capMat);
        const cap = new THREE.Mesh(capGeo, capMat);
        cap.scale.set(towerScaleXZ, 1, towerScaleXZ);
        cap.position.set(wx, 0.72 + h + 0.11, wz);
        cap.userData = { kind: 'deck-stream', streamId: s.id };
        this.deckSceneGroup.add(cap);
        this.deckMonolithMeshes.push(cap);

        this.deckTowerByStreamId.set(s.id, {
          monolith,
          cap,
          capMat,
          wx,
          wz,
          towerScaleXZ,
          currentH: h,
          targetH: h,
          baseEmissive,
          pulseAmp: 0
        });

        if (s.status === 'hot' || s.status === 'active') {
          const edge = new THREE.LineSegments(
            new THREE.EdgesGeometry(new THREE.BoxGeometry(1.48, h, 1.48)),
            new THREE.LineBasicMaterial({ color: accentCol, transparent: true, opacity: s.status === 'hot' ? 0.42 : 0.18 })
          );
          edge.position.copy(monolith.position);
          this.deckSceneGroup.add(edge);
        }

        const topPos = new THREE.Vector3(wx, 0.72 + h + 0.24, wz);
        this.deckPosByStreamId.set(s.id, topPos);

        if (s.status === 'hot' || (s.status === 'active' && idx < 3)) {
          const mid = topPos.clone().lerp(nexusPos, 0.5);
          mid.y += 5.5 + rand() * 3.5;
          const curve = new THREE.QuadraticBezierCurve3(topPos, mid, nexusPos);
          this.deckSceneGroup.add(
            new THREE.Line(
              new THREE.BufferGeometry().setFromPoints(curve.getPoints(28)),
              new THREE.LineBasicMaterial({ color: accentCol, transparent: true, opacity: s.status === 'hot' ? 0.36 : 0.15 })
            )
          );
          this.deckArcPackets.push({ curve, t: rand(), speed: 0.22 + Math.min(0.5, s.epm / 50), color: new THREE.Color(0xdceaff) });
        }
      });
    });

    const dPos = new Float32Array(Math.max(1, this.deckArcPackets.length) * 3);
    const dCol = new Float32Array(Math.max(1, this.deckArcPackets.length) * 3);
    this.deckArcPackets.forEach((pk, idx) => {
      dCol[idx * 3] = pk.color.r;
      dCol[idx * 3 + 1] = pk.color.g;
      dCol[idx * 3 + 2] = pk.color.b;
    });
    const dGeo = new THREE.BufferGeometry();
    dGeo.setAttribute('position', new THREE.BufferAttribute(dPos, 3));
    dGeo.setAttribute('aColor', new THREE.BufferAttribute(dCol, 3));
    const dMat = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      vertexShader: `
        attribute vec3 aColor;
        varying vec3 vColor;
        void main() {
          vColor = aColor;
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          gl_PointSize = clamp(240.0 / max(14.0, -mv.z), 3.0, 8.5);
          gl_Position = projectionMatrix * mv;
        }
      `,
      fragmentShader: `
        varying vec3 vColor;
        void main() {
          float d = length(gl_PointCoord - vec2(0.5));
          if (d > 0.5) discard;
          gl_FragColor = vec4(vColor, smoothstep(0.5, 0.1, d) * 0.92);
        }
      `
    });
    this._disposables.push(dGeo, dMat);
    const dPoints = new THREE.Points(dGeo, dMat);
    this.deckSceneGroup.add(dPoints);
    this.deckSceneGroup.userData.arcPoints = dPoints;
  }

  _bindPointerPicking() {
    const { THREE } = this.T;
    const raycaster = new THREE.Raycaster();
    const pointerNDC = new THREE.Vector2();
    let ptrDown = { x: 0, y: 0 };

    this.renderer.domElement.addEventListener('pointerdown', (e) => {
      ptrDown = { x: e.clientX, y: e.clientY };
    });
    this.renderer.domElement.addEventListener('pointerup', (e) => {
      if (Math.hypot(e.clientX - ptrDown.x, e.clientY - ptrDown.y) > 5) return;
      const rect = this.renderer.domElement.getBoundingClientRect();
      pointerNDC.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
      pointerNDC.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
      raycaster.setFromCamera(pointerNDC, this.camera);

      if (this.mode === 'planets') {
        const hits = raycaster.intersectObjects(this.planetSystems.map((p) => p.planetMesh), false);
        if (hits.length > 0) {
          const hit = hits[0];
          const { allCountries } = hit.object.userData;
          const localPt = hit.object.worldToLocal(hit.point.clone()).normalize();
          let best = allCountries[0];
          let bestDot = -999;
          for (const c of allCountries) {
            const d = localPt.dot(c.landDir || c.dir);
            if (d > bestDot) {
              bestDot = d;
              best = c;
            }
          }
          if (best) this.callbacks.onFocusStream?.(best.stream.id);
        }
      } else if (this.mode === 'neural') {
        const hits = raycaster.intersectObjects(this.neuralOrbMeshes, false);
        if (hits.length > 0) this.callbacks.onFocusStream?.(hits[0].object.userData.streamId);
      } else if (this.mode === 'decks') {
        const hits = raycaster.intersectObjects(this.deckMonolithMeshes, false);
        if (hits.length > 0) this.callbacks.onFocusStream?.(hits[0].object.userData.streamId);
      }
    });
  }

  setMode(mode) {
    if (!['planets', 'neural', 'decks', '2d'].includes(mode)) return;
    this.mode = mode;
    if (this.webglReady) {
      this.planetSceneGroup.visible = mode === 'planets';
      this.neuralSceneGroup.visible = mode === 'neural';
      this.deckSceneGroup.visible = mode === 'decks';
    }
    this._syncLayerVisibility();
    if (this.webglReady && mode !== '2d') {
      if (this.store.focusedRepoId) this._flyToStream(this.store.focusedRepoId);
      else this.flyOverview(true);
    }
  }

  _startCameraFly(endPos, endTarget, animate = true) {
    if (!this.webglReady) return;
    if (!animate) {
      this.camera.position.copy(endPos);
      this.controls.target.copy(endTarget);
      this.controls.update();
      this.camAnim.active = false;
      return;
    }
    this.camAnim.startPos.copy(this.camera.position);
    this.camAnim.endPos.copy(endPos);
    this.camAnim.startTarget.copy(this.controls.target);
    this.camAnim.endTarget.copy(endTarget);
    this.camAnim.t = 0;
    this.camAnim.duration = 0.9;
    this.camAnim.active = true;
  }

  flyOverview(animate = true) {
    if (!this.webglReady) return;
    const { THREE } = this.T;
    for (const ps of this.planetSystems) ps.planetUniforms.uHasFocus.value = 0;
    if (this.mode === 'planets') {
      const dist = this.planetSystems.length <= 1 ? 34 : this.planetSystems.length === 2 ? 56 : 68;
      this._startCameraFly(new THREE.Vector3(0.5, 11.5, dist), new THREE.Vector3(0.5, 0.2, -1.0), animate);
    } else if (this.mode === 'neural') {
      this._startCameraFly(new THREE.Vector3(0, 16, 65), new THREE.Vector3(0, -1, 0), animate);
    } else if (this.mode === 'decks') {
      this._startCameraFly(new THREE.Vector3(8, 33, 52), new THREE.Vector3(0, 2, 0), animate);
    }
  }

  _flyToStream(streamId) {
    if (!this.webglReady) return;
    const { THREE } = this.T;
    if (this.mode === 'planets') {
      const meta = this.countryMetaByStreamId.get(streamId);
      if (!meta) return;
      const planetSys = this.planetSystems.find((p) => p.tenant.id === meta.tenantId);
      if (!planetSys) return;
      for (const ps of this.planetSystems) {
        ps.planetUniforms.uHasFocus.value = ps === planetSys ? 1 : 0;
        if (ps === planetSys) ps.planetUniforms.uFocusDir.value.copy(meta.dir);
      }
      const worldDir = meta.dir.clone().applyQuaternion(planetSys.root.quaternion).normalize();
      const targetPt = planetSys.root.position.clone().addScaledVector(worldDir, meta.baseRadius * 0.94);
      const camPos = planetSys.root.position.clone().addScaledVector(worldDir, meta.baseRadius * 2.28).add(new THREE.Vector3(0, 2.2, 0));
      this._startCameraFly(camPos, targetPt, true);
    } else if (this.mode === 'neural') {
      const p = this.neuralNodePosByStreamId.get(streamId);
      if (!p) return;
      const dir = p.clone().normalize();
      const camPos = p.clone().addScaledVector(dir.lengthSq() > 0.01 ? dir : new THREE.Vector3(0, 0, 1), 12.5).add(new THREE.Vector3(0, 3.0, 0));
      this._startCameraFly(camPos, p, true);
    } else if (this.mode === 'decks') {
      const p = this.deckPosByStreamId.get(streamId);
      if (!p) return;
      this._startCameraFly(p.clone().add(new THREE.Vector3(9, 10, 13)), p.clone().add(new THREE.Vector3(0, -1.5, 0)), true);
    }
  }

  syncTheme() {
    if (!this.webglReady) return;
    const light = document.documentElement.dataset.theme === 'light';
    this.scene.background = new this.T.THREE.Color(light ? 0xe7edf5 : 0x070a10);
    this.scene.fog = new this.T.THREE.FogExp2(light ? 0xe7edf5 : 0x070a10, 0.0011);
    this.skyUniforms.uTopCol.value.setHex(light ? 0xdbe4f0 : 0x05080d);
    this.skyUniforms.uMidCol.value.setHex(light ? 0xeef3f9 : 0x0c1320);
    this.skyUniforms.uBotCol.value.setHex(light ? 0xd6e0ed : 0x06090f);
    this.starMat.opacity = light ? 0.04 : 0.16;
    this.bloomPass.strength = light ? 0.06 : 0.14;
  }

  resize() {
    if (!this.webglReady || !this.mountEl) return;
    const rect = this.mountEl.getBoundingClientRect();
    const w = Math.max(280, Math.floor(rect.width));
    const h = Math.max(180, Math.floor(rect.height));
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);
    this.composer.setSize(w, h);
    this.bloomPass.setSize(w, h);
  }

  _updateProjectedLabels() {
    if (!this.labelLayerEl || !this.webglReady || this.mode === '2d') return;
    const { THREE } = this.T;
    const rect = this.renderer.domElement.getBoundingClientRect();
    const w = rect.width;
    const h = rect.height;
    if (w < 10 || h < 10) return;

    const candidates = [];
    const tmpV = new THREE.Vector3();
    const focusId = this.store.focusedRepoId;

    if (this.mode === 'planets') {
      for (const ps of this.planetSystems) {
        if (!focusId) {
          tmpV.copy(ps.root.position).add(new THREE.Vector3(0, -(ps.baseRadius + 1.9), 0)).project(this.camera);
          if (tmpV.z < 1) {
            candidates.push({
              x: (tmpV.x * 0.5 + 0.5) * w,
              y: (-tmpV.y * 0.5 + 0.5) * h,
              text: `${ps.tenant.name.toUpperCase()} · ${ps.consumerCount} SAT`,
              priority: 180,
              cls: 'lbl-planet'
            });
          }
        }
        for (const c of ps.allCountries) {
          const isFocus = c.stream.id === focusId;
          if (!isFocus && c.stream.status !== 'hot' && ps.allCountries.length > 6) continue;
          const worldDir = (c.landDir || c.dir).clone().applyQuaternion(ps.root.quaternion).normalize();
          const camDir = this.camera.position.clone().sub(ps.root.position).normalize();
          if (!isFocus && worldDir.dot(camDir) < 0.25) continue;
          tmpV.copy(ps.root.position).addScaledVector(worldDir, ps.baseRadius * 1.11).project(this.camera);
          if (tmpV.z < 1) {
            candidates.push({
              x: (tmpV.x * 0.5 + 0.5) * w,
              y: (-tmpV.y * 0.5 + 0.5) * h,
              text: c.stream.epm > 0
                ? `${c.stream.name} · ${c.stream.epm}/m · ${c.stream.activeAgents} ag`
                : `${c.stream.name} · ${c.stream.activeAgents} ag`,
              priority: isFocus ? 200 : c.stream.epm + 1,
              cls: isFocus ? 'lbl-focus' : 'lbl-node'
            });
          }
        }
      }
    } else {
      const posMap = this.mode === 'neural' ? this.neuralNodePosByStreamId : this.deckPosByStreamId;
      for (const s of this._latestDataset?.allStreams || []) {
        const isFocus = s.id === focusId;
        if (!isFocus && s.status !== 'hot' && (this._latestDataset?.allStreams?.length || 0) > 8) continue;
        const p = posMap.get(s.id);
        if (!p) continue;
        tmpV.copy(p).add(new THREE.Vector3(0, 1.8, 0)).project(this.camera);
        if (tmpV.z < 1) {
          candidates.push({
            x: (tmpV.x * 0.5 + 0.5) * w,
            y: (-tmpV.y * 0.5 + 0.5) * h,
            text: `${s.name} · ${s.epm}/m`,
            priority: isFocus ? 200 : s.epm + 1,
            cls: isFocus ? 'lbl-focus' : 'lbl-node'
          });
        }
      }
    }

    candidates.sort((a, b) => b.priority - a.priority);
    const placed = [];
    const html = [];
    for (const c of candidates) {
      if (placed.length >= 8) break;
      if (c.x < 56 || c.x > w - 56 || c.y < 58 || c.y > h - 46) continue;
      const box = { x1: c.x - 80, x2: c.x + 80, y1: c.y - 14, y2: c.y + 14 };
      if (c.priority < 150 && placed.some((b) => box.x1 < b.x2 && box.x2 > b.x1 && box.y1 < b.y2 && box.y2 > b.y1)) continue;
      placed.push(box);
      html.push(`<div class="viz3d-label ${c.cls}" style="left:${c.x.toFixed(1)}px;top:${c.y.toFixed(1)}px">${escapeHtml(c.text)}</div>`);
    }
    this.labelLayerEl.innerHTML = html.join('');
  }

  start() {
    if (this.running || !this.webglReady) return;
    this.running = true;
    const { THREE } = this.T;
    let lastMs = performance.now();
    let fpsFrames = 0;
    let fpsAnchor = lastMs;
    const tmpP = new THREE.Vector3();
    const tmpSatWorld = new THREE.Vector3();

    const tick = (nowMs) => {
      if (!this.running) return;
      this.rafId = requestAnimationFrame(tick);
      if (this.mode === '2d') return;

      const dt = Math.min(0.05, Math.max(0.001, (nowMs - lastMs) / 1000));
      lastMs = nowMs;
      const elapsed = nowMs / 1000;

      if (this.camAnim.active) {
        this.camAnim.t = Math.min(1, this.camAnim.t + dt / this.camAnim.duration);
        const e = 1 - Math.pow(1 - this.camAnim.t, 3);
        this.camera.position.lerpVectors(this.camAnim.startPos, this.camAnim.endPos, e);
        this.controls.target.lerpVectors(this.camAnim.startTarget, this.camAnim.endTarget, e);
        if (this.camAnim.t >= 1) this.camAnim.active = false;
      }
      this.controls.update();
      this.starField.rotation.y += dt * 0.006;

      if (this.planetSceneGroup.visible) {
        this.smoothedStress += (this.effectiveStress - this.smoothedStress) * Math.min(1, dt * 3.5);
        for (const ps of this.planetSystems) {
          const focusedHere = this.store.focusedRepoId && this.countryMetaByStreamId.get(this.store.focusedRepoId)?.tenantId === ps.tenant.id;
          if (!focusedHere) ps.root.rotation.y += dt * 0.036;
          ps.cloudMesh.rotation.y += dt * 0.012;

          const seaNorm = ps.healthySeaNorm + (ps.droughtSeaNorm - ps.healthySeaNorm) * this.smoothedStress;
          ps.planetUniforms.uSeaLevel.value = seaNorm;
          ps.planetUniforms.uStress.value = this.smoothedStress;
          ps.planetUniforms.uTime.value = elapsed;
          ps.cloudUniforms.uTime.value = elapsed;
          ps.cloudUniforms.uStress.value = this.smoothedStress;
          ps.atmoUniforms.uStress.value = this.smoothedStress;
          ps.shaderPtsUniforms.uTime.value = elapsed;

          let quakeAmp = 0;
          if (this.quakeActive && this.quakeActive.tenantId === ps.tenant.id && this.quakeActive.epicenter) {
            const qAge = elapsed - this.quakeActive.startTime;
            if (qAge < this.quakeActive.duration) {
              const attack = Math.min(1, qAge / 0.35);
              const decay = Math.min(1, (this.quakeActive.duration - qAge) / 1.8);
              quakeAmp = attack * decay * (this.quakeActive.magnitude || 1.0);
              ps.planetUniforms.uQuakeDir.value.copy(this.quakeActive.epicenter);
              ps.planetUniforms.uQuakePhase.value = qAge * 0.72;
              ps.shaderPtsUniforms.uQuakeDir.value.copy(this.quakeActive.epicenter);
            } else {
              this.quakeActive = null;
              this.callbacks.onGeophysicsUpdate?.(this.getGeophysicalState());
            }
          }
          ps.planetUniforms.uQuakeAmp.value = quakeAmp;
          ps.shaderPtsUniforms.uQuakeAmp.value = quakeAmp;

          let tsunamiProg = -1;
          if (this.tsunamiActive && this.tsunamiActive.tenantId === ps.tenant.id && this.tsunamiActive.epicenter) {
            const tAge = elapsed - this.tsunamiActive.startTime;
            if (tAge < this.tsunamiActive.duration) {
              tsunamiProg = tAge / this.tsunamiActive.duration;
              ps.planetUniforms.uTsunamiDir.value.copy(this.tsunamiActive.epicenter);
            } else {
              this.tsunamiActive = null;
              this.callbacks.onGeophysicsUpdate?.(this.getGeophysicalState());
            }
          }
          ps.planetUniforms.uTsunamiProg.value = tsunamiProg;
          ps.atmoUniforms.uAlert.value = Math.max(quakeAmp, tsunamiProg >= 0 ? Math.sin(tsunamiProg * Math.PI) : 0);

          for (const sat of ps.satellites) {
            sat.angle += dt * sat.speed;
            sat.mesh.position.set(Math.cos(sat.angle) * sat.orbitR, 0, Math.sin(sat.angle) * sat.orbitR);
            sat.mesh.lookAt(0, 0, 0);
            tmpSatWorld.copy(sat.mesh.position).applyEuler(sat.orbitPlane.rotation);
            const surf = sat.targetDir.clone().multiplyScalar(ps.baseRadius * 1.015);
            const posArr = sat.beamLine.geometry.attributes.position.array;
            posArr[0] = tmpSatWorld.x;
            posArr[1] = tmpSatWorld.y;
            posArr[2] = tmpSatWorld.z;
            posArr[3] = surf.x;
            posArr[4] = surf.y;
            posArr[5] = surf.z;
            sat.beamLine.geometry.attributes.position.needsUpdate = true;
          }
        }

        // Animate live surface arrival beacon rings
        for (let i = this.planetArrivalPulses.length - 1; i >= 0; i--) {
          const p = this.planetArrivalPulses[i];
          const age = elapsed - p.startTime;
          if (age >= p.duration) {
            p.mesh.parent?.remove(p.mesh);
            p.mat.dispose();
            this.planetArrivalPulses.splice(i, 1);
          } else {
            const prog = age / p.duration;
            const scale = 1.0 + prog * 4.5;
            p.mesh.scale.setScalar(scale);
            p.mat.opacity = (1 - prog) * (1 - prog) * 0.92;
          }
        }
      }

      if (this.neuralSceneGroup.visible && this.neuralSceneGroup.userData.core) {
        if (!this.store.focusedRepoId) this.neuralSceneGroup.rotation.y += dt * 0.035;
        this.neuralSceneGroup.userData.core.rotation.y -= dt * 0.42;
        for (const rec of this.neuralOrbByStreamId.values()) {
          rec.pulseAmp = Math.max(0, rec.pulseAmp - dt * 1.4);
          rec.currentScale += (rec.targetScale - rec.currentScale) * Math.min(1, dt * 5.0);
          rec.orb.scale.setScalar(rec.currentScale * (1 + rec.pulseAmp * 0.42));
          rec.mat.emissiveIntensity = rec.baseEmissive + rec.pulseAmp * 0.85;
        }
        const pkPts = this.neuralSceneGroup.userData.packetPoints;
        if (pkPts && this.neuralPackets.length > 0) {
          const arr = pkPts.geometry.attributes.position.array;
          for (let i = 0; i < this.neuralPackets.length; i++) {
            const pk = this.neuralPackets[i];
            pk.t = (pk.t + dt * pk.speed) % 1;
            pk.curve.getPoint(pk.t, tmpP);
            arr[i * 3] = tmpP.x;
            arr[i * 3 + 1] = tmpP.y;
            arr[i * 3 + 2] = tmpP.z;
          }
          pkPts.geometry.attributes.position.needsUpdate = true;
        }
      }

      if (this.deckSceneGroup.visible && this.deckSceneGroup.userData.nexus) {
        this.deckSceneGroup.userData.nexus.rotation.y += dt * 0.55;
        for (const rec of this.deckTowerByStreamId.values()) {
          rec.pulseAmp = Math.max(0, rec.pulseAmp - dt * 1.3);
          if (Math.abs(rec.targetH - rec.currentH) > 0.005) {
            rec.currentH += (rec.targetH - rec.currentH) * Math.min(1, dt * 4.5);
            rec.monolith.scale.set(rec.towerScaleXZ, rec.currentH, rec.towerScaleXZ);
            rec.monolith.position.y = 0.72 + rec.currentH * 0.5;
            rec.cap.position.y = 0.72 + rec.currentH + 0.11;
          }
          rec.capMat.emissiveIntensity = rec.baseEmissive + rec.pulseAmp * 0.95;
        }
        const dPts = this.deckSceneGroup.userData.arcPoints;
        if (dPts && this.deckArcPackets.length > 0) {
          const arr = dPts.geometry.attributes.position.array;
          for (let i = 0; i < this.deckArcPackets.length; i++) {
            const pk = this.deckArcPackets[i];
            pk.t = (pk.t + dt * pk.speed) % 1;
            pk.curve.getPoint(pk.t, tmpP);
            arr[i * 3] = tmpP.x;
            arr[i * 3 + 1] = tmpP.y;
            arr[i * 3 + 2] = tmpP.z;
          }
          dPts.geometry.attributes.position.needsUpdate = true;
        }
      }

      this.composer.render();
      this._updateProjectedLabels();

      fpsFrames++;
      if (nowMs - fpsAnchor >= 500) {
        const fps = Math.min(60, Math.round((fpsFrames * 1000) / (nowMs - fpsAnchor)));
        fpsFrames = 0;
        fpsAnchor = nowMs;
        this.fpsText = `THREE r${THREE.REVISION} · ${fps} fps`;
        this.callbacks.onFpsUpdate?.(this.fpsText, this.getGeophysicalState());
      }
    };
    this.rafId = requestAnimationFrame(tick);
  }

  stop() {
    this.running = false;
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this._ro?.disconnect();
  }

  getStreamVisualMeta(repoId) {
    const entry = this._latestDataset?.allStreams?.find((s) => s.id === repoId);
    if (!entry) return null;
    const ps = this.planetSystems.find((p) => p.tenant.id === entry.tenantId);
    return {
      activeAgents: entry.activeAgents,
      consumers: entry.consumers,
      planetSatellites: ps ? ps.consumerCount : entry.consumers
    };
  }

  getGeophysicalState() {
    return {
      stress: this.effectiveStress,
      waterPct: this.hydrology.waterPct,
      landPct: this.hydrology.landPct,
      level: this.hydrology.level,
      drivers: this.hydrology.drivers,
      quakeActive: this.quakeActive
        ? {
            streamId: this.quakeActive.streamId,
            streamName: this.quakeActive.streamName,
            eventType: this.quakeActive.eventType,
            reason: this.quakeActive.reason,
            magnitude: this.quakeActive.magnitude
          }
        : null,
      tsunamiActive: this.tsunamiActive
        ? {
            streamId: this.tsunamiActive.streamId,
            streamName: this.tsunamiActive.streamName,
            eventType: this.tsunamiActive.eventType,
            reason: this.tsunamiActive.reason,
            intensity: this.tsunamiActive.intensity
          }
        : null
    };
  }

  getState() {
    const geo = this.getGeophysicalState();
    return {
      mode: this.mode,
      webglReady: this.webglReady,
      fallbackMode: this.fallbackMode,
      planetsCount: this.planetSystems.length,
      streamsCount: this._latestDataset?.allStreams?.length || 0,
      focusedRepoId: this.store.focusedRepoId,
      effectiveStress: geo.stress,
      waterPct: geo.waterPct,
      hydrologyLevel: geo.level,
      hydrologyDrivers: geo.drivers,
      quakeActive: geo.quakeActive,
      tsunamiActive: geo.tsunamiActive,
      liveEventPulseCount: this.liveEventPulseCount,
      lastLiveEventSeq: this.lastLiveEventSeq,
      fpsText: this.fpsText
    };
  }
}
