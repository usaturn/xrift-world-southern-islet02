# 南の小島（XRift ワールド）

真っ白な雲が浮かぶ青空の下、寄せては返す波が砂浜を濡らす、南の海の小さな島（環礁の小島・モツ）の XRift ワールドです。写実的な見た目を目指しています。

## ワールドの内容

- **空と雲**: 大気の散乱で色を決める青空と、ゆっくり流れる白い積雲
- **海**: 澄んだラグーンと沖の深い青、礁嶺で砕ける波、砂浜を駆け上がっては引いていく遡上の波と泡
- **砂浜**: サンゴ砂の白い浜。波に濡れた所は暗くなり、時間とともに乾いて明るさが戻る
- **ヤシの木**: 曲がった幹と垂れた葉のココヤシ。風で葉が揺れ、砂に影を落とす
- **生き物**: 横歩きで波を避け、近づくと逃げるスナガニ。空を舞う鳥
- **漂着物**: 貝殻、ガラス瓶、流木、サンゴのかけら、岩。浅瀬で揺れる瓶
- **植物**: 浜の低木や草。風で揺れる
- **音**: 波の音と風の音（ワールドの音量に従う。最初のクリックの後に鳴り始める）

動く物の時刻はサーバの時刻に揃えているので、同じインスタンスの全員に同じ波・雲・生き物の動きが見えます。

## 操作

PC・スマートフォン・VR で歩けます。島の外周の浅瀬（腰の深さ）まで入れます。

| 操作 | PC | スマートフォン | VR |
|------|----|--------------|----|
| 移動 | W / A / S / D | 仮想ジョイスティック | スティック |
| 視点 | クリックでマウスロック → マウス | ドラッグ | 頭の向き |
| ジャンプ | Space | ジャンプボタン | ボタン |

無限ジャンプと飛行は無効です（`xrift.json` の `physics`）。

## 開発

```bash
npm ci
npm run dev        # 開発サーバ。表示された Local: の URL を開く
npm run typecheck  # 型チェック
npm run build      # 本番ビルド
```

開発用の `preview.html`（開発サーバの `/preview.html`）は、決まった視点・時刻・品質でワールドを表示します。例: `/preview.html?vp=V01&q=high&t=1000`。本番のビルドには入りません。

### 構成

| パス | 内容 |
|------|------|
| `src/World.tsx` | ワールドの組み立て |
| `src/world/` | 共有の仕組み（島の形・海岸のベイク・時計・風・定数・シェーダの共通部分・配置） |
| `src/components/` | 要素ごとの部品（Sky・Ocean・Terrain・Palms・Crabs・BeachProps・Vegetation・Birds・Audio・Lighting・Boundary） |
| `src/dev/` | 開発用のプレビューと視点の定義 |
| `public/` | テクスチャ・モデル・音（出典は `ASSETS.md`） |
| `scripts/assets/` | 素材の取得・変換のスクリプト |

## ライセンス

コードは MIT です。`public/` の素材は CC0 の素材とテンプレートのサムネイルで、出典とライセンスは `ASSETS.md` にあります。

## agent-workspace での開発

このリポジトリは [usaturn/agent-workspace](https://github.com/usaturn/agent-workspace) の `repo-create` の `xrift-world` profile で、XRift の公式テンプレートから作りました。開発は agent-workspace の登録プロジェクトとして行い、登録後は agent-workspace の `.agents/projects/xrift-world-southern-islet02.md` の規則を、このリポジトリの `AGENTS.md`・`CLAUDE.md` より優先します。

- リポジトリ: `usaturn/xrift-world-southern-islet02`。XRift のプロジェクト名（`package.json` など）: `xrift-world-southern-islet02`（XRift CLI は小文字の英数字とハイフンの名前しか受け付けないため、リポジトリ名から作りました）
- テンプレートと版: `scripts/template-assets.json` の `template` と `cli`
- 検証入口: `./scripts/verify.sh`（空白の検査、テンプレートの資産の確認、依存の導入、型チェック、`dist/` を消してからのビルド、`xrift check`。警告も失敗にする）。npm への接続が必要で、XRift の認証は不要
- 開発サーバー: `npm ci` の後に `npm run dev`。表示された `Local:` の URL を開き、Ctrl-C で止める

### テンプレートの資産（画像など）

初回 commit はテキストのファイルだけなので、テンプレートの画像などのバイナリは入っていません。一覧は `scripts/template-assets.json` の `assets` にあり、揃うまで検証入口は失敗します。作成後に次の手順で足します。

1. `node scripts/template-assets.mjs restore` を実行する（同じ版のテンプレートを一時ディレクトリに生成し、内容が一覧と一致するものだけを写す。既にあるファイルは変えない）
2. 写したファイルを commit する
3. `./scripts/verify.sh` が通ることを確かめてから、通常の PR で取り込む

資産は差し替えてかまいません。検証入口は、一覧のパスがあり `HEAD` に commit されていることだけを確かめます。パスを変えるときは `scripts/template-assets.json` の `assets` も直します。
