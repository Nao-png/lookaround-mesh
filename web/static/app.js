// Look Around ビューア。
//
// 止まっているとき: 面の画像 6 枚をシェーダーで視線ごとに引く（球に描く。正確）。
// 移動するとき: 今・途中・行き先のパノラマそれぞれのメッシュに自分の面の画像を貼り、カメラを
// その上で動かしながら、いちばん近い 2 枚の描画を重ねて入れ替える（Apple の Look Around と同じ考え方）。
// メッシュは奥行きの段差で引き伸ばされた三角形を除いてある（サーバー側）。抜けた所はステンシルで
// ほかのパノラマのメッシュが近い順に埋め、それでも残った所（空など）だけ、そのパノラマの球が埋める。
//
// 世界座標は three.js の慣習どおり y が上: x = 東、y = 上、z = 南（-z が北）。原点は今のパノラマ。
// サーバーの行列 C は、東・北・上の視線 d を面の局所座標 (x 前, y 横, z 下) に移す（loc = d @ C）。
// 局所座標から u = atan2(y, x)、v = asin(z)、画像の位置 ((u·su + ou + 1) / 2, (v·sv + ov + 1) / 2)（左上原点）。
import * as THREE from 'three';

const CAMERA_HEIGHT = 2.3;      // 地面からのカメラの高さ [m]（docs/FORMAT.md の検証で 2.30〜2.32）
const ANIMATE_MAX = 300;        // これより遠い移動は、動かさずに切り替える [m]
const CLICK_MAX = 300;
const LEVEL_MAX = 8;            // 押した地面と移動先のパノラマの標高の差の上限 [m]（別の階の道を選ばない）          // 画面を押して移動できる距離 [m]
const PREFETCH = 6;             // 先に読んでおく隣の数
// 面の画像のズーム（Apple のマップと同じ順番）: 先読みは 7（いちばん粗い。mt/7 の中の画像と同じ）、
// 移動を始めたら進む方向の面だけ 3、着いたら選んだ画質（既定 2）で 6 面すべて。
const Z_PREFETCH = 7, Z_TRAVEL = 3;
const PATH_WAIT = 400;          // 途中のパノラマの位置を聞くのを待つ長さ [ms]
const PATH_MIN_DIST = 5;        // これ未満の移動は A→B で直接補間
const INERTIA_TAU = 240;        // ドラッグ後の慣性の減衰時定数 [ms]
// 画角は水平で持つ（Apple のマップは窓の形によらず水平 75°。全画面 1536×730 と小窓 453×302 で同じだった）
const FOV_DEFAULT = 75, FOV_MIN = 25, FOV_MAX = 90, VFOV_MAX = 90;   // VFOV_MAX: 縦長の窓で縦に広がりすぎない上限
const PITCH_MIN = -45, PITCH_MAX = 90;      // Apple のマップと同じ（下は 45°、上は真上まで）
const $ = id => document.getElementById(id);

// ---- 描画の土台 --------------------------------------------------------------

const renderer = new THREE.WebGLRenderer({ antialias: true, stencil: true });
renderer.autoClear = false;
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.setSize($('pano').clientWidth, $('pano').clientHeight);
renderer.outputColorSpace = THREE.SRGBColorSpace;
$('pano').appendChild(renderer.domElement);
const maxAniso = renderer.capabilities.getMaxAnisotropy();

const camera = new THREE.PerspectiveCamera(50, $('pano').clientWidth / Math.max(1, $('pano').clientHeight), 0.05, 2000);
const blank = new THREE.DataTexture(new Uint8Array([16, 18, 20, 255]), 1, 1);
blank.needsUpdate = true;
const sphereGeo = new THREE.SphereGeometry(1000, 96, 48);

// Apple の画像は Display P3。そのまま sRGB として出すと色が薄くなるので、線形の値で sRGB に直す
// （実物の画面と同じ場面を比べて逆算した行列も、この変換と一致した）
const P3_TO_SRGB = `
      vec3 p3ToSrgb(vec3 c) {
        return max(vec3(0.0), mat3(1.2249, -0.0420, -0.0196, -0.2247, 1.0419, -0.0786, 0.0, 0.0, 1.0979) * c);
      }`;

function sphereMaterial(uniforms) {
  return new THREE.ShaderMaterial({
    uniforms,
    side: THREE.BackSide,
    transparent: true,
    depthWrite: false,
    vertexShader: /* glsl */`
      varying vec3 vDir;
      void main() {
        vDir = position;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: /* glsl */`
      uniform sampler2D tex[6];
      uniform sampler2D prevTex[6];   // 細かい画像に替えた直前の画像（FACE_FADE の間だけ混ぜる）
      uniform float fadeK[6];         // 0 = 前の画像、1 = 今の画像
      uniform mat3 faceM[6];
      uniform vec4 proj[6];
      uniform float ready[6];
      uniform float alpha;
      varying vec3 vDir;
      ${P3_TO_SRGB}

      // 面 i の画像の位置 st（左上原点）と重み。範囲外は重み 0。
      float faceUV(int i, vec3 enu, out vec2 st) {
        vec3 loc = faceM[i] * enu;
        float u = atan(loc.y, loc.x);
        float v = asin(clamp(loc.z, -1.0, 1.0));
        vec4 p = proj[i];
        st = vec2(u * p.x + p.z + 1.0, v * p.y + p.w + 1.0) * 0.5;
        float edge = min(min(st.x, 1.0 - st.x), min(st.y, 1.0 - st.y));
        float inside = step(0.0, edge) * step(0.0, loc.x);
        // 端に近いほど軽く: 面の重なりで継ぎ目をぼかす
        return inside * ready[i] * (0.002 + smoothstep(0.0, 0.04, edge));
      }

      void main() {
        vec3 d = normalize(vDir);
        vec3 enu = vec3(d.x, -d.z, d.y);
        vec3 sum = vec3(0.0);
        float wsum = 0.0;
        vec2 st; float w;
        ${[0, 1, 2, 3, 4, 5].map(i => `
        w = faceUV(${i}, enu, st);
        sum += w * mix(texture2D(prevTex[${i}], vec2(st.x, 1.0 - st.y)).rgb, texture2D(tex[${i}], vec2(st.x, 1.0 - st.y)).rgb, fadeK[${i}]);
        wsum += w;`).join('')}
        vec3 col = wsum > 0.0 ? p3ToSrgb(sum / wsum) : vec3(0.06, 0.07, 0.08);
        gl_FragColor = vec4(col, alpha);
        #include <colorspace_fragment>
      }`,
  });
}

function enuBasis(p) {      // ECEF の位置 p での東・北・上（行）
  const up = new THREE.Vector3(...p).normalize();
  const east = new THREE.Vector3(0, 0, 1).cross(up).normalize();
  const north = up.clone().cross(east);
  return [east, north, up];
}

// ---- 1 枚のパノラマ ------------------------------------------------------------

// 引き伸ばされる所だけ、そのメッシュでは描かない。条件は 3 つすべて:
// - 水平でない面（路面や歩道は描く。路面はどこから見ても形が正しく、足元で抜けるとお椀型の穴になる）
// - 撮影位置から斜めに見えていた面（面と撮影位置からの視線の角度の cos が GRAZE_COS 未満。
//   ガードレール、塀、人や車の横など。数画素の情報しかない）
// - 撮影位置から見た向きと、今のカメラから見た向きが VIEW_ANGLE_MAX 度より違う
// 描かなかった所は、もっと近くで撮ったほかのパノラマのメッシュが埋める
const VIEW_ANGLE_MAX = 28;
const GRAZE_COS = 0.5;        // 面に対して約 30 度より浅く見えていた
const FLAT_UP = 0.85;         // 法線の上向き成分がこれより大きければ水平な面
// 引き伸ばし域: 撮影位置からの視線と面の cos が STRETCH_COS[0] 未満で最大、[1] で 0（NAVER は 0.10〜0.12）。
// そこは画像を最大 STRETCH_LOD 段粗いミップマップで引く（NAVER は 5.5）
const STRETCH_COS = [0.08, 0.16], STRETCH_LOD = 5.5;

// 面の画像の細かさの重み: 同じくらいの条件なら細かい画像の面が勝つ（粗いズーム 7 と 50:50 で混ざって眠くならない）
const resWeight = z => z <= 3 ? 1.0 : (z === 4 ? 0.85 : 0.55);

function meshMaterial(map, mu, z = 99, faceM = null, proj = null) {
  const mat = new THREE.MeshBasicMaterial({ map, side: THREE.DoubleSide });
  mat.userData.uRes = { value: resWeight(z) };      // 面ごとに違うので、パノラマ共通の mu とは別に持つ
  mat.onBeforeCompile = shader => {
    Object.assign(shader.uniforms, mu, { uRes: mat.userData.uRes,
      uFaceM: { value: faceM ?? new THREE.Matrix3() }, uProj: { value: proj ?? new THREE.Vector4() } });
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec3 aNormal;\nvarying vec3 vWorldPos;\nvarying vec3 vWorldNormal;')
      .replace('#include <project_vertex>', `#include <project_vertex>
vWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;
vec3 wn = mat3(modelMatrix) * aNormal;
vWorldNormal = dot(wn, wn) > 1e-12 ? normalize(wn) : vec3(0.0);`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>
varying vec3 vWorldPos;
varying vec3 vWorldNormal;
uniform vec3 uOrigin;
uniform float uMinCos;
uniform float uScoreMode;
uniform float uDistW;
uniform float uRes;
uniform mat3 uFaceM;
uniform vec4 uProj;
float gScore = 1.0;
float gStretch = 0.0;      // 引き伸ばし域（0〜1）。画像を粗いミップマップで引いてぼかす
${P3_TO_SRGB}
float bayer2(vec2 a) {
  vec2 c = floor(mod(a, 2.0));
  return mod(c.x * 2.0 + c.y * 3.0, 4.0);
}
float bayer4(vec2 p) {
  return (4.0 * bayer2(p) + bayer2(floor(p * 0.5)) + 0.5) / 16.0;
}`)
      .replace('void main() {', `void main() {
  vec3 vOrig = vWorldPos - uOrigin;
  vec3 vCam = vWorldPos - cameraPosition;
  float dOrig = length(vOrig);
  float dCam = length(vCam);
  vec3 fromOrigin = vOrig / max(dOrig, 1e-6);
  vec3 fromCamera = vCam / max(dCam, 1e-6);
  vec3 nx = cross(dFdx(vWorldPos), dFdy(vWorldPos));    // 三角形の法線（向きは問わない）
  float nl = length(nx);
  if (uScoreMode > 0.5) {
    // 純粋 US11099722: 水密メッシュに穴を開けず、引き伸ばし・拡大・視線ズレでスコアだけ下げる
    vec3 n = length(vWorldNormal) > 1e-6 ? normalize(vWorldNormal) : (nl > 1e-12 ? nx / nl : -fromCamera);
    bool isFlat = abs(n.y) > ${FLAT_UP.toFixed(2)} && vOrig.y < -0.5;
    float dotOC = dot(fromOrigin, fromCamera);
    if (!isFlat && dotOC < -0.15) discard;
    float cosO = abs(dot(fromOrigin, n)), cosC = abs(dot(fromCamera, n));
    float aniso = min(cosO, cosC) / max(max(cosO, cosC), 1e-3);         // 斜めに見えていた面を正面から見る = 引き伸ばし
    aniso = isFlat ? (0.65 + 0.35 * sqrt(aniso)) : (0.35 + 0.65 * sqrt(aniso));
    float mag = min(1.0, dCam / max(dOrig, 1e-3));                       // 撮影位置より近くで見る = 拡大でぼける
    // 水平でない面（歩道橋の底、木、ガードレール、車の横）は、撮影位置よりずっと近くで見ると大きく引き伸ばされる。
    // 路面より強く下げて、もっと近くで撮ったパノラマへ早めに譲る
    float magW = isFlat ? sqrt(mag) : mag * sqrt(mag);
    float view = pow(clamp(dotOC, 0.0, 1.0), 4.0);                       // 見る向きのずれ
    float nearCam = isFlat ? 1.0 : smoothstep(1.0, 4.0, dCam);           // カメラ至近（4 m 以内）の非水平面のスコアを下げる
    vec3 nf = nl > 1e-12 ? nx / nl : n;
    float stretchPen = isFlat ? 1.0 : smoothstep(0.04, 0.28, abs(dot(fromOrigin, nf))); // ゴムの膜は他パノラマへ譲る
    // NAVER の거리뷰と同じく、撮影位置からほぼ真横に見えていた面（引き伸ばし域）は消さずにぼかす。
    // 他のパノラマにきれいな画素があればスコアでそちらが勝ち、なければぼけた色で埋まる（穴や筋にしない）。
    // 撮影位置から見ているときは元の画像のまま
    if (!isFlat) gStretch = smoothstep(${STRETCH_COS[1].toFixed(2)}, ${STRETCH_COS[0].toFixed(2)}, abs(dot(fromOrigin, nf)))
      * (1.0 - smoothstep(0.995, 1.0, dotOC));
    gScore = max(uDistW * aniso * magW * view * nearCam * stretchPen * uRes, 1e-5);
  } else if (uScoreMode > -0.5 && nl > 1e-12) {      // -1: 何も除かない（全画面の入れ替え）
    vec3 n = nx / nl;
    if (abs(n.y) < ${FLAT_UP.toFixed(2)}) {
      float dotOC = dot(fromOrigin, fromCamera);
      float fade = smoothstep(1.6, 2.6, dCam);
      fade = min(fade, smoothstep(-0.05, 0.15, dotOC));
      if (dOrig > 3.5) fade = min(fade, smoothstep(0.36, 0.52, dCam / dOrig));
      float angCut = smoothstep(uMinCos + 0.08, uMinCos - 0.04, dotOC);
      float grazeCut = smoothstep(0.56, 0.36, abs(dot(fromOrigin, n)));
      fade = min(fade, 1.0 - angCut * grazeCut);
      if (fade < 0.999 && fade <= bayer4(gl_FragCoord.xy)) discard;
    }
  }`)
      .replace('#include <map_fragment>', `#ifdef USE_MAP
  // 面の画像は角度（u = atan2, v = asin）で写っているので、画像の位置は三角形の中でまっすぐには変わらない。
  // 頂点の uv を補間すると大きい三角形（路面など）で白線が波打つため、画素ごとに投影を計算する（球と同じ式）
  vec3 pv = vWorldPos - uOrigin;
  vec3 pl = normalize(uFaceM * vec3(pv.x, -pv.z, pv.y));
  vec2 pst = vec2(atan(pl.y, pl.x) * uProj.x + uProj.z + 1.0, asin(clamp(pl.z, -1.0, 1.0)) * uProj.y + uProj.w + 1.0) * 0.5;
  vec4 sampledDiffuseColor = texture2D(map, vec2(pst.x, 1.0 - pst.y), gStretch * ${STRETCH_LOD.toFixed(1)});   // 引き伸ばし域ほど粗いミップマップ
  sampledDiffuseColor.rgb = p3ToSrgb(sampledDiffuseColor.rgb);
  diffuseColor *= sampledDiffuseColor;
#endif`)
      .replace('#include <dithering_fragment>', `#include <dithering_fragment>
  if (uScoreMode > 0.5) gl_FragColor.a = gScore;`);
  };
  return mat;
}

