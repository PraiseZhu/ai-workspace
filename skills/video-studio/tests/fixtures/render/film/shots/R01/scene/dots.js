export function makeDots(THREE, count) {
  const group = new THREE.Group();
  const geo = new THREE.SphereGeometry(0.06, 8, 8);
  const mat = new THREE.MeshBasicMaterial({ color: '#f5e6a8' });
  for (let k = 0; k < count; k += 1) {
    const dot = new THREE.Mesh(geo, mat);
    dot.position.set((Math.random() - 0.5) * 6, (Math.random() - 0.5) * 3, -1.5 - Math.random());
    group.add(dot);
  }
  return group;
}
