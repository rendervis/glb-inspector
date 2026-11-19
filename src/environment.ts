import { PMREMGenerator, type Texture, type WebGLRenderer } from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';

export interface PbrEnvironment {
  texture: Texture;
  /** Releases the prefiltered environment render target. Safe to call more than once. */
  dispose(): void;
}

/**
 * Builds image-based lighting from a procedural room (no downloads). Temporary generator resources
 * (the room's geometries/materials and the PMREM generator) are released before returning; the
 * returned handle owns the resulting render target.
 */
export function createPbrEnvironment(renderer: WebGLRenderer): PbrEnvironment {
  const room = new RoomEnvironment();
  const generator = new PMREMGenerator(renderer);
  try {
    const target = generator.fromScene(room, 0.04);
    let disposed = false;
    return {
      texture: target.texture,
      dispose() {
        if (disposed) return;
        disposed = true;
        target.dispose();
      },
    };
  } finally {
    room.dispose();
    generator.dispose();
  }
}