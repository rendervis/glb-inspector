// Diagnostic render modes. They work by setting Scene.overrideMaterial, so the model's own materials, textures and
// geometry are never modified or replaced; switching back to "material" simply clears the override.
import { CanvasTexture, MeshBasicMaterial, MeshNormalMaterial, NearestFilter, RepeatWrapping, SRGBColorSpace, type Material, type Scene, type Texture } from 'three';

export type ViewMode = 'material' | 'wireframe' | 'normals' | 'uv';

export const VIEW_MODES: ReadonlyArray<{ id: ViewMode; label: string; hint: string }> = [
  { id: 'material', label: 'Material', hint: 'The model\u2019s own materials.' },
  { id: 'wireframe', label: 'Wireframe', hint: 'Triangle edges. Dense areas show where the triangle budget goes.' },
  { id: 'normals', label: 'Normals', hint: 'Colour shows the surface direction (red X, green Y, blue Z). Faces drawn from one side only: a face that disappears may be inverted.' },
  { id: 'uv', label: 'UV checker', hint: 'A test pattern mapped through UV set 0. Stretched or smeared squares mean distorted UVs. The small orange, violet and teal squares mark the corners of each repeat of the pattern (top-left, top-right, bottom-left), so flips and rotations show. A part drawn in one single colour has no UVs.' },
];

/** A 512 px checker with corner markers (orange top-left, violet top-right, teal bottom-left) so flips and rotations are visible. */
export function createUvCheckerTexture(): Texture {
  const size = 512;
  const cells = 16;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const g = canvas.getContext('2d')!;
  const cell = size / cells;
  for (let y = 0; y < cells; y++) for (let x = 0; x < cells; x++) {
    g.fillStyle = (x + y) % 2 === 0 ? '#d9d4e6' : '#6f6a85';
    g.fillRect(x * cell, y * cell, cell, cell);
  }
  const mark = (x: number, y: number, color: string) => { g.fillStyle = color; g.fillRect(x * cell, y * cell, cell * 2, cell * 2); };
  mark(0, 0, '#f26b21');
  mark(cells - 2, 0, '#7c3aed');
  mark(0, cells - 2, '#0f9d8a');
  const texture = new CanvasTexture(canvas);
  texture.flipY = false; // glTF UVs have their origin at the top-left of the image
  texture.wrapS = texture.wrapT = RepeatWrapping;
  texture.magFilter = NearestFilter;
  texture.colorSpace = SRGBColorSpace;
  return texture;
}

export class DiagnosticViews {
  private current: ViewMode = 'material';
  private wireframe: MeshBasicMaterial | null = null;
  private normals: MeshNormalMaterial | null = null;
  private uv: MeshBasicMaterial | null = null;
  private checker: Texture | null = null;
  private readonly scene: Scene;
  private readonly makeChecker: () => Texture;

  constructor(scene: Scene, makeChecker: () => Texture = createUvCheckerTexture) {
    this.scene = scene;
    this.makeChecker = makeChecker;
  }

  get mode(): ViewMode {
    return this.current;
  }

  apply(mode: ViewMode): void {
    this.current = mode;
    this.scene.overrideMaterial = this.materialFor(mode);
  }

  /** Releases only what this class created (never the model's resources) and restores normal rendering. */
  dispose(): void {
    this.scene.overrideMaterial = null;
    this.current = 'material';
    for (const resource of [this.wireframe, this.normals, this.uv, this.checker]) resource?.dispose();
    this.wireframe = this.normals = this.uv = this.checker = null;
  }

  private materialFor(mode: ViewMode): Material | null {
    switch (mode) {
      case 'material': return null;
      case 'wireframe': return (this.wireframe ??= new MeshBasicMaterial({ color: 0xe9e3f5, wireframe: true }));
      case 'normals': return (this.normals ??= new MeshNormalMaterial());
      case 'uv': return (this.uv ??= new MeshBasicMaterial({ map: (this.checker ??= this.makeChecker()) }));
    }
  }
}