import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { CSS2DRenderer, CSS2DObject } from 'three/addons/renderers/CSS2DRenderer.js';

import { clamp, rssiCss, type Barrier, type FieldDiagnostics, type FieldGrid } from './model';
import type { DeviceNode, Snapshot } from './types';

const HEAT_VERT = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const HEAT_FRAG = /* glsl */ `
  precision highp float;
  varying vec2 vUv;
  uniform sampler2D uField;
  uniform float uTime;
  uniform float uAlpha;
  uniform float uSlice;
  uniform vec2 uPulseOrigin;

  vec3 ramp(float t) {
    vec3 c0 = vec3(0.94, 0.10, 0.26);
    vec3 c1 = vec3(0.96, 0.38, 0.08);
    vec3 c2 = vec3(0.98, 0.68, 0.12);
    vec3 c3 = vec3(0.40, 0.82, 0.32);
    vec3 c4 = vec3(0.10, 0.74, 0.78);
    vec3 c5 = vec3(0.16, 0.50, 0.96);
    if (t < 0.24) return mix(c0, c1, t / 0.24);
    if (t < 0.44) return mix(c1, c2, (t - 0.24) / 0.20);
    if (t < 0.62) return mix(c2, c3, (t - 0.44) / 0.18);
    if (t < 0.80) return mix(c3, c4, (t - 0.62) / 0.18);
    return mix(c4, c5, clamp((t - 0.80) / 0.20, 0.0, 1.0));
  }

  void main() {
    vec2 uv = vec2(vUv.x, 1.0 - vUv.y);
    vec4 f = texture2D(uField, uv);
    if (f.a < 0.02) discard;
    float v = f.r;
    vec3 col = ramp(v);
    float band = abs(fract(v * 16.0) - 0.5);
    float contour = 1.0 - smoothstep(0.0, 0.055, band);
    col = mix(col, vec3(0.92, 0.98, 1.0), contour * 0.34);

    float d = distance(vUv, uPulseOrigin);
    float wave = fract(uTime * 0.13);
    float ring = 1.0 - smoothstep(0.0, 0.045, abs(d - wave * 0.9));
    col += vec3(0.50, 0.92, 1.0) * ring * 0.20;

    float alpha;
    if (uSlice > 0.5) {
      alpha = uAlpha * (0.20 + 0.55 * v) + ring * 0.05;
    } else {
      alpha = uAlpha * (0.80 + 0.16 * sin(v * 3.14159)) + ring * 0.05;
    }
    gl_FragColor = vec4(col, clamp(alpha, 0.0, 1.0));
  }
`;

interface NodeVisual {
  group: THREE.Group;
  ring: THREE.Mesh;
  ringMat: THREE.MeshBasicMaterial;
  stem: THREE.Line;
  stemMat: THREE.LineBasicMaterial;
  bodyMats: THREE.MeshStandardMaterial[];
  halo: THREE.Mesh;
  haloMat: THREE.MeshBasicMaterial;
  label: HTMLDivElement;
  labelObj: CSS2DObject;
  phase: number;
}

interface BarrierVisual {
  mat: THREE.MeshStandardMaterial;
  edgeMat: THREE.LineBasicMaterial;
  phase: number;
}

interface HitVisual {
  mesh: THREE.Mesh;
  mat: THREE.MeshBasicMaterial;
  phase: number;
}

export class SignalScene {
  private canvas: HTMLCanvasElement;
  private renderer: THREE.WebGLRenderer;
  private composer: EffectComposer;
  private labelRenderer: CSS2DRenderer;
  private scene = new THREE.Scene();
  private camera: THREE.PerspectiveCamera;
  private controls: OrbitControls;
  private clock = new THREE.Clock();
  private raf = 0;
  private time = 0;

  private snap: Snapshot | null = null;
  private field: FieldGrid | null = null;
  private diag: FieldDiagnostics | null = null;

  private heatMesh!: THREE.Mesh;
  private heatMat!: THREE.ShaderMaterial;
  private slices: THREE.Mesh[] = [];
  private sliceMats: THREE.ShaderMaterial[] = [];
  private heatTex: THREE.DataTexture | null = null;

  private barrierGroup = new THREE.Group();
  private apMarkerGroup = new THREE.Group();
  private triGroup = new THREE.Group();
  private triDisposables: Array<{ dispose(): void }> = [];
  private apLabels: CSS2DObject[] = [];
  private barrierVisuals: BarrierVisual[] = [];
  private nodeRoot = new THREE.Group();
  private nodeVisuals = new Map<string, NodeVisual>();
  private sourceGroup = new THREE.Group();
  private sourceCore!: THREE.Mesh;
  private sourceRings: THREE.Mesh[] = [];
  private sourcePulse!: THREE.Mesh;
  private sourcePulseMat!: THREE.MeshBasicMaterial;
  private sourceBeam!: THREE.Mesh;
  private sourceLabel!: HTMLDivElement;
  private sourceLabelObj!: CSS2DObject;

  private linkGroup = new THREE.Group();
  private linkCurve: THREE.QuadraticBezierCurve3 | null = null;
  private linkPulses: THREE.Mesh[] = [];
  private hitVisuals: HitVisual[] = [];
  private linkDisposables: (THREE.BufferGeometry | THREE.Material | THREE.Texture)[] = [];

  private labelsRoot: CSS2DObject[] = [];

  // 相机补间
  private camTween: {
    t: number;
    dur: number;
    fromPos: THREE.Vector3;
    toPos: THREE.Vector3;
    fromTarget: THREE.Vector3;
    toTarget: THREE.Vector3;
  } | null = null;

  private resizeObserver: ResizeObserver;