const FACE_FADE = 160;              // 面の画像を細かいものに替えるときに混ぜる長さ [ms]
const fading = new Set();            // 画像を替えている途中のパノラマ
const world = new THREE.Scene();     // すべてのパノラマの球とメッシュ。描くものだけ見せる
const live = new Set();              // world にいるパノラマ

class Pano {
  constructor(g) {
    this.g = g;
    this.id = g.pano.id;
    this.tex = Array(6).fill(blank);
    this.uniforms = {
      tex: { value: this.tex },
      faceM: { value: g.faces.map(f => {
        const C = f.C;      // loc = d @ C → faceM = C の転置（three.js の set は行優先）
        return new THREE.Matrix3().set(C[0][0], C[1][0], C[2][0],
                                       C[0][1], C[1][1], C[2][1],
                                       C[0][2], C[1][2], C[2][2]);
      }) },
      proj: { value: g.faces.map(f => new THREE.Vector4(...f.proj)) },
      ready: { value: Array(6).fill(0) },
      prevTex: { value: Array(6).fill(blank) },
      fadeK: { value: Array(6).fill(1) },
      alpha: { value: 1 },
    };
    this.sphere = new THREE.Mesh(sphereGeo, sphereMaterial(this.uniforms));
    this.sphere.frustumCulled = false;
    this.sphere.visible = false;
    world.add(this.sphere);
    this.root = new THREE.Group();          // メッシュ（パノラマの位置が原点）
    this.root.visible = false;
    world.add(this.root);
    live.add(this);
    this.meshMats = [];
    this.quality = null;                    // 着いたあとに読んだ画質
    // メッシュの材質に渡す値: 撮影位置（世界座標）
    this.mu = { uOrigin: { value: new THREE.Vector3() }, uMinCos: { value: Math.cos(THREE.MathUtils.degToRad(VIEW_ANGLE_MAX)) },
                uScoreMode: { value: 0 }, uDistW: { value: 1 } };
    this.faceZ = Array(6).fill(99);         // 面ごとの今の画像のズーム（小さいほど細かい）
  }

  // 今より細かいときだけ替える（force なら必ず）
  setFace(i, t, z, force = false) {
    if (!force && z >= this.faceZ[i]) { t.dispose(); return false; }
    this.faceZ[i] = z;
    const old = this.tex[i];
    this.tex[i] = t;
    this.uniforms.ready.value[i] = 1;
    if (this.meshMats[i]) { this.meshMats[i].map = t; this.meshMats[i].userData.uRes.value = resWeight(z); }
    if (old !== blank) {
      // 細かくなるときは、前の画像から FACE_FADE ms かけて替える（パッと切り替わらないように）
      const prev = this.uniforms.prevTex.value;
      if (prev[i] !== blank) prev[i].dispose();
      prev[i] = old;
      this.uniforms.fadeK.value[i] = 0;
      (this.fadeT0 ||= [])[i] = performance.now();
      fading.add(this);
    }
    return true;
  }

  // 替えている途中の面を進める。終わった面の前の画像は捨てる
  stepFade(now) {
    const k = this.uniforms.fadeK.value, prev = this.uniforms.prevTex.value;
    let busy = false;
    for (let i = 0; i < 6; i++) {
      if (k[i] >= 1) continue;
      k[i] = Math.min(1, (now - this.fadeT0[i]) / FACE_FADE);
      if (k[i] >= 1) { if (prev[i] !== blank) prev[i].dispose(); prev[i] = blank; } else busy = true;
    }
    return busy;
  }

  buildMesh(buf) {
    const n = new Uint32Array(buf, 0, 1)[0];
    let off = 4;
    for (let f = 0; f < n; f++) {
      const [V, F] = new Uint32Array(buf.slice(off, off + 8)); off += 8;
      const enu = new Float32Array(buf.slice(off, off + V * 12)); off += V * 12;
      const uv = new Float32Array(buf.slice(off, off + V * 8)); off += V * 8;
      const idx = new Uint32Array(buf.slice(off, off + F * 12)); off += F * 12;
      const mat = meshMaterial(this.tex[f], this.mu, this.faceZ[f], this.uniforms.faceM.value[f], this.uniforms.proj.value[f]);
      this.meshMats[f] = mat;
      if (!F) continue;
      const pos = new Float32Array(V * 3);
      for (let i = 0; i < V; i++) {          // 東・北・上 → (x 東, y 上, z 南)
        pos[i * 3] = enu[i * 3]; pos[i * 3 + 1] = enu[i * 3 + 2]; pos[i * 3 + 2] = -enu[i * 3 + 1];
      }
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
      geo.setIndex(new THREE.BufferAttribute(idx, 1));
      geo.computeVertexNormals();
      geo.setAttribute('aNormal', geo.getAttribute('normal'));
      this.root.add(new THREE.Mesh(geo, mat));
    }
    this.hasMesh = true;
  }

  // other の位置を、このパノラマの東・北・上（three.js の座標）で
  offsetOf(other) {
    const [e, n, u] = enuBasis(this.g.ecef);
    const d = new THREE.Vector3(...other.g.ecef).sub(new THREE.Vector3(...this.g.ecef));
    return new THREE.Vector3(d.dot(e), d.dot(u), -d.dot(n));
  }

  // メッシュのステンシル。ref が大きいほど優先。GreaterEqual なので、自分より優先の低い所と空いた所にだけ描く
  meshStyle(ref, always = false) {
    this.mu.uOrigin.value.copy(this.root.position);
    for (const m of this.meshMats) {
      if (!m) continue;
      m.stencilWrite = true;
      m.stencilRef = ref;
      m.stencilFunc = always ? THREE.AlwaysStencilFunc : THREE.GreaterEqualStencilFunc;
      m.stencilZPass = THREE.ReplaceStencilOp;
    }
  }

  dispose() {
    this.disposed = true;
    world.remove(this.sphere, this.root);
    live.delete(this);
    this.tex.forEach(t => t !== blank && t.dispose());
    this.uniforms.prevTex.value.forEach(t => t !== blank && t.dispose());
    fading.delete(this);
    this.root.traverse(o => { if (o.isMesh) { o.geometry.dispose(); o.material.dispose(); } });
    this.sphere.material.dispose();
  }
}

// ---- 読み込み ------------------------------------------------------------------

const cache = new Map();        // id → Promise<Pano>（面の画像は低解像度、メッシュ付き）
const travelCache = new Map();  // id → Promise<Pano>（移動中の途中パノラマ専用、1 本まとめ）

// 大きい JPEG を何枚も同時に展開すると、その間のコマが 40〜60 ms 遅れるので、1 枚ずつ順に展開する
const DECODE_BIG = 150e3;            // これより大きいファイルは順番待ちに入れる [バイト]
let decoding = Promise.resolve();
function decodeBlob(blob) {
  const run = () => createImageBitmap(blob, { imageOrientation: 'flipY' });
  if (blob.size < DECODE_BIG) return run();
  const p = decoding.then(run);
  decoding = p.catch(() => {});
  return p;
}
async function textureFromBlob(blob) {
  const img = await decodeBlob(blob);
  const big = img.width >= UPLOAD_MIN;
  // 大きい画像は、中身のない入れ物だけ作り、uploadStep が帯に分けて送る
  const t = big ? new THREE.FramebufferTexture(img.width, img.height) : new THREE.Texture(img);
  t.flipY = false;
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = maxAniso;
  t.magFilter = THREE.LinearFilter;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
  t.needsUpdate = true;
  if (big) await new Promise(done => uploads.push({ t, img, done, y: 0 }));
  else t.addEventListener('dispose', () => img.close());
  return t;
}
// 画像を GPU へ送る順番待ち。1 コマに UPLOAD_ROWS 行ずつ送る（1 枚まるごとだと 40〜70 ms、画面が止まる）
const UPLOAD_MIN = 1000, UPLOAD_ROWS = 512;
const uploads = [];
function uploadStep() {
  const u = uploads[0];
  if (!u) return;
  const gl = renderer.getContext(), { t, img } = u;
  if (u.y === 0) renderer.initTexture(t);
  renderer.state.bindTexture(gl.TEXTURE_2D, renderer.properties.get(t).__webglTexture);
  if (u.y < img.height) {
    const rows = Math.min(UPLOAD_ROWS, img.height - u.y);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    gl.pixelStorei(gl.UNPACK_SKIP_ROWS, u.y);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, u.y, img.width, rows, gl.RGBA, gl.UNSIGNED_BYTE, img);
    gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0);
    u.y += rows;
    return;
  }
  gl.generateMipmap(gl.TEXTURE_2D);
  img.close();
  uploads.shift();
  u.done();
}

// signal で取り消せる（向かい直したとき、前の移動の読み込みがブラウザの同時接続を塞がないように）。
// ImageBitmap は上下を画像側で反転する（TextureLoader の flipY = true と同じ向き）
async function loadTexture(url, signal) {
  let r;
  for (let i = 0; i < 2; i++) {
    try {
      r = await fetch(url, { signal });
      if (r.ok) break;
      if (i === 1) throw new Error(r.statusText);
    } catch (ex) {
      if (signal?.aborted || i === 1) throw ex;
    }
    await sleep(250);
    if (signal?.aborted) throw new Error('取り消し');
  }
  return textureFromBlob(await r.blob());
}

async function getJSON(url, signal) {
  const r = await fetch(url, { signal });
  const j = await r.json();
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
}

// 引き伸ばされた三角形（奥行きの段差に張ったゴムの膜）はサーバーで除いたメッシュを使う。
// 水密メッシュ（?wt=1）は、膜のスコアが低くても他に描く物がないと膜が勝ち、放射状の筋（ワープトンネル）になる
// o=2: 面の画像の並びを直す前の応答が、ブラウザに 1 日残っていても使わない
const meshQuery = () => (debug.all ? '?all=1&' : (debug.stretchHide ? '?' : '?wt=1&')) + 'o=2';

const textDecoder = new TextDecoder();

async function parseTravelBundle(buf, signal, onMeta) {
  if (signal?.aborted) throw new Error('取り消し');
  const dv = new DataView(buf);
  let off = 0;
  const metaLen = dv.getUint32(off, true); off += 4;
  const g = JSON.parse(textDecoder.decode(new Uint8Array(buf, off, metaLen))); off += metaLen;
  const meshLen = dv.getUint32(off, true); off += 4;
  const meshBuf = buf.slice(off, off + meshLen); off += meshLen;
  const nFaces = dv.getUint32(off, true); off += 4;
  const faceItems = [];
  for (let i = 0; i < nFaces; i++) {
    const fi = dv.getUint32(off, true); off += 4;
    const jlen = dv.getUint32(off, true); off += 4;
    const blob = new Blob([new Uint8Array(buf, off, jlen)], { type: 'image/jpeg' });
    off += jlen;
    faceItems.push([fi, textureFromBlob(blob).catch(() => null)]);
  }
  const pano = new Pano(g);
  if (meshLen > 0) pano.buildMesh(meshBuf);
  onMeta?.(pano);
  const textures = await Promise.all(faceItems.map(async ([fi, tp]) => [fi, await tp]));
  if (signal?.aborted) {
    textures.forEach(([, t]) => t?.dispose());
    pano.dispose();
    throw new Error('取り消し');
  }
  for (const [fi, t] of textures) {
    if (t) pano.setFace(fi, t, Z_PREFETCH);
  }
  return pano;
}

// opts.load(pano): 情報が届いたあとに画像を読む関数（Promise を返す）。省くと 6 面すべてをズーム 7 で、
//   1 リクエスト (/api/travel?full=1) で一括取得する（非対応時は従来 8 本並列にフォールバック）。
// opts.onMeta(pano): 情報が届いた直後（メッシュや画像より先）に呼ぶ
// opts.yaw: 着いたときに見ている向き [度]。サーバーにズーム 3 を先に取らせる
// opts.signal: 取り消し。取り消したら、まだ読み終わっていなければキャッシュからすぐ外す（次の go() が拾わないように）
function loadPano(p, opts = {}) {
  if (cache.has(p.id)) return cache.get(p.id);
  const signal = opts.signal;
  const pr = (async () => {
    if (!opts.load) {
      const t1 = p.date ? `&t1=${Date.parse(p.date) / 1000}` : '';
      const mq = meshQuery();
      // yaw を付けると、サーバーがその向きの面のズーム 3 を Apple へ先に頼んでおく（行き先用）
      const url = `/api/travel/${p.id}/${p.build_id}${mq}&full=1` + (opts.yaw != null ? `&yaw=${opts.yaw.toFixed(1)}` : '');
      const r = await fetch(url, { signal });
      if (r.ok) return parseTravelBundle(await r.arrayBuffer(), signal, opts.onMeta);
      if (r.status !== 404) throw new Error(r.statusText);
    }
    // メッシュと（面が決まっていれば）画像は id だけで頼めるので、情報と同時に頼む（順に頼むと 1 秒ほど遅れる）
    const meshP = fetch(`/api/mesh/${p.id}/${p.build_id}.bin${meshQuery()}`, { signal })
      .then(r => r.ok ? r.arrayBuffer() : Promise.reject());
    meshP.catch(() => {});
    const early = opts.load ? null : [0, 1, 2, 3, 4, 5].map(i =>
      loadTexture(`/api/face/${p.id}/${p.build_id}/${i}/${Z_PREFETCH}.jpg?o=2`, signal).catch(() => null));
    const g = await getJSON(`/api/pano/${p.id}/${p.build_id}`, signal);
    const pano = new Pano(g);
    opts.onMeta?.(pano);
    const facesP = early
      ? Promise.all(early.map((tp, i) => tp.then(t => { if (t && !pano.disposed) pano.setFace(i, t, Z_PREFETCH); else t?.dispose(); })))
      : opts.load(pano);
    const [mesh] = await Promise.allSettled([meshP, facesP]);
    if (signal?.aborted) { pano.dispose(); throw new Error('取り消し'); }
    if (mesh.status === 'fulfilled') pano.buildMesh(mesh.value);
    return pano;
  })();
  cache.set(p.id, pr);
  let settled = false;
  pr.then(() => { settled = true; }, () => { settled = true; if (cache.get(p.id) === pr) cache.delete(p.id); });
  signal?.addEventListener('abort', () => { if (!settled && cache.get(p.id) === pr) cache.delete(p.id); }, { once: true });
  return pr;
}

// 途中パノラマ用: 1 リクエストでメタ・メッシュ・全 6 面の z=7 画像を一括取得する（未対応サーバー時は従来方式にフォールバック）
function loadTravelPano(p, signal) {
  if (cache.has(p.id)) return cache.get(p.id);
  if (travelCache.has(p.id)) return travelCache.get(p.id);
  const pr = (async () => {
    const url = `/api/travel/${p.id}/${p.build_id}${meshQuery()}`;
    const r = await fetch(url, { signal });
    if (r.status === 404) {
      return loadPano(p, { signal, load: pn => loadFaces(pn, travelFaces(pn, cameraLookDir()), Z_PREFETCH, false, signal) });
    }
    if (!r.ok) throw new Error(r.statusText);
    return parseTravelBundle(await r.arrayBuffer(), signal);
  })();
  travelCache.set(p.id, pr);
  let settled = false;
  pr.then(() => { settled = true; }, () => { settled = true; if (travelCache.get(p.id) === pr) travelCache.delete(p.id); });
  signal?.addEventListener('abort', () => { if (!settled && travelCache.get(p.id) === pr) travelCache.delete(p.id); }, { once: true });
  return pr;
}

