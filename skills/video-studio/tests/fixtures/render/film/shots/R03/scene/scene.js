// 坏场景：设了 frame 但永远不给 ready，render 应在超时后退出码 2、报 READY_TIMEOUT。
const vs = window.__vs;
vs.frame = () => {};
