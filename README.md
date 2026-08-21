# Scan Web Chrome プラグイン

[Chrome web store (https://chromewebstore.google.com/detail/scan-web/)](https://chromewebstore.google.com/detail/scan-web/kaefbikliknolepamkpemagafbelopnp)

指定した URL のページを開き、**全体**または**部分選択**でキャプチャし、画像 / PDF として保存する Chrome 拡張機能です。

Manifest V3 / [WXT](https://wxt.dev/) + React + TypeScript。

## できること

1. ポップアップで URL を入力してページを開く
2. **全体** … 表示範囲外も含めてページ全体をキャプチャ
3. **部分選択** … ページ上をドラッグして範囲をキャプチャ
4. キャプチャ後に確認タブが開き、次を選べる
   - 保存形式: JPEG / PNG / PDF
   - 品質: コンパクト / バランス / OCR向け
   - 保存先: 毎回場所を選ぶ / ダウンロードフォルダ（サブフォルダ指定可）
   - 言語: 日本語 / English
5. OCR向けはグレースケール＋やや高め品質で、AI 取込とファイルサイズの両立を意識

## セットアップ

```bash
npm install
npm run dev
```

手動読み込み: `chrome://extensions` → デベロッパーモード → `.output/chrome-mv3` を読み込む

## 主なコマンド

| コマンド           | 内容                              |
| ------------------ | --------------------------------- |
| `npm run dev`      | 開発起動                          |
| `npm run build`    | 本番ビルド                        |
| `npm run zip`      | 配布用 zip                        |
| `npm run validate` | lint / format / type-check / test |

## 注意

- `chrome://` や Chrome Web Store など一部ページはキャプチャできません
- 部分選択は、選択範囲がビューポートより大きい場合は見える範囲までになります（大きい範囲は「全体」を推奨）
- 固定ヘッダー等は全体キャプチャ時に一時的に隠して継ぎ目を減らします
- 全体キャプチャは Chrome の API 制限（秒間2回）により、長いページほど時間がかかります

## Git（公開 / 非公開）

GitHub（公開・`main`）と GitLab（非公開・`private`）を切り替えます。詳細は [docs/git-dual-remote.md](docs/git-dual-remote.md) を参照。

```bash
npm run git:private      # 非公開モード
npm run git:public       # 公開モード
npm run git:push         # 現在モードの remote へ push
npm run git:sync-public  # private → main（機密除外）
```
