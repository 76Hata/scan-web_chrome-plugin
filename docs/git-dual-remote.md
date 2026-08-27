# Git 公開 / 非公開の切り替え

このリポジトリは **2 つのリモート** を使い分けます。

| モード      | ブランチ  | リモート名 | ホスト           | 機密情報           |
| ----------- | --------- | ---------- | ---------------- | ------------------ |
| **public**  | `main`    | `github`   | GitHub（公開）   | **コミットしない** |
| **private** | `private` | `gitlab`   | GitLab（非公開） | **コミット可**     |

`private` の履歴を `main` に merge しないでください。秘密情報が GitHub の履歴に残ります。公開側への取り込みは必ず `npm run git:sync-public` を使います。

## コマンド

```bash
npm run git:private   # 非公開モード（GitLab / private ブランチ）
npm run git:public    # 公開モード（GitHub / main ブランチ）
npm run git:status    # 現在のモード・ブランチ・remote
npm run git:push      # 現在モードに対応する remote へ push
npm run git:sync-public  # private → main へ機密除外でファイル同期
```

## 日常の流れ

1. 普段は `npm run git:private` → 作業 → `git add` / `git commit` → `npm run git:push`
2. GitHub に反映するとき: `npm run git:sync-public` → 内容確認 → `npm run git:push`

## 初回セットアップ（認証とリモート作成）

```bash
gh auth login
glab auth login
npm run git:create-remotes
```

これで GitHub 公開リポジトリ（`main`）と GitLab 非公開リポジトリ（`private`）が作成され、初回 push されます。