// 面 faces をズーム z で読み、今より細かければ替える。替えた数を返す。
// 2 面以上は /api/faces の 1 つの応答で受け取る（ブラウザの同時接続 6 本を途中のパノラマに空けておく。
// サーバーは Apple へ並べて取る）
function loadFaces(pano, faces, z, force = false, signal) {
  const p = pano.g.pano;
  faces = faces.filter(i => force || z < pano.faceZ[i]);
  let n = 0;
  const put = t => i => {
    if (!t) return;
    if (pano.disposed) { t.dispose(); return; }
    if (pano.setFace(i, t, z, force)) n++;
    pano.onFace?.(n);
  };
  if (faces.length <= 1) {
    return Promise.all(faces.map(i => loadTexture(`/api/face/${p.id}/${p.build_id}/${i}/${z}.jpg?o=2`, signal)
      .then(t => put(t)(i)).catch(() => {}))).then(() => n);
  }
  return fetch(`/api/faces/${p.id}/${p.build_id}?z=${z}&f=${faces.join(',')}&o=2`, { signal })
    .then(r => r.ok ? r.arrayBuffer() : Promise.reject(new Error(r.statusText)))
    .then(buf => {
      const dv = new DataView(buf);
      const items = [];
      let off = 4;
      for (let k = 0, cnt = dv.getUint32(0, true); k < cnt; k++) {
        const i = dv.getUint32(off, true), len = dv.getUint32(off + 4, true);
        items.push([i, new Blob([new Uint8Array(buf, off + 8, len)], { type: 'image/jpeg' })]);
        off += 8 + len;
      }
      return Promise.all(items.map(([i, b]) => textureFromBlob(b).then(t => put(t)(i)).catch(() => {})));
    })
    .catch(() => {}).then(() => n);
}

// 今カメラが見ている向き（three.js の座標）
function cameraLookDir() {
  return new THREE.Vector3(0, 0, -1).applyQuaternion(camera.quaternion);
}

