import {
  Box3,
  DataTexture,
  Matrix4,
  LinearFilter,
  NoColorSpace,
  RGBAFormat,
  UnsignedByteType,
  Vector3,
  MeshStandardNodeMaterial
} from 'three/webgpu'
import {
  Fn, float, vec2, vec4, uniform, texture, select,
  positionWorld, positionLocal, clamp, mix, max, smoothstep,
  materialColor, materialRoughness
} from 'three/tsl'
import { convertirANodeMaterial } from '../../../../tsl-ayuda.js'
import { surveyInverse, updateSurveyWorld } from '../rigid.js'

const DEFAULT_BAND = 0.23
const FIELD_STEP = 0.105
const MAX_FIELD_SAMPLES = 65536
const MAX_FIELD_SIDE = 512
const EMPTY_BYTES = new Uint8Array([0, 0, 0, 255])

function validateWaterAt(waterAt) {
  if (Number.isFinite(waterAt) || typeof waterAt === 'function') return
  throw new TypeError('waterAt must be a finite water level or an (x, z) function.')
}

function validateOptions(options) {
  if (options == null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('options must be an object.')
  }
  const band = options.band ?? DEFAULT_BAND
  const strength = options.strength ?? 1
  if (!Number.isFinite(band) || band < 0) {
    throw new RangeError('band must be finite and non-negative.')
  }
  if (!Number.isFinite(strength) || strength < 0 || strength > 1) {
    throw new RangeError('strength must be between 0 and 1.')
  }
  return { band, strength }
}

function makeTexture(data, width, height, name) {
  const texture = new DataTexture(data, width, height, RGBAFormat, UnsignedByteType)
  texture.name = name
  texture.colorSpace = NoColorSpace
  texture.magFilter = LinearFilter
  texture.minFilter = LinearFilter
  texture.generateMipmaps = false
  texture.unpackAlignment = 1
  texture.needsUpdate = true
  return texture
}

function localBoundsFor(geometry) {
  const position = geometry?.getAttribute?.('position')
  const bounds = new Box3().makeEmpty()
  if (!position || position.count === 0) return bounds

  const point = new Vector3()
  for (let i = 0; i < position.count; i++) {
    point.set(position.getX(i), position.getY(i), position.getZ(i))
    bounds.expandByPoint(point)
  }
  return bounds
}

function validBounds(bounds) {
  return !bounds.isEmpty() && [
    bounds.min.x, bounds.min.y, bounds.min.z,
    bounds.max.x, bounds.max.y, bounds.max.z
  ].every(Number.isFinite)
}

function surveyBoundsFor(mesh, localBounds, worldToLocal) {
  const bounds = new Box3().makeEmpty()
  const matrix = worldToLocal ? new Matrix4().multiplyMatrices(worldToLocal, mesh.matrixWorld) : mesh.matrixWorld
  if (validBounds(localBounds)) {
    if (mesh.isInstancedMesh && mesh.count > 0) {
      const instance = new Matrix4()
      const worldInstance = new Matrix4()
      for (let i = 0; i < mesh.count; i++) {
        mesh.getMatrixAt(i, instance)
        worldInstance.multiplyMatrices(matrix, instance)
        bounds.union(localBounds.clone().applyMatrix4(worldInstance))
      }
    } else {
      bounds.copy(localBounds).applyMatrix4(matrix)
    }
  }

  if (!validBounds(bounds)) {
    _worldPoint.setFromMatrixPosition(matrix)
    bounds.set(_worldPoint.clone().addScalar(-0.05), _worldPoint.clone().addScalar(0.05))
  }

  // Flat or line-like meshes still need a non-zero texture domain. A small
  // symmetric margin keeps the callback centred on the member.
  for (const axis of ['x', 'z']) {
    if (bounds.max[axis] - bounds.min[axis] < 1e-4) {
      bounds.min[axis] -= 0.05
      bounds.max[axis] += 0.05
    }
  }
  if (bounds.max.y - bounds.min.y < 1e-4) {
    bounds.min.y -= 0.05
    bounds.max.y += 0.05
  }
  return bounds
}

const _worldPoint = new Vector3()

function gridSize(extent) {
  // Two end samples smear a shoreline across the entire face of a narrow
  // member. Preserve at least eight cells across a post or thin rail.
  return Math.min(MAX_FIELD_SIDE, Math.max(9, Math.ceil(extent / FIELD_STEP) + 1))
}

