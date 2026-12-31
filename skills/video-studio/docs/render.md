# 做法 C：three.js 代码渲染

本页给写场景的执行会话看（`video-make` 路由）。车辆、场景转场这类镜头容易出远近变形和转场破绽，这类镜头用代码搭场景、逐帧渲染，不走 AI 出视频。

模块文件：`scripts/lib/render.mjs`、`scripts/lib/render-record.mjs`、`scripts/render/bootstrap.mjs`、`scripts/commands/render.mjs`。

## 准备

1. 在技能目录装依赖（只装在本目录，不装全局）：

   ```sh
   cd skills/video-studio && npm ci
   ```

   锁定版本：`three` 0.187.0、`puppeteer-core` 26.2.0。
2. 本机要有系统 Chrome（默认 `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`，可用环境变量 `VIDEO_STUDIO_CHROME` 指定）和 `ffmpeg`、`ffprobe`（在 `PATH` 里，或用 `VIDEO_STUDIO_FFMPEG`、`VIDEO_STUDIO_FFPROBE` 指定）。
3. 镜头在 `shots.json` 里的 `mode` 必须是 `C`。帧数 = `duration_sec × film.json.fps`（四舍五入），画面尺寸取 `film.json.resolution`。

## 场景放哪

每个镜头的场景代码放在片子目录的 `shots/<镜头号>/scene/`，入口固定是 `scene.js`。同目录可以再拆别的模块，用相对路径 `import`。场景目录里不许有符号链接（会报 `SCENE_SYMLINK`），要用的文件直接放进来。

页面已经配好导入映射，直接写：

```js
import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js'; // three 自带的扩展
```

本机静态服务只给两类文件：`three` 的 `.js`，和场景目录里的代码文件（`.js`、`.mjs`、`.json`、`.glsl`、`.vert`、`.frag`、`.wgsl`）。图片、视频、HDR 一律拿不到。

## 接口约定

页面加载场景之前已经有 `window.__vs`：

| 字段 | 含义 |
|---|---|
| `width`、`height` | 画面尺寸（像素），画布就按这个大小建 |
| `fps` | 帧率 |
| `frames` | 本镜总帧数 |
| `shot` | 镜头号 |
| `ready` | 初始为 `false`；场景准备好后设成 `true` |
| `frame` | 场景要设成 `(i) => { … }`：把第 `i` 帧画到页面上（可以是 `async`） |

最小写法：

```js
import * as THREE from 'three';

const vs = window.__vs;
const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
renderer.setPixelRatio(1);
renderer.setSize(vs.width, vs.height);
document.body.append(renderer.domElement);
// … 搭场景、相机、灯光 …

vs.frame = (i) => {
  const t = i / vs.fps; // 时间只按帧号算
  // … 按 t 摆好物体和相机 …
  renderer.render(scene, camera);
};
vs.ready = true;
```

渲染器每帧调用 `window.__vs.frame(i)`，画完后截整个页面存成 PNG。页面背景是黑色，画布要铺满 `width × height`。

## 必须遵守

1. **时间只按帧号算**：`t = i / vs.fps`。画帧时读 `Date.now()`、`performance.now()`、`new Date()`、`Date()` 会被发现，`render` 退出码 2、报 `CLOCK_USED`。不要用 `THREE.Clock`、`setAnimationLoop` 或 `requestAnimationFrame` 推进动画。
2. **随机数可以用，但每次一样**：`Math.random` 已换成固定种子的伪随机数，同一份场景每次出的帧一样。不要依赖别的随机来源。
3. **30 秒内给出 `ready`**：从打开页面算起（加载和等待共用这 30 秒），`window.__vs.ready` 还不是 `true`（或 `frame` 没设成函数），`render` 退出码 2、报 `READY_TIMEOUT`，浏览器和服务都会关掉；页面卡死不响应也一样按时报。
4. **严格模式写法**：场景按 ES 模块加载，属于严格模式。`04`、`08` 这种带前导零的数字写法会报错；开浏览器前会先做语法检查，没过就退出码 2、报 `SCENE_SYNTAX` 并指出文件和行号。
5. **只用代码生成**：模型、材质、纹理都用代码生成（几何体、程序纹理、画布纹理等）。参考图只用来目测对照，不当贴图加载；也不下载模型、贴图、HDR。
6. **先出 3 帧预览**：正式渲染前先出开头、中间、结尾 3 帧看效果，例如 120 帧的镜头：

   ```sh
   node scripts/vs.mjs render --film <片子目录> --shot <镜头号> --frames 0,60,119
   ```

   预览满意后再去掉 `--frames` 出全片。

