// 10 帧小场景：转动的方块 + 用 Math.random 撒的小球（引导脚本把 Math.random 固定了种子，每次一样）。
import * as THREE from 'three';
import { makeDots } from './dots.js';

const vs = window.__vs;
const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
renderer.setPixelRatio(1);
renderer.setSize(vs.width, vs.height);
document.body.append(renderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color('#203040');
const camera = new THREE.PerspectiveCamera(45, vs.width / vs.height, 0.1, 100);
camera.position.set(0, 1.2, 5);
camera.lookAt(0, 0, 0);

const cube = new THREE.Mesh(
  new THREE.BoxGeometry(1.4, 1.4, 1.4),
  new THREE.MeshStandardMaterial({ color: '#e08a3c', roughness: 0.5 }),
);
scene.add(cube);
scene.add(makeDots(THREE, 24));
scene.add(new THREE.HemisphereLight('#ffffff', '#334455', 1.2));
const key = new THREE.DirectionalLight('#ffffff', 2);
key.position.set(3, 4, 5);
scene.add(key);

vs.frame = (i) => {
  const t = i / vs.fps; // 时间只按帧号算
  cube.rotation.set(t * 0.9, t * 1.7, 0);
  cube.position.x = Math.sin(t * Math.PI) * 1.2;
  renderer.render(scene, camera);
};
vs.ready = true;