function sampleField(meshState, waterAt, band) {
  meshState.localBounds ??= localBoundsFor(meshState.mesh.geometry)
  const bounds = surveyBoundsFor(meshState.mesh, meshState.localBounds, meshState.worldToLocal)
  let width = gridSize(bounds.max.x - bounds.min.x)
  let height = gridSize(bounds.max.z - bounds.min.z)
  if (width * height > MAX_FIELD_SAMPLES) {
    const scale = Math.sqrt(MAX_FIELD_SAMPLES / (width * height))
    width = Math.max(2, Math.floor(width * scale))
    height = Math.max(2, Math.floor(height * scale))
    while (width * height > MAX_FIELD_SAMPLES) {
      if (width >= height) width--
      else height--
    }
  }

  // Extend the encoded range past both dry and saturated limits so clamping
  // a far-away water value cannot turn a dry surface into a wet one (or vice
  // versa). The shader only needs exact heights within the damp band.
  const yPad = Math.max(0.1, band * 0.5)
  const minY = bounds.min.y - band - yPad
  const maxY = bounds.max.y + band + yPad
  const heightRange = maxY - minY
  const data = new Uint8Array(width * height * 4)

  for (let j = 0; j < height; j++) {
    const z = bounds.min.z + (bounds.max.z - bounds.min.z) * j / (height - 1)
    for (let i = 0; i < width; i++) {
      const x = bounds.min.x + (bounds.max.x - bounds.min.x) * i / (width - 1)
      const waterY = waterAt(x, z)
      if (waterY !== null && !Number.isFinite(waterY)) {
        throw new TypeError('waterAt must return a finite height or null.')
      }
      const valid = waterY !== null
      const clampedY = valid ? Math.min(maxY, Math.max(minY, waterY)) : minY
      const encoded = valid
        ? Math.round((clampedY - minY) / heightRange * 65535)
        : 0
      const offset = (j * width + i) * 4
      data[offset] = encoded >>> 8
      data[offset + 1] = encoded & 255
      data[offset + 2] = valid ? 255 : 0
      data[offset + 3] = 255
    }
  }

  return {
    data,
    width,
    height,
    bounds: new Float32Array([
      bounds.min.x,
      bounds.min.z,
      bounds.max.x - bounds.min.x,
      bounds.max.z - bounds.min.z
    ]),
    heightRange: new Float32Array([minY, maxY])
  }
}

function createEmptyTexture() {
  return makeTexture(EMPTY_BYTES, 1, 1, 'KonstruktJS wetness: empty field')
}

function patchMaterial(material, uniforms) {
  const mat = convertirANodeMaterial(material, MeshStandardNodeMaterial)
  const local = !!uniforms.uKJSWetModelToLocal
  const uMode = uniform(uniforms.uKJSWetMode.value).onFrameUpdate(() => uniforms.uKJSWetMode.value)
  const uLevel = uniform(uniforms.uKJSWetLevel.value).onFrameUpdate(() => uniforms.uKJSWetLevel.value)
  const uBand = uniform(uniforms.uKJSWetBand.value).onFrameUpdate(() => uniforms.uKJSWetBand.value)
  const uStrength = uniform(uniforms.uKJSWetStrength.value).onFrameUpdate(() => uniforms.uKJSWetStrength.value)
  const uBounds = uniform(new Float32Array(uniforms.uKJSWetBounds.value)).onFrameUpdate(() => uniforms.uKJSWetBounds.value)
  const uSize = uniform(new Float32Array(uniforms.uKJSWetSize.value)).onFrameUpdate(() => uniforms.uKJSWetSize.value)
  const uHeightRange = uniform(new Float32Array(uniforms.uKJSWetHeightRange.value)).onFrameUpdate(() => uniforms.uKJSWetHeightRange.value)
  const tField = texture(uniforms.uKJSWetField.value).onRenderUpdate(() => {
    tField.value = uniforms.uKJSWetField.value
  })
  const uToLocal = local
    ? uniform(uniforms.uKJSWetModelToLocal.value).onFrameUpdate(() => uniforms.uKJSWetModelToLocal.value)
    : null

  const worldPos = uToLocal ? uToLocal.mul(vec4(positionLocal, 1.0)).xyz : positionWorld

  const wetFactor = Fn(() => {
    const uvRaw = clamp(worldPos.xz.sub(uBounds.xy).div(max(uBounds.zw, vec2(0.000001))), vec2(0.0), vec2(1.0))
    const at = uvRaw.mul(uSize.sub(1.0)).add(0.5).div(max(uSize, vec2(1.0)))
    const cell = tField.sample(at).rgb
    const hDec = cell.r.mul(256.0).add(cell.g).div(max(cell.b, 0.000001).mul(257.0))
    const hField = mix(uHeightRange.x, uHeightRange.y, hDec)
    const waterY = select(uMode.lessThan(0.5), uLevel, hField)
    const valid = select(uMode.lessThan(0.5), float(1.0), cell.b)
    const dist = worldPos.y.sub(waterY)
    const transition = max(uBand, 0.000001)
    const damp = float(1.0).sub(smoothstep(0.0, transition, dist))
    return clamp(damp.mul(valid).mul(uStrength), 0.0, 1.0)
  })()

  mat.colorNode = materialColor.rgb.mul(float(1.0).sub(wetFactor.mul(0.24)))
  mat.roughnessNode = mix(materialRoughness, max(0.14, materialRoughness.mul(0.68)), wetFactor)
  mat.userData = mat.userData || {}
  mat.userData.tslTipo = 'konstruktjs-wetness-v1' + (local ? '-local' : '')
  mat.needsUpdate = true
  return mat
}

