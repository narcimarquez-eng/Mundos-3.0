// Sombreado de las copas (js/vegetacion.js): en WebGPU/TSL conViento devuelve un NodeMaterial con viento,
// corrección de opacidad en mipmaps y desaturación fría. Este test comprueba que el nodo se aplica a las copas y no al tronco.
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

test('las copas aplican los nodos TSL de viento, opacidad y color; el tronco solo viento', async () => {
  const THREE = await import('three/webgpu');
  const { conViento, COPA } = await import(pathToFileURL(path.join(__dirname, '..', 'js', 'vegetacion.js')).href);
  assert.ok(COPA.value && COPA.value.isVector2, 'COPA.value debe ser un Vector2');
  const mat = new THREE.MeshStandardMaterial({ map: new THREE.Texture() });
  const copa = conViento(mat, { value: 0 }, true);
  assert.strictEqual(copa.isMeshStandardNodeMaterial, true);
  assert.ok(copa.positionNode, 'copa debe tener positionNode');
  assert.ok(copa.colorNode, 'copa debe tener colorNode');
  assert.ok(copa.opacityNode, 'copa con textura debe tener opacityNode');
  assert.ok(copa.normalNode, 'copa debe tener normalNode');
  assert.strictEqual(copa.userData.tslTipo, 'arbol-copa');

  const tronco = conViento(new THREE.MeshStandardMaterial(), { value: 0 }, false);
  assert.strictEqual(tronco.isMeshStandardNodeMaterial, true);
  assert.ok(tronco.positionNode, 'tronco debe tener positionNode');
  assert.strictEqual(tronco.colorNode, null, 'tronco no debe tener colorNode');
  assert.strictEqual(tronco.opacityNode, null, 'tronco no debe tener opacityNode');
  assert.strictEqual(tronco.userData.tslTipo, 'arbol-tronco');
});
