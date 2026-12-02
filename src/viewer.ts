import {
  ACESFilmicToneMapping,
  Box3,
  Raycaster,
  Vector2,
  DirectionalLight,
  HemisphereLight,
  PerspectiveCamera,
  Scene,
  Sphere,
  Vector3,
  WebGLRenderer,
  type Object3D,
} from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import type { Bounds } from './analysis/types';
import { createPbrEnvironment, type PbrEnvironment } from './environment';
import { ModelSlot } from './modelSlot';
import type { ModelDisplay, ShowOptions } from './modelBinding';
import { projectToScreen } from './viewport/boundsOverlay';
import { AxisGizmo } from './viewport/axisGizmo';
import { DimensionOverlay } from './viewport/dimensionOverlay';
import type { DimensionMode } from './viewport/dimensions';
import { DiagnosticViews, type ViewMode } from './viewport/diagnosticViews';
import { SelectionOverlay } from './viewport/selectionOverlay';
import { createOriginMarker, type OriginMarker } from './viewport/originMarker';

export interface ViewerHooks {
  onContextLost?(): void;
  onContextRestored?(): void;
  /** Element that shows the dimensions that did not fit as lines. It keeps its place in the layout. */
  readout?: HTMLElement | null;
  /** Elements the dimension annotation must stay clear of (toolbars, hints, selection label). */
  reserved?: Array<Element | null>;
}
const VIEW_DIRECTION = new Vector3(0.8, 0.55, 1).normalize();

/**
 * Three.js viewer. It never modifies the model (not its transforms, materials or geometry; only the camera moves) and it
 * never disposes models: it shows and hides them. It owns, and releases in dispose(), its renderer, controls, PBR
 * environment, diagnostic-view materials and overlay objects.
 *
 * Two scenes are drawn each frame: the main scene (model, lights, optional override material for diagnostic views) and an
 * overlay scene (selection highlight, measured bounds) that is never affected by the override.
 */
export class Viewer implements ModelDisplay {
  private readonly scene = new Scene();
  private readonly overlayScene = new Scene();
  private readonly camera = new PerspectiveCamera(40, 1, 0.01, 100);
  private readonly slot = new ModelSlot(this.scene);
  private readonly renderer: WebGLRenderer;
  private readonly controls: OrbitControls;
  private readonly observer: ResizeObserver;
  private environment: PbrEnvironment;
  private readonly diagnostics: DiagnosticViews;
  private readonly selection = new SelectionOverlay();
  private selectionBounds: Box3 | null = null;
  private readonly dimensions!: DimensionOverlay;
  private readonly gizmo!: AxisGizmo;
  private dimensionMode: DimensionMode = 'height';
  private readonly projectScratch = new Vector3();
  private home = { position: new Vector3(0, 0.6, 2.4), target: new Vector3(0, 0.3, 0) };
  private disposed = false;
  private originMarker: OriginMarker | null = null;
  private lost = false;

  /** Returns null when WebGL is unavailable, so the checks can still run without a preview. */
  static tryCreate(host: HTMLElement, labelHost: HTMLElement, hooks: ViewerHooks = {}): Viewer | null {
    try {
      return new Viewer(host, labelHost, hooks);
    } catch {
      return null;
    }
  }