function createUniforms(band, strength, emptyTexture, initialWaterAt) {
  return {
    uKJSWetMode: { value: typeof initialWaterAt === 'function' ? 1 : 0 },
    uKJSWetLevel: { value: Number.isFinite(initialWaterAt) ? initialWaterAt : 0 },
    uKJSWetBand: { value: band },
    uKJSWetStrength: { value: strength },
    uKJSWetField: { value: emptyTexture },
    uKJSWetBounds: { value: new Float32Array([0, 0, 1, 1]) },
    uKJSWetSize: { value: new Float32Array([1, 1]) },
    uKJSWetHeightRange: { value: new Float32Array([0, 1]) }
  }
}

/**
 * Darken standard-material surfaces near a water surface in the survey frame.
 * Numeric levels are uniform-only. Callback fields are sampled over each
 * mesh's transformed bounds and smoothly filtered per fragment.
 */
export function createWetness(root, waterAt, options = {}) {
  return installWetness(root, waterAt, options, (source, uniforms, _listeners, toLocal) => {
    const clone = source.clone()
    const render = source.onBeforeRender
    clone.onBeforeRender = !toLocal ? render : function (renderer, scene, camera, geometry, object, group) {
      if (render) render.call(this, renderer, scene, camera, geometry, object, group)
      toLocal(object)
    }
    return patchMaterial(clone, uniforms)
  })
}

