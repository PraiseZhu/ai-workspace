// 坏场景：旧式八进制数字写法，页面按模块（严格模式）加载会报错，render 应先在语法检查拦下。
const vs = window.__vs;
const hour = 08;
vs.frame = () => hour;
vs.ready = true;
