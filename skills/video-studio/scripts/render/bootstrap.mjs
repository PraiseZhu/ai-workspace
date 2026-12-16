// 注入渲染页面的接口约定（做法 C）。
//
// 页面加载任何场景代码之前，渲染器用 puppeteer 的 evaluateOnNewDocument 注入
// installVsBootstrap。它会：
//   1. 建 window.__vs：{ api, shot, width, height, fps, frames, seed, ready: false, frame: null }。
//      场景准备好后把 window.__vs.frame 设成 (i) => { 画第 i 帧 }，再把 window.__vs.ready 设成 true。
//   2. 盯住真实时钟：画帧期间（frame(i) 执行中）读 Date.now()、performance.now()、
//      new Date() 或 Date() 都会被记下，渲染器据此报 CLOCK_USED。
//   3. 把 Math.random 换成按 seed 固定的伪随机数，同一份场景每次出的帧一样。
//
// 注意：installVsBootstrap 会被 puppeteer 按源码序列化后注入页面，函数体里不能引用
// 本文件的其他变量或 import。

export const VS_API_VERSION = 1;

export const CLOCK_APIS = Object.freeze(['Date.now', 'performance.now', 'new Date()', 'Date()']);

export function installVsBootstrap(config, target) {
  const g = target || globalThis;
  const cfg = config || {};
  const state = { inFrame: false, frameIndex: null, clockReads: [] };

  function mark(api) {
    if (state.inFrame) state.clockReads.push({ api, frame: state.frameIndex });
  }

  // 1. performance.now
  const perf = g.performance;
  if (perf && typeof perf.now === 'function') {
    const origPerfNow = perf.now.bind(perf);
    Object.defineProperty(perf, 'now', {
      configurable: true,
      writable: true,
      value: function now() {
        mark('performance.now');
        return origPerfNow();
      },
    });
  }

  // 2. Date.now / new Date() / Date()
  const OrigDate = g.Date;
  if (typeof OrigDate === 'function') {
    const origDateNow = OrigDate.now.bind(OrigDate);
    const guardedNow = function now() {
      mark('Date.now');
      return origDateNow();
    };
    let DateProxy;
    DateProxy = new Proxy(OrigDate, {
      construct(tgt, args, newTarget) {
        if (args.length === 0) mark('new Date()');
        return Reflect.construct(tgt, args, newTarget === DateProxy ? tgt : newTarget);
      },
      apply(tgt, thisArg, args) {
        mark('Date()');
        return Reflect.apply(tgt, thisArg, args);
      },
      get(tgt, prop) {
        if (prop === 'now') return guardedNow;
        return Reflect.get(tgt, prop, tgt);
      },
    });
    g.Date = DateProxy;
  }

  // 3. 固定种子的 Math.random（mulberry32）
  if (g.Math) {
    let seed = (Number(cfg.seed) >>> 0) || 1;
    g.Math.random = function random() {
      seed = (seed + 0x6d2b79f5) >>> 0;
      let t = seed;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  const vs = {
    api: 1,
    shot: cfg.shot ?? null,
    width: cfg.width ?? null,
    height: cfg.height ?? null,
    fps: cfg.fps ?? null,
    frames: cfg.frames ?? null,
    seed: (Number(cfg.seed) >>> 0) || 1,
    ready: false,
    frame: null,
  };

  // 渲染器专用：画第 i 帧并交回这一帧期间的时钟读取记录。
  Object.defineProperty(vs, '_runFrame', {
    enumerable: false,
    value: async function runFrame(i) {
      if (typeof vs.frame !== 'function') {
        throw new Error('window.__vs.frame 不是函数');
      }
      state.clockReads.length = 0;
      state.inFrame = true;
      state.frameIndex = i;
      try {
        await vs.frame(i);
      } finally {
        state.inFrame = false;
        state.frameIndex = null;
      }
      const reads = state.clockReads.slice();
      state.clockReads.length = 0;
      return { clockReads: reads };
    },
  });

  g.__vs = vs;
  return vs;
}
