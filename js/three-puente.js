// Puente para Three r187 WebGPU: expone la compilación WebGPU/TSL en window.THREE para los scripts clásicos.
import * as THREE from 'three/webgpu';
import * as TSL from 'three/tsl';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader as BaseGLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';

class GLTFLoader extends BaseGLTFLoader {
  constructor(manager) {
    super(manager);
    this.setMeshoptDecoder(MeshoptDecoder);
  }
}

window.THREE = Object.assign({}, THREE, { TSL, OrbitControls, GLTFLoader, MeshoptDecoder });