  private constructor(private readonly host: HTMLElement, labelHost: HTMLElement, private readonly hooks: ViewerHooks) {
    this.renderer = new WebGLRenderer({ antialias: true });
    try {
      this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
      this.renderer.setClearColor(0x2a2c33, 1);
      this.renderer.toneMapping = ACESFilmicToneMapping;
      this.renderer.autoClear = false;
      this.renderer.domElement.setAttribute('aria-hidden', 'true');
      host.appendChild(this.renderer.domElement);

      // Image-based lighting built locally from a procedural room, so PBR materials read correctly.
      this.environment = createPbrEnvironment(this.renderer);
      this.scene.environment = this.environment.texture;
      this.scene.environmentIntensity = 0.9;
      this.scene.add(new HemisphereLight(0xffffff, 0x2a2c33, 0.35));
      const key = new DirectionalLight(0xffffff, 1.6);
      key.position.set(2, 4, 3);
      this.scene.add(key);
      this.overlayScene.add(this.selection.root);
      this.dimensions = new DimensionOverlay(labelHost, hooks.readout ?? null);
      this.gizmo = new AxisGizmo(host);
      this.dimensions.watchReserved([...(hooks.reserved ?? []), this.gizmo.element]);
      this.diagnostics = new DiagnosticViews(this.scene);

      this.controls = new OrbitControls(this.camera, this.renderer.domElement);
      this.controls.enableDamping = !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      this.controls.listenToKeyEvents(host);
      this.camera.position.copy(this.home.position);
      this.controls.target.copy(this.home.target);

      this.observer = new ResizeObserver(() => this.resize());
      this.observer.observe(host);
      this.resize();
    } catch (error) {
      this.dimensions?.dispose();
      this.gizmo?.dispose();
      this.renderer.domElement.remove();
      this.renderer.dispose();
      throw error;
    }
    this.renderer.domElement.addEventListener('webglcontextlost', this.onContextLost);
    this.renderer.domElement.addEventListener('webglcontextrestored', this.onContextRestored);
    this.renderer.setAnimationLoop(this.frame);
  }
  /** Read-only camera pose, used by the browser checks to prove layout changes never move the camera. */
  /** Read-only: how many model roots are attached to the scene (lights are not counted). Exactly 1 while a model is shown. */
  debugModelCount(): number {
    return this.scene.children.filter((c) => !(c as { isLight?: boolean }).isLight).length;
  }
  /** Read-only: whether the origin marker is in the scene now. */
  debugOriginMarker(): boolean {
    return !!this.originMarker && this.originMarker.object.parent !== null;
  }
  /** Read-only: world-space box [minX, minY, minZ, maxX, maxY, maxZ] of the displayed model, or null when empty. */
  debugModelBox(): number[] | null {
    const box = new Box3();
    for (const c of this.scene.children) if (!(c as { isLight?: boolean }).isLight) box.expandByObject(c);
    return box.isEmpty() ? null : [...box.min.toArray(), ...box.max.toArray()];
  }
  debugCamera(): { position: number[]; target: number[]; zoom: number; fov: number } {
    return { position: this.camera.position.toArray(), target: this.controls.target.toArray(), zoom: this.camera.zoom, fov: this.camera.fov };
  }
  /** True between webglcontextlost and webglcontextrestored: nothing is drawn, and the app keeps working. */
  get contextLost(): boolean {
    return this.lost;
  }
  private readonly frame = (): void => {
    this.controls.update();
    this.selection.sync();
    this.updateDimensions();
    this.gizmo.update(this.camera.quaternion);
    this.renderer.clear();
    this.renderer.render(this.scene, this.camera);
    this.renderer.render(this.overlayScene, this.camera);
  };
  /** Renders once and reads the canvas as a PNG data URL; null when nothing is drawn (context lost or disposed). */
  capture(): string | null {
    if (this.disposed || this.lost) return null;
    try {
      this.renderer.clear();
      this.renderer.render(this.scene, this.camera);
      this.renderer.render(this.overlayScene, this.camera);
      const url = this.renderer.domElement.toDataURL('image/png');
      return url.startsWith('data:image/png;base64,') ? url : null;
    } catch {
      return null;
    }
  }
  private readonly onContextLost = (event: Event): void => {
    event.preventDefault(); // without this the browser never restores the context
    if (this.disposed) return;
    this.lost = true;
    this.renderer.setAnimationLoop(null);
    this.hooks.onContextLost?.();
  };
  private readonly onContextRestored = (): void => {
    if (this.disposed) return;
    // GPU resources are gone: the procedural environment must be rebuilt (textures and geometry are re-uploaded by three.js).
    const old = this.environment;
    this.environment = createPbrEnvironment(this.renderer);
    this.scene.environment = this.environment.texture;
    old.dispose();
    this.lost = false;
    this.renderer.setAnimationLoop(this.frame);
    this.hooks.onContextRestored?.();
  };

  // ---- ModelDisplay -------------------------------------------------------------------------------------------------
  show(model: Object3D, options: ShowOptions = {}): void {
    this.slot.attach(model);
    this.clearHighlight();
    this.clearBounds();
    model.updateMatrixWorld(true);
    // Switching between Original and Optimized must not move the camera, so the two are compared from the same view.
    if (options.keepCamera) return;
    const box = new Box3().setFromObject(model);
    if (!box.isEmpty()) this.frameBox(box, false, true);
  }

  hide(): void {
    this.slot.detach();
    this.clearHighlight();
    this.clearBounds();
  }

  // ---- view modes, bounds, selection ------------------------------------------------------------------------------------
  setViewMode(mode: ViewMode): void {
    this.diagnostics.apply(mode);
    this.selection.setWireframe(mode === 'wireframe');
  }

  get viewMode(): ViewMode {
    return this.diagnostics.mode;
  }

  /** Annotate the measured world-space bounds with dimension lines. Pass null to remove them. */
  setBounds(bounds: Bounds | null): void {
    this.dimensions.setBounds(bounds);
  }

  /** Choose which dimension labels show. The default is the height only; 'all' adds width and depth. */
  setDimensionMode(mode: DimensionMode): void {
    this.dimensionMode = mode;
    this.dimensions.setMode(mode);
  }
  private raycaster: Raycaster | null = null;
  /** The nearest visible object of `objects` under the screen point (client pixels), or null. */
  pickAt(clientX: number, clientY: number, objects: readonly Object3D[]): Object3D | null {
    if (this.disposed || objects.length === 0) return null;
    const rect = this.renderer.domElement.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return null;
    const ndc = new Vector2(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1);
    this.raycaster ??= new Raycaster();
    this.raycaster.setFromCamera(ndc, this.camera);
    const visible = (o: Object3D) => { for (let p: Object3D | null = o; p; p = p.parent) if (!p.visible) return false; return true; };
    return this.raycaster.intersectObjects(objects as Object3D[], false).find((h) => visible(h.object))?.object ?? null;
  }
  /** Crosshair while the next click picks a part (Match to a part). */
  setPickCursor(on: boolean): void {
    if (!this.disposed) this.renderer.domElement.style.cursor = on ? 'crosshair' : '';
  }