// 向き offset（three.js の座標）を向いている帯の面と、地面の面
function travelFaces(pano, offset) {
  const d = new THREE.Vector3(offset.x, -offset.z, 0).normalize();      // 東・北
  const out = [5];
  pano.g.faces.slice(0, 4).forEach((f, i) => {
    const fwd = new THREE.Vector3(f.C[0][0], f.C[1][0], 0).normalize();  // 面の前（局所 x）
    if (fwd.dot(d) > 0.2) out.push(i);
  });
  return out;
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

// 今のパノラマと、その隣のうち近いものだけ残す
function trimCache() {
  const keep = new Set([current?.id, next?.id, ...(current?.g.neighbors || []).map(n => n.id)]);
  for (const [id, pr] of cache) {
    if (!keep.has(id)) {
      cache.delete(id);
      pr.then(p => p.dispose(), () => {});
    }
  }
  for (const [id, pr] of travelCache) {
    if (id !== current?.id && id !== next?.id) {
      travelCache.delete(id);
      pr.then(p => p.dispose(), () => {});
    }
  }
}

// 隣を近い順に 1 枚ずつ先読み。移動が始まったらやめる（移動に要る読み込みを後ろに押し出さないように）
let prefCtl = null;      // 止まっている間の細かい面の先読み（動き出したら取り消す）
function prefetch() {
  const my = token;
  prefCtl?.abort();
  const pctl = prefCtl = new AbortController();
  // 見ている向き（±50°）の隣を先に、近い順に。たいていの移動は正面へ進むので
  const front = nb => Math.abs(yawDiff(THREE.MathUtils.radToDeg(Math.atan2(nb.e, nb.n)), view.yaw)) <= 50;
  const nbs = [...current.g.neighbors].filter(n => n.dist <= 40)
    .sort((a, b) => (front(b) - front(a)) || (a.dist - b.dist)).slice(0, PREFETCH);
  let chain = Promise.resolve();
  for (const nb of nbs) chain = chain.then(() => (my === token && !anim) ? loadPano(nb).catch(() => {}) : null);
  // そのあと、正面の近い 3 枚は見ている向きの面（2 面）と地面をズーム 4 まで（発進直後からくっきり見えるように）。
  // 移動が始まったらやめる
  for (const nb of debug.noSharpen ? [] : nbs.filter(front).slice(0, 3)) {
    chain = chain.then(async () => {
      if (my !== token || anim) return;
      const pano = await loadPano(nb).catch(() => null);
      if (!pano || my !== token || anim) return;
      const fs = [...viewSortedFaces(pano, [0, 1, 2, 3]).slice(0, 2).map(x => x.i), 5].filter(i => pano.faceZ[i] > Z_MID);
      if (fs.length) await loadFaces(pano, fs, Z_MID, false, pctl.signal);
    });
  }
  // サーバー側の下準備（ブラウザの接続はほとんど使わない）: 周りの被覆タイルと、見ている向きの道の先
  // （40 m・80 m 先）のパノラマ。押して進んだときに Apple へ取りに行く時間がなくなる
  const o = current.g.pano;
  if (o.lat == null) return;
  fetch(`/api/warm?lat=${o.lat}&lon=${o.lon}&r=200`).catch(() => {});
  const k = 111320 * Math.cos(THREE.MathUtils.degToRad(+o.lat)), y = THREE.MathUtils.degToRad(view.yaw);
  for (const D of [40, 80]) {
    const t = o.date ? `&t=${Date.parse(o.date) / 1000}` : '';
    fetch(`/api/nearest?lat=${+o.lat + D * Math.cos(y) / 111320}&lon=${+o.lon + D * Math.sin(y) / k}&radius=20` +
      `&exclude=${current.id}${t}` + (o.alt != null ? `&alt=${(+o.alt).toFixed(1)}` : '') + `&warm=1&yaw=${view.yaw.toFixed(1)}${debug.stretchHide ? '' : '&wt=1'}`).catch(() => {});
  }
}

// ---- 移動 ----------------------------------------------------------------------

let current = null;     // 今のパノラマ
let next = null;        // 移動中の行き先
let anim = null;        // { from, to, offset, t0, dur }
const camVel = new THREE.Vector3();   // 移動中のカメラの速度 [m/ms]
let token = 0;
let moveCtl = null;     // 今の移動の読み込みの取り消し
let qualCtl = null;     // 到着後の高解像度読み込みの取り消し
const debug = { slow: 1, freeze: null, all: new URLSearchParams(location.search).has('all'),
  score: new URLSearchParams(location.search).has('score'),
  fade: !['legacy', 'score'].some(k => new URLSearchParams(location.search).has(k)),
  noSharpen: new URLSearchParams(location.search).has('nosharp'),
  // 引き伸ばし域: 既定はぼかして描く（?wt=1 のメッシュ）。?stretch=hide で従来どおりサーバーで除く
  stretchHide: new URLSearchParams(location.search).get('stretch') === 'hide' };   // 確認用: 途中と先読みの面をズーム 4 にしない   // score: 画素ごとの品質スコアで合成（?legacy で従来の重ね方）   // 確認用: 移動の速さの倍率、止める時点、引き伸ばしも含むメッシュ

function status(msg, error = false) {
  $('status').textContent = msg || '';
  $('status').classList.toggle('error', error);
}

// 出発点 origin の東・上・南（three.js の座標）での、緯度経度・楕円体高の位置
function latlonOffset(origin, lat, lon, alt = null) {
  const o = origin.g.pano;
  const k = 111320 * Math.cos(THREE.MathUtils.degToRad(+o.lat));
  const dy = (alt != null && o.alt != null) ? (+alt - +o.alt) : 0;
  return new THREE.Vector3((lon - o.lon) * k, dy, -(lat - o.lat) * 111320);
}
function offsetLatLon(origin, v) {
  const o = origin.g.pano;
  const k = 111320 * Math.cos(THREE.MathUtils.degToRad(+o.lat));
  return [+o.lat - v.z / 111320, +o.lon + v.x / k];
}

// 移動。Apple のマップのように、行き先の読み込みを待たずに動き出す。
// - 行き先の位置は、まず緯度経度から見積もって動き出し、読み込めたら ECEF の正確な位置に少しずつ寄せる。
// - 読み込み: 行き先（情報が届いたらすぐ見ている向きの面をズーム 3 で）と、途中のパノラマ（3 枚ずつ、見ている向きの面だけ）を同時に。
//   止まっている間の隣の先読みは、移動が始まったらやめる。
// - 途中のパノラマがまだ読めていなければ、その手前で減速して待つ（1 枚 1.2 秒で諦める）。行き先がまだなら 70 % の手前で待つ。
// - 遅れて届いたパノラマでも、もう通り過ぎたものやカメラのすぐ近く（8 m 以内）のものは加えない（急に主役が替わって跳ぶため）。
// - 移動中に別の場所を押したら、今のカメラの位置からそちらへ向かい直す。
async function go(p) {
  const my = ++token;
  // 前の移動や高解像度取得、止まっている間の先読みでまだ読み終わっていない物を取り消す
  moveCtl?.abort();
  prefCtl?.abort();
  qualCtl?.abort();
  qualCtl = null;
  const ctl = moveCtl = new AbortController(), signal = ctl.signal;
  // 向かい直す間（経路を聞いている間）、前の移動は減速させずに進め続ける。前の移動の読み込みは今
  // 取り消したので、待っていると止まってしまう
  if (anim) anim.redirecting = true;
  if (!current) {                                   // 最初の 1 枚: 動かさずに表示
    try { arrive(await loadPano(p)); } catch (ex) { status('読み込めませんでした: ' + ex.message, true); }
    return;
  }
  if (!anim && p.id === current.id) return;
  const origin = anim ? anim.origin : current;      // 移動中は、最初の出発点の座標のまま続ける
  const startPos = camera.position.clone();

  // 行き先の位置の見積もり（緯度経度がなければ、読み込みを待つ）
  // 途中経路の問い合わせ (/api/path) は同時接続が塞がる前に bPromise より先へ投げる
  let est = p.lat != null ? latlonOffset(origin, +p.lat, +p.lon, p.alt) : null;
  const earlyDist = est ? est.distanceTo(startPos) : null;
  let pathPromise = null;
  if (earlyDist != null && earlyDist > PATH_MIN_DIST && earlyDist < ANIMATE_MAX && origin.hasMesh) {
    const [lat0, lon0] = offsetLatLon(origin, startPos);
    const [lat1, lon1] = [p.lat, p.lon];
    const t = origin.g.pano.date ? `&t=${Date.parse(origin.g.pano.date) / 1000}` : '';
    const t1 = p.date ? `&t1=${Date.parse(p.date) / 1000}` : '';
      const mq = meshQuery();
    const extra = mq ? `&${mq.slice(1)}` : '';
    pathPromise = getJSON(`/api/path?lat0=${lat0}&lon0=${lon0}&lat1=${lat1}&lon1=${lon1}&from=${origin.id}&to=${p.id}${t}${t1}${extra}&yaw=${view.yaw.toFixed(1)}`).catch(() => []);
  }

  // 行き先: /api/travel?...&full=1 の 1 リクエストで全 6 面 z=7 とメタ・メッシュを一括取得し、
  // 情報到着後すぐ見ている向きの面だけズーム 3 を並行読み込み（接続枠を途中パノラマ用に空ける）
  let bMetaDone;
  const bMeta = new Promise(r => { bMetaDone = r; });
  const bPromise = loadPano(p, {
    signal, yaw: view.yaw,
    onMeta: pano => {
      bMetaDone();
      if (earlyDist == null || earlyDist <= 25) {
        const tf = travelFaces(pano, cameraLookDir());
        pano.z3Ready = false;
        pano.travelZ3 = loadFaces(pano, tf, Z_TRAVEL, false, signal).then(() => { pano.z3Ready = true; });
      }
    },
  });
  bPromise.finally(() => bMetaDone()).catch(() => {});
  bPromise.catch(ex => { if (my === token) { status('読み込めませんでした: ' + ex.message, true); cancelAnim(); } });

  if (!est) {
    try { est = origin.offsetOf(await bPromise); } catch { return; }
    if (my !== token) return;
  }
  const dist = est.distanceTo(startPos);
  if (dist >= ANIMATE_MAX || !origin.hasMesh) {     // 遠すぎる: 動かさずに切り替える
    const slow = setTimeout(() => status('読み込み中…'), 150);
    let pano;
    try { pano = await bPromise; } catch { clearTimeout(slow); return; }
    clearTimeout(slow);
    if (my !== token) return;
    cancelAnim();
    status('');
    arrive(pano);
    return;
  }

  // 長距離の移動だけ途中のパノラマの位置を聞く（短い移動は A→B で即座に動き出す）
  let way = [];
  if (dist > PATH_MIN_DIST) {
    if (!pathPromise) {
      const [lat0, lon0] = offsetLatLon(origin, startPos);
      const [lat1, lon1] = (p.lat != null && p.lon != null) ? [p.lat, p.lon] : offsetLatLon(origin, est);
      const t = origin.g.pano.date ? `&t=${Date.parse(origin.g.pano.date) / 1000}` : '';
      const t1 = p.date ? `&t1=${Date.parse(p.date) / 1000}` : '';
      const mq = meshQuery();
      const extra = mq ? `&${mq.slice(1)}` : '';
      pathPromise = getJSON(`/api/path?lat0=${lat0}&lon0=${lon0}&lat1=${lat1}&lon1=${lon1}&from=${origin.id}&to=${p.id}${t}${t1}${extra}&yaw=${view.yaw.toFixed(1)}`).catch(() => []);
    }
    way = await Promise.race([
      pathPromise,
      sleep(PATH_WAIT).then(() => []),
    ]);
    if (my !== token) return;
  }

  // 曲線: 今のカメラ → 途中 → 行き先。途中の実標高があればそれを使い、無ければ弦長比で直線補間する。
  // 始点は待っている間も前の移動で動いているので、ここで取り直す（取り直さないと跳ぶ）
  const start = camera.position.clone();
  // 高さが始点と行き先を結ぶ線から MID_ALT_MAX m 以上ずれている物は、別の階の道（高架の上の首都高など）なので使わない
  // （使うとカメラが高架の上まで飛び上がる）
  const hz = new THREE.Vector2(est.x - start.x, est.z - start.z), hz2 = Math.max(1e-6, hz.lengthSq());
  const lineY = v => start.y + (est.y - start.y) * Math.min(1, Math.max(0, ((v.x - start.x) * hz.x + (v.z - start.z) * hz.y) / hz2));
  const mids = way.map(q => ({ q, v: latlonOffset(origin, q.lat, q.lon, q.alt) }))
    .filter(m => m.v.distanceTo(start) > 2 && m.v.distanceTo(est) > 2)
    .filter(m => m.q.alt == null || origin.g.pano.alt == null || Math.abs(m.v.y - lineY(m.v)) < MID_ALT_MAX);
  // 経路を聞いている間にカメラは先へ進んでいる。もう通り過ぎた最初のほうの途中は除く（戻ると逆走になる）
  const goDir = (anim && camVel.lengthSq() > 1e-10 ? camVel.clone() : est.clone().sub(start)).normalize();
  while (mids.length && mids[0].v.clone().sub(start).dot(goDir) < 2) mids.shift();
  const pts = [start, ...mids.map(m => m.v), est];
  // 移動中に向かい直したときの今の速さ（新しい移動はこの速さから始める）
  const speed0 = anim ? camVel.length() : 0;
  const chord = [0];
  for (let i = 1; i < pts.length; i++) chord.push(chord[i - 1] + pts[i].distanceTo(pts[i - 1]));
  const totalChord = Math.max(1e-3, chord[chord.length - 1]);
  mids.forEach((m, i) => {
    if (m.q.alt == null || origin.g.pano.alt == null) {
      m.v.y = start.y + (est.y - start.y) * (chord[i + 1] / totalChord);
    }
  });
  // 曲がり角を少し丸める（途中のパノラマを正確に通ると、角で数 m の間に向きが急に変わる）。始点と終点はそのまま
  const curve = pts.length > 2 ? new THREE.CatmullRomCurve3(chaikin(pts, 2), false, 'centripetal') : new THREE.LineCurve3(start, est);
  const ways = mids.map((m, i) => ({ id: m.q.id, frac: chord[i + 1] / totalChord, state: 'wait' }));

  const L = curve.getLength();
  const nodes = anim ? anim.nodes : new Map([[origin.id, origin]]);
  // 前の移動の go() を終わらせる（その go() は my !== token で抜ける）
  const prev = anim;
  if (prev) rebaseSegment(prev, L); else seg = null;
  prev?.done();
  // 止まった状態からの発進は、最初の途中のパノラマ（なければ行き先）が届くまで最大 PRELOAD_WAIT 待つ。
  // 出発点の 1 枚だけで手前の歩道橋や木の下へ入ると、そのメッシュが大きく引き伸ばされる（先読み済みなら待たない）
  const holdCount = prev ? 0 : Math.min(1, mids.length);
  const holdForB = !prev && mids.length === 0;
  // 向かい直したとき: 始めの傾き s0（= 今の速さ / 平均の速さ）は 2.5 まで（それより大きいと行き過ぎて戻る）。
  // 今の速さが速いほど、2.5 に収まるように移動の長さを縮める
  const dur = speed0 > 1e-4 ? Math.max(700, Math.min(moveDur(L), 2.5 * L / speed0)) : moveDur(L);
  const s0 = Math.min(2.5, speed0 * dur / Math.max(1e-3, L));
  const finished = new Promise(resolve => {
    let once = false;
    const done = () => { if (!once) { once = true; resolve(); } };
    anim = {
      origin, curve, nodes, done, my, ways, len: L,
      dur: dur * debug.slow,
      // 向かい直した直後に通る所（今の速さで 1.2 秒ぶん）は、前の経路のパノラマが残っているので待たない
      free: speed0 * 1200,
      p: 0, v: 1, t0: performance.now(), last: performance.now(),
      holdCount, holdForB, started: !!prev,
      holdUntil: prev ? 0 : (performance.now() + PRELOAD_WAIT),
      // 移動中に行き先を変えたときは、今の速さからそのまま続ける（止まり直さない）
      ease: t => easeMove(t, s0),
      B: null, bAt: 0, bPrefetched: false,
      // 向かい直したときは REDIRECT_BLEND ms の間、前の移動の続き（同じ速さで前の曲線を進む）を混ぜる。
      // 位置・速さ・向きが途切れず、曲がり始めも滑らか
      blendFrom: prev ? { a: prev, t0: performance.now() } : null,
      // Apple と同じく、進む向きを見ていれば（±60°）曲がり角でも道に沿って向きを変える
      autoHeading: L > 12 && Math.abs(yawDiff(yawOf(curve.getTangentAt(0.05)), view.yaw)) <= 60,
      corr: new THREE.Vector3(), corrFrom: 0,
    };
  });
  status('');

  // 描画に加える。通り過ぎたもの・カメラのすぐ近くのものは加えない（行き先は必ず加える）
  const addNode = (n, isDest = false) => {
    if (!anim || anim.my !== my || !n || !n.hasMesh || n.disposed) return false;
    if (!isDest && anim.nodes.has(n.id)) return false;
    const pos = origin.offsetOf(n);
    if (!isDest) {
      const ahead = pos.clone().sub(camera.position);
      const tangent = anim.curve.getTangentAt(Math.min(1, anim.ease(anim.p)));
      if (ahead.length() < 1.0 || ahead.dot(tangent) < -0.5) return false;
    }
    n.root.position.copy(pos);
    anim.nodes.set(n.id, n);
    return true;
  };
  bPromise.then(pano => {
    if (!anim || anim.my !== my) return;
    addNode(pano, true);
    // 見積もりと正確な位置の差は、ここからの残りの区間で少しずつ寄せる（跳ばない）
    anim.corr = origin.offsetOf(pano).sub(est);
    anim.corrFrom = anim.ease(anim.p);
    anim.B = pano;
    anim.bAt = performance.now();
    next = pano;
    // 先読み済み（キャッシュ）や短距離の行き先はここで即座にズーム 3 を頼む（長距離は帯域を途中へ譲る）
    if (anim.len <= 25 && !pano.travelZ3) {
      pano.z3Ready = false;
      pano.travelZ3 = loadFaces(pano, travelFaces(pano, cameraLookDir()), Z_TRAVEL).then(() => { pano.z3Ready = true; });
    }
    loadFaces(pano, [0, 1, 2, 3, 4, 5].filter(i => pano.faceZ[i] > Z_PREFETCH), Z_PREFETCH);   // 途中として読んだ物なら残りの面も
  }, () => {});

  // 途中のパノラマ: 1 本まとめ API (/api/travel) で近い順に WAY_CONCURRENCY 枚ずつ即座に開始する。
  // 1 枚 WAY_TIMEOUT で諦める（その後に届いても、通り過ぎていなければ加える）
  let wi = 0;
  const worker = async () => {
    while (wi < mids.length) {
      const k = wi++;
      if (!anim || anim.my !== my) return;
      const w = ways[k];
      const pr = loadTravelPano(mids[k].q, signal).catch(() => null);
      const n = await Promise.race([pr, sleep(WAY_TIMEOUT).then(() => 'timeout')]);
      if (n === 'timeout') {
        w.state = 'skip'; w.pending = true;            // 速さを落として待つのはやめるが、届けば使う
        pr.then(late => { w.pending = false; if (addNode(late)) { w.state = 'ok'; sharpen(late, k); } });
      } else if (addNode(n)) { w.state = 'ok'; sharpen(n, k); } else w.state = 'skip';
    }
  };
  // 途中のパノラマは、届いた時点でカメラより MID_AHEAD m 以上前にあれば、見ている向きの正面 1 面を Z_MID
  // （ズーム 4。7 より数倍細かく、3 より軽い）に替える。MID_SHARPEN 本ずつ、移動は止めない。
  // サーバーは /api/path の時点で同じ面を先に取り始めているので、たいていすぐ返る
  const upQ = [];
  let upBusy = 0;
  // Apple と同じく、最初の 2 枚と最後の 2 枚（ゆっくり動く所。じっくり見える）はズーム 3、中ほどはズーム 4
  const pump = () => {
    while (upBusy < MID_SHARPEN && upQ.length) {
      const { n, k, z, ahead } = upQ.shift();
      if (!anim || anim.my !== my || signal.aborted || n.disposed) continue;
      const tan = anim.curve.getTangentAt(Math.min(1, anim.ease(anim.p)));
      if (n.root.position.clone().sub(camera.position).dot(tan) < ahead) continue;   // もうすぐ通り過ぎる
      // 道に沿って向きが変わるときは、そこを通るときの向き（曲がった先の道の向き）で選ぶ
      const dir = anim.autoHeading ? anim.curve.getTangentAt(ways[k].frac) : null;
      const f = viewSortedFaces(n, [0, 1, 2, 3], dir).slice(0, 1).map(x => x.i).filter(i => n.faceZ[i] > z);
      if (!f.length) continue;
      upBusy++;
      loadFaces(n, f, z, false, signal).finally(() => { upBusy--; pump(); });
    }
  };
  function sharpen(n, k) {     // debug.noSharpen: 確認用に止める
    if (debug.noSharpen) return;
    const edge = k < 2 || k >= mids.length - 2;
    upQ.push({ n, k, z: edge ? Z_TRAVEL : Z_MID, ahead: edge ? 2 : MID_AHEAD });
    pump();
  }   // debug.noSharpen: 確認用に止める
  for (let c = 0; c < Math.min(WAY_CONCURRENCY, mids.length); c++) worker();

  await finished;
  // 向かい直した・取り消した移動はここで抜ける。着くのは最後の移動の go() だけ
  if (my !== token || !anim || anim.my !== my || !anim.B) return;
  arrive(anim.B);
}

// 進み具合の上限（曲線上の道のりの割合）: まだ読めていない次の途中のパノラマの少し手前、
// 行き先がまだなら 70 %、行き先の見ている向きの面（ズーム 3）がまだなら 92 %（1.2 秒で諦める）。
const WAY_CONCURRENCY = 5, WAY_TIMEOUT = 1500, PRELOAD_WAIT = 1000;
const Z_MID = 4, MID_SHARPEN = 3, MID_AHEAD = 10;   // 途中のパノラマの正面の面を細かくするズーム、同時の本数、前方の距離 [m]
const MID_ALT_MAX = 6;      // 途中のパノラマの高さのずれの上限 [m]
function travelCap(now) {
  if (anim.redirecting) { anim.creep = 1; return 1; }
  // Apple のように止まらずに進む。待つのは「まだ読めていない次の途中のパノラマ」の少し手前だけ（1 枚 WAY_TIMEOUT で諦める）。
  // 読めた最後のパノラマの所で止まって待つと、待っている間ずっと崩れた景色を見せることになる
  // 途中のパノラマ待ちは止まらずに這う（WAY_CREEP の速さ）。行き先がまだのときだけ止まる
  let cap = 1, creep = WAY_CREEP;
  const w = anim.ways?.find(x => x.state === 'wait' && x.frac * anim.len > anim.free);
  if (w && debug.fade) {
    // 次の 1 枚が遅れていても、いちばん先の読めた 1 枚から HOLD_AHEAD m までは全速のまま（1 枚飛ばして入れ替えるだけで済む）
    let far = 0;
    for (const x of anim.ways) if (x.state === 'ok') far = Math.max(far, x.frac);
    cap = Math.min(cap, Math.max(w.frac - 0.03, far + HOLD_AHEAD / anim.len));
  } else if (w) cap = Math.min(cap, w.frac - 0.03);
  if (!anim.B) { if (0.7 < cap) creep = 0; cap = Math.min(cap, 0.7); }
  else if (!anim.B.z3Ready && now - anim.bAt < 1200) { if (0.92 < cap) creep = 0; cap = Math.min(cap, 0.92); }
  anim.creep = creep;
  return cap;
}
const HOLD_AHEAD = 30;
const WAY_CREEP = 0.25;    // 途中のパノラマを待つ間の速さ（全速に対する割合）

function cancelAnim() {
  if (!anim) return;
  const a = anim;
  anim = null;
  a.done();
  hideAll();
}

function arrive(pano) {
  anim = null;
  current = pano;
  next = null;
  camera.position.set(0, 0, 0);
  for (const p of live) { p.root.position.set(0, 0, 0); p.sphere.position.set(0, 0, 0); }
  document.body.classList.remove('no-pano');
  fitSize();
  showInfo(pano.g);
  buildMarkers(pano.g);
  updateMap(pano.g);
  scheduleHash();
  trimCache();
  loadQuality(pano).then(() => current === pano && prefetch());
}

const easeInOut = t => t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
const easeOutCubic = t => 1 - (1 - t) ** 3;
const REDIRECT_BLEND = 450;
// 折れ線の角を切る（Chaikin）。両端の点は残す
function chaikin(pts, iter) {
  for (let it = 0; it < iter; it++) {
    const out = [pts[0]];
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i], b = pts[i + 1];
      if (i > 0) out.push(a.clone().lerp(b, 0.25));
      if (i < pts.length - 2) out.push(a.clone().lerp(b, 0.75));
    }
    out.push(pts[pts.length - 1]);
    pts = out;
  }
  return pts;
}       // 向かい直したときに前の移動を混ぜる長さ [ms]
// 移動 a の、道のりの割合 e での位置（見積もりと正確な位置の差 corr も足す）
function animPos(a, e) {
  const pos = a.curve.getPointAt(Math.min(1, Math.max(0, e)));
  if (a.corrFrom < 1 - 1e-4) pos.addScaledVector(a.corr, Math.max(0, (e - a.corrFrom) / (1 - a.corrFrom)));
  return pos;
}
// 向きを合わせる先の距離 [m]、追いつくまでの距離の定数 [m]（録画の向きを 1 コマずつ測った値）、上下も合わせる差の上限 [度]
const HEADING_LOOKAHEAD = 10, HEADING_DIST = 16, SLOPE_FOLLOW = 4;
const yawOf = v => ((THREE.MathUtils.radToDeg(Math.atan2(v.x, -v.z)) % 360) + 360) % 360;
const yawDiff = (to, from) => ((to - from + 540) % 360) - 180;
// 移動の長さ [ms] と加減速。Apple のマップの録画の路面の動きから測った値に合わせた:
// 83 m 2.97 s・111 m 3.87 s・116 m 3.96 s・120 m 3.85 s、速さは釣り鐘形で最高は平均の 1.7〜2.1 倍（48〜65 m/s）。
// 300 m 級は測れていないので、MOVE_MAX で頭打ちにしている
const MOVE_MAX = 6000;
const moveDur = L => Math.min(MOVE_MAX, 675 + 29 * L);
// s0: 始めの傾き（止まった所からは 0。5 次式で、始めの速さが s0、終わりの速さと両端の加速度が 0）
const easeMove = (t, s0 = 0) => {
  t = Math.min(1, Math.max(0, t));
  const t3 = t * t * t;
  return t3 * (t * (6 * t - 15) + 10) + s0 * (t + t3 * (t * (8 - 3 * t) - 6));
};
const smooth = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };

// ---- 画面への描画 ----------------------------------------------------------------

