// IMAP メール取り込みツールの名乗り（マニフェスト）。
// 書き方は docs/design/platform.md と、
// src/excel-report-formatter/tool.js のコメントを参照。

import { fileURLToPath } from 'node:url';

export default {
  id: 'imap-gmail-archive',
  name: 'メールの取り込み',
  description: 'iCloud などの送信済みとアーカイブを Gmail へ移します。',
  title: 'メールの取り込み',
  dir: fileURLToPath(new URL('.', import.meta.url)),
  page: 'page.html',
  entry: 'main.js', // 画面の入口
  icon: 'icon.svg', // トップページの絵: 封筒を、矢印で受け箱へ移す
  styles: 'tool.css', // このツールにしか出てこない形（見本ページが束ねる）
  // 社内専用（Gmail へは本人の代理で書くため）。externalUsers は書かない。
};
