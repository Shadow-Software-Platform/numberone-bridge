import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(SCRIPT_DIR, '..');
const OUT_DIR = path.join(ROOT_DIR, 'dist', 'ui-vendor');
const OUT_FILE = path.join(OUT_DIR, 'three-runtime.js');

const ENTRY_SOURCE = `
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';

export {
  THREE,
  OrbitControls,
  EffectComposer,
  RenderPass,
  UnrealBloomPass,
  OutputPass,
  RoundedBoxGeometry
};
`;

async function buildThreeVendor() {
  await fsp.mkdir(OUT_DIR, { recursive: true });
  await esbuild.build({
    stdin: {
      contents: ENTRY_SOURCE,
      resolveDir: ROOT_DIR,
      sourcefile: 'three-runtime-entry.js',
      loader: 'js'
    },
    bundle: true,
    minify: true,
    format: 'esm',
    target: ['es2022'],
    outfile: OUT_FILE,
    legalComments: 'none'
  });
}

buildThreeVendor().catch((err) => {
  console.error('Failed to bundle Three.js UI vendor runtime:', err);
  process.exit(1);
});
