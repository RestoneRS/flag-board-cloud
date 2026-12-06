/**
 * Netlify 构建：只把前端 index.html 复制到 dist，避免把 data/board.json
 * 或其他私有文件作为静态资源发布出去。
 */
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const outDir = path.join(root, 'dist');

fs.mkdirSync(outDir, { recursive: true });
fs.copyFileSync(path.join(root, 'index.html'), path.join(outDir, 'index.html'));
console.log('Copied index.html -> dist/index.html');
