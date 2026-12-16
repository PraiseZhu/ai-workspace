// 坏场景：页面加载完后主线程卡死、永远不给 ready。render 仍应在超时内退出码 2、报 READY_TIMEOUT。
const vs = window.__vs;
vs.frame = () => {};
setTimeout(() => {
  for (;;) {
    // 故意卡死
  }
}, 50);