## 命令与产物

```sh
node scripts/vs.mjs render --film <片子目录> --shot <镜头号> [--frames 0,48,96] [--json]
```

- 不给 `--frames`：渲全部帧 → 帧校验（编号连续、能解码、尺寸对、不是全黑）→ 编 ProRes 422 HQ 中间片 `shots/<镜>/v<版本>/<镜>-render.mov` → 用 `ffprobe` 解码确认帧数和尺寸。
- 给 `--frames`：只出这几帧，PNG 复制到 `shots/<镜>/v<版本>/preview/`，不编中间片。
- 每次成功渲染往 `orders.jsonl` 追加一行：`source: "render"`、`credits: 0`、`step`（全片是 `render`，预览是 `render_preview`，`status` 不会把只出了预览的镜头当成已出片）、`scene_sha256`（场景目录全部文件的指纹）、`chrome_version`、`three_version`、产物文件和 sha256。所以 `vs.mjs audit` 认得渲染产物。失败的渲染不记。
- `--json` 输出每帧的 sha256，可以用来核对两遍渲染是否逐帧相同。

渲染全程不写 `/tmp`：Chrome 用户目录、Chrome 临时目录、截图和编码中间文件都在片子的 `tmp/render/<镜>/` 下（片子模板已忽略 `tmp/`）。Chrome 用户目录和临时目录每次运行单独一份（`chrome-profile-<进程号>-<随机串>`），结束时关浏览器、关服务，并删掉本次的这两个目录；截图留在 `tmp/render/<镜>/frames/`（预览在 `preview/`），可以随时删。

为了每次出的像素一样，Chrome 用软件渲染（SwiftShader）。同一台机器、同一版 Chrome 和 three，同一份场景每次逐帧相同；换机器或升级 Chrome 后像素可能变，记录里的版本号就是用来查这个的。

## 退出码

| 退出码 | 规则码 | 什么时候 |
|---|---|---|
| 0 | — | 渲染成功 |
| 1 | `MISSING_DEPS`、`MISSING_CHROME`、`MISSING_FFMPEG`、`CHROME_LAUNCH_FAILED`、`BAD_FRAMES` 等 | 没装依赖、缺工具、参数不对 |
| 2 | `SHOT_NOT_FOUND`、`SCENE_SYMLINK`、`SCENE_SYNTAX`、`READY_TIMEOUT`、`CLOCK_USED`、`SCENE_ERROR`、`FRAME_CHECK_FAILED`、`ENCODE_CHECK_FAILED`、`MISSING_SCENE` | 场景或产物没过检查 |
| 3 | `NOT_CODE_SHOT` | 镜头 `mode` 不是 `C` |

## 迁入旧片换场景

开拍后签的外传增补也能沿签署后的修订链承接镜头清单和设定集。仅升版镜头时，升版后只需重签开拍关卡，外传规则变化仍须重新批准。

如果同一版本已有不同产物，渲染会报 `RENDER_CONFLICT`。在片子目录用迁入命令给做法 C 的镜头升版，保留旧目录。不要手改 `shots.json`，否则旧签批无法核对修改记录。以下以 S35 从 v1 升到 v2 为例，`vs` 指向本技能的 `scripts/vs.mjs`。

```sh
node "$vs" adopt shot-version --project . --shot S35 --reason "更换场景" --dry-run
# 确认镜号和版本后执行一次
node "$vs" adopt shot-version --project . --shot S35 --reason "更换场景"
```

试跑不写文件。正式执行只给该镜的版本加一，同时在迁入标记中记录原因和镜头清单改前、改后的指纹。每执行一次就会再升一版。

- 还没签开拍关卡（g0）时，升版后按正常流程签 g0。
- 已经签过 g0 时，升版会使旧 g0 失效。重新申请并签署更高版本的 g0，再做下单和外传检查。旧 scope、g1、egress 签批沿修订链核对。

把新场景放在 `shots/S35/scene/`，确认检查通过后执行 `node "$vs" render --film . --shot S35`。新片写入 `shots/S35/v2/S35-render.mov`，保留 v1 原文件。再用 `assemble --segment` 重新生成该镜头所在段的预览。
