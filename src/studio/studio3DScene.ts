import * as THREE from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import * as xb from 'xrblocks';
import { DOMAIN_BLUEPRINTS } from '../constants.ts';
import type { StudioState } from '../types.ts';

/**
 * XR Blocks Script rendering an articulated, composite procedural 3D DJI Osmo Pocket 3
 * gimbal camera rig on a minimalist studio stage. Reacts live to Pan, Tilt, Zoom,
 * Gimbal Mode, Recording state, Kelvin WB, EV, Viewport Mode, Domain, and Theme.
 */
export class Studio3DScene extends xb.Script {
  private getState: () => StudioState;
  private getViewportEl: () => HTMLElement | null;
  private onTick?: (elapsedSec: number) => void;

  private rootGroup = new THREE.Group();
  private rigGroup = new THREE.Group();
  private yawPivot = new THREE.Group();
  private rollPivot = new THREE.Group();
  private pitchPivot = new THREE.Group();
  private screenPivot = new THREE.Group();
  private lensBarrelGroup = new THREE.Group();

  private tallyMat!: THREE.MeshStandardMaterial;
  private stageRingMat!: THREE.MeshStandardMaterial;
  private oledCanvas!: HTMLCanvasElement;
  private oledCtx!: CanvasRenderingContext2D;
  private oledTexture!: THREE.CanvasTexture;
  private keyLight!: THREE.DirectionalLight;
  private hemiLight!: THREE.HemisphereLight;
  private rimLight!: THREE.DirectionalLight;
  private envRenderTarget?: THREE.WebGLRenderTarget;
  private fog?: THREE.Fog;

  private ownedGeometries: THREE.BufferGeometry[] = [];
  private ownedMaterials: THREE.Material[] = [];
  private ownedTextures: THREE.Texture[] = [];

  // Damped animation state
  private currentPan = 0;
  private currentTilt = 0;
  private currentRoll = 0;
  private currentZoom = 1;
  private currentScreenRot = 0;
  private orbitYaw = -0.42;
  private orbitPitch = 0.22;
  private targetOrbitYaw = -0.42;
  private targetOrbitPitch = 0.22;
  private isDragging = false;
  private lastPointerX = 0;
  private lastPointerY = 0;
  private elapsed = 0;
  private lastOledDraw = 0;
  private lastTheme: string | null = null;
  private lastSizeW = 0;
  private lastSizeH = 0;

  private pointerDownHandler = (e: PointerEvent) => {
    this.isDragging = true;
    this.lastPointerX = e.clientX;
    this.lastPointerY = e.clientY;
  };
  private pointerMoveHandler = (e: PointerEvent) => {
    if (!this.isDragging) return;
    const dx = e.clientX - this.lastPointerX;
    const dy = e.clientY - this.lastPointerY;
    this.lastPointerX = e.clientX;
    this.lastPointerY = e.clientY;
    this.targetOrbitYaw -= dx * 0.008;
    this.targetOrbitPitch = Math.max(-0.35, Math.min(0.65, this.targetOrbitPitch + dy * 0.006));
  };
  private pointerUpHandler = () => {
    this.isDragging = false;
  };

  constructor(
    getState: () => StudioState,
    getViewportEl: () => HTMLElement | null,
    onTick?: (elapsedSec: number) => void
  ) {
    super();
    this.getState = getState;
    this.getViewportEl = getViewportEl;
    this.onTick = onTick;
  }

  private trackGeo<T extends THREE.BufferGeometry>(g: T): T {
    this.ownedGeometries.push(g);
    return g;
  }

  private trackMat<T extends THREE.Material>(m: T): T {
    this.ownedMaterials.push(m);
    return m;
  }

  private trackTex<T extends THREE.Texture>(t: T): T {
    this.ownedTextures.push(t);
    return t;
  }

