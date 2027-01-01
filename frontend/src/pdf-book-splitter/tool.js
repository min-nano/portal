// PDF 分割ツールの名乗り（マニフェスト）。
// 書き方は README の「🧩 土台とツール」と、
// src/excel-report-formatter/tool.js のコメントを参照。

import { fileURLToPath } from 'node:url';

export default {
  id: 'pdf-book-splitter',
  name: 'PDF 分割ツール',
  description: '大きな PDF を、上限に収まるように分け、位置を手で直して保存します。',
  title: 'PDF 分割ツール',
  dir: fileURLToPath(new URL('.', import.meta.url)),
  page: 'page.html',
  // <div id="app"> の外に出す部分（頁の拡大表示）。
  overlay: 'overlay.html',
  entry: 'main.js', // 画面の入口
  icon: 'icon.svg', // トップページの絵: 1 つの書類が 2 つに分かれる
  styles: 'tool.css', // このツールにしか出てこない形（見本ページが束ねる）
  // 外部ユーザー（組織外のアカウント）にも使わせる。手元の PDF を分けてダウンロードできる（「Drive から選ぶ」は隠す）。
  // バックエンドの Tool(external_users=True) とそろえる。
  externalUsers: true,
};