// ステンシルは従来の重ね方（?legacy）だけが使う。付けると中身に関係なく 1 枚 17 ms ほど余計にかかる（Windows の Chrome で実測）
const rtOpts = { type: THREE.HalfFloatType, samples: 4, stencilBuffer: !debug.fade && !debug.score };
const rtA = new THREE.WebGLRenderTarget(1, 1, rtOpts);
const rtB = new THREE.WebGLRenderTarget(1, 1, rtOpts);
const blend = new THREE.ShaderMaterial({
  uniforms: { a: { value: rtA.texture }, b: { value: rtB.texture }, k: { value: 0 } },
  depthTest: false, depthWrite: false,
  vertexShader: `varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`,
  fragmentShader: `
    uniform sampler2D a, b; uniform float k; varying vec2 vUv;
    void main() {
      // Apple と同じく、画面に出す値（sRGB）どうしで混ぜる
      vec4 ca = LinearTosRGB(texture2D(a, vUv)), cb = LinearTosRGB(texture2D(b, vUv));
      gl_FragColor = vec4(mix(ca.rgb, cb.rgb, k), 1.0);
    }`,
});
const blendScene = new THREE.Scene();
const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), blend);
quad.frustumCulled = false;
blendScene.add(quad);
const blendCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

function resizeTargets() {
  const s = renderer.getDrawingBufferSize(new THREE.Vector2());
  rtA.setSize(s.x, s.y);
  rtB.setSize(s.x, s.y);
}
resizeTargets();

function hideAll() {
  for (const p of live) { p.root.visible = false; p.sphere.visible = false; }
  markers.visible = false;
}

// primary の球（パノラマそのもの。下地）→ primary のメッシュ → 抜けた所を fills のメッシュが順に埋める。
// メッシュはいつも不透明。出発点と行き先の撮影位置から coverDist 以内だけ、最後に球を上から重ねて
// （撮影位置ちょうどで球だけ = 止まっているときの表示と同じ）動き出しと到着で見た目が跳ばないようにする。
function renderPass(primary, primaryPos, fills, target) {
  renderer.setRenderTarget(target);
  renderer.clear(true, true, true);
  hideAll();
  for (const n of [primary, ...fills]) n.mu.uScoreMode.value = 0;
  primary.uniforms.alpha.value = 1;
  primary.sphere.position.copy(camera.position);         // 球は無限遠: カメラについて行く
  primary.sphere.visible = true;
  renderer.render(world, camera);
  primary.sphere.visible = false;

  primary.meshStyle(255, true);
  primary.root.visible = true;
  renderer.render(world, camera);
  primary.root.visible = false;
  fills.forEach((f, i) => {
    f.meshStyle(200 - i, false);
    f.root.visible = true;
    renderer.render(world, camera);
    f.root.visible = false;
  });

  const isEndpoint = anim && (primary === anim.origin || primary === anim.B);
  const coverDist = isEndpoint ? Math.min(1.0, Math.max(0.45, anim.len * 0.14)) : 0.65;
  const coverWeight = isEndpoint ? 1.0 : 0.45;
  const cover = anim
    ? coverWeight * (1 - smooth(0, coverDist, camera.position.distanceTo(primaryPos))) : 0;
  if (cover > 0.01) {
    primary.uniforms.alpha.value = cover;
    primary.sphere.material.depthTest = false;
    primary.sphere.visible = true;
    renderer.render(world, camera);
    primary.sphere.visible = false;
    primary.sphere.material.depthTest = true;
    primary.uniforms.alpha.value = 1;
  }
}

// ---- 品質スコアでの合成（Apple の特許 US11099722 の考え方）-----------------------
// 候補のパノラマ（カメラに近い順に SCORE_K 枚）のメッシュを 1 枚ずつ別の画面に描き、画素ごとの品質スコアを
// アルファに入れる。合成では score^SCORE_P の重みで混ぜる（ほぼ「いちばん高いスコアの画素を選ぶ」で、
// 入れ替わりは滑らか）。どのメッシュもない所（空など）はいちばん近いパノラマの球。
const SCORE_K = 4, SCORE_P = 6.5, SCORE_DIST = 10;   // 撮影位置から SCORE_DIST m で重み 1/2
// 候補ごとの画面は MSAA（斜めの線のギザギザを消す）と奥行きのテクスチャ付き（合成で奥行きをそろえる）
const scoreOpts = { type: THREE.HalfFloatType, samples: 0 };
const rtS = Array.from({ length: SCORE_K }, () => {
  const rt = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, samples: 4 });
  rt.depthTexture = new THREE.DepthTexture(1, 1, THREE.FloatType);
  return rt;
});
const rtSky = new THREE.WebGLRenderTarget(1, 1, scoreOpts);
const scoreBlend = new THREE.ShaderMaterial({
  uniforms: { t0: { value: rtS[0].texture }, t1: { value: rtS[1].texture }, t2: { value: rtS[2].texture },
              t3: { value: rtS[3].texture }, sky: { value: rtSky.texture }, n: { value: 0 }, show: { value: -1 },
              d0: { value: rtS[0].depthTexture }, d1: { value: rtS[1].depthTexture }, d2: { value: rtS[2].depthTexture },
              d3: { value: rtS[3].depthTexture }, cameraNear: { value: 0.1 }, cameraFar: { value: 2000 }, depthOn: { value: 1 } },
  depthTest: false, depthWrite: false,
  vertexShader: `varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`,
  fragmentShader: `
    #include <packing>
    uniform sampler2D t0, t1, t2, t3, sky, d0, d1, d2, d3; uniform int n; uniform int show; varying vec2 vUv;
    uniform float cameraNear, cameraFar, depthOn;
    float dist(sampler2D d) { return -perspectiveDepthToViewZ(texture2D(d, vUv).x, cameraNear, cameraFar); }
    // 重みは「いちばん高いスコアとの比」の SCORE_P 乗（小さいスコア同士でも 0 に潰れない）に、奥行きの整合を掛ける:
    // スコアがそこそこ（最高の 1/4 以上）の候補のうち、いちばん手前の面 zmin より奥を見ている候補は弱める。
    // 手前の木や車がそのパノラマのメッシュにない（見通してしまう）と、奥の壁と手前の物が透けて混ざるため
    void add(vec4 c, float z, float amax, float zmin, inout vec3 acc, inout float wsum) {
      if (c.a <= 0.0) return;
      float w = pow(c.a / amax, ${SCORE_P.toFixed(1)});
      float tol = 0.5 + 0.12 * zmin;                       // 奥行きの許し [m]（遠いほど大きく）
      w *= mix(1.0, exp(-pow(max(0.0, z - zmin) / tol, 2.0)), depthOn);
      acc += c.rgb * w; wsum += w;
    }
    void main() {
      vec4 c0 = n > 0 ? texture2D(t0, vUv) : vec4(0.0), c1 = n > 1 ? texture2D(t1, vUv) : vec4(0.0);
      vec4 c2 = n > 2 ? texture2D(t2, vUv) : vec4(0.0), c3 = n > 3 ? texture2D(t3, vUv) : vec4(0.0);
      float z0 = n > 0 ? dist(d0) : 1e9, z1 = n > 1 ? dist(d1) : 1e9, z2 = n > 2 ? dist(d2) : 1e9, z3 = n > 3 ? dist(d3) : 1e9;
      float amax = max(max(c0.a, c1.a), max(c2.a, c3.a));
      float good = 0.25 * amax, zmin = 1e9;
      if (c0.a >= good && c0.a > 0.0) zmin = min(zmin, z0);
      if (c1.a >= good && c1.a > 0.0) zmin = min(zmin, z1);
      if (c2.a >= good && c2.a > 0.0) zmin = min(zmin, z2);
      if (c3.a >= good && c3.a > 0.0) zmin = min(zmin, z3);
      vec3 acc = vec3(0.0); float wsum = 0.0;
      if (amax > 0.0) {
        add(c0, z0, amax, zmin, acc, wsum); add(c1, z1, amax, zmin, acc, wsum);
        add(c2, z2, amax, zmin, acc, wsum); add(c3, z3, amax, zmin, acc, wsum);
      }
      vec3 s = texture2D(sky, vUv).rgb;
      vec3 c = wsum > 0.0 ? acc / wsum : s;
      if (show == 9) c = vec3(amax);                 // 確認用: いちばん高いスコア
      if (show == 8) c = vec3(clamp(zmin / 60.0, 0.0, 1.0));   // 確認用: いちばん手前の面の距離（60 m で白）
      gl_FragColor = vec4(c, 1.0);
      #include <colorspace_fragment>
    }`,
});
const scoreScene = new THREE.Scene();
const scoreQuad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), scoreBlend);
scoreQuad.frustumCulled = false;
scoreScene.add(scoreQuad);

// 速く進んでいる間だけ、進む先の 1 点を中心にごく弱い放射状のぶれを掛ける（Apple の高速移動と同じ）。
// 粗い画像やメッシュの段差も目立たなくなる。BLUR_MAX は画面の中心からの距離に対するぶれの割合
const BLUR_MAX = 0.018, BLUR_FROM = 22, BLUR_FULL = 50;   // 速さ [m/s]: ここから掛け始め、ここで最大
const rtComp = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, samples: 0 });
const blurMat = new THREE.ShaderMaterial({
  uniforms: { src: { value: rtComp.texture }, focus: { value: new THREE.Vector2(0.5, 0.5) }, amount: { value: 0 } },
  depthTest: false, depthWrite: false,
  vertexShader: `varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`,
  fragmentShader: `
    uniform sampler2D src; uniform vec2 focus; uniform float amount; varying vec2 vUv;
    void main() {
      // 進む先のまわり（画面の約 2 割）はぶらさず、正面の道路や看板はくっきり。端だけスピード感を出す
      float radial = smoothstep(0.16, 0.52, length(vUv - focus));
      vec2 dir = (vUv - focus) * amount * radial;
      vec3 c = vec3(0.0); float ws = 0.0;
      for (int k = 0; k < 8; k++) {
        float t = float(k) / 7.0, w = 1.0 - 0.6 * t;
        c += w * texture2D(src, vUv - dir * t).rgb; ws += w;
      }
      gl_FragColor = vec4(c / ws, 1.0);
      #include <colorspace_fragment>
    }`,
});
const blurScene = new THREE.Scene();
const blurQuad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), blurMat);
blurQuad.frustumCulled = false;
blurScene.add(blurQuad);

// 今の速さからぶれの強さと中心（画面上の進む先）を決める。0 ならぶれなし
function motionBlur() {
  if (!anim || debug.noBlur) return 0;
  const v = camVel.length() * 1000;
  const amount = BLUR_MAX * smooth(BLUR_FROM, BLUR_FULL, v);
  if (amount < 1e-3) return 0;
  const ahead = camera.position.clone().addScaledVector(camVel, 1000).project(camera);
  if (ahead.z > 1 || Math.abs(ahead.x) > 1.5 || Math.abs(ahead.y) > 1.5) return 0;   // 横や後ろへ進んでいる
  blurMat.uniforms.focus.value.set((ahead.x + 1) / 2, (ahead.y + 1) / 2);
  blurMat.uniforms.amount.value = amount;
  return amount;
}

function renderScored(cands, primary, primaryPos, secondary = null, skyK = 0) {
  const sz = renderer.getDrawingBufferSize(new THREE.Vector2());
  for (const t of [...rtS, rtSky, rtComp]) if (t.width !== sz.x || t.height !== sz.y) t.setSize(sz.x, sz.y);
  const blurAmt = motionBlur();
  const outTarget = blurAmt > 0 ? rtComp : null;
  scoreBlend.uniforms.n.value = 0;      // 描き終わるまで合成は使わない
  hideAll();
  // 下地: いちばん近いパノラマの球（無限遠）。切り替わり時は B の球も混ぜて空の跳びを防ぐ
  renderer.setRenderTarget(rtSky);
  renderer.clear(true, true, true);
  primary.uniforms.alpha.value = 1;
  primary.sphere.position.copy(camera.position);
  primary.sphere.visible = true;
  renderer.render(world, camera);
  primary.sphere.visible = false;
  if (secondary && skyK > 0.001) {
    secondary.uniforms.alpha.value = skyK;
    secondary.sphere.position.copy(camera.position);
    secondary.sphere.material.depthTest = false;
    secondary.sphere.visible = true;
    renderer.render(world, camera);
    secondary.sphere.visible = false;
    secondary.sphere.material.depthTest = true;
    secondary.uniforms.alpha.value = 1;
  }
  // 候補のメッシュを 1 枚ずつ
  const list = cands.slice(0, SCORE_K);
  list.forEach((c, i) => {
    renderer.setRenderTarget(rtS[i]);
    renderer.setClearColor(0x000000, 0);
    renderer.clear(true, true, true);
    const d = c.root.position.distanceTo(camera.position);
    c.mu.uScoreMode.value = 1;
    c.mu.uDistW.value = 1 / (1 + (d / SCORE_DIST) ** 2);
    c.meshStyle(255, true);
    for (const m of c.meshMats) if (m) m.stencilWrite = false;
    c.root.visible = true;
    renderer.render(world, camera);
    c.root.visible = false;
    for (const m of c.meshMats) if (m) m.stencilWrite = true;
    c.mu.uScoreMode.value = 0;
  });
  renderer.setClearColor(0x000000, 1);
  scoreBlend.uniforms.n.value = list.length;
  scoreBlend.uniforms.show.value = debug.showScore ? 9 : (debug.showDepth ? 8 : -1);
  scoreBlend.uniforms.depthOn.value = debug.noDepth ? 0 : 1;
  scoreBlend.uniforms.cameraNear.value = camera.near;
  scoreBlend.uniforms.cameraFar.value = camera.far;
  renderer.setRenderTarget(outTarget);
  renderer.clear();
  renderer.render(scoreScene, blendCam);

  // 出発点と行き先の撮影位置のそばでは、球を上から重ねる（止まっているときの表示につなぐ）
  const isEndpoint = anim && (primary === anim.origin || primary === anim.B);
  const coverDist = isEndpoint ? Math.min(1.0, Math.max(0.45, anim.len * 0.14)) : 0;
  const cover = isEndpoint ? 1 - smooth(0, coverDist, camera.position.distanceTo(primaryPos)) : 0;
  if (cover > 0.01) {
    primary.uniforms.alpha.value = cover;
    primary.sphere.material.depthTest = false;
    primary.sphere.visible = true;
    renderer.render(world, camera);
    primary.sphere.visible = false;
    primary.sphere.material.depthTest = true;
    primary.uniforms.alpha.value = 1;
  }
  if (outTarget) {                      // ぶれを掛けて画面へ
    renderer.setRenderTarget(null);
    renderer.clear();
    renderer.render(blurScene, blendCam);
  }
}

