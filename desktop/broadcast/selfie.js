'use strict';
// MediaPipe selfie-segmentation landscape model, 256x144, Apache-2.0.
// It runs on the face camera only. The capture card is never passed in.
const fs = require('fs');
const path = require('path');

const MODEL_W = 256;
const MODEL_H = 144;
const MODEL_FILE = path.join(__dirname, 'models', 'selfie_segmentation_landscape.onnx');

let sessionPromise = null;
let lastMs = null;

function wasmDir() {
  const dist = path.join(__dirname, '../../node_modules/onnxruntime-web/dist');
  const unpacked = dist.replace(`${path.sep}app.asar${path.sep}`, `${path.sep}app.asar.unpacked${path.sep}`);
  return fs.existsSync(path.join(unpacked, 'ort-wasm-simd-threaded.wasm')) ? unpacked : dist;
}

async function loadSession() {
  if (!fs.existsSync(MODEL_FILE)) {
    throw Object.assign(new Error('The face-camera cutout model file is missing.'), { code: 'NO_MODEL' });
  }
  const ort = require('onnxruntime-web');
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.wasmPaths = wasmDir() + path.sep;
  const model = fs.readFileSync(MODEL_FILE);
  return ort.InferenceSession.create(model, { executionProviders: ['wasm'] });
}

function session() {
  if (!sessionPromise) {
    sessionPromise = loadSession().catch((e) => { sessionPromise = null; throw e; });
  }
  return sessionPromise;
}

async function segmentPerson(rgb) {
  if (!rgb || rgb.length !== MODEL_W * MODEL_H * 3) {
    throw Object.assign(new Error('The face frame is not 256x144 RGB.'), { code: 'BAD_FACE_FRAME' });
  }
  const ort = require('onnxruntime-web');
  const ready = await session();
  const data = new Float32Array(rgb.length);
  for (let i = 0; i < rgb.length; i++) data[i] = rgb[i];
  const t0 = Date.now();
  const out = await ready.run({ 'input_1:0': new ort.Tensor('float32', data, [1, MODEL_H, MODEL_W, 3]) });
  lastMs = Date.now() - t0;
  const back = out.segment_back.data;
  const person = new Float32Array(back.length);
  for (let i = 0; i < back.length; i++) {
    const v = 1 - back[i];
    person[i] = v < 0 ? 0 : v > 1 ? 1 : v;
  }
  return person;
}

function status() {
  return {
    available: fs.existsSync(MODEL_FILE),
    appliesTo: 'face-camera',
    notAppliedTo: 'capture-card',
    input: `${MODEL_W}x${MODEL_H}`,
    lastMs,
    license: 'Apache-2.0 MediaPipe selfie_segmenter landscape, 256x144. This build runs it in-process on WASM. A GPU delegate is not enabled here.',
    note: 'Cutout runs on the face camera only, at 256x144, then the mask is enlarged. The capture card is not segmented. Hair, fingers, and motion were not measured here. This is not a claim of NVIDIA Broadcast quality.',
  };
}

module.exports = { MODEL_W, MODEL_H, segmentPerson, session, status, lastMs: () => lastMs };
