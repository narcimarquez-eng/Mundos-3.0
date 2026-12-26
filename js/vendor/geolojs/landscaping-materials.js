// Landscaping materials V5: metric triplanar projection with correct
// normal-map reconstruction (world-space Whiteout blend, axis-specific sign
// handling) and a directional sandstone bedding coordinate.
// Project-generated maps from assets/landscaping-v3; no third-party scans.

import * as THREE_MOD from 'three/webgpu';
import {
  Fn, float, vec2, vec3, vec4, uniform, texture,
  positionWorld, normalWorldGeometry, cameraViewMatrix,
  abs, pow, max, sin, normalize, transformNormalToView, materialColor, materialRoughness
} from 'three/tsl';

function prepare(THREE, textureObj, color, anisotropy) {
  textureObj.wrapS = textureObj.wrapT = THREE.RepeatWrapping;
  textureObj.colorSpace = color ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  textureObj.anisotropy = anisotropy;
  textureObj.needsUpdate = true;
  return textureObj;
}

export function addTriplanarProjection(material, { metresPerTile, normalStrength = 1.6, strata = 0 }) {
  const uTriScale = uniform(1 / metresPerTile);
  const uTriNormalStrength = uniform(normalStrength);
  const uStrataAmp = uniform(strata ? 0.16 : 0);
  const uStrataFreq = uniform(1 / 0.44);
  const wPos = positionWorld;
  const wN = normalize(normalWorldGeometry);
  const triWeights = () => {
    const w = pow(abs(wN), vec3(4.0));
    return w.div(max(w.x.add(w.y).add(w.z), 0.0001));
  };
  const uvX = wPos.zy.mul(uTriScale);
  const uvY = wPos.xz.mul(uTriScale);
  const uvZ = wPos.xy.mul(uTriScale);

  if (material.map) {
    const tMap = texture(material.map);
    material.colorNode = Fn(() => {
      const tw = triWeights();
      const triColor = tMap.sample(uvX).mul(tw.x)
        .add(tMap.sample(uvY).mul(tw.y))
        .add(tMap.sample(uvZ).mul(tw.z)).toVar();
      if (strata) {
        const layer = wPos.y.mul(uStrataFreq)
          .add(sin(wPos.x.mul(0.61)).mul(0.22))
          .add(sin(wPos.z.mul(0.47)).mul(0.18));
        const band = sin(layer.mul(6.28318)).mul(0.5).add(sin(layer.mul(12.566).add(1.7)).mul(0.24));
        const sideness = float(1.0).sub(tw.y);
        triColor.rgb.mulAssign(float(1.0).add(band.mul(uStrataAmp).mul(sideness)));
      }
      return triColor.rgb.mul(material.color ? uniform(material.color) : vec3(1.0));
    })();
  }
  if (material.roughnessMap) {
    const tRough = texture(material.roughnessMap);
    const uRough = uniform(material.roughness != null ? material.roughness : 1.0);
    material.roughnessNode = Fn(() => {
      const tw = triWeights();
      return tRough.sample(uvX).g.mul(tw.x)
        .add(tRough.sample(uvY).g.mul(tw.y))
        .add(tRough.sample(uvZ).g.mul(tw.z))
        .mul(uRough);
    })();
  }
  if (material.normalMap) {
    const tNorm = texture(material.normalMap);
    material.normalNode = Fn(() => {
      const twN = triWeights();
      const tnxRaw = tNorm.sample(uvX).xyz.mul(2.0).sub(1.0);
      const tnyRaw = tNorm.sample(uvY).xyz.mul(2.0).sub(1.0);
      const tnzRaw = tNorm.sample(uvZ).xyz.mul(2.0).sub(1.0);
      const tnx = vec3(tnxRaw.xy.mul(uTriNormalStrength).add(wN.zy), abs(tnxRaw.z).mul(wN.x));
      const tny = vec3(tnyRaw.xy.mul(uTriNormalStrength).add(wN.xz), abs(tnyRaw.z).mul(wN.y));
      const tnz = vec3(tnzRaw.xy.mul(uTriNormalStrength).add(wN.xy), abs(tnzRaw.z).mul(wN.z));
      const blended = normalize(tnx.zyx.mul(twN.x).add(tny.xzy.mul(twN.y)).add(tnz.xyz.mul(twN.z)));
      return transformNormalToView(blended);
    })();
  }
  material.userData = material.userData || {};
  material.userData.projection = 'metric-triplanar-v5';
  material.userData.tslTipo = 'landscaping-triplanar-v5';
  return material;
}

export function createTriplanarWeightsMaterial(THREE) {
  const MatBasic = (THREE && THREE.MeshBasicNodeMaterial) || THREE_MOD.MeshBasicNodeMaterial;
  const m = new MatBasic({ name: 'landscaping-v9-weights-debug' });
  m.colorNode = Fn(() => {
    const w = pow(abs(normalize(normalWorldGeometry)), vec3(4.0));
    return w.div(max(w.x.add(w.y).add(w.z), 0.0001));
  })();
  m.userData.tslTipo = 'landscaping-v9-weights-debug';
  return m;
}

export async function createLandscapingTriplanarMaterialsV5(THREE, renderer) {
  const manifest = await fetch('./assets/rock-materials/material-manifest.json').then(r => {
    if (!r.ok) throw new Error(`Material manifest ${r.status}`);
    return r.json();
  });
  const loader = new THREE.TextureLoader();
  const maxAniso = (renderer && typeof renderer.getMaxAnisotropy === 'function'
    ? renderer.getMaxAnisotropy()
    : (renderer && renderer.capabilities && typeof renderer.capabilities.getMaxAnisotropy === 'function'
      ? renderer.capabilities.getMaxAnisotropy()
      : 8)) || 8;
  const anisotropy = Math.min(8, maxAniso);
  const materials = new Map();
  const textures = [];
  const MatStd = THREE.MeshStandardNodeMaterial || THREE_MOD.MeshStandardNodeMaterial;
  for (const recipe of manifest.assets) {
    const [map, roughnessMap, normalMap] = await Promise.all([
      loader.loadAsync(recipe.imgUrl),
      loader.loadAsync(recipe.roughnessUrl),
      loader.loadAsync(recipe.normalUrl)
    ]);
    textures.push(map, roughnessMap, normalMap);
    prepare(THREE, map, true, anisotropy);
    prepare(THREE, roughnessMap, false, anisotropy);
    prepare(THREE, normalMap, false, anisotropy);
    const type = recipe.id.replace('landscape_rock_', '');
    const make = role => {
      const material = new MatStd({
        name: `${recipe.id}:triplanar-v5:${role}`,
        color: '#ffffff', map, roughnessMap, normalMap,
        roughness: recipe.roughness, metalness: 0,
        side: THREE.FrontSide
      });
      addTriplanarProjection(material, {
        metresPerTile: recipe.tileScaleM,
        normalStrength: Math.min(1.6, recipe.normalStrength),
        strata: type === 'sandstone' ? 1 : 0
      });
      material.userData.source = 'project-generated-gptimage-material';
      material.userData.metresPerTile = recipe.tileScaleM;
      material.userData.normalStrength = Math.min(1.6, recipe.normalStrength);
      return material;
    };
    materials.set(`${type}:cliff`, make('cliff'));
    materials.set(`${type}:rocks`, make('rocks'));
  }
  return {
    get(type, role = 'cliff') { return materials.get(`${type}:${role}`) || materials.get(`granite:${role}`); },
    all() { return [...materials.values()]; },
    dispose() { materials.forEach(m => m.dispose()); textures.forEach(t => t.dispose()); }
  };
}