// ---- 全画面の入れ替え（既定。Apple のマップの録画を 1 コマずつ見て合わせた）-------------------
// いま通っている区間の手前の 1 枚 a と先の 1 枚 b を、それぞれ自分のメッシュと球だけで画面全体に描き、
// 区間を進むにつれて a → b へなめらかに透かして入れ替える。撮影位置をちょうど通るときは 1 枚だけになる。
// 画素ごとに選ばないので切れ目が出ず、動く車や人は半透明で入れ替わる
const SEG_MIN = 1.5;                 // これより短い区間では入れ替えない [m]
let seg = null;                      // { a, b, e0, e1 }: e は anim の曲線の道のりの割合
const fadeK = t => { t = Math.min(1, Math.max(0, t)); return t * t * (3 - 2 * t); };
// 曲線の割合 e より先で、読み終わっているいちばん近い 1 枚
function nextNode(e) {
  let best = null;
  for (const w of anim.ways) {
    const n = anim.nodes.get(w.id);
    if (w.state !== 'ok' || !n || n.disposed || (w.frac - e) * anim.len < SEG_MIN || (1 - w.frac) * anim.len < SEG_MIN) continue;
    if (!best || w.frac < best.e1) best = { b: n, e1: w.frac };
  }
  if (!best && anim.B) best = { b: anim.B, e1: 1 };
  // 遠い 1 枚へ早くから溶かし始めない: 手前に読み込み中の 1 枚があれば、それを待つ（今の 1 枚だけで進む）
  if (best && (best.e1 - e) * anim.len > HOLD_AHEAD
    && anim.ways.some(w => (w.state === 'wait' || w.pending) && (w.frac - e) * anim.len >= SEG_MIN && w.frac < best.e1)) return null;
  return best;
}
function stepSegment(e) {
  if (debug.freeze != null) {         // 確認用: 止める所をいきなり変えても正しく描く
    seg = { a: anim.origin, b: null, e0: 0, e1: 1 };
    for (;;) {
      const n = nextNode(seg.e0);
      if (!n) break;
      seg.b = n.b; seg.e1 = n.e1;
      if (n.e1 >= e || n.e1 >= 1) break;
      seg = { a: n.b, b: null, e0: n.e1, e1: 1 };
    }
  } else {
    if (!seg || seg.a.disposed) seg = { a: anim.origin, b: null, e0: 0, e1: 1 };
    if (seg.b && (e >= seg.e1 || seg.b.disposed)) seg = { a: seg.b.disposed ? seg.a : seg.b, b: null, e0: e, e1: 1 };
    // 溶かし始めたばかりのうちに、もっと近い 1 枚が届いたら、そちらを相手にする
    if (seg.b && (e - seg.e0) / Math.max(1e-6, seg.e1 - seg.e0) < 0.08) {
      const n = nextNode(e);
      if (n && n.b !== seg.b && n.b !== seg.a && n.e1 < seg.e1) seg.b = null;
    }
    if (!seg.b) {
      const n = nextNode(e);
      if (n && n.b !== seg.a) Object.assign(seg, n, { e0: Math.min(e, n.e1 - 1e-6) });
    }
  }
  return seg.b ? fadeK((e - seg.e0) / Math.max(1e-6, seg.e1 - seg.e0)) : 0;
}
// 移動中に行き先を変えたとき: 途中の入れ替えを、新しい曲線の割合に直して続ける（パッと替わらないように）
function rebaseSegment(prev, len) {
  if (!seg) return;
  const e = prev.ease(prev.p), r = prev.len / Math.max(1e-3, len);
  seg.e0 = (seg.e0 - e) * r;
  seg.e1 = seg.b ? (seg.e1 - e) * r : 1;
}
function renderPano(n, target) {
  renderer.setRenderTarget(target);
  renderer.clear(true, true, true);
  hideAll();
  n.uniforms.alpha.value = 1;
  n.sphere.position.copy(camera.position);
  n.sphere.visible = true;
  renderer.render(world, camera);
  n.sphere.visible = false;
  n.mu.uScoreMode.value = -1;
  n.meshStyle(255, true);
  n.root.visible = true;
  renderer.render(world, camera);
  n.root.visible = false;
  n.mu.uScoreMode.value = 0;
}
function renderFade(k) {
  renderPano(seg.a, rtA);
  if (k > 0.003) renderPano(seg.b, rtB);
  hideAll();
  blend.uniforms.k.value = k > 0.003 ? k : 0;
  renderer.setRenderTarget(null);
  renderer.clear();
  renderer.render(blendScene, blendCam);
}

const FILLS = 3;      // 穴を埋めるのに使うほかのパノラマの数
const debugFill = { off: false };   // 確認用: true で穴埋めをしない
let lastFrame = performance.now();
let lastMapPan = 0;
const frame = now => {
  uploadStep();
  for (const p of fading) if (!p.stepFade(now)) fading.delete(p);
  const frameDt = Math.min(100, Math.max(0, now - lastFrame));
  lastFrame = now;
  stepCameraMotion(now, frameDt);

  if (anim) {
    if (!anim.started) {
      // 発進してよいのは: 最初の途中のパノラマが片付いた（届いた／諦めた）か、最初の 30 m のどれかが届いたとき
      const ready = anim.holdForB
        ? !!anim.B
        : anim.ways.slice(0, anim.holdCount).every(w => w.state !== 'wait')
          || anim.ways.some(w => w.state === 'ok' && w.frac * anim.len <= 30);
      if (ready || now >= anim.holdUntil) {
        anim.started = true;
        anim.last = now;
        anim.v = 1;
      }
    }
    // 進み具合 p。読めていない所の手前（travelCap）でゆっくり止まる。debug.freeze に 0〜1 を入れるとそこで止める（確認用）
    if (anim.started) {
      const dt = Math.min(100, Math.max(0, now - anim.last));
      anim.last = now;
      const cap = travelCap(now);
      const brake = cap >= 1 ? 1 : Math.min(1, Math.max(anim.creep ?? 0, (cap - anim.ease(anim.p)) / 0.14));
      anim.v += (brake - anim.v) * Math.min(1, dt / 420);      // 待ったあとも急に全速にしない
      anim.p = Math.min(1, anim.p + dt / anim.dur * anim.v);
    } else {
      anim.last = now;
    }
    const p = debug.freeze ?? anim.p;
    const e = anim.ease(p);
    camera.position.copy(animPos(anim, e));
    if (anim.blendFrom) {
      const bf = anim.blendFrom, a0 = bf.a;
      const k = smooth(0, 1, (now - bf.t0) / REDIRECT_BLEND);
      if (k >= 1 || debug.freeze != null) anim.blendFrom = null;
      else {
        // 前の移動は、向かい直した時の速さのまま、前の曲線の先へ進め続ける（終点を越えたら接線の向きへ）
        a0.p += frameDt / a0.dur * a0.v;
        const e0 = a0.ease(Math.min(1, a0.p));
        const old = animPos(a0, e0);
        if (a0.p > 1) old.addScaledVector(a0.curve.getTangentAt(1), (a0.p - 1) * a0.len);
        camera.position.lerpVectors(old, camera.position, k);
      }
    }
    // カメラの速度 [m/ms]（向かい直すときに引き継ぐ。動きのぶれの強さにも使う）。位置の差ではなく
    // 曲線の接線 × 道のりの進み（ease の傾き × 長さ × 速さの割合 / 長さの時間）から出す（コマの間隔に左右されない）
    {
      const h = 1e-3, pa = Math.max(0, p - h), pb = Math.min(1, p + h);
      const de = (anim.ease(pb) - anim.ease(pa)) / Math.max(1e-6, pb - pa);
      const spd = anim.started && debug.freeze == null ? anim.len * de * anim.v / anim.dur : 0;
      camVel.copy(anim.curve.getTangentAt(Math.min(1, Math.max(0, e)))).normalize().multiplyScalar(spd);
    }

    // 前向き長距離移動時の緩やかな進行方向追従
    if (anim.autoHeading && !drag && !pinch && !compassAnim) {
      // 少し先（HEADING_LOOKAHEAD m）の道の向きへ、なめらかに向ける（曲がり角の手前から曲がり始める）
      const ahead = Math.min(1, e + HEADING_LOOKAHEAD / Math.max(1, anim.len));
      const tangent = anim.curve.getTangentAt(ahead);
      if (Math.hypot(tangent.x, tangent.z) > 1e-3) {
        // Apple と同じく、時間ではなく進んだ距離で追いつく（動き出しと到着でゆっくり、途中で速く回る）
        const g = 1 - Math.exp(-camVel.length() * frameDt / HEADING_DIST);
        view.yaw += yawDiff(yawOf(tangent), view.yaw) * g;
        // 上下も道の勾配へ寄せる。大きく見上げている・見下ろしているときはそのまま
        // 勾配は今の位置から行き先まで（短い区間の勾配は、別の走行の標高の差で振れる）
        const to = anim.curve.getPointAt(1).sub(anim.curve.getPointAt(Math.min(e, Math.max(0, 1 - 10 / anim.len))));
        const slope = Math.atan2(to.y, Math.hypot(to.x, to.z)) * 180 / Math.PI;
        if (Math.abs(slope - view.pitch) < SLOPE_FOLLOW) view.pitch += (slope - view.pitch) * g;
        applyView();
      }
    }

    // 長距離移動では中盤で目的地の進行方向 z=3 を開始し、後半で選択画質を先行取得
    if (anim.B && !anim.B.travelZ3 && anim.p > 0.35) {
      const dest = anim.B;
      dest.z3Ready = false;
      dest.travelZ3 = loadFaces(dest, travelFaces(dest, cameraLookDir()), Z_TRAVEL, false, moveCtl?.signal)
        .then(() => { dest.z3Ready = true; });
    }
    // 減速に入ったら、行き先の見ている方向の上位 3 面を選んだ画質で取り始める（最高速の間は展開の負荷でコマが遅れる）
    if (anim.B && !anim.bPrefetched && anim.p > (debug.fade ? 0.72 : 0.48)) {
      anim.bPrefetched = true;
      const z = +$('quality').value;
      const top = viewSortedFaces(anim.B).slice(0, 3).map(s => s.i).filter(i => anim.B.faceZ[i] > z);
      if (top.length) loadFaces(anim.B, top, z, false, moveCtl?.signal);
    }

    // ミニマップの現在地をリアルタイム追従
    if (headingMarker) {
      const [curLat, curLon] = offsetLatLon(anim.origin, camera.position);
      headingMarker.setLatLng([curLat, curLon]);
      if (now - lastMapPan > 120) {
        lastMapPan = now;
        if (document.body.classList.contains('mini')) centerMap([curLat, curLon], map.getZoom(), false);
      }
    }

    if (debug.fade) {
      renderFade(stepSegment(e));
      if (anim.p >= 1 && anim.B && debug.freeze == null) { hideAll(); anim.done(); }
      return;
    }
    // 描くのは、読み込めているパノラマのうちカメラにいちばん近い上位候補（スコアモードは連続選定）
    const near = [...anim.nodes.values()].filter(n => !n.disposed)
      .map(n => [n, n.root.position.distanceTo(camera.position)]).sort((a, b) => a[1] - b[1]);
    const [A, dA] = near[0];
    if (debug.score) {
      const cands = near.slice(0, SCORE_K).map(x => x[0]);
      const [B, dB] = near.length > 1 ? near[1] : [null, Infinity];
      const skyK = B ? 0.5 * smooth(0.08, 0.5, dA / (dA + dB + 1e-6)) : 0;
      renderScored(cands, A, A.root.position, B, skyK);
      if (anim.p >= 1 && anim.B && debug.freeze == null) { hideAll(); anim.done(); }
      return;
    }
    const moveTan = anim.curve.getTangentAt(Math.min(1, e));
    const aheadFills = near.map(x => x[0]).filter(n =>
      n.root.position.clone().sub(camera.position).dot(moveTan) >= -3.5
    );
    const fillsFor = P => debugFill.off ? [] : aheadFills.filter(n => n !== P).slice(0, FILLS);
    renderPass(A, A.root.position, fillsFor(A), rtA);
    let k = 0;
    if (near.length > 1) {
      const [B, dB] = near[1];
      renderPass(B, B.root.position, fillsFor(B), rtB);
      k = 0.5 * smooth(0.08, 0.5, dA / (dA + dB + 1e-6));
    }
    blend.uniforms.k.value = k;
    renderer.setRenderTarget(null);
    renderer.clear();
    renderer.render(blendScene, blendCam);
    if (anim.p >= 1 && anim.B && debug.freeze == null) {
      hideAll();
      anim.done();
    }
    return;
  }
  renderer.setRenderTarget(null);
  renderer.clear();
  if (!current) return;
  hideAll();
  current.sphere.position.set(0, 0, 0);
  current.sphere.visible = true;
  markers.visible = showMarkers;
  renderer.render(world, camera);
};
renderer.setAnimationLoop(frame);

// 移動で使うシェーダーを先にコンパイルしておく（しないと、初めての移動の途中で 1 秒ほど止まる）。
// 出力先（途中の画面か、画面そのものか）で別のシェーダーになるので、使う組み合わせごとに頼む
const warmed = [];                   // 捨てるとコンパイル済みのシェーダーも消えるので持っておく
function warmShaders() {
  const mu = { uOrigin: { value: new THREE.Vector3() }, uMinCos: { value: 0 }, uScoreMode: { value: 1 }, uDistW: { value: 1 } };
  const geo = new THREE.PlaneGeometry(1, 1);
  geo.setAttribute('aNormal', geo.getAttribute('normal'));
  const mesh = new THREE.Scene(), sphere = new THREE.Scene();
  mesh.add(new THREE.Mesh(geo, meshMaterial(blank, mu)));
  sphere.add(new THREE.Mesh(sphereGeo, sphereMaterial({})));
  warmed.push(mesh, sphere);
  const passes = debug.fade ? [[mesh, camera, rtA], [sphere, camera, rtA], [blendScene, blendCam, null]]
    : [[mesh, camera, rtS[0]], [sphere, camera, rtSky], [scoreScene, blendCam, rtComp],
       [scoreScene, blendCam, null], [blurScene, blendCam, null], [blendScene, blendCam, null]];
  for (const [scene, cam, target] of passes) {
    renderer.setRenderTarget(target);
    renderer.compileAsync(scene, cam).catch(() => {});
  }
  renderer.setRenderTarget(null);
}
warmShaders();

// ---- 隣の印（地面の上の丸）--------------------------------------------------------

let showMarkers = new URLSearchParams(location.search).has('markers');   // 確認用（Apple のマップにはない）
const markers = new THREE.Group();
world.add(markers);
const markerGeo = new THREE.RingGeometry(0.32, 0.5, 40).rotateX(-Math.PI / 2);
const markerFill = new THREE.CircleGeometry(0.32, 40).rotateX(-Math.PI / 2);
const markerMat = new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.85, depthTest: false });
const markerFillMat = new THREE.MeshBasicMaterial({ color: 0x2f8cff, transparent: true, opacity: 0.35, depthTest: false });
const markerHoverMat = new THREE.MeshBasicMaterial({ color: 0x2f8cff, transparent: true, opacity: 0.8, depthTest: false });

function buildMarkers(g) {
  markers.clear();
  hovered = null;
  for (const nb of g.neighbors) {
    if (nb.dist > 30) continue;
    const m = new THREE.Group();
    m.add(new THREE.Mesh(markerGeo, markerMat));
    m.add(new THREE.Mesh(markerFill, markerFillMat));
    const dy = (nb.alt != null && g.pano.alt != null) ? (+nb.alt - +g.pano.alt) : 0;
    m.position.set(nb.e, dy - CAMERA_HEIGHT, -nb.n);
    m.scale.setScalar(Math.max(1, nb.dist / 8));      // 遠い印も見えるように
    m.userData = nb;
    m.renderOrder = 10;
    m.children.forEach(c => (c.renderOrder = 10));
    markers.add(m);
  }
}
// ---- 視点（慣性・滑らかなズーム・マルチタッチ・北向き）------------------------------

