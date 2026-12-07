/**
 * 材质工厂 —— 从插件 src/client/whale/materials.ts 逐字移植。
 * 身体那套 GLSL 遮罩着色器原样保留，一个字没改。
 */

import * as THREE from 'three'

import { CFG } from './config.js'

/** 身体材质：蓝白遮罩由 mid/radius 纹理驱动。 */
export function createBodyMaterial(mrTex, bb) {
  const bodyMat = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide })
  bodyMat.extensions = { derivatives: true }
  bodyMat.onBeforeCompile = (sh) => {
    sh.uniforms.uMR = { value: mrTex }
    sh.uniforms.uMin = { value: bb.min.x }
    sh.uniforms.uMax = { value: bb.max.x }
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vPos;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvPos = position;')
    sh.fragmentShader = sh.fragmentShader
      .replace(
        '#include <common>',
        '#include <common>\nvarying vec3 vPos;\nuniform sampler2D uMR;\nuniform float uMin, uMax;',
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
        {
          float u = clamp((vPos.x - uMin) / (uMax - uMin), 0.0, 1.0);
          float midY = texture2D(uMR, vec2(u, 0.5)).r;
          float ang = 3.14159265 - abs(atan(vPos.z, vPos.y - midY));
          float baseScale = 0.77 * 1.1;
          float uCenter = 0.28, uHalf = 0.245 * baseScale, angMax = 0.84 * baseScale;
          float headFactor = 1.0 - smoothstep(0.18, 0.52, u);
          float angMaxAdjusted = angMax * (1.0 + 0.7 * headFactor);
          float uu = (0.16 + 0.49 * u - uCenter) / uHalf;
          float nn = ang / angMaxAdjusted;
          float rr = uu * uu + nn * nn;
          float tailZone = smoothstep(0.40, 0.58, u) * (1.0 - smoothstep(0.80, 0.86, u));
          float peak = 0.78, bumpWidth = 0.11, bumpStrength = 1.0;
          float d = nn - peak;
          float bump = tailZone * bumpStrength * exp(-d*d / (bumpWidth*bumpWidth));
          float threshold = 1.0 + bump;
          float aa = fwidth(rr) * 1.2 + 2e-4;
          float a = 1.0 - smoothstep(threshold - aa, threshold + aa, rr);
          diffuseColor.rgb = mix(vec3(0.302, 0.420, 0.996), vec3(1.0), a);
        }`,
      )
  }
  return bodyMat
}

/** 白色眉斑材质（双面，polygonOffset 防 z-fight）。 */
export function createBrowMaterial() {
  return new THREE.MeshBasicMaterial({
    color: CFG.COLOR_WHITE,
    side: THREE.DoubleSide,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  })
}

/** 白色眼睛材质；opacity 用于眨眼/睡眠/报错动画。 */
export function createEyeMaterial() {
  return new THREE.MeshBasicMaterial({
    color: CFG.COLOR_WHITE,
    side: THREE.DoubleSide,
    polygonOffset: true,
    polygonOffsetFactor: -3,
    polygonOffsetUnits: -3,
    transparent: true,
    opacity: 1.0,
  })
}

/** 鳍和尾的扁平材质。 */
export function createFinMaterial(color) {
  return new THREE.MeshBasicMaterial({ color, side: THREE.DoubleSide })
}