export function installWetness(root, waterAt, options, decorate) {
  if (!root?.isObject3D || typeof root.traverse !== 'function') {
    throw new TypeError('root must be a Three.js Object3D.')
  }
  validateWaterAt(waterAt)
  const { band, strength } = validateOptions(options)
  const worldToLocal = surveyInverse(options.localToWorld)

  updateSurveyWorld(root)
  const meshStates = []
  root.traverse(object => {
    if (!object.isMesh) return
    const originalMaterial = object.material
    const sourceMaterials = Array.isArray(originalMaterial) ? originalMaterial : [originalMaterial]
    if (!sourceMaterials.some(material => material?.isMeshStandardMaterial)) return
    meshStates.push({
      mesh: object,
      originalMaterial,
      sourceMaterials,
      localBounds: null, worldToLocal,
      uniforms: null,
      clones: [], sync: [],
      installedMaterial: null,
      fieldTexture: null
    })
  })
  if (meshStates.length === 0) {
    throw new TypeError('root must contain at least one MeshStandardMaterial or MeshPhysicalMaterial.')
  }

  const initialFields = typeof waterAt === 'function'
    ? meshStates.map(state => sampleField(state, waterAt, band))
    : null
  const emptyTexture = createEmptyTexture()
  const stagedTextures = []
  const installed = []
  let disposed = false

  try {
    for (let i = 0; i < meshStates.length; i++) {
      const state = meshStates[i]
      state.uniforms = createUniforms(band, strength, emptyTexture, waterAt)
      // Cancel the scene origin in double precision before the vertex shader.
      // A 6 cm member at planet radius can fit inside a single Float32 step.
      let toLocal
      if (worldToLocal) {
        const matrix = new Matrix4()
        toLocal = mesh => matrix.multiplyMatrices(worldToLocal, mesh.matrixWorld)
        state.uniforms.uKJSWetModelToLocal = { value: toLocal(state.mesh) }
      }
      if (initialFields) {
        const field = initialFields[i]
        const texture = makeTexture(field.data, field.width, field.height, 'KonstruktJS wetness: ' + state.mesh.name)
        state.fieldTexture = texture
        state.uniforms.uKJSWetField.value = texture
        state.uniforms.uKJSWetBounds.value.set(field.bounds)
        state.uniforms.uKJSWetSize.value.set([field.width, field.height])
        state.uniforms.uKJSWetHeightRange.value.set(field.heightRange)
        stagedTextures.push(texture)
      }
      const patchedMaterials = state.sourceMaterials.map(source => {
        if (!source?.isMeshStandardMaterial) return source
        const clone = decorate(source, state.uniforms, state.sync, toLocal)
        state.clones.push(clone)
        return clone
      })
      state.installedMaterial = Array.isArray(state.originalMaterial) ? patchedMaterials : patchedMaterials[0]
      state.mesh.material = state.installedMaterial
      installed.push(state)
    }
  } catch (error) {
    for (const state of installed) state.mesh.material = state.originalMaterial
    for (const state of meshStates) for (const clone of state.clones) clone.dispose()
    for (const texture of stagedTextures) texture.dispose()
    emptyTexture.dispose()
    throw error
  }

  let currentWaterAt = waterAt

  function update(nextWaterAt) {
    if (disposed) throw new Error('Cannot update disposed wetness.')
    if (nextWaterAt === undefined) nextWaterAt = currentWaterAt
    validateWaterAt(nextWaterAt)

    if (typeof nextWaterAt === 'number') {
      for (const state of meshStates) {
        state.uniforms.uKJSWetMode.value = 0
        state.uniforms.uKJSWetLevel.value = nextWaterAt
        state.uniforms.uKJSWetField.value = emptyTexture
        for(const sync of state.sync)sync()
        if (state.fieldTexture) {
          state.fieldTexture.dispose()
          state.fieldTexture = null
        }
      }
      currentWaterAt = nextWaterAt
      return api
    }

    // Sample all callback fields before changing any uniforms, so invalid
    // callback output cannot leave a partially updated group.
    updateSurveyWorld(root)
    const fields = meshStates.map(state => sampleField(state, nextWaterAt, band))
    const stagedTextures = []
    const newTextures = []
    try {
      for (let i = 0; i < meshStates.length; i++) {
        const state = meshStates[i]
        const field = fields[i]
        const reusable = state.fieldTexture &&
          state.fieldTexture.image.width === field.width &&
          state.fieldTexture.image.height === field.height
        const texture = reusable
          ? state.fieldTexture
          : makeTexture(field.data, field.width, field.height, 'KonstruktJS wetness: ' + state.mesh.name)
        if (!reusable) newTextures.push(texture)
        stagedTextures.push({ state, field, texture, reusable })
      }
    } catch (error) {
      for (const texture of newTextures) texture.dispose()
      throw error
    }

    for (const { state, field, texture, reusable } of stagedTextures) {
      const previous = state.fieldTexture
      if (reusable) texture.image.data.set(field.data)
      texture.needsUpdate = true
      state.uniforms.uKJSWetMode.value = 1
      state.uniforms.uKJSWetField.value = texture
      state.uniforms.uKJSWetBounds.value.set(field.bounds)
      state.uniforms.uKJSWetSize.value.set([field.width, field.height])
      state.uniforms.uKJSWetHeightRange.value.set(field.heightRange)
      state.fieldTexture = texture
      for(const sync of state.sync)sync()
      if (previous && previous !== texture) previous.dispose()
    }
    currentWaterAt = nextWaterAt
    return api
  }

  function dispose() {
    if (disposed) return
    disposed = true
    for (const state of meshStates) {
      if (state.mesh.material === state.installedMaterial) state.mesh.material = state.originalMaterial
      for (const clone of state.clones) clone.dispose()
      state.clones.length = 0
      if (state.fieldTexture) {
        state.fieldTexture.dispose()
        state.fieldTexture = null
      }
    }
    emptyTexture.dispose()
  }

  const api = { update, dispose }
  return api
}
