// 坏场景：画帧时读真实时钟（performance.now()），render 应退出码 2、报 CLOCK_USED。
const vs = window.__vs;
const canvas = document.createElement('canvas');
canvas.width = vs.width;
canvas.height = vs.height;
document.body.append(canvas);
const ctx = canvas.getContext('2d');

vs.frame = () => {
  const t = performance.now() / 1000;
  ctx.fillStyle = `hsl(${Math.floor(t * 40) % 360} 60% 50%)`;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
};
vs.ready = true;