  init() {
    const renderer = xb.core.renderer as THREE.WebGLRenderer;
    const scene = xb.core.scene;
    const maxAniso = renderer.capabilities?.getMaxAnisotropy?.() || 4;

    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.08;
    if ('shadowMap' in renderer) {
      renderer.shadowMap.enabled = true;
      renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    }

    // Studio reflection environment (zero external HDR assets)
    const pmrem = new THREE.PMREMGenerator(renderer);
    this.envRenderTarget = pmrem.fromScene(new RoomEnvironment(), 0.04);
    scene.environment = this.envRenderTarget.texture;
    pmrem.dispose();

    // Lighting rig: warm key, cool hemisphere fill, crisp rim backlight
    this.hemiLight = new THREE.HemisphereLight(0xdbeafe, 0x1e2430, 0.9);
    this.add(this.hemiLight);

    this.keyLight = new THREE.DirectionalLight(0xfff1dc, 2.3);
    this.keyLight.position.set(1.6, 2.4, 1.8);
    this.keyLight.castShadow = true;
    this.keyLight.shadow.mapSize.set(1024, 1024);
    this.keyLight.shadow.camera.near = 0.2;
    this.keyLight.shadow.camera.far = 8;
    const d = 0.8;
    this.keyLight.shadow.camera.left = -d;
    this.keyLight.shadow.camera.right = d;
    this.keyLight.shadow.camera.top = d;
    this.keyLight.shadow.camera.bottom = -d;
    this.keyLight.shadow.bias = -0.0005;
    this.keyLight.shadow.normalBias = 0.02;
    this.add(this.keyLight);

    this.rimLight = new THREE.DirectionalLight(0x60a5fa, 1.35);
    this.rimLight.position.set(-1.5, 1.2, -1.6);
    this.add(this.rimLight);

    // Position the studio stage comfortably in front of the viewer
    this.rootGroup.position.set(0, xb.user.height - 0.56, -0.78);
    this.add(this.rootGroup);

    this.buildStudioStage(maxAniso);
    this.buildPocket3Rig(maxAniso);

    this.rootGroup.add(this.rigGroup);
    this.applyTheme(this.getState().workspace.theme);

    // Attach lightweight drag orbit on the canvas itself
    const dom = renderer.domElement;
    if (dom) {
      dom.addEventListener('pointerdown', this.pointerDownHandler);
      window.addEventListener('pointermove', this.pointerMoveHandler);
      window.addEventListener('pointerup', this.pointerUpHandler);
    }

    this.syncViewportSize();
  }

  private createKnurlBumpTexture(maxAniso: number): THREE.CanvasTexture {
    const c = document.createElement('canvas');
    c.width = 256;
    c.height = 256;
    const ctx = c.getContext('2d')!;
    ctx.fillStyle = '#808080';
    ctx.fillRect(0, 0, 256, 256);
    ctx.strokeStyle = '#c8c8c8';
    ctx.lineWidth = 2;
    for (let i = -256; i < 512; i += 10) {
      ctx.beginPath();
      ctx.moveTo(i, 0);
      ctx.lineTo(i + 256, 256);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(i + 256, 0);
      ctx.lineTo(i, 256);
      ctx.stroke();
    }
    const tex = new THREE.CanvasTexture(c);
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.repeat.set(2, 4);
    tex.anisotropy = maxAniso;
    return this.trackTex(tex);
  }

