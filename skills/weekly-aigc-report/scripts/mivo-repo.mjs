export function reportRepoName(repo) {
  const name = String(repo || '').split('/').pop();
  return repo === 'xindong/cindy-mivo-plugin' || repo === 'cindy-mivo-plugin' ? 'mivo-canvas-plugin' : name;
}
