import * as xb from 'xrblocks';
import { StudioCapabilityEngine } from './studio/capabilityEngine.ts';
import { Studio3DScene } from './studio/studio3DScene.ts';
import { StudioUIController } from './studio/uiController.ts';

/**
 * ChatCLI-Studio entry point.
 * XR Blocks owns the WebGLRenderer, scene, camera, and single animation loop,
 * mounted directly inside the central viewport pane with zero blocking splash screen.
 */
document.addEventListener('DOMContentLoaded', () => {
  const root = document.getElementById('root');
  if (!root) return;

  const engine = new StudioCapabilityEngine();
  const ui = new StudioUIController(root, engine);

  const sceneScript = new Studio3DScene(
    () => engine.getState(),
    () => ui.get3DViewportEl(),
    (elapsedSec) => ui.tickPreview(elapsedSec)
  );

  const options = new xb.Options();
  options.canvas = ui.get3DCanvas();
  options.xrButton.enabled = false;
  options.enableSimulator = false;

  xb.add(sceneScript);
  void xb.init(options);

  window.addEventListener('beforeunload', () => {
    ui.dispose();
    engine.dispose();
  });
});