  private createContactShadowTexture(): THREE.CanvasTexture {
    const c = document.createElement('canvas');
    c.width = 256;
    c.height = 256;
    const ctx = c.getContext('2d')!;
    const g = ctx.createRadialGradient(128, 128, 16, 128, 128, 124);
    g.addColorStop(0, 'rgba(0,0,0,0.55)');
    g.addColorStop(0.55, 'rgba(0,0,0,0.22)');
    g.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 256, 256);
    const tex = new THREE.CanvasTexture(c);
    return this.trackTex(tex);
  }

  private createRoundedRectShape(w: number, h: number, r: number): THREE.Shape {
    const s = new THREE.Shape();
    const x = -w / 2;
    const y = -h / 2;
    s.moveTo(x + r, y);
    s.lineTo(x + w - r, y);
    s.quadraticCurveTo(x + w, y, x + w, y + r);
    s.lineTo(x + w, y + h - r);
    s.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    s.lineTo(x + r, y + h);
    s.quadraticCurveTo(x, y + h, x, y + h - r);
    s.lineTo(x, y + r);
    s.quadraticCurveTo(x, y, x + r, y);
    return s;
  }

  private buildStudioStage(maxAniso: number) {
    // Low circular machined aluminum plinth grounded beneath the camera
    const plinthGeo = this.trackGeo(new THREE.CylinderGeometry(0.28, 0.30, 0.018, 64));
    const plinthMat = this.trackMat(
      new THREE.MeshStandardMaterial({ color: 0x161922, roughness: 0.42, metalness: 0.55 })
    );
    const plinth = new THREE.Mesh(plinthGeo, plinthMat);
    plinth.position.y = -0.009;
    plinth.receiveShadow = true;
    this.rootGroup.add(plinth);

    // Subtle accent ring along plinth rim
    const ringGeo = this.trackGeo(new THREE.TorusGeometry(0.282, 0.0022, 12, 96));
    this.stageRingMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0x3b82f6,
        emissive: 0x3b82f6,
        emissiveIntensity: 0.55,
        roughness: 0.3,
        metalness: 0.8,
      })
    );
    const ring = new THREE.Mesh(ringGeo, this.stageRingMat);
    ring.rotation.x = Math.PI / 2;
    ring.position.y = 0.001;
    this.rootGroup.add(ring);

    // Soft radial contact shadow flush on plinth top
    const shadowGeo = this.trackGeo(new THREE.PlaneGeometry(0.26, 0.26));
    const shadowMat = this.trackMat(
      new THREE.MeshBasicMaterial({
        map: this.createContactShadowTexture(),
        transparent: true,
        depthWrite: false,
        opacity: 0.65,
      })
    );
    const shadow = new THREE.Mesh(shadowGeo, shadowMat);
    shadow.rotation.x = -Math.PI / 2;
    shadow.position.y = 0.0015;
    this.rootGroup.add(shadow);

    // Subtle calibration floor grid plane
    const gridCanvas = document.createElement('canvas');
    gridCanvas.width = 256;
    gridCanvas.height = 256;
    const gctx = gridCanvas.getContext('2d')!;
    gctx.strokeStyle = 'rgba(148,163,184,0.16)';
    gctx.lineWidth = 2;
    gctx.strokeRect(0, 0, 256, 256);
    gctx.strokeStyle = 'rgba(148,163,184,0.06)';
    gctx.lineWidth = 1;
    gctx.beginPath();
    gctx.moveTo(128, 0);
    gctx.lineTo(128, 256);
    gctx.moveTo(0, 128);
    gctx.lineTo(256, 128);
    gctx.stroke();

    const gridTex = this.trackTex(new THREE.CanvasTexture(gridCanvas));
    gridTex.wrapS = THREE.RepeatWrapping;
    gridTex.wrapT = THREE.RepeatWrapping;
    gridTex.repeat.set(16, 16);
    gridTex.anisotropy = maxAniso;

    const floorGeo = this.trackGeo(new THREE.PlaneGeometry(4.5, 4.5));
    const floorMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        map: gridTex,
        color: 0x0f1218,
        roughness: 0.9,
        metalness: 0.05,
        transparent: true,
        opacity: 0.85,
      })
    );
    const floor = new THREE.Mesh(floorGeo, floorMat);
    floor.rotation.x = -Math.PI / 2;
    floor.position.y = -0.02;
    floor.receiveShadow = true;
    this.rootGroup.add(floor);
  }

  private buildPocket3Rig(maxAniso: number) {
    const knurlTex = this.createKnurlBumpTexture(maxAniso);

    const matteBodyMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0x1c1f26,
        roughness: 0.58,
        metalness: 0.22,
      })
    );
    const gripMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0x16181e,
        roughness: 0.78,
        metalness: 0.12,
        bumpMap: knurlTex,
        bumpScale: 0.0018,
      })
    );
    const anodizedMetalMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0x2c323e,
        roughness: 0.30,
        metalness: 0.86,
      })
    );
    const accentTrimMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0xb89660,
        roughness: 0.26,
        metalness: 0.92,
      })
    );
    const darkRubberMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0x101216,
        roughness: 0.86,
        metalness: 0.05,
      })
    );

    // 1. Weighted base stand plate flush at y = 0
    const baseShape = this.createRoundedRectShape(0.088, 0.068, 0.018);
    const baseGeo = this.trackGeo(
      new THREE.ExtrudeGeometry(baseShape, {
        depth: 0.012,
        bevelEnabled: true,
        bevelThickness: 0.003,
        bevelSize: 0.003,
        bevelSegments: 3,
      })
    );
    baseGeo.rotateX(Math.PI / 2);
    const baseMesh = new THREE.Mesh(baseGeo, darkRubberMat);
    baseMesh.position.y = 0.015;
    baseMesh.castShadow = true;
    baseMesh.receiveShadow = true;
    this.rigGroup.add(baseMesh);

    // 2. Primary handle body (sleek rounded pocket-3 silhouette)
    const bodyShape = this.createRoundedRectShape(0.068, 0.052, 0.016);
    const bodyGeo = this.trackGeo(
      new THREE.ExtrudeGeometry(bodyShape, {
        depth: 0.215,
        bevelEnabled: true,
        bevelThickness: 0.004,
        bevelSize: 0.003,
        bevelSegments: 4,
      })
    );
    bodyGeo.rotateX(-Math.PI / 2);
    const bodyMesh = new THREE.Mesh(bodyGeo, matteBodyMat);
    bodyMesh.position.y = 0.016;
    bodyMesh.castShadow = true;
    bodyMesh.receiveShadow = true;
    this.rigGroup.add(bodyMesh);

    // 3. Textured side grip panels
    const gripGeo = this.trackGeo(new THREE.BoxGeometry(0.004, 0.145, 0.036));
    const gripL = new THREE.Mesh(gripGeo, gripMat);
    gripL.position.set(-0.037, 0.105, 0);
    const gripR = new THREE.Mesh(gripGeo, gripMat);
    gripR.position.set(0.037, 0.105, 0);
    this.rigGroup.add(gripL, gripR);

    // 4. Lower battery seam & anodized collar
    const collarGeo = this.trackGeo(new THREE.BoxGeometry(0.074, 0.006, 0.058));
    const collar = new THREE.Mesh(collarGeo, anodizedMetalMat);
    collar.position.set(0, 0.058, 0);
    this.rigGroup.add(collar);

    // 5. Rotating 2-inch OLED touchscreen on front (+Z) face
    this.oledCanvas = document.createElement('canvas');
    this.oledCanvas.width = 512;
    this.oledCanvas.height = 320;
    this.oledCtx = this.oledCanvas.getContext('2d')!;
    this.oledTexture = this.trackTex(new THREE.CanvasTexture(this.oledCanvas));
    this.oledTexture.colorSpace = THREE.SRGBColorSpace;
    this.oledTexture.anisotropy = maxAniso;

    this.screenPivot.position.set(0, 0.172, 0.034);
    this.rigGroup.add(this.screenPivot);

    const screenBezelShape = this.createRoundedRectShape(0.112, 0.068, 0.008);
    const screenBezelGeo = this.trackGeo(
      new THREE.ExtrudeGeometry(screenBezelShape, {
        depth: 0.008,
        bevelEnabled: true,
        bevelThickness: 0.0018,
        bevelSize: 0.0015,
        bevelSegments: 2,
      })
    );
    const screenBezel = new THREE.Mesh(screenBezelGeo, anodizedMetalMat);
    screenBezel.position.z = -0.002;
    screenBezel.castShadow = true;
    this.screenPivot.add(screenBezel);

    const oledGeo = this.trackGeo(new THREE.PlaneGeometry(0.102, 0.058));
    const oledMat = this.trackMat(
      new THREE.MeshBasicMaterial({ map: this.oledTexture })
    );
    const oledMesh = new THREE.Mesh(oledGeo, oledMat);
    oledMesh.position.z = 0.0082;
    this.screenPivot.add(oledMesh);

    // 6. Control buttons below screen: 5-way micro joystick + crimson-ringed record button
    const joyCollarGeo = this.trackGeo(new THREE.CylinderGeometry(0.011, 0.012, 0.004, 24));
    joyCollarGeo.rotateX(Math.PI / 2);
    const joyCollar = new THREE.Mesh(joyCollarGeo, anodizedMetalMat);
    joyCollar.position.set(-0.015, 0.105, 0.031);
    this.rigGroup.add(joyCollar);

    const joyCapGeo = this.trackGeo(new THREE.CylinderGeometry(0.0065, 0.0065, 0.008, 24));
    joyCapGeo.rotateX(Math.PI / 2);
    const joyCap = new THREE.Mesh(joyCapGeo, gripMat);
    joyCap.position.set(-0.015, 0.105, 0.034);
    this.rigGroup.add(joyCap);

    const recBtnRingGeo = this.trackGeo(new THREE.CylinderGeometry(0.0105, 0.011, 0.005, 24));
    recBtnRingGeo.rotateX(Math.PI / 2);
    const recBtnRing = new THREE.Mesh(recBtnRingGeo, anodizedMetalMat);
    recBtnRing.position.set(0.016, 0.105, 0.031);
    this.rigGroup.add(recBtnRing);

    const recBtnDotGeo = this.trackGeo(new THREE.CylinderGeometry(0.0055, 0.0055, 0.007, 20));
    recBtnDotGeo.rotateX(Math.PI / 2);
    const recDotMat = this.trackMat(
      new THREE.MeshStandardMaterial({ color: 0xdc2626, roughness: 0.35, metalness: 0.2 })
    );
    const recDot = new THREE.Mesh(recBtnDotGeo, recDotMat);
    recDot.position.set(0.016, 0.105, 0.033);
    this.rigGroup.add(recDot);

    // 7. Front Tally LED indicator (no animation pulse, crisp state)
    const tallyGeo = this.trackGeo(new THREE.BoxGeometry(0.016, 0.004, 0.003));
    this.tallyMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: 0x10b981,
        emissive: 0x10b981,
        emissiveIntensity: 1.4,
        roughness: 0.2,
      })
    );
    const tallyMesh = new THREE.Mesh(tallyGeo, this.tallyMat);
    tallyMesh.position.set(0, 0.222, 0.029);
    this.rigGroup.add(tallyMesh);

    // 8. 3-Axis Gimbal Yaw Hub
    this.yawPivot.position.set(0, 0.238, 0);
    this.rigGroup.add(this.yawPivot);

    const yawHubGeo = this.trackGeo(new THREE.CylinderGeometry(0.024, 0.028, 0.024, 36));
    const yawHub = new THREE.Mesh(yawHubGeo, anodizedMetalMat);
    yawHub.castShadow = true;
    this.yawPivot.add(yawHub);

    const yawTrimGeo = this.trackGeo(new THREE.TorusGeometry(0.0245, 0.0014, 10, 48));
    const yawTrim = new THREE.Mesh(yawTrimGeo, accentTrimMat);
    yawTrim.rotation.x = Math.PI / 2;
    yawTrim.position.y = 0.010;
    this.yawPivot.add(yawTrim);

    // 9. Curved L-Arm connecting Yaw motor to Roll motor
    const armCurve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(0, 0.010, 0),
      new THREE.Vector3(0, 0.042, -0.006),
      new THREE.Vector3(0, 0.072, -0.036),
      new THREE.Vector3(0, 0.105, -0.040),
    ]);
    const armGeo = this.trackGeo(new THREE.TubeGeometry(armCurve, 28, 0.011, 14, false));
    const armMesh = new THREE.Mesh(armGeo, anodizedMetalMat);
    armMesh.castShadow = true;
    this.yawPivot.add(armMesh);

    // 10. Roll Pivot & Motor Housing
    this.rollPivot.position.set(0, 0.106, -0.040);
    this.yawPivot.add(this.rollPivot);

    const rollHubGeo = this.trackGeo(new THREE.CylinderGeometry(0.022, 0.022, 0.024, 32));
    rollHubGeo.rotateX(Math.PI / 2);
    const rollHub = new THREE.Mesh(rollHubGeo, anodizedMetalMat);
    rollHub.castShadow = true;
    this.rollPivot.add(rollHub);

    // Yoke fork arm sweeping from rear roll hub to left side pitch motor
    const forkCurve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(0, 0, 0.006),
      new THREE.Vector3(-0.042, 0.008, 0.012),
      new THREE.Vector3(-0.046, 0.010, 0.042),
    ]);
    const forkGeo = this.trackGeo(new THREE.TubeGeometry(forkCurve, 24, 0.009, 12, false));
    const forkMesh = new THREE.Mesh(forkGeo, anodizedMetalMat);
    forkMesh.castShadow = true;
    this.rollPivot.add(forkMesh);

    // 11. Pitch Pivot & Stabilized Camera Head (pointing forward -Z or +Z facing viewer!)
    // Make camera lens face slightly toward the viewer (+Z) so hero detail is front & center!
    this.pitchPivot.position.set(0, 0.010, 0.042);
    this.rollPivot.add(this.pitchPivot);

    const pitchHubGeo = this.trackGeo(new THREE.CylinderGeometry(0.018, 0.018, 0.018, 32));
    pitchHubGeo.rotateZ(Math.PI / 2);
    const pitchHub = new THREE.Mesh(pitchHubGeo, anodizedMetalMat);
    pitchHub.position.x = -0.044;
    pitchHub.castShadow = true;
    this.pitchPivot.add(pitchHub);

    const headShape = this.createRoundedRectShape(0.072, 0.062, 0.014);
    const headGeo = this.trackGeo(
      new THREE.ExtrudeGeometry(headShape, {
        depth: 0.048,
        bevelEnabled: true,
        bevelThickness: 0.004,
        bevelSize: 0.003,
        bevelSegments: 4,
      })
    );
    headGeo.translate(0, 0, -0.024);
    const headMesh = new THREE.Mesh(headGeo, matteBodyMat);
    headMesh.castShadow = true;
    headMesh.receiveShadow = true;
    this.pitchPivot.add(headMesh);

    // 12. 1-inch CMOS Lens Barrel Assembly (faces -Z away from screen OR +Z toward viewer)
    // Put lens on -Z and rotate rigGroup slightly so we see sleek 3/4 view; actually let's face lens toward -Z and orbit from back/front, OR mount screen on +Z and lens on -Z, starting orbit showing sleek 3/4 hero profile of both lens & screen!
    this.lensBarrelGroup.position.set(0, 0, -0.026);
    this.lensBarrelGroup.rotation.y = Math.PI;
    this.pitchPivot.add(this.lensBarrelGroup);

    const lathePoints = [
      new THREE.Vector2(0.028, 0),
      new THREE.Vector2(0.030, 0.006),
      new THREE.Vector2(0.028, 0.016),
      new THREE.Vector2(0.026, 0.022),
      new THREE.Vector2(0.021, 0.024),
      new THREE.Vector2(0.019, 0.018),
    ];
    const barrelGeo = this.trackGeo(new THREE.LatheGeometry(lathePoints, 48));
    barrelGeo.rotateX(Math.PI / 2);
    const barrel = new THREE.Mesh(barrelGeo, anodizedMetalMat);
    barrel.castShadow = true;
    this.lensBarrelGroup.add(barrel);

    // Knurled brass/gold accent trim ring on lens barrel
    const lensRingGeo = this.trackGeo(new THREE.TorusGeometry(0.0272, 0.0014, 12, 48));
    const lensRing = new THREE.Mesh(lensRingGeo, accentTrimMat);
    lensRing.position.z = 0.019;
    this.lensBarrelGroup.add(lensRing);

    // Optical glass front element
    const glassGeo = this.trackGeo(new THREE.SphereGeometry(0.0205, 32, 16, 0, Math.PI * 2, 0, 0.45));
    glassGeo.rotateX(Math.PI / 2);
    const glassMat = this.trackMat(
      new THREE.MeshPhysicalMaterial({
        color: 0x0b162c,
        metalness: 0.1,
        roughness: 0.04,
        clearcoat: 1.0,
        clearcoatRoughness: 0.02,
        reflectivity: 1.0,
        envMapIntensity: 1.6,
      })
    );
    const glass = new THREE.Mesh(glassGeo, glassMat);
    glass.position.z = 0.004;
    this.lensBarrelGroup.add(glass);

    // Inner aperture dark recess
    const apertureGeo = this.trackGeo(new THREE.CircleGeometry(0.017, 32));
    const apertureMat = this.trackMat(new THREE.MeshBasicMaterial({ color: 0x05070b }));
    const aperture = new THREE.Mesh(apertureGeo, apertureMat);
    aperture.position.z = 0.018;
    this.lensBarrelGroup.add(aperture);

    // Initial OLED draw
    this.renderOledScreen(this.getState());
  }

  private renderOledScreen(state: StudioState) {
    const ctx = this.oledCtx;
    const w = this.oledCanvas.width;
    const h = this.oledCanvas.height;
    const bp = DOMAIN_BLUEPRINTS[state.workspace.domain];

    ctx.fillStyle = state.camera.connected ? '#0a0e17' : '#08090c';
    ctx.fillRect(0, 0, w, h);

    if (!state.camera.connected) {
      ctx.fillStyle = '#64748b';
      ctx.font = '600 24px monospace';
      ctx.textAlign = 'center';
      ctx.fillText('OFFLINE', w / 2, h / 2 + 8);
      this.oledTexture.needsUpdate = true;
      return;
    }

    // Mini gradient viewfinder on OLED
    const grad = ctx.createLinearGradient(0, 0, w, h);
    grad.addColorStop(0, `${bp.accentHex}44`);
    grad.addColorStop(1, '#0b0f19');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, w, h);

    // Grid
    ctx.strokeStyle = 'rgba(255,255,255,0.14)';
    ctx.lineWidth = 2;
    ctx.strokeRect(w / 3, 0, w / 3, h);
    ctx.strokeRect(0, h / 3, w, h / 3);

    // Focus reticle
    ctx.strokeStyle = state.camera.recording ? '#ef4444' : bp.accentHex;
    ctx.lineWidth = 4;
    ctx.strokeRect(w / 2 - 48, h / 2 - 36, 96, 72);

    // Top readout bar
    ctx.fillStyle = 'rgba(0,0,0,0.55)';
    ctx.fillRect(0, 0, w, 46);
    ctx.fillStyle = '#f8fafc';
    ctx.font = '600 22px monospace';
    ctx.textAlign = 'left';
    ctx.fillText(`${state.camera.resolution} ${state.camera.fps}p`, 18, 30);

    ctx.textAlign = 'right';
    ctx.fillStyle = state.camera.recording ? '#ef4444' : '#10b981';
    ctx.fillText(
      state.camera.recording ? `REC ${this.formatTime(state.camera.recordingSeconds)}` : `${state.camera.battery}%`,
      w - 18,
      30
    );

    // Bottom exposure bar
    ctx.fillStyle = 'rgba(0,0,0,0.55)';
    ctx.fillRect(0, h - 46, w, 46);
    ctx.fillStyle = '#e2e8f0';
    ctx.font = '500 20px monospace';
    ctx.textAlign = 'left';
    ctx.fillText(`ISO ${state.camera.iso}  EV ${state.camera.ev.toFixed(1)}`, 18, h - 16);
    ctx.textAlign = 'right';
    ctx.fillText(`${state.camera.zoom.toFixed(1)}x  ${state.camera.kelvin}K`, w - 18, h - 16);

    this.oledTexture.needsUpdate = true;
  }

  private formatTime(sec: number): string {
    const m = Math.floor(sec / 60).toString().padStart(2, '0');
    const s = Math.floor(sec % 60).toString().padStart(2, '0');
    return `${m}:${s}`;
  }

  private applyTheme(theme: string) {
    if (this.lastTheme === theme) return;
    this.lastTheme = theme;
    const scene = xb.core.scene;
    const bgHex = theme === 'dark' ? 0x0b0e14 : 0xeef1f5;
    scene.background = new THREE.Color(bgHex);
    this.fog = new THREE.Fog(bgHex, 2.2, 5.2);
    scene.fog = this.fog;
    this.hemiLight.intensity = theme === 'dark' ? 0.9 : 1.45;
    this.hemiLight.groundColor.set(theme === 'dark' ? 0x1e2430 : 0xcbd5e1);
  }

  private syncViewportSize() {
    const container = this.getViewportEl();
    if (!container) return;
    const w = Math.max(200, Math.round(container.clientWidth));
    const h = Math.max(150, Math.round(container.clientHeight));
    if (w !== this.lastSizeW || h !== this.lastSizeH) {
      this.lastSizeW = w;
      this.lastSizeH = h;
      const renderer = xb.core.renderer as THREE.WebGLRenderer;
      const camera = xb.core.camera as THREE.PerspectiveCamera;
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h, false);
    }
  }

  update() {
    this.syncViewportSize();
    const state = this.getState();
    const bp = DOMAIN_BLUEPRINTS[state.workspace.domain];
    const dt = Math.min(0.05, 1 / 60);
    this.elapsed += dt;

    this.applyTheme(state.workspace.theme);

    // Subtle Kelvin color temperature response on key light
    const kelvinT = (state.camera.kelvin - 2800) / (7500 - 2800);
    this.keyLight.color.setHSL(0.08 + kelvinT * 0.48, 0.28, 0.92);
    this.keyLight.intensity = Math.max(0.8, 2.2 + state.camera.ev * 0.35);
    this.rimLight.color.set(bp.accentHex);
    this.stageRingMat.color.set(bp.accentHex);
    this.stageRingMat.emissive.set(bp.accentHex);

    // Tally LED state
    if (!state.camera.connected) {
      this.tallyMat.color.set(0x334155);
      this.tallyMat.emissive.set(0x000000);
      this.tallyMat.emissiveIntensity = 0;
    } else if (state.camera.recording) {
      this.tallyMat.color.set(0xef4444);
      this.tallyMat.emissive.set(0xef4444);
      this.tallyMat.emissiveIntensity = 2.0;
    } else {
      this.tallyMat.color.set(0x10b981);
      this.tallyMat.emissive.set(0x10b981);
      this.tallyMat.emissiveIntensity = 1.25;
    }

    // Damped gimbal articulation
    const targetPan = THREE.MathUtils.degToRad(-state.camera.gimbal.pan);
    const targetTilt = THREE.MathUtils.degToRad(state.camera.gimbal.tilt);
    const fpvRoll = state.camera.gimbal.mode === 'FPV' ? Math.sin(this.elapsed * 0.9) * 0.08 : 0;
    const tiltSway =
      state.camera.gimbal.mode === 'Tilt Locked' ? 0 : Math.sin(this.elapsed * 0.6) * 0.015;

    this.currentPan = THREE.MathUtils.damp(this.currentPan, targetPan, 7, dt);
    this.currentTilt = THREE.MathUtils.damp(this.currentTilt, targetTilt + tiltSway, 7, dt);
    this.currentRoll = THREE.MathUtils.damp(this.currentRoll, fpvRoll, 6, dt);
    this.currentZoom = THREE.MathUtils.damp(this.currentZoom, state.camera.zoom, 6, dt);

    this.yawPivot.rotation.y = this.currentPan;
    this.rollPivot.rotation.z = this.currentRoll;
    this.pitchPivot.rotation.x = this.currentTilt;

    // Subtle lens barrel extension with zoom
    this.lensBarrelGroup.position.z = -0.026 - (this.currentZoom - 1) * 0.004;

    // Rotating OLED screen (horizontal widescreen vs vertical livestream 9:16)
    const targetScreenRot = state.workspace.viewportMode === 'livestream' ? Math.PI / 2 : 0;
    this.currentScreenRot = THREE.MathUtils.damp(this.currentScreenRot, targetScreenRot, 8, dt);
    this.screenPivot.rotation.z = this.currentScreenRot;

    // Smooth interactive orbit around the camera rig
    if (!this.isDragging) {
      // Gentle showcase breathing sway
      this.orbitYaw = THREE.MathUtils.damp(
        this.orbitYaw,
        this.targetOrbitYaw + Math.sin(this.elapsed * 0.32) * 0.06,
        5,
        dt
      );
    } else {
      this.orbitYaw = THREE.MathUtils.damp(this.orbitYaw, this.targetOrbitYaw, 10, dt);
    }
    this.orbitPitch = THREE.MathUtils.damp(this.orbitPitch, this.targetOrbitPitch, 8, dt);

    this.rootGroup.rotation.y = this.orbitYaw;
    this.rootGroup.rotation.x = this.orbitPitch * 0.5;

    // Smooth camera zoom distance response
    const cam = xb.core.camera;
    const baseZ = -0.14;
    cam.position.set(0, xb.user.height - 0.36, baseZ - (this.currentZoom - 1) * 0.16);
    cam.lookAt(0, xb.user.height - 0.36, -0.78);

    // Refresh OLED CanvasTexture periodically
    if (this.elapsed - this.lastOledDraw > 0.15) {
      this.lastOledDraw = this.elapsed;
      this.renderOledScreen(state);
    }

    this.onTick?.(this.elapsed);
  }

  dispose() {
    const dom = (xb.core?.renderer as THREE.WebGLRenderer | undefined)?.domElement;
    if (dom) {
      dom.removeEventListener('pointerdown', this.pointerDownHandler);
    }
    window.removeEventListener('pointermove', this.pointerMoveHandler);
    window.removeEventListener('pointerup', this.pointerUpHandler);

    for (const g of this.ownedGeometries) g.dispose();
    for (const m of this.ownedMaterials) m.dispose();
    for (const t of this.ownedTextures) t.dispose();
    this.envRenderTarget?.dispose();
  }
}
