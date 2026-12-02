import { rmSync, writeFileSync } from "node:fs";

/** One id per build: embedded in the app and written to dist/version.json, so an open page can tell that a newer build was deployed. */
const BUILD_ID = new Date().toISOString();
function writeVersion(): Plugin {
  let outDir = "dist";
  return {
    name: "write-version",
    apply: "build",
    configResolved(config) { outDir = join(config.root, config.build.outDir); },
    closeBundle() { writeFileSync(join(outDir, "version.json"), JSON.stringify({ build: BUILD_ID })); },
  };
}
import { join, resolve } from "node:path";
import { defineConfig, type Plugin } from "vite";

/**
 * The 1.3 MB source artwork lives in public/ so the repository keeps the original, but only the optimized WebP files are
 * delivered: the source is removed from dist/ after the build.
 */
function removeSourceArtwork(): Plugin {
  let outDir = "dist";
  return {
    name: "remove-source-artwork",
    apply: "build",
    configResolved(config) {
      outDir = join(config.root, config.build.outDir);
    },
    closeBundle() {
      rmSync(join(outDir, "assets", "haunted-lab-header.png"), { force: true });
    },
  };
}

export default defineConfig({
  publicDir: "public",
  plugins: [removeSourceArtwork(), writeVersion()],
  define: { __BUILD_ID__: JSON.stringify(process.env.NODE_ENV === "production" || process.argv.includes("build") ? BUILD_ID : "dev") },
  resolve: {
    // See src/optimize/transform/stubs/ndarray-pixels.ts: keeps sharp and the canvas decoder out of the bundle.
    alias: { "ndarray-pixels": resolve(__dirname, "src/optimize/transform/stubs/ndarray-pixels.ts") },
  },
  // The analysis worker is an ES module worker (it imports the Khronos validator as a module).
  worker: { format: "es" },
  // Vite's dev dependency scan starts at index.html and does not follow worker entries (new Worker(new URL(...))). A package that only
  // a worker (or a lazy import in one) reaches is found late, Vite re-optimises and reloads the page, and the opened model is lost.
  // Every such package is listed here; src/viteDeps.test.ts walks the worker import graphs and fails when one is missing.
  optimizeDeps: { include: ["gltf-validator", "@gltf-transform/core", "@gltf-transform/extensions", "@gltf-transform/functions", "meshoptimizer", "draco3dgltf"] },
  build: {
    outDir: "dist",
    target: "es2022",
  },
});