const el = renderer.domElement;
const view = { yaw: 0, pitch: 0, fov: FOV_DEFAULT };      // yaw: 北 0、東 90（度）。fov: 水平の画角
const vel = { yaw: 0, pitch: 0 };                         // ドラッグ後の慣性 [度/ms]
let targetFov = FOV_DEFAULT;
let compassAnim = null;                                   // { from, diff, t0, dur }
let hfovNow = FOV_DEFAULT;                                // 今見えている横の画角 [度]
let turn = 0;                                             // ←→ で回る向き（-1, 0, 1）
const TURN_SPEED = 0.06;                                  // [度/ms]

// 縦の画角 [度]
function vfov() {
  const a = el.clientWidth / Math.max(1, el.clientHeight);
  const v = THREE.MathUtils.radToDeg(2 * Math.atan(Math.tan(THREE.MathUtils.degToRad(view.fov / 2)) / a));
  return Math.min(VFOV_MAX, v);
}
// 画面上の (dx, dy) 画素ぶん見回す。Apple のマップで測った式:
//   縦は dy × 縦の画角 / 高さ。横は dx × 横の画角 / 幅 を、押している所の仰角の余弦で割る
//   （押している所の仰角 = 視点の仰角 + 画面の中心からの高さ × 縦の画角。上下を向くほど大きく回る）
function lookBy(dx, dy, clientY) {
  const r = el.getBoundingClientRect(), v = vfov();
  const elev = view.pitch + (1 - 2 * (clientY - r.top) / r.height) * v;
  const c = Math.max(0.03, Math.abs(Math.cos(THREE.MathUtils.degToRad(elev))));
  view.yaw -= dx * hfovNow / r.width / c;
  view.pitch += dy * v / r.height;
}

function stepCameraMotion(now, dt) {
  let changed = false;
  if (!drag && !pinch && (Math.abs(vel.yaw) > 1e-4 || Math.abs(vel.pitch) > 1e-4)) {
    const decay = Math.exp(-dt / INERTIA_TAU);
    view.yaw += vel.yaw * dt;
    view.pitch += vel.pitch * dt;
    vel.yaw *= decay;
    vel.pitch *= decay;
    if (Math.hypot(vel.yaw, vel.pitch) < 1e-3) { vel.yaw = 0; vel.pitch = 0; }
    if (view.pitch <= PITCH_MIN || view.pitch >= PITCH_MAX) vel.pitch = 0;
    changed = true;
  }
  if (compassAnim) {
    const t = Math.min(1, (now - compassAnim.t0) / compassAnim.dur);
    view.yaw = compassAnim.from + compassAnim.diff * easeOutCubic(t);
    if (t >= 1) compassAnim = null;
    changed = true;
  }
  if (Math.abs(targetFov - view.fov) > 0.02) {
    view.fov += (targetFov - view.fov) * Math.min(1, dt / 90);
    changed = true;
  } else if (view.fov !== targetFov) {
    view.fov = targetFov;
    changed = true;
  }
  // ←→ を押している間は回り続ける
  if (turn) {
    view.yaw += turn * TURN_SPEED * dt;
    changed = true;
  }
  if (changed) applyView();
}

function updateFovCone() {
  const wrap = headingMarker?.getElement()?.querySelector('.puck');
  if (wrap) wrap.style.transform = `rotate(${view.yaw}deg)`;
}

const DIR_LABELS = ['北', '東', '南', '西'];      // Apple のマップと同じく 4 方位だけ

function applyView() {
  view.pitch = Math.max(PITCH_MIN, Math.min(PITCH_MAX, view.pitch));
  view.fov = Math.max(FOV_MIN, Math.min(FOV_MAX, view.fov));
  view.yaw = ((view.yaw % 360) + 360) % 360;
  const y = THREE.MathUtils.degToRad(view.yaw), p = THREE.MathUtils.degToRad(view.pitch);
  camera.fov = vfov();
  // VFOV_MAX に当たっているときは、実際に見えている横の画角
  hfovNow = THREE.MathUtils.radToDeg(2 * Math.atan(Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) * camera.aspect));
  camera.updateProjectionMatrix();
  camera.quaternion.setFromEuler(new THREE.Euler(p, -y, 0, 'YXZ'));
  $('compass-ring')?.style.setProperty('transform', `rotate(${-view.yaw}deg)`);
  const lbl = $('compass-label');
  if (lbl) lbl.textContent = DIR_LABELS[Math.round(view.yaw / 90) % 4];
  updateFovCone();
  scheduleHash();
}

const activePointers = new Map();
let drag = null;
let pinch = null;
let wasPinch = false;

function pinchDist() {
  const pts = [...activePointers.values()];
  return Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
}

el.addEventListener('pointerdown', e => {
  vel.yaw = 0; vel.pitch = 0;
  compassAnim = null;
  if (anim) anim.autoHeading = false;
  activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  el.setPointerCapture(e.pointerId);
  const now = performance.now();
  if (activePointers.size === 1) {
    wasPinch = false;
    pinch = null;
    drag = { x: e.clientX, y: e.clientY, lastX: e.clientX, lastY: e.clientY, lastT: now, yaw: view.yaw, pitch: view.pitch, moved: 0, vx: 0, vy: 0 };
    $('pano').classList.add('dragging');
  } else if (activePointers.size === 2) {
    drag = null;
    wasPinch = true;
    pinch = { d0: Math.max(10, pinchDist()), fov: targetFov };
    $('pano').classList.remove('dragging');
  }
});
el.addEventListener('pointermove', e => {
  if (activePointers.has(e.pointerId)) activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (pinch && activePointers.size >= 2) {
    const d = Math.max(10, pinchDist());
    targetFov = Math.max(FOV_MIN, Math.min(FOV_MAX, pinch.fov * (pinch.d0 / d)));
    return;
  }
  if (!drag) { hover(e); return; }
  const now = performance.now();
  const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
  drag.moved = Math.max(drag.moved, Math.hypot(dx, dy));
  const dt = now - drag.lastT;
  const y0 = view.yaw, p0 = view.pitch;
  lookBy(e.clientX - drag.lastX, e.clientY - drag.lastY, e.clientY);
  if (dt > 0) {
    const w = Math.min(1, dt / 40);
    drag.vx += ((view.yaw - y0) / dt - drag.vx) * w;
    drag.vy += ((view.pitch - p0) / dt - drag.vy) * w;
  }
  drag.lastX = e.clientX; drag.lastY = e.clientY; drag.lastT = now;
  applyView();
});
function endPointer(e, cancel = false) {
  activePointers.delete(e.pointerId);
  if (activePointers.size < 2) pinch = null;
  const wasClick = !cancel && !wasPinch && drag && drag.moved < 5;
  // マウスは離した所でぴたりと止まる（Apple のマップと同じ）。慣性は指だけ
  if (drag && !cancel && !wasClick && e.pointerType !== 'mouse' && performance.now() - drag.lastT < 100) {
    vel.yaw = Math.max(-0.4, Math.min(0.4, drag.vx));
    vel.pitch = Math.max(-0.3, Math.min(0.3, drag.vy));
  }
  drag = null;
  $('pano').classList.remove('dragging');
  if (activePointers.size === 0) {
    const ignoreClick = wasPinch;
    wasPinch = false;
    if (wasClick && !ignoreClick && e.detail <= 1) click(e);
  }
}
el.addEventListener('pointerup', e => endPointer(e, false));
el.addEventListener('pointercancel', e => endPointer(e, true));
el.addEventListener('pointerleave', () => {});
el.addEventListener('wheel', e => {
  e.preventDefault();
  if (anim) anim.autoHeading = false;
  if (e.ctrlKey) {
    targetFov = Math.max(FOV_MIN, Math.min(FOV_MAX, targetFov * Math.exp(e.deltaY * 0.004)));
    return;
  }
  vel.yaw = 0; vel.pitch = 0; compassAnim = null;
  const u = e.deltaMode === 1 ? 33 : 1;         // Firefox は行単位で来る
  lookBy(-e.deltaX * u, -e.deltaY * u, e.clientY);
  applyView();
}, { passive: false });
addEventListener('keydown', e => {
  if (e.target.tagName === 'SELECT' || e.target.tagName === 'INPUT' || e.ctrlKey || e.metaKey || e.altKey || !current) return;
  vel.yaw = 0; vel.pitch = 0; compassAnim = null;
  if (anim) anim.autoHeading = false;
  const step = 5;
  if (e.key === 'ArrowLeft' || e.key === 'a' || e.key === 'A') turn = -1;
  else if (e.key === 'ArrowRight' || e.key === 'd' || e.key === 'D') turn = 1;
  else if (e.key === 'ArrowUp' && e.shiftKey) view.pitch += step;
  else if (e.key === 'ArrowDown' && e.shiftKey) view.pitch -= step;
  else if (e.key === 'ArrowUp' || e.key === 'w' || e.key === 'W') { e.preventDefault(); stepForward(1); return; }
  else if (e.key === 'ArrowDown' || e.key === 's' || e.key === 'S') { e.preventDefault(); stepForward(-1); return; }
  else return;
  e.preventDefault();
  applyView();
});
addEventListener('keyup', e => {
  if (/^(ArrowLeft|a)$/i.test(e.key) && turn < 0) turn = 0;
  if (/^(ArrowRight|d)$/i.test(e.key) && turn > 0) turn = 0;
});
addEventListener('blur', () => { turn = 0; });
$('compass').onclick = () => {
  vel.yaw = 0; vel.pitch = 0;
  const diff = ((0 - view.yaw + 540) % 360) - 180;
  if (Math.abs(diff) < 0.2) { view.yaw = 0; applyView(); return; }
  compassAnim = { from: view.yaw, diff, t0: performance.now(), dur: Math.min(600, 260 + Math.abs(diff) * 2.2) };
};
// 全画面と小窓の切り替え（0.25 秒で伸び縮みする）でも、窓の大きさの変更でも、ビューアの枠に合わせる
let sizeW = 0, sizeH = 0;
function fitSize() {
  const w = $('pano').clientWidth, h = $('pano').clientHeight;
  if (!w || !h || (w === sizeW && h === sizeH)) return;
  sizeW = w; sizeH = h;
  camera.aspect = w / h;
  renderer.setSize(w, h);
  resizeTargets();
  applyView();
  frame(performance.now());               // 大きさを変えると消えるので、同じコマの中で描き直す（ちらつき防止）
}
new ResizeObserver(fitSize).observe($('pano'));

const raycaster = new THREE.Raycaster();
function rayFrom(e) {
  const r = el.getBoundingClientRect();
  raycaster.setFromCamera(new THREE.Vector2((e.clientX - r.left) / r.width * 2 - 1,
                                            -(e.clientY - r.top) / r.height * 2 + 1), camera);
  return raycaster;
}
// 押した先: 印（表示時）、なければパノラマのメッシュ（無ければ地面の平面）に当たった点
function pick(e) {
  const rc = rayFrom(e);
  if (showMarkers && !anim) {
    const mk = rc.intersectObjects(markers.children, true)[0];
    if (mk) return { marker: mk.object.parent };
  }
  const roots = anim
    ? [...anim.nodes.values()]
        .filter(n => !n.disposed && n.hasMesh)
        .sort((a, b) => a.root.position.distanceTo(camera.position) - b.root.position.distanceTo(camera.position))
        .slice(0, 4)
        .map(n => n.root)
    : (current?.hasMesh ? [current.root] : []);
  let mh = null;
  for (const r of roots) {
    const prevVis = r.visible;
    r.visible = true;
    r.updateMatrixWorld(true);
    const hit = rc.intersectObject(r, true)[0];
    r.visible = prevVis;
    if (hit && (!mh || hit.distance < mh.distance)) mh = hit;
  }
  const dir = rc.ray.direction;
  if (mh) {
    const n = mh.face.normal.clone();
    if (n.dot(dir) > 0) n.negate();                // 表裏どちらでもカメラ側を向ける
    return { point: mh.point, normal: n, dist: mh.distance };
  }
  if (dir.y < -0.02) {
    const groundY = (anim ? camera.position.y : 0) - CAMERA_HEIGHT;
    const t = (groundY - rc.ray.origin.y) / dir.y;
    if (t > 0) {
      const pt = rc.ray.origin.clone().addScaledVector(dir, t);
      return { point: pt, normal: new THREE.Vector3(0, 1, 0), dist: t };
    }
  }
  return null;
}

// クリックした所に出る白い二重の輪（Apple のマップの録画から: 0.6 秒で外側が 14→72 px に広がり、内側は 0.1 秒後に現れる）
function showClickReticle(clientX, clientY) {
  const r = document.createElement('div');
  r.className = 'click-reticle';
  r.style.left = `${clientX}px`;
  r.style.top = `${clientY}px`;
  setTimeout(() => r.remove(), 600);
  document.body.appendChild(r);
}

function bumpFlash() {
  const d = document.createElement('div');
  d.className = 'bump-flash';
  d.addEventListener('animationend', () => d.remove(), { once: true });
  $('viewer').appendChild(d);
}

let hovered = null;
function hover(e) {
  if (!showMarkers || anim || !current) {
    if (hovered) { hovered.children[1].material = markerFillMat; hovered = null; }
    el.style.cursor = '';
    return;
  }
  const h = pick(e);
  const m = h?.marker || null;
  if (m !== hovered) {
    if (hovered) hovered.children[1].material = markerFillMat;
    hovered = m;
    if (hovered) hovered.children[1].material = markerHoverMat;
  }
  el.style.cursor = hovered ? 'pointer' : '';
}

