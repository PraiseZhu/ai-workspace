import { execFileSync } from 'node:child_process';

export const media = /\.(mp4|mov|m4v|mkv|webm|avi|mpg|mpeg|ts|mts|m2ts|flv|wmv|3gp|mxf|ogv|gif|png|apng|jpe?g|jfif|bmp|tiff?|webp|heic|heif|avif|raw|dng|psd|exr|svg|wav|mp3|aac|flac|m4a|ogg)$/i;

// 检查整个索引，包括强制添加、改名和已有文件。定稿图也只登记，不提交原图。
export function checkIndex(cwd) {
  const files = execFileSync('git', ['ls-files', '--cached', '-z'], { cwd, encoding: 'utf8' });
  const rejected = files.split('\0').filter(path => media.test(path) ||
    (path.startsWith('lab/') && path !== 'lab/.gitkeep') || /(^|\/)refs\/photos\//i.test(path));
  if (rejected.length) throw new Error('请移出暂存区并用 assets record 登记到清单：' + rejected.join(', '));
}