  constructor(canvas: HTMLCanvasElement, private onGroundPick?: (x: number, z: number) => void) {
    this.canvas = canvas;
    this.renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      powerPreference: 'high-performance',
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 0.98;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;

    this.scene.background = new THREE.Color(0x040a12);
    this.scene.fog = new THREE.FogExp2(0x040a12, 0.0095);

    this.camera = new THREE.PerspectiveCamera(42, 1, 0.1, 600);
    this.camera.position.set(16, 15, 20);

    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.07;
    this.controls.minDistance = 3;
    this.controls.maxDistance = 130;
    this.controls.maxPolarAngle = Math.PI * 0.492;
    this.controls.target.set(0, 1.2, 0);
    this.controls.autoRotateSpeed = 0.55;

    // 点击地面（非拖拽旋转）移动本机站位：走位扫描多 WiFi 源，联合推断遮挡结构
    let downX = 0;
    let downY = 0;
    let downAt = 0;
    canvas.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0) return;
      downX = ev.clientX;
      downY = ev.clientY;
      downAt = performance.now();
    });
    canvas.addEventListener('pointerup', (ev) => {
      if (ev.button !== 0 || !this.onGroundPick) return;
      if (Math.hypot(ev.clientX - downX, ev.clientY - downY) > 5) return;
      if (performance.now() - downAt > 450) return;
      const rect = canvas.getBoundingClientRect();
      const ndc = new THREE.Vector2(
        ((ev.clientX - rect.left) / rect.width) * 2 - 1,
        -((ev.clientY - rect.top) / rect.height) * 2 + 1,
      );
      const ray = new THREE.Raycaster();
      ray.setFromCamera(ndc, this.camera);
      const hit = new THREE.Vector3();
      const ground = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
      if (ray.ray.intersectPlane(ground, hit)) {
        const x = clamp(Math.round(hit.x * 10) / 10, -45, 45);
        const z = clamp(Math.round(hit.z * 10) / 10, -45, 45);
        this.onGroundPick(x, z);
      }
    });

    // 后处理：轻微泛光，让信号切片与源点光束有层次
    this.composer = new EffectComposer(this.renderer);
    this.composer.addPass(new RenderPass(this.scene, this.camera));
    const bloom = new UnrealBloomPass(new THREE.Vector2(1, 1), 0.22, 0.45, 0.92);
    this.composer.addPass(bloom);
    this.composer.addPass(new OutputPass());

    // 标签层（CSS2D）
    this.labelRenderer = new CSS2DRenderer();
    this.labelRenderer.domElement.className = 'label-layer';
    const host = canvas.parentElement ?? document.body;
    host.appendChild(this.labelRenderer.domElement);

    this.buildEnvironment();
    this.buildFieldMeshes();
    this.buildSource();
    this.scene.add(
      this.barrierGroup,
      this.apMarkerGroup,
      this.triGroup,
      this.nodeRoot,
      this.linkGroup,
      this.sourceGroup,
    );

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(host);
    window.addEventListener('resize', this.resize);
    this.resize();

    this.animate();
  }

  // -------------------------------------------------------------------------
  // 构建静态环境：没有任何房间/墙体/家具，只有坐标网格与比例尺
  // -------------------------------------------------------------------------

  private buildEnvironment() {
    const ground = new THREE.Mesh(
      new THREE.CircleGeometry(120, 72),
      new THREE.MeshBasicMaterial({ color: 0x050c15 }),
    );
    ground.rotation.x = -Math.PI / 2;
    ground.position.y = -0.05;
    this.scene.add(ground);

    const gridFine = new THREE.GridHelper(120, 120, 0x18344f, 0x0e2135);
    (gridFine.material as THREE.Material).transparent = true;
    (gridFine.material as THREE.Material).opacity = 0.5;
    (gridFine.material as THREE.Material).depthWrite = false;
    gridFine.position.y = 0.002;
    this.scene.add(gridFine);

    const gridBold = new THREE.GridHelper(120, 24, 0x2b587c, 0x17324c);
    (gridBold.material as THREE.Material).transparent = true;
    (gridBold.material as THREE.Material).opacity = 0.5;
    (gridBold.material as THREE.Material).depthWrite = false;
    gridBold.position.y = 0.004;
    this.scene.add(gridBold);

    const polar = new THREE.PolarGridHelper(10, 16, 8, 72, 0x1f4c6b, 0x14314b);
    (polar.material as THREE.Material).transparent = true;
    (polar.material as THREE.Material).opacity = 0.32;
    (polar.material as THREE.Material).depthWrite = false;
    polar.position.y = 0.006;
    this.scene.add(polar);

    // 比例尺与方位（以本机节点原点为参考）
    const compass: [string, number, number][] = [
      ['N', 0, -11.4],
      ['E', 11.4, 0],
      ['S', 0, 11.4],
      ['W', -11.4, 0],
    ];
    for (const [text, x, z] of compass) {
      const el = document.createElement('div');
      el.className = 'tag3d compass-tag';
      el.textContent = text;
      const obj = new CSS2DObject(el);
      obj.position.set(x, 0.1, z);
      this.scene.add(obj);
      this.labelsRoot.push(obj);
    }
    const scaleEl = document.createElement('div');
    scaleEl.className = 'tag3d compass-tag scale-tag';
    scaleEl.textContent = '外圈半径 10 m · 细网格 1 m';
    const scaleObj = new CSS2DObject(scaleEl);
    scaleObj.position.set(0, 0.1, 12.6);
    this.scene.add(scaleObj);
    this.labelsRoot.push(scaleObj);

    const hemi = new THREE.HemisphereLight(0xa9dcff, 0x081421, 0.95);
    this.scene.add(hemi);
    const dir = new THREE.DirectionalLight(0xcfeaff, 1.15);
    dir.position.set(16, 28, 12);
    this.scene.add(dir);
    const fill = new THREE.DirectionalLight(0x4fb8ff, 0.35);
    fill.position.set(-18, 10, -16);
    this.scene.add(fill);
  }

  private makeFieldMaterial(slice: boolean, alpha: number): THREE.ShaderMaterial {
    return new THREE.ShaderMaterial({
      vertexShader: HEAT_VERT,
      fragmentShader: HEAT_FRAG,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      uniforms: {
        uField: { value: null },
        uTime: { value: 0 },
        uAlpha: { value: alpha },
        uSlice: { value: slice ? 1 : 0 },
        uPulseOrigin: { value: new THREE.Vector2(0.5, 0.5) },
      },
    });
  }

  private buildFieldMeshes() {
    this.heatMat = this.makeFieldMaterial(false, 0.92);
    this.heatMesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), this.heatMat);
    this.heatMesh.rotation.x = -Math.PI / 2;
    this.heatMesh.position.y = 0.03;
    this.heatMesh.renderOrder = 2;
    this.scene.add(this.heatMesh);

    const heights = [1.15, 2.05, 2.95];
    const alphas = [0.34, 0.28, 0.22];
    heights.forEach((h, i) => {
      const mat = this.makeFieldMaterial(true, alphas[i]);
      const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), mat);
      mesh.rotation.x = -Math.PI / 2;
      mesh.position.y = h;
      mesh.renderOrder = 3 + i;
      mesh.visible = false;
      this.sliceMats.push(mat);
      this.slices.push(mesh);
      this.scene.add(mesh);
    });
  }

  private buildSource() {
    this.sourceGroup.visible = false;

    this.sourceCore = new THREE.Mesh(
      new THREE.OctahedronGeometry(0.46, 0),
      new THREE.MeshStandardMaterial({
        color: 0xd8fdff,
        emissive: 0x36d9ff,
        emissiveIntensity: 2.2,
        roughness: 0.18,
        metalness: 0.25,
      }),
    );
    this.sourceCore.position.y = 2.3;
    this.sourceGroup.add(this.sourceCore);

    for (const [radius, tube] of [
      [0.86, 0.026],
      [1.22, 0.018],
    ] as [number, number][]) {
      const ring = new THREE.Mesh(
        new THREE.TorusGeometry(radius, tube, 8, 72),
        new THREE.MeshBasicMaterial({
          color: 0x63e8ff,
          transparent: true,
          opacity: 0.75,
          blending: THREE.AdditiveBlending,
          depthWrite: false,
        }),
      );
      ring.position.y = 2.3;
      ring.rotation.x = Math.PI / 2;
      this.sourceRings.push(ring);
      this.sourceGroup.add(ring);
    }

    const beamMat = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
      uniforms: { uTime: { value: 0 } },
      vertexShader: /* glsl */ `
        varying vec2 vUv;
        void main() {
          vUv = uv;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        precision highp float;
        varying vec2 vUv;
        uniform float uTime;
        void main() {
          float fade = pow(1.0 - vUv.y, 1.6);
          float streak = 0.55 + 0.45 * sin(vUv.y * 28.0 - uTime * 3.0);
          gl_FragColor = vec4(0.30, 0.88, 1.0, (0.10 + 0.30 * fade) * streak);
        }
      `,
    });
    this.sourceBeam = new THREE.Mesh(
      new THREE.CylinderGeometry(0.50, 0.16, 2.25, 24, 1, true),
      beamMat,
    );
    this.sourceBeam.position.y = 1.13;
    this.sourceGroup.add(this.sourceBeam);

    const floorRing = new THREE.Mesh(
      new THREE.RingGeometry(0.62, 0.78, 64),
      new THREE.MeshBasicMaterial({
        color: 0x63e8ff,
        transparent: true,
        opacity: 0.7,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        side: THREE.DoubleSide,
      }),
    );
    floorRing.rotation.x = -Math.PI / 2;
    floorRing.position.y = 0.04;
    this.sourceGroup.add(floorRing);

    this.sourcePulseMat = new THREE.MeshBasicMaterial({
      color: 0x63e8ff,
      transparent: true,
      opacity: 0.5,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    this.sourcePulse = new THREE.Mesh(new THREE.RingGeometry(0.42, 0.5, 64), this.sourcePulseMat);
    this.sourcePulse.rotation.x = -Math.PI / 2;
    this.sourcePulse.position.y = 0.045;
    this.sourceGroup.add(this.sourcePulse);

    this.sourceLabel = document.createElement('div');
    this.sourceLabel.className = 'tag3d source-tag';
    this.sourceLabelObj = new CSS2DObject(this.sourceLabel);
    this.sourceLabelObj.position.set(0, 3.45, 0);
    this.sourceGroup.add(this.sourceLabelObj);
  }

  // -------------------------------------------------------------------------
  // 数据入口
  // -------------------------------------------------------------------------

  setData(snap: Snapshot, field: FieldGrid, diag: FieldDiagnostics) {
    this.snap = snap;
    this.field = field;
    this.diag = diag;
    this.applyField(snap, field);
    this.applySource(snap, field);
    this.applyApMarkers(snap, field);
    this.applyNodes(snap, diag);
    this.applyBarriers(snap, field);
    this.applyTriangulation(snap, field);
    this.applyLink(snap, diag);
    this.applyOverlays(snap);
  }

  private applyField(snap: Snapshot, field: FieldGrid) {
    const n = field.n;
    const hasField = field.mode !== 'none' && field.validCount > 0;
    this.heatMesh.visible = hasField && snap.overlays.floorHeat;
    this.slices.forEach((s) => (s.visible = hasField && snap.overlays.fieldSlices));

    if (this.heatTex) this.heatTex.dispose();
    const tex = new THREE.DataTexture(field.tex, n, n, THREE.RGBAFormat, THREE.UnsignedByteType);
    tex.flipY = false;
    tex.magFilter = THREE.LinearFilter;
    tex.minFilter = THREE.LinearFilter;
    tex.wrapS = THREE.ClampToEdgeWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.colorSpace = THREE.NoColorSpace;
    tex.needsUpdate = true;
    this.heatTex = tex;

    const sx = 2 * field.halfX;
    const sz = 2 * field.halfZ;
    const mats = [this.heatMat, ...this.sliceMats];
    let px = 0.5;
    let py = 0.5;
    if (field.source) {
      px = clamp((field.source.x - (field.cx - field.halfX)) / sx, 0, 1);
      const fz = clamp((field.source.z - (field.cz - field.halfZ)) / sz, 0, 1);
      py = 1 - fz;
    }
    for (const mat of mats) {
      mat.uniforms.uField.value = tex;
      mat.uniforms.uPulseOrigin.value.set(px, py);
    }
    for (const mesh of [this.heatMesh, ...this.slices]) {
      mesh.position.x = field.cx;
      mesh.position.z = field.cz;
      mesh.scale.set(sx, sz, 1);
    }
  }

  /** 自动定位出的全部 WiFi 信号源：3D 菱形信标 + 落地环 + 自动位置标签 */
  private applyApMarkers(snap: Snapshot, field: FieldGrid) {
    void snap;
    // 关键：CSS2DObject 的 DOM 节点不会随 Group.clear() 自动移除，必须先显式注销，否则每次刷新都会留下重复标签
    for (const label of this.apLabels) {
      label.removeFromParent(); // 触发 removed 事件并由 CSS2DObject 自行移除 DOM
      label.element.remove();
    }
    this.apLabels = [];
    for (const child of [...this.apMarkerGroup.children]) {
      const ds = child.userData.disposables as (THREE.BufferGeometry | THREE.Material)[] | undefined;
      if (ds) ds.forEach((d) => d.dispose());
    }
    this.apMarkerGroup.clear();
    if (field.mode === 'none' || !field.apLocations.length) return;
    let labelsShown = 0;
    for (const loc of field.apLocations) {
      // 当前选中的 WiFi 源由主源点大标记显示，避免重叠（同一 SSID 下任一 BSSID 被选中都算）
      if (field.source && field.bssid !== null && loc.bssids.includes(field.bssid)) continue;
      const g = new THREE.Group();
      const col = new THREE.Color(rssiCss(loc.dbm));
      const mat = new THREE.MeshStandardMaterial({
        color: col,
        emissive: col,
        emissiveIntensity: 0.8,
        roughness: 0.3,
        metalness: 0.1,
        transparent: true,
        opacity: 0.95,
      });
      const geo = new THREE.OctahedronGeometry(loc.estimated ? 0.27 : 0.36, 0);
      const mesh = new THREE.Mesh(geo, mat);
      mesh.position.y = 2.45;
      g.add(mesh);

      const beamGeo = new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(0, 0.04, 0),
        new THREE.Vector3(0, 2.45, 0),
      ]);
      const beamMat = new THREE.LineBasicMaterial({ color: col, transparent: true, opacity: 0.55 });
      g.add(new THREE.Line(beamGeo, beamMat));

      const ringGeo = new THREE.RingGeometry(0.32, 0.42, 28);
      const ringMat = new THREE.MeshBasicMaterial({
        color: col,
        transparent: true,
        opacity: 0.5,
        side: THREE.DoubleSide,
        depthWrite: false,
      });
      const ring = new THREE.Mesh(ringGeo, ringMat);
      ring.rotation.x = -Math.PI / 2;
      ring.position.y = 0.04;
      g.add(ring);

      // 每个探测到的 WiFi 源都画出径向场等强圈（−45 / −60 / −75 dBm 估计距离）
      const rangeDisposables: (THREE.BufferGeometry | THREE.Material)[] = [];
      for (const th of [-45, -60, -75]) {
        const r = clamp(Math.pow(10, (-30 - th) / 30), 1.2, 30);
        const rGeo = new THREE.RingGeometry(Math.max(0.2, r - 0.05), r + 0.05, 64);
        const rMat = new THREE.MeshBasicMaterial({
          color: col,
          transparent: true,
          opacity: 0.16,
          side: THREE.DoubleSide,
          depthWrite: false,
        });
        const rMesh = new THREE.Mesh(rGeo, rMat);
        rMesh.rotation.x = -Math.PI / 2;
        rMesh.position.y = 0.025;
        g.add(rMesh);
        rangeDisposables.push(rGeo, rMat);
      }

      const el = document.createElement('div');
      el.className = `tag3d ap-tag${loc.estimated ? ' est' : ''}`;
      const methodTxt =
        loc.method === 'trilateration'
          ? '三边定位'
          : loc.method === 'two-station'
            ? '双站交会'
            : loc.method === 'weighted'
              ? '加权估算'
              : '自动测距定向';
      el.innerHTML =
        `<div class="tag-kicker">自动定位 · ${methodTxt}</div>` +
        `<div class="tag-title">${escapeHtml(loc.ssid)}</div>` +
        `<div class="tag-sub">X ${Math.round(loc.x * 100)} · Z ${Math.round(loc.z * 100)} cm · ${Math.round(loc.dbm)} dBm</div>`;
      const label = new CSS2DObject(el);
      label.position.set(0, 3.05, 0);
      if (labelsShown < 3) {
        g.add(label);
        this.apLabels.push(label);
        labelsShown++;
      }
      g.position.set(loc.x, 0, loc.z);
      g.userData.disposables = [geo, mat, beamGeo, beamMat, ringGeo, ringMat, ...rangeDisposables];
      this.apMarkerGroup.add(g);
    }
  }

  private applySource(snap: Snapshot, field: FieldGrid) {
    void snap;
    const src = field.source;
    if (!src || field.mode === 'none') {
      this.sourceGroup.visible = false;
      return;
    }
    this.sourceGroup.visible = true;
    this.sourceGroup.position.set(src.x, 0, src.z);
    const target = snap.networks.find((nw) => nw.bssid === snap.selectedBssid);
    const name = target ? target.ssid : snap.singleNode ? '锁定的 WiFi 节点' : '估算信号源';
    const dbmTxt = `${src.dbm.toFixed(0)} dBm`;
    const modeTxt = field.mode === 'radial' ? '自动定位 · 单站测距定向' : '自动定位 · 采样反推';
    this.sourceLabel.innerHTML = `<div class="tag-kicker">${modeTxt}</div><div class="tag-title">${escapeHtml(
      name,
    )}</div><div class="tag-sub">${dbmTxt} · 非预设位置</div>`;
  }

  private applyNodes(snap: Snapshot, diag: FieldDiagnostics) {
    const seen = new Set<string>();
    for (const node of snap.nodes) {
      seen.add(node.id);
      let visual = this.nodeVisuals.get(node.id);
      if (!visual) {
        visual = this.createNodeVisual(node);
        this.nodeVisuals.set(node.id, visual);
        this.nodeRoot.add(visual.group);
      }
      this.updateNodeVisual(visual, node, node.id === diag.node.id);
    }
    for (const [id, visual] of [...this.nodeVisuals]) {
      if (!seen.has(id)) {
        this.nodeRoot.remove(visual.group);
        visual.labelObj.element.remove();
        this.nodeVisuals.delete(id);
      }
    }
  }

  private createNodeVisual(node: DeviceNode): NodeVisual {
    const group = new THREE.Group();
    const color = new THREE.Color(node.color || '#3ee6c4');
    const bodyMats: THREE.MeshStandardMaterial[] = [];

    // 地面定位环 + 选中光晕
    const ringMat = new THREE.MeshBasicMaterial({
      color,
      transparent: true,
      opacity: 0.78,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    const ring = new THREE.Mesh(new THREE.RingGeometry(0.55, 0.66, 56), ringMat);
    ring.rotation.x = -Math.PI / 2;
    ring.position.y = 0.045;
    group.add(ring);

    const haloMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.0,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    const halo = new THREE.Mesh(new THREE.RingGeometry(0.78, 0.86, 56), haloMat);
    halo.rotation.x = -Math.PI / 2;
    halo.position.y = 0.048;
    group.add(halo);

    // 竖直定位柱
    const stemMat = new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.55 });
    const stemGeo = new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(0, 0.05, 0),
      new THREE.Vector3(0, 1.55, 0),
    ]);
    const stem = new THREE.Line(stemGeo, stemMat);
    group.add(stem);

    if (node.kind === 'pc') {
      // 本机节点：笔记本造型
      const baseMat = new THREE.MeshStandardMaterial({
        color: 0x10283c,
        metalness: 0.65,
        roughness: 0.35,
        emissive: color,
        emissiveIntensity: 0.18,
      });
      const base = new THREE.Mesh(new RoundedBoxGeometry(1.05, 0.1, 0.68, 4, 0.05), baseMat);
      base.position.y = 0.08;
      group.add(base);
      bodyMats.push(baseMat);

      const screenMat = new THREE.MeshStandardMaterial({
        color: 0x0b1d2e,
        metalness: 0.5,
        roughness: 0.25,
        emissive: color,
        emissiveIntensity: 1.25,
      });
      const screen = new THREE.Mesh(new RoundedBoxGeometry(1.0, 0.58, 0.055, 4, 0.045), screenMat);
      screen.position.set(0, 0.42, -0.29);
      screen.rotation.x = -0.32;
      group.add(screen);
      bodyMats.push(screenMat);
    } else {
      // 手机节点：竖立手机造型
      const phoneMat = new THREE.MeshStandardMaterial({
        color: 0x0c2033,
        metalness: 0.55,
        roughness: 0.3,
        emissive: color,
        emissiveIntensity: 0.35,
      });
      const phone = new THREE.Mesh(new RoundedBoxGeometry(0.5, 0.94, 0.12, 5, 0.06), phoneMat);
      phone.position.y = 0.82;
      phone.rotation.y = 0.35;
      phone.rotation.x = -0.08;
      group.add(phone);
      bodyMats.push(phoneMat);

      const screenMat = new THREE.MeshStandardMaterial({
        color: 0x071523,
        emissive: color,
        emissiveIntensity: 1.65,
        roughness: 0.2,
      });
      const screen = new THREE.Mesh(new THREE.PlaneGeometry(0.39, 0.78), screenMat);
      screen.position.set(0.0, 0.82, 0.064);
      screen.rotation.y = 0.35;
      // 让屏幕贴合手机正面
      screen.position.x = Math.sin(0.35) * 0.064;
      screen.position.z = Math.cos(0.35) * 0.064;
      group.add(screen);
      bodyMats.push(screenMat);
    }

    const label = document.createElement('div');
    label.className = `tag3d node-tag ${node.kind}`;
    const labelObj = new CSS2DObject(label);
    labelObj.position.set(0, 1.95, 0);
    group.add(labelObj);

    group.position.set(node.x, 0, node.z);
    return {
      group,
      ring,
      ringMat,
      stem,
      stemMat,
      bodyMats,
      halo,
      haloMat,
      label,
      labelObj,
      phase: Math.random() * Math.PI * 2,
    };
  }

  private updateNodeVisual(visual: NodeVisual, node: DeviceNode, selected: boolean) {
    const color = new THREE.Color(node.color || '#3ee6c4');
    visual.group.position.set(node.x, 0, node.z);
    visual.group.scale.setScalar(selected ? 1.12 : 1.0);
    visual.ringMat.color.copy(color);
    visual.ringMat.opacity = node.online ? (selected ? 1 : 0.72) : 0.3;
    visual.stemMat.color.copy(color);
    visual.stemMat.opacity = node.online ? 0.6 : 0.25;
    visual.haloMat.opacity = selected ? 0.55 : 0.0;
    for (const m of visual.bodyMats) {
      m.emissive.copy(color);
      m.emissiveIntensity = selected ? 1.55 : 0.85;
      m.opacity = node.online ? 1 : 0.45;
      m.transparent = !node.online;
    }

    let dbmTxt = '等待采样';
    let dbmColor = '#7e93b1';
    if (node.dbm !== null) {
      dbmTxt = `${node.dbm.toFixed(0)} dBm${node.native ? '' : ' 等效'}`;
      dbmColor = rssiCss(node.dbm);
    }
    const kindTxt = node.kind === 'pc' ? '本机节点 · 原生 RSSI' : node.online ? '手机节点 · 链路代理' : '手机节点 · 离线';
    visual.label.className = `tag3d node-tag ${node.kind}${selected ? ' selected' : ''}${node.online ? '' : ' offline'}`;
    visual.label.style.setProperty('--c', node.color || '#3ee6c4');
    visual.label.innerHTML = `<div class="tag-kicker">${kindTxt}</div><div class="tag-title">${escapeHtml(
      node.name,
    )}</div><div class="tag-sub" style="color:${dbmColor}">${dbmTxt}</div>`;
  }

  /** 手机 / 网关 / 电脑 三角定位 + 网关锚点 */
  private applyTriangulation(_snap: Snapshot, field: FieldGrid) {
    for (const d of this.triDisposables) d.dispose();
    this.triDisposables = [];
    this.removeGroupLabels(this.triGroup);
    this.triGroup.clear();
    const tri = field.triangle;
    if (!tri.gateway && !tri.phone) return;

    const pc = new THREE.Vector3(tri.pc.x, 0.12, tri.pc.z);
    const gw = tri.gateway ? new THREE.Vector3(tri.gateway.x, 0.12, tri.gateway.z) : null;
    const ph = tri.phone ? new THREE.Vector3(tri.phone.x, 0.12, tri.phone.z) : null;

    const addLine = (a: THREE.Vector3, b: THREE.Vector3, color: number, dashed = false) => {
      const geo = new THREE.BufferGeometry().setFromPoints([a, b]);
      const mat = dashed
        ? new THREE.LineDashedMaterial({ color, transparent: true, opacity: 0.75, dashSize: 0.35, gapSize: 0.25 })
        : new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.9 });
      const line = new THREE.Line(geo, mat);
      if (dashed) line.computeLineDistances();
      line.renderOrder = 8;
      this.triGroup.add(line);
      this.triDisposables.push(geo, mat);
    };
    if (ph) addLine(pc, ph, 0x7dffb0);
    if (gw) addLine(pc, gw, 0xffc56e);
    if (gw && ph) addLine(ph, gw, 0x5fe3ff, true);

    const addPoint = (p: THREE.Vector3, color: number) => {
      const geo = new THREE.SphereGeometry(0.16, 14, 12);
      const mat = new THREE.MeshBasicMaterial({ color });
      const m = new THREE.Mesh(geo, mat);
      m.position.set(p.x, 0.35, p.z);
      this.triGroup.add(m);
      this.triDisposables.push(geo, mat);
    };
    addPoint(pc, 0xffe08a);
    if (ph) addPoint(ph, 0x7dffb0);

    if (gw && tri.gateway) {
      const g = new THREE.Group();
      const coreGeo = new THREE.OctahedronGeometry(0.42, 0);
      const coreMat = new THREE.MeshStandardMaterial({
        color: 0xffc56e,
        emissive: 0xff9a2e,
        emissiveIntensity: 0.7,
        metalness: 0.3,
        roughness: 0.35,
      });
      const core = new THREE.Mesh(coreGeo, coreMat);
      core.position.y = 1.25;
      g.add(core);
      const stemGeo = new THREE.CylinderGeometry(0.025, 0.025, 1.25, 6);
      const stemMat = new THREE.MeshBasicMaterial({ color: 0xffc56e, transparent: true, opacity: 0.7 });
      const stem = new THREE.Mesh(stemGeo, stemMat);
      stem.position.y = 0.62;
      g.add(stem);
      const ringGeo = new THREE.RingGeometry(0.55, 0.68, 32);
      const ringMat = new THREE.MeshBasicMaterial({ color: 0xffc56e, transparent: true, opacity: 0.7, side: THREE.DoubleSide });
      const ring = new THREE.Mesh(ringGeo, ringMat);
      ring.rotation.x = -Math.PI / 2;
      ring.position.y = 0.06;
      g.add(ring);
      this.triDisposables.push(coreGeo, coreMat, stemGeo, stemMat, ringGeo, ringMat);

      const el = document.createElement('div');
      el.className = 'tag3d tri-tag gateway';
      const pcGw = tri.edges.find((e) => e.a === 'pc' && e.b === 'gateway');
      el.innerHTML = `<div class="tag-kicker">${tri.active ? '三角定位 · 网关锚点' : '网关锚点（等待手机）'}</div><div class="tag-name">${
        tri.gatewayIp ?? '网关'
      }</div><div class="tag-sub">PC→网关 RTT ${tri.gateway.rttMs != null ? tri.gateway.rttMs.toFixed(1) + ' ms' : '待探测'} · 约 ${
        pcGw ? pcGw.distM.toFixed(1) : '—'
      } m · 近似</div>`;
      const label = new CSS2DObject(el);
      label.position.set(0, 2.2, 0);
      g.add(label);
      g.position.set(tri.gateway.x, 0, tri.gateway.z);
      this.triGroup.add(g);
    }

    if (tri.active && tri.phone && tri.gateway && ph && gw) {
      const edge = (a: 'pc' | 'phone' | 'gateway', b: 'pc' | 'phone' | 'gateway') =>
        tri.edges.find((e) => (e.a === a && e.b === b) || (e.a === b && e.b === a));
      const pg = edge('phone', 'gateway');
      const pcg = edge('pc', 'gateway');
      const tags: string[] = [];
      if (pg) tags.push(`手机→网关 ${pg.rttMs != null ? pg.rttMs.toFixed(1) + ' ms' : 'RTT 待探测'} · 约 ${pg.distM.toFixed(1)} m`);
      if (pcg) tags.push(`PC→网关 ${pcg.rttMs != null ? pcg.rttMs.toFixed(1) + ' ms' : '待探测'} · 约 ${pcg.distM.toFixed(1)} m`);
      const el = document.createElement('div');
      el.className = 'tag3d tri-tag edge';
      el.innerHTML = `<div class="tag-kicker">三角定位 · 分段 RTT（近似）</div><div class="tag-sub">${tags.join('<br>')}</div>`;
      const label = new CSS2DObject(el);
      label.position.set((ph.x + gw.x) / 2, 1.1, (ph.z + gw.z) / 2);
      this.triGroup.add(label);
    }
  }

  private applyBarriers(snap: Snapshot, field: FieldGrid) {
    for (const v of this.barrierVisuals) {
      v.mat.dispose();
      v.edgeMat.dispose();
    }
    this.removeGroupLabels(this.barrierGroup);
    this.barrierGroup.clear();
    this.barrierVisuals = [];
    if (!snap.overlays.barriers || field.barriers.length === 0) return;

    for (const b of field.barriers) {
      const multi = b.sources >= 2;
      const g = new THREE.Group();
      const mat = new THREE.MeshStandardMaterial({
        color: multi ? 0x66e8ff : 0xff9a4d,
        emissive: multi ? 0x1cb8ff : 0xff7a1a,
        emissiveIntensity: multi ? 0.55 : 0.45,
        transparent: true,
        opacity: multi ? 0.3 : 0.26,
        roughness: 0.45,
        metalness: 0.1,
        depthWrite: false,
        side: THREE.DoubleSide,
      });
      // 3D 墙面扫描：沿长度 × 高度（7 层，共 2.8 m）切成体素墙，而不是单块平面
      const layers = 7;
      const height = 2.8;
      const cellH = height / layers;
      const cols = Math.max(1, Math.ceil(b.length / 0.6));
      const cellL = b.length / cols;
      const depth = Math.min(0.34, Math.max(0.2, b.thickness * 0.55));
      const geo = new THREE.BoxGeometry(cellL * 0.88, cellH * 0.84, depth);
      const inst = new THREE.InstancedMesh(geo, mat, cols * layers);
      const dummy = new THREE.Object3D();
      let idx = 0;
      for (let j = 0; j < layers; j++) {
        for (let i = 0; i < cols; i++) {
          dummy.position.set(-b.length / 2 + cellL * (i + 0.5), cellH * (j + 0.5), 0);
          dummy.updateMatrix();
          inst.setMatrixAt(idx++, dummy.matrix);
        }
      }
      inst.instanceMatrix.needsUpdate = true;
      inst.renderOrder = 6;
      g.add(inst);

      const edgeMat = new THREE.LineBasicMaterial({
        color: multi ? 0xb8f5ff : 0xffc56e,
        transparent: true,
        opacity: 0.85,
      });
      const edgeGeo = new THREE.BoxGeometry(b.length + 0.06, height, depth + 0.06);
      const edges = new THREE.LineSegments(new THREE.EdgesGeometry(edgeGeo), edgeMat);
      edges.position.y = height / 2;
      g.add(edges);
      edgeGeo.dispose();

      // 地面投影条
      const floorBar = new THREE.Mesh(
        new THREE.PlaneGeometry(b.length + 0.2, Math.max(0.4, b.thickness + 0.25)),
        new THREE.MeshBasicMaterial({
          color: multi ? 0x66e8ff : 0xff9a4d,
          transparent: true,
          opacity: 0.18,
          depthWrite: false,
          side: THREE.DoubleSide,
        }),
      );
      floorBar.rotation.x = -Math.PI / 2;
      floorBar.position.y = 0.035;
      g.add(floorBar);

      const el = document.createElement('div');
      el.className = `tag3d barrier-tag${multi ? ' multi' : ''}`;
      el.innerHTML = `<div class="tag-kicker">3D 墙面扫描 · ${
        multi ? `多源共识 #${b.id + 1} · ${b.sources} 源` : `推断遮挡 #${b.id + 1}`
      }</div><div class="tag-sub">−${b.lossDb.toFixed(1)} dB · 2.8 m × 7 层 · ${cols * layers} 体素</div>`;
      const labelObj = new CSS2DObject(el);
      labelObj.position.set(0, 3.25, 0);
      g.add(labelObj);

      g.position.set(b.x, 0, b.z);
      g.rotation.y = Math.atan2(-b.az, b.ax);
      this.barrierGroup.add(g);
      this.barrierVisuals.push({ mat, edgeMat, phase: b.id * 1.7 });
    }
  }

  /** 清理一个组内所有 CSS2DObject 标签（避免刷新后 DOM 标签残留重复） */
  private removeGroupLabels(group: THREE.Group) {
    const labels: CSS2DObject[] = [];
    group.traverse((o) => {
      if (o instanceof CSS2DObject) labels.push(o);
    });
    for (const label of labels) {
      label.removeFromParent();
      label.element.remove();
    }
  }

  private clearLink() {
    this.removeGroupLabels(this.linkGroup);
    this.linkGroup.clear();
    for (const d of this.linkDisposables) d.dispose();
    this.linkDisposables = [];
    this.linkPulses = [];
    this.hitVisuals = [];
    this.linkCurve = null;
  }

  private applyLink(snap: Snapshot, diag: FieldDiagnostics) {
    this.clearLink();
    if (!snap.overlays.link || !diag.source || diag.dbm === null) return;
    const src = diag.source;
    const start = new THREE.Vector3(src.x, 2.3, src.z);
    const end = new THREE.Vector3(diag.node.x, diag.node.kind === 'pc' ? 0.45 : 0.95, diag.node.z);
    const dist = Math.hypot(end.x - start.x, end.z - start.z);
    const mid = start.clone().add(end).multiplyScalar(0.5);
    mid.y += 0.55 + Math.min(3.2, dist * 0.07);
    const curve = new THREE.QuadraticBezierCurve3(start, mid, end);
    this.linkCurve = curve;
    const hasHit = diag.hits.length > 0;
    const color = hasHit ? 0xffb45c : 0x5fe9ff;

    const tubeGeo = new THREE.TubeGeometry(curve, 64, 0.035, 8, false);
    const tubeMat = new THREE.MeshBasicMaterial({
      color,
      transparent: true,
      opacity: 0.88,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    const tube = new THREE.Mesh(tubeGeo, tubeMat);
    tube.renderOrder = 8;
    this.linkGroup.add(tube);
    this.linkDisposables.push(tubeGeo, tubeMat);

    const glowGeo = new THREE.TubeGeometry(curve, 64, 0.11, 8, false);
    const glowMat = new THREE.MeshBasicMaterial({
      color,
      transparent: true,
      opacity: 0.14,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    const glow = new THREE.Mesh(glowGeo, glowMat);
    glow.renderOrder = 7;
    this.linkGroup.add(glow);
    this.linkDisposables.push(glowGeo, glowMat);

    // 沿链路流动的能量脉冲
    for (let i = 0; i < 3; i++) {
      const pulseGeo = new THREE.SphereGeometry(0.095, 12, 12);
      const pulseMat = new THREE.MeshBasicMaterial({
        color: hasHit && i === 0 ? 0xffe0b0 : 0xe8fdff,
        transparent: true,
        opacity: 0.95,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      });
      const pulse = new THREE.Mesh(pulseGeo, pulseMat);
      pulse.userData.offset = i / 3;
      pulse.renderOrder = 9;
      this.linkGroup.add(pulse);
      this.linkPulses.push(pulse);
      this.linkDisposables.push(pulseGeo, pulseMat);
    }

    // 路径穿过推断遮挡体的位置标记
    diag.hits.forEach((h, i) => {
      const mat = new THREE.MeshBasicMaterial({
        color: 0xffb347,
        transparent: true,
        opacity: 0.9,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      });
      const mesh = new THREE.Mesh(new THREE.TorusGeometry(0.42, 0.04, 8, 40), mat);
      mesh.position.set(h.x, 1.08, h.z);
      mesh.renderOrder = 10;
      this.linkGroup.add(mesh);
      this.linkDisposables.push(mesh.geometry, mat);
      this.hitVisuals.push({ mesh, mat, phase: i * 1.3 });

      const el = document.createElement('div');
      el.className = 'tag3d hit-tag';
      el.innerHTML = `<div class="tag-kicker">推断遮挡 −${h.lossDb.toFixed(1)} dB</div>`;
      const labelObj = new CSS2DObject(el);
      labelObj.position.set(h.x, 1.75, h.z);
      this.linkGroup.add(labelObj);
    });
  }

  private applyOverlays(snap: Snapshot) {
    this.heatMesh.visible = snap.overlays.floorHeat && !!this.field && this.field.mode !== 'none';
    this.slices.forEach((s) => {
      s.visible = snap.overlays.fieldSlices && !!this.field && this.field.mode !== 'none';
    });
    this.barrierGroup.visible = snap.overlays.barriers;
    this.linkGroup.visible = snap.overlays.link;
    this.labelRenderer.domElement.style.display = snap.overlays.labels ? '' : 'none';
    this.controls.autoRotate = snap.overlays.autoRotate;
  }

  // -------------------------------------------------------------------------
  // 视角
  // -------------------------------------------------------------------------

  private bounds(): { cx: number; cz: number; half: number } {
    const f = this.field;
    if (!f || f.mode === 'none') return { cx: 0, cz: 0, half: 12 };
    return { cx: f.cx, cz: f.cz, half: Math.max(f.halfX, f.halfZ) };
  }

  applyView(preset: string, immediate = false) {
    const b = this.bounds();
    let target = new THREE.Vector3(b.cx, 1.2, b.cz);
    let pos: THREE.Vector3;
    const span = Math.max(10, b.half);
    const isoDist = clamp(span * 1.95, 20, 96);

    if (preset === 'top') {
      target = new THREE.Vector3(b.cx, 0, b.cz);
      pos = new THREE.Vector3(b.cx, isoDist * 1.22, b.cz + 0.02);
    } else if (preset === 'focus' && this.diag?.source && this.diag.dbm !== null) {
      const s = this.diag.source;
      const n = this.diag.node;
      const mx = (s.x + n.x) / 2;
      const mz = (s.z + n.z) / 2;
      const d = Math.hypot(n.x - s.x, n.z - s.z);
      const dist = clamp(d * 1.85 + 6, 9.5, 46);
      target = new THREE.Vector3(mx, 1.25, mz);
      pos = target
        .clone()
        .add(new THREE.Vector3(0.92, 0.62, 1.18).normalize().multiplyScalar(dist));
    } else {
      target = new THREE.Vector3(b.cx, 1.2, b.cz);
      pos = target
        .clone()
        .add(new THREE.Vector3(1.0, 0.82, 1.18).normalize().multiplyScalar(isoDist));
    }

    if (immediate) {
      this.camera.position.copy(pos);
      this.controls.target.copy(target);
      this.controls.update();
      this.camTween = null;
      return;
    }
    this.camTween = {
      t: 0,
      dur: 0.85,
      fromPos: this.camera.position.clone(),
      toPos: pos,
      fromTarget: this.controls.target.clone(),
      toTarget: target,
    };
  }

  // -------------------------------------------------------------------------
  // 渲染循环
  // -------------------------------------------------------------------------

  private resize = () => {
    const host = this.canvas.parentElement ?? document.body;
    const w = Math.max(1, host.clientWidth || window.innerWidth);
    const h = Math.max(1, host.clientHeight || window.innerHeight);
    this.renderer.setSize(w, h, false);
    this.composer.setSize(w, h);
    this.labelRenderer.setSize(w, h);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  };

  private animate = () => {
    this.raf = requestAnimationFrame(this.animate);
    const dt = Math.min(0.05, this.clock.getDelta());
    this.time += dt;

    // 相机补间
    if (this.camTween) {
      const tw = this.camTween;
      tw.t = Math.min(1, tw.t + dt / tw.dur);
      const e = 1 - Math.pow(1 - tw.t, 3);
      this.camera.position.lerpVectors(tw.fromPos, tw.toPos, e);
      this.controls.target.lerpVectors(tw.fromTarget, tw.toTarget, e);
      if (tw.t >= 1) this.camTween = null;
    }
    this.controls.update();

    // 场材质时间
    const mats = [this.heatMat, ...this.sliceMats];
    for (const m of mats) m.uniforms.uTime.value = this.time;

    // 源点动画
    if (this.sourceGroup.visible) {
      this.sourceCore.rotation.y = this.time * 0.7;
      this.sourceCore.position.y = 2.3 + Math.sin(this.time * 1.6) * 0.08;
      this.sourceRings[0].rotation.z = this.time * 0.45;
      this.sourceRings[1].rotation.z = -this.time * 0.3;
      this.sourceRings[1].rotation.x = Math.PI / 2 + Math.sin(this.time * 0.8) * 0.25;
      (this.sourceBeam.material as THREE.ShaderMaterial).uniforms.uTime.value = this.time;
      const pt = (this.time * 0.42) % 1;
      const sc = 1 + pt * 6.5;
      this.sourcePulse.scale.set(sc, sc, 1);
      this.sourcePulseMat.opacity = (1 - pt) * 0.5;
    }

    // 节点环脉冲
    for (const v of this.nodeVisuals.values()) {
      const s = 1 + Math.sin(this.time * 2.1 + v.phase) * 0.06;
      v.ring.scale.set(s, s, 1);
      v.halo.rotation.z = this.time * 0.5;
    }
    // 推断遮挡体呼吸
    for (const b of this.barrierVisuals) {
      b.mat.emissiveIntensity = 0.38 + 0.2 * (0.5 + 0.5 * Math.sin(this.time * 1.7 + b.phase));
    }
    // 链路脉冲
    if (this.linkCurve) {
      for (const p of this.linkPulses) {
        const t = (this.time * 0.32 + (p.userData.offset as number)) % 1;
        this.linkCurve.getPoint(t, p.position);
        const edge = Math.sin(t * Math.PI);
        p.scale.setScalar(0.7 + edge * 0.7);
      }
      for (const h of this.hitVisuals) {
        const pulse = 1 + Math.sin(this.time * 3.2 + h.phase) * 0.12;
        h.mesh.scale.setScalar(pulse);
        h.mesh.lookAt(this.camera.position.x, h.mesh.position.y, this.camera.position.z);
        h.mat.opacity = 0.7 + 0.25 * Math.sin(this.time * 3.2 + h.phase);
      }
    }

    this.composer.render();
    this.labelRenderer.render(this.scene, this.camera);
  };

  dispose() {
    cancelAnimationFrame(this.raf);
    this.resizeObserver.disconnect();
    window.removeEventListener('resize', this.resize);
    this.controls.dispose();
    this.renderer.dispose();
    this.labelRenderer.domElement.remove();
  }
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export type { Barrier };
