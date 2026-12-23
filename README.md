# ai-secretary

メール・チャット・本人の報告を1つの台帳にまとめ、AIエージェントに秘書の仕事をさせるための道具です。顧客への返信漏れ、見積の出し忘れ、催促、日程調整を扱います。[Orca](https://orca.dev/) の bot から使う想定ですが、台帳だけなら Node.js で動きます。

- **台帳**: 用件ごとに「次に動くのは自分か相手か」と期限を持ち、急ぐ順に並べます。
- **学習**: 過去のやり取り、見積の結果、AIの下書きと実際に送った文の違いを残し、次の下書きの前に読み返します。モデルの訓練はしません。
- **本人が決める**: 社外への送信は下書きまで。学んだことは、本人が認めたものだけを決まりにします。
- **データは手元に**: SQLite のファイル1つに保存します。外部のライブラリは使いません。

## 使い始める

Node.js 22.13 以降が必要です。

```bash
cp examples/clients.json examples/local.json examples/LOCAL.md .   # 自分の環境に合わせて書き換える
node --disable-warning=ExperimentalWarning sec.mjs help
node --disable-warning=ExperimentalWarning sec.mjs add --kind 見積 --client サンプル商事 --title "概算を送る"
node --disable-warning=ExperimentalWarning sec.mjs brief
```

Orca で使うときは、bot を作ってから `./setup-automations.sh` を実行すると、平日の朝・昼・夕方の仕事が登録されます。

## ファイル

| ファイル | 役割 |
|---|---|
| `SECRETARY.md` | AI秘書が従う運用ルール |
| `sec.mjs` / `archive.mjs` | 台帳 / 過去のやり取りと学習 |
| `export-docs.mjs` | 見積・提案・契約の Markdown を取り込み用に変換する |
| `setup-automations.sh` | Orca の定時実行を登録する |
| `config.json` | 既定の期限と休業日 |
| `examples/` | 自分用の設定ファイルの見本 |

## データの扱い

`secretary.db`、`backup/`、`clients.json`、`local.json`、`LOCAL.md` には顧客の情報が入ります。`.gitignore` は、公開してよいファイルだけを許可する書き方にしています。DB は暗号化されないので、ディスクの暗号化を有効にした端末に置いてください。パスワードや口座番号らしい文字列は取り込み時に伏せますが、完全ではありません。