  /** Highlight these objects (an empty list clears the highlight). */
  highlight(objects: Object3D[]): void {
    this.selectionBounds = objects.length > 0 ? this.selection.set(objects) : (this.selection.clear(), null);
  }

  clearHighlight(): void {
    this.selection.clear();
    this.selectionBounds = null;
  }

  /** Shows or hides the origin marker (axes and a dot at the world origin) while an anchor or a move is pending. */
  setOriginMarker(on: boolean): void {
    if (this.disposed) return;
    if (!on) { this.originMarker?.hide(); return; }
    this.originMarker ??= createOriginMarker();
    this.originMarker.show(this.overlayScene);
  }
  get hasHighlight(): boolean {
    return this.selectionBounds !== null;
  }

  frameSelection(): void {
    if (this.selectionBounds) this.frameBox(this.selectionBounds, true, false);
  }

  /** Frames the model and the world origin together, keeping the viewing direction (after an anchor, a move or a placed copy). */
  frameModelWithOrigin(): void {
    if (this.disposed) return;
    const box = new Box3();
    for (const c of this.scene.children) if (!(c as { isLight?: boolean }).isLight) box.expandByObject(c);
    if (box.isEmpty()) return;
    box.expandByPoint(new Vector3(0, 0, 0));
    this.frameBox(box, true, false);
  }

  /** Return to the view that frames the whole model. */
  frameModel(): void {
    this.camera.position.copy(this.home.position);
    this.controls.target.copy(this.home.target);
    this.controls.update();
  }

  /** Release what the viewer owns. The displayed model is detached, not disposed (the controller owns it). */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.originMarker?.dispose();
    this.renderer.domElement.removeEventListener('webglcontextlost', this.onContextLost);
    this.renderer.domElement.removeEventListener('webglcontextrestored', this.onContextRestored);
    this.renderer.setAnimationLoop(null);
    this.observer.disconnect();
    this.controls.dispose();
    this.slot.detach();
    this.dimensions.dispose();
    this.gizmo.dispose();
    this.selection.dispose();
    this.diagnostics.dispose();
    this.scene.environment = null;
    this.environment.dispose();
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }

  // ---- internals ---------------------------------------------------------------------------------------------------------
  private clearBounds(): void {
    this.dimensions.setBounds(null);
  }

  private updateDimensions(): void {
    if (this.dimensionMode === 'off') return;
    const width = this.host.clientWidth;
    const height = this.host.clientHeight;
    const scratch = this.projectScratch;
    this.camera.updateMatrixWorld();
    this.dimensions.update({
      project: (p) => projectToScreen(scratch.set(p[0], p[1], p[2]), this.camera, width, height),
      camera: [this.camera.position.x, this.camera.position.y, this.camera.position.z],
      width,
      height,
    });
  }
  private resize(): void {
    const width = Math.max(this.host.clientWidth, 1);
    const height = Math.max(this.host.clientHeight, 1);
    this.renderer.setSize(width, height, false);
    this.renderer.domElement.style.width = '100%';
    this.renderer.domElement.style.height = '100%';
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
  }

  /** Point the camera at a box. `keepDirection` keeps the current viewing angle; `asHome` makes this the Frame-model view. */
  private frameBox(box: Box3, keepDirection: boolean, asHome: boolean): void {
    const sphere = box.getBoundingSphere(new Sphere());
    const radius = Math.max(sphere.radius, 1e-6);
    const vFov = (this.camera.fov * Math.PI) / 180;
    const hFov = 2 * Math.atan(Math.tan(vFov / 2) * Math.max(this.camera.aspect, 0.1));
    // A narrow viewer gets a wider margin: perspective makes the near parts of the model wider than its bounding sphere.
    const margin = this.camera.aspect < 0.8 ? 1.55 : 1.3;
    const distance = (radius / Math.sin(Math.min(vFov, hFov) / 2)) * margin;
    const direction = keepDirection ? this.camera.position.clone().sub(this.controls.target).normalize() : VIEW_DIRECTION.clone();

    if (asHome) {
      this.camera.near = distance / 100;
      this.camera.far = distance * 100;
      this.controls.minDistance = radius * 0.1;
      this.controls.maxDistance = distance * 20;
    } else {
      this.camera.near = Math.min(this.camera.near, distance / 100);
      this.controls.minDistance = Math.min(this.controls.minDistance, radius * 0.1);
    }
    this.camera.updateProjectionMatrix();
    const position = sphere.center.clone().addScaledVector(direction, distance);
    this.camera.position.copy(position);
    this.controls.target.copy(sphere.center);
    if (asHome) this.home = { position: position.clone(), target: sphere.center.clone() };
    this.controls.update();
  }
}