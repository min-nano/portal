// 委託元のシステムの画面から、読み取りの設定の「読み取りの行」の値を拾う
// （remote-inspection-mail/page-reading.js）。
//
// 見本は tests/fixtures/inspection-page.html（架空のシステムの架空のページ）と、
// その読み取りの設定 tests/fixtures/inspection-rules.txt。委託元のシステムの
// 画面の作りも、実際の物件・人の情報も入れない。

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readInspectionPage, tidy } from '../src/remote-inspection-mail/page-reading.js';
import { parseReadingRules } from '../src/remote-inspection-mail/reading-rules.js';

const FIXTURE = readFileSync(resolve('tests/fixtures/inspection-page.html'), 'utf8');
const { rules: RULES } = parseReadingRules(
  readFileSync(resolve('tests/fixtures/inspection-rules.txt'), 'utf8')
);
const TODAY = new Date(2026, 11, 1);
const read = (html, rules = RULES) => readInspectionPage(html, { rules, today: TODAY });
const rulesOf = (text) => parseReadingRules(text).rules;

describe('見本のページ', () => {
  const { values, warnings } = read(FIXTURE);

  it('見出しの隣のセル（空白の並びは 1 つに、全角の空白は残す）', () => {
    expect(values.get('物件名')).toBe('（仮称）見本町一丁目 計画');
    expect(values.get('物件ID')).toBe('000000000001');
    expect(values.get('会社名')).toBe('株式会社　見本工務店');
    expect(values.get('担当者名')).toBe('窓口 一郎');
    expect(values.get('担当者携帯TEL')).toBe('555-0102');
  });

  it('CSS の要素は改行を残し、空行は 1 つまでに詰める', () => {
    expect(values.get('連絡欄')).toBe(
      '■リモート検査■\n躯体検査：１２/４（金）１０：３０\n\n見本 花子 様\n555-0100\nhanako@example.com\n\n連絡事項：現場の明るさは確保済み'
    );
  });

  it('項目を持つ配列は、同じ番号どうしを 1 つの要素にまとめる（表の外の欄も順に対応）', () => {
    expect(values.get('工程')).toEqual([
      { 名前: '図書確認', 日時: '2026-10-01', 検査員: '審査室', リモート: '', 進捗: '進み具合：完了' },
      { 名前: '第1回検査（基礎配筋）', 日時: '2026-11-05 14:30', 検査員: '別の　検査員', リモート: '－', 進捗: '進み具合：保留' },
      { 名前: '第2回検査（構造［躯体］）', 日時: '2026-12-04 10:30', 検査員: '検査　太郎', リモート: '○', 進捗: '進み具合：日程決定' },
    ]);
    expect(warnings).toEqual([]);
  });

  it('見出しの正規表現は、合うセルの隣を全部（空のセルは飛ばす）', () => {
    expect(values.get('CC')).toEqual(['first@example.com', 'HANAKO@example.com', 'tenth@example.com']);
  });
});

describe('読み方の違い', () => {
  it('配列でなければ最初の 1 つ。見つからなければ無い（配列なら空）', () => {
    const { values } = read(FIXTURE, rulesOf('a：css:td.step-name\nb：css:.nothing\nc[]：css:.nothing\nd：無い見出し\ne：/^無い$/'));
    expect(values.get('a')).toBe('図書確認');
    expect(values.get('b')).toBeNull();
    expect(values.get('c')).toEqual([]);
    expect(values.get('d')).toBeNull();
    expect(values.get('e')).toBeNull();
  });

  it('見出しの隣にセルが無ければ読まない', () => {
    const { values } = read('<table><tr><td>名前</td></tr></table>', rulesOf('a：名前'));
    expect(values.get('a')).toBeNull();
  });

  it('入力欄の値は、保存したページに残る形で読む', () => {
    const html = `
      <input class="check" type="checkbox" checked value=" 済 ">
      <input class="check2" type="checkbox" checked>
      <input class="check3" type="checkbox" value="x">
      <select class="pick"><option>A</option><option selected> B </option></select>
      <select class="none"><option>A</option></select>
      <textarea class="memo">1行目
2行目</textarea>
      <div class="cell">予定日の入力 <input type="hidden" value="h"><input type="text" value="2026/12/4 9:00"></div>`;
    const { values } = read(
      html,
      rulesOf('a：css:.check\nb：css:.check2\nc：css:.check3\nd：css:.pick\ne：css:.none\nf：css:.memo\ng：css:.cell：日時')
    );
    expect(Object.fromEntries(values)).toEqual({
      a: '済',
      b: 'on',
      c: '',
      d: 'B',
      e: '',
      f: '1行目\n2行目',
      g: '2026-12-04 09:00',
    });
  });

  it('HTML の仕様どおりに木を作る（ブラウザと同じく <tbody> を補い、<template> の中身は読まない）', () => {
    const html = `
      <table class="t"><tr><td>名前</td><td>見本</td></tr></table>
      <template><table><tr><td>名前</td><td>{{名前}}</td></tr></table><p class="p">{{p}}</p></template>
      <p class="p">本物</p>
      <table><tr><td>住所</td><td>X<template>{{住所}}</template><!-- 注釈 --></td></tr></table>
      <div class="c">A<template>{{c}}</template></div>
      <select class="s"><option selected>B<template>{{s}}</template></option></select>`;
    const { values } = read(
      html,
      rulesOf('a：css:table.t > tbody > tr > td + td\nb[]：名前\nc[]：css:.p\nd：住所\ne：css:.c\nf：css:.s')
    );
    expect(Object.fromEntries(values)).toEqual({ a: '見本', b: ['見本'], c: ['本物'], d: 'X', e: 'A', f: 'B' });
  });

  it('項目ごとの数がそろわなければ、足りない項目を空にして知らせる', () => {
    const html = '<p class="n">A</p><p class="n">B</p><p class="d">2026/1/2</p>';
    const { values, warnings } = read(html, rulesOf('x[].名前：css:.n\nx[].日時：css:.d：日時'));
    expect(values.get('x')).toEqual([
      { 名前: 'A', 日時: '2026-01-02' },
      { 名前: 'B', 日時: null },
    ]);
    expect(warnings).toEqual(['「x[]」の項目の数がそろっていません（名前 2、日時 1）。足りない項目は空にしました。']);
  });

  it('書き方は合っていても使えない CSS セレクタは、空にして知らせる', () => {
    const { values, warnings } = read('<p class="a">1</p>', rulesOf('x：css:p:unknown\ny[]：css:p:unknown\nz：css:.a'));
    expect(Object.fromEntries(values)).toEqual({ x: null, y: [], z: '1' });
    expect(warnings).toEqual([
      '「x」の CSS セレクタが使えません（p:unknown）。空にしました。',
      '「y」の CSS セレクタが使えません（p:unknown）。空にしました。',
    ]);
  });

  it('同じ名前の読み取りの行が 2 つあれば、後のもの。既定の基準日は今日', () => {
    const { values } = readInspectionPage('<p class="a">1</p><p class="b">2</p>', {
      rules: rulesOf('x：css:.a\nx：css:.b'),
    });
    expect(values.get('x')).toBe('2');
  });
});

describe('文字の整え方', () => {
  it('半角の空白・改行・&nbsp; の並びは 1 つに。全角の空白は残す', () => {
    expect(tidy('  a  \n b　c ')).toBe('a b　c');
    expect(tidy(null)).toBe('');
  });
});