// 続けて押した 2 回目（ダブルクリック）は無視する。1 回目の移動だけが始まる（Apple のマップと同じくズームはしない）
const STATUS_DELAY = 800, DBL_IGNORE = 350;
let lastClick = { t: -1e9, x: 0, y: 0 };
async function click(e) {
  if (!current) return;
  const t0 = performance.now(), again = t0 - lastClick.t < DBL_IGNORE && Math.hypot(e.clientX - lastClick.x, e.clientY - lastClick.y) < 8;
  lastClick = { t: t0, x: e.clientX, y: e.clientY };
  if (again) return;
  const h = pick(e);
  if (!h) return;
  if (h.marker) { go(h.marker.userData); return; }
  if (h.dist > CLICK_MAX) return;
  // すぐ横の垂直な壁（建物の正面など）を押したときは移動しない（Apple と同じ）
  if (h.dist < 6 && Math.abs(h.normal.y) < 0.35) return;
  showClickReticle(e.clientX, e.clientY);
  const refOrigin = anim ? anim.origin : current;
  // 押した地面に立ったときのカメラの標高。高架の上の道や地下のトンネルなど、別の階のパノラマを選ばないように使う
  const clickAlt = refOrigin.g.pano.alt != null ? +refOrigin.g.pano.alt + h.point.y + CAMERA_HEIGHT : null;
  const sameLevel = a => clickAlt == null || a == null || Math.abs(+a - clickAlt) < LEVEL_MAX;
  // 静止中は先読み済みの隣で足りればそれを使う
  if (!anim) {
    const e_ = h.point.x, n_ = -h.point.z;
    let best = null, bd = 6;
    for (const nb of current.g.neighbors) {
      if (!sameLevel(nb.alt)) continue;
      const dd = Math.hypot(nb.e - e_, nb.n - n_);
      if (dd < bd) { bd = dd; best = nb; }
    }
    if (best) { go(best); return; }
  }
  // 押した点の緯度経度にいちばん近いパノラマをサーバーに聞く（同じ日の撮影を優先）
  const p = refOrigin.g.pano;
  const [lat, lon] = offsetLatLon(refOrigin, h.point);
  const t = p.date ? Date.parse(p.date) / 1000 : '';
  // 文字は、時間がかかったときだけ控えめに出す（すぐ見つかるときは白い輪だけで静かに動き出す）
  const slow = setTimeout(() => status('移動先を探しています…'), STATUS_DELAY);
  try {
    const q = await getJSON(`/api/nearest?lat=${lat}&lon=${lon}&radius=40&exclude=${current.id}` + (t ? `&t=${t}` : '')
      + (clickAlt != null ? `&alt=${clickAlt.toFixed(1)}` : '') + `&warm=1&yaw=${view.yaw.toFixed(1)}${debug.stretchHide ? '' : '&wt=1'}`);
    if (!q.id) throw new Error(q.error || 'none');     // warm=1 のときは無くても 200 で返る
    clearTimeout(slow);
    status('');
    go(q);
  } catch (ex) {
    clearTimeout(slow);
    bumpFlash();
    status('その先には Look Around がありません', true);
    setTimeout(() => status(''), 2000);
  }
}
// W / S: 向いている方向（の逆）にいちばん近い隣へ
function stepForward(sign) {
  if (!current || anim) return;
  const y = THREE.MathUtils.degToRad(view.yaw + (sign < 0 ? 180 : 0));
  let best = null, bs = Infinity;
  for (const nb of current.g.neighbors) {
    const ang = Math.atan2(nb.e, nb.n) - y;
    const off = Math.abs(Math.atan2(Math.sin(ang), Math.cos(ang)));
    if (off > Math.PI / 5) continue;
    const s = nb.dist * (1 + 2 * off);
    if (s < bs) { bs = s; best = nb; }
  }
  if (best) go(best);
  else bumpFlash();
}

// ---- 高解像度の面の画像 --------------------------------------------------------------

// dir（three.js の向き）を渡すと、今見ている向きの代わりにその向きで選ぶ
function viewSortedFaces(pano, faces = [0, 1, 2, 3, 4, 5], dir = null) {
  const ld = dir ?? cameraLookDir();
  const enu = new THREE.Vector3(ld.x, -ld.z, ld.y).normalize();
  return faces.map(i => {
    const C = pano.g.faces[i].C;
    const fwd = new THREE.Vector3(C[0][0], C[1][0], C[2][0]).normalize();
    return { i, dot: fwd.dot(enu) };
  }).sort((a, b) => b.dot - a.dot);
}

// 着いたら、見ている方向の面を先に、残りを後で選んだ画質で取得（画質を下げたときは force で置き換える）
async function loadQuality(pano, force = false) {
  const z = +$('quality').value;
  if (!force && pano.quality === z) return;
  qualCtl?.abort();
  const ctl = qualCtl = new AbortController(), signal = ctl.signal;
  pano.quality = z;
  const faces = [0, 1, 2, 3, 4, 5].filter(i => force || pano.faceZ[i] > z);
  if (!faces.length) return;
  const scored = viewSortedFaces(pano, faces);
  const frontCount = Math.max(2, scored.filter(s => s.dot > 0.15).length);
  const frontFaces = scored.slice(0, Math.min(3, frontCount)).map(s => s.i);
  const backFaces = scored.slice(frontFaces.length).map(s => s.i);

  // 鮮明化は裏で静かに行う（進み具合は出さない。取れなかったときだけ知らせる）
  await loadFaces(pano, frontFaces, z, force, signal);
  if (!signal.aborted && backFaces.length && pano === current && !pano.disposed && pano.quality === z) {
    await loadFaces(pano, backFaces, z, force, signal);
  }
  if (signal.aborted || pano !== current || pano.quality !== z) {
    if (signal.aborted && pano.quality === z) pano.quality = null;
    return;
  }
  const ok = faces.filter(i => pano.faceZ[i] <= z).length;
  status(ok === faces.length ? '' : `一部の画像を取得できませんでした（${ok}/${faces.length}）`, ok < faces.length);
}
$('quality').onchange = () => current && loadQuality(current, true);

// ---- 情報の表示 ------------------------------------------------------------------

function fmtDate(iso) {
  if (!iso) return '日付不明';
  return new Date(iso).toLocaleString('ja-JP', { year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function showInfo(g) {
  const p = g.pano;
  $('title').textContent = fmtDate(p.date);
  $('sub').textContent = `${(+p.lat).toFixed(6)}, ${(+p.lon).toFixed(6)}` + (p.type ? ` ・ ${p.type === 'car' ? '車' : '徒歩'}` : '');
  const sel = $('dates');
  sel.innerHTML = '';
  const opts = [p, ...g.dates].sort((a, b) => (b.date || '').localeCompare(a.date || ''));
  for (const d of opts) {
    const o = document.createElement('option');
    o.value = d.id;
    o.textContent = d.date ? new Date(d.date).toLocaleDateString('ja-JP') : '?';
    o.selected = d.id === p.id;
    o._pano = d;
    sel.appendChild(o);
  }
  $('dates-wrap').hidden = g.dates.length === 0;
}
$('dates').onchange = e => go(e.target.selectedOptions[0]._pano);

// ---- 地図と、Look Around のある場所 --------------------------------------------------

const map = L.map('map', { zoomControl: false }).setView([35.6595, 139.7005], 16);
L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
  maxZoom: 20, maxNativeZoom: 19, className: 'osm', attribution: '© OpenStreetMap contributors',
}).addTo(map);
map.attributionControl.setPrefix('<a href="https://leafletjs.com">Leaflet</a> ・ 画像 © Apple');
L.control.zoom({ position: 'bottomright', zoomInTitle: '拡大', zoomOutTitle: '縮小' }).addTo(map);

// 被覆タイル（z17）の撮影の線を、表示中のタイルごとに描く。z15 未満は量が多すぎるので描かない。
const COVERAGE_MIN_ZOOM = 15;
const covCache = new Map();
function coverageTile(x, y) {
  const k = x + ',' + y;
  if (!covCache.has(k)) {
    const pr = fetch(`/api/coverage/${x}/${y}`).then(r => r.ok ? r.json() : null).catch(() => null);
    covCache.set(k, pr);
    if (covCache.size > 400) covCache.delete(covCache.keys().next().value);
  }
  return covCache.get(k);
}
const CoverageLayer = L.GridLayer.extend({
  createTile(coords, done) {
    const size = this.getTileSize();
    const dpr = Math.min(devicePixelRatio, 2);
    const c = document.createElement('canvas');
    c.width = size.x * dpr; c.height = size.y * dpr;
    if (coords.z < COVERAGE_MIN_ZOOM) { setTimeout(() => done(null, c)); return c; }
    const s = 2 ** (17 - coords.z);
    const list = [];
    if (s >= 1) {
      for (let x = coords.x * s; x < (coords.x + 1) * s; x++)
        for (let y = coords.y * s; y < (coords.y + 1) * s; y++) list.push([x, y]);
    } else list.push([Math.floor(coords.x * s), Math.floor(coords.y * s)]);
    Promise.all(list.map(([x, y]) => coverageTile(x, y))).then(tiles => {
      const ctx = c.getContext('2d');
      ctx.scale(dpr, dpr);
      ctx.lineCap = ctx.lineJoin = 'round';
      const origin = coords.scaleBy(size);
      const w = coords.z >= 18 ? 4 : coords.z >= 17 ? 3 : 2;
      const proj = (lat, lon) => map.project([lat, lon], coords.z).subtract(origin);
      const draw = (lines, color, width) => {
        ctx.strokeStyle = color; ctx.fillStyle = color; ctx.lineWidth = width;
        for (const t of tiles) for (const l of (t?.[lines] || [])) {
          if (l.length === 2) {
            const p = proj(l[0], l[1]);
            ctx.beginPath(); ctx.arc(p.x, p.y, width / 2, 0, 7); ctx.fill();
            continue;
          }
          ctx.beginPath();
          for (let i = 0; i < l.length; i += 2) {
            const p = proj(l[i], l[i + 1]);
            i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y);
          }
          ctx.stroke();
        }
      };
      // 縁取り → 本体（Apple のマップの青い線のように）
      draw('backpack', 'rgba(10,40,110,.55)', w + 2);
      draw('car', 'rgba(10,40,110,.55)', w + 2);
      draw('backpack', '#5aa7ff', w * 0.8);
      draw('car', '#1f7bff', w);
      done(null, c);
    });
    return c;
  },
});
new CoverageLayer({ maxZoom: 20, updateWhenZooming: false, keepBuffer: 1, zIndex: 5 }).addTo(map);

const hint = L.control({ position: 'topleft' });
hint.onAdd = () => {
  const d = L.DomUtil.create('div', 'cov-hint');
  d.textContent = '拡大すると、Look Around のある道が青く表示されます';
  return d;
};
hint.addTo(map);
const updateHint = () => { hint.getContainer().textContent = map.getZoom() < COVERAGE_MIN_ZOOM
  ? '拡大すると、Look Around のある道が青く表示されます' : '青い道をクリックすると Look Around が開きます'; };
map.on('zoomend', updateHint);
updateHint();

let headingMarker = null;
const neighborLayer = L.layerGroup().addTo(map);

map.on('click', async e => {
  status('近くの Look Around を探しています…');
  try {
    const radius = map.getZoom() >= 17 ? 30 : 80;
    const p = await getJSON(`/api/nearest?lat=${e.latlng.lat}&lon=${e.latlng.lng}&radius=${radius}`);
    await go(p);
  } catch (ex) {
    status(ex.message, true);
  }
});

function updateMap(g) {
  const ll = [g.pano.lat, g.pano.lon];
  if (!headingMarker) {
    // 白い丸に青い双眼鏡、見ている向き（水平 75°）に薄い扇
    const html = `<div class="puck"><svg viewBox="-148 -148 296 296" width="296" height="296">
      <defs><radialGradient id="cone" gradientUnits="userSpaceOnUse" cx="0" cy="0" r="148"><stop offset="0" stop-color="#5a9bff" stop-opacity=".6"/><stop offset="1" stop-color="#5a9bff" stop-opacity="0"/></radialGradient></defs>
      <path d="M0 0L-90.1 -117.4A148 148 0 0 1 90.1 -117.4Z" fill="url(#cone)"/></svg>
      <span class="puck-dot"><svg viewBox="0 0 24 24" width="28" height="28"><use href="#i-binoculars"/></svg></span></div>`;
    headingMarker = L.marker(ll, {
      icon: L.divIcon({ className: 'pano-marker', html, iconSize: [296, 296], iconAnchor: [148, 148] }),
      interactive: false, zIndexOffset: 1000,
    }).addTo(map);
  } else headingMarker.setLatLng(ll);
  centerMap(ll, map.getZoom() < 15 ? 17 : map.getZoom());
  neighborLayer.clearLayers();
  applyView();
}

// 小窓のときは、小窓に隠れない所の真ん中に今の位置を置く
const MINI_W = 453;            // 小窓の幅（style.css と同じ。伸び縮みの途中でも使えるように決め打ち）
function centerMap(ll, zoom = map.getZoom(), animate = true) {
  const mini = document.body.classList.contains('mini') && innerWidth > 900;
  const shift = mini ? [-(MINI_W + 20) / 2, 0] : [0, 0];
  const c = map.unproject(map.project(ll, zoom).add(shift), zoom);
  if (zoom !== map.getZoom()) map.setView(c, zoom, { animate: false });
  else map.panTo(c, { animate });
}

// 全画面 ⇔ 小窓（地図の上の左下）
function setMini(on) {
  document.body.classList.toggle('mini', on);
  $('menu').hidden = true;
  if (current) centerMap([current.g.pano.lat, current.g.pano.lon], map.getZoom(), false);
}
$('btn-collapse').onclick = () => setMini(true);
$('btn-expand').onclick = () => setMini(false);

// 完了: ビューアを閉じて地図だけにする
$('btn-done').onclick = () => {
  token++;                                  // 進行中の go() を終わらせる
  moveCtl?.abort(); prefCtl?.abort(); qualCtl?.abort();
  cancelAnim();
  if (current) current.quality = null;      // 読みかけで閉じても、次に開いたときに残りを読む
  current = next = null;
  turn = 0;
  $('menu').hidden = true;
  document.body.classList.add('no-pano');
  document.body.classList.remove('mini');
  headingMarker?.remove();
  headingMarker = null;
  clearTimeout(hashTimer);
  history.replaceState(null, '', location.pathname + location.search);
  status('');
};

// … のメニュー
$('btn-more').onclick = e => { e.stopPropagation(); $('menu').hidden = !$('menu').hidden; };
addEventListener('pointerdown', e => { if (!e.target.closest('#menu, #btn-more')) $('menu').hidden = true; }, true);
addEventListener('keydown', e => { if (e.key === 'Escape') $('menu').hidden = true; });
$('btn-share').onclick = async () => {
  $('menu').hidden = true;
  writeHash();
  try { await navigator.clipboard.writeText(location.href); status('リンクをコピーしました'); }
  catch { status('コピーできませんでした', true); }
  setTimeout(() => status(''), 1500);
};

// ---- URL（#id/build_id/yaw/pitch。古いリンクの 5 番目の画角は使わない）-----------------

let hashTimer = 0;
function scheduleHash() {
  clearTimeout(hashTimer);
  hashTimer = setTimeout(writeHash, 300);
}
function writeHash() {
  if (!current) return;
  const p = current.g.pano;
  history.replaceState(null, '', `#${p.id}/${p.build_id}/${view.yaw.toFixed(1)}/${view.pitch.toFixed(1)}`);
}

function fromHash() {
  const m = location.hash.match(/^#(\d+)\/(\d+)(?:\/([\d.-]+)\/([\d.-]+)(?:\/([\d.]+))?)?/);
  if (!m) return false;
  if (m[3]) { view.yaw = +m[3]; view.pitch = +m[4]; }
  applyView();
  go({ id: m[1], build_id: m[2] });
  return true;
}

applyView();
fromHash();
addEventListener('hashchange', () => {
  const m = location.hash.match(/^#(\d+)\//);
  if (m && m[1] !== current?.id) fromHash();
});
setTimeout(() => map.invalidateSize(), 0);
// 確認用
window.__la = { camera, frame, debug, loadPano, debugFill, view, applyView, go, get current() { return current; }, get anim() { return anim; } };
window.__laState = () => ({
  currentId: current?.id ?? null,
  anim: anim ? {
    p: anim.p,
    started: anim.started,
    len: anim.len,
    nodes: anim.nodes.size,
    waysTotal: anim.ways.length,
    waysOk: anim.ways.filter(w => w.state === 'ok').length,
    waysWait: anim.ways.filter(w => w.state === 'wait').length,
    waysSkip: anim.ways.filter(w => w.state === 'skip').length,
    hasB: !!anim.B,
  } : null,
});
