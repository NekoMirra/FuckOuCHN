import fs from 'node:fs';
import path from 'node:path';

// tsc 只产出 JS，窗口资源需要手动同步到 dist，否则 __dirname 下找不到 html/preload
const files = ['index.html', 'automation.html', 'preload.js'];
const target = path.join(process.cwd(), 'dist', 'src');

fs.mkdirSync(target, { recursive: true });
for (const file of files) {
  fs.copyFileSync(path.join(process.cwd(), file), path.join(target, file));
}
console.log(`已同步窗口资源到 dist/src：${files.join('、')}`);
