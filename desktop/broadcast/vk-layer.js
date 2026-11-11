'use strict';
// Installs the Vulkan implicit layer under the user profile. The loader only
// enables it when OB_VKCAPTURE=1. The game is otherwise unchanged.

const fs = require('fs');
const os = require('os');
const path = require('path');

const LAUNCH_OPTION = 'OB_VKCAPTURE=1 %command%';
const LAYER_NAME = 'VK_LAYER_OB_vkcapture';

function manifestFor(libraryPath) {
  return {
    file_format_version: '1.0.0',
    layer: {
      name: LAYER_NAME,
      type: 'GLOBAL',
      library_path: libraryPath,
      api_version: '1.2.0',
      implementation_version: '1',
      description: 'Off-Brand Stream Tools game capture',
      enable_environment: { OB_VKCAPTURE: '1' },
      functions: { vkNegotiateLoaderLayerInterfaceVersion: 'vkNegotiateLoaderLayerInterfaceVersion' },
    },
  };
}

function installVulkanLayer({ home = os.homedir(), sourceSo } = {}) {
  const libDir = path.join(home, '.local', 'lib');
  const layerDir = path.join(home, '.local', 'share', 'vulkan', 'implicit_layer.d');
  fs.mkdirSync(libDir, { recursive: true });
  fs.mkdirSync(layerDir, { recursive: true });
  const destSo = path.join(libDir, 'libob_vkcapture.so');
  const bundled = sourceSo || path.join(__dirname, 'libob_vkcapture.so');
  let copied = false;
  if (fs.existsSync(bundled)) {
    fs.copyFileSync(bundled, destSo);
    copied = true;
  }
  const manifestPath = path.join(layerDir, 'ob_vkcapture.json');
  const manifest = manifestFor(destSo);
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  return { manifestPath, destSo, copied, launch: LAUNCH_OPTION };
}

module.exports = { LAUNCH_OPTION, LAYER_NAME, manifestFor, installVulkanLayer };
