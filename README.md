# scratch-archive

Scratch プロジェクトをローカルにアーカイブし、必要なら Hugging Face Dataset へアップロードする CLI です。

## セットアップ

```bash
bun install
```

## 使い方

### 1. `scrape`（アーカイブ収集）

```bash
bun run src/index.ts scrape [options]
```

`scrape` は 1 回の実行で複数プロジェクトを連続処理し、`Ctrl+C` まで継続します。  
進捗は色付き CUI ダッシュボードで表示されます（TTY 環境）。

#### 挙動

- `--project-files <path>` を指定した場合:
  - 改行区切りのプロジェクト ID を読み込みます
  - その中からランダム順で処理します
  - すでにローカルにアーカイブ済みの ID は除外します
- `--project-files` 未指定の場合:
  - `1` から `1282453125` の範囲からランダム選択します
  - すでにローカルにアーカイブ済みの ID は除外します

#### オプション

- `--project-files <path>`: 改行区切り ID ファイルを指定
- `--out <dir>`: アーカイブの配置先ベースディレクトリ（デフォルト: `.`、実際の保存先は `<dir>/.archive/`）
- `--dataset <repo>`: Hugging Face dataset（デフォルト: `pnsk-lab/scratch-archive`）
- `--skip-existing`: リモートに同一スナップショットがある場合はスキップ
- `--cache-dir <dir>`: Hugging Face アセットツリーのキャッシュディレクトリ（デフォルト: `.scratch-archive-cache`）

`404` のプロジェクトは `projects/{project_id}/{timestamp}/metadata.json` として自動で記録されます（`notFound: true`）。

#### 例

```bash
# 全IDレンジからランダムに連続収集（Ctrl+C で停止）
bun run src/index.ts scrape

# ids.txt をランダム順で消化
bun run src/index.ts scrape --project-files ids.txt --out ./work --skip-existing
```

`Ctrl+C` の挙動:
- 1 回目: 現在処理中のプロジェクト完了後に停止
- 2 回目: 即時終了

### 2. `upload`（Hugging Face へアップロード）

```bash
bun run src/index.ts upload [--path <dir>] [--dataset <repo>]
```

- `--path <dir>`: アップロード元ディレクトリ（デフォルト: `.archive`）
- `--dataset <repo>`: 送信先 dataset（デフォルト: `pnsk-lab/scratch-archive`）

例:

```bash
bun run src/index.ts upload --path ./.archive --dataset pnsk-lab/scratch-archive
```

`upload` は内部で `hf upload-dir` を実行するため、事前に Hugging Face CLI のインストールとログインが必要です。

## `--project-files` の書式

1 行に 1 つの数値 ID を書きます。

```txt
123456789
987654321
```

- 空行は無視されます
- 重複 ID は自動で除外されます
- 有効範囲は `1` から `1282453125` です
